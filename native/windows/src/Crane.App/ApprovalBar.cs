using Crane.Client.Timeline;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace Crane.App;

/// <summary>
/// 输入区上方的待审批条：当前会话里还没决定的审批，每条一行「等待审批：工具  原因」+「允许」「拒绝」。
/// 之前原生版只在对话里显示「等待审批」，没有按钮，审批一出现这一轮就只能一直等着。
/// </summary>
internal sealed partial class ApprovalBar : StackPanel
{
    private readonly Func<string, bool, Task> _decide;
    private readonly HashSet<string> _answering = [];
    private string _signature = "";

    public ApprovalBar(Func<string, bool, Task> decide)
    {
        _decide = decide;
        Spacing = 4;
        Margin = new Thickness(24, 4, 24, 0);
        Visibility = Visibility.Collapsed;
        AutomationProperties.SetAutomationId(this, "ApprovalBar");
    }

    /// <summary>按当前会话的模型刷新。没有待审批时收起。</summary>
    public void Update(TimelineModel? model)
    {
        var pending = new List<TimelineItem>();
        if (model != null)
            foreach (var item in model.Items)
                if (item.Kind == ItemKind.Approval && item.Ok == null && item.RequestId != null) pending.Add(item);
        var signature = string.Join("|", pending.Select(p => p.RequestId + ":" + p.Text + ":" + p.Detail));
        if (signature == _signature) return;
        _signature = signature;
        Children.Clear();
        foreach (var p in pending) Children.Add(Row(p));
        Visibility = pending.Count == 0 ? Visibility.Collapsed : Visibility.Visible;
    }

    private UIElement Row(TimelineItem item)
    {
        var id = item.RequestId!;
        var grid = new Grid { ColumnSpacing = 8 };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var text = item.Text + (string.IsNullOrEmpty(item.Detail) ? "" : "  " + item.Detail);
        var label = new TextBlock { Text = text, Foreground = Theme.Caution, TextWrapping = TextWrapping.Wrap, VerticalAlignment = VerticalAlignment.Center, MaxLines = 3, TextTrimming = TextTrimming.CharacterEllipsis };
        AutomationProperties.SetAutomationId(label, "approval:" + id);
        grid.Children.Add(label);
        var allow = Ui.Button("允许", "ApprovalAllow:" + id, () => _ = Answer(id, true), accent: true);
        var deny = Ui.Button("拒绝", "ApprovalDeny:" + id, () => _ = Answer(id, false));
        AutomationProperties.SetName(allow, "允许");
        AutomationProperties.SetName(deny, "拒绝");
        if (_answering.Contains(id)) { allow.IsEnabled = false; deny.IsEnabled = false; }
        Grid.SetColumn(allow, 1);
        Grid.SetColumn(deny, 2);
        grid.Children.Add(allow);
        grid.Children.Add(deny);
        return new Border { Padding = new Thickness(12, 6, 8, 6), Background = Theme.Subtle, CornerRadius = new CornerRadius(8), Child = grid };
    }

    private async Task Answer(string id, bool allow)
    {
        if (!_answering.Add(id)) return;
        _signature = ""; // 失败时按钮要恢复可点
        try { await _decide(id, allow); }
        finally { _answering.Remove(id); }
    }
}
