import { createHash } from "node:crypto";

const fp = (s) => createHash("sha256").update(s).digest("hex").slice(0, 8);
const mark = (rule, secret) => `«secret:${rule}:${fp(secret)}»`;
const already = (s) => s.startsWith("«secret:");
const placeholder = (v) => /^(\$|«|<|\*{3}|x{4,}$|\.\.\.|your[-_]|changeme$|null$|undefined$|true$|false$|none$)/i.test(v) || /^\d+$/.test(v);

/** Order matters: must stay synchronized with src/security/redact.ts RULES. */
const RULES = [
  { id: "private-key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g },
  { id: "anthropic", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { id: "openai-style", re: /\bsk-(?:proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{20,}/g },
  { id: "stripe", re: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}/g },
  { id: "github", re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g },
  { id: "gitlab", re: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { id: "aws-key-id", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: "slack", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { id: "google-api", re: /\bAIza[0-9A-Za-z_-]{35}/g },
  { id: "huggingface", re: /\bhf_[A-Za-z0-9]{30,}/g },
  { id: "npm", re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { id: "jwt", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { id: "authorization", re: /(\b(?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:(?:Bearer|Basic|Token|Bot|Digest)\s+)?)([^\s"',;}]{8,})/gi, group: 2 },
  { id: "api-key-header", re: /(\b(?:x-[a-z-]*)?api[-_]?key["']?\s*[:=]\s*["']?)([^\s"',;}]{8,})/gi, group: 2 },
  { id: "env-assignment", re: /(\b[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE)[A-Z0-9_]*\s*=\s*["']?)([^\s"'#]{6,})/g, group: 2 },
  { id: "json-secret", re: /(["']?\b[\w.-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|password|passwd)["']?\s*[:=]\s*["'])([^"'\s]{6,})(?=["'])/gi, group: 2 },
];

/** Redact one string. Pure; safe on already-redacted text. */
export function redactText(s) {
  if (!s) return s;
  let out = s;
  for (const r of RULES) {
    out = out.replace(r.re, (...m) => {
      const whole = m[0];
      if (r.group === undefined) return already(whole) ? whole : mark(r.id, whole);
      const prefix = m[1];
      const secret = m[r.group];
      if (!secret || already(secret) || placeholder(secret)) return whole;
      return prefix + mark(r.id, secret) + whole.slice(prefix.length + secret.length);
    });
  }
  return out;
}

export function looksSecret(s) {
  return redactText(s) !== s;
}

const IDENTITY_EMAIL_RE = /[^\s"'<>(),;:@]+@[^\s"'<>(),;:@]+\.[A-Za-z]{2,}/g;
const NETWORK_URL_RE = /\b(?:https?|socks[45]h?):\/\/[^\s"'<>(),;]+/gi;

/** Keep in sync with the Core diagnostic sanitizer in src/security/redact.ts. */
export function redactLogText(text) {
  return redactText(text).replace(NETWORK_URL_RE, (value) => {
    const url = URL.parse(value);
    if (!url) return value.replace(/\/\/[^/\s@]*@/, "//").split(/[?#]/, 1)[0];
    if (!(url.username || url.password || url.search || url.hash)) return value;
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.href;
  }).replace(IDENTITY_EMAIL_RE, "<account>");
}
