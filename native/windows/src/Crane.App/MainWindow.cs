using System.Diagnostics;
using Crane.Client;
using Crane.Client.Timeline;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace Crane.App;

/// <summary>
/// 主窗口：左侧会话列表，右侧对话区 + 输入区。所有界面都在这一个窗口里（多窗口有内存泄漏，microsoft-ui-xaml#9063）。
/// 启动：单 Core 检查 → 拉起 Core → 握手 → 拉会话列表 → 接全局事件流。
/// </summary>
public sealed class MainWindow : Window
{
    internal readonly DispatcherQueue Dispatcher;
    internal readonly SidebarView Sidebar = new();
    internal readonly TimelineView Timeline = new();
    internal readonly ComposerView Composer = new();
    private readonly TextBlock _title = new() { FontSize = 15, FontWeight = FontWeights.SemiBold, TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = VerticalAlignment.Center };
    private readonly TextBlock _subtitle = new() { FontSize = 12, Foreground = Theme.TextTertiary, VerticalAlignment = VerticalAlignment.Center };
    private readonly InfoBar _info = new() { IsClosable = true, IsOpen = false, Margin = new Thickness(16, 8, 16, 0) };
    private readonly TextBlock _placeholder = new() { Text = "正在启动 Crane Core…", Foreground = Theme.TextTertiary, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };
    private readonly ToggleSwitch _phone = new() { OnContent = "手机连接：开", OffContent = "手机连接：关", FontSize = 12 };
    private readonly Grid _root = new();
    private readonly Dictionary<string, (SessionFeed Feed, TimelineViewState State)> _feeds = [];
    private readonly LinkedList<string> _recent = new();
    private EventBus? _bus;
    private bool _refreshQueued;
    private bool _phoneUpdating;

    internal CoreHost? Host { get; private set; }
    internal SessionFeed? Current { get; private set; }
    internal readonly Bench? Bench;
    internal readonly DesktopPrefs Prefs = new();
    /// <summary>最多同时留几个会话在内存里（切回来不用重新读）。</summary>
    private const int FeedCache = 4;

    public MainWindow()
    {
        Dispatcher = DispatcherQueue.GetForCurrentThread();
        Title = "Crane";
        Bench = Bench.FromEnvironment(this);
        BuildLayout();
        Content = _root;
        try { AppWindow.ResizeClient(new Windows.Graphics.SizeInt32(1340, 880)); } catch (Exception e) { AppLog.Write($"resize: {e.Message}"); }
        Bench?.OnWindowCreated();
        _root.Loaded += async (_, _) => await StartAsync();
        Closed += OnClosed;
    }

    internal void Post(Action a)
    {
        if (!Dispatcher.TryEnqueue(() => a())) AppLog.Write("dispatcher refused a work item");
    }

    private void BuildLayout()
    {
        _root.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(280) });
        _root.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1) });
        _root.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

        var left = new Grid { Background = Theme.Layer };
        left.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        left.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        left.Children.Add(Sidebar);
        var footer = new StackPanel { Padding = new Thickness(16, 6, 16, 12) };
        AutomationProperties.SetAutomationId(_phone, "PhoneAccess");
        AutomationProperties.SetName(_phone, "手机连接");
        footer.Children.Add(_phone);
        Grid.SetRow(footer, 1);
        left.Children.Add(footer);
        _root.Children.Add(left);

        var divider = new Border { Background = Theme.Divider };
        Grid.SetColumn(divider, 1);
        _root.Children.Add(divider);

        var main = new Grid();
        main.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        main.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        main.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        main.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        var header = new Grid { Padding = new Thickness(24, 12, 16, 10), ColumnSpacing = 8 };
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var titles = new StackPanel { Spacing = 1 };
        titles.Children.Add(_title);
        titles.Children.Add(_subtitle);
        AutomationProperties.SetAutomationId(_title, "ThreadTitle");
        header.Children.Add(titles);
        var top = new Button { Content = "最早", FontSize = 12 };
        var bottom = new Button { Content = "最新", FontSize = 12 };
        AutomationProperties.SetAutomationId(top, "JumpToStart");
        AutomationProperties.SetName(top, "跳到最早");
        AutomationProperties.SetAutomationId(bottom, "JumpToEnd");
        AutomationProperties.SetName(bottom, "回到最新");
        top.Click += (_, _) => Timeline.JumpToStart();
        bottom.Click += (_, _) => Timeline.JumpToEnd();
        Grid.SetColumn(top, 1);
        Grid.SetColumn(bottom, 2);
        header.Children.Add(top);
        header.Children.Add(bottom);
        main.Children.Add(header);
        Grid.SetRow(_info, 1);
        main.Children.Add(_info);
        Grid.SetRow(Timeline, 2);
        main.Children.Add(Timeline);
        Grid.SetRow(_placeholder, 2);
        main.Children.Add(_placeholder);
        Grid.SetRow(Composer, 3);
        main.Children.Add(Composer);
        Grid.SetColumn(main, 2);
        _root.Children.Add(main);

        Composer.InputEnabled = false;
        Sidebar.Selected += t => _ = OpenThreadAsync(t);
        Sidebar.NewSession += () => _ = NewSessionAsync();
        Composer.Send += text => _ = SendAsync(text);
        Composer.Stop += () => { if (Current != null) _ = Current.CancelAsync(); };
        _phone.Toggled += (_, _) => { if (!_phoneUpdating) _ = SetPhoneAccessAsync(_phone.IsOn); };
    }

    internal void ShowInfo(string message, InfoBarSeverity severity = InfoBarSeverity.Error, string? title = null)
    {
        _info.Severity = severity;
        _info.Title = title ?? (severity == InfoBarSeverity.Error ? "出错了" : "");
        _info.Message = message;
        _info.IsOpen = true;
    }

    private async Task StartAsync()
    {
        var phone = Prefs.PhoneAccess;
        _phoneUpdating = true;
        _phone.IsOn = phone;
        _phoneUpdating = false;
        Host = new CoreHost(new CoreHostOptions { PhoneAccess = phone, Port = 7788 });
        Host.Restarted += () => Post(() => { _ = RefreshThreadsAsync(); foreach (var (f, _) in _feeds.Values) { f.StopLive(); f.StartLive(); } RestartBus(); });
        Host.Exited += code => Post(() => ShowInfo($"Crane Core 意外退出了（{code}）。下一次请求时会自动重新启动。", InfoBarSeverity.Warning, "Core 已退出"));
        try
        {
            var sw = Stopwatch.StartNew();
            await Task.Run(() => Host.StartAsync());
            Bench?.Mark("coreReadyMs", sw.ElapsedMilliseconds);
        }
        catch (CoreInUseException e)
        {
            _placeholder.Text = e.Message;
            ShowInfo(e.Message, InfoBarSeverity.Error, "已有一个 Crane 在运行");
            Bench?.Fail("core_in_use", e.Message);
            if (Bench == null) await ShowDialogAsync("已有一个 Crane 在运行", e.Message);
            return;
        }
        catch (Exception e) when (e is CoreStartException or CoreApiException or HttpRequestException)
        {
            _placeholder.Text = "Crane Core 没能启动。";
            ShowInfo(e.Message, InfoBarSeverity.Error, "Crane Core 没能启动");
            Bench?.Fail("core_start", e.Message);
            return;
        }
        _placeholder.Text = "从左侧选一个会话，或新建一个。";
        RestartBus();
        await RefreshThreadsAsync();
        Bench?.OnCoreReady();
    }

    private void RestartBus()
    {
        _bus?.Dispose();
        if (Host == null) return;
        _bus = new EventBus(Host.Client, Post);
        _bus.Event += (type, _) =>
        {
            if (type is "thread_updated" or "turn_state" or "approval_updated" or "projects_updated") QueueRefresh();
        };
        _bus.Reconnected += QueueRefresh;
        _bus.Start();
    }

    private void QueueRefresh()
    {
        if (_refreshQueued) return;
        _refreshQueued = true;
        _ = Task.Delay(250).ContinueWith(_ => Post(() => { _refreshQueued = false; _ = RefreshThreadsAsync(); }));
    }

    internal async Task RefreshThreadsAsync()
    {
        if (Host == null) return;
        try
        {
            using var doc = await Host.Client.GetAsync("/api/threads");
            var threads = ThreadInfo.ParseList(doc.RootElement);
            Sidebar.SetThreads(threads);
            if (Current != null && threads.FirstOrDefault(t => t.Key == Current.Thread.Key) is { } t)
            {
                Current.Thread = t;
                _title.Text = t.Title;
            }
        }
        catch (Exception e) when (e is CoreApiException or HttpRequestException or TaskCanceledException)
        {
            ShowInfo("读取会话列表失败：" + e.Message);
        }
    }

    /// <summary>打开一个会话：已在内存里的直接换上（恢复滚动位置）；否则读完全部页再显示。返回时第一次布局已经排好。</summary>
    internal async Task OpenThreadAsync(ThreadInfo thread)
    {
        if (Host == null || thread.SessionPath == null) return;
        Sidebar.Select(thread.Key, raise: false);
        _title.Text = thread.Title;
        _subtitle.Text = "";
        if (Current != null) Current.Changed -= OnFeedChanged;
        if (!_feeds.TryGetValue(thread.Key, out var entry))
        {
            var feed = new SessionFeed(Host.Client, thread, Post);
            entry = (feed, new TimelineViewState());
            _feeds[thread.Key] = entry;
        }
        Touch(thread.Key);
        Current = entry.Feed;
        Current.Changed += OnFeedChanged;
        Composer.InputEnabled = true;
        if (!entry.Feed.Loaded)
        {
            Timeline.Clear();
            _placeholder.Text = "正在读取会话…";
            _placeholder.Visibility = Visibility.Visible;
            try
            {
                await entry.Feed.LoadAsync(CancellationToken.None);
            }
            catch (Exception e) when (e is CoreApiException or HttpRequestException or TimelineSyncException or TaskCanceledException)
            {
                ShowInfo("读取会话失败：" + e.Message);
                return;
            }
            entry.Feed.StartLive();
            if (Current != entry.Feed) return; // 读的时候用户又点了别的
        }
        _placeholder.Visibility = Visibility.Collapsed;
        Timeline.Show(entry.Feed.Rows, entry.State, "row:");
        UpdateHeader();
    }

    private void Touch(string key)
    {
        _recent.Remove(key);
        _recent.AddFirst(key);
        while (_recent.Count > FeedCache)
        {
            var old = _recent.Last!.Value;
            _recent.RemoveLast();
            if (_feeds.Remove(old, out var gone)) gone.Feed.Dispose();
        }
    }

    private void OnFeedChanged(TimelineChange change)
    {
        Timeline.RowsChanged(change.Structural);
        UpdateHeader();
    }

    private void UpdateHeader()
    {
        if (Current == null) return;
        Composer.Running = Current.Running;
        _subtitle.Text = (Current.Running ? "运行中 · " : "") + $"{Current.Model.Count} 项";
    }

    internal async Task SendAsync(string text)
    {
        if (Current == null) return;
        try { await Current.SendAsync(text); }
        catch (CoreApiException e) { ShowInfo(e.Message); }
        catch (HttpRequestException e) { ShowInfo("发送失败：" + e.Message); }
    }

    private async Task NewSessionAsync()
    {
        if (Host == null) return;
        try
        {
            using var doc = await Host.Client.PostAsync("/api/roles/coder/sessions", JsonBody.Object(("greet", false)));
            var id = doc.RootElement.Str("id");
            await RefreshThreadsAsync();
            if (id != null && Sidebar.Threads.FirstOrDefault(t => t.Id == id) is { } t) await OpenThreadAsync(t);
            else if (id != null) await OpenThreadAsync(new ThreadInfo("dm", "coder/" + id, "coder", id, "新会话", 0, false, null, 0, false, false, null));
            Composer.FocusInput();
        }
        catch (Exception e) when (e is CoreApiException or HttpRequestException)
        {
            ShowInfo("新建会话失败：" + e.Message);
        }
    }

    private async Task SetPhoneAccessAsync(bool on)
    {
        if (Host == null) return;
        try
        {
            Prefs.SetPhoneAccess(on); // 与 Tauri 版共用的那份设置
            await Task.Run(() => Host.SetPhoneAccessAsync(on));
            ShowInfo(on ? "手机连接已打开（局域网 HTTP）。在设置里出配对码给手机。" : "手机连接已关闭。", InfoBarSeverity.Informational, "手机连接");
        }
        catch (Exception e) when (e is CoreStartException or CoreInUseException or IOException or UnauthorizedAccessException)
        {
            ShowInfo("切换手机连接失败：" + e.Message);
        }
    }

    private async Task ShowDialogAsync(string title, string message)
    {
        try
        {
            var dialog = new ContentDialog { Title = title, Content = message, CloseButtonText = "知道了", XamlRoot = _root.XamlRoot };
            await dialog.ShowAsync();
        }
        catch (Exception e) { AppLog.Write($"dialog: {e.Message}"); }
    }

    private void OnClosed(object sender, WindowEventArgs args)
    {
        _bus?.Dispose();
        foreach (var (feed, _) in _feeds.Values) feed.Dispose();
        var host = Host;
        if (host != null) Task.Run(() => host.StopAsync()).Wait(TimeSpan.FromSeconds(8));
    }
}
