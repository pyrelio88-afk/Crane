using System.Text.Json;

namespace Crane.Client;

/// <summary>
/// 手机连接开关：读写 Tauri 版的同一份 desktop-preferences.json（%APPDATA%\ai.crane.desktop\），两个 App 看到的是同一个开关。
/// 格式与 Tauri 的 prefs.rs 一致：{"phoneAccess": bool, "phoneTls": false}。Electron 旧偏好的迁移由 Tauri 负责，这里不做。
/// </summary>
public sealed class DesktopPrefs
{
    public const string FileName = "desktop-preferences.json";
    public const string TauriIdentifier = "ai.crane.desktop";

    public string Path { get; }

    public DesktopPrefs(string? configDir = null)
    {
        configDir ??= DefaultConfigDir();
        Path = System.IO.Path.Combine(configDir, FileName);
    }

    /// <summary>Tauri 的 app_config_dir：Windows 是 %APPDATA%\ai.crane.desktop，Linux 是 ~/.config/ai.crane.desktop。</summary>
    public static string DefaultConfigDir()
    {
        var env = Environment.GetEnvironmentVariable("CRANE_DESKTOP_PREFS_DIR");
        if (!string.IsNullOrEmpty(env)) return env;
        var appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
        return System.IO.Path.Combine(appData, TauriIdentifier);
    }

    public static bool? PhoneAccessFrom(string text)
    {
        try
        {
            using var doc = JsonDocument.Parse(text);
            return doc.RootElement.ValueKind == JsonValueKind.Object && doc.RootElement.TryGetProperty("phoneAccess", out var v) && (v.ValueKind == JsonValueKind.True || v.ValueKind == JsonValueKind.False)
                ? v.GetBoolean()
                : null;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    public bool PhoneAccess
    {
        get
        {
            try { return File.Exists(Path) && (PhoneAccessFrom(File.ReadAllText(Path)) ?? false); }
            catch (IOException) { return false; }
        }
    }

    public void SetPhoneAccess(bool on)
    {
        Directory.CreateDirectory(System.IO.Path.GetDirectoryName(Path)!);
        var tmp = Path + ".tmp-" + Environment.ProcessId;
        File.WriteAllText(tmp, on ? "{\"phoneAccess\":true,\"phoneTls\":false}" : "{\"phoneAccess\":false,\"phoneTls\":false}");
        File.Move(tmp, Path, overwrite: true);
    }
}
