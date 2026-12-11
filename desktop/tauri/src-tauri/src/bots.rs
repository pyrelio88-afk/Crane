//! Bot web pages as native child webviews of the main window (Tauri multiwebview), one isolated
//! browsing profile per Core partition. Ported from the retired Electron shell at reduced scope; the
//! gaps are listed in desktop/tauri/README.md.
//!
//! Isolation: every partition gets its own WebView data directory (Windows WebView2 environment,
//! Linux WebKitGTK context) or, on macOS 14+, its own WKWebsiteDataStore (`profile_identifier`).
//! Anything that cannot be isolated is refused (fail closed). A Bot with a dedicated proxy goes only
//! through that proxy, set with the WebView's own proxy support (proxy.rs); what a platform cannot do
//! is refused, never sent over the OS proxy or the local network.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::webview::{DownloadEvent, PageLoadEvent, PermissionKind, PermissionResponse, Webview, WebviewBuilder};
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_opener::OpenerExt;

use crate::core::{url_encode, Core};
use crate::proxy::{self, ProxySpec};
use crate::shell::ShellState;

const ISOLATION_FAILURE: &str = "无法为这个 Bot 建立独立的网页会话，已停止加载（不会改用共享会话）。";
const GOOGLE_HANDOFF: &str = "已打开系统默认浏览器。完成 Google 登录后，可将平台会话导入这个账号。";
const RENDERER_GONE: &str = "平台网页意外中断。重新打开后可继续使用。";
const HIDDEN_TTL: Duration = Duration::from_secs(90);
const MAX_WARM: usize = 4;

#[derive(Default)]
pub struct Bots {
    inner: Mutex<Inner>,
}

#[derive(Default)]
struct Inner {
    views: HashMap<String, Rec>,
    active: Option<String>,
    bounds: Option<(f64, f64, f64, f64)>,
    overlay: u32,
    seq: u64,
    state_seq: u64,
    perm_seq: u64,
    pending: HashMap<String, Pending>,
    dl_seq: u64,
    downloads: HashMap<String, Vec<Download>>,
    logins: HashSet<String>,
    /// Smoke test: crash states shown per Bot, and every download event sent to the main page.
    crashes: HashMap<String, u32>,
    smoke_downloads: Vec<Value>,
    /// Prompts just raised for a view's permission request, for permwait.rs to hold that request (by label).
    asks: HashMap<String, (Instant, Vec<String>)>,
}

/// A view's prompts belong to the request being handled right now (same main-thread dispatch).
const ASK_FRESH: Duration = Duration::from_millis(500);

struct Rec {
    label: String,
    partition: String,
    network: String,
    proxy_key: Option<String>,
    grants: HashSet<String>,
    once: HashSet<String>,
    loads: u32,
    /// The view's WebView2 browser process exited: it cannot be reloaded, only opened again.
    dead: bool,
    /// Its own back / forward history as the platform WebView reports it (nav.rs), and the last status sent.
    can_back: bool,
    can_fwd: bool,
    status: &'static str,
    last_used: Instant,
    pin_until: Option<Instant>,
}

struct Pending {
    bot_id: String,
    origin: String,
    permissions: Vec<String>,
}

struct Download {
    id: String,
    url: String,
    path: PathBuf,
    state: &'static str,
    filename: String,
    /// Bytes so far / expected (0 = not known), and when progress was last sent.
    received: u64,
    total: u64,
    sent: Option<Instant>,
}

/// At most this often per download while it comes in (the final state is always sent).
const DOWNLOAD_PROGRESS_EVERY: Duration = Duration::from_millis(250);

struct WebSession {
    url: String,
    partition: String,
    network: String,
    proxy_path: Option<String>,
    proxy: Option<Arc<ProxySpec>>,
    permissions: Vec<Value>,
}

/// How a partition reaches the network: its mode and, for "proxy", the dedicated proxy.
#[cfg_attr(target_os = "macos", allow(dead_code))] // macOS reads only the proxy
struct Net<'a> {
    network: &'a str,
    proxy: Option<&'a ProxySpec>,
}

// ---------------------------------------------------------------- policy (mirrors bot-views.mjs)

fn sha_hex(s: &str) -> String {
    Sha256::digest(s.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

fn safe_account_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn account_partition_allowed(account_id: &str, partition: &str) -> bool {
    if account_id.is_empty() || account_id.len() > 256 {
        return false;
    }
    let canonical = if safe_account_id(account_id) {
        format!("persist:crane-bot-account-{account_id}")
    } else {
        format!("persist:crane-bot-account-.{}", sha_hex(account_id))
    };
    let legacy: String = account_id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).collect();
    partition == canonical || partition == format!("persist:crane-bot-account-{legacy}")
}

fn bot_partition_allowed(bot_id: &str, partition: &str, account_id: Option<&str>) -> bool {
    if partition == format!("persist:crane-bot-{bot_id}") {
        let first_ok = bot_id.chars().next().is_some_and(|c| c.is_ascii_alphanumeric());
        let rest_ok = bot_id.len() <= 128 && bot_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'.' || b == b'-');
        return first_ok && rest_ok && !bot_id.to_ascii_lowercase().starts_with("account-");
    }
    account_id.is_some_and(|a| account_partition_allowed(a, partition))
}

pub(crate) fn top_level_url_allowed(url: &Url) -> bool {
    url.as_str() == "about:blank" || ((url.scheme() == "https" || url.scheme() == "http") && url.username().is_empty() && url.password().is_none())
}

pub(crate) fn is_google_oauth(url: &Url) -> bool {
    let host = url.host_str().unwrap_or("").trim_end_matches('.').to_ascii_lowercase();
    top_level_url_allowed(url) && (host == "accounts.google.com" || host.ends_with(".accounts.google.com") && host.matches('.').count() == 3)
}

fn origin_of(url: &Url) -> Option<String> {
    let o = url.origin();
    o.is_tuple().then(|| o.ascii_serialization())
}

fn safe_segment(raw: &str) -> String {
    let s: String = raw.chars().map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' { c } else { '_' }).take(96).collect();
    let s = if s.starts_with('.') { format!("_{}", &s[1..]) } else { s };
    if s.is_empty() { "bot".into() } else { s }
}

fn safe_download_name(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = base.chars().map(|c| if (c as u32) < 0x20 || c == '\u{7f}' || "<>:\"|?*".contains(c) { '_' } else { c }).collect();
    let cleaned: String = cleaned.trim_start_matches('.').trim().chars().take(160).collect();
    if cleaned.is_empty() { "download".into() } else { cleaned }
}

fn label_for(bot_id: &str, seq: u64) -> String {
    let id: String = bot_id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).take(64).collect();
    format!("bot-{id}-{seq}")
}

#[cfg(target_os = "macos")]
pub(crate) fn macos_major() -> u32 {
    use std::sync::OnceLock;
    static V: OnceLock<u32> = OnceLock::new();
    *V.get_or_init(|| {
        std::process::Command::new("sw_vers")
            .arg("-productVersion")
            .output()
            .ok()
            .and_then(|o| String::from_utf8_lossy(&o.stdout).split('.').next().and_then(|s| s.trim().parse().ok()))
            .unwrap_or(0)
    })
}

/// Apply the partition's isolated profile to a builder; None when this OS cannot isolate it.
/// The partition's WKWebsiteDataStore identifier (macOS 14+).
fn store_id(partition: &str) -> [u8; 16] {
    let digest = Sha256::digest(partition.as_bytes());
    let mut id = [0u8; 16];
    id.copy_from_slice(&digest[..16]);
    id
}

fn isolate<B, D, P>(app: &AppHandle, partition: &str, net: &Net, builder: B, data_dir: D, profile: P) -> Option<B>
where
    D: FnOnce(B, PathBuf, Option<String>) -> B,
    P: FnOnce(B, [u8; 16]) -> B,
{
    let id = store_id(partition);
    let _ = (&profile, &id);
    #[cfg(target_os = "macos")]
    {
        let _ = (app, net, &data_dir);
        if macos_major() < 14 {
            return None;
        }
        return Some(profile(builder, id));
    }
    #[cfg(not(target_os = "macos"))]
    {
        let base = app.path().app_local_data_dir().ok()?.join("bot-profiles").join(&sha_hex(partition)[..32]);
        std::fs::create_dir_all(&base).ok()?;
        // WebView2 takes browser arguments per environment (= per data directory): "direct" turns off
        // the OS proxy, a dedicated proxy is this partition's only route. WebKitGTK gets the same per
        // context from proxy::attach.
        let args = if cfg!(windows) { proxy::webview2_args(net.network, net.proxy) } else { None };
        Some(data_dir(builder, base, args))
    }
}

fn isolate_webview(app: &AppHandle, partition: &str, net: &Net, b: WebviewBuilder<tauri::Wry>) -> Option<WebviewBuilder<tauri::Wry>> {
    #[cfg(target_os = "macos")]
    if let Some(p) = net.proxy {
        // The view's own configuration carries the proxy on the partition's data store (main thread).
        return proxy::macos_configuration(store_id(partition), p).ok().map(|c| b.with_webview_configuration(c));
    }
    isolate(
        app,
        partition,
        net,
        b,
        |b, dir, args| {
            let b = b.data_directory(dir);
            match args {
                Some(a) => b.additional_browser_args(&a),
                None => b,
            }
        },
        |b, id| b.profile_identifier(id),
    )
}

fn isolate_window<'a>(app: &AppHandle, partition: &str, net: &Net, b: WebviewWindowBuilder<'a, tauri::Wry, AppHandle>) -> Option<WebviewWindowBuilder<'a, tauri::Wry, AppHandle>> {
    #[cfg(target_os = "macos")]
    if let Some(p) = net.proxy {
        return proxy::macos_configuration(store_id(partition), p).ok().map(|c| b.with_webview_configuration(c));
    }
    isolate(
        app,
        partition,
        net,
        b,
        |b, dir, args| {
            let b = b.data_directory(dir);
            match args {
                Some(a) => b.additional_browser_args(&a),
                None => b,
            }
        },
        |b, id| b.profile_identifier(id),
    )
}

// ---------------------------------------------------------------- Core lookups

fn fetch_bot_session(app: &AppHandle, bot_id: &str) -> Result<WebSession, String> {
    let data = app.state::<Core>().request("GET", &format!("/api/bots/{}/web-session", url_encode(bot_id)), None)?;
    let url = Url::parse(data.get("url").and_then(Value::as_str).unwrap_or("")).map_err(|_| "invalid web session")?;
    let partition = data.get("partition").and_then(Value::as_str).unwrap_or("").to_string();
    let account = data.get("accountId").and_then(Value::as_str);
    let network = data.get("network").and_then(Value::as_str).unwrap_or("").to_string();
    let proxy_path = data.get("proxyPath").and_then(Value::as_str);
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || !bot_partition_allowed(bot_id, &partition, account)
        || !matches!(network.as_str(), "proxy" | "system" | "direct")
        || (network == "proxy") != proxy_path.is_some()
    {
        return Err("invalid web session".into());
    }
    let permissions = data.get("permissions").and_then(Value::as_array).cloned().unwrap_or_default();
    Ok(WebSession { url: url.to_string(), partition, network, proxy_path: proxy_path.map(str::to_string), proxy: None, permissions })
}

fn fetch_account_session(app: &AppHandle, account_id: &str) -> Result<WebSession, String> {
    let data = app.state::<Core>().request("GET", &format!("/api/bot-accounts/{}/login-session", url_encode(account_id)), None)?;
    let partition = data.get("partition").and_then(Value::as_str).unwrap_or("").to_string();
    let login = data.get("loginUrl").and_then(Value::as_str).unwrap_or("");
    let url = Url::parse(login).map_err(|_| "invalid account session")?;
    let network = data.get("network").and_then(Value::as_str).unwrap_or("").to_string();
    let proxy_path = data.get("proxyPath").and_then(Value::as_str).map(str::to_string);
    if data.get("accountId").and_then(Value::as_str) != Some(account_id)
        || !account_partition_allowed(account_id, &partition)
        || !top_level_url_allowed(&url)
        || login == "about:blank"
        || !matches!(network.as_str(), "proxy" | "system" | "direct")
        || (network == "proxy") != proxy_path.is_some()
    {
        return Err("invalid account session".into());
    }
    Ok(WebSession { url: url.to_string(), partition, network, proxy_path, proxy: None, permissions: vec![] })
}

/// Core's desktop-proxy path for a session: `/api/bots/<id>/desktop-proxy` or `/api/bot-accounts/<id>/desktop-proxy`.
fn proxy_path_ok(path: &str) -> bool {
    let id = path.strip_prefix("/api/bots/").or_else(|| path.strip_prefix("/api/bot-accounts/")).and_then(|r| r.strip_suffix("/desktop-proxy"));
    id.is_some_and(|i| !i.is_empty() && i.len() <= 800 && !i.contains(['/', '?', '#', '\\']) && !i.contains(".."))
}

/// For a "proxy" session: read the upstream proxy from Core and check this WebView can use it.
/// Err is the reason shown to the user; the page is not loaded.
fn with_proxy(app: &AppHandle, mut s: WebSession) -> Result<WebSession, String> {
    if s.network != "proxy" {
        return Ok(s);
    }
    let path = s.proxy_path.clone().filter(|p| proxy_path_ok(p)).ok_or(proxy::FETCH_FAILURE)?;
    let data = app.state::<Core>().request("POST", &path, Some(&json!({}))).map_err(|_| proxy::FETCH_FAILURE)?;
    let spec = ProxySpec::from_core(&data).map_err(|_| proxy::FETCH_FAILURE)?;
    if let Some(reason) = proxy::unsupported(&spec, proxy::current_os()) {
        return Err(reason.to_string());
    }
    s.proxy = Some(Arc::new(spec));
    Ok(s)
}

fn grants_from(list: &[Value]) -> HashSet<String> {
    list.iter()
        .filter_map(|g| {
            let origin = g.get("origin")?.as_str()?;
            let perm = g.get("permission")?.as_str()?;
            let parsed = Url::parse(origin).ok()?;
            (origin_of(&parsed).as_deref() == Some(origin) && matches!(perm, "microphone" | "camera" | "notifications")).then(|| format!("{origin} {perm}"))
        })
        .collect()
}

// ---------------------------------------------------------------- emit to the Core page

fn emit(app: &AppHandle, kind: &str, payload: Value) {
    if let Some(w) = crate::shell::main_page(app) {
        let _ = w.eval(format!("window.__craneDesktopEmit&&window.__craneDesktopEmit({},{})", json!(kind), payload));
    }
}

/// A Bot view's builder: navigation, popup, load, download and permission handling.
fn bot_builder(app: &AppHandle, label: &str, bot_id: &str, start: Url, proxied: bool) -> WebviewBuilder<tauri::Wry> {
    let (nav_app, popup_app, load_app, dl_app, perm_app) = (app.clone(), app.clone(), app.clone(), app.clone(), app.clone());
    let popup_label = label.to_string();
    let (nav_bot, load_bot, dl_bot, perm_bot) = (bot_id.to_string(), bot_id.to_string(), bot_id.to_string(), bot_id.to_string());
    let mut builder = WebviewBuilder::new(label, WebviewUrl::External(start))
        .on_navigation(move |next| {
            if is_google_oauth(next) {
                let reason = if proxied { proxy::GOOGLE_BLOCKED } else { GOOGLE_HANDOFF };
                if !proxied {
                    let _ = nav_app.opener().open_url(next.as_str(), None::<&str>);
                }
                let (a, b) = (nav_app.clone(), nav_bot.clone());
                std::thread::spawn(move || a.state::<Bots>().set_state(&a, &b, "error", Some(reason), Some("google-oauth")));
                return false;
            }
            top_level_url_allowed(next)
        })
        // OAuth / same-site popups open on this Bot's own profile; see popup.rs.
        .on_new_window(move |next, features| crate::popup::respond(&popup_app, &popup_label, next, features))
        .on_page_load(move |_view, payload| {
            if payload.url().as_str() == "about:blank" {
                return; // the blank start of a surface that is still being set up
            }
            let status = if matches!(payload.event(), PageLoadEvent::Finished) { "ready" } else { "loading" };
            if proxied {
                crate::core::log_line(&format!("bot view of {load_bot}: page {status}"));
            }
            load_app.state::<Bots>().set_state(&load_app, &load_bot, status, None, None);
            // The history changed with this load; read it off the main thread (nav.rs waits on it).
            let (a, b) = (load_app.clone(), load_bot.clone());
            std::thread::spawn(move || a.state::<Bots>().refresh_nav(&a, &b));
        })
        .on_download(move |_view, event| dl_app.state::<Bots>().download(&dl_app, &dl_bot, event))
        .on_permission_request(move |view, kind| perm_app.state::<Bots>().permission(&perm_app, &perm_bot, &view, kind));
    if proxied {
        builder = builder.initialization_script_for_all_frames(proxy::NO_WEBRTC_SCRIPT);
    }
    builder
}

impl Bots {
    fn set_state(&self, app: &AppHandle, bot_id: &str, status: &str, reason: Option<&str>, action: Option<&str>) {
        let payload = {
            let Ok(mut g) = self.inner.lock() else { return };
            g.state_seq += 1;
            let rev = g.state_seq;
            let is_active = g.active.as_deref() == Some(bot_id);
            let Some(rec) = g.views.get_mut(bot_id) else { return };
            if status == "ready" {
                rec.loads += 1;
            }
            rec.status = match status {
                "ready" => "ready",
                "loading" => "loading",
                _ => "error",
            };
            let mut s = json!({ "botId": bot_id, "status": status, "network": rec.network, "canGoBack": rec.can_back, "canGoForward": rec.can_fwd, "revision": rev });
            if let Some(r) = reason {
                s["reason"] = json!(r);
            }
            if let Some(a) = action {
                s["action"] = json!(a);
            }
            if !is_active {
                return;
            }
            s
        };
        emit(app, "state", payload);
    }

    /// Read the Bot view's back / forward history; when it changed and the Bot is shown, send its state again
    /// (same status, new history). Never on the main thread: nav::read waits for it.
    pub fn refresh_nav(&self, app: &AppHandle, bot_id: &str) {
        let Some(view) = self.webview(app, bot_id) else { return };
        let Some((back, fwd)) = crate::nav::read(&view) else { return };
        let payload = {
            let Ok(mut g) = self.inner.lock() else { return };
            let is_active = g.active.as_deref() == Some(bot_id);
            let Some(rec) = g.views.get_mut(bot_id) else { return };
            if (rec.can_back, rec.can_fwd) == (back, fwd) {
                return;
            }
            (rec.can_back, rec.can_fwd) = (back, fwd);
            if !is_active || rec.status == "error" {
                return; // an error state keeps its reason; the next load sends the history
            }
            let (status, network) = (rec.status, rec.network.clone());
            g.state_seq += 1;
            json!({ "botId": bot_id, "status": status, "network": network, "canGoBack": back, "canGoForward": fwd, "revision": g.state_seq })
        };
        emit(app, "state", payload);
    }

    /// The shown Bot's history, for in-page navigation (`history.pushState`) that fires no load event.
    pub fn poll_nav(&self, app: &AppHandle) {
        let active = self.inner.lock().ok().and_then(|g| g.active.clone());
        if let Some(bot) = active {
            self.refresh_nav(app, &bot);
        }
    }

    fn emit_download(&self, app: &AppHandle, payload: Value) {
        if crate::smoke::enabled() {
            if let Ok(mut g) = self.inner.lock() {
                g.smoke_downloads.push(payload.clone());
            }
        }
        emit(app, "download", payload);
    }

    /// Bytes received so far for a download of the view `label` (dlprogress.rs; macOS: the file's size).
    /// Matched by URL, else the view's newest download still coming in; sent at most every 250 ms.
    pub fn download_progress(&self, app: &AppHandle, label: &str, url: &str, received: u64, total: u64) {
        let payload = {
            let Ok(mut g) = self.inner.lock() else { return };
            let Some(bot) = g.views.iter().find(|(_, r)| r.label == label).map(|(id, _)| id.clone()) else { return };
            let Some(list) = g.downloads.get_mut(&bot) else { return };
            let i = list.iter().rposition(|d| d.state == "progressing" && d.url == url).or_else(|| list.iter().rposition(|d| d.state == "progressing"));
            let Some(d) = i.map(|i| &mut list[i]) else { return };
            if received <= d.received && total == d.total {
                return;
            }
            (d.received, d.total) = (received.max(d.received), if total > 0 { total } else { d.total });
            if d.sent.is_some_and(|t| t.elapsed() < DOWNLOAD_PROGRESS_EVERY) {
                return;
            }
            d.sent = Some(Instant::now());
            json!({ "botId": bot, "id": d.id, "filename": d.filename, "state": "progressing", "receivedBytes": d.received, "totalBytes": d.total })
        };
        self.emit_download(app, payload);
    }

    /// Smoke test: the download events sent so far.
    pub fn smoke_downloads(&self) -> Vec<Value> {
        self.inner.lock().map(|g| g.smoke_downloads.clone()).unwrap_or_default()
    }

    /// Smoke test: (can go back, can go forward) last read for a Bot.
    pub fn smoke_nav(&self, bot_id: &str) -> Option<(bool, bool)> {
        self.inner.lock().ok()?.views.get(bot_id).map(|r| (r.can_back, r.can_fwd))
    }

    fn webview(&self, app: &AppHandle, bot_id: &str) -> Option<Webview> {
        let label = self.inner.lock().ok()?.views.get(bot_id)?.label.clone();
        app.get_webview(&label)
    }

    fn logical_bounds(&self, app: &AppHandle) -> Option<(LogicalPosition<f64>, LogicalSize<f64>)> {
        let (x, y, w, h) = self.inner.lock().ok()?.bounds?;
        let zoom = app.state::<ShellState>().zoom();
        Some((LogicalPosition::new((x * zoom).max(0.0), (y * zoom).max(0.0)), LogicalSize::new((w * zoom).max(1.0), (h * zoom).max(1.0))))
    }

    fn place_active(&self, app: &AppHandle) {
        let (active, hidden) = {
            let Ok(g) = self.inner.lock() else { return };
            (g.active.clone(), g.overlay > 0)
        };
        let Some(bot) = active else { return };
        let Some(view) = self.webview(app, &bot) else { return };
        if hidden {
            let _ = view.hide();
            return;
        }
        if let Some((pos, size)) = self.logical_bounds(app) {
            let _ = view.set_position(pos);
            let _ = view.set_size(size);
        }
        let _ = view.show();
    }

    /// Hide the shown Bot view without closing it (main page reloading after a crash).
    pub fn hide_active(&self, app: &AppHandle) {
        let label = self.inner.lock().ok().and_then(|mut g| {
            let active = g.active.take()?;
            g.views.get(&active).map(|r| r.label.clone())
        });
        if let Some(v) = label.and_then(|l| app.get_webview(&l)) {
            let _ = v.hide();
        }
    }

    /// A Bot view's page process ended (macOS web content process, WebView2 ProcessFailed, WebKitGTK
    /// web-process-terminated; crash.rs). Same as Electron's `render-process-gone`: deny its pending
    /// permission prompts and show the crash state; the page's reload button brings it back (`dead`:
    /// the view itself is gone and is opened again).
    pub fn view_crashed(&self, app: &AppHandle, label: &str, dead: bool) {
        let mut held = Vec::new();
        let bot = self.inner.lock().ok().and_then(|mut g| {
            let id = g.views.iter().find(|(_, r)| r.label == label).map(|(id, _)| id.clone())?;
            let gone: Vec<String> = g.pending.iter().filter(|(_, p)| p.bot_id == id).map(|(k, _)| k.clone()).collect();
            g.pending.retain(|_, p| p.bot_id != id);
            held = gone;
            *g.crashes.entry(id.clone()).or_default() += 1;
            if let Some(r) = g.views.get_mut(&id) {
                r.dead |= dead;
            }
            Some(id)
        });
        let Some(bot) = bot else { return };
        for id in held {
            crate::permwait::answer(app, &id, false);
        }
        crate::core::log_line(&format!("bot view {label}: page process ended{}", if dead { " (view gone)" } else { "" }));
        self.set_state(app, &bot, "error", Some(RENDERER_GONE), None);
    }

    /// Smoke test: run a script in a Bot's page (as the page itself would).
    pub fn smoke_eval(&self, app: &AppHandle, bot_id: &str, script: &str) -> Result<(), String> {
        self.webview(app, bot_id).ok_or("no view")?.eval(script).map_err(|e| e.to_string())
    }

    /// Smoke test: crash states shown for a Bot, and a way to crash its page process.
    pub fn smoke_crashes(&self, bot_id: &str) -> u32 {
        self.inner.lock().ok().and_then(|g| g.crashes.get(bot_id).copied()).unwrap_or(0)
    }

    pub fn smoke_kill(&self, app: &AppHandle, bot_id: &str) -> Result<u32, String> {
        let view = self.webview(app, bot_id).ok_or("no view")?;
        crate::crash::smoke_kill(&view)
    }

    /// Smoke test: finished page loads of a Bot's view, and its current URL.
    pub fn smoke_loads(&self, bot_id: &str) -> Option<u32> {
        self.inner.lock().ok()?.views.get(bot_id).map(|r| r.loads)
    }

    pub fn smoke_view_url(&self, app: &AppHandle, bot_id: &str) -> Option<String> {
        self.webview(app, bot_id)?.url().ok().map(|u| u.to_string())
    }

    pub fn dispose_all(&self, app: &AppHandle) {
        let labels: Vec<String> = match self.inner.lock() {
            Ok(mut g) => {
                g.active = None;
                g.pending.clear();
                g.views.drain().map(|(_, r)| r.label).collect()
            }
            Err(_) => return,
        };
        for l in labels {
            if let Some(v) = app.get_webview(&l) {
                let _ = v.close();
            }
        }
    }

    /// Close hidden, unpinned views that were not used for a while (Electron's warm LRU hibernation).
    pub fn sweep(&self, app: &AppHandle) {
        let now = Instant::now();
        let closing: Vec<String> = {
            let Ok(mut g) = self.inner.lock() else { return };
            let active = g.active.clone();
            let mut hidden: Vec<(String, Instant)> = g
                .views
                .iter()
                .filter(|(id, r)| Some(id.as_str()) != active.as_deref() && r.pin_until.is_none_or(|p| p < now))
                .map(|(id, r)| (id.clone(), r.last_used))
                .collect();
            hidden.sort_by_key(|(_, t)| std::cmp::Reverse(*t));
            let stale: Vec<String> = hidden.iter().enumerate().filter(|(i, (_, t))| *i >= MAX_WARM || now.duration_since(*t) > HIDDEN_TTL).map(|(_, (id, _))| id.clone()).collect();
            stale.iter().filter_map(|id| g.views.remove(id).map(|r| r.label)).collect()
        };
        for l in closing {
            if let Some(v) = app.get_webview(&l) {
                let _ = v.close();
            }
        }
    }

    fn create_view(&self, app: &AppHandle, bot_id: &str, s: &WebSession) -> Result<(), String> {
        let label = {
            let mut g = self.inner.lock().map_err(|_| "lock")?;
            g.seq += 1;
            label_for(bot_id, g.seq)
        };
        let url = Url::parse(&s.url).map_err(|e| e.to_string())?;
        let proxied = s.proxy.is_some();
        // A surface that needs its network set up first (a proxied one anywhere; any on Linux, where the
        // partition's context carries the mode) starts blank and navigates once the setup is done.
        let setup = proxied || cfg!(all(unix, not(target_os = "macos")));
        let start = if setup { Url::parse("about:blank").map_err(|e| e.to_string())? } else { url.clone() };
        let (pos, size) = self.logical_bounds(app).unwrap_or((LogicalPosition::new(0.0, 0.0), LogicalSize::new(1.0, 1.0)));
        if setup {
            let (a, partition, network, spec, l, bot) = (app.clone(), s.partition.clone(), s.network.clone(), s.proxy.clone(), label.clone(), bot_id.to_string());
            let t0 = Instant::now();
            let trace = move |l: &str, step: &str| {
                if proxied {
                    crate::core::log_line(&format!("bot view {l}: {step} (+{} ms)", t0.elapsed().as_millis()));
                }
            };
            trace(&label, "main thread asked");
            on_main(app, move || -> Result<(), String> {
                trace(&l, "on main thread");
                let builder = bot_builder(&a, &l, &bot, start, spec.is_some());
                let net = Net { network: &network, proxy: spec.as_deref() };
                let builder = isolate_webview(&a, &partition, &net, builder).ok_or(if spec.is_some() { proxy::SETUP_FAILURE } else { ISOLATION_FAILURE })?;
                let window = crate::shell::main_window(&a).ok_or("main window closed")?;
                let view = window.add_child(builder, pos, size).map_err(|e| {
                    crate::core::log_line(&format!("bot view create failed: {e}"));
                    ISOLATION_FAILURE.to_string()
                })?;
                trace(&l, "view added");
                if let Err(e) = proxy::attach(&view, spec.clone(), &network).and_then(|_| view.navigate(url).map_err(|e| e.to_string())) {
                    crate::core::log_line(&format!("bot view {l}: network setup failed: {e}"));
                    let _ = view.close();
                    return Err(if spec.is_some() { proxy::SETUP_FAILURE.to_string() } else { ISOLATION_FAILURE.to_string() });
                }
                if let Some(p) = spec {
                    proxy::remember(&l, p);
                }
                crate::crash::watch(&a, &view);
                crate::dlprogress::watch(&a, &view);
                crate::permwait::watch(&a, &view);
                trace(&l, "network set, navigating");
                Ok(())
            })?;
        } else {
            let builder = bot_builder(app, &label, bot_id, start, false);
            let net = Net { network: &s.network, proxy: None };
            let builder = isolate_webview(app, &s.partition, &net, builder).ok_or(ISOLATION_FAILURE)?;
            let window = crate::shell::main_window(app).ok_or("main window closed")?;
            let view = window.add_child(builder, pos, size).map_err(|e| {
                crate::core::log_line(&format!("bot view create failed: {e}"));
                ISOLATION_FAILURE.to_string()
            })?;
            crate::crash::watch(app, &view);
            crate::dlprogress::watch(app, &view);
            crate::permwait::watch(app, &view);
        }
        let mut g = self.inner.lock().map_err(|_| "lock")?;
        g.views.insert(
            bot_id.to_string(),
            Rec {
                label,
                partition: s.partition.clone(),
                network: s.network.clone(),
                proxy_key: s.proxy.as_ref().map(|p| p.key()),
                grants: grants_from(&s.permissions),
                once: HashSet::new(),
                loads: 0,
                dead: false,
                can_back: false,
                can_fwd: false,
                status: "loading",
                last_used: Instant::now(),
                pin_until: None,
            },
        );
        Ok(())
    }

    fn download(&self, app: &AppHandle, bot_id: &str, event: DownloadEvent<'_>) -> bool {
        match event {
            DownloadEvent::Requested { url, destination } => {
                let suggested = destination.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| url.path().to_string());
                let name = safe_download_name(&suggested);
                let id = {
                    let Ok(mut g) = self.inner.lock() else { return false };
                    g.dl_seq += 1;
                    format!("dl-{}", g.dl_seq)
                };
                // Prefer the OS Downloads folder; under xvfb / CI / locked-down homes
                // PathResolver::download_dir can be missing — fall back so the download is not cancelled.
                let base = app
                    .path()
                    .download_dir()
                    .ok()
                    .or_else(|| app.path().home_dir().ok().map(|h| h.join("Downloads")))
                    .or_else(|| app.path().app_local_data_dir().ok().map(|d| d.join("downloads")));
                let Some(dir) = base.map(|d| d.join("Crane Bots").join(safe_segment(bot_id))) else {
                    self.emit_download(app, json!({ "botId": bot_id, "id": id, "filename": name, "state": "interrupted", "receivedBytes": 0, "totalBytes": 0 }));
                    return false;
                };
                if std::fs::create_dir_all(&dir).is_err() {
                    self.emit_download(app, json!({ "botId": bot_id, "id": id, "filename": name, "state": "interrupted", "receivedBytes": 0, "totalBytes": 0 }));
                    return false;
                }
                let (stem, ext) = match name.rfind('.') {
                    Some(dot) if dot > 0 => (name[..dot].to_string(), name[dot..].to_string()),
                    _ => (name.clone(), String::new()),
                };
                let mut path = dir.join(&name);
                let mut n = 1;
                while path.exists() && n < 1000 {
                    path = dir.join(format!("{stem} ({n}){ext}"));
                    n += 1;
                }
                *destination = path.clone();
                let filename = path.file_name().map(|f| f.to_string_lossy().to_string()).unwrap_or(name);
                if let Ok(mut g) = self.inner.lock() {
                    let log = g.downloads.entry(bot_id.to_string()).or_default();
                    log.push(Download { id: id.clone(), url: url.to_string(), path: path.clone(), state: "progressing", filename: filename.clone(), received: 0, total: 0, sent: None });
                    if log.len() > 20 {
                        log.remove(0);
                    }
                }
                self.emit_download(app, json!({ "botId": bot_id, "id": id, "filename": filename, "state": "progressing", "receivedBytes": 0, "totalBytes": 0 }));
                // macOS: WKDownload belongs to wry's delegate; measure the file it writes (dlprogress.rs).
                #[cfg(target_os = "macos")]
                self.measure_download(app, bot_id, &id, url.as_str(), path);
                true
            }
            DownloadEvent::Finished { url, path, success } => {
                let found = self.inner.lock().ok().and_then(|mut g| {
                    let entry = g.downloads.get_mut(bot_id)?.iter_mut().rev().find(|d| d.url == url.as_str() && d.state == "progressing")?;
                    entry.state = if success { "completed" } else { "interrupted" };
                    if let Some(p) = path {
                        entry.path = p;
                    }
                    Some((entry.id.clone(), entry.path.file_name().map(|f| f.to_string_lossy().to_string()).unwrap_or_default(), entry.state))
                });
                if let Some((id, filename, state)) = found {
                    let size = std::fs::metadata(self.download_path(bot_id, &id).unwrap_or_default()).map(|m| m.len()).unwrap_or(0);
                    self.emit_download(app, json!({ "botId": bot_id, "id": id, "filename": filename, "state": state, "receivedBytes": size, "totalBytes": size }));
                }
                true
            }
            _ => true,
        }
    }

    /// macOS: send the size of the file a download is writing, every 250 ms, while it is coming in.
    #[cfg(target_os = "macos")]
    fn measure_download(&self, app: &AppHandle, bot_id: &str, id: &str, url: &str, path: PathBuf) {
        let (app, bot, id, url) = (app.clone(), bot_id.to_string(), id.to_string(), url.to_string());
        std::thread::spawn(move || {
            let bots = app.state::<Bots>();
            let started = Instant::now();
            while started.elapsed() < Duration::from_secs(6 * 3600) {
                std::thread::sleep(DOWNLOAD_PROGRESS_EVERY);
                let label = {
                    let Ok(g) = bots.inner.lock() else { return };
                    let coming = g.downloads.get(&bot).is_some_and(|l| l.iter().any(|d| d.id == id && d.state == "progressing"));
                    match (coming, g.views.get(&bot)) {
                        (true, Some(r)) => r.label.clone(),
                        _ => return,
                    }
                };
                if let Ok(m) = std::fs::metadata(&path) {
                    bots.download_progress(&app, &label, &url, m.len(), 0);
                }
            }
        });
    }

    pub(crate) fn download_path(&self, bot_id: &str, id: &str) -> Option<PathBuf> {
        let g = self.inner.lock().ok()?;
        g.downloads.get(bot_id)?.iter().find(|d| d.id == id && d.state == "completed").map(|d| d.path.clone())
    }

    /// Stored ("always") or this-page ("once") grants allow; anything else asks the user in the shell's
    /// permission bar. Windows / Linux: the request is held open until they answer (permwait.rs: "default"
    /// here, the request is taken by permwait's handler right after). macOS: refused now, and an allow
    /// reloads the page so it can ask again.
    fn permission(&self, app: &AppHandle, bot_id: &str, view: &Webview, kind: PermissionKind) -> PermissionResponse {
        let needed = match kind {
            PermissionKind::Microphone => "microphone",
            PermissionKind::Camera => "camera",
            PermissionKind::Notifications => "notifications",
            _ => return PermissionResponse::Deny,
        };
        let Some(origin) = view.url().ok().as_ref().and_then(origin_of) else { return PermissionResponse::Deny };
        let key = format!("{origin} {needed}");
        let label = view.label().to_string();
        let prompt = {
            let Ok(mut g) = self.inner.lock() else { return PermissionResponse::Deny };
            // Part of a request that already asks (WebKitGTK camera + microphone): the held request decides
            // as a whole, so a granted half must not answer it (wry would then allow the asked half too).
            let asking = crate::permwait::SUPPORTED && g.asks.get(&label).is_some_and(|(t, _)| t.elapsed() < ASK_FRESH);
            let Some(rec) = g.views.get(bot_id) else { return PermissionResponse::Deny };
            if rec.grants.contains(&key) || rec.once.contains(&key) {
                return if asking { PermissionResponse::Default } else { PermissionResponse::Allow };
            }
            if g.pending.values().any(|p| p.bot_id == bot_id && p.origin == origin && p.permissions.iter().any(|x| x == needed)) {
                return PermissionResponse::Deny;
            }
            g.perm_seq += 1;
            let id = format!("perm-{}", g.perm_seq);
            g.pending.insert(id.clone(), Pending { bot_id: bot_id.to_string(), origin: origin.clone(), permissions: vec![needed.to_string()] });
            if crate::permwait::SUPPORTED {
                let e = g.asks.entry(label).or_insert_with(|| (Instant::now(), Vec::new()));
                if e.0.elapsed() >= ASK_FRESH {
                    *e = (Instant::now(), Vec::new());
                }
                e.1.push(id.clone());
            }
            json!({ "botId": bot_id, "id": id, "origin": origin, "permissions": [needed] })
        };
        emit(app, "permission", prompt);
        if crate::permwait::SUPPORTED {
            PermissionResponse::Default
        } else {
            PermissionResponse::Deny
        }
    }

    /// permwait.rs: the prompts raised for the request a view is handling right now.
    pub fn take_asks(&self, label: &str) -> Vec<String> {
        let Ok(mut g) = self.inner.lock() else { return Vec::new() };
        match g.asks.remove(label) {
            Some((t, ids)) if t.elapsed() < ASK_FRESH => ids,
            _ => Vec::new(),
        }
    }
}

/// Run `f` on the main thread and wait for it (webview creation plus its setup in one main-thread turn,
/// so nothing the page does can run before the setup).
fn on_main<T: Send + 'static>(app: &AppHandle, f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(f());
    })
    .map_err(|e| e.to_string())?;
    rx.recv_timeout(Duration::from_secs(30)).map_err(|_| "webview setup timed out".to_string())?
}

// ---------------------------------------------------------------- commands

fn blocked(reason: &str) -> Value {
    json!({ "ok": false, "blocked": true, "reason": reason })
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn crane_bot_view_mount(app: AppHandle, bot_id: String, bounds: Option<Value>) -> Result<Value, String> {
    if bot_id.is_empty() || !app.state::<Core>().ready() {
        return Ok(json!({ "ok": false }));
    }
    let bots = app.state::<Bots>();
    if let Some(b) = bounds.as_ref().and_then(parse_bounds) {
        bots.inner.lock().map_err(|_| "lock")?.bounds = Some(b);
    }
    let a = app.clone();
    let id = bot_id.clone();
    let session = match blocking(move || fetch_bot_session(&a, &id)).await? {
        Ok(s) => s,
        Err(_) => return Ok(blocked("无法确认原生网页的账号设置，请检查网页和代理配置后重试。")),
    };
    // A mount with a dedicated proxy leaves a trail of its steps in desktop-app.log (no addresses, no sign-ins).
    let t0 = Instant::now();
    let trace = {
        let (proxied, id) = (session.network == "proxy", bot_id.clone());
        move |step: &str| {
            if proxied {
                crate::core::log_line(&format!("bot mount {id}: {step} (+{} ms)", t0.elapsed().as_millis()));
            }
        }
    };
    trace("session read");
    let a = app.clone();
    let session = match blocking(move || with_proxy(&a, session)).await? {
        Ok(s) => s,
        Err(reason) => {
            trace(&format!("proxy refused: {reason}"));
            return Ok(blocked(&reason));
        }
    };
    trace("proxy read");
    let proxy_key = session.proxy.as_ref().map(|p| p.key());
    // Hide whatever was showing; reuse this Bot's warm view only when its partition and network (and proxy) are unchanged.
    let (previous, reuse, stale) = {
        let mut g = bots.inner.lock().map_err(|_| "lock")?;
        let previous = g.active.take().filter(|p| p != &bot_id).and_then(|p| g.views.get(&p).map(|r| r.label.clone()));
        let reuse = g.views.get(&bot_id).is_some_and(|r| r.partition == session.partition && r.network == session.network && r.proxy_key == proxy_key);
        let stale = if reuse { None } else { g.views.remove(&bot_id).map(|r| r.label) };
        (previous, reuse, stale)
    };
    if let Some(v) = previous.and_then(|l| app.get_webview(&l)) {
        let _ = v.hide();
    }
    if let Some(v) = stale.and_then(|l| app.get_webview(&l)) {
        let _ = v.close();
    }
    let reuse = reuse && bots.webview(&app, &bot_id).is_some() && !bots.inner.lock().map_err(|_| "lock")?.views.get(&bot_id).is_some_and(|r| r.dead);
    let permissions = session.permissions.clone();
    let (network, partition) = (session.network.clone(), session.partition.clone());
    if !reuse {
        let (a, id) = (app.clone(), bot_id.clone());
        if let Err(reason) = blocking(move || a.state::<Bots>().create_view(&a, &id, &session)).await? {
            trace(&format!("view failed: {reason}"));
            return Ok(blocked(&reason));
        }
        trace("view created");
    }
    {
        let mut g = bots.inner.lock().map_err(|_| "lock")?;
        g.active = Some(bot_id.clone());
        if let Some(r) = g.views.get_mut(&bot_id) {
            r.last_used = Instant::now();
            r.grants = grants_from(&permissions);
        }
    }
    bots.place_active(&app);
    trace("placed");
    let state = json!({ "botId": bot_id, "status": if reuse { "ready" } else { "loading" }, "network": network, "canGoBack": false, "canGoForward": false });
    Ok(json!({ "ok": true, "botId": bot_id, "partition": partition, "state": state }))
}

fn parse_bounds(v: &Value) -> Option<(f64, f64, f64, f64)> {
    let n = |k: &str| v.get(k).and_then(Value::as_f64).filter(|x| x.is_finite());
    Some((n("x")?, n("y")?, n("width")?.max(1.0), n("height")?.max(1.0)))
}

#[tauri::command]
pub async fn crane_bot_view_bounds(app: AppHandle, bounds: Option<Value>, bot_id: Option<String>) -> Result<Value, String> {
    let bots = app.state::<Bots>();
    {
        let mut g = bots.inner.lock().map_err(|_| "lock")?;
        if bot_id.is_some() && bot_id != g.active {
            return Ok(json!({ "ok": false }));
        }
        if let Some(b) = bounds.as_ref().and_then(parse_bounds) {
            g.bounds = Some(b);
        }
    }
    bots.place_active(&app);
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub async fn crane_bot_view_hide(app: AppHandle) -> Result<Value, String> {
    let bots = app.state::<Bots>();
    let label = {
        let mut g = bots.inner.lock().map_err(|_| "lock")?;
        let active = g.active.take();
        active.and_then(|a| g.views.get_mut(&a).map(|r| {
            r.last_used = Instant::now();
            r.label.clone()
        }))
    };
    if let Some(v) = label.and_then(|l| app.get_webview(&l)) {
        let _ = v.hide();
    }
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub async fn crane_set_overlay_count(app: AppHandle, count: f64) -> Result<Value, String> {
    let bots = app.state::<Bots>();
    let active = {
        let mut g = bots.inner.lock().map_err(|_| "lock")?;
        g.overlay = if count.is_finite() && count > 0.0 { count as u32 } else { 0 };
        if g.overlay > 0 { g.active.clone() } else { None }
    };
    bots.place_active(&app);
    // The native view is hidden while a dialog covers it; the UI draws a plain cover in its place (no page snapshot).
    Ok(json!({ "occluded": active.is_some(), "botId": active }))
}

#[tauri::command]
pub async fn crane_bot_view_navigate(app: AppHandle, bot_id: String, url: String) -> Result<Value, String> {
    let Ok(target) = Url::parse(&url) else { return Ok(json!({ "ok": false })) };
    if !top_level_url_allowed(&target) {
        return Ok(json!({ "ok": false }));
    }
    let bots = app.state::<Bots>();
    let Some(view) = bots.webview(&app, &bot_id) else { return Ok(json!({ "ok": false })) };
    if is_google_oauth(&target) {
        let proxied = bots.inner.lock().map_err(|_| "lock")?.views.get(&bot_id).is_some_and(|r| r.proxy_key.is_some());
        if !proxied {
            let _ = app.opener().open_url(target.as_str(), None::<&str>);
        }
        bots.set_state(&app, &bot_id, "error", Some(if proxied { proxy::GOOGLE_BLOCKED } else { GOOGLE_HANDOFF }), Some("google-oauth"));
        return Ok(json!({ "ok": true }));
    }
    Ok(json!({ "ok": view.navigate(target).is_ok() }))
}

#[tauri::command]
pub async fn crane_bot_view_reload(app: AppHandle, bot_id: String) -> Result<Value, String> {
    let bots = app.state::<Bots>();
    // A view whose browser process is gone cannot reload: open the Bot again (same partition and network).
    let gone = {
        let mut g = bots.inner.lock().map_err(|_| "lock")?;
        let dead = g.views.get(&bot_id).is_some_and(|r| r.dead);
        if dead && g.active.as_deref() == Some(bot_id.as_str()) {
            g.active = None;
            g.views.remove(&bot_id).map(|r| r.label)
        } else {
            None
        }
    };
    if let Some(label) = gone {
        if let Some(v) = app.get_webview(&label) {
            let _ = v.close();
        }
        let mounted = crane_bot_view_mount(app.clone(), bot_id, None).await?;
        return Ok(json!({ "ok": mounted["ok"] == json!(true), "reopened": true }));
    }
    let ok = bots.webview(&app, &bot_id).is_some_and(|v| v.reload().is_ok());
    if ok {
        bots.set_state(&app, &bot_id, "loading", None, None);
    }
    Ok(json!({ "ok": ok }))
}

#[tauri::command]
pub async fn crane_bot_view_history(app: AppHandle, bot_id: String, direction: String) -> Result<Value, String> {
    let forward = match direction.as_str() {
        "back" => false,
        "forward" => true,
        _ => return Ok(json!({ "ok": false })),
    };
    let bots = app.state::<Bots>();
    let active = bots.inner.lock().map_err(|_| "lock")?.active.clone();
    if active.as_deref() != Some(bot_id.as_str()) {
        return Ok(json!({ "ok": false }));
    }
    let Some(view) = bots.webview(&app, &bot_id) else { return Ok(json!({ "ok": false })) };
    // The WebView's own history (nav.rs), like Electron's navigationHistory; waits on the main thread.
    let a = app.clone();
    blocking(move || {
        let went = crate::nav::go(&view, forward);
        // A same-document entry fires no load event: read the history again once it moved.
        std::thread::sleep(Duration::from_millis(300));
        a.state::<Bots>().refresh_nav(&a, &bot_id);
        Ok(json!({ "ok": went? }))
    })
    .await?
}

#[tauri::command]
pub async fn crane_bot_view_pin(app: AppHandle, bot_id: String, ttl_ms: f64) -> Result<Value, String> {
    let bots = app.state::<Bots>();
    let mut g = bots.inner.lock().map_err(|_| "lock")?;
    let ttl = Duration::from_millis(ttl_ms.clamp(10_000.0, 86_400_000.0) as u64);
    Ok(json!({ "ok": g.views.get_mut(&bot_id).map(|r| r.pin_until = Some(Instant::now() + ttl)).is_some() }))
}

#[tauri::command]
pub async fn crane_bot_view_hibernate(app: AppHandle, bot_id: String) -> Result<Value, String> {
    let bots = app.state::<Bots>();
    let label = {
        let mut g = bots.inner.lock().map_err(|_| "lock")?;
        if g.active.as_deref() == Some(bot_id.as_str()) {
            return Ok(json!({ "ok": false }));
        }
        g.views.remove(&bot_id).map(|r| r.label)
    };
    let ok = label.and_then(|l| app.get_webview(&l)).is_some_and(|v| v.close().is_ok());
    Ok(json!({ "ok": ok }))
}

#[tauri::command]
pub async fn crane_bot_view_show_download(app: AppHandle, bot_id: String, id: String) -> Result<Value, String> {
    let Some(path) = app.state::<Bots>().download_path(&bot_id, &id).filter(|p| p.exists()) else { return Ok(json!({ "ok": false })) };
    Ok(json!({ "ok": app.opener().reveal_item_in_dir(path).is_ok() }))
}

#[tauri::command]
pub async fn crane_bot_view_permission_pending(app: AppHandle, bot_id: String) -> Result<Value, String> {
    let g = app.state::<Bots>().inner.lock().map_err(|_| "lock")?.pending.iter().filter(|(_, p)| p.bot_id == bot_id).map(|(id, p)| json!({ "botId": p.bot_id, "id": id, "origin": p.origin, "permissions": p.permissions })).collect::<Vec<_>>();
    Ok(Value::Array(g))
}

#[tauri::command]
pub async fn crane_bot_view_permission_respond(app: AppHandle, id: String, decision: String) -> Result<Value, String> {
    let bots = app.state::<Bots>();
    let Some(p) = bots.inner.lock().map_err(|_| "lock")?.pending.remove(&id) else { return Ok(json!({ "ok": false })) };
    let mut outcome = if decision == "always" || decision == "once" { decision } else { "deny".to_string() };
    if outcome == "always" {
        let (a, bot, origin, perms) = (app.clone(), p.bot_id.clone(), p.origin.clone(), p.permissions.clone());
        let stored = blocking(move || {
            let mut last = None;
            for permission in perms {
                last = a.state::<Core>().request("POST", &format!("/api/bots/{}/web-permissions", url_encode(&bot)), Some(&json!({ "origin": origin, "permission": permission }))).ok();
            }
            last.and_then(|v| v.get("permissions").and_then(Value::as_array).cloned())
        })
        .await?;
        let mut g = bots.inner.lock().map_err(|_| "lock")?;
        match (stored, g.views.get_mut(&p.bot_id)) {
            (Some(list), Some(rec)) => rec.grants = grants_from(&list),
            // Could not store it: allow for this page session only, never silently persist.
            _ => outcome = "once".into(),
        }
    }
    if outcome == "once" {
        if let Some(rec) = bots.inner.lock().map_err(|_| "lock")?.views.get_mut(&p.bot_id) {
            for perm in &p.permissions {
                rec.once.insert(format!("{} {perm}", p.origin));
            }
        }
    }
    emit(&app, "permission", json!({ "botId": p.bot_id, "id": id, "resolved": outcome }));
    // A held request (Windows / Linux, permwait.rs) gets the answer now; the page goes on without a reload.
    let (a, pid, allow) = (app.clone(), id.clone(), outcome != "deny");
    let held = crate::permwait::SUPPORTED && blocking(move || crate::permwait::answer(&a, &pid, allow)).await?;
    let reload = outcome != "deny" && !held;
    if reload {
        if let Some(v) = bots.webview(&app, &p.bot_id) {
            let _ = v.reload();
        }
    }
    Ok(json!({ "ok": true, "decision": outcome, "reloaded": reload }))
}

#[tauri::command]
pub async fn crane_bot_view_permissions_refresh(app: AppHandle, bot_id: String) -> Result<Value, String> {
    let (a, id) = (app.clone(), bot_id.clone());
    let res = blocking(move || a.state::<Core>().request("GET", &format!("/api/bots/{}/web-permissions", url_encode(&id)), None)).await?;
    let Ok(data) = res else { return Ok(json!({ "ok": false })) };
    let list = data.get("permissions").and_then(Value::as_array).cloned().unwrap_or_default();
    let bots = app.state::<Bots>();
    let mut g = bots.inner.lock().map_err(|_| "lock")?;
    Ok(json!({ "ok": g.views.get_mut(&bot_id).map(|r| {
        r.grants = grants_from(&list);
        r.once.clear();
    }).is_some() }))
}

#[tauri::command]
pub async fn crane_bot_view_open_signin_external(app: AppHandle, bot_id: String) -> Result<Value, String> {
    let a = app.clone();
    let Ok(session) = blocking(move || fetch_bot_session(&a, &bot_id)).await? else { return Ok(json!({ "ok": false })) };
    if session.network == "proxy" {
        return Ok(json!({ "ok": false, "reason": "此 Bot 使用专用代理，系统浏览器不会经过它，所以不提供这一步。" }));
    }
    Ok(json!({ "ok": app.opener().open_url(session.url, None::<&str>).is_ok() }))
}

/// Run `f` against a webview of `partition`: the live Bot view when there is one, else a hidden
/// throwaway child webview opened on the same isolated profile.
/// It never loads anything; on Windows it still takes the partition's browser arguments (one WebView2
/// environment per data directory must keep the same ones).
async fn with_partition_view<T: Send + 'static>(app: &AppHandle, partition: &str, network: &str, proxy: Option<&ProxySpec>, f: impl FnOnce(&Webview) -> T + Send + 'static) -> Result<T, String> {
    let bots = app.state::<Bots>();
    let live = {
        let g = bots.inner.lock().map_err(|_| "lock")?;
        g.views.values().find(|r| r.partition == partition).map(|r| r.label.clone())
    };
    if let Some(v) = live.and_then(|l| app.get_webview(&l)) {
        return blocking(move || f(&v)).await;
    }
    let label = {
        let mut g = bots.inner.lock().map_err(|_| "lock")?;
        g.seq += 1;
        format!("jar-{}", g.seq)
    };
    let builder = WebviewBuilder::new(&label, WebviewUrl::External(Url::parse("about:blank").map_err(|e| e.to_string())?));
    let net = Net { network, proxy: if cfg!(windows) { proxy } else { None } };
    let builder = isolate_webview(app, partition, &net, builder).ok_or(ISOLATION_FAILURE)?;
    let window = crate::shell::main_window(app).ok_or("main window closed")?;
    let view = window.add_child(builder, LogicalPosition::new(0.0, 0.0), LogicalSize::new(1.0, 1.0)).map_err(|_| ISOLATION_FAILURE.to_string())?;
    let _ = view.hide();
    let out = blocking({
        let v = view.clone();
        move || f(&v)
    })
    .await;
    let _ = view.close();
    out
}

async fn import_into(app: &AppHandle, s: WebSession, value: &str) -> Value {
    // A proxied partition's WebView2 environment needs its proxy arguments even to hold cookies.
    let a = app.clone();
    let s = match blocking(move || with_proxy(&a, s)).await {
        Ok(Ok(s)) => s,
        Ok(Err(reason)) => return json!({ "ok": false, "reason": reason }),
        Err(e) => return json!({ "ok": false, "reason": e }),
    };
    let (partition, network, url) = (s.partition.as_str(), s.network.as_str(), s.url.as_str());
    let parsed = match crate::cookies::parse_session_cookies(value, url) {
        Ok(p) => p,
        Err(reason) => return json!({ "ok": false, "reason": reason }),
    };
    let skipped = parsed.skipped;
    let cookies = parsed.cookies;
    let result = with_partition_view(app, partition, network, s.proxy.as_deref(), move |v| {
        let mut imported = 0usize;
        let mut failed = 0usize;
        for c in cookies {
            if v.set_cookie(c).is_ok() {
                imported += 1;
            } else {
                failed += 1;
            }
        }
        (imported, failed)
    })
    .await;
    match result {
        Ok((0, failed)) => json!({ "ok": false, "reason": "没有属于这个平台的 Cookie 可导入", "imported": 0, "skipped": skipped + failed }),
        Ok((imported, failed)) => json!({ "ok": true, "imported": imported, "skipped": skipped + failed }),
        Err(reason) => json!({ "ok": false, "reason": reason }),
    }
}

#[tauri::command]
pub async fn crane_bot_view_import_session(app: AppHandle, bot_id: String, value: String) -> Result<Value, String> {
    if bot_id.is_empty() || !app.state::<Core>().ready() {
        return Ok(json!({ "ok": false, "reason": "无效请求" }));
    }
    let a = app.clone();
    let Ok(s) = blocking(move || fetch_bot_session(&a, &bot_id)).await? else { return Ok(json!({ "ok": false, "reason": "导入失败" })) };
    Ok(import_into(&app, s, &value).await)
}

#[tauri::command]
pub async fn crane_bot_account_import_session(app: AppHandle, account_id: String, value: String) -> Result<Value, String> {
    if account_id.is_empty() || !app.state::<Core>().ready() {
        return Ok(json!({ "ok": false, "reason": "无效请求" }));
    }
    let a = app.clone();
    let Ok(s) = blocking(move || fetch_account_session(&a, &account_id)).await? else { return Ok(json!({ "ok": false, "reason": "导入失败" })) };
    Ok(import_into(&app, s, &value).await)
}

/// A pool sign-in window's builder (Google sign-in is handed off, or refused when proxied).
fn login_builder<'a>(app: &'a AppHandle, l: &str, start: Url, title: String, proxied: bool, google_tx: std::sync::mpsc::Sender<bool>) -> WebviewWindowBuilder<'a, tauri::Wry, AppHandle> {
    let (nav_app, popup_app, close_label, popup_label) = (app.clone(), app.clone(), l.to_string(), l.to_string());
    let mut builder = WebviewWindowBuilder::new(app, l, WebviewUrl::External(start))
        .title(title)
        .inner_size(1060.0, 740.0)
        .min_inner_size(680.0, 480.0)
        .on_navigation(move |next| {
            if is_google_oauth(next) {
                if !proxied {
                    let _ = nav_app.opener().open_url(next.as_str(), None::<&str>);
                }
                let _ = google_tx.send(true);
                if let Some(w) = nav_app.get_webview_window(&close_label) {
                    let _ = w.close();
                }
                return false;
            }
            top_level_url_allowed(next)
        })
        .on_new_window(move |next, features| crate::popup::respond(&popup_app, &popup_label, next, features))
        // The sign-in window is not a download surface; Bot views own per-Bot download folders.
        .on_download(|_, _| false);
    if proxied {
        builder = builder.initialization_script_for_all_frames(proxy::NO_WEBRTC_SCRIPT);
    }
    builder
}

/// Sign a pool account in through the platform's own page, in a window on the account's own profile.
#[tauri::command]
pub async fn crane_bot_account_login(app: AppHandle, account_id: String, title: String) -> Result<Value, String> {
    if account_id.is_empty() || !app.state::<Core>().ready() {
        return Ok(json!({ "ok": false, "reason": "bad request" }));
    }
    let a = app.clone();
    let id = account_id.clone();
    let Ok(s) = blocking(move || fetch_account_session(&a, &id)).await? else { return Ok(blocked("无法确认这个账号的登录设置，请稍后重试。")) };
    let url = Url::parse(&s.url).map_err(|e| e.to_string())?;
    let proxied = s.network == "proxy";
    if is_google_oauth(&url) {
        if proxied {
            return Ok(blocked(proxy::GOOGLE_BLOCKED));
        }
        let _ = app.opener().open_url(url.as_str(), None::<&str>);
        return Ok(json!({ "ok": true, "signedIn": false, "windowClosed": true, "signInRejected": true, "provider": "Google", "reason": GOOGLE_HANDOFF }));
    }
    let a = app.clone();
    let s = match blocking(move || with_proxy(&a, s)).await? {
        Ok(s) => s,
        Err(reason) => return Ok(blocked(&reason)),
    };
    let bots = app.state::<Bots>();
    let label = {
        let mut g = bots.inner.lock().map_err(|_| "lock")?;
        if !g.logins.insert(s.partition.clone()) {
            return Ok(blocked("此账号已有正在进行的登录。"));
        }
        g.seq += 1;
        format!("account-login-{}", g.seq)
    };
    let (tx, rx) = std::sync::mpsc::channel::<bool>();
    let setup = proxied || cfg!(all(unix, not(target_os = "macos")));
    let start = if setup { Url::parse("about:blank").map_err(|e| e.to_string())? } else { url.clone() };
    let title: String = if title.is_empty() { "登录平台账号".to_string() } else { title.chars().take(80).collect() };
    let google_tx = tx.clone();
    const NO_SESSION: &str = "无法为这个账号建立独立的登录会话，已停止打开。";
    let result = if setup {
        let (a, partition, network, spec, l, target) = (app.clone(), s.partition.clone(), s.network.clone(), s.proxy.clone(), label.clone(), url.clone());
        let main = a.clone();
        let built = blocking(move || {
            on_main(&main, move || {
                let net = Net { network: &network, proxy: spec.as_deref() };
                let failure = if spec.is_some() { proxy::SETUP_FAILURE } else { NO_SESSION };
                let window = isolate_window(&a, &partition, &net, login_builder(&a, &l, start, title, proxied, google_tx)).ok_or(failure)?.build().map_err(|_| failure.to_string())?;
                if let Err(e) = proxy::attach(window.as_ref(), spec.clone(), &network).and_then(|_| window.navigate(target).map_err(|e| e.to_string())) {
                    crate::core::log_line(&format!("sign-in window {l}: network setup failed: {e}"));
                    let _ = window.close();
                    return Err(failure.to_string());
                }
                if let Some(p) = spec {
                    proxy::remember(&l, p);
                }
                Ok(window)
            })
        })
        .await?;
        built.map_err(|reason| blocked(&reason))
    } else {
        let net = Net { network: &s.network, proxy: None };
        match isolate_window(&app, &s.partition, &net, login_builder(&app, &label, start, title, proxied, google_tx)) {
            None => Err(blocked(NO_SESSION)),
            Some(b) => b.build().map_err(|_| blocked(NO_SESSION)),
        }
    };
    let window = match result {
        Ok(w) => w,
        Err(v) => {
            bots.inner.lock().map_err(|_| "lock")?.logins.remove(&s.partition);
            return Ok(v);
        }
    };
    let closed_tx = tx;
    window.on_window_event(move |e| {
        if matches!(e, WindowEvent::Destroyed) {
            let _ = closed_tx.send(false);
        }
    });
    let google = blocking(move || rx.recv().unwrap_or(false)).await?;
    // Heuristic (as in Electron): cookies for the platform's own host in this profile => signed in.
    let host = url.host_str().unwrap_or("").split('.').collect::<Vec<_>>();
    let site = host[host.len().saturating_sub(2)..].join(".");
    proxy::forget(&label);
    let signed_in = with_partition_view(&app, &s.partition, &s.network, s.proxy.as_deref(), move |v| {
        v.cookies().map(|list| list.iter().any(|c| c.domain().unwrap_or("").trim_start_matches('.').ends_with(&site))).unwrap_or(false)
    })
    .await
    .unwrap_or(false);
    bots.inner.lock().map_err(|_| "lock")?.logins.remove(&s.partition);
    if google {
        let reason = if proxied { proxy::GOOGLE_BLOCKED } else { GOOGLE_HANDOFF };
        return Ok(json!({ "ok": true, "signedIn": false, "windowClosed": true, "signInRejected": true, "provider": "Google", "reason": reason }));
    }
    Ok(json!({ "ok": true, "signedIn": signed_in, "windowClosed": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn partitions_follow_core_rules() {
        assert!(bot_partition_allowed("b1", "persist:crane-bot-b1", None));
        assert!(!bot_partition_allowed("account-x", "persist:crane-bot-account-x", None));
        assert!(!bot_partition_allowed("b1", "persist:crane-bot-b2", None));
        assert!(bot_partition_allowed("b1", "persist:crane-bot-account-acc_1", Some("acc_1")));
        assert!(!bot_partition_allowed("b1", "persist:crane-bot-account-acc_2", Some("acc_1")));
        let odd = "a.b";
        assert!(account_partition_allowed(odd, &format!("persist:crane-bot-account-.{}", sha_hex(odd))));
        assert!(account_partition_allowed(odd, "persist:crane-bot-account-a_b"));
    }

    #[test]
    fn google_oauth_and_urls() {
        assert!(is_google_oauth(&Url::parse("https://accounts.google.com/o/oauth2/auth").unwrap()));
        assert!(!is_google_oauth(&Url::parse("https://evilaccounts.google.com.example/").unwrap()));
        assert!(!top_level_url_allowed(&Url::parse("file:///etc/passwd").unwrap()));
        assert!(!top_level_url_allowed(&Url::parse("https://u:p@example.com/").unwrap()));
        assert_eq!(safe_download_name("../a<b>.txt"), "a_b_.txt");
    }
}
