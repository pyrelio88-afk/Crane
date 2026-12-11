using System.Text.Json;
using Crane.Client;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.Web.WebView2.Core;

namespace Crane.App;

/// <summary>
/// Bot 页：左边 Bot 列表，右边选中的 Bot。网页 Bot 的页面是主界面里唯一的 WebView2：
/// 每个分区（Bot 自己的 persist:crane-bot-&lt;id&gt;，或它绑定账号的分区）一个独立的用户数据目录 = 独立的 CoreWebView2Environment；
/// 有专用代理时代理参数只加在这个环境上（--proxy-server，不做本机中转），代理的用户名密码只回答代理自己的认证请求；
/// 带认证的 SOCKS5、取不到代理设置、分区不是这个 Bot 的，一律停止加载（不回落到系统代理或本机网络）。
/// </summary>
internal sealed partial class BotsPage : Grid
{
    private readonly MainWindow _w;
    private readonly InfoBar _info = Ui.Info("BotsInfo");
    private readonly StackPanel _list = new() { Spacing = 2 };
    private readonly Grid _stage = new();
    private readonly TextBlock _stageTitle = Ui.Id(new TextBlock { FontSize = 16, FontWeight = FontWeights.SemiBold, TextTrimming = TextTrimming.CharacterEllipsis }, "BotTitle");
    private readonly TextBlock _status = Ui.Id(Ui.Muted(""), "BotStatus");
    private readonly Dictionary<string, BotView> _views = [];
    private readonly LinkedList<string> _recent = new();
    private string? _selected;
    /// <summary>同时保留几个网页 Bot（其余休眠：关掉 WebView2，下次打开再建）。</summary>
    private const int LiveViews = 3;

    private sealed record BotView(WebView2 View, BotProxy? Proxy, string DataDir);

    public BotsPage(MainWindow w)
    {
        _w = w;
        ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(260) });
        ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

        var left = new StackPanel { Spacing = 6, Padding = new Thickness(16, 18, 12, 12) };
        left.Children.Add(Ui.Title("Bot"));
        left.Children.Add(_info);
        left.Children.Add(Ui.Id(new ScrollViewer { Content = _list, MaxHeight = 520 }, "BotList", "Bot 列表"));
        left.Children.Add(Ui.Button("添加网页 Bot", "BotAdd", () => _ = AddAsync()));
        Children.Add(left);

        var right = new Grid { Padding = new Thickness(12, 18, 16, 12), RowSpacing = 6 };
        right.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        right.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        right.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        right.Children.Add(Ui.Row(_stageTitle,
            Ui.Button("后退", "BotBack", () => Current()?.CoreWebView2?.GoBack()),
            Ui.Button("前进", "BotForward", () => Current()?.CoreWebView2?.GoForward()),
            Ui.Button("刷新", "BotReload", () => Current()?.CoreWebView2?.Reload())));
        SetRow(_status, 1);
        right.Children.Add(_status);
        SetRow(_stage, 2);
        right.Children.Add(_stage);
        SetColumn(right, 1);
        Children.Add(right);
    }

    private WebView2? Current() => _selected != null && _views.TryGetValue(_selected, out var v) ? v.View : null;

    /// <summary>网页 Bot 的浏览器数据放哪（CRANE_NATIVE_WEBVIEW_DIR 可改，测试用）。</summary>
    private static string DataRoot()
    {
        var env = Environment.GetEnvironmentVariable("CRANE_NATIVE_WEBVIEW_DIR");
        if (!string.IsNullOrEmpty(env)) return env;
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Crane", "bots");
    }

    public Task RefreshAsync() => Ui.Guard(_info, async () =>
    {
        using var doc = await _w.Host!.Client.GetAsync("/api/bots");
        var bots = doc.RootElement.Arr("bots") is { } a ? a : doc.RootElement;
        _list.Children.Clear();
        if (bots.ValueKind != JsonValueKind.Array) return;
        foreach (var b in bots.EnumerateArray())
        {
            var id = b.Str("id");
            if (id == null) continue;
            var name = b.Str("name") ?? id;
            var transport = b.Str("transport") ?? "";
            var label = new StackPanel();
            label.Children.Add(new TextBlock { Text = name, FontSize = 13.5, TextTrimming = TextTrimming.CharacterEllipsis });
            label.Children.Add(Ui.Muted(transport == "webview" ? (b.Bool("webProxyProtected") == true ? "网页 · 专用代理" : "网页") : transport));
            var button = Ui.Id(new Button { Content = label, HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Left, BorderThickness = new Thickness(0) }, "bot:" + id, name);
            button.Click += (_, _) => _ = OpenAsync(id, name, transport);
            _list.Children.Add(button);
        }
    });

    private async Task AddAsync()
    {
        var name = Ui.Id(new TextBox { Header = "名称" }, "BotNewName", "名称");
        var url = Ui.Id(new TextBox { Header = "网页地址", PlaceholderText = "https://" }, "BotNewUrl", "网页地址");
        var proxy = Ui.Id(new TextBox { Header = "专用代理（可不填）", PlaceholderText = "http://用户名:密码@主机:端口" }, "BotNewProxy", "专用代理");
        var panel = new StackPanel { Spacing = 8, MinWidth = 360 };
        panel.Children.Add(name);
        panel.Children.Add(url);
        panel.Children.Add(proxy);
        var dialog = new ContentDialog { Title = "添加网页 Bot", Content = panel, PrimaryButtonText = "添加", CloseButtonText = "取消", XamlRoot = XamlRoot };
        if (await dialog.ShowAsync() != ContentDialogResult.Primary) return;
        await Ui.Guard(_info, async () =>
        {
            var fields = new List<(string, object?)> { ("name", name.Text.Trim()), ("transport", "webview"), ("url", url.Text.Trim()) };
            if (proxy.Text.Trim().Length > 0) fields.Add(("proxyUrl", proxy.Text.Trim()));
            using var doc = await _w.Host!.Client.PostAsync("/api/bots", JsonBody.Object([.. fields]));
            await RefreshAsync();
            if (doc.RootElement.Str("id") is { } id) await OpenAsync(id, doc.RootElement.Str("name") ?? id, "webview");
            _w.OnBotsChanged();
        });
    }

    private void Status(string text) => _status.Text = text;

    private async Task OpenAsync(string id, string name, string transport)
    {
        _selected = id;
        _stageTitle.Text = name;
        foreach (var (k, v) in _views) v.View.Visibility = k == id ? Visibility.Visible : Visibility.Collapsed;
        if (transport != "webview") { Status("这个 Bot 不是网页 Bot。"); return; }
        if (_views.ContainsKey(id)) { Touch(id); Status("已加载"); return; }
        Status("正在准备…");
        try
        {
            var view = await CreateAsync(id);
            if (view == null) return;
            _views[id] = view;
            Touch(id);
            view.View.Visibility = _selected == id ? Visibility.Visible : Visibility.Collapsed;
        }
        catch (CoreApiException e) { Status(e.Message); }
        catch (HttpRequestException e) { Status("连不上 Crane Core：" + e.Message); }
        catch (Exception e) when (e is System.Runtime.InteropServices.COMException or InvalidOperationException or UnauthorizedAccessException)
        {
            AppLog.Write($"bot view {id}: {e.GetType().Name}: {e.Message}");
            Status(BotProxy.SetupFailure);
        }
    }

    private void Touch(string id)
    {
        _recent.Remove(id);
        _recent.AddFirst(id);
        while (_recent.Count > LiveViews)
        {
            var old = _recent.Last!.Value;
            _recent.RemoveLast();
            if (_views.Remove(old, out var gone)) { _stage.Children.Remove(gone.View); gone.View.Close(); }
        }
    }

    private async Task<BotView?> CreateAsync(string botId)
    {
        var client = _w.Host!.Client;
        using var session = await client.GetAsync($"/api/bots/{CoreClient.Escape(botId)}/web-session");
        var s = session.RootElement;
        var url = s.Str("url");
        var partition = s.Str("partition") ?? "";
        var proxyPath = s.Str("proxyPath");
        if (url == null || !Uri.TryCreate(url, UriKind.Absolute, out var start) || start.Scheme is not ("http" or "https") || !string.IsNullOrEmpty(start.UserInfo))
        {
            Status("这个 Bot 的网页地址无效。");
            return null;
        }
        if (!BotPartition.Allowed(botId, partition, s.Str("accountId")))
        {
            Status("这个 Bot 的浏览器分区不对，已停止加载。");
            return null;
        }
        BotProxy? proxy = null;
        string? args = null;
        if (proxyPath != null)
        {
            if (!proxyPath.StartsWith("/api/bots/", StringComparison.Ordinal) && !proxyPath.StartsWith("/api/bot-accounts/", StringComparison.Ordinal) || !proxyPath.EndsWith("/desktop-proxy", StringComparison.Ordinal))
            {
                Status(BotProxy.SetupFailure);
                return null;
            }
            try
            {
                using var p = await client.PostAsync(proxyPath, "{}");
                proxy = BotProxy.Parse(p.RootElement);
            }
            catch (Exception e) when (e is CoreApiException or FormatException or HttpRequestException)
            {
                Status("无法取得这个 Bot 的专用代理设置，已停止加载（不会改用系统代理或本机网络）。");
                return null;
            }
            args = proxy.BrowserArguments();
            if (args == null) { Status(BotProxy.SocksAuthRefused); return null; }
        }

        // 独立环境：分区一个目录；有代理的另起目录（同一目录的环境参数必须一致）
        var dataDir = Path.Combine(DataRoot(), BotPartition.DirectoryName(partition, proxy != null));
        Directory.CreateDirectory(dataDir);
        var options = new CoreWebView2EnvironmentOptions();
        if (args != null) options.AdditionalBrowserArguments = args;
        var env = await CoreWebView2Environment.CreateWithOptionsAsync("", dataDir, options);
        var view = Ui.Id(new WebView2(), "BotWebView:" + botId, "Bot 网页");
        _stage.Children.Add(view);
        await view.EnsureCoreWebView2Async(env);
        var core = view.CoreWebView2;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.IsStatusBarEnabled = false;
        if (proxy != null)
        {
            var px = proxy;
            core.BasicAuthenticationRequested += (_, e) =>
            {
                // 只把代理的用户名密码交给代理本身，网站要的认证不给
                if (px.HasAuth && px.IsChallengeFromProxy(e.Uri)) { e.Response.UserName = px.Username; e.Response.Password = px.Password ?? ""; }
                else e.Cancel = true;
            };
        }
        core.NewWindowRequested += (sender, e) =>
        {
            e.Handled = true;
            if (proxy != null) { _w.Post(() => Status("此 Bot 使用专用代理，新窗口不交给系统浏览器（系统浏览器不经过这个代理）。")); return; }
            if (Uri.TryCreate(e.Uri, UriKind.Absolute, out var target) && target.Scheme is "http" or "https")
                _ = Windows.System.Launcher.LaunchUriAsync(target);
        };
        core.NavigationCompleted += (_, e) => _w.Post(() =>
        {
            if (_selected == botId) Status(e.IsSuccess ? "已加载" : $"没能打开（{e.WebErrorStatus}）");
        });
        core.ProcessFailed += (_, e) => _w.Post(() =>
        {
            AppLog.Write($"bot view {botId} process failed: {e.ProcessFailedKind}");
            if (_selected == botId) Status("网页进程出错了，点「刷新」重新打开。");
        });
        // 先停在 about:blank，代理就位（环境已建好）再去真正的地址
        core.Navigate("about:blank");
        core.Navigate(start.AbsoluteUri);
        return new BotView(view, proxy, dataDir);
    }

    public void CloseAll()
    {
        foreach (var v in _views.Values) { try { v.View.Close(); } catch (Exception) { } }
        _views.Clear();
        _recent.Clear();
        _stage.Children.Clear();
    }
}
