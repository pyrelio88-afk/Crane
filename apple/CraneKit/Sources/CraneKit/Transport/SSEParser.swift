import Foundation

/// One Server-Sent Events frame as Core writes it (`id:` on persisted session events, `data:` one JSON line).
public struct SSEFrame: Equatable, Sendable {
    public var event: String?
    public var id: String?
    public var data: String

    public init(event: String? = nil, id: String? = nil, data: String) {
        self.event = event
        self.id = id
        self.data = data
    }

    /// The frame's data as JSON, nil when it is not JSON.
    public var json: JSONValue? {
        guard let d = data.data(using: .utf8) else { return nil }
        return try? JSONValue.decode(d)
    }
}

/// Incremental SSE parser, byte for byte the rules of `streamPostSSE` in `ui/src/lib/api.ts`:
/// lines end at CRLF, LF or CR (a CR at the very end of a chunk waits for the next chunk);
/// an empty line dispatches; `:` comment lines (Core's 15 s heartbeat) are ignored.
public struct SSEParser: Sendable {
    private var buffer: [UInt8] = []
    private var eventName = ""
    private var dataLines: [String] = []
    private var eventId = ""

    public init() {}

    public mutating func feed<S: Sequence>(_ bytes: S) -> [SSEFrame] where S.Element == UInt8 {
        buffer.append(contentsOf: bytes)
        return consume(complete: false)
    }

    public mutating func feed(_ text: String) -> [SSEFrame] { feed(Array(text.utf8)) }

    /// End of stream: the last line and a pending frame are dispatched even without a blank line.
    public mutating func finish() -> [SSEFrame] {
        var out = consume(complete: true)
        if !buffer.isEmpty {
            parseLine(String(decoding: buffer, as: UTF8.self), into: &out)
            buffer.removeAll()
        }
        flush(into: &out)
        return out
    }

    private mutating func consume(complete: Bool) -> [SSEFrame] {
        var out: [SSEFrame] = []
        var start = 0
        var i = 0
        let n = buffer.count
        while i < n {
            let b = buffer[i]
            if b == 0x0A || b == 0x0D {
                if b == 0x0D && i == n - 1 && !complete { break }
                parseLine(String(decoding: buffer[start..<i], as: UTF8.self), into: &out)
                i += (b == 0x0D && i + 1 < n && buffer[i + 1] == 0x0A) ? 2 : 1
                start = i
                continue
            }
            i += 1
        }
        if start > 0 { buffer.removeFirst(start) }
        return out
    }

    private mutating func parseLine(_ line: String, into out: inout [SSEFrame]) {
        if line.isEmpty {
            flush(into: &out)
        } else if line.hasPrefix("data:") {
            var value = Substring(line.dropFirst(5))
            if value.hasPrefix(" ") { value = value.dropFirst() }
            dataLines.append(String(value))
        } else if line.hasPrefix("event:") {
            eventName = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
        } else if line.hasPrefix("id:") {
            eventId = line.dropFirst(3).trimmingCharacters(in: .whitespaces)
        }
    }

    private mutating func flush(into out: inout [SSEFrame]) {
        if dataLines.isEmpty && eventName.isEmpty { return }
        out.append(SSEFrame(event: eventName.isEmpty ? nil : eventName,
                            id: eventId.isEmpty ? nil : eventId,
                            data: dataLines.joined(separator: "\n")))
        eventName = ""
        dataLines = []
        eventId = ""
    }
}
