import XCTest

/// Sidebar: new session → rename → pin → mark handled → search → delete (on a session this test creates, so the
/// long fixture sessions other tests use stay as they are).
final class CraneMacSidebarUITests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    func testPinSettleSearchRenameDelete() throws {
        let f = try UITestFixture.load()
        let app = XCUIApplication()
        f.configure(app)
        app.launch()
        XCTAssertTrue(app.descendants(matching: .any)["thread-\(f.sessions[0].title)"].waitOrDump(app))

        app.buttons["new-session"].click()
        let fresh = app.staticTexts["thread-新会话"].firstMatch
        XCTAssertTrue(fresh.waitOrDump(app), "the new session is listed")

        // rename
        let name = "侧栏测试-\(Int(Date().timeIntervalSince1970) % 100000)"
        fresh.rightClick()
        app.menuItems["menu-rename"].click()
        let field = app.textFields["rename-field"]
        XCTAssertTrue(field.waitOrDump(app, timeout: 10))
        field.click()
        field.typeKey("a", modifierFlags: .command)
        field.typeText(name)
        app.buttons["rename-save"].click()
        let row = app.staticTexts["thread-\(name)"]
        XCTAssertTrue(row.waitOrDump(app), "renamed row is listed")

        // pin: the row moves to the top and carries the pin mark
        row.rightClick()
        app.menuItems["menu-pin"].click()
        XCTAssertTrue(wait(row, valueContains: "已置顶"), "pin state announced")

        // mark handled
        row.rightClick()
        app.menuItems["menu-settle"].click()
        XCTAssertTrue(wait(row, valueContains: "已置顶，已处理"), "both states survive row reuse")

        // search narrows the list
        let search = app.searchFields["sidebar-search"]
        search.click()
        search.typeText(name)
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        XCTAssertTrue(waitGone(app.staticTexts["thread-\(f.sessions[0].title)"]), "other sessions are filtered out")
        search.typeKey("a", modifierFlags: .command)
        search.typeKey(.delete, modifierFlags: [])
        XCTAssertTrue(app.staticTexts["thread-\(f.sessions[0].title)"].waitOrDump(app, timeout: 10), "clearing search brings them back")

        // delete
        row.rightClick()
        app.menuItems["menu-delete"].click()
        let confirm = app.buttons["delete-confirm"]
        XCTAssertTrue(confirm.waitOrDump(app, timeout: 10))
        confirm.click()
        XCTAssertTrue(waitGone(row), "deleted session leaves the list")
    }

    private func wait(_ e: XCUIElement, valueContains s: String, timeout: TimeInterval = 15) -> Bool {
        let p = NSPredicate(format: "value CONTAINS %@", s)
        return XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: p, object: e)], timeout: timeout) == .completed
    }

    private func waitGone(_ e: XCUIElement, timeout: TimeInterval = 15) -> Bool {
        let p = NSPredicate(format: "exists == false")
        return XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: p, object: e)], timeout: timeout) == .completed
    }
}
