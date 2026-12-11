using System.Diagnostics;
using System.Security.Cryptography;
using System.Text.Json;

namespace Crane.Client;

/// <summary>启动时 desktop.json 里记着的那个 Core 怎么办（与 Tauri core.rs 的 classify_previous 一致）。</summary>
public enum PreviousCore
{
    /// <summary>没有，或已经不在了：照常启动。</summary>
    None,
    /// <summary>认得出是桌面 Core，且记录它的壳已经不在：先停掉它再启动。</summary>
    Orphan,
    /// <summary>另一个还在运行的壳（Tauri 版或另一个原生窗口）的 Core，或认不出的进程：拒绝启动，绝不误杀。</summary>
    InUse,
}

/// <summary>state/desktop-shell.json：哪个壳启动了哪个 Core。两个 App 都写这个文件。</summary>
public readonly record struct ShellRecord(int ShellPid, int CorePid);

/// <summary>另一个 Core 正在用这个 CRANE_HOME。界面拿 <see cref="Exception.Message"/> 直接提示用户。</summary>
public sealed class CoreInUseException(string message) : Exception(message);

public sealed class CoreStartException(string message) : Exception(message);

public sealed class CoreHostOptions
{
    public string? CraneHome { get; init; }
    public string AppDir { get; init; } = AppContext.BaseDirectory;
    public string? CoreDir { get; init; }
    public bool PhoneAccess { get; set; }
    public int Port { get; init; } = 7788;
    public TimeSpan ReadyTimeout { get; init; } = TimeSpan.FromSeconds(60);
    public TimeSpan OrphanWait { get; init; } = TimeSpan.FromSeconds(10);
    public string ShellName { get; init; } = "winui";
    /// <summary>额外的环境变量（CI 里隔离用户目录用）。值为 null 表示删掉。</summary>
    public IReadOnlyDictionary<string, string?>? Environment { get; init; }
    public IProcessProbe Probe { get; init; } = SystemProcessProbe.Instance;
}

/// <summary>
/// 托管 Core 子进程，走 Tauri 版的桌面握手约定（plan 第 3 节）：
/// 单 Core 检查 → 拉起 node core-dist/cli.mjs serve --desktop → Job Object + 一直握住 stdin 管道 → 写 desktop-shell.json →
/// 轮询 desktop.json + /api/ping → /api/desktop/bootstrap 换 crd_ 令牌（只在内存里）→ 退出时 /api/shutdown、关管道、5 秒后强制结束。
/// </summary>
public sealed class CoreHost : ICoreEndpoint, IAsyncDisposable
{
    private readonly CoreHostOptions _options;
    private readonly SemaphoreSlim _lifecycle = new(1, 1);
    private Process? _child;
    private StreamWriter? _lifeline;
    private volatile string? _token;
    private volatile int _generation;
    private int _port;

    public CoreHost(CoreHostOptions options)
    {
        _options = options;
        Home = options.CraneHome ?? CorePaths.CraneHome();
        AppLog.Configure(Home);
        Client = new CoreClient(this);
    }

    public string Home { get; }
    public CoreClient Client { get; }
    public int Port => _port;
    public int? CorePid => _child is { HasExited: false } c ? c.Id : null;
    public bool PhoneAccess => _options.PhoneAccess;
    public Uri BaseUri => new($"http://127.0.0.1:{(_port > 0 ? _port : 1)}/");
    public string? Token => _token;
    public int TokenGeneration => _generation;
    /// <summary>Core 换了（令牌恢复、手机连接开关）：界面要重新订阅事件流、重新拉列表。</summary>
    public event Action? Restarted;
    /// <summary>Core 自己退出了（不是 App 叫它退的）。</summary>
    public event Action<int>? Exited;

    public string StateDir => Path.Combine(Home, "state");
    public string DesktopJson => Path.Combine(StateDir, "desktop.json");
    public string ShellJson => Path.Combine(StateDir, "desktop-shell.json");

    public static PreviousCore Classify(int corePid, int me, ShellRecord? record, Func<int, bool> alive, string? identity, bool windows)
    {
        if (corePid == 0 || corePid == me || !alive(corePid)) return PreviousCore.None;
        if (identity == null) return PreviousCore.InUse;
        var isCore = windows ? identity.Contains("node", StringComparison.OrdinalIgnoreCase) : identity.Contains("serve") && identity.Contains("--desktop");
        if (!isCore) return PreviousCore.InUse;
        var shellGone = record is { } r && r.CorePid == corePid && r.ShellPid != me && !alive(r.ShellPid);
        var reparented = !windows && identity.Split(' ', StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() == "1";
        return shellGone || reparented ? PreviousCore.Orphan : PreviousCore.InUse;
    }

    internal static (int Pid, int Port)? ReadDesktopJson(string path)
    {
        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllText(path));
            var pid = doc.RootElement.Num("pid") ?? 0;
            var port = doc.RootElement.Num("port") ?? 0;
            return ((int)pid, (int)port);
        }
        catch (Exception e) when (e is IOException or JsonException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    internal static ShellRecord? ReadShellRecord(string path)
    {
        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllText(path));
            var shell = doc.RootElement.Num("shellPid");
            var core = doc.RootElement.Num("corePid");
            return shell is long s && core is long c ? new ShellRecord((int)s, (int)c) : null;
        }
        catch (Exception e) when (e is IOException or JsonException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    /// <summary>代理变量存在时把 localhost、127.0.0.1、::1 并进 NO_PROXY（Core 连自己不能走代理）。</summary>
    public static void MergeLoopbackNoProxy(IDictionary<string, string?> env)
    {
        var hasProxy = env.Any(kv => !string.IsNullOrEmpty(kv.Value) && kv.Key.ToLowerInvariant() is "node_use_env_proxy" or "http_proxy" or "https_proxy" or "all_proxy");
        if (!hasProxy) return;
        var existing = env.TryGetValue("NO_PROXY", out var a) && !string.IsNullOrEmpty(a) ? a : env.TryGetValue("no_proxy", out var b) ? b ?? "" : "";
        var items = existing.Split(',').Select(s => s.Trim()).Where(s => s.Length > 0).ToList();
        foreach (var host in new[] { "localhost", "127.0.0.1", "::1" })
            if (!items.Any(x => x.Equals(host, StringComparison.OrdinalIgnoreCase))) items.Add(host);
        var merged = string.Join(",", items);
        env["NO_PROXY"] = merged;
        if (env.ContainsKey("no_proxy")) env["no_proxy"] = merged;
    }

    private static string NewSecret() => Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();

    public async Task StartAsync(CancellationToken ct = default)
    {
        await _lifecycle.WaitAsync(ct).ConfigureAwait(false);
        try { await StartLockedAsync(ct).ConfigureAwait(false); }
        finally { _lifecycle.Release(); }
    }

    private async Task CheckPreviousAsync(CancellationToken ct)
    {
        var probe = _options.Probe;
        if (ReadDesktopJson(DesktopJson) is not { Pid: > 0 } previous) return;
        var me = Environment.ProcessId;
        var verdict = Classify(previous.Pid, me, ReadShellRecord(ShellJson), probe.Alive, probe.Identity(previous.Pid), OperatingSystem.IsWindows());
        switch (verdict)
        {
            case PreviousCore.None:
                return;
            case PreviousCore.InUse:
                AppLog.Write($"another desktop Core ({previous.Pid}) is running for this home; refusing to start");
                throw new CoreInUseException("另一个 Crane 桌面 Core 正在使用这个数据目录（可能是 Tauri 版 Crane，或另一个已经打开的 Crane）。同一时间只能运行一个，请先关掉它，再打开这个 App。");
            case PreviousCore.Orphan:
                AppLog.Write($"found a Core ({previous.Pid}) left by a shell that is gone; stopping it");
                if (await WaitGoneAsync(previous.Pid, _options.OrphanWait, ct).ConfigureAwait(false)) { AppLog.Write($"leftover core {previous.Pid} stopped by itself"); return; }
                probe.Terminate(previous.Pid);
                if (await WaitGoneAsync(previous.Pid, TimeSpan.FromSeconds(5), ct).ConfigureAwait(false)) { AppLog.Write($"leftover core {previous.Pid} stopped (terminate)"); return; }
                probe.Kill(previous.Pid);
                if (await WaitGoneAsync(previous.Pid, TimeSpan.FromSeconds(5), ct).ConfigureAwait(false)) { AppLog.Write($"leftover core {previous.Pid} killed"); return; }
                throw new CoreStartException("上次运行留下的 Crane Core 停不下来。请在任务管理器里结束它，再打开 Crane。");
        }
    }

    private async Task<bool> WaitGoneAsync(int pid, TimeSpan within, CancellationToken ct)
    {
        var deadline = DateTime.UtcNow + within;
        while (DateTime.UtcNow < deadline)
        {
            if (!_options.Probe.Alive(pid)) return true;
            await Task.Delay(200, ct).ConfigureAwait(false);
        }
        return !_options.Probe.Alive(pid);
    }

    private async Task StartLockedAsync(CancellationToken ct)
    {
        if (_child is { HasExited: false }) return;
        Directory.CreateDirectory(StateDir);
        await CheckPreviousAsync(ct).ConfigureAwait(false);
        try { File.Delete(DesktopJson); } catch (IOException) { }

        var core = CorePaths.FindCore(_options.AppDir, _options.CoreDir) ?? throw new CoreStartException("找不到 Crane Core（core-dist/cli.mjs）。安装包可能不完整。");
        var node = CorePaths.FindNode(_options.AppDir, core.Root);
        var secret = NewSecret();
        var psi = new ProcessStartInfo(node)
        {
            UseShellExecute = false,
            CreateNoWindow = true, // CREATE_NO_WINDOW
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            WorkingDirectory = core.Root,
            StandardOutputEncoding = System.Text.Encoding.UTF8,
            StandardErrorEncoding = System.Text.Encoding.UTF8,
        };
        foreach (var a in core.NodeArgs) psi.ArgumentList.Add(a);
        psi.ArgumentList.Add(core.Entry);
        psi.ArgumentList.Add("serve");
        psi.ArgumentList.Add("--desktop");
        if (_options.PhoneAccess) psi.ArgumentList.Add("--lan");
        psi.ArgumentList.Add("--port");
        psi.ArgumentList.Add(_options.Port.ToString());
        var env = psi.Environment;
        if (_options.Environment != null)
            foreach (var (k, v) in _options.Environment)
                if (v == null) env.Remove(k); else env[k] = v;
        env["CRANE_HOME"] = Home;
        env["CRANE_DESKTOP_SECRET"] = secret;
        env["CRANE_DESKTOP_PARENT_PID"] = Environment.ProcessId.ToString();
        env.Remove("ELECTRON_RUN_AS_NODE");
        MergeLoopbackNoProxy(env);

        Process child;
        try { child = Process.Start(psi) ?? throw new CoreStartException("无法启动 Crane Core。"); }
        catch (System.ComponentModel.Win32Exception e) { throw new CoreStartException($"无法启动 Crane Core（node）：{e.Message}"); }
        if (OperatingSystem.IsWindows())
        {
            try { JobObject.BindToShell(child.Handle); }
            catch (InvalidOperationException e) { AppLog.Write($"core job object: {e.Message}"); } // 不致命：正常退出照样能停掉 Core
        }
        child.OutputDataReceived += (_, e) => { if (!string.IsNullOrWhiteSpace(e.Data)) AppLog.Write("core: " + e.Data); };
        child.ErrorDataReceived += (_, e) => { if (!string.IsNullOrWhiteSpace(e.Data)) AppLog.Write("core!: " + e.Data); };
        child.BeginOutputReadLine();
        child.BeginErrorReadLine();
        child.EnableRaisingEvents = true;
        child.Exited += (_, _) => OnChildExited(child);
        _child = child;
        _lifeline = child.StandardInput; // 一直握着、不写不关：App 无论怎么结束，管道一关 Core 就自己关机（src/shutdown-signals.ts）
        _token = null;
        _port = 0;
        File.WriteAllText(ShellJson, JsonBody.Object(("shellPid", Environment.ProcessId), ("corePid", child.Id)));

        var deadline = DateTime.UtcNow + _options.ReadyTimeout;
        var port = 0;
        while (port == 0)
        {
            ct.ThrowIfCancellationRequested();
            if (DateTime.UtcNow > deadline) throw new CoreStartException($"等 Crane Core 超时（{(int)_options.ReadyTimeout.TotalSeconds} 秒）。详情见 {Path.Combine(StateDir, "desktop-app.log")}");
            if (child.HasExited) throw new CoreStartException($"Crane Core 启动时退出了（{child.ExitCode}）。详情见 {Path.Combine(StateDir, "desktop-app.log")}");
            if (ReadDesktopJson(DesktopJson) is { } state && state.Pid == child.Id && state.Port is > 0 and < 65536 && await PingAsync(state.Port, ct).ConfigureAwait(false))
            {
                port = state.Port;
                break;
            }
            await Task.Delay(150, ct).ConfigureAwait(false);
        }
        _port = port;
        using var boot = await Client.JsonAsync(HttpMethod.Post, "/api/desktop/bootstrap", JsonBody.Object(("secret", secret)), auth: false, ct).ConfigureAwait(false);
        var token = boot.RootElement.Str("token");
        if (token == null || !token.StartsWith("crd_", StringComparison.Ordinal)) throw new CoreStartException("Crane Core 返回的桌面令牌无效。");
        _token = token;
        Interlocked.Increment(ref _generation);
        AppLog.Write($"ready on http://127.0.0.1:{port}/ (lan={(_options.PhoneAccess ? "true" : "false")}, shell={_options.ShellName})");
    }

    private void OnChildExited(Process child)
    {
        if (!ReferenceEquals(child, _child)) return;
        int code;
        try { code = child.ExitCode; } catch (InvalidOperationException) { code = -1; }
        AppLog.Write($"core exited ({code})");
        Exited?.Invoke(code);
    }

    public async Task<bool> PingAsync(int port, CancellationToken ct)
    {
        try
        {
            using var c = new CoreClient(new FixedEndpoint(new Uri($"http://127.0.0.1:{port}/")));
            using var res = await c.SendAsync(HttpMethod.Get, "/api/ping", null, auth: false, ct: ct).ConfigureAwait(false);
            return res.IsSuccessStatusCode;
        }
        catch (HttpRequestException) { return false; }
        catch (TaskCanceledException) when (!ct.IsCancellationRequested) { return false; }
    }

    /// <summary>令牌被拒后：重新读 desktop.json 握手。bootstrap 的 secret 只能用一次，所以只要 Core 不再认这个令牌，就重启 Core 换一个新的。</summary>
    public async Task<bool> RecoverAsync(int failedGeneration, CancellationToken ct)
    {
        await _lifecycle.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_generation != failedGeneration && _token != null) return true; // 别的请求已经恢复过了
            var state = ReadDesktopJson(DesktopJson);
            var ours = _child is { HasExited: false } c && state is { } s && s.Pid == c.Id;
            if (ours && state!.Value.Port != _port && await PingAsync(state.Value.Port, ct).ConfigureAwait(false))
            {
                _port = state.Value.Port; // 端口换了（不该发生，但 desktop.json 是准的）
                AppLog.Write("core port changed; following desktop.json");
            }
            AppLog.Write(ours ? "desktop token no longer accepted; restarting Core for a new one" : "core is gone; starting it again");
            await StopLockedAsync().ConfigureAwait(false);
            await StartLockedAsync(ct).ConfigureAwait(false);
        }
        catch (Exception e) when (e is CoreStartException or CoreInUseException or CoreApiException or HttpRequestException)
        {
            AppLog.Write($"token recovery failed: {e.Message}");
            return false;
        }
        finally { _lifecycle.Release(); }
        Restarted?.Invoke();
        return true;
    }

    /// <summary>手机连接开关：开 = Core 带 --lan 重启（与 Tauri 一致）。</summary>
    public async Task SetPhoneAccessAsync(bool on, CancellationToken ct = default)
    {
        await _lifecycle.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_options.PhoneAccess == on && _child is { HasExited: false }) return;
            _options.PhoneAccess = on;
            await StopLockedAsync().ConfigureAwait(false);
            await StartLockedAsync(ct).ConfigureAwait(false);
        }
        finally { _lifecycle.Release(); }
        Restarted?.Invoke();
    }

    public async Task StopAsync()
    {
        await _lifecycle.WaitAsync().ConfigureAwait(false);
        try { await StopLockedAsync().ConfigureAwait(false); }
        finally { _lifecycle.Release(); }
    }

    private async Task StopLockedAsync()
    {
        var child = _child;
        var token = _token;
        _child = null;
        _token = null;
        if (child == null) return;
        if (token != null && !child.HasExited)
        {
            try
            {
                using var c = new CoreClient(new FixedEndpoint(BaseUri, token));
                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
                using var res = await c.SendAsync(HttpMethod.Post, "/api/shutdown", "{}", auth: true, ct: cts.Token).ConfigureAwait(false);
            }
            catch (Exception e) when (e is HttpRequestException or TaskCanceledException or CoreApiException)
            {
                AppLog.Write($"graceful shutdown: {e.Message}");
            }
        }
        try { _lifeline?.Dispose(); } catch (IOException) { } // 关管道本身也是关机请求（HTTP 那条发不出去时）
        _lifeline = null;
        using var wait = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        try { await child.WaitForExitAsync(wait.Token).ConfigureAwait(false); }
        catch (OperationCanceledException)
        {
            try { child.Kill(); } catch (InvalidOperationException) { }
            await child.WaitForExitAsync().ConfigureAwait(false);
            AppLog.Write("core killed after shutdown timeout");
        }
        child.Dispose();
        _port = 0;
    }

    public async ValueTask DisposeAsync()
    {
        await StopAsync().ConfigureAwait(false);
        Client.Dispose();
    }

    /// <summary>不需要恢复的固定地址（握手前的 ping / bootstrap、退出时的 shutdown）。</summary>
    private sealed class FixedEndpoint(Uri? uri = null, string? token = null) : ICoreEndpoint
    {
        public Uri BaseUri { get; } = uri ?? new Uri("http://127.0.0.1:1/");
        public string? Token { get; } = token;
        public int TokenGeneration => 0;
        public Task<bool> RecoverAsync(int failedGeneration, CancellationToken ct) => Task.FromResult(false);
    }
}
