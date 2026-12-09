//! An authenticated handle on a running Core, cheap to clone into worker threads. The desktop token lives
//! only here, in memory: never in a URL, a command line, a log line or on disk. `Debug` prints no token.

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

use crate::http::{self, ApiError, Response};
use crate::models::{EventPage, SessionEvent};
use crate::sse;
use crate::sync::{self, Cursor, SyncError};

#[derive(Clone)]
pub struct CoreClient {
    port: u16,
    token: Arc<str>,
}

impl fmt::Debug for CoreClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "CoreClient(127.0.0.1:{}, token=«hidden»)", self.port)
    }
}

pub const TIMEOUT: Duration = Duration::from_secs(30);

impl CoreClient {
    pub fn new(port: u16, token: impl Into<Arc<str>>) -> Self {
        CoreClient { port, token: token.into() }
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn call(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value, ApiError> {
        http::request(self.port, method, path, Some(&self.token), body, TIMEOUT)
    }

    pub fn get(&self, path: &str) -> Result<Value, ApiError> {
        self.call("GET", path, None)
    }

    pub fn post(&self, path: &str, body: &Value) -> Result<Value, ApiError> {
        self.call("POST", path, Some(body))
    }

    pub fn patch(&self, path: &str, body: &Value) -> Result<Value, ApiError> {
        self.call("PATCH", path, Some(body))
    }

    pub fn delete(&self, path: &str) -> Result<Value, ApiError> {
        self.call("DELETE", path, None)
    }

    pub fn get_as<T: serde::de::DeserializeOwned>(&self, path: &str) -> Result<T, ApiError> {
        let v = self.get(path)?;
        serde_json::from_value(v).map_err(|e| ApiError::transport(format!("unexpected answer from {}: {e}", path.split('?').next().unwrap_or(""))))
    }

    /// Open an SSE response (`GET …/events`, or `POST …/messages`, whose answer is the turn's stream).
    /// A non-2xx answer is read as JSON and returned as the error.
    pub fn stream(&self, method: &str, path: &str, body: Option<&Value>) -> Result<sse::Reader<Response>, ApiError> {
        let res = http::open(self.port, method, path, Some(&self.token), body, "text/event-stream", TIMEOUT)?;
        if !(200..300).contains(&res.status) {
            let status = res.status;
            return Err(ApiError::from_answer(status, res.json().unwrap_or(Value::Null)));
        }
        // Core sends a heartbeat comment every 15 s on long-lived streams; a turn can think for a while.
        res.set_read_timeout(Some(Duration::from_secs(120)));
        Ok(sse::Reader::new(res))
    }

    /// Like [`stream`](Self::stream) but also returns a socket clone, so another thread can close the stream.
    pub fn stream_closable(&self, method: &str, path: &str, body: Option<&Value>) -> Result<(sse::Reader<Response>, Option<std::net::TcpStream>), ApiError> {
        let res = http::open(self.port, method, path, Some(&self.token), body, "text/event-stream", TIMEOUT)?;
        if !(200..300).contains(&res.status) {
            let status = res.status;
            return Err(ApiError::from_answer(status, res.json().unwrap_or(Value::Null)));
        }
        res.set_read_timeout(None);
        let sock = res.socket();
        Ok((sse::Reader::new(res), sock))
    }

    /// Sync a session's logged events from `start` (see [`sync::run`]).
    pub fn sync_session(&self, session_path: &str, start: Cursor, apply: impl FnMut(&[SessionEvent], &Cursor, bool)) -> Result<(Cursor, bool), SyncError> {
        sync::run(session_path, start, sync::PAGE_SIZE, |p| self.get_as::<EventPage>(p), apply)
    }
}

/// One SSE frame's JSON as a session event (None for a non-JSON frame).
pub fn frame_event(f: &sse::Frame) -> Option<SessionEvent> {
    serde_json::from_str(&f.data).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debug_never_prints_the_token() {
        let c = CoreClient::new(7788, "crd_supersecret");
        assert!(!format!("{c:?}").contains("supersecret"));
    }
}
