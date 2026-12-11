namespace Crane.Client;

/// <summary>
/// 壳层日志 $CRANE_HOME/state/desktop-app.log（与 Tauri 版同一个文件、同一种格式：「unix 秒 + 空格 + 一行」）。
/// 先脱敏再写；换行压成空格；单行最多 2000 个字符。绝不写 Key、令牌、请求体。
/// </summary>
public static class AppLog
{
    private static readonly object Gate = new();
    private static string? _home;

    public const int MaxLine = 2000;

    public static void Configure(string craneHome) => _home = craneHome;

    /// <summary>一行日志实际写成的样子（脱敏、去换行、截断）。单测用。</summary>
    public static string Format(string line)
    {
        var safe = Redactor.RedactLogText(line).Replace('\r', ' ').Replace('\n', ' ');
        return safe.Length > MaxLine ? safe[..MaxLine] : safe;
    }

    public static void Write(string line)
    {
        var home = _home ?? CorePaths.CraneHome();
        try
        {
            var dir = Path.Combine(home, "state");
            Directory.CreateDirectory(dir);
            var text = $"{DateTimeOffset.UtcNow.ToUnixTimeSeconds()} {Format(line)}\n";
            lock (Gate) File.AppendAllText(Path.Combine(dir, "desktop-app.log"), text);
        }
        catch
        {
            // 日志写不进去不影响 App 本身
        }
    }
}
