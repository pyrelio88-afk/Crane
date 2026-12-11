import CraneKit
import Foundation
import QuartzCore
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Display-link frame intervals (the native counterpart of the web bench's requestAnimationFrame loop) and a hook
/// the conversation view uses to coalesce streaming updates to one per frame.
final class FrameClock: NSObject {
    private var link: CADisplayLink?
    private var last: CFTimeInterval = 0
    private(set) var stats = FrameStats()
    var recording = false
    private var frameWaiters: [CheckedContinuation<Void, Never>] = []
    var onFrame: (() -> Void)?
    /// What the last flush did (set by the conversation view); frames over 33 ms are kept with it for diagnosis.
    var note = ""
    private(set) var longFrames: [String] = []

    #if os(macOS)
    func start(on view: NSView) {
        guard link == nil else { return }
        let l = view.displayLink(target: self, selector: #selector(tick(_:)))
        l.add(to: .main, forMode: .common)
        link = l
    }
    #else
    func start() {
        guard link == nil else { return }
        let l = CADisplayLink(target: self, selector: #selector(tick(_:)))
        l.add(to: .main, forMode: .common)
        link = l
    }
    #endif

    func stop() { link?.invalidate(); link = nil; last = 0 }
    var isRunning: Bool { link != nil }

    func beginRecording() { stats.reset(); longFrames.removeAll(); last = 0; recording = true }
    func endRecording() -> FrameStats { recording = false; return stats }

    /// Resolves after the next display refresh (the counterpart of awaiting requestAnimationFrame).
    @MainActor
    func nextFrame() async {
        guard link != nil else { await Task.yield(); return }
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in frameWaiters.append(c) }
    }

    @objc private func tick(_ l: CADisplayLink) {
        let now = CACurrentMediaTime()
        if recording, last > 0 {
            let ms = (now - last) * 1000
            stats.record(ms)
            if ms > 33.4, longFrames.count < 60 { longFrames.append("\(Int(ms)) ms after #\(stats.count) \(note)") }
        }
        note = ""
        last = now
        onFrame?()
        if !frameWaiters.isEmpty {
            let w = frameWaiters
            frameWaiters.removeAll()
            for c in w { c.resume() }
        }
    }
}

enum ProcessMetrics {
    /// phys_footprint (what Xcode's memory gauge shows) and resident size, in MB.
    static func memory() -> JSONValue {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<integer_t>.size)
        let kr = withUnsafeMutablePointer(to: &info) { ptr in
            ptr.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
        }
        guard kr == KERN_SUCCESS else { return .null }
        func mb(_ v: UInt64) -> JSONValue { .number((Double(v) / 1_048_576 * 10).rounded() / 10) }
        return ["physFootprintMB": mb(info.phys_footprint), "residentMB": mb(info.resident_size), "pid": .number(Double(getpid()))]
    }

    /// When the kernel started this process (wall clock), for launch → first screen.
    static func processStart() -> Date? {
        var kinfo = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
        guard sysctl(&mib, u_int(mib.count), &kinfo, &size, nil, 0) == 0 else { return nil }
        let tv = kinfo.kp_proc.p_un.__p_starttime
        return Date(timeIntervalSince1970: TimeInterval(tv.tv_sec) + TimeInterval(tv.tv_usec) / 1_000_000)
    }

    @MainActor
    static func coldStart(firstScreen: Date) -> JSONValue {
        guard let start = processStart() else { return .null }
        func rel(_ d: Date) -> JSONValue { .number((d.timeIntervalSince(start) * 1000 * 10).rounded() / 10) }
        var marks: [String: JSONValue] = [:]
        for (name, d) in LaunchMarks.marks { marks[name] = rel(d) }
        return ["processStartToFirstScreenMs": rel(firstScreen), "firstScreenEpochMs": .number((firstScreen.timeIntervalSince1970 * 1000).rounded()),
                "marksMs": .object(marks)]
    }
}

/// Wall-clock points on the way to the first screen (ms after process start in the cold-start metric), so a slow
/// launch says where the time went.
@MainActor
enum LaunchMarks {
    static var marks: [(String, Date)] = []
    static func mark(_ name: String) { marks.append((name, Date())) }
}

/// How the app was asked to connect (environment, set by CI, the UI tests or the user).
enum LaunchMode {
    case perf(control: URL)
    case direct(CoreEndpoint)
    case desktop

    /// CI launches the app once before the measured run (first launch after install pays one-time system work:
    /// signature / malware scan, dyld and font caches). That launch reports its own cold start and exits.
    static var isPerf: Bool { ProcessInfo.processInfo.environment["CRANE_PERF_CONTROL"] != nil }
    static var isWarmup: Bool { ProcessInfo.processInfo.environment["CRANE_PERF_WARMUP"] == "1" }

    static func fromEnvironment(_ env: [String: String] = ProcessInfo.processInfo.environment) -> LaunchMode {
        if let c = env["CRANE_PERF_CONTROL"], let u = URL(string: c) { return .perf(control: u) }
        if let b = env["CRANE_ENDPOINT"], let u = URL(string: b) { return .direct(CoreEndpoint(baseURL: u, token: env["CRANE_TOKEN"])) }
        return .desktop
    }
}

/// The warm-up launch CI does before the measured one: report the cold start of a first launch after install, exit.
@MainActor
enum PerfWarmup {
    static func client(_ base: String) -> String { LaunchMode.isWarmup ? "warmup-" + base : base }

    static func report(_ reporter: PerfReporter, firstScreen: Date) async {
        await reporter.metric(["client": .string(reporter.client), "warmup": .bool(true), "ok": .bool(true),
                               "coldStart": ProcessMetrics.coldStart(firstScreen: firstScreen)])
        await reporter.log("done")
    }
}
