import Foundation

/// One row of `GET /api/threads`: a direct chat with a role (`dm`) or a group room (`room`).
public struct ThreadRow: Decodable, Hashable, Sendable {
    public struct Last: Decodable, Hashable, Sendable {
        public var from: String?
        public var text: String?
    }

    public var kind: String
    public var key: String
    public var id: String
    public var role: String?
    public var title: String?
    public var updated: Double
    public var running: Bool?
    public var turnStatus: String?
    public var answered: Bool?
    public var pendingApprovals: Int?
    public var members: [String]?
    public var pinned: Bool?
    public var settled: Bool?
    public var auto: Bool?
    public var last: Last?

    public init(kind: String, key: String, id: String, role: String? = nil, title: String? = nil, updated: Double,
                running: Bool? = nil, turnStatus: String? = nil, answered: Bool? = nil, pendingApprovals: Int? = nil,
                members: [String]? = nil, pinned: Bool? = nil, settled: Bool? = nil, auto: Bool? = nil, last: Last? = nil) {
        self.kind = kind; self.key = key; self.id = id; self.role = role; self.title = title; self.updated = updated
        self.running = running; self.turnStatus = turnStatus; self.answered = answered; self.pendingApprovals = pendingApprovals
        self.members = members; self.pinned = pinned; self.settled = settled; self.auto = auto; self.last = last
    }

    public var isRoom: Bool { kind == "room" }
    public var isRunning: Bool { running == true }
    /// What the list shows: a real title, else a placeholder by kind.
    /// Core's thread list uses `log.title() || id`, so a brand-new session's title is its id until the user
    /// names it or sends a message — treat that the same as empty so the sidebar and conversation header say
    /// 「新会话」 instead of a raw id.
    public var displayTitle: String {
        if let t = title?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty, t != id { return t }
        return isRoom ? "未命名群聊" : "新会话"
    }
    /// `roles/:rid/sessions/:sid` for a dm; nil for a room.
    public var sessionPath: String? {
        guard !isRoom, let role else { return nil }
        return "/api/roles/\(CoreClient.escape(role))/sessions/\(CoreClient.escape(id))"
    }
}

/// The parts of a role card (`GET /api/roles`) the native shell uses.
public struct RoleSummary: Decodable, Hashable, Sendable {
    public var id: String
    public var name: String?
    public var description: String?
    public var runtime: String?

    public var displayName: String { (name?.isEmpty == false ? name : nil) ?? id }
}

public struct CreatedSession: Decodable, Hashable, Sendable {
    public var id: String
    public var title: String?
}

/// `GET /api/connection`.
public struct ConnectionInfo: Decodable, Hashable, Sendable {
    public var serverName: String?
    public var host: String?
    public var port: Int?
    public var lan: Bool?
    public var tls: Bool?
    public var tlsFingerprint256: String?
    public var addresses: [String]?
}

/// `GET /api/settings` (`src/settings.ts`): saved with optimistic `revision`.
public struct SettingsSnapshot: Decodable, Hashable, Sendable {
    public struct Values: Decodable, Hashable, Sendable {
        public var theme: String
        public var language: String
        public var font: String
        public var fontSize: Double
        public var serverName: String
    }

    public var revision: Int
    public var updated: Double
    public var values: Values

    /// `PATCH /api/settings` body: only the changed keys, with the revision they were read at.
    public static func patch(revision: Int, _ changes: [String: JSONValue]) -> JSONValue {
        .object(["revision": .number(Double(revision)), "values": .object(changes)])
    }
}

public struct PairingCode: Decodable, Hashable, Sendable {
    public var code: String
    public var expires: Double?
}

public struct DeviceRow: Decodable, Hashable, Sendable {
    public var id: String
    public var name: String?
    public var current: Bool?
    public var lastSeen: Double?
}

public extension CoreClient {
    /// Path segment escaping (`encodeURIComponent`).
    static func escape(_ s: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-_.!~*'()")
        return s.addingPercentEncoding(withAllowedCharacters: allowed) ?? s
    }

    func threads() async throws -> [ThreadRow] { try await get("/api/threads") }
    func roles() async throws -> [RoleSummary] { try await get("/api/roles") }
    func connection() async throws -> ConnectionInfo { try await get("/api/connection") }
    func settings() async throws -> SettingsSnapshot { try await get("/api/settings") }
    func saveSettings(revision: Int, _ changes: [String: JSONValue]) async throws -> SettingsSnapshot {
        try await call("PATCH", "/api/settings", body: SettingsSnapshot.patch(revision: revision, changes))
    }
    func createPairingCode() async throws -> PairingCode { try await call("POST", "/api/devices/pair", body: [:]) }
    func devices() async throws -> [DeviceRow] { try await get("/api/devices") }

    func createSession(role: String) async throws -> CreatedSession {
        try await call("POST", "/api/roles/\(Self.escape(role))/sessions", body: ["greet": false])
    }

    func renameSession(role: String, id: String, title: String) async throws {
        try await send("PATCH", "/api/roles/\(Self.escape(role))/sessions/\(Self.escape(id))", body: ["title": .string(title)])
    }

    func deleteSession(role: String, id: String) async throws {
        try await send("DELETE", "/api/roles/\(Self.escape(role))/sessions/\(Self.escape(id))")
    }

    func cancelTurn(sessionPath: String) async throws {
        try await send("POST", "\(sessionPath)/cancel", body: [:])
    }

    /// `POST …/messages`: Core answers with the turn's events as SSE and closes after its `done`.
    func sendMessage(sessionPath: String, text: String) -> AsyncThrowingStream<SSEFrame, Error> {
        stream("POST", "\(sessionPath)/messages", body: ["text": .string(text)])
    }
}
