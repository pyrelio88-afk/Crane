using System.Text;

namespace Crane.Client.Timeline;

public enum BlockKind { UserText, AssistantMeta, Reasoning, Paragraph, Heading, ListItem, Quote, Code, Tool, Approval, Error, Notice }

/// <summary>
/// 对话区里的一行。一条长消息拆成很多行（段落、标题、列表项、代码块），每行一个文本控件：
/// WinUI 的 TextBlock / RichTextBlock 自己不虚拟化、长文本渲染慢（microsoft-ui-xaml#9565、#1842），
/// 所以 12k、19k 字的回复按段进列表，只有看得见的段才建控件。
/// </summary>
public sealed record Block(BlockKind Kind, string Text, string? Extra = null, int Level = 0, bool? Ok = null)
{
    /// <summary>审批行的请求 id（只有待决定的审批带上，界面据此显示「允许 / 拒绝」）。</summary>
    public string? RequestId { get; init; }
}

public static class Markdown
{
    /// <summary>超过这么多字的段落再按句子切开，让单个文本控件保持小。</summary>
    public const int MaxParagraph = 1200;
    /// <summary>超过这么多行的代码块切成几行代码块。</summary>
    public const int MaxCodeLines = 60;

    public static List<Block> Split(string text)
    {
        var blocks = new List<Block>();
        var para = new StringBuilder();
        void FlushPara()
        {
            if (para.Length == 0) return;
            foreach (var chunk in ChunkParagraph(para.ToString())) blocks.Add(new Block(BlockKind.Paragraph, chunk));
            para.Clear();
        }
        var lines = text.Replace("\r\n", "\n").Split('\n');
        for (var i = 0; i < lines.Length; i++)
        {
            var line = lines[i];
            var trimmed = line.TrimStart();
            if (trimmed.StartsWith("```", StringComparison.Ordinal))
            {
                FlushPara();
                var lang = trimmed[3..].Trim();
                var code = new List<string>();
                i++;
                for (; i < lines.Length && !lines[i].TrimStart().StartsWith("```", StringComparison.Ordinal); i++) code.Add(lines[i]);
                for (var k = 0; k < Math.Max(1, code.Count); k += MaxCodeLines)
                    blocks.Add(new Block(BlockKind.Code, string.Join("\n", code.Skip(k).Take(MaxCodeLines)), lang.Length == 0 ? null : lang));
                continue;
            }
            if (trimmed.Length == 0) { FlushPara(); continue; }
            var heading = HeadingLevel(trimmed);
            if (heading > 0)
            {
                FlushPara();
                blocks.Add(new Block(BlockKind.Heading, trimmed[(heading + 1)..].Trim(), Level: heading));
                continue;
            }
            if (ListMarker(trimmed) is { } marker)
            {
                FlushPara();
                blocks.Add(new Block(BlockKind.ListItem, trimmed[marker.Length..].TrimStart(), marker.Trim()));
                continue;
            }
            if (trimmed.StartsWith('>'))
            {
                FlushPara();
                blocks.Add(new Block(BlockKind.Quote, trimmed[1..].TrimStart()));
                continue;
            }
            if (para.Length > 0) para.Append('\n');
            para.Append(line);
        }
        FlushPara();
        return blocks;
    }

    /// <summary>流式输出的分块缓存：Prefix 是已经定型的前半段（以空行结束、代码围栏成对），Blocks 是它的块。</summary>
    public sealed class StreamState
    {
        public string Prefix = "";
        public readonly List<Block> Blocks = [];
    }

    /// <summary>
    /// 流式输出时的分块：文本只会在末尾追加，所以只重新切「最后一个空行之后」那一段，前面定型的块原样复用（同一批对象）。
    /// 结果与 <see cref="Split"/> 整段切完全一致（单测逐字节核对）：在代码围栏外的空行处，段落已经结束、状态是干净的。
    /// 之前每个增量都把整段回复（流到后面有两万字）重新切一遍，界面线程上的分配随长度线性增长。
    /// </summary>
    public static List<Block> SplitStreaming(string text, ref StreamState? state)
    {
        if (state == null || text.Length < state.Prefix.Length || !text.AsSpan().StartsWith(state.Prefix.AsSpan(), StringComparison.Ordinal))
            state = new StreamState();
        var from = state.Prefix.Length;
        var boundary = LastCleanBoundary(text, from);
        if (boundary > from)
        {
            state.Blocks.AddRange(Split(text[from..boundary]));
            state.Prefix = text[..boundary];
            from = boundary;
        }
        var result = new List<Block>(state.Blocks.Count + 8);
        result.AddRange(state.Blocks);
        if (from < text.Length) result.AddRange(Split(text[from..]));
        return result;
    }

    /// <summary>从 from（一定是干净的位置）往后，最后一个「代码围栏外的空行」之后的位置；没有返回 from。</summary>
    private static int LastCleanBoundary(string text, int from)
    {
        var best = from;
        var inFence = false;
        var lineStart = from;
        while (lineStart < text.Length)
        {
            var nl = text.IndexOf('\n', lineStart);
            if (nl < 0) break; // 最后一行还没写完
            var line = text.AsSpan(lineStart, nl - lineStart);
            if (line.Length > 0 && line[^1] == '\r') line = line[..^1];
            var trimmed = line.TrimStart();
            if (trimmed.StartsWith("```", StringComparison.Ordinal)) inFence = !inFence;
            else if (!inFence && trimmed.IsWhiteSpace() && lineStart > from) best = nl + 1;
            lineStart = nl + 1;
        }
        return best;
    }

    private static int HeadingLevel(string s)
    {
        var n = 0;
        while (n < s.Length && n < 6 && s[n] == '#') n++;
        return n > 0 && n < s.Length && s[n] == ' ' ? n : 0;
    }

    private static string? ListMarker(string s)
    {
        if (s.Length >= 2 && (s[0] == '-' || s[0] == '*' || s[0] == '+') && s[1] == ' ') return s[..2];
        var d = 0;
        while (d < s.Length && d < 4 && char.IsAsciiDigit(s[d])) d++;
        if (d > 0 && d + 1 < s.Length && (s[d] == '.' || s[d] == ')') && s[d + 1] == ' ') return s[..(d + 2)];
        return null;
    }

    /// <summary>长段落在句末（。！？.!? 或换行）附近切开。</summary>
    public static IEnumerable<string> ChunkParagraph(string p)
    {
        var start = 0;
        while (p.Length - start > MaxParagraph)
        {
            var limit = start + MaxParagraph;
            var cut = -1;
            for (var i = limit; i > start + MaxParagraph / 2; i--)
                if (p[i - 1] is '。' or '！' or '？' or '\n' or '.' or '!' or '?') { cut = i; break; }
            if (cut < 0) cut = limit;
            if (char.IsHighSurrogate(p[cut - 1])) cut--;
            yield return p[start..cut].TrimEnd('\n');
            start = cut;
        }
        if (start < p.Length) yield return p[start..];
    }

    /// <summary>行内样式：**粗体** 和 `代码`。其余原样（不做完整 CommonMark）。</summary>
    public readonly record struct Span(string Text, bool Bold, bool Code);

    public static List<Span> Inline(string s)
    {
        var spans = new List<Span>();
        var sb = new StringBuilder();
        var bold = false;
        for (var i = 0; i < s.Length; i++)
        {
            if (s[i] == '`')
            {
                var end = s.IndexOf('`', i + 1);
                if (end > i)
                {
                    if (sb.Length > 0) { spans.Add(new Span(sb.ToString(), bold, false)); sb.Clear(); }
                    spans.Add(new Span(s[(i + 1)..end], bold, true));
                    i = end;
                    continue;
                }
            }
            if (s[i] == '*' && i + 1 < s.Length && s[i + 1] == '*' && (bold || s.IndexOf("**", i + 2, StringComparison.Ordinal) > i + 2))
            {
                if (sb.Length > 0) { spans.Add(new Span(sb.ToString(), bold, false)); sb.Clear(); }
                bold = !bold;
                i++;
                continue;
            }
            sb.Append(s[i]);
        }
        if (sb.Length > 0) spans.Add(new Span(sb.ToString(), bold, false));
        return spans;
    }
}

/// <summary>对话项 → 行。</summary>
public static class ItemBlocks
{
    public static Block[] Build(TimelineItem item)
    {
        switch (item.Kind)
        {
            case ItemKind.User:
                return Markdown.ChunkParagraph(item.Text.Length == 0 ? " " : item.Text).Select(t => new Block(BlockKind.UserText, t)).ToArray();
            case ItemKind.Assistant:
            {
                var list = new List<Block>();
                if (item.Meta != null) list.Add(new Block(BlockKind.AssistantMeta, item.Meta));
                if (!string.IsNullOrEmpty(item.Detail)) list.Add(new Block(BlockKind.Reasoning, TimelineModel.Preview(item.Detail!, 300)));
                if (item.IsStreaming)
                {
                    var state = item.StreamParse;
                    list.AddRange(Markdown.SplitStreaming(item.Text, ref state));
                    item.StreamParse = state;
                }
                else
                {
                    item.StreamParse = null;
                    list.AddRange(Markdown.Split(item.Text));
                }
                if (list.Count == 0) list.Add(new Block(BlockKind.Paragraph, item.IsStreaming ? "…" : ""));
                return list.ToArray();
            }
            case ItemKind.Tool:
                return [new Block(BlockKind.Tool, item.Text, item.Meta, Ok: item.Ok)];
            case ItemKind.Approval:
                return [new Block(BlockKind.Approval, item.Text, item.Detail, Ok: item.Ok) { RequestId = item.Ok == null ? item.RequestId : null }];
            case ItemKind.Error:
                return [new Block(BlockKind.Error, item.Text)];
            default:
                return [new Block(BlockKind.Notice, item.Text)];
        }
    }
}

/// <summary>
/// 所有对话项拍平成行的索引。每项的行缓存在项上（按 Version 失效）；行号 → (项, 第几行) 用前缀和二分。
/// 行的 key（项 id + # + 第几行）在重建之间稳定，界面用它记住高度和滚动锚点。
/// </summary>
public sealed class RowIndex
{
    private readonly Dictionary<TimelineItem, (int Version, Block[] Blocks)> _cache = new(ReferenceEqualityComparer.Instance);
    private TimelineItem[] _items = [];
    private int[] _start = [0];
    private Dictionary<string, int>? _itemIndex;

    public int Count => _start[^1];
    public int ItemCount => _items.Length;

    public void Rebuild(IReadOnlyList<TimelineItem> items)
    {
        _items = items.ToArray();
        _start = new int[_items.Length + 1];
        var keep = new HashSet<TimelineItem>(ReferenceEqualityComparer.Instance);
        for (var i = 0; i < _items.Length; i++)
        {
            _start[i + 1] = _start[i] + BlocksOf(_items[i]).Length;
            keep.Add(_items[i]);
        }
        if (_cache.Count > keep.Count) foreach (var k in _cache.Keys.Where(k => !keep.Contains(k)).ToList()) _cache.Remove(k);
        _itemIndex = null;
    }

    /// <summary>只有末尾几项变了（流式输出）：只重算它们的行和前缀和。返回是否有行数变化。</summary>
    public bool UpdateTail(int fromItem)
    {
        var before = Count;
        for (var i = Math.Max(0, fromItem); i < _items.Length; i++) _start[i + 1] = _start[i] + BlocksOf(_items[i]).Length;
        return Count != before;
    }

    public int IndexOfItem(TimelineItem item)
    {
        for (var i = _items.Length - 1; i >= 0; i--) if (ReferenceEquals(_items[i], item)) return i;
        return -1;
    }

    public Block[] BlocksOf(TimelineItem item)
    {
        if (_cache.TryGetValue(item, out var c) && c.Version == item.Version) return c.Blocks;
        var blocks = ItemBlocks.Build(item);
        _cache[item] = (item.Version, blocks);
        return blocks;
    }

    public int ItemOfRow(int row)
    {
        var lo = 0;
        var hi = _items.Length - 1;
        while (lo < hi)
        {
            var mid = (lo + hi + 1) / 2;
            if (_start[mid] <= row) lo = mid; else hi = mid - 1;
        }
        return lo;
    }

    public (TimelineItem Item, int Part, Block Block) Row(int row)
    {
        var i = ItemOfRow(row);
        var item = _items[i];
        var part = row - _start[i];
        return (item, part, BlocksOf(item)[part]);
    }

    public string KeyOf(int row)
    {
        var i = ItemOfRow(row);
        return $"{_items[i].Id}#{row - _start[i]}";
    }

    public int FirstRowOfItem(int item) => _start[Math.Clamp(item, 0, _items.Length)];

    /// <summary>key → 行号；项还在但行数变少时落到该项最后一行；项不在了返回 -1。</summary>
    public int IndexOfKey(string key)
    {
        var hash = key.LastIndexOf('#');
        if (hash < 0 || !int.TryParse(key.AsSpan(hash + 1), out var part)) return -1;
        if (_itemIndex == null)
        {
            _itemIndex = new Dictionary<string, int>(_items.Length);
            for (var i = 0; i < _items.Length; i++) _itemIndex[_items[i].Id] = i;
        }
        if (!_itemIndex.TryGetValue(key[..hash], out var item)) return -1;
        var rows = _start[item + 1] - _start[item];
        return rows == 0 ? -1 : _start[item] + Math.Min(part, rows - 1);
    }
}
