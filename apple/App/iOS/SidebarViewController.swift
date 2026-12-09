import CraneKit
import UIKit

/// Sessions and group chats, newest first.
@MainActor
final class SidebarViewController: UITableViewController {
    let model: ChatModel
    var onSelect: ((ThreadRow) -> Void)?
    var onNewSession: (() -> Void)?
    private(set) var rows: [ThreadRow] = []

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
        let add = UIBarButtonItem(systemItem: .compose, primaryAction: UIAction { [weak self] _ in self?.onNewSession?() })
        add.accessibilityIdentifier = "new-session"
        navigationItem.rightBarButtonItem = add
    }

    func reload() {
        rows = model.threads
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
        c.text = (t.isRoom ? "# " : "") + t.displayTitle
        if (t.pendingApprovals ?? 0) > 0 { c.secondaryText = "待审批" } else if t.isRunning { c.secondaryText = "运行中" }
        c.secondaryTextProperties.color = .secondaryLabel
        cell.contentConfiguration = c
        cell.accessibilityIdentifier = "thread-\(t.displayTitle)"
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        onSelect?(rows[indexPath.row])
    }
}
