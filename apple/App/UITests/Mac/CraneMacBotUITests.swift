import XCTest

/// Bot pages: a plain web Bot opens in its own WKWebView window; a Bot with a dedicated proxy never loads without
/// that proxy (this test's Core token is not the desktop device's, so Core refuses to hand the proxy out).
final class CraneMacBotUITests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    func testPlainBotOpensAndProxiedBotFailsClosed() throws {
        let f = try UITestFixture.load()
        let stamp = Int(Date().timeIntervalSince1970) % 100000
        let plain = "网页Bot-\(stamp)", proxied = "代理Bot-\(stamp)"
        try f.api("POST", "/api/bots", ["name": plain, "transport": "webview", "url": f.base + "/"])
        try f.api("POST", "/api/bots", ["name": proxied, "transport": "webview", "url": "https://example.com/",
                                         "proxyUrl": "http://placeholder-user:placeholder-pass@127.0.0.1:9"])

        let app = XCUIApplication()
        f.configure(app)
        app.launch()
        XCTAssertTrue(app.descendants(matching: .any)["thread-\(f.sessions[0].title)"].waitOrDump(app))
        app.typeKey("b", modifierFlags: [.command, .shift])
        let row = app.staticTexts["bot-\(plain)"]
        XCTAssertTrue(row.waitOrDump(app), "Bot list shows the web Bot")
        row.click()
        app.buttons["bot-open"].click()
        XCTAssertTrue(app.windows[plain].waitOrDump(app, timeout: 30), "the Bot's page opens in its own window")
        XCTAssertTrue(app.windows[plain].webViews.firstMatch.waitOrDump(app, timeout: 30))

        app.windows["Bot"].firstMatch.click()
        let prow = app.staticTexts["bot-\(proxied)"]
        XCTAssertTrue(prow.waitOrDump(app))
        prow.click()
        app.buttons["bot-open"].click()
        let status = app.staticTexts["bot-status"]
        let p = NSPredicate(format: "value CONTAINS %@", "专用代理")
        XCTAssertEqual(XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: p, object: status)], timeout: 30), .completed,
                       "a dedicated-proxy Bot does not open without its proxy")
        XCTAssertFalse(app.windows[proxied].exists, "no page window for the proxied Bot")
    }
}
