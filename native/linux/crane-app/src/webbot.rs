//! A web Bot's page: its own WebKitGTK 6.0 `NetworkSession` (own data + cache directory = its own cookies),
//! and, when the Bot has a dedicated proxy, that session's custom proxy settings. No relay and no fallback: if the
//! proxy cannot be applied the view stays on about:blank with the reason. HTTP-proxy sign-in answers only the
//! `authenticate` challenges that come from that proxy; WebRTC is off for proxied views.
//!
//! Not wired into the window yet (Bot pages are a later stage); built and unit-tested now because the per-Bot
//! proxy is an agreed requirement and decides how sessions are created.
#![allow(dead_code)]

use std::path::Path;

use crane_client::proxy::{ProxySpec, Scheme, NO_WEBRTC_SCRIPT, SETUP_FAILURE};
use webkit::prelude::*;

pub struct BotView {
    pub view: webkit::WebView,
    pub session: webkit::NetworkSession,
    /// What the view was set up with ([`ProxySpec::key`]); a different key means a new view.
    pub proxy_key: Option<String>,
}

/// `partition` is a per-Bot directory under `$CRANE_HOME/state/bot-web/`.
pub fn create(partition: &Path, proxy: Option<ProxySpec>) -> Result<BotView, String> {
    if let Some(reason) = proxy.as_ref().and_then(ProxySpec::unsupported) {
        return Err(reason.to_string());
    }
    let data = partition.join("data");
    let cache = partition.join("cache");
    std::fs::create_dir_all(&data).map_err(|_| SETUP_FAILURE.to_string())?;
    std::fs::create_dir_all(&cache).map_err(|_| SETUP_FAILURE.to_string())?;
    let session = webkit::NetworkSession::new(data.to_str(), cache.to_str());
    if let Some(p) = &proxy {
        // Loopback is not exempt: a dedicated proxy is the only route.
        let mut settings = webkit::NetworkProxySettings::new(Some(&p.webkitgtk_uri()), &[]);
        session.set_proxy_settings(webkit::NetworkProxyMode::Custom, Some(&mut settings));
    }
    let view = webkit::WebView::builder().network_session(&session).build();
    if proxy.is_some() {
        if let Some(s) = WebViewExt::settings(&view) {
            s.set_enable_webrtc(false);
        }
        if let Some(ucm) = view.user_content_manager() {
            let script = webkit::UserScript::new(NO_WEBRTC_SCRIPT, webkit::UserContentInjectedFrames::AllFrames, webkit::UserScriptInjectionTime::Start, &[], &[]);
            ucm.add_script(&script);
        }
    }
    if let Some(p) = proxy.clone().filter(|p| p.scheme == Scheme::Http && p.has_auth()) {
        view.connect_authenticate(move |_, req| {
            if !req.is_for_proxy() {
                return false; // a website's own challenge: WebKit's default handling, never the proxy password
            }
            let host = req.host().map(|h| h.to_string()).unwrap_or_default();
            let port = u16::try_from(req.port()).ok();
            if !p.is_endpoint(&host, port) {
                req.cancel();
                return true;
            }
            let cred = webkit::Credential::new(p.username.as_deref().unwrap_or(""), p.password.as_deref().unwrap_or(""), webkit::CredentialPersistence::ForSession);
            req.authenticate(Some(&cred));
            true
        });
    }
    view.load_uri("about:blank");
    Ok(BotView { view, session, proxy_key: proxy.map(|p| p.key()) })
}
