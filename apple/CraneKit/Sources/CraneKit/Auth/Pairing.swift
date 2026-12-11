import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// `POST /api/pair` reply: this device's long-lived token, plus a check code both screens can compare.
public struct PairResult: Decodable, Equatable, Sendable {
    public var token: String
    public var deviceId: String?
    public var check: String?
}

/// A pairing payload. Two forms exist in Core today:
/// - the native-client URI `crane://pair?server=<endpoint>&code=<code>[&cert256=<fp>]` (`src/cli.ts`, `--api-only`);
/// - the browser link `http(s)://host:port/#pair=CODE` (also `?pair=`), as the web UI uses.
public struct PairLink: Equatable, Sendable {
    public var baseURL: URL
    public var code: String
    /// SHA-256 fingerprint of Core's TLS certificate when it serves HTTPS with its own certificate.
    public var cert256: String?

    public init(baseURL: URL, code: String, cert256: String? = nil) {
        self.baseURL = baseURL
        self.code = code
        self.cert256 = cert256
    }

    public static func parse(_ text: String) -> PairLink? {
        let raw = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.lowercased().hasPrefix("crane://") { return parseNative(raw) }
        guard let comps = URLComponents(string: raw), let scheme = comps.scheme?.lowercased(),
              scheme == "http" || scheme == "https", let host = comps.host, !host.isEmpty,
              comps.user == nil, comps.password == nil else { return nil }
        var code: String?
        if let frag = comps.fragment {
            for part in frag.split(whereSeparator: { $0 == "&" || $0 == "?" }) where part.hasPrefix("pair=") {
                code = String(part.dropFirst(5)).removingPercentEncoding
            }
        }
        if code == nil { code = comps.queryItems?.first(where: { $0.name == "pair" })?.value }
        guard let c = code, !c.isEmpty else { return nil }
        var base = URLComponents()
        base.scheme = scheme
        base.host = host
        base.port = comps.port
        base.path = "/"
        guard let url = base.url else { return nil }
        return PairLink(baseURL: url, code: c)
    }

    private static func parseNative(_ raw: String) -> PairLink? {
        guard let comps = URLComponents(string: raw), comps.host?.lowercased() == "pair" else { return nil }
        let items = comps.queryItems ?? []
        func value(_ name: String) -> String? { items.first(where: { $0.name == name })?.value.flatMap { $0.isEmpty ? nil : $0 } }
        guard let server = value("server"), let code = value("code"),
              let inner = parse(server.hasSuffix("/") ? server + "#pair=x" : server + "/#pair=x") else { return nil }
        return PairLink(baseURL: inner.baseURL, code: code, cert256: value("cert256"))
    }

    /// The native-client URI (same as `crane serve --api-only` prints), for a phone to scan.
    public var nativeURI: String {
        var s = baseURL.absoluteString
        while s.hasSuffix("/") { s.removeLast() }
        var out = "crane://pair?server=\(CoreClient.escape(s))&code=\(CoreClient.escape(code))"
        if let c = cert256 { out += "&cert256=\(CoreClient.escape(c))" }
        return out
    }

    /// The browser link form.
    public var absoluteString: String {
        var s = baseURL.absoluteString
        if !s.hasSuffix("/") { s += "/" }
        return s + "#pair=" + CoreClient.escape(code)
    }
}

public enum Pairing {
    /// Same algorithm as `pairCheckCode` in `src/auth.ts`: SHA-256 of `crane-pair-check|CODE|TLSFP`, first 8 hex as XXXX-XXXX.
    public static func checkCode(_ code: String, tlsFingerprint256: String = "") -> String {
        let norm = String(code.unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) && $0.isASCII }).uppercased()
        let hexDigits = CharacterSet(charactersIn: "0123456789abcdefABCDEF")
        let tls = String(tlsFingerprint256.unicodeScalars.filter { hexDigits.contains($0) }).uppercased()
        let digest = SHA256.hash(Array("crane-pair-check|\(norm)|\(tls)".utf8))
        let hex = digest.map { String(format: "%02X", $0) }.joined()
        let a = hex.prefix(4), b = hex.dropFirst(4).prefix(4)
        return "\(a)-\(b)"
    }

    /// Trade a one-time code for a device token. Never retried: a used code is gone.
    public static func redeem(baseURL: URL, code: String, deviceName: String, session: URLSession? = nil) async throws -> PairResult {
        let client = CoreClient(endpoint: CoreEndpoint(baseURL: baseURL, token: nil), session: session)
        let r: PairResult = try await client.call("POST", "/api/pair", body: [
            "code": .string(code.trimmingCharacters(in: .whitespacesAndNewlines)),
            "name": .string(String(deviceName.prefix(40))),
        ])
        guard !r.token.isEmpty else { throw ApiError(status: 200, message: "配对失败：Core 没有返回令牌") }
        return r
    }
}

/// Minimal SHA-256 (FIPS 180-4), so CraneKit needs no CryptoKit and its tests also run on Linux.
public enum SHA256 {
    private static let k: [UInt32] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ]

    public static func hash(_ message: [UInt8]) -> [UInt8] {
        var h: [UInt32] = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
        var data = message
        let bitLen = UInt64(message.count) &* 8
        data.append(0x80)
        while data.count % 64 != 56 { data.append(0) }
        for i in (0..<8).reversed() { data.append(UInt8((bitLen >> (UInt64(i) * 8)) & 0xff)) }
        var w = [UInt32](repeating: 0, count: 64)
        for chunk in stride(from: 0, to: data.count, by: 64) {
            for i in 0..<16 {
                let j = chunk + i * 4
                w[i] = UInt32(data[j]) << 24 | UInt32(data[j + 1]) << 16 | UInt32(data[j + 2]) << 8 | UInt32(data[j + 3])
            }
            for i in 16..<64 {
                let s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >> 3)
                let s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >> 10)
                w[i] = w[i - 16] &+ s0 &+ w[i - 7] &+ s1
            }
            var a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7]
            for i in 0..<64 {
                let s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
                let ch = (e & f) ^ (~e & g)
                let t1 = hh &+ s1 &+ ch &+ k[i] &+ w[i]
                let s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
                let maj = (a & b) ^ (a & c) ^ (b & c)
                let t2 = s0 &+ maj
                hh = g; g = f; f = e; e = d &+ t1; d = c; c = b; b = a; a = t1 &+ t2
            }
            h[0] = h[0] &+ a; h[1] = h[1] &+ b; h[2] = h[2] &+ c; h[3] = h[3] &+ d
            h[4] = h[4] &+ e; h[5] = h[5] &+ f; h[6] = h[6] &+ g; h[7] = h[7] &+ hh
        }
        return h.flatMap { v in [UInt8(v >> 24), UInt8((v >> 16) & 0xff), UInt8((v >> 8) & 0xff), UInt8(v & 0xff)] }
    }

    @inline(__always) private static func rotr(_ x: UInt32, _ n: UInt32) -> UInt32 { (x >> n) | (x << (32 - n)) }
}
