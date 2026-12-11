import CraneKit
import Foundation
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Per-conversation cache of what each row draws and how tall it is at the current width. Rows are measured lazily
/// (only those about to be shown); every other row reports a cheap estimate until it is measured.
final class RowLayoutCache {
    private(set) var width: CGFloat = 0
    private var heights: [String: (sig: Int, h: CGFloat)] = [:]
    private var contents: [String: (sig: Int, s: NSAttributedString)] = [:]
    private let measurer: TextMeasurer
    private(set) var measuredCount = 0

    init(measurer: TextMeasurer) { self.measurer = measurer }

    /// Changes in length, status or detail invalidate a row (ids are stable while text grows).
    static func signature(_ i: TimelineItem) -> Int {
        var h = Hasher()
        h.combine(i.text.utf16.count)
        h.combine(i.detail?.utf16.count ?? -1)
        h.combine(i.ok)
        h.combine(i.isStreaming)
        h.combine(i.kind)
        return h.finalize()
    }

    /// Returns true when the width changed (all heights dropped).
    @discardableResult
    func setWidth(_ w: CGFloat) -> Bool {
        guard abs(w - width) > 0.5 else { return false }
        width = w
        heights.removeAll(keepingCapacity: true)
        return true
    }

    func content(_ item: TimelineItem) -> NSAttributedString {
        if item.isStreaming { return Theme.content(for: item) }
        let sig = Self.signature(item)
        if let c = contents[item.id], c.sig == sig { return c.s }
        let s = Theme.content(for: item)
        contents[item.id] = (sig, s)
        return s
    }

    func cachedHeight(_ item: TimelineItem) -> CGFloat? {
        guard let h = heights[item.id], h.sig == Self.signature(item) else { return nil }
        return h.h
    }

    @discardableResult
    func measure(_ item: TimelineItem) -> CGFloat {
        let text = content(item)
        let th = measurer.height(of: text, width: Theme.textWidth(for: item, rowWidth: width))
        let h = Theme.rowHeight(textHeight: th, kind: item.kind)
        heights[item.id] = (Self.signature(item), h)
        measuredCount += 1
        return h
    }

    func heightOrEstimate(_ item: TimelineItem) -> CGFloat {
        cachedHeight(item) ?? ceil(Theme.estimatedHeight(for: item, width: width))
    }

    func setHeight(_ h: CGFloat, for item: TimelineItem) {
        heights[item.id] = (Self.signature(item), h)
    }
}
