using Crane.Client.Timeline;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;

namespace Crane.App;

/// <summary>侧栏：会话列表（置顶在前，其余按更新时间）。会话数在几百以内，用普通列表；每行一个按钮，UIA 名称就是标题。</summary>
internal sealed partial class SidebarView : Grid
{
    private readonly StackPanel _list = new() { Spacing = 2, Padding = new Thickness(8, 4, 8, 8) };
    private readonly Dictionary<string, (Button Button, TextBlock Title, TextBlock Status)> _rows = [];
    private readonly TextBlock _empty = new() { Margin = new Thickness(16, 8, 16, 8) }; // 空列表占位（不放说明文字）
    private readonly Button _add = new() { Content = "新建会话", FontSize = 12.5, Padding = new Thickness(10, 4, 10, 5), IsEnabled = false };
    /// <summary>Core 就绪后才能新建。</summary>
    public bool CanCreate { set => _add.IsEnabled = value; }
    private string? _selected;

    public event Action<ThreadInfo>? Selected;
    public event Action? NewSession;
    public IReadOnlyList<ThreadInfo> Threads { get; private set; } = [];
    /// <summary>列表第一次有了会话（冷启动指标用）。</summary>
    public event Action? FirstPopulated;
    private bool _populatedOnce;

    public SidebarView()
    {
        RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        var header = new Grid { Padding = new Thickness(16, 14, 10, 8) };
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        header.Children.Add(new TextBlock { Text = "Crane", FontSize = 18, FontWeight = FontWeights.SemiBold, VerticalAlignment = VerticalAlignment.Center });
        AutomationProperties.SetAutomationId(_add, "NewSession");
        _add.Click += (_, _) => NewSession?.Invoke();
        SetColumn(_add, 1);
        header.Children.Add(_add);
        Children.Add(header);
        var scroll = new ScrollViewer { Content = _list, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
        AutomationProperties.SetAutomationId(scroll, "ThreadList");
        AutomationProperties.SetName(scroll, "会话列表");
        SetRow(scroll, 1);
        Children.Add(scroll);
        _list.Children.Add(_empty);
    }

    public void SetThreads(IReadOnlyList<ThreadInfo> threads)
    {
        var ordered = threads.OrderByDescending(t => t.Pinned).ThenByDescending(t => t.Updated).ToList();
        Threads = ordered;
        var keep = new HashSet<string>(ordered.Select(t => t.Key));
        foreach (var gone in _rows.Keys.Where(k => !keep.Contains(k)).ToList())
        {
            _list.Children.Remove(_rows[gone].Button);
            _rows.Remove(gone);
        }
        _empty.Visibility = ordered.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
        for (var i = 0; i < ordered.Count; i++)
        {
            var t = ordered[i];
            if (!_rows.TryGetValue(t.Key, out var row))
            {
                row = MakeRow();
                _rows[t.Key] = row;
            }
            row.Title.Text = t.Title;
            row.Status.Text = t.Running ? "运行中" : t.PendingApprovals > 0 ? $"待审批 {t.PendingApprovals}" : t.Pinned ? "置顶" : "";
            row.Status.Visibility = row.Status.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
            AutomationProperties.SetName(row.Button, t.Title);
            AutomationProperties.SetAutomationId(row.Button, "thread:" + t.Key);
            var captured = t;
            SetHandler(row.Button, captured);
            var at = _list.Children.IndexOf(row.Button);
            var want = i + 1; // 0 是空列表占位
            if (at != want)
            {
                if (at >= 0) _list.Children.RemoveAt(at);
                _list.Children.Insert(Math.Min(want, _list.Children.Count), row.Button);
            }
            row.Button.Background = t.Key == _selected ? Theme.Subtle : new SolidColorBrush(Microsoft.UI.Colors.Transparent);
        }
        if (!_populatedOnce && ordered.Count > 0)
        {
            _populatedOnce = true;
            FirstPopulated?.Invoke();
        }
    }

    private readonly Dictionary<Button, ThreadInfo> _targets = [];

    private void SetHandler(Button b, ThreadInfo t) => _targets[b] = t;

    private (Button, TextBlock, TextBlock) MakeRow()
    {
        var title = new TextBlock { TextTrimming = TextTrimming.CharacterEllipsis, FontSize = 13.5, MaxLines = 1 };
        var status = new TextBlock { FontSize = 11, Foreground = Theme.TextTertiary };
        var panel = new StackPanel { Spacing = 1 };
        panel.Children.Add(title);
        panel.Children.Add(status);
        var b = new Button
        {
            Content = panel,
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Left,
            Padding = new Thickness(10, 7, 10, 7),
            BorderThickness = new Thickness(0),
            Background = new SolidColorBrush(Microsoft.UI.Colors.Transparent),
        };
        b.Click += (s, _) =>
        {
            if (s is Button btn && _targets.TryGetValue(btn, out var t)) Select(t.Key, raise: true);
        };
        return (b, title, status);
    }

    public void Select(string key, bool raise)
    {
        _selected = key;
        foreach (var (k, row) in _rows) row.Button.Background = k == key ? Theme.Subtle : new SolidColorBrush(Microsoft.UI.Colors.Transparent);
        if (raise && Threads.FirstOrDefault(t => t.Key == key) is { } thread) Selected?.Invoke(thread);
    }
}
