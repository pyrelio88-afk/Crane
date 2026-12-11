import AppKit
import CraneKit

/// 代码工作区 of the open session: branch and changed files, the diff, stage all and commit.
@MainActor
final class CodeWorkspaceViewController: NSViewController {
    let model: ChatModel
    var threadKey: String? { didSet { if isViewLoaded { Task { await load() } } } }
    private let header = NSTextField(labelWithString: "")
    private let files = NSTextField(wrappingLabelWithString: "")
    private let diff = NSTextView()
    private let message = NSTextField(string: "")
    private let stageButton = NSButton(title: "全部暂存", target: nil, action: nil)
    private let commitButton = NSButton(title: "提交", target: nil, action: nil)
    private let status = NSTextField(labelWithString: "")

    init(model: ChatModel) {
        self.model = model
        super.init(nibName: nil, bundle: nil)
        title = "代码工作区"
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func loadView() {
        header.font = .systemFont(ofSize: 13, weight: .semibold)
        header.setAccessibilityIdentifier("code-branch")
        files.setAccessibilityIdentifier("code-files")
        files.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
        diff.isEditable = false
        diff.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
        diff.setAccessibilityIdentifier("code-diff")
        let diffScroll = NSScrollView()
        diffScroll.documentView = diff
        diffScroll.hasVerticalScroller = true
        diff.autoresizingMask = [.width]
        diff.isVerticallyResizable = true
        diff.textContainer?.widthTracksTextView = true
        message.placeholderString = "提交说明"
        message.setAccessibilityIdentifier("code-commit-message")
        stageButton.target = self; stageButton.action = #selector(stageClicked)
        stageButton.setAccessibilityIdentifier("code-stage-all")
        commitButton.target = self; commitButton.action = #selector(commitClicked)
        commitButton.setAccessibilityIdentifier("code-commit")
        status.setAccessibilityIdentifier("code-status")
        status.textColor = .secondaryLabelColor
        let actions = NSStackView(views: [stageButton, message, commitButton, status])
        actions.spacing = 8
        message.widthAnchor.constraint(equalToConstant: 280).isActive = true
        let root = NSView(frame: NSRect(x: 0, y: 0, width: 820, height: 600))
        for v in [header, files, diffScroll, actions] as [NSView] { v.translatesAutoresizingMaskIntoConstraints = false; root.addSubview(v) }
        NSLayoutConstraint.activate([
            header.topAnchor.constraint(equalTo: root.topAnchor, constant: 12),
            header.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 12),
            files.topAnchor.constraint(equalTo: header.bottomAnchor, constant: 8),
            files.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 12),
            files.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -12),
            diffScroll.topAnchor.constraint(equalTo: files.bottomAnchor, constant: 8),
            diffScroll.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 12),
            diffScroll.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -12),
            diffScroll.bottomAnchor.constraint(equalTo: actions.topAnchor, constant: -10),
            actions.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 12),
            actions.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -12),
        ])
        view = root
    }

    override func viewDidAppear() {
        super.viewDidAppear()
        Task { await load() }
    }

    func load() async {
        guard let tk = threadKey else { header.stringValue = "先打开一个会话"; return }
        do {
            let s = try await model.client.gitStatus(threadKey: tk)
            guard s.git else { header.stringValue = "这个会话的工作区不是 Git 仓库"; files.stringValue = ""; diff.string = ""; return }
            header.stringValue = "分支 \(s.branch)" + ((s.ahead ?? 0) > 0 ? " · 领先 \(s.ahead!)" : "") + (s.clean ? " · 没有改动" : "")
            files.stringValue = s.entries.map { "\($0.x ?? ".")\($0.y ?? ".") \($0.path)" }.joined(separator: "\n")
            let unstaged = try await model.client.gitDiff(threadKey: tk).rawDiff
            let staged = try await model.client.gitDiff(threadKey: tk, staged: true).rawDiff
            diff.string = [staged.isEmpty ? nil : "# 已暂存\n" + staged, unstaged.isEmpty ? nil : "# 未暂存\n" + unstaged].compactMap { $0 }.joined(separator: "\n")
            commitButton.isEnabled = !staged.isEmpty
            stageButton.isEnabled = !unstaged.isEmpty || s.entries.contains { $0.untracked == true || $0.unstaged == true }
        } catch {
            header.stringValue = "读取工作区失败：\(error.localizedDescription)"
        }
    }

    @objc private func stageClicked() {
        guard let tk = threadKey else { return }
        Task {
            do { try await model.client.gitStageAll(threadKey: tk); status.stringValue = "已暂存" } catch { status.stringValue = "暂存失败：\(error.localizedDescription)" }
            await load()
        }
    }

    @objc private func commitClicked() {
        guard let tk = threadKey else { return }
        let msg = message.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !msg.isEmpty else { status.stringValue = "写一句提交说明"; return }
        Task {
            do { try await model.client.gitCommit(threadKey: tk, message: msg); status.stringValue = "已提交"; message.stringValue = "" }
            catch { status.stringValue = "提交失败：\(error.localizedDescription)" }
            await load()
        }
    }
}
