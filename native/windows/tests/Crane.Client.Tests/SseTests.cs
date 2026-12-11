using System.Text;
using Crane.Client;
using Xunit;

public class SseTests
{
    private static List<SseFrame> Parse(params string[] chunks)
    {
        var p = new SseParser();
        var frames = new List<SseFrame>();
        foreach (var c in chunks) p.Feed(c, frames);
        return frames;
    }

    [Fact]
    public void DataFramesHeartbeatsAndSplitChunks()
    {
        var frames = Parse(": ping\n\n", "data: {\"type\":\"rea", "dy\"}\n", "\n", "data: a\ndata: b\n\n");
        Assert.Equal(2, frames.Count);
        Assert.Equal("{\"type\":\"ready\"}", frames[0].Data);
        Assert.Equal("a\nb", frames[1].Data);
    }

    [Fact]
    public void CrLfAndCrSplitAcrossChunks()
    {
        var frames = Parse("data: x\r", "\n\r\n", "data: y\r\r");
        Assert.Equal(["x", "y"], frames.Select(f => f.Data));
    }

    [Fact]
    public void EventAndIdFields()
    {
        var p = new SseParser();
        var frames = new List<SseFrame>();
        p.Feed("event: turn\nid: 42\ndata:no-space\n\n", frames);
        Assert.Single(frames);
        Assert.Equal("turn", frames[0].Event);
        Assert.Equal("42", frames[0].Id);
        Assert.Equal("no-space", frames[0].Data);
        Assert.Equal("42", p.LastEventId);
    }

    [Fact]
    public async Task ReadsUtf8SplitInsideACharacter()
    {
        var bytes = Encoding.UTF8.GetBytes("data: 中文\n\n");
        // 一个字节一个字节地给，中文字符被切在中间
        var stream = new TrickleStream(bytes);
        var frames = new List<SseFrame>();
        await foreach (var f in SseParser.ReadAsync(stream, CancellationToken.None)) frames.Add(f);
        Assert.Equal("中文", Assert.Single(frames).Data);
    }

    private sealed class TrickleStream(byte[] data) : Stream
    {
        private int _pos;
        public override int Read(byte[] buffer, int offset, int count) { if (_pos >= data.Length) return 0; buffer[offset] = data[_pos++]; return 1; }
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default) { if (_pos >= data.Length) return ValueTask.FromResult(0); buffer.Span[0] = data[_pos++]; return ValueTask.FromResult(1); }
        public override bool CanRead => true; public override bool CanSeek => false; public override bool CanWrite => false;
        public override long Length => data.Length; public override long Position { get => _pos; set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override long Seek(long o, SeekOrigin s) => throw new NotSupportedException();
        public override void SetLength(long v) => throw new NotSupportedException();
        public override void Write(byte[] b, int o, int c) => throw new NotSupportedException();
    }
}
