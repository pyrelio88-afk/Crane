import Foundation

// A Bot's look (形象) as the web UI draws it: ui/src/lib/bot-appearance.ts (shape / colour resolution, fnv1a seed)
// and ui/src/avatar/craneFigure.tsx (the 「鹤」 figure: 黑 → black crane, every other colour → the white one, tinted
// unless 白). Pure and framework-free; the shells turn a `BotLook` into an image from the bundled rasters.

/// The fields of a Bot that decide its look (`GET /api/bots`).
public struct BotFace: Hashable, Sendable {
    public var id: String
    public var name: String
    public var avatar: String?
    public var avatarShape: String?
    public var avatarColor: String?
    public init(id: String, name: String, avatar: String? = nil, avatarShape: String? = nil, avatarColor: String? = nil) {
        self.id = id; self.name = name; self.avatar = avatar; self.avatarShape = avatarShape; self.avatarColor = avatarColor
    }
}

/// What to draw for one Bot.
public struct BotLook: Hashable, Sendable {
    public enum Body: Hashable, Sendable {
        /// The felt crane figure. `tintHex`: light multiply tint for colours other than 白 / 黑.
        case crane(variant: String, tintHex: String?)
        /// A plush body raster (`body-<shape>-128.webp`) tinted with the colour.
        case plush(shape: String, hex: String)
        /// An uploaded photo (data:image/…) — drawn as is.
        case photo(String)
    }
    public var shape: String
    public var colorId: String
    public var body: Body

    /// For assistive tech and tests: 「鹤·白」.
    public var label: String { "\(Appearance.shapeLabels[shape] ?? shape)·\(Appearance.colorLabel(colorId))" }
}

public enum Appearance {
    public static let faceShapes = ["blob", "pebble", "square", "sparkle", "clover", "heart", "flower", "drop", "capsule",
                                    "triangle", "house", "star", "hexagon"]
    static let originalShapes = ["crane", "tide-pod", "sprout", "rounded-diamond", "sail", "mitten"]
    public static let shapeLabels: [String: String] = [
        "blob": "圆形", "pebble": "鹅卵", "square": "方块", "sparkle": "四角星", "clover": "四叶", "heart": "心形",
        "flower": "花朵", "drop": "水滴", "capsule": "胶囊", "triangle": "三角", "house": "房子", "star": "星星", "hexagon": "六边",
        "crane": "鹤", "tide-pod": "潮芽", "sprout": "卷芽", "rounded-diamond": "圆菱", "sail": "小帆", "mitten": "手套",
    ]
    static let shapeAliases: [String: String] = [
        "circle": "blob", "ball": "blob", "pumpkin": "blob", "companion": "blob", "feather": "blob", "tea": "blob",
        "cloud": "pebble", "bean": "pebble", "designer": "clover", "ink": "clover", "diamond": "square", "squircle": "square",
        "plus": "sparkle", "pentagram": "sparkle", "flower4": "clover", "programmer": "capsule", "brush": "capsule",
        "bone": "capsule", "eye": "capsule", "tablet": "capsule", "pill": "capsule", "teardrop": "drop", "droplet": "drop",
        "director": "star", "burst": "star", "guard": "hexagon", "shield": "hexagon", "seal": "hexagon", "scholar": "house",
        "scroll": "house", "pentagon": "house", "gem": "square", "diamondcube": "square", "octagon": "hexagon",
        "hourglass": "drop", "crescent": "pebble",
    ]
    /// BOT_COLORS: id, label, light, dark.
    public static let colors: [(id: String, label: String, light: String, dark: String)] = [
        ("black", "黑", "#000000", "#FFFFFF"), ("white", "白", "#f3f1ec", "#f3f1ec"), ("brown", "棕", "#bd9680", "#d0aa94"),
        ("red", "红", "#d98b91", "#e8a1a7"), ("orange", "橙", "#e5a175", "#efb58e"), ("yellow", "琥珀", "#dcb76f", "#edcb86"),
        ("green", "绿", "#9ab785", "#b1cc9b"), ("cyan", "青", "#80b9ae", "#9bcec2"), ("blue", "蓝", "#88b2d4", "#a1c7e4"),
        ("violet", "紫", "#ad9ccc", "#c4b3e0"), ("magenta", "粉", "#d19bb9", "#e3b1cc"), ("gray", "灰", "#9c9ea7", "#b8bac3"),
    ]
    static let defaultColorPool = ["orange", "yellow", "green", "cyan", "blue", "violet", "magenta", "red"]
    static let colorAliases = ["purple": "violet", "pink": "magenta", "teal": "cyan", "amber": "yellow", "gold": "yellow", "grey": "gray"]

    public static func colorLabel(_ id: String) -> String { colors.first { $0.id == id }?.label ?? id }

    /// FNV-1a over UTF-16 code units, as the web's `fnv1a` (charCodeAt + Math.imul).
    public static func fnv1a(_ s: String) -> UInt32 {
        var h: UInt32 = 2_166_136_261
        for c in s.utf16 { h ^= UInt32(c); h = h &* 16_777_619 }
        return h
    }

    /// `crane:<shape>:<color>` and the legacy `hebao:` / `botark:` prefixes.
    static func splitSpec(_ avatar: String?) -> (shape: String?, color: String?)? {
        guard let a = avatar, ["crane:", "hebao:", "botark:"].contains(where: { a.hasPrefix($0) }) else { return nil }
        let p = a.split(separator: ":", omittingEmptySubsequences: false).map(String.init)
        return (p.count > 1 ? p[1] : nil, p.count > 2 ? p[2] : nil)
    }

    static func faceShape(seed: String, shape: String?, name: String?, avatar: String?) -> String {
        let direct = shape?.trimmingCharacters(in: .whitespaces)
        if let d = direct, faceShapes.contains(d) { return d }
        if let d = direct, let a = shapeAliases[d] { return a }
        if let raw = splitSpec(avatar?.trimmingCharacters(in: .whitespaces))?.shape {
            if faceShapes.contains(raw) { return raw }
            if let a = shapeAliases[raw] { return a }
        }
        let hint = " \(name ?? "")".lowercased()
        if hint.range(of: "house|家|屋", options: .regularExpression) != nil { return "house" }
        if hint.range(of: "heart|心", options: .regularExpression) != nil { return "heart" }
        if hint.range(of: "star|星", options: .regularExpression) != nil { return "star" }
        if hint.range(of: "cloud|云", options: .regularExpression) != nil { return "pebble" }
        if hint.range(of: "flower|花", options: .regularExpression) != nil { return "flower" }
        return faceShapes[Int(fnv1a("\(seed.isEmpty ? "crane-bot" : seed):shape") % UInt32(faceShapes.count))]
    }

    /// resolveBotShape
    public static func shape(seed: String, shape: String?, name: String?, avatar: String?) -> String {
        let direct = shape?.trimmingCharacters(in: .whitespaces)
        if direct == "diamond" { return "rounded-diamond" }
        if ["crane-head", "crane-neck", "folded-wing"].contains(direct ?? "") { return "tide-pod" }
        if let d = direct, originalShapes.contains(d) { return d }
        return faceShape(seed: seed, shape: shape, name: name, avatar: avatar)
    }

    /// `#rgb` / `#rrggbb` → lowercase `#rrggbb`.
    public static func normalizeHex(_ color: String?) -> String? {
        var s = (color ?? "").trimmingCharacters(in: .whitespaces)
        if s.hasPrefix("#") { s.removeFirst() }
        guard [3, 6].contains(s.count), s.allSatisfy(\.isHexDigit) else { return nil }
        if s.count == 3 { s = s.map { "\($0)\($0)" }.joined() }
        return "#" + s.lowercased()
    }

    static func rgb(_ hex: String) -> (Int, Int, Int) {
        let n = Int(hex.dropFirst(), radix: 16) ?? 0
        return ((n >> 16) & 255, (n >> 8) & 255, n & 255)
    }

    static func nearestColorId(_ hex: String) -> String {
        let (r, g, b) = rgb(hex)
        var best = "orange", bestD = Double.infinity
        for c in colors {
            let (nr, ng, nb) = rgb(c.light)
            let dr = Double(r - nr), dg = Double(g - ng), db = Double(b - nb), mean = Double(r + nr) / 2
            let d = (2 + mean / 256) * dr * dr + 4 * dg * dg + (2 + (255 - mean) / 256) * db * db
            if d < bestD { bestD = d; best = c.id }
        }
        return best
    }

    /// resolveBotColor
    public static func colorId(seed: String, color: String?, shape: String?) -> String {
        if let c = color, colors.contains(where: { $0.id == c }) { return c }
        if let c = color, let a = colorAliases[c] { return a }
        if let hex = normalizeHex(color) { return nearestColorId(hex) }
        if shape == "pumpkin" { return "orange" }
        return defaultColorPool[Int(fnv1a("\(seed.isEmpty ? "crane-bot" : seed):color") % UInt32(defaultColorPool.count))]
    }

    public static func colorHex(_ id: String, dark: Bool) -> String {
        let c = colors.first { $0.id == id } ?? colors.first { $0.id == "yellow" }!
        return dark ? c.dark : c.light
    }

    /// The look CraneBotAvatar draws for a Bot (seed = the Bot's id).
    public static func look(_ f: BotFace, dark: Bool = false) -> BotLook {
        let spec = splitSpec(f.avatar)
        let shapeId = shape(seed: f.id, shape: f.avatarShape ?? spec?.shape, name: f.name, avatar: f.avatar)
        let colorRaw = f.avatarColor ?? spec?.color
        let cid = colorId(seed: f.id, color: colorRaw, shape: shapeId)
        if let a = f.avatar, a.hasPrefix("data:image/") { return BotLook(shape: shapeId, colorId: cid, body: .photo(a)) }
        let fill = normalizeHex(colorRaw) ?? colorHex(cid, dark: dark)
        if shapeId == "crane" {
            let variant = cid == "black" ? "black" : "white"
            let tint = (cid == "black" || cid == "white") ? nil : fill
            return BotLook(shape: shapeId, colorId: cid, body: .crane(variant: variant, tintHex: tint))
        }
        return BotLook(shape: shapeId, colorId: cid, body: .plush(shape: shapeId, hex: fill))
    }
}

// MARK: Bots behind sidebar rows

public extension BotRow {
    var face: BotFace { BotFace(id: id, name: displayName, avatar: avatar, avatarShape: avatarShape, avatarColor: avatarColor) }
}

public enum SidebarFaces {
    /// Bots by their own id and by the role they map (`roleId`): a session row's role resolves to its Bot.
    public static func index(_ bots: [BotRow]) -> [String: BotFace] {
        var out: [String: BotFace] = [:]
        for b in bots { out[b.id] = b.face }
        for b in bots { if let r = b.roleId, !r.isEmpty { out[r] = b.face } }
        return out
    }

    /// Who a row is with: a session's Bot, or a room's members (first three).
    public static func faces(for t: ThreadRow, in index: [String: BotFace]) -> [BotFace] {
        if t.isRoom { return (t.members ?? []).prefix(3).map { index[$0] ?? BotFace(id: $0, name: $0) } }
        guard let r = t.role, let f = index[r] else { return [] }
        return [f]
    }
}
