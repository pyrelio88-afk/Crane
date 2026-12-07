/**
 * MCP stdio transport (newline-delimited JSON-RPC on a child process; logs on stderr), the shared MCP error type and the
 * transport interface. Split out of mcp.ts (BX-P01/BX-P04) so that file stays within its size ratchet.
 * - BX-P01: the server runs in its own process group; close / crash / Crane exit stop the whole group (Windows: taskkill /T).
 * - BX-P04: a stdout line (one message) is capped at MCP_MAX_LINE_BYTES; a server that exceeds it is broken and stopped.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { McpServerConfig } from "./types.ts";

export class McpError extends Error {
  code?: number;
  data?: unknown;
  httpStatus?: number;
  constructor(message: string, o: { code?: number; data?: unknown; httpStatus?: number } = {}) {
    super(message);
    Object.assign(this, o);
  }
}

export const expand = (v: string) => v.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, n) => process.env[n] ?? "");
export const cancelled = () => Object.assign(new Error("cancelled"), { name: "AbortError" });

export interface Transport {
  request(method: string, params: any, o: { timeoutMs: number; signal?: AbortSignal; name?: string; extraHeaders?: Record<string, string> }): Promise<any>;
  notify(method: string, params?: any): Promise<void>;
  close(): Promise<void>;
  alive(): boolean;
}

/** BX-P04: the longest stdout line (one JSON-RPC message) a stdio server may send before it is treated as broken. */
const MCP_MAX_LINE_BYTES = 16 * 1024 * 1024;

/**
 * BX-P01: a stdio server runs in its own process group (POSIX `detached`), so wrappers (`sh -c`, npx, uvx, docker) and
 * helpers it starts are stopped with it. Groups still alive are SIGKILLed when the Crane process exits.
 */
const liveGroups = new Set<number>();
let groupExitHook = false;
function signalGroup(pid: number | undefined, sig: NodeJS.Signals) {
  if (!pid) return;
  if (process.platform === "win32") {
    try { spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true, timeout: 5_000 }); } catch { /* gone */ }
    return;
  }
  try { process.kill(-pid, sig); } catch { /* group gone */ }
}
function trackGroup(pid: number | undefined) {
  if (!pid || process.platform === "win32") return;
  liveGroups.add(pid);
  if (!groupExitHook) {
    groupExitHook = true;
    process.once("exit", () => { for (const g of liveGroups) try { process.kill(-g, "SIGKILL"); } catch { /* gone */ } });
  }
}
/** TERM the whole group now, KILL whatever is left a moment later. */
function endGroup(pid: number | undefined, graceMs = 1_000) {
  if (!pid) return;
  signalGroup(pid, "SIGTERM");
  if (process.platform === "win32") return;
  setTimeout(() => { signalGroup(pid, "SIGKILL"); liveGroups.delete(pid); }, graceMs).unref();
}

export class StdioTransport implements Transport {
  child: ChildProcessWithoutNullStreams;
  private next = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private dead = false;
  private closing?: Promise<void>;
  private buf: Buffer[] = [];
  private bufLen = 0;
  stderr = "";
  onExit?: (msg: string) => void;

  constructor(cfg: McpServerConfig, env: Record<string, string>, cwd: string) {
    this.child = spawn(cfg.command!, (cfg.args ?? []).map(expand), {
      cwd: cfg.cwd ? expand(cfg.cwd) : cwd, env, stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32", windowsHide: true,
    });
    trackGroup(this.child.pid);
    this.child.stdin.on("error", () => {});
    this.child.stderr.on("data", (d) => { this.stderr = (this.stderr + d).slice(-4000); });
    this.child.stdout.on("data", (d: Buffer) => this.onData(d));
    this.child.on("error", (e) => this.die(`could not start: ${e.message}`));
    this.child.on("exit", (code, sig) => {
      // BX-P01: a crashed (or exited) server's helpers go with it.
      if (!this.closing) endGroup(this.child.pid);
      this.die(`server exited (${sig ?? `code ${code}`})`);
    });
  }

  private die(why: string) {
    if (this.dead) return;
    this.dead = true;
    const msg = `${why}${this.stderr.trim() ? `: ${this.stderr.trim().split("\n").slice(-3).join(" | ")}` : ""}`;
    for (const p of this.pending.values()) p.reject(new McpError(msg));
    this.pending.clear();
    this.buf = []; this.bufLen = 0;
    this.onExit?.(msg);
  }

  /** BX-P04: newline-delimited messages with a size cap (readline kept an unterminated line in memory without bound). */
  private onData(chunk: Buffer) {
    if (this.dead) return;
    let start = 0;
    for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, start)) {
      const part = chunk.subarray(start, nl);
      start = nl + 1;
      if (this.bufLen + part.length > MCP_MAX_LINE_BYTES) return this.overflow();
      const line = this.bufLen ? Buffer.concat([...this.buf, part]).toString("utf8") : part.toString("utf8");
      this.buf = []; this.bufLen = 0;
      this.onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
      if (this.dead) return;
    }
    if (start < chunk.length) {
      const rest = chunk.subarray(start);
      if (this.bufLen + rest.length > MCP_MAX_LINE_BYTES) return this.overflow();
      this.buf.push(rest); this.bufLen += rest.length;
    }
  }

  private overflow() {
    this.buf = []; this.bufLen = 0;
    this.child.stdout.removeAllListeners("data");
    this.child.stdout.destroy();
    signalGroup(this.child.pid, "SIGKILL");
    this.die(`protocol error: the server wrote more than ${MCP_MAX_LINE_BYTES / 1048576} MB on stdout without a newline`);
  }

  alive() { return !this.dead && !this.closing; }

  private send(msg: any) {
    if (!this.alive()) throw new McpError("server is not running");
    this.child.stdin.write(JSON.stringify(msg) + "\n");
  }

  private onLine(line: string) {
    let msg: any;
    try { msg = JSON.parse(line); } catch { return; } // not a JSON-RPC message: ignore
    if (msg && msg.method && msg.id !== undefined) {
      // A legacy server asking us something (ping, roots, sampling…): answer ping, decline the rest.
      if (!this.alive()) return;
      if (msg.method === "ping") this.send({ jsonrpc: "2.0", id: msg.id, result: {} });
      else this.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Crane does not support ${msg.method}` } });
      return;
    }
    if (msg?.id === undefined || msg.method) return; // notifications (progress, logs): ignored
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.error) p.reject(new McpError(msg.error.message ?? "error", { code: msg.error.code, data: msg.error.data }));
    else p.resolve(msg.result);
  }

  request(method: string, params: any, o: { timeoutMs: number; signal?: AbortSignal }): Promise<any> {
    if (o.signal?.aborted) return Promise.reject(cancelled());
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const done = (fn: () => void) => { clearTimeout(timer); o.signal?.removeEventListener("abort", onAbort); fn(); };
      const cancel = (reason: string) => {
        if (!this.pending.delete(id)) return;
        try { this.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason } }); } catch {}
      };
      const timer = setTimeout(() => { cancel("timeout"); done(() => reject(new McpError(`${method} timed out after ${Math.round(o.timeoutMs / 1000)}s`, { code: -1 }))); }, o.timeoutMs);
      const onAbort = () => { cancel("cancelled by the user"); done(() => reject(cancelled())); };
      o.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, { resolve: (v) => done(() => resolve(v)), reject: (e) => done(() => reject(e)) });
      try { this.send({ jsonrpc: "2.0", id, method, params }); } catch (e: any) { this.pending.delete(id); done(() => reject(e)); }
    });
  }

  async notify(method: string, params?: any) { this.send({ jsonrpc: "2.0", method, ...(params ? { params } : {}) }); }

  close() {
    if (this.closing) return this.closing;
    this.closing = this.endProcess();
    return this.closing;
  }

  /**
   * BX-P01: stdin EOF first (most servers exit on it), then the whole process group is signalled whether or not the
   * server itself already left — its children never see the EOF. A server that ignores both is SIGKILLed.
   */
  private async endProcess() {
    const pid = this.child.pid;
    const running = () => this.child.exitCode === null && this.child.signalCode === null;
    if (this.dead || !running()) { endGroup(pid); return; }
    const exited = new Promise<void>((r) => this.child.once("exit", () => r()));
    const wait = (ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); exited.then(() => { clearTimeout(t); r(); }); });
    try { this.child.stdin.end(); } catch {}
    await wait(1_000);
    signalGroup(pid, "SIGTERM");
    if (running()) await wait(2_000);
    if (running()) { signalGroup(pid, "SIGKILL"); try { this.child.kill("SIGKILL"); } catch {} await exited; }
    endGroup(pid); // TERM again (harmless) and KILL what is left in a moment
  }
}
