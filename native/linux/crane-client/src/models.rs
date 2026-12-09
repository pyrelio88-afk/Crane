//! Core's JSON shapes the native client reads. Every field the client does not need is ignored and every
//! optional field defaults, so a newer Core with more fields (or new event types) never breaks decoding.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// A tool call as Core logs it (`src/types.ts` ToolCall). Arguments stay raw JSON.
#[derive(Debug, Clone, PartialEq, Deserialize, Default)]
#[serde(default)]
pub struct ToolCall {
    pub id: Option<String>,
    pub name: String,
    pub args: Value,
    pub reason: Option<String>,
}

/// One session update (`src/session.ts`). Persisted ones carry `id`, `ts`, `turn`; `delta` / `thought` /
/// `status` are live-only and carry none. Unknown types decode fine; the timeline ignores them.
#[derive(Debug, Clone, PartialEq, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct SessionEvent {
    pub id: Option<u64>,
    pub ts: Option<f64>,
    pub turn: Option<u64>,
    #[serde(rename = "type")]
    pub kind: String,
    pub text: Option<String>,
    pub reasoning: Option<String>,
    pub snapshot: Option<bool>,
    pub status: Option<String>,
    pub model: Option<String>,
    pub account_label: Option<String>,
    pub provider_label: Option<String>,
    pub tool_calls: Option<Vec<ToolCall>>,
    pub call: Option<ToolCall>,
    pub call_id: Option<String>,
    pub name: Option<String>,
    pub output: Option<String>,
    pub ok: Option<bool>,
    pub request_id: Option<String>,
    pub reason: Option<String>,
    pub allow: Option<bool>,
    pub running: Option<bool>,
    pub message: Option<String>,
    pub summary: Option<String>,
    #[serde(rename = "kind")]
    pub sub_kind: Option<String>,
}

impl SessionEvent {
    pub fn new(id: Option<u64>, kind: &str, text: Option<&str>) -> Self {
        SessionEvent { id, kind: kind.into(), text: text.map(str::to_string), ..Default::default() }
    }
}

/// `GET …/events?stream=0&since=&limit=` page.
#[derive(Debug, Clone, PartialEq, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct EventPage {
    pub events: Vec<SessionEvent>,
    pub running: bool,
    pub epoch: Option<String>,
    pub has_more: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Default)]
#[serde(default)]
pub struct ThreadLast {
    pub from: Option<String>,
    pub text: Option<String>,
}

/// One row of `GET /api/threads`: a direct chat with a role (`dm`) or a group room (`room`).
#[derive(Debug, Clone, PartialEq, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct ThreadRow {
    pub kind: String,
    pub key: String,
    pub id: String,
    pub role: Option<String>,
    pub title: Option<String>,
    pub updated: f64,
    pub running: Option<bool>,
    pub turn_status: Option<String>,
    pub answered: Option<bool>,
    pub pending_approvals: Option<u32>,
    pub members: Option<Vec<String>>,
    pub pinned: Option<bool>,
    pub settled: Option<bool>,
    pub auto: Option<bool>,
    pub section: Option<String>,
    pub last: Option<ThreadLast>,
}

impl ThreadRow {
    pub fn is_room(&self) -> bool {
        self.kind == "room"
    }

    pub fn display_title(&self) -> String {
        match self.title.as_deref().map(str::trim) {
            Some(t) if !t.is_empty() => t.to_string(),
            _ => if self.is_room() { "未命名群聊".into() } else { "新会话".into() },
        }
    }

    /// `/api/roles/:rid/sessions/:sid` for a dm; None for a room.
    pub fn session_path(&self) -> Option<String> {
        if self.is_room() {
            return None;
        }
        let role = self.role.as_deref()?;
        Some(format!("/api/roles/{}/sessions/{}", crate::http::escape(role), crate::http::escape(&self.id)))
    }

    /// Sidebar group, same order as the web sidebar: pinned, then running / waiting, then the rest; settled last.
    pub fn group(&self) -> u8 {
        if self.pinned == Some(true) {
            0
        } else if self.settled == Some(true) {
            3
        } else if self.running == Some(true) || self.pending_approvals.unwrap_or(0) > 0 {
            1
        } else {
            2
        }
    }
}

/// `GET /api/roles` entry (what the native shell uses).
#[derive(Debug, Clone, PartialEq, Deserialize, Default)]
#[serde(default)]
pub struct RoleSummary {
    pub id: String,
    pub name: Option<String>,
    pub description: Option<String>,
    pub runtime: Option<String>,
}

/// `GET /api/settings`.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct SettingsValues {
    pub theme: String,
    pub language: String,
    pub font: String,
    pub font_size: f64,
    pub server_name: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Default)]
#[serde(default)]
pub struct Settings {
    pub revision: u64,
    pub values: SettingsValues,
}

/// `GET /api/connection`.
#[derive(Debug, Clone, PartialEq, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct ConnectionInfo {
    pub server_name: Option<String>,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub lan: Option<bool>,
    pub tls: Option<bool>,
    pub tls_fingerprint256: Option<String>,
    pub addresses: Option<Vec<String>>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_core_shapes_and_ignores_new_fields() {
        let e: SessionEvent = serde_json::from_str(r#"{"type":"assistant","id":6,"ts":1,"turn":1,"text":"hi","accountLabel":"Key 1","toolCalls":[{"id":"c1","name":"bash","args":{"command":"ls"}}],"brandNew":{"x":1}}"#).unwrap();
        assert_eq!(e.kind, "assistant");
        assert_eq!(e.account_label.as_deref(), Some("Key 1"));
        assert_eq!(e.tool_calls.unwrap()[0].args["command"], "ls");
        let a: SessionEvent = serde_json::from_str(r#"{"type":"attempt_failed","id":9,"kind":"rate_limit"}"#).unwrap();
        assert_eq!(a.sub_kind.as_deref(), Some("rate_limit"));
        let u: SessionEvent = serde_json::from_str(r#"{"type":"some_future_event","id":10}"#).unwrap();
        assert_eq!(u.kind, "some_future_event");
        let t: ThreadRow = serde_json::from_str(r#"{"kind":"dm","key":"dm:coder:1","id":"1","role":"coder","title":"  ","updated":5,"pendingApprovals":2}"#).unwrap();
        assert_eq!(t.display_title(), "新会话");
        assert_eq!(t.group(), 1);
        assert_eq!(t.session_path().unwrap(), "/api/roles/coder/sessions/1");
    }
}
