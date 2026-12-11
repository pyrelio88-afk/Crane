import XCTest
@testable import CraneKit

/// Parity with ui/src/lib/bot-appearance.ts. Expected values were produced by running the web functions
/// (resolveBotShape / resolveBotColor / resolveBotFillHex, light theme) on the same inputs.
final class AppearanceTests: XCTestCase {
    func testFnv1aMatchesWeb() {
        XCTAssertEqual(Appearance.fnv1a("crane-bot:shape"), 1_337_212_269)
        XCTAssertEqual(Appearance.fnv1a("鹤:color"), 2_128_402_250)
    }

    func testShapeAndColorMatchWeb() {
        // seed, name, avatar, shape, color → shape, colorId, fill
        let cases: [(String, String, String?, String?, String?, String, String, String)] = [
            ("claude-code", "Claude", nil, nil, nil, "sparkle", "green", "#9ab785"),
            ("hermes", "Hermes", nil, nil, nil, "blob", "green", "#9ab785"),
            ("bot-1a2b3c", "我的家", nil, nil, nil, "house", "blue", "#88b2d4"),
            ("x", "星星机器人", nil, nil, nil, "star", "magenta", "#d19bb9"),
            ("role-a", "A", nil, "crane", "black", "crane", "black", "#000000"),
            ("role-b", "B", nil, "crane", "blue", "crane", "blue", "#88b2d4"),
            ("role-c", "C", "crane:star:blue", nil, nil, "star", "blue", "#88b2d4"),
            ("role-d", "D", nil, "diamond", "#88B2D4", "rounded-diamond", "blue", "#88b2d4"),
            ("role-e", "E", "botark:squircle:purple", nil, nil, "square", "violet", "#ad9ccc"),
            ("鹤", "鹤", nil, "pumpkin", nil, "blob", "green", "#9ab785"),
            ("role-f", "F", nil, "crane", "white", "crane", "white", "#f3f1ec"),
            ("role-g", "G", nil, "folded-wing", "#abc", "tide-pod", "blue", "#aabbcc"),
        ]
        for (seed, name, avatar, shape, color, eShape, eColor, eHex) in cases {
            let look = Appearance.look(BotFace(id: seed, name: name, avatar: avatar, avatarShape: shape, avatarColor: color))
            XCTAssertEqual(look.shape, eShape, seed)
            XCTAssertEqual(look.colorId, eColor, seed)
            switch look.body {
            case .plush(let s, let hex): XCTAssertEqual(s, eShape, seed); XCTAssertEqual(hex, eHex, seed)
            case .crane(let variant, let tint):
                XCTAssertEqual(variant, eColor == "black" ? "black" : "white", seed)
                XCTAssertEqual(tint, ["black", "white"].contains(eColor) ? nil : eHex, seed)
            case .photo: XCTFail(seed)
            }
        }
    }

    func testCraneLabelsAndPhoto() {
        XCTAssertEqual(Appearance.look(BotFace(id: "a", name: "A", avatarShape: "crane", avatarColor: "white")).label, "鹤·白")
        XCTAssertEqual(Appearance.look(BotFace(id: "a", name: "A", avatarShape: "star", avatarColor: "blue")).label, "星星·蓝")
        let p = Appearance.look(BotFace(id: "a", name: "A", avatar: "data:image/png;base64,AAAA"))
        if case .photo = p.body {} else { XCTFail("photo avatar") }
    }

    func testSidebarFacesBySessionRoleAndRoom() throws {
        let json = #"{"bots":[{"id":"writer","name":"写手","transport":"native","kind":"persona","roleId":"writer","avatarShape":"crane","avatarColor":"black"},{"id":"bot-9","name":"Web","transport":"webview"}]}"#
        let bots = try JSONDecoder().decode(BotList.self, from: Data(json.utf8)).bots
        let idx = SidebarFaces.index(bots)
        let dm = ThreadRow(kind: "dm", key: "k", id: "s1", role: "writer", updated: 0)
        XCTAssertEqual(SidebarFaces.faces(for: dm, in: idx).map(\.name), ["写手"])
        XCTAssertEqual(Appearance.look(SidebarFaces.faces(for: dm, in: idx)[0]).label, "鹤·黑")
        let room = ThreadRow(kind: "room", key: "r", id: "r1", updated: 0, members: ["writer", "bot-9", "ghost", "x"])
        XCTAssertEqual(SidebarFaces.faces(for: room, in: idx).map(\.id), ["writer", "bot-9", "ghost"])
        let orphan = ThreadRow(kind: "dm", key: "o", id: "s2", role: "claude-code", updated: 0)
        XCTAssertTrue(SidebarFaces.faces(for: orphan, in: idx).isEmpty)
    }
}
