import XCTest

/// 号池: purpose is a required two-way choice with nothing preselected; after creation it shows locked.
final class CraneMacPoolUITests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    func testPurposeMustBeChosenAndIsLocked() throws {
        let f = try UITestFixture.load()
        let app = XCUIApplication()
        f.configure(app)
        app.launch()
        XCTAssertTrue(app.descendants(matching: .any)["thread-\(f.sessions[0].title)"].waitOrDump(app))
        app.typeKey("p", modifierFlags: [.command, .shift])
        let add = app.buttons["pool-add"]
        XCTAssertTrue(add.waitOrDump(app))
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "value CONTAINS %@", "Code 专用")).firstMatch.waitOrDump(app),
                      "the fixture's channel shows its locked purpose")

        let name = "Bot 渠道-\(Int(Date().timeIntervalSince1970) % 100000)"
        app.textFields["pool-name"].click(); app.textFields["pool-name"].typeText(name)
        app.textFields["pool-baseurl"].click(); app.textFields["pool-baseurl"].typeText("http://127.0.0.1:9/v1")
        app.textFields["pool-model"].click(); app.textFields["pool-model"].typeText("placeholder-model")
        app.secureTextFields["pool-key"].click(); app.secureTextFields["pool-key"].typeText("sk-placeholder-0000")
        XCTAssertFalse(add.isEnabled, "nothing is preselected, so the channel cannot be added yet")

        let seg = app.radioGroups["pool-purpose"].exists ? app.radioGroups["pool-purpose"].radioButtons["给 Bot 用"]
                                                         : app.segmentedControls["pool-purpose"].buttons["给 Bot 用"]
        seg.click()
        XCTAssertTrue(add.isEnabled)
        add.click()
        let row = app.staticTexts["pool-row-\(name)"]
        XCTAssertTrue(row.waitOrDump(app), "new channel is listed")
        XCTAssertTrue((row.value as? String ?? "").contains("Bot 专用"), "and shows its locked purpose")
    }
}
