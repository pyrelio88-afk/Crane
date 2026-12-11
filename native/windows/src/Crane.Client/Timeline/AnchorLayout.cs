namespace Crane.Client.Timeline;

/// <summary>
/// 对话区虚拟化的布局（不用 ItemsRepeater / ListView：变高条目滚动时空白、跳动，microsoft-ui-xaml#1829 至今未修）。
///
/// 位置不记成「整体滚动偏移」，而记成锚点：某一行（Anchor）的顶部在视口顶部之上 Offset 像素。
/// 每次只从锚点往下（和往上一点缓冲）摆看得见的行，行高全部是实际量出来的，所以：
/// - 锚点以下的行变高（流式输出、工具结果到了）不会移动正在看的内容；
/// - 锚点以上的行高度变了也不影响视图（不像整体偏移那样要补偿）；
/// - 贴底（Pinned）时从最后一行往上摆，新内容出来就跟着走。
/// 整体高度只给滚动条用，是估算值（plan、research 2.3 节的规避办法）。
/// 纯逻辑，量行高由调用方给（界面里是真实控件的 Measure）。
/// </summary>
public sealed class AnchorLayout
{
    public readonly record struct Placed(int Index, double Top, double Height);

    public int Anchor { get; private set; }
    public double Offset { get; private set; }
    public bool Pinned { get; private set; } = true;

    public void JumpToStart() { Pinned = false; Anchor = 0; Offset = 0; }
    public void JumpToEnd() { Pinned = true; }

    /// <summary>把锚点放到某一行的顶部（滚动条拖动、搜索定位）。</summary>
    public void ScrollToRow(int index, double offset = 0)
    {
        Pinned = false;
        Anchor = Math.Max(0, index);
        Offset = Math.Max(0, offset);
    }

    /// <summary>行号变了（前面插了 / 删了行）但锚点那一行还在：只换行号，不动位置。</summary>
    public void Rebase(int newAnchorIndex)
    {
        if (newAnchorIndex >= 0) Anchor = newAnchorIndex;
    }

    /// <summary>摆出视口 [0, viewport) 里（加上下 overscan 缓冲）的行，并把锚点规整到第一行可见的行上。</summary>
    public List<Placed> Arrange(int count, double viewport, double overscan, Func<int, double> height)
    {
        var result = new List<Placed>();
        if (count <= 0 || viewport <= 0)
        {
            Anchor = 0;
            Offset = 0;
            return result;
        }
        if (!Pinned)
        {
            if (Anchor >= count) { Anchor = count - 1; Offset = 0; }
            if (Anchor <= 0 && Offset < 0) Offset = 0;
            var forward = new List<Placed>();
            var y = -Offset;
            var i = Anchor;
            while (i < count && y < viewport + overscan)
            {
                var h = height(i);
                forward.Add(new Placed(i, y, h));
                y += h;
                i++;
            }
            if (i < count || y >= viewport)
            {
                var top = -Offset;
                for (var j = Anchor - 1; j >= 0 && top > -overscan; j--)
                {
                    var h = height(j);
                    top -= h;
                    result.Add(new Placed(j, top, h));
                }
                result.Reverse();
                result.AddRange(forward);
                Normalize(result);
                return result;
            }
            Pinned = true; // 滚过了底：改成贴底
        }
        var bottom = viewport;
        var k = count - 1;
        for (; k >= 0 && bottom > -overscan; k--)
        {
            var h = height(k);
            bottom -= h;
            result.Add(new Placed(k, bottom, h));
        }
        result.Reverse();
        if (k < 0 && result.Count > 0 && result[0].Top > 0)
        {
            // 内容不满一屏：顶部对齐
            var shift = result[0].Top;
            for (var n = 0; n < result.Count; n++) result[n] = result[n] with { Top = result[n].Top - shift };
        }
        Normalize(result);
        return result;
    }

    private void Normalize(List<Placed> placed)
    {
        foreach (var p in placed)
        {
            if (p.Top + p.Height > 0)
            {
                Anchor = p.Index;
                Offset = Math.Max(0, -p.Top);
                return;
            }
        }
        if (placed.Count > 0) { Anchor = placed[^1].Index; Offset = 0; }
    }

    /// <summary>滚动 dy 像素（正数向下）。只量经过的行。</summary>
    public void ScrollBy(double dy, int count, Func<int, double> height)
    {
        if (count <= 0 || dy == 0) return;
        if (Pinned)
        {
            if (dy > 0) return; // 已经在底了
            Pinned = false;
        }
        if (Anchor >= count) { Anchor = count - 1; Offset = 0; }
        Offset += dy;
        while (Offset < 0 && Anchor > 0)
        {
            Anchor--;
            Offset += height(Anchor);
        }
        if (Offset < 0) Offset = 0;
        while (Anchor < count - 1)
        {
            var h = height(Anchor);
            if (Offset < h) break;
            Offset -= h;
            Anchor++;
        }
        // 滚过底部由下一次 Arrange 发现并改成贴底
    }

    /// <summary>滚动条用：锚点的估算位置与估算总高。</summary>
    public static (double Position, double Total) Estimate(int anchor, double offset, int count, Func<int, double> estimate)
    {
        double pos = 0, total = 0;
        for (var i = 0; i < count; i++)
        {
            var h = estimate(i);
            if (i < anchor) pos += h;
            total += h;
        }
        return (pos + offset, total);
    }

    /// <summary>滚动条拖到 position（估算像素）：找到对应的行和行内偏移。</summary>
    public static (int Index, double Offset) Locate(double position, int count, Func<int, double> estimate)
    {
        if (count <= 0) return (0, 0);
        double y = 0;
        for (var i = 0; i < count; i++)
        {
            var h = estimate(i);
            if (y + h > position) return (i, Math.Max(0, position - y));
            y += h;
        }
        return (count - 1, 0);
    }
}
