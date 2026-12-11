//! A Bot page's camera / microphone / notification request that the user has not answered yet is held open
//! until they answer the shell's permission bar, so "allow" takes effect at once, without reloading the page
//! (Electron's permission handler was asynchronous the same way). Windows: the WebView2 request's deferral;
//! Linux: the WebKitGTK request object, kept and answered later. Tauri's permission callback must answer at
//! once, so `Bots::permission` answers "default" for a request it will ask about and notes it for the view;
//! the handler here (registered after wry's) then takes that request and holds it. macOS: WKWebView's
//! decision handler belongs to wry's delegate, so there the request is refused and the page reloaded after an
//! allow, as before.
//!
//! Windows also stops WebView2 from remembering an answer in the profile (`SavesInProfile`): Crane's own
//! grants decide every time, so revoking one in Crane applies to the next request at once.
//!
//! Held requests live on the main thread only (the platform objects are not `Send`).

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use tauri::{AppHandle, Manager, Webview};

/// Which pending prompts (`perm-N`) one held platform request waits for, and the answer so far: allowed
/// only if every one of them is allowed (a combined camera + microphone request asks twice).
#[derive(Debug, Default)]
pub struct Wait {
    waiting: HashSet<String>,
    allow: bool,
}

impl Wait {
    pub fn new(ids: &[String]) -> Self {
        Self { waiting: ids.iter().cloned().collect(), allow: true }
    }

    /// Record one answer; Some(final decision) once nothing is left to wait for.
    pub fn answer(&mut self, id: &str, allow: bool) -> Option<bool> {
        if !self.waiting.remove(id) {
            return None;
        }
        self.allow &= allow;
        self.waiting.is_empty().then_some(self.allow)
    }
}

#[cfg_attr(target_os = "macos", allow(dead_code))]
struct Held {
    wait: Wait,
    request: platform::Request,
}

thread_local! {
    /// Main thread only. Key: a held request's number; `IDS` maps each prompt id to it.
    static HELD: RefCell<HashMap<u64, Held>> = RefCell::new(HashMap::new());
    static IDS: RefCell<HashMap<String, u64>> = RefCell::new(HashMap::new());
    static SEQ: RefCell<u64> = const { RefCell::new(0) };
}

#[cfg_attr(target_os = "macos", allow(dead_code))]
fn hold(ids: Vec<String>, request: platform::Request) {
    let n = SEQ.with(|s| {
        *s.borrow_mut() += 1;
        *s.borrow()
    });
    IDS.with(|m| {
        let mut m = m.borrow_mut();
        for id in &ids {
            m.insert(id.clone(), n);
        }
    });
    HELD.with(|h| h.borrow_mut().insert(n, Held { wait: Wait::new(&ids), request }));
}

/// Main thread: answer a held request for prompt `id`. Returns whether one was held for it.
fn answer_here(id: &str, allow: bool) -> bool {
    let Some(n) = IDS.with(|m| m.borrow_mut().remove(id)) else { return false };
    let done = HELD.with(|h| {
        let mut h = h.borrow_mut();
        let decision = h.get_mut(&n)?.wait.answer(id, allow)?;
        h.remove(&n).map(|held| (held, decision))
    });
    if let Some((held, decision)) = done {
        platform::finish(held.request, decision);
    }
    true
}

/// Answer the held request for prompt `id` (any thread except the main one). Returns whether one was held:
/// when it was, the page already has its answer and must not be reloaded.
pub fn answer(app: &AppHandle, id: &str, allow: bool) -> bool {
    let (tx, rx) = std::sync::mpsc::channel();
    let id = id.to_string();
    if app.run_on_main_thread(move || {
        let _ = tx.send(answer_here(&id, allow));
    })
    .is_err()
    {
        return false;
    }
    rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap_or(false)
}

/// Whether this platform can hold a request (else Crane refuses it and reloads after an allow).
pub const SUPPORTED: bool = cfg!(any(windows, all(unix, not(target_os = "macos"))));

/// Watch a just-created Bot view's permission requests. Any thread; the registration runs on the main thread.
pub fn watch(app: &AppHandle, view: &Webview) {
    let (app, label) = (app.clone(), view.label().to_string());
    let _ = view.with_webview(move |pw| platform::watch(pw, app, label));
}

#[cfg_attr(target_os = "macos", allow(dead_code))]
fn take_asks(app: &AppHandle, label: &str) -> Vec<String> {
    app.state::<crate::bots::Bots>().take_asks(label)
}

#[cfg(windows)]
mod platform {
    use super::*;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Deferral, ICoreWebView2PermissionRequestedEventArgs, ICoreWebView2PermissionRequestedEventArgs3, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
        COREWEBVIEW2_PERMISSION_STATE_DENY,
    };
    use webview2_com::PermissionRequestedEventHandler;
    use windows::core::Interface;

    pub struct Request {
        args: ICoreWebView2PermissionRequestedEventArgs,
        deferral: ICoreWebView2Deferral,
    }

    pub fn watch(pw: tauri::webview::PlatformWebview, app: AppHandle, label: String) {
        let result = unsafe {
            pw.controller().CoreWebView2().and_then(|core| {
                // Runs after wry's handler, which asked Bots::permission.
                let handler = PermissionRequestedEventHandler::create(Box::new(move |_sender, args| {
                    let Some(args) = args else { return Ok(()) };
                    // Crane's grants decide every time; WebView2 must not remember an answer by itself.
                    if let Ok(a3) = args.cast::<ICoreWebView2PermissionRequestedEventArgs3>() {
                        let _ = a3.SetSavesInProfile(false);
                    }
                    let ids = take_asks(&app, &label);
                    if ids.is_empty() {
                        return Ok(());
                    }
                    let deferral = args.GetDeferral()?;
                    hold(ids, Request { args, deferral });
                    Ok(())
                }));
                let mut token = 0i64;
                core.add_PermissionRequested(&handler, &mut token)
            })
        };
        if let Err(e) = result {
            crate::core::log_line(&format!("bot view permission watch: {e}"));
        }
    }

    pub fn finish(r: Request, allow: bool) {
        unsafe {
            let _ = r.args.SetState(if allow { COREWEBVIEW2_PERMISSION_STATE_ALLOW } else { COREWEBVIEW2_PERMISSION_STATE_DENY });
            let _ = r.deferral.Complete();
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;

    pub struct Request;

    pub fn watch(_pw: tauri::webview::PlatformWebview, _app: AppHandle, _label: String) {}

    pub fn finish(_r: Request, _allow: bool) {}
}

#[cfg(not(any(windows, target_os = "macos")))]
mod platform {
    use super::*;
    use webkit2gtk::{PermissionRequest, PermissionRequestExt, WebViewExt};

    pub struct Request(PermissionRequest);

    pub fn watch(pw: tauri::webview::PlatformWebview, app: AppHandle, label: String) {
        // wry's handler runs first and returns false for a request Crane asks about, so this one gets it.
        pw.inner().connect_permission_request(move |_view, request| {
            let ids = take_asks(&app, &label);
            if ids.is_empty() {
                return false;
            }
            hold(ids, Request(request.clone()));
            true
        });
    }

    pub fn finish(r: Request, allow: bool) {
        if allow {
            r.0.allow();
        } else {
            r.0.deny();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_held_request_is_allowed_only_when_every_prompt_is() {
        let ids = vec!["perm-1".to_string(), "perm-2".to_string()];
        let mut w = Wait::new(&ids);
        assert_eq!(w.answer("perm-9", true), None, "not ours");
        assert_eq!(w.answer("perm-1", true), None, "still waiting for the camera");
        assert_eq!(w.answer("perm-1", true), None, "answered twice");
        assert_eq!(w.answer("perm-2", true), Some(true));
        let mut w = Wait::new(&ids);
        assert_eq!(w.answer("perm-1", false), None);
        assert_eq!(w.answer("perm-2", true), Some(false), "one refusal refuses the request");
        let mut w = Wait::new(&ids[..1]);
        assert_eq!(w.answer("perm-1", false), Some(false));
    }
}
