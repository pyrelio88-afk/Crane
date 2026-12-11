using System.Runtime;
using Crane.Client;
using Microsoft.UI.Xaml;

namespace Crane.App;

public partial class App : Application
{
    [System.Runtime.InteropServices.DllImport("winmm.dll", ExactSpelling = true)]
    private static extern uint timeBeginPeriod(uint ms);

    private MainWindow? _window;

    public App()
    {
        // 最早的崩溃也要留下记录（XAML 资源加载失败时 Application.UnhandledException 还没机会触发）
        AppDomain.CurrentDomain.UnhandledException += (_, e) => AppLog.Write($"fatal: {e.ExceptionObject}");
        // 界面线程不要等阻塞式的第 2 代回收：后台 GC + SustainedLowLatency（只在内存吃紧时才做阻塞式完整回收）
        GCSettings.LatencyMode = GCLatencyMode.SustainedLowLatency;
        // 进程计时器分辨率提到 1 ms（与 Chromium / WebView2 一样）：WinUI 在合成器时钟不可用时退回 Sleep(16)，
        // 默认 15.6 ms 的计时粒度会让它睡过头、帧间隔拉长（microsoft-ui-xaml#12073）
        try { _ = timeBeginPeriod(1); } catch (Exception e) { AppLog.Write($"timeBeginPeriod: {e.Message}"); }
        AppLog.Write($"gc: latency={GCSettings.LatencyMode} server={GCSettings.IsServerGC}");
        try
        {
            InitializeComponent();
        }
        catch (Exception e)
        {
            AppLog.Write($"App.xaml failed to load: {e}");
            throw;
        }
        UnhandledException += (_, e) => AppLog.Write($"unhandled UI exception: {e.Exception}");
    }

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        try
        {
            _window = new MainWindow();
            _window.Activate();
        }
        catch (Exception e)
        {
            AppLog.Write($"main window failed: {e}");
            throw;
        }
    }
}
