import { spawn, type ChildProcess } from "node:child_process";
import { linuxTerminalPlan } from "./platform/terminal.ts";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import { writeJsonAtomic } from "./fs/atomic.ts";
import { assertProfileDirFree, expandHomePath, normFsPath, plannedProfileDir } from "./fs/profile-dir.ts";
import {
  discoverExistingT3AntigravityInstances,
  normalizeCliKind,
  provisionCliProfile,
  type ProvisionCliProfileResult,
  type T3AntigravityDiscovery,
} from "./profiles.ts";
import type { QuotaWindow } from "./quota-store.ts";
import {
  agentDef,
  profileEnv,
  resolveAgentArgs,
  resolveAntigravityBinary,
  type AgentDef,
} from "./runtimes/catalog.ts";
import { scrubbedEnv } from "./security/env.ts";
import { knownSecretValues, redactText } from "./security/redact.ts";
import type { SubagentRoutingConfig } from "./types.ts";
import { CRANE_VERSION } from "./version.ts";

export type AuthStatus = "unknown" | "signed_in" | "signed_out" | "auth_required" | "not_installed";

export interface ProviderInstance {
  id: string;
  agent: string;
  displayName: string;
  enabled: boolean;
  concurrencyLimit: number;
  activeLeases: number;
  poolTags: string[];
  binaryPath?: string;
  args?: string[];
  profileDir?: string;
  sharedFromPrimary?: boolean;
  backend?: "stream-json" | "acp";
  defaultModel?: string;
  discoveredModels: string[];
  authStatus: AuthStatus;
  plan?: string;
  quotaWindows?: QuotaWindow[];
  cooldownUntil?: number;
  cooldownReason?: string;
  lastProbedAt?: number;
  lastUsedAt?: number;
  lastError?: string;
  importedFrom?: { source: "t3" | "manual"; sourceId?: string; importedAt: number };
  createdAt: number;
  updatedAt: number;
}

export interface CreateProviderInstanceInput {
  id?: string;
  agent: string;
  displayName?: string;
  enabled?: boolean;
  concurrencyLimit?: number;
  poolTags?: string[];
  binaryPath?: string;
  args?: string[];
  profileDir?: string;
  sharedFromPrimary?: boolean;
  syncMcp?: boolean;
  provision?: boolean;
  backend?: "stream-json" | "acp";
  defaultModel?: string;
  discoveredModels?: string[];
  authStatus?: AuthStatus;
  plan?: string;
  quotaWindows?: QuotaWindow[];
  importedFrom?: { source: "t3" | "manual"; sourceId?: string; importedAt: number };
}

export interface UpdateProviderInstanceInput {
  displayName?: string;
  enabled?: boolean;
  concurrencyLimit?: number;
  poolTags?: string[];
  binaryPath?: string | null;
  args?: string[] | null;
  profileDir?: string | null;
  sharedFromPrimary?: boolean;
  backend?: "stream-json" | "acp" | null;
  defaultModel?: string | null;
  discoveredModels?: string[];
  authStatus?: AuthStatus;
  plan?: string | null;
  quotaWindows?: QuotaWindow[];
  cooldownUntil?: number | null;
  cooldownReason?: string | null;
}

export interface ProbeOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs?: number;
  acpProbe?: boolean;
}

export interface ProbeResult {
  id: string;
  installed: boolean;
  version?: string;
  binaryPath?: string;
  authStatus: AuthStatus;
  discoveredModels: string[];
  error?: string;
  probedAt: number;
}

export interface LaunchLoginResult {
  id: string;
  agent: string;
  command: string;
  launched: boolean;
  env: Record<string, string>;
  hint?: { zh: string; en: string };
}

export interface ImportT3Result {
  discovery: T3AntigravityDiscovery;
  imported: ProviderInstance[];
  updated: ProviderInstance[];
  skipped: number;
}

interface StoreFile {
  version: 1;
  subagentRouting?: SubagentRoutingConfig;
  instances: Omit<ProviderInstance, "activeLeases">[];
}

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const WIN_UNSAFE = /["%^&|<>!\r\n]/;
const ARG_RE = /^[^\0\r\n]{0,4096}$/;
const UNSAFE_PROFILE_RE = /[\0\r\n"'`$%]/;
const AUTH_STATUSES: readonly AuthStatus[] = ["unknown", "signed_in", "signed_out", "auth_required", "not_installed"];
const BACKENDS = ["stream-json", "acp"] as const;
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function badInput(message: string, status = 400): never {
  throw Object.assign(new Error(message), { status });
}

function slugId(raw: string): string {
  const s = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  return s || `inst-${Date.now().toString(36)}`;
}

function normalizeTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const out: string[] = [];
  for (const t of tags) {
    if (typeof t !== "string") continue;
    const s = t.trim().slice(0, 64);
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

function normalizeModels(models: unknown): string[] {
  if (!Array.isArray(models)) return [];
  const out: string[] = [];
  for (const m of models) {
    if (typeof m !== "string") continue;
    const s = m.trim().slice(0, 128);
    if (s && !out.includes(s)) out.push(s);
  }
  return out.slice(0, 200);
}

function whichBinary(cmd: string, env: Record<string, string | undefined> = process.env): string | undefined {
  const exts = process.platform === "win32"
    ? ["", ...(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((e) => e.toLowerCase())]
    : [""];
  const tryFile = (p: string) => {
    for (const e of exts) {
      const f = p + e;
      try { if (statSync(f).isFile()) return f; } catch {}
    }
    return undefined;
  };
  if (isAbsolute(cmd) || cmd.includes("/") || (process.platform === "win32" && cmd.includes("\\"))) return tryFile(cmd);
  for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter)) {
    if (!dir) continue;
    const f = tryFile(join(dir, cmd));
    if (f) return f;
  }
  return undefined;
}

function spawnChild(cmd: string, args: string[], opts: { cwd?: string; env: Record<string, string> }): ChildProcess {
  const file = whichBinary(cmd, opts.env) ?? cmd;
  const base = { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"] as any, windowsHide: true };
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(extname(file))) {
    if ([file, ...args].some((a) => WIN_UNSAFE.test(a))) {
      throw new Error(`refusing to start ${cmd}: unsafe shell characters in argument`);
    }
    const line = [file, ...args].map((a) => (/[\s]/.test(a) || !a ? `"${a}"` : a)).join(" ");
    return spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${line}"`], { ...base, windowsVerbatimArguments: true });
  }
  return spawn(file, args, base);
}

function runQuick(cmd: string, args: string[], env: Record<string, string>, timeoutMs = 8_000): Promise<{ code: number | null; out: string; missing?: boolean }> {
  return new Promise((done) => {
    let child: ChildProcess;
    try {
      child = spawnChild(cmd, args, { env });
    } catch {
      return done({ code: null, out: "", missing: true });
    }
    let out = "";
    const take = (b: Buffer) => { if (out.length < 65_536) out += b.toString("utf8"); };
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    child.stdin?.end();
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
    timer.unref?.();
    child.on("error", (e: any) => { clearTimeout(timer); done({ code: null, out, missing: e?.code === "ENOENT" }); });
    child.on("close", (code) => { clearTimeout(timer); done({ code, out }); });
  });
}

function extractAcpModels(result: any): string[] {
  const out: string[] = [];
  const add = (id: unknown) => {
    if (typeof id === "string" && id.trim() && !out.includes(id.trim())) out.push(id.trim());
  };
  const avail = result?.models?.availableModels;
  if (Array.isArray(avail)) {
    for (const m of avail) add(typeof m === "string" ? m : m?.modelId ?? m?.id);
  }
  add(result?.models?.currentModelId);
  if (Array.isArray(result?.configOptions)) {
    for (const opt of result.configOptions) {
      if (opt?.category !== "model" || !Array.isArray(opt.options)) continue;
      for (const o of opt.options) add(o?.value ?? o?.id);
    }
  }
  return out;
}

async function probeAcpHandshake(
  command: string,
  args: string[],
  env: Record<string, string>,
  cwd: string,
  timeoutMs = 10_000,
): Promise<{ authStatus: AuthStatus; models: string[]; version?: string; error?: string }> {
  return new Promise((resolveDone) => {
    let child: ChildProcess;
    try {
      child = spawnChild(command, args, { cwd, env });
    } catch (e: any) {
      return resolveDone({ authStatus: "not_installed", models: [], error: redactText(String(e?.message ?? e)) });
    }

    let settled = false;
    let buf = "";
    let stderr = "";
    let nextId = 1;
    const pending = new Map<number, { method: string; ok: (v: any) => void; no: (e: any) => void }>();

    const finish = (res: { authStatus: AuthStatus; models: string[]; version?: string; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.stdin?.end(); } catch {}
      setTimeout(() => { try { if (child.exitCode === null) child.kill(); } catch {} }, 150).unref?.();
      resolveDone(res);
    };

    const timer = setTimeout(() => {
      finish({ authStatus: "unknown", models: [], error: "ACP probe timed out" });
    }, timeoutMs);
    timer.unref?.();

    const sendReq = (method: string, params: any): Promise<any> => {
      const id = nextId++;
      return new Promise((ok, no) => {
        pending.set(id, { method, ok, no });
        if (child.stdin?.writable) {
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        } else {
          pending.delete(id);
          no(new Error("ACP stdin closed"));
        }
      });
    };

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (s: string) => { stderr = (stderr + s).slice(-4_000); });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let m: any;
        try { m = JSON.parse(line); } catch { continue; }
        if (m && typeof m === "object" && m.id !== undefined && m.method === undefined) {
          const w = pending.get(m.id);
          if (!w) continue;
          pending.delete(m.id);
          if (m.error) w.no(Object.assign(new Error(String(m.error.message ?? "ACP error")), { code: m.error.code }));
          else w.ok(m.result);
        }
      }
    });

    child.on("error", (e: any) => {
      for (const w of pending.values()) w.no(e);
      pending.clear();
      finish({
        authStatus: e?.code === "ENOENT" ? "not_installed" : "unknown",
        models: [],
        error: redactText(String(e?.message ?? e)),
      });
    });

    child.on("close", (code) => {
      for (const w of pending.values()) w.no(new Error(`ACP exited (${code ?? "signal"})`));
      pending.clear();
      if (!settled) {
        const tail = redactText(stderr.trim().split("\n").slice(-3).join(" ")).slice(0, 240);
        finish({ authStatus: "unknown", models: [], error: tail || `ACP exited with code ${code}` });
      }
    });

    (async () => {
      const init = await sendReq("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "crane", title: "Crane", version: CRANE_VERSION },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      });
      const version = typeof init?.agentInfo?.version === "string" ? init.agentInfo.version : undefined;
      try {
        const sess = await sendReq("session/new", { cwd, mcpServers: [] });
        const models = [...new Set([...extractAcpModels(init), ...extractAcpModels(sess)])];
        finish({ authStatus: "signed_in", models, version });
      } catch (e: any) {
        if (e?.code === -32000 || /auth/i.test(String(e?.message ?? ""))) {
          finish({ authStatus: "auth_required", models: extractAcpModels(init), version, error: redactText(String(e?.message ?? "Authentication required")) });
        } else {
          finish({ authStatus: "unknown", models: extractAcpModels(init), version, error: redactText(String(e?.message ?? e)) });
        }
      }
    })().catch((e: any) => {
      finish({ authStatus: "unknown", models: [], error: redactText(String(e?.message ?? e)) });
    });
  });
}

/**
 * Persistent unified store for multi-account CLI/ACP provider instances (`~/.crane/provider-instances.json`).
 * Tracks concurrency limits, live in-memory active leases, pool tags, isolated profile paths, and cooldowns.
 */
export class ProviderInstanceStore {
  home: string;
  userHome: string;
  file: string;
  private instances = new Map<string, Omit<ProviderInstance, "activeLeases">>();
  private liveLeases = new Map<string, number>();
  private subagentRouting: SubagentRoutingConfig = { mode: "role", excludeParentAccount: true };

  constructor(home: string, opts: { userHome?: string } = {}) {
    this.home = resolve(home);
    this.userHome = resolve(opts.userHome ?? process.env.CRANE_USER_HOME ?? homedir());
    this.file = join(this.home, "provider-instances.json");
    this.load();
  }

  private load() {
    this.instances.clear();
    if (!existsSync(this.file)) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8"));
      if (raw?.version !== 1 || !Array.isArray(raw.instances)) return;
      if (raw.subagentRouting && typeof raw.subagentRouting === "object" && !Array.isArray(raw.subagentRouting)) {
        this.subagentRouting = { ...raw.subagentRouting };
      }
      for (const item of raw.instances) {
        if (!item || typeof item !== "object" || typeof item.id !== "string" || !ID_RE.test(item.id)) continue;
        if (typeof item.agent !== "string" || !item.agent.trim()) continue;
        const clean: Omit<ProviderInstance, "activeLeases"> = {
          id: item.id,
          agent: item.agent.trim(),
          displayName: typeof item.displayName === "string" && item.displayName.trim() ? item.displayName.trim().slice(0, 80) : item.id,
          enabled: item.enabled !== false,
          concurrencyLimit: Number.isInteger(item.concurrencyLimit) && item.concurrencyLimit >= 1 ? item.concurrencyLimit : 1,
          poolTags: normalizeTags(item.poolTags),
          ...(typeof item.binaryPath === "string" && item.binaryPath.trim() ? { binaryPath: item.binaryPath.trim() } : {}),
          ...(Array.isArray(item.args) ? { args: item.args.filter((a: any) => typeof a === "string") } : {}),
          ...(typeof item.profileDir === "string" && item.profileDir.trim() ? { profileDir: item.profileDir.trim() } : {}),
          ...(typeof item.sharedFromPrimary === "boolean" ? { sharedFromPrimary: item.sharedFromPrimary } : {}),
          ...(item.backend === "acp" || item.backend === "stream-json" ? { backend: item.backend } : {}),
          ...(typeof item.defaultModel === "string" && item.defaultModel.trim() ? { defaultModel: item.defaultModel.trim() } : {}),
          discoveredModels: normalizeModels(item.discoveredModels),
          authStatus: ["unknown", "signed_in", "signed_out", "auth_required", "not_installed"].includes(item.authStatus) ? item.authStatus : "unknown",
          ...(typeof item.plan === "string" && item.plan.trim() ? { plan: item.plan.trim().slice(0, 60) } : {}),
          ...(Array.isArray(item.quotaWindows) ? { quotaWindows: item.quotaWindows } : {}),
          ...(typeof item.cooldownUntil === "number" && Number.isFinite(item.cooldownUntil) ? { cooldownUntil: item.cooldownUntil } : {}),
          ...(typeof item.cooldownReason === "string" && item.cooldownReason ? { cooldownReason: item.cooldownReason.slice(0, 200) } : {}),
          ...(typeof item.lastProbedAt === "number" ? { lastProbedAt: item.lastProbedAt } : {}),
          ...(typeof item.lastUsedAt === "number" ? { lastUsedAt: item.lastUsedAt } : {}),
          ...(typeof item.lastError === "string" && item.lastError ? { lastError: item.lastError.slice(0, 400) } : {}),
          ...(item.importedFrom && typeof item.importedFrom === "object" ? { importedFrom: item.importedFrom } : {}),
          createdAt: typeof item.createdAt === "number" ? item.createdAt : Date.now(),
          updatedAt: typeof item.updatedAt === "number" ? item.updatedAt : Date.now(),
        };
        this.instances.set(clean.id, clean);
      }
    } catch {
      // Corrupt store is treated as empty so Crane never fails to boot.
    }
  }

  private save() {
    mkdirSync(dirname(this.file), { recursive: true });
    const data: StoreFile = {
      version: 1,
      ...(this.subagentRouting ? { subagentRouting: this.subagentRouting } : {}),
      instances: [...this.instances.values()],
    };
    writeJsonAtomic(this.file, data, 0o600);
  }

  private materialize(rec: Omit<ProviderInstance, "activeLeases">): ProviderInstance {
    return {
      ...rec,
      poolTags: [...rec.poolTags],
      discoveredModels: [...rec.discoveredModels],
      ...(rec.args ? { args: [...rec.args] } : {}),
      ...(rec.quotaWindows ? { quotaWindows: rec.quotaWindows.map((w) => ({ ...w })) } : {}),
      activeLeases: this.liveLeases.get(rec.id) ?? 0,
    };
  }

  list(filter?: { agent?: string; enabledOnly?: boolean; tag?: string }): ProviderInstance[] {
    const out: ProviderInstance[] = [];
    for (const rec of this.instances.values()) {
      if (filter?.agent && rec.agent !== filter.agent) continue;
      if (filter?.enabledOnly && !rec.enabled) continue;
      if (filter?.tag && !rec.poolTags.includes(filter.tag)) continue;
      out.push(this.materialize(rec));
    }
    return out;
  }

  get(id: string): ProviderInstance | undefined {
    const rec = this.instances.get(id);
    return rec ? this.materialize(rec) : undefined;
  }

  getSubagentRouting(): SubagentRoutingConfig {
    return { ...this.subagentRouting, ...(this.subagentRouting.poolTags ? { poolTags: [...this.subagentRouting.poolTags] } : {}) };
  }

  setSubagentRouting(policy: SubagentRoutingConfig): SubagentRoutingConfig {
    if (!policy || typeof policy !== "object" || Array.isArray(policy)) badInput("subagentRouting must be an object");
    if (policy.mode !== undefined && policy.mode !== "role" && policy.mode !== "idle-first") {
      badInput('subagentRouting.mode must be "role" or "idle-first"');
    }
    this.subagentRouting = {
      ...policy,
      ...(policy.poolTags ? { poolTags: normalizeTags(policy.poolTags) } : {}),
    };
    this.save();
    return this.getSubagentRouting();
  }

  create(input: CreateProviderInstanceInput): ProviderInstance {
    if (!input || typeof input !== "object") badInput("instance payload must be an object");
    if (typeof input.agent !== "string" || !input.agent.trim()) badInput("agent is required");
    const canonical = normalizeCliKind(input.agent) ?? input.agent.trim();
    const def = agentDef(canonical);
    if (!def) {
      badInput(`unsupported provider instance agent "${input.agent}"`);
    }

    let id = typeof input.id === "string" && input.id.trim() ? input.id.trim() : "";
    if (id) {
      if (!ID_RE.test(id)) badInput("instance id must be 1-64 alphanumeric/-/_ characters");
      if (this.instances.has(id)) badInput(`provider instance "${id}" already exists`, 409);
    } else {
      const base = slugId(canonical);
      id = base;
      for (let i = 2; this.instances.has(id); i++) id = `${base}-${i}`;
    }

    const concurrencyLimit = input.concurrencyLimit === undefined
      ? 1
      : Number.isInteger(input.concurrencyLimit) && input.concurrencyLimit >= 1 && input.concurrencyLimit <= 128
        ? input.concurrencyLimit
        : badInput("concurrencyLimit must be an integer between 1 and 128");

    if (input.backend !== undefined && !BACKENDS.includes(input.backend)) {
      badInput('backend must be "stream-json" or "acp"');
    }
    if (input.authStatus !== undefined && !AUTH_STATUSES.includes(input.authStatus)) {
      badInput(`authStatus must be one of ${AUTH_STATUSES.join(", ")}`);
    }
    if (input.binaryPath !== undefined && (typeof input.binaryPath !== "string" || !input.binaryPath.trim() || !ARG_RE.test(input.binaryPath))) {
      badInput("binaryPath must be a non-empty string without control characters");
    }
    if (input.args !== undefined && (!Array.isArray(input.args) || input.args.length > 64 || input.args.some((a) => typeof a !== "string" || !ARG_RE.test(a)))) {
      badInput("args must be an array of at most 64 strings");
    }
    if (input.profileDir !== undefined && (typeof input.profileDir !== "string" || !input.profileDir.trim() || UNSAFE_PROFILE_RE.test(input.profileDir))) {
      badInput("profileDir must be a valid path without quotes, $, %, or control characters");
    }

    let profileDir = typeof input.profileDir === "string" && input.profileDir.trim()
      ? expandHomePath(input.profileDir.trim(), this.userHome)
      : undefined;
    let provisioned: ProvisionCliProfileResult | undefined;
    const cliKind = normalizeCliKind(canonical);
    assertProfileDirFree(plannedProfileDir({ home: this.home, cliKind: input.provision !== false ? cliKind : undefined, instanceId: id, profileDir: input.profileDir, userHome: this.userHome }), this.instances.values(), id, this.userHome);
    if (cliKind && input.provision !== false) {
      provisioned = provisionCliProfile({
        home: this.home,
        agent: cliKind,
        instanceId: id,
        profileDir: input.profileDir?.trim(),
        userHome: this.userHome,
        sharedFromPrimary: input.sharedFromPrimary,
        syncMcp: input.syncMcp,
      });
      profileDir = provisioned.profileDir;
    } else if (profileDir) {
      profileDir = resolve(profileDir);
    }

    const now = Date.now();
    const rec: Omit<ProviderInstance, "activeLeases"> = {
      id,
      agent: canonical,
      displayName: typeof input.displayName === "string" && input.displayName.trim() ? input.displayName.trim().slice(0, 80) : `${def.label} (${id})`,
      enabled: input.enabled !== false,
      concurrencyLimit,
      poolTags: normalizeTags(input.poolTags),
      ...(typeof input.binaryPath === "string" && input.binaryPath.trim() ? { binaryPath: input.binaryPath.trim() } : {}),
      ...(Array.isArray(input.args) && input.args.length ? { args: [...input.args] } : {}),
      ...(profileDir ? { profileDir } : {}),
      ...(input.sharedFromPrimary !== undefined ? { sharedFromPrimary: input.sharedFromPrimary } : cliKind ? { sharedFromPrimary: true } : {}),
      ...(input.backend ? { backend: input.backend } : {}),
      ...(typeof input.defaultModel === "string" && input.defaultModel.trim() ? { defaultModel: input.defaultModel.trim() } : {}),
      discoveredModels: normalizeModels(input.discoveredModels),
      authStatus: input.authStatus ?? "unknown",
      ...(typeof input.plan === "string" && input.plan.trim() ? { plan: input.plan.trim().slice(0, 60) } : {}),
      ...(Array.isArray(input.quotaWindows) ? { quotaWindows: input.quotaWindows } : {}),
      ...(input.importedFrom ? { importedFrom: input.importedFrom } : {}),
      createdAt: now,
      updatedAt: now,
    };

    this.instances.set(id, rec);
    this.save();
    return this.materialize(rec);
  }

  update(id: string, patch: UpdateProviderInstanceInput): ProviderInstance {
    const cur = this.instances.get(id);
    if (!cur) badInput(`no such provider instance: ${id}`, 404);
    if (!patch || typeof patch !== "object") badInput("patch must be an object");

    const next: Omit<ProviderInstance, "activeLeases"> = { ...cur, updatedAt: Date.now() };
    if (patch.displayName !== undefined) {
      if (typeof patch.displayName !== "string" || !patch.displayName.trim()) badInput("displayName must be non-empty");
      next.displayName = patch.displayName.trim().slice(0, 80);
    }
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== "boolean") badInput("enabled must be a boolean");
      next.enabled = patch.enabled;
    }
    if (patch.concurrencyLimit !== undefined) {
      if (!Number.isInteger(patch.concurrencyLimit) || patch.concurrencyLimit < 1 || patch.concurrencyLimit > 128) {
        badInput("concurrencyLimit must be an integer between 1 and 128");
      }
      next.concurrencyLimit = patch.concurrencyLimit;
    }
    if (patch.poolTags !== undefined) next.poolTags = normalizeTags(patch.poolTags);
    if (patch.binaryPath === null) delete next.binaryPath;
    else if (patch.binaryPath !== undefined) {
      if (typeof patch.binaryPath !== "string" || !ARG_RE.test(patch.binaryPath)) badInput("binaryPath must be a string without control characters");
      const trimmed = patch.binaryPath.trim();
      if (trimmed) next.binaryPath = trimmed;
      else delete next.binaryPath;
    }
    if (patch.args === null) delete next.args;
    else if (patch.args !== undefined) {
      if (!Array.isArray(patch.args) || patch.args.length > 64 || patch.args.some((a) => typeof a !== "string" || !ARG_RE.test(a))) {
        badInput("args must be an array of at most 64 strings");
      }
      if (patch.args.length) next.args = [...patch.args];
      else delete next.args;
    }
    if (patch.profileDir === null) delete next.profileDir;
    else if (patch.profileDir !== undefined) {
      if (typeof patch.profileDir !== "string" || UNSAFE_PROFILE_RE.test(patch.profileDir)) {
        badInput("profileDir must be a valid path without quotes, $, %, or control characters");
      }
      const trimmed = patch.profileDir.trim();
      if (trimmed) next.profileDir = resolve(expandHomePath(trimmed, this.userHome));
      else delete next.profileDir;
    }
    if (patch.profileDir) assertProfileDirFree(next.profileDir, this.instances.values(), id, this.userHome); // A9: one config dir per account
    if (patch.sharedFromPrimary !== undefined) next.sharedFromPrimary = patch.sharedFromPrimary;
    if (patch.backend === null) delete next.backend;
    else if (patch.backend !== undefined) {
      if (!BACKENDS.includes(patch.backend)) badInput('backend must be "stream-json" or "acp"');
      next.backend = patch.backend;
    }
    if (patch.defaultModel === null) delete next.defaultModel;
    else if (patch.defaultModel !== undefined) next.defaultModel = patch.defaultModel.trim() || undefined;
    if (patch.discoveredModels !== undefined) next.discoveredModels = normalizeModels(patch.discoveredModels);
    if (patch.authStatus !== undefined) {
      if (!AUTH_STATUSES.includes(patch.authStatus)) badInput(`authStatus must be one of ${AUTH_STATUSES.join(", ")}`);
      next.authStatus = patch.authStatus;
    }
    if (patch.plan === null) delete next.plan;
    else if (patch.plan !== undefined) next.plan = patch.plan.trim().slice(0, 60) || undefined;
    if (patch.quotaWindows !== undefined) next.quotaWindows = patch.quotaWindows;
    if (patch.cooldownUntil === null) delete next.cooldownUntil;
    else if (patch.cooldownUntil !== undefined) {
      if (typeof patch.cooldownUntil !== "number" || !Number.isFinite(patch.cooldownUntil) || patch.cooldownUntil < 0) {
        badInput("cooldownUntil must be a finite non-negative timestamp");
      }
      next.cooldownUntil = patch.cooldownUntil;
    }
    if (patch.cooldownReason === null) delete next.cooldownReason;
    else if (patch.cooldownReason !== undefined) next.cooldownReason = patch.cooldownReason.slice(0, 200);

    this.instances.set(id, next);
    this.save();
    return this.materialize(next);
  }

  remove(id: string, opts: { deleteProfileDir?: boolean } = {}): boolean {
    const cur = this.instances.get(id);
    if (!cur) return false;
    this.instances.delete(id);
    this.liveLeases.delete(id);
    this.save();
    if (opts.deleteProfileDir && cur.profileDir) {
      const profilesRoot = normFsPath(join(this.home, "profiles"), this.userHome);
      const target = normFsPath(cur.profileDir, this.userHome);
      if (target.startsWith(profilesRoot + sep) && existsSync(resolve(expandHomePath(cur.profileDir, this.userHome)))) {
        try { rmSync(resolve(expandHomePath(cur.profileDir, this.userHome)), { recursive: true, force: true }); } catch {}
      }
    }
    return true;
  }

  acquireLeaseSlot(id: string, enforceLimit = true): boolean {
    const cur = this.instances.get(id);
    if (!cur) return false;
    const active = this.liveLeases.get(id) ?? 0;
    if (enforceLimit && active >= cur.concurrencyLimit) return false;
    this.liveLeases.set(id, active + 1);
    cur.lastUsedAt = Date.now();
    return true;
  }

  releaseLeaseSlot(id: string): void {
    const active = this.liveLeases.get(id) ?? 0;
    if (active <= 1) this.liveLeases.delete(id);
    else this.liveLeases.set(id, active - 1);
  }

  markCooldown(id: string, untilMs: number, reason?: string): void {
    const cur = this.instances.get(id);
    if (!cur) return;
    cur.cooldownUntil = untilMs;
    if (reason) cur.cooldownReason = redactText(reason).slice(0, 200);
    cur.updatedAt = Date.now();
    this.save();
  }

  clearCooldown(id: string): void {
    const cur = this.instances.get(id);
    if (!cur) return;
    delete cur.cooldownUntil;
    delete cur.cooldownReason;
    cur.updatedAt = Date.now();
    this.save();
  }

  resolveBinary(inst: Pick<ProviderInstance, "agent" | "binaryPath">, env: NodeJS.ProcessEnv = process.env): string | undefined {
    if (inst.binaryPath) {
      const expanded = expandHomePath(inst.binaryPath, this.userHome);
      const resolved = whichBinary(expanded, env);
      if (resolved) return resolved;
      try { if (statSync(expanded).isFile()) return expanded; } catch {}
      return undefined;
    }
    if (inst.agent === "antigravity") {
      return resolveAntigravityBinary({ craneHome: this.home, userHome: this.userHome, env });
    }
    const def = agentDef(inst.agent);
    if (!def?.command) return undefined;
    return whichBinary(def.command, env);
  }

  private isolatedEnv(def: AgentDef, inst: ProviderInstance, sourceEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
    const set = profileEnv(def, inst.profileDir);
    if (inst.profileDir) {
      try { mkdirSync(inst.profileDir, { recursive: true, mode: 0o700 }); } catch {}
    }
    return scrubbedEnv(sourceEnv, { set, forbidValues: knownSecretValues() });
  }

  async probe(id: string, opts: ProbeOptions = {}): Promise<ProbeResult> {
    const rec = this.instances.get(id);
    if (!rec) badInput(`no such provider instance: ${id}`, 404);
    const def = agentDef(rec.agent);
    if (!def) badInput(`unknown agent "${rec.agent}"`);

    const sourceEnv = opts.env ?? process.env;
    const bin = this.resolveBinary(rec, sourceEnv);
    const probedAt = Date.now();
    if (!bin) {
      rec.authStatus = "not_installed";
      rec.lastProbedAt = probedAt;
      rec.lastError = `${def.label} executable not found`;
      rec.updatedAt = probedAt;
      this.save();
      return {
        id,
        installed: false,
        authStatus: "not_installed",
        discoveredModels: [...rec.discoveredModels],
        error: rec.lastError,
        probedAt,
      };
    }

    const instView = this.materialize(rec);
    const env = this.isolatedEnv(def, instView, sourceEnv);
    const timeoutMs = opts.timeoutMs ?? 8_000;
    let version: string | undefined;
    let authStatus: AuthStatus = rec.authStatus === "not_installed" ? "unknown" : rec.authStatus;
    let discoveredModels = [...rec.discoveredModels];
    let error: string | undefined;

    if (!rec.args?.length) {
      const v = await runQuick(bin, ["--version"], env, timeoutMs);
      if (v.missing) {
        rec.authStatus = "not_installed";
        rec.lastProbedAt = probedAt;
        rec.lastError = `${def.label} executable not found`;
        rec.updatedAt = probedAt;
        this.save();
        return { id, installed: false, authStatus: "not_installed", discoveredModels, error: rec.lastError, probedAt };
      }
      if (v.code === 0) version = redactText(v.out.trim().split("\n")[0] ?? "").slice(0, 80) || undefined;
    }

    if (def.status) {
      const st = await runQuick(bin, def.status.args, env, timeoutMs);
      const parsed = def.status.parse(st.code, st.out);
      authStatus = parsed === true ? "signed_in" : parsed === false ? "signed_out" : "unknown";
    } else if (opts.acpProbe !== false && (def.transport === "acp" || (def.id === "claude-code" && rec.backend === "acp"))) {
      const acpArgs = resolveAgentArgs(def, { args: rec.args, profileDir: rec.profileDir });
      const acp = await probeAcpHandshake(bin, acpArgs, env, opts.cwd ?? this.home, timeoutMs);
      authStatus = acp.authStatus;
      if (acp.version) version ??= acp.version;
      if (acp.models.length) discoveredModels = normalizeModels([...acp.models, ...discoveredModels]);
      if (acp.error) error = acp.error;
    }

    rec.authStatus = authStatus;
    rec.discoveredModels = discoveredModels;
    if (!rec.defaultModel && discoveredModels.length) rec.defaultModel = discoveredModels[0];
    rec.lastProbedAt = probedAt;
    if (error) rec.lastError = error.slice(0, 400);
    else delete rec.lastError;
    rec.updatedAt = probedAt;
    this.save();

    return {
      id,
      installed: true,
      ...(version ? { version } : {}),
      binaryPath: bin,
      authStatus,
      discoveredModels: [...discoveredModels],
      ...(error ? { error } : {}),
      probedAt,
    };
  }

  launchLogin(id: string, opts: { launch?: boolean; env?: NodeJS.ProcessEnv } = {}): LaunchLoginResult {
    const rec = this.instances.get(id);
    if (!rec) badInput(`no such provider instance: ${id}`, 404);
    const def = agentDef(rec.agent);
    if (!def) badInput(`agent "${rec.agent}" does not support Crane-native login`);

    const envVars = profileEnv(def, rec.profileDir);
    const bin = this.resolveBinary(rec, opts.env ?? process.env) ?? def.command ?? rec.agent;
    const argv = rec.agent === "antigravity"
      ? (rec.profileDir ? ["acp", "--login", "--gemini-dir", rec.profileDir, "--app-data-dir", "antigravity-acp"] : ["acp", "--login"])
      : def.login ? [...def.login] : [];

    const cmdLine = [bin, ...argv].map((a) => (/[\s]/.test(a) ? `"${a}"` : a)).join(" ");
    const posixPrefix = Object.entries(envVars).map(([k, v]) => `${k}=${shq(v)} `).join("");
    const winPrefix = Object.entries(envVars).map(([k, v]) => `set "${k}=${v}" && `).join("");
    const displayCommand = process.platform === "win32" ? `${winPrefix}${cmdLine}` : `${posixPrefix}${cmdLine}`;

    const shouldLaunch = opts.launch ?? process.env.CRANE_NO_TERMINAL !== "1";
    let launched = false;
    if (shouldLaunch) {
      try {
        if (process.platform === "win32" && [bin, ...argv].some((a) => /[&|<>^%"\r\n]/.test(a))) {
          // cmd /k re-parses the line: never launch an argument carrying cmd metacharacters (B42).
          launched = false;
        } else if (process.platform === "win32") {
          const childEnv = { ...process.env, ...envVars };
          spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", "start", '"Crane sign-in"', "cmd", "/k", cmdLine], {
            env: childEnv,
            detached: true,
            stdio: "ignore",
            windowsHide: false,
          }).on("error", () => { /* missing terminal/osascript must not crash Core (B42) */ }).unref();
          launched = true;
        } else if (process.platform === "darwin") {
          const script = `tell application "Terminal" to do script ${JSON.stringify(`${posixPrefix}${cmdLine}`)}\ntell application "Terminal" to activate`;
          spawn("osascript", ["-e", script], { detached: true, stdio: "ignore" }).on("error", () => { /* missing terminal/osascript must not crash Core (B42) */ }).unref();
          launched = true;
        } else {
          const plan = linuxTerminalPlan(`${posixPrefix}${cmdLine}; echo; echo 'Done. You can close this window.'; read _`, (name) => whichBinary(name));
          if (plan) {
            spawn(plan.bin, plan.args, {
              detached: true,
              stdio: "ignore",
            }).on("error", () => { /* missing terminal/osascript must not crash Core (B42) */ }).unref();
            launched = true;
          }
        }
      } catch {
        launched = false;
      }
    }

    return {
      id,
      agent: rec.agent,
      command: displayCommand,
      launched,
      env: envVars,
      ...(def.loginHint ? { hint: def.loginHint } : {}),
    };
  }

  /**
   * Idempotently import existing Antigravity instances from `~/.t3/userdata/settings.json`
   * and managed `~/.t3/tools/antigravity-acp` binary without copying or reading tokens.
   */
  importT3Antigravity(opts: { t3Dir?: string; userHome?: string; secondaryPoolTags?: string[] } = {}): ImportT3Result {
    const discovery = discoverExistingT3AntigravityInstances({
      t3Dir: opts.t3Dir,
      userHome: opts.userHome ?? this.userHome,
    });
    const imported: ProviderInstance[] = [];
    const updated: ProviderInstance[] = [];
    let skipped = 0;
    const secondaryTags = opts.secondaryPoolTags ?? ["subagent-idle"];
    const now = Date.now();

    for (const src of discovery.instances) {
      const srcNorm = normFsPath(src.profileDir, this.userHome);
      const existing = [...this.instances.values()].find(
        (x) => (x.importedFrom?.source === "t3" && x.importedFrom.sourceId === src.id)
          || (x.agent === "antigravity" && x.profileDir && normFsPath(x.profileDir, this.userHome) === srcNorm),
      );
      if (existing) {
        let changed = false;
        if (!existing.binaryPath && discovery.binaryPath) {
          existing.binaryPath = discovery.binaryPath;
          changed = true;
        }
        if (existing.authStatus === "unknown" && src.hasAuthArtifact) {
          existing.authStatus = "signed_in";
          changed = true;
        }
        if (changed) {
          existing.updatedAt = now;
          this.save();
          updated.push(this.materialize(existing));
        } else {
          skipped++;
        }
        continue;
      }

      let id = ID_RE.test(src.id) ? src.id : slugId(src.id);
      if (this.instances.has(id)) {
        const base = id;
        for (let i = 2; this.instances.has(id); i++) id = `${base}-${i}`;
      }

      const defaultTags = src.id === "antigravity" ? ["main"] : [...secondaryTags];
      const created = this.create({
        id,
        agent: "antigravity",
        displayName: src.displayName,
        enabled: src.enabled,
        concurrencyLimit: 1,
        poolTags: defaultTags,
        ...(discovery.binaryPath ? { binaryPath: discovery.binaryPath } : {}),
        profileDir: src.profileDir,
        sharedFromPrimary: false,
        provision: false,
        authStatus: src.hasAuthArtifact ? "signed_in" : "unknown",
        importedFrom: { source: "t3", sourceId: src.id, importedAt: now },
      });
      imported.push(created);
    }

    return { discovery, imported, updated, skipped };
  }
}
