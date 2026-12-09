//! A web Bot's dedicated proxy, applied with each platform's own WebView proxy support. There is no
//! local relay: the system WebView itself connects to the upstream proxy and answers its sign-in.
//!
//! - Windows (WebView2): the partition's own environment (= its data directory) gets
//!   `--proxy-server=<proxy> --proxy-bypass-list=<-loopback>` and WebRTC limited to proxied TCP; the
//!   proxy's user name / password answer `BasicAuthenticationRequested` only when its URI is the proxy
//!   (WebView2 111+ reports the proxy URI for a proxy challenge). Chromium has no SOCKS5 authentication,
//!   so a SOCKS5 proxy with a user name is refused there.
//! - macOS 14+ (WKWebView): the view gets its own `WKWebViewConfiguration` whose persistent
//!   `WKWebsiteDataStore` (the partition's identifier) carries `proxyConfigurations` with an
//!   `nw_proxy_config` (HTTP CONNECT, TLS to the proxy for https, or SOCKS5) and
//!   `nw_proxy_config_set_username_and_password`; failover to a direct connection stays off (the
//!   default). WebRTC (UDP would bypass the proxy) is turned off. The Network functions are looked up
//!   at run time, so the app still starts on older macOS, where such a Bot is refused.
//! - Linux (WebKitGTK): the partition's own `WebKitWebContext` gets custom network proxy settings
//!   (SOCKS5 credentials in the proxy URI, as GIO reads them) and the view answers the `authenticate`
//!   signal only when `is_for_proxy()` and the challenge is from that proxy. WebRTC stays off.
//!
//! Every surface that can load (the Bot view, a pool sign-in window, their popups) starts on
//! about:blank and navigates only after the proxy is in place; anything that fails stops the load.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::Value;
use sha2::{Digest, Sha256};

pub const SETUP_FAILURE: &str = "无法为这个 Bot 应用专用代理，已停止加载（不会改用系统代理或本机网络）。";
pub const FETCH_FAILURE: &str = "无法取得这个 Bot 的专用代理设置，已停止加载（不会改用系统代理或本机网络）。";
pub const GOOGLE_BLOCKED: &str = "此 Bot 使用专用代理。Google 登录只能在系统浏览器里完成，而系统浏览器不会经过这个代理，所以没有打开。可以在别处登录后用「导入会话」。";
const WINDOWS_SOCKS_AUTH: &str = "此 Bot 的专用代理是带用户名密码的 SOCKS5。Windows 的系统 WebView（WebView2，基于 Chromium）不支持 SOCKS5 代理认证，已停止加载（不会改用系统代理或本机网络）。请改用带认证的 HTTP / HTTPS 代理，或不带认证的 SOCKS5。";
const MACOS_TOO_OLD: &str = "此 Bot 使用专用代理。macOS 14 起系统 WebView 才能为单个网页设置代理及其用户名密码，这台 Mac 的系统版本不支持，已停止加载（不会改用系统代理或本机网络）。";
const LINUX_HTTPS_PROXY: &str = "此 Bot 的专用代理是 HTTPS 代理（连接代理本身使用 TLS）。Linux 版暂不支持这种代理，已停止加载（不会改用系统代理或本机网络）。请改用 HTTP 或 SOCKS5 代理。";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scheme {
    Http,
    Https,
    Socks5,
}

impl Scheme {
    fn as_str(self) -> &'static str {
        match self {
            Scheme::Http => "http",
            Scheme::Https => "https",
            Scheme::Socks5 => "socks5",
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct ProxySpec {
    pub scheme: Scheme,
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    pub password: Option<String>,
}

impl std::fmt::Debug for ProxySpec {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}{}", self.endpoint_uri(), if self.has_auth() { " (with sign-in)" } else { "" })
    }
}

fn host_ok(host: &str) -> bool {
    !host.is_empty() && host.len() <= 253 && host.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':'))
}

impl ProxySpec {
    /// The `proxy` object of Core's `POST …/desktop-proxy` (src/net/desktop-web-proxy.ts).
    pub fn from_core(v: &Value) -> Result<Self, String> {
        let p = v.get("proxy").ok_or("no proxy")?;
        let scheme = match p.get("scheme").and_then(Value::as_str) {
            Some("http") => Scheme::Http,
            Some("https") => Scheme::Https,
            Some("socks5") => Scheme::Socks5,
            _ => return Err("unsupported proxy scheme".into()),
        };
        let host = p.get("host").and_then(Value::as_str).unwrap_or("").to_ascii_lowercase();
        let port = p.get("port").and_then(Value::as_u64).filter(|n| (1..=65535).contains(n)).ok_or("invalid proxy port")? as u16;
        if !host_ok(&host) {
            return Err("invalid proxy host".into());
        }
        let text = |k: &str| p.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        let (username, password) = (text("username"), text("password"));
        if username.as_deref().is_some_and(|u| u.len() > 255 || u.contains('\0')) || password.as_deref().is_some_and(|s| s.len() > 255 || s.contains('\0')) {
            return Err("invalid proxy credentials".into());
        }
        Ok(ProxySpec { scheme, host, port, username, password })
    }

    pub fn has_auth(&self) -> bool {
        self.username.is_some()
    }

    fn uri_host(&self) -> String {
        if self.host.contains(':') {
            format!("[{}]", self.host)
        } else {
            self.host.clone()
        }
    }

    /// `scheme://host:port`, never with credentials.
    pub fn endpoint_uri(&self) -> String {
        format!("{}://{}:{}", self.scheme.as_str(), self.uri_host(), self.port)
    }

    /// What a live view was set up with (a changed proxy or sign-in means a new view). No secret in clear.
    pub fn key(&self) -> String {
        let secret = Sha256::digest(format!("{}\0{}", self.username.as_deref().unwrap_or(""), self.password.as_deref().unwrap_or("")).as_bytes());
        format!("{}#{}", self.endpoint_uri(), secret.iter().take(8).map(|b| format!("{b:02x}")).collect::<String>())
    }

    #[cfg_attr(target_os = "macos", allow(dead_code))]
    /// Whether a challenge from `host:port` is this proxy's (never hand its password to a website).
    pub fn is_endpoint(&self, host: &str, port: Option<u16>) -> bool {
        let host = host.trim_start_matches('[').trim_end_matches(']').trim_end_matches('.').to_ascii_lowercase();
        let default = match self.scheme {
            Scheme::Http => 80,
            Scheme::Https => 443,
            Scheme::Socks5 => 1080,
        };
        host == self.host && port.unwrap_or(default) == self.port
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[allow(dead_code)] // one variant per platform build; all of them in tests
pub enum Os {
    Windows,
    MacOs(u32),
    Linux,
}

pub fn current_os() -> Os {
    #[cfg(windows)]
    return Os::Windows;
    #[cfg(target_os = "macos")]
    return Os::MacOs(crate::bots::macos_major());
    #[cfg(not(any(windows, target_os = "macos")))]
    return Os::Linux;
}

/// Why this OS's WebView cannot use `spec` without a relay (the Bot is then refused), or None.
pub fn unsupported(spec: &ProxySpec, os: Os) -> Option<&'static str> {
    match os {
        Os::Windows if spec.scheme == Scheme::Socks5 && spec.has_auth() => Some(WINDOWS_SOCKS_AUTH),
        Os::MacOs(major) if major < 14 => Some(MACOS_TOO_OLD),
        Os::Linux if spec.scheme == Scheme::Https => Some(LINUX_HTTPS_PROXY),
        _ => None,
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
const WEBVIEW2_DEFAULT_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";

/// WebView2 browser arguments of a partition's environment, or None for the defaults.
/// "direct" turns the OS proxy off; a dedicated proxy is the only route for every request, loopback
/// included (no implicit bypass), and WebRTC may not send UDP outside it.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn webview2_args(network: &str, proxy: Option<&ProxySpec>) -> Option<String> {
    match proxy {
        Some(p) => Some(format!("{WEBVIEW2_DEFAULT_ARGS} --proxy-server={} --proxy-bypass-list=<-loopback> --force-webrtc-ip-handling-policy=disable_non_proxied_udp", p.endpoint_uri())),
        None if network == "direct" => Some(format!("{WEBVIEW2_DEFAULT_ARGS} --no-proxy-server")),
        None => None,
    }
}

#[cfg_attr(any(windows, target_os = "macos"), allow(dead_code))]
fn pct(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// WebKitGTK default proxy URI: SOCKS5 carries its sign-in (GIO's SOCKS5 client reads it from the URI);
/// an HTTP proxy's sign-in answers the `authenticate` signal instead.
#[cfg_attr(any(windows, target_os = "macos"), allow(dead_code))]
pub fn webkitgtk_uri(spec: &ProxySpec) -> String {
    match (spec.scheme, spec.username.as_deref()) {
        (Scheme::Socks5, Some(user)) => format!("socks5://{}:{}@{}:{}", pct(user), pct(spec.password.as_deref().unwrap_or("")), spec.uri_host(), spec.port),
        _ => spec.endpoint_uri(),
    }
}

/// WebView2 `BasicAuthenticationRequested`: is the challenge's URI this proxy?
#[cfg_attr(not(windows), allow(dead_code))]
pub fn is_proxy_challenge_uri(spec: &ProxySpec, uri: &str) -> bool {
    let with_scheme = if uri.contains("://") { uri.to_string() } else { format!("{}://{uri}", spec.scheme.as_str()) };
    url::Url::parse(&with_scheme).ok().is_some_and(|u| u.host_str().is_some_and(|h| spec.is_endpoint(h, u.port_or_known_default())))
}

/// Page-side WebRTC off for proxied surfaces (defence in depth beside the native switches above).
pub const NO_WEBRTC_SCRIPT: &str = r#"(()=>{for(const k of ["RTCPeerConnection","webkitRTCPeerConnection","RTCDataChannel","RTCRtpSender","RTCRtpReceiver","RTCIceCandidate","RTCSessionDescription"]){try{Object.defineProperty(window,k,{value:undefined,configurable:false,writable:false})}catch(e){}}})();"#;

// ---------------------------------------------------------------- which surfaces are proxied

static BY_LABEL: Mutex<Option<HashMap<String, Arc<ProxySpec>>>> = Mutex::new(None);

pub fn remember(label: &str, spec: Arc<ProxySpec>) {
    if let Ok(mut g) = BY_LABEL.lock() {
        g.get_or_insert_with(HashMap::new).insert(label.to_string(), spec);
    }
}

pub fn for_label(label: &str) -> Option<Arc<ProxySpec>> {
    BY_LABEL.lock().ok()?.as_ref()?.get(label).cloned()
}

pub fn forget(label: &str) {
    if let Ok(mut g) = BY_LABEL.lock() {
        if let Some(m) = g.as_mut() {
            m.remove(label);
        }
    }
}

// ---------------------------------------------------------------- per platform

/// Put the proxy's sign-in (and, on Linux, the proxy itself) on a just-created webview. Must run on
/// the main thread before the webview loads anything: `with_webview` then runs synchronously.
pub fn attach(view: &tauri::Webview, spec: Option<Arc<ProxySpec>>, network: &str) -> Result<(), String> {
    let done: Arc<Mutex<Option<Result<(), String>>>> = Arc::new(Mutex::new(None));
    let out = done.clone();
    let network = network.to_string();
    view.with_webview(move |pw| {
        let r = platform::attach(pw, spec, &network);
        if let Ok(mut g) = out.lock() {
            *g = Some(r);
        }
    })
    .map_err(|e| e.to_string())?;
    let result = done.lock().map_err(|_| "lock")?.take();
    result.unwrap_or_else(|| Err("webview setup did not run on the main thread".into()))
}

#[cfg(windows)]
mod platform {
    use super::*;
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_10;
    use webview2_com::{take_pwstr, BasicAuthenticationRequestedEventHandler};
    use windows::core::{Interface, HSTRING, PWSTR};

    pub fn attach(pw: tauri::webview::PlatformWebview, spec: Option<Arc<ProxySpec>>, _network: &str) -> Result<(), String> {
        let Some(spec) = spec else { return Ok(()) };
        unsafe {
            let core = pw.controller().CoreWebView2().map_err(|e| e.to_string())?;
            let core10: ICoreWebView2_10 = core.cast().map_err(|e| format!("WebView2 too old for proxy sign-in: {e}"))?;
            // A proxy that keeps refusing the sign-in would be answered forever: after 3 answers in 30 s, fail.
            let mut answered: Vec<std::time::Instant> = Vec::new();
            let handler = BasicAuthenticationRequestedEventHandler::create(Box::new(move |_sender, args| {
                let Some(args) = args else { return Ok(()) };
                let mut raw = PWSTR::null();
                args.Uri(&mut raw)?;
                let uri = take_pwstr(raw);
                if !is_proxy_challenge_uri(&spec, &uri) {
                    return Ok(()); // a website's own sign-in: WebView2's prompt, never the proxy password
                }
                answered.retain(|t| t.elapsed() < std::time::Duration::from_secs(30));
                match (spec.username.as_deref(), spec.password.as_deref()) {
                    (Some(user), pass) if answered.len() < 3 => {
                        answered.push(std::time::Instant::now());
                        let response = args.Response()?;
                        response.SetUserName(&HSTRING::from(user))?;
                        response.SetPassword(&HSTRING::from(pass.unwrap_or("")))?;
                    }
                    // No sign-in, or it keeps being refused: fail the request, never prompt.
                    _ => args.SetCancel(true)?,
                }
                Ok(())
            }));
            let mut token = 0i64;
            core10.add_BasicAuthenticationRequested(&handler, &mut token).map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;
    use std::ffi::{c_char, c_int, c_void, CString};

    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, Bool, NSObject};
    use objc2::{msg_send, sel, MainThreadMarker};
    use objc2_foundation::{NSArray, NSString, NSUUID};
    use objc2_web_kit::{WKWebViewConfiguration, WKWebsiteDataStore};

    // The proxy's sign-in lives on the configuration's data store; nothing to add to the view.
    pub fn attach(_pw: tauri::webview::PlatformWebview, _spec: Option<Arc<ProxySpec>>, _network: &str) -> Result<(), String> {
        Ok(())
    }

    extern "C" {
        fn dlopen(path: *const c_char, mode: c_int) -> *mut c_void;
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    }

    fn sym(name: &str) -> Result<*mut c_void, String> {
        let lib = CString::new("/System/Library/Frameworks/Network.framework/Network").map_err(|e| e.to_string())?;
        let cname = CString::new(name).map_err(|e| e.to_string())?;
        // RTLD_LAZY | RTLD_GLOBAL; Network.framework is part of the OS (macOS 10.14+).
        let handle = unsafe { dlopen(lib.as_ptr(), 0x1 | 0x8) };
        if handle.is_null() {
            return Err("Network.framework unavailable".into());
        }
        let f = unsafe { dlsym(handle, cname.as_ptr()) };
        if f.is_null() {
            Err(format!("{name} unavailable"))
        } else {
            Ok(f)
        }
    }

    type CreateHost = unsafe extern "C" fn(*const c_char, *const c_char) -> *mut NSObject;
    type CreateHttpConnect = unsafe extern "C" fn(*mut NSObject, *mut NSObject) -> *mut NSObject;
    type CreateSocks = unsafe extern "C" fn(*mut NSObject) -> *mut NSObject;
    type SetUserPass = unsafe extern "C" fn(*mut NSObject, *const c_char, *const c_char);
    type SetFailover = unsafe extern "C" fn(*mut NSObject, bool);
    type CreateTls = unsafe extern "C" fn() -> *mut NSObject;

    /// An `nw_proxy_config_t` (+1, owned by the returned Retained) for `spec`.
    fn nw_config(spec: &ProxySpec) -> Result<Retained<NSObject>, String> {
        unsafe {
            let create_host: CreateHost = std::mem::transmute(sym("nw_endpoint_create_host")?);
            let host = CString::new(spec.host.as_str()).map_err(|e| e.to_string())?;
            let port = CString::new(spec.port.to_string()).map_err(|e| e.to_string())?;
            let endpoint = Retained::from_raw(create_host(host.as_ptr(), port.as_ptr())).ok_or("nw endpoint")?;
            let raw = match spec.scheme {
                Scheme::Http | Scheme::Https => {
                    let create: CreateHttpConnect = std::mem::transmute(sym("nw_proxy_config_create_http_connect")?);
                    let tls = if spec.scheme == Scheme::Https {
                        let create_tls: CreateTls = std::mem::transmute(sym("nw_tls_create_options")?);
                        Retained::from_raw(create_tls()).ok_or("nw tls options")?.into()
                    } else {
                        None::<Retained<NSObject>>
                    };
                    create(Retained::as_ptr(&endpoint) as *mut NSObject, tls.as_ref().map_or(std::ptr::null_mut(), |t| Retained::as_ptr(t) as *mut NSObject))
                }
                Scheme::Socks5 => {
                    let create: CreateSocks = std::mem::transmute(sym("nw_proxy_config_create_socksv5")?);
                    create(Retained::as_ptr(&endpoint) as *mut NSObject)
                }
            };
            let config = Retained::from_raw(raw).ok_or("nw proxy config")?;
            let ptr = Retained::as_ptr(&config) as *mut NSObject;
            let failover: SetFailover = std::mem::transmute(sym("nw_proxy_config_set_failover_allowed")?);
            failover(ptr, false);
            if let Some(user) = spec.username.as_deref() {
                let set: SetUserPass = std::mem::transmute(sym("nw_proxy_config_set_username_and_password")?);
                let user = CString::new(user).map_err(|e| e.to_string())?;
                let pass = CString::new(spec.password.as_deref().unwrap_or("")).map_err(|e| e.to_string())?;
                set(ptr, user.as_ptr(), pass.as_ptr());
            }
            Ok(config)
        }
    }

    /// The configuration of a proxied view: the partition's persistent data store with only this proxy,
    /// and WebRTC off. Main thread only.
    pub fn configuration(store_id: [u8; 16], spec: &ProxySpec) -> Result<Retained<WKWebViewConfiguration>, String> {
        let mtm = MainThreadMarker::new().ok_or("not on the main thread")?;
        let proxy = nw_config(spec)?;
        unsafe {
            let config = WKWebViewConfiguration::new(mtm);
            let store = WKWebsiteDataStore::dataStoreForIdentifier(&NSUUID::from_bytes(store_id), mtm);
            let list: Retained<NSArray<NSObject>> = NSArray::from_retained_slice(&[proxy]);
            let key = NSString::from_str("proxyConfigurations");
            let _: () = msg_send![&*store, setValue: &*list, forKey: &*key];
            let check: *mut AnyObject = msg_send![&*store, valueForKey: &*key];
            if check.is_null() {
                return Err("proxyConfigurations not accepted".into());
            }
            config.setWebsiteDataStore(&store);
            let prefs = config.preferences();
            let off = sel!(_setPeerConnectionEnabled:);
            let can: Bool = msg_send![&*prefs, respondsToSelector: off];
            if can.as_bool() {
                let _: () = msg_send![&*prefs, _setPeerConnectionEnabled: Bool::NO];
            }
            Ok(config)
        }
    }
}

#[cfg(target_os = "macos")]
pub use platform::configuration as macos_configuration;

#[cfg(not(any(windows, target_os = "macos")))]
mod platform {
    use super::*;
    use webkit2gtk::{
        AuthenticationRequestExt, Credential, CredentialPersistence, NetworkProxyMode, NetworkProxySettings, SettingsExt, WebContextExt, WebViewExt, WebsiteDataManagerExt,
    };

    /// The partition's own WebKitWebContext gets the Bot's network: its proxy (custom settings), no proxy
    /// ("direct"), or the OS settings ("system"). Set every time, since a context outlives its views.
    pub fn attach(pw: tauri::webview::PlatformWebview, spec: Option<Arc<ProxySpec>>, network: &str) -> Result<(), String> {
        let view = pw.inner();
        let manager = view.context().and_then(|c| c.website_data_manager()).ok_or("no website data manager")?;
        match spec.as_deref() {
            Some(p) => {
                let uri = webkitgtk_uri(p);
                let mut settings = NetworkProxySettings::new(Some(uri.as_str()), &[]);
                manager.set_network_proxy_settings(NetworkProxyMode::Custom, Some(&mut settings));
            }
            None if network == "direct" => manager.set_network_proxy_settings(NetworkProxyMode::NoProxy, None),
            None => manager.set_network_proxy_settings(NetworkProxyMode::Default, None),
        }
        if let Some(settings) = WebViewExt::settings(&view) {
            settings.set_enable_webrtc(false);
        }
        if let Some(spec) = spec {
            view.connect_authenticate(move |_view, request| {
                if !request.is_for_proxy() {
                    return false; // a website's own sign-in: WebKit's default handling
                }
                let port = u16::try_from(request.port()).ok();
                let host = request.host().map(|h| h.to_string()).unwrap_or_default();
                match (spec.is_endpoint(&host, port), spec.username.as_deref()) {
                    (true, Some(user)) if !request.is_retry() => {
                        let credential = Credential::new(user, spec.password.as_deref().unwrap_or(""), CredentialPersistence::ForSession);
                        // Not in the generated bindings: webkit_authentication_request_authenticate (WebKitGTK 2.2+).
                        unsafe {
                            use webkit2gtk::glib::translate::ToGlibPtr;
                            let cred: *const webkit2gtk::ffi::WebKitCredential = credential.to_glib_none().0;
                            webkit2gtk::ffi::webkit_authentication_request_authenticate(request.to_glib_none().0, cred as *mut _);
                        }
                    }
                    // Wrong sign-in (a retry), no sign-in, or another proxy: fail, never prompt.
                    _ => request.cancel(),
                }
                true
            });
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn spec(scheme: &str, user: Option<&str>) -> ProxySpec {
        let mut p = json!({ "scheme": scheme, "host": "Proxy.Example", "port": 3128 });
        if let Some(u) = user {
            p["username"] = json!(u);
            p["password"] = json!("p@ss:w/rd");
        }
        ProxySpec::from_core(&json!({ "proxy": p })).unwrap()
    }

    #[test]
    fn parses_core_answer_and_never_prints_the_password() {
        let s = spec("http", Some("alice"));
        assert_eq!(s.endpoint_uri(), "http://proxy.example:3128");
        assert!(s.has_auth());
        assert!(!format!("{s:?}").contains("p@ss"));
        assert!(!s.key().contains("p@ss") && !s.key().contains("alice"));
        assert_ne!(s.key(), spec("http", None).key());
        assert!(ProxySpec::from_core(&json!({ "proxy": { "scheme": "ftp", "host": "a", "port": 1 } })).is_err());
        assert!(ProxySpec::from_core(&json!({ "proxy": { "scheme": "http", "host": "a b", "port": 1 } })).is_err());
        assert!(ProxySpec::from_core(&json!({ "proxy": { "scheme": "http", "host": "a", "port": 0 } })).is_err());
        assert!(ProxySpec::from_core(&json!({ "proxy": { "scheme": "http", "host": "a@b", "port": 8 } })).is_err());
        let v6 = ProxySpec::from_core(&json!({ "proxy": { "scheme": "socks5", "host": "2001:db8::1", "port": 1080 } })).unwrap();
        assert_eq!(v6.endpoint_uri(), "socks5://[2001:db8::1]:1080");
    }

    #[test]
    fn platform_matrix_refuses_what_the_webview_cannot_do() {
        assert!(unsupported(&spec("socks5", Some("u")), Os::Windows).is_some_and(|r| r.contains("SOCKS5")));
        assert_eq!(unsupported(&spec("socks5", None), Os::Windows), None);
        assert_eq!(unsupported(&spec("http", Some("u")), Os::Windows), None);
        assert_eq!(unsupported(&spec("https", Some("u")), Os::Windows), None);
        assert!(unsupported(&spec("http", None), Os::MacOs(13)).is_some_and(|r| r.contains("macOS 14")));
        assert_eq!(unsupported(&spec("socks5", Some("u")), Os::MacOs(14)), None);
        assert_eq!(unsupported(&spec("https", Some("u")), Os::MacOs(15)), None);
        assert!(unsupported(&spec("https", None), Os::Linux).is_some());
        assert_eq!(unsupported(&spec("socks5", Some("u")), Os::Linux), None);
        assert_eq!(unsupported(&spec("http", Some("u")), Os::Linux), None);
    }

    #[test]
    fn webview2_arguments_never_fall_back() {
        let a = webview2_args("proxy", Some(&spec("http", Some("u")))).unwrap();
        assert!(a.contains("--proxy-server=http://proxy.example:3128 "));
        assert!(a.contains("--proxy-bypass-list=<-loopback>"));
        assert!(a.contains("--force-webrtc-ip-handling-policy=disable_non_proxied_udp"));
        assert!(!a.contains("direct://") && !a.contains("alice") && !a.contains("p@ss"));
        assert!(webview2_args("direct", None).unwrap().ends_with("--no-proxy-server"));
        assert_eq!(webview2_args("system", None), None);
    }

    #[test]
    fn webkitgtk_uri_carries_only_socks_credentials() {
        assert_eq!(webkitgtk_uri(&spec("http", Some("alice"))), "http://proxy.example:3128");
        assert_eq!(webkitgtk_uri(&spec("socks5", Some("a b"))), "socks5://a%20b:p%40ss%3Aw%2Frd@proxy.example:3128");
        assert_eq!(webkitgtk_uri(&spec("socks5", None)), "socks5://proxy.example:3128");
    }

    #[test]
    fn only_the_proxy_gets_its_password() {
        let s = spec("http", Some("u"));
        assert!(is_proxy_challenge_uri(&s, "http://proxy.example:3128/"));
        assert!(is_proxy_challenge_uri(&s, "proxy.example:3128"));
        assert!(is_proxy_challenge_uri(&s, "http://PROXY.example.:3128"));
        assert!(!is_proxy_challenge_uri(&s, "https://chat.example.com/"));
        assert!(!is_proxy_challenge_uri(&s, "http://proxy.example:8080/"));
        assert!(!is_proxy_challenge_uri(&s, "http://proxy.example.evil.com:3128/"));
        assert!(s.is_endpoint("proxy.example", Some(3128)));
        assert!(!s.is_endpoint("proxy.example", None));
    }

    #[test]
    fn labels_remember_their_proxy() {
        let s = Arc::new(spec("http", None));
        remember("bot-x-1", s.clone());
        assert_eq!(for_label("bot-x-1").as_deref(), Some(&*s));
        forget("bot-x-1");
        assert!(for_label("bot-x-1").is_none());
    }
}
