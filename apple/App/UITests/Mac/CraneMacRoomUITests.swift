import XCTest

/// 群聊: a room from the sidebar opens with its members; a line posted from the app shows in its log.
final class CraneMacRoomUITests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    func testOpenRoomAndPost() throws {
        let f = try UITestFixture.load()
        let title = "群聊测试-\(Int(Date().timeIntervalSince1970) % 100000)"
        try f.api("POST", "/api/rooms", ["members": ["coder", "companion"], "title": title])
        let app = XCUIApplication()
        f.configure(app)
        app.launch()
        let row = app.staticTexts["thread-\(title)"]
        XCTAssertTrue(row.waitOrDump(app), "room is listed in the sidebar")
        row.click()
        let input = app.textFields["room-input"]
        XCTAssertTrue(input.waitOrDump(app))
        input.click()
        input.typeText("原生群聊测试消息\r")
        let log = app.textViews["room-log"]
        let p = NSPredicate(format: "value CONTAINS %@", "我：原生群聊测试消息")
        XCTAssertEqual(XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: p, object: log)], timeout: 30), .completed, "posted line shows")
    }
}
