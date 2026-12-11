import XCTest

/// 代码工作区: a session bound to a local Git repo (CI prepares one with an uncommitted change) shows its changed
/// file and diff; stage all + commit leaves it clean.
final class CraneMacCodeUITests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    func testStatusDiffStageCommit() throws {
        let f = try UITestFixture.load()
        guard let repo = ProcessInfo.processInfo.environment["CRANE_REPO"] else { throw XCTSkip("CRANE_REPO not set") }
        let role = f.sessions[0].role
        let created = try f.api("POST", "/api/roles/\(role)/sessions", ["greet": false])
        let sid = try XCTUnwrap(created["id"] as? String)
        let title = "代码工作区-\(Int(Date().timeIntervalSince1970) % 100000)"
        try f.api("PATCH", "/api/roles/\(role)/sessions/\(sid)", ["title": title])
        try f.api("POST", "/api/worktrees/create", ["mode": "local", "threadKey": "\(role)/\(sid)", "repoPath": repo])

        let app = XCUIApplication()
        f.configure(app)
        app.launch()
        let row = app.staticTexts["thread-\(title)"]
        XCTAssertTrue(row.waitOrDump(app))
        row.click()
        XCTAssertTrue(waitValue(app.staticTexts["conversation-title"], contains: title))
        app.typeKey("k", modifierFlags: [.command, .shift])
        XCTAssertTrue(waitValue(app.staticTexts["code-files"], contains: "hello.txt"), "changed file listed")
        XCTAssertTrue(waitValue(app.textViews["code-diff"], contains: "+第二行"), "diff shown")
        app.buttons["code-stage-all"].click()
        XCTAssertTrue(waitValue(app.textViews["code-diff"], contains: "# 已暂存"), "staged")
        let msg = app.textFields["code-commit-message"]
        msg.click()
        msg.typeText("原生界面测试提交")
        app.buttons["code-commit"].click()
        XCTAssertTrue(waitValue(app.staticTexts["code-branch"], contains: "没有改动"), "clean after commit")
    }

    private func waitValue(_ e: XCUIElement, contains s: String, timeout: TimeInterval = 30) -> Bool {
        let p = NSPredicate(format: "value CONTAINS %@", s)
        return XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: p, object: e)], timeout: timeout) == .completed
    }
}
