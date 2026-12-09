//! Against a real Core (CI): the desktop handshake, auth rules, single-Core rule, pool purpose lock, a streamed
//! turn from the local fake model, timeline paging, the event bus, graceful stop, and a clean log.
//!
//! Needs `CRANE_CORE_ROOT` (a checkout with `core-dist/cli.mjs` or `src/cli.ts`); `CRANE_NODE` optional;
//! `CRANE_BENCH_MODEL_URL` (native/linux/bench/fake-model.mjs) for the turn. Skipped without `CRANE_CORE_ROOT`.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crane_client::client::frame_event;
use crane_client::host::{self, CoreHost, HostConfig, HostError};
use crane_client::http;
use crane_client::sync::Cursor;
use crane_client::timeline::Timeline;
use serde_json::{json, Value};

const SYNTHETIC_KEY: &str = "sk-native-linux-synthetic-placeholder-0000";

#[test]
fn real_core_handshake_and_session() {
    let Some(root) = std::env::var_os("CRANE_CORE_ROOT").map(PathBuf::from) else {
        eprintln!("skipped: set CRANE_CORE_ROOT to run against a real Core");
        return;
    };
    let home = std::env::temp_dir().join(format!("crane-native-it-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    let cfg = HostConfig {
        home: home.clone(),
        core_root: root,
        node: std::env::var_os("CRANE_NODE").map(PathBuf::from).unwrap_or_else(|| "node".into()),
        lan: false,
        port: 0,
    };

    let t0 = Instant::now();
    let mut core = CoreHost::start(&cfg).expect("desktop handshake");
    let handshake_ms = t0.elapsed().as_millis();
    println!("CRANE-METRIC handshake_total_ms={handshake_ms} spawn_to_ready_ms={} bootstrap_ms={}", core.timings.spawn_to_ready_ms, core.timings.bootstrap_ms);
    let port = core.port();
    let state: Value = serde_json::from_str(&std::fs::read_to_string(home.join("state/desktop.json")).unwrap()).unwrap();
    assert_eq!(state["pid"].as_u64(), Some(core.pid as u64), "desktop.json names our Core");
    let shell: Value = serde_json::from_str(&std::fs::read_to_string(home.join("state/desktop-shell.json")).unwrap()).unwrap();
    assert_eq!(shell["shellPid"].as_u64(), Some(std::process::id() as u64));

    // The one-time secret is spent; a guess is refused. No token → 401.
    let again = http::request(port, "POST", "/api/desktop/bootstrap", None, Some(&json!({"secret": "0".repeat(64)})), Duration::from_secs(5));
    assert!(again.is_err(), "a second bootstrap must be refused");
    let anon = http::request(port, "GET", "/api/threads", None, None, Duration::from_secs(5)).unwrap_err();
    assert_eq!(anon.status, 401);

    // One Core per home: a second start (the Tauri app would do the same check) is refused, nothing is killed.
    match CoreHost::start(&cfg) {
        Err(HostError::InUse) => {}
        Err(e) => panic!("expected InUse, got {e}"),
        Ok(_) => panic!("a second Core started for the same home"),
    }
    assert!(host::pid_alive(core.pid), "the running Core was left alone");

    let c = core.client();
    assert!(c.get("/api/threads").unwrap().is_array() || c.get("/api/threads").unwrap().get("threads").is_some());
    let settings = c.get("/api/settings").unwrap();
    assert!(settings.get("revision").is_some(), "{settings}");

    // Purpose: required on create, locked afterwards.
    let model = std::env::var("CRANE_BENCH_MODEL_URL").ok();
    let no_purpose = c.post("/api/pool", &json!({"name": "无用途", "baseUrl": "http://127.0.0.1:9/v1", "key": SYNTHETIC_KEY})).unwrap_err();
    assert_eq!(no_purpose.status, 400, "{no_purpose:?}");
    let body = crane_client::pool::create_channel_body("CI 假模型", model.as_deref().unwrap_or("http://127.0.0.1:9/v1"), Some(SYNTHETIC_KEY), Some("bench-model"), Some(crane_client::pool::Purpose::Code)).unwrap();
    let created = c.post("/api/pool", &body).unwrap();
    let pid = created.get("id").or_else(|| created.pointer("/provider/id")).and_then(Value::as_str).map(str::to_string)
        .or_else(|| c.get("/api/pool").ok()?.get("providers")?.as_array()?.iter().find(|p| p["name"] == "CI 假模型")?.get("id")?.as_str().map(str::to_string))
        .expect("created channel id");
    let locked = c.patch(&format!("/api/pool/{}", http::escape(&pid)), &json!({"purpose": "bot"})).unwrap_err();
    assert_eq!(locked.status, 409);
    assert!(locked.is("purpose_locked"), "{:?}", locked.body);
    assert_eq!(locked.message, crane_client::pool::LOCKED_MESSAGE);

    if let Some(_) = model {
        let bus_seen: Arc<Mutex<Vec<String>>> = Arc::default();
        let seen = bus_seen.clone();
        let sub = crane_client::bus::subscribe(c.clone(), move |v| {
            if let Some(t) = v.get("type").and_then(Value::as_str) {
                seen.lock().unwrap().push(t.to_string());
            }
        });
        let sid = c.post("/api/roles/coder/sessions", &json!({"greet": false})).unwrap()["id"].as_str().unwrap().to_string();
        let path = format!("/api/roles/coder/sessions/{}", http::escape(&sid));
        let t1 = Instant::now();
        let mut reader = c.stream("POST", &format!("{path}/messages"), Some(&json!({"text": "E2E-SLOW:20@20"}))).expect("turn stream");
        let mut tl = Timeline::new();
        let mut first_delta = None;
        let mut deltas = 0;
        while let Some(f) = reader.next_frame().unwrap() {
            if let Some(e) = frame_event(&f) {
                if e.kind == "delta" {
                    deltas += 1;
                    first_delta.get_or_insert(t1.elapsed().as_millis());
                }
                tl.apply(&e);
                if e.kind == "done" {
                    break;
                }
            }
        }
        println!("CRANE-METRIC turn_first_delta_ms={} turn_total_ms={} deltas={deltas}", first_delta.unwrap_or(0), t1.elapsed().as_millis());
        assert!(deltas >= 20, "streamed {deltas} deltas");
        assert!(!tl.running);
        let last = tl.items.last().unwrap();
        assert!(last.text.contains("流式第 20 段"), "{:?}", last.text);

        // Paging from 0 gives the same rows as the live stream.
        let mut paged = Timeline::new();
        let (cur, running) = c.sync_session(&path, Cursor::default(), |ev, _, _| { paged.apply_all(ev); }).unwrap();
        assert!(!running);
        assert_eq!(cur.id, tl.last_event_id);
        assert_eq!(paged.items.iter().map(|i| &i.text).collect::<Vec<_>>(), tl.items.iter().map(|i| &i.text).collect::<Vec<_>>());

        let until = Instant::now() + Duration::from_secs(5);
        while Instant::now() < until && !bus_seen.lock().unwrap().iter().any(|t| t == "thread_updated" || t == "turn_state") {
            std::thread::sleep(Duration::from_millis(50));
        }
        let seen = bus_seen.lock().unwrap().clone();
        assert!(seen.iter().any(|t| t == "ready"), "bus: {seen:?}");
        assert!(seen.iter().any(|t| t == "thread_updated" || t == "turn_state"), "bus: {seen:?}");
        sub.stop();
    } else {
        eprintln!("turn part skipped: CRANE_BENCH_MODEL_URL not set");
    }

    let core_pid = core.pid;
    let t2 = Instant::now();
    core.stop();
    println!("CRANE-METRIC stop_ms={}", t2.elapsed().as_millis());
    assert!(!host::pid_alive(core_pid), "Core stopped");
    let until = Instant::now() + Duration::from_secs(3);
    while home.join("state/desktop.json").exists() && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(!home.join("state/desktop.json").exists(), "Core removed desktop.json");
    let log = std::fs::read_to_string(home.join("state").join(host::LOG_FILE)).unwrap_or_default();
    assert!(log.contains("ready on http://127.0.0.1:"), "log: {log}");
    assert!(!log.contains("crd_"), "a desktop token reached the log");
    assert!(!log.contains(SYNTHETIC_KEY), "a key reached the log");
    let _ = std::fs::remove_dir_all(&home);
}
