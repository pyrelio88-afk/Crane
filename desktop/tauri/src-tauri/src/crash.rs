//! A Bot view's web process dying, on Windows (WebView2 `ProcessFailed`) and Linux (WebKitGTK
//! `web-process-terminated`). macOS gets the same from Tauri's web-content-process-terminate hook
//! (main.rs). Every platform then shows the Bot's crash state ("平台网页意外中断") and denies its pending
//! permission prompts; the page's refresh button reloads it, or opens it again when the whole browser
//! process went away (WebView2), since that view cannot be reloaded.

use tauri::{AppHandle, Manager, Webview};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Crash {
    /// The page's process ended or hangs: a reload brings it back.
    Reload,
    /// The view itself is gone (WebView2 browser process exited): it must be created again.
    Recreate,
}

/// WebView2 `COREWEBVIEW2_PROCESS_FAILED_KIND`: browser exited 0, render exited 1, render unresponsive 2,
/// frame render exited 3, utility 4, sandbox helper 5, GPU 6, PPAPI plugin 7 / broker 8, unknown 9.
/// Only the ones that break the Bot's page count; a subframe, GPU or utility process recovers by itself.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn from_webview2_kind(kind: i32) -> Option<Crash> {
    match kind {
        0 => Some(Crash::Recreate),
        1 | 2 => Some(Crash::Reload),
        _ => None,
    }
}

/// WebKitGTK `WebKitWebProcessTerminationReason`: crashed 0, exceeded memory limit 1, terminated by API 2.
/// Our own termination (closing a view) is not a crash, except in smoke mode where the test kills it on purpose.
#[cfg_attr(any(windows, target_os = "macos"), allow(dead_code))]
pub fn from_webkit_reason(reason: i32, smoke: bool) -> Option<Crash> {
    match reason {
        0 | 1 => Some(Crash::Reload),
        2 if smoke => Some(Crash::Reload),
        _ => None,
    }
}

#[cfg_attr(target_os = "macos", allow(dead_code))]
fn report(app: &AppHandle, label: &str, crash: Crash) {
    let (app, label) = (app.clone(), label.to_string());
    // Off the WebView's event: the handler takes the Bots lock and evaluates script on the main page.
    std::thread::spawn(move || app.state::<crate::bots::Bots>().view_crashed(&app, &label, crash == Crash::Recreate));
}

/// Watch a just-created Bot view. Any thread; the registration runs on the main thread.
pub fn watch(app: &AppHandle, view: &Webview) {
    let (app, label) = (app.clone(), view.label().to_string());
    let _ = view.with_webview(move |pw| platform::watch(pw, app, label));
}

#[cfg(windows)]
mod platform {
    use super::*;
    use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_PROCESS_FAILED_KIND;
    use webview2_com::ProcessFailedEventHandler;

    pub fn watch(pw: tauri::webview::PlatformWebview, app: AppHandle, label: String) {
        let result = unsafe {
            pw.controller().CoreWebView2().and_then(|core| {
                let handler = ProcessFailedEventHandler::create(Box::new(move |_sender, args| {
                    let Some(args) = args else { return Ok(()) };
                    let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                    args.ProcessFailedKind(&mut kind)?;
                    if let Some(crash) = from_webview2_kind(kind.0) {
                        crate::core::log_line(&format!("bot view {label}: WebView2 process failed (kind {})", kind.0));
                        report(&app, &label, crash);
                    }
                    Ok(())
                }));
                let mut token = 0i64;
                core.add_ProcessFailed(&handler, &mut token)
            })
        };
        if let Err(e) = result {
            crate::core::log_line(&format!("bot view crash watch: {e}"));
        }
    }

    /// Smoke test: end the renderer processes of this view's own WebView2 environment (one per Bot
    /// partition), as a renderer crash would.
    pub fn smoke_kill(pw: tauri::webview::PlatformWebview) -> Result<u32, String> {
        use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2Environment8, COREWEBVIEW2_PROCESS_KIND, COREWEBVIEW2_PROCESS_KIND_RENDERER};
        use windows::core::Interface;
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};
        unsafe {
            let env: ICoreWebView2Environment8 = pw.environment().cast().map_err(|e| e.to_string())?;
            let infos = env.GetProcessInfos().map_err(|e| e.to_string())?;
            let mut count = 0u32;
            infos.Count(&mut count).map_err(|e| e.to_string())?;
            let mut killed = 0;
            for i in 0..count {
                let info = infos.GetValueAtIndex(i).map_err(|e| e.to_string())?;
                let mut kind = COREWEBVIEW2_PROCESS_KIND::default();
                info.Kind(&mut kind).map_err(|e| e.to_string())?;
                if kind != COREWEBVIEW2_PROCESS_KIND_RENDERER {
                    continue;
                }
                let mut pid = 0i32;
                info.ProcessId(&mut pid).map_err(|e| e.to_string())?;
                let handle = OpenProcess(PROCESS_TERMINATE, 0, pid as u32);
                if !handle.is_null() {
                    if TerminateProcess(handle, 1) != 0 {
                        killed += 1;
                    }
                    CloseHandle(handle);
                }
            }
            Ok(killed)
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;

    // macOS: main.rs (on_web_content_process_terminate) covers every webview.
    pub fn watch(_pw: tauri::webview::PlatformWebview, _app: AppHandle, _label: String) {}

    /// Smoke test: WKWebView's own (private) way to end its web content process.
    pub fn smoke_kill(pw: tauri::webview::PlatformWebview) -> Result<u32, String> {
        use objc2::runtime::{AnyObject, Bool};
        use objc2::{msg_send, sel};
        let view = pw.inner() as *mut AnyObject;
        unsafe {
            let can: Bool = msg_send![view, respondsToSelector: sel!(_killWebContentProcess)];
            if !can.as_bool() {
                return Err("_killWebContentProcess unavailable".into());
            }
            let _: () = msg_send![view, _killWebContentProcess];
        }
        Ok(1)
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod platform {
    use super::*;
    use webkit2gtk::WebViewExt;

    pub fn watch(pw: tauri::webview::PlatformWebview, app: AppHandle, label: String) {
        pw.inner().connect_web_process_terminated(move |_view, reason| {
            let code = match reason {
                webkit2gtk::WebProcessTerminationReason::Crashed => 0,
                webkit2gtk::WebProcessTerminationReason::ExceededMemoryLimit => 1,
                webkit2gtk::WebProcessTerminationReason::TerminatedByApi => 2,
                _ => -1,
            };
            if let Some(crash) = from_webkit_reason(code, crate::smoke::enabled()) {
                crate::core::log_line(&format!("bot view {label}: web process terminated ({code})"));
                report(&app, &label, crash);
            }
        });
    }

    /// Smoke test: end this view's web process.
    pub fn smoke_kill(pw: tauri::webview::PlatformWebview) -> Result<u32, String> {
        pw.inner().terminate_web_process();
        Ok(1)
    }
}

/// Smoke test: crash a Bot view's page process; Ok(number of processes ended).
pub fn smoke_kill(view: &Webview) -> Result<u32, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    view.with_webview(move |pw| {
        let _ = tx.send(platform::smoke_kill(pw));
    })
    .map_err(|e| e.to_string())?;
    rx.recv_timeout(std::time::Duration::from_secs(10)).map_err(|_| "smoke kill timed out".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn which_process_failures_break_the_page() {
        assert_eq!(from_webview2_kind(0), Some(Crash::Recreate));
        assert_eq!(from_webview2_kind(1), Some(Crash::Reload));
        assert_eq!(from_webview2_kind(2), Some(Crash::Reload));
        for k in 3..=9 {
            assert_eq!(from_webview2_kind(k), None, "kind {k} recovers by itself");
        }
        assert_eq!(from_webkit_reason(0, false), Some(Crash::Reload));
        assert_eq!(from_webkit_reason(1, false), Some(Crash::Reload));
        assert_eq!(from_webkit_reason(2, false), None, "our own termination is not a crash");
        assert_eq!(from_webkit_reason(2, true), Some(Crash::Reload));
    }
}
