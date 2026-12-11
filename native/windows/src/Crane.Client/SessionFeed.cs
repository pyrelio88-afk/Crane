using System.Collections.Concurrent;
using System.Diagnostics;
using Crane.Client.Timeline;

namespace Crane.Client;

/// <summary>
/// 一个打开过的会话：分页读完落盘事件（后台线程归并、分块），再接 SSE 实时流（since = 已读到的 id，Core 先回放再实时）。
/// 事件在后台线程收，攒成批后投到界面线程（<paramref name="post"/>）一次性归并，界面每批只刷新一次。
/// 模型只在界面线程上改。
/// </summary>
public sealed class SessionFeed : IDisposable
{
    private readonly CoreClient _client;
    private readonly Action<Action> _post;
    private readonly ConcurrentQueue<SessionEvent> _incoming = new();
    private int _drainScheduled;
    private CancellationTokenSource? _live;

    public SessionFeed(CoreClient client, ThreadInfo thread, Action<Action> post)
    {
        _client = client;
        _post = post;
        Thread = thread;
        Path = thread.SessionPath ?? throw new ArgumentException("not a Code session", nameof(thread));
    }

    public ThreadInfo Thread { get; set; }
    public string Path { get; }
    public TimelineModel Model { get; private set; } = new();
    public RowIndex Rows { get; private set; } = new();
    public SessionCursor Cursor { get; private set; }
    public bool Loaded { get; private set; }
    public bool Running => Model.Running;
    /// <summary>上次加载用了多久、读了几页（bench 用）。</summary>
    public (long Ms, int Pages, int Events) LastLoad { get; private set; }
    /// <summary>界面线程上：模型改了。structural = 行数可能变了。</summary>
    public event Action<TimelineChange>? Changed;
    /// <summary>收到的实时事件数（含 delta），bench 用。</summary>
    public int LiveEventCount { get; private set; }
    public int DeltaCount { get; private set; }
    public event Action<SessionEvent>? LiveEvent;

    /// <summary>后台线程读完全部页并建好行索引，然后在界面线程上换进来。</summary>
    public async Task LoadAsync(CancellationToken ct)
    {
        var sw = Stopwatch.StartNew();
        var pages = 0;
        var events = 0;
        var model = new TimelineModel();
        var (cursor, _) = await Task.Run(() => TimelineSync.RunAsync(_client, Path, default, (batch, _, replace) =>
        {
            if (replace) model = new TimelineModel();
            model.Apply(batch);
            pages++;
            events += batch.Count;
        }, ct), ct).ConfigureAwait(false);
        var rows = new RowIndex();
        await Task.Run(() => rows.Rebuild(model.Items), ct).ConfigureAwait(false);
        var done = new TaskCompletionSource();
        _post(() =>
        {
            Model = model;
            Rows = rows;
            Cursor = cursor;
            Loaded = true;
            LastLoad = (sw.ElapsedMilliseconds, pages, events);
            Changed?.Invoke(new TimelineChange { Structural = true });
            done.TrySetResult();
        });
        await done.Task.ConfigureAwait(false);
    }

    /// <summary>接实时流；断了按退避重连（since = 模型里最新的 id）。</summary>
    public void StartLive()
    {
        if (_live != null) return;
        _live = new CancellationTokenSource();
        var ct = _live.Token;
        var since = Model.LastEventId;
        _ = Task.Run(async () =>
        {
            var backoff = 500;
            while (!ct.IsCancellationRequested)
            {
                try
                {
                    await foreach (var frame in _client.StreamAsync(HttpMethod.Get, $"{Path}/events?since={since}", null, ct).ConfigureAwait(false))
                    {
                        backoff = 500;
                        if (SessionEvent.ParseJson(frame.Data) is not { } e) continue;
                        if (e.Id is long id) since = Math.Max(since, id);
                        _incoming.Enqueue(e);
                        ScheduleDrain();
                    }
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested) { return; }
                catch (Exception e) when (e is HttpRequestException or CoreApiException or IOException)
                {
                    AppLog.Write($"session stream: {e.GetType().Name}");
                }
                if (ct.IsCancellationRequested) return;
                await Task.Delay(backoff, ct).ConfigureAwait(false);
                backoff = Math.Min(backoff * 2, 8000);
            }
        }, ct);
    }

    public void StopLive()
    {
        _live?.Cancel();
        _live?.Dispose();
        _live = null;
    }

    private void ScheduleDrain()
    {
        if (Interlocked.Exchange(ref _drainScheduled, 1) == 1) return;
        _post(Drain);
    }

    /// <summary>界面线程上归并实时事件的累计 / 最长耗时（bench 诊断用）。</summary>
    public double DrainMsTotal { get; private set; }
    public double DrainMsMax { get; private set; }

    private void Drain()
    {
        var t0 = Stopwatch.GetTimestamp();
        try { DrainCore(); }
        finally
        {
            var ms = Stopwatch.GetElapsedTime(t0).TotalMilliseconds;
            DrainMsTotal += ms;
            if (ms > DrainMsMax) DrainMsMax = ms;
        }
    }

    private void DrainCore()
    {
        Interlocked.Exchange(ref _drainScheduled, 0);
        var change = new TimelineChange();
        var any = false;
        while (_incoming.TryDequeue(out var e))
        {
            any = true;
            LiveEventCount++;
            if (e.Type == "delta") DeltaCount++;
            change.Merge(Model.Apply(e));
            LiveEvent?.Invoke(e);
        }
        if (!any || change.IsEmpty) return;
        if (change.Structural) Rows.Rebuild(Model.Items);
        else
        {
            var first = int.MaxValue;
            foreach (var item in change.Updated) first = Math.Min(first, Rows.IndexOfItem(item));
            if (first != int.MaxValue && first >= 0) Rows.UpdateTail(first);
        }
        Cursor = Cursor with { Id = Math.Max(Cursor.Id, Model.LastEventId) };
        Changed?.Invoke(change);
    }

    /// <summary>发一条消息。POST 的响应本身也是本轮的 SSE，但事件统一从会话流里收，这里只看状态码（关掉响应不会取消回合）。</summary>
    public async Task SendAsync(string text, CancellationToken ct = default)
    {
        using var res = await _client.SendAsync(HttpMethod.Post, $"{Path}/messages", JsonBody.Object(("text", text)), auth: true, stream: true, ct).ConfigureAwait(false);
        if (!res.IsSuccessStatusCode)
        {
            var body = await res.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
            string? code = null, message = null;
            try
            {
                using var doc = System.Text.Json.JsonDocument.Parse(body);
                code = doc.RootElement.Str("error");
                message = doc.RootElement.Str("message") ?? code;
            }
            catch (System.Text.Json.JsonException) { }
            throw new CoreApiException((int)res.StatusCode, code, message ?? $"发送失败（HTTP {(int)res.StatusCode}）", body);
        }
    }

    public async Task CancelAsync(CancellationToken ct = default)
    {
        try { using var _ = await _client.JsonAsync(HttpMethod.Post, $"{Path}/cancel", "{}", ct: ct).ConfigureAwait(false); }
        catch (CoreApiException e) when (e.Status == 409) { } // 没在跑
    }

    public void Dispose() => StopLive();
}

/// <summary>全局事件总线 /api/events（SSE）。断线重连后发 Reconnected：总线没有回放，要重新全量拉列表。</summary>
public sealed class EventBus(CoreClient client, Action<Action> post) : IDisposable
{
    private CancellationTokenSource? _cts;

    public event Action<string, System.Text.Json.JsonElement>? Event;
    public event Action? Reconnected;

    public void Start()
    {
        if (_cts != null) return;
        _cts = new CancellationTokenSource();
        var ct = _cts.Token;
        _ = Task.Run(async () =>
        {
            var backoff = 500;
            var first = true;
            while (!ct.IsCancellationRequested)
            {
                try
                {
                    await foreach (var frame in client.StreamAsync(HttpMethod.Get, "/api/events", null, ct).ConfigureAwait(false))
                    {
                        backoff = 500;
                        using var doc = System.Text.Json.JsonDocument.Parse(frame.Data);
                        var type = doc.RootElement.Str("type") ?? "";
                        var copy = doc.RootElement.Clone();
                        if (type == "ready" && !first) post(() => Reconnected?.Invoke());
                        first = false;
                        post(() => Event?.Invoke(type, copy));
                    }
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested) { return; }
                catch (Exception e) when (e is HttpRequestException or CoreApiException or IOException or System.Text.Json.JsonException)
                {
                    AppLog.Write($"event bus: {e.GetType().Name}");
                }
                if (ct.IsCancellationRequested) return;
                await Task.Delay(backoff, ct).ConfigureAwait(false);
                backoff = Math.Min(backoff * 2, 8000);
            }
        }, ct);
    }

    public void Dispose()
    {
        _cts?.Cancel();
        _cts?.Dispose();
        _cts = null;
    }
}
