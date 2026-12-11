import Foundation

/// A cheap first guess at a message's height, used for rows not yet measured with TextKit (the list asks for every
/// row's height up front; measuring 5 000 rows of real text before showing anything would block opening).
public struct HeightEstimate: Sendable {
    public var fontSize: Double
    public var lineHeight: Double
    /// Average advance of mixed Chinese / Latin text, as a fraction of the font size.
    public var averageAdvance: Double = 0.78
    public var verticalPadding: Double

    public init(fontSize: Double, lineHeight: Double, verticalPadding: Double) {
        self.fontSize = fontSize; self.lineHeight = lineHeight; self.verticalPadding = verticalPadding
    }

    public func height(utf16Count: Int, newlines: Int, width: Double) -> Double {
        let perLine = Swift.max(8, (width / (fontSize * averageAdvance)).rounded(.down))
        let paragraphs = Double(newlines + 1)
        let wrapped = Swift.max(paragraphs, (Double(utf16Count) / perLine).rounded(.up) + paragraphs * 0.5)
        return (wrapped * lineHeight + verticalPadding).rounded(.up)
    }

    public func height(of text: String, width: Double) -> Double {
        var n = 0, lines = 0
        for u in text.utf16 { n += 1; if u == 10 { lines += 1 } }
        return height(utf16Count: n, newlines: lines, width: width)
    }
}
