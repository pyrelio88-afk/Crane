import XCTest
@testable import CraneKit

private func ev(_ json: String) -> SessionEvent {
    try! JSONDecoder().decode(SessionEvent.self, from: Data(json.utf8))
}

final class TimelineTests: XCTestCase {
    func testStreamingTurnTouchesOnlyTheLastRow() {
        var t = Timeline()
        _ = t.apply(ev(#"{"id":1,"type":"session_start","v":2,"roleId":"coder"}"#))
        var c = t.apply(ev(#"{"id":2,"type":"user","text":"你好"}"#))
        XCTAssertEqual(c.inserted, [0])
        XCTAssertTrue(t.running)
        c = t.apply(ev(#"{"type":"delta","text":"第"}"#))
        XCTAssertEqual(c.inserted, [1])
        c = t.apply(ev(#"{"type":"delta","text":"一段"}"#))
        XCTAssertEqual(c.updated, [1]); XCTAssertTrue(c.inserted.isEmpty)
        XCTAssertEqual(t.items[1].text, "第一段")
        XCTAssertTrue(t.items[1].isStreaming)
        c = t.apply(ev(#"{"type":"delta","text":"重来","snapshot":true}"#))
        XCTAssertEqual(t.items[1].text, "重来")
        c = t.apply(ev(#"{"id":3,"type":"assistant","text":"最终回答","model":"m1"}"#))
        XCTAssertEqual(c.updated, [1])
        XCTAssertEqual(t.items[1].id, "e3")
        XCTAssertFalse(t.items[1].isStreaming)
        XCTAssertEqual(t.items[1].meta, "m1")
        _ = t.apply(ev(#"{"id":4,"type":"done","text":"最终回答","status":"done"}"#))
        XCTAssertFalse(t.running)
        XCTAssertEqual(t.items.map(\.kind), [.user, .assistant])
    }

    func testToolCallsPairWithResultsAndLiveStaysLast() {
        var t = Timeline()
        _ = t.apply(ev(#"{"id":1,"type":"user","text":"读文件"}"#))
        _ = t.apply(ev(#"{"type":"delta","text":"看看"}"#))
        _ = t.apply(ev(#"{"id":2,"type":"assistant","text":"","toolCalls":[{"id":"c1","name":"read_file","args":{"path":"a.txt"}}]}"#))
        XCTAssertEqual(t.items.map(\.kind), [.user, .tool])          // empty assistant text: the live row goes
        XCTAssertEqual(t.items[1].meta, "a.txt")
        _ = t.apply(ev(#"{"type":"delta","text":"继续"}"#))
        let c = t.apply(ev(#"{"id":3,"type":"tool_result","callId":"c1","name":"read_file","output":"内容","ok":true}"#))
        XCTAssertEqual(c.updated, [1])
        XCTAssertEqual(t.items[1].detail, "内容")
        XCTAssertEqual(t.items[1].ok, true)
        _ = t.apply(ev(#"{"id":4,"type":"tool_call","call":{"id":"c2","name":"bash","args":{"command":"ls"}},"risk":"low"}"#))
        XCTAssertEqual(t.items.last?.id, "live", "the streaming answer stays the last row")
        XCTAssertEqual(t.items[t.items.count - 2].text, "bash")
    }

    func testReplayIsIgnoredAndApprovalsResolve() {
        var t = Timeline()
        _ = t.apply(ev(#"{"id":1,"type":"user","text":"a"}"#))
        _ = t.apply(ev(#"{"id":2,"type":"approval","requestId":"r1","call":{"id":"x","name":"bash","args":{}},"risk":"high","reason":"要执行命令","resources":[],"suggested":[]}"#))
        XCTAssertTrue(t.apply(ev(#"{"id":2,"type":"approval","requestId":"r1","call":{"id":"x","name":"bash","args":{}}}"#)).isEmpty)
        XCTAssertTrue(t.apply(ev(#"{"id":1,"type":"user","text":"a"}"#)).isEmpty)
        XCTAssertEqual(t.items[1].text, "等待审批：bash")
        _ = t.apply(ev(#"{"id":3,"type":"approval_decision","requestId":"r1","allow":false,"scope":"once"}"#))
        XCTAssertEqual(t.items[1].text, "已拒绝：bash")
        XCTAssertEqual(t.lastEventId, 3)
    }

    func testStoppedTurnKeepsPartialTextAndSaysWhy() {
        var t = Timeline()
        _ = t.apply(ev(#"{"id":1,"type":"user","text":"a"}"#))
        _ = t.apply(ev(#"{"type":"delta","text":"半句"}"#))
        _ = t.apply(ev(#"{"id":2,"type":"done","text":"","status":"cancelled"}"#))
        XCTAssertEqual(t.items.map(\.text), ["a", "半句", "已停止"])
        XCTAssertFalse(t.items[1].isStreaming)
        XCTAssertFalse(t.running)
        _ = t.apply(ev(#"{"id":3,"type":"error","text":"账号不可用"}"#))
        XCTAssertEqual(t.items.last?.kind, .error)
    }

    func testUnknownEventTypesAreHarmless() {
        var t = Timeline()
        XCTAssertTrue(t.apply(ev(#"{"id":1,"type":"routing","trace":{"x":1}}"#)).isEmpty)
        XCTAssertTrue(t.apply(ev(#"{"id":2,"type":"something_new","foo":[1,2]}"#)).isEmpty)
        XCTAssertEqual(t.lastEventId, 2)
    }

    /// Large-session reduction cost: 2 500 turns ≈ 12 500 events (user, 2 deltas, assistant, done).
    func testLargeSessionReduction() {
        var events: [SessionEvent] = []
        var id = 0
        for i in 0..<2_500 {
            id += 1; events.append(SessionEvent(id: id, type: "user", text: "第 \(i) 条消息"))
            events.append(SessionEvent(type: "delta", text: "回复 \(i) 的前半，"))
            events.append(SessionEvent(type: "delta", text: "后半。"))
            id += 1; events.append(SessionEvent(id: id, type: "assistant", text: "回复 \(i) 的前半，后半。"))
            id += 1; var d = SessionEvent(id: id, type: "done", text: ""); d.status = "done"; events.append(d)
        }
        let start = Date()
        let t = Timeline(events: events)
        let ms = Date().timeIntervalSince(start) * 1000
        print("CRANE-METRIC timeline_reduce_events=\(events.count) ms=\(Int(ms.rounded()))")
        XCTAssertEqual(t.count, 5_000)
        XCTAssertFalse(t.running)
        measure { _ = Timeline(events: events) }
    }
}

final class TimelineSyncTests: XCTestCase {
    private func page(_ ids: [Int], more: Bool, epoch: String? = "E1", running: Bool = false) -> SessionEventPage {
        SessionEventPage(events: ids.map { SessionEvent(id: $0, type: "user", text: "m\($0)") }, running: running, epoch: epoch, hasMore: more)
    }

    func testPagesUntilDoneAndAdvancesCursor() async throws {
        var asked: [String] = []
        var pages = [page([1, 2], more: true), page([3], more: false, running: true)]
        var applied: [[Int]] = []
        let r = try await TimelineSync.run(sessionPath: "/api/roles/coder/sessions/s1", from: SessionCursor(), fetch: { path in
            asked.append(path); return pages.removeFirst()
        }, apply: { evs, _, replace in applied.append(evs.compactMap(\.id)); XCTAssertFalse(replace) })
        XCTAssertEqual(asked, ["/api/roles/coder/sessions/s1/events?stream=0&since=0&limit=150",
                               "/api/roles/coder/sessions/s1/events?stream=0&since=2&limit=150&epoch=E1"])
        XCTAssertEqual(applied, [[1, 2], [3]])
        XCTAssertEqual(r.cursor, SessionCursor(id: 3, epoch: "E1"))
        XCTAssertTrue(r.running)
    }

    func testCursorResetRestartsOnceAndReplaces() async throws {
        var calls = 0
        var replaced: [Bool] = []
        _ = try await TimelineSync.run(sessionPath: "/s", from: SessionCursor(id: 9, epoch: "old"), fetch: { _ in
            calls += 1
            if calls == 1 { throw ApiError(status: 409, message: "cursor_reset", payload: ["error": "cursor_reset", "lastEventId": 2]) }
            return self.page([1, 2], more: false, epoch: "new")
        }, apply: { _, _, replace in replaced.append(replace) })
        XCTAssertEqual(replaced, [true])
    }

    func testRejectsBadPages() {
        XCTAssertThrowsError(try TimelineSync.validate(page([2, 2], more: false), from: SessionCursor())) {
            XCTAssertEqual($0 as? TimelineSyncError, .invalidOrder)
        }
        XCTAssertThrowsError(try TimelineSync.validate(page([], more: true), from: SessionCursor(id: 5, epoch: "E1"))) {
            XCTAssertEqual($0 as? TimelineSyncError, .noProgress)
        }
        XCTAssertThrowsError(try TimelineSync.validate(page([6], more: false, epoch: "E2"), from: SessionCursor(id: 5, epoch: "E1"))) {
            XCTAssertEqual($0 as? TimelineSyncError, .invalidPage)
        }
    }
}
