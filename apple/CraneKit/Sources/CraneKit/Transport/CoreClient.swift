import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// A failed Core call. `message` is Core's own `error` text when it gave one.
public struct ApiError: Error, LocalizedError, Equatable {
    public let status: Int
    public let message: String
    public let payload: JSONValue?

    public init(status: Int, message: String, payload: JSONValue? = nil) {
        self.status = status
        self.message = message
        self.payload = payload
    }

    public var errorDescription: String? { message }
    /// Core's machine-readable code (`cursor_reset`, `purpose_locked`, …) when present.
    public var code: String? { payload?["code"]?.stringValue ?? payload?["error"]?.stringValue }
}

/// Core's address plus this device's bearer token.
public struct CoreEndpoint: Equatable, Sendable {
    public var baseURL: URL
    public var token: String?

    public init(baseURL: URL, token: String?) {
        self.baseURL = baseURL
        self.token = token
    }
}

/// HTTP + SSE client for Crane Core's local API (`src/server.ts`). Never sends an `Origin` header, so Core
/// treats it like the CLI: every call still needs the device token.
public final class CoreClient: @unchecked Sendable {
    public let baseURL: URL
    private let lock = NSLock()
    private var _token: String?
    private let session: URLSession

    public var token: String? {
        get { lock.lock(); defer { lock.unlock() }; return _token }
        set { lock.lock(); _token = newValue; lock.unlock() }
    }

    public init(endpoint: CoreEndpoint, session: URLSession? = nil) {
        self.baseURL = endpoint.baseURL
        self._token = endpoint.token
        if let session {
            self.session = session
        } else {
            let cfg = URLSessionConfiguration.ephemeral
            cfg.timeoutIntervalForRequest = 60
            cfg.timeoutIntervalForResource = 7 * 24 * 3600
            cfg.connectionProxyDictionary = [:]   // loopback / LAN Core: never through a system proxy
            cfg.httpShouldUsePipelining = false
            cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
            self.session = URLSession(configuration: cfg)
        }
    }

    /// `/api/x` → absolute URL; a path without the `/api` prefix gets it, like `apiFetch`.
    public func url(for path: String) -> URL {
        var p = path
        if !p.hasPrefix("/api/") { p = "/api" + (p.hasPrefix("/") ? "" : "/") + p }
        var base = baseURL.absoluteString
        while base.hasSuffix("/") { base.removeLast() }
        return URL(string: base + p)!
    }

    public func makeRequest(_ method: String, _ path: String, body: JSONValue? = nil, accept: String = "application/json") throws -> URLRequest {
        var req = URLRequest(url: url(for: path))
        req.httpMethod = method
        req.setValue(accept, forHTTPHeaderField: "Accept")
        if let t = token, !t.isEmpty { req.setValue("Bearer \(t)", forHTTPHeaderField: "Authorization") }
        if let body {
            req.httpBody = try body.encoded()
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return req
    }

    static func apiError(status: Int, data: Data) -> ApiError {
        let payload = try? JSONValue.decode(data)
        let msg = payload?["error"]?.stringValue ?? "HTTP \(status)"
        return ApiError(status: status, message: msg, payload: payload)
    }

    /// Raw call: the reply body when 2xx, else `ApiError`.
    @discardableResult
    public func send(_ method: String, _ path: String, body: JSONValue? = nil) async throws -> Data {
        let req = try makeRequest(method, path, body: body)
        let (data, resp) = try await perform(req)
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else { throw Self.apiError(status: status, data: data) }
        return data
    }

    private func perform(_ req: URLRequest) async throws -> (Data, URLResponse) {
        #if canImport(Darwin)
        return try await session.data(for: req)
        #else
        return try await withCheckedThrowingContinuation { cont in
            session.dataTask(with: req) { data, resp, err in
                if let err { cont.resume(throwing: err) }
                else if let resp { cont.resume(returning: (data ?? Data(), resp)) }
                else { cont.resume(throwing: URLError(.badServerResponse)) }
            }.resume()
        }
        #endif
    }

    public func get<T: Decodable>(_ path: String, as type: T.Type = T.self) async throws -> T {
        try decode(T.self, from: try await send("GET", path))
    }

    public func call<T: Decodable>(_ method: String, _ path: String, body: JSONValue? = nil, as type: T.Type = T.self) async throws -> T {
        try decode(T.self, from: try await send(method, path, body: Self.defaultBody(method, body)))
    }

    public func json(_ method: String, _ path: String, body: JSONValue? = nil) async throws -> JSONValue {
        let data = try await send(method, path, body: Self.defaultBody(method, body))
        return data.isEmpty ? .null : try JSONValue.decode(data)
    }

    /// A non-GET call without a body sends `{}` (Core's readBody wants an object); GET never has one.
    /// Written out because `JSONValue` is nil-literal convertible: `body ?? (get ? nil : x)` would turn `nil` into `.null`.
    static func defaultBody(_ method: String, _ body: JSONValue?) -> JSONValue? {
        if let body { return body }
        if method == "GET" || method == "DELETE" { return Optional<JSONValue>.none }
        return .object([:])
    }

    func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do { return try JSONDecoder().decode(T.self, from: data) }
        catch { throw ApiError(status: 200, message: "Core 返回的数据无法解析（\(T.self)）") }
    }

    /// An SSE response (`GET …/events`, `POST …/messages`): frames as they arrive, finishing when Core ends it.
    public func stream(_ method: String, _ path: String, body: JSONValue? = nil) -> AsyncThrowingStream<SSEFrame, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    var req = try self.makeRequest(method, path, body: body, accept: "text/event-stream")
                    req.timeoutInterval = 300
                    #if !canImport(Darwin)
                    // Linux (tests only): no byte stream in FoundationNetworking, so parse the whole body.
                    let (whole, r) = try await self.perform(req)
                    let st = (r as? HTTPURLResponse)?.statusCode ?? 0
                    guard (200..<300).contains(st) else { throw Self.apiError(status: st, data: whole) }
                    var p = SSEParser()
                    for f in p.feed(whole) + p.finish() { continuation.yield(f) }
                    continuation.finish()
                    #else
                    let (bytes, resp) = try await self.session.bytes(for: req)
                    let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
                    guard (200..<300).contains(status) else {
                        var data = Data()
                        for try await b in bytes { data.append(b); if data.count > 65_536 { break } }
                        throw Self.apiError(status: status, data: data)
                    }
                    var parser = SSEParser()
                    var pending: [UInt8] = []
                    pending.reserveCapacity(4096)
                    for try await b in bytes {
                        pending.append(b)
                        if b == 0x0A || pending.count >= 16_384 {
                            for f in parser.feed(pending) { continuation.yield(f) }
                            pending.removeAll(keepingCapacity: true)
                        }
                    }
                    for f in parser.feed(pending) { continuation.yield(f) }
                    for f in parser.finish() { continuation.yield(f) }
                    continuation.finish()
                    #endif
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}
