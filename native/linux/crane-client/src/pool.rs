//! The account-pool purpose rule (`src/pool-purpose.ts`): a channel or CLI account is for Code or for Bot,
//! picked when it is created (no default: the form cannot be sent until one is picked), locked afterwards.
//! Core enforces it (400 `purpose_required`, 409 `purpose_locked`, 403 `purpose_mismatch`); the client checks the
//! same rule first so a form never sends something Core will refuse, and shows Core's own text when it does.

use serde_json::{Map, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Purpose {
    Code,
    Bot,
}

impl Purpose {
    pub fn as_str(self) -> &'static str {
        match self {
            Purpose::Code => "code",
            Purpose::Bot => "bot",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Purpose::Code => "给 Code 用",
            Purpose::Bot => "给 Bot 用",
        }
    }

    /// The side a stored entry runs under: unset (written before purposes existed) counts as Code.
    pub fn of(entry: &Value) -> Purpose {
        if entry.get("purpose").and_then(Value::as_str) == Some("bot") { Purpose::Bot } else { Purpose::Code }
    }
}

/// Core's text for a locked purpose (shown as-is).
pub const LOCKED_MESSAGE: &str = "用途创建后不能修改；要换到另一边，请删除后重新添加";
pub const REQUIRED_MESSAGE: &str = "请选择用途：给 Code 用，或给 Bot 用；选定后不能修改";
const PURPOSE_FIELDS: [&str; 3] = ["purpose", "purposeSince", "purposeNote"];

/// `POST /api/pool` body for a new channel. `purpose` is an Option on purpose: None means the user has not
/// picked yet, and the form must not be sent.
pub fn create_channel_body(name: &str, base_url: &str, key: Option<&str>, default_model: Option<&str>, purpose: Option<Purpose>) -> Result<Value, &'static str> {
    let purpose = purpose.ok_or(REQUIRED_MESSAGE)?;
    let mut m = Map::new();
    m.insert("name".into(), name.trim().into());
    m.insert("purpose".into(), purpose.as_str().into());
    if !base_url.trim().is_empty() {
        m.insert("baseUrl".into(), base_url.trim().into());
    }
    if let Some(k) = key.map(str::trim).filter(|k| !k.is_empty()) {
        m.insert("key".into(), k.into());
    }
    if let Some(d) = default_model.map(str::trim).filter(|d| !d.is_empty()) {
        m.insert("defaultModel".into(), d.into());
        m.insert("models".into(), Value::Array(vec![d.into()]));
    }
    Ok(Value::Object(m))
}

/// A `PATCH /api/pool/:id` body must not name any purpose field (Core answers 409 `purpose_locked`).
pub fn check_patch(body: &Value) -> Result<(), &'static str> {
    match body.as_object() {
        Some(o) if PURPOSE_FIELDS.iter().any(|k| o.contains_key(*k)) => Err(LOCKED_MESSAGE),
        _ => Ok(()),
    }
}

/// A note for entries the start-up migration stamped (`purposeNote`).
pub fn migration_note(entry: &Value) -> Option<&'static str> {
    match entry.get("purposeNote").and_then(Value::as_str)? {
        "migrated" => Some("用途由升级自动补为 Code"),
        "migrated-conflict" => Some("升级时发现两边都在用，已归 Code；Bot 需要请重新添加"),
        "migrated-bot-profile" => Some("用途由升级按 Bot 配置补为 Bot"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn create_needs_a_pick_and_patch_never_names_purpose() {
        assert_eq!(create_channel_body("a", "", None, None, None), Err(REQUIRED_MESSAGE));
        let b = create_channel_body(" 渠道 ", "http://127.0.0.1:1/v1", Some("sk-placeholder"), Some("m"), Some(Purpose::Bot)).unwrap();
        assert_eq!(b["purpose"], "bot");
        assert_eq!(b["name"], "渠道");
        assert_eq!(b["models"], json!(["m"]));
        assert_eq!(check_patch(&json!({"name":"x"})), Ok(()));
        for k in PURPOSE_FIELDS {
            assert_eq!(check_patch(&json!({ k: "code" })), Err(LOCKED_MESSAGE));
        }
        assert_eq!(Purpose::of(&json!({})), Purpose::Code);
        assert_eq!(Purpose::of(&json!({"purpose":"bot"})), Purpose::Bot);
        assert!(migration_note(&json!({"purposeNote":"migrated"})).is_some());
    }
}
