using System.Runtime;
using Crane.Client;
using Microsoft.UI.Xaml;

namespace Crane.App;

public partial class App : Application
{
    private MainWindow? _window;

    public App()
    {
        // 最早的崩溃也要留下记录（XAML 资源加载失败时 Application.UnhandledException 还没机会触发）
        AppDomain.CurrentDomain.UnhandledException += (_, e) => AppLog.Write($"fatal: {e.ExceptionObject}");
        // 界面线程不要等阻塞式的第 2 代回收：后台 GC + SustainedLowLatency（只在内存吃紧时才做阻塞式完整回收）
        GCSettings.LatencyMode = GCLatencyMode.SustainedLowLatency;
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
