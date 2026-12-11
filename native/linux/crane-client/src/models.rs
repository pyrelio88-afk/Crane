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

/// One field of one event: a value of the wrong type reads as `None` instead of failing the whole page, so one
/// odd event (e.g. a `user` event whose `snapshot` is the workspace overview string, where a `delta`'s is `true`)
/// never stops a session from opening.
fn lenient<'de, D, T>(d: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::de::DeserializeOwned,
{
    let v = Value::deserialize(d)?;
    Ok(serde_json::from_value(v).ok())
}

/// One session update (`src/session.ts`). Persisted ones carry `id`, `ts`, `turn`; `delta` / `thought` /
/// `status` are live-only and carry none. Unknown types decode fine; the timeline ignores them.
#[derive(Debug, Clone, PartialEq, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct SessionEvent {
    #[serde(deserialize_with = "lenient")]
    pub id: Option<u64>,
    #[serde(deserialize_with = "lenient")]
    pub ts: Option<f64>,
    #[serde(deserialize_with = "lenient")]
    pub turn: Option<u64>,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(deserialize_with = "lenient")]
    pub text: Option<String>,
    #[serde(deserialize_with = "lenient")]
    pub reasoning: Option<String>,
    /// `true` on a live `delta` that repeats the whole partial answer. (A `user` event uses the same key for the
    /// workspace overview string; that is not a flag and reads as `None`.)
    #[serde(deserialize_with = "lenient")]
    pub snapshot: Option<bool>,
    #[serde(deserialize_with = "lenient")]
    pub status: Option<String>,
    #[serde(deserialize_with = "lenient")]
    pub model: Option<String>,
    #[serde(deserialize_with = "lenient")]
    pub account_label: Option<String>,
    #[serde(deserialize_with = "lenient")]
    pub provider_label: Option<String>,
    #[serde(deserialize_with = "lenient")]
    pub tool_calls: Option<Vec<ToolCall>>,
    #[serde(deserialize_with = "lenient")]
    pub call: Option<ToolCall>,
    #[serde(deserialize_with = "lenient")]
    pub call_id: Option<String>,
    #[serde(deserialize_with = "lenient")]
    pub name: Option<String>,
    #[serde(deserialize_with = "lenient")]
    pub output: Option<String>,
    #[serde(deserialize_with = "lenient")]
    pub ok: Option<bool>,
    #[serde(deserialize_with = "lenient")]
    pub request_id: Option<String>,
    #[serde(deserialize_with = "lenient")]
    pub reason: Option<String>,
    #[serde(deserialize_with = "lenient")]
    pub allow: Option<bool>,
    #[serde(deserialize_with = "lenient")]
    pub running: Option<bool>,
    #[serde(deserialize_with = "lenient")]
    pub message: Option<String>,
    #[serde(deserialize_with = "lenient")]
    pub summary: Option<String>,
    #[serde(rename = "kind")]
    #[serde(deserialize_with = "lenient")]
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
    #[test]
    fn a_field_of_the_wrong_type_does_not_fail_the_page() {
        let page: super::EventPage = serde_json::from_value(serde_json::json!({
            "events": [
                {"id": 1, "type": "user", "text": "hi", "snapshot": "[工作区速览]\n分支 x"},
                {"id": 2, "type": "assistant", "text": "ok", "ok": "yes", "turn": "7"},
                {"type": "delta", "text": "o", "snapshot": true}
            ],
            "running": false, "hasMore": false
        })).unwrap();
        assert_eq!(page.events.len(), 3);
        assert_eq!(page.events[0].snapshot, None);
        assert_eq!(page.events[0].text.as_deref(), Some("hi"));
        assert_eq!(page.events[1].ok, None);
        assert_eq!(page.events[1].turn, None);
        assert_eq!(page.events[2].snapshot, Some(true));
    }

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
