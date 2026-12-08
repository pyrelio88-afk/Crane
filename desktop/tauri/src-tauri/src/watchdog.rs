//! Recovery when the main window's page stops responding or its web process dies (Electron:
//! `render-process-gone` -> reload). WebView2 and WebKitGTK expose no crash event through Tauri, so the
//! shell pings the Core page every few seconds with `eval` (not a page timer, so background throttling
//! does not delay it) and the page answers through IPC. After several unanswered pings in a row the main
//! window is pointed at a fresh pairing URL, which restarts its renderer. On macOS WebKit reports a dead
//! web content process itself (main.rs), which takes the same path at once; the ping is not used there.
//! Misses are counted in ticks rather than wall time, so a machine waking from sleep is not a crash.

use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager, State};

use crate::bots::Bots;
use crate::core::{self, Core};
use crate::shell::{self, MAIN};

pub const TICK: Duration = Duration::from_secs(5);
/// Unanswered pings in a row before a loaded page counts as gone (about 30 s).
const MISSES_LOADED: u32 = 6;
/// A page that has not answered once since it was (re)loaded gets longer (about 90 s).
const MISSES_LOADING: u32 = 18;
const MAX_RECOVERIES: usize = 3;
const RECOVERY_WINDOW: Duration = Duration::from_secs(600);
const PING: &str = "window.__TAURI_INTERNALS__&&window.__TAURI_INTERNALS__.invoke('crane_heartbeat').catch(()=>{})";

#[derive(Default)]
pub struct Watchdog {
    inner: Mutex<Pulse>,
}

#[derive(Default)]
struct Pulse {
    armed: bool,
    answered: bool,
    beat: bool,
    misses: u32,
    recoveries: VecDeque<Instant>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Tick {
    Idle,
    Ping,
    Recover,
    GiveUp,
}

impl Pulse {
    /// One watchdog tick. Pure so the policy is unit-tested without a window.
    fn tick(&mut self, now: Instant) -> Tick {
        if !self.armed {
            return Tick::Idle;
        }
        if std::mem::take(&mut self.beat) {
            self.misses = 0;
            return Tick::Ping;
        }
        self.misses += 1;
        let limit = if self.answered { MISSES_LOADED } else { MISSES_LOADING };
        if self.misses < limit {
            return Tick::Ping;
        }
        while self.recoveries.front().is_some_and(|t| now.duration_since(*t) > RECOVERY_WINDOW) {
            self.recoveries.pop_front();
        }
        self.armed = false;
        if self.recoveries.len() >= MAX_RECOVERIES {
            return Tick::GiveUp;
        }
        self.recoveries.push_back(now);
        Tick::Recover
    }

    fn arm(&mut self) {
        self.armed = true;
        self.answered = false;
        self.beat = false;
        self.misses = 0;
    }

    fn heartbeat(&mut self) {
        self.beat = true;
        self.answered = true;
    }
}

impl Watchdog {
    /// The main window was just pointed at the Core page: watch it, allowing time to load.
    pub fn arm(&self) {
        if let Ok(mut g) = self.inner.lock() {
            g.arm();
        }
    }

    pub fn disarm(&self) {
        if let Ok(mut g) = self.inner.lock() {
            g.armed = false;
        }
    }

    fn tick(&self) -> Tick {
        self.inner.lock().map(|mut g| g.tick(Instant::now())).unwrap_or(Tick::Idle)
    }
}

#[tauri::command]
pub fn crane_heartbeat(watchdog: State<'_, Watchdog>) {
    if let Ok(mut g) = watchdog.inner.lock() {
        g.heartbeat();
    }
}

/// Windows and Linux only: macOS reports a dead web process itself (main.rs), and a hidden or occluded
/// WKWebView may be throttled enough to miss pings, which must not look like a crash.
pub fn run(app: AppHandle) {
    if cfg!(target_os = "macos") {
        return;
    }
    std::thread::spawn(move || loop {
        std::thread::sleep(TICK);
        // A hidden (tray) or minimized window does not count: its page may legitimately be throttled.
        let shown = app.get_webview_window(MAIN).is_some_and(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false));
        if !shown {
            continue;
        }
        match app.state::<Watchdog>().tick() {
            Tick::Idle => {}
            Tick::Ping => {
                if let Some(w) = app.get_webview_window(MAIN) {
                    let _ = w.eval(PING);
                }
            }
            Tick::Recover => recover_main(&app, "main page stopped answering"),
            Tick::GiveUp => core::log_line("watchdog: main page still not answering after 3 reloads in 10 minutes; leaving it as is"),
        }
    });
}

/// Reload the main window on a fresh pairing URL. Hides the active Bot view first so it does not
/// float over a page that is starting again; the page mounts it again once it is back.
pub fn recover_main(app: &AppHandle, why: &str) {
    if !app.state::<Core>().ready() {
        return;
    }
    core::log_line(&format!("watchdog: {why}; reloading the main window"));
    app.state::<Bots>().hide_active(app);
    match app.state::<Core>().pair_url() {
        Ok(url) => shell::navigate_main(app, &url),
        Err(e) => {
            core::log_line(&format!("watchdog: no pairing code ({e}); plain reload"));
            if let Some(w) = app.get_webview_window(MAIN) {
                let _ = w.reload();
            }
            app.state::<Watchdog>().arm();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_until_armed_and_answering_resets_misses() {
        let mut s = Pulse::default();
        let t = Instant::now();
        assert_eq!(s.tick(t), Tick::Idle);
        s.arm();
        for _ in 0..MISSES_LOADING - 1 {
            assert_eq!(s.tick(t), Tick::Ping);
        }
        s.heartbeat();
        assert_eq!(s.tick(t), Tick::Ping);
        for _ in 0..MISSES_LOADED - 1 {
            assert_eq!(s.tick(t), Tick::Ping);
        }
        assert_eq!(s.tick(t), Tick::Recover);
        assert_eq!(s.tick(t), Tick::Idle, "disarmed until the reloaded page is armed again");
    }

    #[test]
    fn a_page_that_never_loads_gets_the_longer_grace() {
        let mut s = Pulse::default();
        let t = Instant::now();
        s.arm();
        for _ in 0..MISSES_LOADING - 1 {
            assert_eq!(s.tick(t), Tick::Ping);
        }
        assert_eq!(s.tick(t), Tick::Recover);
    }

    #[test]
    fn at_most_three_recoveries_per_ten_minutes() {
        let mut s = Pulse::default();
        let t = Instant::now();
        let mut outcomes = vec![];
        for round in 0..4 {
            s.arm();
            s.heartbeat();
            s.tick(t);
            let mut last = Tick::Ping;
            for _ in 0..MISSES_LOADED {
                last = s.tick(t + Duration::from_secs(round));
            }
            outcomes.push(last);
        }
        assert_eq!(outcomes, vec![Tick::Recover, Tick::Recover, Tick::Recover, Tick::GiveUp]);
        s.arm();
        s.heartbeat();
        s.tick(t);
        let later = t + RECOVERY_WINDOW + Duration::from_secs(5);
        let mut last = Tick::Ping;
        for _ in 0..MISSES_LOADED {
            last = s.tick(later);
        }
        assert_eq!(last, Tick::Recover, "the window slides");
    }
}
