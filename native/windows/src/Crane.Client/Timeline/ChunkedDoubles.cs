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
    /// <summary>每一块里各元素的和。滚动条每帧要整段的和：之前每帧把 2.8 万个元素逐个加一遍，现在只加每块的和（7 个）。</summary>
    private double[] _chunkSums = [];
    private double _sum;
    private bool _sumValid;

    public int Count { get; private set; }

    public double this[int index]
    {
        get => _chunks[index >> ChunkShift][index & Mask];
        set
        {
            var c = index >> ChunkShift;
            var chunk = _chunks[c];
            var i = index & Mask;
            var delta = value - chunk[i];
            chunk[i] = value;
            _chunkSums[c] += delta;
            _sum += delta;
        }
    }

    /// <summary>前 Count 个的和（O(块数)）。</summary>
    public double Total
    {
        get
        {
            if (!_sumValid)
            {
                _sum = 0;
                for (var c = 0; c < _chunkSums.Length; c++) _sum += _chunkSums[c];
                _sumValid = true;
            }
            return _sum;
        }
    }

    /// <summary>前 count 个的和（O(块数 + 块大小)）。</summary>
    public double PrefixSum(int count)
    {
        count = Math.Clamp(count, 0, Count);
        double total = 0;
        var full = count >> ChunkShift;
        for (var c = 0; c < full; c++) total += _chunkSums[c];
        var chunk = full < _chunkCount ? _chunks[full] : null;
        if (chunk != null)
            for (var i = 0; i < (count & Mask); i++) total += chunk[i];
        return total;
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
            var sums = new double[dir.Length];
            Array.Copy(_chunkSums, sums, _chunkSums.Length);
            _chunkSums = sums;
        }
        for (var c = _chunkCount; c < need; c++) _chunks[c] ??= new double[ChunkSize];
        if (need > _chunkCount) _chunkCount = need;
        // 截短后再变长，新位置要是 0：把截掉的部分清零
        if (n < Count)
        {
            Clear(n, Count);
            // 截短时按剩下的值把每块的和重算一遍，去掉反复加减累积的浮点误差
            for (var c = 0; c < _chunkCount; c++)
            {
                double sum = 0;
                var chunk = _chunks[c];
                for (var i = 0; i < ChunkSize; i++) sum += chunk[i];
                _chunkSums[c] = sum;
            }
            _sumValid = false;
        }
        Count = n;
    }

    private void Clear(int from, int to)
    {
        for (var i = from; i < to;)
        {
            var c = i >> ChunkShift;
            var start = i & Mask;
            var len = Math.Min(ChunkSize - start, to - i);
            var chunk = _chunks[c];
            double removed = 0;
            for (var j = start; j < start + len; j++) { removed += chunk[j]; chunk[j] = 0; }
            _chunkSums[c] -= removed;
            _sum -= removed;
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
