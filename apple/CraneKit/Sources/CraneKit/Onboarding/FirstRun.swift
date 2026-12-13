import Foundation

/// The three first-run steps of `ui/src/features/onboarding/first-run.ts`. Which step is done comes from Core's
/// real data, never from a button having been pressed.
public struct FirstRunStep: Equatable, Sendable {
    public enum ID: String, Sendable { case account, create, message }
    public var id: ID
    public var title: String
    public var detail: String
    public var done: Bool
}

public enum FirstRunState: String, Sendable { case active, done, skipped }

public enum FirstRun {
    public static let storageKey = "crane_first_run"

    public static func steps(providers: Int, bots: Int, threads: [ThreadRow]) -> [FirstRunStep] {
        [
            FirstRunStep(id: .account, title: "接入账号或 Key",
                         detail: "在号池添加 API 渠道，或导入本机配置。",
                         done: providers > 0),
            FirstRunStep(id: .create, title: "建一个 Bot 或会话",
                         detail: "Bot 适合长期助手；写代码就新建一个会话。",
                         done: bots > 0 || !threads.isEmpty),
            FirstRunStep(id: .message, title: "发出第一条消息",
                         detail: "在会话里说一句话，收到回复就完成了。",
                         done: threads.contains { $0.isRoom ? $0.answered == true : $0.turnStatus == "done" }),
        ]
    }

    /// Reads the facts from Core: `/api/pool`, `/api/bots`, `/api/threads`.
    public static func load(_ client: CoreClient) async throws -> [FirstRunStep] {
        async let pool = client.json("GET", "/api/pool")
        async let bots = client.json("GET", "/api/bots")
        async let threads = client.threads()
        let p = try await pool, b = try await bots, t = try await threads
        return steps(providers: p["providers"]?.arrayValue?.count ?? 0,
                     bots: b["bots"]?.arrayValue?.count ?? b.arrayValue?.count ?? 0,
                     threads: t)
    }
}

/// `GET /api/import/local-configs` preview item (`src/local-config-import.ts`): never carries the key itself.
public struct LocalImportCandidate: Decodable, Hashable, Sendable {
    public var id: String
    public var source: String
    public var file: String?
    public var name: String
    public var baseUrl: String?
    public var `protocol`: String?
    public var model: String?
    public var keyHint: String?
    public var importable: Bool
    public var duplicate: Bool?
    public var note: String?
}

public struct LocalImportPreview: Decodable, Sendable {
    public struct Problem: Decodable, Sendable {
        public var source: String
        public var message: String
    }
    public var candidates: [LocalImportCandidate]
    public var problems: [Problem]?
    public var importableIDs: [String] {
        candidates.filter { $0.importable && $0.duplicate != true && !$0.id.isEmpty }.map(\.id)
    }
}

public struct LocalImportResult: Decodable, Sendable {
    public struct Imported: Decodable, Sendable { public var id: String; public var providerId: String; public var name: String }
    public struct Skipped: Decodable, Sendable { public var id: String; public var reason: String }
    public var imported: [Imported]
    public var skipped: [Skipped]
}

public extension CoreClient {
    func previewLocalImport() async throws -> LocalImportPreview { try await get("/api/import/local-configs") }
    func runLocalImport(ids: [String]) async throws -> LocalImportResult {
        try await call("POST", "/api/import/local-configs", body: ["ids": .array(ids.map { .string($0) })])
    }
}
