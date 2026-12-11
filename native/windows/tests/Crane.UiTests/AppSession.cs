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

    public static string Exe => Environment.GetEnvironmentVariable("CRANE_APP_EXE") is { Length: > 0 } p && File.Exists(p)
        ? p
        : throw new InvalidOperationException("CRANE_APP_EXE 没指向发布好的 Crane.exe");

    public AppSession(Action<string, string>? prepare = null, IDictionary<string, string>? env = null)
    {
        Home = Directory.CreateTempSubdirectory("crane-ui-").FullName;
        PrefsDir = Path.Combine(Home, "prefs");
        Directory.CreateDirectory(PrefsDir);
        prepare?.Invoke(Home, PrefsDir);
        var psi = new ProcessStartInfo(Exe) { UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(Exe)! };
        psi.Environment["CRANE_HOME"] = Home;
        psi.Environment["CRANE_USER_HOME"] = Path.Combine(Home, "user-home");
        psi.Environment["CRANE_DESKTOP_PREFS_DIR"] = PrefsDir;
        if (env != null) foreach (var (k, v) in env) psi.Environment[k] = v;
        App = Application.Launch(psi);
        Window = App.GetMainWindow(Automation, TimeSpan.FromSeconds(60)) ?? throw new InvalidOperationException("主窗口 60 秒内没出现");
    }

    public ConditionFactory Cf => Automation.ConditionFactory;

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
        Wait(() => Window.FindFirstDescendant(Cf.ByAutomationId(id)), TimeSpan.FromSeconds(seconds), $"AutomationId={id}");

    public AutomationElement ByName(string name, int seconds = 30) =>
        Wait(() => Window.FindFirstDescendant(Cf.ByName(name)), TimeSpan.FromSeconds(seconds), $"Name={name}");

    public AutomationElement? FindByName(string name) => Window.FindFirstDescendant(Cf.ByName(name));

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
        try { if (!App.HasExited) { App.Close(); App.WaitWhileMainHandleIsMissing(TimeSpan.FromSeconds(1)); } } catch { }
        var sw = Stopwatch.StartNew();
        while (!App.HasExited && sw.Elapsed < TimeSpan.FromSeconds(15)) Thread.Sleep(200);
        if (!App.HasExited) try { App.Kill(); } catch { }
        if (core is int pid) { var s2 = Stopwatch.StartNew(); while (Alive(pid) && s2.Elapsed < TimeSpan.FromSeconds(10)) Thread.Sleep(200); }
        Automation.Dispose();
        App.Dispose();
        try { Directory.Delete(Home, true); } catch { }
    }
}
