//! Main window, tray, phone access, theme, zoom, quit and the terminal bridge.
//! What the desktop app does and does not support is listed in desktop/tauri/README.md.

use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::Mutex;

use serde_json::{json, Value};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::NewWindowResponse;
use tauri::webview::Webview;
use tauri::{AppHandle, Manager, State, Theme, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Window, WindowEvent};
use tauri_plugin_opener::OpenerExt;

use crate::bots::Bots;
use crate::core::{self, Core, CORE_PORT};
use crate::prefs;

pub const MAIN: &str = "main";
const INIT_SCRIPT: &str = include_str!("crane-desktop.js");

pub struct ShellState {
    inner: Mutex<ShellInner>,
}

struct ShellInner {
    phone_access: bool,
    /// Phone connects over HTTPS (Core `--tls`); remembered while phone access is off.
    phone_tls: bool,
    zoom: f64,
    theme: String,
    preference: String,
    quitting: bool,
}

impl Default for ShellState {
    fn default() -> Self {
        Self { inner: Mutex::new(ShellInner { phone_access: false, phone_tls: false, zoom: 1.0, theme: "light".into(), preference: "system".into(), quitting: false }) }
    }
}

impl ShellState {
    pub fn zoom(&self) -> f64 {
        self.inner.lock().map(|g| g.zoom).unwrap_or(1.0)
    }
    pub fn phone_access(&self) -> bool {
        self.inner.lock().map(|g| g.phone_access).unwrap_or(false)
    }
    fn prefs(&self) -> prefs::Prefs {
        self.inner.lock().map(|g| prefs::Prefs { phone_access: g.phone_access, phone_tls: g.phone_tls }).unwrap_or_default()
    }
    pub fn set_quitting(&self) {
        if let Ok(mut g) = self.inner.lock() {
            g.quitting = true;
        }
    }
    fn quitting(&self) -> bool {
        self.inner.lock().map(|g| g.quitting).unwrap_or(true)
    }
}

pub fn platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

fn prefs_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join(prefs::FILE))
}

pub fn load_preferences(app: &AppHandle) {
    let (mut p, note) = app.path().app_config_dir().map(|d| prefs::load(&d)).unwrap_or_default();
    // Smoke test (e2e/smoke.mjs): phone access over HTTPS for this run only, without the user's preferences file.
    if crate::smoke::enabled() && std::env::var("CRANE_DESKTOP_SMOKE_PHONE").is_ok_and(|v| v == "https") {
        p = prefs::Prefs { phone_access: true, phone_tls: true };
    }
    if let Some(note) = note {
        core::log_line(&note);
    }
    if let Ok(mut g) = app.state::<ShellState>().inner.lock() {
        g.phone_access = p.phone_access;
        g.phone_tls = p.phone_tls;
    }
}

fn save_preferences(app: &AppHandle, p: prefs::Prefs) {
    if let Some(path) = prefs_path(app) {
        prefs::write(&path, p);
    }
}

/// The main window. Never `get_webview_window(MAIN)`: once a Bot view (a child webview) is added to it, the
/// main window holds more than one webview and Tauri no longer counts it as a webview window, so that lookup
/// answers None (the window and its Core page are still there).
pub fn main_window(app: &AppHandle) -> Option<Window> {
    app.get_window(MAIN)
}

/// The Core page in the main window (see `main_window` for why not `get_webview_window`).
pub fn main_page(app: &AppHandle) -> Option<Webview> {
    app.get_webview(MAIN)
}

pub fn show_main(app: &AppHandle) {
    if let Some(w) = main_window(app) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn is_core_url(url: &Url) -> bool {
    let port = CORE_PORT.load(Ordering::SeqCst);
    url.scheme() == "http" && url.host_str() == Some("127.0.0.1") && port != 0 && url.port() == Some(port)
}

fn is_splash_url(url: &Url) -> bool {
    url.scheme() == "tauri" || (url.scheme() == "http" && url.host_str() == Some("tauri.localhost"))
}

pub fn create_main_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let opener = app.clone();
    let popup_opener = app.clone();
    let script = INIT_SCRIPT.replace("__CRANE_PLATFORM__", platform());
    let builder = WebviewWindowBuilder::new(app, MAIN, WebviewUrl::App("index.html".into()))
        .title("Crane")
        .inner_size(1340.0, 880.0)
        .min_inner_size(760.0, 580.0)
        .initialization_script(&script)
        .disable_drag_drop_handler()
        .zoom_hotkeys_enabled(false)
        .on_navigation(move |url| {
            if is_splash_url(url) || is_core_url(url) {
                return true;
            }
            if url.scheme() == "https" {
                let _ = opener.opener().open_url(url.as_str(), None::<&str>);
            }
            false
        })
        .on_new_window(move |url, _features| {
            if url.scheme() == "https" {
                let _ = popup_opener.opener().open_url(url.as_str(), None::<&str>);
            }
            NewWindowResponse::Deny
        });
    #[cfg(target_os = "macos")]
    let builder = builder.title_bar_style(tauri::TitleBarStyle::Overlay).hidden_title(true);
    let window = builder.build()?;
    let handle = app.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            let state = handle.state::<ShellState>();
            if state.phone_access() && !state.quitting() {
                // Phone access keeps Core serving the phone: the window hides to the tray.
                api.prevent_close();
                if let Some(w) = main_window(&handle) {
                    let _ = w.hide();
                }
            }
        }
    });
    Ok(window)
}

fn show_startup_error(app: &AppHandle, message: &str) {
    if let Some(w) = main_page(app) {
        let text = serde_json::to_string(message).unwrap_or_else(|_| "\"\"".into());
        let _ = w.eval(format!(
            "(()=>{{const s=document.getElementById('status');const e=document.getElementById('error');if(s)s.textContent='Crane 无法启动本地 Core。';if(e){{e.hidden=false;e.textContent={text}+'\\n\\n日志：~/.crane/state/desktop-app.log';}}}})()"
        ));
    }
}

/// Start Core off the main thread, then point the main window at it.
pub fn boot(app: &AppHandle) {
    let p = app.state::<ShellState>().prefs();
    match app.state::<Core>().start(app, p.phone_access, p.phone_tls) {
        Ok(url) => {
            navigate_main(app, &url);
            if crate::smoke::enabled() {
                crate::smoke::run(app.clone());
            }
        }
        Err(e) => {
            core::log_line(&format!("startup failed: {e}"));
            if crate::smoke::enabled() {
                crate::smoke::fail(app, &format!("core: {e}"));
                return;
            }
            show_startup_error(app, &crate::redact::redact_log_text(&e));
        }
    }
    refresh_tray(app);
}

pub fn navigate_main(app: &AppHandle, url: &str) {
    if let (Some(w), Ok(parsed)) = (main_page(app), Url::parse(url)) {
        if w.navigate(parsed).is_ok() {
            app.state::<crate::watchdog::Watchdog>().arm();
        }
    }
}

// ---------------------------------------------------------------- tray

const TRAY_ID: &str = "crane-tray";

pub fn create_tray(app: &AppHandle) {
    let Some(icon) = app.default_window_icon().cloned() else { return };
    let menu = match tray_menu(app) {
        Ok(m) => m,
        Err(e) => {
            core::log_line(&format!("tray unavailable: {e}"));
            return;
        }
    };
    let built = TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip("Crane")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_main(app),
            id @ ("phone" | "phone_tls") => {
                let mut next = app.state::<ShellState>().prefs();
                if id == "phone" {
                    next.phone_access = !next.phone_access;
                } else {
                    next.phone_tls = !next.phone_tls;
                }
                let handle = app.clone();
                std::thread::spawn(move || {
                    if let Err(e) = apply_phone_access(&handle, next) {
                        core::log_line(&format!("phone access: {e}"));
                    }
                });
            }
            "quit" => quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_main(tray.app_handle());
            }
        })
        .build(app);
    if let Err(e) = built {
        core::log_line(&format!("tray unavailable: {e}"));
    }
}

fn tray_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let p = app.state::<ShellState>().prefs();
    let open = MenuItem::with_id(app, "open", "打开 Crane", true, None::<&str>)?;
    let phone_item = CheckMenuItem::with_id(app, "phone", "允许手机连接 (LAN / Tailscale)", true, p.phone_access, None::<&str>)?;
    let tls_item = CheckMenuItem::with_id(app, "phone_tls", "手机连接加密 (HTTPS)", true, p.phone_tls, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出 Crane", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    Menu::with_items(app, &[&open, &sep1, &phone_item, &tls_item, &sep2, &quit])
}

pub fn refresh_tray(app: &AppHandle) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        if let Ok(menu) = tray_menu(app) {
            let _ = tray.set_menu(Some(menu));
        }
        let tip = tray_tip(app.state::<ShellState>().prefs(), app.state::<Core>().phone_port());
        let _ = tray.set_tooltip(Some(tip));
    }
}

fn tray_tip(p: prefs::Prefs, phone_port: u16) -> String {
    match (p.phone_access, p.phone_tls) {
        (false, _) => "Crane (This computer only)".into(),
        (true, false) => format!("Crane (LAN on :{phone_port}, HTTP)"),
        (true, true) => format!("Crane (LAN on :{phone_port}, HTTPS)"),
    }
}

// ---------------------------------------------------------------- phone access

fn set_prefs(app: &AppHandle, p: prefs::Prefs) {
    if let Ok(mut g) = app.state::<ShellState>().inner.lock() {
        g.phone_access = p.phone_access;
        g.phone_tls = p.phone_tls;
    }
    save_preferences(app, p);
}

fn phone_json(p: prefs::Prefs) -> Value {
    json!({ "phoneAccess": p.phone_access, "phoneTls": p.phone_tls })
}

fn needs_restart(prev: prefs::Prefs, next: prefs::Prefs) -> bool {
    prev.phone_access != next.phone_access || (next.phone_access && prev.phone_tls != next.phone_tls)
}

/// Apply new phone-access switches. Core is restarted only when what it serves changes: phone access
/// itself, or HTTPS while phone access is on (HTTPS alone with phone access off is only remembered).
fn apply_phone_access(app: &AppHandle, next: prefs::Prefs) -> Result<Value, String> {
    let state = app.state::<ShellState>();
    let prev = state.prefs();
    set_prefs(app, next);
    if !needs_restart(prev, next) {
        refresh_tray(app);
        return Ok(json!({ "ok": true, "phoneAccess": next.phone_access, "phoneTls": next.phone_tls, "navigating": false }));
    }
    app.state::<Bots>().dispose_all(app);
    app.state::<crate::watchdog::Watchdog>().disarm();
    let core = app.state::<Core>();
    core.stop();
    match core.start(app, next.phone_access, next.phone_tls) {
        Ok(url) => {
            navigate_main(app, &url);
            refresh_tray(app);
            Ok(json!({ "ok": true, "phoneAccess": next.phone_access, "phoneTls": next.phone_tls, "url": url, "navigating": true }))
        }
        Err(err) => {
            core.stop();
            set_prefs(app, prev);
            if let Ok(url) = core.start(app, prev.phone_access, prev.phone_tls) {
                navigate_main(app, &url);
            }
            refresh_tray(app);
            Err(err)
        }
    }
}

#[tauri::command]
pub fn crane_get_phone_access(state: State<'_, ShellState>) -> Value {
    phone_json(state.prefs())
}

#[tauri::command]
/// HTTPS for the phone: Core serves the LAN over TLS (Crane's self-signed certificate) and this window over a
/// separate plain listener on 127.0.0.1 only, so the system WebView never has to trust that certificate.
pub async fn crane_set_phone_access(app: AppHandle, phone_access: bool, phone_tls: bool) -> Result<Value, String> {
    let next = prefs::Prefs { phone_access, phone_tls };
    tauri::async_runtime::spawn_blocking(move || apply_phone_access(&app, next)).await.map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------- theme / window env / zoom / quit

fn parse_hex(c: &str) -> Option<tauri::window::Color> {
    let h = c.strip_prefix('#')?;
    if h.len() != 6 || !h.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let v = u32::from_str_radix(h, 16).ok()?;
    Some(tauri::window::Color(((v >> 16) & 0xff) as u8, ((v >> 8) & 0xff) as u8, (v & 0xff) as u8, 255))
}

#[tauri::command]
pub fn crane_set_theme(app: AppHandle, state: State<'_, ShellState>, payload: Value) -> Value {
    let theme = if payload.get("theme").and_then(Value::as_str) == Some("dark") { "dark" } else { "light" };
    let mut g = state.inner.lock().expect("shell state");
    if let Some(p) = payload.get("preference").and_then(Value::as_str).filter(|p| matches!(*p, "system" | "light" | "dark")) {
        g.preference = p.to_string();
    }
    g.theme = theme.to_string();
    let fallback = if theme == "dark" { "#000000" } else { "#FFFFFF" };
    let bg = payload.get("bg").and_then(Value::as_str).and_then(parse_hex).or_else(|| parse_hex(fallback));
    if let Some(w) = main_window(&app) {
        let _ = w.set_theme(Some(if theme == "dark" { Theme::Dark } else { Theme::Light }));
        let _ = w.set_background_color(bg);
    }
    if let Some(page) = main_page(&app) {
        let _ = page.set_background_color(bg);
    }
    json!({ "ok": true, "theme": g.theme, "preference": g.preference })
}

#[tauri::command]
pub fn crane_get_window_env(app: AppHandle, state: State<'_, ShellState>) -> Value {
    let w = main_window(&app);
    let scale = w.as_ref().and_then(|w| w.scale_factor().ok()).unwrap_or(1.0);
    let bounds = w.as_ref().and_then(|w| {
        let pos = w.inner_position().ok()?.to_logical::<f64>(scale);
        let size = w.inner_size().ok()?.to_logical::<f64>(scale);
        Some(json!({ "x": pos.x, "y": pos.y, "width": size.width, "height": size.height }))
    });
    let display = w.as_ref().and_then(|w| w.current_monitor().ok().flatten()).map(|m| {
        let s = m.size().to_logical::<f64>(m.scale_factor());
        json!({ "width": s.width, "height": s.height })
    });
    let theme = state.inner.lock().map(|g| g.theme.clone()).unwrap_or_default();
    json!({
        "zoomFactor": state.zoom(), "contentBounds": bounds, "displaySize": display, "displayScaleFactor": scale,
        // System WebViews composite on the GPU when the OS does; there is no per-app software fallback to detect.
        "glass": true, "shell": "tauri",
        "platform": platform(), "titleBarHeight": 48, "overlayRightInset": 0, "theme": theme,
    })
}

#[tauri::command]
pub fn crane_zoom(app: AppHandle, state: State<'_, ShellState>, action: String) -> Value {
    let mut g = state.inner.lock().expect("shell state");
    let step = |z: f64, d: f64| ((z + d) * 10.0).round() / 10.0;
    g.zoom = match action.as_str() {
        "in" => step(g.zoom, 0.1).min(2.0),
        "out" => step(g.zoom, -0.1).max(0.7),
        "reset" => 1.0,
        other => other.parse::<f64>().ok().filter(|v| v.is_finite()).map(|v| v.clamp(0.7, 2.0)).unwrap_or(g.zoom),
    };
    if let Some(w) = main_page(&app) {
        let _ = w.set_zoom(g.zoom);
    }
    json!({ "zoomFactor": g.zoom })
}

#[tauri::command]
pub fn crane_toggle_fullscreen(app: AppHandle) -> Value {
    if let Some(w) = main_window(&app) {
        let full = w.is_fullscreen().unwrap_or(false);
        let _ = w.set_fullscreen(!full);
    }
    json!({ "ok": true })
}

pub fn quit(app: &AppHandle) {
    app.state::<ShellState>().set_quitting();
    app.exit(0);
}

#[tauri::command]
pub fn crane_quit_app(app: AppHandle) -> Value {
    quit(&app);
    json!({ "ok": true })
}

// ---------------------------------------------------------------- terminals (Core /api/terminals)

fn seg(s: &str) -> String {
    core::url_encode(s)
}

#[tauri::command]
pub async fn crane_pty_ensure(app: AppHandle, id: String, opts: Value) -> Result<Value, String> {
    let mut body = json!({ "id": id });
    for key in ["threadKey", "cwd", "command"] {
        if let Some(v) = opts.get(key).and_then(Value::as_str) {
            body[key] = json!(v);
        }
    }
    tauri::async_runtime::spawn_blocking(move || app.state::<Core>().request("POST", "/api/terminals", Some(&body))).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn crane_pty_write(app: AppHandle, id: String, data: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ok = app.state::<Core>().request("POST", &format!("/api/terminals/{}/input", seg(&id)), Some(&json!({ "data": data }))).is_ok();
        json!({ "ok": ok })
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn crane_pty_read(app: AppHandle, id: String, since_seq: f64) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<Core>().request("GET", &format!("/api/terminals/{}?since={}", seg(&id), since_seq.max(0.0) as u64), None).unwrap_or(Value::Null)
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn crane_pty_kill(app: AppHandle, id: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ok = app.state::<Core>().request("DELETE", &format!("/api/terminals/{}", seg(&id)), None).ok().and_then(|v| v.get("ok").and_then(Value::as_bool)).unwrap_or(false);
        json!({ "ok": ok })
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn crane_pty_ports(app: AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let data = app.state::<Core>().request("GET", "/api/ports", None).unwrap_or(Value::Null);
        if data.is_array() { data } else { data.get("ports").cloned().unwrap_or_else(|| json!([])) }
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use prefs::Prefs;

    const fn p(phone_access: bool, phone_tls: bool) -> Prefs {
        Prefs { phone_access, phone_tls }
    }

    #[test]
    fn core_restarts_only_when_what_it_serves_changes() {
        assert!(needs_restart(p(false, false), p(true, false)), "phone access on");
        assert!(needs_restart(p(true, true), p(false, true)), "phone access off");
        assert!(needs_restart(p(true, false), p(true, true)), "HTTPS on while serving the phone");
        assert!(needs_restart(p(true, true), p(true, false)), "HTTPS off while serving the phone");
        assert!(!needs_restart(p(false, false), p(false, true)), "HTTPS alone is only remembered");
        assert!(!needs_restart(p(true, true), p(true, true)));
    }

    #[test]
    fn tray_tip_names_the_scheme() {
        assert_eq!(tray_tip(p(false, true), 7788), "Crane (This computer only)");
        assert_eq!(tray_tip(p(true, false), 7788), "Crane (LAN on :7788, HTTP)");
        assert_eq!(tray_tip(p(true, true), 7788), "Crane (LAN on :7788, HTTPS)");
    }
}
