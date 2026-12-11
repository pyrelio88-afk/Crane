//! `CRANE_DESKTOP_SMOKE_TEST=1`: start for real, check the result, quit (Electron's smoke flag).
//! Checks: Core handshake (desktop token, pid, port), the main window on the Core page with the
//! unified shell drawn, `window.CraneDesktop` present, the page reaching Core over loopback, and,
//! when `CRANE_DESKTOP_SMOKE_BOT_URL` is set, a Bot web page mounted as an isolated child webview
//! through `CraneDesktop.botView.mount` until it finished loading, and, when `CRANE_DESKTOP_SMOKE_PROXY_BOTS`
//! is set (a JSON list of `{name, url, proxyUrl}`), one Bot per entry with that dedicated proxy (the e2e
//! script judges from its own proxy and page servers what went where). The result goes to
//! `$CRANE_HOME/state/desktop-smoke.json` (a Windows GUI app has no stdout) and stdout, then the app
//! quits the normal way, so Core is stopped by the same path as a user quit. Used by
//! desktop/tauri/e2e/smoke.mjs in CI.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::bots::Bots;
use crate::core::{self, Core};
use crate::shell;

static REPORTS: Mutex<Vec<(String, Value)>> = Mutex::new(Vec::new());

pub fn enabled() -> bool {
    std::env::var("CRANE_DESKTOP_SMOKE_TEST").is_ok_and(|v| v == "1")
}

/// The page reports each step here. Ignored unless the app was started in smoke mode.
#[tauri::command]
pub fn crane_smoke_report(step: String, data: Value) {
    if enabled() {
        if let Ok(mut r) = REPORTS.lock() {
            r.push((step, data));
        }
    }
}

fn take(step: &str) -> Option<Value> {
    let mut r = REPORTS.lock().ok()?;
    let i = r.iter().position(|(s, _)| s == step)?;
    Some(r.remove(i).1)
}

fn wait_for(app: &AppHandle, step: &str, script: &str, timeout: Duration) -> Option<Value> {
    let deadline = Instant::now() + timeout;
    let mut last_eval = Instant::now() - Duration::from_secs(10);
    while Instant::now() < deadline {
        if let Some(v) = take(step) {
            return Some(v);
        }
        // Re-send while the page may still be loading: the script installs itself once per page.
        if last_eval.elapsed() > Duration::from_secs(2) {
            if let Some(w) = shell::main_page(app) {
                let _ = w.eval(script);
            }
            last_eval = Instant::now();
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    None
}

const PAGE_PROBE: &str = r#"(()=>{const i=window.__TAURI_INTERNALS__;if(!i||!/^http:\/\/127\.0\.0\.1:\d+$/.test(location.origin)||window.__craneSmokePage)return;window.__craneSmokePage=1;
const until=(f,ms)=>new Promise(r=>{const t=Date.now();const k=()=>{if(f())return r(true);if(Date.now()-t>ms)return r(false);setTimeout(k,200)};k()});
const d0=window.CraneDesktop;if(d0&&d0.botView&&d0.botView.watchState)d0.botView.watchState(st=>{(window.__craneSmokeStates=window.__craneSmokeStates||[]).push(st&&st.botId+':'+st.status+(st.canGoForward?':fwd':''))});
(async()=>{const shellUi=await until(()=>document.querySelector('[data-shell="unified"]'),60000);let ping=0;try{ping=(await fetch('/api/ping',{cache:'no-store'})).status}catch(e){ping=String(e)}
const d=window.CraneDesktop;let env=null;try{env=await d.getWindowEnv()}catch(e){env=String(e)}
i.invoke('crane_smoke_report',{step:'page',data:{origin:location.origin,shellUi,ping,craneDesktop:typeof d,isDesktopApp:!!(d&&d.isDesktopApp),shell:d&&d.shell,frozen:!!d&&Object.isFrozen(d),botView:!!(d&&d.botView&&typeof d.botView.mount==='function'),windowEnvShell:env&&env.shell}})})()})()"#;

const STATES_PROBE: &str = r#"(()=>{const i=window.__TAURI_INTERNALS__;if(i)i.invoke('crane_smoke_report',{step:'states',data:{states:window.__craneSmokeStates||[]}})})()"#;

fn bot_probe(bot_id: &str) -> String {
    format!(
        r#"(()=>{{const i=window.__TAURI_INTERNALS__,d=window.CraneDesktop,s=(window.__craneSmokeBots=window.__craneSmokeBots||{{}});if(!i||!d||s[{id}])return;s[{id}]=1;
(async()=>{{let mount;try{{mount=await d.botView.mount({{botId:{id},bounds:{{x:0,y:0,width:480,height:320}}}})}}catch(e){{mount={{error:String(e)}}}}
i.invoke('crane_smoke_report',{{step:'bot:'+{id},data:{{mount}}}})}})()}})()"#,
        id = json!(bot_id)
    )
}

pub fn run(app: AppHandle) {
    std::thread::spawn(move || {
        let started = Instant::now();
        let mut checks = serde_json::Map::new();
        let core = app.state::<Core>();
        checks.insert("core".into(), json!({ "ready": core.ready(), "pid": core.pid(), "port": core.port() }));
        // The window's port and the phones' port (different with HTTPS on; CRANE_DESKTOP_SMOKE_PHONE=https).
        checks.insert("phone".into(), json!({ "port": core.port(), "phonePort": core.phone_port() }));
        let page = wait_for(&app, "page", PAGE_PROBE, Duration::from_secs(120));
        checks.insert("page".into(), page.clone().unwrap_or(Value::Null));
        let mut ok = core.ready()
            && page.as_ref().is_some_and(|p| p["shellUi"] == json!(true) && p["ping"] == json!(200) && p["craneDesktop"] == json!("object") && p["isDesktopApp"] == json!(true) && p["shell"] == json!("tauri") && p["botView"] == json!(true));
        if let Ok(url) = std::env::var("CRANE_DESKTOP_SMOKE_BOT_URL") {
            let bot = smoke_bot(&app, &url, None, Duration::from_secs(60));
            ok = ok && bot["ok"] == json!(true);
            // The Bot's state events reach the Core page while the Bot view sits in the main window.
            let states = wait_for(&app, "states", STATES_PROBE, Duration::from_secs(15));
            checks.insert("botStates".into(), states.and_then(|v| v.get("states").cloned()).unwrap_or(Value::Null));
            // Crash the loaded page's process: the crash state must show, and a refresh must bring it back.
            if bot["ok"] == json!(true) && std::env::var("CRANE_DESKTOP_SMOKE_CRASH").is_ok_and(|v| v == "1") {
                if let Some(id) = bot["botId"].as_str() {
                    checks.insert("crash".into(), smoke_crash(&app, id));
                }
            }
            // Back / forward, a download's byte progress, a permission answered without a reload.
            if bot["ok"] == json!(true) && std::env::var("CRANE_DESKTOP_SMOKE_BOT_EXTRAS").is_ok_and(|v| v == "1") {
                if let Some(id) = bot["botId"].as_str() {
                    checks.insert("nav".into(), smoke_nav(&app, id, &url));
                    checks.insert("download".into(), smoke_download(&app, id, &url));
                    checks.insert("permission".into(), smoke_permission(&app, id));
                }
            }
            checks.insert("bot".into(), bot);
        }
        // Proxied Bots: only recorded here (one is meant to fail); smoke.mjs checks them against its servers.
        if let Some(list) = std::env::var("CRANE_DESKTOP_SMOKE_PROXY_BOTS").ok().and_then(|t| serde_json::from_str::<Vec<Value>>(&t).ok()) {
            let results: Vec<Value> = list
                .iter()
                .map(|b| {
                    let mut r = smoke_bot(&app, b["url"].as_str().unwrap_or(""), b["proxyUrl"].as_str(), Duration::from_secs(25));
                    r["name"] = b["name"].clone();
                    r
                })
                .collect();
            checks.insert("proxyBots".into(), Value::Array(results));
        }
        checks.insert("elapsedMs".into(), json!(started.elapsed().as_millis() as u64));
        checks.insert("ok".into(), json!(ok));
        finish(&app, Value::Object(checks));
    });
}

/// Create a webview Bot for the test page (with a dedicated proxy when given), mount it from the page,
/// and wait until it has loaded (or `wait` passed).
fn smoke_bot(app: &AppHandle, url: &str, proxy_url: Option<&str>, wait: Duration) -> Value {
    let core = app.state::<Core>();
    let mut body = json!({ "name": "Tauri 冒烟测试", "url": url, "transport": "webview" });
    if let Some(p) = proxy_url {
        body["proxyUrl"] = json!(p);
    }
    let t0 = Instant::now();
    let created = core.request("POST", "/api/bots", Some(&body));
    let create_ms = t0.elapsed().as_millis() as u64;
    let Some(bot_id) = created.as_ref().ok().and_then(|b| b.get("id").and_then(Value::as_str)).map(str::to_string) else {
        return json!({ "ok": false, "error": format!("create bot: {:?}", created.err()), "createMs": create_ms });
    };
    if proxy_url.is_some() {
        core::log_line(&format!("smoke: proxied bot {bot_id} created in {create_ms} ms"));
    }
    let mount = wait_for(app, &format!("bot:{bot_id}"), &bot_probe(&bot_id), Duration::from_secs(60));
    if proxy_url.is_some() {
        core::log_line(&format!("smoke: proxied bot {bot_id} mount {} after {} ms", if mount.is_some() { "reported" } else { "never reported" }, t0.elapsed().as_millis()));
    }
    let mounted = mount.as_ref().is_some_and(|m| m["mount"]["ok"] == json!(true));
    let bots = app.state::<Bots>();
    let deadline = Instant::now() + wait;
    let mut loads = 0;
    while mounted && Instant::now() < deadline {
        loads = bots.smoke_loads(&bot_id).unwrap_or(0);
        if loads > 0 {
            break;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    let view_url = bots.smoke_view_url(app, &bot_id);
    let same_page = view_url.as_deref().is_some_and(|u| u.trim_end_matches('/') == url.trim_end_matches('/'));
    json!({
        "ok": mounted && loads > 0 && same_page,
        "botId": bot_id, "mount": mount, "loads": loads, "viewUrl": view_url, "createMs": create_ms,
        "partition": mount.as_ref().and_then(|m| m["mount"]["partition"].as_str().map(str::to_string)),
    })
}

/// Kill the Bot view's page process, wait for the crash state, then refresh like the page's button does.
fn smoke_crash(app: &AppHandle, bot_id: &str) -> Value {
    let bots = app.state::<Bots>();
    let loads_before = bots.smoke_loads(bot_id).unwrap_or(0);
    let killed = bots.smoke_kill(app, bot_id);
    let deadline = Instant::now() + Duration::from_secs(20);
    while bots.smoke_crashes(bot_id) == 0 && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(200));
    }
    let crashed = bots.smoke_crashes(bot_id);
    let reload = tauri::async_runtime::block_on(crate::bots::crane_bot_view_reload(app.clone(), bot_id.to_string()));
    let deadline = Instant::now() + Duration::from_secs(30);
    // A reopened view (its browser process was gone) counts its loads from zero again.
    let reopened = reload.as_ref().is_ok_and(|r| r["reopened"] == json!(true));
    let back = |loads: u32| if reopened { loads > 0 } else { loads > loads_before };
    let mut loads = bots.smoke_loads(bot_id).unwrap_or(0);
    while Instant::now() < deadline {
        loads = bots.smoke_loads(bot_id).unwrap_or(0);
        if back(loads) {
            break;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    json!({
        "killed": killed.as_ref().ok(), "killError": killed.err(), "crashStates": crashed,
        "reload": reload.ok(), "loadsBefore": loads_before, "loadsAfter": loads,
        "reopened": reopened, "recovered": crashed > 0 && back(loads),
    })
}

fn until(timeout: Duration, mut done: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if done() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    done()
}

/// Open a second page, go back (forward must be offered), go forward again (it must not be).
fn smoke_nav(app: &AppHandle, bot_id: &str, url: &str) -> Value {
    let bots = app.state::<Bots>();
    let loads0 = bots.smoke_loads(bot_id).unwrap_or(0);
    let page2 = format!("{url}?page=2");
    let navigated = tauri::async_runtime::block_on(crate::bots::crane_bot_view_navigate(app.clone(), bot_id.to_string(), page2));
    let loaded = until(Duration::from_secs(20), || bots.smoke_loads(bot_id).unwrap_or(0) > loads0);
    let before = until(Duration::from_secs(10), || bots.smoke_nav(bot_id) == Some((true, false)));
    let back = tauri::async_runtime::block_on(crate::bots::crane_bot_view_history(app.clone(), bot_id.to_string(), "back".into()));
    until(Duration::from_secs(10), || bots.smoke_nav(bot_id) == Some((false, true)));
    let after_back = bots.smoke_nav(bot_id);
    // Let the state with canGoForward reach the Core page before reading what it got.
    std::thread::sleep(Duration::from_millis(500));
    let states = wait_for(app, "states", STATES_PROBE, Duration::from_secs(15)).and_then(|v| v.get("states").cloned()).unwrap_or(Value::Null);
    let forward = tauri::async_runtime::block_on(crate::bots::crane_bot_view_history(app.clone(), bot_id.to_string(), "forward".into()));
    until(Duration::from_secs(10), || bots.smoke_nav(bot_id) == Some((true, false)));
    let after_forward = bots.smoke_nav(bot_id);
    json!({
        "navigated": navigated.ok(), "loaded": loaded, "page2History": before, "back": back.ok(), "forward": forward.ok(),
        "afterBack": after_back.map(|(b, f)| json!([b, f])), "afterForward": after_forward.map(|(b, f)| json!([b, f])), "states": states,
    })
}

/// Download a slow file of known size: the events sent while it came in, and the size on disk (then removed).
fn smoke_download(app: &AppHandle, bot_id: &str, url: &str) -> Value {
    let bots = app.state::<Bots>();
    let Ok(mut target) = url::Url::parse(url) else { return json!({ "error": "bad url" }) };
    target.set_path("/download");
    target.set_query(None);
    let navigated = tauri::async_runtime::block_on(crate::bots::crane_bot_view_navigate(app.clone(), bot_id.to_string(), target.to_string()));
    let finished = |e: &Value| e["botId"] == json!(bot_id) && matches!(e["state"].as_str(), Some("completed" | "interrupted" | "cancelled"));
    until(Duration::from_secs(60), || bots.smoke_downloads().iter().any(finished));
    let events: Vec<Value> = bots.smoke_downloads().into_iter().filter(|e| e["botId"] == json!(bot_id)).collect();
    let done = events.iter().find(|e| e["state"] == json!("completed")).and_then(|e| e["id"].as_str().map(str::to_string));
    let path = done.and_then(|id| bots.download_path(bot_id, &id));
    let size = path.as_ref().and_then(|p| std::fs::metadata(p).ok()).map(|m| m.len());
    if let Some(p) = &path {
        let _ = std::fs::remove_file(p);
    }
    json!({ "navigated": navigated.ok(), "events": events, "size": size })
}

/// The page asks for notifications; answering "allow once" must reach the waiting request (no reload).
fn smoke_permission(app: &AppHandle, bot_id: &str) -> Value {
    let bots = app.state::<Bots>();
    let loads0 = bots.smoke_loads(bot_id).unwrap_or(0);
    let asked = bots.smoke_eval(app, bot_id, "Notification.requestPermission().then(r=>fetch('/perm-result?'+r,{cache:'no-store'}))");
    let mut prompt = None;
    until(Duration::from_secs(15), || {
        prompt = tauri::async_runtime::block_on(crate::bots::crane_bot_view_permission_pending(app.clone(), bot_id.to_string()))
            .ok()
            .and_then(|v| v.as_array().and_then(|a| a.first().cloned()));
        prompt.is_some()
    });
    let Some(id) = prompt.as_ref().and_then(|p| p["id"].as_str()).map(str::to_string) else {
        return json!({ "asked": asked.is_ok(), "prompted": false });
    };
    let answer = tauri::async_runtime::block_on(crate::bots::crane_bot_view_permission_respond(app.clone(), id, "once".into()));
    std::thread::sleep(Duration::from_secs(2)); // the page's fetch, or a reload, happens now
    json!({
        "asked": asked.is_ok(), "prompted": true, "prompt": prompt, "answer": answer.as_ref().ok(),
        "reloaded": answer.as_ref().ok().map(|a| a["reloaded"] == json!(true)), "loadsBefore": loads0, "loadsAfter": bots.smoke_loads(bot_id),
    })
}

pub fn fail(app: &AppHandle, why: &str) {
    finish(app, json!({ "ok": false, "error": why }));
}

fn finish(app: &AppHandle, result: Value) {
    let ok = result["ok"] == json!(true);
    let path = core::crane_home().join("state").join("desktop-smoke.json");
    let _ = std::fs::write(&path, serde_json::to_string_pretty(&result).unwrap_or_default());
    let line = if ok { "DESKTOP_SMOKE_OK shell=tauri".to_string() } else { format!("DESKTOP_SMOKE_FAIL {result}") };
    println!("{line}");
    core::log_line(&line);
    // The normal quit path (RunEvent::Exit stops Core), with a failing exit code when a check failed.
    app.state::<shell::ShellState>().set_quitting();
    app.exit(if ok { 0 } else { 1 });
}
