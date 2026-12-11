import XCTest
@testable import CraneKit

final class PairingTests: XCTestCase {
    func testSHA256Vectors() {
        let hex = { (s: String) in SHA256.hash(Array(s.utf8)).map { String(format: "%02x", $0) }.joined() }
        XCTAssertEqual(hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        XCTAssertEqual(hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
        XCTAssertEqual(hex(String(repeating: "a", count: 1000)).prefix(16), "41edece42d63e8d9")
    }

    /// Same values as `pairCheckCode` in src/auth.ts (computed with Node).
    func testCheckCodeMatchesCore() {
        XCTAssertEqual(Pairing.checkCode("abcde-fghjk"), "4EAA-3CBB")
        XCTAssertEqual(Pairing.checkCode("ABCDE-FGHJK", tlsFingerprint256: "aa:bb:cc"), "B47D-6339")
    }

    func testPairLinkParsing() {
        let l = PairLink.parse("http://192.168.1.5:7788/#pair=ABCDE-FGHJK")
        XCTAssertEqual(l?.baseURL.absoluteString, "http://192.168.1.5:7788/")
        XCTAssertEqual(l?.code, "ABCDE-FGHJK")
        XCTAssertEqual(PairLink.parse("https://crane.local:7788/?pair=X1")?.code, "X1")
        XCTAssertEqual(PairLink.parse(" http://[::1]:7788/#a=1&pair=Q%2DW ")?.code, "Q-W")
        XCTAssertNil(PairLink.parse("http://u:p@h:1/#pair=x"))
        XCTAssertNil(PairLink.parse("ftp://h/#pair=x"))
        XCTAssertNil(PairLink.parse("http://h:1/"))
        XCTAssertEqual(PairLink(baseURL: URL(string: "http://h:1")!, code: "AB CD").absoluteString, "http://h:1/#pair=AB%20CD")
        // the native-client URI printed by `crane serve --api-only` (src/cli.ts)
        let n = PairLink.parse("crane://pair?server=https%3A%2F%2F192.168.1.5%3A7788&code=ABCDE-FGHJK&cert256=AA%3ABB")
        XCTAssertEqual(n?.baseURL.absoluteString, "https://192.168.1.5:7788/")
        XCTAssertEqual(n?.code, "ABCDE-FGHJK")
        XCTAssertEqual(n?.cert256, "AA:BB")
        XCTAssertEqual(PairLink.parse(n!.nativeURI), n)
        XCTAssertNil(PairLink.parse("crane://pair?server=http%3A%2F%2Fh%3A1"))
    }

    func testMemoryTokenStoreKeysByOrigin() {
        let s = MemoryTokenStore()
        s.setToken("t1", for: URL(string: "http://h:1/api/x")!)
        XCTAssertEqual(s.token(for: URL(string: "http://h:1/")!), "t1")
        XCTAssertNil(s.token(for: URL(string: "http://h:2/")!))
    }
}

final class DesktopHostTests: XCTestCase {
    func testCraneHome() {
        XCTAssertEqual(DesktopHost.craneHome(environment: ["CRANE_HOME": "/x/h", "HOME": "/u"]).path, "/x/h")
        XCTAssertEqual(DesktopHost.craneHome(environment: ["CRANE_HOME": "", "HOME": "/u"]).path, "/u/.crane")
        XCTAssertEqual(DesktopHost.statePath(home: URL(fileURLWithPath: "/u/.crane")).path, "/u/.crane/state/desktop.json")
    }

    func testNoProxyMergeOnlyWhenAProxyIsSet() {
        XCTAssertEqual(DesktopHost.loopbackNoProxy(environment: ["PATH": "/bin"]), [:])
        XCTAssertEqual(DesktopHost.loopbackNoProxy(environment: ["HTTPS_PROXY": "http://p:1", "NO_PROXY": "corp, LOCALHOST"]),
                       ["NO_PROXY": "corp,LOCALHOST,127.0.0.1,::1"])
        XCTAssertEqual(DesktopHost.loopbackNoProxy(environment: ["http_proxy": "x", "no_proxy": ""]),
                       ["NO_PROXY": "localhost,127.0.0.1,::1", "no_proxy": "localhost,127.0.0.1,::1"])
        XCTAssertEqual(DesktopHost.loopbackNoProxy(environment: ["HTTP_PROXY": ""]), [:])
    }

    func testRedaction() {
        let line = "token crd_abcDEF123 key sk-proj-AAAAAAAAAAAAAAAA auth: Bearer xyz.abc proxy http://user:pa55@p:8080 OPENAI_API_KEY=supersecret"
        let r = DesktopHost.redact(line)
        for secret in ["crd_abcDEF123", "sk-proj-AAAA", "xyz.abc", "pa55", "supersecret"] { XCTAssertFalse(r.contains(secret), r) }
        XCTAssertTrue(r.contains("http://***@p:8080"), r)
    }

    func testEntryPointAndArguments() {
        let root = URL(fileURLWithPath: "/r")
        let bundled = DesktopHost.entryPoint(root: root, fileExists: { $0 == "/r/core-dist/cli.mjs" })
        XCTAssertEqual(bundled?.entry.path, "/r/core-dist/cli.mjs")
        XCTAssertEqual(bundled?.nodeArgs, ["--no-warnings"])
        let source = DesktopHost.entryPoint(root: root, fileExists: { $0 == "/r/src/cli.ts" })
        XCTAssertEqual(source?.nodeArgs, ["--experimental-strip-types", "--no-warnings"])
        XCTAssertNil(DesktopHost.entryPoint(root: root, fileExists: { _ in false }))
        XCTAssertEqual(DesktopHost.serveArguments(nodeArgs: ["--no-warnings"], entry: URL(fileURLWithPath: "/r/c.mjs"), lan: true),
                       ["--no-warnings", "/r/c.mjs", "serve", "--desktop", "--lan", "--port", "7788"])
        let nodes = DesktopHost.nodeCandidates(environment: ["CRANE_NODE": "/n/node", "PATH": "/a:/usr/local/bin"], bundledDir: nil)
        XCTAssertEqual(nodes.first?.path, "/n/node")
        XCTAssertEqual(nodes.filter { $0.path == "/usr/local/bin/node" }.count, 1)
        XCTAssertEqual(DesktopHost.randomSecret().count, 64)
    }

    func testDesktopStateFile() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let f = dir.appendingPathComponent("desktop.json")
        try Data(#"{"pid":123,"port":7790,"startedAt":1}"#.utf8).write(to: f)
        XCTAssertEqual(DesktopState.read(f), DesktopState(pid: 123, port: 7790, startedAt: 1))
        try Data("garbage".utf8).write(to: f)
        XCTAssertNil(DesktopState.read(f))
    }
}

final class FirstRunAndPoolTests: XCTestCase {
    func testFirstRunStepsFollowCoreData() {
        let none = FirstRun.steps(providers: 0, bots: 0, threads: [])
        XCTAssertEqual(none.map(\.done), [false, false, false])
        let fresh = ThreadRow(kind: "dm", key: "coder/s1", id: "s1", role: "coder", updated: 1, answered: true)
        XCTAssertEqual(FirstRun.steps(providers: 1, bots: 0, threads: [fresh]).map(\.done), [true, true, false],
                       "a new empty session is answered but has no finished turn yet")
        var replied = fresh; replied.turnStatus = "done"
        XCTAssertEqual(FirstRun.steps(providers: 1, bots: 0, threads: [replied]).map(\.done), [true, true, true])
        let room = ThreadRow(kind: "room", key: "room/r1", id: "r1", updated: 1, answered: true)
        XCTAssertTrue(FirstRun.steps(providers: 0, bots: 1, threads: [room])[2].done)
        XCTAssertEqual(none.map(\.title), ["接入账号或 Key", "建一个 Bot 或会话", "发出第一条消息"])
    }

    func testPurposeIsChosenOnceAndNeverPatched() async {
        XCTAssertEqual(PoolPurpose.of(nil), .code)
        XCTAssertEqual(PoolPurpose.of("bot"), .bot)
        XCTAssertEqual(PoolPurpose.bot.lockedTag, "Bot 专用")
        let body = NewChannel(purpose: .bot, name: " 渠道 ", key: "", baseUrl: "http://m/v1", defaultModel: "m").body
        XCTAssertEqual(body, ["purpose": "bot", "name": "渠道", "baseUrl": "http://m/v1",
                              "defaultModel": "m", "models": ["m"]])
        XCTAssertEqual(NewChannel(preset: "deepseek", purpose: .code).body, ["preset": "deepseek", "purpose": "code"])
        let c = CoreClient(endpoint: CoreEndpoint(baseURL: URL(string: "http://127.0.0.1:9/")!, token: "t"))
        do {
            _ = try await c.patchChannel(id: "p1", ["purpose": "code"])
            XCTFail("a purpose patch must be refused")
        } catch {
            XCTAssertEqual(error as? PoolPatchError, .purposeLocked)
        }
    }

    func testDecodesCoreShapes() throws {
        let threads = try JSONDecoder().decode([ThreadRow].self, from: Data(#"""
        [{"kind":"dm","key":"coder/s1","role":"coder","id":"s1","title":"修 bug","updated":5,"running":true,"turnStatus":"done","pendingApprovals":1,"activity":{"x":1}},
         {"kind":"room","key":"room/r1","id":"r1","title":"","members":["a","b"],"updated":4,"running":false,"pendingApprovals":0,"last":{"from":"a","text":"hi"}}]
        """#.utf8))
        XCTAssertEqual(threads[0].sessionPath, "/api/roles/coder/sessions/s1")
        XCTAssertEqual(threads[0].displayTitle, "修 bug")
        XCTAssertEqual(threads[1].displayTitle, "未命名群聊")
        XCTAssertNil(threads[1].sessionPath)
        let untitled = try JSONDecoder().decode(ThreadRow.self, from: Data(#"""
        {"kind":"dm","key":"coder/1796961126177-d662a8ee","role":"coder","id":"1796961126177-d662a8ee","title":"1796961126177-d662a8ee","updated":1}
        """#.utf8))
        XCTAssertEqual(untitled.displayTitle, "新会话")
        let pool = try JSONDecoder().decode(PoolSnapshot.self, from: Data(#"""
        {"providers":[{"id":"p1","name":"假模型","protocol":"openai","baseUrl":"http://m/v1","enabled":true,"mode":"rotate","models":["m"],"added":1,"purpose":"code",
          "keys":[{"id":"k1","name":"默认","fp":"ab","hint":"0000","enabled":true,"added":1,"credential":"present","live":{"state":"rest","reason":"quota","cooldownMs":1000},"usage":null}]}],
         "presets":[{"id":"custom","label":"自定义","protocol":"openai","keyOptional":false}],"lockedCredentialStores":[]}
        """#.utf8))
        XCTAssertEqual(pool.providers(for: .code).count, 1)
        XCTAssertEqual(pool.providers(for: .bot).count, 0)
        XCTAssertEqual(pool.providers[0].keys[0].statusText, "冷却中")
        let s = try JSONDecoder().decode(SettingsSnapshot.self, from: Data(#"{"revision":2,"updated":9,"values":{"theme":"dark","language":"zh-CN","font":"system","fontSize":15,"serverName":"我的 Crane"}}"#.utf8))
        XCTAssertEqual(SettingsSnapshot.patch(revision: s.revision, ["theme": "light"]), ["revision": 2, "values": ["theme": "light"]])
    }
}
