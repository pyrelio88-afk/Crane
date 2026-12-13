import AppKit
import CraneKit

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private var window: NSWindow!
    private var core: CoreProcess?
    private var coordinator: MainCoordinator?
    private var status: StatusViewController!
    private var perfActivity: NSObjectProtocol?

    /// Created from main.swift before the run loop starts.
    nonisolated override init() { super.init() }

    func applicationDidFinishLaunching(_ notification: Notification) {
        LaunchMarks.mark("didFinishLaunching")
        buildMenu()
        status = StatusViewController()
        let size = Self.windowSize(perf: LaunchMode.isPerf)
        window = NSWindow(contentRect: NSRect(origin: .zero, size: size),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.animationBehavior = .none          // the open animation adds ~100 ms before first paint
        window.title = "Crane"
        window.contentViewController = status
        window.setContentSize(size)
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        status.message = "正在连接 Crane Core…"
        Task { await connect() }
    }

    func applicationWillTerminate(_ notification: Notification) {
        coordinator?.model.stopEvents()
        core?.stop()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    private func connect() async {
        do {
            let endpoint: CoreEndpoint
            var perf: (PerfReporter, PerfFixture)?
            switch LaunchMode.fromEnvironment() {
            case .perf(let control):
                let r = PerfReporter(control: control, client: PerfWarmup.client("native-macos"))
                let f = try await r.fixture()
                LaunchMarks.mark("fixtureInfo")
                perf = (r, f)
                endpoint = f.endpoint
            case .direct(let ep):
                endpoint = ep
            case .desktop:
                let launch = try CoreLaunch.resolve()
                let p = CoreProcess(launch: launch)
                core = p
                endpoint = try await p.start()
            }
            let model = ChatModel(client: CoreClient(endpoint: endpoint))
            // the sidebar needs only the thread list; roles (for "new session") load after the first screen
            try await model.refreshThreads()
            LaunchMarks.mark("threadsLoaded")
            let c = MainCoordinator(model: model)
            coordinator = c
            window.contentViewController = c.split
            window.setContentSize(Self.windowSize(perf: perf != nil))
            c.sidebar.reload()
            window.contentView?.layoutSubtreeIfNeeded()
            window.displayIfNeeded()
            let firstScreen = Date()
            Task { try? await model.loadRoles() }
            if let perf, LaunchMode.isWarmup {
                await PerfWarmup.report(perf.0, firstScreen: firstScreen)
                NSApp.terminate(nil)
                return
            }
            if let perf {
                let (reporter, fixture) = perf
                // the measured app is the one the user looks at: keep it out of App Nap (a background app's timers
                // and display link are throttled) for the run, as the headed browser page is during its run
                perfActivity = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .latencyCritical], reason: "perf gate")
                NSApp.activate()
                window.orderFrontRegardless()
                c.conversation.keepClockRunning = true
                c.conversation.clock.start(on: c.conversation.view)
                let coldStart = ProcessMetrics.coldStart(firstScreen: firstScreen)
                await reporter.log("env active=\(NSApp.isActive) visible=\(window.occlusionState.contains(.visible)) marks=\((try? coldStart.encoded()).map { String(decoding: $0, as: UTF8.self) } ?? "")")
                await PerfScenario.run(driver: c, reporter: reporter, fixture: fixture, platform: "macOS", coldStart: coldStart)
                await reporter.log("env active=\(NSApp.isActive) visible=\(window.occlusionState.contains(.visible)); jump: \(c.conversation.lastJumpNote)")
                await reporter.log("long frames while streaming: \(c.conversation.clock.longFrames.joined(separator: " | "))")
                NSApp.terminate(nil)
                return
            }
            model.startEvents()
            Task { await model.refreshApprovals() }
            c.openFirst()
            Task { await maybeShowOnboarding(model) }
        } catch {
            status.message = "无法连接 Crane Core：\(error.localizedDescription)"
        }
    }

    /// 1400×900 like the web bench's viewport in the perf gate; otherwise as large as that but inside the screen.
    static func windowSize(perf: Bool) -> NSSize {
        let want = NSSize(width: 1400, height: 900)
        guard !perf, let visible = NSScreen.main?.visibleFrame.size else { return want }
        return NSSize(width: min(want.width, visible.width - 40), height: min(want.height, visible.height - 60))
    }

    private func buildMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem()
        main.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "关于 Crane", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(withTitle: "设置…", action: #selector(showSettings(_:)), keyEquivalent: ",")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏 Crane", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "退出 Crane", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu

        let fileItem = NSMenuItem()
        main.addItem(fileItem)
        let file = NSMenu(title: "文件")
        file.addItem(withTitle: "新会话", action: #selector(newSession(_:)), keyEquivalent: "n")
        let bots = file.addItem(withTitle: "Bot…", action: #selector(showBots(_:)), keyEquivalent: "B")
        bots.keyEquivalentModifierMask = [.command, .shift]
        let pool = file.addItem(withTitle: "号池…", action: #selector(showPool(_:)), keyEquivalent: "P")
        pool.keyEquivalentModifierMask = [.command, .shift]
        let code = file.addItem(withTitle: "代码工作区…", action: #selector(showCode(_:)), keyEquivalent: "K")
        code.keyEquivalentModifierMask = [.command, .shift]
        let guide = file.addItem(withTitle: "开始使用…", action: #selector(showOnboarding(_:)), keyEquivalent: "O")
        guide.keyEquivalentModifierMask = [.command, .shift]
        file.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        fileItem.submenu = file

        let editItem = NSMenuItem()
        main.addItem(editItem)
        let edit = NSMenu(title: "编辑")
        edit.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit

        let windowItem = NSMenuItem()
        main.addItem(windowItem)
        let win = NSMenu(title: "窗口")
        win.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowItem.submenu = win
        NSApp.windowsMenu = win
        NSApp.mainMenu = main
    }

    @objc private func newSession(_ sender: Any?) { coordinator?.newSession() }

    /// First run: show the guide until its steps are done (from Core's data) or the user skipped it.
    private func maybeShowOnboarding(_ model: ChatModel) async {
        guard ProcessInfo.processInfo.environment["CRANE_SKIP_ONBOARDING"] != "1",
              UserDefaults.standard.string(forKey: FirstRun.storageKey) != FirstRunState.skipped.rawValue,
              let steps = try? await FirstRun.load(model.client), steps.contains(where: { !$0.done }) else { return }
        showOnboarding(nil)
    }

    private var windows: [String: NSWindowController] = [:]
    private func show(_ key: String, _ make: (ChatModel) -> NSViewController) {
        guard let model = coordinator?.model else { return }
        if windows[key] == nil {
            let vc = make(model)
            let w = NSWindow(contentViewController: vc)
            w.title = vc.title ?? key
            windows[key] = NSWindowController(window: w)
        }
        windows[key]?.showWindow(nil)
    }
    @objc private func showCode(_ sender: Any?) {
        show("code") { CodeWorkspaceViewController(model: $0) }
        guard let c = coordinator, let vc = windows["code"]?.contentViewController as? CodeWorkspaceViewController else { return }
        vc.threadKey = c.conversation.state.flatMap { c.model.thread(withPath: $0.path)?.key }
    }
    @objc private func showSettings(_ sender: Any?) { show("settings") { SettingsViewController(model: $0) } }
    @objc private func showOnboarding(_ sender: Any?) {
        show("onboarding") { model in
            OnboardingViewController(model: model) { [weak self] in self?.showPool(nil) }
        }
    }

    private var poolWindow: NSWindowController?
    @objc private func showPool(_ sender: Any?) {
        guard let model = coordinator?.model else { return }
        if poolWindow == nil {
            let w = NSWindow(contentViewController: PoolViewController(model: model))
            w.title = "号池"
            poolWindow = NSWindowController(window: w)
        }
        poolWindow?.showWindow(nil)
    }

    private var botsWindow: NSWindowController?
    @objc private func showBots(_ sender: Any?) {
        guard let model = coordinator?.model else { return }
        if botsWindow == nil {
            let w = NSWindow(contentViewController: BotsViewController(model: model))
            w.title = "Bot"
            w.identifier = .init("bots-window")
            w.setContentSize(NSSize(width: 520, height: 420))
            botsWindow = NSWindowController(window: w)
        }
        // Bring the list above any Bot page windows so Cmd+Shift+B (and the UI test) can click it again.
        botsWindow?.showWindow(nil)
        botsWindow?.window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }
}

/// Owns the split view: sidebar on the left, the conversation on the right.
@MainActor
final class MainCoordinator: PerfDriver {
    let model: ChatModel
    let split = NSSplitViewController()
    let sidebar: SidebarViewController
    let conversation: ConversationViewController

    init(model: ChatModel) {
        self.model = model
        sidebar = SidebarViewController(model: model)
        conversation = ConversationViewController(model: model)
        let side = NSSplitViewItem(sidebarWithViewController: sidebar)
        side.minimumThickness = 220
        side.maximumThickness = 380
        split.addSplitViewItem(side)
        split.addSplitViewItem(NSSplitViewItem(viewController: conversation))
        model.onThreadsChanged = { [weak self] in self?.sidebar.reload() }
        model.onTimelineChanged = { [weak self] s, c in self?.conversation.timelineChanged(s, c) }
        model.onApprovalsChanged = { [weak self] in self?.conversation.approvalsChanged() }
        sidebar.onSelect = { [weak self] t in self?.open(t) }
        sidebar.onNewSession = { [weak self] in self?.newSession() }
    }

    private var roomWindows: [String: NSWindowController] = [:]

    func open(_ t: ThreadRow) {
        if t.isRoom {
            if roomWindows[t.id] == nil {
                let w = NSWindow(contentViewController: RoomViewController(model: model, room: t))
                w.title = "# " + t.displayTitle
                roomWindows[t.id] = NSWindowController(window: w)
            }
            roomWindows[t.id]?.showWindow(nil)
            return
        }
        guard let path = t.sessionPath else { return }
        Task { try? await conversation.open(path: path, title: t.displayTitle) }
    }

    func openFirst() {
        guard let t = sidebar.rows.first(where: { $0.sessionPath != nil }), let p = t.sessionPath else { return }
        sidebar.select(path: p)
        open(t)
    }

    func newSession() {
        Task {
            do {
                if model.roles.isEmpty { try await model.loadRoles() }
                guard let role = model.roles.first?.id else {
                    Self.alert("还没有角色", "连上 Core 之后才能新建会话。")
                    return
                }
                let path = try await model.newSession(role: role)
                sidebar.reload()
                if let t = sidebar.select(path: path) { open(t) }
            } catch {
                Self.alert("新建会话失败", error.localizedDescription)
            }
        }
    }

    private static func alert(_ title: String, _ info: String) {
        let a = NSAlert()
        a.messageText = title
        a.informativeText = info
        a.runModal()
    }

    // MARK: PerfDriver

    func perfOpen(path: String, title: String) async throws {
        sidebar.select(path: path)
        try await conversation.open(path: path, title: title)
    }

    func perfJumpToEarliest() async {
        conversation.jumpToEarliest()
        await conversation.settle()
    }

    func perfScrollToBottom() async {
        conversation.scrollToBottom()
        await conversation.settle()
    }

    func perfSendFromComposer(_ text: String) async throws {
        conversation.composer.string = text
        await conversation.sendCurrent()
        await conversation.settle()
    }

    var perfRowCount: Int { conversation.items.count }
    var perfLastRowText: String { conversation.lastRowText }
    func perfFramesStart() { conversation.clock.beginRecording() }
    func perfFramesStop() -> FrameStats { conversation.clock.endRecording() }
    func perfMemory() -> JSONValue { ProcessMetrics.memory() }
}

/// Plain centered message shown while connecting or when Core is unreachable.
final class StatusViewController: NSViewController {
    private let label = NSTextField(wrappingLabelWithString: "")
    var message: String {
        get { label.stringValue }
        set { label.stringValue = newValue }
    }

    override func loadView() {
        let root = NSView(frame: NSRect(x: 0, y: 0, width: 1400, height: 900))
        label.alignment = .center
        label.textColor = .secondaryLabelColor
        label.setAccessibilityIdentifier("status-message")
        label.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(label)
        NSLayoutConstraint.activate([
            label.centerXAnchor.constraint(equalTo: root.centerXAnchor),
            label.centerYAnchor.constraint(equalTo: root.centerYAnchor),
            label.widthAnchor.constraint(lessThanOrEqualToConstant: 520),
        ])
        view = root
    }
}
