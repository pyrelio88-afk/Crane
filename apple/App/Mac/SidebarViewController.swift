import AppKit
import CraneKit

/// Sessions and group chats: pinned first, handled last, newest first inside each; search over title and last
/// line; right-click to pin, mark handled, rename or delete.
@MainActor
final class SidebarViewController: NSViewController, NSTableViewDataSource, NSTableViewDelegate, NSSearchFieldDelegate, NSMenuDelegate {
    let model: ChatModel
    var onSelect: ((ThreadRow) -> Void)?
    var onNewSession: (() -> Void)?
    /// A thread the user deleted (the conversation view closes it if it is open).
    var onDeleted: ((ThreadRow) -> Void)?
    let tableView = NSTableView()
    private let scrollView = NSScrollView()
    let searchField = NSSearchField()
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
        let menu = NSMenu()
        menu.delegate = self
        tableView.menu = menu
        scrollView.documentView = tableView
        scrollView.hasVerticalScroller = true
        scrollView.drawsBackground = false

        searchField.placeholderString = "搜索会话"
        searchField.delegate = self
        searchField.sendsSearchStringImmediately = true
        searchField.setAccessibilityIdentifier("sidebar-search")

        let newButton = NSButton(title: "新会话", target: self, action: #selector(newClicked))
        newButton.bezelStyle = .rounded
        newButton.setAccessibilityIdentifier("new-session")
        for v in [scrollView, newButton, searchField] as [NSView] {
            v.translatesAutoresizingMaskIntoConstraints = false
            root.addSubview(v)
        }
        NSLayoutConstraint.activate([
            newButton.topAnchor.constraint(equalTo: root.safeAreaLayoutGuide.topAnchor, constant: 8),
            newButton.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 12),
            searchField.topAnchor.constraint(equalTo: newButton.bottomAnchor, constant: 8),
            searchField.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 10),
            searchField.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -10),
            scrollView.topAnchor.constraint(equalTo: searchField.bottomAnchor, constant: 6),
            scrollView.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            scrollView.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            scrollView.bottomAnchor.constraint(equalTo: root.bottomAnchor),
        ])
        view = root
    }

    @objc private func newClicked() { onNewSession?() }

    func controlTextDidChange(_ obj: Notification) { reload() }

    func reload() {
        let selectedKey = tableView.selectedRow >= 0 && tableView.selectedRow < rows.count ? rows[tableView.selectedRow].key : nil
        rows = SidebarFilter.arrange(model.threads, query: isViewLoaded ? searchField.stringValue : "")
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
        cell.textField?.stringValue = Self.decoratedTitle(t)
        cell.textField?.textColor = t.settled == true ? .secondaryLabelColor : .labelColor
        // NSTableCellView itself is not an accessibility element (it is skipped in the AX tree); its text field is,
        // so the per-thread identifier goes there.
        cell.textField?.setAccessibilityIdentifier("thread-\(t.displayTitle)")
        return cell
    }

    static func decoratedTitle(_ t: ThreadRow) -> String {
        var title = t.displayTitle
        if t.isRoom { title = "# " + title }
        if (t.pendingApprovals ?? 0) > 0 { title = "◆ " + title } else if t.isRunning { title = "● " + title }
        if t.pinned == true { title = "📌 " + title }
        if t.settled == true { title += " ✓" }
        return title
    }

    func tableViewSelectionDidChange(_ notification: Notification) {
        guard !suppress, tableView.selectedRow >= 0, tableView.selectedRow < rows.count else { return }
        onSelect?(rows[tableView.selectedRow])
    }

    // MARK: context menu

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let r = tableView.clickedRow
        guard r >= 0, r < rows.count else { return }
        let t = rows[r]
        func item(_ title: String, _ id: String, _ action: Selector) {
            let i = NSMenuItem(title: title, action: action, keyEquivalent: "")
            i.target = self
            i.representedObject = t.key
            i.setAccessibilityIdentifier(id)
            menu.addItem(i)
        }
        item(t.pinned == true ? "取消置顶" : "置顶", "menu-pin", #selector(togglePin(_:)))
        item(t.settled == true ? "标为未处理" : "标为已处理", "menu-settle", #selector(toggleSettled(_:)))
        menu.addItem(.separator())
        item("重命名…", "menu-rename", #selector(rename(_:)))
        item("删除…", "menu-delete", #selector(delete(_:)))
    }

    private func thread(_ sender: Any?) -> ThreadRow? {
        guard let key = (sender as? NSMenuItem)?.representedObject as? String else { return nil }
        return model.threads.first { $0.key == key }
    }

    @objc private func togglePin(_ sender: Any?) {
        guard let t = thread(sender) else { return }
        Task { await run { try await self.model.client.setThreadFlags(key: t.key, pinned: !(t.pinned ?? false)) } }
    }

    @objc private func toggleSettled(_ sender: Any?) {
        guard let t = thread(sender) else { return }
        Task { await run { try await self.model.client.setThreadFlags(key: t.key, settled: !(t.settled ?? false)) } }
    }

    @objc private func rename(_ sender: Any?) {
        guard let t = thread(sender), let window = view.window else { return }
        let alert = NSAlert()
        alert.messageText = "重命名"
        let field = NSTextField(string: t.displayTitle)
        field.frame = NSRect(x: 0, y: 0, width: 280, height: 24)
        field.setAccessibilityIdentifier("rename-field")
        alert.accessoryView = field
        alert.addButton(withTitle: "保存").setAccessibilityIdentifier("rename-save")
        alert.addButton(withTitle: "取消")
        alert.window.initialFirstResponder = field
        alert.beginSheetModal(for: window) { [weak self] resp in
            guard resp == .alertFirstButtonReturn, let self else { return }
            let title = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !title.isEmpty, title != t.displayTitle else { return }
            Task { await self.run {
                if t.isRoom { try await self.model.client.renameRoom(id: t.id, title: title) }
                else if let role = t.role { try await self.model.client.renameSession(role: role, id: t.id, title: title) }
            } }
        }
    }

    @objc private func delete(_ sender: Any?) {
        guard let t = thread(sender), let window = view.window else { return }
        let alert = NSAlert()
        alert.messageText = "删除「\(t.displayTitle)」？"
        alert.informativeText = t.isRoom ? "群聊会移到已删除，可以恢复。" : "会话记录会一起删除。"
        alert.alertStyle = .warning
        alert.addButton(withTitle: "删除").setAccessibilityIdentifier("delete-confirm")
        alert.addButton(withTitle: "取消")
        alert.beginSheetModal(for: window) { [weak self] resp in
            guard resp == .alertFirstButtonReturn, let self else { return }
            Task { await self.run {
                if t.isRoom { try await self.model.client.deleteRoom(id: t.id) }
                else if let role = t.role { try await self.model.client.deleteSession(role: role, id: t.id) }
                self.onDeleted?(t)
            } }
        }
    }

    private func run(_ body: @escaping () async throws -> Void) async {
        do {
            try await body()
            try? await model.refreshThreads()
        } catch {
            let a = NSAlert()
            a.messageText = "操作失败"
            a.informativeText = error.localizedDescription
            if let w = view.window { await a.beginSheetModal(for: w) } else { a.runModal() }
        }
    }
}
