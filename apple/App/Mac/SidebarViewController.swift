import AppKit
import CraneKit

/// Sessions and group chats, newest first, with running / approval state.
@MainActor
final class SidebarViewController: NSViewController, NSTableViewDataSource, NSTableViewDelegate {
    let model: ChatModel
    var onSelect: ((ThreadRow) -> Void)?
    var onNewSession: (() -> Void)?
    let tableView = NSTableView()
    private let scrollView = NSScrollView()
    private(set) var rows: [ThreadRow] = []
    private var suppress = false
    private static let cellId = NSUserInterfaceItemIdentifier("thread-cell")

    init(model: ChatModel) {
        self.model = model
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func loadView() {
        let root = NSView(frame: NSRect(x: 0, y: 0, width: 260, height: 800))
        let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("thread"))
        column.resizingMask = .autoresizingMask
        tableView.addTableColumn(column)
        tableView.headerView = nil
        tableView.style = .sourceList
        tableView.rowHeight = 30
        tableView.columnAutoresizingStyle = .lastColumnOnlyAutoresizingStyle
        tableView.dataSource = self
        tableView.delegate = self
        tableView.setAccessibilityIdentifier("sidebar")
        scrollView.documentView = tableView
        scrollView.hasVerticalScroller = true
        scrollView.drawsBackground = false

        let newButton = NSButton(title: "新会话", target: self, action: #selector(newClicked))
        newButton.bezelStyle = .rounded
        newButton.setAccessibilityIdentifier("new-session")
        for v in [scrollView, newButton] as [NSView] {
            v.translatesAutoresizingMaskIntoConstraints = false
            root.addSubview(v)
        }
        NSLayoutConstraint.activate([
            newButton.topAnchor.constraint(equalTo: root.safeAreaLayoutGuide.topAnchor, constant: 8),
            newButton.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 12),
            scrollView.topAnchor.constraint(equalTo: newButton.bottomAnchor, constant: 8),
            scrollView.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            scrollView.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            scrollView.bottomAnchor.constraint(equalTo: root.bottomAnchor),
        ])
        view = root
    }

    @objc private func newClicked() { onNewSession?() }

    func reload() {
        let selectedKey = tableView.selectedRow >= 0 && tableView.selectedRow < rows.count ? rows[tableView.selectedRow].key : nil
        rows = model.threads
        suppress = true
        tableView.reloadData()
        if let k = selectedKey, let i = rows.firstIndex(where: { $0.key == k }) {
            tableView.selectRowIndexes(IndexSet(integer: i), byExtendingSelection: false)
        }
        suppress = false
    }

    /// Selects a session the way a click does (used by the perf gate and by "new session").
    @discardableResult
    func select(path: String) -> ThreadRow? {
        guard let i = rows.firstIndex(where: { $0.sessionPath == path }) else { return nil }
        suppress = true
        tableView.selectRowIndexes(IndexSet(integer: i), byExtendingSelection: false)
        tableView.scrollRowToVisible(i)
        suppress = false
        return rows[i]
    }

    func numberOfRows(in tableView: NSTableView) -> Int { rows.count }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        let t = rows[row]
        let cell: NSTableCellView
        if let c = tableView.makeView(withIdentifier: Self.cellId, owner: nil) as? NSTableCellView {
            cell = c
        } else {
            cell = NSTableCellView()
            cell.identifier = Self.cellId
            let label = NSTextField(labelWithString: "")
            label.lineBreakMode = .byTruncatingTail
            label.translatesAutoresizingMaskIntoConstraints = false
            cell.addSubview(label)
            cell.textField = label
            NSLayoutConstraint.activate([
                label.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 6),
                label.trailingAnchor.constraint(equalTo: cell.trailingAnchor, constant: -6),
                label.centerYAnchor.constraint(equalTo: cell.centerYAnchor),
            ])
        }
        var title = t.displayTitle
        if t.isRoom { title = "# " + title }
        if (t.pendingApprovals ?? 0) > 0 { title = "◆ " + title } else if t.isRunning { title = "● " + title }
        cell.textField?.stringValue = title
        // NSTableCellView itself is not an accessibility element (it is skipped in the AX tree); its text field is,
        // so the per-thread identifier goes there.
        cell.textField?.setAccessibilityIdentifier("thread-\(t.displayTitle)")
        return cell
    }

    func tableViewSelectionDidChange(_ notification: Notification) {
        guard !suppress, tableView.selectedRow >= 0, tableView.selectedRow < rows.count else { return }
        onSelect?(rows[tableView.selectedRow])
    }
}
