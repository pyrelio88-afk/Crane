//! A web Bot's dedicated proxy on Linux (WebKitGTK 6.0), same rules as the Tauri shell's `proxy.rs`: no local
//! relay — each Bot's own `WebKitNetworkSession` gets custom proxy settings; SOCKS5 sign-in travels in the proxy
//! URI (GIO reads it); an HTTP proxy's sign-in answers the view's `authenticate` signal only when the challenge
//! is for that proxy. An HTTPS proxy (TLS to the proxy itself) is refused on Linux. Nothing falls back to the
//! system proxy or a direct connection. The password never appears in `Debug` or in [`ProxySpec::key`].

use serde_json::Value;
use sha2::{Digest, Sha256};

pub const SETUP_FAILURE: &str = "无法为这个 Bot 应用专用代理，已停止加载（不会改用系统代理或本机网络）。";
pub const FETCH_FAILURE: &str = "无法取得这个 Bot 的专用代理设置，已停止加载（不会改用系统代理或本机网络）。";
pub const LINUX_HTTPS_PROXY: &str = "此 Bot 的专用代理是 HTTPS 代理（连接代理本身使用 TLS）。Linux 版暂不支持这种代理，已停止加载（不会改用系统代理或本机网络）。请改用 HTTP 或 SOCKS5 代理。";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scheme {
    Http,
    Https,
    Socks5,
}

impl Scheme {
    pub fn as_str(self) -> &'static str {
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

fn pct(s: &str) -> String {
    crate::http::escape(s)
}

impl ProxySpec {
    /// The `proxy` object of Core's `POST /api/bots/:id/desktop-proxy` / `/api/bot-accounts/:id/desktop-proxy`.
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
        if self.host.contains(':') { format!("[{}]", self.host) } else { self.host.clone() }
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

    /// Why WebKitGTK cannot use this proxy without a relay (the Bot is then refused), or None.
    pub fn unsupported(&self) -> Option<&'static str> {
        (self.scheme == Scheme::Https).then_some(LINUX_HTTPS_PROXY)
    }

    /// WebKitGTK default proxy URI: SOCKS5 carries its sign-in; an HTTP proxy's sign-in answers `authenticate`.
    pub fn webkitgtk_uri(&self) -> String {
        match (self.scheme, self.username.as_deref()) {
            (Scheme::Socks5, Some(user)) => format!("socks5://{}:{}@{}:{}", pct(user), pct(self.password.as_deref().unwrap_or("")), self.uri_host(), self.port),
            _ => self.endpoint_uri(),
        }
    }
}

/// Page-side WebRTC off for proxied views (UDP would bypass the proxy), next to WebKit's own setting.
pub const NO_WEBRTC_SCRIPT: &str = r#"(()=>{for(const k of ["RTCPeerConnection","webkitRTCPeerConnection","RTCDataChannel","RTCRtpSender","RTCRtpReceiver","RTCIceCandidate","RTCSessionDescription"]){try{Object.defineProperty(window,k,{value:undefined,configurable:false,writable:false})}catch(e){}}})();"#;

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
        assert!(!format!("{s:?}").contains("p@ss"));
        assert!(!s.key().contains("p@ss") && !s.key().contains("alice"));
        assert_ne!(s.key(), spec("http", None).key());
        assert!(ProxySpec::from_core(&json!({ "proxy": { "scheme": "ftp", "host": "a", "port": 1 } })).is_err());
        assert!(ProxySpec::from_core(&json!({ "proxy": { "scheme": "http", "host": "a@b", "port": 8 } })).is_err());
        assert!(ProxySpec::from_core(&json!({ "proxy": { "scheme": "http", "host": "a", "port": 0 } })).is_err());
        let v6 = ProxySpec::from_core(&json!({ "proxy": { "scheme": "socks5", "host": "2001:db8::1", "port": 1080 } })).unwrap();
        assert_eq!(v6.endpoint_uri(), "socks5://[2001:db8::1]:1080");
    }

    #[test]
    fn linux_rules() {
        assert!(spec("https", None).unsupported().is_some());
        assert_eq!(spec("socks5", Some("u")).unsupported(), None);
        assert_eq!(spec("http", Some("alice")).webkitgtk_uri(), "http://proxy.example:3128");
        assert_eq!(spec("socks5", Some("a b")).webkitgtk_uri(), "socks5://a%20b:p%40ss%3Aw%2Frd@proxy.example:3128");
        assert!(spec("http", Some("u")).is_endpoint("PROXY.example.", Some(3128)));
        assert!(!spec("http", Some("u")).is_endpoint("evil.example", Some(3128)));
        assert!(!spec("http", Some("u")).is_endpoint("proxy.example", None), "default port 80 is not 3128");
    }
}
