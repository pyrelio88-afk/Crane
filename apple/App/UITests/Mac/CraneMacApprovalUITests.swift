import XCTest

/// Approvals (允许 / 拒绝) and 排队 / 插话 while a turn waits. The local fake model answers `E2E-TOOL-ASK` with a bash
/// call whose `$HOME` expansion Core always asks about.
final class CraneMacApprovalUITests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    func testAllowWithQueuedMessageThenDeny() throws {
        let f = try UITestFixture.load()
        let app = XCUIApplication()
        f.configure(app)
        app.launch()
        XCTAssertTrue(app.descendants(matching: .any)["thread-\(f.sessions[0].title)"].waitOrDump(app))
        app.buttons["new-session"].click()
        let composer = app.textViews["composer"]
        XCTAssertTrue(composer.waitOrDump(app, timeout: 10))
        XCTAssertTrue(waitValue(app.staticTexts["conversation-title"], contains: "新会话"), "the new session is open")

        composer.click()
        composer.typeText("E2E-TOOL-ASK 审批测试")
        app.buttons["send"].click()
        let summary = app.staticTexts["approval-summary"]
        XCTAssertTrue(summary.waitOrDump(app), "approval bar shows")
        XCTAssertTrue(waitValue(summary, contains: "bash"))

        // while the turn waits: queue one message and steer another
        composer.click()
        composer.typeText("排队消息测试")
        app.buttons["send"].click()
        XCTAssertTrue(waitValue(app.staticTexts["conversation-status"], contains: "已排队"), "queued")
        composer.click()
        composer.typeText("插话消息测试")
        app.buttons["steer"].click()
        XCTAssertTrue(waitValue(app.staticTexts["conversation-status"], contains: "已插话"), "steered")

        app.buttons["approval-allow"].click()
        XCTAssertTrue(app.textViews.containingText("工具已执行").waitOrDump(app, timeout: 60), "turn continues after 允许")
        XCTAssertTrue(app.textViews.containingText("收到「排队消息测试」").waitOrDump(app, timeout: 60), "queued message ran after the turn")
        XCTAssertTrue(waitGone(summary), "approval bar hides")

        // deny
        XCTAssertTrue(waitValue(app.buttons["send"], titleContains: "发送", timeout: 60))
        composer.click()
        composer.typeText("E2E-TOOL-ASK 拒绝测试")
        app.buttons["send"].click()
        XCTAssertTrue(summary.waitOrDump(app))
        app.buttons["approval-deny"].click()
        XCTAssertTrue(waitGone(summary), "approval bar hides after 拒绝")
        XCTAssertTrue(waitValue(app.buttons["send"], titleContains: "发送", timeout: 60), "turn ends")
    }

    private func waitValue(_ e: XCUIElement, contains s: String, timeout: TimeInterval = 30) -> Bool {
        let p = NSPredicate(format: "value CONTAINS %@", s)
        return XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: p, object: e)], timeout: timeout) == .completed
    }

    private func waitValue(_ e: XCUIElement, titleContains s: String, timeout: TimeInterval = 30) -> Bool {
        let p = NSPredicate(format: "title CONTAINS %@", s)
        return XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: p, object: e)], timeout: timeout) == .completed
    }

    private func waitGone(_ e: XCUIElement, timeout: TimeInterval = 30) -> Bool {
        let p = NSPredicate(format: "exists == false")
        return XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: p, object: e)], timeout: timeout) == .completed
    }
}
