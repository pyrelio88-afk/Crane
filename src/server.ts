import { reviewerSettingsRoute, turnReviewRoute } from "./turn-review-route.ts";
import { projectDeleteRoute } from "./project-delete.ts";
import { allowBotRoute, botPoolBindingError, botPoolOptions, checkBotPatch, moveBotKeyToPool, usageRowNames } from "./bot-pool-routes.ts";
import { detectAgents, startLogin } from "./runtimes/external.ts";
import { SIWC } from "./providers/chatgpt.ts";
import { resolveProfileDir, validateExternalRuntime } from "./runtimes/catalog.ts";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { createServer as createTlsServer } from "node:https";
import { readFileSync, createReadStream, existsSync, readdirSync, statSync, writeFileSync, mkdirSync, unlinkSync } from "node:fs";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { join, dirname, extname, resolve, sep } from "node:path";
import { cleanImagePaths, MAX_IMAGES, MAX_IMAGE_BYTES, uploadName } from "./vision.ts";
import { fileURLToPath } from "node:url";
import { networkInterfaces, hostname, platform, release, arch, cpus, totalmem } from "node:os";
import type { Crane } from "./engine.ts";
import { DeviceStore, LocalSessions, type Device, pairCheckCode } from "./auth.ts";
import { writeJsonAtomic } from "./fs/atomic.ts";
import type { AnyEvent, SessionLog } from "./session.ts";
import { validateRules } from "./permissions.ts";
import { PRESETS } from "./providers/presets.ts";
import { makeProvider, proxiedFetch } from "./providers/index.ts";
import { BudgetError, parseSince } from "./usage.ts";
import { getMagpieSyncView, syncMagpieUsage } from "./magpie-usage.ts";
import { egoStatus, resetEgoStatus } from "./ego.ts";
import { readRelease } from "./changelog.ts";
import { presetList } from "./vault.ts";
import { safePath } from "./tools/workspace-path.ts";
import { importRoleCardReport, importDevaMarkdownCard, stripCardSecrets } from "./role.ts";
import { SettingsError, SettingsStore } from "./settings.ts";
import { expandCheckin, checkinRoster } from "./automations.ts";
import { securityStatus, hardenSecrets } from "./security/status.ts";
import { redactText } from "./security/redact.ts";
import { lockedCredentialStores, resetCraneLockedCredentials } from "./security/credential-reset.ts";
import { testPoolPluginAccount } from "./pool-plugin-test.ts";
import { ChannelManager } from "./channels/manager.ts";
import { VideoStudio } from "./video.ts";
import { discoverMagpieProviders, linkSharedCliConfig } from "./profiles.ts";
import { PluginCircuitBreakerError, type PluginKind } from "./plugins/registry.ts";
import { issueToThreadSpec } from "./forge.ts";
import { PLATFORM_BOT_PRESETS, type BotEffectiveNetwork, type BotRecord } from "./bots.ts";
import {
  BOT_SUBSCRIPTION_AGENTS,
  getBotComputeCapabilities,
  probeComputeHost,
  startBotSubscriptionLogin,
  validateBotComputeHost,
  validateBotRuntimeBinding,
  type BotCliProfileMode,
  type BotSubscriptionAgent,
} from "./bot-compute.ts";
import { assertCleanMemoryNote } from "./memory.ts";
import { applyBotArkDiscovery, discoverBotArkData } from "./botark-migrator.ts";
import { linkedBotAccounts, type BotAccount } from "./bot-accounts.ts";
import { parseExecutionSelection } from "./execution-selection.ts";
import { exportBotWorkspace, openBotWorkspace } from "./bot-workspace-archive.ts";
import { errorStatusOf, isPlainObject, writableJsonReply } from "./http-status.ts";
import { resetPoolHealth } from "./pool-reset.ts";
import { settleInterruptedDelivery } from "./bot-delivery.ts";
import { scopedWorktreeCwd } from "./worktree-cwd-scope.ts";
import { validateDiscardPath } from "./worktrees.ts";
import { readJsonBody, sseHead } from "./http-io.ts";
import { installShutdownSignals } from "./shutdown-signals.ts";

const UI_DIST_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "ui", "dist");
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".png": "image/png", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".map": "application/json", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".webp": "image/webp", ".ico": "image/x-icon", ".woff2": "font/woff2", ".woff": "font/woff", ".pdf": "application/pdf", ".mp3": "audio/mpeg", ".mp4": "video/mp4", ".txt": "text/plain; charset=utf-8" };

function ipv4Bytes(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  return nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? nums : null;
}

function addressPriority(name: string, addr: string, mac?: string): number {
  const b = ipv4Bytes(addr);
  if (!b) return 99;
  const isRfc1918 = b[0] === 10 || (b[0] === 172 && b[1] >= 16 && b[1] <= 31) || (b[0] === 192 && b[1] === 168);
  const isCgnat = b[0] === 100 && b[1] >= 64 && b[1] <= 127; // Tailscale / WireGuard CGNAT
  const isVirtualName = /^(vethernet|wsl|hyper-v|docker|br-|veth|flclash|clash|utun|tun|tap|vgate|virbr|vmnet)/i.test(name);
  const isZeroMac = !mac || mac === "00:00:00:00:00:00";
  if (isRfc1918 && !isVirtualName && !isZeroMac) return 0; // Physical LAN (Wi-Fi / Ethernet)
  if (isCgnat) return 1;                                   // Tailscale / VPN
  if (isRfc1918) return 2;                                 // Virtual RFC 1918
  return 3;
}

export function lanAddresses(): string[] {
  const seen = new Set<string>();
  const candidates: { addr: string; rank: number }[] = [];
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const iface of list ?? []) {
      if (!iface || iface.family !== "IPv4" || iface.internal) continue;
      const b = ipv4Bytes(iface.address);
      if (!b) continue;
      // Skip RFC 2544 benchmarking / TUN fake-IP (198.18.0.0/15) and APIPA link-local (169.254.0.0/16).
      if ((b[0] === 198 && (b[1] === 18 || b[1] === 19)) || (b[0] === 169 && b[1] === 254)) continue;
      candidates.push({ addr: iface.address, rank: addressPriority(name, iface.address, iface.mac) });
    }
  }
  candidates.sort((a, b) => a.rank - b.rank);
  const out: string[] = [];
  for (const c of candidates) {
    if (!seen.has(c.addr)) { seen.add(c.addr); out.push(c.addr); }
  }
  return out;
}

/** Write one session update as an SSE frame. Persisted updates carry `id:` so EventSource/our client resume with Last-Event-ID. */
function sseWrite(res: ServerResponse, e: AnyEvent | { type: "session_state"; running: boolean }) {
  if (res.destroyed || res.writableEnded) return false;
  const id = (e as any).id;
  return res.write(`${typeof id === "number" ? `id: ${id}\n` : ""}data: ${JSON.stringify(e)}\n\n`);
}

/** Browser-origin boundary, not authentication or a TLS guarantee. Never trust forwarded headers. */
function ownOrigin(req: IncomingMessage): boolean {
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string" && site.toLowerCase().split(",").some((s) => s.trim() === "cross-site")) return false;
  const value = req.headers.origin;
  if (value === undefined) return true; // CLI still needs the usual bearer token.
  const host = req.headers.host;
  if (typeof value !== "string" || !/^https?:\/\/[^/?#\\\s]+$/i.test(value) || !host || /[/\\@?#\s]/.test(host)) return false;
  try {
    const origin = new URL(value);
    // Use the Origin's http(s) scheme to normalize default ports: HTTPS may terminate at a proxy.
    const requested = new URL(`${origin.protocol}//${host}`);
    return !origin.username && !origin.password && origin.host === requested.host;
  } catch { return false; }
}

/**
 * A request made on this computer, directly: the socket peer is loopback, the Host is a loopback
 * name (blocks DNS rebinding), and no proxy header is present (a local reverse proxy may be
 * forwarding someone else's request; we never trust what it claims about the client).
 */
const LOOPBACK_PEER = /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1|::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/;
const PROXY_HEADERS = ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "forwarded", "via", "x-client-ip", "true-client-ip", "cf-connecting-ip"];
function clientAddress(req: IncomingMessage, trustedProxy = false): string {
  const peer = req.socket.remoteAddress ?? "?";
  if (!trustedProxy || !LOOPBACK_PEER.test(peer)) return peer;
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded !== "string") return peer;
  // The local reverse proxy must overwrite this header with its observed remote address.
  const candidate = forwarded.split(",").at(-1)?.trim() ?? "";
  return isIP(candidate) ? candidate : peer;
}
export function fromThisComputer(req: IncomingMessage): boolean {
  if (!LOOPBACK_PEER.test(req.socket.remoteAddress ?? "")) return false;
  if (PROXY_HEADERS.some((h) => req.headers[h] !== undefined)) return false;
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/i.test(req.headers.host ?? "");
}

/** Desktop launcher state: which process serves which port. Written atomically, removed on close. */
export const desktopStatePath = (home: string) => join(home, "state", "desktop.json");

/** The role file in rolesDir whose id matches (files may be named anything). */
function roleFile(crane: Crane, id: string): { path: string; raw: any } | null {
  if (!existsSync(crane.rolesDir)) return null;
  for (const f of readdirSync(crane.rolesDir).filter((f) => f.endsWith(".json"))) {
    const path = join(crane.rolesDir, f);
    try { const raw = JSON.parse(readFileSync(path, "utf8")); if (raw?.id === id) return { path, raw }; } catch {}
  }
  return null;
}

/** A path inside a role's workspace, or null when it would leave it. */
function inWorkspace(ws: string, rel: string | null): string | null {
  try { return safePath({ workspace: ws }, rel || "."); } catch { return null; }
}

/** Images the Files tab can show; served raw only on ?raw=1, with a locked-down CSP (an SVG never runs script). */
const IMAGE_MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml", ".avif": "image/avif", ".bmp": "image/bmp", ".ico": "image/x-icon" };
const IMAGE_MAX = 20_000_000;
const SKIP_DIRS = new Set([".git", "node_modules", ".crane"]);
/** The role's library: the newest files anywhere in its workspace (depth ≤ 6, ≤ 4000 entries looked at, no symlinks). */
function recentFiles(ws: string, limit: number): { path: string; size: number; mtime: number }[] {
  const out: { path: string; size: number; mtime: number }[] = [];
  const root = resolve(ws); let seen = 0;
  const walk = (dir: string, rel: string, depth: number) => {
    if (depth > 6 || seen > 4000) return;
    let list: import("node:fs").Dirent[] = [];
    try { list = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of list) {
      if (++seen > 4000) return;
      if (d.isSymbolicLink() || SKIP_DIRS.has(d.name)) continue;
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) walk(join(dir, d.name), r, depth + 1);
      else if (d.isFile()) { try { const st = statSync(join(dir, d.name)); out.push({ path: r, size: st.size, mtime: st.mtimeMs }); } catch { /* vanished */ } }
    }
  };
  walk(root, "", 0);
  return out.sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path)).slice(0, limit);
}
const TEXT_EXT = /\.(md|txt|json|jsonl|ts|tsx|js|mjs|cjs|py|go|rs|java|kt|c|h|cpp|cs|rb|php|sh|ps1|bat|toml|ya?ml|ini|cfg|csv|tsv|html|css|scss|svg|xml|sql|log|env\.example|gitignore)$/i;

export interface ServerOptions {
  port?: number; host?: string; devices?: DeviceStore; recover?: boolean; automations?: boolean;
  /** Connect the saved IM channels (频道) on start. Default true. */
  channels?: boolean;
  /** Desktop mode: on EADDRINUSE fall back to a random free port and record {pid, port, startedAt} in state/desktop.json. */
  desktop?: boolean;
  /** One-time secret the desktop launcher trades for its device token (POST /api/desktop/bootstrap). Desktop mode only. */
  desktopSecret?: string;
  /** Called after POST /api/shutdown has closed the server (the CLI exits the process here). */
  onShutdown?: () => void;
  /** `crane serve`: SIGTERM / SIGINT run shutdown() (BX-S04). Off for embedded servers (tests, Electron in-process). */
  handleSignals?: boolean;
  /** Serve HTTPS with this key/certificate (`--tls`). */
  tls?: { key: string; cert: string; fingerprint256?: string };
  /** Native clients only: do not expose the bundled browser UI or static assets. */
  apiOnly?: boolean;
  /** Trust X-Forwarded-For from a loopback HTTPS reverse proxy only (validated alongside bind host). */
  trustedProxy?: boolean;
}

export function startServer(crane: Crane, opts: ServerOptions = {}) {
  const timelineEpochs = new WeakMap<SessionLog, string>();
  const devices = opts.devices ?? new DeviceStore(crane.home);
  devices.migrateLegacy();
  const settings = new SettingsStore(crane.home);
  const videoStudio = new VideoStudio();
  const streams = new Map<string, Set<ServerResponse>>();
  const protectStream = (res: ServerResponse, deviceId: string) => {
    let responses = streams.get(deviceId);
    if (!responses) streams.set(deviceId, responses = new Set());
    responses.add(res);
    res.on("close", () => {
      responses!.delete(res);
      if (!responses!.size) streams.delete(deviceId);
    });
  };
  const closeDeviceStreams = (deviceId: string) => {
    for (const res of streams.get(deviceId) ?? []) res.end();
  };
  const eventBus = new Set<ServerResponse>();
  const broadcastEvent = (type: string, data: Record<string, unknown> = {}) => {
    if (!eventBus.size) return;
    const frame = `data: ${JSON.stringify({ type, at: Date.now(), ...data })}\n\n`;
    for (const res of [...eventBus]) {
      if (res.destroyed || res.writableEnded) { eventBus.delete(res); continue; }
      try { res.write(frame); } catch { eventBus.delete(res); }
    }
  };
  let unsubBus: (() => void) | undefined;
  let revocations: ReturnType<typeof setInterval> | undefined;
  let gatewayStart: Promise<unknown> | undefined;
  let scheduling = false;
  let recovered: ReturnType<Crane["recover"]> = [];
  const runAutomation = (a: { id?: string; role: string; sessionId: string; prompt: string }) => {
    // A lead check-in (主角汇报) gets the roster of the last day's conversations filled in at fire time.
    const text = expandCheckin(a.prompt, () => checkinRoster([...crane.agents.values()].flatMap((ag) => crane.sessions(ag.role.id).map((x) => ({
      role: ag.role.name || ag.role.id, title: x.title, updated: x.updated, running: x.running, pendingApprovals: x.pendingApprovals, auto: x.id.startsWith("auto-"),
    })))));
    const { promise } = crane.startTurn(a.role, a.sessionId, { text });
    broadcastEvent("turn_state", { roleId: a.role, sessionId: a.sessionId, running: true });
    // record how the run ended (done / passed / error) once the turn settles, after fire() marked it started
    promise.then((text) => {
      const done = [...crane.session(a.role, a.sessionId).since(0)].reverse().find((e: any) => e.type === "done") as any;
      setImmediate(() => { if (a.id) crane.automations.finish(a.id, { text, status: done?.status }); });
    }, (e) => setImmediate(() => { if (a.id) crane.automations.finish(a.id, { error: String(e?.message ?? e) }); }));
    promise.finally(() => {
      broadcastEvent("turn_state", { roleId: a.role, sessionId: a.sessionId, running: false });
      broadcastEvent("thread_updated", { kind: "dm", roleId: a.role, sessionId: a.sessionId });
    }).catch(() => {});
  };
  // 频道：外部聊天软件里的机器人，各自绑一个角色。没有配置就什么也不做。
  let channels: ChannelManager;
  const createChannels = () => new ChannelManager(crane.home, {
    roleExists: (id) => crane.agents.has(id),
    session: (roleId, sid) => crane.session(roleId, sid),
    isRunning: (roleId, sid) => crane.isRunning(roleId, sid),
    enqueue: (roleId, sid, text) => {
      const r = crane.enqueueMessage(roleId, sid, text, { steer: false });
      broadcastEvent("thread_updated", { kind: "dm", roleId, sessionId: sid });
      return r;
    },
    decide: (requestId, answer) => {
      const ok = crane.decide(requestId, answer);
      if (ok) broadcastEvent("approval_updated", { requestId, pendingApprovals: crane.pendingApprovals().length });
      return ok;
    },
    onChange: (id) => broadcastEvent("channel_updated", { channelId: id }),
    rooms: {
      exists: (id) => { try { crane.rooms.get(id); return true; } catch { return false; } },
      subscribe: (id, fn) => crane.rooms.subscribe(id, fn),
      post: (id, text) => { const r = crane.rooms.post(id, text); broadcastEvent("thread_updated", { kind: "room", roomId: id }); return r; },
      isRunning: (id) => crane.rooms.isRunning(id),
      roleName: (id) => crane.rooms.roleName(id),
    },
  });
  // Brute-force brakes on pairing: 5 failures per address and 20 overall per 10 minutes. The
  // address is the socket peer, never a forwarded header.
  let pairFails: number[] = [];
  const pairFailsByIp = new Map<string, number[]>();
  // Desktop bootstrap secret: kept only as a hash, single use, dropped after 5 wrong tries.
  let desktopSecret = opts.desktop && opts.desktopSecret && opts.desktopSecret.length >= 32 ? createHash("sha256").update(opts.desktopSecret).digest() : null;
  let desktopFails = 0;
  let shuttingDown = false;
  const botTurns = new Map<string, AbortController>();
  const botTurnKey = (bid: string, scope?: string) => (scope ? `${bid}::${scope}` : bid);
  const isBotRunning = (bid: string, scope?: string) => botTurns.has(botTurnKey(bid, scope));
  const isAnyBotRunning = (bid: string) => botTurns.has(bid) || [...botTurns.keys()].some((k) => k.startsWith(`${bid}::`));
  const resolveBotScope = (bid: string, sessionId?: string): string | undefined => {
    const clean = sessionId?.trim();
    if (!clean) return undefined;
    const rec = crane.bots.getSession(bid, clean);
    if (rec) return rec.scope;
    return crane.hermesBots.isConfigured(bid) ? undefined : `session:${clean}`;
  };

  const localSessions = new LocalSessions(devices); // LV-R10
  /** Bearer device token in the Authorization header. A one-time ticket is accepted only where allowTicket is set. */
  const authed = (req: IncomingMessage, url: URL, allowTicket = false): Device | null => {
    const h = req.headers.authorization?.replace(/^Bearer\s+/i, "");
    if (h) return localSessions.touch(devices.verify(h));
    if (allowTicket) return devices.useTicket(url.searchParams.get("ticket"));
    return null;
  };

  const json = (res: ServerResponse, code: number, body: unknown) => {
    const reply = writableJsonReply(code, body); // BC-01: never hand writeHead a vendor/plugin code
    res.writeHead(reply.status, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(reply.body));
  };

  /** Any JSON body (`{}` when empty). Routes that take a non-object body (webhooks, role duplicate, session fork) use this. */
  const readJson = (req: IncomingMessage, limit?: number): Promise<any> => readJsonBody(req, limit);

  /** A JSON object body; `null`, arrays and scalars are a 400, not an internal TypeError further down (BC-13). */
  const readBody = async (req: IncomingMessage): Promise<any> => {
    const body = await readJson(req);
    if (!isPlainObject(body)) throw Object.assign(new Error("body must be a JSON object"), { status: 400 });
    return body;
  };

  /** Stream a session's updates: replay after `since`, then live; `untilDone` ends the response at the turn's `done`. */
  const streamSession = (req: IncomingMessage, res: ServerResponse, roleId: string, sid: string, since: number, untilDone: boolean, deviceId: string, reportState = false) => {
    const log = crane.session(roleId, sid);
    let closed = false;
    let unsub = () => {};
    let hb: ReturnType<typeof setInterval> | undefined;
    let done: ReturnType<typeof setImmediate> | undefined;
    const finish = () => {
      if (closed) return;
      closed = true;
      clearInterval(hb);
      clearImmediate(done);
      unsub();
      req.off("aborted", finish);
      res.off("close", finish);
      res.off("finish", finish);
      if (!res.destroyed && !res.writableEnded) res.end();
    };
    req.once("aborted", finish);
    res.once("close", finish);
    res.once("finish", finish);
    protectStream(res, deviceId);
    sseHead(res);
    if (res.destroyed || res.writableEnded) { finish(); return finish; }
    hb = setInterval(() => {
      res.write(": ping\n\n");
      if (res.destroyed || res.writableEnded) finish();
    }, 15_000);
    let sawLiveUser = !untilDone;
    unsub = log.subscribe((e) => {
      if (closed || done) return;
      sseWrite(res, e);
      if (res.destroyed || res.writableEnded) { finish(); return; }
      if (e.type === "user") sawLiveUser = true;
      if (untilDone && sawLiveUser && e.type === "done" && !done) done = setImmediate(finish);
    }, since);
    // subscribe replays synchronously before returning its unsubscribe function.
    if (closed) unsub();
    else if (reportState) sseWrite(res, { type: "session_state", running: crane.isRunning(roleId, sid) });
    return finish;
  };

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      let url: URL;
      try { url = new URL(req.url ?? "/", "http://x"); }
      catch { return json(res, 400, { error: "invalid URL" }); }
      const path = url.pathname;
      // ---- Crane Built-in Unified Gateway (`/v1/*` on main server port too) ----
      if (
        path === "/v1/models" ||
        path === "/v1/chat/completions" ||
        path === "/v1/messages" ||
        path === "/v1/responses"
      ) {
        const dev = authed(req, url, false);
        await crane.gateway.handleHttpRequest(req, res, { preAuthorized: Boolean(dev) });
        return;
      }
      // ---- static web UI (no secrets in it) ----
      if (!path.startsWith("/api/")) {
        if (opts.apiOnly) return json(res, 404, { error: "not found" });
        // frame-ancestors does not restrict the existing inline scripts/styles.
        res.setHeader("content-security-policy", "frame-ancestors 'none'");
        res.setHeader("x-content-type-options", "nosniff");
        res.setHeader("referrer-policy", "no-referrer");
        const useDist = existsSync(join(UI_DIST_DIR, "index.html"));
        if (!useDist) return json(res, 404, { error: "UI bundle not built (run npm run build:ui)" });
        const file = path === "/" ? "index.html" : path.slice(1);
        let full: string;
        try { full = safePath({ workspace: UI_DIST_DIR }, decodeURIComponent(file)); }
        catch { return json(res, 404, { error: "not found" }); }
        if (!existsSync(full) || !statSync(full).isFile()) return json(res, 404, { error: "not found" });
        const revalidate = file === "index.html" ? { "cache-control": "no-cache" } : {};
        res.writeHead(200, { "content-type": MIME[extname(full)] ?? "application/octet-stream", "x-content-type-options": "nosniff", ...revalidate });
        return res.end(readFileSync(full));
      }
      const parts = path.split("/").filter(Boolean).slice(1); // drop "api"
      const m = req.method ?? "GET";
      res.setHeader("cache-control", "no-store");
      res.setHeader("x-content-type-options", "nosniff");
      // Check the actual request Host, not the URL parsing base or X-Forwarded-*.
      // Reject before pairing/auth so cross-origin requests cannot consume a code or ticket.
      if (!ownOrigin(req)) return json(res, 403, { error: "cross-origin request forbidden" });

      // ---- 频道回调：飞书 / 通用 webhook 把事件推到这里。路径里的随机钥匙就是凭证，平台自己的校验再验一遍。 ----
      if (m === "POST" && parts[0] === "hooks" && parts[1] === "channels" && parts[2] && parts[3] && parts.length === 4) {
        // BX-S14: the path key is checked BEFORE the body is read (1 MB cap); an unknown channel or wrong key never buffers a byte
        const body = () => readJson(req, 1_000_000).catch((e) => Promise.reject(Object.assign(e, { webhookBody: true })));
        const r = await channels.webhook(parts[2], parts[3], body, req.headers).catch((e) => (e?.webhookBody ? { status: e.status === 413 ? 413 : 400, body: { error: "bad body" } } : Promise.reject(e)));
        return json(res, r.status, r.body);
      }

      // ---- liveness probe for the desktop launcher: says nothing beyond "a Crane answers here" ----
      if (m === "GET" && parts[0] === "ping" && parts.length === 1) return json(res, 200, { ok: true });

      // ---- desktop launcher bootstrap: one-time secret → the desktop device token ----
      if (m === "POST" && parts[0] === "desktop" && parts[1] === "bootstrap" && parts.length === 2) {
        // Not from a browser (no Origin / Fetch metadata), only from this computer, only while a secret is armed.
        const browser = req.headers.origin !== undefined || Object.keys(req.headers).some((h) => h.startsWith("sec-fetch-"));
        if (!desktopSecret || browser || !fromThisComputer(req)) return json(res, 403, { error: "desktop bootstrap is not available" });
        const { secret } = await readBody(req);
        const given = createHash("sha256").update(typeof secret === "string" ? secret : "").digest();
        if (!timingSafeEqual(given, desktopSecret)) {
          if (++desktopFails >= 5) desktopSecret = null;
          return json(res, 401, { error: "bad desktop secret" });
        }
        desktopSecret = null; // single use
        const r = devices.replaceDesktop();
        crane.audit.append("desktop_bootstrap", { deviceId: r.deviceId });
        return json(res, 200, r);
      }

      // ---- zero-code local loopback workbench session (same-origin local browser only, never LAN/proxy/API-only) ----
      if (m === "POST" && parts[0] === "local-session" && parts.length === 1) {
        if (opts.apiOnly || !fromThisComputer(req) || !req.headers.origin) {
          return json(res, 403, { error: "local auto-session is only available on this computer" });
        }
        const created = localSessions.create(); // LV-R10: several local clients at once; past the cap the least recently used goes
        return json(res, 200, { ok: true, token: created.token, deviceId: created.deviceId });
      }

      // ---- pairing: the only unauthenticated API for people ----
      if (m === "POST" && parts[0] === "pair" && parts.length === 1) {
        const now = Date.now();
        const ip = clientAddress(req, opts.trustedProxy);
        pairFails = pairFails.filter((t) => now - t < 10 * 60_000);
        const mine = (pairFailsByIp.get(ip) ?? []).filter((t) => now - t < 10 * 60_000);
        if (mine.length) pairFailsByIp.set(ip, mine); else pairFailsByIp.delete(ip);
        if (pairFails.length >= 20 || mine.length >= 5) return json(res, 429, { error: "too many pairing attempts, wait a few minutes" });
        const { code, name } = await readBody(req);
        const r = typeof code === "string" ? devices.redeem(code, typeof name === "string" ? name : "device", ip) : null;
        if (!r) {
          pairFails.push(now); mine.push(now); pairFailsByIp.set(ip, mine);
          if (pairFailsByIp.size > 1000) pairFailsByIp.delete(pairFailsByIp.keys().next().value!);
          return json(res, 401, { error: "pairing code is invalid, used or expired" });
        }
        crane.audit.append("device_paired", { deviceId: r.deviceId, ip: ip.replace(/^::ffff:/, "") });
        return json(res, 200, { ...r, check: pairCheckCode(code, opts.tls?.fingerprint256) });
      }

      // SSE replay endpoint also accepts a one-time ?ticket= (for EventSource, which cannot send headers).
      const isEvents =
        m === "GET" &&
        ((parts[0] === "events" && parts.length === 1) ||
          (parts[0] === "roles" && parts[2] === "sessions" && parts[4] === "events") ||
          (parts[0] === "rooms" && parts[2] === "events" && parts.length === 3) ||
          (parts[0] === "terminals" && parts[2] === "events" && parts.length === 3));
      const device = authed(req, url, isEvents);
      if (!device) {
        res.setHeader("www-authenticate", 'Bearer realm="Crane Core"');
        return json(res, 401, { error: "bad or missing device token" });
      }

      if (m === "GET" && parts[0] === "events" && parts.length === 1) {
        sseHead(res);
        protectStream(res, device.id);
        eventBus.add(res);
        res.write(`data: ${JSON.stringify({ type: "ready", at: Date.now(), pendingApprovals: crane.pendingApprovals().length })}\n\n`);
        let hb: ReturnType<typeof setInterval> | undefined;
        const end = () => {
          if (hb) { clearInterval(hb); hb = undefined; }
          eventBus.delete(res);
        };
        hb = setInterval(() => {
          if (res.destroyed || res.writableEnded) { end(); return; }
          res.write(": ping\n\n");
        }, 15_000);
        hb.unref();
        req.once("aborted", end);
        res.once("close", end);
        res.once("finish", end);
        return;
      }

      // ---- saved video-production projects and review controls ----
      if (parts[0] === "roles" && parts[1] && parts[2] === "video" && parts[3] === "projects") {
        if (!crane.agents.has(parts[1])) return json(res, 404, { error: "role not found" });
        const agent = crane.agent(parts[1]);
        const workspace = agent.role.workspace!;
        if (parts.length === 4 && m === "GET") return json(res, 200, videoStudio.listProjects(workspace));
        if (parts.length === 4 && m === "POST") {
          try {
            const body = await readBody(req);
            const out = await videoStudio.execute("plan", body ?? {}, { roleId: parts[1], workspace, pool: agent.pool, net: agent.role.network });
            const pid = /VIDEO_PROJECT ([0-9a-f-]{36})/i.exec(out)?.[1];
            crane.audit.append("video_project_planned", { roleId: parts[1], projectId: pid, by: device.id });
            broadcastEvent("video_updated", { roleId: parts[1], projectId: pid });
            return json(res, 201, pid ? videoStudio.projectFor(workspace, pid) : { ok: true, output: out });
          } catch (e: any) { return json(res, e.status ?? 400, { error: e.message }); }
        }
        if (parts[4] && parts.length === 5 && m === "GET") {
          try { return json(res, 200, videoStudio.projectFor(workspace, parts[4])); }
          catch (e: any) { return json(res, e.status ?? 400, { error: e.message }); }
        }
        if (parts[4] && parts[5] === "edit" && parts.length === 6 && m === "POST") {
          try {
            const body = await readBody(req);
            await videoStudio.execute("edit", { ...(body ?? {}), projectId: parts[4] }, { roleId: parts[1], workspace, pool: agent.pool, net: agent.role.network });
            crane.audit.append("video_project_edited", { roleId: parts[1], projectId: parts[4], action: body?.action ?? "auto_assemble", by: device.id });
            broadcastEvent("video_updated", { roleId: parts[1], projectId: parts[4] });
            return json(res, 200, videoStudio.projectFor(workspace, parts[4]));
          } catch (e: any) { return json(res, e.status ?? 400, { error: e.message }); }
        }
        if (parts[4] && parts[5] === "optimize" && parts.length === 6 && m === "POST") {
          try {
            const body = await readBody(req);
            await videoStudio.execute("optimize", { ...(body ?? {}), projectId: parts[4] }, { roleId: parts[1], workspace, pool: agent.pool, net: agent.role.network });
            crane.audit.append("video_project_optimized", { roleId: parts[1], projectId: parts[4], action: body?.action ?? "optimize", by: device.id });
            broadcastEvent("video_updated", { roleId: parts[1], projectId: parts[4] });
            return json(res, 200, videoStudio.projectFor(workspace, parts[4]));
          } catch (e: any) { return json(res, e.status ?? 400, { error: e.message }); }
        }
        if (parts[4] && parts[5] === "review" && parts.length === 6 && m === "POST") {
          try {
            const body = await readBody(req);
            if (body?.approved !== true && body?.approved !== false) return json(res, 400, { error: "approved must be true or false" });
            if (typeof body?.assetId !== "string") return json(res, 400, { error: "assetId is required so approval is bound to the exact video reviewed" });
            const project = body.approved
              ? videoStudio.approve(workspace, parts[4], body.assetId, String(body.notes ?? ""))
              : videoStudio.reject(workspace, parts[4], body.assetId, String(body.notes ?? ""));
            crane.audit.append(body.approved ? "video_project_approved" : "video_project_changes_requested", { roleId: parts[1], projectId: project.id, by: device.id });
            broadcastEvent("video_updated", { roleId: parts[1], projectId: project.id });
            return json(res, 200, videoStudio.projectFor(workspace, project.id));
          } catch (e: any) { return json(res, e.status ?? 400, { error: e.message }); }
        }
        if (parts[4] && parts[5] === "assets" && parts[6] && parts.length === 7 && m === "GET") {
          try {
            const { path: file, asset } = videoStudio.assetPath(workspace, parts[4], parts[6]);
            const total = statSync(file).size;
            const commonHeaders = {
              "content-type": asset.mime,
              "content-disposition": `inline; filename="${asset.id}${extname(asset.file)}"`,
              "x-content-type-options": "nosniff",
              "cache-control": "private, no-store",
              "accept-ranges": "bytes",
            };
            const rangeHeader = req.headers.range;
            if (typeof rangeHeader === "string" && rangeHeader.trim()) {
              const rm = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
              if (!rm || (!rm[1] && !rm[2]) || total === 0) {
                res.writeHead(416, { "content-range": `bytes */${total}`, ...commonHeaders });
                return res.end();
              }
              let start: number, end: number;
              if (!rm[1]) {
                const suffix = Number(rm[2]);
                start = Math.max(0, total - suffix);
                end = total - 1;
              } else {
                start = Number(rm[1]);
                end = rm[2] ? Math.min(total - 1, Number(rm[2])) : total - 1;
              }
              if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= total || start > end) {
                res.writeHead(416, { "content-range": `bytes */${total}`, ...commonHeaders });
                return res.end();
              }
              res.writeHead(206, { ...commonHeaders, "content-range": `bytes ${start}-${end}/${total}`, "content-length": String(end - start + 1) });
              const stream = createReadStream(file, { start, end });
              stream.on("error", () => { if (!res.headersSent) json(res, 404, { error: "video asset missing" }); else res.destroy(); });
              return stream.pipe(res);
            }
            res.writeHead(200, { ...commonHeaders, "content-length": String(total) });
            const stream = createReadStream(file);
            stream.on("error", () => { if (!res.headersSent) json(res, 404, { error: "video asset missing" }); else res.destroy(); });
            return stream.pipe(res);
          } catch (e: any) { return json(res, e.status ?? 400, { error: e.message }); }
        }
      }

      // ---- graceful shutdown: this computer only, with a device token ----
      if (m === "POST" && parts[0] === "shutdown" && parts.length === 1) {
        if (!fromThisComputer(req)) return json(res, 403, { error: "shutdown is only accepted from this computer" });
        crane.audit.append("shutdown_requested", { by: device.id });
        res.once("finish", () => { void shutdown(); });
        return json(res, 202, { ok: true });
      }
      // ---- compact status for the desktop tray: which roles are working, how many approvals wait ----
      if (m === "GET" && parts[0] === "status" && parts.length === 1) {
        const runningRoles = new Set<string>();
        for (const a of crane.agents.values()) if (crane.sessions(a.role.id).some((s) => s.running)) runningRoles.add(a.role.id);
        for (const r of crane.rooms.list()) if (crane.rooms.isRunning(r.id)) for (const mm of r.members) runningRoles.add(mm);
        return json(res, 200, { runningRoles: [...runningRoles].sort(), pendingApprovals: crane.pendingApprovals().length });
      }

      // ---- the newest release (CHANGELOG.md next to the server), for the one-time update notice ----
      if (m === "GET" && parts[0] === "release" && parts.length === 1)
        return json(res, 200, readRelease(fileURLToPath(new URL("../CHANGELOG.md", import.meta.url))) ?? { version: null, highlights: [] });

      // ---- the machine the roles run on (role detail → 电脑). Signed-in devices only; nothing secret. ----
      if (m === "GET" && parts[0] === "host" && parts.length === 1)
        return json(res, 200, { name: hostname(), platform: platform(), release: release(), arch: arch(), node: process.version, cpus: cpus().length, memGB: Math.round(totalmem() / 2 ** 30) });

      // A local fixture marker is display-only; no accounts, routing, or credentials change.
      if (m === "GET" && parts[0] === "demo-environment" && parts.length === 1) return json(res, 200, { demo: existsSync(join(crane.home, "demo-environment.json")) });
      if (parts[0] === "reviewer" && parts.length === 1 && (m === "GET" || m === "PUT")) { const r = reviewerSettingsRoute(crane, m, m === "PUT" ? await readBody(req) : undefined); return json(res, r.status, r.body); }
      if (parts[0] === "settings" && parts.length === 1) {
        if (m === "GET") return json(res, 200, settings.read());
        if (m === "PATCH") {
          const body = await readBody(req);
          if (!body || Array.isArray(body) || typeof body !== "object" || Object.keys(body).some((key) => key !== "revision" && key !== "values"))
            return json(res, 400, { error: "expected revision and values" });
          const snapshot = settings.update(body.revision, body.values);
          crane.audit.append("settings_updated", { revision: snapshot.revision, by: device.id });
          broadcastEvent("settings_updated", { revision: snapshot.revision });
          return json(res, 200, snapshot);
        }
      }
      if (parts[0] === "security" && parts.length === 1 && m === "GET") return json(res, 200, securityStatus(crane.home));
      if (parts[0] === "security" && parts[1] === "harden" && parts.length === 2 && m === "POST") {
        const changed = hardenSecrets(crane.home);
        crane.audit.append("secrets_hardened", { by: device.id, changed });
        return json(res, 200, { changed, ...securityStatus(crane.home) });
      }
      if (parts[0] === "connection" && parts.length === 1 && m === "GET") {
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : opts.port ?? 7788;
        const host = opts.host ?? "127.0.0.1";
        const lan = host === "0.0.0.0" || host === "::" || (!host.startsWith("127.") && host !== "::1" && host !== "localhost");
        const hosts = host === "0.0.0.0" || host === "::" ? lanAddresses() : [host];
        const scheme = opts.tls ? "https" : "http";
        return json(res, 200, { serverName: settings.read().values.serverName, host, port, lan, tls: !!opts.tls,
          ...(opts.tls?.fingerprint256 ? { tlsFingerprint256: opts.tls.fingerprint256 } : {}),
          addresses: hosts.map((h) => `${scheme}://${h.includes(":") ? `[${h}]` : h}:${port}/`) });
      }
      if (parts[0] === "devices" && m === "POST" && parts[1] === "pair" && parts.length === 2) {
        // {local:true}: a code only this computer can redeem (the desktop launcher's window link).
        const body = await readBody(req);
        const pairing = devices.createPairing(undefined, body?.local === true ? { bindIp: "loopback" } : {});
        crane.audit.append("pairing_created", { by: device.id, expires: pairing.expires, ...(body?.local === true ? { local: true } : {}) });
        return json(res, 200, { ...pairing, check: pairCheckCode(pairing.code, opts.tls?.fingerprint256) });
      }
      if (parts[0] === "devices" && m === "GET" && parts.length === 1) return json(res, 200, devices.list().map((d) => ({ ...d, current: d.id === device.id })));
      if (parts[0] === "devices" && m === "PATCH" && parts.length === 2) {
        const body = await readBody(req);
        const d = devices.rename(parts[1], body?.name);
        if (!d) return json(res, 404, { error: "no such device" });
        crane.audit.append("device_renamed", { by: device.id, device: d.id });
        const { hash: _hash, ...view } = d as any;
        return json(res, 200, { ...view, current: d.id === device.id });
      }
      if (parts[0] === "devices" && m === "DELETE" && parts.length === 2) {
        const ok = devices.revoke(parts[1]);
        if (ok) { closeDeviceStreams(parts[1]); crane.audit.append("device_revoked", { deviceId: parts[1], by: device.id }); }
        return json(res, ok ? 200 : 404, { ok });
      }
      if (parts[0] === "tickets" && m === "POST") return json(res, 200, { ticket: devices.issueTicket(device.id), ttlSec: 60 });

      if (m === "GET" && parts[0] === "audit" && parts[1] === "verify") return json(res, 200, crane.audit.verify());
      if (m === "GET" && parts[0] === "audit" && !parts[1]) { const n = Number(url.searchParams.get("limit") ?? 100); return json(res, 200, { entries: crane.audit.tail(Number.isInteger(n) && n >= 1 ? Math.min(500, n) : 100) }); }
      if (m === "GET" && parts[0] === "health") return json(res, 200, { ok: true, recovered });
      if (m === "GET" && parts[0] === "presets") return json(res, 200, Object.values(PRESETS));
      if (m === "POST" && parts[0] === "reload") { crane.reload(); return json(res, 200, { ok: true }); }
      if (parts[0] === "roles" && parts.length === 1) {
        if (m === "GET") return json(res, 200, [...crane.agents.values()].map((a) => a.info()));
        if (m === "POST") return json(res, 201, await crane.saveRole(await readBody(req)));
      }
      if (parts[0] === "roles" && parts[1] === "import" && parts.length === 2 && m === "POST") {
        try {
          const body = await readBody(req);
          // Keys pasted into a template's text are cut out; the count rides along so the review screen can say so.
          // The preview stays a saveable role body; the count rides in a header (x-crane-secrets-removed).
          const r = typeof body?.markdown === "string"
            ? (({ value, removed }) => ({ role: value, secretsRemoved: removed }))(stripCardSecrets(importDevaMarkdownCard(body.markdown)))
            : importRoleCardReport(body?.card);
          res.setHeader("x-crane-secrets-removed", String(r.secretsRemoved));
          return json(res, 200, r.role);
        } catch (e: any) { return json(res, 400, { error: e.message }); }
      }
      if (m === "GET" && parts[0] === "usage" && !parts[1]) {
        let since: Date | undefined;   // a bad ?since= is the caller's mistake (400), not a server error (500)
        try { since = parseSince(url.searchParams.get("since") ?? "month"); } catch (e) { return json(res, 400, { error: (e as Error).message }); }
        const srcParam = url.searchParams.get("source");
        const source = srcParam === "crane" || srcParam === "magpie" ? srcParam : "all";
        const summary = crane.ledger.summary({ since, role: url.searchParams.get("role") ?? undefined, source });
        return json(res, 200, { ...summary, rows: usageRowNames(crane, summary.rows), magpie: getMagpieSyncView(crane.home) }); // LV-R09
      }
      if (m === "POST" && parts[0] === "usage" && parts[1] === "import-magpie" && !parts[2]) {
        // 一次性手动导入。旧客户端可能仍带 autoSync，按硬规则忽略：Crane 不再定时同步 Magpie。
        const body = await readBody(req);
        const r = await syncMagpieUsage(crane.ledger, crane.home, { full: body?.full === true });
        crane.audit.append("magpie_usage_synced", { imported: r.imported, skipped: r.skippedDuplicates, by: device.id });
        if (r.imported > 0) broadcastEvent("usage_updated", { imported: r.imported });
        return json(res, 200, { ok: true, ...r, magpie: getMagpieSyncView(crane.home) });
      }

      // ---- threads: every conversation in one list (direct chats with a role + rooms) ----
      if (m === "GET" && parts[0] === "threads" && parts.length === 1) {
        const out: any[] = [], roomSessions = crane.rooms.memberSessionKeys(); // BX-R03/S07: the 回收区's rooms count too
        for (const a of crane.agents.values()) {
          for (const s of crane.sessions(a.role.id)) {
            if (roomSessions.has(`${a.role.id}/${s.id}`)) continue; // a member's room session is shown as the room
            const key = `${a.role.id}/${s.id}`;
            const sp = crane.ego.get(key);
            const turnStatus = s.turnStatus;
            out.push({ kind: "dm", key, role: a.role.id, id: s.id, title: s.title, ...(s.id.startsWith("auto-") ? { auto: true } : {}), ...(s.id.startsWith("rr-") && crane.agents.has(s.id.slice(3)) ? { peer: s.id.slice(3) } : {}), updated: s.updated, running: s.running, turnStatus, ...(!s.open && s.lastEventId > 0 ? { answered: true } : {}), ...(s.activity ? { activity: s.activity } : {}), pendingApprovals: s.pendingApprovals, ...("corrupt" in s ? { corrupt: true } : {}), ...(sp ? { browser: { handoff: !!sp.handoff, title: sp.title, url: sp.url } } : {}), ...crane.flags.get(key) });
          }
        }
        for (const r of crane.rooms.list()) {
          const key = `room/${r.id}`;
          const pending = crane.pendingApprovals().filter((p) => r.members.some((mm) => r.sessions[mm] === p.sessionId && p.roleId === mm)).length;
          // a running room says who has the word and what they are doing (the group form of activity line)
          const speaker = r.running ? r.members.find((mm) => r.sessions[mm] && crane.isRunning(mm, r.sessions[mm])) : undefined;
          const activity = speaker ? crane.session(speaker, r.sessions[speaker]).activity() : null;
          out.push({ kind: "room", key, id: r.id, title: r.title, members: r.members, updated: r.updated, running: r.running, ...(speaker ? { speaker } : {}), ...(activity ? { activity } : {}), pendingApprovals: pending, ...(r.last && r.last.from !== "user" ? { answered: true } : {}), last: r.last ? { from: r.last.from, text: r.last.text.slice(0, 120) } : null, ...crane.flags.get(key) });
        }
        return json(res, 200, out.sort((a, b) => b.updated - a.updated));
      }
      if (parts[0] === "threads" && parts[1] === "marks" && (m === "GET" || m === "POST")) {
        const body = m === "POST" ? await readBody(req) : null;
        const key = m === "GET" ? url.searchParams.get("key") : body?.key;
        if (typeof key !== "string" || !/^(room\/[\w-]+|[\w-]+\/[\w-]+)$/.test(key)) return json(res, 400, { error: "bad thread key" });
        if (m === "GET") return json(res, 200, { marks: crane.marks.get(key) });
        const out = crane.marks.set(key, body.id, body.mark ?? null);
        return out ? json(res, 200, { marks: out }) : json(res, 400, { error: "bad mark" });
      }
      if (m === "POST" && parts[0] === "threads" && parts[1] === "flags") {
        const { key, pinned, settled, section } = await readBody(req);
        if (typeof key !== "string" || !/^(room\/[\w-]+|[\w-]+\/[\w-]+)$/.test(key)) return json(res, 400, { error: "bad thread key" });
        if (section !== undefined && typeof section !== "string") return json(res, 400, { error: "bad section" });
        return json(res, 200, crane.flags.set(key, { pinned, settled, section }));
      }

      // ---- ego lite: status of the agent browser and the Space each conversation uses ----
      if (m === "GET" && parts[0] === "ego" && !parts[1]) {
        if (url.searchParams.get("refresh")) resetEgoStatus();
        return json(res, 200, { ...egoStatus(), browserRoles: [...crane.agents.values()].filter((a) => a.tools.some((t) => t.name === "browser")).map((a) => a.role.id) });
      }
      if (m === "GET" && parts[0] === "ego" && parts[1] === "spaces") {
        const key = url.searchParams.get("key");
        return json(res, 200, key ? (crane.ego.get(key) ?? null) : crane.ego.list());
      }
      if (m === "POST" && parts[0] === "ego" && parts[1] === "resume") {
        const { key } = await readBody(req);
        if (typeof key !== "string") return json(res, 400, { error: "key required" });
        return json(res, 200, crane.ego.resume(key) ?? null);
      }


      // ---- search: one palette over every conversation (Ctrl K) ----
      if (m === "GET" && parts[0] === "search") return json(res, 200, crane.search(String(url.searchParams.get("q") ?? "").slice(0, 200)));

      // ---- 号池: providers and their keys (keys never leave the core) ----
      if (parts[0] === "pool") {
        const usageByKey = () => {
          const since = parseSince("month");
          const out: Record<string, { calls: number; failed: number; tokens: number; cost: number }> = {};
          for (const l of (crane.ledger as any).lines({ since }) as any[]) {
            const k = l.keyFp; if (!k || l.test) continue;
            const r = out[k] ??= { calls: 0, failed: 0, tokens: 0, cost: 0 };
            r.calls++; if (l.status !== "ok") r.failed++; r.tokens += (l.input ?? 0) + (l.output ?? 0); r.cost += l.cost ?? 0;
          }
          return out;
        };
        const live = () => {
          const st: Record<string, any> = {};
          const users: Record<string, string[]> = {};
          const providers = crane.vault.list();
          for (const a of crane.agents.values()) {
            const bindings: string[] = (a.role as any).poolBindings ?? [];
            for (const p of providers) if (bindings.includes(p.id) || (!p.owner && bindings.includes("*")))
              (users[p.id] ??= []).push(a.role.id);
            for (const s of a.pool.status() as any[]) {
              const slot = s.poolKey ?? s.poolAccount;
              if (!slot) continue;
              const prev = st[slot];
              const state = s.disabled ? "off" : s.ready ? "ok" : "rest";
              if (!prev || (prev.state === "ok" && state !== "ok")) st[slot] = { state, reason: s.disabled ?? (s.restSource === "quota" ? "quota" : s.restKind), cooldownMs: s.cooldownMs };
            }
          }
          return { st, users };
        };
        const views = () => { const u = usageByKey(); const { st, users } = live(); const cred = crane.pluginHost.credentialStates(); return crane.vault.list().map((p) => { const v: any = crane.vault.view(p); v.roles = users[p.id] ?? []; v.gatewayEligible = crane.gateway.supportsProvider(p); v.keys = v.keys.map((k: any) => ({ ...k, live: st[k.id] ?? null, usage: u[k.fp] ?? null })); if (v.accounts) v.accounts = v.accounts.map((a: any) => ({ ...a, live: st[a.id] ?? null, ...(a.plugin ? { credential: cred(a.plugin.id, a.plugin.handle) } : {}) })); return v; }); };
        const pid = parts[1];
        if (m === "GET" && !pid) return json(res, 200, { providers: views(), presets: presetList(), lockedCredentialStores: lockedCredentialStores(crane.home) });
        // Explicit user confirmation only: locked stores move to secrets/locked-backup-<time>/ (security/credential-reset.ts).
        if (m === "POST" && pid === "reset-locked-credentials" && !parts[2])
          return json(res, 200, resetCraneLockedCredentials(crane, (await readBody(req))?.confirm, device.id));
        if (m === "GET" && pid === "presets") return json(res, 200, presetList());
        if (m === "GET" && pid === "found-groups" && !parts[2]) return json(res, 200, { groups: crane.vault.foundModelGroups() });
        if (m === "GET" && pid === "discover-magpie" && !parts[2]) {
          const discovery = discoverMagpieProviders({ userHome: crane.userHome, includeSecrets: false });
          return json(res, 200, { ...discovery, found: Boolean(discovery.providersPath || discovery.pluginProviders?.length) });
        }
        if (m === "POST" && pid === "import-magpie" && !parts[2]) {
          const b = await readBody(req);
          const magpieDir = typeof b?.magpieDir === "string" && b.magpieDir.trim() ? b.magpieDir.trim() : undefined;
          const owner = typeof b?.owner === "string" && b.owner.trim() ? b.owner.trim() : undefined;
          const disc = discoverMagpieProviders({ magpieDir, userHome: crane.userHome, includeSecrets: true });

          const existing = crane.vault.list();
          const imported: any[] = [];
          let skipped = 0;
          for (const mp of disc.providers) {
            const dup = existing.find(
              (x) =>
                (x.owner ?? undefined) === owner &&
                x.baseUrl.replace(/\/+$/, "").toLowerCase() === mp.baseUrl.toLowerCase(),
            );
            if (dup) {
              const models = [...new Set([...(dup.models ?? []), ...mp.models])];
              const shouldUpdateModels = models.length > (dup.models?.length ?? 0);
              const nextDefault = dup.defaultModel || mp.defaultModel || mp.models[0];
              if (shouldUpdateModels || (!dup.defaultModel && nextDefault)) {
                try {
                  crane.changePool((vault) =>
                    vault.update(dup.id, {
                      ...(shouldUpdateModels ? { models } : {}),
                      ...(nextDefault ? { defaultModel: nextDefault } : {}),
                    }),
                  );
                } catch {}
              }
              skipped++;
              continue;
            }
            try {
              const firstKey = mp.keys?.[0];
              const created = crane.changePool((vault) => {
                const prov = vault.add({
                  ...(mp.id && /^[a-z0-9][a-z0-9_-]{0,40}$/.test(mp.id) && !vault.get(mp.id) ? { id: mp.id } : {}),
                  ...(mp.preset && PRESETS[mp.preset] ? { preset: mp.preset } : {}),
                  name: mp.name,
                  baseUrl: mp.baseUrl,
                  protocol: mp.protocol,
                  models: mp.models,
                  ...(mp.defaultModel || mp.models[0] ? { defaultModel: mp.defaultModel || mp.models[0] } : {}),
                  ...(firstKey ? { key: firstKey.key, ...(firstKey.name ? { keyName: firstKey.name } : {}) } : { keyOptional: true }),
                  ...(owner ? { owner } : {}),
                });
                for (const extra of (mp.keys ?? []).slice(1)) {
                  try { vault.addKey(prov.id, extra.key, extra.name); } catch {}
                }
                return vault.get(prov.id) ?? prov;
              });
              existing.push(created);
              imported.push(crane.vault.view(created));
            } catch {
              skipped++;
            }
          }

          // Migrate all signed-in OpenCode / Magpie OAuth plugin providers & accounts directly into Crane's native PluginHost + Vault!
          let importedPluginProviders = 0;
          let importedPluginAccounts = 0;
          for (const pp of disc.pluginProviders ?? []) {
            try {
              const previous = crane.plugins.getInstalled(pp.pluginId);
              const { egressAllow, ...staged } = crane.pluginInstaller.stageImportedProvider(pp.pluginId, pp.installDir, pp.entryPath);
              if (previous && previous.entryPath !== staged.entryPath) await crane.pluginHost.stopPlugin(pp.pluginId);
              crane.plugins.recordInstall({
                id: pp.pluginId,
                kind: "provider-auth",
                name: `${pp.name} (Crane Native OAuth)`,
                ...staged,
                enabled: previous?.enabled ?? true,
                source: { type: "local", path: pp.installDir },
                riskStatus: previous?.riskStatus ?? "active",
                egressAllow: previous && !previous.egressAllow.includes("*")
                  ? previous.egressAllow
                  : [new URL(pp.baseUrl).host, ...egressAllow],
                agents: previous?.agents ?? ["*"],
                supportsCheckIn: pp.supportsCheckIn,
                supportsQuotaProbe: pp.supportsQuotaProbe,
                providerId: pp.id,
                wireProtocol: pp.wireProtocol,
                baseUrl: pp.baseUrl,
                models: pp.models,
                defaultModel: pp.defaultModel,
                installedAt: previous?.installedAt ?? Date.now(),
                updatedAt: Date.now(),
              });
              let upsertedProv: any = null;
              for (const acc of pp.accounts) {
                if (!acc.credentials) continue;
                const savedRef = crane.pluginHost.saveAccountSecret(pp.pluginId, acc.credentials, acc.label, acc.fp, true);
                upsertedProv = crane.changePool((vault) =>
                  vault.upsertPluginAccount({
                    id: pp.id,
                    name: pp.name,
                    protocol: pp.wireProtocol,
                    baseUrl: pp.baseUrl,
                    pluginId: pp.pluginId,
                    handle: savedRef.handle,
                    fp: acc.fp,
                    accountLabel: acc.label,
                    plan: acc.plan,
                    models: pp.models,
                    defaultModel: pp.defaultModel,
                    owner,
                  }),
                );
                importedPluginAccounts++;
              }
              if (upsertedProv) {
                importedPluginProviders++;
                imported.push(crane.vault.view(upsertedProv));
              }
            } catch {
              skipped++;
            }
          }

          crane.syncSchedulerTasks();

          let usageSynced = 0;
          try {
            const usageRes = await syncMagpieUsage(crane.ledger, crane.home, {
              ...(disc.magpieDir ? { file: join(disc.magpieDir, "usage.jsonl") } : {}),
            });
            usageSynced = usageRes.imported ?? 0;
          } catch {}
          const quotaSnap = crane.quotaAggregator.snapshot({ persist: true });
          broadcastEvent("quotas_updated", { at: quotaSnap.at });
          crane.audit.append("pool_magpie_providers_imported", {
            imported: imported.length,
            importedPluginProviders,
            importedPluginAccounts,
            removedLegacyGateway: 0,
            skipped,
            usageSynced,
            by: device.id,
          });
          return json(res, 200, {
            ok: true,
            magpieDir: disc.magpieDir,
            providersPath: disc.providersPath,
            imported,
            importedPluginProviders,
            importedPluginAccounts,
            removedLegacyGateway: 0,
            skipped,
            usageSynced,
            totalQuotaAccounts: quotaSnap.summary.totalAccounts,
            gateway: crane.gateway.status(),
          });
        }
        if (m === "POST" && pid === "import-uri" && !parts[2]) {
          const b = await readBody(req);
          const p = crane.changePool((vault) => vault.importFromUri(b?.uri, typeof b?.owner === "string" ? b.owner : undefined));
          crane.audit.append("pool_provider_imported_uri", { providerId: p.id, preset: p.preset, by: device.id });
          return json(res, 200, crane.vault.view(p));
        }
        if (m === "POST" && !pid) {
          const b = await readBody(req);
          const p = crane.changePool((vault) => vault.add(b));
          return json(res, 200, crane.vault.view(p));
        }
        if (m === "POST" && pid === "arrange") { const { id, to } = await readBody(req); crane.changePool((vault) => vault.move(id, to)); return json(res, 200, { ok: true }); }
        if (pid && !parts[2] && m === "PATCH") { const patch = await readBody(req); const p = crane.changePool((vault) => vault.update(pid, patch)); return json(res, 200, crane.vault.view(p)); }
        if (pid && !parts[2] && m === "DELETE") {
          // Even force=1 cannot leave dangling direct references; shared bindings remain valid.
          const ok = crane.changePool((vault) => vault.remove(pid));
          if (ok) crane.quotas.remove(pid);
          return json(res, ok ? 200 : 404, { ok });
        }
        if (pid && parts[2] === "keys" && parts[3] === "batch" && !parts[4] && m === "POST") {
          const b = await readBody(req);
          const result = crane.changePool((vault) => vault.addKeysBatch(pid, b?.text));
          crane.audit.append("pool_keys_batch_added", { providerId: pid, added: result.added.length, skippedDuplicates: result.skippedDuplicates, by: device.id });
          return json(res, 200, result);
        }
        if (pid && parts[2] === "keys" && !parts[3] && m === "POST") {
          const { key, name, weight, models, expiresAt, note } = await readBody(req);
          const k = crane.changePool((vault) => vault.addKey(pid, key, name, { weight, models, expiresAt, note }));
          return json(res, 200, k);
        }
        // iter-1203 P0-3: open / close this channel to one Bot (explicit, one Bot at a time).
        if (pid && parts[2] === "bots" && !parts[3] && m === "POST") {
          const r = allowBotRoute(crane, pid, await readBody(req) ?? {}, device.id);
          if (r.botId) broadcastEvent("bots_updated", { botId: r.botId });
          return json(res, r.status, r.body);
        }
        if (pid && parts[2] === "keys" && parts[3] && m === "PATCH") { const patch = await readBody(req); const k = crane.changePool((vault) => vault.updateKey(pid, parts[3], patch)); return json(res, 200, k); }
        if (pid && parts[2] === "keys" && parts[3] && m === "DELETE") { const ok = crane.changePool((vault) => vault.removeKey(pid, parts[3])); return json(res, ok ? 200 : 404, { ok }); }
        if (pid && parts[2] === "cli-snippet" && !parts[3] && m === "GET") {
          const agent = (url.searchParams.get("agent") ?? "claude") as "claude" | "codex" | "gemini";
          return json(res, 200, crane.vault.cliSnippet(pid, agent));
        }
        if (pid && parts[2] === "test" && m === "POST") {
          const { keyId, all } = await readBody(req);
          const p = crane.vault.get(pid);
          const plugAcc = p?.accounts?.find((a) => a.enabled && a.plugin);
          if (p && !p.keys.length && plugAcc?.plugin) {
            // A lost 1:1 proxy is refused there before any request (RL1 R-1).
            const out = await testPoolPluginAccount(crane.pluginHost, crane.vault, p, { ...plugAcc, plugin: plugAcc.plugin });
            return json(res, 200, all ? { results: [out] } : out);
          }
          const completionFallback = async (resProbe: { ok: boolean; ms: number; models: string[]; error?: string; keyId?: string }) => {
            if (
              resProbe.ok
              || !p
              || !/模型列表响应无效|超过 1 MB|HTTP (?:401|403|404|405)（模型列表请求失败）/.test(resProbe.error ?? "")
            ) {
              return resProbe;
            }
            const probeModel = p.defaultModel || p.models?.[0];
            const k = resProbe.keyId ? p.keys.find((x) => x.id === resProbe.keyId) : p.keys.find((x) => x.enabled) ?? p.keys[0];
            const secretKey = k ? crane.vault.secret(k.id) : undefined, px = p.proxiesRedacted?.length ? crane.vault.expand({ id: "probe", use: p.id, model: probeModel ?? "probe", ...(k ? { credentials: [k.id] } : {}) }, p.owner ?? k?.only)[0]?.proxyUrl ?? null : undefined; // same 1:1 proxy as a real turn, or no fallback
            if (!probeModel || (!secretKey && !p.keyOptional) || px === null) return resProbe;
            const t1 = Date.now();
            try {
              const prov = makeProvider(
                {
                  id: `${p.id}-probe`,
                  provider: p.protocol,
                  baseUrl: p.baseUrl,
                  model: probeModel,
                  ...(p.keyOptional ? { keyOptional: true } : {}),
                  ...(p.headers ? { headers: p.headers } : {}),
                  ...(p.apiKeyAuth ? { apiKeyAuth: p.apiKeyAuth } : {}), ...(px ? { proxyUrl: px } : {}),
                },
                secretKey ?? "",
              );
              await prov.complete({
                model: probeModel,
                system: "",
                messages: [{ role: "user", content: "Reply OK" }],
                tools: [],
                maxTokens: 8,
                signal: AbortSignal.timeout(12_000),
              });
              const totalMs = (resProbe.ms || 0) + (Date.now() - t1);
              try { crane.vault.recordCheck(pid, k?.id, { ok: true, ms: totalMs, models: p.models }); } catch {}
              return { ok: true, ms: totalMs, models: p.models, verifiedByCompletion: true, ...(k?.id ? { keyId: k.id } : {}) };
            } catch (err: any) {
              const msg = redactText(String(err?.message ?? resProbe.error ?? "探测失败")).slice(0, 180); // redact before cutting: half a key no longer matches (RB1 M-1)
              return { ok: false, ms: (resProbe.ms || 0) + (Date.now() - t1), models: [], error: msg, ...(k?.id ? { keyId: k.id } : {}) };
            }
          };
          if (all) {
            const rawRs = p?.keys.length ? await Promise.all(p.keys.map((k) => crane.vault.test(pid, k.id, fetch, proxiedFetch))) : [await crane.vault.test(pid, undefined, fetch, proxiedFetch)];
            const rs = await Promise.all(rawRs.map((item) => completionFallback(item)));
            return json(res, 200, { results: rs });
          }
          const single = await crane.vault.test(pid, typeof keyId === "string" ? keyId : undefined, fetch, proxiedFetch);
          return json(res, 200, await completionFallback(single));
        }
        // Role pools and the gateway's shared pools alike (BC-03).
        if (pid && parts[2] === "reset" && m === "POST") { resetPoolHealth(crane, pid); return json(res, 200, { ok: true }); }
        if (pid === "reset" && !parts[2] && m === "POST") { resetPoolHealth(crane); return json(res, 200, { ok: true }); }
      }

      // ---- 自动化 ----
      if (parts[0] === "automations") {
        const aid = parts[1];
        if (m === "GET" && !aid) { const role = url.searchParams.get("role"); return json(res, 200, crane.automations.list().filter((a) => !role || a.role === role).map((a) => crane.automations.view(a))); }
        if (m === "POST" && !aid) {
          const b = await readBody(req);
          if (!b || typeof b !== "object" || Array.isArray(b) || typeof b.role !== "string" || !/^[\w-]+$/.test(b.role)) return json(res, 400, { error: "role must be a role id" });
          crane.agent(b.role);
          return json(res, 200, crane.automations.view(crane.automations.create(b)));
        }
        if (aid && !parts[2] && m === "PATCH") return json(res, 200, crane.automations.view(crane.automations.update(aid, await readBody(req))));
        if (aid && !parts[2] && m === "DELETE") return json(res, crane.automations.remove(aid) ? 200 : 404, { ok: true });
        if (aid && parts[2] === "run" && m === "POST") {
          const a = crane.automations.get(aid);
          if (!a) return json(res, 404, { error: "no such automation" });
          crane.automations.fire(a, runAutomation);
          return json(res, 200, crane.automations.view(crane.automations.get(aid)!));
        }
      }

      // ---- 频道 (IM channels). Tokens go in, never come out. ----
      if (parts[0] === "channels") {
        const cid = parts[1];
        if (!cid && m === "GET") return json(res, 200, channels.list().map((c) => channels.view(c)));
        if (!cid && m === "POST") {
          const c = channels.create(await readBody(req));
          crane.audit.append("channel_added", { channel: c.id, kind: c.kind, role: c.role, by: device.id });
          return json(res, 200, channels.view(c));
        }
        if (cid && !parts[2] && m === "PATCH") return json(res, 200, channels.view(channels.update(cid, await readBody(req))));
        if (cid && !parts[2] && m === "DELETE") {
          const ok = await channels.remove(cid);
          if (ok) crane.audit.append("channel_removed", { channel: cid, by: device.id });
          return json(res, ok ? 200 : 404, { ok });
        }
        if (cid && parts[2] === "pair" && m === "POST") return json(res, 200, channels.pair(cid));
      }

      // ---- rooms: since iter-1203 the engine behind project sessions with members (群聊并入项目); the old /api/rooms/* routes stay as they were ----
      if (parts[0] === "rooms") {
        const rid = parts[1];
        if (!rid && m === "GET") return json(res, 200, crane.rooms.list());
        if (!rid && m === "POST") { const { members, title, projectId } = await readBody(req); if (projectId != null && !crane.projects.get(String(projectId))) return json(res, 404, { error: `No such project: ${projectId}` }); const created = crane.rooms.create(Array.isArray(members) ? members : [], typeof title === "string" ? title : undefined, projectId != null ? { projectId: String(projectId) } : {}); broadcastEvent("thread_updated", { kind: "room", roomId: created.id }); return json(res, 200, created); }
        if (rid && !parts[2] && m === "GET") return json(res, 200, { ...crane.rooms.get(rid), running: crane.rooms.isRunning(rid), stopping: crane.rooms.isStopping(rid), discussion: crane.rooms.discussion(rid) ?? null });
        if (rid && !parts[2] && m === "PATCH") { const body = await readBody(req); /* BX-R09: like POST, only an existing project */ if (typeof body?.projectId === "string" && body.projectId && !crane.projects.get(body.projectId)) return json(res, 404, { error: `No such project: ${body.projectId}` }); const updated = crane.rooms.update(rid, body); broadcastEvent("thread_updated", { kind: "room", roomId: rid }); return json(res, 200, updated); }
        if (rid && !parts[2] && m === "DELETE") { const removed = crane.rooms.remove(rid); crane.audit.append("room_deleted", { roomId: rid, by: device.id }); broadcastEvent("thread_updated", { kind: "room", roomId: rid, deleted: true }); return json(res, 200, removed); }
        if (rid && parts[2] === "restore" && !parts[3] && m === "POST") { const restored = crane.rooms.restore(rid); crane.audit.append("room_restored", { roomId: rid, by: device.id }); broadcastEvent("thread_updated", { kind: "room", roomId: rid }); return json(res, 200, restored); }
        if (rid && parts[2] === "cancel" && m === "POST") {
          const ok = crane.rooms.cancel(rid);
          if (ok) broadcastEvent("thread_updated", { kind: "room", roomId: rid, stopping: true });
          return json(res, ok ? 200 : 409, { ok: true, stopping: crane.rooms.isStopping(rid) });
        }
        // 讨论 / 辩论: start one, then pause / resume / stop it
        if (rid && parts[2] === "discussion" && !parts[3] && m === "POST") { const d = crane.rooms.discuss(rid, await readBody(req)); broadcastEvent("thread_updated", { kind: "room", roomId: rid }); return json(res, 200, d); }
        if (rid && parts[2] === "discussion" && !parts[3] && m === "GET") return json(res, 200, crane.rooms.discussion(rid) ?? null);
        if (rid && parts[2] === "discussion" && ["pause", "resume", "stop"].includes(parts[3]) && m === "POST")
          return json(res, crane.rooms.control(rid, parts[3] as "pause" | "resume" | "stop") ? 200 : 409, { ok: true, stopping: crane.rooms.isStopping(rid), discussion: crane.rooms.discussion(rid) ?? null });
        if (rid && parts[2] === "vault" && !parts[3] && m === "POST") {
          const b = await readBody(req) ?? {};
          const updated = crane.rooms.setVaultMounts(rid, Array.isArray(b.mountIds) ? b.mountIds : []);
          broadcastEvent("thread_updated", { kind: "room", roomId: rid });
          return json(res, 200, updated);
        }
        if (rid && parts[2] === "mcp" && !parts[3] && m === "POST") {
          const b = await readBody(req) ?? {};
          const updated = crane.rooms.setMcpOverrides(rid, b.overrides ?? {});
          broadcastEvent("thread_updated", { kind: "room", roomId: rid });
          return json(res, 200, updated);
        }
        if (rid && parts[2] === "tools" && !parts[3]) {
          const room = crane.rooms.get(rid);
          if (m === "GET") return json(res, 200, { servers: crane.roomMcp.list(rid) });
          if (m === "POST") {
            if (crane.rooms.isRunning(rid)) return json(res, 409, { error: "stop the current room turn before editing tools" });
            const servers = crane.roomMcp.change(rid, await readBody(req) ?? {});
            crane.audit.append("room_mcp_updated", { roomId: room.id, serverNames: servers.map((server) => server.name), by: device.id });
            return json(res, 200, { servers });
          }
        }
        if (rid && parts[2] === "seal" && !parts[3]) {
          if (m === "GET") return json(res, 200, { seal: crane.rooms.get(rid).seal ?? null });
          if (m === "POST") {
            const b = await readBody(req) ?? {};
            const seal = crane.rooms.sealDeliverable(rid, {
              from: typeof b.from === "string" ? b.from : "system",
              title: typeof b.title === "string" ? b.title : undefined,
              content: String(b.content ?? ""),
            });
            broadcastEvent("thread_updated", { kind: "room", roomId: rid });
            return json(res, 201, { seal });
          }
        }
        if (rid && parts[2] === "messages" && m === "POST") {
          const b = await readBody(req) ?? {};
          const text = b.text;
          if (typeof text !== "string" || !text.trim()) return json(res, 400, { error: "text required" });
          const mentionIds = Array.isArray(b.mentionIds) ? b.mentionIds.filter((x: unknown): x is string => typeof x === "string") : undefined;
          const posted = crane.rooms.post(rid, text.trim(), mentionIds?.length ? { mentionIds } : undefined);
          broadcastEvent("thread_updated", { kind: "room", roomId: rid });
          return json(res, 200, posted);
        }
        if (rid && parts[2] === "events" && m === "GET") {
          crane.rooms.get(rid); // BX-R04: a deleted (or unknown) room answers 404, and nothing about it is cached
          const since = Number(url.searchParams.get("since") ?? 0) || 0;
          if (url.searchParams.get("stream") === "0") {
            const rawLimit = url.searchParams.get("limit");
            const rawBefore = url.searchParams.get("before");
            if (rawLimit !== null || rawBefore !== null) {
              const page = crane.rooms.entriesPage(rid, {
                ...(since > 0 ? { since } : {}),
                ...(rawLimit !== null ? { limit: Number(rawLimit) || 60 } : {}),
                ...(rawBefore !== null ? { before: Number(rawBefore) || 0 } : {}),
              });
              return json(res, 200, { running: crane.rooms.isRunning(rid), stopping: crane.rooms.isStopping(rid), ...page });
            }
            const entries = crane.rooms.entries(rid, since);
            return json(res, 200, { running: crane.rooms.isRunning(rid), stopping: crane.rooms.isStopping(rid), entries });
          }
          const entries = crane.rooms.entries(rid, since);
          sseHead(res);
          protectStream(res, device.id);
          for (const e of entries) res.write(`data: ${JSON.stringify({ type: "entry", ...e })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: "round", running: crane.rooms.isRunning(rid), stopping: crane.rooms.isStopping(rid), queue: [] })}\n\n`);
          const talk = crane.rooms.discussion(rid);
          if (talk) res.write(`data: ${JSON.stringify({ type: "discussion", discussion: talk })}\n\n`);
          const hb = setInterval(() => res.write(": ping\n\n"), 15_000);
          const unsub = crane.rooms.subscribe(rid, (u) => { res.write(`data: ${JSON.stringify(u)}\n\n`); if (u.type === "deleted") res.end(); }); // BX-S07
          const end = () => { clearInterval(hb); unsub(); };
          req.on("close", end); res.on("close", end);
          return;
        }
      }

      if (parts[0] === "approvals" && parts[1] && m === "POST") {
        const body = await readBody(req);
        const scope = ["once", "session", "always"].includes(body.scope) ? body.scope : "once";
        let rules;
        if (Array.isArray(body.rules)) rules = validateRules(body.rules, "approval");
        else if (typeof body.pattern === "string" && body.pattern.trim()) {
          const p = crane.pendingApprovals().find((x) => x.requestId === parts[1]);
          if (p) rules = [{ action: p.call.name, pattern: body.pattern.trim(), effect: "allow" as const }];
        }
        const mode = body.mode === "ask" || body.mode === "act" ? body.mode : undefined;
        const feedback = typeof body.feedback === "string" && body.feedback.trim() ? body.feedback.trim().slice(0, 4000) : undefined;
        if (!crane.decide(parts[1], { allow: !!body.allow, scope, rules, mode, feedback })) return json(res, 404, { error: "no such approval (already answered or expired)" });
        broadcastEvent("approval_updated", { requestId: parts[1], pendingApprovals: crane.pendingApprovals().length });
        return json(res, 200, { ok: true });
      }
      // Native "Sign in with ChatGPT" (official SIWC open-source flow). Responses never include tokens.
      if (parts[0] === "chatgpt") {
        if (parts[1] === "login" && !parts[2] && m === "POST") {
          const body = await readBody(req);
          const profile = typeof body?.profile === "string" ? body.profile : undefined;
          return json(res, 200, await crane.chatgpt.begin(profile));
        }
        if (parts[1] === "login" && parts[2] && !parts[3] && m === "GET") return json(res, 200, crane.chatgpt.status(parts[2]));
        if (parts[1] === "login" && parts[2] && !parts[3] && m === "DELETE") { crane.chatgpt.cancel(parts[2]); return json(res, 200, { ok: true }); }
        if (parts[1] === "profiles" && !parts[2] && m === "GET") return json(res, 200, { profiles: crane.chatgpt.list(), usageUrl: SIWC.usageUrl });
        if (parts[1] === "profiles" && parts[2] && parts[3] === "logout" && m === "POST") return json(res, 200, await crane.chatgpt.signOut(parts[2]));
      }
      // External agent runtimes: which official CLIs are installed / signed in, and their own sign-in command.
      if (parts[0] === "agents" && !parts[1] && m === "GET") {
        const profiles: Record<string, string | undefined> = {};
        const rid = url.searchParams.get("role");
        if (rid && crane.agents.has(rid)) { const r = crane.agent(rid).role.runtime as any; if (r && typeof r === "object") profiles[r.agent] = r.profileDir; }
        return json(res, 200, { agents: await detectAgents({ refresh: url.searchParams.get("refresh") === "1", craneHome: crane.home, userHome: crane.userHome, ...(rid ? { profiles } : {}) }) });
      }
      if (parts[0] === "agents" && parts[1] && parts[2] === "login" && !parts[3] && m === "POST") {
        const body = await readBody(req);
        let profileDir: string | undefined;
        if (typeof body?.role === "string") {
          if (!crane.agents.has(body.role)) return json(res, 404, { error: "role not found" });
          const r = crane.agent(body.role).role.runtime as any;
          if (r && typeof r === "object" && r.agent === parts[1]) profileDir = r.profileDir;
        } else if (body?.profileDir !== undefined) {
          // An unsaved editor value: same rules as role.runtime.profileDir, resolved against the roles dir.
          if (validateExternalRuntime({ kind: "external", agent: "codex", profileDir: body.profileDir }).length) return json(res, 400, { error: "bad profileDir" });
          profileDir = resolveProfileDir(body.profileDir, crane.rolesDir);
        }
        return json(res, 200, startLogin(parts[1], profileDir, typeof body?.launch === "boolean" ? body.launch : undefined));
      }
      if (parts[0] === "approvals" && m === "GET") {
        const roomsList = crane.rooms.list();
        return json(
          res,
          200,
          crane.pendingApprovals().map((p) => {
            const room = roomsList.find((r) => r.sessions?.[p.roleId] === p.sessionId);
            return { ...p, id: p.requestId, ...(room ? { roomId: room.id } : {}) };
          }),
        );
      }

      // ---- 统一多账号 CLI/ACP 实例 + 合规隔离配置同步 ----
      if (parts[0] === "provider-instances") {
        const iid = parts[1];
        if (!iid && m === "GET") {
          const agent = url.searchParams.get("agent") ?? undefined;
          return json(res, 200, { instances: crane.providerInstances.list(agent ? { agent } : undefined), subagentRouting: crane.providerInstances.getSubagentRouting() });
        }
        if (iid === "import-t3" && !parts[2] && m === "POST") {
          const b = await readBody(req);
          const imported = crane.providerInstances.importT3Antigravity({ ...(typeof b?.t3Dir === "string" ? { t3Dir: b.t3Dir } : {}), userHome: crane.userHome });
          broadcastEvent("provider_instances_updated", { imported: imported.imported.length });
          return json(res, 200, imported);
        }
        if (!iid && m === "POST") {
          const b = await readBody(req);
          const created = crane.providerInstances.create(b ?? {});
          broadcastEvent("provider_instances_updated", { instanceId: created.id });
          return json(res, 201, created);
        }
        if (iid && !parts[2] && m === "PATCH") {
          const updated = crane.providerInstances.update(iid, await readBody(req));
          broadcastEvent("provider_instances_updated", { instanceId: updated.id });
          return json(res, 200, updated);
        }
        if (iid && !parts[2] && m === "DELETE") {
          const deleteProfileDir = url.searchParams.get("deleteProfileDir") === "1";
          const ok = crane.providerInstances.remove(iid, { deleteProfileDir });
          if (ok) broadcastEvent("provider_instances_updated", { instanceId: iid, removed: true });
          return json(res, ok ? 200 : 404, { ok });
        }
        if (iid && parts[2] === "probe" && !parts[3] && m === "POST") {
          const r = await crane.providerInstances.probe(iid);
          broadcastEvent("provider_instances_updated", { instanceId: iid });
          return json(res, 200, r);
        }
        if (iid && parts[2] === "login" && !parts[3] && m === "POST") {
          const b = await readBody(req);
          return json(res, 200, crane.providerInstances.launchLogin(iid, { launch: typeof b?.launch === "boolean" ? b.launch : undefined }));
        }
        if (iid && parts[2] === "sync-mcp" && !parts[3] && m === "POST") {
          const inst = crane.providerInstances.get(iid);
          if (!inst) return json(res, 404, { error: "no such provider instance" });
          if (!inst.profileDir) return json(res, 400, { error: "instance has no isolated profileDir" });
          const resSync = linkSharedCliConfig({ agent: inst.agent, profileDir: inst.profileDir, userHome: crane.userHome, syncMcp: true });
          return json(res, 200, resSync);
        }
      }

      // ---- 统一多账号分段额度面板 (Ctrl+U) & 子智能体路由策略 ----
      if (parts[0] === "quotas" && parts[1] === "unified") {
        if (!parts[2] && m === "GET") {
          return json(res, 200, crane.quotaAggregator.snapshot({ persist: false }));
        }
        if (parts[2] === "refresh" && !parts[3] && m === "POST") {
          const b = await readBody(req);
          if (b?.probeInstances !== false) {
            await Promise.all(crane.providerInstances.list({ enabledOnly: true }).map((i) => crane.providerInstances.probe(i.id).catch(() => null)));
          }
          const snap = crane.quotaAggregator.snapshot({ persist: true });
          broadcastEvent("quotas_updated", { at: snap.at });
          return json(res, 200, snap);
        }
      }
      if (parts[0] === "subagent-routing" && !parts[1]) {
        if (m === "GET") return json(res, 200, crane.providerInstances.getSubagentRouting());
        if (m === "PATCH") {
          const policy = crane.providerInstances.setSubagentRouting(await readBody(req));
          broadcastEvent("subagent_routing_updated", { mode: policy.mode });
          return json(res, 200, policy);
        }
      }

      // ---- 按需插件商店 (NPM Auth / ACP Registry / MCP / Skills / Middleware) ----
      if (parts[0] === "plugins") {
        if (parts[1] === "catalog" && !parts[2] && m === "GET") {
          const kind = url.searchParams.get("kind") as PluginKind | null;
          const query = url.searchParams.get("q") ?? undefined;
          const refresh = url.searchParams.get("refresh") === "1";
          return json(res, 200, await crane.plugins.listCatalog({ ...(kind ? { kind } : {}), ...(query ? { query } : {}), refresh }));
        }
        if (parts[1] === "installed" && !parts[2] && m === "GET") {
          const kind = url.searchParams.get("kind") as PluginKind | null;
          const agent = url.searchParams.get("agent") ?? undefined;
          return json(res, 200, { plugins: crane.plugins.listInstalled({ ...(kind ? { kind } : {}), ...(agent ? { agent } : {}) }) });
        }
        if (parts[1] === "install" && !parts[2] && m === "POST") {
          const b = await readBody(req);
          const idOrPkg = typeof b?.id === "string" ? b.id : typeof b?.packageName === "string" ? b.packageName : "";
          if (!idOrPkg.trim()) return json(res, 400, { error: "id or packageName is required" });
          try {
            const installed = await crane.pluginInstaller.install(idOrPkg.trim(), {
              ...(typeof b?.version === "string" ? { version: b.version } : {}),
              ...(Array.isArray(b?.agents) ? { agents: b.agents } : {}),
              ...(b?.sourceOverride ? { sourceOverride: b.sourceOverride } : {}),
            });
            try { crane.reload(); } catch {}
            crane.syncSchedulerTasks();
            crane.audit.append("plugin_installed", { pluginId: installed.id, kind: installed.kind, version: installed.version, by: device.id });
            broadcastEvent("plugins_updated", { pluginId: installed.id });
            return json(res, 201, installed);
          } catch (e: any) {
            if (e instanceof PluginCircuitBreakerError) {
              return json(res, 409, {
                error: e.message,
                code: e.code,
                pluginId: e.pluginId,
                replacementPluginId: e.replacementPluginId,
                replacementNativeAgent: e.replacementNativeAgent,
              });
            }
            return json(res, e.status ?? 400, { error: e.message });
          }
        }
        if (parts[1] && parts[2] === "toggle" && !parts[3] && m === "POST") {
          const b = await readBody(req);
          const updated = crane.plugins.toggle(parts[1], !!b?.enabled);
          if (!updated.enabled) await crane.pluginHost.stopPlugin(parts[1]);
          try { crane.reload(); } catch {}
          crane.syncSchedulerTasks();
          broadcastEvent("plugins_updated", { pluginId: parts[1], enabled: updated.enabled });
          return json(res, 200, updated);
        }
        if (parts[1] && parts[2] === "scope" && !parts[3] && m === "POST") {
          const b = await readBody(req);
          const updated = crane.plugins.setScope(parts[1], b?.agents);
          try { crane.reload(); } catch {}
          broadcastEvent("plugins_updated", { pluginId: parts[1] });
          return json(res, 200, updated);
        }
        if (parts[1] && parts[2] === "accounts" && !parts[3] && m === "GET") {
          return json(res, 200, { accounts: crane.pluginHost.listAccounts(parts[1]) });
        }
        if (parts[1] && parts[2] === "accounts" && !parts[3] && m === "POST") {
          const b = await readBody(req);
          const payload = b?.payload && typeof b.payload === "object" && !Array.isArray(b.payload)
            ? b.payload
            : typeof b?.token === "string" && b.token.trim()
              ? { token: b.token.trim() }
              : null;
          if (!payload || !Object.keys(payload).length) {
            return json(res, 400, { error: "credential payload or token is required" });
          }
          const label = typeof b?.label === "string" && b.label.trim() ? b.label.trim().slice(0, 60) : undefined;
          const account = crane.pluginHost.saveAccountSecret(parts[1], payload, label);
          crane.syncSchedulerTasks();
          crane.audit.append("plugin_account_saved", { pluginId: parts[1], handle: account.handle, by: device.id });
          broadcastEvent("plugins_updated", { pluginId: parts[1] });
          return json(res, 201, { ok: true, account });
        }
        if (parts[1] && parts[2] === "accounts" && parts[3] && !parts[4] && m === "DELETE") {
          const ok = crane.pluginHost.removeAccountSecret(parts[1], parts[3]);
          crane.syncSchedulerTasks();
          if (ok) broadcastEvent("plugins_updated", { pluginId: parts[1] });
          return json(res, ok ? 200 : 404, { ok });
        }
        if (parts[1] && parts[2] === "signin" && !parts[3] && m === "POST") {
          const b = await readBody(req);
          const label = typeof b?.label === "string" && b.label.trim() ? b.label.trim().slice(0, 60) : undefined;
          const signInResult = await crane.pluginHost.invoke(parts[1], "startSignIn", [{ client: "crane", ...(b?.options ?? {}) }]);
          const creds = signInResult?.credentials && typeof signInResult.credentials === "object"
            ? signInResult.credentials
            : typeof signInResult?.token === "string"
              ? { token: signInResult.token }
              : undefined;
          if (creds) {
            const pluginLabel = typeof signInResult?.label === "string" ? signInResult.label.trim().slice(0, 60) : "";
            const credentialContainsLabel = (value: unknown): boolean => {
              if (typeof value === "string") return !!value && (pluginLabel.includes(value) || value.includes(pluginLabel));
              return !!value && typeof value === "object" && Object.values(value).some(credentialContainsLabel);
            };
            const safeLabel = pluginLabel && redactText(pluginLabel) === pluginLabel && !credentialContainsLabel(creds) ? pluginLabel : undefined;
            const account = crane.pluginHost.saveAccountSecret(parts[1], creds, label ?? safeLabel);
            crane.syncSchedulerTasks();
            crane.audit.append("plugin_account_signed_in", { pluginId: parts[1], handle: account.handle, by: device.id });
            broadcastEvent("plugins_updated", { pluginId: parts[1] });
            return json(res, 200, { ok: true, account });
          }
          const publicResult: { url?: string; message?: string } = {};
          if (typeof signInResult?.url === "string") {
            try {
              const target = new URL(signInResult.url);
              const hasTokens = [...target.searchParams.keys()].some((key) => /^(?:access_token|refresh_token|id_token|client_secret|api_key|token)$/i.test(key));
              if (["https:", "http:"].includes(target.protocol) && !target.username && !target.password && !target.hash && !hasTokens && redactText(target.href) === target.href) publicResult.url = signInResult.url;
            } catch {} // Malformed plugin URLs cannot be used for sign-in.
          }
          if (typeof signInResult?.message === "string") publicResult.message = redactText(signInResult.message);
          return json(res, 200, { ok: true, signInResult: publicResult });
        }
        if (parts[1] && !parts[2] && m === "DELETE") {
          await crane.pluginHost.stopPlugin(parts[1]);
          for (const acc of crane.pluginHost.listAccounts(parts[1])) {
            crane.pluginHost.removeAccountSecret(parts[1], acc.handle);
          }
          const ok = crane.plugins.uninstall(parts[1]);
          try { crane.reload(); } catch {}
          crane.syncSchedulerTasks();
          if (ok) {
            crane.audit.append("plugin_uninstalled", { pluginId: parts[1], by: device.id });
            broadcastEvent("plugins_updated", { pluginId: parts[1], removed: true });
          }
          return json(res, ok ? 200 : 404, { ok });
        }
      }

      // ---- 后台统一调度器 (Quota / Check-in / Warmups) ----
      if (parts[0] === "scheduler") {
        if (parts[1] === "tasks" && !parts[2] && m === "GET") {
          return json(res, 200, { tasks: crane.scheduler.list() });
        }
        if (parts[1] === "tasks" && parts[2] && parts[3] === "trigger" && !parts[4] && m === "POST") {
          const task = await crane.scheduler.triggerNow(decodeURIComponent(parts[2]));
          if (!task) return json(res, 404, { error: "task not found" });
          return json(res, 200, { ok: true, task });
        }
        if (parts[1] === "tasks" && parts[2] && parts[3] === "resume" && !parts[4] && m === "POST") {
          const task = crane.scheduler.resume(decodeURIComponent(parts[2]));
          if (!task) return json(res, 404, { error: "task not found" });
          return json(res, 200, { ok: true, task });
        }
      }

      // ---- 内置本地统一网关 ----
      if (parts[0] === "gateway") {
        if (parts[1] === "status" && !parts[2] && m === "GET") return json(res, 200, crane.gateway.status());
        if (parts[1] === "config" && !parts[2] && m === "PATCH") {
          const st = await crane.gateway.updateConfig(await readBody(req));
          broadcastEvent("gateway_updated", { running: st.running, enabled: st.enabled });
          return json(res, 200, st);
        }
        if (parts[1] === "rotate-token" && !parts[2] && m === "POST") {
          const rotated = crane.gateway.rotateToken();
          crane.audit.append("gateway_token_rotated", { by: device.id });
          return json(res, 200, rotated);
        }
        if (parts[1] === "snippet" && !parts[2] && m === "GET") {
          const agent = (url.searchParams.get("agent") ?? "claude") as "claude" | "codex" | "gemini" | "opencode";
          if (!["claude", "codex", "gemini", "opencode"].includes(agent)) return json(res, 400, { error: "agent must be claude, codex, gemini, or opencode" });
          const address = server.address();
          const localPort = typeof address === "object" && address ? address.port : opts.port ?? 7788;
          // These values are copied into shell snippets, so allow only literal host/port syntax.
          const host = req.headers.host && /^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::[0-9]{1,5})?$/i.test(req.headers.host)
            ? req.headers.host : `127.0.0.1:${localPort}`;
          const scheme = opts.tls || req.headers.origin?.startsWith("https://") ? "https" : "http";
          return json(res, 200, crane.gateway.cliSnippet(agent, `${scheme}://${host}`));
        }
      }

      if (parts[0] === "roles" && parts[1]) {
        if (!crane.agents.has(parts[1])) return json(res, 404, { error: "role not found" });
        if (parts.length === 2 && m === "DELETE") return json(res, 200, await crane.archiveRole(parts[1]));
        if (parts[2] === "card" && parts.length === 3 && m === "GET") return json(res, 200, crane.roleCard(parts[1]));
        if (parts[2] === "duplicate" && parts.length === 3 && m === "POST") {
          const body = await readJson(req);
          if (body !== undefined && body !== null && (typeof body !== "object" || Array.isArray(body))) return json(res, 400, { error: "body must be an object" });
          return json(res, 201, await crane.duplicateRole(parts[1], body ?? {}));
        }
        if (parts[2] === "lead" && parts.length === 3 && (m === "POST" || m === "DELETE")) {
          try { return json(res, 200, crane.setLead(m === "POST" ? parts[1] : null)); } catch (e: any) { return json(res, e.status ?? 400, { error: e.message }); }
        }
        if (parts[2] === "config" && parts.length === 3) {
          if (m === "GET") return json(res, 200, crane.roleConfig(parts[1]));
          if (m === "PATCH") return json(res, 200, await crane.saveRole(await readBody(req), parts[1]));
        }
        const agent = crane.agent(parts[1]);
        const rid = agent.role.id;
        const sid = parts[3];
        if (sid && !/^[\w-]+$/.test(sid)) return json(res, 400, { error: "bad session id" });
        if (parts[2] === "credentials" && parts.length === 3 && m === "GET") return json(res, 200, agent.credentials());
        if (parts[2] === "pool" && m === "POST") {
          const body = await readBody(req);
          return json(res, 200, await crane.bindRolePool(rid, body?.use));
        }
        if (parts[2] === "eval" && !parts[3] && m === "POST") {
          const body = await readBody(req);
          if (!body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "body must be an object" });
          return json(res, 200, await crane.evalRole(rid, body));
        }
        if (parts[2] === "uploads" && !parts[3] && m === "POST") {
          // An image the user attaches in the composer: saved under uploads/ in the role's workspace, then sent by path.
          const b = await readBody(req);
          const rel = uploadName(typeof b?.name === "string" ? b.name : "");
          if (!rel) return json(res, 400, { error: "png, jpg, gif or webp only" });
          if (typeof b.data !== "string" || !/^[A-Za-z0-9+/=\s]+$/.test(b.data)) return json(res, 400, { error: "data must be base64" });
          const bytes = Buffer.from(b.data, "base64");
          if (!bytes.length) return json(res, 400, { error: "empty image" });
          if (bytes.length > MAX_IMAGE_BYTES) return json(res, 413, { error: "image too large" });
          const sid = url.searchParams.get("session");
          const ws = (sid ? crane.worktrees.getBinding(`${rid}/${sid}`)?.worktreePath : undefined) ?? agent.role.workspace!;
          let out = rel, n = 1;
          while (existsSync(join(ws, out))) out = rel.replace(/(\.[a-z]+)$/, `-${++n}$1`);
          const full = inWorkspace(ws, out);
          if (!full) return json(res, 400, { error: "bad path" });
          mkdirSync(dirname(full), { recursive: true });
          writeFileSync(full, bytes);
          return json(res, 201, { path: out, size: bytes.length });
        }
        if (parts[2] === "files" && m === "GET") {
          const sid = url.searchParams.get("session");
          const ws = (sid ? crane.worktrees.getBinding(`${rid}/${sid}`)?.worktreePath : undefined) ?? agent.role.workspace!;
          if (url.searchParams.has("recent")) {
            const n = Math.max(1, Math.min(20, Number(url.searchParams.get("recent")) || 8));
            return json(res, 200, { recent: existsSync(ws) ? recentFiles(ws, n) : [] });
          }
          const full = inWorkspace(ws, url.searchParams.get("path"));
          if (!full || !existsSync(full)) return json(res, 404, { error: "not found" });
          const st = statSync(full);
          const rel = full.slice(resolve(ws).length).replace(/^[\\/]+/, "").split(sep).join("/");
          if (st.isDirectory()) {
            const items = readdirSync(full, { withFileTypes: true })
              .filter((d) => d.name !== ".git" && d.name !== "node_modules" && d.name !== ".crane" && !d.isSymbolicLink())
              .map((d) => { let size = 0, mtime = 0; try { const s2 = statSync(join(full, d.name)); size = s2.size; mtime = s2.mtimeMs; } catch {} return { name: d.name, dir: d.isDirectory(), size, mtime }; })
              .sort((a, b) => Number(b.dir) - Number(a.dir) || b.mtime - a.mtime).slice(0, 300);
            return json(res, 200, { path: rel, dir: true, items });
          }
          const mime = IMAGE_MIME[extname(full).toLowerCase()];
          if (mime) {
            if (url.searchParams.get("raw") === "1") {
              if (st.size > IMAGE_MAX) return json(res, 413, { error: "image too large" });
              res.writeHead(200, { "content-type": mime, "content-length": String(st.size), "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox", "content-disposition": "inline" });
              return res.end(readFileSync(full));
            }
            return json(res, 200, { path: rel, dir: false, size: st.size, binary: true, image: mime, viewable: st.size <= IMAGE_MAX });
          }
          const text = TEXT_EXT.test(full) || st.size < 64_000;
          if (!text || st.size > 400_000) return json(res, 200, { path: rel, dir: false, size: st.size, binary: true });
          const body = readFileSync(full, "utf8");
          return json(res, 200, { path: rel, dir: false, size: st.size, text: body.includes("\u0000") ? null : body, binary: body.includes("\u0000") });
        }
        if (parts[2] === "memory" && !parts[3] && m === "GET") {
          const notes = agent.memory.notes();
          const enabled = agent.role.memory?.enabled !== false;
          try {
            const facts = agent.memory.facts();
            const before = url.searchParams.get("before");
            if (before !== null && (!/^\d+$/.test(before) || !Number.isSafeInteger(Number(before)))) {
              return json(res, 400, { error: "bad memory cursor" });
            }
            const visible = before === null ? facts : facts.filter((fact) => fact.recordedAt < Number(before));
            const page = visible.slice(0, 30);
            return json(res, 200, { notes, enabled, facts: page, nextBefore: visible.length > page.length ? page.at(-1)?.recordedAt : undefined });
          } catch (error) {
            if ((error as { status?: number }).status !== 409) throw error;
            return json(res, 200, { notes, enabled, facts: [], factsUnavailable: true });
          }
        }
        if (parts[2] === "memory" && parts[3] === "facts" && !parts[4] && (m === "GET" || m === "DELETE")) {
          const keys = url.searchParams.getAll("key");
          if (keys.length !== 1 || keys[0].length > 160) return json(res, 400, { error: "one memory key is required" });
          if (m === "DELETE") {
            const revision = url.searchParams.get("revision");
            if (revision === null || !/^\d+$/.test(revision) || !Number.isSafeInteger(Number(revision))) {
              return json(res, 400, { error: "memory revision is required" });
            }
            const latest = agent.memory.fact(keys[0]);
            if (!latest) return json(res, 200, { removed: false });
            if (latest.recordedAt !== Number(revision)) return json(res, 409, { error: "memory_revision_changed" });
            return json(res, 200, { removed: agent.memory.forgetFact(keys[0]) });
          }
          const history = agent.memory.factHistory(keys[0]);
          return json(res, 200, { history: history.slice(0, 30), revisionCount: history.length });
        }
        if (parts[2] === "memory" && parts[3] === "tidy" && m === "POST") return json(res, 200, await crane.tidyMemory(rid));
        if (parts[2] === "checkpoints" && !parts[3] && m === "GET")
          return json(res, 200, { enabled: agent.snapshots.enabled, reason: agent.snapshots.disabledReason, checkpoints: agent.snapshots.list({ sessionId: url.searchParams.get("session") ?? undefined, limit: Number(url.searchParams.get("limit") ?? 200) }) });
        if (parts[2] === "checkpoints" && parts[3] && parts[4] === "diff" && m === "GET") {
          const cp = agent.snapshots.find(parts[3]);
          if (!cp) return json(res, 404, { error: "no such checkpoint" });
          const to = url.searchParams.get("to");
          const toCp = to ? agent.snapshots.find(to) : undefined;
          if (to && !toCp) return json(res, 404, { error: "no such checkpoint (to)" });
          return json(res, 200, { checkpoint: cp, to: toCp ?? null, ...(await agent.snapshots.diff(cp.id, toCp?.id)) });
        }
        if (parts[2] === "checkpoints" && parts[3] && parts[4] === "restore" && m === "POST") {
          const { session } = await readBody(req);
          if (session !== undefined && !(typeof session === "string" && /^[\w-]+$/.test(session))) return json(res, 400, { error: "bad session id" });
          return json(res, 200, await crane.restoreCheckpoint(rid, parts[3], session));
        }
        if (parts[2] === "mcp" && !parts[3] && m === "GET") return json(res, 200, agent.mcp.status());
        if (parts[2] === "mcp" && parts[3] && parts[4] === "approve" && m === "POST") return json(res, 200, agent.mcp.approve(parts[3]));
        if (parts[2] === "mcp" && parts[3] && parts[4] === "restart" && m === "POST") {
          try { return json(res, 200, await agent.mcp.restart(parts[3])); }
          catch (e: any) { return json(res, e.status ?? 502, { error: e.message, status: agent.mcp.clients.get(parts[3])?.status() }); }
        }
        if (!parts[2] && m === "GET") return json(res, 200, agent.info());   // one role's card, same shape as an item of GET /roles
        if (parts[2] === "skills" && !parts[3] && m === "GET") return json(res, 200, { skills: agent.skillList(), errors: agent.skills.errors, instructions: agent.instructions().files });
        if (parts[2] === "skills" && parts[3] && parts[4] === "acknowledge" && m === "POST") { agent.skills.acknowledge(parts[3]); return json(res, 200, { ok: true }); }
        if (parts[2] === "sessions" && !sid && m === "GET") return json(res, 200, crane.sessions(rid));
        if (parts[2] === "sessions" && !sid && m === "POST") {
          const body = await readBody(req) ?? {};
          let created: ReturnType<Crane["createSession"]>;
          if (typeof body.projectId === "string" && body.projectId) {
            const project = crane.projects.get(body.projectId);
            if (!project) return json(res, 404, { error: "project not found" });
            const id = crane.newSessionId();
            const spec = { threadKey: `${rid}/${id}`, projectId: project.id, repoPath: project.primaryRepo };
            if (body.worktree === true) {
              await crane.worktrees.createWorktree({ ...spec, baseBranch: typeof body.baseBranch === "string" ? body.baseBranch : project.worktreeBaseBranch });
            } else {
              await crane.worktrees.bindLocal(spec);
            }
            created = crane.createSession(rid, id, false);
            broadcastEvent("worktrees_updated", { threadKey: spec.threadKey });
          } else {
            created = crane.createSession(rid, undefined, body.greet !== false);
          }
          broadcastEvent("thread_updated", { kind: "dm", roleId: rid, sessionId: created.id });
          return json(res, 200, created);
        }
        if (parts[2] === "sessions" && sid && !parts[4] && m === "GET") return json(res, 200, agent.memory.load(sid));
        // R18-F1 · thread rename / delete (delete moves the log to sessions-trash/; never while running).
        if (parts[2] === "sessions" && sid && !parts[4] && m === "PATCH") {
          const body = await readBody(req) ?? {};
          const renamed = crane.renameSession(rid, sid, body.title);
          broadcastEvent("thread_updated", { kind: "dm", roleId: rid, sessionId: sid });
          return json(res, 200, renamed);
        }
        if (parts[2] === "sessions" && sid && !parts[4] && m === "DELETE") {
          const removed = crane.deleteSession(rid, sid);
          if (!removed.ok) return json(res, 404, { ...removed, error: "no such session" });
          crane.audit.append("session_deleted", { role: rid, session: sid, by: device.id });
          broadcastEvent("thread_updated", { kind: "dm", roleId: rid, sessionId: sid, deleted: true });
          return json(res, 200, removed);
        }

        if (parts[2] === "sessions" && sid && parts[4] === "review" && !parts[5] && m === "GET") { const r = await turnReviewRoute(crane, rid, sid, url.searchParams.get("turn")); return json(res, r.status, r.body); }
        // Full event log / live stream with replay: ?since=<id> or Last-Event-ID.
        if (parts[2] === "sessions" && sid && parts[4] === "events" && m === "GET") {
          const rawSince = url.searchParams.get("since") ?? req.headers["last-event-id"] ?? "0";
          const since = typeof rawSince === "string" && /^\d+$/.test(rawSince) && url.searchParams.getAll("since").length <= 1 ? Number(rawSince) : NaN;
          // BX-S09: a one-shot read of a session that does not exist is answered without creating (and caching) one
          const log = url.searchParams.get("stream") !== "0" || crane.hasSession(rid, sid) ? crane.session(rid, sid) : null;
          if (!Number.isSafeInteger(since) || since < 0) return json(res, 400, { error: "cursor_reset", lastEventId: log?.lastId ?? 0 });
          if (!log) return since > 0 ? json(res, 409, { error: "cursor_reset", lastEventId: 0 }) : json(res, 200, { running: false, events: [] });
          const requestedEpoch = url.searchParams.get("epoch");
          const rawLimit = url.searchParams.get("limit");
          const paged = rawLimit !== null && url.searchParams.get("stream") === "0";
          let epoch = timelineEpochs.get(log);
          if ((paged || requestedEpoch !== null) && epoch === undefined) {
            epoch = randomUUID();
            timelineEpochs.set(log, epoch);
          }
          if (since > log.lastId || (requestedEpoch !== null && requestedEpoch !== epoch)) {
            return json(res, 409, { error: "cursor_reset", lastEventId: log.lastId });
          }
          if (url.searchParams.get("stream") === "0") {
            const running = crane.isRunning(rid, sid);
            if (!paged) return json(res, 200, { running, events: log.since(since) });
            const limit = Number(rawLimit);
            if (!/^\d+$/.test(rawLimit) || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
              return json(res, 400, { error: "limit_must_be_1_to_200" });
            }
            const events = log.since(since, limit);
            return json(res, 200, { running, events, epoch, hasMore: (events.at(-1)?.id ?? since) < log.lastId });
          }
          streamSession(req, res, rid, sid, since, false, device.id, requestedEpoch !== null);
          return;
        }

        if (parts[2] === "sessions" && sid && parts[4] === "mode" && m === "POST") {
          const { mode } = await readBody(req);
          const nextMode = crane.setMode(rid, sid, mode);
          broadcastEvent("mode_changed", { roleId: rid, sessionId: sid, mode: nextMode });
          return json(res, 200, { mode: nextMode });
        }
        if (parts[2] === "sessions" && sid && parts[4] === "state" && m === "GET") return json(res, 200, crane.state(rid, sid));
        // Explainable routing timeline: the decision trace of each model request, newest turns last.
        if (parts[2] === "sessions" && sid && parts[4] === "routing" && !parts[5] && m === "GET") {
          const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") ?? 50) || 50));
          return json(res, 200, crane.routingTimeline(rid, sid, limit));
        }

        if (parts[2] === "sessions" && sid && parts[4] === "compact" && m === "POST") {
          const { focus } = await readBody(req);
          return json(res, 200, await crane.compact(rid, sid, typeof focus === "string" && focus.trim() ? focus.trim() : undefined));
        }

        if (parts[2] === "sessions" && sid && parts[4] === "cancel" && m === "POST") {
          const cancelled = crane.cancel(rid, sid);
          if (cancelled) broadcastEvent("turn_state", { roleId: rid, sessionId: sid, running: false });
          return json(res, cancelled ? 200 : 409, { ok: true });
        }

        if (parts[2] === "sessions" && sid && parts[4] === "fork" && !parts[5] && m === "POST") {
          const body = await readJson(req);
          if (body !== undefined && (typeof body !== "object" || Array.isArray(body))) return json(res, 400, { error: "body must be an object" });
          const forked = crane.forkSession(rid, sid, body?.upToEventId ?? undefined);
          return json(res, 201, forked);
        }

        if (parts[2] === "sessions" && sid && parts[4] === "queue") {
          if (!parts[5] && m === "GET") {
            const items = crane.getQueue(rid, sid);
            return json(res, 200, { count: items.length, items });
          }
          if (!parts[5] && m === "POST") {
            const body = await readBody(req);
            if (!body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "body must be an object" });
            const images = cleanImagePaths(body.images);
            const ws = crane.worktrees.getBinding(`${rid}/${sid}`)?.worktreePath ?? agent.role.workspace!;
            if (!images || images.some((path) => { const full = inWorkspace(ws, path); return !full || !existsSync(full); })) return json(res, 400, { error: "invalid image attachment" });
            if (typeof body.roleCardId === "string") crane.roleCards.get(body.roleCardId);
            try {
              const result = crane.enqueueMessage(rid, sid, body.text, {
                steer: body.steer,
                model: typeof body.model === "string" ? body.model : undefined,
                providerInstanceId: typeof body.providerInstanceId === "string" ? body.providerInstanceId : undefined,
                toolReason: typeof body.toolReason === "boolean" ? body.toolReason : undefined,
                injectPersona: typeof body.injectPersona === "boolean" ? body.injectPersona : undefined,
                personaRoleId: typeof body.personaRoleId === "string" ? body.personaRoleId : undefined,
                roleCardId: typeof body.roleCardId === "string" || body.roleCardId === null ? body.roleCardId : undefined,
                images,
              });
              return json(res, 200, result);
            } catch (e: any) {
              if (e instanceof BudgetError) return json(res, 402, { error: e.message });
              return json(res, e.status ?? 500, { error: e.message });
            }
          }
          if (parts[5] && !parts[6] && m === "DELETE") {
            const ok = crane.removeQueued(rid, sid, parts[5]);
            if (!ok) return json(res, 404, { error: "no such queued item" });
            return json(res, 200, { ok: true, count: crane.getQueue(rid, sid).length });
          }
          if (parts[5] && parts[6] === "retry" && !parts[7] && m === "POST") {
            try {
              const result = crane.retryQueued(rid, sid, parts[5]);
              return json(res, 200, result);
            } catch (e: any) {
              if (e instanceof BudgetError) return json(res, 402, { error: e.message });
              return json(res, e.status ?? 500, { error: e.message });
            }
          }
        }

        if (parts[2] === "sessions" && sid && parts[4] === "messages" && m === "POST") {
          // R18-F1 · a deleted thread stays deleted: a stale tab or phone must not recreate it by sending.
          if (agent.memory.wasTrashed(sid)) return json(res, 410, { error: "会话已删除" });
          const { text: rawText, model, mode, images: rawImages, providerInstanceId, toolReason, injectPersona, personaRoleId, roleCardId } = await readBody(req);
          const images = cleanImagePaths(rawImages);
          if (!images) return json(res, 400, { error: `images: up to ${MAX_IMAGES} workspace paths to .png / .jpg / .gif / .webp files` });
          const ws = crane.worktrees.getBinding(`${rid}/${sid}`)?.worktreePath ?? agent.role.workspace!;
          for (const p of images) { const full = inWorkspace(ws, p); if (!full || !existsSync(full)) return json(res, 400, { error: `image not found: ${p}` }); }
          const rawPrompt = typeof rawText === "string" && !rawText.trim() && images.length ? "" : rawText;
          if (typeof rawPrompt !== "string" || (!rawPrompt.trim() && !images.length)) return json(res, 400, { error: "text required" });
          const text = rawPrompt ? crane.workspaceVault.expandVaultMentions(rawPrompt).expandedText : rawPrompt;
          if (mode !== undefined && !crane.isRunning(rid, sid)) {
            const nextMode = crane.setMode(rid, sid, mode);
            broadcastEvent("mode_changed", { roleId: rid, sessionId: sid, mode: nextMode });
          }
          let firstEventId: number;
          try {
            const turn = crane.startTurn(
              rid,
              sid,
              { text, ...(images.length ? { images } : {}) },
              {
                model: typeof model === "string" ? model : undefined,
                ...(typeof providerInstanceId === "string" && providerInstanceId.trim() ? { providerInstanceId: providerInstanceId.trim() } : {}),
                ...(typeof toolReason === "boolean" ? { toolReason } : {}),
                ...(typeof injectPersona === "boolean" ? { injectPersona } : {}),
                ...(typeof personaRoleId === "string" && personaRoleId.trim() ? { personaRoleId: personaRoleId.trim() } : {}),
                ...(typeof roleCardId === "string" || roleCardId === null ? { roleCardId } : {}),
              },
            );
            broadcastEvent("thread_updated", { kind: "dm", roleId: rid, sessionId: sid });
            broadcastEvent("turn_state", { roleId: rid, sessionId: sid, running: true });
            // The engine already records error/done events; don't send a second response on rejection.
            turn.promise.finally(() => {
              broadcastEvent("turn_state", { roleId: rid, sessionId: sid, running: crane.isRunning(rid, sid) });
              broadcastEvent("thread_updated", { kind: "dm", roleId: rid, sessionId: sid });
              broadcastEvent("approval_updated", { roleId: rid, sessionId: sid, pendingApprovals: crane.pendingApprovals().length });
            }).catch(() => {});
            firstEventId = turn.firstEventId;
          } catch (e: any) {
            if (e instanceof BudgetError) return json(res, 402, { error: e.message });
            return json(res, e.status ?? 500, { error: e.message });
          }
          // The turn runs on its own; closing this response does NOT cancel it (use /cancel).
          streamSession(req, res, rid, sid, firstEventId, true, device.id);
          return;
        }
      }

      if (parts[0] === "role-cards") {
        const id = parts[1];
        if (!id && m === "GET") return json(res, 200, { cards: crane.roleCards.list() });
        if (!id && m === "POST") return json(res, 201, crane.roleCards.save(await readBody(req)));
        if (id && !parts[2] && m === "GET") return json(res, 200, crane.roleCards.get(id));
        if (id && !parts[2] && m === "PATCH") return json(res, 200, crane.roleCards.save(await readBody(req), id));
        if (id && !parts[2] && m === "DELETE") {
          crane.roleCards.remove(id);
          return json(res, 200, { ok: true });
        }
      }

      if (parts[0] === "execution-options" && parts[1] && !parts[2] && m === "GET") {
        return json(res, 200, { accounts: crane.executionOptions(parts[1]) });
      }

      // ---- M4: Multi-Repo Projects, Worktrees & Checkpoints ----
      if (parts[0] === "projects") {
        const pid = parts[1];
        if (!pid && m === "GET") return json(res, 200, { projects: crane.projects.list() });
        if (!pid && m === "POST") {
          const body = await readBody(req) ?? {};
          if (body.execution !== undefined && body.execution !== null) crane.validateExecution(parseExecutionSelection(body.execution)!);
          const created = crane.projects.create(body);
          broadcastEvent("projects_updated", { projectId: created.id });
          return json(res, 201, created);
        }
        if (pid && !parts[2] && m === "PATCH") {
          const body = await readBody(req) ?? {};
          if (body.execution !== undefined && body.execution !== null) crane.validateExecution(parseExecutionSelection(body.execution)!);
          const updated = crane.projects.update(pid, body);
          broadcastEvent("projects_updated", { projectId: pid });
          return json(res, 200, updated);
        }
        // iter-1203 (user 12-04): deleting a project takes its sessions to the 回收区 with it; contents for the confirm, restore from the 回收区
        if (pid && ((!parts[2] && m === "DELETE") || (parts[2] === "contents" && !parts[3] && m === "GET") || (parts[2] === "restore" && !parts[3] && m === "POST"))) { const r = projectDeleteRoute(crane, pid, parts[2], m, device.id, broadcastEvent); return json(res, r.status, r.body); }
        if (pid && parts[2] === "branches" && !parts[3] && m === "GET") {
          const project = crane.projects.get(pid);
          if (!project) return json(res, 404, { error: "project not found" });
          return json(res, 200, await crane.worktrees.branches(project.primaryRepo));
        }
      }

      if (parts[0] === "worktrees") {
        const sub = parts[1];
        const sessionOf = (key: string) => {
          const [roleId, sessionId, extra] = key.split("/");
          const agent = crane.agents.get(roleId);
          return agent && !extra && /^[\w-]+$/.test(sessionId ?? "") ? { roleId, sessionId, agent } : undefined;
        };
        const workspaceOf = (key: string) => crane.worktrees.getBinding(key)?.worktreePath ?? sessionOf(key)?.agent.role.workspace ?? "";
        const cwdRoots = () => [...[...crane.agents.values()].map((a) => a.role.workspace), ...crane.worktrees.listBindings().flatMap((b) => [b.worktreePath, b.repoPath]),
          ...crane.projects.list().flatMap((p) => [p.primaryRepo, ...(p.repos ?? [])])];
        const cwdFor = (raw: unknown, tk: string) => scopedWorktreeCwd(raw, workspaceOf(tk), cwdRoots()); // QA1 NT-SEC-08
        const snapshotsOf = (key: string) => {
          const session = sessionOf(key);
          return session?.agent.snapshots.enabled && workspaceOf(key) === session.agent.role.workspace ? session : undefined;
        };
        if (!sub && m === "GET") {
          const pid = url.searchParams.get("projectId") ?? undefined;
          return json(res, 200, { bindings: crane.worktrees.listBindings(pid) });
        }
        if (sub === "create" && !parts[2] && m === "POST") {
          const b = await readBody(req) ?? {};
          const mode = b.mode === "local" ? "local" : "worktree";
          const threadKey = typeof b.threadKey === "string" && b.threadKey.trim()
            ? b.threadKey.trim()
            : `${b.roleId || "coder"}/${crane.newSessionId()}`;
          const proj = b.projectId ? crane.projects.get(String(b.projectId)) : undefined;
          const repoPath = String(b.repoPath || proj?.primaryRepo || "");
          if (!repoPath) return json(res, 400, { error: "repoPath or valid projectId required" });
          const binding = mode === "local"
            ? await crane.worktrees.bindLocal({ threadKey, projectId: String(b.projectId || "default"), repoPath })
            : await crane.worktrees.createWorktree({
                threadKey,
                projectId: String(b.projectId || "default"),
                repoPath,
                branch: typeof b.branch === "string" ? b.branch : undefined,
                baseBranch: typeof b.baseBranch === "string" ? b.baseBranch : proj?.worktreeBaseBranch,
              });
          broadcastEvent("worktrees_updated", { threadKey: binding.threadKey });
          return json(res, 201, binding);
        }
        if (sub && parts[2] === "status" && m === "GET") {
          const tk = decodeURIComponent(sub);
          const cwd = cwdFor(url.searchParams.get("cwd"), tk);
          if (!cwd) return json(res, 404, { error: "no bound worktree or cwd" });
          return json(res, 200, await crane.worktrees.status(cwd));
        }
        if (sub && parts[2] === "diff" && m === "GET") {
          const tk = decodeURIComponent(sub);
          const cwd = cwdFor(url.searchParams.get("cwd"), tk);
          if (!cwd) return json(res, 404, { error: "no bound worktree or cwd" });
          return json(res, 200, await crane.worktrees.diff(cwd, {
            path: url.searchParams.get("path") ?? undefined,
            staged: url.searchParams.get("staged") === "1",
            base: url.searchParams.get("base") ?? undefined,
          }));
        }
        if (sub && parts[2] === "stage" && m === "POST") {
          const tk = decodeURIComponent(sub);
          const b = await readBody(req) ?? {};
          const cwd = cwdFor(b.cwd, tk);
          if (!cwd) return json(res, 400, { error: "no bound worktree or cwd" });
          if (typeof b.patch === "string") await crane.worktrees.applyPatch(cwd, b.patch, { cached: true, reverse: false });
          else await crane.worktrees.stage(cwd, typeof b.path === "string" ? b.path : undefined);
          return json(res, 200, await crane.worktrees.status(cwd));
        }
        if (sub && parts[2] === "unstage" && m === "POST") {
          const tk = decodeURIComponent(sub);
          const b = await readBody(req) ?? {};
          const cwd = cwdFor(b.cwd, tk);
          if (!cwd) return json(res, 400, { error: "no bound worktree or cwd" });
          if (typeof b.patch === "string") await crane.worktrees.applyPatch(cwd, b.patch, { cached: true, reverse: true });
          else await crane.worktrees.unstage(cwd, typeof b.path === "string" ? b.path : undefined);
          return json(res, 200, await crane.worktrees.status(cwd));
        }
        if (sub && parts[2] === "discard" && m === "POST") {
          const tk = decodeURIComponent(sub);
          const b = await readBody(req) ?? {};
          if (typeof b.path === "string") validateDiscardPath(b.path); // a bad path is 400 before the cwd scope check
          const cwd = cwdFor(b.cwd, tk);
          if (!cwd) return json(res, 400, { error: "no bound worktree or cwd" });
          await crane.worktrees.discard(cwd, {
            ...(typeof b.path === "string" ? { path: b.path } : {}),
            ...(typeof b.patch === "string" ? { patch: b.patch } : {}),
          });
          return json(res, 200, await crane.worktrees.status(cwd));
        }
        if (sub && parts[2] === "commit" && m === "POST") {
          const tk = decodeURIComponent(sub);
          const b = await readBody(req) ?? {};
          const cwd = cwdFor(b.cwd, tk);
          if (!cwd) return json(res, 400, { error: "no bound worktree or cwd" });
          const out = await crane.worktrees.commit(cwd, String(b.message ?? ""), { amend: !!b.amend });
          return json(res, 200, out);
        }
        if (sub && parts[2] === "push" && m === "POST") {
          const tk = decodeURIComponent(sub);
          const b = await readBody(req) ?? {};
          const cwd = cwdFor(b.cwd, tk);
          if (!cwd) return json(res, 400, { error: "no bound worktree or cwd" });
          return json(res, 200, await crane.worktrees.push(cwd, { remote: b.remote, branch: b.branch, setUpstream: !!b.setUpstream }));
        }
        if (sub && parts[2] === "checkpoints" && !parts[3] && m === "GET") {
          const tk = decodeURIComponent(sub);
          const gitTrees = crane.worktrees.listCheckpoints(tk);
          const session = sessionOf(tk);
          const shadow = snapshotsOf(tk);
          const log = session ? crane.trySession(session.roleId, session.sessionId) : undefined;
          const user = log?.latest("user");
          const done = log?.latest("done");
          const completed = user && done && user.turn === done.turn && session && !crane.isRunning(session.roleId, session.sessionId);
          const toSnapshot = (s: { id: string; label: string; tree: string; ts: number }) => ({
            id: `snap:${s.id}`, label: s.label || s.id, treeSha: s.tree, createdAt: s.ts, kind: "snapshot",
          });
          const snapshots = shadow?.agent.snapshots.list({ sessionId: shadow.sessionId, limit: 100 }).map(toSnapshot) ?? [];
          const event = completed && log?.currentTurn().find((entry) => entry.type === "checkpoint" && entry.kind === "turn");
          const snapshotEvent = event && event.type === "checkpoint" ? event : undefined;
          const point = shadow && snapshotEvent ? shadow.agent.snapshots.find(snapshotEvent.checkpointId) : undefined;
          const previousTurn = completed ? gitTrees.find((cp) => cp.turn === user.turn &&
            (cp.purpose === "turn" || (!cp.purpose && cp.label === `Turn ${user.turn}` && cp.createdAt >= user.ts && cp.createdAt <= done.ts)))
            ?? (point && toSnapshot({ ...point, label: snapshotEvent?.label ?? point.label })) : undefined;
          return json(res, 200, {
            checkpoints: [...gitTrees, ...snapshots].sort((a, b) => b.createdAt - a.createdAt),
            ...(gitTrees.length || snapshots.length ? { source: gitTrees.length ? "git-tree" : "snapshots" } : {}),
            ...(previousTurn ? { previousTurn } : {}),
          });
        }
        if (sub && parts[2] === "checkpoints" && !parts[3] && m === "POST") {
          const tk = decodeURIComponent(sub);
          const b = await readBody(req) ?? {};
          const session = sessionOf(tk);
          if (session && crane.isRunning(session.roleId, session.sessionId)) return json(res, 409, { error: "stop the turn before saving a checkpoint" });
          const cwd = cwdFor(b.cwd, tk);
          const cp = cwd ? await crane.worktrees.captureTurnCheckpoint(tk, cwd, { label: typeof b.label === "string" ? b.label : undefined, purpose: "manual" }) : null;
          if (cp) return json(res, 201, { checkpoint: cp });
          const shadow = snapshotsOf(tk);
          if (shadow && cwd === shadow.agent.role.workspace) {
            const snap = await shadow.agent.snapshots.checkpoint({
              label: typeof b.label === "string" ? b.label : "手工快照",
              kind: "manual",
              sessionId: shadow.sessionId,
            });
            return json(res, 201, {
              checkpoint: {
                id: `snap:${snap.id}`,
                label: snap.label,
                treeSha: snap.tree,
                createdAt: snap.ts,
                kind: "snapshot",
              },
            });
          }
          return json(res, 400, { error: "当前线程既非 Git Worktree 亦未启用非 Git 目录快照" });
        }
        if (sub && parts[2] === "checkpoints" && parts[3] === "restore" && m === "POST") {
          const tk = decodeURIComponent(sub);
          const b = await readBody(req) ?? {};
          const expectedTree = typeof b.expectedTree === "string" ? b.expectedTree : undefined;
          const cpId = String(b.checkpointId ?? "");
          if (cpId.startsWith("snap:")) {
            const shadow = snapshotsOf(tk);
            if (!shadow) return json(res, 404, { error: "the session has no snapshots for this workspace" });
            const out = await crane.restoreCheckpoint(shadow.roleId, cpId.slice(5), shadow.sessionId, expectedTree);
            return json(res, 200, { ...out, restoredTreeSha: out.restored.tree, undoCheckpoint: { id: `snap:${out.safety.id}` } });
          }
          const cwd = cwdFor(b.cwd, tk);
          if (!cwd) return json(res, 404, { error: "no working directory" });
          return json(res, 200, await crane.restoreWorktreeCheckpoint(tk, cpId, cwd, expectedTree));
        }
        if (sub && parts[2] === "checkpoints" && parts[3] && parts[4] === "diff" && m === "GET") {
          const tk = decodeURIComponent(sub);
          const cpId = decodeURIComponent(parts[3]);
          if (cpId.startsWith("snap:")) {
            const shadow = snapshotsOf(tk);
            if (!shadow) return json(res, 404, { error: "the session has no snapshots for this workspace" });
            return json(res, 200, await shadow.agent.snapshots.previewRestore(cpId.slice(5)));
          }
          const cwd = cwdFor(url.searchParams.get("cwd"), tk);
          if (!cwd) return json(res, 404, { error: "no working directory" });
          return json(res, 200, await crane.worktrees.checkpointDiff(tk, cpId, cwd));
        }
        if (sub && !parts[2] && m === "DELETE") {
          const tk = decodeURIComponent(sub);
          const session = sessionOf(tk);
          if (session && crane.isRunning(session.roleId, session.sessionId)) return json(res, 409, { error: "stop the turn before removing a worktree" });
          const force = url.searchParams.get("force") === "1";
          if (!force) {
            const binding = crane.worktrees.getBinding(tk);
            if (binding?.mode === "worktree" && existsSync(binding.worktreePath)) {
              const st = await crane.worktrees.status(binding.worktreePath);
              if (st.git && st.ahead > 0) {
                return json(res, 409, {
                  error: st.clean
                    ? "Worktree has unpushed commits; pass ?force=1 to remove"
                    : "Worktree has uncommitted changes and unpushed commits; pass ?force=1 to discard",
                  removed: false,
                  dirty: !st.clean,
                  ahead: st.ahead,
                  entries: st.entries,
                });
              }
            }
          }
          const resRm = await crane.removeThreadWorktree(tk, force);
          if (resRm.dirty) return json(res, 409, { error: "Worktree has uncommitted changes; pass ?force=1 to discard", ...resRm });
          broadcastEvent("worktrees_updated", { threadKey: tk, removed: true });
          return json(res, 200, resRm);
        }
      }

      // ---- Mid-Thread Seamless Runtime/Account/Model Switch ----
      if (parts[0] === "threads" && parts[1] && ((parts[2] === "switch-runtime" && !parts[3]) || parts[3] === "switch-runtime")) {
        const key = parts[3] === "switch-runtime" ? `${parts[1]}/${parts[2]}` : decodeURIComponent(parts[1]);
        const slash = key.indexOf("/");
        if (slash <= 0 || slash === key.length - 1) return json(res, 400, { error: "thread key must be <roleId>/<sessionId>" });
        const roleId = key.slice(0, slash);
        const sessionId = key.slice(slash + 1);
        if (m === "GET") return json(res, 200, crane.getThreadRuntime(roleId, sessionId));
        if (m === "POST") {
          const b = await readBody(req) ?? {};
          const out = await crane.switchThreadRuntime({
            roleId,
            sessionId,
            providerInstanceId: typeof b.providerInstanceId === "string" ? b.providerInstanceId : undefined,
            execution: b.execution === undefined ? undefined : parseExecutionSelection(b.execution),
            runtime: b.runtime === "chat" || b.runtime === "agent" ? b.runtime : undefined,
            model: typeof b.model === "string" ? b.model : undefined,
            focus: typeof b.focus === "string" ? b.focus : undefined,
            reviewComments: Array.isArray(b.reviewComments) ? b.reviewComments : undefined,
            deferIfRunning: b.deferIfRunning === true,
          });
          return json(res, 200, out);
        }
      }

      if (parts[0] === "threads" && parts[1] && parts[2] && parts[3] === "mention-bot" && !parts[4] && m === "POST") {
        const roleId = decodeURIComponent(parts[1]);
        const sessionId = decodeURIComponent(parts[2]);
        if (!crane.agents.has(roleId)) return json(res, 404, { error: "no such role" });
        const b = await readBody(req) ?? {};
        const botId = typeof b.botId === "string" ? b.botId.trim() : "";
        const prompt = typeof b.prompt === "string" ? b.prompt.trim() : "";
        if (!botId) return json(res, 400, { error: "botId required" });
        if (!prompt) return json(res, 400, { error: "prompt required" });
        const bot = crane.bots.get(botId);
        if (!bot || bot.kind === "persona") return json(res, 404, { error: "no such bot" });
        if (bot.archivedAt) return json(res, 409, { error: "该 Bot 已归档，恢复后可以继续发送消息。" });

        const threadLog = crane.session(roleId, sessionId);
        const events = threadLog.since(0);
        const rawTitle = typeof b.threadTitle === "string" && b.threadTitle.trim()
          ? b.threadTitle.trim()
          : (threadLog.title() || sessionId);
        const threadTitle = redactText(rawTitle).slice(0, 120);
        const branch = crane.worktrees.getBinding(`${roleId}/${sessionId}`)?.branch;
        const contextLines = events
          .filter((e) => (e.type === "user" || e.type === "assistant") && typeof (e as any).text === "string" && Boolean((e as any).text.trim()))
          .slice(-8)
          .map((e) => `[${e.type === "user" ? "用户" : "助手"}] ${redactText((e as any).text.trim())}`);
        let contextText = contextLines.join("\n");
        if (contextText.length > 4000) contextText = `${contextText.slice(0, 4000)}…`;

        const session = crane.bots.createSession(botId, {
          title: prompt.slice(0, 48),
          derivedFromThreadId: `${roleId}/${sessionId}`,
          derivedFromThreadTitle: threadTitle,
        });
        const fullPrompt = contextText
          ? `[来自 Code 会话「${threadTitle}」上下文${branch ? ` · 分支 ${branch}` : ""}]\n${contextText}\n\n[用户问题]\n${prompt}`
          : prompt;

        const turnKey = botTurnKey(botId, session.scope);
        const ac = new AbortController();
        botTurns.set(turnKey, ac);
        broadcastEvent("bots_updated", { botId, sessionId: session.id, running: true });
        void crane.runStandaloneBotTurn(botId, fullPrompt, undefined, ac.signal, {
          scope: session.scope,
          sessionId: session.id,
        }).catch((e: any) => {
          const errMsg = redactText(String(e?.message ?? e ?? "Bot 运行失败"));
          const existing = crane.bots.getMessages(botId, session.scope);
          if (!existing.length) {
            crane.bots.appendMessages(botId, [
              { type: "user", text: prompt },
              { type: "error", text: errMsg },
            ], session.scope);
          } else {
            crane.bots.appendMessages(botId, [{ type: "error", text: errMsg }], session.scope);
          }
        }).finally(() => {
          if (botTurns.get(turnKey) === ac) botTurns.delete(turnKey);
          broadcastEvent("bots_updated", { botId, sessionId: session.id, running: false });
        });

        return json(res, 201, { session, botId });
      }

      // ---- Forge PRs & Issues (GitHub / GitLab / Gitea / Forgejo / Linear) ----
      if (parts[0] === "forge") {
        const cwd = url.searchParams.get("cwd") || crane.projects.list()[0]?.primaryRepo || process.cwd();
        if (parts[1] === "prs" && m === "GET") {
          const state = url.searchParams.get("state") ?? "open";
          if (state !== "open" && state !== "closed" && state !== "all") return json(res, 400, { error: "invalid pull request state" });
          const remote = await crane.forge.detectRemote(cwd);
          if (!remote) return json(res, 200, { remote: null, prs: [] });
          let prs;
          try {
            prs = await crane.forge.listPullRequests(remote, { state });
          } catch (problem) {
            return json(res, 502, { error: problem instanceof Error ? problem.message : "could not load pull requests" });
          }
          return json(res, 200, { remote, prs });
        }
        if (parts[1] === "prs" && m === "POST") {
          const b = await readBody(req) ?? {};
          const targetCwd = typeof b.cwd === "string" ? b.cwd : cwd;
          const remote = await crane.forge.detectRemote(targetCwd);
          if (!remote) return json(res, 400, { error: "No git origin remote found" });
          const pr = await crane.forge.createPullRequest(remote, {
            title: String(b.title ?? "Crane PR"),
            body: typeof b.body === "string" ? b.body : undefined,
            head: String(b.head ?? "HEAD"),
            base: String(b.base ?? "main"),
            token: typeof b.token === "string" ? b.token : undefined,
          });
          return json(res, 201, pr);
        }
      }
      if (parts[0] === "issues") {
        if (!parts[1] && m === "GET") {
          const cwd = url.searchParams.get("cwd") || crane.projects.list()[0]?.primaryRepo || "";
          const linearKey = req.headers["x-linear-key"];
          const ghRemote = cwd ? await crane.forge.detectRemote(cwd) : null;
          const [gh, lin] = await Promise.all([
            ghRemote ? crane.forge.listGitHubIssues(ghRemote).catch(() => []) : Promise.resolve([]),
            crane.forge.listLinearIssues(typeof linearKey === "string" ? linearKey : undefined).catch(() => []),
          ]);
          return json(res, 200, { issues: [...gh, ...lin] });
        }
        if (parts[1] === "to-thread" && m === "POST") {
          const b = await readBody(req) ?? {};
          const issue = b.issue;
          if (!issue || (issue.source !== "github" && issue.source !== "linear") ||
              typeof issue.identifier !== "string" || typeof issue.title !== "string" ||
              typeof issue.url !== "string" || typeof issue.body !== "string" ||
              typeof issue.suggestedBranch !== "string" || !issue.suggestedBranch.trim() ||
              !Array.isArray(issue.labels) || issue.labels.some((label: unknown) => typeof label !== "string")) {
            return json(res, 400, { error: "invalid issue object" });
          }
          const spec = issueToThreadSpec(b.issue);
          const roleId = typeof b.roleId === "string" && crane.agents.has(b.roleId) ? b.roleId : "coder";
          crane.agent(roleId);
          const id = crane.newSessionId();
          const threadKey = `${roleId}/${id}`;
          let binding = null;
          if (b.projectId || b.repoPath) {
            const proj = b.projectId ? crane.projects.get(String(b.projectId)) : undefined;
            const repoPath = String(b.repoPath || proj?.primaryRepo || "");
            if (repoPath && await crane.worktrees.isGitRepo(repoPath)) {
              binding = await crane.worktrees.createWorktree({
                threadKey,
                projectId: String(b.projectId || "default"),
                repoPath,
                branch: spec.branch,
                baseBranch: proj?.worktreeBaseBranch,
              });
            }
          }
          const created = crane.createSession(roleId, id);
          broadcastEvent("thread_updated", { kind: "dm", roleId, sessionId: created.id });
          return json(res, 201, { roleId, sessionId: created.id, threadKey, spec, binding });
        }
      }

      // ---- Persistent Thread Terminals & Port Discovery ----
      if (parts[0] === "terminals") {
        if (!parts[1] && m === "GET") {
          return json(res, 200, { terminals: crane.terminals.list(url.searchParams.get("threadKey") ?? undefined) });
        }
        if (!parts[1] && m === "POST") {
          const b = await readBody(req) ?? {};
          const tk = String(b.threadKey || "default");
          const cwd = String(b.cwd || crane.worktrees.getBinding(tk)?.worktreePath || process.cwd());
          const id = typeof b.id === "string" && b.id.trim() ? b.id.trim() : `term-${tk.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
          const snap = typeof b.command === "string" && b.command.trim()
            ? crane.terminals.runOneShot(tk, b.command.trim(), cwd)
            : crane.terminals.ensure(id, { threadKey: tk, cwd });
          return json(res, 201, snap);
        }
        if (parts[1] && !parts[2] && m === "GET") {
          const snap = crane.terminals.read(decodeURIComponent(parts[1]), Number(url.searchParams.get("since") ?? 0));
          return snap ? json(res, 200, snap) : json(res, 404, { error: "terminal not found" });
        }
        if (parts[1] && parts[2] === "events" && !parts[3] && m === "GET") {
          const tid = decodeURIComponent(parts[1]);
          const snap = crane.terminals.read(tid, Number(url.searchParams.get("since") ?? 0));
          if (!snap) return json(res, 404, { error: "terminal not found" });
          sseHead(res);
          protectStream(res, device.id);
          res.write(`data: ${JSON.stringify({ type: "snapshot", id: snap.id, lines: snap.lines, running: snap.running, exitCode: snap.exitCode, seq: snap.seq })}\n\n`);
          const unsub = crane.terminals.subscribe(tid, (ev) => {
            if (!res.writableEnded) res.write(`data: ${JSON.stringify(ev)}\n\n`);
          });
          const hb = setInterval(() => {
            if (!res.writableEnded) res.write(": ping\n\n");
          }, 15_000);
          hb.unref();
          const end = () => {
            clearInterval(hb);
            unsub();
          };
          req.once("aborted", end);
          res.once("close", end);
          return;
        }
        if (parts[1] && parts[2] === "input" && m === "POST") {
          const b = await readBody(req) ?? {};
          const ok = crane.terminals.write(decodeURIComponent(parts[1]), String(b.data ?? ""));
          return json(res, ok ? 200 : 404, { ok });
        }
        if (parts[1] && !parts[2] && m === "DELETE") {
          return json(res, 200, { ok: crane.terminals.kill(decodeURIComponent(parts[1])) });
        }
      }
      if (parts[0] === "ports" && !parts[1] && m === "GET") {
        return json(res, 200, { ports: await crane.terminals.discoverListeningPorts() });
      }

      // ---- M5: Unified Bots (merged Roles + 7 Platform Presets), Workspace Vault & LocalProxyBridge ----
      // ---- Bot pool (platform accounts, BotArk model). Separate from the Code pool (/api/quotas, /api/provider-instances). ----
      if (parts[0] === "bot-accounts") {
        const aid = parts[1];
        const pool = crane.botAccounts;
        const view = (a: BotAccount) => ({ ...a, hasCredential: pool.hasCredential(a.id) });
        if (!aid && m === "GET") {
          const bots = crane.bots.list();
          return json(res, 200, {
            accounts: pool.list().filter((a) => a.status !== "pending").map((a) => ({
              ...view(a), bots: a.botIds.map((id) => bots.find((b) => b.id === id)).filter(Boolean).map((b) => ({ id: b!.id, name: b!.name })),
            })),
            summary: pool.summary(),
            platforms: PLATFORM_BOT_PRESETS.map((p) => ({ id: p.presetId, name: p.name, url: p.url, accentColor: p.accentColor })),
          });
        }
        if (aid === "login" && !parts[2] && m === "POST") {
          const body = await readBody(req) ?? {};
          const started = pool.beginLogin({
            platformId: String(body.platformId ?? ""),
            ...(typeof body.accountId === "string" ? { accountId: body.accountId } : {}),
            ...(typeof body.botId === "string" ? { botId: body.botId } : {}),
            ...(typeof body.proxyUrl === "string" ? { proxyUrl: body.proxyUrl } : {}),
          });
          return json(res, 201, { account: view(started.account), loginUrl: started.loginUrl, partition: started.partition });
        }
        if (aid && parts[2] === "complete" && !parts[3] && m === "POST") {
          const body = await readBody(req) ?? {};
          const acc = pool.completeLogin(aid, { displayName: body.displayName, handle: body.handle });
          broadcastEvent("bot_accounts_updated", { accountId: aid });
          crane.audit.append("bot_account_signed_in", { accountId: aid, platform: acc.platformId, by: device.id });
          return json(res, 200, view(acc));
        }
        if (aid && parts[2] === "cancel" && !parts[3] && m === "POST") return json(res, 200, { ok: pool.cancelLogin(aid) });
        if (aid && parts[2] === "import" && !parts[3] && m === "POST") {
          const body = await readBody(req) ?? {};
          const acc = pool.importCredential(aid, String(body.kind ?? ""), String(body.value ?? ""));
          broadcastEvent("bot_accounts_updated", { accountId: aid }); return json(res, 200, view(acc));
        }
        if (aid && parts[2] === "status" && !parts[3] && m === "POST") {
          const body = await readBody(req) ?? {}, acc = pool.reportStatus(aid, { status: body.status, quota: body.quota });
          broadcastEvent("bot_accounts_updated", { accountId: aid }); // a probe can change the counts
          return json(res, 200, view(acc));
        }
        if (aid && parts[2] === "login-session" && !parts[3] && m === "GET") {
          // Desktop sign-in window / session import: the partition is derived here from the account id.
          const info = pool.loginSession(aid);
          // Same mode every Bot bound to this account mounts with: the account's own, else the global default.
          const network: BotEffectiveNetwork = info.hasProxy ? "proxy" : info.networkMode ?? crane.bots.getDefaultNetworkMode();
          return json(res, 200, {
            accountId: info.accountId, partition: info.partition, loginUrl: info.loginUrl, platformName: info.platformName, network,
            ...(info.hasProxy ? { proxyPath: `/api/bot-accounts/${encodeURIComponent(info.accountId)}/proxy-acquire` } : {}),
          });
        }
        if (aid && parts[2] === "network" && !parts[3] && (m === "PUT" || m === "POST")) {
          const body = await readBody(req) ?? {};
          const acc = pool.setNetworkMode(aid, body.mode);
          broadcastEvent("bot_accounts_updated", { accountId: aid });
          broadcastEvent("bots_updated", { accountNetwork: aid });
          crane.audit.append("bot_account_network_changed", { accountId: aid, mode: acc.networkMode ?? "default", by: device.id });
          return json(res, 200, view(acc));
        }
        if (aid && parts[2] === "proxy-acquire" && !parts[3] && m === "POST") {
          const rawUrl = pool.getProxyUrl(aid);
          if (!rawUrl) return json(res, 400, { error: "account has no bound proxy" });
          return json(res, 200, await crane.proxyBridge.acquire(rawUrl));
        }
        if (aid && !parts[2] && m === "GET") {
          const acc = pool.get(aid);
          return acc ? json(res, 200, view(acc)) : json(res, 404, { error: "没有这个 Bot 账号" });
        }
      }

      if (parts[0] === "bot-compute" && parts[1] === "capabilities" && !parts[2] && m === "GET") {
        return json(res, 200, getBotComputeCapabilities({ env: process.env, userHome: crane.userHome, craneHome: crane.home }));
      }

      if (parts[0] === "bots") {
        const bid = parts[1];
        const webProfile = (bot: BotRecord, accounts: BotAccount[]) => {
          const { linked, preferred } = linkedBotAccounts(bot, accounts);
          let url: URL | undefined;
          let platformOrigin: string | undefined;
          try {
            const parsed = new URL(bot.url ?? "");
            if (["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password) url = parsed;
            const preset = PLATFORM_BOT_PRESETS.find((entry) => entry.presetId === bot.presetId);
            if (preset?.url) platformOrigin = new URL(preset.url).origin;
          } catch {}
          // iter-1203 (user image 4): any linked account — pasted and BotArk-imported ones too — holds its session in ITS partition.
          const account = !bot.hasProxy && preferred && url?.origin === platformOrigin && platformOrigin ? preferred : undefined;
          const proxyProtected = Boolean(bot.hasProxy || linked.some((entry) => entry.hasProxy));
          const proxyUnavailable = !bot.hasProxy && !account && (preferred ? preferred.hasProxy : proxyProtected);
          const partition = account?.partition ?? `persist:crane-bot-${bot.id}`;
          const proxyPath = bot.hasProxy ? `/api/bots/${encodeURIComponent(bot.id)}/proxy-acquire` : account?.hasProxy
            ? `/api/bot-accounts/${encodeURIComponent(account.id)}/proxy-acquire` : undefined;
          // A dedicated proxy (the Bot's or its account's) always wins and stays fail-closed;
          // otherwise the Bot's visible network mode (or the global default) applies.
          // An account partition is one session shared by every Bot bound to it, so its mode comes from the
          // account (or the global default) — never from one Bot, which would flip the others' live session.
          const network: BotEffectiveNetwork = proxyPath ? "proxy" : account
            ? account.networkMode ?? crane.bots.getDefaultNetworkMode()
            : crane.bots.effectiveNetwork({ hasProxy: false, networkMode: bot.networkMode });
          const networkSource: "bot" | "account" = account && !bot.hasProxy ? "account" : "bot";
          return { url, partition, proxyPath, proxyProtected, proxyUnavailable, network, networkSource, accountId: account?.id, accountName: account?.displayName };
        };
        const viewBot = (bot: BotRecord, accounts: BotAccount[]) => {
          if (bot.transport !== "webview") return bot;
          const session = webProfile(bot, accounts);
          return {
            ...bot,
            webSessionKey: `${session.partition}:${session.proxyUnavailable ? "blocked" : session.network}`,
            webProxyProtected: session.proxyProtected,
            webNetworkMode: session.proxyUnavailable ? "blocked" : session.network,
            webNetworkSource: session.networkSource,
            ...(session.networkSource === "account" ? { webNetworkAccountId: session.accountId, webNetworkAccountName: session.accountName } : {}),
          };
        };
        if (!bid && m === "GET") {
          const accounts = crane.botAccounts.list();
          return json(res, 200, { bots: crane.bots.list().map((bot) => viewBot(bot, accounts)), presets: PLATFORM_BOT_PRESETS,
            network: { defaultMode: crane.bots.getDefaultNetworkMode() } });
        }
        if (bid === "network-default" && !parts[2] && (m === "PUT" || m === "POST")) {
          const body = await readBody(req) ?? {};
          const defaultMode = crane.bots.setDefaultNetworkMode(body.mode);
          broadcastEvent("bots_updated", { networkDefault: defaultMode });
          crane.audit.append("bot_network_default_changed", { mode: defaultMode, by: device.id });
          return json(res, 200, { defaultMode });
        }
        if (bid === "discover-botark" && !parts[2] && m === "GET") {
          return json(res, 200, discoverBotArkData({ userHome: crane.userHome }));
        }
        if (bid === "workspace-bundle" && parts[2] === "export" && !parts[3] && m === "POST") {
          const body = await readBody(req) ?? {};
          return json(res, 200, exportBotWorkspace(crane, body.passphrase));
        }
        if (bid === "workspace-bundle" && parts[2] === "import" && !parts[3] && m === "POST") {
          const body = await readBody(req) ?? {};
          const discovery = openBotWorkspace(body.bundle, body.passphrase);
          const { botIdsByExternal: _mapping, ...result } = applyBotArkDiscovery(discovery, crane.bots, crane.rooms, crane.workspaceVault, false, "crane-backup", new Set(crane.agents.keys()));
          broadcastEvent("bots_updated", { imported: result.importedBots.length });
          crane.audit.append("bot_workspace_restored", { by: device.id, bots: result.importedBots.length, rooms: result.importedRooms.length });
          return json(res, 200, result);
        }
        if (bid === "import-botark" && !parts[2] && m === "POST") {
          const body = await readBody(req) ?? {};
          const disc = discoverBotArkData({
            userHome: crane.userHome,
            ...(typeof body.bothubDir === "string" && body.bothubDir.trim() ? { bothubDir: body.bothubDir.trim() } : {}),
          });
          if (body.preview === true) {
            return json(res, 200, {
              source: disc.bothubDir, bots: disc.bots.map((bot) => ({ name: bot.name, platform: bot.presetId, messages: bot.messages.length })),
              rooms: disc.rooms.map((room) => ({ name: room.title, messages: room.messages.length })),
              accounts: disc.accounts.length, directories: disc.trustedDirectories,
            });
          }
          if (!disc.bothubDir && !disc.dotAccountsPath) return json(res, 404, { error: "未找到本机 BotArk 数据" });
          const { botIdsByExternal, ...imported } = applyBotArkDiscovery(disc, crane.bots, crane.rooms, crane.workspaceVault, body.includeDirectories === true);
          // BotArk platform accounts go to the Bot pool only (never the Code pool).
          const botIdsByAccount = new Map<string, string[]>();
          for (const src of disc.bots) {
            const target = botIdsByExternal.get(src.id);
            if (!target) continue;
            for (const accId of src.accountIds) {
              const ids = botIdsByAccount.get(accId) ?? [];
              if (!ids.includes(target)) botIdsByAccount.set(accId, [...ids, target]);
            }
          }
          const botPool = crane.botAccounts.importDiscovered(disc.accounts, botIdsByAccount);
          broadcastEvent("bots_updated", { imported: imported.importedBots.length, updated: imported.updatedBots.length });
          broadcastEvent("bot_accounts_updated", { added: botPool.added });
          crane.audit.append("bots_botark_imported", {
            importedBots: imported.importedBots.length,
            updatedBots: imported.updatedBots.length,
            skippedBots: imported.skippedBots,
            accountsFound: disc.accounts.length,
            importedMounts: imported.importedMounts.length,
            importedRooms: imported.importedRooms.length,
            by: device.id,
          });
          return json(res, 200, {
            ok: true,
            sourceFound: true,
            bothubDir: disc.bothubDir,
            accountsFound: disc.accounts.length,
            botPoolAdded: botPool.added,
            ...imported,
          });
        }
        if (bid && parts[2] === "sync-botark" && !parts[3] && m === "POST") {
          const bot = crane.bots.get(bid);
          if (!bot) return json(res, 404, { error: "找不到这个 Bot" });
          if (bot.migratedFrom !== "botark") return json(res, 409, { error: "这个 Bot 没有 BotArk 同步来源" });
          if (isAnyBotRunning(bid)) return json(res, 409, { error: "请等当前回复结束后再同步历史" });
          const bothubDir = crane.bots.getBotArkSourceDirectory(bid);
          const discovery = discoverBotArkData({ userHome: crane.userHome, bothubDir });
          const externalId = bot.externalId ?? bot.id;
          const source = discovery.bots.find((candidate) => candidate.id === externalId);
          if (!source) return json(res, 404, { error: "原 BotArk 数据中找不到这个 Bot，请确认原数据目录仍可读取" });
          const result = applyBotArkDiscovery({ ...discovery, bots: [source], rooms: [] }, crane.bots, crane.rooms, crane.workspaceVault, false, "botark", undefined, bid);
          if (result.botIdsByExternal.get(externalId) !== bid) return json(res, 409, { error: "BotArk 数据与此 Bot 的来源不一致" });
          broadcastEvent("bots_updated", { botId: bid });
          return json(res, 200, { addedMessages: result.importedMessages });
        }
        if (!bid && m === "POST") {
          const body = await readBody(req) ?? {};
          const rawApiKey = typeof body.botApiKey === "string" ? body.botApiKey.trim() : "";
          const { botApiKey: _omitApiKey, migratedFrom: _source, externalId: _external, externalAccountId: _account, botArkNotes: _notes, ...createInput } = body;
          const created = crane.bots.create({
            ...createInput,
            ...(rawApiKey ? { hasBotApiKey: true } : {}),
          });
          if (rawApiKey) crane.botRuntimeCredentials.setApiKey(created.id, rawApiKey);
          broadcastEvent("bots_updated", { botId: created.id });
          return json(res, 201, created);
        }
        if (bid === "order" && !parts[2] && m === "POST") {
          const body = await readBody(req) ?? {};
          crane.bots.reorder(body.ids);
          broadcastEvent("bots_updated", {});
          return json(res, 200, { ok: true });
        }
        if (bid && !parts[2] && m === "GET") {
          const bot = crane.bots.get(bid);
          return bot ? json(res, 200, viewBot(bot, crane.botAccounts.list())) : json(res, 404, { error: "no such bot" });
        }
        if (bid && parts[2] === "web-session" && !parts[3] && m === "GET") {
          const bot = crane.bots.get(bid);
          if (!bot || bot.transport !== "webview") return json(res, 404, { error: "这个 Bot 没有原生网页" });
          const session = webProfile(bot, crane.botAccounts.list());
          if (!session.url) return json(res, 400, { error: "这个 Bot 的网页地址无效" });
          if (session.proxyUnavailable) return json(res, 409, { error: "当前网页与账号的代理配置不匹配，请在详情中检查网页地址和代理。" });
          return json(res, 200, {
            url: session.url.href, partition: session.partition, proxyPath: session.proxyPath, network: session.network,
            ...(session.accountId ? { accountId: session.accountId } : {}),
            permissions: crane.bots.listWebPermissions(bot.id),
          });
        }
        if (bid && parts[2] === "web-permissions" && !parts[3]) {
          const bot = crane.bots.get(bid);
          if (!bot) return json(res, 404, { error: "找不到这个 Bot" });
          if (m === "GET") return json(res, 200, { permissions: crane.bots.listWebPermissions(bid) });
          if (m === "POST") {
            // "Always allow" is only written from the desktop shell's permission prompt, after the user chose it
            // there. A paired phone/browser token can list and revoke grants but never silently add one.
            if (!device.desktop) return json(res, 403, { error: "只能在桌面应用的权限提示里选择「始终允许」" });
            const body = await readBody(req) ?? {};
            const permissions = crane.bots.grantWebPermission(bid, body.origin, body.permission);
            broadcastEvent("bots_updated", { botId: bid, permissions: true });
            crane.audit.append("bot_web_permission_granted", { botId: bid, origin: String(body.origin ?? "").slice(0, 200), permission: String(body.permission ?? ""), by: device.id });
            return json(res, 200, { permissions });
          }
          if (m === "DELETE") {
            const body = await readBody(req) ?? {};
            const permissions = crane.bots.revokeWebPermission(bid, body.origin, body.permission);
            broadcastEvent("bots_updated", { botId: bid, permissions: true });
            crane.audit.append("bot_web_permission_revoked", { botId: bid, origin: String(body.origin ?? "*").slice(0, 200), permission: String(body.permission ?? "*"), by: device.id });
            return json(res, 200, { permissions });
          }
        }
        if (bid && !parts[2] && m === "PATCH") {
          const { externalId: _external, externalAccountId: _account, botArkNotes: _notes, webPermissions: _grants, ...patch } = await readBody(req) ?? {};
          const refusal = checkBotPatch(crane.vault, bid, patch); // LV-R02: same pool checks as PATCH …/compute
          if (refusal) return json(res, 400, { error: refusal });
          const updated = crane.bots.update(bid, "name" in patch ? { ...patch, name: crane.bots.checkName(bid, patch.name) } : patch);
          broadcastEvent("bots_updated", { botId: bid });
          return json(res, 200, updated);
        }
        if (bid && !parts[2] && m === "DELETE") {
          const ok = crane.bots.remove(bid);
          crane.botRuntimeCredentials.clearApiKey(bid);
          if (ok) broadcastEvent("bots_updated", { botId: bid, removed: true });
          return json(res, ok ? 200 : 404, { ok });
        }
        if (bid && parts[2] === "compute" && parts[3] === "probe" && !parts[4] && m === "POST") {
          const bot = crane.bots.get(bid);
          if (!bot) return json(res, 404, { error: "no such bot" });
          const body = await readBody(req).catch(() => ({})) ?? {};
          const host = body.computeHost !== undefined ? validateBotComputeHost(body.computeHost) : (bot.computeHost ?? { mode: "local" as const });
          const result = await probeComputeHost(host, { env: process.env, userHome: crane.userHome, craneHome: crane.home });
          return json(res, 200, result);
        }
        if (bid && parts[2] === "compute" && parts[3] === "login-cli" && !parts[4] && m === "POST") {
          const bot = crane.bots.get(bid);
          if (!bot) return json(res, 404, { error: "no such bot" });
          const body = await readBody(req).catch(() => ({})) ?? {};
          const agent = typeof body.agent === "string" && body.agent.trim()
            ? body.agent.trim()
            : bot.runtimeBinding?.subscriptionAgent;
          if (!agent || !(BOT_SUBSCRIPTION_AGENTS as readonly string[]).includes(agent)) {
            return json(res, 400, { error: `agent must be one of ${BOT_SUBSCRIPTION_AGENTS.join(", ")}` });
          }
          const profileMode: BotCliProfileMode =
            body.cliProfileMode === "isolated" || body.cliProfileMode === "inherit"
              ? body.cliProfileMode
              : (bot.runtimeBinding?.cliProfileMode ?? "inherit");
          const result = startBotSubscriptionLogin(crane.home, bid, agent as BotSubscriptionAgent, profileMode, typeof body.launch === "boolean" ? body.launch : undefined);
          crane.audit.append("bot_cli_login_started", { botId: bid, agent, cliProfileMode: profileMode, by: device.id });
          return json(res, 200, { ok: true, ...result });
        }
        // iter-1203 P0-3: the channels opened to this Bot, for its 号池 picker (ids, labels, models; never a key), plus the closed ones to open.
        if (bid && parts[2] === "pool-options" && !parts[3] && m === "GET") {
          if (!crane.bots.get(bid)) return json(res, 404, { error: "no such bot" });
          return json(res, 200, botPoolOptions(crane.vault, bid));
        }
        // iter-1203 P0-3: move the Bot's own API key into the pool (user confirmed). Dedup by fingerprint; the key is never echoed.
        if (bid && parts[2] === "move-api-key-to-pool" && !parts[3] && m === "POST") {
          const r = moveBotKeyToPool(crane, bid, await readBody(req) ?? {}, device.id);
          if (r.status === 200) broadcastEvent("bots_updated", { botId: bid });
          return json(res, r.status, r.body);
        }
        if (bid && parts[2] === "compute" && !parts[3] && m === "PATCH") {
          const bot = crane.bots.get(bid);
          if (!bot) return json(res, 404, { error: "no such bot" });
          const body = await readBody(req) ?? {};
          const computeHost = body.computeHost !== undefined ? validateBotComputeHost(body.computeHost) : undefined;
          const runtimeBinding = body.runtimeBinding !== undefined ? validateBotRuntimeBinding(body.runtimeBinding) : undefined;
          const poolRefusal = runtimeBinding ? botPoolBindingError(crane.vault, bid, runtimeBinding) : undefined; // iter-1203 P0-3
          if (poolRefusal) return json(res, 400, { error: poolRefusal });
          if (body.botApiKey === null || body.botApiKey === "") {
            crane.botRuntimeCredentials.clearApiKey(bid);
          } else if (typeof body.botApiKey === "string" && body.botApiKey.trim()) {
            crane.botRuntimeCredentials.setApiKey(bid, body.botApiKey.trim());
          }
          const updated = crane.bots.update(bid, {
            ...(computeHost !== undefined ? { computeHost } : {}),
            ...(runtimeBinding !== undefined ? { runtimeBinding } : {}),
            hasBotApiKey: crane.botRuntimeCredentials.hasApiKey(bid),
            ...(body.transport === "native" || body.transport === "webview" ? { transport: body.transport } : {}),
          });
          broadcastEvent("bots_updated", { botId: bid });
          return json(res, 200, { bot: updated, hasBotApiKey: Boolean(updated.hasBotApiKey) });
        }
        if (bid && parts[2] === "memory") {
          const mem = crane.botMemory(bid);
          if (!parts[3] && m === "GET") {
            const notes = mem.notes();
            try {
              const facts = mem.facts();
              const before = url.searchParams.get("before");
              if (before !== null && (!/^\d+$/.test(before) || !Number.isSafeInteger(Number(before)))) {
                return json(res, 400, { error: "bad memory cursor" });
              }
              const visible = before === null ? facts : facts.filter((fact) => fact.recordedAt < Number(before));
              const page = visible.slice(0, 30);
              return json(res, 200, {
                notes,
                enabled: true,
                facts: page,
                nextBefore: visible.length > page.length ? page.at(-1)?.recordedAt : undefined,
                namespaceDir: mem.dir,
                origin: "bot",
              });
            } catch (error) {
              if ((error as { status?: number }).status !== 409) throw error;
              return json(res, 200, { notes, enabled: true, facts: [], factsUnavailable: true, namespaceDir: mem.dir, origin: "bot" });
            }
          }
          if (!parts[3] && m === "POST") {
            const body = await readBody(req) ?? {};
            const note = typeof body.note === "string" ? body.note : "";
            assertCleanMemoryNote(note);
            const sessionId = typeof body.sessionId === "string" && /^[\w-]{1,160}$/.test(body.sessionId) ? body.sessionId : "bot-manual";
            const turn = Number.isSafeInteger(Number(body.turn)) && Number(body.turn) > 0 ? Number(body.turn) : 1;
            if (typeof body.key === "string" && body.key.trim()) {
              const fact = mem.rememberFact(body.key.trim(), note, { sessionId, turn, origin: "bot" });
              return json(res, 201, { fact, origin: "bot", namespaceDir: mem.dir });
            }
            mem.remember(note);
            return json(res, 201, { ok: true, notes: mem.notes(), origin: "bot", namespaceDir: mem.dir });
          }
          if (parts[3] === "facts" && !parts[4] && (m === "GET" || m === "DELETE")) {
            const keys = url.searchParams.getAll("key");
            if (keys.length !== 1 || keys[0].length > 160) return json(res, 400, { error: "one memory key is required" });
            if (m === "DELETE") {
              const revision = url.searchParams.get("revision");
              if (revision === null || !/^\d+$/.test(revision) || !Number.isSafeInteger(Number(revision))) {
                return json(res, 400, { error: "memory revision is required" });
              }
              const latest = mem.fact(keys[0]);
              if (!latest) return json(res, 200, { removed: false });
              if (latest.recordedAt !== Number(revision)) return json(res, 409, { error: "memory_revision_changed" });
              return json(res, 200, { removed: mem.forgetFact(keys[0]), origin: "bot" });
            }
            const history = mem.factHistory(keys[0]);
            return json(res, 200, { history: history.slice(0, 30), revisionCount: history.length, origin: "bot" });
          }
          if (parts[3] && parts[3] !== "facts" && !parts[4]) {
            const factId = parts[3];
            if (m === "GET") {
              return json(res, 200, {
                key: factId,
                fact: mem.fact(factId) ?? null,
                history: mem.factHistory(factId).slice(0, 30),
                origin: "bot",
                namespaceDir: mem.dir,
              });
            }
            if (m === "PUT" || m === "PATCH" || m === "POST") {
              const body = await readBody(req) ?? {};
              const note = typeof body.note === "string" ? body.note : "";
              assertCleanMemoryNote(note);
              const sessionId = typeof body.sessionId === "string" && /^[\w-]{1,160}$/.test(body.sessionId) ? body.sessionId : "bot-manual";
              const turn = Number.isSafeInteger(Number(body.turn)) && Number(body.turn) > 0 ? Number(body.turn) : 1;
              const fact = mem.rememberFact(factId, note, { sessionId, turn, origin: "bot" });
              return json(res, 200, { fact, origin: "bot", namespaceDir: mem.dir });
            }
            if (m === "DELETE") {
              const revision = url.searchParams.get("revision");
              if (revision !== null) {
                if (!/^\d+$/.test(revision) || !Number.isSafeInteger(Number(revision))) {
                  return json(res, 400, { error: "memory revision is required" });
                }
                const latest = mem.fact(factId);
                if (!latest) return json(res, 200, { removed: false });
                if (latest.recordedAt !== Number(revision)) return json(res, 409, { error: "memory_revision_changed" });
              }
              return json(res, 200, { removed: mem.forgetFact(factId), origin: "bot" });
            }
          }
        }
        if (bid && parts[2] === "models" && !parts[3] && m === "GET") {
          if (crane.hermesBots.isConfigured(bid)) {
            const state = await crane.hermesBots.inspect(bid);
            return json(res, 200, { models: (state.models ?? []).flatMap((model) => typeof model.id === "string" ? [model.id] : []) });
          }
          return json(res, 200, { models: crane.botModels(bid) });
        }
        if (bid && parts[2] === "hermes") {
          if (!parts[3] && m === "GET") return json(res, 200, crane.hermesBots.isConfigured(bid) ? await crane.hermesBots.inspect(bid) : { configuration: null });
          if (!parts[3] && m === "POST") {
            const configuration = await crane.hermesBots.configure(bid, await readBody(req) ?? {});
            broadcastEvent("bots_updated", { botId: bid });
            return json(res, 200, { configuration });
          }
          if (parts[3] === "action" && !parts[4] && m === "POST") {
            const state = await crane.hermesBots.action(bid, await readBody(req) ?? {});
            broadcastEvent("bots_updated", { botId: bid });
            return json(res, 200, state);
          }
        }
        if (bid && parts[2] === "proxy-acquire" && !parts[3] && m === "POST") {
          const rawUrl = crane.bots.getProxyUrl(bid);
          if (!rawUrl) return json(res, 400, { error: "bot has no configured upstream proxy" });
          const handle = await crane.proxyBridge.acquire(rawUrl);
          return json(res, 200, handle);
        }
        if (bid && parts[2] === "sessions") {
          const bot = crane.bots.get(bid);
          if (!bot) return json(res, 404, { error: "no such bot" });
          const sid = parts[3] ? decodeURIComponent(parts[3]) : undefined;
          if (!sid && m === "GET") {
            return json(res, 200, { sessions: crane.bots.listSessions(bid) });
          }
          if (!sid && m === "POST") {
            const b = await readBody(req) ?? {};
            const session = crane.bots.createSession(bid, {
              title: typeof b.title === "string" ? b.title : undefined,
              derivedFromThreadId: typeof b.derivedFromThreadId === "string" ? b.derivedFromThreadId : undefined,
              derivedFromThreadTitle: typeof b.derivedFromThreadTitle === "string" ? b.derivedFromThreadTitle : undefined,
            });
            broadcastEvent("bots_updated", { botId: bid, sessionId: session.id });
            return json(res, 201, { session });
          }
          if (sid && !parts[4] && m === "PATCH") {
            const b = await readBody(req) ?? {};
            // R2a: filing (projectId / pinned) without a title leaves the title alone; a title alone renames as before.
            const filing = b.projectId !== undefined || b.pinned !== undefined;
            if (filing) crane.bots.updateSession(bid, sid, { projectId: b.projectId, pinned: b.pinned });
            const session = filing && b.title === undefined ? crane.bots.getSession(bid, sid)!
              : crane.bots.renameSession(bid, sid, typeof b.title === "string" ? b.title : "");
            broadcastEvent("bots_updated", { botId: bid, sessionId: sid });
            return json(res, 200, { session });
          }
          if (sid && !parts[4] && m === "DELETE") {
            const existing = crane.bots.getSession(bid, sid);
            if (!existing) return json(res, 404, { error: "no such session" });
            const turnKey = botTurnKey(bid, existing.scope);
            const active = botTurns.get(turnKey);
            if (active) {
              active.abort();
              botTurns.delete(turnKey);
            }
            crane.bots.deleteSession(bid, sid);
            broadcastEvent("bots_updated", { botId: bid, sessionId: sid, removed: true });
            return json(res, 200, { ok: true });
          }
        }
        if (bid && parts[2] === "messages" && !parts[3] && m === "GET") {
          const bot = crane.bots.get(bid);
          if (!bot) return json(res, 404, { error: "no such bot" });
          const requestedSessionId = url.searchParams.get("sessionId")?.trim() || undefined;
          const derivedSession = requestedSessionId ? crane.bots.getSession(bid, requestedSessionId) : undefined;
          const scope = resolveBotScope(bid, requestedSessionId);
          const stored = crane.bots.getMessages(bid, scope);
          const roleCardId = [...stored].reverse().find((event) => event.type === "user")?.roleCardId;
          const account = crane.hermesBots.configuration(bid);
          const targetSessionId = requestedSessionId ?? account?.sessionId;
          const isRemote = Boolean(targetSessionId && url.searchParams.get("local") !== "1" && crane.hermesBots.isConfigured(bid));
          let messages: Array<{ id: string | number; type: string; text: string; ts: number; roleCardId?: string | null; origin?: "botark" }> = stored;
          if (isRemote && targetSessionId) {
            if (derivedSession) {
              try {
                const remote = await crane.hermesBots.history(bid, targetSessionId);
                messages = remote.length > 0 || stored.length === 0 ? remote : stored;
              } catch {
                messages = stored;
              }
            } else {
              messages = await crane.hermesBots.history(bid, targetSessionId);
            }
          }
          return json(res, 200, { messages, roleCardId, running: isBotRunning(bid, scope), sessionId: targetSessionId, native: Boolean(account) });
        }
        if (bid && parts[2] === "messages" && !parts[3] && m === "DELETE") {
          const bot = crane.bots.get(bid);
          if (!bot) return json(res, 404, { error: "no such bot" });
          const requestedSessionId = url.searchParams.get("sessionId")?.trim() || undefined;
          const scope = resolveBotScope(bid, requestedSessionId);
          if (isBotRunning(bid, scope)) return json(res, 409, { error: "Bot 正在回复，停止后再清空对话" });
          // RB2 BL-02: the model context (bot-memory session log) is cleared with the transcript.
          // Review N-4: the context goes first, so a damaged session log leaves the transcript untouched and says so.
          try {
            if (!crane.hermesBots.isConfigured(bid)) crane.clearBotContext(bid, scope, requestedSessionId);
          } catch (e) {
            return json(res, 500, { error: `清空模型上下文失败，对话未改动：${redactText(String((e as Error)?.message ?? e))}` });
          }
          crane.bots.clearMessages(bid, scope);
          broadcastEvent("bots_updated", { botId: bid, ...(requestedSessionId ? { sessionId: requestedSessionId } : {}) });
          return json(res, 200, { ok: true });
        }
        if (bid && parts[2] === "deliveries" && !parts[3] && m === "GET") {
          const bot = crane.bots.get(bid);
          if (!bot) return json(res, 404, { error: "no such bot" });
          const sessionId = url.searchParams.get("sessionId")?.trim() || undefined;
          const scope = resolveBotScope(bid, sessionId);
          return json(res, 200, { deliveries: crane.botDelivery.listForBot(bid, sessionId), running: isBotRunning(bid, scope) });
        }
        const matchPostBaselineReply = async (rec: import("./bot-delivery.ts").DeliveryRecord): Promise<{ text: string; sessionId?: string } | null> => {
          const needle = rec.prompt?.trim();
          if (!needle) return null;
          const scope = resolveBotScope(bid, rec.sessionId);
          const msgs: Array<{ id?: string | number; type: string; text: string; ts?: number; runId?: string }> = crane.hermesBots.isConfigured(bid)
            ? await crane.hermesBots.history(bid, rec.sessionId)
            : crane.bots.getMessages(bid, scope);
          if (rec.runId) {
            const byRun = [...msgs].reverse().find((row) => row.type === "assistant" && row.runId === rec.runId);
            if (byRun?.text) return { text: byRun.text };
          }
          let startIdx = -1;
          if (rec.baselineLastId) {
            for (let i = msgs.length - 1; i >= 0; i--) {
              if (msgs[i].id !== undefined && msgs[i].id !== null && String(msgs[i].id) === rec.baselineLastId) { startIdx = i + 1; break; }
            }
          }
          if (startIdx < 0 && typeof rec.baselineCount === "number") {
            startIdx = Math.max(0, rec.baselineCount);
          }
          if (startIdx < 0 || startIdx >= msgs.length) return null;
          const tail = msgs.slice(startIdx);
          for (let idx = tail.length - 1; idx >= 0; idx--) {
            const row = tail[idx];
            if (row.type === "user" && row.text.trim() === needle) {
              const reply = tail.slice(idx + 1).find((next) => next.type === "assistant");
              if (reply) return { text: reply.text };
              break;
            }
          }
          return null;
        };
        if (bid && parts[2] === "deliveries" && parts[3] && parts[4] === "reconcile" && !parts[5] && m === "POST") {
          const bot = crane.bots.get(bid);
          if (!bot) return json(res, 404, { error: "no such bot" });
          const rec = crane.botDelivery.get(bid, parts[3]);
          if (!rec) return json(res, 404, { error: "delivery not found" });
          const recScope = resolveBotScope(bid, rec.sessionId);
          const reconcile = async () => {
            if (rec.status === "done" || rec.status === "failed_not_accepted" || isBotRunning(bid, recScope)) return rec;
            const snapshotVersion = rec.version ?? 0;
            if (crane.botOwnsTranscript(bid)) {
              // RB2 BU-09: Crane holds the whole conversation; nothing running means the transcript is final.
              const rows = crane.bots.getMessages(bid, recScope);
              const exact = rows.some((row) => String(row.id) === rec.requestId)
                ? rows.find((row) => String(row.id) === `${rec.requestId}:reply`) : undefined;
              // Review S-2: rows written before RB2 carry random ids; the baseline match runs before a retry is offered.
              const reply = exact ?? await matchPostBaselineReply(rec).catch(() => null);
              // Review S-1: a turn that may have run a tool step (uncertain) stays uncertain; only an orphan is retryable.
              if (!reply && rec.status === "uncertain") return rec;
              // QA1 NT-PERF-04: the upstream already streamed output before Crane died — it was accepted and may be billed.
              if (!reply && rec.upstreamOutput) return settleInterruptedDelivery(crane.botDelivery, crane.bots, rec, recScope, snapshotVersion);
              return crane.botDelivery.resolve(bid, rec.requestId, reply
                ? { status: "done", text: reply.text, ...(exact?.status === "cancelled" ? { cancelled: true } : {}) }
                : { status: "failed_not_accepted", error: "回合没有完成，可以重试" }, { expectedVersion: snapshotVersion }) ?? rec;
            }
            try {
              const matched = await matchPostBaselineReply(rec);
              if (matched) {
                return crane.botDelivery.resolve(
                  bid,
                  rec.requestId,
                  { status: "done", text: matched.text },
                  { expectedVersion: snapshotVersion },
                ) ?? crane.botDelivery.get(bid, rec.requestId) ?? rec;
              }
            } catch {
              // Keep uncertain if remote history is currently unreachable
            }
            const latest = crane.botDelivery.get(bid, rec.requestId);
            if (latest && (latest.status === "sending" || latest.status === "accepted") && (latest.version ?? 0) === snapshotVersion) {
              return crane.botDelivery.resolve(
                bid,
                rec.requestId,
                { status: "uncertain" },
                { expectedVersion: snapshotVersion },
              ) ?? latest;
            }
            return latest ?? rec;
          };
          return json(res, 200, { record: await reconcile(), running: isBotRunning(bid, recScope) });
        }
        if (bid && parts[2] === "chat" && !parts[3] && m === "POST") {
          const b = await readBody(req) ?? {};
          const prompt = String(b.text ?? "").trim();
          if (!prompt) return json(res, 400, { error: "text required" });
          const bot = crane.bots.get(bid);
          if (!bot) return json(res, 404, { error: "no such bot" });
          if (bot.archivedAt) return json(res, 409, { error: "该 Bot 已归档，恢复后可以继续发送消息。", delivery: "failed_not_accepted" });
          if (typeof b.roleCardId === "string") crane.roleCards.get(b.roleCardId);
          const explicitSessionId = typeof b.sessionId === "string" && b.sessionId.trim() ? b.sessionId.trim() : undefined;
          const scope = resolveBotScope(bid, explicitSessionId);
          const turnKey = botTurnKey(bid, scope);
          const requestId = typeof b.requestId === "string" ? b.requestId : randomUUID();
          const existing = crane.botDelivery.get(bid, requestId);
          if (botTurns.has(turnKey) && (!existing || existing.status !== "done")) {
            return json(res, 409, {
              error: existing ? "消息正在发送中，请等待或刷新核对结果" : "this Bot is already answering",
              ...(existing ? { delivery: existing.status, record: existing } : {}),
            });
          }
          // Reserve before fetching remote history. A completed retry can replay its stored
          // result without taking ownership of the running Bot.
          const ac = existing?.status === "done" ? undefined : new AbortController();
          if (ac) botTurns.set(turnKey, ac);
          try {
            const hermesCfg = crane.hermesBots.configuration(bid);
            const deliverySessionId = explicitSessionId ?? hermesCfg?.sessionId;
            let baselineMeta: { baselineCount?: number; baselineLastId?: string; baselineLastTs?: number } = {};
            if (!existing || existing.status === "failed_not_accepted") {
              try {
                const baselineMsgs: Array<{ id?: string | number; ts?: number }> = crane.hermesBots.isConfigured(bid)
                  ? (deliverySessionId ? await crane.hermesBots.history(bid, deliverySessionId) : [])
                  : crane.bots.getMessages(bid, scope);
                const lastMsg = baselineMsgs[baselineMsgs.length - 1];
                baselineMeta = {
                  baselineCount: baselineMsgs.length,
                  ...(lastMsg?.id !== undefined && lastMsg.id !== null ? { baselineLastId: String(lastMsg.id) } : {}),
                  ...(typeof lastMsg?.ts === "number" ? { baselineLastTs: lastMsg.ts } : {}),
                };
              } catch {}
            }
            if (ac?.signal.aborted) return json(res, 409, { error: "Bot request was cancelled before sending" });
            const delivery = crane.botDelivery.start(
              bid,
              requestId,
              {
                text: prompt,
                model: b.model,
                roleCardId: b.roleCardId,
                injectPersona: b.injectPersona,
                personaRoleId: b.personaRoleId,
                ...(explicitSessionId ? { sessionId: explicitSessionId } : {}),
              },
              {
                ...(deliverySessionId ? { sessionId: deliverySessionId } : {}),
                prompt,
                ...(typeof b.model === "string" && b.model.trim() ? { model: b.model.trim() } : {}),
                ...baselineMeta,
              },
            );
            if (!delivery.created) {
              if (delivery.current.status === "done") {
                sseHead(res);
                res.end(`data: ${JSON.stringify({ type: "done", text: delivery.current.text, status: "done", requestId })}\n\n`);
                return;
              }
              if (delivery.current.status === "uncertain" && delivery.current.prompt?.trim()) {
                try {
                  const matched = await matchPostBaselineReply(delivery.current);
                  if (matched) {
                    crane.botDelivery.resolve(
                      bid,
                      requestId,
                      { status: "done", text: matched.text },
                      { expectedVersion: delivery.current.version ?? 0 },
                    );
                    sseHead(res);
                    res.end(`data: ${JSON.stringify({ type: "done", text: matched.text, status: "done", requestId })}\n\n`);
                    return;
                  }
                } catch {}
              }
              return json(res, 409, {
                error: delivery.current.status === "uncertain"
                  ? "送达状态待确认，请核对会话记录，避免重复发送"
                  : "delivery already in progress or awaiting confirmation",
                delivery: delivery.current.status,
                record: delivery.current,
              });
            }
            if (!ac) throw new Error("completed Bot delivery cannot start a new turn");
            sseHead(res);
            protectStream(res, device.id);
            broadcastEvent("bots_updated", { botId: bid, ...(explicitSessionId ? { sessionId: explicitSessionId } : {}), running: true });
            const emit = (event: Record<string, unknown>) => {
              if (!res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`);
            };
            let wasAccepted = false;
            const definitelyNotAccepted = (err: any): boolean => {
              if (err?.notAccepted === true) return true;
              if (wasAccepted || err?.accepted === true) return false;
              const code = err?.code || err?.cause?.code;
              if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "EHOSTUNREACH") return true;
              const st = Number(err?.status ?? 0);
              if ([400, 401, 403, 404, 409, 413, 422, 429, 503].includes(st)) return true;
              const msg = String(err?.message ?? err ?? "");
              return /没有连接|尚未连接|未配置|no such bot|not found|unauthorized|forbidden|invalid .* key/i.test(msg);
            };
            try {
              const final = await crane.runStandaloneBotTurn(
                bid,
                prompt,
                (d) => {
                  if (!wasAccepted) {
                    wasAccepted = true;
                    delivery.update("accepted", undefined, { upstreamOutput: true }); // QA1 NT-PERF-04 上游已出字
                    emit({ type: "accepted", requestId });
                  }
                  emit({ type: d.type === "reasoning" ? "thought" : "delta", text: d.text });
                },
                ac.signal,
                {
                  ...(typeof b.model === "string" && b.model.trim() ? { model: b.model.trim() } : {}),
                  ...(typeof b.injectPersona === "boolean" ? { injectPersona: b.injectPersona } : {}),
                  ...(typeof b.personaRoleId === "string" && b.personaRoleId.trim() ? { personaRoleId: b.personaRoleId.trim() } : {}),
                  ...(typeof b.roleCardId === "string" || b.roleCardId === null ? { roleCardId: b.roleCardId } : {}),
                  ...(scope ? { scope } : {}),
                  ...(explicitSessionId ? { sessionId: explicitSessionId } : {}),
                  requestId,
                  emit: (event) => {
                    if (event.type === "accepted") {
                      if (wasAccepted) return;
                      wasAccepted = true;
                      delivery.update("accepted", undefined, typeof event.sessionId === "string" ? { sessionId: event.sessionId } : undefined);
                      emit({ ...event, requestId });
                      return;
                    }
                    if (event.type === "run_id" && typeof event.runId === "string") {
                      delivery.update("accepted", undefined, {
                        runId: event.runId,
                        ...(typeof event.sessionId === "string" ? { sessionId: event.sessionId } : {}),
                      });
                      emit({ ...event, requestId });
                      return;
                    }
                    emit(event);
                  },
                },
              );
              delivery.update("done", final);
              emit({ type: "done", text: final, status: "done", requestId });
            } catch (e: any) {
              if (e?.cancelled === true && typeof e.partial === "string") {
                // RB2 BU-09: a stop is a final state — the streamed part is stored and shown as stopped.
                delivery.update("done", e.partial, { cancelled: true });
                emit({ type: "done", text: e.partial, status: "cancelled", requestId });
                return;
              }
              if (e?.truncated === true && typeof e.partial === "string") { delivery.update("done", e.partial); emit({ type: "done", text: e.partial, status: "limit", requestId }); return; } // QA1 NT-UI-02 截断≠发送失败
              const errMsg = redactText(String(e?.message ?? e));
              const nextStatus = definitelyNotAccepted(e) ? "failed_not_accepted" : "uncertain";
              delivery.update(nextStatus, undefined, errMsg);
              emit({ type: "error", text: errMsg, deliveryStatus: nextStatus, requestId,
                ...(e?.code === "bot_configuration_required" ? { code: e.code } : {}) });
            } finally {
              if (!res.destroyed && !res.writableEnded) res.end();
            }
            return;
          } finally {
            if (ac && botTurns.get(turnKey) === ac) {
              botTurns.delete(turnKey);
              broadcastEvent("bots_updated", { botId: bid, ...(explicitSessionId ? { sessionId: explicitSessionId } : {}), running: false });
            }
          }
        }
        if (bid && parts[2] === "cancel" && !parts[3] && m === "POST") {
          const b = await readBody(req).catch(() => ({})) ?? {};
          const sid = typeof b.sessionId === "string" && b.sessionId.trim() ? b.sessionId.trim() : undefined;
          const scope = resolveBotScope(bid, sid);
          const turnKey = botTurnKey(bid, scope);
          const turn = botTurns.get(turnKey);
          if (!turn) return json(res, 409, { error: "Bot has no running turn" });
          if (botTurns.get(turnKey) !== turn) return json(res, 409, { error: "Bot turn already ended" });
          try {
            if (crane.hermesBots.isRunning(bid)) {
              await crane.hermesBots.action(bid, {
                action: "stop",
                ...(sid ? { sessionId: sid } : {}),
              });
            }
          } finally { turn.abort(); }
          return json(res, 200, { ok: true });
        }
      }

      if (parts[0] === "vault" && parts[1] === "mounts") {
        const vid = parts[2];
        if (!vid && m === "GET") return json(res, 200, { mounts: crane.workspaceVault.listMounts() });
        if (!vid && m === "POST") {
          const b = await readBody(req) ?? {};
          const mount = crane.workspaceVault.addMount(String(b.rootPath ?? ""), typeof b.label === "string" ? b.label : undefined);
          return json(res, 201, mount);
        }
        if (vid && !parts[3] && m === "DELETE") return json(res, 200, { ok: crane.workspaceVault.removeMount(vid) });
        if (vid && parts[3] === "files" && m === "GET") {
          return json(res, 200, { entries: crane.workspaceVault.listEntries(vid, url.searchParams.get("dir") ?? ".") });
        }
        if (vid && parts[3] === "read" && m === "GET") {
          const rel = url.searchParams.get("path") ?? "";
          if (!rel) return json(res, 400, { error: "path required" });
          return json(res, 200, crane.workspaceVault.readFile(vid, rel));
        }
      }

      if (parts[0] === "proxy-bridge") {
        if (!parts[1] && m === "GET") return json(res, 200, { bridges: crane.proxyBridge.list() });
        if (parts[1] === "acquire" && m === "POST") {
          const b = await readBody(req) ?? {};
          const rawUrl = typeof b.botId === "string" ? crane.bots.getProxyUrl(b.botId) : typeof b.proxyUrl === "string" ? b.proxyUrl : "";
          if (!rawUrl) return json(res, 400, { error: "valid proxyUrl or bot with proxy required" });
          return json(res, 200, await crane.proxyBridge.acquire(rawUrl));
        }
        if (parts[1] === "release" && m === "POST") {
          const b = await readBody(req) ?? {};
          return json(res, 200, { ok: crane.proxyBridge.release(String(b.id ?? "")) });
        }
      }
      return json(res, 404, { error: "not found" });
    } catch (e: any) {
      // BC-01: an out-of-range status (vendor code, plugin status) answers 502 with the original as upstreamStatus.
      const { status, upstreamStatus } = errorStatusOf(e, /no such role/.test(e?.message) ? 404 : 500);
      if (!res.headersSent) return json(res, status, {
        error: redactText(e?.message ?? String(e)), // never echo a known secret (an upstream 401 quoting a pool key, BC-22)
        ...(upstreamStatus !== undefined ? { upstreamStatus } : {}),
        ...(typeof e?.code === "string" ? { code: e.code } : {}),
        ...(e instanceof SettingsError && e.current ? { current: e.current } : {}),
      });
      res.end();
    }
  };
  const server = opts.tls ? createTlsServer({ key: opts.tls.key, cert: opts.tls.cert }, handler) : createServer(handler);

  const statePath = desktopStatePath(crane.home);
  function stopScheduling() {
    clearInterval(revocations);
    if (scheduling) {
      scheduling = false;
      crane.automations.stopTimer();
      crane.scheduler.stop();
    }
  }
  server.on("close", () => {
    stopScheduling();
    unsubBus?.();
    void channels?.stopAll().catch(() => {});
    if (gatewayStart) void gatewayStart.then(() => crane.gateway.stop()).catch(() => {});
    // Remove the desktop record only if it is ours (a newer instance may have replaced it).
    if (opts.desktop) try { if (JSON.parse(readFileSync(statePath, "utf8")).pid === process.pid) unlinkSync(statePath); } catch {}
  });
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    stopScheduling();
    for (const turn of botTurns.values()) turn.abort();
    await channels.stopAll().catch(() => {});
    for (const id of [...streams.keys()]) closeDeviceStreams(id);
    // abort turns (killing their tool process groups) right away, not only after the HTTP server has drained (BX-S04)
    const craneClosed = crane.close().catch(() => {});
    const closed = new Promise<void>((r) => server.close(() => r()));
    server.closeIdleConnections();
    // Give in-flight responses a moment, then cut whatever is left (e.g. a stuck client).
    const force = setTimeout(() => server.closeAllConnections(), 2000);
    await closed;
    clearTimeout(force);
    await craneClosed;
    opts.onShutdown?.();
  }
  if (opts.handleSignals) installShutdownSignals(shutdown);
  const host = opts.host ?? "127.0.0.1";
  const port = opts.port ?? 7788;
  return new Promise<{ server: typeof server; port: number; devices: DeviceStore; recovered: ReturnType<Crane["recover"]>; fellBack: boolean }>((resolve, reject) => {
    let fellBack = false;
    const onError = (e: NodeJS.ErrnoException) => {
      if (e.code === "EADDRINUSE" && opts.desktop && port !== 0 && !fellBack) {
        fellBack = true; // preferred port taken (often another program): any free port will do
        server.listen(0, host);
        return;
      }
      server.off("listening", onListening);
      reject(e.code === "EADDRINUSE"
        ? Object.assign(new Error(`port ${port} on ${host} is already in use (another Crane or another program). Use --port <n>, or --port 0 for any free port.`), { code: e.code })
        : e);
    };
    const onListening = () => {
      server.off("error", onError);
      const addr = server.address();
      const actual = typeof addr === "object" && addr ? addr.port : port;
      try {
        if (opts.desktop) {
          mkdirSync(dirname(statePath), { recursive: true });
          writeJsonAtomic(statePath, { pid: process.pid, port: actual, startedAt: Date.now() });
        }
        // Recovery may update session logs. Wait until this server actually owns its port.
        if (opts.recover !== false) recovered = crane.recover();
        channels = createChannels();
        unsubBus = crane.onEvent((type, data) => broadcastEvent(type, data));
        revocations = setInterval(() => {
          if (!streams.size) return;
          const active = new Set(devices.list().map((d) => d.id));
          for (const id of streams.keys()) if (!active.has(id)) closeDeviceStreams(id);
        }, 15_000);
        revocations.unref();
        if (opts.automations !== false) {
          scheduling = true;
          crane.automations.startTimer(runAutomation);
          crane.scheduler.start();
          const gateway = crane.gateway.status();
          if (gateway.enabled && !gateway.running) gatewayStart = Promise.resolve().then(() => crane.gateway.start()).catch(() => {});
        }
        if (opts.channels !== false) void channels.startAll().catch(() => {});
        resolve({ server, port: actual, devices, recovered, fellBack });
      } catch (e) {
        server.close(() => reject(e));
      }
    };
    server.on("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}
