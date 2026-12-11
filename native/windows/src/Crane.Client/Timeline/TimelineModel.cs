namespace Crane.Client.Timeline;

public enum ItemKind { User, Assistant, Tool, Approval, Error, Notice }

/// <summary>对话里的一项（一条用户消息、一条回复、一次工具调用…），由事件归并而来。</summary>
public sealed class TimelineItem
{
    /// <summary>稳定 id：落盘事件是 e&lt;事件 id&gt;，工具调用是 t&lt;callId&gt;，正在流式输出的回复是 live。</summary>
    public string Id { get; set; } = "";
    public ItemKind Kind { get; init; }
    public string Text { get; set; } = "";
    public string? Detail { get; set; }
    public bool IsStreaming { get; set; }
    public bool? Ok { get; set; }
    public long? EventId { get; init; }
    public string? Meta { get; init; }
    /// <summary>内容每改一次加一（界面据此判断要不要重新分块、重新量高度）。</summary>
    public int Version { get; set; }
    /// <summary>流式输出时已经分好块、不会再变的前半段（见 <see cref="Markdown.SplitStreaming"/>）。</summary>
    internal Markdown.StreamState? StreamParse { get; set; }
    /// <summary>审批项的请求 id（界面上「允许 / 拒绝」要用）。</summary>
    public string? RequestId { get; set; }
}

/// <summary>一批事件改动了哪些项。流式输出只改最后一项。</summary>
public sealed class TimelineChange
{
    public bool Structural { get; set; }
    public HashSet<TimelineItem> Updated { get; } = new(ReferenceEqualityComparer.Instance);
    public bool IsEmpty => !Structural && Updated.Count == 0;

    public void Merge(TimelineChange o)
    {
        Structural |= o.Structural;
        Updated.UnionWith(o.Updated);
    }
}

/// <summary>
/// 会话事件 → 对话项。纯逻辑、同步（规则与 Apple 版 Timeline.swift 相同）：
/// 流式那一项永远在最后；assistant 落定时替换流式项；工具调用与结果按 callId 配对；按事件 id 去重（容忍重连回放）；未知类型忽略。
/// </summary>
public sealed class TimelineModel
{
    private readonly List<TimelineItem> _items = [];
    private readonly Dictionary<string, TimelineItem> _toolRows = [];
    private readonly Dictionary<string, TimelineItem> _approvalRows = [];
    private string _liveText = "";
    private string _liveReasoning = "";

    public IReadOnlyList<TimelineItem> Items => _items;
    public bool Running { get; private set; }
    public long LastEventId { get; private set; }
    public int Count => _items.Count;

    public TimelineChange Apply(IEnumerable<SessionEvent> events)
    {
        var total = new TimelineChange();
        foreach (var e in events) total.Merge(Apply(e));
        return total;
    }

    public TimelineChange Apply(SessionEvent e)
    {
        var change = new TimelineChange();
        if (e.Id is long id)
        {
            if (id <= LastEventId) return change; // 重连后的回放
            LastEventId = id;
        }
        switch (e.Type)
        {
            case "user":
                FinishLive(change);
                Running = true;
                Append(new TimelineItem { Id = RowId(e, "u"), Kind = ItemKind.User, Text = e.Text ?? "", EventId = e.Id }, change);
                break;
            case "delta":
                Running = true;
                _liveText = e.Snapshot == true ? e.Text ?? "" : _liveText + (e.Text ?? "");
                UpsertLive(change);
                break;
            case "thought":
                Running = true;
                _liveReasoning += e.Text ?? "";
                UpsertLive(change);
                break;
            case "assistant":
            {
                var text = e.Text ?? "";
                var reasoning = !string.IsNullOrEmpty(e.Reasoning) ? e.Reasoning : _liveReasoning.Length > 0 ? _liveReasoning : null;
                var meta = string.Join(" · ", new[] { e.Model, e.AccountLabel }.Where(s => !string.IsNullOrEmpty(s)));
                var final = new TimelineItem { Id = RowId(e, "a"), Kind = ItemKind.Assistant, Text = text, Detail = reasoning, EventId = e.Id, Meta = meta.Length == 0 ? null : meta };
                var live = LiveIndex;
                if (live >= 0)
                {
                    _items.RemoveAt(live);
                    if (text.Length > 0) _items.Insert(live, final);
                    change.Structural = true;
                }
                else if (text.Length > 0)
                {
                    Append(final, change);
                }
                _liveText = "";
                _liveReasoning = "";
                foreach (var call in e.ToolCalls) AppendTool(call, change);
                break;
            }
            case "tool_call":
                if (e.Call != null) AppendTool(e.Call, change);
                break;
            case "tool_result":
            {
                var key = e.CallId ?? "";
                var preview = Preview(e.Output ?? "");
                if (_toolRows.TryGetValue(key, out var row))
                {
                    row.Ok = e.Ok;
                    row.Detail = preview;
                    row.Version++;
                    change.Updated.Add(row);
                }
                else
                {
                    Append(new TimelineItem { Id = "t" + (key.Length == 0 ? (e.Id ?? 0).ToString() : key), Kind = ItemKind.Tool, Text = e.Name ?? "工具", Detail = preview, Ok = e.Ok, EventId = e.Id }, change);
                }
                break;
            }
            case "approval":
            {
                var row = new TimelineItem { Id = RowId(e, "p"), Kind = ItemKind.Approval, Text = "等待审批：" + (e.Call?.Name ?? "操作"), Detail = e.Reason, EventId = e.Id, RequestId = e.RequestId };
                Append(row, change);
                if (e.RequestId != null) _approvalRows[e.RequestId] = row;
                break;
            }
            case "approval_decision":
                if (e.RequestId != null && _approvalRows.TryGetValue(e.RequestId, out var approval))
                {
                    approval.Text = (e.Allow == true ? "已允许：" : "已拒绝：") + approval.Text.Replace("等待审批：", "");
                    approval.Ok = e.Allow;
                    approval.Version++;
                    change.Updated.Add(approval);
                }
                break;
            case "error":
                FinishLive(change);
                Append(new TimelineItem { Id = RowId(e, "x"), Kind = ItemKind.Error, Text = e.Text ?? "出错了", EventId = e.Id }, change);
                break;
            case "attempt_failed":
                Append(new TimelineItem { Id = RowId(e, "f"), Kind = ItemKind.Notice, Text = "换号重试：" + (e.Message ?? e.Kind ?? ""), EventId = e.Id }, change);
                break;
            case "compaction":
                Append(new TimelineItem { Id = RowId(e, "c"), Kind = ItemKind.Notice, Text = "较早的对话已压缩为摘要", EventId = e.Id }, change);
                break;
            case "done":
                FinishLive(change);
                Running = false;
                if (e.Status is { } status && status != "done")
                    Append(new TimelineItem { Id = RowId(e, "d"), Kind = ItemKind.Notice, Text = StatusText(status), EventId = e.Id }, change);
                break;
            case "session_state":
                Running = e.Running ?? Running;
                break;
        }
        return change;
    }

    /// <summary>连接断了且没等到 done：本地把流式项收尾。</summary>
    public TimelineChange MarkStopped()
    {
        var c = new TimelineChange();
        FinishLive(c);
        Running = false;
        return c;
    }

    public static string StatusText(string status) => status switch
    {
        "cancelled" => "已停止",
        "interrupted" => "已中断",
        "error" => "本轮出错",
        "budget" => "已达到预算上限",
        "limit" => "已达到步数上限",
        _ => status,
    };

    public static string Preview(string s, int limit = 600) => s.Length <= limit ? s : s[..limit] + "…";

    private int LiveIndex => _items.Count > 0 && _items[^1].Id == "live" ? _items.Count - 1 : -1;

    private string RowId(SessionEvent e, string prefix) => e.Id is long id ? "e" + id : prefix + _items.Count;

    private void Append(TimelineItem item, TimelineChange change)
    {
        var live = LiveIndex;
        if (live >= 0 && item.Id != "live") _items.Insert(live, item);
        else _items.Add(item);
        change.Structural = true;
    }

    private void AppendTool(ToolCallInfo call, TimelineChange change)
    {
        var key = call.Id ?? _items.Count.ToString();
        if (_toolRows.ContainsKey(key)) return;
        var row = new TimelineItem { Id = "t" + key, Kind = ItemKind.Tool, Text = call.Name, Meta = call.ArgsSummary };
        _toolRows[key] = row;
        Append(row, change);
    }

    private void UpsertLive(TimelineChange change)
    {
        var i = LiveIndex;
        if (i >= 0)
        {
            var row = _items[i];
            row.Text = _liveText;
            row.Detail = _liveReasoning.Length == 0 ? null : _liveReasoning;
            row.Version++;
            change.Updated.Add(row);
        }
        else
        {
            _items.Add(new TimelineItem { Id = "live", Kind = ItemKind.Assistant, Text = _liveText, Detail = _liveReasoning.Length == 0 ? null : _liveReasoning, IsStreaming = true });
            change.Structural = true;
        }
    }

    /// <summary>回合结束（或新一轮开始）时 assistant 还没来：流式项保留成普通项。</summary>
    private void FinishLive(TimelineChange change)
    {
        var i = LiveIndex;
        if (i >= 0)
        {
            if (_liveText.Length > 0)
            {
                _items[i].Id = $"l{LastEventId}-{i}";
                _items[i].IsStreaming = false;
                _items[i].Version++;
                change.Structural = true;
            }
            else
            {
                _items.RemoveAt(i);
                change.Structural = true;
            }
        }
        _liveText = "";
        _liveReasoning = "";
    }
}
