#if os(macOS) || os(Linux)
import XCTest
@testable import CraneKit

/// Against a real Core: CraneKit starts it with the desktop handshake, then drives pool, sessions, streaming,
/// settings and pairing over HTTP/SSE. A local fake model (e2e/fake-model.mjs) answers; no network, synthetic key only.
/// Needs CRANE_CORE_ROOT (the repository) and Node; CI sets both. Skipped elsewhere.
final class CoreIntegrationTests: XCTestCase {
    static let syntheticKey = "sk-e2e-synthetic-placeholder-0000"
    var core: CoreProcess?
    var fakeModel: Process?
    var home: URL?

    override func tearDown() {
        core?.stop()
        fakeModel?.terminate()
        if let home { try? FileManager.default.removeItem(at: home) }
        super.tearDown()
    }

    private func startFakeModel(root: URL, node: URL) throws -> String {
        let p = Process()
        p.executableURL = node
        let module = root.appendingPathComponent("e2e/fake-model.mjs").path
        p.arguments = ["--input-type=module", "-e",
                       "const m = await import(\(String(reflecting: "file://" + module))); const f = await m.startFakeModel(); console.log('URL ' + f.url); setInterval(() => {}, 1 << 30);"]
        let out = Pipe()
        p.standardOutput = out
        try p.run()
        fakeModel = p
        var buf = Data()
        let deadline = Date().addingTimeInterval(20)
        while Date() < deadline {
            buf.append(out.fileHandleForReading.availableData)
            if let s = String(data: buf, encoding: .utf8), let r = s.range(of: "URL ") {
                return String(s[r.upperBound...].prefix { !$0.isNewline })
            }
        }
        throw XCTSkip("fake model did not start")
    }

    func testDesktopHandshakeAndMainPaths() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let rootPath = env["CRANE_CORE_ROOT"], !rootPath.isEmpty else { throw XCTSkip("CRANE_CORE_ROOT not set") }
        let root = URL(fileURLWithPath: rootPath)
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("crane-kit-\(UUID().uuidString)")
        self.home = home
        let userHome = home.appendingPathComponent("user-home")
        try FileManager.default.createDirectory(at: userHome, withIntermediateDirectories: true)
        var coreEnv = env
        coreEnv["CRANE_HOME"] = home.path
        coreEnv["CRANE_USER_HOME"] = userHome.path
        coreEnv["HOME"] = userHome.path
        var launch = try CoreLaunch.resolve(environment: coreEnv, resourceDir: nil, executableDir: nil)
        launch.port = 0
        let modelURL = try startFakeModel(root: root, node: launch.node)

        // 1. desktop handshake
        let t0 = Date()
        let proc = CoreProcess(launch: launch)
        core = proc
        let ep = try await proc.start()
        let startMs = Int(Date().timeIntervalSince(t0) * 1000)
        print("CRANE-METRIC core_handshake_ms=\(startMs) entry=\(launch.entry.lastPathComponent)")
        XCTAssertTrue(ep.token?.hasPrefix("crd_") == true)
        XCTAssertNotNil(DesktopState.read(DesktopHost.statePath(home: home)))
        let c = CoreClient(endpoint: ep)

        // a second desktop Core for the same home is refused
        do { _ = try await CoreProcess(launch: launch).start(timeout: 5); XCTFail("second Core must be refused") }
        catch { XCTAssertEqual(error as? CoreProcessError, .alreadyRunning) }

        // unauthenticated calls get Core's device challenge
        do { _ = try await CoreClient(endpoint: CoreEndpoint(baseURL: ep.baseURL, token: nil)).threads(); XCTFail() }
        catch { XCTAssertEqual((error as? ApiError)?.status, 401) }

        // 2. first run: nothing done yet
        var steps = try await FirstRun.load(c)
        XCTAssertEqual(steps.map(\.done), [false, false, false])

        // 3. pool: add a Code channel, purpose locked afterwards
        let added = try await c.addChannel(NewChannel(purpose: .code, name: "原生测试假模型", key: Self.syntheticKey,
                                                      baseUrl: modelURL, defaultModel: "e2e-model"))
        XCTAssertEqual(added.lockedPurpose, .code)
        do { try await c.send("PATCH", "/api/pool/\(added.id)", body: ["purpose": "bot"]); XCTFail("purpose must stay locked") }
        catch { XCTAssertEqual((error as? ApiError)?.status, 409); XCTAssertEqual((error as? ApiError)?.message, PoolPurpose.lockedMessage) }
        let pool = try await c.pool()
        XCTAssertEqual(pool.providers(for: .code).map(\.id), [added.id])
        XCTAssertEqual(pool.providers[0].keys.first?.credential, "present")

        // 4. a session and one streamed turn
        let roles = try await c.roles()
        let role = roles.first(where: { $0.id == "coder" }) ?? roles[0]
        let session = try await c.createSession(role: role.id)
        let path = "/api/roles/\(role.id)/sessions/\(session.id)"
        var timeline = Timeline()
        let tSend = Date()
        var firstDeltaMs: Int?
        for try await frame in c.sendMessage(sessionPath: path, text: "原生客户端你好") {
            guard let e = SessionEvent.from(frame: frame) else { continue }
            if e.type == "delta", firstDeltaMs == nil { firstDeltaMs = Int(Date().timeIntervalSince(tSend) * 1000) }
            timeline.apply(e)
        }
        print("CRANE-METRIC turn_first_delta_ms=\(firstDeltaMs ?? -1) turn_total_ms=\(Int(Date().timeIntervalSince(tSend) * 1000))")
        XCTAssertFalse(timeline.running)
        XCTAssertEqual(timeline.items.first?.text, "原生客户端你好")
        XCTAssertTrue(timeline.items.contains { $0.kind == .assistant && $0.text.contains("本地假模型") }, "\(timeline.items)")

        // the paged re-read rebuilds the same rows
        var reread = Timeline()
        let synced = try await c.syncTimeline(sessionPath: path, from: SessionCursor()) { evs, _, _ in reread.apply(evs) }
        XCTAssertFalse(synced.running)
        XCTAssertEqual(reread.items.map(\.text), timeline.items.map(\.text))

        steps = try await FirstRun.load(c)
        XCTAssertEqual(steps.map(\.done), [true, true, true])
        let threads = try await c.threads()
        XCTAssertTrue(threads.contains { $0.id == session.id && $0.turnStatus == "done" })

        // 5. settings with revision
        let s = try await c.settings()
        let saved = try await c.saveSettings(revision: s.revision, ["serverName": "原生测试"])
        XCTAssertEqual(saved.values.serverName, "原生测试")
        do { _ = try await c.saveSettings(revision: s.revision, ["serverName": "旧版本"]); XCTFail("stale revision must 409") }
        catch { XCTAssertEqual((error as? ApiError)?.status, 409) }

        // 6. pairing a phone: code → token, check code matches Core's
        let code = try await c.createPairingCode()
        let paired = try await Pairing.redeem(baseURL: ep.baseURL, code: code.code, deviceName: "CraneKit 测试手机")
        XCTAssertEqual(paired.check, Pairing.checkCode(code.code))
        let phone = CoreClient(endpoint: CoreEndpoint(baseURL: ep.baseURL, token: paired.token))
        let phoneThreads = try await phone.threads()
        XCTAssertEqual(phoneThreads.count, threads.count)
        do { _ = try await Pairing.redeem(baseURL: ep.baseURL, code: code.code, deviceName: "again"); XCTFail("a code is single use") }
        catch { XCTAssertEqual((error as? ApiError)?.status, 401) }

        // 7. event bus delivers thread updates (live byte streaming is Darwin-only; Linux FoundationNetworking buffers)
        #if canImport(Darwin)
        let got = Expectation()
        let bus = EventBus(client: c, onEvent: { e in if e.type == "thread_updated" { got.fulfill() } })
        bus.start()
        try await Task.sleep(nanoseconds: 500_000_000)
        try await c.renameSession(role: role.id, id: session.id, title: "改名")
        let delivered = await got.wait(seconds: 10)
        bus.stop()
        XCTAssertTrue(delivered, "thread_updated must arrive on /api/events")
        #endif

        // 8. graceful stop removes the state file
        proc.stop()
        core = nil
        try await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertNil(DesktopState.read(DesktopHost.statePath(home: home)), "Core removes desktop.json on close")
    }
}

/// A tiny async latch (XCTestExpectation's async wait is not on every toolchain this runs on).
final class Expectation: @unchecked Sendable {
    private let lock = NSLock()
    private var done = false
    func fulfill() { lock.lock(); done = true; lock.unlock() }
    var isDone: Bool { lock.lock(); defer { lock.unlock() }; return done }
    func wait(seconds: Double) async -> Bool {
        let end = Date().addingTimeInterval(seconds)
        while Date() < end { if isDone { return true }; try? await Task.sleep(nanoseconds: 50_000_000) }
        return isDone
    }
}
#endif
