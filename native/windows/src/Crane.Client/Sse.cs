using System.Runtime.CompilerServices;
using System.Text;

namespace Crane.Client;

/// <summary>一条 SSE 消息（Core 的格式：data: &lt;JSON&gt;\n\n；心跳是注释行 : ping）。</summary>
public readonly record struct SseFrame(string Data, string? Event, string? Id);

/// <summary>
/// text/event-stream 的增量解析（WHATWG 规则）：data 多行用 \n 拼接；空行派发；注释行忽略；
/// \r\n、\n、\r 都算换行；行可以被分在两个网络块里。
/// </summary>
public sealed class SseParser
{
    private readonly StringBuilder _line = new();
    private readonly StringBuilder _data = new();
    private bool _hasData;
    private string? _event;
    private string? _id;
    private bool _lastWasCr;

    public string? LastEventId { get; private set; }

    public void Feed(ReadOnlySpan<char> chunk, List<SseFrame> output)
    {
        foreach (var c in chunk)
        {
            if (_lastWasCr)
            {
                _lastWasCr = false;
                if (c == '\n') continue;
            }
            if (c == '\r' || c == '\n')
            {
                _lastWasCr = c == '\r';
                Line(_line.ToString(), output);
                _line.Clear();
            }
            else
            {
                _line.Append(c);
            }
        }
    }

    private void Line(string line, List<SseFrame> output)
    {
        if (line.Length == 0)
        {
            if (_hasData) output.Add(new SseFrame(_data.ToString(), _event, _id));
            _data.Clear();
            _hasData = false;
            _event = null;
            return;
        }
        if (line[0] == ':') return;
        var colon = line.IndexOf(':');
        var field = colon < 0 ? line : line[..colon];
        var value = colon < 0 ? "" : line[(colon + 1)..];
        if (value.StartsWith(' ')) value = value[1..];
        switch (field)
        {
            case "data":
                if (_hasData) _data.Append('\n');
                _data.Append(value);
                _hasData = true;
                break;
            case "event":
                _event = value;
                break;
            case "id":
                if (!value.Contains('\0')) { _id = value; LastEventId = value; }
                break;
        }
    }

    /// <summary>从响应流读 SSE，直到流结束或取消。</summary>
    public static async IAsyncEnumerable<SseFrame> ReadAsync(Stream stream, [EnumeratorCancellation] CancellationToken ct)
    {
        var parser = new SseParser();
        var decoder = Encoding.UTF8.GetDecoder();
        var bytes = new byte[16 * 1024];
        var chars = new char[Encoding.UTF8.GetMaxCharCount(bytes.Length)];
        var frames = new List<SseFrame>();
        while (true)
        {
            int n;
            try
            {
                n = await stream.ReadAsync(bytes, ct).ConfigureAwait(false);
            }
            catch (IOException) when (!ct.IsCancellationRequested)
            {
                yield break; // 连接断了：调用方决定是否重连
            }
            if (n == 0) yield break;
            var count = decoder.GetChars(bytes, 0, n, chars, 0, flush: false);
            parser.Feed(chars.AsSpan(0, count), frames);
            foreach (var f in frames) yield return f;
            frames.Clear();
        }
    }
}
