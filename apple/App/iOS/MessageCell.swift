import CraneKit
import UIKit

/// One conversation row: a non-editable, selectable UITextView on TextKit 2. The streaming row only appends.
final class MessageCell: UITableViewCell {
    static let reuseId = "message-row"

    let textView = UITextView(usingTextLayoutManager: true)
    private let bubble = UIView()
    private(set) var rowId = ""
    private(set) var kind: TimelineItem.Kind = .assistant
    private(set) var liveCount = 0
    private var styler = StreamStyler()

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        selectionStyle = .none
        backgroundColor = .clear
        bubble.layer.cornerRadius = 12
        bubble.isHidden = true
        contentView.addSubview(bubble)
        textView.isEditable = false
        textView.isSelectable = true
        textView.isScrollEnabled = false
        textView.backgroundColor = .clear
        textView.textContainerInset = .zero
        textView.textContainer.lineFragmentPadding = 0
        textView.dataDetectorTypes = []
        textView.accessibilityIdentifier = "message-text"
        contentView.addSubview(textView)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func configure(_ item: TimelineItem, content: NSAttributedString) {
        rowId = item.id
        kind = item.kind
        textView.attributedText = content
        textView.accessibilityLabel = item.kind == .tool ? Glyph.tool(item.ok).status : nil
        if item.isStreaming {
            styler = StreamStyler()
            _ = styler.append(item.text)
            liveCount = (item.text as NSString).length
        } else {
            liveCount = 0
        }
        bubble.isHidden = item.kind != .user
        bubble.backgroundColor = Theme.userBubble
        accessibilityIdentifier = "row-\(item.kind.rawValue)"
        setNeedsLayout()
    }

    func appendLive(fullText: String) -> Bool {
        guard rowId == "live" else { return false }
        let full = fullText as NSString
        guard full.length > liveCount else { return true }
        let delta = full.substring(from: liveCount)
        let runs = styler.append(delta)
        let piece = Theme.attributed(delta: delta, runs: runs, base: liveCount)
        let storage = textView.textStorage
        storage.beginEditing()
        storage.append(piece)
        storage.endEditing()
        liveCount = full.length
        return true
    }

    func laidOutTextHeight() -> CGFloat {
        guard let lm = textView.textLayoutManager else { return 0 }
        lm.ensureLayout(for: lm.documentRange)
        return ceil(lm.usageBoundsForTextContainer.height)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let ins = Theme.textInsets(for: kind)
        textView.frame = contentView.bounds.insetBy(dx: ins.x, dy: ins.y)
        if kind == .user { bubble.frame = contentView.bounds.insetBy(dx: Theme.rowInsetX, dy: 3) }
    }
}
