#if os(macOS) || os(Linux)
import Foundation
#if canImport(Glibc)
import Glibc
#elseif canImport(Darwin)
import Darwin
#endif

public enum CoreProcessError: Error, LocalizedError, Equatable {
    case alreadyRunning
    case missingEntry(String)
    case missingNode
    case exitedDuringStartup(Int32)
    case timedOut
    case badToken

    public var errorDescription: String? {
        switch self {
        case .alreadyRunning: return "这个 Crane 目录已有一个桌面 Core 在运行，请先关闭它再打开本 App。"
        case .missingEntry(let p): return "找不到 Crane Core 入口：\(p)"
        case .missingNode: return "找不到 Node.js 运行时（可用环境变量 CRANE_NODE 指定）。"
        case .exitedDuringStartup(let c): return "Crane Core 启动时退出（\(c)），详见 ~/.crane/state/desktop-app.log"
        case .timedOut: return "等待 Crane Core 启动超时，详见 ~/.crane/state/desktop-app.log"
        case .badToken: return "Crane Core 返回的桌面令牌无效"
        }
    }
}

/// Everything needed to start Core; built by `CoreLaunch.resolve` or by hand in tests.
public struct CoreLaunch: Sendable {
    public var home: URL
    public var node: URL
    public var entry: URL
    public var nodeArgs: [String]
    public var workingDirectory: URL
    public var lan: Bool
    public var port: Int
    public var environment: [String: String]

    public init(home: URL, node: URL, entry: URL, nodeArgs: [String], workingDirectory: URL, lan: Bool = false,
                port: Int = 7788, environment: [String: String] = ProcessInfo.processInfo.environment) {
        self.home = home; self.node = node; self.entry = entry; self.nodeArgs = nodeArgs
        self.workingDirectory = workingDirectory; self.lan = lan; self.port = port; self.environment = environment
    }

    /// Core root: `CRANE_CORE_ROOT`, else `<resources>/core` (bundled `core-dist/cli.mjs`).
    public static func resolve(environment: [String: String] = ProcessInfo.processInfo.environment,
                               resourceDir: URL? = Bundle.main.resourceURL,
                               executableDir: URL? = Bundle.main.executableURL?.deletingLastPathComponent(),
                               lan: Bool = false) throws -> CoreLaunch {
        var roots: [URL] = []
        if let r = environment["CRANE_CORE_ROOT"], !r.isEmpty { roots.append(URL(fileURLWithPath: r, isDirectory: true)) }
        if let res = resourceDir { roots.append(res.appendingPathComponent("core", isDirectory: true)) }
        guard let (root, found) = roots.lazy.compactMap({ r in DesktopHost.entryPoint(root: r).map { (r, $0) } }).first else {
            throw CoreProcessError.missingEntry(roots.first?.path ?? "core-dist/cli.mjs")
        }
        let fm = FileManager.default
        guard let node = DesktopHost.nodeCandidates(environment: environment, bundledDir: executableDir)
            .first(where: { fm.isExecutableFile(atPath: $0.path) }) else { throw CoreProcessError.missingNode }
        return CoreLaunch(home: DesktopHost.craneHome(environment: environment), node: node, entry: found.entry,
                          nodeArgs: found.nodeArgs, workingDirectory: root, lan: lan, environment: environment)
    }
}

/// Starts and owns Core the way the Tauri shell does (`desktop/tauri/src-tauri/src/core.rs`):
/// one-time secret → poll desktop.json + /api/ping → POST /api/desktop/bootstrap → desktop token (memory only).
public final class CoreProcess: @unchecked Sendable {
    public let launch: CoreLaunch
    private var process: Process?
    private var logHandle: FileHandle?
    private let logQueue = DispatchQueue(label: "ai.crane.core-log")
    public private(set) var endpoint: CoreEndpoint?

    public init(launch: CoreLaunch) { self.launch = launch }

    public var pid: Int32? { process?.processIdentifier }
    public var isRunning: Bool { process?.isRunning == true }

    static func pidAlive(_ pid: Int) -> Bool {
        guard pid > 0, pid <= Int(Int32.max) else { return false }
        return kill(pid_t(pid), 0) == 0 || errno == EPERM
    }

    public func start(timeout: TimeInterval = 60) async throws -> CoreEndpoint {
        let fm = FileManager.default
        let stateDir = launch.home.appendingPathComponent("state", isDirectory: true)
        try fm.createDirectory(at: stateDir, withIntermediateDirectories: true)
        let stateFile = DesktopHost.statePath(home: launch.home)
        if let s = DesktopState.read(stateFile), s.pid != Int(getpid()), Self.pidAlive(s.pid) {
            throw CoreProcessError.alreadyRunning
        }
        try? fm.removeItem(at: stateFile)

        let secret = DesktopHost.randomSecret()
        var env = launch.environment
        env["CRANE_HOME"] = launch.home.path
        env["CRANE_DESKTOP_SECRET"] = secret
        env["ELECTRON_RUN_AS_NODE"] = nil
        for (k, v) in DesktopHost.loopbackNoProxy(environment: launch.environment) { env[k] = v }

        let p = Process()
        p.executableURL = launch.node
        p.arguments = DesktopHost.serveArguments(nodeArgs: launch.nodeArgs, entry: launch.entry, lan: launch.lan, port: launch.port)
        p.currentDirectoryURL = launch.workingDirectory
        p.environment = env
        p.standardInput = FileHandle.nullDevice
        let out = Pipe(), err = Pipe()
        p.standardOutput = out
        p.standardError = err
        openLog()
        pipe(out, prefix: "core: ")
        pipe(err, prefix: "core!: ")
        try p.run()
        process = p
        let childPid = Int(p.processIdentifier)

        let deadline = Date().addingTimeInterval(timeout)
        var port = 0
        while true {
            if Date() > deadline { stop(); throw CoreProcessError.timedOut }
            if !p.isRunning { throw CoreProcessError.exitedDuringStartup(p.terminationStatus) }
            if let s = DesktopState.read(stateFile), s.pid == childPid, s.hasValidPort, await Self.ping(port: s.port) {
                port = s.port
                break
            }
            try await Task.sleep(nanoseconds: 150_000_000)
        }
        let base = URL(string: "http://127.0.0.1:\(port)/")!
        let client = CoreClient(endpoint: CoreEndpoint(baseURL: base, token: nil))
        let boot = try await client.json("POST", "/api/desktop/bootstrap", body: ["secret": .string(secret)])
        guard let token = boot["token"]?.stringValue, token.hasPrefix("crd_") else { stop(); throw CoreProcessError.badToken }
        let ep = CoreEndpoint(baseURL: base, token: token)
        endpoint = ep
        log("ready on http://127.0.0.1:\(port)/ (lan=\(launch.lan), shell=native)")
        return ep
    }

    static func ping(port: Int) async -> Bool {
        let c = CoreClient(endpoint: CoreEndpoint(baseURL: URL(string: "http://127.0.0.1:\(port)/")!, token: nil))
        return (try? await c.send("GET", "/api/ping")) != nil
    }

    /// Graceful `POST /api/shutdown`, then terminate after 5 s; never leaves a Core child behind.
    public func stop(grace: TimeInterval = 5) {
        guard let p = process else { return }
        process = nil
        if p.isRunning, let ep = endpoint {
            let sem = DispatchSemaphore(value: 0)
            let client = CoreClient(endpoint: ep)
            Task.detached {
                _ = try? await client.send("POST", "/api/shutdown", body: [:])
                sem.signal()
            }
            _ = sem.wait(timeout: .now() + 2)
        }
        endpoint = nil
        let deadline = Date().addingTimeInterval(grace)
        while p.isRunning && Date() < deadline { usleep(100_000) }
        if p.isRunning {
            p.terminate()
            let hard = Date().addingTimeInterval(2)
            while p.isRunning && Date() < hard { usleep(50_000) }
            if p.isRunning { kill(p.processIdentifier, SIGKILL) }
            log("core killed after shutdown timeout")
        }
        logQueue.sync { try? logHandle?.close(); logHandle = nil }
    }

    // MARK: log (redacted, one line each, ≤ 2000 chars)

    private func openLog() {
        let url = DesktopHost.logPath(home: launch.home)
        if !FileManager.default.fileExists(atPath: url.path) { _ = FileManager.default.createFile(atPath: url.path, contents: nil) }
        logHandle = try? FileHandle(forWritingTo: url)
        _ = try? logHandle?.seekToEnd()
    }

    private func log(_ line: String) {
        let safe = String(DesktopHost.redact(line).replacingOccurrences(of: "\r", with: " ").replacingOccurrences(of: "\n", with: " ").prefix(2000))
        let stamp = Int(Date().timeIntervalSince1970)
        logQueue.async { [weak self] in
            self?.logHandle?.write(Data("\(stamp) \(safe)\n".utf8))
        }
    }

    /// Collects a pipe's bytes into lines; only its own readability handler touches it (one at a time).
    private final class LineBuffer: @unchecked Sendable {
        var pending = Data()
        func lines(adding chunk: Data) -> [String] {
            pending.append(chunk)
            var out: [String] = []
            while let nl = pending.firstIndex(of: 0x0A) {
                out.append(String(decoding: pending[pending.startIndex..<nl], as: UTF8.self))
                pending.removeSubrange(pending.startIndex...nl)
            }
            return out
        }
    }

    private func pipe(_ pipe: Pipe, prefix: String) {
        let buffer = LineBuffer()
        pipe.fileHandleForReading.readabilityHandler = { [weak self] h in
            let chunk = h.availableData
            if chunk.isEmpty { h.readabilityHandler = nil; return }
            for line in buffer.lines(adding: chunk) where !line.trimmingCharacters(in: .whitespaces).isEmpty {
                self?.log(prefix + line)
            }
        }
    }

    deinit { stop(grace: 1) }
}
#endif
