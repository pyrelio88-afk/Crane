//! Performance-gate script, run inside the real app when `CRANE_NATIVE_BENCH=<out.json>` is set.
//! It drives the app through the same code paths a click uses (sidebar selection, the send path, the
//! 「跳到最早」 action) and times each step to the frame GTK actually painted (frame clock `after-paint`).
//!
//! `CRANE_BENCH_MODE=coldstart`: process start → first sidebar row painted, then quit.
//! `CRANE_BENCH_MODE=full` (default) with `CRANE_BENCH_A` / `CRANE_BENCH_B` (session ids from the seeded home):
//!   open A (long session) → stream `E2E-SLOW:<n>@<ms>` in A → jump to earliest → switch A↔B ×10 → memory.
//! native/linux/bench/run-bench.mjs takes the same readings of the Tauri app.

use std::cell::RefCell;
use std::path::PathBuf;
use std::rc::Rc;
use std::time::{Duration, Instant};

use adw::prelude::*;
use gtk::glib;
use serde_json::{json, Value};

use crate::app::{App, Note};
use crate::{procstat, sidebar};

pub fn requested() -> Option<PathBuf> {
    std::env::var_os("CRANE_NATIVE_BENCH").filter(|v| !v.is_empty()).map(PathBuf::from)
}

/// Core did not start: record why and quit (the driver reports it).
pub fn fail(error: &str) {
    if let Some(out) = requested() {
        let _ = std::fs::write(out, json!({ "app": "native", "error": error }).to_string());
        std::process::exit(3);
    }
}

pub fn run(app: Rc<App>, out: PathBuf) {
    glib::spawn_future_local(async move {
        let res: Rc<RefCell<Value>> = Rc::new(RefCell::new(json!({ "app": "native" })));
        if let Err(e) = script(app.clone(), res.clone()).await {
            // Keep what was measured before the failing step; the driver marks the run incomplete.
            res.borrow_mut()["error"] = json!(e);
        }
        let result = res.borrow().clone();
        let _ = std::fs::write(&out, serde_json::to_string_pretty(&result).unwrap_or_default());
        if let Some(a) = app.window.application() {
            a.quit();
        }
    });
}

async fn next_paint(w: &impl IsA<gtk::Widget>) {
    let Some(clock) = w.frame_clock() else {
        glib::timeout_future(Duration::from_millis(16)).await;
        return;
    };
    let (tx, rx) = async_channel::bounded::<()>(1);
    let h = clock.connect_after_paint(move |_| {
        let _ = tx.try_send(());
    });
    w.queue_draw();
    let _ = glib::future_with_timeout(Duration::from_secs(5), rx.recv()).await;
    clock.disconnect(h);
}

async fn wait_note(rx: &async_channel::Receiver<Note>, want: impl Fn(&Note) -> bool, secs: u64) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_secs(secs);
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err("timed out".into());
        }
        match glib::future_with_timeout(left, rx.recv()).await {
            Ok(Ok(n)) if want(&n) => return Ok(()),
            Ok(Ok(_)) => continue,
            _ => return Err("timed out".into()),
        }
    }
}

/// Wait until `key` is shown; a load error ends the wait at once with Core's answer.
async fn wait_shown(rx: &async_channel::Receiver<Note>, key: &str, secs: u64) -> Result<(), String> {
    let failed: std::cell::RefCell<Option<String>> = Default::default();
    let r = wait_note(rx, |n| match n {
        Note::SessionShown(k) => k == key,
        Note::SessionFailed(k, e) if k == key => {
            *failed.borrow_mut() = Some(e.clone());
            true
        }
        _ => false,
    }, secs).await;
    match failed.into_inner() {
        Some(e) => Err(format!("load failed: {e}")),
        None => r,
    }
}

fn stats(mut v: Vec<f64>) -> Value {
    if v.is_empty() {
        return json!({ "n": 0 });
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let at = |q: f64| v[((v.len() as f64 - 1.0) * q).round() as usize];
    json!({ "n": v.len(), "medianMs": round(at(0.5)), "p95Ms": round(at(0.95)), "maxMs": round(*v.last().unwrap()), "minMs": round(v[0]) })
}

fn round(x: f64) -> f64 {
    (x * 10.0).round() / 10.0
}

fn ms(t: Instant) -> f64 {
    round(t.elapsed().as_secs_f64() * 1000.0)
}

async fn script(app: Rc<App>, out: Rc<RefCell<Value>>) -> Result<(), String> {
    let mode = std::env::var("CRANE_BENCH_MODE").unwrap_or_else(|_| "full".into());
    let notes = app.subscribe_notes();
    let tck = procstat::clk_tck();
    let me = std::process::id();
    wait_note(&notes, |n| matches!(n, Note::ThreadsShown(k) if *k > 0), 180).await.map_err(|e| format!("sidebar never filled: {e}"))?;
    next_paint(&app.sidebar_list).await;
    let first_row = procstat::now_unix_ms();
    let start = procstat::start_unix_ms(me, tck).unwrap_or(0.0);
    out.borrow_mut()["coldStart"] = json!({
            "processStartUnixMs": start,
            "firstRowPaintUnixMs": first_row,
            "ms": round(first_row - start),
            "mainToFirstRowMs": ms(app.started),
            "coreHandshakeMs": app.host.borrow().as_ref().map(|h| h.timings.total_ms),
    });
    if mode == "coldstart" {
        return Ok(());
    }

    let a_id = std::env::var("CRANE_BENCH_A").map_err(|_| "CRANE_BENCH_A not set")?;
    let b_id = std::env::var("CRANE_BENCH_B").map_err(|_| "CRANE_BENCH_B not set")?;
    let find = |id: &str| (0..app.threads.n_items()).find_map(|i| sidebar::key_at(&app.threads, i).filter(|t| t.id == id).map(|t| (i, t.key)));
    let (ia, ka) = find(&a_id).ok_or("session A not in the sidebar")?;
    let (_ib, kb) = find(&b_id).ok_or("session B not in the sidebar")?;
    let rows = |app: &App| app.current_store().map(|s| s.n_items()).unwrap_or(0);

    // 1. Open the long session: selection → rows in the store, scrolled to the newest → that frame painted.
    let t = Instant::now();
    let before = app.thread_sel.selected();
    app.thread_sel.set_selected(ia);
    let (mut opening, mut shown) = (false, false);
    while let Ok(n) = notes.try_recv() {
        opening |= n == Note::Opening(ka.clone());
        shown |= n == Note::SessionShown(ka.clone());
    }
    if !opening {
        return Err(format!("open A: selecting row {ia} (was {before}, now {}) did not open it", app.thread_sel.selected()));
    }
    if !shown {
        wait_shown(&notes, &ka, 120).await.map_err(|e| format!("open A: {e}"))?;
    }
    next_paint(&*app.conv_list.borrow()).await;
    out.borrow_mut()["open"] = json!({ "ms": ms(t), "rows": rows(&app) });
    glib::timeout_future(Duration::from_millis(500)).await;

    // 2. Stream in A through the normal send path; every frame's interval while it streams.
    let segments: u32 = std::env::var("CRANE_BENCH_SEGMENTS").ok().and_then(|v| v.parse().ok()).unwrap_or(600);
    let gap: u32 = std::env::var("CRANE_BENCH_GAP_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(50);
    let frames: Rc<RefCell<Vec<i64>>> = Rc::default();
    let f2 = frames.clone();
    let tick = app.window.add_tick_callback(move |_, clock| {
        f2.borrow_mut().push(clock.frame_time());
        glib::ControlFlow::Continue
    });
    let cpu0 = procstat::cpu_ms(me, None, tck).unwrap_or(0.0);
    let main0 = procstat::cpu_ms(me, Some(me), tck).unwrap_or(0.0);
    let syncs0 = app.store_syncs.get();
    let t = Instant::now();
    if !app.send(&format!("E2E-SLOW:{segments}@{gap}")) {
        return Err("send refused".into());
    }
    wait_note(&notes, |n| *n == Note::TurnEnded(ka.clone()), 600).await.map_err(|e| format!("stream: {e}"))?;
    next_paint(&*app.conv_list.borrow()).await;
    let dur = ms(t);
    tick.remove();
    let cpu = procstat::cpu_ms(me, None, tck).unwrap_or(0.0) - cpu0;
    let main_cpu = procstat::cpu_ms(me, Some(me), tck).unwrap_or(0.0) - main0;
    let f = frames.borrow();
    let iv: Vec<f64> = f.windows(2).map(|w| (w[1] - w[0]) as f64 / 1000.0).collect();
    let over = |x: f64| iv.iter().filter(|d| **d > x).count();
    let last_text = app.current_store().and_then(|s| s.item(s.n_items().saturating_sub(1))).and_downcast::<glib::BoxedAnyObject>()
        .map(|o| o.borrow::<crate::conversation::Row>().text.clone()).unwrap_or_default();
    out.borrow_mut()["stream"] = json!({
        "segments": segments, "gapMs": gap, "durationMs": dur,
        "frames": iv.len(), "framesOver33ms": over(33.4), "framesOver50ms": over(50.0),
        "over33Pct": if iv.is_empty() { 0.0 } else { round(over(33.4) as f64 * 100.0 / iv.len() as f64) },
        "frameIntervals": stats(iv.clone()),
        "cpuMs": round(cpu), "mainThreadCpuMs": round(main_cpu),
        "storeSyncs": app.store_syncs.get() - syncs0,
        "lastRowComplete": last_text.contains(&format!("流式第 {segments} 段")),
    });
    drop(f);
    glib::timeout_future(Duration::from_millis(500)).await;

    // 3. Jump to the earliest row (the 「跳到最早」 button's action) until that frame shows the top.
    let t = Instant::now();
    app.jump_to_earliest();
    let adj = app.conv_scroll.borrow().vadjustment();
    let mut paints = 0;
    loop {
        next_paint(&*app.conv_list.borrow()).await;
        paints += 1;
        if adj.value() <= adj.lower() + 0.5 || t.elapsed() > Duration::from_secs(10) {
            break;
        }
    }
    out.borrow_mut()["jumpEarliest"] = json!({ "ms": ms(t), "paints": paints, "atTop": adj.value() <= adj.lower() + 0.5 });
    glib::timeout_future(Duration::from_millis(300)).await;

    // 4. Switch A ↔ B ten times each way.
    let mut to_b = Vec::new();
    let mut to_a = Vec::new();
    for round in 0..10 {
        for (id, k, sink) in [(&b_id, &kb, &mut to_b), (&a_id, &ka, &mut to_a)] {
            // Where the row is now (the sidebar re-sorts after a turn), as a click would find it.
            let (i, _) = find(id.as_str()).ok_or("switch: session left the sidebar")?;
            while notes.try_recv().is_ok() {}
            let t = Instant::now();
            app.thread_sel.set_selected(i);
            let (mut opening, mut shown) = (false, false);
            while let Ok(n) = notes.try_recv() {
                opening |= n == Note::Opening(k.clone());
                shown |= n == Note::SessionShown(k.clone());
            }
            if !opening {
                return Err(format!("switch {round}: selecting row {i} did not open {k} (selected {})", app.thread_sel.selected()));
            }
            if !shown {
                wait_shown(&notes, k, 60).await.map_err(|e| format!("switch {round} to {k}: {e}"))?;
            }
            next_paint(&*app.conv_list.borrow()).await;
            sink.push(t.elapsed().as_secs_f64() * 1000.0);
            glib::timeout_future(Duration::from_millis(100)).await;
        }
    }
    let all: Vec<f64> = to_a.iter().chain(&to_b).copied().collect();
    out.borrow_mut()["switch"] = json!({ "all": stats(all), "toLong": stats(to_a), "toShort": stats(to_b) });

    // 5. Memory after all of the above (the app process only; Core's node is reported by the driver).
    glib::timeout_future(Duration::from_millis(1000)).await;
    out.borrow_mut()["memory"] = json!({
        "rssKb": procstat::rss_kb(me), "pssKb": procstat::pss_kb(me), "hwmKb": procstat::hwm_kb(me),
        "processes": [{ "name": "crane-linux", "pid": me, "rssKb": procstat::rss_kb(me), "pssKb": procstat::pss_kb(me) }],
    });
    Ok(())
}
