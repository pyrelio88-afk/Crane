import { validateRouting, isGroupRef, groupIdOf } from "./routing.ts";
import { redactText } from "./security/redact.ts";
import { resolveProfileDir, validateExternalRuntime, agentDef } from "./runtimes/catalog.ts";
import { readdirSync, readFileSync, existsSync, mkdirSync, lstatSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import type { RoleConfig, Risk, Decision } from "./types.ts";
import { applyPreset } from "./providers/presets.ts";
import { validateRules } from "./permissions.ts";
import { ProviderVault } from "./vault.ts";
import { CREDENTIAL_ID_RE, splitPinnedUse } from "./vault-pins.ts";
import { AccountPool } from "./accounts.ts";
import { writeJsonAtomic } from "./fs/atomic.ts";
import { BUILTIN_TOOLS } from "./tools/index.ts";

const DEFAULT_PERMS: Record<Risk, Decision> = { read: "allow", write: "ask", exec: "ask", net: "allow" };
const SAFE_PERMS: Record<Risk, Decision> = { read: "allow", write: "ask", exec: "ask", net: "ask" };
const RISKS = ["read", "write", "exec", "net"];
const DECISIONS = ["allow", "ask", "deny"];
const EDITABLE_FIELDS = ["id", "name", "extends", "avatar", "description", "persona", "runtime", "defaultMode", "model", "fastModel", "tools", "delegates", "permissions", "memory", "greeting", "alternateGreetings", "examples", "authorNote", "tags", "group", "favorite", "lead", "worldbook", "motion", "motionStates"] as const;
/** Per-role motion presets (动效); mirrors web/logic.js MOTION_PRESETS — the review keeps the two lists equal. */
/** States and keyframes a role may override one by one (web/logic.js MOTION_STATES / MOTION_KEYS). */
export const MOTION_STATE_IDS = ["idle", "thinking", "streaming", "tool", "approval", "done", "error"] as const;
export const MOTION_KEY_IDS = ["none", "breathe", "ink", "brush", "feather", "unroll", "reel", "seal-wait", "seal", "settle", "shiver"] as const;
export const MOTION_PRESET_IDS = ["feather", "ink", "brush", "seal", "scroll", "director", "still"] as const;
const WORLDBOOK_FIELDS = ["id", "name", "keys", "content", "enabled", "always"];
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_TEXT = 100_000;
export type EditableRole = Pick<RoleConfig, typeof EDITABLE_FIELDS[number]>;

function fail(message: string, status = 400): never { throw Object.assign(new Error(message), { status }); }
function isObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === "object" && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}
function validId(id: unknown): id is string {
  return typeof id === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id)
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|constructor|prototype)$/i.test(id);
}
function requireId(id: unknown): asserts id is string {
  if (!validId(id)) fail("id must be 1-64 alphanumeric/-/_ characters and not a reserved name");
}

/** Only JSON data crosses the editor boundary: no accessors, prototypes, cycles or toJSON hooks. */
function jsonObject(value: unknown, label = "role"): Record<string, any> {
  if (!isObject(value)) fail(`${label} must be an object`);
  let nodes = 0, bytes = 0;
  const seen = new Set<object>();
  const visit = (v: any, depth: number) => {
    if (++nodes > 50_000 || depth > 20) fail(`${label} is too large or deeply nested`);
    if (v === undefined || v === null || typeof v === "boolean") return;
    if (typeof v === "string") {
      bytes += Buffer.byteLength(v, "utf8");
      if (bytes > MAX_JSON_BYTES) fail(`${label} is too large`);
      return;
    }
    if (typeof v === "number" && Number.isFinite(v)) return;
    if (!isObject(v) && !(Array.isArray(v) && Object.getPrototypeOf(v) === Array.prototype)) fail(`${label} must contain only JSON data`);
    if (seen.has(v)) fail(`${label} must not contain cycles`);
    seen.add(v);
    for (const key of Reflect.ownKeys(v)) {
      if (Array.isArray(v) && key === "length") {
        if (v.length > 50_000) fail(`${label} is too large`);
        continue;
      }
      if (typeof key !== "string" || ["__proto__", "prototype", "constructor"].includes(key)) fail(`${label} contains an unsafe property`);
      const d = Object.getOwnPropertyDescriptor(v, key)!;
      if (!("value" in d) || !d.enumerable) fail(`${label} must contain only JSON data, not accessors`);
      bytes += Buffer.byteLength(key, "utf8");
      visit(d.value, depth + 1);
    }
    seen.delete(v);
  };
  visit(value, 0);
  // Match writeJsonAtomic's formatting so a saved file can always pass the read limit.
  const json = JSON.stringify(value, null, 2);
  if (Buffer.byteLength(json, "utf8") + 1 > MAX_JSON_BYTES) fail(`${label} is too large`);
  return JSON.parse(json);
}

class Checks {
  errors: string[] = [];
  text(value: any, label: string, max: number, required = false) {
    if (value === undefined && !required) return;
    if (typeof value !== "string" || value.length > max || (required && !value.trim()) || value.includes("\0"))
      this.errors.push(`${label} must be ${required ? "a non-empty" : "a"} string of at most ${max} characters`);
  }
  boolean(value: any, label: string, required = false) {
    if ((value !== undefined || required) && typeof value !== "boolean") this.errors.push(`${label} must be a boolean`);
  }
  number(value: any, label: string, min: number, max: number, integer = true) {
    if (value !== undefined && !(typeof value === "number" && Number.isFinite(value) && value >= min && value <= max && (!integer || Number.isInteger(value))))
      this.errors.push(`${label} must be ${integer ? "an integer" : "a number"} in [${min}, ${max}]`);
  }
  choice(value: any, label: string, choices: readonly string[], required = false) {
    if ((value !== undefined || required) && !choices.includes(value)) this.errors.push(`${label} must be ${choices.map((x) => `"${x}"`).join(" or ")}`);
  }
  object(value: any, label: string, keys?: readonly string[]): value is Record<string, any> {
    if (value === undefined) return false;
    if (!isObject(value)) { this.errors.push(`${label} must be an object`); return false; }
    if (keys && Object.keys(value).some((k) => !keys.includes(k))) this.errors.push(`${label} contains unsupported fields`);
    return true;
  }
  strings(value: any, label: string, count = 100, max = 256, nonempty = true) {
    if (value === undefined) return;
    if (!Array.isArray(value) || value.length > count) { this.errors.push(`${label} must be a list of at most ${count} strings`); return; }
    for (const item of value) this.text(item, `${label} item`, max, nonempty);
  }
  map(value: any, label: string, max = 1024, nonempty = true) {
    if (!this.object(value, label)) return;
    if (Object.keys(value).length > 256) this.errors.push(`${label} has too many entries`);
    for (const [key, item] of Object.entries(value)) {
      this.text(key, `${label} key`, 256, true);
      this.text(item, `${label} value`, max, nonempty);
    }
  }
  finish(label: string) { if (this.errors.length) fail(`${label}: ${this.errors.join("; ")}`); }
}

function checkEditable(raw: Record<string, any>, c: Checks, required: boolean) {
  if ((required || raw.id !== undefined) && !validId(raw.id)) c.errors.push("id must be 1-64 alphanumeric/-/_ characters and not a reserved name");
  if (raw.extends !== undefined) {
    if (!validId(raw.extends)) c.errors.push("extends must be 1-64 alphanumeric/-/_ characters and not a reserved name");
    else if (typeof raw.id === "string" && raw.extends.toLowerCase() === raw.id.toLowerCase()) c.errors.push("a role cannot extend itself");
  }
  const hasExtends = raw.extends !== undefined;
  c.text(raw.name, "name", 200, required || raw.name !== undefined);
  c.text(raw.persona, "persona", MAX_TEXT, (required && !hasExtends) || raw.persona !== undefined);
  c.text(raw.avatar, "avatar", 65_536);
  for (const k of ["description", "greeting", "examples", "authorNote"]) c.text(raw[k], k, MAX_TEXT);
  c.strings(raw.alternateGreetings, "alternateGreetings", 50, MAX_TEXT, false);
  c.strings(raw.tags, "tags", 100, 100);
  c.text(raw.group, "group", 200);
  c.boolean(raw.favorite, "favorite");
  c.boolean(raw.lead, "lead");
  if (raw.runtime !== null && typeof raw.runtime === "object") c.errors.push(...validateExternalRuntime(raw.runtime));
  else c.choice(raw.runtime, "runtime", ["chat", "agent"], required && !hasExtends);
  c.choice(raw.defaultMode, "defaultMode", ["plan", "ask", "act"]);
  if (raw.motion !== null) c.choice(raw.motion, "motion", MOTION_PRESET_IDS); // null = back to the built-in default
  if (raw.motionStates !== null && c.object(raw.motionStates, "motionStates", MOTION_STATE_IDS))
    for (const k of MOTION_STATE_IDS) c.choice(raw.motionStates[k], `motionStates.${k}`, MOTION_KEY_IDS);
  for (const k of ["model", "fastModel"]) if (raw[k] !== undefined && raw[k] !== null) c.text(raw[k], k, 256, true);
  c.strings(raw.tools, "tools", 256, 128);
  if (Array.isArray(raw.tools) && raw.tools.some((t: any) => typeof t === "string" && !/^(?:\*|[A-Za-z0-9_][A-Za-z0-9_.:-]*)$/.test(t)))
    c.errors.push("tools must contain tool names or \"*\"");
  c.strings(raw.delegates, "delegates", 64, 64);
  if (Array.isArray(raw.delegates)) {
    if (new Set(raw.delegates.map((id: any) => typeof id === "string" ? id.toLowerCase() : id)).size !== raw.delegates.length)
      c.errors.push("delegates must not contain duplicate role ids");
    if (raw.delegates.some((id: any) => typeof id === "string" && id !== "*" && !validId(id)))
      c.errors.push("delegates must contain valid role ids or \"*\"");
    if (raw.delegates.includes("*") && raw.delegates.length !== 1)
      c.errors.push("delegates \"*\" cannot be combined with individual role ids");
    if (raw.id && raw.delegates.some((id: any) => typeof id === "string" && id.toLowerCase() === raw.id.toLowerCase()))
      c.errors.push("a role cannot delegate to itself");
  }
  if (c.object(raw.permissions, "permissions", RISKS)) for (const k of RISKS) c.choice(raw.permissions[k], `permissions.${k}`, DECISIONS);
  if (c.object(raw.memory, "memory", ["enabled", "maxChars"])) {
    c.boolean(raw.memory.enabled, "memory.enabled");
    c.number(raw.memory.maxChars, "memory.maxChars", 0, 1_000_000);
  }
  if (raw.worldbook !== undefined) {
    if (!Array.isArray(raw.worldbook) || raw.worldbook.length > 200) c.errors.push("worldbook must be a list of at most 200 entries");
    else {
      const ids = new Set<string>();
      for (const entry of raw.worldbook) {
        if (!c.object(entry, "worldbook entry", WORLDBOOK_FIELDS)) continue;
        c.text(entry.id, "worldbook.id", 128, true);
        c.text(entry.name, "worldbook.name", 200, true);
        c.text(entry.content, "worldbook.content", MAX_TEXT, true);
        if (entry.keys === undefined) c.errors.push("worldbook.keys must be a list of strings");
        c.strings(entry.keys, "worldbook.keys", 100, 200);
        c.boolean(entry.enabled, "worldbook.enabled", true);
        c.boolean(entry.always, "worldbook.always");
        if (ids.has(entry.id)) c.errors.push("worldbook ids must be unique");
        ids.add(entry.id);
      }
    }
  }
}

function checkAccount(a: any, c: Checks, resolved = false) {
  if (!c.object(a, "account")) { if (a === undefined) c.errors.push("account must be an object"); return; }
  c.text(a.id, "account.id", 200, true);
  for (const k of ["model", "preset", "apiKeyEnv"]) if (a[k] !== undefined) c.text(a[k], `account.${k}`, 256, true);
  c.text(a.apiKey, "account.apiKey", 16_384);
  if (a.apiKeyAuth !== undefined && !["x-api-key", "bearer", "api-key"].includes(a.apiKeyAuth)) c.errors.push("account.apiKeyAuth must be x-api-key, bearer or api-key");
  c.text(a.baseUrl, "account.baseUrl", 4096);
  if (a.baseUrl !== undefined && (typeof a.baseUrl !== "string" || !/^https?:\/\/[^\s]+$/.test(a.baseUrl))) c.errors.push("account.baseUrl must be http(s)");
  c.map(a.models, "account.models");
  c.map(a.headers, "account.headers", 16_384, false);
  c.number(a.priority, "account.priority", -1_000_000, 1_000_000, false);
  c.number(a.weight, "account.weight", 0, 1_000_000, false);
  c.number(a.contextWindow, "account.contextWindow", 1000, 100_000_000);
  c.boolean(a.keyOptional, "account.keyOptional");
  c.boolean(a.streamUsage, "account.streamUsage");
  if (a.use !== undefined && !resolved) c.text(a.use, "account.use", 128, true);
  else {
    if (!a.model && !(isObject(a.models) && Object.keys(a.models).length)) c.errors.push("account needs id and model (or models)");
    c.choice(a.provider, "account provider", ["openai", "anthropic", "openai-responses"], resolved || !a.preset);
  }
  // iter-1203 P0-1: pin the account to these credentials of the provider (key ids / account ids).
  if (!resolved && a.credentials !== undefined) {
    if (a.use === undefined) c.errors.push("account.credentials needs account.use");
    if (!Array.isArray(a.credentials) || a.credentials.length > 64 || a.credentials.some((x: unknown) => typeof x !== "string" || !CREDENTIAL_ID_RE.test(x)))
      c.errors.push("account.credentials must be a list of at most 64 key or account ids");
  }
  if (!resolved && typeof a.use === "string" && a.use.includes("#") && !CREDENTIAL_ID_RE.test(a.use.slice(a.use.indexOf("#") + 1)))
    c.errors.push("account.use \"provider#credential\" names an invalid credential id");
}

/** Validate every persisted field before resolving accounts or touching a workspace. */
function checkRole(raw: Record<string, any>) {
  const c = new Checks();
  checkEditable(raw, c, true);
  if (!Array.isArray(raw.accounts) || raw.accounts.length > 256) c.errors.push("accounts must be a list of at most 256 accounts (empty means unbound)");
  else {
    const ids = new Set<string>();
    for (const a of raw.accounts) {
      checkAccount(a, c);
      if (isObject(a)) { if (ids.has(a.id)) c.errors.push("duplicate account id"); ids.add(a.id); }
    }
  }
  for (const k of ["workspace", "skillsDir"]) if (raw[k] !== undefined) c.text(raw[k], k, 4096, true);
  c.strings(raw.skills, "skills", 256, 200);
  c.strings(raw.envPassthrough, "envPassthrough", 256, 200);
  c.boolean(raw.projectInstructions, "projectInstructions");
  if (c.object(raw.snapshots, "snapshots", ["enabled"])) c.boolean(raw.snapshots.enabled, "snapshots.enabled");
  if (c.object(raw.context, "context", ["compactAt", "keepRatio", "window", "toolOutputMaxChars", "auto"])) {
    const ctx = raw.context;
    if (ctx.compactAt !== undefined && !(typeof ctx.compactAt === "number" && ctx.compactAt > 0.1 && ctx.compactAt <= 0.95)) c.errors.push("context.compactAt must be a number in (0.1, 0.95]");
    if (ctx.keepRatio !== undefined && !(typeof ctx.keepRatio === "number" && ctx.keepRatio > 0 && ctx.keepRatio < 0.6)) c.errors.push("context.keepRatio must be a number in (0, 0.6)");
    for (const k of ["window", "toolOutputMaxChars"]) c.number(ctx[k], `context.${k}`, 1000, 100_000_000);
    c.boolean(ctx.auto, "context.auto");
  }
  if (c.object(raw.runtimeOptions, "runtimeOptions", ["maxSteps", "temperature", "maxTokens", "timeouts", "retryEmptyOnce", "toolReason"])) {
    const opts = raw.runtimeOptions;
    c.number(opts.maxSteps, "runtimeOptions.maxSteps", 1, 1000);
    c.number(opts.temperature, "runtimeOptions.temperature", 0, 2, false);
    c.number(opts.maxTokens, "runtimeOptions.maxTokens", 1, 10_000_000);
    c.boolean(opts.retryEmptyOnce, "runtimeOptions.retryEmptyOnce");
    c.boolean(opts.toolReason, "runtimeOptions.toolReason");
    if (c.object(opts.timeouts, "runtimeOptions.timeouts", ["firstByteMs", "idleMs", "totalMs"]))
      for (const k of ["firstByteMs", "idleMs", "totalMs"]) c.number(opts.timeouts[k], `runtimeOptions.timeouts.${k}`, 1, 86_400_000);
  }
  if (c.object(raw.subagentRouting, "subagentRouting", ["mode", "poolTags", "agent", "model", "excludeParentAccount", "leaseTimeoutMs", "maxFailoverAttempts", "fallbackToRolePool"])) {
    const sr = raw.subagentRouting;
    c.choice(sr.mode, "subagentRouting.mode", ["role", "idle-first"]);
    c.strings(sr.poolTags, "subagentRouting.poolTags", 32, 64);
    if (sr.agent !== undefined) c.text(sr.agent, "subagentRouting.agent", 64, true);
    if (sr.model !== undefined) c.text(sr.model, "subagentRouting.model", 128, true);
    c.boolean(sr.excludeParentAccount, "subagentRouting.excludeParentAccount");
    c.number(sr.leaseTimeoutMs, "subagentRouting.leaseTimeoutMs", 1000, 86_400_000);
    c.number(sr.maxFailoverAttempts, "subagentRouting.maxFailoverAttempts", 1, 20);
    c.boolean(sr.fallbackToRolePool, "subagentRouting.fallbackToRolePool");
  }
  if (c.object(raw.remoteServer, "remoteServer", ["url", "label", "mode"])) {
    const rs = raw.remoteServer;
    c.text(rs.url, "remoteServer.url", 2048, true);
    if (typeof rs.url === "string") {
      let parsed: URL | null = null;
      try { parsed = new URL(rs.url); } catch {}
      if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname || parsed.username || parsed.password)
        c.errors.push("remoteServer.url must be an http(s) URL without credentials");
    }
    c.text(rs.label, "remoteServer.label", 120);
    c.choice(rs.mode, "remoteServer.mode", ["mirror", "delegate"]);
  }
  if (raw.scriptTools !== undefined) {
    if (!Array.isArray(raw.scriptTools) || raw.scriptTools.length > 32) {
      c.errors.push("scriptTools must be a list of at most 32 items");
    } else {
      const names = new Set<string>();
      for (const st of raw.scriptTools) {
        if (!c.object(st, "scriptTool", ["name", "description", "command", "risk"])) continue;
        if (typeof st.name !== "string" || !/^[a-z][a-z0-9_]{1,63}$/.test(st.name)) {
          c.errors.push("scriptTool.name must match /^[a-z][a-z0-9_]{1,63}$/");
        } else {
          if (Object.hasOwn(BUILTIN_TOOLS, st.name)) c.errors.push(`scriptTool.name "${st.name}" collides with built-in tool`);
          if (names.has(st.name)) c.errors.push(`duplicate scriptTool name "${st.name}"`);
          names.add(st.name);
        }
        c.text(st.description, "scriptTool.description", 500, true);
        c.text(st.command, "scriptTool.command", 2000, true);
        c.choice(st.risk, "scriptTool.risk", RISKS);
      }
    }
  }
  if (c.object(raw.budget, "budget", ["daily", "monthly", "dailyTokens", "monthlyTokens"]))
    for (const k of ["daily", "monthly", "dailyTokens", "monthlyTokens"]) c.number(raw.budget[k], `budget.${k}`, 0, 1e12, k.endsWith("Tokens"));
  let rules: any[] = [];
  try { rules = validateRules(raw.rules, "role"); } catch (e: any) { c.errors.push(e.message); }
  if (rules.length > 1000) c.errors.push("rules has too many entries");
  for (const r of rules) { c.text(r.action, "rule.action", 128, true); c.text(r.pattern, "rule.pattern", 4096); c.text(r.note, "rule.note", 4096); }
  if (c.object(raw.mcpServers, "mcpServers")) {
    if (Object.keys(raw.mcpServers).length > 64) c.errors.push("mcpServers has too many entries");
    for (const [n, server] of Object.entries<any>(raw.mcpServers)) {
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(n)) c.errors.push("mcpServers: bad server name (letters, digits, _ and -)");
      if (!c.object(server, "mcpServer")) continue;
      if (!!server.command === !!server.url) c.errors.push("mcpServer: give exactly one of command (stdio) or url (Streamable HTTP)");
      for (const k of ["command", "url", "cwd"]) if (server[k] !== undefined) c.text(server[k], `mcpServer.${k}`, 4096, true);
      if (server.url !== undefined && (typeof server.url !== "string" || !/^https?:\/\//.test(server.url))) c.errors.push("mcpServer.url must be http(s)");
      c.strings(server.args, "mcpServer.args", 256, 4096, false);
      c.map(server.env, "mcpServer.env", 16_384, false);
      c.map(server.headers, "mcpServer.headers", 16_384, false);
      c.choice(server.permission, "mcpServer.permission", DECISIONS);
      c.choice(server.protocol, "mcpServer.protocol", ["auto", "modern", "legacy"]);
    }
  }
  c.errors.push(...validateRouting(raw.routing));
  if (c.object(raw.network, "network", ["mode", "allow", "allowPrivate"])) {
    const net = raw.network;
    c.choice(net.mode, "network.mode", ["open", "allowlist", "none"]);
    for (const k of ["allow", "allowPrivate"]) c.strings(net[k], `network.${k}`, 256, 512);
    if (net.mode === "allowlist" && !net.allow?.length) c.errors.push('network.mode "allowlist" needs network.allow');
  }
  c.finish(`role ${validId(raw.id) ? raw.id : "?"}`);
  return rules;
}

const cloneJson = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

function mergeObject(base: unknown, over: unknown): unknown {
  if (over === undefined) return cloneJson(base);
  if (!isObject(over)) return over;
  if (!isObject(base)) return cloneJson(over);
  return { ...cloneJson(base), ...cloneJson(over) };
}

function mergeRuntimeOptions(base: unknown, over: unknown): unknown {
  if (over === undefined) return cloneJson(base);
  if (!isObject(over)) return over;
  if (!isObject(base)) return cloneJson(over);
  const merged: Record<string, any> = { ...cloneJson(base), ...cloneJson(over) };
  if (base.timeouts !== undefined || over.timeouts !== undefined) merged.timeouts = mergeObject(base.timeouts, over.timeouts);
  return merged;
}

function mergeWorldbook(base: unknown, over: unknown): unknown {
  if (over === undefined) return cloneJson(base);
  if (!Array.isArray(over)) return over;
  if (!Array.isArray(base)) return cloneJson(over);
  const merged: any[] = [];
  const baseIndex = new Map<string, number>();
  for (const entry of base) {
    const copy = cloneJson(entry);
    if (isObject(copy) && typeof copy.id === "string" && copy.id && !baseIndex.has(copy.id)) baseIndex.set(copy.id, merged.length);
    merged.push(copy);
  }
  const replaced = new Set<string>();
  for (const entry of over) {
    const copy = cloneJson(entry);
    if (isObject(copy) && typeof copy.id === "string" && copy.id && baseIndex.has(copy.id) && !replaced.has(copy.id)) {
      merged[baseIndex.get(copy.id)!] = copy;
      replaced.add(copy.id);
    } else {
      merged.push(copy);
    }
  }
  return merged;
}

/** Resolve single-chain role inheritance (max depth 5, cycle-safe). */
export function resolveRoleInheritance(
  raw: Record<string, any>,
  lookupById: (id: string) => Record<string, any> | undefined | null,
): Record<string, any> {
  if (!isObject(raw)) fail("role must be an object", 400);
  if (raw.extends === undefined) return raw;
  const chain: Record<string, any>[] = [raw];
  const visited = new Set<string>();
  if (typeof raw.id === "string" && raw.id) visited.add(raw.id.toLowerCase());
  let cur: Record<string, any> = raw;
  let depth = 0;
  while (cur.extends !== undefined) {
    if (!validId(cur.extends)) fail(`role "${cur.id ?? "?"}" has invalid extends id`, 400);
    depth++;
    if (depth > 5) fail("role inheritance exceeds maximum depth of 5", 400);
    const parentKey = cur.extends.toLowerCase();
    if (visited.has(parentKey)) fail(`role inheritance cycle detected: ${[...visited, cur.extends].join(" -> ")}`, 400);
    const parent = lookupById(cur.extends);
    if (!parent || !isObject(parent)) fail(`role "${cur.id ?? "?"}" extends missing parent role "${cur.extends}"`, 400);
    const actualKey = typeof parent.id === "string" && parent.id ? parent.id.toLowerCase() : parentKey;
    if (visited.has(actualKey)) fail(`role inheritance cycle detected: ${[...visited, parent.id ?? cur.extends].join(" -> ")}`, 400);
    visited.add(actualKey);
    chain.push(parent);
    cur = parent;
  }
  const ordered = [...chain].reverse();
  const out: Record<string, any> = {};
  for (const layer of ordered) {
    for (const key of Reflect.ownKeys(layer)) {
      if (typeof key !== "string" || key === "id" || key === "name" || key === "extends" || key === "workspace") continue;
      const val = layer[key];
      if (val === undefined) continue;
      if (key === "permissions" || key === "memory") out[key] = mergeObject(out[key], val);
      else if (key === "runtimeOptions") out[key] = mergeRuntimeOptions(out[key], val);
      else if (key === "worldbook") out[key] = mergeWorldbook(out[key], val);
      else out[key] = cloneJson(val);
    }
  }
  if (raw.id !== undefined) out.id = raw.id;
  if (raw.name !== undefined) out.name = raw.name;
  if (raw.extends !== undefined) out.extends = raw.extends;
  if (raw.workspace !== undefined) out.workspace = raw.workspace;
  return out;
}

export function normalizeRole(input: unknown, baseDir: string, craneHome: string, poolVault?: ProviderVault, skipInheritance = false): RoleConfig {
  let raw = jsonObject(input);
  if (!skipInheritance && raw.extends !== undefined) {
    const byId = new Map(roleFiles(baseDir).map((f) => [f.raw.id.toLowerCase(), f.raw]));
    if (typeof raw.id === "string" && raw.id) byId.set(raw.id.toLowerCase(), raw);
    raw = resolveRoleInheritance(raw, (pid) => byId.get(pid.toLowerCase()));
  }
  const rules = checkRole(raw);
  const c = new Checks();
  const accounts: any[] = [];
  const implicitAliases: any[] = [];
  const seen = new Set<string>();
  const vault = raw.accounts.some((a: any) => a.use !== undefined) ? poolVault ?? new ProviderVault(craneHome) : undefined;
  for (const a of raw.accounts) {
    try {
      // An empty shared pool is valid configuration, not an invitation to invent a credential.
      const expanded = a.use !== undefined ? vault!.expand(a, raw.id) : [applyPreset(a)];
      for (const x of expanded) {
        if (a.use !== undefined && !x.models && x.model) implicitAliases.push(x);
        checkAccount(x, c, true);
        if (seen.has(x.id)) c.errors.push("duplicate account id");
        seen.add(x.id);
        accounts.push(x);
      }
    } catch (e: any) { c.errors.push(e.message); }
  }
  // Old role aliases still resolve to a pool default when no account already serves the name.
  const unmapped = [raw.model, raw.fastModel].filter((model): model is string =>
    typeof model === "string" && !isGroupRef(model) && !accounts.some((account) => AccountPool.modelFor(account, model)));
  if (unmapped.length) {
    for (const account of implicitAliases) account.models = Object.fromEntries(unmapped.map((model) => [model, account.model]));
  }
  for (const k of ["model", "fastModel"]) if (isGroupRef(raw[k])) {
    if (!raw.routing?.groups || !Object.hasOwn(raw.routing.groups, groupIdOf(raw[k]))) c.errors.push(`the role's ${k} "${raw[k]}" is not a group defined in routing.groups`);
  } else if (raw[k] !== undefined && accounts.length && !accounts.some((a) => AccountPool.modelFor(a, raw[k])))
    c.errors.push(`no account serves the role's ${k} "${raw[k]}" (add it to an account's models map)`);
  c.finish(`role ${raw.id}`);
  const expandHome = (path: string) => path.replace(/^~(?=$|[\\/])/, () => homedir());
  const workspace = raw.workspace ? resolve(baseDir, expandHome(raw.workspace)) : join(craneHome, "workspaces", raw.id);
  mkdirSync(workspace, { recursive: true });
  return {
    ...raw,
    skillsDir: raw.skillsDir !== undefined ? resolve(baseDir, expandHome(raw.skillsDir)) : undefined,
    accounts,
    // Preserve only provider references, not raw account credentials, after expansion.
    poolBindings: raw.accounts.filter((a: any) => typeof a.use === "string").map((a: any) => String(splitPinnedUse(a).use)),
    // iter-1203 P0-1: which credentials each binding is pinned to (provider → ids); absent = every credential of it.
    ...(raw.accounts.some((a: any) => splitPinnedUse(a).credentials !== undefined) ? {
      poolCredentials: Object.fromEntries(raw.accounts.filter((a: any) => typeof a.use === "string" && splitPinnedUse(a).credentials !== undefined)
        .map((a: any) => { const x = splitPinnedUse(a); return [String(x.use), [...(x.credentials as string[])]]; })),
    } : {}),
    rules,
    tools: raw.tools ?? (raw.runtime === "agent" ? ["*"] : raw.runtime === "chat" ? ["remember", "recall_memory"] : ["remember"]),
    permissions: { ...DEFAULT_PERMS, ...(raw.permissions ?? {}) },
    workspace,
    memory: { enabled: true, maxChars: 6000, ...(raw.memory ?? {}) },
    runtimeOptions: { maxSteps: 30, ...(raw.runtimeOptions ?? {}) },
    ...(raw.runtime && typeof raw.runtime === "object"
      ? { runtime: { ...raw.runtime, ...(raw.runtime.profileDir ? { profileDir: resolveProfileDir(raw.runtime.profileDir, baseDir) } : {}) } }
      : {}),
  } as unknown as RoleConfig;
}

/** The role files in `dir`. With `onBadFile`, a file that is not a role (bad JSON, no valid id, too large) is reported by name and skipped. */
function roleFiles(dir: string, onBadFile?: (file: string, error: Error) => void): { path: string; raw: Record<string, any> }[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).filter((f) => f.isFile() && /\.json$/i.test(f.name)).sort((a, b) => a.name.localeCompare(b.name)).flatMap((f) => {
    const path = resolve(dir, f.name);
    try { if (lstatSync(path).size > MAX_JSON_BYTES) fail("role file is too large"); const raw = jsonObject(JSON.parse(readFileSync(path, "utf8"))); requireId(raw.id); return [{ path, raw }]; }
    catch (e) { if (!onBadFile) throw e; onBadFile(f.name, e instanceof Error ? e : new Error(String(e))); return []; }
  });
}

/**
 * With `onRoleError`, one role that cannot be built is reported and skipped so the others still start;
 * when no role loads at all the first error is thrown as before (there is nothing to start).
 */
export function loadRoles(dir: string, craneHome: string, onRoleError?: (id: string, error: Error) => void): RoleConfig[] {
  let first: unknown;
  const files = roleFiles(dir, onRoleError && ((file, e) => { first ??= e; onRoleError(file, e); }));
  const ids = new Set<string>();
  const byId = new Map<string, Record<string, any>>();
  for (const { raw } of files) {
    const id = raw.id.toLowerCase(); // Workspaces must not alias each other on Windows.
    if (ids.has(id)) fail(`duplicate role id: ${raw.id}`, 409);
    ids.add(id);
    byId.set(id, raw);
  }
  const load = (raw: Record<string, any>) => normalizeRole(resolveRoleInheritance(raw, (pid) => byId.get(pid.toLowerCase())), dir, craneHome, undefined, true);
  if (!onRoleError) return files.map(({ raw }) => load(raw));
  const roles: RoleConfig[] = [];
  for (const { raw } of files) {
    try { roles.push(load(raw)); }
    catch (e) {
      first ??= e;
      onRoleError(raw.id, e instanceof Error ? e : new Error(String(e)));
    }
  }
  if (first !== undefined && !roles.length) throw first;
  return roles;
}

/** Internal full-config writer. The editor must use saveEditableRole instead. */
export function saveRole(dir: string, input: unknown): void {
  const raw = jsonObject(input);
  checkRole(raw);
  mkdirSync(dir, { recursive: true });
  writeJsonAtomic(join(dir, `${raw.id}.json`), raw);
}

function pick(value: unknown, fields: readonly string[], label: string): Record<string, any> {
  if (!isObject(value)) fail(`${label} must be an object`);
  const out: Record<string, any> = {};
  for (const key of fields) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d) continue;
    if (!("value" in d)) fail(`${label} must not contain accessors`);
    if (d.value !== undefined) out[key] = d.value;
  }
  return out;
}

function pickEntries(value: unknown, fields: readonly string[], label: string): Record<string, any>[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > 200) fail(`${label} must be a list of at most 200 entries`);
  const out: Record<string, any>[] = [];
  for (let i = 0; i < value.length; i++) {
    const d = Object.getOwnPropertyDescriptor(value, String(i));
    if (!d || !("value" in d)) fail(`${label} must contain JSON entries, not accessors`);
    out.push(pick(d.value, fields, `${label} entry`));
  }
  return out;
}

/** Public editor view: whitelist nested objects too; never serialize a normalized role to the client. */
export function editableRole(raw: unknown): Partial<EditableRole> {
  const out = pick(raw, EDITABLE_FIELDS, "role");
  if (out.permissions !== undefined) out.permissions = pick(out.permissions, RISKS, "permissions");
  if (out.memory !== undefined) out.memory = pick(out.memory, ["enabled", "maxChars"], "memory");
  if (out.worldbook !== undefined) out.worldbook = pickEntries(out.worldbook, WORLDBOOK_FIELDS, "worldbook");
  const result = jsonObject(out);
  const c = new Checks(); checkEditable(result, c, false); c.finish("role");
  return result;
}

/** Lookup by declared id, not by filename. Duplicates (including case aliases) fail closed. */
export function readRoleFile(dir: string, id: string): { path: string; raw: Record<string, any> } | null {
  requireId(id);
  const matches = roleFiles(dir).filter(({ raw }) => raw.id.toLowerCase() === id.toLowerCase());
  if (matches.length > 1) fail(`duplicate role id: ${id}`, 409);
  return matches[0] ?? null;
}

/** Omitted editable fields are kept on edit. raw is INTERNAL full JSON; expose editableRole(raw) only. */
export function saveEditableRole(dir: string, home: string, input: unknown, options: { id?: string } = {}): { raw: Record<string, any>; role: RoleConfig } {
  const patch = jsonObject(input);
  const opts = jsonObject(options, "options");
  if (Object.keys(opts).some((k) => k !== "id")) fail("unsupported editor options");
  if (Object.keys(patch).some((k) => !(EDITABLE_FIELDS as readonly string[]).includes(k))) fail("role editor accepts only editable fields");
  const c = new Checks(); checkEditable(patch, c, opts.id === undefined); c.finish("role");
  let file: ReturnType<typeof readRoleFile> = null;
  if (opts.id !== undefined) {
    requireId(opts.id);
    file = readRoleFile(dir, opts.id);
    if (!file) fail(`no such role: ${opts.id}`, 404);
    if (patch.id !== undefined && patch.id !== file.raw.id) fail("role id is immutable");
  } else if (readRoleFile(dir, patch.id)) fail(`duplicate role id: ${patch.id}`, 409);
  // null clears an optional model alias (the editor's "use the provider default") or the motion preset ("built-in default").
  for (const k of ["model", "fastModel", "motion", "motionStates"]) if (patch[k] === null) { if (!file) delete patch[k]; }
  const raw: Record<string, any> = file
    ? { ...file.raw, ...patch, id: file.raw.id }
    : {
        accounts: [{ id: "shared", use: "*" }],
        ...patch,
        ...(patch.extends === undefined
          ? { permissions: { ...SAFE_PERMS, ...patch.permissions } }
          : patch.permissions !== undefined ? { permissions: patch.permissions } : {}),
      };
  for (const k of ["model", "fastModel", "motion", "motionStates"]) if (raw[k] === null) delete raw[k];
  const path = file?.path ?? resolve(dir, `${raw.id}.json`);
  if (!file && existsSync(path)) fail("role filename already exists", 409);
  const byId = new Map(roleFiles(dir).map((f) => [f.raw.id.toLowerCase(), f.raw]));
  if (typeof raw.id === "string" && raw.id) byId.set(raw.id.toLowerCase(), raw);
  const resolved = resolveRoleInheritance(raw, (pid) => byId.get(pid.toLowerCase()));
  const role = normalizeRole(resolved, dir, home, undefined, true); // Complete validation precedes the atomic replacement.
  mkdirSync(dir, { recursive: true });
  writeJsonAtomic(path, raw);
  return { raw, role };
}

/** Archive only the role JSON. Memory, sessions, workspaces and pool credentials are untouched. */
export function archiveRoleFile(dir: string, id: string): { archived: true; id: string } {
  const file = readRoleFile(dir, id);
  if (!file) fail(`no such role: ${id}`, 404);
  const deleted = resolve(dir, ".deleted");
  if (existsSync(deleted)) {
    const st = lstatSync(deleted);
    if (!st.isDirectory() || st.isSymbolicLink()) fail("archive directory must be a real directory");
  } else mkdirSync(deleted, { mode: 0o700 });
  renameSync(file.path, join(deleted, `${file.raw.id}.${Date.now()}.${randomUUID()}.json`));
  return { archived: true, id: file.raw.id };
}

export function matchedWorldbookEntries(role: RoleConfig, text: string) {
  const haystack = text.toLowerCase();
  return (role.worldbook ?? []).filter((entry) => entry.enabled && (entry.always || entry.keys.some((key) => key.trim() && haystack.includes(key.trim().toLowerCase()))));
}

/** Literal, case-insensitive matching against the current dialogue; keywords are never regexes. */
export function worldbookSections(role: RoleConfig, text: string): string[] {
  return matchedWorldbookEntries(role, text).map((entry) => `## Worldbook: ${entry.name}\n${entry.content}`);
}

/** Pure SillyTavern JSON conversion. No files, credential lookup, scripts or extension evaluation. */
export function importCharacterCard(card: unknown): Omit<EditableRole, "id"> {
  const header = pick(card, ["spec", "spec_version", "data"], "character card");
  let source = card;
  if (header.spec !== undefined) {
    if (!["chara_card_v2", "chara_card_v3"].includes(header.spec)) fail("unsupported character card spec");
    if (header.spec_version !== undefined && (typeof header.spec_version !== "string" || !header.spec_version.startsWith(header.spec === "chara_card_v2" ? "2." : "3."))) fail("unsupported character card version");
    source = header.data;
  }
  const data = pick(source, ["name", "description", "personality", "scenario", "first_mes", "alternate_greetings", "mes_example", "creator_notes", "tags", "character_book", "extensions"], "character card data");
  // Only extensions.crane.motion is read (a plain data property naming a known preset); everything else in extensions is dropped.
  const own = (o: unknown, k: string) => { if (!isObject(o)) return undefined; const d = Object.getOwnPropertyDescriptor(o, k); return d && "value" in d ? d.value : undefined; };
  const cardMotion = own(own(data.extensions, "crane"), "motion");
  delete data.extensions;
  let entries: any[] | undefined;
  if (data.character_book !== undefined) {
    const book = pick(data.character_book, ["entries"], "character_book");
    entries = pickEntries(book.entries, ["id", "name", "comment", "keys", "content", "enabled", "constant"], "character_book.entries");
  }
  // Discard untrusted book metadata/extensions before walking or serializing any values.
  delete data.character_book;
  const clean = jsonObject({ ...data, ...(entries ? { entries } : {}) }, "character card");
  const c = new Checks();
  c.text(clean.name, "name", 200, true);
  for (const k of ["description", "personality", "scenario", "first_mes", "mes_example", "creator_notes"]) c.text(clean[k], k, MAX_TEXT);
  c.strings(clean.alternate_greetings, "alternate_greetings", 50, MAX_TEXT, false);
  c.strings(clean.tags, "tags", 100, 100);
  c.finish("character card");
  const persona = [clean.description, clean.personality, clean.scenario].filter((s) => typeof s === "string" && s.trim()).join("\n\n");
  const out: Record<string, any> = { name: clean.name, persona, runtime: "chat", tools: ["remember"], permissions: { ...SAFE_PERMS } };
  for (const [from, to] of [["description", "description"], ["first_mes", "greeting"], ["alternate_greetings", "alternateGreetings"], ["mes_example", "examples"], ["creator_notes", "authorNote"], ["tags", "tags"]])
    if (clean[from] !== undefined) out[to] = clean[from];
  if (typeof cardMotion === "string" && (MOTION_PRESET_IDS as readonly string[]).includes(cardMotion)) out.motion = cardMotion;
  if (clean.entries) {
    out.worldbook = clean.entries.map((entry: any, i: number) => {
      if (entry.id !== undefined && !(typeof entry.id === "string" || (Number.isSafeInteger(entry.id) && entry.id >= 0))) fail("character_book entry id must be a string or non-negative integer");
      c.text(entry.name, "character_book.name", 200);
      c.text(entry.comment, "character_book.comment", 200);
      c.boolean(entry.constant, "character_book.constant");
      c.finish("character card");
      const id = entry.id === undefined ? `entry-${i + 1}` : String(entry.id);
      return { id, name: entry.name?.trim() || entry.comment?.trim() || `Entry ${i + 1}`, keys: entry.keys, content: entry.content, enabled: entry.enabled === undefined ? true : entry.enabled, ...(entry.constant !== undefined ? { always: entry.constant } : {}) };
    });
  }
  checkEditable({ ...out, id: "card-validation" }, c, true);
  c.finish("character card");
  return out as Omit<EditableRole, "id">;
}

/** Deva-compatible Markdown persona card conversion (YAML frontmatter + Markdown system prompt). */
export function importDevaMarkdownCard(markdown: unknown): Omit<EditableRole, "id"> {
  if (typeof markdown !== "string" || !markdown.trim()) fail("markdown card must be a non-empty string");
  if (Buffer.byteLength(markdown, "utf8") > MAX_JSON_BYTES) fail("markdown card is too large");
  const normalized = markdown.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  let meta: Record<string, string> = {};
  let body = normalized;
  const fm = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  if (fm) {
    body = fm[2].trim();
    for (const line of fm[1].split("\n")) {
      const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
      if (!m) continue;
      let val = m[2].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        try { val = val.startsWith('"') ? JSON.parse(val) : val.slice(1, -1); } catch { val = val.slice(1, -1); }
      }
      meta[m[1]] = val;
    }
  }
  const headingMatch = /^#\s+(.+)$/m.exec(body);
  const name = (meta.name || headingMatch?.[1] || "").trim().slice(0, 200);
  if (!name) fail("markdown card needs a name in frontmatter or # heading");
  const persona = (body || meta.description || "").trim();
  if (!persona) fail("markdown card needs a system prompt body");
  let avatar = "";
  if (meta.avatar) {
    if (/^(?:crane:|crane-seal:|data:image\/)/.test(meta.avatar)) avatar = meta.avatar.slice(0, 65_536);
    else if (meta.avatar.trim().startsWith("{")) {
      try {
        const spec = JSON.parse(meta.avatar);
        const bg = typeof spec?.background === "string" && /^[0-9A-Fa-f]{6}$/.test(spec.background) ? `#${spec.background}` : "#C83E2B";
        const shape = spec?.shape === "burst" ? "seal" : "round";
        const sealChars = name.replace(/[<>&"'\s]/g, "").slice(0, 2) || "鹤";
        avatar = `crane-seal:${bg}:${shape}:${sealChars}`;
      } catch {}
    }
  }
  if (!avatar) {
    const rawColor = (meta.color || "").trim();
    const bg = /^#[0-9A-Fa-f]{6}$/.test(rawColor) ? rawColor : /^[0-9A-Fa-f]{6}$/.test(rawColor) ? `#${rawColor}` : "#C83E2B";
    const sealChars = name.replace(/[<>&"'\s]/g, "").slice(0, 2) || "鹤";
    avatar = `crane-seal:${bg}:seal:${sealChars}`;
  }
  const tags = meta.tags ? meta.tags.split(/[,，]/).map((s) => s.trim()).filter(Boolean).slice(0, 50) : undefined;
  const runtime = meta.runtime === "agent" ? "agent" : "chat";
  const out: Record<string, any> = {
    name,
    persona: persona.slice(0, MAX_TEXT),
    runtime,
    tools: runtime === "agent" ? ["read_file", "list_dir", "grep", "remember", "todo"] : ["remember"],
    permissions: { ...SAFE_PERMS },
    ...(meta.description ? { description: meta.description.slice(0, MAX_TEXT) } : {}),
    ...(meta.greeting ? { greeting: meta.greeting.slice(0, MAX_TEXT) } : {}),
    ...(meta.group ? { group: meta.group.slice(0, 200) } : {}),
    ...(avatar ? { avatar } : {}),
    ...(tags?.length ? { tags } : {}),
    // 动效 travels in the front matter as a preset id; an unknown one is dropped rather than failing the import.
    ...((MOTION_PRESET_IDS as readonly string[]).includes(meta.motion) ? { motion: meta.motion } : {}),
  };
  const c = new Checks();
  checkEditable({ ...out, id: "deva-card-validation" }, c, true);
  c.finish("markdown card");
  return out as Omit<EditableRole, "id">;
}

// ── Crane role cards (角色卡) ──────────────────────────────────────────────────────────────────
// A portable, credential-free JSON card. Modeled after what SillyTavern (chara_card_v2/v3), LobeChat
// agents (meta + config.systemRole/model/plugins), Cherry Studio assistants (emoji + prompt + model)
// and Jan assistants (avatar + instructions + model + tools) share: identity, avatar, prompt, a default
// model, tools and permissions. Account/pool bindings, workspaces, rules and keys never leave the machine.

export const ROLE_CARD_SPEC = "crane_role_card";
export const ROLE_CARD_VERSION = "1.0";
const CARD_FIELDS = EDITABLE_FIELDS.filter((k) => k !== "id" && k !== "favorite" && k !== "lead" && k !== "extends");

export interface RoleCard {
  spec: typeof ROLE_CARD_SPEC;
  spec_version: string;
  data: Partial<Omit<EditableRole, "id" | "favorite" | "lead" | "extends">>;
  /** How many key/token-looking strings were cut out of the text fields on export (0 = none). */
  secrets_removed?: number;
}

/** What a removed secret reads as inside a card. Visible on purpose, so the reader knows to re-enter it locally. */
export const CARD_SECRET_MARK = "«已移除的密钥»"; // « reads as a placeholder to the redactor, so re-import does not count it again

/**
 * Template export/import safety: account bindings never travel, but a persona, greeting or worldbook entry can
 * still carry a pasted key ("用这个 token：ghp_…"). Every string is run through the same redaction rules the
 * logs use; each hit becomes CARD_SECRET_MARK. Returns a copy plus the count. Pure.
 */
export function stripCardSecrets<T>(value: T): { value: T; removed: number } {
  let removed = 0;
  const walk = (x: any): any => {
    if (typeof x === "string") {
      const red = redactText(x);
      if (red === x) return x;
      return red.replace(/«secret:[^»]*»/g, () => { removed++; return CARD_SECRET_MARK; });
    }
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === "object") { const o: any = {}; for (const [k, y] of Object.entries(x)) o[k] = walk(y); return o; }
    return x;
  };
  return { value: walk(value), removed };
}

/** Export a role file as a portable card. Inherited (extends) roles export only their own fields. */
export function exportRoleCard(raw: unknown): RoleCard {
  const editable = editableRole(raw);
  const data: Record<string, any> = {};
  for (const k of CARD_FIELDS) if ((editable as any)[k] !== undefined) data[k] = (editable as any)[k];
  const { value, removed } = stripCardSecrets(portableRuntime(jsonObject(data, "role card")));
  return { spec: ROLE_CARD_SPEC, spec_version: ROLE_CARD_VERSION, data: value, ...(removed ? { secrets_removed: removed } : {}) };
}

/**
 * An external runtime travels as {kind, agent, model, backend} only. command/args/profileDir are local
 * (a path, a wrapper script) and, coming from someone else's card, would be an arbitrary program to run.
 * An agent that cannot start without a command (generic "acp") falls back to the built-in agent runtime.
 */
function portableRuntime(out: Record<string, any>): Record<string, any> {
  if (!isObject(out.runtime)) return out;
  const r = out.runtime;
  const def = typeof r.agent === "string" ? agentDef(r.agent) : undefined;
  if (!def || !def.command) { out.runtime = "agent"; return out; }
  out.runtime = { kind: "external", agent: r.agent, ...(r.model !== undefined ? { model: r.model } : {}), ...(r.backend !== undefined ? { backend: r.backend } : {}) };
  return out;
}

/** Export with inheritance resolved, so a child role's card stands on its own. */
export function exportRoleCardFromDir(dir: string, id: string): RoleCard {
  const file = readRoleFile(dir, id);
  if (!file) fail(`no such role: ${id}`, 404);
  const byId = new Map(roleFiles(dir).map((f) => [f.raw.id.toLowerCase(), f.raw]));
  const resolved = file.raw.extends ? resolveRoleInheritance(file.raw, (pid) => byId.get(pid.toLowerCase())) : file.raw;
  const { extends: _parent, ...own } = resolved as Record<string, any>;
  return exportRoleCard(own);
}

/** Imported cards never arrive with write/exec pre-approved: the user reviews and widens them. */
function cautious(out: Record<string, any>): Record<string, any> {
  const perms = { ...SAFE_PERMS, ...(isObject(out.permissions) ? out.permissions : {}) };
  for (const k of ["write", "exec"] as const) if (perms[k] === "allow") perms[k] = "ask";
  out.permissions = perms;
  if (out.defaultMode === "act") out.defaultMode = "ask";
  return out;
}

function importCraneCard(card: unknown): Omit<EditableRole, "id"> {
  const header = pick(card, ["spec", "spec_version", "data"], "role card");
  if (header.spec !== ROLE_CARD_SPEC) fail("unsupported role card spec");
  if (typeof header.spec_version !== "string" || !header.spec_version.startsWith("1.")) fail("unsupported role card version");
  const data = pick(header.data, CARD_FIELDS, "role card data");
  if (data.permissions !== undefined) data.permissions = pick(data.permissions, RISKS, "permissions");
  if (data.memory !== undefined) data.memory = pick(data.memory, ["enabled", "maxChars"], "memory");
  if (data.worldbook !== undefined) data.worldbook = pickEntries(data.worldbook, WORLDBOOK_FIELDS, "worldbook");
  const out = cautious(portableRuntime(jsonObject(data, "role card")));
  const c = new Checks();
  checkEditable({ ...out, id: "card-validation" }, c, true);
  c.finish("role card");
  return out as Omit<EditableRole, "id">;
}

/** Foreign text is taken whole: an over-long field fails validation by name (checkEditable) instead of being cut silently. */
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const modelId = (v: unknown) => (typeof v === "string" && /^[\w.:/@+-]{1,256}$/.test(v.trim()) && v.trim() !== "*" ? v.trim() : undefined);
/** A plain emoji or short symbol is a valid avatar (drawn as text); URLs are not fetched. */
const textAvatar = (v: unknown) => (typeof v === "string" && v.trim() && [...v.trim()].length <= 4 && !/[<>"'`\\/:]/.test(v) ? v.trim() : undefined);

function finishForeign(out: Record<string, any>, label: string): Omit<EditableRole, "id"> {
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  const clean = cautious(jsonObject(out, label));
  const c = new Checks();
  checkEditable({ ...clean, id: "card-validation" }, c, true);
  c.finish(label);
  return clean as Omit<EditableRole, "id">;
}

/** LobeChat agent (lobe-chat-agents schema v1, or an exported agent config). Plugins are not mapped. */
function importLobeAgent(card: Record<string, any>): Omit<EditableRole, "id"> {
  const meta = isObject(card.meta) ? card.meta : {};
  const config = isObject(card.config) ? card.config : card;
  const name = str(meta.title ?? card.title ?? card.name)?.trim();
  const persona = str(config.systemRole)?.trim();
  if (!name) fail("LobeChat agent needs meta.title");
  if (!persona) fail("LobeChat agent needs config.systemRole");
  const tags = Array.isArray(meta.tags) ? meta.tags.filter((t: any) => typeof t === "string" && t.trim()).map((t: string) => t.slice(0, 100)).slice(0, 100) : undefined;
  return finishForeign({
    name, persona, description: str(meta.description), avatar: textAvatar(meta.avatar), tags,
    greeting: str(config.openingMessage), model: modelId(config.model), runtime: "chat", tools: ["remember"],
  }, "LobeChat agent");
}

/** Cherry Studio assistant (emoji + prompt + optional model {id, provider}). MCP servers / knowledge bases are not mapped. */
function importCherryAssistant(card: Record<string, any>): Omit<EditableRole, "id"> {
  const name = str(card.name)?.trim();
  const persona = str(card.prompt)?.trim();
  if (!name || !persona) fail("Cherry Studio assistant needs name and prompt");
  const model = isObject(card.model) ? modelId(card.model.id) : typeof card.modelId === "string" ? modelId(card.modelId.split("::").pop()) : undefined;
  return finishForeign({ name, persona, description: str(card.description), avatar: textAvatar(card.emoji), model, runtime: "chat", tools: ["remember"] }, "Cherry Studio assistant");
}

/** Jan assistant.json (object: "assistant"). Jan's retrieval tool has no Crane equivalent. */
function importJanAssistant(card: Record<string, any>): Omit<EditableRole, "id"> {
  const name = str(card.name)?.trim();
  const persona = str(card.instructions)?.trim();
  if (!name || !persona) fail("Jan assistant needs name and instructions");
  return finishForeign({ name, persona, description: str(card.description), avatar: textAvatar(card.avatar), model: modelId(card.model), runtime: "chat", tools: ["remember"] }, "Jan assistant");
}

/** Which card format a parsed JSON object is, without evaluating anything inside it. */
export function roleCardFormat(card: unknown): "crane" | "sillytavern" | "lobechat" | "cherry" | "jan" | "unknown" {
  if (!isObject(card)) return "unknown";
  if (card.spec === ROLE_CARD_SPEC) return "crane";
  if (typeof card.spec === "string" && /^chara_card_v[23]$/.test(card.spec)) return "sillytavern";
  if (isObject(card.meta) && isObject(card.config) && "systemRole" in card.config) return "lobechat";
  if (card.object === "assistant" && "instructions" in card) return "jan";
  if ("prompt" in card && ("emoji" in card || "model" in card || "modelId" in card)) return "cherry";
  if ("first_mes" in card || "personality" in card || "mes_example" in card) return "sillytavern";
  return "unknown";
}

/** Import any supported card as an unsaved, reviewable role (no id; write/exec capped at "ask"). */
export function importRoleCard(card: unknown): Omit<EditableRole, "id"> {
  return stripCardSecrets(importAnyCard(card)).value;
}

/** Import plus the number of secrets cut out, so the review screen can say "re-enter keys locally". */
export function importRoleCardReport(card: unknown): { role: Omit<EditableRole, "id">; secretsRemoved: number } {
  const { value, removed } = stripCardSecrets(importAnyCard(card));
  return { role: value, secretsRemoved: removed };
}

function importAnyCard(card: unknown): Omit<EditableRole, "id"> {
  switch (roleCardFormat(card)) {
    case "crane": return importCraneCard(card);
    case "lobechat": return importLobeAgent(jsonObject(card, "LobeChat agent"));
    case "cherry": return importCherryAssistant(jsonObject(card, "Cherry Studio assistant"));
    case "jan": return importJanAssistant(jsonObject(card, "Jan assistant"));
    default: return importCharacterCard(card);
  }
}

/** Editable fields for a copy of a role: new id, "副本" name, never a favorite. */
export function duplicateRoleFields(raw: unknown, newId: string, name?: string): Record<string, any> {
  requireId(newId);
  const src = editableRole(raw) as Record<string, any>;
  const out: Record<string, any> = { ...src, id: newId, favorite: false, lead: false, name: (name ?? `${src.name ?? newId} · 副本`).slice(0, 200) };
  if (out.persona === undefined && out.extends === undefined) fail("role has no persona to copy");
  return out;
}
