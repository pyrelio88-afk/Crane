import CraneKit
import Foundation
#if os(macOS)
import AppKit
typealias PFont = NSFont
typealias PColor = NSColor
#else
import UIKit
typealias PFont = UIFont
typealias PColor = UIColor
#endif

/// Fonts, colors and paddings of the conversation area, shared by the AppKit and UIKit shells so measured heights
/// (TextMeasurer) and drawn heights (the row's text view) always use the same attributes.
enum Theme {
    #if os(macOS)
    static let bodySize: CGFloat = 14
    static let label = NSColor.labelColor
    static let secondary = NSColor.secondaryLabelColor
    static let codeBackground = NSColor.quaternaryLabelColor.withAlphaComponent(0.08)
    static let userBubble = NSColor.controlAccentColor.withAlphaComponent(0.10)
    static let errorColor = NSColor.systemRed
    #else
    static let bodySize: CGFloat = 16
    static let label = UIColor.label
    static let secondary = UIColor.secondaryLabel
    static let codeBackground = UIColor.tertiarySystemFill
    static let userBubble = UIColor.tintColor.withAlphaComponent(0.12)
    static let errorColor = UIColor.systemRed
    #endif

    /// Horizontal and vertical padding around a row's text (the text view is inset by these).
    static let rowInsetX: CGFloat = 16
    static let rowInsetY: CGFloat = 7
    static let bubbleInsetX: CGFloat = 10

    static let bodyFont = PFont.systemFont(ofSize: bodySize)
    static let strongFont = PFont.systemFont(ofSize: bodySize, weight: .semibold)
    static let monoFont = PFont.monospacedSystemFont(ofSize: bodySize - 1.5, weight: .regular)
    static let smallFont = PFont.systemFont(ofSize: bodySize - 2)
    static let smallMono = PFont.monospacedSystemFont(ofSize: bodySize - 3, weight: .regular)

    static let paragraph: NSParagraphStyle = {
        let p = NSMutableParagraphStyle()
        p.lineSpacing = 2
        p.paragraphSpacing = 2
        return p
    }()

    static let estimate = HeightEstimate(fontSize: Double(bodySize), lineHeight: Double(ceil(bodySize * 1.35)),
                                         verticalPadding: Double(rowInsetY * 2))

    static func font(_ style: TextStyle) -> PFont {
        switch style {
        case .body, .listMarker: return bodyFont
        case .quote: return bodyFont
        case .strong: return strongFont
        case .heading(let level): return PFont.systemFont(ofSize: bodySize + CGFloat(max(0, 4 - level)) * 2, weight: .semibold)
        case .inlineCode, .codeBlock, .fence: return monoFont
        }
    }

    static func attributes(_ style: TextStyle) -> [NSAttributedString.Key: Any] {
        var a: [NSAttributedString.Key: Any] = [.font: font(style), .foregroundColor: label, .paragraphStyle: paragraph]
        switch style {
        case .codeBlock, .inlineCode: a[.backgroundColor] = codeBackground
        case .fence, .quote, .listMarker: a[.foregroundColor] = secondary
        default: break
        }
        return a
    }

    static func attributed(_ r: RenderedText) -> NSAttributedString {
        let s = NSMutableAttributedString(string: r.string, attributes: attributes(.body))
        for run in r.runs where run.style != .body {
            s.addAttributes(attributes(run.style), range: NSRange(location: run.location, length: run.length))
        }
        return s
    }

    /// `delta` styled by `runs` whose offsets continue at `base` (StreamStyler output).
    static func attributed(delta: String, runs: [StyledRun], base: Int) -> NSAttributedString {
        let s = NSMutableAttributedString(string: delta, attributes: attributes(.body))
        let n = s.length
        for run in runs where run.style != .body {
            let loc = run.location - base
            guard loc >= 0, loc < n else { continue }
            s.addAttributes(attributes(run.style), range: NSRange(location: loc, length: min(run.length, n - loc)))
        }
        return s
    }

    /// What a row draws, built once per (row id, text) and cached by the conversation view.
    static func content(for item: TimelineItem) -> NSAttributedString {
        switch item.kind {
        case .user, .assistant:
            if item.isStreaming {
                var styler = StreamStyler()
                let runs = styler.append(item.text)
                return attributed(delta: item.text, runs: runs, base: 0)
            }
            return attributed(MarkdownLite.render(item.text.isEmpty ? " " : item.text))
        case .tool:
            let result = Glyph.tool(item.ok)
            var line = " \(item.text)"
            if let m = item.meta, !m.isEmpty { line += "  \(m)" }
            let s = NSMutableAttributedString(attributedString: result.mark.inline())
            s.append(NSAttributedString(string: line, attributes: [.font: smallMono, .foregroundColor: secondary, .paragraphStyle: paragraph]))
            if let d = item.detail, !d.isEmpty {
                let firstLines = d.split(separator: "\n", maxSplits: 3, omittingEmptySubsequences: false).prefix(3).joined(separator: "\n")
                s.append(NSAttributedString(string: "\n" + firstLines, attributes: [.font: smallMono, .foregroundColor: secondary, .paragraphStyle: paragraph]))
            }
            return s
        case .approval, .notice:
            return NSAttributedString(string: item.text, attributes: [.font: smallFont, .foregroundColor: secondary, .paragraphStyle: paragraph])
        case .error:
            return NSAttributedString(string: item.text, attributes: [.font: bodyFont, .foregroundColor: errorColor, .paragraphStyle: paragraph])
        }
    }

    static func estimatedHeight(for item: TimelineItem, width: CGFloat) -> CGFloat {
        switch item.kind {
        case .tool: return CGFloat(Theme.estimate.lineHeight * 1.0 + (item.detail == nil ? 0 : 3 * Theme.estimate.lineHeight * 0.8)) + rowInsetY * 2
        case .approval, .notice: return CGFloat(Theme.estimate.lineHeight) + rowInsetY * 2
        default: return CGFloat(Theme.estimate.height(of: item.text, width: Double(textWidth(for: item, rowWidth: width))))
        }
    }

    /// Where a row's text view sits inside the row (user rows sit in a bubble).
    static func textInsets(for kind: TimelineItem.Kind) -> (x: CGFloat, y: CGFloat) {
        kind == .user ? (rowInsetX + bubbleInsetX, rowInsetY + 4) : (rowInsetX, rowInsetY)
    }

    static func rowHeight(textHeight: CGFloat, kind: TimelineItem.Kind) -> CGFloat {
        ceil(textHeight + textInsets(for: kind).y * 2)
    }

    /// Width the row's text view gets inside a row of `rowWidth`.
    static func textWidth(for item: TimelineItem, rowWidth: CGFloat) -> CGFloat {
        max(40, rowWidth - textInsets(for: item.kind).x * 2)
    }
}
