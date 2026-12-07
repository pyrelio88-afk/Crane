import { createHash } from "node:crypto";
import { join } from "node:path";
import { McpManager } from "./mcp.ts";
import type { McpServerConfig, RoleConfig } from "./types.ts";
import { McpPins } from "./security/mcp-pins.ts";
import { readSecrets, writeSecrets } from "./security/secret-store.ts";
import { registerSecret } from "./security/redact.ts";
import { assertEgress } from "./security/net.ts";

const problem = (message: string) => Object.assign(new Error(message), { status: 400 });
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));

/** BX-P02: a member's room MCP servers stay up between its turns; closed after this long without a turn. */
const ROOM_MCP_IDLE_MS = 10 * 60_000;
/** BX-P03: a room server whose start failed is not tried again (on every member turn) before this. */
const ROOM_MCP_RETRY_MS = 5 * 60_000;
/** BX-P03: rooms wait at most this long for a server to start (a role's own servers keep 20 s); a config may set its own. */
const ROOM_MCP_STARTUP_MS = 10_000;

type Held = { manager: McpManager; room: string; users: number; timer?: ReturnType<typeof setTimeout> };

export class RoomMcp {
  private home: string;
  private file: string;
  /** BX-P02: one manager per room + member + effective config, reused across turns (servers keep their state). */
  private held = new Map<string, Held>();

  constructor(home: string) {
    this.home = home;
    this.file = join(home, "secrets", "room-mcp.json");
  }

  private read(id: string): Record<string, McpServerConfig> {
    const value = readSecrets(this.file)[id];
    return value ? JSON.parse(value) : {};
  }

  list(id: string) {
    return Object.entries(this.read(id)).map(([name, config]) => ({
      name, transport: config.url ? "http" : "stdio", enabled: config.enabled !== false,
    }));
  }

  change(id: string, body: Record<string, unknown>) {
    const state = readSecrets(this.file);
    const current = this.read(id);
    if (typeof body.remove === "string") delete current[body.remove];
    else if (body.dsBot !== undefined) {
      if (!record(body.dsBot)) throw problem("invalid DS Bot configuration");
      const port = Number(body.dsBot.port ?? 8797);
      const token = typeof body.dsBot.token === "string" ? body.dsBot.token.trim() : "";
      if (!Number.isInteger(port) || port < 1024 || port > 65535 || !token || /\s/.test(token)) throw problem("valid port and DS Bot client token required");
      // BotArk v0.14.1 DS Bot Streamable HTTP configuration (MIT).
      current["ds-bot"] = { url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: `Bearer ${token}` }, permission: "ask" };
    } else {
      if (!record(body.mcpServers)) throw problem("mcpServers must be a JSON object");
      for (const [name, raw] of Object.entries(body.mcpServers)) {
        if (!/^[a-zA-Z0-9][\w-]{0,31}$/.test(name) || !record(raw)) throw problem("invalid MCP server name or configuration");
        const url = typeof raw.url === "string" ? raw.url.trim() : "";
        const command = typeof raw.command === "string" ? raw.command.trim() : "";
        if (Boolean(url) === Boolean(command)) throw problem("provide one of an MCP URL or command");
        if (url) {
          const parsed = new URL(url);
          if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) throw problem("invalid MCP server URL");
        }
        if (raw.args !== undefined && (!Array.isArray(raw.args) || raw.args.some((arg) => typeof arg !== "string"))) throw problem("invalid MCP args");
        const secrets = (value: unknown) => {
          if (value === undefined) return undefined;
          if (!record(value) || Object.values(value).some((entry) => typeof entry !== "string")) throw problem("invalid MCP headers or environment");
          return value as Record<string, string>;
        };
        current[name] = {
          ...(url ? { url, headers: secrets(raw.headers) } : { command, args: raw.args as string[] | undefined, env: secrets(raw.env) }),
          enabled: raw.enabled !== false, permission: "ask", timeoutMs: 60_000,
        };
      }
    }
    if (Object.keys(current).length > 32) throw problem("a room supports up to 32 MCP servers");
    writeSecrets(this.file, { ...state, [id]: JSON.stringify(current) });
    void this.drop(id); // the next turn starts the servers as configured now
    return this.list(id);
  }

  open(id: string, role: RoleConfig) {
    const configs = this.read(id);
    if (!Object.keys(configs).length) return undefined;
    const allowed: string[] = [];
    for (const [name, config] of Object.entries(configs)) {
      if (!config.url) continue;
      const url = new URL(config.url);
      const port = url.port || (url.protocol === "https:" ? "443" : "80");
      try {
        assertEgress(role.network, url);
        allowed.push(`${url.hostname}:${port}`);
      } catch { delete configs[name]; }
    }
    for (const config of Object.values(configs)) config.startupTimeoutMs ??= ROOM_MCP_STARTUP_MS;
    const workspace = role.workspace ?? this.home;
    const key = `${id}\u0000${role.id}\u0000${createHash("sha256").update(JSON.stringify([configs, workspace, allowed, role.permissions ?? null])).digest("hex")}`;
    let held = this.held.get(key);
    if (!held) {
      // A member whose config (or workspace / egress) changed gets a new manager; its old one goes.
      for (const [k, h] of this.held) if (k.startsWith(`${id}\u0000${role.id}\u0000`)) void this.release(k, h);
      const manager = new McpManager(configs, {
        id: `room-${id}`, workspace, permissions: role.permissions,
        egress: { mode: "allowlist", allow: allowed },
        pins: new McpPins(join(this.home, "state", `mcp-pins-room-${id}.json`)),
      });
      for (const secret of manager.secretValues()) registerSecret(secret, `room-mcp:${id}`);
      held = { manager, room: id, users: 0 };
      this.held.set(key, held);
    }
    held.manager.rearm(ROOM_MCP_RETRY_MS);
    held.users++;
    this.idleTimer(key, held);
    return held.manager;
  }

  /** A member turn that opened `manager` ended: its servers stay up, and close after ROOM_MCP_IDLE_MS without a turn. */
  leave(manager: McpManager) {
    for (const [key, h] of this.held) if (h.manager === manager) { h.users = Math.max(0, h.users - 1); this.idleTimer(key, h); }
  }

  private idleTimer(key: string, h: Held) {
    if (h.timer) clearTimeout(h.timer);
    h.timer = setTimeout(() => { if (h.users > 0) this.idleTimer(key, h); else void this.release(key, h); }, ROOM_MCP_IDLE_MS);
    h.timer.unref?.();
  }

  private release(key: string, h: Held) {
    if (this.held.get(key) !== h) return Promise.resolve();
    this.held.delete(key);
    if (h.timer) clearTimeout(h.timer);
    return h.manager.closeAll().catch(() => {});
  }

  /** Close a room's servers (room deleted, its MCP config changed). */
  async drop(id: string) {
    await Promise.all([...this.held].filter(([, h]) => h.room === id).map(([k, h]) => this.release(k, h)));
  }

  /** Close every room server (Crane.close). */
  async closeAll() {
    await Promise.all([...this.held].map(([k, h]) => this.release(k, h)));
  }

}
