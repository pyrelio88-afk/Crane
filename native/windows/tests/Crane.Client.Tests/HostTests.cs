using Crane.Client;
using Xunit;

public class HostTests
{
    [Fact]
    public void LeftoverCoreOnlyWhenRecognisedAndItsShellIsGone()
    {
        foreach (var windows in new[] { true, false })
        {
            var coreId = windows ? "node" : "777 /opt/crane/node core-dist/cli.mjs serve --desktop --port 7788";
            var rec = new ShellRecord(777, 4242);
            bool AliveAll(int _) => true;
            bool ShellDead(int p) => p != 777;
            Assert.Equal(PreviousCore.Orphan, CoreHost.Classify(4242, 1000, rec, ShellDead, coreId, windows));
            Assert.Equal(PreviousCore.InUse, CoreHost.Classify(4242, 1000, rec, AliveAll, coreId, windows)); // 它的壳还在（比如 Tauri 版开着）
            Assert.Equal(PreviousCore.None, CoreHost.Classify(4242, 1000, rec, p => p != 4242, coreId, windows));
            Assert.Equal(PreviousCore.None, CoreHost.Classify(4242, 4242, rec, AliveAll, coreId, windows));
            Assert.Equal(PreviousCore.InUse, CoreHost.Classify(4242, 1000, rec, ShellDead, null, windows)); // 认不出：绝不杀
            Assert.Equal(PreviousCore.InUse, CoreHost.Classify(4242, 1000, rec, ShellDead, windows ? "chrome" : "1 /usr/bin/vim notes.txt", windows));
            Assert.Equal(PreviousCore.InUse, CoreHost.Classify(4242, 1000, new ShellRecord(777, 9), ShellDead, coreId, windows));
        }
        Assert.Equal(PreviousCore.Orphan, CoreHost.Classify(4242, 1000, null, _ => true, "1 /opt/crane/node core-dist/cli.mjs serve --desktop", windows: false));
    }

    [Fact]
    public void VerbatimWindowsPathsBecomePlain()
    {
        Assert.Equal(@"D:\a\Crane\core", CorePaths.PlainPath(@"\\?\D:\a\Crane\core"));
        Assert.Equal(@"\\srv\share\core", CorePaths.PlainPath(@"\\?\UNC\srv\share\core"));
        Assert.Equal("/opt/crane/core", CorePaths.PlainPath("/opt/crane/core"));
        Assert.Equal(@"\\?\Volume{x}\core", CorePaths.PlainPath(@"\\?\Volume{x}\core"));
    }

    [Fact]
    public void LoopbackJoinsNoProxyOnlyWhenAProxyIsSet()
    {
        var none = new Dictionary<string, string?> { ["PATH"] = "x" };
        CoreHost.MergeLoopbackNoProxy(none);
        Assert.False(none.ContainsKey("NO_PROXY"));

        var env = new Dictionary<string, string?> { ["HTTPS_PROXY"] = "http://10.0.0.1:8080", ["NO_PROXY"] = "corp.example,LOCALHOST" };
        CoreHost.MergeLoopbackNoProxy(env);
        Assert.Equal("corp.example,LOCALHOST,127.0.0.1,::1", env["NO_PROXY"]);
    }

    [Fact]
    public void DesktopAndShellJsonParsing()
    {
        var dir = Directory.CreateTempSubdirectory("crane-host-").FullName;
        File.WriteAllText(Path.Combine(dir, "d.json"), "{\"pid\":123,\"port\":7788,\"startedAt\":1}");
        File.WriteAllText(Path.Combine(dir, "s.json"), "{\"shellPid\":5,\"corePid\":123}");
        File.WriteAllText(Path.Combine(dir, "bad.json"), "{nope");
        Assert.Equal((123, 7788), CoreHost.ReadDesktopJson(Path.Combine(dir, "d.json")));
        Assert.Equal(new ShellRecord(5, 123), CoreHost.ReadShellRecord(Path.Combine(dir, "s.json")));
        Assert.Null(CoreHost.ReadDesktopJson(Path.Combine(dir, "bad.json")));
        Assert.Null(CoreHost.ReadShellRecord(Path.Combine(dir, "missing.json")));
        Directory.Delete(dir, true);
    }

    [Fact]
    public void PhonePrefsAreTheTauriFile()
    {
        var dir = Directory.CreateTempSubdirectory("crane-prefs-").FullName;
        var prefs = new DesktopPrefs(dir);
        Assert.False(prefs.PhoneAccess);
        // Tauri 写的格式
        File.WriteAllText(prefs.Path, "{\"phoneAccess\":true,\"phoneTls\":false}");
        Assert.True(prefs.PhoneAccess);
        prefs.SetPhoneAccess(false);
        Assert.Equal("{\"phoneAccess\":false,\"phoneTls\":false}", File.ReadAllText(prefs.Path));
        File.WriteAllText(prefs.Path, "not json");
        Assert.False(prefs.PhoneAccess);
        Assert.Equal(DesktopPrefs.FileName, Path.GetFileName(prefs.Path));
        Directory.Delete(dir, true);
    }

    [Fact]
    public void FindsBundledCoreAndNode()
    {
        var app = Directory.CreateTempSubdirectory("crane-app-").FullName;
        Directory.CreateDirectory(Path.Combine(app, "core", "core-dist"));
        File.WriteAllText(Path.Combine(app, "core", "core-dist", "cli.mjs"), "");
        var entry = CorePaths.FindCore(app, envCoreDir: "");
        Assert.NotNull(entry);
        Assert.Equal(Path.Combine(app, "core"), entry!.Root);
        Assert.Equal(["--no-warnings"], entry.NodeArgs);
        var nodeName = OperatingSystem.IsWindows() ? "node.exe" : "node";
        Assert.Equal("node", CorePaths.FindNode(app, entry.Root));
        File.WriteAllText(Path.Combine(app, "core", nodeName), "");
        Assert.Equal(Path.Combine(app, "core", nodeName), CorePaths.FindNode(app, entry.Root));
        Directory.Delete(app, true);
    }
}
