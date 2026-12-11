//! A Bot view's own back/forward history, read from the platform WebView (WebView2 `CanGoBack` /
//! `CanGoForward`, WKWebView `canGoBack` / `canGoForward`, WebKitGTK `can_go_back` / `can_go_forward`) and
//! driven through it (`GoBack` / `GoForward`), the same as Electron's `navigationHistory`. Read after every
//! page load, after the shell's back/forward, and once a second for the shown Bot (in-page navigation such
//! as `history.pushState` fires no load event); a change re-sends the Bot's state to the main page.

use tauri::Webview;

/// (can go back, can go forward) of a view; None when it could not be read (view closing).
pub fn read(view: &Webview) -> Option<(bool, bool)> {
    let (tx, rx) = std::sync::mpsc::channel();
    view.with_webview(move |pw| {
        let _ = tx.send(platform::read(pw));
    })
    .ok()?;
    rx.recv_timeout(std::time::Duration::from_secs(5)).ok().flatten()
}

/// Go one entry back or forward in the view's own history. Ok(false) when there is nothing there.
pub fn go(view: &Webview, forward: bool) -> Result<bool, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    view.with_webview(move |pw| {
        let _ = tx.send(platform::go(pw, forward));
    })
    .map_err(|e| e.to_string())?;
    rx.recv_timeout(std::time::Duration::from_secs(5)).map_err(|_| "history timed out".to_string())?
}

#[cfg(windows)]
mod platform {
    pub fn read(pw: tauri::webview::PlatformWebview) -> Option<(bool, bool)> {
        unsafe {
            let core = pw.controller().CoreWebView2().ok()?;
            let (mut back, mut fwd) = (windows::core::BOOL::default(), windows::core::BOOL::default());
            core.CanGoBack(&mut back).ok()?;
            core.CanGoForward(&mut fwd).ok()?;
            Some((back.as_bool(), fwd.as_bool()))
        }
    }

    pub fn go(pw: tauri::webview::PlatformWebview, forward: bool) -> Result<bool, String> {
        unsafe {
            let core = pw.controller().CoreWebView2().map_err(|e| e.to_string())?;
            let mut can = windows::core::BOOL::default();
            if forward { core.CanGoForward(&mut can) } else { core.CanGoBack(&mut can) }.map_err(|e| e.to_string())?;
            if !can.as_bool() {
                return Ok(false);
            }
            if forward { core.GoForward() } else { core.GoBack() }.map_err(|e| e.to_string())?;
        }
        Ok(true)
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use objc2::msg_send;
    use objc2::runtime::{AnyObject, Bool};

    pub fn read(pw: tauri::webview::PlatformWebview) -> Option<(bool, bool)> {
        let view = pw.inner() as *mut AnyObject;
        if view.is_null() {
            return None;
        }
        unsafe {
            let back: Bool = msg_send![view, canGoBack];
            let fwd: Bool = msg_send![view, canGoForward];
            Some((back.as_bool(), fwd.as_bool()))
        }
    }

    pub fn go(pw: tauri::webview::PlatformWebview, forward: bool) -> Result<bool, String> {
        let view = pw.inner() as *mut AnyObject;
        if view.is_null() {
            return Err("no view".into());
        }
        unsafe {
            // goBack / goForward answer nil when there is no such entry.
            let nav: *mut AnyObject = if forward { msg_send![view, goForward] } else { msg_send![view, goBack] };
            Ok(!nav.is_null())
        }
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod platform {
    use webkit2gtk::WebViewExt;

    pub fn read(pw: tauri::webview::PlatformWebview) -> Option<(bool, bool)> {
        let v = pw.inner();
        Some((v.can_go_back(), v.can_go_forward()))
    }

    pub fn go(pw: tauri::webview::PlatformWebview, forward: bool) -> Result<bool, String> {
        let v = pw.inner();
        match (forward, v.can_go_back(), v.can_go_forward()) {
            (true, _, true) => v.go_forward(),
            (false, true, _) => v.go_back(),
            _ => return Ok(false),
        }
        Ok(true)
    }
}
