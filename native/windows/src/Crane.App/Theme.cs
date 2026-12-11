using Microsoft.UI;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Media;
using Color = Windows.UI.Color;

namespace Crane.App;

/// <summary>
/// 取系统控件样式里的画刷（按当前主题：设置里的 跟随系统 / 浅色 / 深色）；取不到时用后备色。视觉是 Crane 自己的，不仿其他产品。
/// 主题在运行中切换时清掉缓存，界面上自绘的行重新建（<see cref="MainWindow.ApplyAppearance"/>）。
/// </summary>
internal static class Theme
{
    private static readonly Dictionary<string, Brush> Cache = [];

    /// <summary>设置里选的主题；Default = 跟随系统（App 启动时的系统主题）。</summary>
    public static ElementTheme Mode { get; private set; } = ElementTheme.Default;

    /// <summary>正文字号（设置里的字号 12–20，与网页版同一刻度）。</summary>
    public static double BodySize { get; private set; } = 14.5;

    public static void Set(ElementTheme mode, double fontSize)
    {
        Mode = mode;
        BodySize = Math.Clamp(fontSize - 0.5, 11.5, 19.5);
        Cache.Clear();
    }

    private static bool Dark => Mode switch
    {
        ElementTheme.Dark => true,
        ElementTheme.Light => false,
        _ => Application.Current.RequestedTheme == ApplicationTheme.Dark,
    };

    public static Brush Get(string key, Color fallback)
    {
        if (Cache.TryGetValue(key, out var cached)) return cached;
        var brush = Lookup(key) ?? new SolidColorBrush(fallback);
        Cache[key] = brush;
        return brush;
    }

    /// <summary>在系统控件样式的主题字典里找（深色字典的键是 Default）。</summary>
    private static Brush? Lookup(string key)
    {
        var themeKey = Dark ? "Default" : "Light";
        foreach (var dict in Application.Current.Resources.MergedDictionaries.Prepend(Application.Current.Resources))
        {
            if (dict.ThemeDictionaries.TryGetValue(themeKey, out var td) && td is ResourceDictionary rd && rd.TryGetValue(key, out var v) && v is Brush b) return b;
            foreach (var inner in dict.MergedDictionaries)
                if (inner.ThemeDictionaries.TryGetValue(themeKey, out var td2) && td2 is ResourceDictionary rd2 && rd2.TryGetValue(key, out var v2) && v2 is Brush b2) return b2;
        }
        return Application.Current.Resources.TryGetValue(key, out var any) && any is Brush plain ? plain : null;
    }

    public static Brush Text => Get("TextFillColorPrimaryBrush", Dark ? Colors.White : Colors.Black);
    public static Brush TextSecondary => Get("TextFillColorSecondaryBrush", ColorHelper.FromArgb(255, 96, 96, 96));
    public static Brush TextTertiary => Get("TextFillColorTertiaryBrush", ColorHelper.FromArgb(255, 128, 128, 128));
    public static Brush Card => Get("CardBackgroundFillColorDefaultBrush", Dark ? ColorHelper.FromArgb(255, 43, 43, 43) : ColorHelper.FromArgb(255, 250, 250, 250));
    public static Brush Subtle => Get("SubtleFillColorSecondaryBrush", ColorHelper.FromArgb(20, 128, 128, 128));
    public static Brush CodeBack => Get("ControlFillColorSecondaryBrush", Dark ? ColorHelper.FromArgb(255, 50, 50, 50) : ColorHelper.FromArgb(255, 243, 243, 243));
    public static Brush Accent => Get("AccentFillColorDefaultBrush", ColorHelper.FromArgb(255, 0, 95, 184));
    public static Brush UserBubble => Get("ControlFillColorTertiaryBrush", Dark ? ColorHelper.FromArgb(255, 45, 52, 64) : ColorHelper.FromArgb(255, 235, 240, 248));
    public static Brush Critical => Get("SystemFillColorCriticalBrush", ColorHelper.FromArgb(255, 196, 43, 28));
    public static Brush Success => Get("SystemFillColorSuccessBrush", ColorHelper.FromArgb(255, 15, 123, 15));
    public static Brush Caution => Get("SystemFillColorCautionBrush", ColorHelper.FromArgb(255, 157, 93, 0));
    public static Brush Divider => Get("DividerStrokeColorDefaultBrush", ColorHelper.FromArgb(25, 128, 128, 128));
    public static Brush Layer => Get("LayerFillColorDefaultBrush", Dark ? ColorHelper.FromArgb(128, 32, 32, 32) : ColorHelper.FromArgb(128, 255, 255, 255));
    public static Brush Window => Get("SolidBackgroundFillColorBaseBrush", Dark ? ColorHelper.FromArgb(255, 32, 32, 32) : ColorHelper.FromArgb(255, 243, 243, 243));

    public static readonly FontFamily Mono = new("Cascadia Mono, Consolas, Microsoft YaHei UI");
    public static readonly FontFamily Body = new("Segoe UI Variable Text, Microsoft YaHei UI, Segoe UI");
}
