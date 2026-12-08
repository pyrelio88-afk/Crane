/**
 * 一键导入本机已有的模型配置：Claude Code（~/.claude/settings.json）、Codex（~/.codex/config.toml + auth.json）、
 * CC Switch（~/.cc-switch/cc-switch.db，旧版 config.json）。
 *
 *  - 只读对方的文件，从不写回、不改名、不加锁（SQLite 以只读方式打开）。
 *  - 预览（GET）只返回地址、模型和 Key 末 4 位；完整 Key 只在导入（POST）时在内存里读出，直接交给 Crane 的 vault。
 *  - Key 不进审计、不进日志、不进响应；读出时就登记到脱敏表，万一出现在错误文本里也会被换掉。
 *  - 不迁移账号登录态（Claude 订阅、ChatGPT 登录、OAuth），这类条目在预览里标明原因，不可勾选。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { keyFingerprint } from "./accounts.ts";
import { registerSecret } from "./security/redact.ts";
import type { ProviderVault } from "./vault.ts";
import type { Crane } from "./engine.ts";

type LocalConfigSource = "claude-code" | "codex" | "cc-switch";
type Protocol = "anthropic" | "openai" | "openai-responses";

/** What the preview shows: never the key itself. */
interface LocalConfigCandidate {
  id: string;
  source: LocalConfigSource;
  file: string;
  name: string;
  baseUrl: string;
  protocol: Protocol;
  model?: string;
  keyHint?: string;
  importable: boolean;
  duplicate?: boolean;
  note?: string;
}
interface Found extends LocalConfigCandidate { key?: string }

const ANTHROPIC_BASE = "https://api.anthropic.com";
const OPENAI_BASE = "https://api.openai.com/v1";
const MAX_FILE = 2_000_000;

function readText(path: string): string | undefined {
  try {
    const text = readFileSync(path, "utf8");
    return text.length > MAX_FILE ? undefined : text;
  } catch { return undefined; }
}
function readJson(path: string): any {
  const text = readText(path);
  if (text === undefined) return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
/** A usable key: CC Switch writes PROXY_MANAGED while its local router holds the real one. */
const usableKey = (v: unknown) => { const k = str(v); return k && k !== "PROXY_MANAGED" && k.length >= 8 && !/\s/.test(k) ? k : undefined; };

/**
 * The few TOML shapes Codex's config uses: top-level `key = "value"` and `[table.name]` sections with string, number
 * or boolean values. Arrays, inline tables and multi-line strings are skipped (nothing imported lives in them).
 */
export function parseCodexToml(text: string): { top: Record<string, string>; tables: Record<string, Record<string, string>> } {
  const top: Record<string, string> = {};
  const tables: Record<string, Record<string, string>> = {};
  let current = top;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const section = /^\[([^[\]]+)\]$/.exec(line);
    if (section) {
      const name = section[1].trim().split(".").map((part) => part.trim().replace(/^"(.*)"$/, "$1")).join(".");
      current = tables[name] ??= {};
      continue;
    }
    const kv = /^([A-Za-z0-9_.-]+|"[^"]+")\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    const key = kv[1].replace(/^"(.*)"$/, "$1");
    const value = kv[2].trim();
    const quoted = /^"((?:[^"\\]|\\.)*)"/.exec(value) ?? /^'([^']*)'/.exec(value);
    if (quoted) current[key] = quoted[0].startsWith('"') ? quoted[1].replace(/\\(["\\])/g, "$1") : quoted[1];
    else if (/^(true|false|-?\d[\d_.]*)\b/.test(value)) current[key] = value.split(/\s+#/)[0].trim();
  }
  return { top, tables };
}

function idOf(source: LocalConfigSource, ...parts: Array<string | undefined>) {
  return `${source}:${createHash("sha256").update(parts.map((p) => p ?? "").join("\n")).digest("hex").slice(0, 12)}`;
}

function finish(found: Omit<Found, "id" | "importable" | "keyHint">, why?: string): Found {
  if (found.key) registerSecret(found.key, "import");
  const note = found.note ?? (found.key ? undefined : why);
  return {
    ...found, id: idOf(found.source, found.file, found.name, found.baseUrl, found.key ? keyFingerprint(found.key) : ""),
    importable: Boolean(found.key), ...(found.key ? { keyHint: found.key.slice(-4) } : {}), ...(note ? { note } : {}),
  };
}

/** Claude Code-style settings: `{ env: { ANTHROPIC_* }, model }`. */
function fromClaudeSettings(source: LocalConfigSource, file: string, name: string, settings: any): Found | undefined {
  const env = settings?.env && typeof settings.env === "object" ? settings.env : {};
  const key = usableKey(env.ANTHROPIC_AUTH_TOKEN) ?? usableKey(env.ANTHROPIC_API_KEY);
  const baseUrl = str(env.ANTHROPIC_BASE_URL) ?? ANTHROPIC_BASE;
  const model = str(env.ANTHROPIC_MODEL) ?? str(settings?.model);
  if (!key && !str(env.ANTHROPIC_BASE_URL) && !settings?.apiKeyHelper) return undefined; // 纯订阅登录且没有任何连接配置：不列出
  return finish({ source, file, name, baseUrl, protocol: "anthropic", ...(model ? { model } : {}), ...(key ? { key } : {}),
    ...(settings?.apiKeyHelper && !key ? { note: "Key 由 apiKeyHelper 脚本临时生成，Crane 不执行外部脚本，无法导入" } : {}) },
  "没有找到 API Key（可能用的是订阅登录；Crane 不迁移登录态）");
}

/** Codex-style config.toml text (+ the OPENAI_API_KEY an auth.json may hold for the built-in openai provider). */
function fromCodexToml(source: LocalConfigSource, file: string, name: string, text: string, authKey?: string): Found | undefined {
  const { top, tables } = parseCodexToml(text);
  const providerId = top.model_provider ?? "openai";
  const table = tables[`model_providers.${providerId}`];
  const model = top.model;
  if (!table) {
    if (providerId !== "openai") return undefined;
    return finish({ source, file, name, baseUrl: OPENAI_BASE, protocol: "openai-responses", ...(model ? { model } : {}), ...(authKey ? { key: authKey } : {}) },
      "没有找到 API Key（可能用的是 ChatGPT 登录；Crane 不迁移登录态）");
  }
  const baseUrl = str(table.base_url);
  if (!baseUrl) return undefined;
  const key = usableKey(table.experimental_bearer_token) ?? (providerId === "openai" ? authKey : undefined);
  const protocol: Protocol = table.wire_api === "chat" ? "openai" : "openai-responses";
  return finish({ source, file, name: str(table.name) && table.name !== "custom" ? `${name} · ${table.name}` : name, baseUrl, protocol,
    ...(model ? { model } : {}), ...(key ? { key } : {}),
    ...(!key && table.env_key ? { note: `Key 放在环境变量 ${table.env_key} 里，Crane 不读取其他程序的环境变量；请在算力舱手动添加` } : {}),
    ...(!key && table.experimental_bearer_token === "PROXY_MANAGED" ? { note: "这一项由 CC Switch 的本地路由托管，真实 Key 在 CC Switch 里，请从 CC Switch 一项导入" } : {}) },
  "没有找到 API Key");
}

function claudeCode(userHome: string): Found[] {
  const file = join(userHome, ".claude", "settings.json");
  const settings = readJson(file);
  const one = settings && fromClaudeSettings("claude-code", "~/.claude/settings.json", "Claude Code 导入", settings);
  return one ? [one] : [];
}

function codex(userHome: string): Found[] {
  const text = readText(join(userHome, ".codex", "config.toml"));
  const auth = readJson(join(userHome, ".codex", "auth.json"));
  if (text === undefined && !auth) return [];
  const one = fromCodexToml("codex", "~/.codex/config.toml", "Codex 导入", text ?? "", usableKey(auth?.OPENAI_API_KEY));
  return one ? [one] : [];
}

interface CcRow { id: string; app_type: string; name: string; settings_config: string; is_current?: number }

async function ccSwitchRows(dir: string): Promise<{ rows: CcRow[]; file: string } | { error: string; file: string }> {
  const db = join(dir, "cc-switch.db");
  if (existsSync(db)) {
    let sqlite: typeof import("node:sqlite");
    try { sqlite = await import("node:sqlite"); } catch { return { error: "当前 Node 不支持读取 SQLite（需要 Node 22.13 及以上）", file: "~/.cc-switch/cc-switch.db" }; }
    let conn: InstanceType<typeof sqlite.DatabaseSync> | undefined;
    try {
      conn = new sqlite.DatabaseSync(db, { readOnly: true });
      const rows = conn.prepare("SELECT id, app_type, name, settings_config, is_current FROM providers WHERE app_type IN ('claude', 'codex') ORDER BY app_type, sort_index, created_at").all() as unknown as CcRow[];
      return { rows, file: "~/.cc-switch/cc-switch.db" };
    } catch { return { error: "CC Switch 数据库无法读取（可能正被占用或版本不兼容）", file: "~/.cc-switch/cc-switch.db" }; }
    finally { try { conn?.close(); } catch { /* 只读连接 */ } }
  }
  // 旧版（v3.x 之前）：config.json，{ claude: { providers: { id: { name, settingsConfig } } }, codex: { … } }
  const legacy = readJson(join(dir, "config.json"));
  if (!legacy || typeof legacy !== "object") return { rows: [], file: "~/.cc-switch" };
  const rows: CcRow[] = [];
  for (const app of ["claude", "codex"] as const) {
    const providers = legacy[app]?.providers ?? (app === "claude" ? legacy.providers : undefined);
    if (!providers || typeof providers !== "object") continue;
    for (const [id, p] of Object.entries<any>(providers))
      rows.push({ id, app_type: app, name: str(p?.name) ?? id, settings_config: JSON.stringify(p?.settingsConfig ?? {}) });
  }
  return { rows, file: "~/.cc-switch/config.json" };
}

async function ccSwitch(userHome: string): Promise<{ found: Found[]; problem?: string }> {
  const dir = join(userHome, ".cc-switch");
  if (!existsSync(dir)) return { found: [] };
  const read = await ccSwitchRows(dir);
  if ("error" in read) return { found: [], problem: read.error };
  const found: Found[] = [];
  for (const row of read.rows) {
    let settings: any;
    try { settings = JSON.parse(row.settings_config); } catch { continue; }
    const name = `CC Switch · ${row.name}`.slice(0, 60);
    const one = row.app_type === "claude"
      ? fromClaudeSettings("cc-switch", read.file, name, settings)
      : fromCodexToml("cc-switch", read.file, name, typeof settings?.config === "string" ? settings.config : "", usableKey(settings?.auth?.OPENAI_API_KEY));
    if (one) found.push(one);
  }
  return { found };
}

async function discoverAll(userHome: string, vault: Pick<ProviderVault, "list">) {
  const cc = await ccSwitch(userHome);
  const found = [...claudeCode(userHome), ...codex(userHome), ...cc.found];
  const existing = vault.list();
  for (const f of found) {
    if (!f.key) continue;
    const fp = keyFingerprint(f.key);
    const base = f.baseUrl.replace(/\/+$/, "").toLowerCase();
    if (existing.some((p) => p.baseUrl.replace(/\/+$/, "").toLowerCase() === base && p.keys.some((k) => k.fp === fp))) f.duplicate = true;
  }
  return { found, problems: cc.problem ? [{ source: "cc-switch" as const, message: cc.problem }] : [] };
}

const publicView = ({ key: _key, ...rest }: Found): LocalConfigCandidate => rest;

/** GET preview: what can be imported, with only the last 4 characters of each key. */
export async function previewLocalConfigs(userHome: string | undefined, vault: Pick<ProviderVault, "list">) {
  const { found, problems } = await discoverAll(userHome ?? homedir(), vault);
  return { candidates: found.map(publicView), problems };
}

/** POST import: re-reads the files (the preview held no keys) and adds the chosen entries to the vault. */
async function importLocalConfigs(userHome: string | undefined, ids: unknown, changePool: <T>(edit: (vault: ProviderVault) => T) => T, vault: Pick<ProviderVault, "list">) {
  if (!Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== "string")) throw Object.assign(new Error("ids must be a non-empty array of strings"), { status: 400 });
  const { found } = await discoverAll(userHome ?? homedir(), vault);
  const imported: Array<{ id: string; providerId: string; name: string }> = [];
  const skipped: Array<{ id: string; reason: string }> = [];
  for (const id of new Set(ids as string[])) {
    const f = found.find((c) => c.id === id);
    if (!f) { skipped.push({ id, reason: "配置已变化或不存在，请重新预览" }); continue; }
    if (!f.key || !f.importable) { skipped.push({ id, reason: f.note ?? "没有可导入的 Key" }); continue; }
    if (f.duplicate) { skipped.push({ id, reason: "算力舱里已有相同地址和 Key" }); continue; }
    try {
      const p = changePool((v) => v.add({ name: f.name, baseUrl: f.baseUrl, protocol: f.protocol, key: f.key, keyName: f.source,
        ...(f.model ? { defaultModel: f.model, models: [f.model] } : {}), tags: [`import:${f.source}`] }));
      imported.push({ id, providerId: p.id, name: p.name });
    } catch (e) {
      skipped.push({ id, reason: (e as Error).message.slice(0, 120) });
    }
  }
  return { imported, skipped };
}

type RouteOwner = Pick<Crane, "userHome" | "vault" | "changePool" | "audit">;

/** GET / POST /api/import/local-configs — the route body, so server.ts only routes. The audit records counts only. */
export async function localConfigRoute(crane: RouteOwner, method: string, body: () => Promise<any>, by: string) {
  if (method === "GET") return previewLocalConfigs(crane.userHome, crane.vault);
  const result = await importLocalConfigs(crane.userHome, (await body())?.ids, (edit) => crane.changePool(edit), crane.vault);
  crane.audit.append("pool_local_configs_imported", { imported: result.imported.length, skipped: result.skipped.length, sources: [...new Set(result.imported.map((r) => r.id.split(":")[0]))], by });
  return result;
}
