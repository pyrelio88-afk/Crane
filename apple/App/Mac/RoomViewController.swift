import AppKit
import CraneKit

/// 群聊: the room's lines (`GET /api/rooms/:id/events?stream=0`) and a composer (`POST …/messages`; @name mentions
/// are resolved by Core). Refreshes while the room is answering.
@MainActor
final class RoomViewController: NSViewController, NSTextFieldDelegate {
    let model: ChatModel
    let room: ThreadRow
    private let log = NSTextView()
    private let input = NSTextField(string: "")
    private let status = NSTextField(labelWithString: "")
    private var polling: Task<Void, Never>?

    init(model: ChatModel, room: ThreadRow) {
        self.model = model
        self.room = room
        super.init(nibName: nil, bundle: nil)
        title = "# " + room.displayTitle
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func loadView() {
        log.isEditable = false
        log.font = .systemFont(ofSize: Theme.bodySize)
        log.setAccessibilityIdentifier("room-log")
        log.isVerticallyResizable = true
        log.autoresizingMask = [.width]
        log.textContainer?.widthTracksTextView = true
        let scroll = NSScrollView()
        scroll.documentView = log
        scroll.hasVerticalScroller = true
        input.placeholderString = "发到群里（@成员 点名）"
        input.setAccessibilityIdentifier("room-input")
        input.target = self
        input.action = #selector(sendClicked)
        let send = NSButton(title: "发送", target: self, action: #selector(sendClicked))
        send.setAccessibilityIdentifier("room-send")
        status.setAccessibilityIdentifier("room-status")
        status.textColor = .secondaryLabelColor
        let members = NSTextField(labelWithString: "成员：" + ((room.members ?? []).isEmpty ? "无" : (room.members ?? []).joined(separator: "、")))
        members.setAccessibilityIdentifier("room-members")
        let root = NSView(frame: NSRect(x: 0, y: 0, width: 720, height: 560))
        for v in [members, scroll, input, send, status] as [NSView] { v.translatesAutoresizingMaskIntoConstraints = false; root.addSubview(v) }
        NSLayoutConstraint.activate([
            members.topAnchor.constraint(equalTo: root.topAnchor, constant: 10),
            members.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 12),
            scroll.topAnchor.constraint(equalTo: members.bottomAnchor, constant: 8),
            scroll.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 12),
            scroll.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -12),
            scroll.bottomAnchor.constraint(equalTo: input.topAnchor, constant: -8),
            input.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 12),
            input.trailingAnchor.constraint(equalTo: send.leadingAnchor, constant: -8),
            input.bottomAnchor.constraint(equalTo: status.topAnchor, constant: -6),
            send.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -12),
            send.centerYAnchor.constraint(equalTo: input.centerYAnchor),
            status.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 12),
            status.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -10),
        ])
        view = root
    }

    override func viewDidAppear() {
        super.viewDidAppear()
        Task { await load() }
    }

    override func viewDidDisappear() {
        super.viewDidDisappear()
        polling?.cancel()
    }

    @discardableResult
    func load() async -> Bool {
        do {
            let page = try await model.client.json("GET", "/api/rooms/\(CoreClient.escape(room.id))/events?stream=0")
            let lines = (page["entries"]?.arrayValue ?? []).map { e -> String in
                let from = e["from"]?.stringValue ?? "?"
                return "\(from == "user" ? "我" : from)：\(e["text"]?.stringValue ?? "")"
            }
            log.string = lines.joined(separator: "\n\n")
            log.scrollToEndOfDocument(nil)
            let running = page["running"]?.boolValue ?? false
            status.stringValue = running ? "群里正在回复…" : ""
            return running
        } catch {
            status.stringValue = "读取群聊失败：\(error.localizedDescription)"
            return false
        }
    }

    @objc private func sendClicked() {
        let text = input.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        input.stringValue = ""
        Task {
            do {
                try await model.client.postToRoom(id: room.id, text: text)
            } catch {
                input.stringValue = text
                status.stringValue = "发送失败：\(error.localizedDescription)"
                return
            }
            polling?.cancel()
            polling = Task { [weak self] in
                while let self, !Task.isCancelled {
                    let running = await self.load()
                    if !running { break }
                    try? await Task.sleep(nanoseconds: 800_000_000)
                }
            }
        }
    }
}
