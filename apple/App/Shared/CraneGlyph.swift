import CraneKit
#if os(macOS)
import AppKit
#else
import UIKit
#endif

extension Glyph {
    private func stroke(_ context: CGContext, side: CGFloat, color: CGColor) {
        context.saveGState()
        context.scaleBy(x: side / 24, y: side / 24)
        context.setStrokeColor(color)
        context.setLineWidth(1.65)
        context.setLineCap(.round)
        context.setLineJoin(.round)
        draw(in: context)
        context.strokePath()
        context.restoreGState()
    }

    #if os(macOS)
    private static let inlineImages = Dictionary(uniqueKeysWithValues: allCases.map { mark in
        (mark, NSImage(size: NSSize(width: 14, height: 14), flipped: true) { rect in
            guard let context = NSGraphicsContext.current?.cgContext else { return false }
            mark.stroke(context, side: rect.width, color: NSColor.labelColor.cgColor)
            return true
        })
    })
    #else
    private func rendered(_ side: CGFloat, color: UIColor) -> UIImage {
        UIGraphicsImageRenderer(size: CGSize(width: side, height: side)).image {
            stroke($0.cgContext, side: side, color: color.cgColor)
        }
    }

    var actionImage: UIImage { rendered(21, color: .black).withRenderingMode(.alwaysTemplate) }

    // NSTextAttachment isn't a tinted UIImageView. Supply both appearances, not a baked black glyph.
    private static let inlineImages = Dictionary(uniqueKeysWithValues: allCases.map { mark in
        let asset = UIImageAsset()
        for style in [UIUserInterfaceStyle.light, .dark] {
            let traits = UITraitCollection(userInterfaceStyle: style)
            asset.register(mark.rendered(16, color: UIColor.label.resolvedColor(with: traits)), with: traits)
        }
        return (mark, asset)
    })
    #endif

    func inline() -> NSAttributedString {
        let attachment = NSTextAttachment()
        #if os(macOS)
        attachment.attachmentCell = NSTextAttachmentCell(imageCell: Self.inlineImages[self]!)
        #else
        attachment.image = Self.inlineImages[self]?.image(with: .current)
        attachment.bounds = CGRect(x: 0, y: -3, width: 16, height: 16)
        #endif
        return NSAttributedString(attachment: attachment)
    }

    static func tool(_ ok: Bool?) -> (mark: Glyph, status: String) {
        switch ok {
        case .some(true): return (.success, "成功")
        case .some(false): return (.failure, "失败")
        case nil: return (.waiting, "等待结果")
        }
    }
}

/// Derive the visible marks and spoken states together. Preserve both when a pinned row is handled.
struct ThreadTitle {
    let text = NSMutableAttributedString(string: "")
    let spoken: String

    init(_ thread: ThreadRow) {
        var marks: [(Glyph, String)] = []
        if thread.pinned == true { marks.append((.pin, "已置顶")) }
        if thread.settled == true { marks.append((.done, "已处理")) }
        if let count = thread.pendingApprovals, count > 0 { marks.append((.approval, "\(count) 项待审批")) }
        else if thread.isRunning { marks.append((.running, "运行中")) }
        if thread.isRoom { marks.append((.room, "群聊")) }
        spoken = ([thread.displayTitle] + marks.map { $0.1 }).joined(separator: "，")
        for (glyph, _) in marks {
            #if os(iOS)
            // UIKit has a dedicated status line. Keep its words and don't double its activity indicator.
            if glyph == .approval || glyph == .running { continue }
            #endif
            text.append(glyph.inline())
            text.append(NSAttributedString(string: " "))
        }
        text.append(NSAttributedString(string: thread.displayTitle))
    }
}
