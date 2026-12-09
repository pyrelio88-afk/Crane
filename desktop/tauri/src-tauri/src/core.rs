//! Crane Core as a sidecar: a bundled Node runtime runs `core-dist/cli.mjs serve --desktop`.
//! Desktop handshake (src/server.ts): a one-time secret in CRANE_DESKTOP_SECRET, poll
//! $CRANE_HOME/state/desktop.json for {pid, port}, POST /api/desktop/bootstrap {secret} -> desktop token,
//! POST /api/devices/pair {local:true} -> one-time window pairing code. The long-lived token never
//! leaves this process (not in a URL, a command line or a log).

use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::redact::redact_log_text;

/// Port of the running Core, read by the main window's navigation guard.
pub static CORE_PORT: AtomicU16 = AtomicU16::new(0);

#[derive(Default)]
pub struct Core {
    inner: Mutex<Inner>,
}

#[derive(Default)]
struct Inner {
    child: Option<Child>,
    port: u16,
    token: Option<String>,
    home: Option<PathBuf>,
}

pub fn crane_home() -> PathBuf {
    if let Some(home) = std::env::var_os("CRANE_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(home);
    }
    let base = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    base.join(".crane")
}

pub fn log_line(line: &str) {
    let home = crane_home();
    let dir = home.join("state");
    let _ = fs::create_dir_all(&dir);
    let safe: String = redact_log_text(line).replace(['\r', '\n'], " ").chars().take(2000).collect();
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(dir.join("desktop-app.log")) {
        let _ = writeln!(f, "{} {}", unix_now(), safe);
    }
}

fn unix_now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Minimal HTTP/1.1 client for the loopback Core (plain HTTP; Core binds 127.0.0.1 in this shell).
pub fn http(port: u16, method: &str, path: &str, token: Option<&str>, body: Option<&Value>) -> Result<Value, String> {
    if port == 0 {
        return Err("Crane Core is not running".into());
    }
    let mut stream = TcpStream::connect(("127.0.0.1", port)).map_err(|e| format!("Crane Core unreachable: {e}"))?;
    stream.set_read_timeout(Some(Duration::from_secs(10))).ok();
    stream.set_write_timeout(Some(Duration::from_secs(5))).ok();
    let payload = body.map(|b| b.to_string()).unwrap_or_default();
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nAccept: application/json\r\n");
    if let Some(t) = token {
        req.push_str(&format!("Authorization: Bearer {t}\r\n"));
    }
    if body.is_some() {
        req.push_str(&format!("Content-Type: application/json\r\nContent-Length: {}\r\n", payload.len()));
    }
    req.push_str("\r\n");
    req.push_str(&payload);
    stream.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    stream.take(4_000_000).read_to_end(&mut raw).map_err(|e| e.to_string())?;
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n").ok_or("bad HTTP response")?;
    let head = String::from_utf8_lossy(&raw[..split]).to_string();
    let mut body_bytes = raw[split + 4..].to_vec();
    let status: u16 = head.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(500);
    if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
        body_bytes = dechunk(&body_bytes);
    }
    let data: Value = serde_json::from_slice(&body_bytes).unwrap_or(Value::Null);
    if !(200..300).contains(&status) {
        let msg = data.get("error").and_then(|v| v.as_str()).map(str::to_string).unwrap_or_else(|| format!("Crane Core HTTP {status}"));
        return Err(msg);
    }
    Ok(data)
}

fn dechunk(input: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut rest = input;
    loop {
        let Some(eol) = rest.windows(2).position(|w| w == b"\r\n") else { break };
        let size_text = String::from_utf8_lossy(&rest[..eol]).to_string();
        let size = usize::from_str_radix(size_text.split(';').next().unwrap_or("0").trim(), 16).unwrap_or(0);
        rest = &rest[eol + 2..];
        if size == 0 || rest.len() < size {
            break;
        }
        out.extend_from_slice(&rest[..size]);
        rest = &rest[(size + 2).min(rest.len())..];
    }
    out
}

fn pid_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        Command::new("kill").args(["-0", &pid.to_string()]).stdout(Stdio::null()).stderr(Stdio::null()).status().map(|s| s.success()).unwrap_or(false)
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .creation_flags(0x0800_0000)
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).contains(&pid.to_string()))
            .unwrap_or(false)
    }
}

fn random_secret() -> String {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).expect("OS random source");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Windows verbatim paths (`\\?\D:\...`, `\\?\UNC\host\share\...`) as plain ones. Node cannot start
/// an entry point given as a verbatim path (it fails with `EISDIR: lstat 'D:'`), and the resource
/// directory can come back in that form.
fn plain_path(p: PathBuf) -> PathBuf {
    let text = p.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    match text.strip_prefix(r"\\?\") {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => PathBuf::from(rest),
        _ => p,
    }
}

/// The Core tree: bundled resources in an installed app, the repository in `cargo run`.
fn core_root(app: &AppHandle) -> PathBuf {
    if let Ok(res) = app.path().resource_dir() {
        let bundled = plain_path(res).join("core");
        if bundled.join("core-dist").join("cli.mjs").exists() {
            return bundled;
        }
    }
    plain_path(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.."))
}

/// The Node runtime shipped as `externalBin` (placed beside the app executable), else `node` on PATH.
fn node_binary() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let sidecar = dir.join(format!("node{}", std::env::consts::EXE_SUFFIX));
            if sidecar.exists() {
                return sidecar;
            }
        }
    }
    PathBuf::from("node")
}

fn with_loopback_no_proxy(cmd: &mut Command) {
    let has_proxy = std::env::vars().any(|(k, v)| {
        let k = k.to_ascii_lowercase();
        !v.is_empty() && (k == "node_use_env_proxy" || k == "http_proxy" || k == "https_proxy" || k == "all_proxy")
    });
    if !has_proxy {
        return;
    }
    let existing = std::env::var("NO_PROXY").or_else(|_| std::env::var("no_proxy")).unwrap_or_default();
    let mut items: Vec<String> = existing.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
    for host in ["localhost", "127.0.0.1", "::1"] {
        if !items.iter().any(|x| x.eq_ignore_ascii_case(host)) {
            items.push(host.to_string());
        }
    }
    let merged = items.join(",");
    cmd.env("NO_PROXY", &merged);
    if std::env::var_os("no_proxy").is_some() {
        cmd.env("no_proxy", &merged);
    }
}

fn pipe_to_log<R: Read + Send + 'static>(reader: R, prefix: &'static str) {
    std::thread::spawn(move || {
        for line in BufReader::new(reader).lines().map_while(Result::ok) {
            if !line.trim().is_empty() {
                log_line(&format!("{prefix}{line}"));
            }
        }
    });
}

impl Core {
    pub fn port(&self) -> u16 {
        self.inner.lock().map(|g| g.port).unwrap_or(0)
    }

    /// Authenticated request as the desktop device.
    pub fn request(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value, String> {
        let (port, token) = {
            let g = self.inner.lock().map_err(|_| "core lock")?;
            (g.port, g.token.clone())
        };
        let token = token.ok_or("core not ready")?;
        let t0 = Instant::now();
        let out = http(port, method, path, Some(&token), body);
        if t0.elapsed() > Duration::from_secs(3) {
            // Only the method and the route (ids, never a query or a body) reach the log.
            log_line(&format!("slow core request {method} {} took {} ms ({})", path.split('?').next().unwrap_or(""), t0.elapsed().as_millis(), if out.is_ok() { "ok" } else { "failed" }));
        }
        out
    }

    pub fn ready(&self) -> bool {
        self.inner.lock().map(|g| g.token.is_some() && g.child.is_some()).unwrap_or(false)
    }

    /// Start Core and return the first window URL (with a one-time pairing code).
    pub fn start(&self, app: &AppHandle, phone_access: bool) -> Result<String, String> {
        let home = crane_home();
        let state_dir = home.join("state");
        fs::create_dir_all(&state_dir).map_err(|e| e.to_string())?;
        let state_file = state_dir.join("desktop.json");
        if let Ok(text) = fs::read_to_string(&state_file) {
            if let Some(pid) = serde_json::from_str::<Value>(&text).ok().and_then(|v| v.get("pid").and_then(Value::as_u64)) {
                if pid > 0 && pid as u32 != std::process::id() && pid_alive(pid as u32) {
                    return Err("Another Crane desktop Core is already running for this home. Close it before starting this app.".into());
                }
            }
        }
        let _ = fs::remove_file(&state_file);

        let root = core_root(app);
        let bundled = root.join("core-dist").join("cli.mjs");
        let (entry, exec_args): (PathBuf, Vec<&str>) = if bundled.exists() {
            (bundled, vec!["--no-warnings"])
        } else {
            (root.join("src").join("cli.ts"), vec!["--experimental-strip-types", "--no-warnings"])
        };
        if !entry.exists() {
            return Err(format!("Missing Crane Core entry point: {}", entry.display()));
        }
        let secret = random_secret();
        let mut cmd = Command::new(node_binary());
        cmd.args(&exec_args).arg(&entry).args(["serve", "--desktop"]);
        if phone_access {
            cmd.arg("--lan");
        }
        cmd.args(["--port", "7788"])
            .current_dir(&root)
            .env("CRANE_HOME", &home)
            .env("CRANE_DESKTOP_SECRET", &secret)
            .env_remove("ELECTRON_RUN_AS_NODE")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        with_loopback_no_proxy(&mut cmd);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = cmd.spawn().map_err(|e| format!("Could not start Crane Core: {e}"))?;
        if let Err(e) = crate::job::bind_to_shell(&child) {
            // Not fatal: graceful quit still stops Core; only a killed shell could leave it running.
            log_line(&format!("core job object: {e}"));
        }
        if let Some(out) = child.stdout.take() {
            pipe_to_log(out, "core: ");
        }
        if let Some(err) = child.stderr.take() {
            pipe_to_log(err, "core!: ");
        }
        let pid = child.id();
        {
            let mut g = self.inner.lock().map_err(|_| "core lock")?;
            g.child = Some(child);
            g.home = Some(home.clone());
            g.token = None;
            g.port = 0;
        }

        let deadline = Instant::now() + Duration::from_secs(60);
        let port = loop {
            if Instant::now() > deadline {
                return Err("Timed out waiting for Crane Core. See ~/.crane/state/desktop-app.log".into());
            }
            {
                let mut g = self.inner.lock().map_err(|_| "core lock")?;
                if let Some(c) = g.child.as_mut() {
                    if let Ok(Some(status)) = c.try_wait() {
                        g.child = None;
                        return Err(format!("Crane Core stopped during startup ({status}). See ~/.crane/state/desktop-app.log"));
                    }
                }
            }
            if let Some(state) = fs::read_to_string(&state_file).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) {
                let p = state.get("port").and_then(Value::as_u64).unwrap_or(0);
                let owner = state.get("pid").and_then(Value::as_u64).unwrap_or(0);
                if p > 0 && p < 65536 && owner == pid as u64 && http(p as u16, "GET", "/api/ping", None, None).is_ok() {
                    break p as u16;
                }
            }
            std::thread::sleep(Duration::from_millis(150));
        };

        let boot = http(port, "POST", "/api/desktop/bootstrap", None, Some(&json!({ "secret": secret })))?;
        let token = boot.get("token").and_then(Value::as_str).filter(|t| t.starts_with("crd_")).ok_or("Crane Core returned an invalid desktop token")?.to_string();
        {
            let mut g = self.inner.lock().map_err(|_| "core lock")?;
            g.port = port;
            g.token = Some(token);
        }
        let url = self.pair_url()?;
        CORE_PORT.store(port, Ordering::SeqCst);
        log_line(&format!("ready on http://127.0.0.1:{port}/ (lan={phone_access}, shell=tauri)"));
        Ok(url)
    }

    /// A fresh window URL with a new one-time pairing code (first load, and reloading a crashed page).
    pub fn pair_url(&self) -> Result<String, String> {
        let pairing = self.request("POST", "/api/devices/pair", Some(&json!({ "local": true })))?;
        let code = pairing.get("code").and_then(Value::as_str).ok_or("Crane Core did not create a local window pairing code")?;
        Ok(format!("http://127.0.0.1:{}/#pair={}", self.port(), url_encode(code)))
    }

    /// Process id of the running Core child, if any.
    pub fn pid(&self) -> Option<u32> {
        self.inner.lock().ok()?.child.as_ref().map(Child::id)
    }

    /// Graceful POST /api/shutdown, then kill after 5 s. Always leaves no Core child behind.
    pub fn stop(&self) {
        let (child, port, token) = {
            let Ok(mut g) = self.inner.lock() else { return };
            (g.child.take(), g.port, g.token.take())
        };
        CORE_PORT.store(0, Ordering::SeqCst);
        let Some(mut child) = child else { return };
        if let Some(t) = token.as_deref() {
            if let Err(e) = http(port, "POST", "/api/shutdown", Some(t), Some(&json!({}))) {
                log_line(&format!("graceful shutdown: {e}"));
            }
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let _ = child.kill();
        let _ = child.wait();
        log_line("core killed after shutdown timeout");
    }
}

pub fn url_encode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verbatim_windows_paths_become_plain() {
        assert_eq!(plain_path(PathBuf::from(r"\\?\D:\a\Crane\core")), PathBuf::from(r"D:\a\Crane\core"));
        assert_eq!(plain_path(PathBuf::from(r"\\?\UNC\srv\share\core")), PathBuf::from(r"\\srv\share\core"));
        assert_eq!(plain_path(PathBuf::from("/opt/crane/core")), PathBuf::from("/opt/crane/core"));
        assert_eq!(plain_path(PathBuf::from(r"\\?\Volume{x}\core")), PathBuf::from(r"\\?\Volume{x}\core"));
    }
}
