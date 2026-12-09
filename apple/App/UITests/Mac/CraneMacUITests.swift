import XCTest

final class CraneMacUITests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    func testOpenLongSessionShowsNewestRow() throws {
        let f = try UITestFixture.load()
        let app = XCUIApplication()
        f.configure(app)
        app.launch()
        let a = f.sessions[0]
        let row = app.descendants(matching: .any)["thread-\(a.title)"]
        XCTAssertTrue(row.waitForExistence(timeout: 30), "sidebar shows \(a.title)")
        row.click()
        let marker = try XCTUnwrap(a.lastMarker)
        XCTAssertTrue(app.textViews.containingText(marker).waitForExistence(timeout: 30), "newest row of \(a.title) is drawn")
        XCTAssertEqual(app.staticTexts["conversation-title"].value as? String, a.title)
    }

    func testSendFromComposerStreamsReply() throws {
        let f = try UITestFixture.load()
        let app = XCUIApplication()
        f.configure(app)
        app.launch()
        let b = f.sessions[1]
        let row = app.descendants(matching: .any)["thread-\(b.title)"]
        XCTAssertTrue(row.waitForExistence(timeout: 30))
        row.click()
        XCTAssertTrue(app.textViews.containingText(b.lastMarker ?? b.title).waitForExistence(timeout: 30))
        let composer = app.textViews["composer"]
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        composer.click()
        composer.typeText("原生界面测试你好")
        app.buttons["send"].click()
        XCTAssertTrue(app.textViews.containingText("收到「原生界面测试你好」").waitForExistence(timeout: 30), "reply from the fake model is shown")
    }

    func testMessageTextIsSelectableAndCopies() throws {
        let f = try UITestFixture.load()
        let app = XCUIApplication()
        f.configure(app)
        app.launch()
        let a = f.sessions[0]
        let row = app.descendants(matching: .any)["thread-\(a.title)"]
        XCTAssertTrue(row.waitForExistence(timeout: 30))
        row.click()
        let message = app.textViews.containingText(try XCTUnwrap(a.lastMarker))
        XCTAssertTrue(message.waitForExistence(timeout: 30))
        message.click()
        message.typeKey("a", modifierFlags: .command)
        message.typeKey("c", modifierFlags: .command)
        let composer = app.textViews["composer"]
        composer.click()
        composer.typeKey("v", modifierFlags: .command)
        XCTAssertTrue((composer.value as? String ?? "").contains(a.lastMarker!), "copied message text pastes into the composer")
    }
}
