import CraneKit
import UIKit

/// The conversation area on iPhone / iPad: UITableView with per-row estimated heights (UIKit then asks for the exact
/// height only of rows coming on screen), TextKit 2 cells, streaming coalesced to one update per display refresh.
@MainActor
final class ConversationViewController: UIViewController, UITableViewDataSource, UITableViewDelegate {
    let model: ChatModel
    private(set) var state: SessionState?
    private(set) var items: [TimelineItem] = []
    private var caches: [String: RowLayoutCache] = [:]
    private var cache: RowLayoutCache
    private let measurer = TextMeasurer()

    let tableView = UITableView(frame: .zero, style: .plain)
    let composer = UITextView()
    private let sendButton = UIButton(type: .system)
    private let bar = UIView()
    private let statusLabel = UILabel()
    private let steerButton = UIButton(type: .system)
    private let approvalBar = UIStackView()
    private let approvalLabel = UILabel()
    private let allowButton = UIButton(type: .system)
    private let denyButton = UIButton(type: .system)
    private lazy var approvalHeight = approvalBar.heightAnchor.constraint(equalToConstant: 0)
    private var shownApproval: PendingApproval?
    let clock = FrameClock()
    var keepClockRunning = false

    private var following = true
    private var structuralPending = false
    private var livePending = false
    private var updatedIds = Set<String>()
    private var flushQueued = false
    private var openToken = 0

    init(model: ChatModel) {
        self.model = model
        self.cache = RowLayoutCache(measurer: measurer)
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        tableView.dataSource = self
        tableView.delegate = self
        tableView.separatorStyle = .none
        tableView.allowsSelection = false
        tableView.keyboardDismissMode = .interactive
        tableView.register(MessageCell.self, forCellReuseIdentifier: MessageCell.reuseId)
        tableView.accessibilityIdentifier = "conversation"
        tableView.contentInsetAdjustmentBehavior = .automatic

        bar.backgroundColor = .secondarySystemBackground
        composer.font = .systemFont(ofSize: Theme.bodySize)
        composer.layer.cornerRadius = 8
        composer.backgroundColor = .systemBackground
        composer.accessibilityIdentifier = "composer"
        sendButton.setTitle("发送", for: .normal)
        sendButton.accessibilityIdentifier = "send"
        sendButton.addTarget(self, action: #selector(sendTapped), for: .touchUpInside)
        statusLabel.font = .systemFont(ofSize: 12)
        statusLabel.textColor = .secondaryLabel
        statusLabel.accessibilityIdentifier = "conversation-status"

        steerButton.setTitle("插话", for: .normal)
        steerButton.accessibilityIdentifier = "steer"
        steerButton.isHidden = true
        steerButton.addTarget(self, action: #selector(steerTapped), for: .touchUpInside)
        approvalLabel.numberOfLines = 2
        approvalLabel.font = .systemFont(ofSize: 14)
        approvalLabel.accessibilityIdentifier = "approval-summary"
        allowButton.setTitle("允许", for: .normal)
        allowButton.accessibilityIdentifier = "approval-allow"
        allowButton.addTarget(self, action: #selector(allowTapped), for: .touchUpInside)
        denyButton.setTitle("拒绝", for: .normal)
        denyButton.accessibilityIdentifier = "approval-deny"
        denyButton.addTarget(self, action: #selector(denyTapped), for: .touchUpInside)
        for v in [approvalLabel, allowButton, denyButton] as [UIView] { approvalBar.addArrangedSubview(v) }
        approvalBar.spacing = 10
        approvalBar.isLayoutMarginsRelativeArrangement = true
        approvalBar.directionalLayoutMargins = NSDirectionalEdgeInsets(top: 6, leading: 12, bottom: 6, trailing: 12)
        approvalBar.backgroundColor = UIColor.systemOrange.withAlphaComponent(0.14)
        approvalBar.isHidden = true
        approvalLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)

        for v in [tableView, approvalBar, bar, statusLabel] as [UIView] { v.translatesAutoresizingMaskIntoConstraints = false; view.addSubview(v) }
        for v in [composer, sendButton, steerButton] as [UIView] { v.translatesAutoresizingMaskIntoConstraints = false; bar.addSubview(v) }
        NSLayoutConstraint.activate([
            statusLabel.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 2),
            statusLabel.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            tableView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            tableView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            tableView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            tableView.bottomAnchor.constraint(equalTo: approvalBar.topAnchor),
            approvalBar.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            approvalBar.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            approvalBar.bottomAnchor.constraint(equalTo: bar.topAnchor),
            bar.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            bar.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            bar.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
            composer.topAnchor.constraint(equalTo: bar.topAnchor, constant: 8),
            composer.leadingAnchor.constraint(equalTo: steerButton.trailingAnchor, constant: 6),
            steerButton.leadingAnchor.constraint(equalTo: bar.leadingAnchor, constant: 8),
            steerButton.centerYAnchor.constraint(equalTo: composer.centerYAnchor),
            steerButton.widthAnchor.constraint(equalToConstant: 40),
            composer.bottomAnchor.constraint(equalTo: bar.bottomAnchor, constant: -8),
            composer.heightAnchor.constraint(equalToConstant: 40),
            sendButton.leadingAnchor.constraint(equalTo: composer.trailingAnchor, constant: 8),
            sendButton.trailingAnchor.constraint(equalTo: bar.trailingAnchor, constant: -12),
            sendButton.centerYAnchor.constraint(equalTo: composer.centerYAnchor),
            sendButton.widthAnchor.constraint(equalToConstant: 52),
        ])
        approvalsChanged()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        if cache.setWidth(rowWidth), !items.isEmpty {
            tableView.reloadData()
            if following { scrollToBottom() }
        }
    }

    private var rowWidth: CGFloat { max(200, tableView.bounds.width) }

    // MARK: opening

    func open(path: String, title: String) async throws {
        openToken += 1
        let token = openToken
        navigationItem.title = title
        statusLabel.text = state?.path == path ? "" : "正在载入…"
        let s = try await model.open(path: path)
        guard token == openToken else { return }
        show(s)
        statusLabel.text = ""
        approvalsChanged()
        await settle()
    }

    private func show(_ s: SessionState) {
        state = s
        if let c = caches[s.path] { cache = c } else { cache = RowLayoutCache(measurer: measurer); caches[s.path] = cache }
        view.layoutIfNeeded()
        cache.setWidth(rowWidth)
        items = s.items
        structuralPending = false
        livePending = false
        updatedIds.removeAll()
        premeasureBottom()
        tableView.reloadData()
        scrollToBottom()
    }

    private func premeasureBottom() {
        var acc: CGFloat = 0
        var r = items.count - 1
        let target = tableView.bounds.height * 2 + 200
        while r >= 0, acc < target {
            acc += cache.cachedHeight(items[r]) ?? cache.measure(items[r])
            r -= 1
        }
    }

    func jumpToEarliest() {
        guard !items.isEmpty else { return }
        following = false
        var acc: CGFloat = 0
        var r = 0
        let target = tableView.bounds.height * 2 + 200
        while r < items.count, acc < target {
            acc += cache.cachedHeight(items[r]) ?? cache.measure(items[r])
            r += 1
        }
        tableView.scrollToRow(at: IndexPath(row: 0, section: 0), at: .top, animated: false)
        tableView.layoutIfNeeded()
        tableView.scrollToRow(at: IndexPath(row: 0, section: 0), at: .top, animated: false)
    }

    func scrollToBottom() {
        following = true
        guard !items.isEmpty else { return }
        let last = IndexPath(row: items.count - 1, section: 0)
        tableView.scrollToRow(at: last, at: .bottom, animated: false)
        tableView.layoutIfNeeded()
        tableView.scrollToRow(at: last, at: .bottom, animated: false)
    }

    // MARK: sending

    @objc private func sendTapped() { Task { await sendCurrent() } }

    @objc private func steerTapped() { Task { await enqueueCurrent(steer: true) } }

    /// While a turn runs, 发送 becomes 排队 and 插话 hands the message to the running turn.
    func enqueueCurrent(steer: Bool) async {
        guard let s = state else { return }
        let text = composer.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        composer.text = ""
        do {
            try await model.enqueue(path: s.path, text: text, steer: steer)
            statusLabel.text = steer ? "已插话" : "已排队 \(s.queued)"
        } catch {
            composer.text = text
            statusLabel.text = "\(steer ? "插话" : "排队")失败：\(error.localizedDescription)"
        }
    }

    func sendCurrent() async {
        guard let s = state else { return }
        if s.sending || s.running { await enqueueCurrent(steer: false); return }
        let text = composer.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        composer.text = ""
        following = true
        setBusy(true)
        do {
            try await model.send(path: s.path, text: text)
        } catch {
            statusLabel.text = "发送失败：\(error.localizedDescription)"
        }
        flush()
        setBusy(false)
        approvalsChanged()
    }

    private func setBusy(_ busy: Bool) {
        sendButton.setTitle(busy ? "排队" : "发送", for: .normal)
        steerButton.isHidden = !busy
    }

    // MARK: approvals

    func approvalsChanged() {
        // On iPhone the first refresh arrives on the sidebar, before this view is pushed.
        guard isViewLoaded else { return }
        let pending = state.map { model.approvals(for: $0.path) } ?? []
        shownApproval = pending.first
        if let a = shownApproval {
            approvalLabel.text = "等待审批：\(a.summary)"
            approvalBar.isHidden = false
            approvalHeight.isActive = false
        } else {
            approvalBar.isHidden = true
            approvalHeight.isActive = true
        }
    }

    @objc private func allowTapped() { decide(true) }
    @objc private func denyTapped() { decide(false) }

    private func decide(_ allow: Bool) {
        guard let a = shownApproval else { return }
        Task {
            do { try await model.decide(a, allow: allow) } catch {
                statusLabel.text = "审批失败：\(error.localizedDescription)"
                await model.refreshApprovals()
            }
        }
    }

    // MARK: live updates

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
        if !clock.isRunning { clock.start() }
        clock.onFrame = { [weak self] in self?.flushFromClock() }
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
        var prefix = 0
        let m = min(old.count, newItems.count)
        while prefix < m, old[prefix].id == newItems[prefix].id { prefix += 1 }
        items = newItems
        let updated = updatedIds
        updatedIds.removeAll()
        if prefix == old.count - 1, newItems.count == old.count, old[prefix].id == "live", !newItems[prefix].isStreaming,
           newItems[prefix].kind == old[prefix].kind, newItems[prefix].text == old[prefix].text {
            if let h = cache.cachedHeight(old[prefix]) { cache.setHeight(h, for: newItems[prefix]) }
            else if cache.cachedHeight(newItems[prefix]) == nil { cache.measure(newItems[prefix]) }
            UIView.performWithoutAnimation {
                tableView.reloadRows(at: [IndexPath(row: prefix, section: 0)], with: .none)
            }
            if following { scrollToBottom() }
            return
        }
        // the streamed row becomes the final assistant row with the same text: it is already laid out at that height
        if prefix == old.count - 1, old[prefix].id == "live", prefix < newItems.count, !newItems[prefix].isStreaming,
           newItems[prefix].kind == old[prefix].kind, newItems[prefix].text == old[prefix].text,
           let h = cache.cachedHeight(old[prefix]) {
            cache.setHeight(h, for: newItems[prefix])
        }
        for r in prefix..<newItems.count where cache.cachedHeight(newItems[r]) == nil { cache.measure(newItems[r]) }
        var reload: [IndexPath] = []
        if !updated.isEmpty {
            for r in 0..<prefix where updated.contains(newItems[r].id) { cache.measure(newItems[r]); reload.append(IndexPath(row: r, section: 0)) }
        }
        UIView.performWithoutAnimation {
            tableView.performBatchUpdates {
                if old.count > prefix { tableView.deleteRows(at: (prefix..<old.count).map { IndexPath(row: $0, section: 0) }, with: .none) }
                if newItems.count > prefix { tableView.insertRows(at: (prefix..<newItems.count).map { IndexPath(row: $0, section: 0) }, with: .none) }
                if !reload.isEmpty { tableView.reloadRows(at: reload, with: .none) }
            }
        }
        if following { scrollToBottom() }
    }

    private func applyLive(_ newItems: [TimelineItem]) {
        items = newItems
        let row = items.count - 1
        guard row >= 0 else { return }
        let item = items[row]
        let ip = IndexPath(row: row, section: 0)
        if let cell = tableView.cellForRow(at: ip) as? MessageCell, cell.appendLive(fullText: item.text) {
            let h = Theme.rowHeight(textHeight: cell.laidOutTextHeight(), kind: item.kind)
            let old = cache.cachedHeight(item) ?? tableView.rectForRow(at: ip).height
            cache.setHeight(h, for: item)
            if abs(h - old) > 0.5 || abs(h - tableView.rectForRow(at: ip).height) > 0.5 {
                UIView.performWithoutAnimation {
                    tableView.beginUpdates()
                    tableView.endUpdates()
                }
                if following { tableView.scrollToRow(at: ip, at: .bottom, animated: false) }
            }
            // same line height: text storage already updated; skip scroll
        } else {
            cache.setHeight(cache.heightOrEstimate(item), for: item)
            if following { tableView.scrollToRow(at: ip, at: .bottom, animated: false) }
        }
    }

    // MARK: table

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { items.count }

    func tableView(_ tableView: UITableView, estimatedHeightForRowAt indexPath: IndexPath) -> CGFloat {
        guard indexPath.row < items.count else { return 44 }
        return cache.heightOrEstimate(items[indexPath.row])
    }

    func tableView(_ tableView: UITableView, heightForRowAt indexPath: IndexPath) -> CGFloat {
        guard indexPath.row < items.count else { return 44 }
        // Estimates for off-screen rows: measuring every row on reload (6k+) blows past the open-long gate.
        // Visible rows are measured in premeasureBottom / willDisplay.
        return cache.heightOrEstimate(items[indexPath.row])
    }

    func tableView(_ tableView: UITableView, willDisplay cell: UITableViewCell, forRowAt indexPath: IndexPath) {
        guard indexPath.row < items.count else { return }
        let item = items[indexPath.row]
        guard cache.cachedHeight(item) == nil else { return }
        let est = cache.heightOrEstimate(item)
        let h = cache.measure(item)
        if abs(h - est) > 0.5 {
            UIView.performWithoutAnimation {
                tableView.beginUpdates()
                tableView.endUpdates()
            }
        }
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: MessageCell.reuseId, for: indexPath) as! MessageCell
        let item = items[indexPath.row]
        cell.configure(item, content: cache.content(item))
        return cell
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        guard scrollView.isTracking || scrollView.isDragging || scrollView.isDecelerating else { return }
        let bottom = scrollView.contentOffset.y + scrollView.bounds.height - scrollView.adjustedContentInset.bottom
        following = bottom >= scrollView.contentSize.height - 24
    }

    func settle() async {
        view.layoutIfNeeded()
        await clock.nextFrame()
        await clock.nextFrame()
    }

    var lastRowText: String { items.last?.text ?? "" }
}
