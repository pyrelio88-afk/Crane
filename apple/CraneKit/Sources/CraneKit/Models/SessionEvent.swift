import Foundation

/// A tool call as Core logs it (`src/types.ts` ToolCall). Arguments stay raw JSON.
public struct ToolCallInfo: Decodable, Hashable, Sendable {
    public var id: String?
    public var name: String
    public var args: JSONValue?
    public var reason: String?
}

/// One session update (`src/session.ts`): persisted ones carry `id`, `ts`, `turn`; `delta` / `thought` / `status`
/// are live-only and carry none. Unknown types decode fine and are ignored by the timeline.
public struct SessionEvent: Decodable, Hashable, Sendable {
    public var id: Int?
    public var ts: Double?
    public var turn: Int?
    public var type: String
    public var text: String?
    public var reasoning: String?
    public var snapshot: Bool?
    public var status: String?
    public var model: String?
    public var accountLabel: String?
    public var providerLabel: String?
    public var toolCalls: [ToolCallInfo]?
    public var call: ToolCallInfo?
    public var callId: String?
    public var name: String?
    public var output: String?
    public var ok: Bool?
    public var requestId: String?
    public var reason: String?
    public var allow: Bool?
    public var running: Bool?
    public var message: String?
    public var kind: String?
    public var summary: String?
    public var continued: Bool?

    public init(id: Int? = nil, type: String, text: String? = nil) {
        self.id = id
        self.type = type
        self.text = text
    }

    public static func from(frame: SSEFrame) -> SessionEvent? {
        guard let d = frame.data.data(using: .utf8) else { return nil }
        return try? JSONDecoder().decode(SessionEvent.self, from: d)
    }
}

/// `GET …/events?stream=0&since=&limit=` page.
public struct SessionEventPage: Decodable, Sendable {
    public var events: [SessionEvent]
    public var running: Bool
    public var epoch: String?
    public var hasMore: Bool?
}
