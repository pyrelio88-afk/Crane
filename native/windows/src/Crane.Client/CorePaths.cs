namespace Crane.Client;

/// <summary>Core 和 node 在哪、CRANE_HOME 在哪（plan 第 3 节 1、3、4 步）。</summary>
public static class CorePaths
{
    /// <summary>CRANE_HOME（空则 %USERPROFILE%\.crane；与 Tauri 版共用）。</summary>
    public static string CraneHome()
    {
        var env = Environment.GetEnvironmentVariable("CRANE_HOME");
        if (!string.IsNullOrEmpty(env)) return env;
        var user = Environment.GetEnvironmentVariable("USERPROFILE");
        if (string.IsNullOrEmpty(user)) user = Environment.GetEnvironmentVariable("HOME");
        if (string.IsNullOrEmpty(user)) user = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        return Path.Combine(string.IsNullOrEmpty(user) ? "." : user, ".crane");
    }

    /// <summary>Windows 的 \\?\D:\… 与 \\?\UNC\host\share\… 转成普通路径：Node 不能用这种入口路径（EISDIR: lstat 'D:'）。</summary>
    public static string PlainPath(string p)
    {
        if (p.StartsWith(@"\\?\UNC\", StringComparison.Ordinal)) return @"\\" + p[8..];
        if (p.StartsWith(@"\\?\", StringComparison.Ordinal) && p.Length > 5 && p[5] == ':') return p[4..];
        return p;
    }

    public sealed record CoreEntry(string Root, string Entry, string[] NodeArgs);

    /// <summary>
    /// 找 Core：先看 CRANE_CORE_DIR（CI、开发），再看 App 目录下的 core\（zip 包的布局），最后往上找仓库根（dotnet run）。
    /// 打包好的是 core-dist\cli.mjs；仓库里是 src\cli.ts（--experimental-strip-types）。
    /// </summary>
    public static CoreEntry? FindCore(string appDir, string? envCoreDir = null)
    {
        envCoreDir ??= Environment.GetEnvironmentVariable("CRANE_CORE_DIR");
        var candidates = new List<string>();
        if (!string.IsNullOrEmpty(envCoreDir)) candidates.Add(envCoreDir);
        candidates.Add(Path.Combine(appDir, "core"));
        var dir = new DirectoryInfo(appDir);
        for (var i = 0; i < 8 && dir != null; i++, dir = dir.Parent) candidates.Add(dir.FullName);
        foreach (var raw in candidates)
        {
            var root = PlainPath(Path.GetFullPath(raw));
            var bundled = Path.Combine(root, "core-dist", "cli.mjs");
            if (File.Exists(bundled)) return new CoreEntry(root, bundled, ["--no-warnings"]);
            var source = Path.Combine(root, "src", "cli.ts");
            if (File.Exists(source) && File.Exists(Path.Combine(root, "package.json")))
                return new CoreEntry(root, source, ["--experimental-strip-types", "--no-warnings"]);
        }
        return null;
    }

    /// <summary>App 可执行文件旁的 node(.exe)，其次 Core 目录里的，否则 PATH 上的 node。</summary>
    public static string FindNode(string appDir, string coreRoot)
    {
        var exe = OperatingSystem.IsWindows() ? "node.exe" : "node";
        foreach (var dir in new[] { appDir, coreRoot })
        {
            var candidate = Path.Combine(dir, exe);
            if (File.Exists(candidate)) return candidate;
        }
        return "node";
    }
}
