import Foundation
import XCTest

/// The fixture `apple/perf/fixture.mjs` started for this run (CI passes its control address as
/// TEST_RUNNER_CRANE_CONTROL, which xcodebuild hands to the test runner as CRANE_CONTROL).
struct UITestFixture: Decodable {
    struct Session: Decodable { let role: String; let id: String; let title: String; let lastMarker: String? }
    let base: String
    let token: String
    let sessions: [Session]

    static func load() throws -> UITestFixture {
        guard let c = ProcessInfo.processInfo.environment["CRANE_CONTROL"], let url = URL(string: c + "/info") else {
            throw XCTSkip("CRANE_CONTROL not set (start apple/perf/fixture.mjs first)")
        }
        let data = try Data(contentsOf: url)
        return try JSONDecoder().decode(UITestFixture.self, from: data)
    }

    func configure(_ app: XCUIApplication) {
        app.launchEnvironment["CRANE_ENDPOINT"] = base
        app.launchEnvironment["CRANE_TOKEN"] = token
    }
}

extension XCUIElementQuery {
    func containingText(_ s: String) -> XCUIElement {
        matching(NSPredicate(format: "value CONTAINS %@ OR label CONTAINS %@", s, s)).firstMatch
    }
}
