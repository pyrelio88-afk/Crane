import XCTest
@testable import CraneKit

final class RenderTests: XCTestCase {
    private func styles(_ r: RenderedText) -> [(String, TextStyle)] {
        let u = Array(r.string.utf16)
        return r.runs.map { (String(utf16CodeUnits: Array(u[$0.location..<$0.location + $0.length]), count: $0.length), $0.style) }
    }

    func testMarkdownHeadingsListsCodeAndInline() {
        let r = MarkdownLite.render("## 标题\n- 一项 `x` 与 **重点**\n```swift\nlet a = 1\n```\n> 引用\n3. 第三")
        let s = styles(r)
        XCTAssertEqual(r.string, "标题\n• 一项 x 与 重点\n```swift\nlet a = 1\n```\n引用\n3. 第三")
        XCTAssertTrue(s.contains { $0.0 == "标题" && $0.1 == .heading(2) })
        XCTAssertTrue(s.contains { $0.0 == "• " && $0.1 == .listMarker })
        XCTAssertTrue(s.contains { $0.0 == "x" && $0.1 == .inlineCode })
        XCTAssertTrue(s.contains { $0.0 == "重点" && $0.1 == .strong })
        XCTAssertTrue(s.contains { $0.0.contains("let a = 1") && $0.1 == .codeBlock })
        XCTAssertTrue(s.contains { $0.0 == "引用" && $0.1 == .quote })
        XCTAssertTrue(s.contains { $0.0 == "3. " && $0.1 == .listMarker })
        // runs are contiguous and cover the string
        var at = 0
        for run in r.runs { XCTAssertEqual(run.location, at); at += run.length }
        XCTAssertEqual(at, r.utf16Count)
    }

    func testUnclosedMarkersStayAsTyped() {
        XCTAssertEqual(MarkdownLite.render("a `b **c").string, "a `b **c")
        XCTAssertEqual(MarkdownLite.render("#不是标题").string, "#不是标题")
    }

    func testStreamStylerIsAppendOnlyAndTracksFences() {
        let text = "前言\n```js\nlet x = 1\n```\n后记"
        var whole = StreamStyler()
        let all = whole.append(text)
        // same result when fed in arbitrary pieces
        var pieces = StreamStyler()
        var runs: [StyledRun] = []
        var i = text.startIndex
        while i < text.endIndex {
            let j = text.index(i, offsetBy: 3, limitedBy: text.endIndex) ?? text.endIndex
            runs += pieces.append(String(text[i..<j]))
            i = j
        }
        func flatten(_ rs: [StyledRun]) -> [TextStyle] { rs.flatMap { Array(repeating: $0.style, count: $0.length) } }
        XCTAssertEqual(flatten(runs), flatten(all))
        XCTAssertEqual(whole.utf16Count, text.utf16.count)
        let styles = flatten(all)
        let u = Array(text.utf16)
        let codeAt = text.utf16.distance(from: text.utf16.startIndex, to: text.range(of: "let x")!.lowerBound.samePosition(in: text.utf16)!)
        XCTAssertEqual(styles[codeAt], .codeBlock)
        XCTAssertEqual(styles[0], .body)
        XCTAssertEqual(styles[u.count - 1], .body)
    }

    func testHeightEstimateGrowsWithTextAndShrinksWithWidth() {
        let e = HeightEstimate(fontSize: 14, lineHeight: 19, verticalPadding: 14)
        let short = e.height(of: "你好", width: 600)
        let long = e.height(of: String(repeating: "长", count: 2000), width: 600)
        let narrow = e.height(of: String(repeating: "长", count: 2000), width: 300)
        XCTAssertGreaterThan(long, short)
        XCTAssertGreaterThan(narrow, long)
        XCTAssertGreaterThanOrEqual(short, 19 + 14)
    }

    func testFrameStatsAndTimingSummary() {
        var f = FrameStats()
        for v in [16.7, 16.6, 40, 16.7, 60] { f.record(v) }
        XCTAssertEqual(f.count, 5)
        XCTAssertEqual(f.over33, 2)
        XCTAssertEqual(f.over50, 1)
        XCTAssertEqual(f.max, 60)
        XCTAssertEqual(timingSummary([3, 1, 2, 10])["medianMs"]?.numberValue, 2.5)
    }

    func testLongTimelineRendersQuickly() {
        let big = String(repeating: "Crane 的原生客户端只通过本机 HTTP 和 SSE 连接 Core。`code` **粗体**\n", count: 300)
        measure { _ = MarkdownLite.render(big) }
    }
}
