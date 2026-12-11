using System.Text.Json;

namespace Crane.Client;

/// <summary>群聊里的一条（RoomEntry：id、ts、from、text、status…；from 为 "user" 是用户自己）。</summary>
public sealed record RoomEntry(long Id, long Ts, string From, string Text, string? Status)
{
    public static RoomEntry? Parse(JsonElement e)
    {
        var id = e.Num("id");
        var from = e.Str("from");
        if (id == null || from == null) return null;
        return new RoomEntry(id.Value, e.Num("ts") ?? 0, from, e.Str("text") ?? "", e.Str("status"));
    }
}

/// <summary>群聊房间：先读全部条目（stream=0），再接 /api/rooms/:id/events（SSE，since = 已读到的 id）。条目按 id 去重，界面线程上改。</summary>
public sealed class RoomFeed(CoreClient client, string roomId, Action<Action> post) : IDisposable
{
    private CancellationTokenSource? _cts;
    private readonly SortedDictionary<long, RoomEntry> _entries = [];

    public string RoomId { get; } = roomId;
    public IReadOnlyCollection<RoomEntry> Entries => _entries.Values;
    public bool Running { get; private set; }
    public long LastId => _entries.Count == 0 ? 0 : _entries.Keys.Last();
    /// <summary>界面线程上：条目或运行状态变了。</summary>
    public event Action? Changed;
    /// <summary>成员正在回复（临时事件，不落盘）：role。</summary>
    public event Action<string>? Speaking;

    private static string Path(string id) => $"/api/rooms/{CoreClient.Escape(id)}";

    /// <summary>后台读全部条目，回到界面线程换进来。</summary>
    public async Task LoadAsync(CancellationToken ct = default)
    {
        using var doc = await client.GetAsync(Path(RoomId) + "/events?stream=0", ct).ConfigureAwait(false);
        var list = new List<RoomEntry>();
        if (doc.RootElement.Arr("entries") is { } arr)
            foreach (var e in arr.EnumerateArray()) if (RoomEntry.Parse(e) is { } entry) list.Add(entry);
        var running = doc.RootElement.Bool("running") ?? false;
        var done = new TaskCompletionSource();
        post(() =>
        {
            foreach (var e in list) _entries[e.Id] = e;
            Running = running;
            Changed?.Invoke();
            done.TrySetResult();
        });
        await done.Task.ConfigureAwait(false);
    }

    /// <summary>一帧 SSE 数据 → 改动（单测用；返回是否需要刷新）。</summary>
    internal bool Apply(JsonElement u)
    {
        switch (u.Str("type"))
        {
            case "entry":
                if (RoomEntry.Parse(u) is { } e) { _entries[e.Id] = e; return true; }
                return false;
            case "round":
                Running = u.Bool("running") ?? false;
                return true;
            case "speaking":
                if (u.Str("role") is { } role) Speaking?.Invoke(role);
                return false;
            default:
                return false;
        }
    }

    public void StartLive()
    {
        if (_cts != null) return;
        _cts = new CancellationTokenSource();
        var ct = _cts.Token;
        _ = Task.Run(async () =>
        {
            var backoff = 500;
            while (!ct.IsCancellationRequested)
            {
                try
                {
                    var since = 0L;
                    var got = new TaskCompletionSource<long>();
                    post(() => got.TrySetResult(LastId));
                    since = await got.Task.ConfigureAwait(false);
                    await foreach (var frame in client.StreamAsync(HttpMethod.Get, Path(RoomId) + $"/events?since={since}", null, ct).ConfigureAwait(false))
                    {
                        backoff = 500;
                        using var doc = JsonDocument.Parse(frame.Data);
                        var copy = doc.RootElement.Clone();
                        post(() => { if (Apply(copy)) Changed?.Invoke(); });
                    }
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested) { return; }
                catch (Exception e) when (e is HttpRequestException or CoreApiException or IOException or JsonException)
                {
                    AppLog.Write($"room stream: {e.GetType().Name}");
                }
                if (ct.IsCancellationRequested) return;
                await Task.Delay(backoff, ct).ConfigureAwait(false);
                backoff = Math.Min(backoff * 2, 8000);
            }
        }, ct);
    }

    public async Task SendAsync(string text)
    {
        using var _ = await client.PostAsync(Path(RoomId) + "/messages", JsonBody.Object(("text", text))).ConfigureAwait(false);
    }

    public async Task CancelAsync()
    {
        try { using var _ = await client.PostAsync(Path(RoomId) + "/cancel", "{}").ConfigureAwait(false); }
        catch (CoreApiException e) when (e.Status == 409) { }
    }

    public void Dispose()
    {
        _cts?.Cancel();
        _cts?.Dispose();
        _cts = null;
    }
}
