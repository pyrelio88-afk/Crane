import XCTest

final class CraneMobileUITests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    func testOpenSessionAndSend() throws {
        let f = try UITestFixture.load()
        let app = XCUIApplication()
        f.configure(app)
        app.launch()
        let a = f.sessions[0]
        let row = app.cells["thread-\(a.title)"]
        XCTAssertTrue(row.waitForExistence(timeout: 40), "sidebar shows \(a.title)")
        row.tap()
        XCTAssertTrue(app.textViews.containingText(try XCTUnwrap(a.lastMarker)).waitForExistence(timeout: 40), "newest row is drawn")
        let composer = app.textViews["composer"]
        composer.tap()
        composer.typeText("手机原生测试你好")
        app.buttons["send"].tap()
        XCTAssertTrue(app.textViews.containingText("收到「手机原生测试你好」").waitForExistence(timeout: 40), "reply is shown")
    }
}
