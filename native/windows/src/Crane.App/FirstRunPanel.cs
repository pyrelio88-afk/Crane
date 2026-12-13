using Crane.Client;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Crane.App;

/// <summary>
/// 首次引导（与网页版同一规则）：① 接入账号或 Key ② 建一个 Bot 或会话 ③ 发出第一条消息。完成与否看 Core 的真实数据；
/// 随时可跳过；做完或跳过后不再出现，记在本机（与 Tauri 版的偏好放在同一个目录，文件 crane-native.json）。第一次检查时已有账号的直接记为完成。
/// </summary>
internal sealed partial class FirstRunPanel : Grid
{
    private readonly MainWindow _w;
    private readonly StackPanel _steps = new() { Spacing = 4 };
    private readonly TextBlock _head = new() { FontSize = 15, FontWeight = FontWeights.SemiBold };
    private readonly Button _skip;
    private readonly Button _close;
    private readonly string _file;
    private FirstRun.State? _state;
    private DispatcherTimerLite? _timer;

    public FirstRunPanel(MainWindow w)
    {
        _w = w;
        _file = Path.Combine(DesktopPrefs.DefaultConfigDir(), "crane-native.json");
        _state = FirstRun.Read(_file);
        Ui.Id(this, "FirstRunGuide", "新手引导");
        Visibility = Visibility.Collapsed;
        HorizontalAlignment = HorizontalAlignment.Right;
        VerticalAlignment = VerticalAlignment.Bottom;
        Margin = new Thickness(0, 0, 20, 90);
        Width = 340;
        var frame = new Border { Padding = new Thickness(16, 12, 16, 14), CornerRadius = new CornerRadius(10), Background = Theme.Card, BorderBrush = Theme.Divider, BorderThickness = new Thickness(1) };
        _skip = Ui.Button("跳过引导", "FirstRunSkip", () => Close(FirstRun.State.Skipped));
        _close = Ui.Button("关闭", "FirstRunClose", () => Close(FirstRun.State.Done));
        _close.Visibility = Visibility.Collapsed;
        var panel = new StackPanel { Spacing = 8 };
        panel.Children.Add(_head);
        panel.Children.Add(_steps);
        panel.Children.Add(Ui.Row(
            Ui.Button("去号池", "FirstRunPool", () => _w.ShowPage(MainWindow.PageKind.Pool)),
            Ui.Button("新建会话", "FirstRunNewSession", () => _w.NewSessionFromGuide()),
            _skip, _close));
        frame.Child = panel;
        Children.Add(frame);
    }

    private bool Watching => _state is null or FirstRun.State.Active;

    public void Start()
    {
        if (!Watching) return;
        _ = RefreshAsync();
        _timer = new DispatcherTimerLite(TimeSpan.FromSeconds(4), () => { if (Watching) _ = RefreshAsync(); else _timer?.Stop(); });
    }

    public async Task RefreshAsync()
    {
        if (!Watching || _w.Host == null) return;
        FirstRun.Facts facts;
        try
        {
            var c = _w.Host.Client;
            using var pool = await c.GetAsync("/api/pool");
            using var bots = await c.GetAsync("/api/bots");
            using var threads = await c.GetAsync("/api/threads");
            facts = FirstRun.FromCore(pool.RootElement, bots.RootElement, threads.RootElement);
        }
        catch (Exception e) when (e is CoreApiException or HttpRequestException or TaskCanceledException) { return; }
        if (_state == null)
        {
            _state = FirstRun.Initial(facts);
            Save(_state.Value);
        }
        if (_state != FirstRun.State.Active) { Visibility = Visibility.Collapsed; return; }
        var steps = FirstRun.Steps(facts);
        var done = steps.Count(s => s.Done);
        var all = done == steps.Count;
        _head.Text = all ? "三步都完成了" : $"三步开始使用 Crane · 还剩 {steps.Count - done} 步";
        _steps.Children.Clear();
        for (var i = 0; i < steps.Count; i++)
        {
            var step = steps[i];
            var text = Ui.Id(new TextBlock
            {
                Text = (step.Done ? "" : $"{i + 1}. ") + step.Title,
                Foreground = step.Done ? Theme.TextSecondary : Theme.Text,
                TextWrapping = TextWrapping.Wrap,
            }, "firstrun:" + step.Id, step.Title + (step.Done ? "（已完成）" : ""));
            _steps.Children.Add(step.Done ? CraneGlyph.Beside(text, Glyph.Done) : text);
        }
        _skip.Visibility = all ? Visibility.Collapsed : Visibility.Visible;
        _close.Visibility = all ? Visibility.Visible : Visibility.Collapsed;
        if (all) Save(FirstRun.State.Done); // 仍显示一次「完成」，直到用户关掉
        Visibility = Visibility.Visible;
    }

    private void Save(FirstRun.State s)
    {
        try { FirstRun.Write(_file, s); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { AppLog.Write($"first-run state: {e.Message}"); }
    }

    private void Close(FirstRun.State s)
    {
        _state = s;
        Save(s);
        _timer?.Stop();
        Visibility = Visibility.Collapsed;
    }
}

/// <summary>界面线程上的简单定时器（Microsoft.UI.Xaml.DispatcherTimer 的薄封装）。</summary>
internal sealed class DispatcherTimerLite
{
    private readonly DispatcherTimer _t = new();

    public DispatcherTimerLite(TimeSpan interval, Action tick)
    {
        _t.Interval = interval;
        _t.Tick += (_, _) => tick();
        _t.Start();
    }

    public void Stop() => _t.Stop();
}
