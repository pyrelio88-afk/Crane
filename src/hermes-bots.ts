import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { writeJsonAtomic } from "./fs/atomic.ts";
import type { BotRegistry } from "./bots.ts";
import { parseSSE } from "./providers/sse.ts";
import { isLocalMagpieGateway, MAGPIE_GATEWAY_DISABLED } from "./profiles.ts";
import { redactText, registerSecret } from "./security/redact.ts";
import { readSecrets, writeSecrets } from "./security/secret-store.ts";
import { existsSync, readFileSync, renameSync } from "node:fs";

type Row = Record<string, unknown>;
type Event = (event: Row) => void;
type Connection = { baseUrl: string; model?: string; sessionId?: string; defaultSessionId?: string; rooms?: Record<string, string> };
type Approval = { id: string; runId: string; command: string; description: string };
const hidden = new Set(["token", "key", "headers", "env", "config", "authorization", "secret", "body"]);

function records(value: unknown): Row[] {
  return Array.isArray(value) ? value.filter((row): row is Row => Boolean(row && typeof row === "object" && !Array.isArray(row))) : [];
}

function list(value: unknown, keys: string[]): Row[] {
  if (Array.isArray(value)) return records(value);
  if (!value || typeof value !== "object") return [];
  for (const key of keys) if (Array.isArray((value as Row)[key])) return records((value as Row)[key]);
  return [];
}

function identifier(input: unknown): string {
  if (typeof input !== "string" || !input.trim() || input.length > 220 || /[\u0000-\u001f]/.test(input)) {
    throw Object.assign(new Error("invalid Hermes identifier"), { status: 400 });
  }
  return input.trim();
}

function endpoint(value: unknown): string {
  let url: URL;
  try { url = new URL(String(value)); } catch { throw Object.assign(new Error("invalid Hermes API URL"), { status: 400 }); }
  const local = ["localhost", "[::1]", "127.0.0.1"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) || url.username || url.password || url.search || url.hash) {
    throw Object.assign(new Error("use HTTPS or loopback HTTP for the Hermes API"), { status: 400 });
  }
  return url.href.replace(/\/+$/, "").replace(/\/v1$/, "");
}

/** Native session SSE and decision mapping adapted from BotArk v0.14.1 (MIT). */
export class HermesBots {
  private file: string;
  private secrets: string;
  private bots: BotRegistry;
  private connections: Record<string, Connection>;
  private runs = new Map<string, { controller: AbortController; runId?: string; sessionId?: string; approvals: Map<string, Approval> }>();
  /** Bots deleted while a turn ran: the remote stop still in flight, so a late "stop" waits for it instead of 404. */
  private removing = new Map<string, Promise<void>>();
  /** Set when hermes-bots.json could not be read at start: the file was moved aside and connections start empty. */
  loadProblem?: string;

  constructor(home: string, bots: BotRegistry) {
    this.bots = bots;
    this.file = join(home, "hermes-bots.json");
    this.secrets = join(home, "secrets", "hermes-bots.json");
    this.connections = this.load();
    bots.onRemoved.push((id) => this.remove(id));
  }

  /** A truncated or hand-broken file must not stop Crane from starting: keep it as .corrupt-<time>, start with no connections. */
  private load(): Record<string, Connection> {
    if (!existsSync(this.file)) return {};
    let data: any;
    try { data = JSON.parse(readFileSync(this.file, "utf8")); } catch (problem) { data = problem; }
    const connections = data && typeof data === "object" && !(data instanceof Error) ? data.connections ?? {} : undefined;
    if (connections && typeof connections === "object" && !Array.isArray(connections)) return connections;
    const backup = `${this.file}.corrupt-${Date.now()}`;
    try { renameSync(this.file, backup); } catch { /* left in place; the next save replaces it */ }
    this.loadProblem = `Hermes 连接配置损坏，已另存为 ${backup}，需要重新连接 Hermes API`;
    return {};
  }

  isConfigured(bot: string) { return Object.hasOwn(this.connections, bot); }
  isRunning(bot: string) { return this.runs.has(bot); }

  configuration(bot: string) {
    const account = this.isConfigured(bot) ? this.connections[bot] : undefined;
    return account ? { baseUrl: account.baseUrl, model: account.model, sessionId: account.sessionId } : undefined;
  }

  /** The Bot was deleted: stop its turn here and on the Hermes server, then forget its connection and API key. */
  remove(id: string) {
    const run = this.runs.get(id), account = this.isConfigured(id) ? this.connections[id] : undefined, key = readSecrets(this.secrets)[id];
    if (this.isConfigured(id)) {
      const { [id]: _gone, ...rest } = this.connections;
      writeJsonAtomic(this.file, { version: 1, connections: rest });
      this.connections = rest;
    }
    if (key !== undefined) { const { [id]: _key, ...others } = readSecrets(this.secrets); writeSecrets(this.secrets, others); }
    if (!run) return;
    this.runs.delete(id);
    const stopping = (async () => {
      try {
        if (run.runId && account) await this.request(account.baseUrl, key ?? "", `/v1/runs/${encodeURIComponent(run.runId)}/stop`, { method: "POST", signal: AbortSignal.timeout(4500) });
      } catch { /* the local turn is aborted either way */ } finally { run.controller.abort(); }
    })();
    this.removing.set(id, stopping);
    void stopping.finally(() => { if (this.removing.get(id) === stopping) this.removing.delete(id); });
  }

  private persist(bot: string, state: Connection) {
    if (!this.bots.get(bot)) return; // deleted meanwhile (a session created as the Bot was removed must not bring it back)
    const next = { ...this.connections, [bot]: state };
    writeJsonAtomic(this.file, { version: 1, connections: next });
    this.connections = next;
  }

  private checkBot(id: string) {
    const bot = this.bots.get(id);
    if (!bot || bot.presetId !== "hermes") throw Object.assign(new Error("Hermes bot not found"), { status: 404 });
    if (bot.hasProxy) throw Object.assign(new Error("remove the browser proxy before using the Hermes API connection"), { status: 409 });
    return bot;
  }

  private access(id: string) {
    this.checkBot(id);
    const account = this.isConfigured(id) ? this.connections[id] : undefined;
    if (!account) throw Object.assign(new Error("connect the Hermes API server in the Bot inspector"), { status: 409 });
    const key = readSecrets(this.secrets)[id];
    if (key) registerSecret(key);
    return { account, key };
  }

  private async request(base: string, key: string, path: string, init: RequestInit = {}) {
    if (isLocalMagpieGateway(base, this.bots.userHome)) throw Object.assign(new Error(MAGPIE_GATEWAY_DISABLED), { status: 400 });
    const response = await fetch(base + path, {
      ...init, redirect: "error", signal: init.signal ?? AbortSignal.timeout(12_000),
      headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw Object.assign(new Error(`Hermes ${response.status} · ${path.split("?")[0]}`), { status: response.status });
    }
    return response;
  }

  async configure(id: string, body: Row) {
    this.checkBot(id);
    if (this.isRunning(id)) throw Object.assign(new Error("stop the current Hermes turn before changing its connection"), { status: 409 });
    const baseUrl = endpoint(body.baseUrl);
    const existing = this.isConfigured(id) ? this.connections[id] : undefined;
    const key = typeof body.apiKey === "string" ? body.apiKey.trim() : existing?.baseUrl === baseUrl ? readSecrets(this.secrets)[id] || "" : "";
    if (key) registerSecret(key);
    const res = await this.request(baseUrl, key, "/v1/models");
    await res.body?.cancel();
    if (this.isRunning(id) || existing !== (this.isConfigured(id) ? this.connections[id] : undefined)) {
      throw Object.assign(new Error("the Hermes connection changed while verifying credentials"), { status: 409 });
    }
    const model = typeof body.model === "string" && body.model.trim() ? identifier(body.model) : undefined;
    writeSecrets(this.secrets, { ...readSecrets(this.secrets), [id]: key });
    this.persist(id, { ...(existing?.baseUrl === baseUrl ? existing : {}), baseUrl, model });
    return this.configuration(id);
  }

  async inspect(id: string) {
    const { account, key } = this.access(id);
    const read = async (path: string, keys: string[]) => {
      try {
        const result = await (await this.request(account.baseUrl, key, path)).json();
        return list(result, keys).map((row) => Object.fromEntries(Object.entries(row)
          .filter(([name, value]) => !hidden.has(name.toLowerCase()) && (typeof value === "string" || typeof value === "number" || typeof value === "boolean"))
          .map(([name, value]) => [name, typeof value === "string" ? redactText(value).slice(0, 600) : value])));
      } catch (problem) {
        if (typeof problem === "object" && problem && "status" in problem && [404, 405, 501].includes(Number(problem.status))) return undefined;
        throw problem;
      }
    };
    const [models, sessions, skills, toolsets, jobs] = await Promise.all([
      read("/v1/models", ["data", "models"]),
      read("/api/sessions?limit=70", ["sessions", "data"]),
      read("/v1/skills", ["skills", "data"]),
      read("/v1/toolsets", ["toolsets", "data"]),
      read("/api/jobs?include_disabled=true", ["jobs", "data"]),
    ]);
    return {
      configuration: this.configuration(id), models, sessions, skills, toolsets, jobs, ...(this.loadProblem ? { warning: this.loadProblem } : {}),
      approvals: [...(this.runs.get(id)?.approvals.values() ?? [])], running: this.isRunning(id),
    };
  }

  async history(id: string, overrideSessionId?: string) {
    const { account, key } = this.access(id);
    const sessionId = overrideSessionId ?? account.sessionId;
    if (!sessionId) return [];
    const data = await (await this.request(account.baseUrl, key, `/api/sessions/${encodeURIComponent(sessionId)}/messages`)).json();
    return list(data, ["messages", "data"]).flatMap((row, index) => {
      if (row.role !== "user" && row.role !== "assistant") return [];
      const content = row.content ?? row.text;
      const text = typeof content === "string" ? content : records(content).map((part) => typeof part.text === "string" ? part.text : "").filter(Boolean).join("\n");
      return text ? [{ id: String(row.id ?? index), type: row.role, text: redactText(text), ts: Number(row.created_at) || index }] : [];
    });
  }

  private async newSession(bot: string, state: Connection, key: string, scope?: string) {
    const data = await (await this.request(state.baseUrl, key, "/api/sessions", {
      method: "POST", body: JSON.stringify({ source: "api_server", ...(state.model ? { model: state.model } : {}) }),
    })).json() as Row;
    const row = (data.session && typeof data.session === "object" ? data.session : data) as Row;
    const sessionId = identifier(row.id ?? row.session_id);
    this.persist(bot, scope ? { ...state, rooms: { ...state.rooms, [scope]: sessionId } } : { ...state, sessionId, defaultSessionId: sessionId });
    return sessionId;
  }

  async action(id: string, body: Row) {
    const removing = body.action === "stop" ? this.removing.get(id) : undefined;
    if (removing) { await removing; return { ok: true, configuration: undefined }; }
    const { account, key } = this.access(id);
    const requestedSession = typeof body.sessionId === "string" && body.sessionId.trim() ? identifier(body.sessionId) : undefined;
    if (body.action === "approve") {
      const run = this.runs.get(id);
      if (requestedSession && run?.sessionId && run.sessionId !== requestedSession) {
        throw Object.assign(new Error("approval belongs to another Hermes session"), { status: 409 });
      }
      const approval = run?.approvals.get(identifier(body.id));
      if (!approval) throw Object.assign(new Error("approval is no longer pending"), { status: 404 });
      const choice = body.allow === true ? "once" : "deny";
      await this.request(account.baseUrl, key, `/v1/runs/${encodeURIComponent(approval.runId)}/approval`, {
        method: "POST", body: JSON.stringify({ choice, request_id: approval.id }),
      });
      run?.approvals.delete(approval.id);
    } else if (body.action === "stop") {
      const run = this.runs.get(id);
      if (run) {
        if (requestedSession && run.sessionId && run.sessionId !== requestedSession) {
          throw Object.assign(new Error("active run belongs to another Hermes session"), { status: 409 });
        }
        try {
          if (run.runId) await this.request(account.baseUrl, key, `/v1/runs/${encodeURIComponent(run.runId)}/stop`, { method: "POST", signal: AbortSignal.timeout(4500) });
        } finally { run.controller.abort(); }
      }
    } else if (body.action === "job-pause" || body.action === "job-resume" || body.action === "job-run") {
      await this.request(account.baseUrl, key, `/api/jobs/${encodeURIComponent(identifier(body.id))}/${body.action.slice(4)}`, { method: "POST" });
    } else {
      if (this.isRunning(id)) throw Object.assign(new Error("stop the current Hermes turn before changing the session"), { status: 409 });
      if (body.action === "new-session") await this.newSession(id, account, key);
      else if (body.action === "session") {
        const sessionId = identifier(body.id);
        const res = await this.request(account.baseUrl, key, `/api/sessions/${encodeURIComponent(sessionId)}/messages`);
        await res.body?.cancel();
        this.persist(id, { ...account, sessionId });
      } else throw Object.assign(new Error("unknown Hermes action"), { status: 400 });
    }
    return { ok: true, configuration: this.configuration(id) };
  }

  async send(id: string, text: string, opts: { model?: string; scope?: string; sessionId?: string; signal?: AbortSignal; emit?: Event } = {}) {
    const { account, key } = this.access(id);
    if (this.isRunning(id)) throw Object.assign(new Error("Hermes is already answering"), { status: 409 });
    const owner = { controller: new AbortController(), approvals: new Map<string, Approval>(), runId: undefined as string | undefined, sessionId: undefined as string | undefined };
    this.runs.set(id, owner);
    const signal = AbortSignal.any([owner.controller.signal, AbortSignal.timeout(600_000), ...(opts.signal ? [opts.signal] : [])]);
    try {
      const requestedSession = typeof opts.sessionId === "string" && opts.sessionId.trim() ? identifier(opts.sessionId) : undefined;
      const existing = requestedSession ?? (opts.scope ? account.rooms?.[opts.scope] : account.sessionId || account.defaultSessionId);
      const sessionId = existing || await this.newSession(id, account, key, opts.scope);
      owner.sessionId = sessionId;
      signal.throwIfAborted();
      let response: Response;
      try {
        response = await this.request(account.baseUrl, key, `/api/sessions/${encodeURIComponent(sessionId)}/chat/stream`, {
          method: "POST", body: JSON.stringify({ message: text, ...(opts.model || account.model ? { model: opts.model || account.model } : {}) }),
          headers: { accept: "text/event-stream", "x-hermes-session-key": `crane-${id}-${sessionId}` }, signal,
        });
      } catch (err: any) {
        if (requestedSession && Number(err?.status ?? 0) === 404) {
          throw Object.assign(new Error(`目标 Hermes 会话「${sessionId}」不存在，请切换或新建会话`), { status: 404 });
        }
        throw err;
      }
      opts.emit?.({ type: "accepted", sessionId });
      if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) throw new Error("Hermes session stream unavailable");
      const reader = response.body.getReader();
      async function* chunks() {
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            yield chunk.value;
          }
        } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      }
      let result = "", completed = false;
      for await (const frame of parseSSE(chunks())) {
        if (frame.data === "[DONE]") { completed = true; break; }
        let data: Row;
        try { data = JSON.parse(frame.data) as Row; } catch { continue; }
        if (!data || typeof data !== "object") continue;
        const type = frame.event === "message" ? data.type : frame.event;
        if (typeof data.run_id === "string" && data.run_id !== owner.runId) {
          owner.runId = data.run_id;
          opts.emit?.({ type: "run_id", runId: data.run_id, sessionId });
        }
        if (type === "assistant.delta" && typeof data.delta === "string") {
          result += data.delta;
          opts.emit?.({ type: "delta", text: data.delta });
        } else if (type === "assistant.completed") {
          if (typeof data.content === "string") result = data.content;
          completed = true;
        } else if (type === "run.completed") completed = true;
        else if (type === "run.failed" || type === "error") throw new Error(redactText(String(data.message || data.error || "Hermes failed")));
        else if (type === "approval.request" && owner.runId) {
          const approval = {
            id: String(data.request_id ?? data.id ?? randomUUID()), runId: owner.runId,
            command: redactText(String(data.command ?? "")).slice(0, 2000), description: redactText(String(data.description ?? "")).slice(0, 500),
          };
          owner.approvals.set(approval.id, approval);
          opts.emit?.({ type: "approval", approval });
        } else if (typeof type === "string" && type.startsWith("tool.")) {
          opts.emit?.({ type: "tool", name: redactText(String(data.tool_name ?? "tool")), status: type.slice(5) });
        }
      }
      if (!completed) throw new Error("Hermes 已接收消息，连接在完成前断开。请刷新会话核对。");
      return result;
    } finally {
      if (this.runs.get(id) === owner) this.runs.delete(id);
    }
  }
}
