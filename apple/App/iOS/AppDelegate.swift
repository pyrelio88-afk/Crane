import CraneKit
import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        LaunchMarks.mark("didFinishLaunching")
        return true
    }

    func application(_ application: UIApplication, configurationForConnecting connectingSceneSession: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let c = UISceneConfiguration(name: "Default Configuration", sessionRole: connectingSceneSession.role)
        c.delegateClass = SceneDelegate.self
        return c
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private var coordinator: MobileCoordinator?
    private let status = StatusViewController()

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        LaunchMarks.mark("sceneWillConnect")
        guard let ws = scene as? UIWindowScene else { return }
        let w = UIWindow(windowScene: ws)
        w.rootViewController = status
        w.makeKeyAndVisible()
        window = w
        status.message = "正在连接 Crane Core…"
        Task { @MainActor in await self.connect() }
    }

    @MainActor
    private func connect() async {
        do {
            let endpoint: CoreEndpoint
            var perf: (PerfReporter, PerfFixture)?
            switch LaunchMode.fromEnvironment() {
            case .perf(let control):
                let r = PerfReporter(control: control, client: PerfWarmup.client("native-ios"))
                let f = try await r.fixture()
                LaunchMarks.mark("fixtureInfo")
                perf = (r, f)
                endpoint = f.endpoint
            case .direct(let ep):
                endpoint = ep
            case .desktop:
                if let saved = PairingViewController.saved() {
                    endpoint = saved
                } else {
                    let p = PairingViewController()
                    p.onPaired = { [weak self] ep in
                        Task { @MainActor in
                            guard let self else { return }
                            // Swap to the status screen first so PairingViewController is gone before we build the split
                            // (UISearchController on a sidebar that is not yet in a nav stack was crashing the XCUITest run).
                            self.status.message = "正在连接 Crane Core…"
                            self.window?.rootViewController = self.status
                            do { try await self.start(endpoint: ep, perf: nil) }
                            catch {
                                self.window?.rootViewController = self.status
                                self.status.message = "无法连接 Crane Core：\(error.localizedDescription)"
                            }
                        }
                    }
                    window?.rootViewController = p
                    return
                }
            }
            try await start(endpoint: endpoint, perf: perf)
        } catch {
            status.message = "无法连接 Crane Core：\(error.localizedDescription)"
        }
    }

    @MainActor
    private func start(endpoint: CoreEndpoint, perf: (PerfReporter, PerfFixture)?) async throws {
        do {
            let model = ChatModel(client: CoreClient(endpoint: endpoint))
            try await model.refreshThreads()
            LaunchMarks.mark("threadsLoaded")
            let c = MobileCoordinator(model: model)
            coordinator = c
            window?.rootViewController = c.root
            c.sidebar.reload()
            window?.layoutIfNeeded()
            c.sidebar.tableView.layoutIfNeeded()
            let firstScreen = Date()
            Task { try? await model.loadRoles() }
            if let perf, LaunchMode.isWarmup {
                await PerfWarmup.report(perf.0, firstScreen: firstScreen)
                exit(0)
            }
            if let perf {
                let (reporter, fixture) = perf
                c.conversation.keepClockRunning = true
                c.conversation.clock.start()
                let coldStart = ProcessMetrics.coldStart(firstScreen: firstScreen)
                await reporter.log("marks=\((try? coldStart.encoded()).map { String(decoding: $0, as: UTF8.self) } ?? "")")
                await PerfScenario.run(driver: c, reporter: reporter, fixture: fixture, platform: "iOS", coldStart: coldStart)
                await reporter.log("long frames while streaming: \(c.conversation.clock.longFrames.joined(separator: " | "))")
                exit(0)
            }
            // Let the first screen commit before opening /api/events (Debug+XCUITest was dying with an empty AX tree).
            Task { @MainActor in
                await Task.yield()
                model.startEvents()
                await model.refreshApprovals()
            }
        } catch {
            window?.rootViewController = status
            status.message = "无法连接 Crane Core：\(error.localizedDescription)"
        }
    }
}

@MainActor
final class MobileCoordinator: NSObject, PerfDriver, UISplitViewControllerDelegate {
    let model: ChatModel
    let split = UISplitViewController(style: .doubleColumn)
    let sidebar: SidebarViewController
    let conversation: ConversationViewController
    /// iPhone: a single nav stack (list → conversation). UISplitViewController's compact column was
    /// landing on an empty secondary and XCUITest only saw a dead application after the process died.
    private let phoneNav: UINavigationController?
    var root: UIViewController { phoneNav ?? split }

    init(model: ChatModel) {
        self.model = model
        sidebar = SidebarViewController(model: model)
        conversation = ConversationViewController(model: model)
        let onPhone = UIDevice.current.userInterfaceIdiom == .phone
        phoneNav = onPhone ? UINavigationController(rootViewController: sidebar) : nil
        super.init()
        if !onPhone {
            split.preferredDisplayMode = .oneBesideSecondary
            split.preferredSplitBehavior = .tile
            // Nav stacks are required: the sidebar's search / 新会话 / Bot buttons live on navigationItem, and
            // UISearchController without a UINavigationController was terminating the app under XCUITest.
            split.setViewController(UINavigationController(rootViewController: sidebar), for: .primary)
            split.setViewController(UINavigationController(rootViewController: conversation), for: .secondary)
            split.delegate = self
            split.preferredPrimaryColumnWidthFraction = 0.35
        }
        model.onThreadsChanged = { [weak self] in self?.sidebar.reload() }
        model.onTimelineChanged = { [weak self] s, c in self?.conversation.timelineChanged(s, c) }
        model.onApprovalsChanged = { [weak self] in self?.conversation.approvalsChanged() }
        sidebar.onSelect = { [weak self] t in self?.open(t) }
        sidebar.onNewSession = { [weak self] in self?.newSession() }
        sidebar.onDeleted = { [weak self] t in
            guard let self, let path = t.sessionPath, self.conversation.state?.path == path else { return }
            self.showList()
        }
    }

    /// On iPad start on the list, not on an empty conversation.
    func splitViewController(_ svc: UISplitViewController, topColumnForCollapsingToProposedTopColumn proposedTopColumn: UISplitViewController.Column) -> UISplitViewController.Column {
        .primary
    }

    private func showList() {
        if let phoneNav {
            phoneNav.popToRootViewController(animated: true)
        } else {
            split.show(.primary)
        }
    }

    private func showConversation(animated: Bool) {
        if let phoneNav {
            if phoneNav.topViewController !== conversation {
                // Avoid pushing the same VC twice after a previous open.
                if conversation.navigationController != nil {
                    phoneNav.popToViewController(conversation, animated: animated)
                } else {
                    phoneNav.pushViewController(conversation, animated: animated)
                }
            }
        } else {
            split.show(.secondary)
        }
    }

    func open(_ t: ThreadRow) {
        guard let path = t.sessionPath else { return }
        showConversation(animated: true)
        Task { try? await conversation.open(path: path, title: t.displayTitle) }
    }

    func newSession() {
        Task {
            do {
                if model.roles.isEmpty { try await model.loadRoles() }
                guard let role = model.roles.first?.id else {
                    let a = UIAlertController(title: "还没有角色", message: "连上 Core 之后才能新建会话。", preferredStyle: .alert)
                    a.addAction(UIAlertAction(title: "好", style: .default))
                    sidebar.present(a, animated: true)
                    return
                }
                let path = try await model.newSession(role: role)
                sidebar.reload()
                if let t = sidebar.select(path: path) { open(t) }
            } catch {
                let a = UIAlertController(title: "新建会话失败", message: error.localizedDescription, preferredStyle: .alert)
                a.addAction(UIAlertAction(title: "好", style: .default))
                sidebar.present(a, animated: true)
            }
        }
    }

    // MARK: PerfDriver

    func perfOpen(path: String, title: String) async throws {
        sidebar.select(path: path)
        showConversation(animated: false)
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
        conversation.composer.text = text
        await conversation.sendCurrent()
        await conversation.settle()
    }

    var perfRowCount: Int { conversation.items.count }
    var perfLastRowText: String { conversation.lastRowText }
    func perfFramesStart() { conversation.clock.beginRecording() }
    func perfFramesStop() -> FrameStats { conversation.clock.endRecording() }
    func perfMemory() -> JSONValue { ProcessMetrics.memory() }
}

final class StatusViewController: UIViewController {
    private let label = UILabel()
    var message: String {
        get { label.text ?? "" }
        set { label.text = newValue }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        label.numberOfLines = 0
        label.textAlignment = .center
        label.textColor = .secondaryLabel
        label.accessibilityIdentifier = "status-message"
        label.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(label)
        NSLayoutConstraint.activate([
            label.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            label.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            label.widthAnchor.constraint(lessThanOrEqualTo: view.widthAnchor, constant: -48),
        ])
    }
}
