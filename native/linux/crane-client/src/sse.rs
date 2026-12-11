//! `text/event-stream` parsing, same rules as `ui/src/lib/api.ts` (and CraneKit's SSEParser):
//! lines end in CRLF, LF or CR; a CR at the very end of a read waits for the next read (it may be half a CRLF);
//! comment lines (`: ping`, Core's 15 s heartbeat) are ignored; a blank line dispatches the frame when it has data.
//! Bytes are buffered until a whole line is there, so a UTF-8 character split across reads is never broken.

use std::io::{self, Read};

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Frame {
    pub event: Option<String>,
    pub data: String,
    pub id: Option<String>,
}

#[derive(Default)]
pub struct Parser {
    buf: Vec<u8>,
    data: Vec<String>,
    event: Option<String>,
    id: Option<String>,
}

impl Parser {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feed a read; returns the frames it completed.
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<Frame> {
        self.buf.extend_from_slice(bytes);
        let mut out = Vec::new();
        let mut start = 0;
        let mut i = 0;
        while i < self.buf.len() {
            let b = self.buf[i];
            if b == b'\n' || b == b'\r' {
                if b == b'\r' && i + 1 == self.buf.len() {
                    break; // maybe the first half of CRLF: wait for more
                }
                let line = String::from_utf8_lossy(&self.buf[start..i]).into_owned();
                self.line(&line, &mut out);
                i += if b == b'\r' && self.buf.get(i + 1) == Some(&b'\n') { 2 } else { 1 };
                start = i;
            } else {
                i += 1;
            }
        }
        self.buf.drain(..start);
        out
    }

    /// The stream ended: a last frame without its blank line still counts (as in the web client).
    pub fn finish(&mut self) -> Option<Frame> {
        if !self.buf.is_empty() {
            let rest = String::from_utf8_lossy(&std::mem::take(&mut self.buf)).into_owned();
            let rest = rest.trim_end_matches('\r').to_string();
            let mut sink = Vec::new();
            self.line(&rest, &mut sink);
            if let Some(f) = sink.pop() {
                return Some(f);
            }
        }
        self.dispatch()
    }

    fn line(&mut self, line: &str, out: &mut Vec<Frame>) {
        if line.is_empty() {
            if let Some(f) = self.dispatch() {
                out.push(f);
            }
            return;
        }
        if line.starts_with(':') {
            return;
        }
        let (field, value) = match line.split_once(':') {
            Some((f, v)) => (f, v.strip_prefix(' ').unwrap_or(v)),
            None => (line, ""),
        };
        match field {
            "data" => self.data.push(value.to_string()),
            "event" => self.event = Some(value.to_string()),
            "id" => self.id = Some(value.to_string()),
            _ => {}
        }
    }

    fn dispatch(&mut self) -> Option<Frame> {
        let event = self.event.take();
        let id = self.id.take();
        if self.data.is_empty() {
            return None;
        }
        let data = std::mem::take(&mut self.data).join("\n");
        Some(Frame { event, data, id })
    }
}

/// Frames from a body as they arrive. Ends when the body ends or a read fails.
pub struct Reader<R: Read> {
    inner: R,
    parser: Parser,
    pending: std::collections::VecDeque<Frame>,
    ended: bool,
}

impl<R: Read> Reader<R> {
    pub fn new(inner: R) -> Self {
        Reader { inner, parser: Parser::new(), pending: Default::default(), ended: false }
    }

    pub fn next_frame(&mut self) -> io::Result<Option<Frame>> {
        let mut buf = [0u8; 16 * 1024];
        loop {
            if let Some(f) = self.pending.pop_front() {
                return Ok(Some(f));
            }
            if self.ended {
                return Ok(None);
            }
            let n = self.inner.read(&mut buf)?;
            if n == 0 {
                self.ended = true;
                if let Some(f) = self.parser.finish() {
                    self.pending.push_back(f);
                }
                continue;
            }
            self.pending.extend(self.parser.feed(&buf[..n]));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn line_endings_comments_and_multi_line_data() {
        let mut p = Parser::new();
        let f = p.feed(b": ping\n\ndata: {\"a\":1}\r\n\r\ndata: x\rdata: y\r\r");
        // The final CR is held back (could be half of CRLF) until more bytes or the end arrive.
        assert_eq!(f.iter().map(|f| f.data.as_str()).collect::<Vec<_>>(), vec!["{\"a\":1}"]);
        let f = p.feed(b"\n");
        assert_eq!(f[0].data, "x\ny");
    }

    #[test]
    fn split_crlf_and_split_utf8() {
        let mut p = Parser::new();
        let all = "data: 流式第 1 段\r\n\r\n".as_bytes().to_vec();
        let mut got = Vec::new();
        for b in all.chunks(1) {
            got.extend(p.feed(b));
        }
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].data, "流式第 1 段");
    }

    #[test]
    fn fields_and_trailing_frame() {
        let mut p = Parser::new();
        assert!(p.feed(b"event: e\nid: 7\ndata:no-space\nretry: 5\n").is_empty());
        let f = p.finish().unwrap();
        assert_eq!(f, Frame { event: Some("e".into()), data: "no-space".into(), id: Some("7".into()) });
        assert!(p.feed(b"event: only\n\n").is_empty(), "no data, no frame");
    }

    #[test]
    fn reader_yields_frames_in_order() {
        let body = b"data: 1\n\n: hb\n\ndata: 2\n\ndata: 3";
        let mut r = Reader::new(&body[..]);
        let mut out = Vec::new();
        while let Some(f) = r.next_frame().unwrap() {
            out.push(f.data);
        }
        assert_eq!(out, vec!["1", "2", "3"]);
    }
}
