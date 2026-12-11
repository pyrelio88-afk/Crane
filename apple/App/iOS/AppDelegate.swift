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
        let c = UISceneConfiguration(name: "Default", sessionRole: connectingSceneSession.role)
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
                    p.onPaired = { [weak self] ep in Task { @MainActor in try? await self?.start(endpoint: ep, perf: nil) } }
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
            window?.rootViewController = c.split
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
            model.startEvents()
            Task { await model.refreshApprovals() }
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

    init(model: ChatModel) {
        self.model = model
        sidebar = SidebarViewController(model: model)
        conversation = ConversationViewController(model: model)
        super.init()
        split.preferredDisplayMode = .oneBesideSecondary
        split.setViewController(sidebar, for: .primary)
        split.setViewController(conversation, for: .secondary)
        split.delegate = self
        model.onThreadsChanged = { [weak self] in self?.sidebar.reload() }
        model.onTimelineChanged = { [weak self] s, c in self?.conversation.timelineChanged(s, c) }
        model.onApprovalsChanged = { [weak self] in self?.conversation.approvalsChanged() }
        sidebar.onSelect = { [weak self] t in self?.open(t) }
        sidebar.onNewSession = { [weak self] in self?.newSession() }
    }

    /// On iPhone start on the list, not on an empty conversation.
    func splitViewController(_ svc: UISplitViewController, topColumnForCollapsingToProposedTopColumn proposedTopColumn: UISplitViewController.Column) -> UISplitViewController.Column {
        .primary
    }

    func open(_ t: ThreadRow) {
        guard let path = t.sessionPath else { return }
        split.show(.secondary)
        Task { try? await conversation.open(path: path, title: t.displayTitle) }
    }

    func newSession() {
        Task {
            let role = model.roles.first?.id ?? "coder"
            guard let path = try? await model.newSession(role: role) else { return }
            sidebar.reload()
            if let t = sidebar.select(path: path) { open(t) }
        }
    }

    // MARK: PerfDriver

    func perfOpen(path: String, title: String) async throws {
        sidebar.select(path: path)
        split.show(.secondary)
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
