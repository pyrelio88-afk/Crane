import Foundation

/// What a native shell exposes so the conversation-area performance gate can drive it like a user would.
/// Each call resolves once the result is laid out and on screen (not merely once the data arrived).
@MainActor
public protocol PerfDriver: AnyObject {
    /// Selects the session in the sidebar; resolves when its newest row is drawn and every page is loaded.
    func perfOpen(path: String, title: String) async throws
    /// Jumps from the bottom to the very first row; resolves when that row is drawn at the top.
    func perfJumpToEarliest() async
    /// Scrolls back to the newest row (following mode on).
    func perfScrollToBottom() async
    /// Types into the composer and presses send; resolves when the turn ended and its last row is drawn.
    func perfSendFromComposer(_ text: String) async throws
    /// Rows currently in the open conversation.
    var perfRowCount: Int { get }
    /// Text of the last row of the open conversation.
    var perfLastRowText: String { get }
    func perfFramesStart()
    func perfFramesStop() -> FrameStats
    /// Process memory as the platform reports it (phys_footprint, resident).
    func perfMemory() -> JSONValue
}

/// The gate's scenario, identical in order and inputs to `apple/perf/web-bench.mjs`:
/// open long session A → jump to its earliest row → open long session B → switch A/B ten times →
/// stream a 600-segment answer into A while following it. Results go to the fixture's control port.
public enum PerfScenario {
    @MainActor
    public static func run(driver: PerfDriver, reporter: PerfReporter, fixture: PerfFixture, platform: String,
                           coldStart: JSONValue) async {
        var result: [String: JSONValue] = ["client": .string(reporter.client), "platform": .string(platform),
                                           "coldStart": coldStart]
        func lap(_ name: String, _ t0: Double) -> Double {
            let ms = FrameStats.round1(nowMs() - t0)
            Task { await reporter.log("\(name) \(ms) ms") }
            return ms
        }
        do {
            guard fixture.sessions.count >= 2 else { throw ApiError(status: 0, message: "fixture needs two sessions") }
            let a = fixture.sessions[0], b = fixture.sessions[1]
            result["memoryIdle"] = driver.perfMemory()

            var t = nowMs()
            try await driver.perfOpen(path: a.path, title: a.title)
            result["openLongMs"] = .number(lap("open A", t))
            result["openLongRows"] = .number(Double(driver.perfRowCount))
            result["openLongLastRowOk"] = .bool(a.lastMarker.map { driver.perfLastRowText.contains($0) } ?? true)
            try await Task.sleep(nanoseconds: 300_000_000)
            result["memoryAfterOpen"] = driver.perfMemory()

            t = nowMs()
            await driver.perfJumpToEarliest()
            result["jumpToEarliestMs"] = .number(lap("jump earliest", t))
            await driver.perfScrollToBottom()

            t = nowMs()
            try await driver.perfOpen(path: b.path, title: b.title)
            result["openSecondLongMs"] = .number(lap("open B", t))

            var switches: [Double] = []
            for i in 0..<10 {
                let target = i % 2 == 0 ? a : b
                t = nowMs()
                try await driver.perfOpen(path: target.path, title: target.title)
                switches.append(nowMs() - t)
                if let m = target.lastMarker, !driver.perfLastRowText.contains(m) {
                    throw ApiError(status: 0, message: "switch \(i) did not show \(target.title)")
                }
            }
            result["switch"] = timingSummary(switches)
            Task { await reporter.log("switch \(switches.map { Int($0) })") }

            // the tenth switch lands on B; stream into A
            try await driver.perfOpen(path: a.path, title: a.title)
            await driver.perfScrollToBottom()
            let rowsBefore = driver.perfRowCount
            driver.perfFramesStart()
            t = nowMs()
            try await driver.perfSendFromComposer(fixture.streamPrompt)
            let streamMs = nowMs() - t
            let frames = driver.perfFramesStop()
            var stream = frames.summary.objectValue ?? [:]
            stream["totalMs"] = .number(FrameStats.round1(streamMs))
            stream["segments"] = .number(Double(fixture.streamSegments))
            stream["lastSegmentShown"] = .bool(driver.perfLastRowText.contains("流式第 \(fixture.streamSegments) 段"))
            stream["rowsAdded"] = .number(Double(driver.perfRowCount - rowsBefore))
            result["stream"] = .object(stream)
            result["memoryEnd"] = driver.perfMemory()
            result["ok"] = .bool(true)
        } catch {
            result["ok"] = .bool(false)
            result["error"] = .string(String(describing: error))
        }
        await reporter.metric(.object(result))
        await reporter.log("done")
    }
}
