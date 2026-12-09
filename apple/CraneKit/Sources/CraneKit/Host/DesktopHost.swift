import Foundation

/// `$CRANE_HOME/state/desktop.json` (`desktopStatePath` in `src/server.ts`): which process serves which port.
public struct DesktopState: Decodable, Equatable, Sendable {
    public var pid: Int
    public var port: Int
    public var startedAt: Double?

    public static func read(_ url: URL) -> DesktopState? {
        guard let d = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(DesktopState.self, from: d)
    }

    public var hasValidPort: Bool { port > 0 && port < 65536 }
}

/// Pure pieces of the desktop launch contract, shared with `desktop/tauri/src-tauri/src/core.rs`.
public enum DesktopHost {
    /// `CRANE_HOME` when set and non-empty, else `~/.crane`.
    public static func craneHome(environment: [String: String]) -> URL {
        if let h = environment["CRANE_HOME"], !h.isEmpty { return URL(fileURLWithPath: h, isDirectory: true) }
        let base = environment["HOME"].flatMap { $0.isEmpty ? nil : $0 } ?? environment["USERPROFILE"] ?? "."
        return URL(fileURLWithPath: base, isDirectory: true).appendingPathComponent(".crane", isDirectory: true)
    }

    public static func statePath(home: URL) -> URL {
        home.appendingPathComponent("state", isDirectory: true).appendingPathComponent("desktop.json")
    }

    public static func logPath(home: URL) -> URL {
        home.appendingPathComponent("state", isDirectory: true).appendingPathComponent("desktop-app.log")
    }

    /// When any proxy variable is set, loopback names are merged into NO_PROXY (and no_proxy if present).
    /// Returns the variables to set, empty when nothing changes.
    public static func loopbackNoProxy(environment: [String: String]) -> [String: String] {
        let proxyKeys: Set<String> = ["node_use_env_proxy", "http_proxy", "https_proxy", "all_proxy"]
        let hasProxy = environment.contains { proxyKeys.contains($0.key.lowercased()) && !$0.value.isEmpty }
        guard hasProxy else { return [:] }
        let existing = environment["NO_PROXY"] ?? environment["no_proxy"] ?? ""
        var items = existing.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        for host in ["localhost", "127.0.0.1", "::1"] where !items.contains(where: { $0.caseInsensitiveCompare(host) == .orderedSame }) {
            items.append(host)
        }
        let merged = items.joined(separator: ",")
        var out = ["NO_PROXY": merged]
        if environment["no_proxy"] != nil { out["no_proxy"] = merged }
        return out
    }

    /// 32 random bytes as hex: the one-time `CRANE_DESKTOP_SECRET`.
    public static func randomSecret() -> String {
        var g = SystemRandomNumberGenerator()
        return (0..<32).map { _ in String(format: "%02x", UInt8.random(in: 0...255, using: &g)) }.joined()
    }

    /// Masks what must never reach the log file: device tokens, API keys, bearer headers, proxy passwords.
    public static func redact(_ line: String) -> String {
        var s = line
        // A subset of the Tauri shell's rules (redact.rs); Core redacts its own output first.
        let patterns = [
            "crd_[A-Za-z0-9_\\-]+",
            "\\bsk-[A-Za-z0-9_\\-]{6,}",
            "\\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})",
            "\\beyJ[A-Za-z0-9_\\-]{10,}\\.eyJ[A-Za-z0-9_\\-]{10,}\\.[A-Za-z0-9_\\-]{10,}",
            "(?i)(?<=bearer )[A-Za-z0-9._\\-]+",
            "(?<=://)[^/\\s:@]+:[^/\\s@]+(?=@)",
            "(?<=[A-Z0-9_](?:KEY|TOKEN|SECRET|PASSWORD)=)[^\\s\"']{6,}",
        ]
        for p in patterns {
            s = s.replacingOccurrences(of: p, with: "***", options: .regularExpression)
        }
        return s
    }

    /// Where Core's entry point is under a root: the bundled `core-dist/cli.mjs`, else the repo's `src/cli.ts`.
    public static func entryPoint(root: URL, fileExists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) })
        -> (entry: URL, nodeArgs: [String])? {
        let bundled = root.appendingPathComponent("core-dist").appendingPathComponent("cli.mjs")
        if fileExists(bundled.path) { return (bundled, ["--no-warnings"]) }
        let source = root.appendingPathComponent("src").appendingPathComponent("cli.ts")
        if fileExists(source.path) { return (source, ["--experimental-strip-types", "--no-warnings"]) }
        return nil
    }

    /// Node: `CRANE_NODE`, then one shipped beside the app, then the usual install places (a Finder-launched app has a short PATH).
    public static func nodeCandidates(environment: [String: String], bundledDir: URL?) -> [URL] {
        var out: [URL] = []
        if let n = environment["CRANE_NODE"], !n.isEmpty { out.append(URL(fileURLWithPath: n)) }
        if let b = bundledDir { out.append(b.appendingPathComponent("node")) }
        let path = (environment["PATH"] ?? "").split(separator: ":").map(String.init)
        for dir in path + ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
            let u = URL(fileURLWithPath: dir).appendingPathComponent("node")
            if !out.contains(u) { out.append(u) }
        }
        return out
    }

    /// The Core arguments the Tauri shell uses: `serve --desktop [--lan] --port 7788`.
    public static func serveArguments(nodeArgs: [String], entry: URL, lan: Bool, port: Int = 7788) -> [String] {
        nodeArgs + [entry.path, "serve", "--desktop"] + (lan ? ["--lan"] : []) + ["--port", String(port)]
    }
}
