import AppKit
import CraneKit

/// The conversation area: a view-based NSTableView whose rows are TextKit 2 text views.
/// - Heights are measured lazily (rows about to be shown, ±20 around the visible range) and cached per width;
///   other rows report an estimate. When a measured height replaces an estimate above the visible area, the
///   first visible row is kept where it was (anchoring), so the text the user reads never jumps.
/// - Streaming updates are coalesced to one per display refresh and only append to the last row's text storage.
@MainActor
final class ConversationViewController: NSViewController, NSTableViewDataSource, NSTableViewDelegate, NSTextViewDelegate {
    let model: ChatModel
    private(set) var state: SessionState?
    private(set) var items: [TimelineItem] = []
    private var caches: [String: RowLayoutCache] = [:]
    private var cache: RowLayoutCache
    private let measurer = TextMeasurer()

    let tableView = NSTableView()
    let scrollView = NSScrollView()
    private let titleLabel = NSTextField(labelWithString: "")
    private let statusLabel = NSTextField(labelWithString: "")
    private(set) var composer: NSTextView!
    private var composerScroll: NSScrollView!
    private let sendButton = NSButton(title: "发送", target: nil, action: nil)
    private let stopButton = NSButton(title: "停止", target: nil, action: nil)
    private let steerButton = NSButton(title: "插话", target: nil, action: nil)
    /// Pending approvals of the open session: what it wants to run, 允许 / 拒绝.
    private let approvalBar = NSStackView()
    private let approvalLabel = NSTextField(labelWithString: "")
    private let allowButton = NSButton(title: "允许", target: nil, action: nil)
    private let denyButton = NSButton(title: "拒绝", target: nil, action: nil)
    let clock = FrameClock()
    /// The perf gate keeps the display link running so frames are counted even when nothing streams.
    var keepClockRunning = false

    private var following = true
    private var programmaticScroll = 0
    private var adjusting = false
    private var structuralPending = false
    private var livePending = false
    private var updatedIds = Set<String>()
    private var flushQueued = false
    private var openToken = 0
    /// Sum of row heights (estimates or measured). Avoids `tableView.rect(ofRow:)` / `tile()` over 6k rows every stream frame.
    private var contentHeight: CGFloat = 0
    private var lastRowHeight: CGFloat = 0
    private var approvalHeight: NSLayoutConstraint!
    private var shownApproval: PendingApproval?

    init(model: ChatModel) {
        self.model = model
        self.cache = RowLayoutCache(measurer: measurer)
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    // MARK: view

    override func loadView() {
        let root = NSView(frame: NSRect(x: 0, y: 0, width: 1000, height: 800))

        titleLabel.font = .systemFont(ofSize: 15, weight: .semibold)
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.setAccessibilityIdentifier("conversation-title")
        statusLabel.font = .systemFont(ofSize: 12)
        statusLabel.textColor = .secondaryLabelColor
        statusLabel.setAccessibilityIdentifier("conversation-status")

        let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("message"))
        column.resizingMask = .autoresizingMask
        tableView.addTableColumn(column)
        tableView.headerView = nil
        tableView.style = .plain
        tableView.intercellSpacing = .zero
        tableView.selectionHighlightStyle = .none
        tableView.usesAutomaticRowHeights = false
        tableView.columnAutoresizingStyle = .lastColumnOnlyAutoresizingStyle
        tableView.backgroundColor = .textBackgroundColor
        tableView.allowsColumnReordering = false
        tableView.dataSource = self
        tableView.delegate = self
        tableView.setAccessibilityIdentifier("conversation")

        scrollView.documentView = tableView
        scrollView.hasVerticalScroller = true
        scrollView.autohidesScrollers = true
        scrollView.drawsBackground = true
        scrollView.backgroundColor = .textBackgroundColor
        scrollView.contentView.postsBoundsChangedNotifications = true
        NotificationCenter.default.addObserver(self, selector: #selector(boundsChanged(_:)),
                                               name: NSView.boundsDidChangeNotification, object: scrollView.contentView)

        composerScroll = NSTextView.scrollableTextView()
        composer = composerScroll.documentView as? NSTextView
        composer.isRichText = false
        composer.font = .systemFont(ofSize: Theme.bodySize)
        composer.allowsUndo = true
        composer.delegate = self
        composer.textContainerInset = NSSize(width: 6, height: 6)
        composer.setAccessibilityIdentifier("composer")
        composerScroll.borderType = .bezelBorder

        sendButton.bezelStyle = .rounded
        sendButton.target = self
        sendButton.action = #selector(sendClicked)
        sendButton.setAccessibilityIdentifier("send")
        stopButton.bezelStyle = .rounded
        stopButton.target = self
        stopButton.action = #selector(stopClicked)
        stopButton.isHidden = true
        stopButton.setAccessibilityIdentifier("stop")

        steerButton.bezelStyle = .rounded
        steerButton.target = self
        steerButton.action = #selector(steerClicked)
        steerButton.isHidden = true
        steerButton.toolTip = "把这条消息交给正在运行的这一轮"
        steerButton.setAccessibilityIdentifier("steer")

        approvalLabel.lineBreakMode = .byTruncatingMiddle
        approvalLabel.setAccessibilityIdentifier("approval-summary")
        approvalLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        for (b, id, sel) in [(allowButton, "approval-allow", #selector(allowClicked)), (denyButton, "approval-deny", #selector(denyClicked))] {
            b.bezelStyle = .rounded
            b.target = self
            b.action = sel
            b.setAccessibilityIdentifier(id)
        }
        allowButton.keyEquivalent = ""
        approvalBar.orientation = .horizontal
        approvalBar.spacing = 8
        approvalBar.edgeInsets = NSEdgeInsets(top: 6, left: 12, bottom: 6, right: 12)
        approvalBar.wantsLayer = true
        approvalBar.layer?.cornerRadius = 8
        approvalBar.layer?.backgroundColor = NSColor.systemOrange.withAlphaComponent(0.14).cgColor
        approvalBar.setViews([approvalLabel, allowButton, denyButton], in: .leading)
        approvalBar.isHidden = true
        approvalBar.setAccessibilityIdentifier("approval-bar")

        for v in [titleLabel, statusLabel, scrollView, approvalBar, composerScroll!, sendButton, stopButton, steerButton] as [NSView] {
            v.translatesAutoresizingMaskIntoConstraints = false
            root.addSubview(v)
        }
        NSLayoutConstraint.activate([
            titleLabel.topAnchor.constraint(equalTo: root.safeAreaLayoutGuide.topAnchor, constant: 10),
            titleLabel.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 16),
            titleLabel.trailingAnchor.constraint(lessThanOrEqualTo: statusLabel.leadingAnchor, constant: -8),
            statusLabel.firstBaselineAnchor.constraint(equalTo: titleLabel.firstBaselineAnchor),
            statusLabel.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -16),

            scrollView.topAnchor.constraint(equalTo: titleLabel.bottomAnchor, constant: 8),
            scrollView.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            scrollView.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            scrollView.bottomAnchor.constraint(equalTo: approvalBar.topAnchor, constant: -6),
            approvalBar.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 16),
            approvalBar.trailingAnchor.constraint(lessThanOrEqualTo: root.trailingAnchor, constant: -16),
            approvalBar.bottomAnchor.constraint(equalTo: composerScroll.topAnchor, constant: -6),

            composerScroll.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 16),
            composerScroll.trailingAnchor.constraint(equalTo: sendButton.leadingAnchor, constant: -8),
            composerScroll.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -12),
            composerScroll.heightAnchor.constraint(equalToConstant: 64),

            sendButton.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -16),
            sendButton.bottomAnchor.constraint(equalTo: composerScroll.bottomAnchor),
            sendButton.widthAnchor.constraint(equalToConstant: 72),
            stopButton.trailingAnchor.constraint(equalTo: sendButton.trailingAnchor),
            stopButton.bottomAnchor.constraint(equalTo: sendButton.topAnchor, constant: -6),
            stopButton.widthAnchor.constraint(equalToConstant: 72),
            steerButton.trailingAnchor.constraint(equalTo: stopButton.leadingAnchor, constant: -6),
            steerButton.bottomAnchor.constraint(equalTo: stopButton.bottomAnchor),
            steerButton.widthAnchor.constraint(equalToConstant: 72),
        ])
        approvalHeight = approvalBar.heightAnchor.constraint(equalToConstant: 0)
        approvalHeight.isActive = true
        view = root
    }

    override func viewDidLayout() {
        super.viewDidLayout()
        tableView.sizeLastColumnToFit()
        if cache.setWidth(rowWidth), !items.isEmpty {
            let anchor = following ? nil : currentAnchor()
            ensureMeasured(visibleWindow(margin: 10))
            recomputeContentHeight()
            withoutAnimation { tableView.noteHeightOfRows(withIndexesChanged: IndexSet(integersIn: 0..<items.count)) }
            restore(anchor)
        }
    }

    private var rowWidth: CGFloat { max(200, scrollView.contentSize.width) }

    // MARK: opening

    /// Loads (or incrementally re-syncs) a session and shows it at its newest row.
    func open(path: String, title: String) async throws {
        openToken += 1
        let token = openToken
        titleLabel.stringValue = title
        titleLabel.setAccessibilityValue(title)
        statusLabel.stringValue = state?.path == path ? "" : "正在载入…"
        let s = try await model.open(path: path)
        guard token == openToken else { return }
        show(s)
        statusLabel.stringValue = s.running ? "运行中" : ""
        await settle()
    }

    private func show(_ s: SessionState) {
        state = s
        if let c = caches[s.path] { cache = c } else { cache = RowLayoutCache(measurer: measurer); caches[s.path] = cache }
        cache.setWidth(rowWidth)
        items = s.items
        structuralPending = false
        livePending = false
        updatedIds.removeAll()
        following = true
        premeasureBottom()
        recomputeContentHeight()
        tableView.reloadData()
        scrollToBottom()
        ensureAround()
        updateButtons()
        approvalsChanged()
    }

    private func recomputeContentHeight() {
        var sum: CGFloat = 0
        for it in items { sum += cache.heightOrEstimate(it) }
        contentHeight = sum
        lastRowHeight = items.last.map { cache.heightOrEstimate($0) } ?? 0
    }

    /// Measures the newest rows that fill the viewport (plus a screen of overscan) before the table is reloaded.
    private func premeasureBottom() {
        var acc: CGFloat = 0
        var r = items.count - 1
        let target = scrollView.contentView.bounds.height * 2 + 200
        while r >= 0, acc < target {
            acc += cache.cachedHeight(items[r]) ?? cache.measure(items[r])
            r -= 1
        }
    }

    func jumpToEarliest() {
        guard !items.isEmpty else { return }
        let t0 = CACurrentMediaTime()
        defer { lastJumpNote = "total \(Int((CACurrentMediaTime() - t0) * 1000)) ms; " + lastJumpNote }
        following = false
        var acc: CGFloat = 0
        var r = 0
        var changed = IndexSet()
        let target = scrollView.contentView.bounds.height * 2 + 200
        while r < items.count, acc < target {
            if let h = cache.cachedHeight(items[r]) { acc += h } else {
                let est = cache.heightOrEstimate(items[r])
                let h = cache.measure(items[r])
                if abs(h - est) > 0.5 { changed.insert(r) }
                acc += h
            }
            r += 1
        }
        let t1 = CACurrentMediaTime()
        if !changed.isEmpty { withoutAnimation { tableView.noteHeightOfRows(withIndexesChanged: changed) } }
        let t2 = CACurrentMediaTime()
        scroll(toY: 0)
        let t3 = CACurrentMediaTime()
        lastJumpNote = "measured \(r) rows (\(changed.count) changed), note \(Int((t2 - t1) * 1000)) ms, scroll \(Int((t3 - t2) * 1000)) ms"
    }

    /// Where the last jump spent its time (perf diagnostics).
    var lastJumpNote = ""

    // MARK: sending

    @objc private func sendClicked() { Task { await sendCurrent() } }

    @objc private func stopClicked() {
        guard let s = state else { return }
        Task { await model.cancel(path: s.path) }
    }

    @objc private func steerClicked() { Task { await enqueueCurrent(steer: true) } }

    /// While a turn runs, 发送 becomes 排队 (after this turn) and 插话 hands the message to the running turn.
    func enqueueCurrent(steer: Bool) async {
        guard let s = state else { return }
        let text = composer.string.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        composer.string = ""
        do {
            try await model.enqueue(path: s.path, text: text, steer: steer)
            statusLabel.stringValue = steer ? "已插话" : "运行中 · 已排队 \(s.queued)"
        } catch {
            composer.string = text
            statusLabel.stringValue = "\(steer ? "插话" : "排队")失败：\(error.localizedDescription)"
        }
    }

    /// Sends what the composer holds; returns when the turn ended.
    func sendCurrent() async {
        guard let s = state else { return }
        if s.sending || s.running { await enqueueCurrent(steer: false); return }
        let text = composer.string.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        composer.string = ""
        following = true
        updateButtons(sending: true)
        // a streaming turn keeps the app out of App Nap even when its window is in the background
        let activity = ProcessInfo.processInfo.beginActivity(options: .userInitiated, reason: "Crane 正在接收回复")
        defer { ProcessInfo.processInfo.endActivity(activity) }
        do {
            try await model.send(path: s.path, text: text)
        } catch {
            statusLabel.stringValue = "发送失败：\(error.localizedDescription)"
        }
        flush()
        updateButtons()
        approvalsChanged()
    }

    private func updateButtons(sending: Bool? = nil) {
        let busy = sending ?? (state?.running ?? false)
        sendButton.title = busy ? "排队" : "发送"
        stopButton.isHidden = !busy
        steerButton.isHidden = !busy
    }

    // MARK: approvals

    /// Shows the open session's first pending approval (Core asks one at a time per turn).
    func approvalsChanged() {
        let pending = state.map { model.approvals(for: $0.path) } ?? []
        shownApproval = pending.first
        if let a = shownApproval {
            approvalLabel.stringValue = "等待审批：\(a.summary)" + (pending.count > 1 ? "（还有 \(pending.count - 1) 项）" : "")
            approvalBar.isHidden = false
            approvalHeight.isActive = false
        } else {
            approvalBar.isHidden = true
            approvalHeight.isActive = true
        }
    }

    @objc private func allowClicked() { decide(true) }
    @objc private func denyClicked() { decide(false) }

    private func decide(_ allow: Bool) {
        guard let a = shownApproval else { return }
        allowButton.isEnabled = false
        denyButton.isEnabled = false
        Task {
            do { try await model.decide(a, allow: allow) } catch {
                statusLabel.stringValue = "审批失败：\(error.localizedDescription)"
                await model.refreshApprovals()
            }
            allowButton.isEnabled = true
            denyButton.isEnabled = true
        }
    }

    func textView(_ textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        guard textView === composer, commandSelector == #selector(NSResponder.insertNewline(_:)) else { return false }
        if NSApp.currentEvent?.modifierFlags.contains(.shift) == true { return false }
        sendClicked()
        return true
    }

    // MARK: live updates

    /// Called by the model for every applied event; work is deferred to the next display refresh.
    func timelineChanged(_ s: SessionState, _ change: TimelineChange) {
        guard s === state else { return }
        let n = s.items.count
        guard n > 0 else { structuralPending = true; return }
        let liveOnly = change.inserted.isEmpty && change.removed.isEmpty && !change.reset
            && change.updated == IndexSet(integer: n - 1) && s.items.last?.id == "live"
            && items.count == n && items.last?.id == "live"
        if liveOnly && !structuralPending {
            livePending = true
        } else {
            structuralPending = true
            for i in change.updated where i < n { updatedIds.insert(s.items[i].id) }
        }
        requestFlush()
    }

    private func requestFlush() {
        if !clock.isRunning { clock.start(on: view) }
        clock.onFrame = { [weak self] in self?.flushFromClock() }
        if !clock.isRunning, !flushQueued {
            flushQueued = true
            DispatchQueue.main.async { [weak self] in self?.flushQueued = false; self?.flush() }
        }
    }

    private func flushFromClock() {
        flush()
        if !keepClockRunning, !(state?.running ?? false), !structuralPending, !livePending { clock.stop() }
    }

    func flush() {
        guard let s = state else { return }
        if structuralPending {
            structuralPending = false
            livePending = false
            let t0 = CACurrentMediaTime()
            applyStructural(s.items)
            clock.note += "structural(\(Int((CACurrentMediaTime() - t0) * 1000)) ms, rows \(items.count)) "
        } else if livePending {
            livePending = false
            let t0 = CACurrentMediaTime()
            applyLive(s.items)
            clock.note += "live(\(Int((CACurrentMediaTime() - t0) * 1000)) ms, len \(items.last?.text.utf16.count ?? 0)) "
        }
    }

    private func applyStructural(_ newItems: [TimelineItem]) {
        let old = items
        let anchor = following ? nil : currentAnchor()
        var prefix = 0
        let m = min(old.count, newItems.count)
        while prefix < m, old[prefix].id == newItems[prefix].id { prefix += 1 }
        items = newItems
        let updated = updatedIds
        updatedIds.removeAll()
        // Streaming row → final assistant row with the same text: keep the laid-out height and reload in place
        // (remove+insert over 6k rows was a 100–200 ms structural frame at end of stream).
        if prefix == old.count - 1, newItems.count == old.count, old[prefix].id == "live", !newItems[prefix].isStreaming,
           newItems[prefix].kind == old[prefix].kind, newItems[prefix].text == old[prefix].text {
            if let h = cache.cachedHeight(old[prefix]) { cache.setHeight(h, for: newItems[prefix]) }
            else if cache.cachedHeight(newItems[prefix]) == nil { cache.measure(newItems[prefix]) }
            lastRowHeight = cache.heightOrEstimate(newItems[prefix])
            withoutAnimation {
                tableView.reloadData(forRowIndexes: IndexSet(integer: prefix), columnIndexes: IndexSet(integer: 0))
            }
            restore(anchor)
            statusLabel.stringValue = (state?.running ?? false) ? "运行中" : ""
            return
        }
        // the streamed row becomes the final assistant row with the same text: it is already laid out at that height
        if prefix == old.count - 1, old[prefix].id == "live", prefix < newItems.count, !newItems[prefix].isStreaming,
           newItems[prefix].kind == old[prefix].kind, newItems[prefix].text == old[prefix].text,
           let h = cache.cachedHeight(old[prefix]) {
            cache.setHeight(h, for: newItems[prefix])
        }
        // rows that are new or replaced: measure before the table asks for their heights
        for r in prefix..<newItems.count where cache.cachedHeight(newItems[r]) == nil { cache.measure(newItems[r]) }
        var reload = IndexSet()
        if !updated.isEmpty {
            for r in 0..<prefix where updated.contains(newItems[r].id) {
                cache.measure(newItems[r])
                reload.insert(r)
            }
        }
        withoutAnimation {
            tableView.beginUpdates()
            if old.count > prefix { tableView.removeRows(at: IndexSet(integersIn: prefix..<old.count), withAnimation: []) }
            if newItems.count > prefix { tableView.insertRows(at: IndexSet(integersIn: prefix..<newItems.count), withAnimation: []) }
            tableView.endUpdates()
            if !reload.isEmpty {
                tableView.reloadData(forRowIndexes: reload, columnIndexes: IndexSet(integer: 0))
                tableView.noteHeightOfRows(withIndexesChanged: reload)
            }
        }
        recomputeContentHeight()
        restore(anchor)
        statusLabel.stringValue = (state?.running ?? false) ? "运行中" : ""
    }

    private func applyLive(_ newItems: [TimelineItem]) {
        items = newItems
        let row = items.count - 1
        guard row >= 0 else { return }
        let item = items[row]
        let previous = lastRowHeight
        if let cell = tableView.view(atColumn: 0, row: row, makeIfNecessary: false) as? MessageRowView,
           cell.appendLive(fullText: item.text) {
            // Full TextKit ensureLayout on a multi-k char row spikes past 33 ms; estimate most frames and
            // only measure when the text gained a newline or grew enough that a wrap is likely.
            let measureNow = item.text.hasSuffix("\n") || item.text.utf16.count % 120 < 12 || previous < 1
            let textH = measureNow ? cell.laidOutTextHeight()
                : max(0, previous - Theme.textInsets(for: item.kind).y * 2)
            let h = measureNow ? Theme.rowHeight(textHeight: textH, kind: item.kind)
                : max(previous, Theme.rowHeight(textHeight: CGFloat(Theme.estimate.height(of: item.text, width: Double(Theme.textWidth(for: item, rowWidth: rowWidth)))), kind: item.kind))
            cache.setHeight(h, for: item)
            lastRowHeight = h
            if h - previous > 12 {  // ≥ ~half a line before asking NSTableView to reflow 6k rows
                contentHeight += h - previous
                withoutAnimation { tableView.noteHeightOfRows(withIndexesChanged: IndexSet(integer: row)) }
                if following { scrollToBottom() }
            } else if h > previous {
                contentHeight += h - previous
                // Grow the document without a full noteHeight pass (expensive with 6k rows).
                if tableView.frame.height < contentHeight {
                    var f = tableView.frame
                    f.size.height = contentHeight
                    tableView.frame = f
                }
                if following { scrollToBottom() }
            }
        } else {
            // not on screen (the user is reading further up): remember an estimate; it is measured when shown
            let h = cache.heightOrEstimate(item)
            cache.setHeight(h, for: item)
            if abs(h - previous) > 0.5 {
                contentHeight += h - previous
                lastRowHeight = h
                withoutAnimation { tableView.noteHeightOfRows(withIndexesChanged: IndexSet(integer: row)) }
            } else {
                lastRowHeight = h
            }
            if following { scrollToBottom() }
        }
    }

    // MARK: table

    func numberOfRows(in tableView: NSTableView) -> Int { items.count }

    func tableView(_ tableView: NSTableView, heightOfRow row: Int) -> CGFloat {
        guard row < items.count else { return 1 }
        return cache.heightOrEstimate(items[row])
    }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        guard row < items.count else { return nil }
        let item = items[row]
        let cell = (tableView.makeView(withIdentifier: MessageRowView.reuseId, owner: nil) as? MessageRowView) ?? MessageRowView(frame: .zero)
        cell.configure(item, content: cache.content(item))
        if cache.cachedHeight(item) == nil { DispatchQueue.main.async { [weak self] in self?.ensureAround() } }
        return cell
    }

    func tableView(_ tableView: NSTableView, shouldSelectRow row: Int) -> Bool { false }

    // MARK: scrolling and anchoring

    @objc private func boundsChanged(_ note: Notification) {
        if programmaticScroll > 0 { return }
        following = isAtBottom
        ensureAround()
    }

    /// Measures rows within 20 of the visible range that still use an estimate, keeping the view anchored.
    private func ensureAround() {
        guard !adjusting, !items.isEmpty else { return }
        adjusting = true
        defer { adjusting = false }
        let anchor = following ? nil : currentAnchor()
        let changed = ensureMeasured(visibleWindow(margin: 20))
        guard !changed.isEmpty else { return }
        withoutAnimation { tableView.noteHeightOfRows(withIndexesChanged: changed) }
        restore(anchor)
    }

    @discardableResult
    private func ensureMeasured(_ range: Range<Int>) -> IndexSet {
        var changed = IndexSet()
        for r in range where cache.cachedHeight(items[r]) == nil {
            let est = cache.heightOrEstimate(items[r])
            let h = cache.measure(items[r])
            if abs(h - est) > 0.5 {
                changed.insert(r)
                contentHeight += h - est
                if r == items.count - 1 { lastRowHeight = h }
            }
        }
        return changed
    }

    private func visibleWindow(margin: Int) -> Range<Int> {
        guard !items.isEmpty else { return 0..<0 }
        let vis = tableView.rows(in: scrollView.contentView.bounds)
        let lo = max(0, vis.location - margin)
        let hi = min(items.count, max(vis.location + vis.length, lo) + margin)
        return lo..<max(lo, hi)
    }

    private var documentHeight: CGFloat { contentHeight }

    private var isAtBottom: Bool {
        scrollView.contentView.bounds.maxY >= contentHeight - 24
    }

    private func currentAnchor() -> (row: Int, offset: CGFloat)? {
        let visible = scrollView.contentView.bounds
        let r = tableView.rows(in: visible)
        guard r.length > 0 else { return nil }
        return (r.location, visible.minY - tableView.rect(ofRow: r.location).minY)
    }

    private func restore(_ anchor: (row: Int, offset: CGFloat)?) {
        if following { scrollToBottom(); return }
        guard let a = anchor, a.row < items.count else { return }
        scroll(toY: tableView.rect(ofRow: a.row).minY + a.offset)
    }

    func scrollToBottom() {
        following = true
        scroll(toY: .greatestFiniteMagnitude)
    }

    private func scroll(toY y: CGFloat) {
        programmaticScroll += 1
        defer { programmaticScroll -= 1 }
        // Do not call tableView.tile() here: with thousands of rows it walks the height cache every stream frame.
        let maxY = max(0, contentHeight - scrollView.contentView.bounds.height)
        scrollView.contentView.scroll(to: NSPoint(x: 0, y: min(max(0, y), maxY)))
        scrollView.reflectScrolledClipView(scrollView.contentView)
    }

    private func withoutAnimation(_ body: () -> Void) {
        NSAnimationContext.beginGrouping()
        NSAnimationContext.current.duration = 0
        NSAnimationContext.current.allowsImplicitAnimation = false
        body()
        NSAnimationContext.endGrouping()
    }

    /// Lays out and draws now, then waits two display refreshes (the web bench waits two animation frames).
    func settle() async {
        view.layoutSubtreeIfNeeded()
        view.displayIfNeeded()
        await clock.nextFrame()
        await clock.nextFrame()
    }

    var lastRowText: String { items.last?.text ?? "" }
}
