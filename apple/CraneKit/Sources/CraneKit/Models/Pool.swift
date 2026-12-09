import Foundation

/// Which side an API channel or CLI account belongs to (`src/pool-purpose.ts`). Picked once at creation, then locked:
/// Core answers any change with 409 `purpose_locked`; moving sides means delete and add again.
public enum PoolPurpose: String, Codable, CaseIterable, Sendable {
    case code, bot

    /// Unset (written before purposes existed) counts as Code, like `purposeOf`.
    public static func of(_ raw: String?) -> PoolPurpose { raw == "bot" ? .bot : .code }

    public var pickerLabel: String { self == .bot ? "给 Bot 用" : "给 Code 用" }
    public var lockedTag: String { self == .bot ? "Bot 专用" : "Code 专用" }
    public var accessibilityTag: String { self == .bot ? "Bot 专用（已锁定）" : "Code 专用（已锁定）" }

    public static let lockHint = "选定后不能修改；要换到另一边，请删除后重新添加。"
    public static let lockedMessage = "用途创建后不能修改；要换到另一边，请删除后重新添加"
}

public struct PoolKeyLive: Decodable, Hashable, Sendable {
    public var state: String          // ok | rest | off
    public var reason: String?
    public var cooldownMs: Double?
}

public struct PoolKeyUsage: Decodable, Hashable, Sendable {
    public var calls: Int
    public var failed: Int
    public var tokens: Double
    public var cost: Double
}

public struct PoolKey: Decodable, Hashable, Sendable {
    public var id: String
    public var name: String
    public var hint: String?
    public var enabled: Bool
    public var only: String?
    public var credential: String?    // present | missing | locked
    public var live: PoolKeyLive?
    public var usage: PoolKeyUsage?

    /// Status line text: 可用 / 冷却中 / 已停用 / 凭据缺失.
    public var statusText: String {
        if !enabled { return "已停用" }
        if credential == "missing" { return "Key 缺失" }
        if credential == "locked" { return "凭据已锁定" }
        switch live?.state {
        case "rest": return "冷却中"
        case "off": return "不可用"
        default: return "可用"
        }
    }
}

public struct PoolProvider: Decodable, Hashable, Sendable {
    public struct Checked: Decodable, Hashable, Sendable {
        public var at: Double
        public var ok: Bool
        public var ms: Double?
        public var error: String?
    }

    public var id: String
    public var name: String
    public var preset: String?
    public var `protocol`: String?
    public var baseUrl: String?
    public var enabled: Bool?
    public var keys: [PoolKey]
    public var models: [String]?
    public var defaultModel: String?
    public var keyOptional: Bool?
    public var owner: String?
    public var purpose: String?
    public var retired: Bool?
    public var retiredReason: String?
    public var roles: [String]?
    public var checked: Checked?

    public var lockedPurpose: PoolPurpose { PoolPurpose.of(purpose) }
}

public struct PoolPreset: Decodable, Hashable, Sendable {
    public var id: String
    public var label: String
    public var `protocol`: String?
    public var baseUrl: String?
    public var region: String?
    public var keyOptional: Bool
    public var docs: String?
}

/// `GET /api/pool`.
public struct PoolSnapshot: Decodable, Sendable {
    public var providers: [PoolProvider]
    public var presets: [PoolPreset]

    public func providers(for purpose: PoolPurpose) -> [PoolProvider] { providers.filter { $0.lockedPurpose == purpose } }
}

/// What the new-channel form submits. The purpose is required here and nowhere else.
public struct NewChannel: Sendable, Equatable {
    /// A preset id from `GET /api/pool` presets; nil for a custom OpenAI-compatible address.
    public var preset: String?
    public var purpose: PoolPurpose
    public var name: String?
    public var key: String?
    public var baseUrl: String?
    public var defaultModel: String?

    public init(preset: String? = nil, purpose: PoolPurpose, name: String? = nil, key: String? = nil,
                baseUrl: String? = nil, defaultModel: String? = nil) {
        self.preset = preset; self.purpose = purpose; self.name = name; self.key = key
        self.baseUrl = baseUrl; self.defaultModel = defaultModel
    }

    public var body: JSONValue {
        var o: [String: JSONValue] = ["purpose": .string(purpose.rawValue)]
        func put(_ k: String, _ v: String?) {
            if let t = v?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty { o[k] = .string(t) }
        }
        put("preset", preset); put("name", name); put("key", key); put("baseUrl", baseUrl)
        if let m = defaultModel?.trimmingCharacters(in: .whitespacesAndNewlines), !m.isEmpty {
            o["defaultModel"] = .string(m)
            o["models"] = .array([.string(m)])
        }
        return .object(o)
    }
}

public enum PoolPatchError: Error, Equatable { case purposeLocked }

public extension CoreClient {
    func pool() async throws -> PoolSnapshot { try await get("/api/pool") }

    func addChannel(_ c: NewChannel) async throws -> PoolProvider { try await call("POST", "/api/pool", body: c.body) }

    /// A channel patch. Refuses locally before Core would 409 when a purpose field is in it.
    func patchChannel(id: String, _ patch: [String: JSONValue]) async throws -> PoolProvider {
        if patch.keys.contains(where: { ["purpose", "purposeSince", "purposeNote"].contains($0) }) { throw PoolPatchError.purposeLocked }
        return try await call("PATCH", "/api/pool/\(Self.escape(id))", body: .object(patch))
    }

    func deleteChannel(id: String) async throws { try await send("DELETE", "/api/pool/\(Self.escape(id))") }

    func addKey(channel: String, key: String, name: String?) async throws {
        var b: [String: JSONValue] = ["key": .string(key)]
        if let n = name?.trimmingCharacters(in: .whitespaces), !n.isEmpty { b["name"] = .string(n) }
        try await send("POST", "/api/pool/\(Self.escape(channel))/keys", body: .object(b))
    }

    func setKeyEnabled(channel: String, key: String, enabled: Bool) async throws {
        try await send("PATCH", "/api/pool/\(Self.escape(channel))/keys/\(Self.escape(key))", body: ["enabled": .bool(enabled)])
    }

    func deleteKey(channel: String, key: String) async throws {
        try await send("DELETE", "/api/pool/\(Self.escape(channel))/keys/\(Self.escape(key))")
    }

    func testChannel(id: String) async throws -> JSONValue { try await json("POST", "/api/pool/\(Self.escape(id))/test", body: ["all": true]) }

    func resetChannel(id: String) async throws { try await send("POST", "/api/pool/\(Self.escape(id))/reset", body: [:]) }
}
