//! Session import for one Bot / pool account. Rust port of parseSessionCookies in
//! desktop/electron/bot-views.mjs: a `Cookie:` header, a Cookie-Editor / EditThisCookie JSON array,
//! or a Playwright storageState. Only cookies of the platform's own registrable site are kept.

use cookie::{Cookie, SameSite};
use serde_json::Value;

pub struct Parsed {
    pub cookies: Vec<Cookie<'static>>,
    pub skipped: usize,
}

fn site_of(host: &str) -> String {
    let labels: Vec<&str> = host.split('.').filter(|s| !s.is_empty()).collect();
    let last = labels.last().copied().unwrap_or("");
    if labels.len() <= 2 || (!last.is_empty() && last.bytes().all(|b| b.is_ascii_digit())) {
        return labels.join(".");
    }
    let second = labels[labels.len() - 2];
    let two_part = matches!(second, "co" | "com" | "net" | "org" | "gov" | "edu" | "ac") && last.len() == 2;
    let take = if two_part { 3 } else { 2 };
    labels[labels.len() - take..].join(".")
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 256
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+.^_`|~-".contains(&b))
}

pub fn parse_session_cookies(raw: &str, platform_url: &str) -> Result<Parsed, String> {
    let text = raw.trim();
    if text.is_empty() {
        return Err("没有可导入的内容".into());
    }
    if text.len() > 256 * 1024 {
        return Err("内容过大".into());
    }
    let platform = url::Url::parse(platform_url).map_err(|_| "平台地址无效".to_string())?;
    if platform.scheme() != "https" && platform.scheme() != "http" {
        return Err("平台地址无效".into());
    }
    let host = platform.host_str().unwrap_or("").to_ascii_lowercase();
    let site = site_of(&host);
    let entries: Vec<Value> = if text.starts_with('[') || text.starts_with('{') {
        let data: Value = serde_json::from_str(text).map_err(|_| "JSON 格式不对".to_string())?;
        match data {
            Value::Array(items) => items,
            Value::Object(ref o) => match o.get("cookies") {
                Some(Value::Array(items)) => items.clone(),
                _ => return Err("JSON 里没有 Cookie 列表".into()),
            },
            _ => return Err("JSON 里没有 Cookie 列表".into()),
        }
    } else {
        let body = if text.len() >= 7 && text[..7].eq_ignore_ascii_case("cookie:") { text[7..].trim_start() } else { text };
        body.split(';')
            .map(str::trim)
            .filter(|p| !p.is_empty())
            .map(|pair| match pair.find('=') {
                Some(eq) if eq > 0 => serde_json::json!({ "name": pair[..eq].trim(), "value": pair[eq + 1..].trim() }),
                _ => serde_json::json!({ "name": "", "value": "" }),
            })
            .collect()
    };
    if entries.len() > 400 {
        return Err("Cookie 数量过多".into());
    }
    let mut cookies = Vec::new();
    let mut skipped = 0;
    for entry in entries {
        let s = |k: &str| entry.get(k).and_then(Value::as_str).map(str::to_string);
        let name = s("name").unwrap_or_default();
        let value = s("value").unwrap_or_default();
        if !valid_name(&name) || value.len() > 8192 || value.chars().any(|c| (c as u32) < 0x20 || c == '\u{7f}' || c == ';') {
            skipped += 1;
            continue;
        }
        let explicit_domain = s("domain").filter(|d| !d.trim().is_empty());
        let domain = explicit_domain.as_deref().map(|d| d.trim().to_ascii_lowercase().trim_start_matches('.').to_string()).unwrap_or_else(|| host.clone());
        if !(domain == site || domain.ends_with(&format!(".{site}"))) {
            skipped += 1;
            continue;
        }
        let host_only = entry.get("hostOnly").and_then(Value::as_bool) == Some(true) || name.starts_with("__Host-") || explicit_domain.is_none();
        let path = s("path").filter(|p| p.starts_with('/')).unwrap_or_else(|| "/".into());
        let secure = if name.starts_with("__Host-") || name.starts_with("__Secure-") {
            true
        } else {
            match entry.get("secure").and_then(Value::as_bool) {
                Some(v) => v,
                None => platform.scheme() == "https",
            }
        };
        let mut c = Cookie::build((name, value)).path(path).secure(secure).http_only(entry.get("httpOnly").and_then(Value::as_bool) == Some(true));
        // A host-only cookie keeps the platform host; Tauri needs a domain to address the jar.
        c = c.domain(if host_only { domain.clone() } else { format!(".{domain}") });
        let expires = entry.get("expirationDate").or_else(|| entry.get("expires")).and_then(Value::as_f64);
        if let Some(t) = expires.filter(|t| t.is_finite() && *t > 0.0) {
            if let Ok(at) = time::OffsetDateTime::from_unix_timestamp(t as i64) {
                c = c.expires(at);
            }
        }
        let same_site = entry.get("sameSite").and_then(Value::as_str).unwrap_or("").to_ascii_lowercase();
        c = match same_site.as_str() {
            "no_restriction" | "none" => c.same_site(SameSite::None),
            "lax" => c.same_site(SameSite::Lax),
            "strict" => c.same_site(SameSite::Strict),
            _ => c,
        };
        cookies.push(c.build());
    }
    Ok(Parsed { cookies, skipped })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn header_keeps_only_platform_site() {
        let p = parse_session_cookies("Cookie: a=1; b=2; bad name=3", "https://www.example.com/app").unwrap();
        assert_eq!(p.cookies.len(), 2);
        assert_eq!(p.skipped, 1);
        assert!(p.cookies.iter().all(|c| c.secure() == Some(true)));
    }

    #[test]
    fn json_drops_other_sites() {
        let raw = r#"[{"name":"s","value":"1","domain":".example.co.uk"},{"name":"t","value":"2","domain":"evil.test"}]"#;
        let p = parse_session_cookies(raw, "https://a.example.co.uk/").unwrap();
        assert_eq!(p.cookies.len(), 1);
        assert_eq!(p.skipped, 1);
    }
}
