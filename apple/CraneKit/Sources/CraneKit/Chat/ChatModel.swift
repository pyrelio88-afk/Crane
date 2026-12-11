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
    /// Messages waiting in Core's queue for this session (as last read).
    public internal(set) var queued = 0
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
    /// Bots by id and by mapped role (sidebar faces); read after the first screen, and again on `bots_updated`.
    public private(set) var faces: [String: BotFace] = [:]
    public var onFacesChanged: (() -> Void)?
    private var facesRefresh: Task<Void, Never>?
    /// A turn's rows changed: the session and what changed (streaming touches only the last row).
    public var onTimelineChanged: ((SessionState, TimelineChange) -> Void)?
    public var onError: ((String) -> Void)?
    /// Pending approvals across sessions (`GET /api/approvals`).
    public private(set) var approvals: [PendingApproval] = []
    public var onApprovalsChanged: (() -> Void)?
    private var approvalsRefresh: Task<Void, Never>?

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

    public func refreshFaces() async {
        guard let bots = try? await client.bots() else { return }
        let idx = SidebarFaces.index(bots)
        guard idx != faces else { return }
        faces = idx
        onFacesChanged?()
    }

    public func faces(for t: ThreadRow) -> [BotFace] { SidebarFaces.faces(for: t, in: faces) }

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
        case "approval_updated":
            scheduleApprovalsRefresh()
            fallthrough
        case "bots_updated":
            facesRefresh?.cancel()
            facesRefresh = Task { [weak self] in
                try? await Task.sleep(nanoseconds: 150_000_000)
                guard !Task.isCancelled else { return }
                await self?.refreshFaces()
            }
        case "thread_updated", "turn_state", "threads_changed", "ready":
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

    // MARK: approvals

    public func approvals(for sessionPath: String) -> [PendingApproval] { approvals.filter { $0.belongs(to: sessionPath) } }

    public func refreshApprovals() async {
        guard let list = try? await client.approvals() else { return }
        approvals = list
        onApprovalsChanged?()
    }

    func scheduleApprovalsRefresh() {
        approvalsRefresh?.cancel()
        approvalsRefresh = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 50_000_000)
            guard !Task.isCancelled else { return }
            await self?.refreshApprovals()
        }
    }

    /// Allow or deny; the list drops it at once and is re-read from Core.
    /// After an allow, Core continues the paused turn (tool result → model reply). The original
    /// `/messages` stream usually ends when the gate opened, so we pick up from the session's live
    /// events here — otherwise the conversation stays frozen on 「已允许」.
    public func decide(_ approval: PendingApproval, allow: Bool, scope: ApprovalScope = .once) async throws {
        try await client.decide(approval: approval.id, allow: allow, scope: scope)
        approvals.removeAll { $0.id == approval.id }
        onApprovalsChanged?()
        scheduleApprovalsRefresh()
        // Only live-tail when the original /messages stream already ended (sending == false).
        if allow, let s = sessions.values.first(where: { approval.belongs(to: $0.path) }), !s.sending {
            await followAfterApproval(s)
        }
    }

    /// Live-tail the open session after an approval until the turn is done and its queue has drained.
    func followAfterApproval(_ s: SessionState) async {
        s.sending = true
        defer {
            s.sending = false
            if s.timeline.running {
                let change = s.timeline.markStopped()
                if !change.isEmpty { onTimelineChanged?(s, change) }
            }
        }
        do {
            for try await frame in client.sessionEvents(sessionPath: s.path, since: s.timeline.lastEventId) {
                guard let e = SessionEvent.from(frame: frame) else { continue }
                if e.type == "approval" || e.type == "approval_decision" { scheduleApprovalsRefresh() }
                if e.type == "user", s.queued > 0 { s.queued -= 1 }
                let change = s.timeline.apply(e)
                if !change.isEmpty { onTimelineChanged?(s, change) }
                if e.type == "done" {
                    let left = (try? await client.queue(sessionPath: s.path))?.count ?? 0
                    s.queued = left
                    if left == 0 { break }
                }
            }
        } catch {}
        s.cursor = SessionCursor(id: s.timeline.lastEventId, epoch: s.cursor.epoch)
        // Catch anything the live stream skipped (a short race after `done`).
        if let synced = try? await Self.sync(client: client, path: s.path, timeline: s.timeline, cursor: s.cursor) {
            s.timeline = synced.0
            s.cursor = synced.1
            if synced.2 {
                s.generation += 1
                var change = TimelineChange()
                change.reset = true
                onTimelineChanged?(s, change)
            }
        }
    }

    // MARK: queue / steer

    /// While a turn runs: 排队 (after it) or 插话 (into it). Returns how many wait in the queue now.
    @discardableResult
    public func enqueue(path: String, text: String, steer: Bool) async throws -> Int {
        try await client.enqueue(sessionPath: path, text: text, steer: steer)
        let q = try? await client.queue(sessionPath: path)
        let n = q?.count ?? 0
        state(for: path).queued = n
        return n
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
                if e.type == "approval" || e.type == "approval_decision" { scheduleApprovalsRefresh() }
                if e.type == "user", s.queued > 0 { s.queued -= 1 }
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
        // queued messages run as their own turns after this one; follow them over the session's live events
        if s.queued > 0 { await followQueued(s) }
    }

    /// Applies the session's live events (`GET …/events?since=`) until its queue drained and the last turn is done.
    func followQueued(_ s: SessionState) async {
        s.sending = true
        defer { s.sending = false }
        do {
            for try await frame in client.sessionEvents(sessionPath: s.path, since: s.timeline.lastEventId) {
                guard let e = SessionEvent.from(frame: frame) else { continue }
                if e.type == "approval" || e.type == "approval_decision" { scheduleApprovalsRefresh() }
                if e.type == "user", s.queued > 0 { s.queued -= 1 }
                let change = s.timeline.apply(e)
                if !change.isEmpty { onTimelineChanged?(s, change) }
                if e.type == "done" {
                    let left = (try? await client.queue(sessionPath: s.path))?.count ?? 0
                    s.queued = left
                    if left == 0 { break }
                }
            }
        } catch {}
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
