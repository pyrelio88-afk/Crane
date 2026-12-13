using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using ShapePath = Microsoft.UI.Xaml.Shapes.Path;

namespace Crane.App;

internal static class CraneGlyph
{
    // Keep the original TextBlock in the automation tree. Scale the entire 24-unit grid,
    // not each path's bounding box, so a narrow check and a round state align.
    public static Grid Beside(TextBlock text, out ShapePath mark)
    {
        mark = new ShapePath
        {
            Width = 24, Height = 24, StrokeThickness = 1.65, Stroke = text.Foreground,
            StrokeStartLineCap = PenLineCap.Round, StrokeEndLineCap = PenLineCap.Round,
            StrokeLineJoin = PenLineJoin.Round, IsHitTestVisible = false,
        };
        var grid = new Grid();
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(21) });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        grid.Children.Add(new Viewbox { Child = mark, Width = 16, Height = 16,
            VerticalAlignment = VerticalAlignment.Top, HorizontalAlignment = HorizontalAlignment.Left });
        Grid.SetColumn(text, 1);
        grid.Children.Add(text);
        return grid;
    }

    public static Grid Beside(TextBlock text, Glyph glyph)
    {
        var grid = Beside(text, out var mark);
        mark.Data = GlyphPaths.Build(glyph);
        return grid;
    }
}
