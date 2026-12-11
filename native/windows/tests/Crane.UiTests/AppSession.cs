using System.Diagnostics;
using System.Text.Json;
using FlaUI.Core;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Conditions;
using FlaUI.UIA3;

namespace Crane.UiTests;

/// <summary>一次真实启动：独立的 CRANE_HOME 与偏好目录，Core 用 $env:CRANE_CORE_DIR（打包好的 Core）。</summary>
public sealed class AppSession : IDisposable
{
    public string Home { get; }
    public string PrefsDir { get; }
    public Application App { get; }
    public UIA3Automation Automation { get; } = new();
    public Window Window { get; }
    public int Pid { get; }
    public string WebViewDir { get; }

    public static string Exe => Environment.GetEnvironmentVariable("CRANE_APP_EXE") is { Length: > 0 } p && File.Exists(p)
        ? p
        : throw new InvalidOperationException("CRANE_APP_EXE 没指向发布好的 Crane.exe");

    private readonly bool _keepHome;

    /// <param name="home">沿用已有的 CRANE_HOME（重启场景）；null 时新建一个，结束时删掉。</param>
    public AppSession(Action<string, string>? prepare = null, IDictionary<string, string>? env = null, string? home = null, bool keepHome = false)
    {
        _keepHome = keepHome || home != null;
        Home = home ?? Directory.CreateTempSubdirectory("crane-ui-").FullName;
        PrefsDir = Path.Combine(Home, "prefs");
        Directory.CreateDirectory(PrefsDir);
        WebViewDir = Path.Combine(Home, "webview");
        prepare?.Invoke(Home, PrefsDir);
        var psi = new ProcessStartInfo(Exe) { UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(Exe)! };
        psi.Environment["CRANE_HOME"] = Home;
        psi.Environment["CRANE_USER_HOME"] = Path.Combine(Home, "user-home");
        psi.Environment["CRANE_DESKTOP_PREFS_DIR"] = PrefsDir;
        psi.Environment["CRANE_NATIVE_WEBVIEW_DIR"] = WebViewDir;
        if (env != null) foreach (var (k, v) in env) psi.Environment[k] = v;
        App = Application.Launch(psi);
        Pid = App.ProcessId;
        Window = App.GetMainWindow(Automation, TimeSpan.FromSeconds(60)) ?? throw new InvalidOperationException("主窗口 60 秒内没出现" + LogTail());
    }

    public ConditionFactory Cf => Automation.ConditionFactory;

    /// <summary>App 的壳层日志最后几行（失败信息里带上，CI 上能直接看到原因）。</summary>
    public string LogTail()
    {
        try
        {
            var lines = File.ReadAllLines(Path.Combine(Home, "state", "desktop-app.log"));
            return "\n--- desktop-app.log\n" + string.Join("\n", lines.Skip(Math.Max(0, lines.Length - 25))) + (Alive(Pid) ? "" : "\n（App 进程已经不在了）");
        }
        catch (Exception) { return Alive(Pid) ? "" : "\n（App 进程已经不在了，没有日志）"; }
    }

    public T WaitFor<T>(Func<T?> probe, TimeSpan timeout, string what) where T : class
    {
        try { return Wait(probe, timeout, what); }
        catch (TimeoutException e) { throw new TimeoutException(e.Message + LogTail()); }
    }

    public void WaitUntil(Func<bool> probe, TimeSpan timeout, string what) => WaitFor(() => probe() ? "ok" : null, timeout, what);

    public static T Wait<T>(Func<T?> probe, TimeSpan timeout, string what) where T : class
    {
        var sw = Stopwatch.StartNew();
        Exception? last = null;
        while (sw.Elapsed < timeout)
        {
            try { if (probe() is { } v) return v; }
            catch (Exception e) { last = e; }
            Thread.Sleep(150);
        }
        throw new TimeoutException($"等了 {timeout.TotalSeconds:0} 秒：{what}{(last != null ? "（" + last.Message + "）" : "")}");
    }

    public static void WaitTrue(Func<bool> probe, TimeSpan timeout, string what) => Wait(() => probe() ? "ok" : null, timeout, what);

    public AutomationElement ById(string id, int seconds = 30) =>
        WaitFor(() => Window.FindFirstDescendant(Cf.ByAutomationId(id)), TimeSpan.FromSeconds(seconds), $"AutomationId={id}");

    public AutomationElement ByName(string name, int seconds = 30) =>
        WaitFor(() => Window.FindFirstDescendant(Cf.ByName(name)), TimeSpan.FromSeconds(seconds), $"Name={name}");

    public AutomationElement? FindByName(string name) => Window.FindFirstDescendant(Cf.ByName(name));
    public AutomationElement? FindById(string id) => Window.FindFirstDescendant(Cf.ByAutomationId(id));

    /// <summary>Core 就绪（新建会话按钮可用）。</summary>
    public void WaitReady()
    {
        var add = ById("NewSession", 90);
        WaitUntil(() => add.IsEnabled, TimeSpan.FromSeconds(90), "Core 就绪（新建会话可用）");
    }

    /// <summary>当前弹出的对话框里按名称找按钮（ContentDialog 在窗口的弹出层里）。</summary>
    public void DialogButton(string name)
    {
        var b = WaitFor(() => Window.FindAllDescendants(Cf.ByName(name).And(Cf.ByControlType(FlaUI.Core.Definitions.ControlType.Button))).LastOrDefault(), TimeSpan.FromSeconds(20), "对话框按钮 " + name);
        b.AsButton().Invoke();
    }

    public void SetText(string automationId, string text) => ById(automationId).AsTextBox().Text = text;

    public int? CorePid()
    {
        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(Home, "state", "desktop.json")));
            return doc.RootElement.GetProperty("pid").GetInt32();
        }
        catch (Exception) { return null; }
    }

    public static bool Alive(int pid)
    {
        try { using var p = Process.GetProcessById(pid); return !p.HasExited; }
        catch (ArgumentException) { return false; }
    }

    public void Dispose()
    {
        var core = CorePid();
        // 正常关窗口（WM_CLOSE），等 App 自己退出（它会先让 Core 关机）；超时再强制结束
        try { if (Alive(Pid)) Window.Close(); } catch { }
        var sw = Stopwatch.StartNew();
        while (Alive(Pid) && sw.Elapsed < TimeSpan.FromSeconds(15)) Thread.Sleep(200);
        if (Alive(Pid)) try { using var p = Process.GetProcessById(Pid); p.Kill(true); } catch { }
        if (core is int pid) { var s2 = Stopwatch.StartNew(); while (Alive(pid) && s2.Elapsed < TimeSpan.FromSeconds(10)) Thread.Sleep(200); }
        Automation.Dispose();
        try { App.Dispose(); } catch { }
        if (!_keepHome) DeleteHome(Home);
    }

    public static void DeleteHome(string home)
    {
        for (var i = 0; i < 10; i++)
        {
            try { if (Directory.Exists(home)) Directory.Delete(home, true); return; }
            catch { Thread.Sleep(300); }
        }
    }
}
