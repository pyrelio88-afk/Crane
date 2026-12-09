//! The global event bus (`GET /api/events`): `ready`, `thread_updated`, `turn_state`, `approval_updated`,
//! `settings_updated`, … Native clients send the Bearer header, so no one-time `?ticket=` is needed. The bus has
//! no replay: after every (re)connect the caller re-reads what it shows (`ready` is the cue).
//! Reconnects back off 1 s × 1.6 up to 10 s, like CraneKit's EventBus and the web client.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;

use crate::client::CoreClient;

pub fn backoff(attempt: u32) -> Duration {
    let ms = 1000.0 * 1.6f64.powi(attempt.min(10) as i32);
    Duration::from_millis(ms.min(10_000.0) as u64)
}

/// A running subscription; `stop()` (or drop) ends it.
pub struct Subscription {
    stop: Arc<AtomicBool>,
    sock: Arc<Mutex<Option<std::net::TcpStream>>>,
}

impl Subscription {
    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(s) = self.sock.lock().ok().and_then(|mut g| g.take()) {
            let _ = s.shutdown(std::net::Shutdown::Both);
        }
    }
}

impl Drop for Subscription {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Subscribe on a background thread; `on_event` runs on that thread for each JSON frame.
pub fn subscribe(client: CoreClient, on_event: impl Fn(Value) + Send + 'static) -> Subscription {
    let stop = Arc::new(AtomicBool::new(false));
    let sock: Arc<Mutex<Option<std::net::TcpStream>>> = Arc::new(Mutex::new(None));
    let (stop2, sock2) = (stop.clone(), sock.clone());
    std::thread::Builder::new()
        .name("crane-bus".into())
        .spawn(move || {
            let mut attempt = 0u32;
            while !stop2.load(Ordering::SeqCst) {
                match client.stream_closable("GET", "/api/events", None) {
                    Ok((mut reader, s)) => {
                        if let Ok(mut g) = sock2.lock() {
                            *g = s;
                        }
                        while let Ok(Some(frame)) = reader.next_frame() {
                            if stop2.load(Ordering::SeqCst) {
                                return;
                            }
                            if let Ok(v) = serde_json::from_str::<Value>(&frame.data) {
                                if v.get("type").and_then(Value::as_str) == Some("ready") {
                                    attempt = 0;
                                }
                                on_event(v);
                            }
                        }
                    }
                    Err(e) if e.status == 401 || e.status == 403 => {
                        on_event(serde_json::json!({"type": "bus_unauthorized", "status": e.status}));
                        return;
                    }
                    Err(_) => {}
                }
                if stop2.load(Ordering::SeqCst) {
                    return;
                }
                on_event(serde_json::json!({"type": "bus_disconnected"}));
                std::thread::sleep(backoff(attempt));
                attempt += 1;
            }
        })
        .expect("spawn bus thread");
    Subscription { stop, sock }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_grows_to_ten_seconds() {
        assert_eq!(backoff(0), Duration::from_millis(1000));
        assert_eq!(backoff(1), Duration::from_millis(1600));
        assert_eq!(backoff(20), Duration::from_secs(10));
    }
}
