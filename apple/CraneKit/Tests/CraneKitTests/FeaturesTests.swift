import XCTest
@testable import CraneKit

final class FeaturesTests: XCTestCase {
    func testImportPreviewKeepsSourceProblemsAndExcludesUnavailableIDs() throws {
        let body = """
        {"candidates":[{"source":"codex","id":"a","name":"A","importable":true},
                       {"source":"codex","id":"b","name":"B","importable":true,"duplicate":true},
                       {"source":"codex","id":"c","name":"C","importable":false}],
         "problems":[{"source":"cc-switch","message":"busy"}]}
        """
        let scan = try JSONDecoder().decode(LocalImportPreview.self, from: Data(body.utf8))
        XCTAssertEqual(scan.importableIDs, ["a"])
        XCTAssertEqual(scan.problems?.first?.message, "busy")
        let empty = try JSONDecoder().decode(LocalImportPreview.self, from: Data(#"{"candidates":[]}"#.utf8))
        XCTAssertTrue(empty.importableIDs.isEmpty)
        XCTAssertNil(empty.problems)
    }

    private func row(_ id: String, pinned: Bool? = nil, settled: Bool? = nil, title: String? = nil, last: String? = nil) -> ThreadRow {
        ThreadRow(kind: "dm", key: "coder/\(id)", id: id, role: "coder", title: title ?? id, updated: 0,
                  pinned: pinned, settled: settled, last: last.map { ThreadRow.Last(from: "coder", text: $0) })
    }

    func testSidebarPinnedFirstHandledLastKeepsOrder() {
        let rows = [row("a"), row("b", settled: true), row("c", pinned: true), row("d"), row("e", pinned: true)]
        XCTAssertEqual(SidebarFilter.arrange(rows).map(\.id), ["c", "e", "a", "d", "b"])
    }

    func testSidebarSearchMatchesTitleAndLastLine() {
        let rows = [row("a", title: "部署脚本"), row("b", title: "别的", last: "修好了部署"), row("c", title: "无关")]
        XCTAssertEqual(SidebarFilter.arrange(rows, query: "部署").map(\.id), ["a", "b"])
        XCTAssertEqual(SidebarFilter.arrange(rows, query: "  ").count, 3)
    }

    func testApprovalSummaryAndOwnership() throws {
        let json = #"[{"id":"r1","requestId":"r1","roleId":"coder","sessionId":"s 1","call":{"name":"bash","args":{"command":"ls -la"}}}]"#
        let a = try JSONDecoder().decode([PendingApproval].self, from: Data(json.utf8))[0]
        XCTAssertEqual(a.summary, "bash：ls -la")
        XCTAssertTrue(a.belongs(to: "/api/roles/coder/sessions/s%201"))
        XCTAssertFalse(a.belongs(to: "/api/roles/coder/sessions/s2"))
    }

    func testWebSessionValidation() throws {
        let ok = BotWebSession(url: "https://chat.example.com/", partition: "persist:crane-bot-b1", network: "direct", proxyPath: nil, accountId: nil)
        XCTAssertNoThrow(try ok.validated(botId: "b1"))
        var bad = ok; bad.url = "https://u:p@chat.example.com/"
        XCTAssertThrowsError(try bad.validated(botId: "b1"))
        bad = ok; bad.network = "proxy"   // proxy without a path
        XCTAssertThrowsError(try bad.validated(botId: "b1"))
        bad = ok; bad.partition = "persist:crane-bot-other"
        XCTAssertThrowsError(try bad.validated(botId: "b1"))
        var proxied = ok; proxied.network = "proxy"; proxied.proxyPath = "/api/bots/b1/desktop-proxy"
        XCTAssertNoThrow(try proxied.validated(botId: "b1"))
        proxied.proxyPath = "/api/bots/../x/desktop-proxy"
        XCTAssertThrowsError(try proxied.validated(botId: "b1"))
        let account = BotWebSession(url: "https://chat.example.com/", partition: "persist:crane-bot-account-acc_1", network: "system",
                                    proxyPath: nil, accountId: "acc_1")
        XCTAssertNoThrow(try account.validated(botId: "b1"))
        var wrong = account; wrong.partition = "persist:crane-bot-account-acc_2"
        XCTAssertThrowsError(try wrong.validated(botId: "b1"))
    }

    func testDesktopProxyDecodesAndNeverPrintsPassword() throws {
        let p = try JSONDecoder().decode(DesktopWebProxyAnswer.self, from: Data(#"{"proxy":{"scheme":"socks5","host":"10.0.0.2","port":1080,"username":"u","password":"placeholder-secret"}}"#.utf8)).proxy
        XCTAssertEqual(p.scheme, .socks5)
        XCTAssertTrue(p.hasAuth)
        XCTAssertFalse("\(p)".contains("placeholder-secret"))
    }

    func testPhoneBlocksBotsWithDedicatedProxy() {
        let proxied = BotRow(id: "b", name: "x", transport: "webview", url: "https://a", hasProxy: true, webProxyProtected: true, webNetworkMode: "proxy")
        let plain = BotRow(id: "c", name: "y", transport: "webview", url: "https://a", hasProxy: false, webProxyProtected: false, webNetworkMode: "system")
        XCTAssertEqual(BotWebGate.check(proxied, platformIsPhone: false), .open)
        if case .open = BotWebGate.check(proxied, platformIsPhone: true) { XCTFail("phone must block a dedicated-proxy Bot") }
        XCTAssertEqual(BotWebGate.check(plain, platformIsPhone: true), .open)
    }
}
