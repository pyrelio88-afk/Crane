import XCTest

/// iOS 配对 with a one-time code from Core, then the Bot list: a Bot with a dedicated proxy stays blocked on the phone.
final class CraneMobilePairingUITests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    func testPairWithCodeThenProxiedBotIsBlocked() throws {
        let f = try UITestFixture.load()
        let code = try f.api("POST", "/api/devices/pair", [:])["code"] as? String
        let stamp = Int(Date().timeIntervalSince1970) % 100000
        let proxied = "手机代理Bot-\(stamp)"
        try f.api("POST", "/api/bots", ["name": proxied, "transport": "webview", "url": "https://example.com/",
                                         "proxyUrl": "http://placeholder-user:placeholder-pass@127.0.0.1:9"])

        let app = XCUIApplication()
        app.launchEnvironment["CRANE_SKIP_ONBOARDING"] = "1"   // no endpoint: the app starts at pairing
        app.launch()
        let link = app.textFields["pair-link"]
        if link.waitForExistence(timeout: 20) {
            link.tap()
            link.typeText(f.base)
            XCTAssertEqual(link.label, "配对链接或电脑地址")
            let codeField = app.textFields["pair-code"]
            codeField.tap()
            codeField.typeText(try XCTUnwrap(code))
            XCTAssertEqual(codeField.label, "配对码")
            app.buttons["pair-submit"].tap()
        }   // else: this simulator was paired by an earlier run and reconnects with its keychain token
        XCTAssertTrue(app.cells["thread-\(f.sessions[0].title)"].waitOrDump(app, timeout: 40), "paired and connected")

        app.buttons["open-bots"].tap()
        let row = app.cells["bot-\(proxied)"]
        XCTAssertTrue(row.waitOrDump(app, timeout: 20))
        XCTAssertTrue(row.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "专用代理")).firstMatch.exists,
                      "the row says why it is blocked")
        row.tap()
        XCTAssertTrue(app.alerts.firstMatch.waitOrDump(app, timeout: 10), "opening it is refused")
        XCTAssertFalse(app.webViews["bot-web"].exists, "no page is loaded")
    }
}
