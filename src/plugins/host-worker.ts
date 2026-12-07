import { fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { scrubbedEnv } from "../security/env.ts";
import { LOCKED_CREDENTIALS, readSecrets, tryReadSecrets, writeSecrets } from "../security/secret-store.ts";
import { registerPluginSecrets } from "../security/redact.ts";
import { HttpError, type ModelReply, type ModelRequest } from "../types.ts";
import { isHttpErrorStatus, narrowErrorStatus } from "../http-status.ts";
import type { InstalledPlugin, PluginRegistry } from "./registry.ts";
import { CrashBreaker } from "./crash-breaker.ts";

export interface OpaqueAccountRef {
  handle: string;
  pluginId: string;
  label?: string;
}

export interface PluginQuotaResult {
  remainingRatio?: number;
  windows?: Array<{ name: string; used?: number; remaining?: number; resetsAt?: string }>;
  error?: string;
}

export interface PluginCheckInResult {
  ok: boolean;
  message?: string;
  credits?: string;
}

interface WorkerInstance {
  pluginId: string;
  child: ChildProcess;
  ready?: Promise<unknown>;
  closed: Promise<void>;
  nextId: number;
  pending: Map<number, {
    resolve: (v: any) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    onDelta?: (d: { type: "text" | "reasoning"; text: string }) => void;
  }>;
}

const WORKER_RUNNER_PATH = join(dirname(fileURLToPath(import.meta.url)), "worker-runner.ts");

/**
 * Isolated Plugin Host running each active JS plugin (`provider-auth` / `gw-middleware`)
 * in its own child process with scrubbed environment, manifest `net:<domain>` egress allowlist,
 * and opaque credential handles stored in Crane's encrypted secret-store.
 */
export class PluginHost {
  readonly home: string;
  readonly secretsFile: string;
  private registry: PluginRegistry;
  private workers = new Map<string, WorkerInstance>();
  private stopping = new Map<string, Promise<void>>();
  private crashes = new CrashBreaker(); // BX-P07: no fork loop for a plugin that keeps crashing
  /**
   * Called after an account's credentials were written, so the pool can drop marks left by the old ones.
   * `reason` is "user" for a save/sign-in/import the user did, "refresh" for a background token refresh (keeps marks).
   */
  onAccountSaved?: (pluginId: string, handle: string, reason: "user" | "refresh") => void;

  constructor(home: string, registry: PluginRegistry) {
    this.home = home;
    this.secretsFile = join(home, "secrets", "plugin-accounts.json");
    this.registry = registry;
    this.readAllSecrets(); // registers the stored credentials from startup: an upstream echo is redacted (RB1 S-5)
  }

  private readAllSecrets(): Record<string, string> {
    let map: Record<string, string>;
    try { map = readSecrets(this.secretsFile); } catch { return {}; }
    registerPluginSecrets(map);
    return map;
  }

  private writeAllSecrets(map: Record<string, string>) {
    registerPluginSecrets(map); // a new or refreshed token is redacted from the moment it is saved (RB1 S-5)
    writeSecrets(this.secretsFile, map);
  }

  /** Store credentials under an opaque handle scoped strictly to `pluginId`. Secrets never leak cross-plugin. */
  saveAccountSecret(pluginId: string, payload: Record<string, unknown>, label?: string, fp?: string, keepExisting = false): OpaqueAccountRef {
    const map = this.readAllSecrets();
    if (fp) {
      const prefix = `${pluginId}:`;
      for (const [k, raw] of Object.entries(map)) {
        if (!k.startsWith(prefix)) continue;
        try {
          const parsed = JSON.parse(raw);
          if (parsed?.fp === fp) {
            const handle = k.slice(prefix.length);
            if (!keepExisting) {
              map[k] = JSON.stringify({ payload, label: label ?? parsed?.label, fp, updatedAt: Date.now() });
              this.writeAllSecrets(map);
              this.onAccountSaved?.(pluginId, handle, "user");
            }
            return { handle, pluginId, ...(label ?? parsed?.label ? { label: label ?? parsed?.label } : {}) };
          }
        } catch {}
      }
    }
    const handle = `ph_${randomBytes(10).toString("hex")}`;
    map[`${pluginId}:${handle}`] = JSON.stringify({ payload, label, ...(fp ? { fp } : {}), updatedAt: Date.now() });
    this.writeAllSecrets(map);
    this.onAccountSaved?.(pluginId, handle, "user");
    return { handle, pluginId, ...(label ? { label } : {}) };
  }

  /** Background token refresh (same handle): never lifts the account's legitimate model marks. */
  updateAccountSecret(pluginId: string, handle: string, payload: Record<string, unknown>): void {
    const key = `${pluginId}:${handle}`;
    const map = this.readAllSecrets();
    let prev: any = {};
    try { if (map[key]) prev = JSON.parse(map[key]); } catch {}
    map[key] = JSON.stringify({ ...prev, payload, updatedAt: Date.now() });
    this.writeAllSecrets(map);
    this.onAccountSaved?.(pluginId, handle, "refresh");
  }

  /** Whether an account's credentials can be used here, without exposing them (for the pool view). */
  credentialStates(): (pluginId: string, handle: string) => "present" | "missing" | "locked" {
    const { secrets, locked } = tryReadSecrets(this.secretsFile);
    return (pluginId, handle) => locked ? "locked" : secrets[`${pluginId}:${handle}`] ? "present" : "missing";
  }

  listAccounts(pluginId: string): OpaqueAccountRef[] {
    const prefix = `${pluginId}:`;
    const map = this.readAllSecrets();
    const out: OpaqueAccountRef[] = [];
    for (const [k, raw] of Object.entries(map)) {
      if (!k.startsWith(prefix)) continue;
      const handle = k.slice(prefix.length);
      let label: string | undefined;
      try { label = JSON.parse(raw)?.label; } catch {}
      out.push({ handle, pluginId, ...(label ? { label } : {}) });
    }
    return out;
  }

  removeAccountSecret(pluginId: string, handle: string): boolean {
    const key = `${pluginId}:${handle}`;
    const map = this.readAllSecrets();
    if (!(key in map)) return false;
    delete map[key];
    this.writeAllSecrets(map);
    return true;
  }

  private resolveScopedSecret(pluginId: string, handle?: string): Record<string, unknown> | undefined {
    if (!handle) return undefined;
    const { secrets, locked } = tryReadSecrets(this.secretsFile);
    registerPluginSecrets(secrets);
    const raw = secrets[`${pluginId}:${handle}`];
    // A missing or undecryptable credential is a sign-in problem (config), not "model not found": never 404.
    if (!raw) throw Object.assign(new Error(locked ? `Plugin "${pluginId}" account: ${LOCKED_CREDENTIALS}`
      : `Plugin "${pluginId}" account credentials are missing (handle "${handle}" not found); sign in again`), { status: 401, code: "credential_missing", config: true });
    try {
      const parsed = JSON.parse(raw);
      return parsed?.payload ?? {};
    } catch {
      return {};
    }
  }

  private async ensureWorker(plugin: InstalledPlugin): Promise<WorkerInstance> {
    if (!plugin.enabled) {
      throw Object.assign(new Error(`Plugin "${plugin.id}" is disabled`), { status: 400 });
    }
    if (!plugin.entryPath) {
      throw Object.assign(new Error(`Plugin "${plugin.id}" has no runnable entryPath`), { status: 400 });
    }
    const stopping = this.stopping.get(plugin.id);
    if (stopping) await stopping;
    const existing = this.workers.get(plugin.id);
    if (existing && existing.child.connected && existing.child.exitCode === null) {
      await existing.ready;
      return existing;
    }
    this.crashes.assertClosed(plugin.id);
    // A stale installDir (absolute path from another machine/user) would otherwise surface as "spawn node ENOENT".
    if (!existsSync(plugin.installDir) || !existsSync(plugin.entryPath)) {
      throw Object.assign(new Error(`Plugin "${plugin.id}" is not installed here or its install path is no longer valid; reinstall the plugin`),
        { status: 503, code: "plugin_missing", config: true });
    }
    const env = scrubbedEnv(process.env, { forbidValues: Object.values(this.readAllSecrets()) });
    const child = fork(WORKER_RUNNER_PATH, [], {
      cwd: plugin.installDir,
      env,
      // NT-SEC-06: Node's permission model — the worker may read only Crane's src (its runner) and the plugin's
      // own install dir: no Crane home (secrets/keys.json + master.key), no fs writes, no child processes.
      // Network is NOT covered by Node 22's model; the fetch-level egress allowlist stays best-effort.
      execArgv: ["--experimental-strip-types", "--no-warnings", "--permission",
        `--allow-fs-read=${join(dirname(WORKER_RUNNER_PATH), "..")}`, `--allow-fs-read=${plugin.installDir}`],
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });

    const inst: WorkerInstance = {
      pluginId: plugin.id,
      child,
      closed: new Promise<void>((resolve) => child.once("close", () => resolve())),
      nextId: 1,
      pending: new Map(),
    };
    // Drain both pipes without recording third-party output or credentials.
    child.stdout?.resume();
    child.stderr?.resume();

    const failAll = (err: Error) => {
      for (const [, p] of inst.pending) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      inst.pending.clear();
      if (this.workers.get(plugin.id) === inst) this.workers.delete(plugin.id);
    };

    child.on("message", (msg: any) => {
      if (!msg || typeof msg !== "object" || typeof msg.id !== "number") return;
      const p = inst.pending.get(msg.id);
      if (!p) return;
      if (msg.streamDelta && typeof msg.streamDelta.text === "string") {
        p.timer.refresh?.();
        try { p.onDelta?.(msg.streamDelta); } catch {}
        return;
      }
      inst.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result);
      else {
        const err: any = new Error(String(msg.error ?? "Plugin error"));
        if (msg.code) err.code = msg.code;
        if (msg.status) Object.assign(err, narrowErrorStatus(msg.status)); // BC-01: a plugin's status is narrowed to 400–599 here
        p.reject(err);
      }
    });
    child.on("error", (e) => { if (this.workers.get(plugin.id) === inst) this.crashes.record(plugin.id, e.message); failAll(e); });
    child.on("exit", (code, sig) => { if (this.workers.get(plugin.id) === inst) this.crashes.record(plugin.id, `worker exited (${code ?? sig})`); failAll(new Error(`Plugin "${plugin.id}" worker exited (${code ?? "signal"})`)); });

    this.workers.set(plugin.id, inst);
    inst.ready = this.rpc(inst, {
      op: "init",
      entryPath: plugin.entryPath,
      egressAllow: plugin.egressAllow,
      targetProviderId: plugin.providerId,
      wireProtocol: plugin.wireProtocol,
      baseUrl: plugin.baseUrl,
    });
    try { await inst.ready; }
    catch (error) {
      if (this.workers.get(plugin.id) === inst) { this.crashes.record(plugin.id, "failed to load"); await this.stopPlugin(plugin.id); }
      throw error;
    }
    return inst;
  }

  /** BX-P06: a call timed out. A worker that does not answer a ping within 1 s is hung: kill it, the next call forks anew. */
  private async checkHung(inst: WorkerInstance) {
    try { await this.rpc(inst, { op: "ping" }, 1_000); return; } catch { /* hung or gone */ }
    if (this.workers.get(inst.pluginId) !== inst) return;
    this.workers.delete(inst.pluginId); this.crashes.record(inst.pluginId, "worker stopped responding");
    try { inst.child.kill("SIGKILL"); } catch { /* gone */ }
  }

  private rpc(
    inst: WorkerInstance,
    payload: Record<string, unknown>,
    timeoutMs = 30_000,
    onDelta?: (d: { type: "text" | "reasoning"; text: string }) => void,
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = inst.nextId++;
      const timer = setTimeout(() => {
        inst.pending.delete(id);
        const err = new Error(`Plugin "${inst.pluginId}" RPC timed out`);
        if (payload.op === "call" || payload.op === "call-stream") void this.checkHung(inst).finally(() => reject(err)); else reject(err); // BX-P06
      }, timeoutMs);
      timer.unref?.();
      inst.pending.set(id, { resolve, reject, timer, ...(onDelta ? { onDelta } : {}) });
      inst.child.send({ id, ...payload });
    });
  }

  /** Invoke a plugin adapter method inside its isolated child process. Only scoped secret payload is injected if handle given. */
  async invoke(
    pluginId: string,
    method: "startSignIn" | "refreshCredentials" | "listModels" | "translateAndFetch" | "probeQuota" | "checkIn" | "buildWarmupRequest" | "onRequest" | "onResponse",
    args: unknown[] = [],
    opts: { accountHandle?: string; timeoutMs?: number } = {},
  ): Promise<any> {
    const plugin = this.registry.getInstalled(pluginId);
    if (!plugin) throw Object.assign(new Error(`Plugin "${pluginId}" is not installed`), { status: 404 });
    const inst = await this.ensureWorker(plugin);
    const scopedCreds = opts.accountHandle ? this.resolveScopedSecret(plugin.id, opts.accountHandle) : undefined;
    const callArgs = scopedCreds !== undefined ? [...args, scopedCreds] : args;
    return await this.rpc(inst, { op: "call", method, args: callArgs }, opts.timeoutMs ?? 30_000).then((r) => (this.crashes.clear(plugin.id), r));
  }

  /** Streaming invocation for `translateAndFetch`, forwarding SSE/chunk deltas over IPC without buffering TTFT. */
  async invokeStream(
    pluginId: string,
    method: "translateAndFetch",
    args: unknown[] = [],
    opts: {
      accountHandle?: string;
      timeoutMs?: number;
      onDelta?: (d: { type: "text" | "reasoning"; text: string }) => void;
    } = {},
  ): Promise<any> {
    const plugin = this.registry.getInstalled(pluginId);
    if (!plugin) throw Object.assign(new Error(`Plugin "${pluginId}" is not installed`), { status: 404 });
    const inst = await this.ensureWorker(plugin);
    const scopedCreds = opts.accountHandle ? this.resolveScopedSecret(plugin.id, opts.accountHandle) : undefined;
    const callArgs = scopedCreds !== undefined ? [...args, scopedCreds] : args;
    const timeoutMs = opts.timeoutMs ?? 120_000;
    const res = await this.rpc(inst, { op: "call-stream", method, args: callArgs }, timeoutMs, opts.onDelta).then((r) => (this.crashes.clear(plugin.id), r));
    if (opts.accountHandle && res?.refreshedCreds && typeof res.refreshedCreds === "object") {
      try { this.updateAccountSecret(plugin.id, opts.accountHandle, res.refreshedCreds); } catch {}
    }
    return res;
  }

  /** Execute a full Crane `ModelRequest` against a plugin-backed OAuth account slot with streaming & token auto-refresh. */
  async completeAccount(
    pluginId: string,
    handle: string | undefined,
    req: ModelRequest,
    onDelta?: (d: { type: "text" | "reasoning"; text: string }) => void,
  ): Promise<ModelReply> {
    const plugin = this.registry.getInstalled(pluginId);
    if (!plugin) throw new HttpError(404, `Plugin "${pluginId}" is not installed`);
    try {
      const res = await this.invokeStream(
        plugin.id,
        "translateAndFetch",
        [
          { baseUrl: plugin.baseUrl, protocol: plugin.wireProtocol },
          {
            model: req.model,
            system: req.system,
            messages: req.messages,
            tools: req.tools,
            temperature: req.temperature,
            maxTokens: req.maxTokens,
          },
        ],
        {
          accountHandle: handle,
          timeoutMs: req.timeouts?.totalMs ?? 180_000,
          onDelta,
        },
      );
      return {
        text: typeof res?.text === "string" ? res.text : "",
        toolCalls: Array.isArray(res?.toolCalls) ? res.toolCalls : [],
        usage: res?.usage,
        servedModel: res?.servedModel,
        reasoning: typeof res?.reasoning === "string" ? res.reasoning : undefined,
        reasoningSignature: typeof res?.reasoningSignature === "string" ? res.reasoningSignature : undefined,
        stop: res?.stop === "max_tokens" || res?.stop === "tool_use" ? res.stop : "end",
      };
    } catch (e: any) {
      if (e instanceof HttpError) throw e;
      const status = isHttpErrorStatus(e?.status) ? e.status : 502;
      // Keep the local-config flag so the pool skips the account without resting or marking it.
      throw Object.assign(new HttpError(status, String(e?.message ?? e)), e?.config ? { config: true, code: e.code } : {});
    }
  }

  async stopPlugin(pluginId: string): Promise<void> {
    const stopping = this.stopping.get(pluginId);
    if (stopping) return stopping;
    const inst = this.workers.get(pluginId);
    if (!inst) return;
    this.workers.delete(pluginId);
    const done = this.stopWorker(inst).finally(() => this.stopping.delete(pluginId));
    this.stopping.set(pluginId, done);
    await done;
  }

  private async stopWorker(inst: WorkerInstance) {
    try { await this.rpc(inst, { op: "shutdown" }, 2_000); } catch {}
    try { if (inst.child.exitCode === null && inst.child.signalCode === null) inst.child.kill(); } catch {}
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([inst.closed, new Promise<void>((resolve) => {
      watchdog = setTimeout(() => {
        try { if (inst.child.exitCode === null && inst.child.signalCode === null) inst.child.kill("SIGKILL"); } catch {}
        resolve();
      }, 2_000);
    })]);
    clearTimeout(watchdog);
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.workers.keys(), ...this.stopping.keys()].map((id) => this.stopPlugin(id)));
  }
}
