import AppKit

// AppKit entry without a nib: the delegate builds the window and menus in code.
MainActor.assumeIsolated { LaunchMarks.mark("main") }
let app = NSApplication.shared
let appDelegate = AppDelegate()
app.delegate = appDelegate
app.setActivationPolicy(.regular)
app.run()
