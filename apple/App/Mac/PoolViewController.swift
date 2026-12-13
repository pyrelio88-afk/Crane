import AppKit
import CraneKit

/// 号池 / 算力舱: API channels by purpose. A new channel must pick 给 Code 用 or 给 Bot 用 (nothing is preselected);
/// once created its purpose is shown locked and cannot be changed (Core answers 409 purpose_locked anyway).
@MainActor
final class PoolViewController: NSViewController, NSTableViewDataSource, NSTableViewDelegate {
    let model: ChatModel
    private var providers: [PoolProvider] = []
    private let table = NSTableView()
    private let purpose = NSSegmentedControl(labels: [PoolPurpose.code.pickerLabel, PoolPurpose.bot.pickerLabel],
                                             trackingMode: .selectOne, target: nil, action: nil)
    private let nameField = NSTextField(string: "")
    private let urlField = NSTextField(string: "")
    private let modelField = NSTextField(string: "")
    private let keyField = NSSecureTextField(string: "")
    private let addButton = NSButton(title: "添加渠道", target: nil, action: nil)
    private let status = NSTextField(labelWithString: "")

    init(model: ChatModel) {
        self.model = model
        super.init(nibName: nil, bundle: nil)
        title = "号池"
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func loadView() {
        let root = NSView(frame: NSRect(x: 0, y: 0, width: 640, height: 560))
        let col = NSTableColumn(identifier: .init("p"))
        col.resizingMask = .autoresizingMask
        table.addTableColumn(col)
        table.headerView = nil
        table.rowHeight = 26
        table.dataSource = self
        table.delegate = self
        table.setAccessibilityIdentifier("pool-list")
        let scroll = NSScrollView()
        scroll.documentView = table
        scroll.hasVerticalScroller = true

        purpose.selectedSegment = -1                       // no default: the user must choose
        purpose.target = self
        purpose.action = #selector(formChanged)
        purpose.setAccessibilityIdentifier("pool-purpose")
        purpose.setAccessibilityLabel("用途（必选，创建后锁定）")
        let hint = NSTextField(wrappingLabelWithString: PoolPurpose.lockHint)
        hint.textColor = .secondaryLabelColor
        hint.font = .systemFont(ofSize: 11)
        nameField.placeholderString = "名称"
        nameField.setAccessibilityIdentifier("pool-name")
        nameField.setAccessibilityLabel("名称")
        urlField.placeholderString = "Base URL（OpenAI 兼容）"
        urlField.setAccessibilityIdentifier("pool-baseurl")
        urlField.setAccessibilityLabel("Base URL（OpenAI 兼容）")
        modelField.placeholderString = "默认模型"
        modelField.setAccessibilityIdentifier("pool-model")
        modelField.setAccessibilityLabel("默认模型")
        keyField.placeholderString = "API Key"
        keyField.setAccessibilityIdentifier("pool-key")
        keyField.setAccessibilityLabel("API Key")
        addButton.target = self
        addButton.action = #selector(addClicked)
        addButton.isEnabled = false
        addButton.setAccessibilityIdentifier("pool-add")
        status.textColor = .secondaryLabelColor
        status.setAccessibilityIdentifier("pool-status")
        status.lineBreakMode = .byWordWrapping
        status.maximumNumberOfLines = 3

        // Add sits beside the purpose picker (above the key field). macOS password AutoFill pops up next to
        // NSSecureTextField and was covering 「添加渠道」 in XCUITest — the click never reached the button.
        let purposeRow = NSStackView(views: [purpose, addButton])
        purposeRow.orientation = .horizontal
        purposeRow.alignment = .centerY
        purposeRow.spacing = 12
        let form = NSStackView(views: [purposeRow, hint, nameField, urlField, modelField, keyField, status])
        form.orientation = .vertical
        form.alignment = .leading
        form.spacing = 8
        for f in [nameField, urlField, modelField, keyField] { f.widthAnchor.constraint(equalToConstant: 360).isActive = true }
        addButton.keyEquivalent = "\r"
        for v in [scroll, form] as [NSView] { v.translatesAutoresizingMaskIntoConstraints = false; root.addSubview(v) }
        NSLayoutConstraint.activate([
            scroll.topAnchor.constraint(equalTo: root.topAnchor, constant: 12),
            scroll.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 12),
            scroll.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -12),
            scroll.heightAnchor.constraint(equalToConstant: 200),
            form.topAnchor.constraint(equalTo: scroll.bottomAnchor, constant: 14),
            form.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 12),
            form.trailingAnchor.constraint(lessThanOrEqualTo: root.trailingAnchor, constant: -12),
        ])
        NotificationCenter.default.addObserver(self, selector: #selector(formChanged), name: NSControl.textDidChangeNotification, object: nil)
        view = root
    }

    override func viewDidAppear() {
        super.viewDidAppear()
        Task { await load() }
    }

    func load() async {
        do {
            providers = try await model.client.pool().providers
            table.reloadData()
        } catch { status.stringValue = "读取号池失败：\(error.localizedDescription)" }
    }

    private var chosenPurpose: PoolPurpose? {
        switch purpose.selectedSegment { case 0: return .code; case 1: return .bot; default: return nil }
    }

    @objc private func formChanged() {
        addButton.isEnabled = chosenPurpose != nil && !urlField.stringValue.trimmingCharacters(in: .whitespaces).isEmpty
        if chosenPurpose == nil { status.stringValue = "先选这个渠道给谁用" } else if status.stringValue == "先选这个渠道给谁用" { status.stringValue = "" }
    }

    @objc private func addClicked() {
        guard let p = chosenPurpose else { status.stringValue = "先选这个渠道给谁用"; return }
        view.window?.makeFirstResponder(nil)   // dismiss password AutoFill before the request
        let c = NewChannel(purpose: p, name: nameField.stringValue, key: keyField.stringValue, baseUrl: urlField.stringValue,
                           defaultModel: modelField.stringValue)
        addButton.isEnabled = false
        status.stringValue = "正在添加…"
        Task {
            do {
                _ = try await model.client.addChannel(c)
                keyField.stringValue = ""
                nameField.stringValue = ""
                purpose.selectedSegment = -1
                status.stringValue = "已添加（\(p.lockedTag)）"
                await load()
            } catch {
                status.stringValue = "添加失败：\(error.localizedDescription)"
            }
            formChanged()
        }
    }

    func numberOfRows(in tableView: NSTableView) -> Int { providers.count }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        let p = providers[row]
        let keys = p.keys.map(\.statusText)
        let line = NSMutableAttributedString(string: "\(p.name) · ")
        line.append(Glyph.lock.inline())
        line.append(NSAttributedString(string: " \(p.lockedPurpose.lockedTag) · \(p.keys.count) 个 Key" +
                                       (keys.isEmpty ? "" : "（\(keys.joined(separator: "、"))）")))
        let label = NSTextField(labelWithAttributedString: line)
        label.setAccessibilityIdentifier("pool-row-\(p.name)")
        label.setAccessibilityLabel("\(p.name)，\(p.lockedPurpose.accessibilityTag)")
        return label
    }
}
