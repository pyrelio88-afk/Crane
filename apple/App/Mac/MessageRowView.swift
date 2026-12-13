import AppKit
import CraneKit

/// One conversation row: a non-editable, selectable NSTextView on TextKit 2. The streaming row only ever appends
/// to its text storage, so text already on screen is not laid out again.
final class MessageRowView: NSTableCellView {
    static let reuseId = NSUserInterfaceItemIdentifier("message-row")

    let textView: NSTextView
    private let bubble = NSView()
    private(set) var rowId = ""
    private(set) var kind: TimelineItem.Kind = .assistant
    /// UTF-16 length already shown by the streaming row.
    private(set) var liveCount = 0
    private var styler = StreamStyler()

    override init(frame: NSRect) {
        textView = NSTextView(usingTextLayoutManager: true)
        super.init(frame: frame)
        identifier = Self.reuseId
        bubble.wantsLayer = true
        bubble.layer?.cornerRadius = 9
        bubble.isHidden = true
        addSubview(bubble)

        textView.isEditable = false
        textView.isSelectable = true
        textView.isRichText = true
        textView.drawsBackground = false
        textView.textContainerInset = .zero
        textView.isVerticallyResizable = false
        textView.isHorizontallyResizable = false
        textView.allowsUndo = false
        if let c = textView.textContainer {
            c.lineFragmentPadding = 0
            c.widthTracksTextView = true
            c.heightTracksTextView = false
            c.containerSize = NSSize(width: 100, height: CGFloat.greatestFiniteMagnitude)
        }
        textView.setAccessibilityIdentifier("message-text")
        addSubview(textView)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func configure(_ item: TimelineItem, content: NSAttributedString) {
        rowId = item.id
        kind = item.kind
        textView.textStorage?.setAttributedString(content)
        textView.setAccessibilityLabel(item.kind == .tool ? Glyph.tool(item.ok).status : nil)
        if item.isStreaming {
            styler = StreamStyler()
            _ = styler.append(item.text)
            liveCount = (item.text as NSString).length
        } else {
            liveCount = 0
        }
        bubble.isHidden = item.kind != .user
        bubble.layer?.backgroundColor = Theme.userBubble.cgColor
        setAccessibilityIdentifier("row-\(item.kind.rawValue)")
        needsLayout = true
    }

    /// Appends what the streaming text gained since the last frame; returns false when the row is not the live one.
    func appendLive(fullText: String) -> Bool {
        guard rowId == "live" else { return false }
        let full = fullText as NSString
        guard full.length > liveCount else { return true }
        let delta = full.substring(from: liveCount)
        let runs = styler.append(delta)
        let piece = Theme.attributed(delta: delta, runs: runs, base: liveCount)
        if let storage = textView.textStorage {
            storage.beginEditing()
            storage.append(piece)
            storage.endEditing()
        }
        liveCount = full.length
        return true
    }

    /// Height of the text as laid out now (TextKit 2 lays out only what was invalidated by the append).
    func laidOutTextHeight() -> CGFloat {
        guard let lm = textView.textLayoutManager else { return 0 }
        lm.ensureLayout(for: lm.documentRange)
        return ceil(lm.usageBoundsForTextContainer.height)
    }

    override func layout() {
        super.layout()
        let ins = Theme.textInsets(for: kind)
        textView.frame = bounds.insetBy(dx: ins.x, dy: ins.y)
        if kind == .user {
            bubble.frame = bounds.insetBy(dx: Theme.rowInsetX, dy: 3)
        }
    }
}
