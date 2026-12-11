using System.Diagnostics;
using System.Text;
using System.Text.Json;
using Crane.Client;
using Crane.Client.Timeline;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Media;

namespace Crane.App;

/// <summary>每帧间隔（CompositionTarget.Rendering，界面线程每帧回调一次；与网页版的 requestAnimationFrame 间隔对应）。</summary>
internal sealed class FrameRecorder
{
    private readonly Stopwatch _clock = Stopwatch.StartNew();
    private readonly List<double> _frames = [];
    private double _last = -1;
    private bool _on;

    public void Start()
    {
        if (_on) return;
        _on = true;
        _last = -1;
        _frames.Clear();
        CompositionTarget.Rendering += Tick;
    }

    public List<double> Stop()
    {
        if (_on) CompositionTarget.Rendering -= Tick;
        _on = false;
        return [.. _frames];
    }

    private void Tick(object? sender, object e)
    {
        // 帧时间戳用 RenderingTime（这一帧的时刻，与网页版 requestAnimationFrame 回调参数同口径）；
        // 取不到时退回回调时刻（含回调本身的抖动）
        var callback = _clock.Elapsed.TotalMilliseconds;
        var now = e is RenderingEventArgs r ? r.RenderingTime.TotalMilliseconds : callback;
        if (_last >= 0)
        {
            _frames.Add(now - _last);
            // 诊断：这一帧间隔里，上一次回调从进入到返回用了多久（界面线程在这一帧里干了多少活）
            _work.Add(_lastEnd - _lastCallback);
            _gap.Add(callback - _lastEnd);
            _times.Add(now - _start);
        }
        _last = now;
        _lastCallback = callback;
        _lastEnd = _clock.Elapsed.TotalMilliseconds;
    }

    /// <summary>本次回调返回后调用：记下回调结束时刻（同一帧里排在后面的 Rendering 处理函数也算进去，见 MarkFrameEnd）。</summary>
    public void MarkFrameEnd()
    {
        if (_on) _lastEnd = _clock.Elapsed.TotalMilliseconds;
    }

    private readonly List<double> _work = [];
    private readonly List<double> _gap = [];
    private readonly List<double> _times = [];
    private double _lastCallback, _lastEnd, _start;

    public void StartTimed()
    {
        _work.Clear(); _gap.Clear(); _times.Clear();
        _start = _clock.Elapsed.TotalMilliseconds;
        Start();
    }

    /// <summary>最长的几帧：出现时刻、间隔、上一帧界面线程回调耗时、回调之外的空档。</summary>
    public List<double[]> Longest(int n)
    {
        var idx = Enumerable.Range(0, _frames.Count).OrderByDescending(i => _frames[i]).Take(n).OrderBy(i => i).ToList();
        return idx.Select(i => new[] { Math.Round(_times[i], 0), Math.Round(_frames[i], 1), Math.Round(_work[i], 1), Math.Round(_gap[i], 1) }).ToList();
    }

    /// <summary>用回调时刻（Stopwatch）算的最长帧间隔，与 RenderingTime 口径对照。</summary>
    public double StopwatchMax()
    {
        double max = 0;
        for (var i = 0; i < _work.Count; i++) max = Math.Max(max, _work[i] + _gap[i]);
        return max;
    }

    /// <summary>回调耗时的分布。</summary>
    public double[] WorkStats()
    {
        var sorted = _work.OrderBy(x => x).ToList();
        double P(double q) => sorted.Count == 0 ? 0 : sorted[Math.Min(sorted.Count - 1, (int)Math.Floor(sorted.Count * q))];
        return [Math.Round(P(0.5), 2), Math.Round(P(0.95), 2), Math.Round(P(0.99), 2), Math.Round(sorted.Count == 0 ? 0 : sorted[^1], 2)];
    }

    public static Dictionary<string, object?> Stats(List<double> frames)
    {
        var sorted = frames.OrderBy(x => x).ToList();
        double P(double q) => sorted.Count == 0 ? 0 : sorted[Math.Min(sorted.Count - 1, (int)Math.Floor(sorted.Count * q))];
        return new()
        {
            ["frames"] = frames.Count,
            ["framesOver33ms"] = frames.Count(d => d > 33.4),
            ["framesOver50ms"] = frames.Count(d => d > 50),
            ["p50FrameMs"] = Math.Round(P(0.5), 1),
            ["p95FrameMs"] = Math.Round(P(0.95), 1),
            ["p99FrameMs"] = Math.Round(P(0.99), 1),
            ["maxFrameMs"] = Math.Round(sorted.Count == 0 ? 0 : sorted[^1], 1),
        };
    }
}

/// <summary>
/// 性能门槛的场景脚本（CRANE_NATIVE_BENCH=smoke|coldstart|full）。App 自己按脚本操作自己并计时，结果写到 CRANE_BENCH_OUT，然后正常退出。
/// 场景与 bench/tauri-bench.mjs 一一对应（同一台 runner、同一份数据）：冷启动、打开 12,500 事件的长会话、滚动、跳到最早、
/// 来回切换会话、600 段流式输出（每秒 20 次增量）、向上阅读时流式输出不顶走视图、内存。
/// </summary>
internal sealed class Bench
{
    private readonly MainWindow _w;
    private readonly string _mode;
    private readonly string _out;
    private readonly string? _manifest;
    private readonly Dictionary<string, object?> _report = [];
    private readonly long _processStartEpoch;
    private bool _firstFrame;
    private TaskCompletionSource? _coreReady = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private TaskCompletionSource _threadsShown = new(TaskCreationOptions.RunContinuationsAsynchronously);

    private Bench(MainWindow w, string mode, string output, string? manifest)
    {
        _w = w;
        _mode = mode;
        _out = output;
        _manifest = manifest;
        using var self = Process.GetCurrentProcess();
        _processStartEpoch = new DateTimeOffset(self.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds();
        _report["mode"] = mode;
        _report["app"] = "native-winui";
        _report["processStartEpochMs"] = _processStartEpoch;
        _report["spawnEpochMs"] = long.TryParse(Environment.GetEnvironmentVariable("CRANE_BENCH_SPAWN_EPOCH"), out var s) ? s : null;
    }

    public static Bench? FromEnvironment(MainWindow w)
    {
        var mode = Environment.GetEnvironmentVariable("CRANE_NATIVE_BENCH");
        var output = Environment.GetEnvironmentVariable("CRANE_BENCH_OUT");
        if (string.IsNullOrEmpty(mode) || string.IsNullOrEmpty(output)) return null;
        return new Bench(w, mode, output, Environment.GetEnvironmentVariable("CRANE_BENCH_MANIFEST"));
    }

    private static long Now() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    public void Mark(string name, object? value) => _report[name] = value;

    public void OnWindowCreated()
    {
        CompositionTarget.Rendering += FirstFrame;
        _w.Sidebar.FirstPopulated += () => _ = AfterFrame(() =>
        {
            _report["firstThreadEpochMs"] = Now();
            _report["firstThreadMs"] = Now() - _processStartEpoch;
            _threadsShown.TrySetResult();
        });
    }

    private void FirstFrame(object? sender, object e)
    {
        CompositionTarget.Rendering -= FirstFrame;
        if (_firstFrame) return;
        _firstFrame = true;
        _report["firstFrameMs"] = Now() - _processStartEpoch;
    }

    public void OnCoreReady()
    {
        _coreReady?.TrySetResult();
        _ = RunAsync();
    }

    public void Fail(string code, string message)
    {
        _report["error"] = code;
        _report["errorMessage"] = message;
        Finish(exitCode: 3);
    }

    /// <summary>下一帧（本帧的布局已经交给合成器之后）。</summary>
    private static Task NextFrame()
    {
        var tcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        void Once(object? s, object e)
        {
            CompositionTarget.Rendering -= Once;
            tcs.TrySetResult();
        }
        CompositionTarget.Rendering += Once;
        return tcs.Task;
    }

    private async Task AfterFrame(Action a)
    {
        await NextFrame();
        await NextFrame();
        a();
    }

    private async Task Arranged()
    {
        var tcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        void Once()
        {
            _w.Timeline.Arranged -= Once;
            tcs.TrySetResult();
        }
        _w.Timeline.Arranged += Once;
        await tcs.Task;
        await NextFrame();
    }

    private static Dictionary<string, object?> Memory(int? corePid)
    {
        using var self = Process.GetCurrentProcess();
        self.Refresh();
        var m = new Dictionary<string, object?>
        {
            ["appPrivateMB"] = Math.Round(self.PrivateMemorySize64 / 1048576.0, 1),
            ["appWorkingSetMB"] = Math.Round(self.WorkingSet64 / 1048576.0, 1),
            ["managedHeapMB"] = Math.Round(GC.GetTotalMemory(false) / 1048576.0, 1),
        };
        if (corePid is int pid)
        {
            try
            {
                using var core = Process.GetProcessById(pid);
                m["corePrivateMB"] = Math.Round(core.PrivateMemorySize64 / 1048576.0, 1);
                m["coreWorkingSetMB"] = Math.Round(core.WorkingSet64 / 1048576.0, 1);
            }
            catch (ArgumentException) { }
        }
        return m;
    }

    private ThreadInfo Thread(string id) => _w.Sidebar.Threads.First(t => t.Id == id);

    private async Task<double> OpenAsync(ThreadInfo t)
    {
        var sw = Stopwatch.StartNew();
        var arranged = Arranged();
        await _w.OpenThreadAsync(t);
        await arranged;
        return Math.Round(sw.Elapsed.TotalMilliseconds, 1);
    }

    private async Task RunAsync()
    {
        try
        {
            if (_mode == "smoke")
            {
                // 打包冒烟（ci/package.ps1）：真实启动 → Core 握手 → 拉到会话列表 → 正常退出
                await Task.Delay(300);
                _report["threads"] = _w.Sidebar.Threads.Count;
                _report["corePid"] = _w.Host?.CorePid;
                Finish(0);
                return;
            }
            await _threadsShown.Task;
            if (_mode == "coldstart") { Finish(0); return; }
            await RunFullAsync();
            Finish(0);
        }
        catch (Exception e)
        {
            _report["error"] = "bench_failed";
            _report["errorMessage"] = $"{e.GetType().Name}: {e.Message}";
            AppLog.Write($"bench failed: {e}");
            Finish(4);
        }
    }

    private async Task RunFullAsync()
    {
        var host = _w.Host!;
        using var manifest = JsonDocument.Parse(File.ReadAllText(_manifest ?? throw new InvalidOperationException("CRANE_BENCH_MANIFEST is not set")));
        var sessions = manifest.RootElement.GetProperty("sessions").EnumerateArray().ToList();
        var a = Thread(sessions[0].Str("id")!);
        var b = Thread(sessions[1].Str("id")!);
        _report["events"] = manifest.RootElement.Num("events");
        await Task.Delay(1500); // 让启动时的后台工作（Core 预热、首帧之后的资源加载）先过去
        _report["memoryIdle"] = Memory(host.CorePid);

        // 1. 打开长会话 A（12,500 事件）：点击 → 全部页读完、最新一屏排好并画出
        _report["openLongMs"] = await OpenAsync(a);
        _report["openLongLoad"] = new Dictionary<string, object?> { ["ms"] = _w.Feed!.LastLoad.Ms, ["pages"] = _w.Feed.LastLoad.Pages, ["events"] = _w.Feed.LastLoad.Events, ["items"] = _w.Feed.Model.Count, ["rows"] = _w.Feed.Rows.Count };
        await Task.Delay(800);
        _report["memoryAfterOpen"] = Memory(host.CorePid);

        // 2. 滚动：80 次向上 + 80 次向下，每次 350 px，间隔 16 ms（与 e2e/ux1 相同的输入节奏）
        var rec = new FrameRecorder();
        rec.Start();
        for (var i = 0; i < 80; i++) { _w.Timeline.ScrollBy(-350); await Task.Delay(16); }
        for (var i = 0; i < 80; i++) { _w.Timeline.ScrollBy(350); await Task.Delay(16); }
        await Task.Delay(300);
        _report["scroll"] = FrameRecorder.Stats(rec.Stop());
        _report["scrollRealizedRows"] = _w.Timeline.RealizedCount;

        // 3. 跳到最早：点「最早」→ 第一行画出来
        var sw = Stopwatch.StartNew();
        var arranged = Arranged();
        _w.Timeline.JumpToStart();
        await arranged;
        _report["jumpToEarliestMs"] = Math.Round(sw.Elapsed.TotalMilliseconds, 1);
        _report["jumpToEarliestFirstRow"] = _w.Timeline.FirstVisibleRow;
        sw.Restart();
        arranged = Arranged();
        _w.Timeline.JumpToEnd();
        await arranged;
        _report["jumpToLatestMs"] = Math.Round(sw.Elapsed.TotalMilliseconds, 1);

        // 4. 来回切换：第一次打开 B 要读全部页（冷）；之后在 A、B 之间切 10 次（两边都已在内存里）
        _report["openSecondLongMs"] = await OpenAsync(b);
        var switches = new List<double>();
        for (var i = 0; i < 10; i++) switches.Add(await OpenAsync(i % 2 == 0 ? a : b));
        var sorted = switches.OrderBy(x => x).ToList();
        _report["switch"] = new Dictionary<string, object?> { ["runs"] = switches, ["medianMs"] = Math.Round((sorted[4] + sorted[5]) / 2, 1), ["maxMs"] = sorted[^1] };
        _report["memoryAfterSwitch"] = Memory(host.CorePid);

        // 5. 流式输出：贴底，600 段、每 50 ms 一段（每秒 20 次增量）
        if (_w.Feed!.Thread.Id != a.Id) await OpenAsync(a);
        _w.Timeline.JumpToEnd();
        await NextFrame();
        var feed = _w.Feed!;
        var deltasBefore = feed.DeltaCount;
        var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var firstDelta = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        void OnLive(SessionEvent e)
        {
            if (e.Type == "delta") firstDelta.TrySetResult();
            if (e.Type == "done") done.TrySetResult();
        }
        feed.LiveEvent += OnLive;
        using var self = Process.GetCurrentProcess();
        var cpu0 = self.TotalProcessorTime;
        var wall = Stopwatch.StartNew();
        var passes0 = _w.Timeline.LayoutPasses;
        int gc0 = GC.CollectionCount(0), gc1 = GC.CollectionCount(1), gc2 = GC.CollectionCount(2);
        await _w.SendAsync("BENCH-STREAM:600:50 性能门槛：流式输出");
        if (await Task.WhenAny(firstDelta.Task, Task.Delay(30_000)) != firstDelta.Task) throw new TimeoutException("no streaming delta within 30 s");
        var firstDeltaMs = wall.ElapsedMilliseconds;
        var passMs0 = _w.Timeline.PassMsTotal;
        var passMax0 = _w.Timeline.PassMsMax;
        var drainMs0 = feed.DrainMsTotal;
        var drainMax0 = feed.DrainMsMax;
        rec.StartTimed();
        if (await Task.WhenAny(done.Task, Task.Delay(180_000)) != done.Task) throw new TimeoutException("stream did not finish within 180 s");
        var frames = rec.Stop();
        self.Refresh();
        var cpu = (self.TotalProcessorTime - cpu0).TotalMilliseconds;
        var stream = FrameRecorder.Stats(frames);
        stream["deltas"] = feed.DeltaCount - deltasBefore;
        stream["sendToFirstDeltaMs"] = firstDeltaMs;
        stream["streamMs"] = wall.ElapsedMilliseconds - firstDeltaMs;
        stream["appCpuPercentOfOneCore"] = Math.Round(cpu / wall.Elapsed.TotalMilliseconds * 100, 1);
        stream["layoutPasses"] = _w.Timeline.LayoutPasses - passes0;
        stream["pinnedAtEnd"] = _w.Timeline.Pinned;
        stream["gcGen0"] = GC.CollectionCount(0) - gc0;
        stream["gcGen1"] = GC.CollectionCount(1) - gc1;
        stream["gcGen2"] = GC.CollectionCount(2) - gc2;
        stream["gcLatencyMode"] = System.Runtime.GCSettings.LatencyMode.ToString();
        stream["longestFrames"] = rec.Longest(12);
        stream["callbackWorkMs"] = rec.WorkStats();
        stream["passMsTotal"] = Math.Round(_w.Timeline.PassMsTotal - passMs0, 1);
        stream["passMsMaxBefore"] = Math.Round(passMax0, 1);
        stream["passMsMax"] = Math.Round(_w.Timeline.PassMsMax, 1);
        stream["stopwatchMaxFrameMs"] = Math.Round(rec.StopwatchMax(), 1);
        stream["drainMsTotal"] = Math.Round(feed.DrainMsTotal - drainMs0, 1);
        stream["drainMsMaxBefore"] = Math.Round(drainMax0, 1);
        stream["drainMsMax"] = Math.Round(feed.DrainMsMax, 1);
        feed.LiveEvent -= OnLive;
        _report["stream"] = stream;
        _report["memoryAfterStream"] = Memory(host.CorePid);

        // 6. 向上阅读时流式输出：视口里那一行不能动（ux1 的 readingDriftPx，门槛 ≤ 2 px）
        await Task.Delay(500);
        for (var i = 0; i < 12; i++) { _w.Timeline.ScrollBy(-500); await Task.Delay(30); }
        await Task.Delay(600);
        await NextFrame();
        var mid = (_w.Timeline.FirstVisibleRow + _w.Timeline.LastVisibleRow) / 2;
        var probeKey = _w.Timeline.KeyOfRow(mid)!;
        var probeTop = _w.Timeline.TopOf(probeKey) ?? throw new InvalidOperationException("probe row not placed");
        var drift = 0.0;
        var missing = 0;
        var done2 = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        void OnLive2(SessionEvent e) { if (e.Type == "done") done2.TrySetResult(); }
        feed.LiveEvent += OnLive2;
        void Sample()
        {
            var top = _w.Timeline.TopOf(probeKey);
            if (top is double t) drift = Math.Max(drift, Math.Abs(t - probeTop)); else missing++;
        }
        _w.Timeline.Arranged += Sample;
        await _w.SendAsync("BENCH-STREAM:60:50 向上阅读时的流式输出");
        await Task.WhenAny(done2.Task, Task.Delay(60_000));
        await Task.Delay(400);
        _w.Timeline.Arranged -= Sample;
        feed.LiveEvent -= OnLive2;
        Sample();
        _report["readingDriftPx"] = Math.Round(drift, 1);
        _report["readingProbeMissingSamples"] = missing;
        _report["readingStayedUnpinned"] = !_w.Timeline.Pinned;

        GC.Collect();
        GC.WaitForPendingFinalizers();
        await Task.Delay(500);
        _report["memoryEnd"] = Memory(host.CorePid);
    }

    private void Finish(int exitCode)
    {
        _report["exitCode"] = exitCode;
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(_out))!);
            File.WriteAllText(_out, ToJson(_report));
        }
        catch (Exception e) { AppLog.Write($"bench output: {e.Message}"); }
        _w.Post(() =>
        {
            _w.Close();
            Application.Current.Exit();
        });
    }

    internal static string ToJson(Dictionary<string, object?> map)
    {
        using var ms = new MemoryStream();
        using (var w = new Utf8JsonWriter(ms, new JsonWriterOptions { Indented = true, Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }))
            Write(w, map);
        return Encoding.UTF8.GetString(ms.ToArray());
    }

    private static void Write(Utf8JsonWriter w, object? v)
    {
        switch (v)
        {
            case null: w.WriteNullValue(); break;
            case string s: w.WriteStringValue(s); break;
            case bool b: w.WriteBooleanValue(b); break;
            case int i: w.WriteNumberValue(i); break;
            case long l: w.WriteNumberValue(l); break;
            case double d: w.WriteNumberValue(d); break;
            case Dictionary<string, object?> m:
                w.WriteStartObject();
                foreach (var (k, x) in m) { w.WritePropertyName(k); Write(w, x); }
                w.WriteEndObject();
                break;
            case IEnumerable<double> list:
                w.WriteStartArray();
                foreach (var x in list) w.WriteNumberValue(x);
                w.WriteEndArray();
                break;
            case List<double[]> rows:
                w.WriteStartArray();
                foreach (var row in rows)
                {
                    w.WriteStartArray();
                    foreach (var x in row) w.WriteNumberValue(Math.Round(x, 2));
                    w.WriteEndArray();
                }
                w.WriteEndArray();
                break;
            default: w.WriteStringValue(v.ToString()); break;
        }
    }
}
