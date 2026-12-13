import XCTest

/// 设置 (server name saved through Core, pairing code + QR) and 首次引导 (steps from Core's data, local import).
final class CraneMacSettingsUITests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    private func launch() throws -> (XCUIApplication, UITestFixture) {
        let f = try UITestFixture.load()
        let app = XCUIApplication()
        f.configure(app)
        app.launch()
        XCTAssertTrue(app.descendants(matching: .any)["thread-\(f.sessions[0].title)"].waitOrDump(app))
        return (app, f)
    }

    func testServerNameSavesAndPairingCodeShows() throws {
        let (app, f) = try launch()
        app.typeKey(",", modifierFlags: .command)
        let name = app.textFields["settings-server-name"]
        XCTAssertTrue(name.waitOrDump(app))
        let value = "原生测试机-\(Int(Date().timeIntervalSince1970) % 1000)"
        name.click()
        name.typeKey("a", modifierFlags: .command)
        name.typeText(value)
        app.buttons["settings-save"].click()
        let status = app.staticTexts["settings-status"]
        XCTAssertEqual(XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "value CONTAINS %@", "已保存"), object: status)], timeout: 20), .completed)
        let saved = try f.api("GET", "/api/settings")
        XCTAssertEqual((saved["values"] as? [String: Any])?["serverName"] as? String, value, "Core has the new server name")

        app.buttons["settings-pair"].click()
        let code = app.staticTexts["settings-pair-code"]
        XCTAssertEqual(XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "value MATCHES %@", ".{4,}"), object: code)], timeout: 20), .completed, "a pairing code is shown")
        XCTAssertTrue(app.images["settings-pair-qr"].exists, "with its QR code")
    }

    func testOnboardingShowsStepsAndImport() throws {
        let (app, _) = try launch()
        app.typeKey("o", modifierFlags: [.command, .shift])
        let steps = app.staticTexts["onboarding-steps"]
        XCTAssertTrue(steps.waitOrDump(app))
        XCTAssertEqual(XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "value CONTAINS %@", "接入账号或 Key（已完成）"), object: steps)], timeout: 20), .completed,
                       "the fixture has a channel, so step 1 is done from Core's data")
        let list = app.staticTexts["onboarding-import-list"]
        let retry = app.buttons["onboarding-retry"]
        for attempt in 0...1 {
            if attempt == 1 { retry.click() }
            let empty = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "没有找到可导入的配置"), object: list)
            XCTAssertEqual(XCTWaiter().wait(for: [empty], timeout: 20), .completed)
            XCTAssertTrue(retry.isEnabled)
            let submit = app.buttons["onboarding-import"]
            XCTAssertFalse(submit.exists && submit.isHittable)
        }
        app.buttons["onboarding-add-channel"].click()
        XCTAssertTrue(app.textFields["pool-baseurl"].waitOrDump(app))
        XCTAssertEqual(app.textFields["pool-baseurl"].label, "Base URL（OpenAI 兼容）")
        XCTAssertEqual(app.secureTextFields["pool-key"].label, "API Key")
        XCTAssertFalse(app.buttons["pool-add"].isEnabled, "the shortcut must not choose a purpose for the user")
    }
}
