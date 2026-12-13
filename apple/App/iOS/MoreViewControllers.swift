import CraneKit
import UIKit
import WebKit

/// iOS 配对: paste the link / `crane://pair?…` URI (or type address + code), trade the one-time code for this
/// device's token (kept in the keychain), then connect.
@MainActor
final class PairingViewController: UIViewController {
    var onPaired: ((CoreEndpoint) -> Void)?
    private let linkField = UITextField()
    private let codeField = UITextField()
    private let pairButton = UIButton(type: .system)
    private let status = UILabel()
    static let lastServerKey = "crane_paired_server"

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        let title = UILabel()
        title.text = "与电脑上的 Crane 配对"
        title.font = .preferredFont(forTextStyle: .title2)
        let hint = UILabel()
        hint.text = "在电脑上打开 设置 → 手机配对，粘贴配对链接，或填地址和配对码。"
        hint.numberOfLines = 0
        hint.textColor = .secondaryLabel
        linkField.placeholder = "配对链接或电脑地址（http://192.168.x.x:7788）"
        linkField.borderStyle = .roundedRect
        linkField.autocapitalizationType = .none
        linkField.autocorrectionType = .no
        linkField.keyboardType = .URL
        linkField.accessibilityIdentifier = "pair-link"
        linkField.accessibilityLabel = "配对链接或电脑地址"
        codeField.placeholder = "配对码（链接里已带时可不填）"
        codeField.borderStyle = .roundedRect
        codeField.autocapitalizationType = .allCharacters
        codeField.autocorrectionType = .no
        codeField.accessibilityIdentifier = "pair-code"
        codeField.accessibilityLabel = "配对码"
        codeField.accessibilityHint = "链接中已包含配对码时可不填。"
        pairButton.setTitle("配对", for: .normal)
        pairButton.accessibilityIdentifier = "pair-submit"
        pairButton.addTarget(self, action: #selector(pairTapped), for: .touchUpInside)
        status.numberOfLines = 0
        status.textColor = .secondaryLabel
        status.accessibilityIdentifier = "pair-status"
        let stack = UIStackView(arrangedSubviews: [title, hint, linkField, codeField, pairButton, status])
        stack.axis = .vertical
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 32),
            stack.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
        ])
    }

    /// The link wins when it carries a code; otherwise the address field plus the code field.
    static func target(link: String, code: String) -> PairLink? {
        if let l = PairLink.parse(link) { return l }
        let c = code.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !c.isEmpty, var comps = URLComponents(string: link.trimmingCharacters(in: .whitespacesAndNewlines)),
              ["http", "https"].contains(comps.scheme?.lowercased() ?? ""), comps.host?.isEmpty == false else { return nil }
        comps.path = "/"; comps.query = nil; comps.fragment = nil
        return comps.url.map { PairLink(baseURL: $0, code: c) }
    }

    @objc private func pairTapped() {
        guard let t = Self.target(link: linkField.text ?? "", code: codeField.text ?? "") else {
            status.text = "请粘贴配对链接，或填电脑地址和配对码。"
            return
        }
        pairButton.isEnabled = false
        status.text = "正在配对…"
        Task {
            do {
                let r = try await Pairing.redeem(baseURL: t.baseURL, code: t.code, deviceName: UIDevice.current.name)
                KeychainTokenStore().setToken(r.token, for: t.baseURL)
                UserDefaults.standard.set(t.baseURL.absoluteString, forKey: Self.lastServerKey)
                status.text = "已配对" + (r.check.map { "，校验码 \($0)" } ?? "")
                onPaired?(CoreEndpoint(baseURL: t.baseURL, token: r.token))
            } catch {
                status.text = "配对失败：\(error.localizedDescription)"
            }
            pairButton.isEnabled = true
        }
    }

    /// A device already paired: its server and the token from the keychain.
    static func saved() -> CoreEndpoint? {
        guard let s = UserDefaults.standard.string(forKey: lastServerKey), let u = URL(string: s),
              let t = KeychainTokenStore().token(for: u) else { return nil }
        return CoreEndpoint(baseURL: u, token: t)
    }
}

/// Bots on the phone. A Bot that needs a dedicated proxy stays blocked here (a paired phone may not read the proxy,
/// and opening the page without it would use the phone's own network); others open in a WKWebView with their own
/// persistent store.
@MainActor
final class MobileBotsViewController: UITableViewController {
    let model: ChatModel
    private var bots: [BotRow] = []

    init(model: ChatModel) {
        self.model = model
        super.init(style: .insetGrouped)
        title = "Bot"
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "bot")
        tableView.accessibilityIdentifier = "bot-list"
        Task { await load() }
    }

    func load() async {
        bots = (try? await model.client.bots()) ?? []
        tableView.reloadData()
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { bots.count }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "bot", for: indexPath)
        let b = bots[indexPath.row]
        var c = cell.defaultContentConfiguration()
        c.text = b.displayName
        if case .blocked(let why) = BotWebGate.check(b, platformIsPhone: true) { c.secondaryText = why }
        cell.contentConfiguration = c
        cell.isAccessibilityElement = true
        cell.accessibilityLabel = c.text
        cell.accessibilityIdentifier = "bot-\(b.displayName)"
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        let b = bots[indexPath.row]
        if case .blocked(let why) = BotWebGate.check(b, platformIsPhone: true) {
            let a = UIAlertController(title: "无法在手机上打开", message: why, preferredStyle: .alert)
            a.addAction(UIAlertAction(title: "好", style: .default))
            present(a, animated: true)
            return
        }
        Task {
            do {
                let s = try await model.client.botWebSession(botId: b.id)
                guard s.network != "proxy", let url = URL(string: s.url) else { throw ApiError(status: 0, message: "这个 Bot 使用专用代理，只能在电脑上的 Crane 里打开。") }
                let cfg = WKWebViewConfiguration()
                cfg.websiteDataStore = WKWebsiteDataStore(forIdentifier: Self.storeId(s.partition))
                let web = WKWebView(frame: .zero, configuration: cfg)
                web.accessibilityIdentifier = "bot-web"
                let vc = UIViewController()
                vc.view = web
                vc.title = b.displayName
                web.load(URLRequest(url: url))
                navigationController?.pushViewController(vc, animated: true)
            } catch {
                let a = UIAlertController(title: "网页未打开", message: error.localizedDescription, preferredStyle: .alert)
                a.addAction(UIAlertAction(title: "好", style: .default))
                present(a, animated: true)
            }
        }
    }

    static func storeId(_ partition: String) -> UUID {
        let d = SHA256.hash(Array(partition.utf8))
        return UUID(uuid: (d[0], d[1], d[2], d[3], d[4], d[5], d[6], d[7], d[8], d[9], d[10], d[11], d[12], d[13], d[14], d[15]))
    }
}
