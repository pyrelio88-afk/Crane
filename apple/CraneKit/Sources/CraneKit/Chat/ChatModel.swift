import Foundation

/// One open conversation: its rows and how far its log was read. Kept per session so switching back is
/// an incremental sync from the cursor, not a full re-read.
@MainActor
public final class SessionState {
    public let path: String
    public internal(set) var timeline = Timeline()
    public internal(set) var cursor = SessionCursor()
    public internal(set) var loaded = false
    public internal(set) var sending = false
    /// Bumped whenever rows are replaced wholesale (first load, cursor reset); views reload then.
    public internal(set) var generation = 0

    init(path: String) { self.path = path }
    public var items: [TimelineItem] { timeline.items }
    public var running: Bool { timeline.running || sending }
}

/// The shared, UI-framework-free app model both the AppKit and the UIKit shells drive.
/// Network and JSON decoding run off the main actor; only the resulting rows are handed to the UI.
@MainActor
public final class ChatModel {
    public let client: CoreClient
    public private(set) var threads: [ThreadRow] = []
    public private(set) var roles: [RoleSummary] = []
    public var onThreadsChanged: (() -> Void)?
    /// A turn's rows changed: the session and what changed (streaming touches only the last row).
    public var onTimelineChanged: ((SessionState, TimelineChange) -> Void)?
    public var onError: ((String) -> Void)?

    private var sessions: [String: SessionState] = [:]
    private var bus: EventBus?
    private var threadsRefresh: Task<Void, Never>?

    public init(client: CoreClient) { self.client = client }

    public func state(for path: String) -> SessionState {
        if let s = sessions[path] { return s }
        let s = SessionState(path: path)
        sessions[path] = s
        return s
    }

    public func thread(withPath path: String) -> ThreadRow? { threads.first { $0.sessionPath == path } }

    // MARK: threads

    public func refreshThreads() async throws {
        let rows = try await client.threads()
        threads = rows
        onThreadsChanged?()
    }

    public func loadRoles() async throws {
        roles = try await client.roles()
    }

    /// Live list updates over `/api/events` (thread_updated, turn_state, approvals …), coalesced to one refresh.
    public func startEvents() {
        guard bus == nil else { return }
        let b = EventBus(client: client, onEvent: { [weak self] e in
            Task { @MainActor in self?.handle(e) }
        })
        bus = b
        b.start()
    }

    public func stopEvents() { bus?.stop(); bus = nil }

    private func handle(_ e: CraneEvent) {
        switch e.type {
        case "thread_updated", "turn_state", "approval_updated", "threads_changed", "ready":
            threadsRefresh?.cancel()
            threadsRefresh = Task { [weak self] in
                try? await Task.sleep(nanoseconds: 150_000_000)
                guard !Task.isCancelled else { return }
                try? await self?.refreshThreads()
            }
        default:
            break
        }
    }

    // MARK: sessions

    /// Reads whatever the session logged since we last looked. The first open reads the whole log page by page.
    @discardableResult
    public func open(path: String) async throws -> SessionState {
        let s = state(for: path)
        let (timeline, cursor, replaced) = try await Self.sync(client: client, path: path, timeline: s.timeline, cursor: s.cursor)
        let firstLoad = !s.loaded
        s.timeline = timeline
        s.cursor = cursor
        s.loaded = true
        if firstLoad || replaced { s.generation += 1 }
        return s
    }

    nonisolated static func sync(client: CoreClient, path: String, timeline: Timeline, cursor: SessionCursor) async throws
        -> (Timeline, SessionCursor, Bool) {
        var tl = timeline
        var replaced = false
        let r = try await client.syncTimeline(sessionPath: path, from: cursor) { events, _, replace in
            if replace { tl = Timeline(); replaced = true }
            tl.apply(events)
        }
        return (tl, r.cursor, replaced)
    }

    /// Sends one message and applies the turn's events as they stream in.
    public func send(path: String, text: String) async throws {
        let s = state(for: path)
        if !s.loaded { try await open(path: path) }
        s.sending = true
        defer { s.sending = false }
        do {
            for try await frame in client.sendMessage(sessionPath: path, text: text) {
                guard let e = SessionEvent.from(frame: frame) else { continue }
                let change = s.timeline.apply(e)
                if !change.isEmpty { onTimelineChanged?(s, change) }
            }
        } catch {
            let change = s.timeline.markStopped()
            if !change.isEmpty { onTimelineChanged?(s, change) }
            throw error
        }
        if s.timeline.running {
            let change = s.timeline.markStopped()
            if !change.isEmpty { onTimelineChanged?(s, change) }
        }
        s.cursor = SessionCursor(id: s.timeline.lastEventId, epoch: s.cursor.epoch)
    }

    public func cancel(path: String) async {
        try? await client.cancelTurn(sessionPath: path)
    }

    public func newSession(role: String) async throws -> String {
        let created = try await client.createSession(role: role)
        try? await refreshThreads()
        return "/api/roles/\(CoreClient.escape(role))/sessions/\(CoreClient.escape(created.id))"
    }
}
