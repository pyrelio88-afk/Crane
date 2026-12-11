import AppKit
import ObjectiveC
import CraneKit
import Network
import WebKit

/// Bots: the list, and each web Bot's own page. This is the only place the app uses WKWebView.
/// Every Bot page gets the persistent data store of its partition (`WKWebsiteDataStore(forIdentifier:)`, the same
/// 16-byte SHA-256 prefix the Tauri shell uses) and, when the Bot or its account has a dedicated proxy, that proxy
/// as the store's only route (`proxyConfigurations`, failover off, sign-in on the proxy config). There is no local
/// relay: WebKit talks to the proxy itself. If the proxy cannot be read or applied, the page does not load.
@MainActor
final class BotsViewController: NSViewController, NSTableViewDataSource, NSTableViewDelegate {
    let model: ChatModel
    private let table = NSTableView()
    private let status = NSTextField(labelWithString: "")
    private var bots: [BotRow] = []
    private var pages: [String: NSWindowController] = [:]

    init(model: ChatModel) {
        self.model = model
        super.init(nibName: nil, bundle: nil)
        title = "Bot"
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func loadView() {
        let root = NSView(frame: NSRect(x: 0, y: 0, width: 520, height: 420))
        let col = NSTableColumn(identifier: .init("bot"))
        col.resizingMask = .autoresizingMask
        table.addTableColumn(col)
        table.headerView = nil
        table.rowHeight = 28
        table.dataSource = self
        table.delegate = self
        table.target = self
        table.doubleAction = #selector(openSelected)
        table.setAccessibilityIdentifier("bot-list")
        let scroll = NSScrollView()
        scroll.documentView = table
        scroll.hasVerticalScroller = true
        let open = NSButton(title: "打开网页", target: self, action: #selector(openSelected))
        open.setAccessibilityIdentifier("bot-open")
        let reload = NSButton(title: "刷新", target: self, action: #selector(reloadClicked))
        status.textColor = .secondaryLabelColor
        status.lineBreakMode = .byWordWrapping
        status.maximumNumberOfLines = 3
        // XCUITest reads `app.staticTexts["bot-status"].value` — keep the AX role as static text
        // (setAccessibilityElement(true) alone made the control disappear from staticTexts).
        status.setAccessibilityRole(.staticText)
        status.setAccessibilityIdentifier("bot-status")
        for v in [scroll, open, reload, status] as [NSView] { v.translatesAutoresizingMaskIntoConstraints = false; root.addSubview(v) }
        NSLayoutConstraint.activate([
            scroll.topAnchor.constraint(equalTo: root.topAnchor, constant: 12),
            scroll.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 12),
            scroll.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -12),
            scroll.bottomAnchor.constraint(equalTo: open.topAnchor, constant: -10),
            open.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 12),
            reload.leadingAnchor.constraint(equalTo: open.trailingAnchor, constant: 8),
            reload.centerYAnchor.constraint(equalTo: open.centerYAnchor),
            open.bottomAnchor.constraint(equalTo: status.topAnchor, constant: -8),
            status.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 12),
            status.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -12),
            status.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -12),
        ])
        view = root
    }

    override func viewDidAppear() {
        super.viewDidAppear()
        Task { await load() }
    }

    @objc private func reloadClicked() { Task { await load() } }

    func load() async {
        do {
            bots = try await model.client.bots()
            table.reloadData()
            setStatus(bots.isEmpty ? "还没有 Bot" : "")
        } catch {
            setStatus("读取 Bot 失败：\(error.localizedDescription)")
        }
    }

    func numberOfRows(in tableView: NSTableView) -> Int { bots.count }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        let b = bots[row]
        let label = BotNameField(labelWithString: b.displayName + (b.isWeb ? "（网页）" : "") + (b.needsDedicatedProxy ? " · 专用代理" : ""))
        label.refusesFirstResponder = true
        label.isSelectable = false
        label.table = table
        label.row = row
        label.setAccessibilityIdentifier("bot-\(b.displayName)")
        return label
    }

    @objc private func openSelected() {
        // Prefer selectedRow; fall back to clickedRow (double-click). XCUITest clicks the row label via
        // AXPress — BotNameField.selects that row first so "打开网页" does not reopen the previous Bot.
        let r = table.selectedRow >= 0 ? table.selectedRow : table.clickedRow
        guard r >= 0, r < bots.count else { setStatus("先选一个 Bot"); return }
        let bot = bots[r]
        if case .blocked(let why) = BotWebGate.check(bot, platformIsPhone: false) {
            setStatus(why)
            return
        }
        if let w = pages[bot.id] { w.showWindow(nil); setStatus(""); return }
        setStatus("正在打开…")
        Task {
            do {
                let page = try await BotPage.open(bot: bot, client: model.client)
                pages[bot.id] = page
                page.showWindow(nil)
                setStatus("")
            } catch {
                setStatus("网页未打开：\(error.localizedDescription)")
            }
        }
    }

    private func setStatus(_ text: String) {
        status.stringValue = text
        status.setAccessibilityValue(text)
    }
}

/// Row title that selects its table row on AXPress so XCUITest `staticTexts["bot-…"].click()` updates `selectedRow`.
private final class BotNameField: NSTextField {
    weak var table: NSTableView?
    var row: Int = -1

    override func accessibilityPerformPress() -> Bool {
        guard let table, row >= 0, row < table.numberOfRows else { return false }
        table.window?.makeKeyAndOrderFront(nil)
        table.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
        table.scrollRowToVisible(row)
        return true
    }
}

/// One Bot's page in its own window.
@MainActor
enum BotPage {
    static func open(bot: BotRow, client: CoreClient) async throws -> NSWindowController {
        let session = try await client.botWebSession(botId: bot.id)
        guard let url = URL(string: session.url) else { throw ApiError(status: 0, message: "invalid web session") }
        var proxy: DesktopWebProxy?
        if session.network == "proxy", let path = session.proxyPath {
            do { proxy = try await client.desktopProxy(path: path) }
            catch { throw ApiError(status: 0, message: "读不到这个 Bot 的专用代理，网页不会在没有代理的情况下打开。") }
        }
        let config = try configuration(partition: session.partition, proxy: proxy, network: session.network)
        let web = WKWebView(frame: NSRect(x: 0, y: 0, width: 1100, height: 760), configuration: config)
        web.setAccessibilityIdentifier("bot-web")
        let vc = NSViewController()
        vc.view = web
        let window = NSWindow(contentViewController: vc)
        window.title = bot.displayName
        window.identifier = .init("bot-window-\(bot.id)")
        // Zero overlap with the Bot list (XCUITest treats any covering window as an interrupting element).
        // On the 1024-pt CI screen a 1100-wide page gets clamped back over the list — size to what fits.
        let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
        if let list = NSApp.windows.first(where: { $0.identifier?.rawValue == "bots-window" }) {
            var lf = list.frame
            if lf.origin.x > 24 {
                lf.origin.x = 20
                list.setFrame(lf, display: true)
            }
            let x = lf.maxX + 16
            let width = max(420, min(720, screen.maxX - x - 16))
            let height = min(640, screen.height - 48)
            window.setContentSize(NSSize(width: width, height: height))
            window.setFrameOrigin(NSPoint(x: x, y: max(screen.minY + 24, lf.origin.y - 20)))
        } else {
            window.setContentSize(NSSize(width: 900, height: 640))
        }
        web.load(URLRequest(url: url))
        return NSWindowController(window: window)
    }

    /// The partition's persistent store; a dedicated proxy is its only route (no failover), WebRTC off.
    static func configuration(partition: String, proxy: DesktopWebProxy?, network: String) throws -> WKWebViewConfiguration {
        let config = WKWebViewConfiguration()
        let store = WKWebsiteDataStore(forIdentifier: storeId(partition))
        if let p = proxy {
            guard let port = NWEndpoint.Port(rawValue: UInt16(clamping: p.port)), p.port > 0 else {
                throw ApiError(status: 0, message: "专用代理端口无效")
            }
            let endpoint = NWEndpoint.hostPort(host: NWEndpoint.Host(p.host), port: port)
            var pc: ProxyConfiguration
            switch p.scheme {
            case .http: pc = ProxyConfiguration(httpCONNECTProxy: endpoint, tlsOptions: nil)
            case .https: pc = ProxyConfiguration(httpCONNECTProxy: endpoint, tlsOptions: NWProtocolTLS.Options())
            case .socks5: pc = ProxyConfiguration(socksv5Proxy: endpoint)
            }
            pc.allowFailover = false
            if let u = p.username { pc.applyCredential(username: u, password: p.password ?? "") }
            store.proxyConfigurations = [pc]
            guard !store.proxyConfigurations.isEmpty else { throw ApiError(status: 0, message: "系统没有接受专用代理设置") }
            let prefs = config.preferences
            let off = NSSelectorFromString("_setPeerConnectionEnabled:")
            // WebRTC could send UDP outside the proxy: off (private setter, called with a real BOOL argument)
            if let m = class_getInstanceMethod(type(of: prefs), off) {
                typealias SetBool = @convention(c) (AnyObject, Selector, Bool) -> Void
                unsafeBitCast(method_getImplementation(m), to: SetBool.self)(prefs, off, false)
            }
        } else if network == "proxy" {
            throw ApiError(status: 0, message: "缺少专用代理")
        }
        config.websiteDataStore = store
        return config
    }

    static func storeId(_ partition: String) -> UUID {
        let d = SHA256.hash(Array(partition.utf8))
        return UUID(uuid: (d[0], d[1], d[2], d[3], d[4], d[5], d[6], d[7], d[8], d[9], d[10], d[11], d[12], d[13], d[14], d[15]))
    }
}
