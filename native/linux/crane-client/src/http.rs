//! Minimal HTTP/1.1 client for the loopback Core (plain HTTP on 127.0.0.1, `Connection: close`).
//!
//! Headers are fixed: `Host`, `Accept`, `Authorization: Bearer …` when a token is given, and a JSON body's
//! `Content-Type`/`Content-Length`. No `Origin` and no `Sec-Fetch-*` ever: Core rejects the desktop bootstrap
//! from anything that looks like a browser (found in the Windows CI skeleton: Node's fetch adds `Sec-Fetch-Mode`).
//! Bodies are read either whole ([`request`]) or as a stream ([`open`]) for SSE; chunked transfer is decoded
//! incrementally so a stream's events reach the caller as Core writes them.

use std::fmt;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::time::Duration;

use serde_json::Value;

/// A failed request: transport error (`status == 0`) or a non-2xx answer with Core's `error` / `code`.
#[derive(Clone, PartialEq)]
pub struct ApiError {
    pub status: u16,
    /// Core's `error` field (a stable code such as `cursor_reset`, `purpose_locked`), when it sent one.
    pub error: Option<String>,
    /// Core's `code` field, when it sent one.
    pub code: Option<String>,
    /// Human text for the UI: Core's `message`, else its `error`, else the transport / status text.
    pub message: String,
    /// The whole JSON answer (for fields like `lastEventId`, `current`).
    pub body: Value,
}

impl ApiError {
    pub fn transport(msg: impl Into<String>) -> Self {
        ApiError { status: 0, error: None, code: None, message: msg.into(), body: Value::Null }
    }

    pub fn from_answer(status: u16, body: Value) -> Self {
        let s = |k: &str| body.get(k).and_then(Value::as_str).map(str::to_string);
        let error = s("error");
        let code = s("code");
        let message = s("message").or_else(|| error.clone()).unwrap_or_else(|| format!("Crane Core HTTP {status}"));
        ApiError { status, error, code, message, body }
    }

    /// Core's error code, from `error` or `code`.
    pub fn is(&self, code: &str) -> bool {
        self.error.as_deref() == Some(code) || self.code.as_deref() == Some(code)
    }
}

impl fmt::Debug for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "ApiError({} {})", self.status, self.message)
    }
}

impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ApiError {}

/// The request bytes. Public for tests (no `Origin`, no `Sec-Fetch-*`).
pub fn build_request(port: u16, method: &str, path: &str, token: Option<&str>, body: Option<&Value>, accept: &str) -> Vec<u8> {
    let payload = body.map(|b| b.to_string()).unwrap_or_default();
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nAccept: {accept}\r\nUser-Agent: crane-linux-native\r\n");
    if let Some(t) = token {
        req.push_str(&format!("Authorization: Bearer {t}\r\n"));
    }
    if body.is_some() {
        req.push_str(&format!("Content-Type: application/json\r\nContent-Length: {}\r\n", payload.len()));
    } else if method != "GET" && method != "HEAD" {
        req.push_str("Content-Length: 0\r\n");
    }
    req.push_str("\r\n");
    let mut bytes = req.into_bytes();
    bytes.extend_from_slice(payload.as_bytes());
    bytes
}

/// An answer whose body has not been read yet.
pub struct Response {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    body: Body,
}

enum Body {
    Chunked(ChunkedReader<BufReader<TcpStream>>),
    Length(io::Take<BufReader<TcpStream>>),
    ToEnd(BufReader<TcpStream>),
}

impl Read for Response {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match &mut self.body {
            Body::Chunked(r) => r.read(buf),
            Body::Length(r) => r.read(buf),
            Body::ToEnd(r) => r.read(buf),
        }
    }
}

impl Response {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }

    pub fn is_event_stream(&self) -> bool {
        self.header("content-type").is_some_and(|v| v.to_ascii_lowercase().starts_with("text/event-stream"))
    }

    /// Read the rest of the body (capped at 64 MB) as JSON (`Null` when empty or not JSON).
    pub fn json(mut self) -> Result<Value, ApiError> {
        let mut raw = Vec::new();
        (&mut self).take(64 << 20).read_to_end(&mut raw).map_err(|e| ApiError::transport(format!("Crane Core read: {e}")))?;
        Ok(serde_json::from_slice(&raw).unwrap_or(Value::Null))
    }

    /// Set (or clear) the socket read timeout, e.g. none for a long-lived SSE stream.
    pub fn set_read_timeout(&self, d: Option<Duration>) {
        let sock = match &self.body {
            Body::Chunked(r) => r.inner.get_ref(),
            Body::Length(r) => r.get_ref().get_ref(),
            Body::ToEnd(r) => r.get_ref(),
        };
        let _ = sock.set_read_timeout(d);
    }

    /// A clone of the socket, for closing the stream from another thread (`shutdown(Both)`).
    pub fn socket(&self) -> Option<TcpStream> {
        let sock = match &self.body {
            Body::Chunked(r) => r.inner.get_ref(),
            Body::Length(r) => r.get_ref().get_ref(),
            Body::ToEnd(r) => r.get_ref(),
        };
        sock.try_clone().ok()
    }
}

/// Send a request and read the status line and headers; the body is left for the caller.
pub fn open(port: u16, method: &str, path: &str, token: Option<&str>, body: Option<&Value>, accept: &str, timeout: Duration) -> Result<Response, ApiError> {
    if port == 0 {
        return Err(ApiError::transport("Crane Core is not running"));
    }
    let mut stream = TcpStream::connect(("127.0.0.1", port)).map_err(|e| ApiError::transport(format!("Crane Core unreachable: {e}")))?;
    let _ = stream.set_nodelay(true);
    stream.set_read_timeout(Some(timeout)).ok();
    stream.set_write_timeout(Some(Duration::from_secs(10))).ok();
    stream.write_all(&build_request(port, method, path, token, body, accept)).map_err(|e| ApiError::transport(format!("Crane Core write: {e}")))?;
    read_head(BufReader::with_capacity(64 * 1024, stream))
}

fn read_head(mut r: BufReader<TcpStream>) -> Result<Response, ApiError> {
    let mut line = String::new();
    r.read_line(&mut line).map_err(|e| ApiError::transport(format!("Crane Core read: {e}")))?;
    let status: u16 = line.split_whitespace().nth(1).and_then(|s| s.parse().ok()).ok_or_else(|| ApiError::transport("bad HTTP response"))?;
    let mut headers = Vec::new();
    loop {
        line.clear();
        let n = r.read_line(&mut line).map_err(|e| ApiError::transport(format!("Crane Core read: {e}")))?;
        let t = line.trim_end_matches(['\r', '\n']);
        if n == 0 || t.is_empty() {
            break;
        }
        if let Some((k, v)) = t.split_once(':') {
            headers.push((k.trim().to_string(), v.trim().to_string()));
        }
    }
    let get = |name: &str| headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.clone());
    let body = if get("transfer-encoding").is_some_and(|v| v.to_ascii_lowercase().contains("chunked")) {
        Body::Chunked(ChunkedReader::new(r))
    } else if let Some(len) = get("content-length").and_then(|v| v.parse::<u64>().ok()) {
        Body::Length(r.take(len))
    } else {
        Body::ToEnd(r)
    };
    Ok(Response { status, headers, body })
}

/// JSON request; non-2xx answers become [`ApiError`] with Core's fields.
pub fn request(port: u16, method: &str, path: &str, token: Option<&str>, body: Option<&Value>, timeout: Duration) -> Result<Value, ApiError> {
    let res = open(port, method, path, token, body, "application/json", timeout)?;
    let status = res.status;
    let data = res.json()?;
    if !(200..300).contains(&status) {
        return Err(ApiError::from_answer(status, data));
    }
    Ok(data)
}

/// Incremental `Transfer-Encoding: chunked` decoder.
pub struct ChunkedReader<R: BufRead> {
    inner: R,
    left: usize,
    done: bool,
}

impl<R: BufRead> ChunkedReader<R> {
    pub fn new(inner: R) -> Self {
        ChunkedReader { inner, left: 0, done: false }
    }
}

impl<R: BufRead> Read for ChunkedReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.done || buf.is_empty() {
            return Ok(0);
        }
        if self.left == 0 {
            let mut line = String::new();
            // Size line; a previous chunk's trailing CRLF shows up here as an empty line.
            loop {
                line.clear();
                if self.inner.read_line(&mut line)? == 0 {
                    self.done = true;
                    return Ok(0);
                }
                if !line.trim().is_empty() {
                    break;
                }
            }
            let size = usize::from_str_radix(line.trim().split(';').next().unwrap_or("0").trim(), 16)
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "bad chunk size"))?;
            if size == 0 {
                self.done = true;
                return Ok(0);
            }
            self.left = size;
        }
        let want = buf.len().min(self.left);
        let n = self.inner.read(&mut buf[..want])?;
        if n == 0 {
            self.done = true;
            return Ok(0);
        }
        self.left -= n;
        Ok(n)
    }
}

/// Percent-encode one path segment or query value.
pub fn escape(s: &str) -> String {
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
    use serde_json::json;
    use std::net::TcpListener;

    #[test]
    fn requests_never_look_like_a_browser() {
        let raw = String::from_utf8(build_request(7788, "POST", "/api/desktop/bootstrap", None, Some(&json!({"secret": "x"})), "application/json")).unwrap();
        let lower = raw.to_ascii_lowercase();
        assert!(!lower.contains("\norigin:"), "{raw}");
        assert!(!lower.contains("sec-fetch"), "{raw}");
        assert!(raw.starts_with("POST /api/desktop/bootstrap HTTP/1.1\r\n"));
        assert!(raw.ends_with("\r\n\r\n{\"secret\":\"x\"}"));
        let get = String::from_utf8(build_request(1, "GET", "/api/threads", Some("crd_t"), None, "application/json")).unwrap();
        assert!(get.contains("Authorization: Bearer crd_t\r\n"));
        assert!(!get.contains("Content-Length"));
    }

    #[test]
    fn chunked_bodies_decode_across_reads() {
        let raw = b"5\r\nhello\r\n7;ext=1\r\n, world\r\n0\r\n\r\n";
        let mut r = ChunkedReader::new(io::BufReader::with_capacity(3, &raw[..]));
        let mut out = String::new();
        r.read_to_string(&mut out).unwrap();
        assert_eq!(out, "hello, world");
    }

    fn serve_once(answer: &'static [u8]) -> (u16, std::thread::JoinHandle<String>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let h = std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut got = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                let n = s.read(&mut buf).unwrap();
                got.extend_from_slice(&buf[..n]);
                if n == 0 || got.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            s.write_all(answer).unwrap();
            String::from_utf8_lossy(&got).to_string()
        });
        (port, h)
    }

    #[test]
    fn json_errors_keep_core_fields() {
        let (port, h) = serve_once(b"HTTP/1.1 409 Conflict\r\nContent-Type: application/json\r\nContent-Length: 46\r\n\r\n{\"error\":\"cursor_reset\",\"lastEventId\":12}    ");
        let err = request(port, "GET", "/x", Some("crd_a"), None, Duration::from_secs(5)).unwrap_err();
        assert_eq!(err.status, 409);
        assert!(err.is("cursor_reset"));
        assert_eq!(err.body["lastEventId"], 12);
        assert!(h.join().unwrap().contains("Bearer crd_a"));
    }

    #[test]
    fn chunked_json_answers() {
        let (port, _h) = serve_once(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{\"a\"\r\n3\r\n:1}\r\n0\r\n\r\n");
        assert_eq!(request(port, "GET", "/x", None, None, Duration::from_secs(5)).unwrap(), json!({"a": 1}));
    }

    #[test]
    fn escape_is_strict() {
        assert_eq!(escape("a b/中"), "a%20b%2F%E4%B8%AD");
    }
}
