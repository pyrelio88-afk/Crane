using System.Text.Json;

namespace Crane.Client.Timeline;

/// <summary>会话时间线读到哪了（ui/src/lib/api.ts 的 SessionEventCursor）。</summary>
public readonly record struct SessionCursor(long Id, string? Epoch);

public sealed class TimelineSyncException(string message) : Exception(message);

public sealed record EventPage(IReadOnlyList<SessionEvent> Events, bool Running, string? Epoch, bool HasMore)
{
    public static EventPage Parse(JsonElement root) => new(
        root.Arr("events") is { } arr ? arr.EnumerateArray().Select(SessionEvent.Parse).ToList() : [],
        root.Bool("running") ?? false,
        root.Str("epoch"),
        root.Bool("hasMore") ?? false);
}

/// <summary>
/// 一页一页读会话的落盘事件（GET …/events?stream=0&amp;since=&amp;limit=，plan 4.4 节）：
/// 409 cursor_reset（Core 重启、日志被替换）时从 0 重来一次，并告诉调用方把已有的整个替换掉。
/// 每页 200（Core 允许的上限，比网页版的 150 少几次往返）。
/// </summary>
public static class TimelineSync
{
    public const int PageSize = 200;

    public static string PagePath(string sessionPath, SessionCursor cursor)
    {
        var q = $"stream=0&since={cursor.Id}&limit={PageSize}";
        if (cursor.Epoch != null) q += "&epoch=" + CoreClient.Escape(cursor.Epoch);
        return $"{sessionPath}/events?{q}";
    }

    public static SessionCursor Validate(EventPage page, SessionCursor from)
    {
        if (from.Epoch != null && from.Epoch != page.Epoch) throw new TimelineSyncException("会话事件页无效");
        var id = from.Id;
        foreach (var e in page.Events)
        {
            if (e.Id is not long eid || eid <= id) throw new TimelineSyncException("会话事件顺序无效");
            id = eid;
        }
        if (page.HasMore && id == from.Id) throw new TimelineSyncException("会话事件页没有前进");
        return new SessionCursor(id, page.Epoch);
    }

    /// <summary>apply(本页事件, 新游标, 是否替换已有) 按页序调用。返回最后的游标和是否在运行。</summary>
    public static async Task<(SessionCursor Cursor, bool Running)> RunAsync(string sessionPath, SessionCursor start,
        Func<string, CancellationToken, Task<EventPage>> fetch, Action<IReadOnlyList<SessionEvent>, SessionCursor, bool> apply, CancellationToken ct)
    {
        var next = start;
        var replace = false;
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            EventPage page;
            try
            {
                page = await fetch(PagePath(sessionPath, next), ct).ConfigureAwait(false);
            }
            catch (CoreApiException e) when (!replace && e.Status == 409 && e.Code == "cursor_reset")
            {
                next = default;
                replace = true;
                continue;
            }
            next = Validate(page, next);
            apply(page.Events, next, replace);
            replace = false;
            if (!page.HasMore) return (next, page.Running);
        }
    }

    public static Task<(SessionCursor Cursor, bool Running)> RunAsync(CoreClient client, string sessionPath, SessionCursor start,
        Action<IReadOnlyList<SessionEvent>, SessionCursor, bool> apply, CancellationToken ct) =>
        RunAsync(sessionPath, start, async (path, token) =>
        {
            using var doc = await client.GetAsync(path, token).ConfigureAwait(false);
            return EventPage.Parse(doc.RootElement);
        }, apply, ct);
}
