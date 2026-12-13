using Crane.Client.Timeline;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Documents;
using Microsoft.UI.Xaml.Media;
using Block = Crane.Client.Timeline.Block;

namespace Crane.App;

/// <summary>
/// 对话区一行用的控件。按外形分四种（文本、代码、用户气泡、工具），各自复用：滚出视口的控件回到池子，下次换内容再用。
/// 每行只有一到三个元素（少边框、少分隔线：合成器首帧图元一多就永久多占显存，microsoft-ui-xaml#12759）。
/// </summary>
internal enum RowShape { Text, Code, User, Tool }

internal sealed class RowElement
{
    public required FrameworkElement Root { get; init; }
    public required TextBlock Text { get; init; }
    public Border? Frame { get; init; }
    public TextBlock? Caption { get; init; }
    public Microsoft.UI.Xaml.Shapes.Path? ToolMark { get; init; }
    public RowShape Shape { get; init; }
    public Block? Block { get; set; }
    public double Width { get; set; } = -1;
}

internal static class RowFactory
{
    public const double SidePadding = 28;
    /// <summary>正文行高（随设置里的字号）。</summary>
    public static double BodyLine => Math.Round(Theme.BodySize * 1.586);

    public static RowShape ShapeOf(BlockKind kind) => kind switch
    {
        BlockKind.Code => RowShape.Code,
        BlockKind.UserText => RowShape.User,
        BlockKind.Tool => RowShape.Tool,
        _ => RowShape.Text,
    };

    public static RowElement Create(RowShape shape)
    {
        var text = new TextBlock
        {
            TextWrapping = TextWrapping.Wrap,
            IsTextSelectionEnabled = true,
            FontFamily = shape == RowShape.Code ? Theme.Mono : Theme.Body,
            FontSize = shape == RowShape.Code ? 13 : Theme.BodySize,
            LineHeight = shape == RowShape.Code ? 19 : BodyLine,
            Foreground = Theme.Text,
        };
        switch (shape)
        {
            case RowShape.Code:
            {
                var lang = new TextBlock { FontSize = 11, Foreground = Theme.TextTertiary, Margin = new Thickness(0, 0, 0, 4) };
                var panel = new StackPanel();
                panel.Children.Add(lang);
                panel.Children.Add(text);
                var frame = new Border { Background = Theme.CodeBack, CornerRadius = new CornerRadius(8), Padding = new Thickness(14, 10, 14, 10), Child = panel };
                var root = new Border { Padding = new Thickness(SidePadding, 4, SidePadding, 8), Child = frame };
                return new RowElement { Root = root, Text = text, Frame = frame, Caption = lang, Shape = shape };
            }
            case RowShape.User:
            {
                var frame = new Border
                {
                    Background = Theme.UserBubble,
                    CornerRadius = new CornerRadius(14),
                    Padding = new Thickness(16, 10, 16, 10),
                    HorizontalAlignment = HorizontalAlignment.Right,
                    Child = text,
                };
                var root = new Border { Padding = new Thickness(SidePadding, 14, SidePadding, 6), Child = frame };
                return new RowElement { Root = root, Text = text, Frame = frame, Shape = shape };
            }
            case RowShape.Tool:
            {
                text.FontSize = 12.5;
                text.LineHeight = 18;
                text.Foreground = Theme.TextSecondary;
                text.FontFamily = Theme.Mono;
                var row = CraneGlyph.Beside(text, out var mark);
                var frame = new Border { Background = Theme.Subtle, CornerRadius = new CornerRadius(6), Padding = new Thickness(10, 6, 10, 6), Child = row };
                var root = new Border { Padding = new Thickness(SidePadding, 3, SidePadding, 3), Child = frame };
                return new RowElement { Root = root, Text = text, Frame = frame, ToolMark = mark, Shape = shape };
            }
            default:
            {
                var root = new Border { Padding = new Thickness(SidePadding, 3, SidePadding, 5), Child = text };
                return new RowElement { Root = root, Text = text, Shape = shape };
            }
        }
    }

    /// <summary>把一行的内容放进控件。内容没变就什么都不做（不触发重新排版）。</summary>
    public static void Configure(RowElement el, Block block, double width, string automationId)
    {
        if (el.Width != width)
        {
            el.Root.Width = width;
            if (el.Shape == RowShape.User && el.Frame != null) el.Frame.MaxWidth = Math.Max(120, (width - 2 * SidePadding) * 0.82);
            el.Width = width;
        }
        if (Equals(el.Block, block)) return;
        el.Block = block;
        AutomationProperties.SetAutomationId(el.Root, automationId);
        var t = el.Text;
        switch (block.Kind)
        {
            case BlockKind.Code:
                t.Text = block.Text;
                if (el.Caption != null) { el.Caption.Text = block.Extra ?? "代码"; }
                return;
            case BlockKind.UserText:
                t.Text = block.Text;
                return;
            case BlockKind.Tool:
                var (glyph, status) = block.Ok switch
                {
                    true => (Glyph.Success, "成功"),
                    false => (Glyph.Failure, "失败"),
                    _ => (Glyph.Waiting, "等待结果"),
                };
                el.ToolMark!.Data = GlyphPaths.Build(glyph);
                t.Text = block.Text + (string.IsNullOrEmpty(block.Extra) ? "" : "  " + block.Extra);
                AutomationProperties.SetName(t, status + "：" + t.Text);
                return;
        }
        // 文本类：段落、标题、列表、引用、说明
        t.FontWeight = block.Kind == BlockKind.Heading ? FontWeights.SemiBold : FontWeights.Normal;
        var size = Theme.BodySize;
        t.FontSize = block.Kind switch { BlockKind.Heading => block.Level <= 1 ? size + 5.5 : block.Level == 2 ? size + 3 : size + 1, BlockKind.AssistantMeta or BlockKind.Reasoning or BlockKind.Notice => 12, _ => size };
        t.LineHeight = block.Kind is BlockKind.AssistantMeta or BlockKind.Reasoning or BlockKind.Notice ? 17 : block.Kind == BlockKind.Heading ? Math.Round((size + 5.5) * 1.3) : BodyLine;
        t.Foreground = block.Kind switch
        {
            BlockKind.AssistantMeta or BlockKind.Reasoning or BlockKind.Notice => Theme.TextTertiary,
            BlockKind.Quote => Theme.TextSecondary,
            BlockKind.Error => Theme.Critical,
            BlockKind.Approval => Theme.Caution,
            _ => Theme.Text,
        };
        t.Margin = block.Kind switch
        {
            BlockKind.ListItem => new Thickness(18, 0, 0, 0),
            BlockKind.Quote => new Thickness(14, 0, 0, 0),
            BlockKind.Heading => new Thickness(0, 8, 0, 0),
            _ => new Thickness(0),
        };
        var prefix = block.Kind switch
        {
            BlockKind.ListItem => (block.Extra is { Length: > 0 } m && char.IsAsciiDigit(m[0]) ? m : "•") + " ",
            BlockKind.Quote => "│ ",
            BlockKind.Reasoning => "思考：",
            _ => "",
        };
        var text = block.Kind == BlockKind.Approval && !string.IsNullOrEmpty(block.Extra) ? $"{block.Text}（{block.Extra}）" : block.Text;
        if (block.Kind is BlockKind.Paragraph or BlockKind.ListItem or BlockKind.Quote && (text.Contains('`') || text.Contains("**")))
        {
            t.Inlines.Clear();
            if (prefix.Length > 0) t.Inlines.Add(new Run { Text = prefix });
            foreach (var span in Markdown.Inline(text))
            {
                var run = new Run { Text = span.Text };
                if (span.Bold) run.FontWeight = FontWeights.SemiBold;
                if (span.Code) { run.FontFamily = Theme.Mono; run.Foreground = Theme.Accent; }
                t.Inlines.Add(run);
            }
        }
        else
        {
            t.Text = prefix + text;
        }
    }
}
