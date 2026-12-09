//! Popups (window.open) from Bot pages and pool sign-in windows (the policy of the retired Electron
//! shell's `decidePopup`): OAuth / SSO popups and same-site popups open as a child window that
//! shares the opener's isolated profile (WebView2 environment, WebKitGTK related view, or macOS
//! WKWebViewConfiguration, via `window_features`), so a sign-in finished in the popup lands in that
//! Bot's own session and `window.opener` still works. Google sign-in goes to the system browser (Google
//! refuses embedded WebViews); any other site opens in the system browser; anything else is denied.
//! A surface with a dedicated proxy never hands anything to the system browser (it would not go
//! through the proxy): those popups are denied, and its child popups get the same proxy (proxy.rs).

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;

use regex::Regex;
use tauri::webview::{NewWindowFeatures, NewWindowResponse, PermissionResponse};
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder, Wry};
use tauri_plugin_opener::OpenerExt;

use crate::bots::{is_google_oauth, top_level_url_allowed};

#[derive(Debug, PartialEq, Eq)]
pub enum Popup {
    Deny,
    External,
    Child { auth: bool },
}

fn oauth_host(host: &str) -> bool {
    matches!(host, "login.microsoftonline.com" | "login.live.com" | "appleid.apple.com" | "auth.openai.com" | "auth0.openai.com")
}

fn oauth_path(path: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)(^|/)(oauth2?|authorize|auth|login/oauth|sso|saml)(/|$)").expect("popup path regex")).is_match(path)
}

/// Approximate registrable domain, as `siteOf` in bot-views.mjs (handles co.uk, com.cn, ...).
fn site_of(host: &str) -> String {
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    let labels: Vec<&str> = lower.split('.').filter(|l| !l.is_empty()).collect();
    let last = labels.last().copied().unwrap_or("");
    if labels.len() <= 2 || last.bytes().all(|b| b.is_ascii_digit()) {
        return labels.join(".");
    }
    let second = labels[labels.len() - 2];
    let two_part = matches!(second, "co" | "com" | "net" | "org" | "gov" | "edu" | "ac") && last.len() == 2;
    labels[labels.len() - if two_part { 3 } else { 2 }..].join(".")
}

pub fn decide(target: &Url, opener: Option<&Url>) -> Popup {
    if !matches!(target.scheme(), "http" | "https") || !target.username().is_empty() || target.password().is_some() {
        return Popup::Deny;
    }
    if is_google_oauth(target) {
        return Popup::External;
    }
    let host = target.host_str().unwrap_or("").trim_end_matches('.').to_ascii_lowercase();
    if oauth_host(&host) || oauth_path(target.path()) {
        return Popup::Child { auth: true };
    }
    let same_site = opener.is_some_and(|o| matches!(o.scheme(), "http" | "https") && site_of(o.host_str().unwrap_or("")) == site_of(&host));
    if same_site {
        Popup::Child { auth: false }
    } else {
        Popup::External
    }
}

static SEQ: AtomicU64 = AtomicU64::new(0);

/// The `on_new_window` answer for a Bot surface whose webview is labelled `opener_label`.
pub fn respond(app: &AppHandle, opener_label: &str, target: Url, features: NewWindowFeatures) -> NewWindowResponse<Wry> {
    let opener = app.get_webview(opener_label).and_then(|v| v.url().ok());
    let proxy = crate::proxy::for_label(opener_label);
    match decide(&target, opener.as_ref()) {
        Popup::Deny => NewWindowResponse::Deny,
        Popup::External if proxy.is_some() => {
            crate::core::log_line("bot popup to another site denied: the system browser would bypass the dedicated proxy");
            NewWindowResponse::Deny
        }
        Popup::External => {
            let _ = app.opener().open_url(target.as_str(), None::<&str>);
            NewWindowResponse::Deny
        }
        Popup::Child { auth } => match open_child(app, auth, features, proxy) {
            Ok(window) => NewWindowResponse::Create { window },
            Err(e) => {
                crate::core::log_line(&format!("bot popup failed: {e}"));
                NewWindowResponse::Deny
            }
        },
    }
}

fn open_child(app: &AppHandle, auth: bool, features: NewWindowFeatures, proxy: Option<std::sync::Arc<crate::proxy::ProxySpec>>) -> tauri::Result<tauri::WebviewWindow> {
    let label = format!("bot-popup-{}", SEQ.fetch_add(1, Ordering::SeqCst) + 1);
    let proxied = proxy.is_some();
    let (nav_app, nav_label, popup_app, popup_label) = (app.clone(), label.clone(), app.clone(), label.clone());
    let blank = Url::parse("about:blank").expect("about:blank");
    // Our size first, then the page's requested features (which also carry the opener's profile).
    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(blank))
        .title(if auth { "登录" } else { "Crane" })
        .inner_size(if auth { 560.0 } else { 520.0 }, 700.0)
        .minimizable(!auth)
        .window_features(features)
        .on_document_title_changed(|w, title| {
            let _ = w.set_title(&title.chars().take(120).collect::<String>());
        })
        .on_navigation(move |next| {
            if is_google_oauth(next) {
                if !proxied {
                    let _ = nav_app.opener().open_url(next.as_str(), None::<&str>);
                }
                let (a, l) = (nav_app.clone(), nav_label.clone());
                std::thread::spawn(move || {
                    if let Some(w) = a.get_webview_window(&l) {
                        let _ = w.close();
                    }
                });
                return false;
            }
            top_level_url_allowed(next)
        })
        .on_new_window(move |next, f| respond(&popup_app, &popup_label, next, f))
        // A popup is neither a download surface nor a place to grant devices (the Bot view owns both).
        .on_download(|_, _| false)
        .on_permission_request(|_, _| PermissionResponse::Deny);
    if proxied {
        builder = builder.initialization_script_for_all_frames(crate::proxy::NO_WEBRTC_SCRIPT);
    }
    let window = builder.build()?;
    // Same profile as the opener, so already the same proxy and nothing else (WebView2 environment, WebKitGTK
    // context, WKWebsiteDataStore); the proxy's sign-in answer is per view on Windows / Linux. If it is not in
    // place in time, a proxy challenge fails (never a direct connection) and the opener's sign-in is reused.
    if let Some(p) = proxy {
        crate::proxy::remember(&label, p.clone());
        if let Err(e) = crate::proxy::attach(window.as_ref(), Some(p), "proxy") {
            crate::core::log_line(&format!("bot popup {label}: proxy sign-in setup: {e}"));
        }
    }
    Ok(window)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn popup_policy() {
        let opener = u("https://chat.example.com/c/1");
        assert_eq!(decide(&u("https://login.microsoftonline.com/common/oauth2/authorize"), Some(&opener)), Popup::Child { auth: true });
        assert_eq!(decide(&u("https://id.other.org/oauth/authorize?x=1"), Some(&opener)), Popup::Child { auth: true });
        assert_eq!(decide(&u("https://sso.vendor.io/saml/start"), Some(&opener)), Popup::Child { auth: true });
        assert_eq!(decide(&u("https://help.example.com/doc"), Some(&opener)), Popup::Child { auth: false });
        assert_eq!(decide(&u("https://news.other.org/a"), Some(&opener)), Popup::External);
        assert_eq!(decide(&u("https://accounts.google.com/o/oauth2/auth"), Some(&opener)), Popup::External);
        assert_eq!(decide(&u("file:///etc/passwd"), Some(&opener)), Popup::Deny);
        assert_eq!(decide(&u("https://u:p@example.com/"), Some(&opener)), Popup::Deny);
        assert_eq!(decide(&u("https://help.example.com/doc"), None), Popup::External);
    }

    #[test]
    fn site_of_handles_two_part_suffixes() {
        assert_eq!(site_of("a.b.example.co.uk"), "example.co.uk");
        assert_eq!(site_of("www.example.com."), "example.com");
        assert_eq!(site_of("10.0.0.1"), "10.0.0.1");
        assert_ne!(site_of("a.example.com"), site_of("a.example.org"));
    }
}
