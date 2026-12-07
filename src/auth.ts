/**
 * 每设备令牌（替代单一 ~/.crane/token + ?token= 查询串）。
 * - `crane pair` 生成一次性配对码（2 分钟过期、只能用一次），手机/浏览器用它换一个设备令牌；
 *   任何一台设备配对成功后，其余未用的配对码全部作废（轮换）；可选把码绑定到本机回环地址；
 * - 设备令牌只以 sha256 哈希存进 ~/.crane/devices.json，可在 `crane devices` 里吊销；
 * - SSE 用 fetch 流 + Authorization 头；需要 EventSource 时换 60 秒一次性 ticket，长期令牌永不进 URL。
 * Pairing flow inspired by T3 Code / herdr-mobile-relay (ideas only).
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "./fs/atomic.ts";

export interface Device { id: string; name: string; hash: string; created: number; lastSeen?: number; legacy?: boolean; desktop?: boolean; ip?: string }
/** bindIp: "loopback" = only redeemable from this computer (the desktop launcher's window code). */
interface Pairing { hash: string; expires: number; created: number; bindIp?: "loopback" }
interface DeviceFile { version: 1; devices: Device[]; pairings: Pairing[] }

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const PAIR_TTL_MS = 2 * 60_000;
const TICKET_TTL_MS = 60_000;
const MAX_TICKETS_PER_DEVICE = 32;

/** Normalise user-typed codes: case-insensitive, dashes/spaces ignored. */
export const normCode = (c: string) => c.toUpperCase().replace(/[^A-Z0-9]/g, "");

/** Socket peer is this computer (IPv4, IPv6 or IPv4-mapped loopback). */
export const isLoopback = (ip: string | undefined) => !!ip && /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1|::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.test(ip);

export class DeviceStore {
  path: string;
  private data: DeviceFile = { version: 1, devices: [], pairings: [] };
  private stamp = "";
  /** A good table has been read (or there was no file): later read failures keep it instead of starting empty. */
  private loaded = false;
  private tickets = new Map<string, { deviceId: string; expires: number }>();

  home: string;
  constructor(home: string) {
    this.home = home;
    mkdirSync(home, { recursive: true });
    this.path = join(home, "devices.json");
    this.refresh();
  }

  /**
   * Re-read the file if another process (the `crane pair` / `crane devices` CLI) changed it.
   * BC-17: a read that fails (EPERM/EBUSY from an antivirus or sync lock) or returns unparsable content keeps the last
   * good table and does not take the new stamp, so the next call reads again; a read failure is never "no devices".
   * Only a file that is already corrupt when Crane first reads it is moved aside to `devices.json.corrupt-<ts>`.
   */
  private refresh() {
    if (!existsSync(this.path)) { this.data = { version: 1, devices: [], pairings: [] }; this.stamp = ""; this.loaded = true; return; }
    // Atomic writes rename a new file in, so the inode changes on every save (even within one ms).
    let m: string;
    try { const st = statSync(this.path); m = `${st.ino}:${st.mtimeMs}:${st.size}`; } catch { return; }
    if (m === this.stamp) return;
    let text: string;
    try { text = readFileSync(this.path, "utf8"); } catch (e: any) {
      console.error(`[crane] devices.json could not be read (${String(e?.code ?? e)}); keeping the current device list and retrying.`);
      return;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { parsed = undefined; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray((parsed as DeviceFile).devices)) {
      if (this.loaded) { console.error("[crane] devices.json is unreadable right now; keeping the current device list."); return; }
      const backup = `${this.path}.corrupt-${new Date().toISOString().replace(/[-:]/g, "").replace(".", "")}`;
      try { renameSync(this.path, backup); console.error(`[crane] devices.json was not valid JSON; moved to ${backup}.`); } catch { /* left in place */ }
      this.data = { version: 1, devices: [], pairings: [] }; this.stamp = ""; this.loaded = true;
      return;
    }
    this.data = { version: 1, devices: [], pairings: [], ...(parsed as Partial<DeviceFile>) };
    this.stamp = m;
    this.loaded = true;
  }

  private save() {
    const now = Date.now();
    this.data.pairings = this.data.pairings.filter((p) => p.expires > now);
    writeJsonAtomic(this.path, this.data);
    const st = statSync(this.path);
    this.stamp = `${st.ino}:${st.mtimeMs}:${st.size}`;
  }

  /**
   * Migrate the v0.1 single token: it becomes a device named "legacy token" (header auth only,
   * no more ?token=), and the plaintext file is removed. Returns true if a migration happened.
   */
  migrateLegacy(): boolean {
    const p = join(this.home, "token");
    if (!existsSync(p)) return false;
    this.refresh();
    const tok = readFileSync(p, "utf8").trim();
    if (tok && !this.data.devices.some((d) => d.hash === sha(tok)))
      this.data.devices.push({ id: "legacy", name: "legacy token (v0.1)", hash: sha(tok), created: Date.now(), legacy: true });
    this.save();
    unlinkSync(p);
    return true;
  }

  /** One-time pairing code (2 min, single use). Shown as XXXXX-XXXXX. */
  createPairing(ttlMs = PAIR_TTL_MS, opts: { bindIp?: "loopback" } = {}): { code: string; expires: number } {
    this.refresh();
    let raw = "";
    for (let i = 0; i < 10; i++) raw += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    const expires = Date.now() + ttlMs;
    this.data.pairings.push({ hash: sha(raw), expires, created: Date.now(), ...(opts.bindIp ? { bindIp: opts.bindIp } : {}) });
    this.save();
    return { code: `${raw.slice(0, 5)}-${raw.slice(5)}`, expires };
  }

  /**
   * Trade a pairing code for a device token. Returns null if unknown, used, expired, or bound to
   * loopback and presented from elsewhere. A successful pairing retires every other outstanding
   * code too (rotation): a code printed at startup or left on a screen stops working once a device
   * has paired. `ip` is the socket peer, recorded on the device for the devices list.
   */
  redeem(code: string, name = "device", ip?: string): { deviceId: string; token: string } | null {
    this.refresh();
    const h = sha(normCode(code));
    const now = Date.now();
    const p = this.data.pairings.find((x) => x.expires > now && safeEq(x.hash, h));
    if (!p) return null;
    if (p.bindIp === "loopback" && ip !== undefined && !isLoopback(ip)) return null;
    this.data.pairings = [];
    return this.mint(name, now, ip);
  }

  private mint(name: string, now = Date.now(), ip?: string) {
    const token = `crd_${randomBytes(32).toString("base64url")}`;
    const id = randomBytes(4).toString("hex");
    this.data.devices.push({ id, name: String(name).slice(0, 60) || "device", hash: sha(token), created: now, lastSeen: now, ...(ip ? { ip: ip.replace(/^::ffff:/, "") } : {}) });
    this.save();
    return { deviceId: id, token };
  }

  /** Check a bearer token. Updates lastSeen at most once a minute. */
  verify(token: string | undefined | null): Device | null {
    if (!token) return null;
    this.refresh();
    const h = sha(token);
    const d = this.data.devices.find((x) => safeEq(x.hash, h));
    if (!d) return null;
    const now = Date.now();
    if (!d.lastSeen || now - d.lastSeen > 60_000) {
      d.lastSeen = now;
      // BC-17: lastSeen is bookkeeping; a save that fails (rename EPERM) must not fail the authentication itself.
      try { this.save(); } catch (e: any) { console.error(`[crane] devices.json lastSeen not saved (${String(e?.code ?? e)}).`); }
    }
    return d;
  }

  /** Mint a device token directly (tests, and `crane serve` for the local machine). */
  create(name: string): { deviceId: string; token: string } {
    this.refresh();
    return this.mint(name); // does not touch outstanding pairing codes
  }

  /**
   * The desktop launcher's own device: at most one exists. Each launch replaces the previous one,
   * so repeated launches do not pile up devices and an old launch's token stops working.
   */
  replaceDesktop(name = "Crane desktop"): { deviceId: string; token: string } {
    this.refresh();
    const old = this.data.devices.filter((d) => d.desktop).map((d) => d.id);
    const r = this.create(name);
    this.refresh();
    this.data.devices = this.data.devices.filter((d) => !old.includes(d.id));
    const d = this.data.devices.find((x) => x.id === r.deviceId)!;
    d.desktop = true;
    this.save();
    for (const [t, v] of this.tickets) if (old.includes(v.deviceId)) this.tickets.delete(t);
    return r;
  }

  list(): Omit<Device, "hash">[] {
    this.refresh();
    return this.data.devices.map(({ hash, ...d }) => d);
  }

  /** Give a paired device a name of the user's choosing ("书房 iPad"). Control characters are dropped; 1–60 chars. */
  rename(id: string, name: unknown): Device | null {
    this.refresh();
    const clean = typeof name === "string" ? name.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) : "";
    if (!clean) throw Object.assign(new Error("name required"), { status: 400 });
    const d = this.data.devices.find((x) => x.id === id);
    if (!d) return null;
    d.name = clean;
    this.save();
    return d;
  }

  revoke(id: string): boolean {
    this.refresh();
    const n = this.data.devices.length;
    this.data.devices = this.data.devices.filter((d) => d.id !== id);
    if (this.data.devices.length === n) return false;
    this.save();
    for (const [t, v] of this.tickets) if (v.deviceId === id) this.tickets.delete(t);
    return true;
  }

  /** Short-lived single-use ticket for EventSource-style URLs (never the long-lived token). */
  issueTicket(deviceId: string): string {
    const t = randomBytes(18).toString("base64url"), now = Date.now();
    // unused tickets are pruned here: expired ones always, and a device keeps at most MAX_TICKETS_PER_DEVICE (oldest dropped)
    const mine: string[] = [];
    for (const [k, v] of this.tickets) if (v.expires < now) this.tickets.delete(k); else if (v.deviceId === deviceId) mine.push(k);
    for (const k of mine.slice(0, Math.max(0, mine.length - MAX_TICKETS_PER_DEVICE + 1))) this.tickets.delete(k);
    this.tickets.set(t, { deviceId, expires: now + TICKET_TTL_MS });
    return t;
  }

  useTicket(t: string | null): Device | null {
    if (!t) return null;
    const v = this.tickets.get(t);
    this.tickets.delete(t);
    if (!v || v.expires < Date.now()) return null;
    this.refresh();
    return this.data.devices.find((d) => d.id === v.deviceId) ?? null;
  }
}

function safeEq(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Pairing check code (核对码): a short string both screens show for the same pairing — the computer next to the QR,
 * the phone once it has paired. Derived from the code and, under --tls, the certificate's SHA-256, so a phone that
 * reached a different server (or the same code over a different certificate) shows a different one. Not a secret:
 * it reveals nothing usable about the code. Format "XXXX-XXXX".
 */
export function pairCheckCode(code: string, tlsFingerprint256 = ""): string {
  const norm = String(code).replace(/[^0-9A-Za-z]/g, "").toUpperCase();
  const tls = String(tlsFingerprint256).replace(/[^0-9A-Fa-f]/g, "").toUpperCase();
  const h = createHash("sha256").update(`crane-pair-check|${norm}|${tls}`).digest("hex").toUpperCase();
  return `${h.slice(0, 4)}-${h.slice(4, 8)}`;
}

/**
 * LV-R10: zero-code local workbench sessions (/api/local-session). Several tabs or local clients may hold one at once
 * (it used to be 3: a 4th client signed the first out); past LOCAL_SESSION_MAX the least recently used one is revoked.
 * Use is tracked here to the millisecond (devices.json keeps lastSeen to the minute only).
 */
const LOCAL_SESSION_MAX = 8;
const LOCAL_SESSION_NAME = "Local Workbench";

export class LocalSessions {
  private devices: DeviceStore;
  private used = new Map<string, number>();
  constructor(devices: DeviceStore) { this.devices = devices; }

  /** Pass a verified device through, noting when a local session was used. */
  touch(d: Device | null): Device | null {
    if (d?.name === LOCAL_SESSION_NAME) this.used.set(d.id, Date.now());
    return d;
  }

  create(): { deviceId: string; token: string } {
    const at = (d: { id: string; created: number; lastSeen?: number }) => Math.max(this.used.get(d.id) ?? 0, d.lastSeen ?? 0, d.created);
    const mine = this.devices.list().filter((d) => d.name === LOCAL_SESSION_NAME).sort((a, b) => at(a) - at(b));
    for (const stale of mine.slice(0, Math.max(0, mine.length - (LOCAL_SESSION_MAX - 1)))) { this.devices.revoke(stale.id); this.used.delete(stale.id); }
    const created = this.devices.create(LOCAL_SESSION_NAME);
    this.used.set(created.deviceId, Date.now());
    return created;
  }
}
