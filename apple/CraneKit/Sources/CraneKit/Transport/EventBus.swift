import Foundation

/// A frame of Core's global event bus (`GET /api/events`): `ready`, `thread_updated`, `turn_state`,
/// `approval_updated`, `settings_updated`, …
public struct CraneEvent: Sendable, Equatable {
    public var type: String
    public var body: JSONValue

    public init(type: String, body: JSONValue) {
        self.type = type
        self.body = body
    }

    public static func from(frame: SSEFrame) -> CraneEvent? {
        guard let j = frame.json, let t = j["type"]?.stringValue else { return nil }
        return CraneEvent(type: t, body: j)
    }
}

/// Reconnect delays of `connectTicketSSE`: 1 s, ×1.6 each failure, at most 10 s; reset once a stream opens.
public struct Backoff: Sendable, Equatable {
    public private(set) var current: Double = 1.0
    public init() {}
    public mutating func next() -> Double {
        let d = current
        current = min(10.0, (current * 1.6 * 1000).rounded() / 1000)
        return d
    }
    public mutating func reset() { current = 1.0 }
}

public enum BusStatus: String, Sendable { case connecting, open, closed }

/// Keeps one `/api/events` stream open with backoff. Native clients send the bearer header, so no ticket is needed.
public final class EventBus: @unchecked Sendable {
    private let client: CoreClient
    private var task: Task<Void, Never>?
    private let onEvent: @Sendable (CraneEvent) -> Void
    private let onStatus: @Sendable (BusStatus) -> Void

    public init(client: CoreClient, onEvent: @escaping @Sendable (CraneEvent) -> Void,
                onStatus: @escaping @Sendable (BusStatus) -> Void = { _ in }) {
        self.client = client
        self.onEvent = onEvent
        self.onStatus = onStatus
    }

    public func start() {
        guard task == nil else { return }
        task = Task { [client, onEvent, onStatus] in
            var backoff = Backoff()
            while !Task.isCancelled {
                onStatus(.connecting)
                do {
                    var opened = false
                    for try await frame in client.stream("GET", "/api/events") {
                        if !opened { opened = true; backoff.reset(); onStatus(.open) }
                        if let e = CraneEvent.from(frame: frame) { onEvent(e) }
                    }
                } catch {}
                if Task.isCancelled { break }
                onStatus(.closed)
                let delay = backoff.next()
                try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            }
        }
    }

    public func stop() {
        task?.cancel()
        task = nil
    }

    deinit { task?.cancel() }
}
