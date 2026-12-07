/**
 * 写盘前的密钥脱敏（G0-a）。
 *
 * 两层替换，结果形如 «secret:<规则>:<sha256 前 8 位>»（同一个密钥总是得到同一个指纹，便于排查又不泄露）：
 *  1. 已知值：所有角色已解析的 API key、号池（keys.json）读出/写入的每个值（RB1 / BC-22）、网关令牌、
 *     MCP env/headers 展开后的值、钥匙串取出的值 —— 精确匹配；
 *  2. 规则：已知厂商前缀（sk-、sk-ant-、ghp_、github_pat_、AKIA、xox*-、xapp-、AIza、hf_、glpat-、npm_、sk_live_、Crane 自己的 crd_/crg_…）、
 *     PEM 私钥块、JWT、Authorization / x-api-key 头、.env 式 KEY=VALUE、JSON 里的 "api_key": "…"。
 *
 * 作用于：会话事件日志、溢出文件（.out/）、用量日志的错误信息、计划文件、MEMORY.md、审计日志。
 * 不作用于：流式 delta（只在内存里广播，不落盘；落盘的是整段 assistant 文本，已脱敏）。
 * 诚实说明：规则是启发式的——没有前缀的随机密钥（比如自建服务的 32 位 hex）只有"已知值"层能抓到。
 */
import { createHash } from "node:crypto";

const known = new Map<string, string>(); // value → label

/** Register secret values that must never be written anywhere (min length 8; shorter values are too collision-prone). */
export function registerSecret(value: string | undefined | null, label = "known"): void {
  if (typeof value !== "string") return;
  const v = value.trim();
  if (v.length < 8 || v === "not-needed") return;
  if (!known.has(v)) known.set(v, label);
}

/** Tests only. */
export function clearKnownSecrets(): void { known.clear(); }
export function knownSecretCount(): number { return known.size; }
/** Every registered secret value (all roles' keys, MCP env/headers …): child processes must never receive any of them. */
export function knownSecretValues(): string[] { return [...known.keys()]; }

const fp = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 8);
const mark = (rule: string, secret: string) => `«secret:${rule}:${fp(secret)}»`;
const already = (s: string) => s.startsWith("«secret:");
const placeholder = (v: string) => /^(\$|«|<|\*{3}|x{4,}$|\.\.\.|your[-_]|changeme$|null$|undefined$|true$|false$|none$)/i.test(v) || /^\d+$/.test(v);

interface Rule { id: string; re: RegExp; group?: number }

/** Order matters: the most specific rules run first. */
const RULES: Rule[] = [
  { id: "private-key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g },
  { id: "anthropic", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { id: "openai-style", re: /\bsk-(?:proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{20,}/g },
  { id: "stripe", re: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}/g },
  { id: "github", re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g },
  { id: "gitlab", re: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { id: "aws-key-id", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: "slack", re: /\bx(?:ox[abposr]|app)-[A-Za-z0-9-]{10,}/g },
  { id: "google-api", re: /\bAIza[0-9A-Za-z_-]{35}/g },
  { id: "huggingface", re: /\bhf_[A-Za-z0-9]{30,}/g },
  { id: "npm", re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  // Crane's own long-lived tokens: device `crd_…`, gateway `crg_…` (RB1 / BC-28).
  { id: "crane-token", re: /\bcr[dg]_[A-Za-z0-9_-]{30,}/g },
  { id: "jwt", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  // Authorization: Bearer xxx / "authorization":"token xxx" / -H 'Authorization: Basic xxx'
  { id: "authorization", re: /(\b(?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:(?:Bearer|Basic|Token|Bot|Digest)\s+)?)([^\s"',;}]{8,})/gi, group: 2 },
  // x-api-key: xxx / api-key = xxx / "x-goog-api-key": "xxx"
  { id: "api-key-header", re: /(\b(?:x-[a-z-]*)?api[-_]?key["']?\s*[:=]\s*["']?)([^\s"',;}]{8,})/gi, group: 2 },
  // .env style: DEEPSEEK_API_KEY=xxx, export GITHUB_TOKEN="xxx"
  { id: "env-assignment", re: /(\b[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE)[A-Z0-9_]*\s*=\s*["']?)([^\s"'#]{6,})/g, group: 2 },
  // JSON / YAML style: "client_secret": "xxx", password: 'xxx'
  { id: "json-secret", re: /(["']?\b[\w.-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|password|passwd)["']?\s*[:=]\s*["'])([^"'\s]{6,})(?=["'])/gi, group: 2 },
];

/** Redact one string. Pure; safe on already-redacted text. */
export function redactText(s: string): string {
  if (!s) return s;
  let out = s;
  if (known.size) {
    // Longest first so a key that contains another key is replaced whole.
    for (const [v, label] of [...known.entries()].sort((a, b) => b[0].length - a[0].length))
      if (out.includes(v)) out = out.split(v).join(mark(label, v));
  }
  for (const r of RULES) {
    out = out.replace(r.re, (...m: any[]) => {
      const whole: string = m[0];
      if (r.group === undefined) return already(whole) ? whole : mark(r.id, whole);
      const prefix: string = m[1];
      const secret: string = m[r.group];
      if (!secret || already(secret) || placeholder(secret)) return whole;
      return prefix + mark(r.id, secret) + whole.slice(prefix.length + secret.length);
    });
  }
  return out;
}

/** Keys whose values are identifiers or opaque blobs Crane needs intact. */
const SKIP_KEYS = new Set(["id", "ts", "turn", "type", "hash", "prevHash", "prev", "checkpointId", "requestId", "callId", "reasoningSignature", "keyFp", "safety", "to"]);

/** Deep-redact every string inside a JSON-able value (returns a copy; the input is not modified). */
export function redactDeep<T>(v: T): T {
  const walk = (x: any, key?: string): any => {
    if (typeof x === "string") return key && SKIP_KEYS.has(key) ? x : redactText(x);
    if (Array.isArray(x)) return x.map((y) => walk(y));
    if (x && typeof x === "object") {
      const o: any = {};
      for (const [k, y] of Object.entries(x)) o[k] = walk(y, k);
      return o;
    }
    return x;
  };
  return walk(v);
}

/** Does this text still contain something that looks like a secret? (tests, audits) */
export function looksSecret(s: string): boolean {
  return redactText(s) !== s;
}

const IDENTITY_EMAIL_RE = /[^\s"'<>(),;:@]+@[^\s"'<>(),;:@]+\.[A-Za-z]{2,}/g;
const NETWORK_URL_RE = /\b(?:https?|socks[45]h?):\/\/[^\s"'<>(),;]+/gi;

/** Diagnostics keep the network destination, but omit credentials, OAuth query data and email identities. */
export function redactLogText(text: string): string {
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

/** e***@g***.com · Team — enough to tell accounts apart, not enough to reveal them. */
export function maskIdentity(value: string): string {
  const raw = String(value ?? "");
  const cut = raw.indexOf(" · ");
  const id = cut >= 0 ? raw.slice(0, cut) : raw, suffix = cut >= 0 ? raw.slice(cut) : "";
  const at = id.lastIndexOf("@");
  if (at > 0) {
    const domain = id.slice(at + 1), dot = domain.lastIndexOf(".");
    const host = dot > 0 ? domain.slice(0, dot) : domain, tld = dot > 0 ? domain.slice(dot) : "";
    return `${id[0]}***@${host ? host[0] : ""}***${tld}${suffix}`;
  }
  return id ? `${id[0]}***${suffix}` : "未知";
}

/** Redact anything email-shaped (error logs may list account names). */
export const redactIdentities = (text: string) => String(text ?? "").replace(IDENTITY_EMAIL_RE, (m) => maskIdentity(m));

/** Strip credentials, query strings and fragments from a URL before placing it in error messages. */
export function sanitizeUrlForError(rawUrl: string): string {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) return "[invalid-url]";
  try {
    const u = new URL(trimmed);
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    const redacted = redactText(trimmed).replace(/\/\/[^/\s@]+@/g, "//***@");
    return redacted.split(/[?#]/)[0] || "[invalid-url]";
  }
}

/**
 * RB1 / BC-22：号池凭证库（keys.json）里的每个值——上游 Key、插件凭据、代理 URL——都登记为已知值。
 * 上游 401 常回显 Key（"Incorrect API key provided: …"），无厂商前缀的 Key（智谱 `<hex>.<…>`、中转的 32 位 hex、短 `sk-`）
 * 规则层抓不到，只有已知值层能在网关错误体、usage/*.jsonl、会话日志里把它换掉。读出与写入时都登记，凭证变更立即生效。
 */
export function registerPoolSecrets(values: Record<string, unknown>): void {
  for (const v of Object.values(values)) if (typeof v === "string") registerSecret(v, "pool");
}

const CREDENTIAL_FIELD = /token|secret|key|pass|cookie|session|credential|auth|bearer|sid/i;

/**
 * RB1 评审 S-5 / RB1-G2①：插件账号凭证库（secrets/plugin-accounts.json）里的凭据登记为已知值。
 * 每个值是 `{payload, label, fp, updatedAt}` 的 JSON：只登记 payload 里字段名像凭据的（token/secret/key/cookie/session…）
 * 字符串，及其下层的全部字符串；label/fp/时间戳不是秘密，不登记（避免把账号名、日期也换掉）。不是 JSON 的值整段登记。
 */
export function registerPluginSecrets(values: Record<string, unknown>): void {
  const walk = (v: unknown, secret: boolean): void => {
    if (typeof v === "string") { if (secret) registerSecret(v, "plugin"); return; }
    if (Array.isArray(v)) { for (const x of v) walk(x, secret); return; }
    if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, secret || CREDENTIAL_FIELD.test(k));
  };
  for (const raw of Object.values(values)) {
    if (typeof raw !== "string") continue;
    let parsed: any;
    try { parsed = JSON.parse(raw); } catch { registerSecret(raw, "plugin"); continue; }
    if (parsed && typeof parsed === "object" && "payload" in parsed) walk(parsed.payload, false);
    else walk(parsed, typeof parsed === "string");
  }
}
