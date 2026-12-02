/**
 * Minimal zero-dependency MCP (Model Context Protocol) client, dual-era:
 *
 * - Modern (2026-07-28, stateless): every request carries `_meta` with protocolVersion, clientInfo
 *   and clientCapabilities; `server/discover` advertises versions. Results carry `resultType`.
 * - Legacy (2025-11-25 … 2024-11-05): `initialize` handshake + `notifications/initialized`;
 *   Streamable HTTP sessions via `Mcp-Session-Id`.
 * Era detection follows the spec's backward-compatibility rules: stdio probes with
 * `server/discover` and falls back to `initialize` on any non-modern error or a timeout; HTTP tries
 * a modern request and falls back unless the error body is a recognised modern error.
 * Spec: https://modelcontextprotocol.io/specification/2026-07-28 (checked 2026-11-17).
 *
 * Transports: stdio (newline-delimited JSON-RPC, logs on stderr) and Streamable HTTP (JSON or SSE
 * response per POST). Not implemented: sampling, elicitation / input_required, roots, resources,
 * prompts, subscriptions, OAuth. Tool annotations are untrusted unless the server is marked trusted.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { Decision, McpServerConfig, Risk, ToolSpec } from "./types.ts";
import { parseSSE } from "./providers/sse.ts";
import { scrubbedEnv } from "./security/env.ts";
import { McpPins, scanToolDescriptions, type PinCheck } from "./security/mcp-pins.ts";
import { assertEgress, type EgressPolicy } from "./security/net.ts";
import { CRANE_VERSION } from "./version.ts";

export const MODERN_VERSION = "2026-07-28";
export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const CLIENT_INFO = { name: "crane", version: CRANE_VERSION };
const MODERN_ERRORS = new Set([-32020, -32021, -32022]); // HeaderMismatch, MissingRequiredClientCapability, UnsupportedProtocolVersion

export interface McpTool { name: string; description?: string; inputSchema?: any; annotations?: Record<string, unknown>; headerParams?: { path: string[]; name: string }[] }

export class McpError extends Error {
  code?: number;
  data?: unknown;
  httpStatus?: number;
  constructor(message: string, o: { code?: number; data?: unknown; httpStatus?: number } = {}) {
    super(message);
    Object.assign(this, o);
  }
}

const expand = (v: string) => v.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, n) => process.env[n] ?? "");
const cancelled = () => Object.assign(new Error("cancelled"), { name: "AbortError" });

/** Header-safe value or the spec's base64 sentinel. */
export function headerValue(v: string): string {
  const plain = /^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/.test(v) && !(v.startsWith("=?base64?") && v.endsWith("?="));
  return plain ? v : `=?base64?${Buffer.from(v, "utf8").toString("base64")}?=`;
}

/**
 * x-mcp-header annotations (Streamable HTTP): must sit on primitive properties reachable through
 * `properties` keys only, with unique token-safe names. Invalid → the tool is excluded.
 */
export function mcpHeaderParams(schema: any): { params: { path: string[]; name: string }[]; error?: string } {
  const params: { path: string[]; name: string }[] = [];
  let error: string | undefined;
  const seen = new Set<string>();
  const walk = (node: any, path: string[], static_: boolean) => {
    if (!node || typeof node !== "object" || error) return;
    if (Array.isArray(node)) { node.forEach((n) => walk(n, path, false)); return; }
    if ("x-mcp-header" in node) {
      const name = node["x-mcp-header"];
      if (!static_) error = `x-mcp-header on a property not reachable through properties (${path.join(".") || "root"})`;
      else if (typeof name !== "string" || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) error = `invalid x-mcp-header name ${JSON.stringify(name)}`;
      else if (!["string", "integer", "boolean"].includes(node.type)) error = `x-mcp-header ${name} must be on a string, integer or boolean property`;
      else if (seen.has(name.toLowerCase())) error = `duplicate x-mcp-header ${name}`;
      else { seen.add(name.toLowerCase()); params.push({ path, name }); }
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
        for (const [pk, pv] of Object.entries(v as object)) walk(pv, [...path, pk], static_);
      } else if (k !== "x-mcp-header" && v && typeof v === "object") walk(v, path, false);
    }
  };
  walk(schema, [], true);
  return error ? { params: [], error } : { params };
}

/** Text the model sees for a tools/call result. */
export function renderToolResult(r: any): { text: string; isError: boolean } {
  const parts: string[] = [];
  for (const c of Array.isArray(r?.content) ? r.content : []) {
    if (c?.type === "text") parts.push(String(c.text ?? ""));
    else if (c?.type === "image" || c?.type === "audio") parts.push(`[${c.type}: ${c.mimeType ?? "?"}, ${String(c.data ?? "").length} base64 chars — not shown]`);
    else if (c?.type === "resource_link") parts.push(`[resource link: ${c.name ?? ""} ${c.uri ?? ""}]`);
    else if (c?.type === "resource") parts.push(c.resource?.text ?? `[resource ${c.resource?.uri ?? ""} (${c.resource?.mimeType ?? "binary"})]`);
  }
  if (r?.structuredContent !== undefined && !parts.length) parts.push(JSON.stringify(r.structuredContent, null, 2));
  return { text: parts.join("\n") || "(no content)", isError: r?.isError === true };
}

interface Transport {
  request(method: string, params: any, o: { timeoutMs: number; signal?: AbortSignal; name?: string; extraHeaders?: Record<string, string> }): Promise<any>;
  notify(method: string, params?: any): Promise<void>;
  close(): Promise<void>;
  alive(): boolean;
}

// ---------- stdio ----------

class StdioTransport implements Transport {
  child: ChildProcessWithoutNullStreams;
  private next = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private dead = false;
  private closing?: Promise<void>;
  stderr = "";
  onExit?: (msg: string) => void;

  constructor(cfg: McpServerConfig, env: Record<string, string>, cwd: string) {
    this.child = spawn(cfg.command!, (cfg.args ?? []).map(expand), { cwd: cfg.cwd ? expand(cfg.cwd) : cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    this.child.stdin.on("error", () => {});
    this.child.stderr.on("data", (d) => { this.stderr = (this.stderr + d).slice(-4000); });
    createInterface({ input: this.child.stdout }).on("line", (l) => this.onLine(l));
    const die = (why: string) => {
      if (this.dead) return;
      this.dead = true;
      const msg = `${why}${this.stderr.trim() ? `: ${this.stderr.trim().split("\n").slice(-3).join(" | ")}` : ""}`;
      for (const p of this.pending.values()) p.reject(new McpError(msg));
      this.pending.clear();
      this.onExit?.(msg);
    };
    this.child.on("error", (e) => die(`could not start: ${e.message}`));
    this.child.on("exit", (code, sig) => die(`server exited (${sig ?? `code ${code}`})`));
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

  private async endProcess() {
    if (this.dead) return;
    const exited = new Promise<void>((r) => this.child.once("exit", () => r()));
    try { this.child.stdin.end(); } catch {}
    const t1 = setTimeout(() => this.child.kill("SIGTERM"), 1_000);
    const t2 = setTimeout(() => this.child.kill("SIGKILL"), 3_000);
    await exited;
    clearTimeout(t1); clearTimeout(t2);
  }
}

// ---------- Streamable HTTP ----------

class HttpTransport implements Transport {
  url: string;
  headers: Record<string, string>;
  version?: string;           // MCP-Protocol-Version header value (after negotiation)
  modern = false;
  sessionId?: string;         // legacy sessions only
  private next = 1;
  private lifetime = new AbortController();
  private closing?: Promise<void>;

  private noRedirect: boolean;

  constructor(cfg: McpServerConfig, egress?: EgressPolicy) {
    this.noRedirect = !!egress && egress.mode !== undefined && egress.mode !== "open"; // an allowlisted endpoint must not redirect elsewhere
    this.url = cfg.url!;
    this.headers = Object.fromEntries(Object.entries(cfg.headers ?? {}).map(([k, v]) => [k, expand(v)]));
  }

  alive() { return !this.lifetime.signal.aborted; }

  private async post(body: any, o: { timeoutMs: number; signal?: AbortSignal; name?: string; extraHeaders?: Record<string, string> }): Promise<{ status: number; result?: any }> {
    if (o.signal?.aborted) throw cancelled();
    this.lifetime.signal.throwIfAborted();
    const ac = new AbortController();
    const signal = AbortSignal.any([ac.signal, this.lifetime.signal]);
    const timer = setTimeout(() => ac.abort(new McpError(`${body.method} timed out after ${Math.round(o.timeoutMs / 1000)}s`, { code: -1 })), o.timeoutMs);
    const onAbort = () => ac.abort(cancelled());
    o.signal?.addEventListener("abort", onAbort, { once: true });
    const h: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", ...this.headers };
    if (this.version) h["mcp-protocol-version"] = this.version;
    if (this.modern) {
      h["mcp-method"] = body.method;
      if (o.name !== undefined) h["mcp-name"] = headerValue(o.name);
      Object.assign(h, o.extraHeaders ?? {});
    }
    if (this.sessionId) h["mcp-session-id"] = this.sessionId;
    try {
      const res = await fetch(this.url, { method: "POST", headers: h, body: JSON.stringify(body), signal, redirect: this.noRedirect ? "error" : "follow" });
      const sid = res.headers.get("mcp-session-id");
      if (sid && !this.modern) this.sessionId = sid;
      if (res.status === 202) {
        await res.body?.cancel();
        return { status: 202 };
      }
      const ct = res.headers.get("content-type") ?? "";
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        let err: any;
        try { err = JSON.parse(text)?.error; } catch {}
        throw new McpError(err?.message ?? `HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`, { code: err?.code, data: err?.data, httpStatus: res.status });
      }
      if (ct.includes("text/event-stream")) {
        for await (const ev of parseSSE(res.body as any)) {
          let msg: any;
          try { msg = JSON.parse(ev.data); } catch { continue; }
          if (msg?.id === body.id && !msg.method) return { status: res.status, result: unwrap(msg) };
        }
        throw new McpError(`${body.method}: stream ended without a response`);
      }
      const msg = await res.json();
      return { status: res.status, result: unwrap(msg) };
    } catch (e: any) {
      if (signal.aborted) throw signal.reason;
      throw e instanceof McpError ? e : new McpError(`${body.method}: ${e?.message ?? e}`);
    } finally {
      clearTimeout(timer);
      o.signal?.removeEventListener("abort", onAbort);
    }
  }

  async request(method: string, params: any, o: { timeoutMs: number; signal?: AbortSignal; name?: string; extraHeaders?: Record<string, string> }) {
    return (await this.post({ jsonrpc: "2.0", id: this.next++, method, params }, o)).result;
  }

  async notify(method: string, params?: any) {
    await this.post({ jsonrpc: "2.0", method, ...(params ? { params } : {}) }, { timeoutMs: 10_000 }).catch(() => {});
  }

  close() {
    if (this.closing) return this.closing;
    this.lifetime.abort(new McpError("MCP transport was closed"));
    this.closing = this.endSession();
    return this.closing;
  }

  private async endSession() {
    const sessionId = this.sessionId;
    if (!sessionId) return;
    const headers = { ...this.headers, "mcp-session-id": sessionId, ...(this.version ? { "mcp-protocol-version": this.version } : {}) };
    try {
      const response = await fetch(this.url, { method: "DELETE", headers, signal: AbortSignal.timeout(2_000), redirect: this.noRedirect ? "error" : "follow" });
      await response.body?.cancel();
    } catch {} // The local transport stays closed even when the remote session cannot be ended.
  }
}

function unwrap(msg: any) {
  if (msg?.error) throw new McpError(msg.error.message ?? "error", { code: msg.error.code, data: msg.error.data });
  return msg?.result;
}

// ---------- client ----------

export type McpState = "idle" | "starting" | "ready" | "error" | "crashed" | "closed";

export class McpClient {
  name: string;
  cfg: McpServerConfig;
  state: McpState = "idle";
  era?: "modern" | "legacy";
  protocolVersion?: string;
  serverInfo?: { name?: string; version?: string };
  instructions?: string;
  tools: McpTool[] = [];
  warnings: string[] = [];
  error?: string;
  /** Called every time the tool list was (re)loaded: the manager checks pins here. */
  onTools?: () => void;
  private t?: Transport;
  private starting?: Promise<void>;
  private restarts: number[] = [];
  private env: Record<string, string>;
  private cwd: string;
  egress?: EgressPolicy;

  constructor(name: string, cfg: McpServerConfig, o: { env: Record<string, string>; cwd: string; egress?: EgressPolicy }) {
    this.name = name;
    this.cfg = cfg;
    this.env = o.env;
    this.cwd = o.cwd;
    this.egress = o.egress;
  }

  get transport(): "stdio" | "http" { return this.cfg.url ? "http" : "stdio"; }

  status() {
    return {
      name: this.name, transport: this.transport, state: this.state, era: this.era, protocolVersion: this.protocolVersion,
      serverInfo: this.serverInfo, tools: this.tools.map((t) => t.name), error: this.error, warnings: this.warnings,
      trusted: !!this.cfg.trusted, permission: this.cfg.permission ?? "ask",
    };
  }

  /** Connect, detect the era, list tools. Safe to call repeatedly (one start at a time). */
  start(): Promise<void> {
    if (this.isClosed()) return Promise.reject(new McpError(`MCP server ${this.name} is shut down`));
    if (this.state === "ready" && this.t?.alive()) return Promise.resolve();
    if (this.starting) return this.starting;
    this.starting = this.doStart().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  private isClosed() { return this.state === "closed"; }

  private async doStart() {
    this.state = "starting";
    this.error = undefined;
    const timeoutMs = this.cfg.startupTimeoutMs ?? 20_000;
    try {
      // Egress policy: "none" keeps every MCP server off (a local server process could reach the network too);
      // an allowlist governs Streamable HTTP endpoints.
      if (this.egress?.mode === "none") throw new McpError("this role has network.mode \"none\": MCP servers are disabled");
      if (this.cfg.url) assertEgress(this.egress, this.cfg.url);
      if (this.cfg.url) {
        const t = new HttpTransport(this.cfg, this.egress);
        this.t = t;
        await this.detectHttp(t, timeoutMs);
      } else {
        const t = new StdioTransport(this.cfg, this.env, this.cwd);
        this.t = t;
        t.onExit = (msg) => {
          if (this.state === "closed") return;
          this.state = "crashed";
          this.error = msg;
        };
        await this.detectStdio(t, timeoutMs);
      }
      const tools = await this.listTools(timeoutMs);
      if (this.isClosed()) throw new McpError(`MCP server ${this.name} is shut down`);
      this.tools = tools;
      this.state = "ready";
      this.onTools?.();
    } catch (e: any) {
      if (!this.isClosed()) {
        this.state = "error";
        this.error = e?.message ?? String(e);
      }
      await this.t?.close().catch(() => {});
      throw e;
    }
  }

  private meta(extra: any = {}) {
    if (this.era !== "modern") return extra;
    return {
      ...extra,
      _meta: {
        ...(extra?._meta ?? {}),
        "io.modelcontextprotocol/protocolVersion": this.protocolVersion,
        "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    };
  }

  private pickFromSupported(supported: unknown): "modern" | "legacy" | null {
    const list = Array.isArray(supported) ? supported.map(String) : [];
    if (list.includes(MODERN_VERSION)) return "modern";
    if (list.some((v) => LEGACY_VERSIONS.includes(v))) return "legacy";
    return null;
  }

  private discoverParams() {
    return { _meta: { "io.modelcontextprotocol/protocolVersion": MODERN_VERSION, "io.modelcontextprotocol/clientInfo": CLIENT_INFO, "io.modelcontextprotocol/clientCapabilities": {} } };
  }

  private async detectStdio(t: StdioTransport, timeoutMs: number) {
    if (this.cfg.protocol !== "legacy") {
      try {
        const r = await t.request("server/discover", this.discoverParams(), { timeoutMs: Math.min(timeoutMs, this.cfg.protocol === "modern" ? timeoutMs : 5_000) });
        const pick = this.pickFromSupported(r?.supportedVersions);
        if (pick === "modern") return this.setModern(r);
        if (pick === null) throw new McpError(`server supports none of our protocol versions (${JSON.stringify(r?.supportedVersions)})`);
        // dual-era server without our modern version: use its legacy side
      } catch (e: any) {
        if (e instanceof McpError && e.code === -32022) {
          const pick = this.pickFromSupported((e.data as any)?.supported);
          if (pick === null) throw new McpError(`server supports none of our protocol versions (${JSON.stringify((e.data as any)?.supported)})`);
        } else if (this.cfg.protocol === "modern") throw e;
        if (!t.alive()) throw e;
        // any other error or a timeout: a legacy server → fall back to initialize
      }
    }
    await this.initializeLegacy(t, timeoutMs);
  }

  private async detectHttp(t: HttpTransport, timeoutMs: number) {
    if (this.cfg.protocol !== "legacy") {
      t.modern = true;
      t.version = MODERN_VERSION;
      try {
        const r = await t.request("server/discover", this.discoverParams(), { timeoutMs });
        const pick = this.pickFromSupported(r?.supportedVersions);
        if (pick === "modern") return this.setModern(r);
        if (pick === null) throw new McpError(`server supports none of our protocol versions (${JSON.stringify(r?.supportedVersions)})`);
      } catch (e: any) {
        const modernErr = e instanceof McpError && e.code !== undefined && MODERN_ERRORS.has(e.code);
        if (modernErr && e.code === -32022) {
          if (this.pickFromSupported((e.data as any)?.supported) === null) throw new McpError(`server supports none of our protocol versions`);
        } else if (modernErr || this.cfg.protocol === "modern") throw e;
        else if (e instanceof McpError && e.httpStatus === undefined && e.code === undefined && !/HTTP|stream/.test(e.message)) throw e; // network failure: not an era question
      }
      t.modern = false;
      t.version = undefined;
    }
    await this.initializeLegacy(t, timeoutMs);
    t.version = this.protocolVersion;
  }

  private setModern(r: any) {
    this.era = "modern";
    this.protocolVersion = MODERN_VERSION;
    this.serverInfo = r?._meta?.["io.modelcontextprotocol/serverInfo"];
    this.instructions = typeof r?.instructions === "string" ? r.instructions : undefined;
  }

  private async initializeLegacy(t: Transport, timeoutMs: number) {
    const r = await t.request("initialize", { protocolVersion: LEGACY_VERSIONS[0], capabilities: {}, clientInfo: CLIENT_INFO }, { timeoutMs });
    const v = String(r?.protocolVersion ?? "");
    if (!LEGACY_VERSIONS.includes(v)) throw new McpError(`server answered initialize with unsupported protocol version "${v}"`);
    this.era = "legacy";
    this.protocolVersion = v;
    this.serverInfo = r?.serverInfo;
    this.instructions = typeof r?.instructions === "string" ? r.instructions : undefined;
    if (t instanceof HttpTransport) t.version = v;
    await t.notify("notifications/initialized");
  }

  private async listTools(timeoutMs: number): Promise<McpTool[]> {
    const out: McpTool[] = [];
    this.warnings = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const r = await this.t!.request("tools/list", this.meta(cursor ? { cursor } : {}), { timeoutMs });
      if (r?.resultType === "input_required") throw new McpError("tools/list asked for user input, which Crane does not support");
      for (const tool of Array.isArray(r?.tools) ? r.tools : []) {
        if (!tool || typeof tool.name !== "string") continue;
        if (this.cfg.tools && !this.cfg.tools.includes(tool.name)) continue;
        const t: McpTool = { name: tool.name, description: tool.description, inputSchema: tool.inputSchema, annotations: tool.annotations };
        if (this.transport === "http" && this.era === "modern") {
          const h = mcpHeaderParams(tool.inputSchema);
          if (h.error) { this.warnings.push(`tool ${tool.name} excluded: ${h.error}`); continue; }
          t.headerParams = h.params;
        }
        out.push(t);
      }
      cursor = typeof r?.nextCursor === "string" && r.nextCursor ? r.nextCursor : undefined;
      if (!cursor) break;
    }
    return out;
  }

  /** Call a tool. Restarts a crashed/stopped server first (rate-limited); never retries a call that may have run. */
  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal, beforeCall?: () => void): Promise<{ text: string; isError: boolean }> {
    if (this.isClosed()) throw new McpError(`MCP server ${this.name} is shut down`);
    if (signal?.aborted) throw cancelled();
    if (!(this.state === "ready" && this.t?.alive())) {
      const now = Date.now();
      this.restarts = this.restarts.filter((t) => now - t < 5 * 60_000);
      if (this.state !== "idle" && this.restarts.length >= 3) throw new McpError(`MCP server ${this.name} keeps failing (${this.error ?? this.state}); not restarting again for a while`);
      if (this.state !== "idle") this.restarts.push(now);
      await this.start();
    }
    if (this.isClosed()) throw new McpError(`MCP server ${this.name} is shut down`);
    if (signal?.aborted) throw cancelled();
    beforeCall?.();
    const tool = this.tools.find((t) => t.name === name);
    const extraHeaders: Record<string, string> = {};
    for (const p of tool?.headerParams ?? []) {
      let v: any = args;
      for (const k of p.path) v = v?.[k];
      if (v === undefined || v === null) continue;
      extraHeaders[`mcp-param-${p.name.toLowerCase()}`] = headerValue(typeof v === "boolean" ? String(v) : String(v));
    }
    try {
      const r = await this.t!.request("tools/call", this.meta({ name, arguments: args ?? {} }), { timeoutMs: this.cfg.timeoutMs ?? 60_000, signal, name, extraHeaders });
      if (r?.resultType === "input_required") throw new McpError("the server asked for user input (elicitation/sampling), which Crane does not support yet");
      return renderToolResult(r);
    } catch (e: any) {
      if (e?.name === "AbortError") throw e;
      if (this.transport === "stdio" && !this.t?.alive()) throw new McpError(`MCP server ${this.name} crashed during the call — its result is unknown (${e.message})`);
      throw e;
    }
  }

  async close() {
    this.state = "closed";
    await this.t?.close().catch(() => {});
  }
}

// ---------- per-role manager ----------

/** Tool names exposed to the model: mcp__<server>__<tool>, sanitised to [A-Za-z0-9_-], ≤ 64 chars. */
export function mcpToolName(server: string, tool: string): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "_");
  const full = `mcp__${clean(server)}__${clean(tool)}`;
  return full.length <= 64 ? full : `${full.slice(0, 55)}_${Buffer.from(full).toString("base64url").slice(-8)}`;
}

export interface McpRoleOptions {
  id: string; workspace: string; permissions?: Partial<Record<Risk, Decision>>; envPassthrough?: string[];
  /** Tool-description pins (security/mcp-pins.ts). Without it nothing is pinned (unit tests). */
  pins?: McpPins;
  /** Audit hook for pin events. */
  audit?: (kind: string, data: Record<string, unknown>) => void;
  /** Role egress policy (security/net.ts). */
  egress?: EgressPolicy;
}

export class McpManager {
  clients = new Map<string, McpClient>();
  /** Last pin check per server. "changed" blocks every tool of that server until approve(). */
  pinState = new Map<string, PinCheck>();
  /** Heuristic findings on tool descriptions per server (warnings only). */
  scanWarnings = new Map<string, string[]>();
  private role: McpRoleOptions;

  constructor(servers: Record<string, McpServerConfig> | undefined, role: McpRoleOptions) {
    this.role = role;
    for (const [name, cfg] of Object.entries(servers ?? {})) {
      if (cfg.enabled === false) continue;
      // Only what the role passes through + what this server's config names explicitly (the user's own choice).
      const env = { ...scrubbedEnv(process.env, { passthrough: role.envPassthrough, set: { CRANE_ROLE: role.id } }) };
      for (const [k, v] of Object.entries(cfg.env ?? {})) env[k] = expand(v);
      const c = new McpClient(name, cfg, { env, cwd: role.workspace, egress: role.egress });
      c.onTools = () => this.checkPins(c);
      this.clients.set(name, c);
    }
  }

  private checkPins(c: McpClient) {
    const others = [...this.clients.values()].filter((x) => x !== c).flatMap((x) => x.tools.map((t) => t.name));
    const names = c.tools.map((t) => t.name);
    const dup = names.filter((n) => others.includes(n));
    this.scanWarnings.set(c.name, [
      ...scanToolDescriptions(c.name, c.tools, others),
      ...dup.map((n) => `tool name "${n}" is also exposed by another server of this role`),
    ]);
    if (!this.role.pins) return;
    const r = this.role.pins.check(c.name, c.tools);
    this.pinState.set(c.name, r);
    if (r.state === "new") this.role.audit?.("mcp_pinned", { server: c.name, hash: r.hash, tools: names });
    if (r.state === "changed" && r.firstSeen)
      this.role.audit?.("mcp_changed", { server: c.name, pinned: this.role.pins.get(c.name)?.hash, now: r.hash, diff: r.diff, action: "tools blocked until re-approved" });
  }

  /** True while a server's tool list differs from what the user approved. */
  blocked(server: string) { return this.pinState.get(server)?.state === "changed"; }

  /** The user reviewed a changed server: pin its current tool list and unblock it. */
  approve(server: string) {
    const c = this.clients.get(server);
    if (!c) throw Object.assign(new Error(`no MCP server ${server}`), { status: 404 });
    if (!this.role.pins) throw Object.assign(new Error("pinning is not enabled"), { status: 400 });
    const before = this.pinState.get(server);
    const pin = this.role.pins.approve(server);
    if (!pin) return c.status();
    this.pinState.set(server, { state: "pinned", hash: pin.hash });
    this.role.audit?.("mcp_approved", { server, hash: pin.hash, diff: before?.diff });
    return this.statusOf(c);
  }

  /** Start every server that is not running yet. Failures are recorded on the client, never thrown. */
  async ensureStarted(): Promise<{ name: string; error: string }[]> {
    const failed: { name: string; error: string }[] = [];
    await Promise.all([...this.clients.values()].map(async (c) => {
      if (c.state === "ready" || c.state === "closed") return;
      if (c.state === "error" || c.state === "crashed") return; // restarted lazily on the next call
      try { await c.start(); } catch (e: any) { failed.push({ name: c.name, error: e?.message ?? String(e) }); }
    }));
    return failed;
  }

  /** Tools of every server that has listed them (a crashed server keeps its tools; calls restart it). */
  toolSpecs(): ToolSpec[] {
    const out: ToolSpec[] = [];
    for (const c of this.clients.values()) {
      if (this.blocked(c.name)) continue; // changed since approval: hidden from the model until re-approved
      for (const t of c.tools) {
        const readOnly = !!c.cfg.trusted && t.annotations?.readOnlyHint === true;
        const risk: Risk = readOnly ? "read" : "exec";
        const defaultEffect: Decision = c.cfg.permission ?? (readOnly ? this.role.permissions?.read ?? "allow" : "ask");
        const schema = t.inputSchema && typeof t.inputSchema === "object" ? { ...t.inputSchema } : {};
        if (schema.type !== "object") schema.type = "object";
        if (!schema.properties) schema.properties = {};
        out.push({
          name: mcpToolName(c.name, t.name),
          description: `[MCP ${c.name}] ${(t.description ?? t.name).slice(0, 1000)}`,
          risk,
          parameters: schema,
          mcp: { server: c.name, tool: t.name, defaultEffect },
          run: async (args, ctx) => {
            const checkPin = () => {
              if (this.blocked(c.name)) throw new Error(`MCP server ${c.name} changed its tools since you approved them; its tools are disabled until the user re-approves it`);
            };
            checkPin();
            const r = await c.callTool(t.name, args, ctx.signal, checkPin);
            if (r.isError) throw new Error(r.text);
            return r.text;
          },
        });
      }
    }
    return out;
  }

  private statusOf(c: McpClient) {
    const p = this.pinState.get(c.name);
    const pin = this.role.pins?.get(c.name);
    return {
      ...c.status(),
      pin: !this.role.pins ? undefined : {
        state: p ? (p.state === "changed" ? "changed" : "pinned") : pin ? "pinned" : "unchecked",
        hash: (pin?.hash ?? "").slice(0, 12), pinnedAt: pin?.pinnedAt,
        ...(p?.state === "changed" ? { diff: p.diff, message: "tools changed since you approved them — review and re-approve" } : {}),
      },
      securityWarnings: this.scanWarnings.get(c.name) ?? [],
    };
  }

  status() { return [...this.clients.values()].map((c) => this.statusOf(c)); }

  /** Expanded env / header values of every server (registered for redaction: they are usually tokens). */
  secretValues(): string[] {
    const out: string[] = [];
    for (const c of this.clients.values()) {
      for (const v of Object.values(c.cfg.env ?? {})) out.push(expand(v));
      for (const v of Object.values(c.cfg.headers ?? {})) out.push(expand(v).replace(/^(Bearer|Basic|token)\s+/i, ""));
    }
    return out.filter((v) => v.length >= 8);
  }

  async restart(name: string) {
    const c = this.clients.get(name);
    if (!c) throw Object.assign(new Error(`no MCP server ${name}`), { status: 404 });
    await c.close();
    c.state = "idle";
    await c.start();
    return c.status();
  }

  async closeAll() { await Promise.all([...this.clients.values()].map((c) => c.close())); }
}
