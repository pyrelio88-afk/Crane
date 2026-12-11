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
public sealed partial class MainWindow : Window
{
    internal readonly DispatcherQueue UiQueue;
    internal readonly SidebarView Sidebar = new();
    internal readonly TimelineView Timeline = new();
    internal readonly ComposerView Composer = new();
    private ApprovalBar? _approvals;
    private readonly StackPanel _queue = new() { Spacing = 2, Margin = new Thickness(24, 2, 24, 0), Visibility = Visibility.Collapsed };
    private int _queueVersion;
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
    internal SessionFeed? Feed { get; private set; }
    internal readonly Bench? Bench;
    internal readonly DesktopPrefs Prefs = new();
    internal enum PageKind { Chat, Pool, Bots, Code, Settings, Room }
    private readonly Grid _chat = new();
    private readonly Border _pageHost = new() { Visibility = Visibility.Collapsed };
    private PoolPage? _poolPage;
    private BotsPage? _botsPage;
    private CodePage? _codePage;
    private SettingsPage? _settingsPage;
    private RoomView? _roomView;
    private FirstRunPanel? _firstRun;
    internal PageKind Page { get; private set; } = PageKind.Chat;
    /// <summary>最多同时留几个会话在内存里（切回来不用重新读）。</summary>
    private const int FeedCache = 4;

    public MainWindow()
    {
        UiQueue = DispatcherQueue.GetForCurrentThread();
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
        if (!UiQueue.TryEnqueue(() => a())) AppLog.Write("dispatcher refused a work item");
    }

    private void BuildLayout()
    {
        _root.Background = Theme.Window;
        _root.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(280) });
        _root.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1) });
        _root.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

        var left = new Grid { Background = Theme.Layer };
        left.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        left.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        left.Children.Add(Sidebar);
        var footer = new StackPanel { Padding = new Thickness(12, 6, 12, 12), Spacing = 6 };
        AutomationProperties.SetAutomationId(_phone, "PhoneAccess");
        AutomationProperties.SetName(_phone, "手机连接");
        var nav = new Grid { ColumnSpacing = 4, RowSpacing = 4 };
        nav.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        nav.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        nav.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        nav.RowDefinitions.Add(new RowDefinition());
        nav.RowDefinitions.Add(new RowDefinition());
        var navItems = new (string Text, string Id, Action Go)[]
        {
            ("号池", "NavPool", () => ShowPage(PageKind.Pool)),
            ("Bot", "NavBots", () => ShowPage(PageKind.Bots)),
            ("代码", "NavCode", () => ShowPage(PageKind.Code)),
            ("群聊", "NewRoom", () => _ = NewRoomAsync()),
            ("设置", "NavSettings", () => ShowPage(PageKind.Settings)),
        };
        for (var i = 0; i < navItems.Length; i++)
        {
            var (text, id, go) = navItems[i];
            var b = Ui.Button(text, id, go);
            b.HorizontalAlignment = HorizontalAlignment.Stretch;
            b.Padding = new Thickness(4, 4, 4, 5);
            b.FontSize = 12.5;
            if (id == "NewRoom") AutomationProperties.SetName(b, "新建群聊");
            Grid.SetColumn(b, i % 3);
            Grid.SetRow(b, i / 3);
            nav.Children.Add(b);
        }
        footer.Children.Add(nav);
        footer.Children.Add(_phone);
        Grid.SetRow(footer, 1);
        left.Children.Add(footer);
        _root.Children.Add(left);

        var divider = new Border { Background = Theme.Divider };
        Grid.SetColumn(divider, 1);
        _root.Children.Add(divider);

        var main = _chat;
        main.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        main.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        main.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        main.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        main.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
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
        _approvals = new ApprovalBar(DecideApprovalAsync);
        Grid.SetRow(_approvals, 3);
        main.Children.Add(_approvals);
        Grid.SetRow(_queue, 4);
        main.Children.Add(_queue);
        AutomationProperties.SetAutomationId(_queue, "QueueStrip");
        Grid.SetRow(Composer, 5);
        main.Children.Add(Composer);
        var area = new Grid();
        area.Children.Add(main);
        area.Children.Add(_pageHost);
        _firstRun = new FirstRunPanel(this);
        area.Children.Add(_firstRun);
        Grid.SetColumn(area, 2);
        _root.Children.Add(area);

        Composer.InputEnabled = false;
        Sidebar.Selected += t => _ = (t.Kind == "room" ? OpenRoomAsync(t) : OpenThreadAsync(t));
        Sidebar.NewSession += () => _ = NewSessionAsync();
        Composer.Send += text => _ = SendAsync(text);
        Composer.Stop += () => { if (Feed != null) _ = Feed.CancelAsync(); };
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
        _placeholder.Text = "";
        Sidebar.CanCreate = true;
        RestartBus();
        await RefreshThreadsAsync();
        if (Bench == null)
        {
            await LoadAppearanceAsync();
            _firstRun?.Start();
        }
        Bench?.OnCoreReady();
    }

    private void RestartBus()
    {
        _bus?.Dispose();
        if (Host == null) return;
        _bus = new EventBus(Host.Client, Post);
        _bus.Event += (type, data) =>
        {
            if (type is "thread_updated" or "turn_state" or "approval_updated" or "projects_updated") QueueRefresh();
            if (type is "turn_queue_updated" or "turn_state") _ = RefreshQueueAsync();
            if (type == "settings_updated" && Bench == null) _ = LoadAppearanceAsync();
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
            if (Feed != null && threads.FirstOrDefault(t => t.Key == Feed.Thread.Key) is { } t)
            {
                Feed.Thread = t;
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
        ShowChat();
        Sidebar.Select(thread.Key, raise: false);
        _title.Text = thread.Title;
        _subtitle.Text = "";
        if (Feed != null) Feed.Changed -= OnFeedChanged;
        if (!_feeds.TryGetValue(thread.Key, out var entry))
        {
            var feed = new SessionFeed(Host.Client, thread, Post);
            entry = (feed, new TimelineViewState());
            _feeds[thread.Key] = entry;
        }
        Touch(thread.Key);
        Feed = entry.Feed;
        Feed.Changed += OnFeedChanged;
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
            if (Feed != entry.Feed) return; // 读的时候用户又点了别的
        }
        _placeholder.Visibility = Visibility.Collapsed;
        Timeline.Show(entry.Feed.Rows, entry.State, "row:");
        _approvals?.Update(entry.Feed.Model);
        UpdateHeader();
        _ = RefreshQueueAsync();
    }

    /// <summary>审批：POST /api/approvals/:id（scope once，与网页版默认一致）。决定后的 approval_decision 事件从会话流回来，审批条随之收起。</summary>
    private async Task DecideApprovalAsync(string requestId, bool allow)
    {
        if (Host == null) return;
        try
        {
            using var _ = await Host.Client.PostAsync("/api/approvals/" + CoreClient.Escape(requestId), JsonBody.Object(("allow", allow), ("scope", "once")));
        }
        catch (CoreApiException e) { ShowInfo(e.Message); }
        catch (HttpRequestException e) { ShowInfo("连不上 Crane Core：" + e.Message); }
        _approvals?.Update(Feed?.Model);
    }

    /// <summary>排队 / 插话中的消息（GET …/queue），显示在输入区上方，可撤回。</summary>
    private async Task RefreshQueueAsync()
    {
        var feed = Feed;
        var version = ++_queueVersion;
        if (Host == null || feed?.Thread.SessionPath == null) { _queue.Children.Clear(); _queue.Visibility = Visibility.Collapsed; return; }
        try
        {
            using var doc = await Host.Client.GetAsync(feed.Thread.SessionPath + "/queue");
            if (version != _queueVersion || Feed != feed) return;
            _queue.Children.Clear();
            if (doc.RootElement.Arr("items") is { } items)
            {
                foreach (var item in items.EnumerateArray())
                {
                    var id = item.Str("id");
                    var text = item.Str("text") ?? "";
                    var steer = item.Bool("steer") == true;
                    var status = item.Str("status");
                    var line = new Grid { ColumnSpacing = 8 };
                    line.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
                    line.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
                    var label = new TextBlock
                    {
                        Text = (status == "failed" ? "发送失败：" : steer ? "插话：" : "排队中：") + text.Replace("\n", " "),
                        FontSize = 12.5,
                        Foreground = status == "failed" ? Theme.Critical : Theme.TextSecondary,
                        TextTrimming = TextTrimming.CharacterEllipsis,
                        VerticalAlignment = VerticalAlignment.Center,
                    };
                    line.Children.Add(label);
                    if (id != null)
                    {
                        var captured = id;
                        var remove = Ui.Button("撤回", "QueueRemove:" + id, () => _ = RemoveQueuedAsync(feed, captured));
                        Grid.SetColumn(remove, 1);
                        line.Children.Add(remove);
                    }
                    _queue.Children.Add(line);
                }
            }
            _queue.Visibility = _queue.Children.Count == 0 ? Visibility.Collapsed : Visibility.Visible;
        }
        catch (Exception e) when (e is CoreApiException or HttpRequestException or TaskCanceledException or System.Text.Json.JsonException)
        {
            AppLog.Write($"queue: {e.GetType().Name}");
        }
    }

    private async Task RemoveQueuedAsync(SessionFeed feed, string id)
    {
        if (Host == null || feed.Thread.SessionPath == null) return;
        try { using var _ = await Host.Client.DeleteAsync(feed.Thread.SessionPath + "/queue/" + CoreClient.Escape(id)); }
        catch (CoreApiException e) { ShowInfo(e.Message); }
        catch (HttpRequestException e) { ShowInfo("连不上 Crane Core：" + e.Message); }
        await RefreshQueueAsync();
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
        _approvals?.Update(Feed?.Model);
    }

    private void UpdateHeader()
    {
        if (Feed == null) return;
        Composer.Running = Feed.Running;
        _subtitle.Text = (Feed.Running ? "运行中 · " : "") + $"{Feed.Model.Count} 项";
    }

    internal async Task SendAsync(string text)
    {
        var feed = Feed;
        if (feed == null) return;
        try
        {
            // 这一轮还在跑：与网页版一样排进队列（能插话时 Core 会当作插话），不再报 409「already running」
            if (feed.Running && Host != null && feed.Thread.SessionPath != null)
            {
                using var _ = await Host.Client.PostAsync(feed.Thread.SessionPath + "/queue", JsonBody.Object(("text", text), ("steer", true)));
                await RefreshQueueAsync();
                return;
            }
            await feed.SendAsync(text);
        }
        catch (CoreApiException e) when (e.Status == 409 && Host != null && feed.Thread.SessionPath != null)
        {
            // 运行状态还没同步到界面：Core 说正在运行，就改排队列
            try
            {
                using var _ = await Host.Client.PostAsync(feed.Thread.SessionPath + "/queue", JsonBody.Object(("text", text), ("steer", true)));
                await RefreshQueueAsync();
            }
            catch (CoreApiException q) { ShowInfo(q.Message); Composer.RestoreDraft(text); }
            catch (HttpRequestException) { ShowInfo("发送失败：连不上 Crane Core"); Composer.RestoreDraft(text); }
        }
        catch (CoreApiException e) { ShowInfo(e.Message); Composer.RestoreDraft(text); }
        catch (HttpRequestException e) { ShowInfo("发送失败：" + e.Message); Composer.RestoreDraft(text); }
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

    internal async Task SetPhoneAccessAsync(bool on)
    {
        if (Host == null) return;
        _phoneUpdating = true;
        _phone.IsOn = on;
        _phoneUpdating = false;
        _settingsPage?.PhoneChanged(on);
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

    private void ShowChat()
    {
        Page = PageKind.Chat;
        _pageHost.Visibility = Visibility.Collapsed;
        _chat.Visibility = Visibility.Visible;
        _roomView?.Close();
    }

    /// <summary>主区换成某个页面（号池、Bot、代码、设置、群聊）。Bot 页的网页视图留着（切回来不用重新加载）。</summary>
    internal void ShowPage(PageKind kind)
    {
        if (Host == null) return;
        if (kind == PageKind.Chat) { ShowChat(); return; }
        if (kind != PageKind.Room) _roomView?.Close();
        UIElement page;
        Func<Task>? refresh = null;
        switch (kind)
        {
            case PageKind.Pool: page = _poolPage ??= new PoolPage(this); refresh = _poolPage.RefreshAsync; break;
            case PageKind.Bots: page = _botsPage ??= new BotsPage(this); refresh = _botsPage.RefreshAsync; break;
            case PageKind.Code: page = _codePage ??= new CodePage(this); refresh = _codePage.RefreshAsync; break;
            case PageKind.Settings: page = _settingsPage ??= new SettingsPage(this); refresh = _settingsPage.RefreshAsync; break;
            default: page = _roomView ??= new RoomView(this); break;
        }
        Page = kind;
        _pageHost.Child = page;
        _pageHost.Visibility = Visibility.Visible;
        _chat.Visibility = Visibility.Collapsed;
        if (refresh != null) _ = refresh();
    }

    private async Task OpenRoomAsync(ThreadInfo thread)
    {
        Sidebar.Select(thread.Key, raise: false);
        ShowPage(PageKind.Room);
        await _roomView!.OpenAsync(thread);
    }

    private async Task NewRoomAsync()
    {
        if (Host == null) return;
        try
        {
            var id = await RoomView.CreateAsync(this, _root.XamlRoot);
            if (id == null) return;
            await RefreshThreadsAsync();
            if (Sidebar.Threads.FirstOrDefault(t => t.Kind == "room" && t.Id == id) is { } t) await OpenRoomAsync(t);
            _ = _firstRun?.RefreshAsync();
        }
        catch (Exception e) when (e is CoreApiException or HttpRequestException)
        {
            ShowInfo("新建群聊失败：" + e.Message);
        }
    }

    internal void OnPoolChanged() => _ = _firstRun?.RefreshAsync();
    internal void OnBotsChanged() => _ = _firstRun?.RefreshAsync();
    internal void NewSessionFromGuide() => _ = NewSessionAsync();

    private async Task LoadAppearanceAsync()
    {
        if (Host == null) return;
        try
        {
            using var doc = await Host.Client.GetAsync("/api/settings");
            ApplyAppearance(CoreSettings.Parse(doc.RootElement));
        }
        catch (Exception e) when (e is CoreApiException or HttpRequestException or TaskCanceledException) { AppLog.Write($"settings: {e.GetType().Name}"); }
    }

    /// <summary>设置里的主题与字号：整个窗口换主题，对话区自绘的行全部按新主题、新字号重建。</summary>
    internal void ApplyAppearance(CoreSettings s)
    {
        var mode = s.Theme switch { "light" => ElementTheme.Light, "dark" => ElementTheme.Dark, _ => ElementTheme.Default };
        if (mode == Theme.Mode && Math.Abs(Theme.BodySize - Math.Clamp(s.FontSize - 0.5, 11.5, 19.5)) < 0.01) return;
        Theme.Set(mode, s.FontSize);
        _root.RequestedTheme = mode;
        _root.Background = Theme.Window;
        foreach (var (_, state) in _feeds.Values) state.Heights.Clear();
        Timeline.ResetVisuals();
        Sidebar.SetThreads(Sidebar.Threads);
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
        _botsPage?.CloseAll();
        _roomView?.Close();
        _bus?.Dispose();
        foreach (var (feed, _) in _feeds.Values) feed.Dispose();
        var host = Host;
        if (host != null) Task.Run(() => host.StopAsync()).Wait(TimeSpan.FromSeconds(8));
    }
}
