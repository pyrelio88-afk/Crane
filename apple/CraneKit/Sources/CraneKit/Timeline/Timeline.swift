import Foundation

/// One row of a conversation as the native list draws it.
public struct TimelineItem: Hashable, Sendable {
    public enum Kind: String, Hashable, Sendable {
        case user, assistant, tool, approval, error, notice
    }

    /// Stable row id: `e<eventId>` for a logged event, `t<callId>` for a tool call, `live` for the streaming answer.
    public var id: String
    public var kind: Kind
    public var text: String
    /// Secondary text: reasoning, a tool's output preview, an approval's reason.
    public var detail: String?
    public var isStreaming: Bool
    public var ok: Bool?
    public var eventId: Int?
    public var meta: String?

    public init(id: String, kind: Kind, text: String, detail: String? = nil, isStreaming: Bool = false,
                ok: Bool? = nil, eventId: Int? = nil, meta: String? = nil) {
        self.id = id; self.kind = kind; self.text = text; self.detail = detail; self.isStreaming = isStreaming
        self.ok = ok; self.eventId = eventId; self.meta = meta
    }
}

/// Which rows an applied event touched, so a table reloads only those (streaming touches only the last row).
public struct TimelineChange: Equatable, Sendable {
    public var inserted: IndexSet = []
    public var updated: IndexSet = []
    public var removed: IndexSet = []
    public var reset = false

    public init() {}
    public var isEmpty: Bool { inserted.isEmpty && updated.isEmpty && removed.isEmpty && !reset }

    mutating func merge(_ o: TimelineChange) {
        if o.reset { reset = true }
        // Indices are applied in order by callers that replay changes; for batches we just reload everything touched.
        inserted.formUnion(o.inserted)
        updated.formUnion(o.updated)
        removed.formUnion(o.removed)
    }
}

/// Session events → rows. Pure and synchronous (unit tested with 10 000+ events); the UI applies it off the hot path.
public struct Timeline: Sendable {
    public private(set) var items: [TimelineItem] = []
    public private(set) var running = false
    public private(set) var lastEventId = 0
    private var liveText = ""
    private var liveReasoning = ""
    private var toolRows: [String: Int] = [:]
    private var approvalRows: [String: Int] = [:]

    public init() {}

    public init(events: [SessionEvent]) {
        for e in events { _ = apply(e) }
    }

    public var count: Int { items.count }

    /// Apply a batch; returns `reset` when more than a few rows changed (cheaper to reload the table).
    @discardableResult
    public mutating func apply(_ events: [SessionEvent]) -> TimelineChange {
        var total = TimelineChange()
        for e in events { total.merge(apply(e)) }
        return total
    }

    @discardableResult
    public mutating func apply(_ e: SessionEvent) -> TimelineChange {
        var change = TimelineChange()
        if let id = e.id {
            if id <= lastEventId { return change }   // replayed after a reconnect
            lastEventId = id
        }
        switch e.type {
        case "user":
            finishLive(into: &change, keepText: true)
            running = true
            let text = e.text ?? ""
            append(TimelineItem(id: rowId(e, "u"), kind: .user, text: text, eventId: e.id), into: &change)
        case "delta":
            running = true
            if e.snapshot == true { liveText = e.text ?? "" } else { liveText += e.text ?? "" }
            upsertLive(into: &change)
        case "thought":
            running = true
            liveReasoning += e.text ?? ""
            upsertLive(into: &change)
        case "assistant":
            let text = e.text ?? ""
            let reasoning = (e.reasoning?.isEmpty == false) ? e.reasoning : (liveReasoning.isEmpty ? nil : liveReasoning)
            let meta = [e.model, e.accountLabel].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
            let final = TimelineItem(id: rowId(e, "a"), kind: .assistant, text: text, detail: reasoning,
                                     eventId: e.id, meta: meta.isEmpty ? nil : meta)
            if let live = liveIndex {
                if text.isEmpty {
                    items.remove(at: live); change.removed.insert(live)
                } else {
                    items[live] = final; change.updated.insert(live)
                }
            } else if !text.isEmpty {
                append(final, into: &change)
            }
            liveText = ""; liveReasoning = ""
            for call in e.toolCalls ?? [] { appendTool(call, into: &change) }
        case "tool_call":
            if let call = e.call { appendTool(call, into: &change) }
        case "tool_result":
            let key = e.callId ?? ""
            let preview = Self.preview(e.output ?? "")
            if let i = toolRows[key], i < items.count {
                items[i].ok = e.ok
                items[i].detail = preview
                change.updated.insert(i)
            } else {
                append(TimelineItem(id: "t\(key.isEmpty ? String(e.id ?? 0) : key)", kind: .tool, text: e.name ?? "工具",
                                    detail: preview, ok: e.ok, eventId: e.id), into: &change)
            }
        case "approval":
            let what = e.call?.name ?? "操作"
            let row = TimelineItem(id: rowId(e, "p"), kind: .approval, text: "等待审批：\(what)",
                                   detail: e.reason, eventId: e.id)
            let at = append(row, into: &change)
            if let rid = e.requestId { approvalRows[rid] = at }
        case "approval_decision":
            if let rid = e.requestId, let i = approvalRows[rid], i < items.count {
                items[i].text = (e.allow == true ? "已允许：" : "已拒绝：") + items[i].text.replacingOccurrences(of: "等待审批：", with: "")
                items[i].ok = e.allow
                change.updated.insert(i)
            }
        case "error":
            finishLive(into: &change, keepText: true)
            append(TimelineItem(id: rowId(e, "x"), kind: .error, text: e.text ?? "出错了", eventId: e.id), into: &change)
        case "attempt_failed":
            append(TimelineItem(id: rowId(e, "f"), kind: .notice, text: "换号重试：\(e.message ?? e.kind ?? "")", eventId: e.id), into: &change)
        case "compaction":
            append(TimelineItem(id: rowId(e, "c"), kind: .notice, text: "较早的对话已压缩为摘要", eventId: e.id), into: &change)
        case "done":
            finishLive(into: &change, keepText: true)
            running = false
            if let status = e.status, status != "done" {
                append(TimelineItem(id: rowId(e, "d"), kind: .notice, text: Self.statusText(status), eventId: e.id), into: &change)
            }
        case "session_state":
            running = e.running ?? running
        default:
            break
        }
        return change
    }

    /// Mark the stream as stopped locally (the connection ended without a `done`).
    public mutating func markStopped() -> TimelineChange {
        var c = TimelineChange()
        finishLive(into: &c, keepText: true)
        running = false
        return c
    }

    public static func statusText(_ status: String) -> String {
        switch status {
        case "cancelled": return "已停止"
        case "interrupted": return "已中断"
        case "error": return "本轮出错"
        case "budget": return "已达到预算上限"
        case "limit": return "已达到步数上限"
        default: return status
        }
    }

    static func preview(_ s: String, limit: Int = 600) -> String {
        if s.count <= limit { return s }
        return String(s.prefix(limit)) + "…"
    }

    static func argsSummary(_ call: ToolCallInfo) -> String? {
        guard let o = call.args?.objectValue else { return nil }
        for k in ["command", "path", "file_path", "url", "query", "pattern", "name"] {
            if let v = o[k]?.stringValue, !v.isEmpty { return preview(v, limit: 160) }
        }
        return nil
    }

    private var liveIndex: Int? {
        guard let last = items.indices.last, items[last].id == "live" else { return nil }
        return last
    }

    private func rowId(_ e: SessionEvent, _ prefix: String) -> String {
        if let id = e.id { return "e\(id)" }
        return "\(prefix)\(items.count)"
    }

    /// Appends before the live answer (which always stays last); returns the new row's index.
    @discardableResult
    private mutating func append(_ item: TimelineItem, into change: inout TimelineChange) -> Int {
        if let live = liveIndex, item.id != "live" {
            items.insert(item, at: live)
            change.inserted.insert(live)
            change.updated.insert(live + 1)
            return live
        }
        items.append(item)
        change.inserted.insert(items.count - 1)
        return items.count - 1
    }

    private mutating func appendTool(_ call: ToolCallInfo, into change: inout TimelineChange) {
        let key = call.id ?? "\(items.count)"
        if toolRows[key] != nil { return }
        toolRows[key] = append(TimelineItem(id: "t\(key)", kind: .tool, text: call.name, detail: nil, meta: Self.argsSummary(call)), into: &change)
    }

    private mutating func upsertLive(into change: inout TimelineChange) {
        let row = TimelineItem(id: "live", kind: .assistant, text: liveText,
                               detail: liveReasoning.isEmpty ? nil : liveReasoning, isStreaming: true)
        if let i = liveIndex {
            items[i] = row
            change.updated.insert(i)
        } else {
            items.append(row)
            change.inserted.insert(items.count - 1)
        }
    }

    /// The turn ended (or a new one began) before the model's final `assistant` event arrived.
    private mutating func finishLive(into change: inout TimelineChange, keepText: Bool) {
        guard let i = liveIndex else { liveText = ""; liveReasoning = ""; return }
        if keepText && !liveText.isEmpty {
            items[i].id = "l\(lastEventId)-\(i)"
            items[i].isStreaming = false
            change.updated.insert(i)
        } else {
            items.remove(at: i)
            change.removed.insert(i)
        }
        liveText = ""
        liveReasoning = ""
    }
}
