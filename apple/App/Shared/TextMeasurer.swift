import Foundation
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Measures text height with TextKit 2, the same layout engine the rows draw with (NSTextView / UITextView created
/// with `usingTextLayoutManager: true`, zero insets and zero line-fragment padding), so a measured height matches
/// the drawn one. Not thread-safe: one instance per thread.
final class TextMeasurer {
    private let storage = NSTextContentStorage()
    private let layout = NSTextLayoutManager()
    private let container = NSTextContainer(size: CGSize(width: 100, height: CGFloat.greatestFiniteMagnitude))

    init() {
        container.lineFragmentPadding = 0
        layout.textContainer = container
        storage.addTextLayoutManager(layout)
    }

    func height(of text: NSAttributedString, width: CGFloat) -> CGFloat {
        container.size = CGSize(width: width, height: CGFloat.greatestFiniteMagnitude)
        storage.textStorage?.setAttributedString(text)
        layout.ensureLayout(for: layout.documentRange)
        return ceil(layout.usageBoundsForTextContainer.height)
    }
}
