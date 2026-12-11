import Foundation

/// Where a session's timeline was read up to (`SessionEventCursor` in `ui/src/lib/api.ts`).
public struct SessionCursor: Equatable, Sendable {
    public var id: Int
    public var epoch: String?
    public init(id: Int = 0, epoch: String? = nil) { self.id = id; self.epoch = epoch }
}

public enum TimelineSyncError: Error, Equatable, LocalizedError {
    case invalidPage, invalidOrder, noProgress
    public var errorDescription: String? {
        switch self {
        case .invalidPage: return "会话事件页无效"
        case .invalidOrder: return "会话事件顺序无效"
        case .noProgress: return "会话事件页没有前进"
        }
    }
}

/// Reads a session's logged events page by page (200 per page, Core's max), the same contract as `syncSessionTimeline`:
/// a 409 `cursor_reset` (Core restarted, log replaced) restarts from 0 once and tells the caller to replace what it has.
public struct TimelineSync {
    public typealias Fetch = (_ path: String) async throws -> SessionEventPage

    public static let pageSize = 200

    public static func pagePath(sessionPath: String, cursor: SessionCursor) -> String {
        var q = "stream=0&since=\(cursor.id)&limit=\(pageSize)"
        if let e = cursor.epoch { q += "&epoch=\(CoreClient.escape(e))" }
        return "\(sessionPath)/events?\(q)"
    }

    /// Validates one page against the cursor it was asked with; returns the advanced cursor.
    public static func validate(_ page: SessionEventPage, from cursor: SessionCursor) throws -> SessionCursor {
        if let want = cursor.epoch, want != page.epoch { throw TimelineSyncError.invalidPage }
        var id = cursor.id
        for e in page.events {
            guard let eid = e.id, eid > id else { throw TimelineSyncError.invalidOrder }
            id = eid
        }
        if page.hasMore == true && id == cursor.id { throw TimelineSyncError.noProgress }
        return SessionCursor(id: id, epoch: page.epoch)
    }

    /// `apply(events, cursor, replace)` runs once per page in order.
    public static func run(sessionPath: String, from start: SessionCursor, fetch: Fetch,
                           apply: ([SessionEvent], SessionCursor, Bool) -> Void) async throws -> (cursor: SessionCursor, running: Bool) {
        var next = start
        var replace = false
        while true {
            try Task.checkCancellation()
            let page: SessionEventPage
            do {
                page = try await fetch(pagePath(sessionPath: sessionPath, cursor: next))
            } catch let e as ApiError where !replace && e.status == 409 && e.payload?["error"]?.stringValue == "cursor_reset" {
                next = SessionCursor()
                replace = true
                continue
            }
            next = try validate(page, from: next)
            apply(page.events, next, replace)
            replace = false
            if page.hasMore != true { return (next, page.running) }
        }
    }
}

public extension CoreClient {
    func syncTimeline(sessionPath: String, from cursor: SessionCursor,
                      apply: ([SessionEvent], SessionCursor, Bool) -> Void) async throws -> (cursor: SessionCursor, running: Bool) {
        try await TimelineSync.run(sessionPath: sessionPath, from: cursor, fetch: { path in
            try await self.get(path, as: SessionEventPage.self)
        }, apply: apply)
    }

    /// Live updates after `since` (replay, then live), as SSE. Ends when the connection drops.
    func sessionEvents(sessionPath: String, since: Int) -> AsyncThrowingStream<SSEFrame, Error> {
        stream("GET", "\(sessionPath)/events?since=\(since)")
    }
}
