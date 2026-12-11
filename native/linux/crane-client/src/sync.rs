//! Reading a session's logged events page by page — the contract of `syncSessionTimeline` in
//! `ui/src/lib/api.ts` and CraneKit's `TimelineSync`: `GET …/events?stream=0&since=<id>&limit=<1..200>[&epoch=]`
//! → `{events, running, epoch, hasMore}`; a 409 `cursor_reset` (Core restarted, log replaced) restarts from 0
//! once and tells the caller to replace what it has.

use crate::http::{escape, ApiError};
use crate::models::{EventPage, SessionEvent};

/// Where a session's timeline was read up to.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Cursor {
    pub id: u64,
    pub epoch: Option<String>,
}

/// Core accepts 1..=200; the web client asks for 150. The native client takes the maximum to make fewer
/// round trips when opening a long session (the contract is the same).
pub const PAGE_SIZE: u32 = 200;

pub fn page_path(session_path: &str, cursor: &Cursor, limit: u32) -> String {
    let mut q = format!("stream=0&since={}&limit={limit}", cursor.id);
    if let Some(e) = &cursor.epoch {
        q.push_str(&format!("&epoch={}", escape(e)));
    }
    format!("{session_path}/events?{q}")
}

#[derive(Debug, PartialEq)]
pub enum SyncError {
    Api(ApiError),
    InvalidPage,
    InvalidOrder,
    NoProgress,
}

impl std::fmt::Display for SyncError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SyncError::Api(e) => write!(f, "{e}"),
            SyncError::InvalidPage => f.write_str("会话事件页无效"),
            SyncError::InvalidOrder => f.write_str("会话事件顺序无效"),
            SyncError::NoProgress => f.write_str("会话事件页没有前进"),
        }
    }
}

/// Checks one page against the cursor it was asked with; returns the advanced cursor.
pub fn validate(page: &EventPage, from: &Cursor) -> Result<Cursor, SyncError> {
    if let Some(want) = &from.epoch {
        if page.epoch.as_ref() != Some(want) {
            return Err(SyncError::InvalidPage);
        }
    }
    let mut id = from.id;
    for e in &page.events {
        match e.id {
            Some(eid) if eid > id => id = eid,
            _ => return Err(SyncError::InvalidOrder),
        }
    }
    if page.has_more == Some(true) && id == from.id {
        return Err(SyncError::NoProgress);
    }
    Ok(Cursor { id, epoch: page.epoch.clone() })
}

/// Runs pages in order. `apply(events, cursor, replace)` sees every page; `replace` is true on the first page
/// after a `cursor_reset` restart. Returns the final cursor and whether a turn is running.
pub fn run(
    session_path: &str,
    start: Cursor,
    limit: u32,
    mut fetch: impl FnMut(&str) -> Result<EventPage, ApiError>,
    mut apply: impl FnMut(&[SessionEvent], &Cursor, bool),
) -> Result<(Cursor, bool), SyncError> {
    let mut next = start;
    let mut replace = false;
    let mut restarted = false;
    loop {
        let page = match fetch(&page_path(session_path, &next, limit)) {
            Ok(p) => p,
            Err(e) if !restarted && (e.status == 409 || e.status == 400) && e.is("cursor_reset") => {
                next = Cursor::default();
                replace = true;
                restarted = true;
                continue;
            }
            Err(e) => return Err(SyncError::Api(e)),
        };
        next = validate(&page, &next)?;
        apply(&page.events, &next, replace);
        replace = false;
        if page.has_more != Some(true) {
            return Ok((next, page.running));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn page(ids: &[u64], more: bool, epoch: &str) -> EventPage {
        EventPage { events: ids.iter().map(|&i| SessionEvent::new(Some(i), "user", Some("x"))).collect(), running: false, epoch: Some(epoch.into()), has_more: Some(more) }
    }

    #[test]
    fn pages_until_done_and_restarts_once_on_cursor_reset() {
        let mut calls = Vec::new();
        let mut seen = Vec::new();
        let start = Cursor { id: 99, epoch: Some("old".into()) };
        let out = run("/s", start, 2, |p| {
            calls.push(p.to_string());
            match calls.len() {
                1 => Err(ApiError::from_answer(409, json!({"error":"cursor_reset","lastEventId":3}))),
                2 => Ok(page(&[1, 2], true, "e2")),
                _ => Ok(page(&[3], false, "e2")),
            }
        }, |ev, c, replace| seen.push((ev.len(), c.id, replace)))
        .unwrap();
        assert_eq!(calls[0], "/s/events?stream=0&since=99&limit=2&epoch=old");
        assert_eq!(calls[1], "/s/events?stream=0&since=0&limit=2");
        assert_eq!(calls[2], "/s/events?stream=0&since=2&limit=2&epoch=e2");
        assert_eq!(seen, vec![(2, 2, true), (1, 3, false)]);
        assert_eq!(out.0, Cursor { id: 3, epoch: Some("e2".into()) });
    }

    #[test]
    fn second_reset_is_an_error_and_bad_pages_are_rejected() {
        let r = run("/s", Cursor::default(), 2, |_| Err(ApiError::from_answer(409, json!({"error":"cursor_reset"}))), |_, _, _| {});
        assert!(matches!(r, Err(SyncError::Api(e)) if e.status == 409));
        assert_eq!(validate(&page(&[2, 1], false, "e"), &Cursor::default()), Err(SyncError::InvalidOrder));
        assert_eq!(validate(&page(&[], true, "e"), &Cursor::default()), Err(SyncError::NoProgress));
        assert_eq!(validate(&page(&[1], false, "b"), &Cursor { id: 0, epoch: Some("a".into()) }), Err(SyncError::InvalidPage));
    }
}
