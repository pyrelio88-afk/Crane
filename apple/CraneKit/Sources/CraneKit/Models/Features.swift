import Foundation

// Core endpoints behind the native shells' feature screens: sidebar flags, approvals, queue / steer, Bots and their
// web pages, group rooms and code workspaces. Shapes follow src/server.ts; unknown fields are ignored.

// MARK: sidebar flags

public extension CoreClient {
    /// `POST /api/threads/flags {key, pinned?, settled?}`: pin / mark handled. Only the given flags change.
    func setThreadFlags(key: String, pinned: Bool? = nil, settled: Bool? = nil) async throws {
        var body: [String: JSONValue] = ["key": .string(key)]
        if let pinned { body["pinned"] = .bool(pinned) }
        if let settled { body["settled"] = .bool(settled) }
        try await send("POST", "/api/threads/flags", body: .object(body))
    }

    func renameRoom(id: String, title: String) async throws {
        try await send("PATCH", "/api/rooms/\(Self.escape(id))", body: ["title": .string(title)])
    }

    func deleteRoom(id: String) async throws { try await send("DELETE", "/api/rooms/\(Self.escape(id))") }
}

/// What the sidebar shows: pinned first, then the rest; handled ones last; search over title and last line.
public enum SidebarFilter {
    public static func arrange(_ rows: [ThreadRow], query: String = "") -> [ThreadRow] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let hits = q.isEmpty ? rows : rows.filter {
            $0.displayTitle.lowercased().contains(q) || ($0.last?.text?.lowercased().contains(q) ?? false)
        }
        func rank(_ t: ThreadRow) -> Int { t.pinned == true ? 0 : t.settled == true ? 2 : 1 }
        return hits.enumerated().sorted { a, b in
            let ra = rank(a.element), rb = rank(b.element)
            return ra != rb ? ra < rb : a.offset < b.offset   // keep Core's newest-first order inside a group
        }.map(\.element)
    }
}

// MARK: approvals

/// One pending approval (`GET /api/approvals`).
public struct PendingApproval: Decodable, Hashable, Sendable {
    public struct Call: Decodable, Hashable, Sendable {
        public var name: String
        public var args: JSONValue?
    }
    public var id: String
    public var roleId: String?
    public var sessionId: String?
    public var roomId: String?
    public var call: Call?
    public var reason: String?

    public var summary: String {
        let name = call?.name ?? "操作"
        if case .object(let o)? = call?.args {
            for k in ["command", "cmd", "path", "file", "url"] {
                if case .string(let s)? = o[k] { return "\(name)：\(s)" }
            }
        }
        return name
    }
    public func belongs(to sessionPath: String) -> Bool {
        guard let roleId, let sessionId else { return false }
        return sessionPath == "/api/roles/\(CoreClient.escape(roleId))/sessions/\(CoreClient.escape(sessionId))"
    }
}

public enum ApprovalScope: String, Sendable { case once, session, always }

public extension CoreClient {
    func approvals() async throws -> [PendingApproval] { try await get("/api/approvals") }

    /// `POST /api/approvals/:id {allow, scope}` (404 when it was already answered or expired).
    func decide(approval id: String, allow: Bool, scope: ApprovalScope = .once, feedback: String? = nil) async throws {
        var body: [String: JSONValue] = ["allow": .bool(allow), "scope": .string(scope.rawValue)]
        if let feedback, !feedback.isEmpty { body["feedback"] = .string(feedback) }
        try await send("POST", "/api/approvals/\(Self.escape(id))", body: .object(body))
    }
}

// MARK: queue / steer

public struct QueuedMessage: Decodable, Hashable, Sendable {
    public var id: String?
    public var text: String?
    public var steer: Bool?
}

public struct QueueSnapshot: Decodable, Hashable, Sendable {
    public var count: Int
    public var items: [QueuedMessage]
}

public extension CoreClient {
    func queue(sessionPath: String) async throws -> QueueSnapshot { try await get("\(sessionPath)/queue") }

    /// While a turn runs: queue the message for after it (`steer: false`) or hand it to the running turn now
    /// (`steer: true`, 插话).
    func enqueue(sessionPath: String, text: String, steer: Bool) async throws {
        try await send("POST", "\(sessionPath)/queue", body: ["text": .string(text), "steer": .bool(steer)])
    }
}

// MARK: Bots and their web pages

public struct BotRow: Decodable, Hashable, Sendable {
    public var id: String
    public var name: String?
    public var transport: String?
    public var url: String?
    public var hasProxy: Bool?
    public var webProxyProtected: Bool?
    /// proxy | system | direct | blocked
    public var webNetworkMode: String?
    public var kind: String?
    /// The role a persona Bot maps (its sessions are that role's sessions).
    public var roleId: String?
    public var avatar: String?
    public var avatarShape: String?
    public var avatarColor: String?

    public var displayName: String { (name?.isEmpty == false ? name : nil) ?? id }
    public var isWeb: Bool { transport == "webview" }
    /// A Bot whose web page must go through its own (or its account's) dedicated proxy.
    public var needsDedicatedProxy: Bool { hasProxy == true || webProxyProtected == true || webNetworkMode == "proxy" }
}

public struct BotList: Decodable, Sendable { public var bots: [BotRow] }

/// `GET /api/bots/:id/web-session`: where the Bot's page lives, which persistent store and which network.
public struct BotWebSession: Decodable, Hashable, Sendable {
    public var url: String
    public var partition: String
    public var network: String
    public var proxyPath: String?
    public var accountId: String?

    /// The same checks the Tauri shell makes (desktop/tauri/src-tauri/src/bots.rs fetch_bot_session).
    public func validated(botId: String) throws -> BotWebSession {
        guard let u = URL(string: url), ["http", "https"].contains(u.scheme ?? ""), u.user == nil, u.password == nil,
              ["proxy", "system", "direct"].contains(network), (network == "proxy") == (proxyPath != nil),
              proxyPath.map(Self.proxyPathOK) ?? true,
              Self.partitionOK(partition, botId: botId, accountId: accountId)
        else { throw ApiError(status: 0, message: "invalid web session") }
        return self
    }

    /// bot_partition_allowed in the Tauri shell: the Bot's own store, or its account's (one per account).
    static func partitionOK(_ partition: String, botId: String, accountId: String?) -> Bool {
        if partition == "persist:crane-bot-\(botId)" {
            let okChars = botId.utf8.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 65 && $0 <= 90) || ($0 >= 97 && $0 <= 122) || $0 == 95 || $0 == 46 || $0 == 45 }
            let firstOK = botId.utf8.first.map { ($0 >= 48 && $0 <= 57) || ($0 >= 65 && $0 <= 90) || ($0 >= 97 && $0 <= 122) } ?? false
            return firstOK && okChars && botId.utf8.count <= 128 && !botId.lowercased().hasPrefix("account-")
        }
        guard let a = accountId, !a.isEmpty, a.utf8.count <= 256 else { return false }
        let safe = a.utf8.count <= 128 && a.utf8.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 65 && $0 <= 90) || ($0 >= 97 && $0 <= 122) || $0 == 95 || $0 == 45 }
        let canonical = safe ? "persist:crane-bot-account-\(a)"
            : "persist:crane-bot-account-." + SHA256.hash(Array(a.utf8)).map { String(format: "%02x", $0) }.joined()
        return partition == canonical
    }

    static func proxyPathOK(_ p: String) -> Bool {
        let id: Substring?
        if p.hasPrefix("/api/bots/") { id = p.dropFirst("/api/bots/".count).split(separator: "/", omittingEmptySubsequences: false).first }
        else if p.hasPrefix("/api/bot-accounts/") { id = p.dropFirst("/api/bot-accounts/".count).split(separator: "/", omittingEmptySubsequences: false).first }
        else { return false }
        guard let id, !id.isEmpty, p.hasSuffix("/desktop-proxy"), !p.contains(".."), !p.contains("?"), !p.contains("#") else { return false }
        return p.split(separator: "/").count == 4
    }
}

/// `POST …/desktop-proxy` → `{proxy}` (src/net/desktop-web-proxy.ts). Carries the proxy's own sign-in, so it is
/// held only in memory for the page's data store and never logged.
public struct DesktopWebProxy: Decodable, Hashable, Sendable, CustomStringConvertible {
    public enum Scheme: String, Decodable, Sendable { case http, https, socks5 }
    public var scheme: Scheme
    public var host: String
    public var port: Int
    public var username: String?
    public var password: String?

    public var hasAuth: Bool { username != nil }
    public var description: String { "\(scheme.rawValue)://\(host):\(port)\(hasAuth ? " (auth)" : "")" }
}

struct DesktopWebProxyAnswer: Decodable { var proxy: DesktopWebProxy }

/// Where a Bot's page may open. iOS never opens a Bot that needs a dedicated proxy (a paired phone may not read the
/// proxy, and a phone page without it would leak the user's own address), so it stays blocked there.
public enum BotWebGate: Equatable, Sendable {
    case open
    case blocked(String)

    public static func check(_ bot: BotRow, platformIsPhone: Bool) -> BotWebGate {
        guard bot.isWeb else { return .blocked("这个 Bot 没有原生网页") }
        if bot.webNetworkMode == "blocked" { return .blocked("当前网页与账号的代理配置不匹配，请在详情中检查网页地址和代理。") }
        if platformIsPhone, bot.needsDedicatedProxy { return .blocked("这个 Bot 使用专用代理，只能在电脑上的 Crane 里打开。") }
        return .open
    }
}

public extension CoreClient {
    func bots() async throws -> [BotRow] { try await (get("/api/bots") as BotList).bots }
    func botWebSession(botId: String) async throws -> BotWebSession {
        try await (get("/api/bots/\(Self.escape(botId))/web-session") as BotWebSession).validated(botId: botId)
    }
    /// Only the desktop device on this computer may read it; Core answers 403 to anyone else.
    func desktopProxy(path: String) async throws -> DesktopWebProxy {
        guard BotWebSession.proxyPathOK(path) else { throw ApiError(status: 0, message: "invalid proxy path") }
        return try await (call("POST", path, body: [:]) as DesktopWebProxyAnswer).proxy
    }
}

// MARK: rooms

public struct RoomPosted: Decodable, Sendable { public var id: String? }

public extension CoreClient {
    func postToRoom(id: String, text: String, mentionIds: [String] = []) async throws {
        var body: [String: JSONValue] = ["text": .string(text)]
        if !mentionIds.isEmpty { body["mentionIds"] = .array(mentionIds.map { .string($0) }) }
        try await send("POST", "/api/rooms/\(Self.escape(id))/messages", body: .object(body))
    }
    func createRoom(members: [String], title: String?) async throws -> JSONValue {
        var body: [String: JSONValue] = ["members": .array(members.map { .string($0) })]
        if let title { body["title"] = .string(title) }
        return try await json("POST", "/api/rooms", body: .object(body))
    }
    func roomEvents(id: String) async throws -> JSONValue {
        try await json("GET", "/api/rooms/\(Self.escape(id))/events?stream=0&limit=200")
    }
}

// MARK: code workspaces

public struct WorktreeBinding: Decodable, Hashable, Sendable {
    public var threadKey: String
    public var worktreePath: String?
    public var repoPath: String?
    public var branch: String?
    public var mode: String?
}

struct WorktreeList: Decodable { var bindings: [WorktreeBinding] }

public extension CoreClient {
    func worktrees() async throws -> [WorktreeBinding] { try await (get("/api/worktrees") as WorktreeList).bindings }
}

// MARK: code workspace (git status / diff / stage / commit of the session's worktree)

public struct GitStatusEntry: Decodable, Hashable, Sendable {
    public var path: String
    public var x: String?
    public var y: String?
    public var staged: Bool?
    public var unstaged: Bool?
    public var untracked: Bool?
}

public struct GitStatusSummary: Decodable, Hashable, Sendable {
    public var git: Bool
    public var branch: String
    public var ahead: Int?
    public var behind: Int?
    public var clean: Bool
    public var entries: [GitStatusEntry]
}

public struct GitDiff: Decodable, Sendable { public var rawDiff: String }

public extension CoreClient {
    private func wt(_ threadKey: String, _ tail: String) -> String { "/api/worktrees/\(Self.escape(threadKey))/\(tail)" }
    func gitStatus(threadKey: String) async throws -> GitStatusSummary { try await get(wt(threadKey, "status")) }
    func gitDiff(threadKey: String, staged: Bool = false) async throws -> GitDiff { try await get(wt(threadKey, "diff") + (staged ? "?staged=1" : "")) }
    func gitStageAll(threadKey: String) async throws { try await send("POST", wt(threadKey, "stage"), body: [:]) }
    func gitCommit(threadKey: String, message: String) async throws { try await send("POST", wt(threadKey, "commit"), body: ["message": .string(message)]) }
}
