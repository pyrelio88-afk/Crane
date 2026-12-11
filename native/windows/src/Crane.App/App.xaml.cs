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
