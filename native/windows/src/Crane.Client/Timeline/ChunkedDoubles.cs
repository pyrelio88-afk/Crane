namespace Crane.Client.Timeline;

/// <summary>
/// 滚动条估高用的 double 数组：分成每块 4096 个（32 KB）的小数组，长度变化时原地增长或截短，已有的值不搬动。
/// 一整个 double[2.8 万] 是 224 KB，进大对象堆（≥85 000 B）；之前每次行数变化都 new 一个，流式输出时反复分配，
/// 大对象堆只在第 2 代回收时清理，会拖出一次长暂停。
/// </summary>
public sealed class ChunkedDoubles
{
    public const int ChunkShift = 12;
    public const int ChunkSize = 1 << ChunkShift; // 4096 × 8 B = 32 KB，小于大对象堆阈值
    private const int Mask = ChunkSize - 1;
    private double[][] _chunks = [];
    private int _chunkCount;

    public int Count { get; private set; }

    public double this[int index]
    {
        get => _chunks[index >> ChunkShift][index & Mask];
        set => _chunks[index >> ChunkShift][index & Mask] = value;
    }

    /// <summary>改成 n 个。保留前 min(旧长度, n) 个值；新增的位置为 0。</summary>
    public void Resize(int n)
    {
        if (n < 0) throw new ArgumentOutOfRangeException(nameof(n));
        var need = (n + Mask) >> ChunkShift;
        if (need > _chunks.Length)
        {
            // 块目录本身很小（2.8 万行只要 7 个引用）
            var dir = new double[Math.Max(need, _chunks.Length * 2)][];
            Array.Copy(_chunks, dir, _chunkCount);
            _chunks = dir;
        }
        for (var c = _chunkCount; c < need; c++) _chunks[c] ??= new double[ChunkSize];
        if (need > _chunkCount) _chunkCount = need;
        // 截短后再变长，新位置要是 0：把截掉的部分清零
        if (n < Count) Clear(n, Count);
        Count = n;
    }

    private void Clear(int from, int to)
    {
        for (var i = from; i < to;)
        {
            var c = i >> ChunkShift;
            var start = i & Mask;
            var len = Math.Min(ChunkSize - start, to - i);
            Array.Clear(_chunks[c], start, len);
            i += len;
        }
    }

    /// <summary>前 count 个的和（滚动条总高）。</summary>
    public double Sum(int count)
    {
        double total = 0;
        for (var i = 0; i < count; i++) total += this[i];
        return total;
    }
}
