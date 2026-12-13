import CraneKit
import UIKit

/// Sessions and group chats: pinned first, handled last, newest first inside each. Search in the table header;
/// swipe left to pin / mark handled, long-press for rename and delete.
@MainActor
final class SidebarViewController: UITableViewController {
    let model: ChatModel
    var onSelect: ((ThreadRow) -> Void)?
    var onNewSession: (() -> Void)?
    var onDeleted: ((ThreadRow) -> Void)?
    private(set) var rows: [ThreadRow] = []
    private let searchField = UISearchTextField()

    init(model: ChatModel) {
        self.model = model
        super.init(style: .insetGrouped)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "Crane"
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "thread")
        tableView.accessibilityIdentifier = "sidebar"
        let add = UIBarButtonItem(title: nil, image: Glyph.compose.actionImage, primaryAction: UIAction { [weak self] _ in self?.onNewSession?() }, menu: nil)
        add.accessibilityLabel = "新建会话"
        add.accessibilityIdentifier = "new-session"
        navigationItem.rightBarButtonItem = add
        let bots = UIBarButtonItem(title: "Bot", primaryAction: UIAction { [weak self] _ in
            guard let self else { return }
            self.navigationController?.pushViewController(MobileBotsViewController(model: self.model), animated: true)
        })
        bots.accessibilityIdentifier = "open-bots"
        navigationItem.leftBarButtonItem = bots
        // Plain search field — UISearchController under XCUITest was terminating ai.crane.mobile before any cell appeared.
        searchField.placeholder = "搜索会话"
        searchField.accessibilityIdentifier = "sidebar-search"
        searchField.addTarget(self, action: #selector(searchChanged), for: .editingChanged)
        let wrap = UIView(frame: CGRect(x: 0, y: 0, width: 320, height: 44))
        searchField.translatesAutoresizingMaskIntoConstraints = false
        wrap.addSubview(searchField)
        NSLayoutConstraint.activate([
            searchField.leadingAnchor.constraint(equalTo: wrap.leadingAnchor, constant: 16),
            searchField.trailingAnchor.constraint(equalTo: wrap.trailingAnchor, constant: -16),
            searchField.centerYAnchor.constraint(equalTo: wrap.centerYAnchor),
            searchField.heightAnchor.constraint(equalToConstant: 36),
        ])
        tableView.tableHeaderView = wrap
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        guard let h = tableView.tableHeaderView else { return }
        let w = tableView.bounds.width
        if abs(h.frame.width - w) > 0.5 {
            h.frame.size.width = w
            tableView.tableHeaderView = h
        }
    }

    @objc private func searchChanged() { reload() }

    func reload() {
        rows = SidebarFilter.arrange(model.threads, query: searchField.text ?? "")
        tableView.reloadData()
    }

    @discardableResult
    func select(path: String) -> ThreadRow? {
        guard let i = rows.firstIndex(where: { $0.sessionPath == path }) else { return nil }
        tableView.selectRow(at: IndexPath(row: i, section: 0), animated: false, scrollPosition: .none)
        return rows[i]
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { rows.count }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "thread", for: indexPath)
        let t = rows[indexPath.row]
        var c = cell.defaultContentConfiguration()
        let title = ThreadTitle(t)
        c.attributedText = title.text
        if (t.pendingApprovals ?? 0) > 0 { c.secondaryText = "待审批" } else if t.isRunning { c.secondaryText = "运行中" }
        c.secondaryTextProperties.color = .secondaryLabel
        c.textProperties.color = t.settled == true ? .secondaryLabel : .label
        cell.contentConfiguration = c
        // contentConfiguration can clear the cell's AX identity; re-assert so XCUITest `app.cells["thread-…"]` finds it.
        // Keep default cell traits (do not set .button — that moves the element out of `app.cells`).
        cell.isAccessibilityElement = true
        cell.accessibilityLabel = title.spoken
        cell.accessibilityIdentifier = "thread-\(t.displayTitle)"
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        onSelect?(rows[indexPath.row])
    }

    // MARK: actions

    override func tableView(_ tableView: UITableView, trailingSwipeActionsConfigurationForRowAt indexPath: IndexPath) -> UISwipeActionsConfiguration? {
        let t = rows[indexPath.row]
        let pin = UIContextualAction(style: .normal, title: t.pinned == true ? "取消置顶" : "置顶") { [weak self] _, _, done in
            self?.run { try await self?.model.client.setThreadFlags(key: t.key, pinned: !(t.pinned ?? false)) }
            done(true)
        }
        pin.backgroundColor = .systemOrange
        let settle = UIContextualAction(style: .normal, title: t.settled == true ? "未处理" : "已处理") { [weak self] _, _, done in
            self?.run { try await self?.model.client.setThreadFlags(key: t.key, settled: !(t.settled ?? false)) }
            done(true)
        }
        settle.backgroundColor = .systemGreen
        let config = UISwipeActionsConfiguration(actions: [pin, settle])
        config.performsFirstActionWithFullSwipe = false
        return config
    }

    override func tableView(_ tableView: UITableView, contextMenuConfigurationForRowAt indexPath: IndexPath, point: CGPoint) -> UIContextMenuConfiguration? {
        let t = rows[indexPath.row]
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
            let rename = UIAction(title: "重命名", image: Glyph.rename.actionImage) { _ in self?.rename(t) }
            rename.accessibilityIdentifier = "menu-rename"
            let delete = UIAction(title: "删除", image: Glyph.delete.actionImage, attributes: .destructive) { _ in self?.confirmDelete(t) }
            delete.accessibilityIdentifier = "menu-delete"
            return UIMenu(children: [rename, delete])
        }
    }

    private func rename(_ t: ThreadRow) {
        let a = UIAlertController(title: "重命名", message: nil, preferredStyle: .alert)
        a.addTextField { f in f.text = t.displayTitle; f.accessibilityIdentifier = "rename-field"; f.clearButtonMode = .always }
        a.addAction(UIAlertAction(title: "取消", style: .cancel))
        a.addAction(UIAlertAction(title: "保存", style: .default) { [weak self, weak a] _ in
            let title = a?.textFields?.first?.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !title.isEmpty, title != t.displayTitle else { return }
            self?.run {
                if t.isRoom { try await self?.model.client.renameRoom(id: t.id, title: title) }
                else if let role = t.role { try await self?.model.client.renameSession(role: role, id: t.id, title: title) }
            }
        })
        present(a, animated: true)
    }

    private func confirmDelete(_ t: ThreadRow) {
        let a = UIAlertController(title: "删除「\(t.displayTitle)」？", message: t.isRoom ? "群聊会移到已删除，可以恢复。" : "会话记录会一起删除。",
                                  preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "取消", style: .cancel))
        a.addAction(UIAlertAction(title: "删除", style: .destructive) { [weak self] _ in
            self?.run {
                if t.isRoom { try await self?.model.client.deleteRoom(id: t.id) }
                else if let role = t.role { try await self?.model.client.deleteSession(role: role, id: t.id) }
                self?.onDeleted?(t)
            }
        })
        present(a, animated: true)
    }

    private func run(_ body: @escaping () async throws -> Void) {
        Task {
            do {
                try await body()
                try? await model.refreshThreads()
            } catch {
                let a = UIAlertController(title: "操作失败", message: error.localizedDescription, preferredStyle: .alert)
                a.addAction(UIAlertAction(title: "好", style: .default))
                present(a, animated: true)
            }
        }
    }
}
