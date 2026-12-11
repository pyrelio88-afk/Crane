import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Frame intervals from a display link, summarized the same way the web bench summarizes requestAnimationFrame.
public struct FrameStats: Sendable {
    public private(set) var intervals: [Double] = []
    public init() {}
    public mutating func record(_ ms: Double) { intervals.append(ms) }
    public mutating func reset() { intervals.removeAll(keepingCapacity: true) }

    public var count: Int { intervals.count }
    public var over33: Int { intervals.filter { $0 > 33.4 }.count }
    public var over50: Int { intervals.filter { $0 > 50 }.count }
    public var max: Double { intervals.max() ?? 0 }
    public func percentile(_ p: Double) -> Double {
        guard !intervals.isEmpty else { return 0 }
        let sorted = intervals.sorted()
        return sorted[Swift.min(sorted.count - 1, Int(Double(sorted.count) * p))]
    }

    public var summary: JSONValue {
        ["frames": .number(Double(count)), "framesOver33ms": .number(Double(over33)), "framesOver50ms": .number(Double(over50)),
         "p95FrameMs": .number(Self.round1(percentile(0.95))), "maxFrameMs": .number(Self.round1(max))]
    }

    static func round1(_ v: Double) -> Double { (v * 10).rounded() / 10 }
}

/// Median / max of repeated timings.
public func timingSummary(_ samples: [Double]) -> JSONValue {
    let s = samples.sorted()
    guard !s.isEmpty else { return .null }
    let median = s.count % 2 == 1 ? s[s.count / 2] : (s[s.count / 2 - 1] + s[s.count / 2]) / 2
    return ["n": .number(Double(s.count)), "medianMs": .number(FrameStats.round1(median)),
            "maxMs": .number(FrameStats.round1(s.last!)), "minMs": .number(FrameStats.round1(s.first!))]
}

/// What `apple/perf/fixture.mjs` serves on `GET /info`.
public struct PerfFixture: Decodable, Sendable {
    public struct Session: Decodable, Sendable {
        public var role: String
        public var id: String
        public var title: String
        public var events: Int
        public var lastMarker: String?
        public var path: String { "/api/roles/\(CoreClient.escape(role))/sessions/\(CoreClient.escape(id))" }
    }
    public var base: String
    public var token: String
    public var sessions: [Session]
    public var streamPrompt: String
    public var streamSegments: Int
    public var control: String?

    public var endpoint: CoreEndpoint { CoreEndpoint(baseURL: URL(string: base)!, token: token) }
}

/// Talks to the fixture's control port: reads `/info`, posts metrics and log lines.
public final class PerfReporter: @unchecked Sendable {
    public let control: URL
    public let client: String
    private let session: URLSession

    public init(control: URL, client: String) {
        self.control = control
        self.client = client
        let cfg = URLSessionConfiguration.ephemeral
        cfg.connectionProxyDictionary = [:]
        self.session = URLSession(configuration: cfg)
    }

    public func fixture() async throws -> PerfFixture {
        let (data, _) = try await load(URLRequest(url: control.appendingPathComponent("info")))
        return try JSONDecoder().decode(PerfFixture.self, from: data)
    }

    public func metric(_ value: JSONValue) async {
        await post("metric", (try? value.encoded()) ?? Data())
    }

    public func log(_ line: String) async {
        await post("log", Data(line.utf8))
    }

    private func post(_ kind: String, _ body: Data) async {
        var c = URLComponents(url: control.appendingPathComponent(kind), resolvingAgainstBaseURL: false)!
        c.queryItems = [URLQueryItem(name: "client", value: client)]
        var req = URLRequest(url: c.url!)
        req.httpMethod = "POST"
        req.httpBody = body
        _ = try? await load(req)
    }

    private func load(_ req: URLRequest) async throws -> (Data, URLResponse?) {
        try await withCheckedThrowingContinuation { cont in
            session.dataTask(with: req) { d, r, e in
                if let e { cont.resume(throwing: e) } else { cont.resume(returning: (d ?? Data(), r)) }
            }.resume()
        }
    }
}

/// Monotonic milliseconds.
public func nowMs() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1_000_000 }
