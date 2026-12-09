//! Starting and stopping Crane Core for the desktop app — the same handshake as the Tauri shell
//! (`desktop/tauri/src-tauri/src/core.rs`), so both apps can share `~/.crane` (one Core at a time):
//!
//! 1. `CRANE_HOME` (else `~/.crane`), `state/` created.
//! 2. `state/desktop.json` names a live pid → decide with [`classify_previous`]: nothing / a leftover Core whose shell
//!    is gone (stop it, then go on) / in use by another shell, e.g. the Tauri app (refuse; never kill what we cannot
//!    identify). Then the old `desktop.json` is removed.
//! 3. `node [--experimental-strip-types] --no-warnings <entry> serve --desktop [--lan] --port 7788` in the Core root,
//!    with `CRANE_HOME`, a one-time 32-byte `CRANE_DESKTOP_SECRET`, `CRANE_DESKTOP_PARENT_PID`; loopback added to
//!    `NO_PROXY` when a proxy variable is set; stdin is a pipe whose write end this process holds for Core's whole life
//!    (when this process dies, even by `kill -9`, the pipe closes and Core shuts down: `src/shutdown-signals.ts`).
//! 4. `state/desktop-shell.json` = `{shellPid, corePid}` (what the Tauri shell reads too).
//! 5. Poll `desktop.json` every 150 ms until `pid == child` and `GET /api/ping` answers (60 s; child exit = failure).
//! 6. `POST /api/desktop/bootstrap {secret}` → `{token: "crd_…"}` (loopback only, one use, no `Origin`).
//! 7. Stop: `POST /api/shutdown`, close the lifeline, wait 5 s, kill.
//!
//! Core's stdout / stderr go line by line, redacted, to `state/desktop-native.log` (≤ 2000 characters a line).

use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::client::CoreClient;
use crate::http::{self, ApiError};
use crate::redact::redact_log_text;

pub const LOG_FILE: &str = "desktop-native.log";

pub fn crane_home() -> PathBuf {
    if let Some(h) = std::env::var_os("CRANE_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(h);
    }
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(".")).join(".crane")
}

/// Append one redacted line to `<home>/state/desktop-native.log`.
pub fn log_line(home: &Path, line: &str) {
    let dir = home.join("state");
    let _ = fs::create_dir_all(&dir);
    let safe = sanitize_log_line(line);
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(dir.join(LOG_FILE)) {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let _ = writeln!(f, "{now} {safe}");
    }
}

/// What a log line becomes: redacted, one line, at most 2000 characters.
pub fn sanitize_log_line(line: &str) -> String {
    redact_log_text(line).replace(['\r', '\n'], " ").chars().take(2000).collect()
}

#[derive(Debug, Clone)]
pub struct HostConfig {
    pub home: PathBuf,
    pub core_root: PathBuf,
    pub node: PathBuf,
    pub lan: bool,
    pub port: u16,
}

impl HostConfig {
    /// Paths for an installed app (`<prefix>/lib/crane/{node,core}` beside `<prefix>/bin`), overridable with
    /// `CRANE_CORE_ROOT` / `CRANE_NODE`; a development build falls back to this repository and `node` on PATH.
    pub fn discover() -> Self {
        let exe_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf));
        let env_path = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from);
        let core_root = env_path("CRANE_CORE_ROOT").unwrap_or_else(|| {
            let candidates = exe_dir.iter().flat_map(|d| [d.join("../lib/crane/core"), d.join("core")]);
            for c in candidates {
                if c.join("core-dist").join("cli.mjs").exists() {
                    return c;
                }
            }
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..")
        });
        let node = env_path("CRANE_NODE").unwrap_or_else(|| {
            for c in exe_dir.iter().flat_map(|d| [d.join("node"), d.join("../lib/crane/node")]) {
                if c.exists() {
                    return c;
                }
            }
            PathBuf::from("node")
        });
        HostConfig { home: crane_home(), core_root, node, lan: false, port: 7788 }
    }

    /// The entry point and the Node flags it needs: the bundled `core-dist/cli.mjs`, else `src/cli.ts`.
    pub fn entry(&self) -> (PathBuf, Vec<&'static str>) {
        let bundled = self.core_root.join("core-dist").join("cli.mjs");
        if bundled.exists() {
            (bundled, vec!["--no-warnings"])
        } else {
            (self.core_root.join("src").join("cli.ts"), vec!["--experimental-strip-types", "--no-warnings"])
        }
    }
}

#[derive(Debug)]
pub enum HostError {
    /// Another desktop Core runs for this home (the Tauri app, another copy of this one) or a pid we cannot identify.
    InUse,
    LeftoverStuck,
    MissingEntry(PathBuf),
    Spawn(String),
    Stopped(String),
    Timeout,
    Bootstrap(ApiError),
    Io(String),
}

impl std::fmt::Display for HostError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            HostError::InUse => f.write_str("另一个 Crane 桌面 Core 正在为这个目录运行（可能是 Tauri 版 Crane）。请先退出它，再打开本应用。"),
            HostError::LeftoverStuck => f.write_str("上次运行残留的 Crane Core 无法结束。请在系统监视器里结束它后再试。"),
            HostError::MissingEntry(p) => write!(f, "找不到 Crane Core 入口：{}", p.display()),
            HostError::Spawn(e) => write!(f, "无法启动 Crane Core：{e}"),
            HostError::Stopped(s) => write!(f, "Crane Core 启动途中退出（{s}）。详见 ~/.crane/state/{LOG_FILE}"),
            HostError::Timeout => write!(f, "等待 Crane Core 超时。详见 ~/.crane/state/{LOG_FILE}"),
            HostError::Bootstrap(e) => write!(f, "桌面握手失败：{e}"),
            HostError::Io(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for HostError {}

/// The shell that started a Core, from `state/desktop-shell.json`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ShellRecord {
    pub shell_pid: u32,
    pub core_pid: u32,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Previous {
    None,
    Orphan,
    InUse,
}

/// Same rule as the Tauri shell: a Core is a leftover only when it is recognisably a desktop Core
/// (`serve --desktop` in its command line) and its shell is gone (recorded shell dead, or re-parented to init).
/// `identity` is `"<ppid> <command line>"`; None (cannot read it) means never touch it.
pub fn classify_previous(core_pid: u32, me: u32, record: Option<ShellRecord>, alive: impl Fn(u32) -> bool, identity: Option<&str>) -> Previous {
    if core_pid == 0 || core_pid == me || !alive(core_pid) {
        return Previous::None;
    }
    let Some(id) = identity else { return Previous::InUse };
    if !(id.contains("serve") && id.contains("--desktop")) {
        return Previous::InUse;
    }
    let shell_gone = record.is_some_and(|r| r.core_pid == core_pid && r.shell_pid != me && !alive(r.shell_pid));
    let reparented = id.split_whitespace().next() == Some("1");
    if shell_gone || reparented {
        Previous::Orphan
    } else {
        Previous::InUse
    }
}

pub fn pid_alive(pid: u32) -> bool {
    match fs::read_to_string(format!("/proc/{pid}/stat")) {
        // Field 3 (after the parenthesised name) is the state; a zombie has exited.
        Ok(stat) => stat.rsplit_once(')').map(|(_, rest)| !rest.trim_start().starts_with('Z')).unwrap_or(true),
        Err(_) => false,
    }
}

/// `"<ppid> <command line>"` for a pid, from /proc.
pub fn process_identity(pid: u32) -> Option<String> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let ppid = stat.rsplit_once(')')?.1.split_whitespace().nth(1)?.to_string();
    let cmd = fs::read(format!("/proc/{pid}/cmdline")).ok()?;
    let cmd = String::from_utf8_lossy(&cmd).replace('\0', " ").trim().to_string();
    (!cmd.is_empty()).then(|| format!("{ppid} {cmd}"))
}

fn read_shell_record(path: &Path) -> Option<ShellRecord> {
    let v: Value = serde_json::from_str(&fs::read_to_string(path).ok()?).ok()?;
    Some(ShellRecord { shell_pid: v.get("shellPid")?.as_u64()? as u32, core_pid: v.get("corePid")?.as_u64()? as u32 })
}

fn stop_orphan(home: &Path, pid: u32) {
    let wait = |secs: u64| {
        let deadline = Instant::now() + Duration::from_secs(secs);
        while Instant::now() < deadline {
            if !pid_alive(pid) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        !pid_alive(pid)
    };
    if wait(10) {
        log_line(home, &format!("leftover core {pid} stopped by itself"));
        return;
    }
    let _ = Command::new("kill").args(["-TERM", &pid.to_string()]).status();
    if wait(5) {
        log_line(home, &format!("leftover core {pid} stopped (SIGTERM)"));
        return;
    }
    let _ = Command::new("kill").args(["-KILL", &pid.to_string()]).status();
    wait(5);
    log_line(home, &format!("leftover core {pid} killed"));
}

pub fn random_secret() -> String {
    let mut b = [0u8; 32];
    getrandom::getrandom(&mut b).expect("OS random source");
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// `NO_PROXY` with loopback added, when any proxy variable is set (else None: leave the environment alone).
pub fn loopback_no_proxy(vars: &[(String, String)]) -> Option<String> {
    let has_proxy = vars.iter().any(|(k, v)| {
        let k = k.to_ascii_lowercase();
        !v.is_empty() && matches!(k.as_str(), "node_use_env_proxy" | "http_proxy" | "https_proxy" | "all_proxy")
    });
    if !has_proxy {
        return None;
    }
    let existing = vars.iter().find(|(k, _)| k == "NO_PROXY").or_else(|| vars.iter().find(|(k, _)| k == "no_proxy")).map(|(_, v)| v.as_str()).unwrap_or("");
    let mut items: Vec<String> = existing.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
    for h in ["localhost", "127.0.0.1", "::1"] {
        if !items.iter().any(|x| x.eq_ignore_ascii_case(h)) {
            items.push(h.to_string());
        }
    }
    Some(items.join(","))
}

fn pipe_to_log<R: Read + Send + 'static>(home: PathBuf, reader: R, prefix: &'static str) {
    std::thread::spawn(move || {
        for line in BufReader::new(reader).lines().map_while(Result::ok) {
            if !line.trim().is_empty() {
                log_line(&home, &format!("{prefix}{line}"));
            }
        }
    });
}

/// How long each part of the handshake took (reported by CI).
#[derive(Debug, Clone, Copy, Default)]
pub struct Timings {
    pub spawn_to_ready_ms: u64,
    pub bootstrap_ms: u64,
    pub total_ms: u64,
}

/// A Core this process started. Dropping it stops Core.
pub struct CoreHost {
    child: Option<Child>,
    lifeline: Option<ChildStdin>,
    client: CoreClient,
    pub home: PathBuf,
    pub pid: u32,
    pub timings: Timings,
}

impl CoreHost {
    pub fn start(cfg: &HostConfig) -> Result<CoreHost, HostError> {
        let t0 = Instant::now();
        let home = cfg.home.clone();
        let state_dir = home.join("state");
        fs::create_dir_all(&state_dir).map_err(|e| HostError::Io(e.to_string()))?;
        let state_file = state_dir.join("desktop.json");
        let shell_file = state_dir.join("desktop-shell.json");
        let me = std::process::id();
        if let Some(pid) = fs::read_to_string(&state_file).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).and_then(|v| v.get("pid").and_then(Value::as_u64)) {
            let pid = pid as u32;
            match classify_previous(pid, me, read_shell_record(&shell_file), pid_alive, process_identity(pid).as_deref()) {
                Previous::None => {}
                Previous::Orphan => {
                    log_line(&home, &format!("found a Core ({pid}) left by a shell that is gone; stopping it"));
                    stop_orphan(&home, pid);
                    if pid_alive(pid) {
                        return Err(HostError::LeftoverStuck);
                    }
                }
                Previous::InUse => {
                    log_line(&home, &format!("refused: desktop Core {pid} is in use by another shell"));
                    return Err(HostError::InUse);
                }
            }
        }
        let _ = fs::remove_file(&state_file);

        let (entry, flags) = cfg.entry();
        if !entry.exists() {
            return Err(HostError::MissingEntry(entry));
        }
        let secret = random_secret();
        let mut cmd = Command::new(&cfg.node);
        cmd.args(&flags).arg(&entry).args(["serve", "--desktop"]);
        if cfg.lan {
            cmd.arg("--lan");
        }
        cmd.args(["--port", &cfg.port.to_string()])
            .current_dir(&cfg.core_root)
            .env("CRANE_HOME", &home)
            .env("CRANE_DESKTOP_SECRET", &secret)
            .env("CRANE_DESKTOP_PARENT_PID", me.to_string())
            .env_remove("ELECTRON_RUN_AS_NODE")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let vars: Vec<(String, String)> = std::env::vars().collect();
        if let Some(np) = loopback_no_proxy(&vars) {
            cmd.env("NO_PROXY", &np);
            if std::env::var_os("no_proxy").is_some() {
                cmd.env("no_proxy", &np);
            }
        }
        let spawn_at = Instant::now();
        let mut child = cmd.spawn().map_err(|e| HostError::Spawn(e.to_string()))?;
        if let Some(o) = child.stdout.take() {
            pipe_to_log(home.clone(), o, "core: ");
        }
        if let Some(e) = child.stderr.take() {
            pipe_to_log(home.clone(), e, "core!: ");
        }
        let pid = child.id();
        let lifeline = child.stdin.take();
        let _ = fs::write(&shell_file, json!({ "shellPid": me, "corePid": pid, "shell": "gtk" }).to_string());

        let mut host = CoreHost { child: Some(child), lifeline, client: CoreClient::new(0, ""), home: home.clone(), pid, timings: Timings::default() };
        let deadline = Instant::now() + Duration::from_secs(60);
        let port = loop {
            if Instant::now() > deadline {
                host.kill_now();
                return Err(HostError::Timeout);
            }
            if let Some(c) = host.child.as_mut() {
                if let Ok(Some(status)) = c.try_wait() {
                    host.child = None;
                    return Err(HostError::Stopped(status.to_string()));
                }
            }
            if let Some(state) = fs::read_to_string(&state_file).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) {
                let p = state.get("port").and_then(Value::as_u64).unwrap_or(0);
                let owner = state.get("pid").and_then(Value::as_u64).unwrap_or(0);
                if p > 0 && p < 65536 && owner == pid as u64 && http::request(p as u16, "GET", "/api/ping", None, None, Duration::from_secs(5)).is_ok() {
                    break p as u16;
                }
            }
            std::thread::sleep(Duration::from_millis(150));
        };
        host.timings.spawn_to_ready_ms = spawn_at.elapsed().as_millis() as u64;
        let b0 = Instant::now();
        let boot = match http::request(port, "POST", "/api/desktop/bootstrap", None, Some(&json!({ "secret": secret })), Duration::from_secs(15)) {
            Ok(v) => v,
            Err(e) => {
                host.stop();
                return Err(HostError::Bootstrap(e));
            }
        };
        let Some(token) = boot.get("token").and_then(Value::as_str).filter(|t| t.starts_with("crd_")) else {
            host.stop();
            return Err(HostError::Bootstrap(ApiError::transport("Crane Core returned an invalid desktop token")));
        };
        host.timings.bootstrap_ms = b0.elapsed().as_millis() as u64;
        host.timings.total_ms = t0.elapsed().as_millis() as u64;
        host.client = CoreClient::new(port, token);
        log_line(&home, &format!("ready on http://127.0.0.1:{port}/ (lan={}, shell=gtk, {} ms)", cfg.lan, host.timings.total_ms));
        Ok(host)
    }

    pub fn client(&self) -> CoreClient {
        self.client.clone()
    }

    pub fn port(&self) -> u16 {
        self.client.port()
    }

    pub fn is_running(&mut self) -> bool {
        self.child.as_mut().is_some_and(|c| matches!(c.try_wait(), Ok(None)))
    }

    fn kill_now(&mut self) {
        if let Some(mut c) = self.child.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
        self.lifeline = None;
    }

    /// Graceful `POST /api/shutdown`, then close the lifeline, then kill after 5 s. Leaves no Core behind.
    pub fn stop(&mut self) {
        let Some(mut child) = self.child.take() else { return };
        if self.client.port() != 0 {
            if let Err(e) = self.client.post("/api/shutdown", &json!({})) {
                log_line(&self.home, &format!("graceful shutdown: {e}"));
            }
        }
        self.lifeline = None; // closing the pipe is a shutdown request too
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let _ = child.kill();
        let _ = child.wait();
        log_line(&self.home, "core killed after shutdown timeout");
    }
}

impl Drop for CoreHost {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leftover_core_only_when_recognised_and_its_shell_is_gone() {
        let core_id = "777 /usr/lib/crane/node core-dist/cli.mjs serve --desktop --port 7788";
        let reparented = "1 /usr/lib/crane/node core-dist/cli.mjs serve --desktop --port 7788";
        let rec = Some(ShellRecord { shell_pid: 777, core_pid: 4242 });
        let alive_all = |_: u32| true;
        let shell_dead = |p: u32| p != 777;
        assert_eq!(classify_previous(4242, 1000, rec, shell_dead, Some(core_id)), Previous::Orphan);
        assert_eq!(classify_previous(4242, 1000, rec, alive_all, Some(core_id)), Previous::InUse, "the Tauri shell (or another copy) still runs");
        assert_eq!(classify_previous(4242, 1000, rec, |p| p != 4242, Some(core_id)), Previous::None);
        assert_eq!(classify_previous(4242, 4242, rec, alive_all, Some(core_id)), Previous::None);
        assert_eq!(classify_previous(4242, 1000, rec, shell_dead, None), Previous::InUse, "cannot identify: never kill");
        assert_eq!(classify_previous(4242, 1000, rec, shell_dead, Some("1 /usr/bin/vim notes.txt")), Previous::InUse);
        assert_eq!(classify_previous(4242, 1000, Some(ShellRecord { shell_pid: 777, core_pid: 9 }), shell_dead, Some(core_id)), Previous::InUse);
        assert_eq!(classify_previous(4242, 1000, None, alive_all, Some(reparented)), Previous::Orphan);
    }

    #[test]
    fn no_proxy_gets_loopback_only_when_a_proxy_is_set() {
        let v = |p: &[(&str, &str)]| p.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect::<Vec<_>>();
        assert_eq!(loopback_no_proxy(&v(&[("PATH", "/bin")])), None);
        assert_eq!(loopback_no_proxy(&v(&[("https_proxy", "http://p:1"), ("NO_PROXY", "corp, LOCALHOST")])).unwrap(), "corp,LOCALHOST,127.0.0.1,::1");
        assert_eq!(loopback_no_proxy(&v(&[("ALL_PROXY", "socks5://p:1")])).unwrap(), "localhost,127.0.0.1,::1");
    }

    #[test]
    fn log_lines_are_redacted_and_bounded() {
        let token = format!("crd_{}", "z".repeat(40));
        let key = format!("sk-{}", "q".repeat(30));
        let line = format!("Authorization: Bearer {token} key={key} http://a:b@127.0.0.1:1/x?ticket=t\nnext");
        let out = sanitize_log_line(&line);
        assert!(!out.contains(&token), "{out}");
        assert!(!out.contains(&key), "{out}");
        assert!(!out.contains("ticket=t") && !out.contains("a:b@"), "{out}");
        assert!(!out.contains('\n'));
        assert_eq!(sanitize_log_line(&"x".repeat(5000)).chars().count(), 2000);
    }

    #[test]
    fn this_process_is_alive_and_identified() {
        let me = std::process::id();
        assert!(pid_alive(me));
        assert!(process_identity(me).is_some());
        assert!(!pid_alive(u32::MAX - 1));
        assert_eq!(random_secret().len(), 64);
    }
}
