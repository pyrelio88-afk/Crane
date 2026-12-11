using Microsoft.UI;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Media;
using Color = Windows.UI.Color;

namespace Crane.App;

/// <summary>取系统控件样式里的画刷（跟随深色 / 浅色）；取不到时用后备色。视觉是 Crane 自己的，不仿其他产品。</summary>
internal static class Theme
{
    private static readonly Dictionary<string, Brush> Cache = [];

    public static Brush Get(string key, Color fallback)
    {
        if (Cache.TryGetValue(key, out var cached)) return cached;
        Brush brush = Application.Current.Resources.TryGetValue(key, out var v) && v is Brush b ? b : new SolidColorBrush(fallback);
        Cache[key] = brush;
        return brush;
    }

    public static Brush Text => Get("TextFillColorPrimaryBrush", Colors.Black);
    public static Brush TextSecondary => Get("TextFillColorSecondaryBrush", ColorHelper.FromArgb(255, 96, 96, 96));
    public static Brush TextTertiary => Get("TextFillColorTertiaryBrush", ColorHelper.FromArgb(255, 128, 128, 128));
    public static Brush Card => Get("CardBackgroundFillColorDefaultBrush", ColorHelper.FromArgb(255, 250, 250, 250));
    public static Brush Subtle => Get("SubtleFillColorSecondaryBrush", ColorHelper.FromArgb(20, 0, 0, 0));
    public static Brush CodeBack => Get("ControlFillColorSecondaryBrush", ColorHelper.FromArgb(255, 243, 243, 243));
    public static Brush Accent => Get("AccentFillColorDefaultBrush", ColorHelper.FromArgb(255, 0, 95, 184));
    public static Brush UserBubble => Get("ControlFillColorTertiaryBrush", ColorHelper.FromArgb(255, 235, 240, 248));
    public static Brush Critical => Get("SystemFillColorCriticalBrush", ColorHelper.FromArgb(255, 196, 43, 28));
    public static Brush Success => Get("SystemFillColorSuccessBrush", ColorHelper.FromArgb(255, 15, 123, 15));
    public static Brush Caution => Get("SystemFillColorCautionBrush", ColorHelper.FromArgb(255, 157, 93, 0));
    public static Brush Divider => Get("DividerStrokeColorDefaultBrush", ColorHelper.FromArgb(25, 0, 0, 0));
    public static Brush Layer => Get("LayerFillColorDefaultBrush", ColorHelper.FromArgb(128, 255, 255, 255));

    public static readonly FontFamily Mono = new("Cascadia Mono, Consolas, Microsoft YaHei UI");
    public static readonly FontFamily Body = new("Segoe UI Variable Text, Microsoft YaHei UI, Segoe UI");
}
