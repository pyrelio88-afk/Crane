//! Session events → conversation rows. Same rules as CraneKit's `Timeline.swift` (Apple client) and the web
//! client's stream reducer: the streaming answer is always the last row and is replaced when its `assistant`
//! event lands; tool calls pair with results by call id; approvals pair with decisions; logged events are
//! de-duplicated by id so a reconnect replay never doubles a row. Pure and synchronous.

use crate::models::{SessionEvent, ToolCall};
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    User,
    Assistant,
    Tool,
    Approval,
    Error,
    Notice,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Item {
    /// `e<eventId>` for a logged event, `t<callId>` for a tool call, `live` for the streaming answer.
    pub id: String,
    pub kind: Kind,
    pub text: String,
    /// Reasoning, a tool's output preview, an approval's reason.
    pub detail: Option<String>,
    pub streaming: bool,
    pub ok: Option<bool>,
    pub event_id: Option<u64>,
    pub meta: Option<String>,
}

impl Item {
    fn new(id: String, kind: Kind, text: String) -> Self {
        Item { id, kind, text, detail: None, streaming: false, ok: None, event_id: None, meta: None }
    }
}

/// Which rows one apply touched. A list view re-binds from [`Change::first`] to the end: streaming touches
/// only the last row, a new turn a couple of rows at the tail.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Change {
    pub inserted: Vec<usize>,
    pub updated: Vec<usize>,
    pub removed: Vec<usize>,
}

impl Change {
    pub fn is_empty(&self) -> bool {
        self.inserted.is_empty() && self.updated.is_empty() && self.removed.is_empty()
    }

    pub fn first(&self) -> Option<usize> {
        self.inserted.iter().chain(&self.updated).chain(&self.removed).copied().min()
    }

    pub fn merge(&mut self, o: Change) {
        self.inserted.extend(o.inserted);
        self.updated.extend(o.updated);
        self.removed.extend(o.removed);
    }
}

#[derive(Debug, Clone, Default)]
pub struct Timeline {
    pub items: Vec<Item>,
    pub running: bool,
    pub last_event_id: u64,
    live_text: String,
    live_reasoning: String,
    tool_rows: HashMap<String, usize>,
    approval_rows: HashMap<String, usize>,
}

const LIVE: &str = "live";

impl Timeline {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.items.len()
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    pub fn apply_all(&mut self, events: &[SessionEvent]) -> Change {
        let mut c = Change::default();
        for e in events {
            c.merge(self.apply(e));
        }
        c
    }

    pub fn apply(&mut self, e: &SessionEvent) -> Change {
        let mut c = Change::default();
        if let Some(id) = e.id {
            if id <= self.last_event_id {
                return c; // replayed after a reconnect
            }
            self.last_event_id = id;
        }
        let text = e.text.clone().unwrap_or_default();
        match e.kind.as_str() {
            "user" => {
                self.finish_live(&mut c);
                self.running = true;
                let mut it = Item::new(self.row_id(e, "u"), Kind::User, text);
                it.event_id = e.id;
                self.append(it, &mut c);
            }
            "delta" => {
                self.running = true;
                if e.snapshot == Some(true) {
                    self.live_text = text;
                } else {
                    self.live_text.push_str(&text);
                }
                self.upsert_live(&mut c);
            }
            "thought" => {
                self.running = true;
                self.live_reasoning.push_str(&text);
                self.upsert_live(&mut c);
            }
            "assistant" => {
                let reasoning = e.reasoning.clone().filter(|r| !r.is_empty()).or_else(|| (!self.live_reasoning.is_empty()).then(|| self.live_reasoning.clone()));
                let meta: Vec<&str> = [e.model.as_deref(), e.account_label.as_deref()].into_iter().flatten().filter(|s| !s.is_empty()).collect();
                let mut fin = Item::new(self.row_id(e, "a"), Kind::Assistant, text.clone());
                fin.detail = reasoning;
                fin.event_id = e.id;
                fin.meta = (!meta.is_empty()).then(|| meta.join(" · "));
                if let Some(live) = self.live_index() {
                    if text.is_empty() {
                        self.items.remove(live);
                        c.removed.push(live);
                    } else {
                        self.items[live] = fin;
                        c.updated.push(live);
                    }
                } else if !text.is_empty() {
                    self.append(fin, &mut c);
                }
                self.live_text.clear();
                self.live_reasoning.clear();
                for call in e.tool_calls.iter().flatten() {
                    self.append_tool(call, &mut c);
                }
            }
            "tool_call" => {
                if let Some(call) = &e.call {
                    self.append_tool(call, &mut c);
                }
            }
            "tool_result" => {
                let key = e.call_id.clone().unwrap_or_default();
                let preview = preview(e.output.as_deref().unwrap_or(""), 600);
                match self.tool_rows.get(&key).copied().filter(|&i| i < self.items.len()) {
                    Some(i) => {
                        self.items[i].ok = e.ok;
                        self.items[i].detail = Some(preview);
                        c.updated.push(i);
                    }
                    None => {
                        let id = if key.is_empty() { format!("t{}", e.id.unwrap_or(0)) } else { format!("t{key}") };
                        let mut it = Item::new(id, Kind::Tool, e.name.clone().unwrap_or_else(|| "工具".into()));
                        it.detail = Some(preview);
                        it.ok = e.ok;
                        it.event_id = e.id;
                        self.append(it, &mut c);
                    }
                }
            }
            "approval" => {
                let what = e.call.as_ref().map(|c| c.name.clone()).unwrap_or_else(|| "操作".into());
                let mut it = Item::new(self.row_id(e, "p"), Kind::Approval, format!("等待审批：{what}"));
                it.detail = e.reason.clone();
                it.event_id = e.id;
                let at = self.append(it, &mut c);
                if let Some(rid) = &e.request_id {
                    self.approval_rows.insert(rid.clone(), at);
                }
            }
            "approval_decision" => {
                if let Some(i) = e.request_id.as_ref().and_then(|r| self.approval_rows.get(r)).copied().filter(|&i| i < self.items.len()) {
                    let rest = self.items[i].text.replace("等待审批：", "").replace("已允许：", "").replace("已拒绝：", "");
                    self.items[i].text = format!("{}{rest}", if e.allow == Some(true) { "已允许：" } else { "已拒绝：" });
                    self.items[i].ok = e.allow;
                    c.updated.push(i);
                }
            }
            "error" => {
                self.finish_live(&mut c);
                let mut it = Item::new(self.row_id(e, "x"), Kind::Error, if text.is_empty() { "出错了".into() } else { text });
                it.event_id = e.id;
                self.append(it, &mut c);
            }
            "attempt_failed" => {
                let why = e.message.clone().or_else(|| e.sub_kind.clone()).unwrap_or_default();
                let mut it = Item::new(self.row_id(e, "f"), Kind::Notice, format!("换号重试：{why}"));
                it.event_id = e.id;
                self.append(it, &mut c);
            }
            "compaction" => {
                let mut it = Item::new(self.row_id(e, "c"), Kind::Notice, "较早的对话已压缩为摘要".into());
                it.event_id = e.id;
                self.append(it, &mut c);
            }
            "done" => {
                self.finish_live(&mut c);
                self.running = false;
                if let Some(status) = e.status.as_deref().filter(|s| *s != "done") {
                    let mut it = Item::new(self.row_id(e, "d"), Kind::Notice, status_text(status));
                    it.event_id = e.id;
                    self.append(it, &mut c);
                }
            }
            "session_state" => {
                if let Some(r) = e.running {
                    self.running = r;
                }
            }
            _ => {}
        }
        c
    }

    /// The stream ended without a `done` (connection dropped): keep what streamed, stop the spinner.
    pub fn mark_stopped(&mut self) -> Change {
        let mut c = Change::default();
        self.finish_live(&mut c);
        self.running = false;
        c
    }

    fn live_index(&self) -> Option<usize> {
        let last = self.items.len().checked_sub(1)?;
        (self.items[last].id == LIVE).then_some(last)
    }

    fn row_id(&self, e: &SessionEvent, prefix: &str) -> String {
        match e.id {
            Some(id) => format!("e{id}"),
            None => format!("{prefix}{}", self.items.len()),
        }
    }

    /// Appends before the live answer (which always stays last); returns the new row's index.
    fn append(&mut self, item: Item, c: &mut Change) -> usize {
        if let Some(live) = self.live_index() {
            self.items.insert(live, item);
            c.inserted.push(live);
            c.updated.push(live + 1);
            return live;
        }
        self.items.push(item);
        c.inserted.push(self.items.len() - 1);
        self.items.len() - 1
    }

    fn append_tool(&mut self, call: &ToolCall, c: &mut Change) {
        let key = call.id.clone().unwrap_or_else(|| self.items.len().to_string());
        if self.tool_rows.contains_key(&key) {
            return;
        }
        let mut it = Item::new(format!("t{key}"), Kind::Tool, call.name.clone());
        it.meta = args_summary(call);
        let at = self.append(it, c);
        self.tool_rows.insert(key, at);
    }

    fn upsert_live(&mut self, c: &mut Change) {
        let mut row = Item::new(LIVE.into(), Kind::Assistant, self.live_text.clone());
        row.detail = (!self.live_reasoning.is_empty()).then(|| self.live_reasoning.clone());
        row.streaming = true;
        match self.live_index() {
            Some(i) => {
                self.items[i] = row;
                c.updated.push(i);
            }
            None => {
                self.items.push(row);
                c.inserted.push(self.items.len() - 1);
            }
        }
    }

    /// A turn ended (or a new one began) before the model's final `assistant` arrived.
    fn finish_live(&mut self, c: &mut Change) {
        if let Some(i) = self.live_index() {
            if !self.live_text.is_empty() {
                self.items[i].id = format!("l{}-{i}", self.last_event_id);
                self.items[i].streaming = false;
                c.updated.push(i);
            } else {
                self.items.remove(i);
                c.removed.push(i);
            }
        }
        self.live_text.clear();
        self.live_reasoning.clear();
    }
}

pub fn status_text(status: &str) -> String {
    match status {
        "cancelled" => "已停止".into(),
        "interrupted" => "已中断".into(),
        "error" => "本轮出错".into(),
        "budget" => "已达到预算上限".into(),
        "limit" => "已达到步数上限".into(),
        other => other.into(),
    }
}

pub fn preview(s: &str, limit: usize) -> String {
    if s.chars().count() <= limit {
        return s.to_string();
    }
    let mut out: String = s.chars().take(limit).collect();
    out.push('…');
    out
}

fn args_summary(call: &ToolCall) -> Option<String> {
    let o = call.args.as_object()?;
    ["command", "path", "file_path", "url", "query", "pattern", "name"]
        .iter()
        .find_map(|k| o.get(*k).and_then(|v| v.as_str()).filter(|v| !v.is_empty()).map(|v| preview(v, 160)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ev(v: serde_json::Value) -> SessionEvent {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn streaming_stays_last_and_is_replaced() {
        let mut t = Timeline::new();
        t.apply(&ev(json!({"type":"user","id":1,"text":"hi"})));
        let c = t.apply(&ev(json!({"type":"delta","text":"流"})));
        assert_eq!(c.inserted, vec![1]);
        let c = t.apply(&ev(json!({"type":"delta","text":"式"})));
        assert_eq!((c.updated.clone(), c.first()), (vec![1], Some(1)), "a delta re-binds only the last row");
        assert_eq!(t.items[1].text, "流式");
        assert!(t.items[1].streaming);
        // A tool call while streaming goes before the live row.
        t.apply(&ev(json!({"type":"tool_call","id":2,"call":{"id":"c1","name":"bash","args":{"command":"ls -la"}}})));
        assert_eq!(t.items[1].kind, Kind::Tool);
        assert_eq!(t.items[1].meta.as_deref(), Some("ls -la"));
        assert_eq!(t.items[2].id, "live");
        t.apply(&ev(json!({"type":"tool_result","id":3,"callId":"c1","output":"ok","ok":true})));
        assert_eq!(t.items[1].ok, Some(true));
        t.apply(&ev(json!({"type":"assistant","id":4,"text":"流式完成","model":"m","accountLabel":"Key 1"})));
        assert_eq!(t.items[2].id, "e4");
        assert_eq!(t.items[2].meta.as_deref(), Some("m · Key 1"));
        assert!(!t.items[2].streaming);
        t.apply(&ev(json!({"type":"done","id":5,"status":"done"})));
        assert!(!t.running);
        assert_eq!(t.len(), 3);
    }

    #[test]
    fn snapshot_replay_dedupe_and_snapshots() {
        let mut t = Timeline::new();
        t.apply(&ev(json!({"type":"user","id":1,"text":"a"})));
        assert!(t.apply(&ev(json!({"type":"user","id":1,"text":"a"}))).is_empty(), "replayed id ignored");
        t.apply(&ev(json!({"type":"delta","text":"xx"})));
        t.apply(&ev(json!({"type":"delta","text":"yy","snapshot":true})));
        assert_eq!(t.items[1].text, "yy");
        t.apply(&ev(json!({"type":"done","id":2,"status":"cancelled"})));
        assert_eq!(t.items[1].id, "l2-1", "kept what streamed");
        assert_eq!(t.items[2].text, "已停止");
        t.apply(&ev(json!({"type":"assistant","id":3,"text":""})));
        assert_eq!(t.len(), 3, "empty final answer adds nothing");
    }

    #[test]
    fn approvals_pair_with_decisions_and_unknown_types_are_ignored() {
        let mut t = Timeline::new();
        t.apply(&ev(json!({"type":"approval","id":1,"requestId":"r1","call":{"name":"write"},"reason":"touches files"})));
        t.apply(&ev(json!({"type":"approval_decision","id":2,"requestId":"r1","allow":false})));
        assert_eq!(t.items[0].text, "已拒绝：write");
        assert!(t.apply(&ev(json!({"type":"brand_new_type","id":3}))).is_empty());
        assert_eq!(t.last_event_id, 3);
    }

    /// The perf-gate session size: 12 500 events. Prints a metric line for CI.
    #[test]
    fn reduces_12500_events() {
        let mut events = Vec::new();
        let mut id = 0u64;
        let mut push = |v: serde_json::Value| {
            id += 1;
            let mut v = v;
            v["id"] = json!(id);
            events.push(ev(v));
        };
        for turn in 0..2500 {
            push(json!({"type":"user","text":format!("第 {turn} 条")}));
            push(json!({"type":"account","model":"m"}));
            push(json!({"type":"routing"}));
            push(json!({"type":"assistant","text":"回复 ".repeat(20),"model":"m"}));
            push(json!({"type":"done","status":"done"}));
        }
        assert_eq!(events.len(), 12_500);
        let t0 = std::time::Instant::now();
        let mut t = Timeline::new();
        t.apply_all(&events);
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        println!("CRANE-METRIC timeline_reduce_12500_ms={ms:.1}");
        assert_eq!(t.len(), 5000);
    }
}
