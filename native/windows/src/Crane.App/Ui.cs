using Crane.Client;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace Crane.App;

/// <summary>页面共用的小零件（全部 C# 搭，不走 XAML 绑定：AOT 下没有反射）。</summary>
internal static class Ui
{
    public static TextBlock Title(string text) => new() { Text = text, FontSize = 20, FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 0, 0, 4) };
    public static TextBlock Section(string text) => new() { Text = text, FontSize = 15, FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 14, 0, 4) };
    public static TextBlock Muted(string text) => new() { Text = text, FontSize = 12.5, Foreground = Theme.TextTertiary, TextWrapping = TextWrapping.Wrap };
    public static TextBlock Body(string text) => new() { Text = text, FontSize = 14, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true };

    public static T Id<T>(T element, string automationId, string? name = null) where T : DependencyObject
    {
        AutomationProperties.SetAutomationId(element, automationId);
        if (name != null) AutomationProperties.SetName(element, name);
        return element;
    }

    public static Button Button(string text, string automationId, Action onClick, bool accent = false)
    {
        var b = new Button { Content = text, Padding = new Thickness(12, 5, 12, 6) };
        if (accent && Application.Current.Resources.TryGetValue("AccentButtonStyle", out var style) && style is Style s) b.Style = s;
        Id(b, automationId, text);
        b.Click += (_, _) => onClick();
        return b;
    }

    public static StackPanel Row(params UIElement[] children)
    {
        var p = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        foreach (var c in children) p.Children.Add(c);
        return p;
    }

    public static InfoBar Info(string automationId)
    {
        var bar = new InfoBar { IsClosable = true, IsOpen = false, Margin = new Thickness(0, 6, 0, 6) };
        Id(bar, automationId);
        return bar;
    }

    public static void Show(InfoBar bar, string message, InfoBarSeverity severity = InfoBarSeverity.Error)
    {
        bar.Severity = severity;
        bar.Title = severity == InfoBarSeverity.Error ? "出错了" : "";
        bar.Message = message;
        bar.IsOpen = true;
    }

    /// <summary>页面滚动容器：内容居左、最大宽度 860。</summary>
    public static ScrollViewer Page(UIElement content, string automationId)
    {
        var host = new Border { Padding = new Thickness(28, 20, 28, 28), MaxWidth = 860, HorizontalAlignment = HorizontalAlignment.Left, Child = content };
        var sv = new ScrollViewer { Content = host, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollMode = ScrollMode.Disabled };
        Id(sv, automationId);
        return sv;
    }

    /// <summary>界面线程上跑一个异步操作；Core 报错原样显示（Core 的文案就是给人看的）。</summary>
    public static async Task Guard(InfoBar bar, Func<Task> action)
    {
        try { await action(); }
        catch (CoreApiException e) { Show(bar, e.Message); }
        catch (HttpRequestException e) { Show(bar, "连不上 Crane Core：" + e.Message); }
        catch (TaskCanceledException) { Show(bar, "Crane Core 没有及时回应。"); }
        catch (ArgumentException e) { Show(bar, e.Message); }
    }

    public static async Task<bool> Confirm(XamlRoot root, string title, string message, string yes)
    {
        var dialog = new ContentDialog { Title = title, Content = message, PrimaryButtonText = yes, CloseButtonText = "取消", DefaultButton = ContentDialogButton.Close, XamlRoot = root };
        return await dialog.ShowAsync() == ContentDialogResult.Primary;
    }
}
