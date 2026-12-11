using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Definitions;
using Xunit;

namespace Crane.UiTests;

/// <summary>功能对齐的真实窗口测试：号池用途、首次引导、设置、群聊、网页 Bot（独立环境 + 专用代理）、代码页、同一时间只能有一个 Core。</summary>
public class FeatureUiTests
{
    private static readonly TimeSpan Long = TimeSpan.FromSeconds(60);

    [Fact]
    public void PoolPurposeMustBeChosenAndIsLockedAfterCreate()
    {
        using var s = new AppSession();
        s.WaitReady();
        s.ById("NavPool").AsButton().Invoke();
        s.SetText("PoolName", "UI 测试渠道");
        s.SetText("PoolBaseUrl", "http://127.0.0.1:9/v1");
        var add = s.ById("PoolAdd").AsButton();
        Assert.False(add.IsEnabled); // 用途没选：不能提交
        Assert.False(s.ById("PurposeCode").AsRadioButton().IsChecked);
        Assert.False(s.ById("PurposeBot").AsRadioButton().IsChecked);
        s.ById("PurposeBot").AsRadioButton().IsChecked = true;
        s.WaitUntil(() => add.IsEnabled, TimeSpan.FromSeconds(10), "选了用途后可以提交");
        add.Invoke();
        s.ByName("用途：给 Bot 用（已锁定）", 30); // 这一行是按 Core 回来的 /api/pool 画的
        // 创建后页面上没有能改用途的控件：表单里的两个单选又回到都不选（只给下一个新渠道用）
        Assert.False(s.ById("PurposeBot").AsRadioButton().IsChecked);
    }

    [Fact]
    public void FirstRunGuideShowsOnAFreshInstallAndSkipIsRemembered()
    {
        var home = Directory.CreateTempSubdirectory("crane-ui-fr-").FullName;
        try
        {
            using (var s = new AppSession(home: home))
            {
                s.WaitReady();
                s.ById("FirstRunGuide", 30);
                Assert.NotNull(s.ById("firstrun:account"));
                s.ById("FirstRunSkip").AsButton().Invoke();
                s.WaitUntil(() => s.FindById("FirstRunSkip") is not { IsOffscreen: false }, TimeSpan.FromSeconds(10), "跳过后引导消失");
            }
            using (var s = new AppSession(home: home))
            {
                s.WaitReady();
                Thread.Sleep(6000);
                Assert.True(s.FindById("FirstRunSkip") is null or { IsOffscreen: true }, "跳过过的引导不应再出现");
            }
        }
        finally { AppSession.DeleteHome(home); }
    }

    [Fact]
    public void SettingsSaveServerNameWithRevisionAndPhoneToggleMirrorsTauriFile()
    {
        using var s = new AppSession();
        s.WaitReady();
        s.ById("NavSettings").AsButton().Invoke();
        s.WaitUntil(() => s.ById("SettingsServerName").AsTextBox().Text.Length > 0, Long, "设置读出来");
        s.SetText("SettingsServerName", "UI 测试机");
        s.ById("SettingsSaveName").AsButton().Invoke();
        s.WaitUntil(() => File.Exists(Path.Combine(s.Home, "settings.json")) && File.ReadAllText(Path.Combine(s.Home, "settings.json")).Contains("UI 测试机"), Long, "服务器名写进 Core 的 settings.json");
        s.ById("SettingsPhoneAccess").AsToggleButton().Toggle();
        var prefs = Path.Combine(s.PrefsDir, "desktop-preferences.json");
        s.WaitUntil(() => File.Exists(prefs) && File.ReadAllText(prefs).Contains("\"phoneAccess\":true"), Long, "手机连接写进 Tauri 的 desktop-preferences.json");
        s.WaitUntil(() => s.ById("PhoneAccess").AsToggleButton().ToggleState == ToggleState.On, Long, "侧栏开关同步");
    }

    [Fact]
    public void RoomIsCreatedAndAMessageIsPosted()
    {
        using var s = new AppSession();
        s.WaitReady();
        s.ById("NewRoom").AsButton().Invoke();
        // Core：非项目群聊至少两个角色（rooms.create minMembers=2）；只勾一个会 400，RoomComposer 永远不会出现。
        s.ById("member:coder", 30).AsCheckBox().IsChecked = true;
        s.ById("member:companion", 30).AsCheckBox().IsChecked = true;
        s.DialogButton("创建");
        s.ById("RoomComposer", 30);
        s.SetText("RoomComposer", "UI 测试：大家好");
        s.ById("RoomSend").AsButton().Invoke();
        s.ByName("UI 测试：大家好", 30);
    }

    [Fact]
    public void WebBotsGetTheirOwnEnvironmentAndTheDedicatedProxyAnswersItsOwnSignIn()
    {
        using var proxy = new TestProxy("ui-user", "synthetic-proxy-pass");
        using var s = new AppSession();
        s.WaitReady();
        s.ById("NavBots").AsButton().Invoke();
        s.ById("BotAdd").AsButton().Invoke();
        s.SetText("BotNewName", "代理 Bot");
        s.SetText("BotNewUrl", "http://crane-ui-proxied.test/hello");
        s.SetText("BotNewProxy", $"http://ui-user:synthetic-proxy-pass@127.0.0.1:{proxy.Port}");
        s.DialogButton("添加");
        s.WaitUntil(() => s.FindById("BotStatus") is { } st && st.Name == "已加载", TimeSpan.FromSeconds(90), "代理 Bot 的网页经专用代理加载完");
        Assert.True(proxy.AuthorizedHits > 0, "页面没有经过专用代理（或没有带代理的用户名密码）");
        Assert.True(proxy.ChallengesSent > 0, "代理认证应由 WebView2 的认证事件回答");
        var dirs = Directory.GetDirectories(s.WebViewDir).Select(Path.GetFileName).ToList();
        Assert.Contains(dirs, d => d!.StartsWith("persist_crane-bot-", StringComparison.Ordinal));
    }

    [Fact]
    public void CodePageShowsTheCurrentSessionWorkspace()
    {
        using var s = new AppSession();
        s.WaitReady();
        s.ById("NewSession").AsButton().Invoke();
        s.WaitUntil(() => s.ById("Composer").IsEnabled, Long, "新会话打开");
        s.ById("NavCode").AsButton().Invoke();
        s.WaitUntil(() => s.FindById("CodeSession") is { } t && t.Name.StartsWith("会话：", StringComparison.Ordinal), Long, "代码页对着当前会话");
        s.WaitUntil(() => s.FindById("CodeBranch") is { } b && b.Name.Length > 0, Long, "读出工作目录状态");
    }

    [Fact]
    public void OnlyOneCorePerHome_ASecondShellIsRefused()
    {
        // 模拟另一个壳（例如 Tauri 版）正在用这个 CRANE_HOME：记录里的 Core 是活着的 node 进程，记录它的壳（本测试进程）也活着
        using var other = Process.Start(new ProcessStartInfo("node", "-e \"setInterval(()=>{},1000)\"") { UseShellExecute = false, CreateNoWindow = true })!;
        try
        {
            using var s = new AppSession(prepare: (home, _) =>
            {
                var state = Path.Combine(home, "state");
                Directory.CreateDirectory(state);
                File.WriteAllText(Path.Combine(state, "desktop.json"), $"{{\"pid\":{other.Id},\"port\":1}}");
                File.WriteAllText(Path.Combine(state, "desktop-shell.json"), $"{{\"shellPid\":{Environment.ProcessId},\"corePid\":{other.Id}}}");
            });
            s.ByName("已有一个 Crane 在运行", 60);
            Assert.False(s.ById("NewSession").IsEnabled);
            Assert.True(AppSession.Alive(other.Id), "不能误杀另一个壳的 Core");
        }
        finally { try { other.Kill(); } catch { } }
    }
}

/// <summary>测试用 HTTP 代理（只认 crane-ui-proxied.test，要 Basic 认证；从不转发到别处）。</summary>
internal sealed class TestProxy : IDisposable
{
    private readonly TcpListener _listener = new(IPAddress.Loopback, 0);
    private readonly string _auth;
    private readonly CancellationTokenSource _cts = new();
    private int _authorized, _challenges;

    public int Port => ((IPEndPoint)_listener.LocalEndpoint).Port;
    public int AuthorizedHits => _authorized;
    public int ChallengesSent => _challenges;

    public TestProxy(string user, string pass)
    {
        _auth = "Basic " + Convert.ToBase64String(Encoding.UTF8.GetBytes($"{user}:{pass}"));
        _listener.Start();
        _ = Task.Run(AcceptLoop);
    }

    private async Task AcceptLoop()
    {
        while (!_cts.IsCancellationRequested)
        {
            TcpClient c;
            try { c = await _listener.AcceptTcpClientAsync(_cts.Token); } catch { return; }
            _ = Task.Run(() => Handle(c));
        }
    }

    private async Task Handle(TcpClient c)
    {
        using var _ = c;
        var stream = c.GetStream();
        var buf = new byte[16384];
        try
        {
            while (true)
            {
                var head = new StringBuilder();
                while (!head.ToString().Contains("\r\n\r\n"))
                {
                    var n = await stream.ReadAsync(buf, _cts.Token);
                    if (n == 0) return;
                    head.Append(Encoding.ASCII.GetString(buf, 0, n));
                }
                var lines = head.ToString().Split("\r\n");
                var target = lines[0].Split(' ').ElementAtOrDefault(1) ?? "";
                var auth = lines.FirstOrDefault(l => l.StartsWith("Proxy-Authorization:", StringComparison.OrdinalIgnoreCase))?.Split(':', 2)[1].Trim();
                string response;
                if (!target.StartsWith("http://crane-ui-proxied.test", StringComparison.Ordinal))
                    response = "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n";
                else if (auth != _auth)
                {
                    Interlocked.Increment(ref _challenges);
                    response = "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"crane-ui\"\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n";
                }
                else
                {
                    Interlocked.Increment(ref _authorized);
                    var body = "<!doctype html><title>Crane UI proxied</title><h1>proxied</h1>";
                    response = $"HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {Encoding.UTF8.GetByteCount(body)}\r\nConnection: keep-alive\r\n\r\n{body}";
                }
                await stream.WriteAsync(Encoding.UTF8.GetBytes(response), _cts.Token);
            }
        }
        catch { }
    }

    public void Dispose()
    {
        _cts.Cancel();
        _listener.Stop();
    }
}
