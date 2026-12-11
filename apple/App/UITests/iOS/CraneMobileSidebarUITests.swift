import XCTest

/// Sidebar on the phone: new session → back → pin / handled (swipe) → rename (long-press) → search → delete.
final class CraneMobileSidebarUITests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    func testPinSettleSearchRenameDelete() throws {
        let f = try UITestFixture.load()
        let app = XCUIApplication()
        f.configure(app)
        app.launch()
        XCTAssertTrue(app.cells["thread-\(f.sessions[0].title)"].waitOrDump(app, timeout: 40))

        app.buttons["new-session"].tap()
        // a new session opens in the conversation column; go back to the list on a phone
        let back = app.navigationBars.buttons.element(boundBy: 0)
        if back.waitForExistence(timeout: 10), !app.cells["thread-新会话"].isHittable { back.tap() }
        let fresh = app.cells["thread-新会话"].firstMatch
        XCTAssertTrue(fresh.waitOrDump(app), "the new session is listed")

        let name = "手机侧栏-\(Int(Date().timeIntervalSince1970) % 100000)"
        fresh.press(forDuration: 1.2)
        XCTAssertTrue(app.buttons["重命名"].waitOrDump(app, timeout: 10))
        app.buttons["重命名"].tap()
        let field = app.textFields["rename-field"]
        XCTAssertTrue(field.waitOrDump(app, timeout: 10))
        field.tap()
        if let old = field.value as? String { field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: old.count + 2)) }
        field.typeText(name)
        app.alerts.buttons["保存"].tap()
        let row = app.cells["thread-\(name)"]
        XCTAssertTrue(row.waitOrDump(app), "renamed row is listed")

        row.swipeLeft()
        app.buttons["置顶"].tap()
        XCTAssertTrue(wait(row.staticTexts.firstMatch, labelContains: "📌"), "pinned mark shown")
        row.swipeLeft()
        app.buttons["已处理"].tap()
        XCTAssertTrue(wait(row.staticTexts.firstMatch, labelContains: "✓"), "handled mark shown")

        let search = app.searchFields.firstMatch
        search.tap()
        search.typeText(name)
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        XCTAssertTrue(waitGone(app.cells["thread-\(f.sessions[0].title)"]), "other sessions are filtered out")
        search.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: name.count + 1))
        XCTAssertTrue(app.cells["thread-\(f.sessions[0].title)"].waitOrDump(app, timeout: 10))

        row.press(forDuration: 1.2)
        app.buttons["删除"].firstMatch.tap()
        XCTAssertTrue(app.alerts.buttons["删除"].waitOrDump(app, timeout: 10))
        app.alerts.buttons["删除"].tap()
        XCTAssertTrue(waitGone(row), "deleted session leaves the list")
    }

    private func wait(_ e: XCUIElement, labelContains s: String, timeout: TimeInterval = 15) -> Bool {
        XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "label CONTAINS %@", s), object: e)], timeout: timeout) == .completed
    }

    private func waitGone(_ e: XCUIElement, timeout: TimeInterval = 15) -> Bool {
        XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: e)], timeout: timeout) == .completed
    }
}
