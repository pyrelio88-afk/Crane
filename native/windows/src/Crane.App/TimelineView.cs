using System.Diagnostics;
using Crane.Client.Timeline;
using Microsoft.UI.Input;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Windows.Foundation;

namespace Crane.App;

/// <summary>每个会话自己的滚动位置与行高缓存（来回切换会话时原样恢复，不重新量）。</summary>
internal sealed class TimelineViewState
{
    public string? AnchorKey;
    public double AnchorOffset;
    public bool Pinned = true;
    public readonly Dictionary<string, (double Width, Block Block, double Height)> Heights = [];
}

/// <summary>
/// 对话区：自己做的虚拟化列表（锚点布局见 <see cref="AnchorLayout"/>），不用 ItemsRepeater / ListView。
/// 只为视口内外各半屏的行建控件；行高是控件真实 Measure 出来的；滚动条是估算值。
/// 所有布局在 CompositionTarget.Rendering 里每帧至多做一次（滚轮、流式输出都合并到一帧）。
/// </summary>
internal sealed partial class TimelineView : Grid
{
    private readonly Canvas _canvas = new();
    private readonly ScrollBar _bar = new() { Orientation = Orientation.Vertical, IndicatorMode = ScrollingIndicatorMode.MouseIndicator, Minimum = 0, SmallChange = 40 };
    private readonly RectangleGeometry _clip = new();
    private readonly AnchorLayout _layout = new();
    private readonly Dictionary<string, RowElement> _realized = [];
    private readonly Dictionary<RowShape, Stack<RowElement>> _pool = [];
    private readonly Dictionary<int, string> _passKeys = [];
    private readonly HashSet<string> _used = [];
    private RowIndex? _rows;
    private TimelineViewState _state = new();
    /// <summary>滚动条估高，分块存放、原地增长（不进大对象堆，见 <see cref="ChunkedDoubles"/>）。</summary>
    private readonly ChunkedDoubles _estimates = new();
    // 布局循环里复用的临时集合（每帧不分配）
    private readonly HashSet<string> _placedKeys = [];
    private readonly List<KeyValuePair<string, RowElement>> _scratch = [];
    // 滚动条上次设的值：没变就不重设（每设一次都触发它自己的布局）
    private double _barMax = -1, _barViewport = -1, _barLarge = -1, _barValue = -1;
    private Visibility _barVisibility = Visibility.Collapsed;
    // 方法组每用一次都新建一个委托：建一次复用
    private readonly Func<int, double> _measureRow, _estimateAt;
    private double _width, _height;
    private bool _scheduled;
    private double _pendingScroll;
    private bool _barUpdating;
    private string? _automationPrefix;

    public TimelineView()
    {
        _measureRow = MeasureRow;
        _estimateAt = EstimateAt;
        Background = new SolidColorBrush(Microsoft.UI.Colors.Transparent); // 空白处也接滚轮
        ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        _canvas.Clip = _clip;
        Children.Add(_canvas);
        SetColumn(_bar, 1);
        Children.Add(_bar);
        AutomationProperties.SetAutomationId(this, "Timeline");
        AutomationProperties.SetName(this, "对话");
        _canvas.SizeChanged += (_, e) =>
        {
            _width = e.NewSize.Width;
            _height = e.NewSize.Height;
            _clip.Rect = new Rect(0, 0, _width, _height);
            Schedule();
        };
        PointerWheelChanged += OnWheel;
        _bar.Scroll += OnBarScroll;
    }

    /// <summary>最近一次布局摆了几行、建了几个控件（bench、UI 测试用）。</summary>
    public int RealizedCount => _realized.Count;
    public int PlacedCount { get; private set; }
    public long LayoutPasses { get; private set; }
    public double LastPassMs { get; private set; }
    public bool Pinned => _layout.Pinned;
    public int RowCount => _rows?.Count ?? 0;
    public int FirstVisibleRow { get; private set; } = -1;
    public int LastVisibleRow { get; private set; } = -1;
    /// <summary>每次布局完成后（在本帧渲染之前）触发。</summary>
    public event Action? Arranged;

    public void Show(RowIndex rows, TimelineViewState state, string automationPrefix)
    {
        _rows = rows;
        _state = state;
        _automationPrefix = automationPrefix;
        _pendingScroll = 0;
        if (state.Pinned || state.AnchorKey == null) _layout.JumpToEnd();
        else
        {
            var index = rows.IndexOfKey(state.AnchorKey);
            if (index < 0) _layout.JumpToEnd(); else _layout.ScrollToRow(index, state.AnchorOffset);
        }
        RebuildEstimates(full: true);
        RecycleAll();
        Schedule();
    }

    /// <summary>主题或字号变了：丢掉所有行控件和量过的行高，下一帧全部重建。</summary>
    public void ResetVisuals()
    {
        _canvas.Children.Clear();
        _realized.Clear();
        _pool.Clear();
        _state.Heights.Clear();
        RebuildEstimates(full: true);
        Schedule();
    }

    public void Clear()
    {
        _rows = null;
        RecycleAll();
        _bar.Visibility = _barVisibility = Visibility.Collapsed;
    }

    /// <summary>模型改了。structural = 行可能增删（重新找锚点那一行的行号）。</summary>
    public void RowsChanged(bool structural)
    {
        if (_rows == null) return;
        if (structural || _estimates.Count != _rows.Count)
        {
            if (!_layout.Pinned && _state.AnchorKey != null) _layout.Rebase(_rows.IndexOfKey(_state.AnchorKey));
            RebuildEstimates();
        }
        Schedule();
    }

    public void ScrollBy(double dy) { _pendingScroll += dy; Schedule(); }
    public void JumpToStart() { _pendingScroll = 0; _layout.JumpToStart(); Schedule(); }
    public void JumpToEnd() { _pendingScroll = 0; _layout.JumpToEnd(); Schedule(); }

    /// <summary>某一行（key）当前顶部在视口里的位置；没摆出来返回 null。</summary>
    public double? TopOf(string key) => _realized.TryGetValue(key, out var el) && el.Root.Visibility == Visibility.Visible ? Canvas.GetTop(el.Root) : null;
    public string? KeyOfRow(int row) => _rows != null && row >= 0 && row < _rows.Count ? _rows.KeyOf(row) : null;

    private void OnWheel(object sender, PointerRoutedEventArgs e)
    {
        var delta = e.GetCurrentPoint(this).Properties.MouseWheelDelta;
        ScrollBy(-delta / 120.0 * 96);
        e.Handled = true;
    }

    private void OnBarScroll(object sender, ScrollEventArgs e)
    {
        if (_barUpdating || _rows == null) return;
        _barValue = e.NewValue; // 用户拖动改了值，缓存跟上
        var (index, offset) = AnchorLayout.Locate(e.NewValue, _rows.Count, _estimateAt);
        if (e.NewValue >= _bar.Maximum - 1) _layout.JumpToEnd(); else _layout.ScrollToRow(index, offset);
        _pendingScroll = 0;
        Schedule();
    }

    private void Schedule()
    {
        if (_scheduled) return;
        _scheduled = true;
        CompositionTarget.Rendering += OnRendering;
    }

    private void OnRendering(object? sender, object e)
    {
        CompositionTarget.Rendering -= OnRendering;
        _scheduled = false;
        var t0 = Stopwatch.GetTimestamp();
        Pass();
        var passMs = Stopwatch.GetElapsedTime(t0).TotalMilliseconds;
        PassMsTotal += passMs;
        if (passMs > PassMsMax) PassMsMax = passMs;
    }

    /// <summary>布局（含随后由它引起的同步工作之前）累计耗时，bench 诊断用。</summary>
    public double PassMsTotal { get; private set; }
    public double PassMsMax { get; private set; }

    private string Key(int row)
    {
        if (!_passKeys.TryGetValue(row, out var key))
        {
            key = _rows!.KeyOf(row);
            _passKeys[row] = key;
        }
        return key;
    }

    /// <summary>量一行：建（或复用）它的控件，Measure 出高度；同宽同内容直接用缓存。</summary>
    private double MeasureRow(int row)
    {
        var key = Key(row);
        var (_, _, block) = _rows!.Row(row);
        var el = Realize(key, block);
        if (_state.Heights.TryGetValue(key, out var c) && c.Width == _width && Equals(c.Block, block)) return c.Height;
        el.Root.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
        var h = Math.Max(1, el.Root.DesiredSize.Height);
        _state.Heights[key] = (_width, block, h);
        if (row < _estimates.Count) _estimates[row] = h;
        return h;
    }

    private RowElement Realize(string key, Block block)
    {
        _used.Add(key);
        var shape = RowFactory.ShapeOf(block.Kind);
        if (_realized.TryGetValue(key, out var el) && el.Shape == shape)
        {
            RowFactory.Configure(el, block, _width, _automationPrefix + key);
            return el;
        }
        if (el != null) Recycle(key, el);
        if (!_pool.TryGetValue(shape, out var stack)) _pool[shape] = stack = new Stack<RowElement>();
        if (stack.Count > 0) el = stack.Pop();
        else
        {
            el = RowFactory.Create(shape);
            _canvas.Children.Add(el.Root);
        }
        el.Root.Visibility = Visibility.Visible;
        RowFactory.Configure(el, block, _width, _automationPrefix + key);
        _realized[key] = el;
        return el;
    }

    private void Recycle(string key, RowElement el)
    {
        _realized.Remove(key);
        el.Root.Visibility = Visibility.Collapsed;
        if (!_pool.TryGetValue(el.Shape, out var stack)) _pool[el.Shape] = stack = new Stack<RowElement>();
        stack.Push(el);
    }

    private void RecycleAll()
    {
        _scratch.Clear();
        foreach (var kv in _realized) _scratch.Add(kv);
        foreach (var (key, el) in _scratch) Recycle(key, el);
        _scratch.Clear();
    }

    private double EstimateAt(int i) => _estimates[i];

    /// <summary>
    /// 滚动条用的行高估计。打开会话时全部估一遍；之后（流式输出、新事件）行只在末尾变：保留前面的估计（含量过的真实高度），
    /// 只重估末尾一段。全量重估 2.8 万行要几十毫秒，每出现一个新段落都做一遍会掉帧（第 1 轮实测：流式时有 2 帧一刷新）。
    /// </summary>
    private void RebuildEstimates(bool full = false)
    {
        if (_rows == null) { _estimates.Resize(0); return; }
        var n = _rows.Count;
        var keep = full ? 0 : Math.Max(0, Math.Min(_estimates.Count, n) - TailWindow);
        _estimates.Resize(n);
        var contentWidth = Math.Max(200, (_width > 0 ? _width : 900) - 2 * RowFactory.SidePadding);
        for (var i = keep; i < n; i++) _estimates[i] = Estimate(_rows.Row(i).Block, contentWidth);
    }

    /// <summary>增量重估时从末尾往前重估多少行（末尾的流式那一项拆出来的行在这个范围里）。</summary>
    private const int TailWindow = 64;

    /// <summary>没量过的行按字数估一个高度（只给滚动条用）。</summary>
    private static double Estimate(Block b, double width)
    {
        var lineHeight = b.Kind == BlockKind.Code ? 19 : 23;
        var charWidth = b.Kind == BlockKind.Code ? 7.8 : 11.5;
        var perLine = Math.Max(10, width / charWidth);
        var lines = 0.0;
        var text = b.Text.AsSpan();
        while (true)
        {
            var nl = text.IndexOf('\n');
            var len = nl < 0 ? text.Length : nl;
            lines += Math.Max(1, Math.Ceiling(len / perLine));
            if (nl < 0) break;
            text = text[(nl + 1)..];
        }
        var chrome = b.Kind switch { BlockKind.Code => 50, BlockKind.UserText => 40, BlockKind.Tool => 20, _ => 8 };
        return lines * lineHeight + chrome;
    }

    private void Pass()
    {
        var sw = Stopwatch.StartNew();
        _passKeys.Clear();
        _used.Clear();
        if (_rows == null || _width <= 0 || _height <= 0) return;
        var count = _rows.Count;
        if (count == 0)
        {
            // 空会话（刚新建）：没有行可摆
            RecycleAll();
            PlacedCount = 0;
            FirstVisibleRow = LastVisibleRow = -1;
            _pendingScroll = 0;
            _state.Pinned = true;
            _state.AnchorKey = null;
            _bar.Visibility = _barVisibility = Visibility.Collapsed;
            LayoutPasses++;
            Arranged?.Invoke();
            return;
        }
        if (_estimates.Count != count) RebuildEstimates();
        if (_pendingScroll != 0)
        {
            // 滚轮平滑：每帧走剩余的 45%，最后几像素一次走完
            var step = Math.Abs(_pendingScroll) < 6 ? _pendingScroll : _pendingScroll * 0.45;
            _pendingScroll -= step;
            _layout.ScrollBy(step, count, _measureRow);
            if (_pendingScroll != 0) Schedule();
        }
        var placed = _layout.Arrange(count, _height, _height * 0.5, _measureRow);
        FirstVisibleRow = -1;
        LastVisibleRow = -1;
        var placedKeys = _placedKeys;
        placedKeys.Clear();
        for (var n = 0; n < placed.Count; n++)
        {
            var p = placed[n];
            var key = Key(p.Index);
            placedKeys.Add(key);
            var el = _realized[key];
            Canvas.SetTop(el.Root, Math.Round(p.Top));
            if (p.Top + p.Height > 0 && p.Top < _height)
            {
                if (FirstVisibleRow < 0) FirstVisibleRow = p.Index;
                LastVisibleRow = p.Index;
            }
        }
        _scratch.Clear();
        foreach (var kv in _realized)
            if (!placedKeys.Contains(kv.Key)) _scratch.Add(kv);
        foreach (var (key, el) in _scratch) Recycle(key, el);
        _scratch.Clear();
        PlacedCount = placed.Count;
        _state.Pinned = _layout.Pinned;
        _state.AnchorKey = Key(_layout.Anchor);
        _state.AnchorOffset = _layout.Offset;
        UpdateBar(count);
        LayoutPasses++;
        LastPassMs = sw.Elapsed.TotalMilliseconds;
        Arranged?.Invoke();
    }

    private void UpdateBar(int count)
    {
        // 贴底时滑块就在最底下，只需要总高：用分块和，O(块数)。不贴底时位置仍按锚点之前逐行加（滚动时才走这里）
        double pos, total;
        if (_layout.Pinned) { pos = 0; total = _estimates.Total; }
        else { pos = _estimates.PrefixSum(Math.Min(_layout.Anchor, count)) + _layout.Offset; total = _estimates.Total; }
        var max = Math.Max(0, total - _height);
        var visibility = max > 0 ? Visibility.Visible : Visibility.Collapsed;
        var value = _layout.Pinned ? max : Math.Min(max, pos);
        // 只设变了的属性：值不变也去设，ScrollBar 每次都会重新布局自己的滑块
        _barUpdating = true;
        if (visibility != _barVisibility) { _bar.Visibility = _barVisibility = visibility; }
        if (max != _barMax) { _bar.Maximum = _barMax = max; _barValue = -1; } // 改最大值可能把 Value 夹住，下一句一定重设
        if (_height != _barViewport) { _bar.ViewportSize = _barViewport = _height; }
        if (_height * 0.9 != _barLarge) { _bar.LargeChange = _barLarge = _height * 0.9; }
        if (value != _barValue) { _bar.Value = _barValue = value; }
        _barUpdating = false;
    }
}
