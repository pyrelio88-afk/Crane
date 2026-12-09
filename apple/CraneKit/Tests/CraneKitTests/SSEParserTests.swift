import XCTest
@testable import CraneKit

final class SSEParserTests: XCTestCase {
    func testFramesWithIdsAndHeartbeat() {
        var p = SSEParser()
        let frames = p.feed(": ping\n\nid: 3\ndata: {\"type\":\"user\",\"id\":3}\n\ndata: {\"type\":\"delta\",\"text\":\"hi\"}\n\n")
        XCTAssertEqual(frames.count, 2)
        XCTAssertEqual(frames[0].id, "3")
        XCTAssertEqual(frames[0].json?["type"]?.stringValue, "user")
        XCTAssertNil(frames[1].id)
        XCTAssertEqual(frames[1].json?["text"]?.stringValue, "hi")
    }

    func testCRLFSplitAcrossChunksAndTrailingCR() {
        var p = SSEParser()
        XCTAssertEqual(p.feed("data: a\r").count, 0)          // a CR at the end waits for a possible LF
        XCTAssertEqual(p.feed("\n\r").count, 0)
        let f = p.feed("\n")
        XCTAssertEqual(f, [SSEFrame(data: "a")])
    }

    func testBareCRLineEndings() {
        var p = SSEParser()
        let f = p.feed("event: x\rdata: 1\rdata: 2\r\rdata: z")
        XCTAssertEqual(f, [SSEFrame(event: "x", data: "1\n2")])
        XCTAssertEqual(p.finish(), [SSEFrame(data: "z")])
    }

    func testMultibyteSplitAcrossChunks() {
        var p = SSEParser()
        let bytes = Array("data: 你好，鹤\n\n".utf8)
        var out: [SSEFrame] = []
        for b in bytes { out += p.feed([b]) }
        XCTAssertEqual(out, [SSEFrame(data: "你好，鹤")])
    }

    func testFinishFlushesPendingFrame() {
        var p = SSEParser()
        XCTAssertEqual(p.feed("data: {\"type\":\"done\"}\n").count, 0)
        XCTAssertEqual(p.finish().first?.json?["type"]?.stringValue, "done")
    }

    func testDataWithoutSpaceAndEmptyEventIgnored() {
        var p = SSEParser()
        XCTAssertEqual(p.feed("data:x\n\n\n\n"), [SSEFrame(data: "x")])
    }
}

final class JSONValueTests: XCTestCase {
    func testRoundTripAndLiterals() throws {
        let v: JSONValue = ["a": 1, "b": [true, nil, "s"], "c": 1.5]
        let back = try JSONValue.decode(try v.encoded())
        XCTAssertEqual(back, v)
        XCTAssertEqual(String(decoding: try (["n": 3] as JSONValue).encoded(), as: UTF8.self), "{\"n\":3}")
        XCTAssertEqual(back["b"]?.arrayValue?.count, 3)
        XCTAssertEqual(back["a"]?.intValue, 1)
    }

    func testBackoffSequence() {
        var b = Backoff()
        let seq = (0..<7).map { _ in b.next() }
        XCTAssertEqual(seq, [1.0, 1.6, 2.56, 4.096, 6.554, 10.0, 10.0])
        b.reset()
        XCTAssertEqual(b.next(), 1.0)
    }

    func testUrlBuildingAndEscaping() {
        let c = CoreClient(endpoint: CoreEndpoint(baseURL: URL(string: "http://127.0.0.1:7788/")!, token: "crd_x"))
        XCTAssertEqual(c.url(for: "/api/threads").absoluteString, "http://127.0.0.1:7788/api/threads")
        XCTAssertEqual(c.url(for: "threads").absoluteString, "http://127.0.0.1:7788/api/threads")
        XCTAssertEqual(CoreClient.escape("a b/c"), "a%20b%2Fc")
        let req = try! c.makeRequest("POST", "/api/x", body: ["k": "v"])
        XCTAssertEqual(req.value(forHTTPHeaderField: "Authorization"), "Bearer crd_x")
        XCTAssertNil(req.value(forHTTPHeaderField: "Origin"))
        XCTAssertEqual(req.value(forHTTPHeaderField: "Content-Type"), "application/json")
    }

    func testDefaultBodies() throws {
        XCTAssertNil(CoreClient.defaultBody("GET", nil), "a GET never carries a body (not even JSON null)")
        XCTAssertNil(CoreClient.defaultBody("DELETE", nil))
        XCTAssertEqual(CoreClient.defaultBody("POST", nil), .object([:]))
        let c = CoreClient(endpoint: CoreEndpoint(baseURL: URL(string: "http://h:1/")!, token: nil))
        XCTAssertNil(try c.makeRequest("GET", "/api/x", body: CoreClient.defaultBody("GET", nil)).httpBody)
    }

    func testApiErrorCarriesCoreMessage() {
        let e = CoreClient.apiError(status: 409, data: Data("{\"error\":\"用途创建后不能修改\",\"code\":\"purpose_locked\"}".utf8))
        XCTAssertEqual(e.status, 409)
        XCTAssertEqual(e.message, "用途创建后不能修改")
        XCTAssertEqual(e.code, "purpose_locked")
        XCTAssertEqual(CoreClient.apiError(status: 502, data: Data("oops".utf8)).message, "HTTP 502")
    }
}
