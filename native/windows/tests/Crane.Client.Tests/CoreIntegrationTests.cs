using System.Diagnostics;
using System.Text.Json;
using Crane.Client;
using Xunit;
using Xunit.Abstractions;

/// <summary>
/// 对真实 Core（core-dist/cli.mjs）跑连接层：握手、单 Core、令牌失效后恢复、残留 Core 清理、日志里没有令牌。
/// Core 目录取 CRANE_CORE_DIR（CI：打包好的 Core + node.exe），否则往上找仓库里的 core-dist。
/// 找不到时跳过；CRANE_REQUIRE_CORE=1（CI）时找不到就失败。
/// </summary>
public class CoreIntegrationTests(ITestOutputHelper output)
{
    private static string? CoreDir()
    {
        var env = Environment.GetEnvironmentVariable("CRANE_CORE_DIR");
        if (!string.IsNullOrEmpty(env) && File.Exists(Path.Combine(env, "core-dist", "cli.mjs"))) return env;
        for (var d = new DirectoryInfo(AppContext.BaseDirectory); d != null; d = d.Parent)
            if (File.Exists(Path.Combine(d.FullName, "core-dist", "cli.mjs"))) return d.FullName;
        if (Environment.GetEnvironmentVariable("CRANE_REQUIRE_CORE") == "1") throw new InvalidOperationException("CRANE_REQUIRE_CORE=1 but no Core bundle found");
        return null;
    }

    private static CoreHostOptions Options(string core, string home, TimeSpan? orphanWait = null) => new()
    {
        CraneHome = home,
        AppDir = core,
        CoreDir = core,
        Port = 0,
        OrphanWait = orphanWait ?? TimeSpan.FromSeconds(10),
        ShellName = "winui-test",
        Environment = new Dictionary<string, string?> { ["CRANE_USER_HOME"] = Path.Combine(home, "user-home") },
    };

    private static string NewHome() => Directory.CreateTempSubdirectory("crane-native-it-").FullName;

    [Fact]
    public async Task DesktopHandshakeThreadsAndCleanShutdown()
    {
        if (CoreDir() is not { } core) { output.WriteLine("SKIP: no Core bundle"); return; }
        var home = NewHome();
        var sw = Stopwatch.StartNew();
        var host = new CoreHost(Options(core, home));
        await host.StartAsync();
        output.WriteLine($"Core ready + bootstrap: {sw.ElapsedMilliseconds} ms");
        var pid = host.CorePid!.Value;
        Assert.StartsWith("crd_", host.Token);
        Assert.Equal((pid, host.Port), CoreHost.ReadDesktopJson(host.DesktopJson));
        Assert.Equal(new ShellRecord(Environment.ProcessId, pid), CoreHost.ReadShellRecord(host.ShellJson));
        using (var threads = await host.Client.GetAsync("/api/threads")) Assert.Equal(JsonValueKind.Array, threads.RootElement.ValueKind);
        // 没令牌：401 + Bearer realm="Crane Core"
        using (var raw = new HttpClient(new SocketsHttpHandler { UseProxy = false }))
        {
            using var res = await raw.GetAsync($"http://127.0.0.1:{host.Port}/api/threads");
            Assert.Equal(401, (int)res.StatusCode);
            Assert.Contains(res.Headers.WwwAuthenticate, h => (h.Parameter ?? "").Contains("Crane Core"));
        }
        var token = host.Token!;
        await host.StopAsync();
        Assert.False(SystemProcessProbe.Instance.Alive(pid));
        Assert.False(File.Exists(host.DesktopJson));
        var log = File.ReadAllText(Path.Combine(home, "state", "desktop-app.log"));
        Assert.Contains("shell=winui-test", log);
        Assert.DoesNotContain(token, log);
        Directory.Delete(home, true);
    }

    [Fact]
    public async Task SecondShellOnTheSameHomeIsRefused()
    {
        if (CoreDir() is not { } core) { output.WriteLine("SKIP: no Core bundle"); return; }
        var home = NewHome();
        await using var first = new CoreHost(Options(core, home));
        await first.StartAsync();
        var second = new CoreHost(Options(core, home));
        var e = await Assert.ThrowsAsync<CoreInUseException>(() => second.StartAsync());
        Assert.Contains("同一时间只能运行一个", e.Message);
        Assert.True(SystemProcessProbe.Instance.Alive(first.CorePid!.Value)); // 另一个的 Core 没被动
        await first.StopAsync();
        Directory.Delete(home, true);
    }

    [Fact]
    public async Task RevokedTokenIsRecoveredByANewHandshake()
    {
        if (CoreDir() is not { } core) { output.WriteLine("SKIP: no Core bundle"); return; }
        var home = NewHome();
        await using var host = new CoreHost(Options(core, home));
        await host.StartAsync();
        var firstPid = host.CorePid!.Value;
        var restarted = 0;
        host.Restarted += () => restarted++;
        string current;
        using (var devices = await host.Client.GetAsync("/api/devices"))
        {
            var list = devices.RootElement.ValueKind == JsonValueKind.Array ? devices.RootElement : devices.RootElement.GetProperty("devices");
            current = list.EnumerateArray().First(d => d.Bool("current") == true).Str("id")!;
        }
        using (await host.Client.JsonAsync(HttpMethod.Delete, $"/api/devices/{CoreClient.Escape(current)}")) { }
        var sw = Stopwatch.StartNew();
        using (var threads = await host.Client.GetAsync("/api/threads")) Assert.Equal(JsonValueKind.Array, threads.RootElement.ValueKind);
        output.WriteLine($"recovery (restart Core + bootstrap + retry): {sw.ElapsedMilliseconds} ms");
        Assert.Equal(1, restarted);
        Assert.NotEqual(firstPid, host.CorePid);
        Assert.False(SystemProcessProbe.Instance.Alive(firstPid));
        await host.StopAsync();
        Directory.Delete(home, true);
    }

    [Fact]
    public async Task OrphanCoreWhoseShellIsGoneIsStoppedThenReplaced()
    {
        if (CoreDir() is not { } core) { output.WriteLine("SKIP: no Core bundle"); return; }
        var home = NewHome();
        // 一个「壳已经不在了」的 Core：自己拉起，desktop-shell.json 里记一个早已退出的壳 pid
        var dead = Process.Start(new ProcessStartInfo(CorePaths.FindNode(core, core), ["-e", "0"]) { UseShellExecute = false })!;
        dead.WaitForExit();
        var psi = new ProcessStartInfo(CorePaths.FindNode(core, core)) { UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true, WorkingDirectory = core };
        foreach (var a in new[] { "--no-warnings", Path.Combine(core, "core-dist", "cli.mjs"), "serve", "--desktop", "--port", "0" }) psi.ArgumentList.Add(a);
        psi.Environment["CRANE_HOME"] = home;
        psi.Environment["CRANE_USER_HOME"] = Path.Combine(home, "user-home");
        var orphan = Process.Start(psi)!;
        var desktopJson = Path.Combine(home, "state", "desktop.json");
        for (var i = 0; i < 300 && CoreHost.ReadDesktopJson(desktopJson)?.Pid != orphan.Id; i++) await Task.Delay(100);
        File.WriteAllText(Path.Combine(home, "state", "desktop-shell.json"), JsonBody.Object(("shellPid", dead.Id), ("corePid", orphan.Id)));
        await using var host = new CoreHost(Options(core, home, TimeSpan.FromSeconds(1)));
        await host.StartAsync();
        Assert.True(orphan.WaitForExit(10_000));
        Assert.NotEqual(orphan.Id, host.CorePid);
        Assert.Contains("left by a shell that is gone", File.ReadAllText(Path.Combine(home, "state", "desktop-app.log")));
        await host.StopAsync();
        Directory.Delete(home, true);
    }

    [Fact]
    public void JobObjectEndsCoreWhenTheShellGoes()
    {
        if (!OperatingSystem.IsWindows()) { output.WriteLine("SKIP: Windows only"); return; }
        if (CoreDir() is not { } core) { output.WriteLine("SKIP: no Core bundle"); return; }
        var child = Process.Start(new ProcessStartInfo(CorePaths.FindNode(core, core), ["-e", "setInterval(()=>{},1000)"]) { UseShellExecute = false, CreateNoWindow = true })!;
        var job = JobObject.Create(JobObject.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JobObject.JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK);
        Assert.NotEqual(0, job);
        JobObject.Assign(job, child.Handle);
        Assert.False(child.WaitForExit(500));
        JobObject.CloseHandle(job); // 等同于壳进程结束：系统关掉句柄
        Assert.True(child.WaitForExit(5000));
    }
}

public class SessionFeedIntegrationTests(ITestOutputHelper output)
{
    [Fact]
    public async Task LoadsPagesThenFollowsTheLiveStream()
    {
        string? core = null;
        var env = Environment.GetEnvironmentVariable("CRANE_CORE_DIR");
        if (!string.IsNullOrEmpty(env) && File.Exists(Path.Combine(env, "core-dist", "cli.mjs"))) core = env;
        for (var d = new DirectoryInfo(AppContext.BaseDirectory); core == null && d != null; d = d.Parent)
            if (File.Exists(Path.Combine(d.FullName, "core-dist", "cli.mjs"))) core = d.FullName;
        if (core == null) { output.WriteLine("SKIP: no Core bundle"); return; }
        var home = Directory.CreateTempSubdirectory("crane-native-feed-").FullName;
        // 450 个落盘事件 → 3 页
        var dir = Path.Combine(home, "roles", "coder", "sessions");
        Directory.CreateDirectory(dir);
        var lines = new List<string> { "{\"type\":\"session_start\",\"v\":2,\"roleId\":\"coder\",\"skipGreeting\":true,\"id\":1,\"ts\":1,\"turn\":0}" };
        long id = 1;
        for (var turn = 1; lines.Count < 450; turn++)
        {
            lines.Add($"{{\"type\":\"user\",\"text\":\"第 {turn} 轮\",\"id\":{++id},\"ts\":{id},\"turn\":{turn}}}");
            lines.Add($"{{\"type\":\"assistant\",\"text\":\"回复 {turn}\\n\\n第二段\",\"id\":{++id},\"ts\":{id},\"turn\":{turn}}}");
            lines.Add($"{{\"type\":\"done\",\"text\":\"\",\"status\":\"done\",\"id\":{++id},\"ts\":{id},\"turn\":{turn}}}");
        }
        File.WriteAllText(Path.Combine(dir, "1700000000000-feedtest.jsonl"), string.Join("\n", lines) + "\n");
        await using var host = new CoreHost(new CoreHostOptions { CraneHome = home, AppDir = core, CoreDir = core, Port = 0, Environment = new Dictionary<string, string?> { ["CRANE_USER_HOME"] = Path.Combine(home, "user-home") } });
        await host.StartAsync();
        using var threads = await host.Client.GetAsync("/api/threads");
        var thread = Crane.Client.Timeline.ThreadInfo.ParseList(threads.RootElement).Single(t => t.Id == "1700000000000-feedtest");
        Assert.Equal("第 1 轮", thread.Title);
        var gate = new object();
        using var feed = new SessionFeed(host.Client, thread, a => { lock (gate) a(); });
        await feed.LoadAsync(CancellationToken.None);
        output.WriteLine($"load: {feed.LastLoad}");
        Assert.Equal(3, feed.LastLoad.Pages);
        Assert.Equal(lines.Count, feed.LastLoad.Events);
        Assert.Equal(lines.Count, feed.Cursor.Id);
        var before = feed.Model.Count;
        var done = new TaskCompletionSource();
        feed.LiveEvent += e => { if (e.Type == "done") done.TrySetResult(); };
        feed.StartLive();
        await Task.Delay(300);
        // 没有配号池：这一轮会以错误结束，但 user / done 事件照样经实时流到达
        await feed.SendAsync("没有号池时的一条消息");
        var finished = await Task.WhenAny(done.Task, Task.Delay(30_000));
        Assert.Same(done.Task, finished);
        await Task.Delay(100);
        lock (gate)
        {
            Assert.True(feed.Model.Count > before);
            Assert.Contains(feed.Model.Items, i => i.Text == "没有号池时的一条消息");
            Assert.False(feed.Model.Running);
        }
        feed.StopLive();
        await host.StopAsync();
        Directory.Delete(home, true);
    }
}
