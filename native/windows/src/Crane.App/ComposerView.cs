using Microsoft.UI.Input;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Windows.System;
using Windows.UI.Core;

namespace Crane.App;

/// <summary>输入区：回车发送、Shift+回车换行；运行中显示「停止」。</summary>
internal sealed partial class ComposerView : Grid
{
    private readonly TextBox _box = new()
    {
        AcceptsReturn = true,
        TextWrapping = TextWrapping.Wrap,
        MaxHeight = 200,
        MinHeight = 44,
        PlaceholderText = "给 Crane 发消息",
        FontSize = 14.5,
    };
    private readonly Button _send = new() { Content = "发送", MinWidth = 72, VerticalAlignment = VerticalAlignment.Bottom };
    private readonly Button _stop = new() { Content = "停止", MinWidth = 72, VerticalAlignment = VerticalAlignment.Bottom, Visibility = Visibility.Collapsed };

    public event Action<string>? Send;
    public event Action? Stop;

    public ComposerView()
    {
        Padding = new Thickness(24, 8, 24, 14);
        ColumnSpacing = 8;
        ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        AutomationProperties.SetAutomationId(_box, "Composer");
        AutomationProperties.SetName(_box, "消息输入");
        AutomationProperties.SetAutomationId(_send, "Send");
        AutomationProperties.SetAutomationId(_stop, "Stop");
        Children.Add(_box);
        SetColumn(_send, 1);
        SetColumn(_stop, 2);
        Children.Add(_send);
        Children.Add(_stop);
        _send.Click += (_, _) => Submit();
        _stop.Click += (_, _) => Stop?.Invoke();
        _box.PreviewKeyDown += OnKey;
    }

    public bool Running
    {
        set => _stop.Visibility = value ? Visibility.Visible : Visibility.Collapsed;
    }

    public bool InputEnabled
    {
        get => _box.IsEnabled;
        set { _box.IsEnabled = value; _send.IsEnabled = value; }
    }

    private void OnKey(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key != VirtualKey.Enter) return;
        var shift = InputKeyboardSource.GetKeyStateForCurrentThread(VirtualKey.Shift).HasFlag(CoreVirtualKeyStates.Down);
        if (shift) return;
        e.Handled = true;
        Submit();
    }

    private void Submit()
    {
        var text = _box.Text.Trim();
        if (text.Length == 0) return;
        _box.Text = "";
        Send?.Invoke(text);
    }

    /// <summary>发送失败时把原文放回输入框（用户不用重新打一遍）；用户已经又打了字就不覆盖。</summary>
    public void RestoreDraft(string text)
    {
        if (_box.Text.Length == 0) { _box.Text = text; _box.SelectionStart = text.Length; }
    }

    public void FocusInput() => _box.Focus(FocusState.Programmatic);
}
