using Crane.Client;
using Microsoft.UI.Xaml;

namespace Crane.App;

public partial class App : Application
{
    private MainWindow? _window;

    public App()
    {
        InitializeComponent();
        UnhandledException += (_, e) => AppLog.Write($"unhandled UI exception: {e.Exception.GetType().Name}: {e.Message}");
    }

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        _window = new MainWindow();
        _window.Activate();
    }
}
