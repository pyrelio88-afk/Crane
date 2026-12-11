using System.Text.Json;

namespace Crane.Client.Timeline;

public sealed record ToolCallInfo(string? Id, string Name, string? ArgsSummary);

/// <summary>
/// 一条会话事件（src/session.ts 的 SessionUpdate / Ephemeral）。只取时间线要用的字段；
/// 不认识的类型照样保留（Type 原样），归并时忽略，不崩（Core 会加新类型）。
/// </summary>
public sealed class SessionEvent
{
    public long? Id { get; init; }
    public string Type { get; init; } = "";
    public string? Text { get; init; }
    public bool? Snapshot { get; init; }
    public string? Reasoning { get; init; }
    public IReadOnlyList<ToolCallInfo> ToolCalls { get; init; } = [];
    public ToolCallInfo? Call { get; init; }
    public string? CallId { get; init; }
    public string? Name { get; init; }
    public string? Output { get; init; }
    public bool? Ok { get; init; }
    public string? RequestId { get; init; }
    public bool? Allow { get; init; }
    public string? Reason { get; init; }
    public string? Status { get; init; }
    public string? Message { get; init; }
    public string? Kind { get; init; }
    public string? Model { get; init; }
    public string? AccountLabel { get; init; }
    public bool? Running { get; init; }

    public static SessionEvent Parse(JsonElement e) => new()
    {
        Id = e.Num("id"),
        Type = e.Str("type") ?? "",
        Text = e.Str("text"),
        Snapshot = e.Bool("snapshot"),
        Reasoning = e.Str("reasoning"),
        ToolCalls = e.Arr("toolCalls") is { } arr ? arr.EnumerateArray().Select(ParseCall).Where(c => c != null).Select(c => c!).ToList() : [],
        Call = e.Obj("call") is { } call ? ParseCall(call) : null,
        CallId = e.Str("callId"),
        Name = e.Str("name"),
        Output = e.Str("output"),
        Ok = e.Bool("ok"),
        RequestId = e.Str("requestId"),
        Allow = e.Bool("allow"),
        Reason = e.Str("reason"),
        Status = e.Str("status"),
        Message = e.Str("message"),
        Kind = e.Str("kind"),
        Model = e.Str("model"),
        AccountLabel = e.Str("accountLabel"),
        Running = e.Bool("running"),
    };

    public static SessionEvent? ParseJson(string json)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            return doc.RootElement.ValueKind == JsonValueKind.Object ? Parse(doc.RootElement) : null;
        }
        catch (JsonException) { return null; }
    }

    private static ToolCallInfo? ParseCall(JsonElement c)
    {
        var name = c.Str("name");
        if (name == null) return null;
        string? summary = null;
        if (c.Obj("args") is { } args)
            foreach (var k in new[] { "command", "path", "file_path", "url", "query", "pattern", "name" })
                if (args.Str(k) is { Length: > 0 } v) { summary = TimelineModel.Preview(v, 160); break; }
        return new ToolCallInfo(c.Str("id"), name, summary);
    }
}

/// <summary>GET /api/threads 的一项（dm 或 room）。</summary>
public sealed record ThreadInfo(string Kind, string Key, string? RoleId, string Id, string Title, long Updated, bool Running, string? TurnStatus, int PendingApprovals, bool Pinned, bool Settled, string? Section)
{
    public static ThreadInfo? Parse(JsonElement e)
    {
        var kind = e.Str("kind");
        var key = e.Str("key");
        var id = e.Str("id");
        if (kind == null || key == null || id == null) return null;
        return new ThreadInfo(kind, key, e.Str("role"), id, e.Str("title") ?? "新会话", e.Num("updated") ?? 0, e.Bool("running") ?? false, e.Str("turnStatus"),
            (int)(e.Num("pendingApprovals") ?? 0), e.Bool("pinned") ?? false, e.Bool("settled") ?? false, e.Str("section"));
    }

    public static List<ThreadInfo> ParseList(JsonElement root) =>
        root.ValueKind == JsonValueKind.Array ? root.EnumerateArray().Select(Parse).Where(t => t != null).Select(t => t!).ToList() : [];

    /// <summary>Code 会话的接口前缀：/api/roles/:rid/sessions/:sid。</summary>
    public string? SessionPath => Kind == "dm" && RoleId != null ? $"/api/roles/{CoreClient.Escape(RoleId)}/sessions/{CoreClient.Escape(Id)}" : null;
}
