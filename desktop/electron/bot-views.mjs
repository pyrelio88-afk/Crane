import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const _require = createRequire(import.meta.url);
function electronApi() {
  if (!process.versions?.electron) return null;
  try { return _require("electron"); } catch { return null; }
}

const WARM_LRU_MS = 90_000;
const HIBERNATION_REATTACH_WAIT_MS = 2_000;
const HIBERNATION_PENDING_MESSAGE = "后台网页仍在完成关闭。请稍后重试。";

const PAGE_LOAD_FAILURE = "未能加载平台网页。请检查连接后重试。";
const ISOLATION_FAILURE = "无法为这个 Bot 建立独立的网页会话，已停止加载（不会改用共享会话）。";
const PROXY_SETUP_FAILURE = "无法为这个 Bot 应用专用网络设置，已停止加载（不会改用系统代理或本机网络）。";
const NETWORK_SETUP_FAILURE = "无法为这个 Bot 应用所选的网络方式，已停止加载。";
const BLOCKED_URL = "已阻止打开不安全的地址。";
const PAGE_CRASHED = "平台网页意外中断。重新打开后可继续使用。";
const PERMISSION_PROMPT_TIMEOUT_MS = 120_000;
/** Chromium net errors that mean "could not reach the site at all". */
const UNREACHABLE_CODES = new Set([-7, -21, -100, -101, -102, -104, -105, -106, -109, -118, -137]);
/**
 * User-facing copy for a failed main-frame load. `network` is how this Bot's session reaches the
 * internet: "proxy" (dedicated, fail-closed), "system" (OS proxy settings) or "direct".
 */
export function pageLoadFailure(code, network = "direct") {
  if (code === -130 || code === -111 || code === -115 || code === -336) {
    return network === "system"
      ? "系统代理无法连接。请确认代理软件（如 Clash）正在运行后重试。"
      : "专用代理连接失败，已停止加载（不会改用系统代理或本机网络）。请在 Bot 详情中检查代理。";
  }
  if (UNREACHABLE_CODES.has(code)) {
    const timeout = code === -7 || code === -118;
    if (network === "system") return timeout ? "平台连接超时（此 Bot 跟随系统代理）。请确认代理软件已开启后重试。" : "无法连接平台（此 Bot 跟随系统代理）。请确认代理软件已开启后重试。";
    if (network === "direct") return timeout ? "平台连接超时（此 Bot 设为直连，不经过任何代理）。" : "无法连接平台（此 Bot 设为直连，不经过任何代理）。请检查网络后重试。";
    return timeout ? "平台连接超时（经专用代理）。请稍后重试。" : "无法经专用代理连接平台。请检查代理后重试。";
  }
  return PAGE_LOAD_FAILURE;
}
const DIRECT_BUT_SYSTEM_PROXY = "无法直连平台。这台电脑设置了系统代理（例如 Clash），但此 Bot 设为「直连」，没有经过它。可改为跟随系统代理后重试。";

export function alignBoundsToDisplay(win, rect) {
  if (!rect || !win || win.isDestroyed()) return { x: 0, y: 0, width: 0, height: 0 };
  let zoom = 1;
  try {
    const value = win.webContents?.getZoomFactor();
    if (Number.isFinite(value) && value > 0) zoom = value;
  } catch {}
  const dip = (value) => Number.isFinite(value) ? Math.round(value * zoom) : 0;
  const x = Math.max(0, dip(rect.x));
  const y = Math.max(0, dip(rect.y));
  // DOM bounds are CSS pixels. Electron applies the display scale to its integer
  // device-independent bounds, so only the shell's page zoom is applied here.
  return {
    x,
    y,
    width: Math.max(1, dip(rect.x + rect.width) - x),
    height: Math.max(1, dip(rect.y + rect.height) - y),
  };
}

// ---------------------------------------------------------------------------
// Isolation & navigation policy (pure, shared with tests)
// ---------------------------------------------------------------------------

const BOT_PARTITION_RE = /^persist:crane-bot-[A-Za-z0-9][\w.-]{0,127}$/;
const ACCOUNT_PARTITION_RE = /^persist:crane-bot-account-(?:[A-Za-z0-9_-]{1,128}|\.[0-9a-f]{64})$/;
const SAFE_ACCOUNT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Pool account partition, derived from the account id only (mirror of src/bot-accounts.ts).
 * Safe ids keep their historic name; any other id is encoded injectively ("." + sha256 hex) so
 * "a.b" and "a_b" can never share a cookie jar.
 */
export function accountPartitionFor(accountId) {
  const id = String(accountId ?? "");
  if (SAFE_ACCOUNT_ID.test(id)) return `persist:crane-bot-account-${id}`;
  return `persist:crane-bot-account-.${createHash("sha256").update(id, "utf8").digest("hex")}`;
}
/** Pre-7b sanitised partition: Core only hands it out while exactly one account claims it. */
export function legacyAccountPartitionFor(accountId) {
  return `persist:crane-bot-account-${String(accountId ?? "").replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}
/** The only partitions an account id may ever open. */
export function accountPartitionAllowed(accountId, partition) {
  if (typeof accountId !== "string" || !accountId || accountId.length > 256 || typeof partition !== "string") return false;
  if (!ACCOUNT_PARTITION_RE.test(partition)) return false;
  return partition === accountPartitionFor(accountId) || partition === legacyAccountPartitionFor(accountId);
}

/**
 * A Bot page may only use its own persistent partition or the partition of the pool
 * account it is bound to (and only when that account id is named). Anything else (empty,
 * in-memory, another bot's, another account's, a default session) is refused so a failure
 * can never fall back to shared storage.
 */
export function botPartitionAllowed(botId, partition, accountId) {
  if (typeof botId !== "string" || typeof partition !== "string") return false;
  if (partition === `persist:crane-bot-${botId}`) {
    // "account-*" bot ids would alias a pool account's partition.
    return BOT_PARTITION_RE.test(partition) && !/^account-/i.test(botId);
  }
  return accountPartitionAllowed(accountId, partition);
}

/** Network modes a Bot session may be configured with when it has no dedicated proxy. */
export function normalizeNetworkMode(value) {
  return value === "system" ? "system" : "direct";
}

/** Canonical http(s) origin of a URL, or "". */
export function originOf(raw) {
  try {
    const url = new URL(String(raw ?? ""));
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password ? url.origin : "";
  } catch { return ""; }
}

/**
 * Which user-grantable permissions a Chromium permission request needs.
 * Returns null for anything that is never grantable (display capture, serial, HID, USB, geolocation ...).
 */
export function grantablePermissions(permission, details = {}) {
  if (permission === "notifications") return ["notifications"];
  if (permission !== "media") return null;
  const types = Array.isArray(details?.mediaTypes) ? details.mediaTypes : details?.mediaType ? [details.mediaType] : [];
  const needed = [];
  for (const type of types) {
    if (type === "audio") needed.push("microphone");
    else if (type === "video") needed.push("camera");
    else return null;
  }
  return needed.length ? [...new Set(needed)] : null;
}

/**
 * Embedded-browser refusal pages of identity providers (no UA spoofing: we detect and offer recovery).
 * Returns the provider label or null.
 */
export function identityProviderRefusal(raw) {
  let url;
  try { url = new URL(String(raw)); } catch { return null; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = normalizeHost(url.hostname).toLowerCase();
  let decoded = "";
  try { decoded = decodeURIComponent(url.pathname + url.search); } catch { decoded = url.pathname + url.search; }
  if (/disallowed_useragent/i.test(decoded)) return host.endsWith("google.com") ? "Google" : host;
  if (host === "accounts.google.com") {
    if (/\/signin\/(?:v\d\/)?rejected/i.test(url.pathname) || /\/v\d\/signin\/rejected/i.test(url.pathname)) return "Google";
    const authError = url.searchParams.get("authError");
    if (authError && /\/signin\/oauth\/error/i.test(url.pathname)) {
      try {
        const text = Buffer.from(authError.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("latin1");
        if (/disallowed_useragent/i.test(text)) return "Google";
      } catch {}
    }
  }
  return null;
}

/** Permissions a Bot page may use without asking. Everything else is denied (fail-closed). */
export const BOT_ALLOWED_PERMISSIONS = new Set(["clipboard-sanitized-write", "fullscreen"]);

/** Top-level documents a Bot page may commit. javascript:, file:, chrome:, data:, blob: etc. are refused. */
export function topLevelUrlAllowed(raw) {
  if (raw === "about:blank") return true;
  try {
    const url = new URL(String(raw));
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
  } catch { return false; }
}

/** Google OAuth must always open once in the system default browser (never inside a Crane window). */
const GOOGLE_OAUTH_HOST_RE = /^(?:[^.]+\.)?accounts\.google\.com$/i;

function normalizeHost(host) {
  return String(host || "").replace(/\.+$/, "");
}

export function isGoogleOAuthUrl(raw) {
  try {
    const u = new URL(String(raw));
    const host = normalizeHost(u.hostname);
    return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password && GOOGLE_OAUTH_HOST_RE.test(host);
  } catch {
    return false;
  }
}

const blockedGoogleOAuth = Promise.resolve("blocked");

/** One system-browser handoff per platform sign-in attempt, even if several events report it. */
export function createGoogleOAuthHandoff(shellApi) {
  let handoff;
  return (url, requiresProxy) => {
    if (!isGoogleOAuthUrl(url)) return undefined;
    if (requiresProxy) return blockedGoogleOAuth;
    if (handoff) return handoff;
    try {
      handoff = shellApi?.openExternal
        ? Promise.resolve(shellApi.openExternal(new URL(url).href)).then(() => "opened", () => "failed")
        : Promise.resolve("failed");
    } catch { handoff = Promise.resolve("failed"); }
    return handoff;
  };
}

export function googleOAuthMessage(outcome) {
  if (outcome === "blocked") return "此账号使用专用代理，无法通过系统浏览器跳转。请改用平台邮箱或验证码登录，或导入平台会话。";
  if (outcome === "failed") return "无法打开系统默认浏览器。可返回平台登录页后重试，或导入平台会话。";
  return "已打开系统默认浏览器。完成 Google 登录后，可将平台会话导入这个账号。";
}

/** Dedicated identity-provider hosts: completed in a same-partition sign-in child window. */
const OAUTH_HOST_RE = /^(login\.microsoftonline\.com|login\.live\.com|appleid\.apple\.com|auth\.openai\.com|auth0\.openai\.com)$/i;
const OAUTH_PATH_RE = /(^|\/)(oauth2?|authorize|auth|login\/oauth|sso|saml)(\/|$)/i;

function siteOf(host) {
  const labels = String(host || "").toLowerCase().split(".").filter(Boolean);
  if (labels.length <= 2 || /^\d+$/.test(labels.at(-1) ?? "")) return labels.join(".");
  // Approximate registrable domain; handles common two-part public suffixes (co.uk, com.cn ...).
  const twoPart = /^(co|com|net|org|gov|edu|ac)$/.test(labels.at(-2) ?? "") && (labels.at(-1) ?? "").length === 2;
  return labels.slice(twoPart ? -3 : -2).join(".");
}

/**
 * window.open / target=_blank policy for a Bot page and the pool sign-in window.
 * - non-http(s) targets: deny
 * - Google OAuth (accounts.google.com): direct system default browser redirect (never a Crane window)
 * - Other OAuth / SSO providers: hardened child window in the SAME partition, so the session lands in this
 *   Bot's (or account's) own jar. No UA spoofing; an IdP refusal is detected and offers recovery.
 * - same-site popups: child window in the SAME partition (never a shared session)
 * - other sites: system default browser
 * @returns {{ action: "deny" } | { action: "external", url: string } | { action: "child", auth?: boolean }}
 */
export function decidePopup(target, openerUrl, requiresProxy = false) {
  let url;
  try { url = new URL(String(target)); } catch { return { action: "deny" }; }
  if (!(url.protocol === "https:" || url.protocol === "http:") || url.username || url.password) return { action: "deny" };
  const host = normalizeHost(url.hostname);
  if (GOOGLE_OAUTH_HOST_RE.test(host)) return requiresProxy ? { action: "deny" } : { action: "external", url: url.href };
  if (OAUTH_HOST_RE.test(host) || OAUTH_PATH_RE.test(url.pathname)) return { action: "child", auth: true };
  let opener;
  try { opener = new URL(String(openerUrl)); } catch {}
  if (opener && (opener.protocol === "https:" || opener.protocol === "http:") && siteOf(normalizeHost(opener.hostname)) === siteOf(host)) {
    return { action: "child" };
  }
  return { action: "external", url: url.href };
}

/** Hardened webPreferences for every Bot surface (view, same-partition popup). */
export function botWebPreferences(partition) {
  return {
    partition,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    navigateOnDragDrop: false,
    safeDialogs: true,
    spellcheck: true,
  };
}

const hardenedSessions = new WeakSet();
const sessionPolicies = new WeakMap();
/**
 * Deny-by-default permission/device/display-media handlers on a Bot session.
 * `policy` (optional, the view manager) may grant microphone / camera / notifications for a
 * WebContents it owns, and only from the user's own per-Bot choices; every other surface on the
 * session (e.g. the pool sign-in window) keeps the static deny-by-default rule.
 * Returns false when the session lacks the required APIs, which callers treat as fatal.
 */
export function hardenBotSession(ses, policy) {
  if (!ses || typeof ses.setProxy !== "function"
      || typeof ses.setPermissionRequestHandler !== "function"
      || typeof ses.setPermissionCheckHandler !== "function") return false;
  if (policy) sessionPolicies.set(ses, policy);
  if (hardenedSessions.has(ses)) return true;
  try {
    ses.setPermissionRequestHandler((wc, permission, callback, details) => {
      if (BOT_ALLOWED_PERMISSIONS.has(permission)) return callback(true);
      const active = sessionPolicies.get(ses);
      if (!active?.requestPermission) return callback(false);
      let answered = false;
      const answer = (allowed) => { if (answered) return; answered = true; try { callback(Boolean(allowed)); } catch {} };
      try { void Promise.resolve(active.requestPermission(wc, permission, details)).then(answer, () => answer(false)); } catch { answer(false); }
    });
    ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
      if (BOT_ALLOWED_PERMISSIONS.has(permission)) return true;
      const active = sessionPolicies.get(ses);
      try { return Boolean(active?.checkPermission?.(wc, permission, requestingOrigin, details)); } catch { return false; }
    });
    ses.setDevicePermissionHandler?.(() => false);
    ses.setDisplayMediaRequestHandler?.((_request, callback) => { try { callback(null); } catch {} });
  } catch { return false; }
  hardenedSessions.add(ses);
  return true;
}

export function safeDownloadName(raw) {
  const base = String(raw || "").split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_").replace(/^\.+/, "").trim().slice(0, 160);
  return cleaned || "download";
}

export function safeDirSegment(raw) {
  return String(raw || "bot").replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_").slice(0, 96) || "bot";
}

const COOKIE_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,256}$/;
const SAME_SITE = { no_restriction: "no_restriction", none: "no_restriction", lax: "lax", strict: "strict", unspecified: "unspecified" };

/**
 * Parse a session the user copied from their own system browser after the one-hop sign-in:
 * a `Cookie:` header ("a=1; b=2"), a Cookie-Editor / EditThisCookie JSON array, or a Playwright
 * storageState ({ cookies: [...] }). Only cookies of the platform's own site are kept.
 * @returns {{ cookies: Array<object>, skipped: number }}
 */
export function parseSessionCookies(raw, platformUrl) {
  const text = String(raw ?? "").trim();
  if (!text) throw new Error("没有可导入的内容");
  if (text.length > 256 * 1024) throw new Error("内容过大");
  let platform;
  try { platform = new URL(String(platformUrl)); } catch { throw new Error("平台地址无效"); }
  if (platform.protocol !== "https:" && platform.protocol !== "http:") throw new Error("平台地址无效");
  const host = platform.hostname.toLowerCase();
  const site = siteOf(host);
  let entries;
  if (text.startsWith("[") || text.startsWith("{")) {
    let data;
    try { data = JSON.parse(text); } catch { throw new Error("JSON 格式不对"); }
    entries = Array.isArray(data) ? data : Array.isArray(data?.cookies) ? data.cookies : null;
    if (!entries) throw new Error("JSON 里没有 Cookie 列表");
  } else {
    entries = text.replace(/^cookie:\s*/i, "").split(/;\s*/).filter(Boolean).map((pair) => {
      const eq = pair.indexOf("=");
      return eq > 0 ? { name: pair.slice(0, eq).trim(), value: pair.slice(eq + 1).trim() } : { name: "", value: "" };
    });
  }
  if (entries.length > 400) throw new Error("Cookie 数量过多");
  const cookies = [];
  let skipped = 0;
  for (const entry of entries) {
    const name = String(entry?.name ?? "");
    const value = String(entry?.value ?? "");
    if (!COOKIE_NAME_RE.test(name) || /[\u0000-\u001f\u007f;]/.test(value) || value.length > 8192) { skipped++; continue; }
    let domain = typeof entry?.domain === "string" && entry.domain ? entry.domain.trim().toLowerCase().replace(/^\./, "") : host;
    // Only the platform's own registrable site: never another site's (or a parent public suffix's) cookies.
    if (!(domain === site || domain.endsWith(`.${site}`))) { skipped++; continue; }
    const hostOnly = entry?.hostOnly === true || name.startsWith("__Host-") || typeof entry?.domain !== "string" || !entry.domain;
    const path = typeof entry?.path === "string" && entry.path.startsWith("/") ? entry.path : "/";
    const secure = name.startsWith("__Host-") || name.startsWith("__Secure-") ? true : entry?.secure === true || (entry?.secure === undefined && platform.protocol === "https:");
    const protocol = secure || platform.protocol === "https:" ? "https:" : "http:";
    const expires = Number(entry?.expirationDate ?? entry?.expires);
    const sameSite = SAME_SITE[String(entry?.sameSite ?? "").toLowerCase()];
    const port = platform.port && (domain === host) ? `:${platform.port}` : "";
    cookies.push({
      url: `${protocol}//${domain}${port}${path}`,
      name, value, path, secure,
      httpOnly: entry?.httpOnly === true,
      ...(hostOnly ? {} : { domain: `.${domain}` }),
      ...(Number.isFinite(expires) && expires > 0 ? { expirationDate: expires } : {}),
      ...(sameSite ? { sameSite } : {}),
    });
  }
  return { cookies, skipped };
}

/** Write parsed cookies into ONE isolated Bot/account session. Never touches any other jar. */
export async function importSessionCookies(ses, raw, platformUrl) {
  if (!ses?.cookies?.set) throw new Error("会话不可用");
  const { cookies, skipped } = parseSessionCookies(raw, platformUrl);
  let imported = 0;
  let failed = 0;
  for (const cookie of cookies) {
    try { await ses.cookies.set(cookie); imported++; } catch { failed++; }
  }
  try { await ses.cookies.flushStore?.(); } catch {}
  return { imported, skipped: skipped + failed };
}

/**
 * Hardware-isolated Electron 45 WebContentsView container per Bot account:
 * - persist:crane-bot-<id> partition sandbox
 * - Fail-closed: partition must be the Bot's own (or its bound pool account's), the session must
 *   accept deny-by-default permission handlers and its own proxy config before anything loads
 * - Single-active view mounted + 90s Warm LRU hibernation (honors page unload guards)
 * - Same-site popups open in a same-partition child window; OAuth/SSO and other sites hop to the
 *   system default browser. No user-agent rewriting.
 * - Downloads land in a per-Bot folder with progress pushed to the shell
 * - Silent app.on('login') proxy credential matching restricted exclusively to managed LocalProxyBridge ports
 * - capturePage() occlusion guard removing child view when React modal overlays open
 */
/** Identity of a partition's network config: "proxy:<uri>", "system" or "direct". */
export function networkKey(proxy, network) {
  if (proxy?.proxyServerUri) return `proxy:${proxy.proxyServerUri}`;
  return normalizeNetworkMode(network);
}

export class WebContentsViewManager {
  constructor(getWindow, deps = {}) {
    this.getWindow = getWindow;
    this.deps = deps;
    this.views = new Map();
    this.activeBotId = null;
    this.overlayCount = 0;
    this.mountSeq = 0;
    this.readyMountSeq = 0;
    this.stateSeq = 0;
    this.overlaySeq = 0;
    this.overlayCapture = null;
    this.lastBounds = null;
    this.proxyCredsByWcId = new Map();
    this.proxyObserved = new WeakSet();
    this.proxyUpdates = new Map();
    this.partitionProxies = new Map();
    this.downloadSeq = 0;
    this.downloadLogs = new Map();
    this.pendingPermissions = new Map();
    this.permissionSeq = 0;
    this._externalRedirectDedup = new Map();
    this.disposed = false;

    this.lruTimer = setInterval(() => this.sweepWarmViews(), 15_000);
    this.lruTimer.unref();
  }

  privateAttachIfReady(rec) {
    const win = this.getWindow();
    if (!win || win.isDestroyed() || !rec?.view || rec.hibernation) return;
    if (!rec.hasReadyPage || this.activeBotId !== rec.botId || this.views.get(rec.botId) !== rec
        || this.overlayCount > 0 || this.readyMountSeq !== this.mountSeq) return;
    try {
      if (!win.contentView.children.includes(rec.view)) {
        win.contentView.addChildView(rec.view);
      }
      if (this.lastBounds) {
        rec.view.setBounds(alignBoundsToDisplay(win, this.lastBounds));
      }
      rec.mounted = true;
    } catch {}
  }

  privateDetach(rec) {
    if (!rec?.view) return;
    rec.mounted = false;
    const win = this.getWindow();
    if (!win || win.isDestroyed()) return;
    try {
      win.contentView.removeChildView(rec.view);
    } catch {}
  }

  async mount({ botId, url, partition, bounds, proxy, network, accountId, permissions }, acquireProxy, resolveSession) {
    const win = this.getWindow();
    if (this.disposed || !win || win.isDestroyed()) return { ok: false };
    const seq = ++this.mountSeq;
    const prevBotId = this.activeBotId;
    this.activeBotId = botId;
    if (bounds) this.lastBounds = bounds;

    if (prevBotId) {
      const prev = this.views.get(prevBotId);
      if (prev) {
        prev.lastUsedAt = Date.now();
        this.privateDetach(prev);
      }
    }

    const current = () => {
      const candidate = this.getWindow();
      return !this.disposed && seq === this.mountSeq && this.activeBotId === botId && candidate && !candidate.isDestroyed() ? candidate : null;
    };
    const stale = () => ({ ok: false, stale: true, botId });
    let release;
    try {
      if (resolveSession) {
        const session = await resolveSession();
        if (!current()) return stale();
        if (session.blocked) {
          this.activeBotId = null;
          return session;
        }
        ({ url, partition, acquireProxy, network, accountId, permissions } = session);
      }
      if (acquireProxy) {
        const { release: releaseAcquired, ...acquired } = await acquireProxy();
        release = releaseAcquired;
        if (!current()) return stale();
        if (acquired.blocked) {
          this.activeBotId = null;
          return acquired;
        }
        proxy = acquired.proxy;
      }
      return await this.mountView({ botId, url, partition, proxy, seq, network, accountId, permissions }, current, stale, () => {
        const held = release;
        release = undefined;
        return held;
      });
    } catch (error) {
      if (current()) this.activeBotId = null;
      throw error;
    } finally {
      this.releaseProxy(release);
    }
  }

  /**
   * @param {string} [action] recovery the shell can offer with an error: "use-system-proxy" (direct mode
   *   failed while the OS has a proxy) or "signin-recovery" (an identity provider refused the embedded window).
   */
  setViewState(rec, status, reason, action, extra) {
    if (this.disposed || this.views.get(rec.botId) !== rec) return;
    const wc = rec.view.webContents;
    const live = !wc.isDestroyed?.() && !wc.isCrashed?.();
    const nav = live ? wc.navigationHistory : null;
    const canGoBack = Boolean(nav?.canGoBack?.());
    const canGoForward = Boolean(nav?.canGoForward?.());
    const old = rec.state;
    if (old?.status === status && old.reason === reason && old.action === action && old.canGoBack === canGoBack && old.canGoForward === canGoForward) return;
    rec.state = { botId: rec.botId, status, ...(reason ? { reason } : {}), ...(action ? { action } : {}), ...(extra ?? {}),
      network: rec.network, canGoBack, canGoForward, revision: ++this.stateSeq };
    if (status === "ready") {
      rec.hasReadyPage = true;
      this.privateAttachIfReady(rec);
    } else if (status === "error") {
      rec.hasReadyPage = false;
      this.privateDetach(rec);
    }
    if (this.activeBotId === rec.botId && this.readyMountSeq === this.mountSeq) {
      const owner = this.getWindow();
      if (owner && !owner.isDestroyed() && !owner.webContents?.isDestroyed?.()) {
        try { owner.webContents?.send?.("crane-desktop:bot-view-state", rec.state); } catch {}
      }
    }
  }

  /** A main-frame load failed: say how this Bot reaches the network, and offer the system proxy when it would help. */
  failLoad(rec, code, url) {
    this.setViewState(rec, "error", pageLoadFailure(code, rec.network));
    if (rec.network !== "direct" || !UNREACHABLE_CODES.has(code)) return;
    const state = rec.state;
    void this.systemProxyFor(url || rec.url).then((proxied) => {
      if (!proxied || rec.state !== state || this.views.get(rec.botId) !== rec) return;
      this.setViewState(rec, "error", DIRECT_BUT_SYSTEM_PROXY, "use-system-proxy");
    });
  }

  /** Whether the OS proxy settings would route `url` through a proxy (read from the shell's default session). */
  async systemProxyFor(url) {
    const sesApi = this.deps.session ?? electronApi()?.session;
    const probe = this.deps.systemProxyProbe ?? sesApi?.defaultSession;
    try {
      const rule = String(await probe?.resolveProxy?.(String(url || "https://example.com/")) ?? "").trim();
      return Boolean(rule) && rule.toUpperCase() !== "DIRECT";
    } catch { return false; }
  }

  loadView(rec, url) {
    const request = ++rec.loadSeq;
    const wc = rec.view.webContents;
    if (this.handoffGoogleOAuth(rec, wc, url)) return;
    rec.handoffGoogle = undefined;
    rec.googleHandoff = undefined;
    this.setViewState(rec, "loading");
    const finish = () => {
      if (rec.loadSeq !== request || rec.state?.status === "error") return;
      this.setViewState(rec, "ready");
    };
    const fail = (error) => {
      if (rec.loadSeq !== request || rec.state?.status === "error") return;
      if (error?.code === "ERR_ABORTED" || error?.errno === -3) {
        if (wc.isLoadingMainFrame?.()) return;
        if (rec.hasReadyPage) this.setViewState(rec, "ready");
        else this.setViewState(rec, "error", PAGE_LOAD_FAILURE);
        return;
      }
      this.failLoad(rec, error?.errno, url);
    };
    try { void Promise.resolve(wc.loadURL(url)).then(finish, fail); } catch (error) { fail(error); }
  }

  /**
   * Apply this partition's own network config before anything loads in it, always explicitly:
   * - a dedicated proxy lease  => fixed_servers through that lease only (fail-closed)
   * - no proxy, network "system" => mode "system": the user's deliberate, visible choice to follow the
   *   OS proxy (e.g. Clash). Never used as a silent fallback for a failed dedicated proxy.
   * - no proxy, otherwise       => mode "direct"
   * - setProxy rejects          => the promise rejects and the caller must not load
   * `proxy === undefined` (and no network) keeps an already-applied config, but a partition that was
   * never configured in this process is always set explicitly.
   */
  async configurePartitionProxy(ses, partition, proxy, current, network) {
    if (!ses || typeof ses.setProxy !== "function") throw new Error("partition proxy unavailable");
    if (proxy === undefined && network === undefined && this.partitionProxies.has(partition)) return;
    if (proxy && !proxy.proxyServerUri) throw new Error("proxy lease without endpoint");
    const key = networkKey(proxy, network);
    const pending = (this.proxyUpdates.get(partition) ?? Promise.resolve()).then(async () => {
      if (!current() || this.partitionProxies.get(partition) === key) return;
      this.partitionProxies.delete(partition);
      await ses.setProxy(proxy?.proxyServerUri
        ? { mode: "fixed_servers", proxyRules: proxy.proxyServerUri, proxyBypassRules: "localhost,127.0.0.1,::1" }
        : key === "system" ? { mode: "system" } : { mode: "direct" });
      // Drop pooled sockets opened under a previous config of this same partition.
      try { await ses.closeAllConnections?.(); } catch {}
      this.partitionProxies.set(partition, key);
    });
    const next = pending.catch(() => {});
    this.proxyUpdates.set(partition, next);
    try { await pending; } finally {
      if (this.proxyUpdates.get(partition) === next) this.proxyUpdates.delete(partition);
    }
  }

  async mountView({ botId, url, partition, proxy, seq, network, accountId, permissions }, current, stale, takeRelease) {
    const elApi = electronApi();
    const sesApi = this.deps.session ?? elApi?.session;
    const ViewCtor = this.deps.WebContentsView ?? elApi?.WebContentsView;
    const shellApi = this.deps.shell ?? elApi?.shell;
    const previous = this.views.get(botId);
    if (previous?.hibernation) {
      if (previous.view.webContents.isCrashed?.() || previous.view.webContents.isDestroyed?.()) {
        this.hibernate(botId, true);
      } else {
        // Chromium decides whether beforeunload allows closing. A fast switch
        // back must reuse the surviving view or wait for its confirmed removal.
        let timeout;
        try {
          await Promise.race([
            previous.hibernation.promise,
            new Promise((resolve) => { timeout = setTimeout(resolve, HIBERNATION_REATTACH_WAIT_MS); }),
          ]);
        } finally { clearTimeout(timeout); }
        if (!current()) return stale();
        if (previous.hibernation) {
          this.activeBotId = null;
          return { ok: false, blocked: true, reason: HIBERNATION_PENDING_MESSAGE };
        }
      }
    }
    let rec = this.views.get(botId);
    const partName = partition || `persist:crane-bot-${botId}`;
    if (!botPartitionAllowed(botId, partName, accountId)) {
      this.activeBotId = null;
      return { ok: false, blocked: true, reason: ISOLATION_FAILURE };
    }
    let ses;
    try { ses = sesApi?.fromPartition?.(partName); } catch {}
    // Fail-closed: no isolated session (or one without deny-by-default handlers) => never load.
    if (!ses || (typeof sesApi?.defaultSession === "object" && ses === sesApi.defaultSession) || !hardenBotSession(ses, this)) {
      this.activeBotId = null;
      return { ok: false, blocked: true, reason: ISOLATION_FAILURE };
    }

    const wantedNetwork = proxy?.proxyServerUri ? "proxy" : proxy === undefined && network === undefined ? undefined : normalizeNetworkMode(network);
    if (rec?.partition === partName && rec.popups.size > 0 && wantedNetwork !== undefined
        && rec.networkKey !== networkKey(proxy, network)) {
      this.activeBotId = null;
      return { ok: false, blocked: true, reason: "登录窗口仍在使用当前网络设置。关闭登录窗口后重试。" };
    }
    try {
      await this.configurePartitionProxy(ses, partName, proxy, current, network);
    } catch {
      if (!current()) return stale();
      this.activeBotId = null;
      return { ok: false, blocked: true, reason: proxy ? PROXY_SETUP_FAILURE : NETWORK_SETUP_FAILURE };
    }

    if (!current()) return stale();
    rec = this.views.get(botId);
    if (rec?.hibernation) {
      this.activeBotId = null;
      return { ok: false, blocked: true, reason: HIBERNATION_PENDING_MESSAGE };
    }
    if (rec && (rec.partition !== partName || rec.view.webContents.isCrashed?.() || rec.view.webContents.isDestroyed?.())) {
      this.hibernate(botId, true);
      rec = null;
    }

    let load = false;
    if (!rec) {
      const view = new ViewCtor({ webPreferences: botWebPreferences(partName) });
      const wc = view.webContents;
      const wcId = wc.id;
      // No user-agent rewriting: Bot pages present Crane's real Chromium/Electron UA.
      this.guardContents(wc, partName, shellApi, null);

      rec = {
        botId,
        partition: partName,
        url: url || "about:blank",
        view,
        lastUsedAt: Date.now(),
        pinUntil: 0,
        mounted: false,
        hibernation: null,
        hasReadyPage: false,
        loadSeq: 0,
        proxyUri: null,
        network: "direct",
        networkKey: "direct",
        accountId: undefined,
        grants: new Set(),
        onceGrants: new Set(),
        popups: new Set(),
        downloads: new Set(),
      };
      this.views.set(botId, rec);
      const owned = rec;
      wc.on?.("did-create-window", (childWin) => {
        const child = childWin.webContents;
        owned.popups.add(child);
        this.inheritWebContentsProxy(wc, child);
        this.guardContents(child, partName, shellApi, owned);
        child.once?.("destroyed", () => owned.popups.delete(child));
      });
      const onDownload = (_event, item, owner) => {
        if (owner !== wc && !owned.popups.has(owner)) return;
        this.trackDownload(owned, item);
      };
      let cleanedUp = false;
      owned.cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        if (typeof ses.off === "function") ses.off("will-download", onDownload);
        else if (typeof ses.removeListener === "function") ses.removeListener("will-download", onDownload);
      };
      ses.on?.("will-download", onDownload);
      wc.on?.("did-start-navigation", (details, url, isInPlace, isMainFrame) => {
        // Chromium can announce a navigation before the Google OAuth policy cancels it.
        if (isGoogleOAuthUrl(details?.url ?? url)) return;
        if ((details?.isMainFrame ?? isMainFrame) && !(details?.isSameDocument ?? isInPlace)) {
          this.setViewState(owned, "loading");
        }
      });
      wc.on?.("did-finish-load", () => {
        if (!wc.isCrashed?.() && owned.state?.status !== "error") this.setViewState(owned, "ready");
      });
      wc.on?.("did-fail-load", (_event, errorCode, _description, failedUrl, isMainFrame) => {
        if (isMainFrame && errorCode !== -3) this.failLoad(owned, errorCode, failedUrl);
      });
      wc.on?.("did-stop-loading", () => {
        if (owned.state?.status !== "loading" || wc.isLoadingMainFrame?.()) return;
        // A canceled navigation can stop without a successful commit, e.g. a
        // document download. Keep the last good page when one still exists.
        if (owned.hasReadyPage) this.setViewState(owned, "ready");
      });
      wc.on?.("did-navigate-in-page", (_event, _url, isMainFrame) => {
        if (isMainFrame && owned.state) this.setViewState(owned, owned.state.status, owned.state.reason);
      });
      wc.on?.("will-prevent-unload", () => {
        if (!owned.hibernation) {
          if (owned.hasReadyPage && owned.state?.status === "loading") this.setViewState(owned, "ready");
          return;
        }
        owned.lastUsedAt = Date.now();
        this.finishHibernation(owned);
      });
      wc.on?.("render-process-gone", () => {
        this.denyPendingPermissions(owned);
        if (owned.hibernation) this.hibernate(botId, true);
        else this.setViewState(owned, "error", PAGE_CRASHED);
      });
      wc.once?.("destroyed", () => {
        owned.cleanup?.();
        this.clearWebContentsProxy(wcId);
        this.removeView(owned);
      });
      load = Boolean(url && /^https?:\/\//i.test(url));
    } else if (url && (url !== rec.url || rec.state?.status === "error") && /^https?:\/\//i.test(url)) {
      rec.url = url;
      load = true;
    }

    if (wantedNetwork !== undefined) {
      rec.network = wantedNetwork;
      rec.networkKey = networkKey(proxy, network);
    }
    rec.accountId = partName === `persist:crane-bot-${botId}` ? undefined : accountId;
    if (Array.isArray(permissions)) this.setGrants(rec, permissions);
    if (proxy?.listenPort) {
      rec.proxyUri = proxy.proxyServerUri;
      // A warm remount checks Core for rotation. Drop the extra Core reference
      // if this WebContents already owns the exact bridge.
      const owned = this.proxyCredsByWcId.get(rec.view.webContents.id);
      if (!owned || owned.proxyId !== proxy.id || owned.port !== proxy.listenPort
          || owned.username !== proxy.bridgeUser || owned.password !== proxy.bridgeSecret) {
        this.setWebContentsProxy(rec.view.webContents, proxy, takeRelease());
      }
    } else if (proxy === null) {
      rec.proxyUri = null;
      this.clearWebContentsProxy(rec.view.webContents.id);
    }

    // Proxy authentication must be registered before starting navigation.
    rec.lastUsedAt = Date.now();
    this.activeBotId = botId;
    this.readyMountSeq = seq;
    if (load) this.loadView(rec, url);
    else if (!rec.state) this.setViewState(rec, "ready");
    this.privateAttachIfReady(rec);
    return { ok: true, botId, partition: rec.partition, state: rec.state };
  }

  /**
   * Navigation boundary for a Bot surface (its view or a same-partition popup):
   * popups follow decidePopup(), top-level navigations/redirects must stay http(s),
   * <webview> attachment is refused.
   */
  guardContents(contents, partName, shellApi, owner) {
    const record = () => owner ?? this.recordFor(contents);
    const openExternal = (url) => { try { void Promise.resolve(shellApi?.openExternal?.(url)).catch(() => {}); } catch {} };
    const openExternalOnce = (url) => {
      const now = Date.now();
      const key = String(url);
      const prev = this._externalRedirectDedup.get(key) ?? 0;
      if (now - prev < 1500) return false;
      this._externalRedirectDedup.set(key, now);
      if (this._externalRedirectDedup.size > 32) {
        for (const [k, ts] of this._externalRedirectDedup) {
          if (now - ts >= 1500) this._externalRedirectDedup.delete(k);
        }
      }
      openExternal(url);
      return true;
    };
    contents.setWindowOpenHandler?.(({ url: target }) => {
      const rec = record();
      if (this.handoffGoogleOAuth(rec, contents, target)) return { action: "deny" };
      let openerUrl = "";
      try { openerUrl = contents.getURL?.() ?? ""; } catch {}
      const decision = decidePopup(target, openerUrl, rec?.network === "proxy");
      if (decision.action === "external") {
        openExternalOnce(decision.url);
        return { action: "deny" };
      }
      if (decision.action !== "child") return { action: "deny" };
      const win = this.getWindow();
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: decision.auth ? 560 : 520,
          height: 700,
          autoHideMenuBar: true,
          ...(decision.auth ? { title: "登录", minimizable: false } : {}),
          parent: win && !win.isDestroyed() ? win : undefined,
          webPreferences: botWebPreferences(partName),
        },
      };
    });
    const guardTopLevel = (event, url, isMainFrame) => {
      const target = event?.url ?? url;
      const main = event?.isMainFrame ?? isMainFrame ?? true;
      if (main && isGoogleOAuthUrl(target)) {
        event?.preventDefault?.();
        this.handoffGoogleOAuth(record(), contents, target);
        return;
      }
      if (!main || topLevelUrlAllowed(target)) return;
      event?.preventDefault?.();
      const rec = owner ?? [...this.views.values()].find((entry) => entry.view.webContents === contents);
      if (rec && rec.view.webContents === contents && !rec.hasReadyPage) this.setViewState(rec, "error", BLOCKED_URL);
    };
    contents.on?.("will-navigate", (event, url, _inPlace, isMainFrame) => guardTopLevel(event, url, isMainFrame));
    contents.on?.("will-redirect", (event, url, _inPlace, isMainFrame) => guardTopLevel(event, url, isMainFrame));
    contents.on?.("will-attach-webview", (event) => event?.preventDefault?.());
    contents.on?.("did-navigate", (_event, url) => {
      const provider = identityProviderRefusal(url);
      if (!provider) return;
      const rec = owner ?? [...this.views.values()].find((entry) => entry.view.webContents === contents);
      if (rec) this.signInRefused(rec, contents, provider);
    });
    if (owner) {
      contents.on?.("did-create-window", (childWin) => {
        const child = childWin.webContents;
        owner.popups.add(child);
        this.inheritWebContentsProxy(contents, child);
        this.guardContents(child, partName, shellApi, owner);
        child.once?.("destroyed", () => owner.popups.delete(child));
      });
    }
  }

  handoffGoogleOAuth(rec, contents, url) {
    if (!isGoogleOAuthUrl(url)) return false;
    if (!rec) return true;
    rec.handoffGoogle ??= createGoogleOAuthHandoff(this.deps.shell ?? electronApi()?.shell);
    const handoff = rec.handoffGoogle(url, rec.network === "proxy");
    if (contents !== rec.view.webContents) {
      try { contents.close?.(); } catch {}
    }
    if (rec.googleHandoff !== handoff || rec.state?.action !== "google-oauth") {
      rec.googleHandoff = handoff;
      void handoff.then((outcome) => {
        if (rec.googleHandoff === handoff) this.setViewState(rec, "error", googleOAuthMessage(outcome), "google-oauth", { provider: "Google" });
      });
    }
    return true;
  }

  /**
   * An identity provider refused this embedded window (e.g. Google "this browser may not be secure").
   * No UA spoofing: close the refused popup and show the recovery card (platform's own login,
   * or one hop to the system browser + session import into this Bot's partition only).
   */
  signInRefused(rec, contents, provider) {
    if (contents !== rec.view.webContents) {
      try { contents.close?.(); } catch {}
    }
    this.setViewState(rec, "error", `${provider} 拒绝在内嵌窗口中登录。可以改用平台自己的邮箱或验证码登录，或在系统浏览器登录一次后把会话带回这个 Bot。`,
      "signin-recovery", { provider });
  }

  // ---- per-Bot page permissions (microphone / camera / notifications) ----

  setGrants(rec, grants) {
    rec.grants = new Set((Array.isArray(grants) ? grants : [])
      .filter((g) => g && originOf(g.origin) === g.origin && ["microphone", "camera", "notifications"].includes(g.permission))
      .map((g) => `${g.origin} ${g.permission}`));
  }

  /** Replace a Bot's stored grants (re-read from Core after a revoke) and forget its "allow once" grants. */
  updateGrants(botId, grants) {
    const rec = this.views.get(botId);
    if (!rec) return false;
    this.setGrants(rec, grants);
    rec.onceGrants.clear();
    return true;
  }

  recordFor(contents) {
    if (!contents) return null;
    for (const rec of this.views.values()) {
      if (rec.view.webContents === contents || rec.popups.has(contents)) return rec;
    }
    return null;
  }

  /** Session check handler: only stored ("always") or this-page-session ("once") grants of the owning Bot. */
  checkPermission(contents, permission, requestingOrigin, details) {
    const rec = this.recordFor(contents);
    if (!rec) return false;
    const needed = grantablePermissions(permission, details);
    const origin = originOf(requestingOrigin || details?.requestingUrl || details?.securityOrigin || contents?.getURL?.());
    if (!needed || !origin) return false;
    return needed.every((p) => rec.grants.has(`${origin} ${p}`) || rec.onceGrants.has(`${origin} ${p}`));
  }

  /**
   * Session request handler. Never auto-grants: a stored grant, or the user's answer in the shell's
   * permission bar (allow once / always for this Bot / deny). Surfaces this manager does not own
   * (the pool sign-in window) and non-grantable permissions are denied.
   */
  async requestPermission(contents, permission, details) {
    const rec = this.recordFor(contents);
    const needed = grantablePermissions(permission, details);
    const origin = originOf(details?.requestingUrl || contents?.getURL?.());
    if (!rec || !needed || !origin || this.disposed) return false;
    const missing = needed.filter((p) => !rec.grants.has(`${origin} ${p}`) && !rec.onceGrants.has(`${origin} ${p}`));
    if (!missing.length) return true;
    const prompt = this.deps.promptPermission;
    if (typeof prompt !== "function") return false;
    const key = `${rec.botId} ${origin} ${missing.join(",")}`;
    let pending = [...this.pendingPermissions.values()].find((entry) => entry.key === key);
    if (!pending) {
      const id = `perm-${++this.permissionSeq}`;
      const settled = Promise.withResolvers();
      pending = { id, key, rec, origin, permissions: missing, settled, timer: null };
      pending.timer = setTimeout(() => this.respondPermission(id, "deny"), PERMISSION_PROMPT_TIMEOUT_MS);
      pending.timer.unref?.();
      this.pendingPermissions.set(id, pending);
      try {
        prompt({ botId: rec.botId, id, origin, permissions: missing });
      } catch {
        this.respondPermission(id, "deny");
      }
    }
    const decision = await pending.settled.promise;
    return decision === "once" || decision === "always";
  }

  /** The user's answer from the permission bar. "always" is persisted through deps.persistGrant (Core). */
  async respondPermission(id, decision) {
    const pending = this.pendingPermissions.get(id);
    if (!pending) return { ok: false };
    this.pendingPermissions.delete(id);
    clearTimeout(pending.timer);
    const { rec, origin, permissions } = pending;
    let outcome = decision === "always" || decision === "once" ? decision : "deny";
    if (outcome === "always") {
      try {
        const stored = await this.deps.persistGrant?.(rec.botId, origin, permissions);
        if (Array.isArray(stored)) this.setGrants(rec, stored);
        else for (const p of permissions) rec.grants.add(`${origin} ${p}`);
      } catch {
        // Could not store it: allow for this page session only, never silently persist.
        outcome = "once";
      }
    }
    if (outcome === "once") for (const p of permissions) rec.onceGrants.add(`${origin} ${p}`);
    pending.settled.resolve(outcome);
    this.emitPermission({ botId: rec.botId, id, resolved: outcome });
    return { ok: true, decision: outcome };
  }

  /** Deny every open prompt of a Bot (its view closed, crashed or was replaced). */
  denyPendingPermissions(rec) {
    for (const [id, pending] of [...this.pendingPermissions.entries()]) {
      if (pending.rec === rec) void this.respondPermission(id, "deny");
    }
  }

  /** Open prompts for a Bot (the shell asks again after a remount or re-render). */
  pendingPermissionsFor(botId) {
    return [...this.pendingPermissions.values()].filter((p) => p.rec.botId === botId && this.views.get(botId) === p.rec)
      .map((p) => ({ botId, id: p.id, origin: p.origin, permissions: p.permissions }));
  }

  emitPermission(payload) {
    const owner = this.getWindow();
    if (!owner || owner.isDestroyed() || owner.webContents?.isDestroyed?.()) return;
    try { owner.webContents?.send?.("crane-desktop:bot-view-permission", payload); } catch {}
  }

  downloadRoot() {
    if (this.deps.downloadsDir !== undefined) return this.deps.downloadsDir;
    try {
      const appApi = this.deps.app ?? electronApi()?.app;
      const base = appApi?.getPath?.("downloads");
      return base ? join(base, "Crane Bots") : null;
    } catch { return null; }
  }

  /** Every Bot download lands in that Bot's own folder; the renderer sees name + progress, never other bots'. */
  trackDownload(rec, item) {
    rec.downloads.add(item);
    item.once?.("done", () => rec.downloads.delete(item));
    if (typeof item.setSavePath !== "function") return;
    const root = this.downloadRoot();
    const id = `dl-${++this.downloadSeq}`;
    let savePath;
    try {
      if (!root) throw new Error("no download folder");
      const dir = join(root, safeDirSegment(rec.botId));
      mkdirSync(dir, { recursive: true });
      const name = safeDownloadName(item.getFilename?.());
      const dot = name.lastIndexOf(".");
      const stem = dot > 0 ? name.slice(0, dot) : name;
      const ext = dot > 0 ? name.slice(dot) : "";
      savePath = join(dir, name);
      for (let n = 1; existsSync(savePath) && n < 1000; n++) savePath = join(dir, `${stem} (${n})${ext}`);
      item.setSavePath(savePath);
    } catch {
      // Fail-closed: never fall back to Chromium's default location / shared prompt.
      try { item.cancel?.(); } catch {}
      this.emitDownload({ botId: rec.botId, id, filename: safeDownloadName(item.getFilename?.()), state: "interrupted", receivedBytes: 0, totalBytes: 0 });
      return;
    }
    const entry = { id, savePath, state: "progressing" };
    let log = this.downloadLogs.get(rec.botId);
    if (!log) this.downloadLogs.set(rec.botId, log = new Map());
    log.set(id, entry);
    while (log.size > 20) log.delete(log.keys().next().value);
    const filename = savePath.split(/[\\/]/).pop();
    const publish = (state) => {
      entry.state = state;
      let receivedBytes = 0; let totalBytes = 0;
      try { receivedBytes = item.getReceivedBytes?.() ?? 0; totalBytes = item.getTotalBytes?.() ?? 0; } catch {}
      this.emitDownload({ botId: rec.botId, id, filename, state, receivedBytes, totalBytes });
    };
    publish("progressing");
    item.on?.("updated", (_event, state) => publish(state === "interrupted" ? "interrupted" : "progressing"));
    item.once?.("done", (_event, state) => publish(state === "completed" ? "completed" : state === "cancelled" ? "cancelled" : "interrupted"));
  }

  emitDownload(payload) {
    const owner = this.getWindow();
    if (!owner || owner.isDestroyed() || owner.webContents?.isDestroyed?.()) return;
    try { owner.webContents?.send?.("crane-desktop:bot-view-download", payload); } catch {}
  }

  /** Path of a finished download of this Bot, for "show in folder". */
  downloadPath(botId, id) {
    const entry = this.downloadLogs.get(botId)?.get(id);
    return entry?.state === "completed" ? entry.savePath : null;
  }

  releaseProxy(release) {
    if (!release) return;
    try { void Promise.resolve(release()).catch(() => {}); } catch {}
  }

  clearWebContentsProxy(id) {
    const credentials = this.proxyCredsByWcId.get(id);
    if (!credentials) return;
    this.proxyCredsByWcId.delete(id);
    const lease = credentials.lease;
    if (lease && --lease.holders === 0) this.releaseProxy(lease.release);
  }

  setWebContentsProxy(webContents, proxy, release) {
    if (!proxy?.listenPort) {
      this.clearWebContentsProxy(webContents.id);
      this.releaseProxy(release);
      return;
    }
    this.setWebContentsCredentials(webContents, {
      proxyId: proxy.id,
      port: proxy.listenPort,
      username: proxy.bridgeUser,
      password: proxy.bridgeSecret,
      lease: release ? { holders: 0, release } : undefined,
    });
  }

  inheritWebContentsProxy(parent, child) {
    const credentials = this.proxyCredsByWcId.get(parent.id);
    if (credentials) this.setWebContentsCredentials(child, credentials);
  }

  setWebContentsCredentials(webContents, credentials) {
    const id = webContents.id;
    if (this.proxyCredsByWcId.get(id) === credentials) return;
    this.clearWebContentsProxy(id);
    if (credentials.lease) credentials.lease.holders++;
    this.proxyCredsByWcId.set(id, credentials);
    if (this.proxyObserved.has(webContents)) return;
    this.proxyObserved.add(webContents);
    webContents.once?.("destroyed", () => this.clearWebContentsProxy(id));
  }

  setBounds(rect, botId) {
    if (botId && botId !== this.activeBotId) return false;
    this.lastBounds = rect;
    const win = this.getWindow();
    if (!win || win.isDestroyed() || !this.activeBotId || this.overlayCount > 0) return true;
    const rec = this.views.get(this.activeBotId);
    if (rec?.mounted) {
      rec.view.setBounds(alignBoundsToDisplay(win, rect));
    }
    return true;
  }

  hideAll() {
    this.mountSeq++;
    if (this.activeBotId) {
      const rec = this.views.get(this.activeBotId);
      if (rec) {
        rec.lastUsedAt = Date.now();
        this.privateDetach(rec);
      }
    }
    this.activeBotId = null;
  }

  windowClosed() {
    this.hideAll();
    this.overlayCount = 0;
    this.overlaySeq++;
    this.overlayCapture = null;
    this.lastBounds = null;
  }

  navigate(botId, url) {
    const rec = this.views.get(botId);
    if (!rec || rec.hibernation || !topLevelUrlAllowed(url)) return false;
    if (this.handoffGoogleOAuth(rec, rec.view.webContents, url)) return true;
    rec.url = url;
    this.loadView(rec, url);
    return true;
  }

  reload(botId) {
    const rec = this.views.get(botId);
    const wc = rec?.view.webContents;
    if (!wc || rec.hibernation || wc.isDestroyed?.() || wc.isCrashed?.()) return false;
    if (rec.state?.status === "error" && !wc.getURL?.() && /^https?:\/\//i.test(rec.url)) {
      this.loadView(rec, rec.url);
      return true;
    }
    this.setViewState(rec, "loading");
    try { wc.reload(); } catch {
      this.setViewState(rec, "error", PAGE_LOAD_FAILURE);
      return false;
    }
    return true;
  }

  history(botId, direction) {
    const rec = this.activeBotId === botId && this.readyMountSeq === this.mountSeq ? this.views.get(botId) : null;
    const wc = rec?.view.webContents;
    if (!wc || rec.hibernation || wc.isDestroyed?.() || wc.isCrashed?.()) return false;
    const nav = wc.navigationHistory;
    try {
      if (direction === "back" && nav?.canGoBack()) nav.goBack();
      else if (direction === "forward" && nav?.canGoForward()) nav.goForward();
      else return false;
      return true;
    } catch { return false; }
  }

  pin(botId, ttlMs = 300_000) {
    const rec = this.views.get(botId);
    if (!rec) return false;
    rec.pinUntil = Date.now() + Math.max(10_000, ttlMs);
    return true;
  }

  async setOverlayCount(nextCount) {
    if (this.disposed) return { occluded: false, botId: null };
    const wasOpen = this.overlayCount > 0;
    this.overlayCount = Math.max(0, Number(nextCount) || 0);
    const isOpen = this.overlayCount > 0;
    const botId = this.activeBotId;
    const activeRec = botId ? this.views.get(botId) : null;
    if (!isOpen) {
      if (wasOpen) {
        this.overlaySeq += 1;
        this.overlayCapture = null;
        this.privateAttachIfReady(activeRec);
      }
      return { occluded: false, botId: this.activeBotId };
    }
    if (!wasOpen && activeRec?.mounted) {
      const seq = ++this.overlaySeq;
      this.overlayCapture = (async () => {
        let snapshotDataUrl = null;
        let capture;
        try { capture = activeRec.view.webContents.capturePage(); } catch {}
        this.privateDetach(activeRec);
        try {
          if (capture) snapshotDataUrl = (await capture).toDataURL();
        } catch {}
        if (this.disposed || seq !== this.overlaySeq || botId !== this.activeBotId || this.overlayCount === 0) {
          return { occluded: false, stale: true, botId: this.activeBotId, snapshotDataUrl: null };
        }
        return { occluded: true, botId, snapshotDataUrl };
      })();
    }
    const snapshot = await this.overlayCapture;
    if (snapshot && snapshot.botId === this.activeBotId) return snapshot;
    return { occluded: this.overlayCount > 0, botId: this.activeBotId, snapshotDataUrl: null };
  }

  handleAppLogin(event, webContents, authInfo, callback) {
    if (!authInfo?.isProxy) return false;
    const creds = this.proxyCredsByWcId.get(webContents.id);
    if (!creds) return false;
    if (authInfo.port && creds.port && authInfo.port !== creds.port) return false;
    event.preventDefault();
    callback(creds.username, creds.password);
    return true;
  }

  finishHibernation(rec) {
    const pending = rec.hibernation;
    rec.hibernation = null;
    pending?.resolve();
  }

  removeView(rec) {
    this.finishHibernation(rec);
    rec?.cleanup?.();
    if (rec) this.denyPendingPermissions(rec);
    if (this.views.get(rec.botId) !== rec) return;
    this.privateDetach(rec);
    this.views.delete(rec.botId);
    if (this.activeBotId === rec.botId && this.readyMountSeq === this.mountSeq) this.activeBotId = null;
  }

  hibernate(botId, force = false) {
    const rec = this.views.get(botId);
    if (!rec) return false;
    const wc = rec.view.webContents;
    if (force) {
      const id = wc.id;
      const popups = [...rec.popups];
      this.removeView(rec);
      for (const child of popups) {
        try { child.close?.(); } catch {}
      }
      try { wc.close(); } catch {}
      this.clearWebContentsProxy(id);
      return true;
    }
    if (wc.isDestroyed?.() || wc.isCrashed?.()) {
      return this.hibernate(botId, true);
    }
    if (rec.hibernation || rec.popups.size || rec.downloads.size || wc.isLoading?.()
        || wc.isCurrentlyAudible?.() || wc.isBeingCaptured?.()) return false;
    rec.hibernation = Promise.withResolvers();
    try {
      wc.close({ waitForBeforeUnload: true });
      return true;
    } catch {
      rec.lastUsedAt = Date.now();
      this.finishHibernation(rec);
      return false;
    }
  }

  sweepWarmViews() {
    if (this.disposed) return;
    const now = Date.now();
    for (const [id, rec] of [...this.views.entries()]) {
      if (id === this.activeBotId) continue;
      if (rec.pinUntil > now) continue;
      if (now - rec.lastUsedAt > WARM_LRU_MS) {
        this.hibernate(id);
      }
    }
  }

  disposeAll() {
    this.disposed = true;
    clearInterval(this.lruTimer);
    this.hideAll();
    for (const id of [...this.views.keys()]) {
      this.hibernate(id, true);
    }
  }
}
