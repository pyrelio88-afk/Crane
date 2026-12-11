//! Log redaction for the native Linux client. Same rules as desktop/tauri/src-tauri/src/redact.rs, which mirrors
//! src/security/redact.ts (redactLogText): secrets become «secret:<rule>:<fp>», URLs lose credentials/query/hash, e-mail addresses become <account>.

use regex::{Captures, Regex};
use sha2::{Digest, Sha256};
use std::sync::OnceLock;

struct Rule {
    id: &'static str,
    re: Regex,
    /// Capture group holding the secret; None = the whole match is the secret.
    group: Option<usize>,
}

fn rules() -> &'static Vec<Rule> {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        let r = |id, pat: &str, group| Rule { id, re: Regex::new(pat).expect("redact rule"), group };
        vec![
            r("private-key", r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?s:.*?)(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)", None),
            r("anthropic", r"\bsk-ant-[A-Za-z0-9_-]{20,}", None),
            r("openai-style", r"\bsk-(?:proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{20,}", None),
            r("stripe", r"\b(?:sk|rk)_live_[A-Za-z0-9]{16,}", None),
            r("github", r"\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})", None),
            r("gitlab", r"\bglpat-[A-Za-z0-9_-]{20,}", None),
            r("aws-key-id", r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b", None),
            r("slack", r"\bxox[abposr]-[A-Za-z0-9-]{10,}", None),
            r("google-api", r"\bAIza[0-9A-Za-z_-]{35}", None),
            r("huggingface", r"\bhf_[A-Za-z0-9]{30,}", None),
            r("npm", r"\bnpm_[A-Za-z0-9]{36}\b", None),
            r("jwt", r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}", None),
            r("authorization", r#"(?i)(\b(?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:(?:Bearer|Basic|Token|Bot|Digest)\s+)?)([^\s"',;}]{8,})"#, Some(2)),
            r("api-key-header", r#"(?i)(\b(?:x-[a-z-]*)?api[-_]?key["']?\s*[:=]\s*["']?)([^\s"',;}]{8,})"#, Some(2)),
            r("env-assignment", r#"(\b[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE)[A-Z0-9_]*\s*=\s*["']?)([^\s"'#]{6,})"#, Some(2)),
            r("json-secret", r#"(?i)(["']?\b[\w.-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|password|passwd)["']?\s*[:=]\s*["'])([^"'\s]{6,})(["'])"#, Some(2)),
        ]
    })
}

fn fingerprint(s: &str) -> String {
    let digest = Sha256::digest(s.as_bytes());
    digest.iter().take(4).map(|b| format!("{b:02x}")).collect()
}

fn placeholder(v: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(?i)^(\$|«|<|\*{3}|x{4,}$|\.\.\.|your[-_]|changeme$|null$|undefined$|true$|false$|none$)").unwrap());
    re.is_match(v) || (!v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()))
}

pub fn redact_text(s: &str) -> String {
    let mut out = s.to_string();
    for rule in rules() {
        out = rule
            .re
            .replace_all(&out, |c: &Captures| {
                let whole = c.get(0).map(|m| m.as_str()).unwrap_or("");
                match rule.group {
                    None => {
                        if whole.starts_with("«secret:") {
                            whole.to_string()
                        } else {
                            format!("«secret:{}:{}»", rule.id, fingerprint(whole))
                        }
                    }
                    Some(g) => {
                        let secret = c.get(g).map(|m| m.as_str()).unwrap_or("");
                        if secret.is_empty() || secret.starts_with("«secret:") || placeholder(secret) {
                            return whole.to_string();
                        }
                        let prefix = c.get(1).map(|m| m.as_str()).unwrap_or("");
                        let tail = &whole[prefix.len() + secret.len()..];
                        format!("{prefix}«secret:{}:{}»{tail}", rule.id, fingerprint(secret))
                    }
                }
            })
            .into_owned();
    }
    out
}

pub fn redact_log_text(text: &str) -> String {
    static URL_RE: OnceLock<Regex> = OnceLock::new();
    static EMAIL_RE: OnceLock<Regex> = OnceLock::new();
    let url_re = URL_RE.get_or_init(|| Regex::new(r#"(?i)\b(?:https?|socks[45]h?)://[^\s"'<>(),;]+"#).unwrap());
    let email_re = EMAIL_RE.get_or_init(|| Regex::new(r#"[^\s"'<>(),;:@]+@[^\s"'<>(),;:@]+\.[A-Za-z]{2,}"#).unwrap());
    let redacted = redact_text(text);
    let urls = url_re.replace_all(&redacted, |c: &Captures| {
        let value = &c[0];
        match url::Url::parse(value) {
            Ok(mut u) => {
                if u.username().is_empty() && u.password().is_none() && u.query().is_none() && u.fragment().is_none() {
                    return value.to_string();
                }
                let _ = u.set_username("");
                let _ = u.set_password(None);
                u.set_query(None);
                u.set_fragment(None);
                u.to_string()
            }
            Err(_) => value.split(['?', '#']).next().unwrap_or("").to_string(),
        }
    });
    email_re.replace_all(&urls, "<account>").into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_keys_urls_and_accounts() {
        // Synthetic value assembled at run time so no key-shaped literal sits in the source.
        let fake = format!("sk-{}", "a".repeat(24));
        let line = format!("key {fake} via http://u:p@127.0.0.1:9/x?t=1 for a@b.example");
        let out = redact_log_text(&line);
        assert!(!out.contains(&fake));
        assert!(!out.contains("u:p@"));
        assert!(!out.contains("t=1"));
        assert!(out.contains("<account>"));
        assert!(out.contains("«secret:openai-style:"));
    }

    #[test]
    fn keeps_placeholders() {
        assert_eq!(redact_text("API_KEY=changeme"), "API_KEY=changeme");
    }
}
