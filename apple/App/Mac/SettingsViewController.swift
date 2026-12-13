import AppKit
import CoreImage
import CraneKit

/// 设置: appearance and server name (saved with Core's optimistic revision), connection, paired devices, and a
/// one-time pairing code with its QR code for the phone app.
@MainActor
final class SettingsViewController: NSViewController {
    let model: ChatModel
    private var snapshot: SettingsSnapshot?
    private let theme = NSPopUpButton()
    private let fontSize = NSStepper()
    private let fontSizeLabel = NSTextField(labelWithString: "")
    private let serverName = NSTextField(string: "")
    private let save = NSButton(title: "保存", target: nil, action: nil)
    private let status = NSTextField(labelWithString: "")
    private let connection = NSTextField(wrappingLabelWithString: "")
    private let devices = NSTextField(wrappingLabelWithString: "")
    private let pairButton = NSButton(title: "生成配对码", target: nil, action: nil)
    private let pairCode = NSTextField(labelWithString: "")
    private let qr = NSImageView()

    private static let themes: [(String, String)] = [("system", "跟随系统"), ("light", "浅色"), ("dark", "深色")]

    init(model: ChatModel) {
        self.model = model
        super.init(nibName: nil, bundle: nil)
        title = "设置"
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func loadView() {
        theme.addItems(withTitles: Self.themes.map(\.1))
        theme.setAccessibilityIdentifier("settings-theme")
        fontSize.minValue = 12; fontSize.maxValue = 20; fontSize.increment = 1
        fontSize.target = self; fontSize.action = #selector(fontChanged)
        fontSize.setAccessibilityIdentifier("settings-font-size")
        fontSizeLabel.setAccessibilityIdentifier("settings-font-size-value")
        serverName.placeholderString = "服务器名"
        serverName.setAccessibilityIdentifier("settings-server-name")
        serverName.widthAnchor.constraint(equalToConstant: 260).isActive = true
        save.target = self; save.action = #selector(saveClicked)
        save.setAccessibilityIdentifier("settings-save")
        status.setAccessibilityIdentifier("settings-status")
        status.textColor = .secondaryLabelColor
        connection.setAccessibilityIdentifier("settings-connection")
        devices.setAccessibilityIdentifier("settings-devices")
        pairButton.target = self; pairButton.action = #selector(pairClicked)
        pairButton.setAccessibilityIdentifier("settings-pair")
        pairCode.font = .monospacedSystemFont(ofSize: 22, weight: .semibold)
        pairCode.setAccessibilityIdentifier("settings-pair-code")
        qr.imageScaling = .scaleProportionallyUpOrDown
        qr.setAccessibilityIdentifier("settings-pair-qr")
        qr.widthAnchor.constraint(equalToConstant: 160).isActive = true
        qr.heightAnchor.constraint(equalToConstant: 160).isActive = true

        func row(_ title: String, _ views: [NSView]) -> NSStackView {
            let l = NSTextField(labelWithString: title)
            l.widthAnchor.constraint(equalToConstant: 80).isActive = true
            let s = NSStackView(views: [l] + views)
            s.spacing = 8
            return s
        }
        let stack = NSStackView(views: [
            row("外观", [theme]), row("字号", [fontSizeLabel, fontSize]), row("服务器名", [serverName]),
            row("", [save, status]), NSBox.separator(), row("连接", [connection]), row("设备", [devices]),
            NSBox.separator(), row("手机配对", [pairButton, pairCode]), qr,
        ])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 10
        stack.edgeInsets = NSEdgeInsets(top: 16, left: 16, bottom: 16, right: 16)
        let root = NSView(frame: NSRect(x: 0, y: 0, width: 560, height: 620))
        stack.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: root.topAnchor),
            stack.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            stack.trailingAnchor.constraint(lessThanOrEqualTo: root.trailingAnchor),
        ])
        view = root
    }

    override func viewDidAppear() {
        super.viewDidAppear()
        Task { await load() }
    }

    func load() async {
        do {
            let s = try await model.client.settings()
            show(s)
            let c = try await model.client.connection()
            connection.stringValue = [c.serverName, c.host.map { "\($0):\(c.port ?? 0)" }, c.lan == true ? "局域网已开启" : "仅本机",
                                      c.tls == true ? "HTTPS" : nil].compactMap { $0 }.joined(separator: " · ")
            let d = try await model.client.devices()
            devices.stringValue = d.isEmpty ? "没有已配对设备" : d.map { ($0.name ?? $0.id) + ($0.current == true ? "（本机）" : "") }.joined(separator: "\n")
        } catch {
            status.stringValue = "读取设置失败：\(error.localizedDescription)"
        }
    }

    private func show(_ s: SettingsSnapshot) {
        snapshot = s
        theme.selectItem(at: Self.themes.firstIndex { $0.0 == s.values.theme } ?? 0)
        fontSize.doubleValue = s.values.fontSize
        fontSizeLabel.stringValue = "\(Int(s.values.fontSize))"
        serverName.stringValue = s.values.serverName
    }

    @objc private func fontChanged() { fontSizeLabel.stringValue = "\(Int(fontSize.doubleValue))" }

    @objc private func saveClicked() {
        guard let s = snapshot else { return }
        var changes: [String: JSONValue] = [:]
        let t = Self.themes[max(0, theme.indexOfSelectedItem)].0
        if t != s.values.theme { changes["theme"] = .string(t) }
        if fontSize.doubleValue != s.values.fontSize { changes["fontSize"] = .number(fontSize.doubleValue) }
        let name = serverName.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        if name != s.values.serverName { changes["serverName"] = .string(name) }
        guard !changes.isEmpty else { status.stringValue = "没有改动"; return }
        Task {
            do {
                show(try await model.client.saveSettings(revision: s.revision, changes))
                status.stringValue = "已保存"
            } catch let e as ApiError where e.status == 409 {
                status.stringValue = "设置已在别处修改，已重新读取"
                await load()
            } catch {
                status.stringValue = "保存失败：\(error.localizedDescription)"
            }
        }
    }

    @objc private func pairClicked() {
        Task {
            do {
                let code = try await model.client.createPairingCode()
                pairCode.stringValue = code.code
                let base = model.client.baseURL.absoluteString
                let uri = "crane://pair?server=\(base.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? base)&code=\(code.code)"
                qr.image = Self.qrImage(uri)
            } catch {
                status.stringValue = "生成配对码失败：\(error.localizedDescription)"
            }
        }
    }

    static func qrImage(_ text: String) -> NSImage? {
        guard let f = CIFilter(name: "CIQRCodeGenerator") else { return nil }
        f.setValue(Data(text.utf8), forKey: "inputMessage")
        f.setValue("M", forKey: "inputCorrectionLevel")
        guard let out = f.outputImage?.transformed(by: CGAffineTransform(scaleX: 8, y: 8)) else { return nil }
        let rep = NSCIImageRep(ciImage: out)
        let img = NSImage(size: rep.size)
        img.addRepresentation(rep)
        return img
    }
}

/// 首次引导: the three steps (done when Core's data says so) and the one-click import of local configs.
@MainActor
final class OnboardingViewController: NSViewController {
    let model: ChatModel
    private let openPool: () -> Void
    private let stepsLabel = NSTextField(wrappingLabelWithString: "")
    private let importList = NSTextField(wrappingLabelWithString: "")
    private let importButton = NSButton(title: "导入全部可用配置", target: nil, action: nil)
    private let retry = NSButton(title: "重新查找", target: nil, action: nil)
    private let status = NSTextField(wrappingLabelWithString: "")
    private var ids: [String] = []
    private var busy = false

    init(model: ChatModel, openPool: @escaping () -> Void) {
        self.model = model
        self.openPool = openPool
        super.init(nibName: nil, bundle: nil)
        title = "开始使用"
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func loadView() {
        stepsLabel.setAccessibilityIdentifier("onboarding-steps")
        importList.setAccessibilityIdentifier("onboarding-import-list")
        importButton.target = self; importButton.action = #selector(importClicked)
        importButton.setAccessibilityIdentifier("onboarding-import")
        importButton.isHidden = true
        retry.target = self; retry.action = #selector(retryClicked)
        retry.setAccessibilityIdentifier("onboarding-retry")
        retry.isEnabled = false
        let add = NSButton(title: "新建 API 渠道…", target: self, action: #selector(addClicked))
        add.setAccessibilityIdentifier("onboarding-add-channel")
        status.setAccessibilityIdentifier("onboarding-status")
        let skip = NSButton(title: "跳过引导", target: self, action: #selector(skipClicked))
        skip.setAccessibilityIdentifier("onboarding-skip")
        let header = NSTextField(labelWithString: "本机配置导入（Claude Code / Codex / CC Switch）")
        let actions = NSStackView(views: [add, skip])
        let scanActions = NSStackView(views: [importButton, retry])
        let stack = NSStackView(views: [stepsLabel, actions, NSBox.separator(), header, importList, scanActions, status])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 10
        stack.edgeInsets = NSEdgeInsets(top: 16, left: 16, bottom: 16, right: 16)
        let root = NSView(frame: NSRect(x: 0, y: 0, width: 520, height: 420))
        stack.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: root.topAnchor),
            stack.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            stack.trailingAnchor.constraint(lessThanOrEqualTo: root.trailingAnchor),
            stepsLabel.widthAnchor.constraint(lessThanOrEqualToConstant: 480),
            importList.widthAnchor.constraint(lessThanOrEqualToConstant: 480),
            status.widthAnchor.constraint(lessThanOrEqualToConstant: 480),
        ])
        view = root
    }

    override func viewDidAppear() {
        super.viewDidAppear()
        Task { await load() }
    }

    @objc private func addClicked() { openPool() }
    @objc private func retryClicked() { Task { await load() } }

    private func load(result: String = "") async {
        guard !busy else { return }
        busy = true
        ids = []
        importButton.isHidden = true
        retry.isEnabled = false
        status.stringValue = result
        importList.stringValue = "正在查找本机配置…"
        defer { busy = false; retry.isEnabled = true }
        do {
            let steps = try await FirstRun.load(model.client)
            let linesOfSteps = NSMutableAttributedString(string: "")
            for (i, step) in steps.enumerated() {
                if i > 0 { linesOfSteps.append(NSAttributedString(string: "\n")) }
                linesOfSteps.append(step.done ? Glyph.done.inline() : NSAttributedString(string: "\(i + 1)."))
                linesOfSteps.append(NSAttributedString(string: " \(step.title)" + (step.done ? "（已完成）" : "：\(step.detail)")))
            }
            stepsLabel.attributedStringValue = linesOfSteps
            let scan = try await model.client.previewLocalImport()
            ids = scan.importableIDs
            var lines = scan.candidates.map { c in
                let state = c.duplicate == true ? "已导入" : (ids.contains(c.id) ? "可导入" : "不可导入")
                return "\(state) · \(c.name)（\(c.source)\(c.keyHint.map { " · \($0)" } ?? "")）\(c.note.map { " \($0)" } ?? "")"
            }
            lines += (scan.problems ?? []).map { "\($0.source)：\($0.message)" }
            importList.stringValue = lines.isEmpty ? "没有找到可导入的配置" : lines.joined(separator: "\n")
            importButton.title = "导入全部可用配置（\(ids.count)）"
            importButton.isHidden = ids.isEmpty
            importButton.isEnabled = !ids.isEmpty
        } catch {
            importList.stringValue = "读取失败：\(error.localizedDescription)"
        }
    }

    @objc private func importClicked() {
        guard !busy, !ids.isEmpty else { return }
        busy = true
        importButton.isEnabled = false
        retry.isEnabled = false
        status.stringValue = "正在导入…"
        Task {
            do {
                let r = try await model.client.runLocalImport(ids: ids)
                busy = false
                await load(result: "已导入 \(r.imported.count) 个，跳过 \(r.skipped.count) 个")
            } catch {
                busy = false
                importButton.isEnabled = true
                retry.isEnabled = true
                status.stringValue = "导入失败：\(error.localizedDescription)"
            }
        }
    }

    @objc private func skipClicked() {
        UserDefaults.standard.set(FirstRunState.skipped.rawValue, forKey: FirstRun.storageKey)
        view.window?.close()
    }
}

extension NSBox {
    static func separator() -> NSBox {
        let b = NSBox()
        b.boxType = .separator
        return b
    }
}
