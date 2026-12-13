import { apiFetch } from "./api.ts";

/** Bot pool = the user's own platform accounts. Never mixed with the Code pool (AI CLI/API accounts). */
export type BotAccountStatus = "pending" | "signed-in" | "expired" | "unknown";
export interface BotAccountItem {
  id: string;
  platformId: string;
  displayName: string;
  handle?: string;
  partition: string;
  status: BotAccountStatus;
  source: "login" | "paste" | "botark";
  botIds: string[];
  bots?: Array<{ id: string; name: string }>;
  hasProxy: boolean;
  proxyLabel?: string;
  proxyFailClosed: boolean;
  /** Network mode of the account's shared session when it has no proxy (absent = global default). */
  networkMode?: "system" | "direct";
  hasCredential?: boolean;
  quota?: { label: string; remaining?: number; limit?: number; resetAt?: number };
  lastCheckedAt?: number;
}
export interface BotPlatformItem { id: string; name: string; url: string; accentColor: string }
export interface BotPoolData {
  accounts: BotAccountItem[];
  summary: { totalAccounts: number; signedIn: number; withProxy: number; platforms: string[] };
  platforms: BotPlatformItem[];
}

export const STATUS_COPY: Record<BotAccountStatus, string> = {
  "signed-in": "已登录", expired: "需重新登录", unknown: "未检测", pending: "登录中",
};

export function fetchBotPool(signal?: AbortSignal) { return apiFetch<BotPoolData>("/api/bot-accounts", { signal }); }

/**
 * How a platform login window is opened. Desktop: a shell window on the account's own isolated
 * profile (desktop/tauri/src-tauri/src/bots.rs, `crane_bot_account_login`). Browser/headless: no window can
 * share a partition, so the driver reports "unsupported" and the UI offers paste-import instead.
 * Tests inject a mock driver.
 */
export interface PlatformLoginDriver {
  readonly kind: "desktop" | "unsupported" | "mock";
  open(req: { accountId: string; url: string; partition: string; proxyConfigured: boolean; title: string }):
    Promise<{ signedIn: boolean; windowClosed?: boolean; blocked?: boolean; reason?: string; signInRejected?: boolean; provider?: string }>;
}

export function defaultLoginDriver(): PlatformLoginDriver {
  const bridge = typeof window !== "undefined" ? window.CraneDesktop?.botAccountLogin : undefined;
  if (!bridge) return { kind: "unsupported", open: async () => ({ signedIn: false, reason: "浏览器里无法打开隔离登录窗口，请用桌面版，或粘贴 Token / Cookie / JSON" }) };
  return {
    kind: "desktop",
    open: async (req) => {
      const r = await bridge(req);
      return { signedIn: Boolean(r?.signedIn), ...(r?.windowClosed ? { windowClosed: true } : {}), ...(r?.blocked ? { blocked: true } : {}), ...(r?.reason ? { reason: r.reason } : {}),
        ...(r?.signInRejected ? { signInRejected: true, ...(r.provider ? { provider: r.provider } : {}) } : {}) };
    },
  };
}

export type LoginOutcome =
  | { state: "confirm"; account: BotAccountItem; isNew: boolean }
  | { state: "needs-paste"; account: BotAccountItem; reason?: string; signInRejected?: boolean; allowBrowserHop?: boolean }
  | { state: "blocked"; reason: string }
  | { state: "cancelled" };

/** BotArk usePlatformLogin as a plain async flow: reserve account → platform window → keep or discard. */
export async function signInPlatformAccount(platform: BotPlatformItem, opts: { accountId?: string; accountLabel?: string; botId?: string; proxyUrl?: string; driver?: PlatformLoginDriver } = {}): Promise<LoginOutcome> {
  const driver = opts.driver ?? defaultLoginDriver();
  if (opts.accountId && driver.kind === "unsupported") {
    return { state: "blocked", reason: "请在 Crane 桌面版登录此平台账号，原有 Bot 绑定会保留。" };
  }
  const started = await apiFetch<{ account: BotAccountItem; loginUrl: string; partition: string }>("/api/bot-accounts/login", {
    method: "POST",
    body: JSON.stringify({ platformId: platform.id, ...(opts.accountId ? { accountId: opts.accountId }
      : { ...(opts.botId ? { botId: opts.botId } : {}), ...(opts.proxyUrl ? { proxyUrl: opts.proxyUrl } : {}) }) }),
  });
  const request = { accountId: started.account.id, url: started.loginUrl, partition: started.partition,
    proxyConfigured: started.account.hasProxy, title: `登录 ${opts.accountLabel ?? platform.name}` };
  if (driver.kind === "unsupported") {
    return { state: "needs-paste", account: started.account, reason: (await driver.open(request)).reason };
  }
  const discardReservation = () => opts.accountId ? Promise.resolve() : cancelPlatformLogin(started.account.id);
  let result: Awaited<ReturnType<PlatformLoginDriver["open"]>>;
  try {
    result = await driver.open(request);
  } catch (err) {
    await discardReservation();
    throw err;
  }
  if (result.blocked) {
    await discardReservation();
    return { state: "blocked", reason: result.reason ?? "代理不可用，已断开" };
  }
  if (result.signInRejected) {
    if (result.provider === "Google" && result.reason) {
      return { state: "needs-paste", account: started.account, signInRejected: true, allowBrowserHop: false, reason: result.reason };
    }
    // The identity provider refused the embedded window (no UA spoofing). Keep the reservation and offer
    // the platform's own login, or one hop to the system browser + paste the session into THIS account only.
    return { state: "needs-paste", account: started.account, signInRejected: true, reason: `${result.provider ?? "登录服务"} 拒绝在内嵌窗口登录。可在平台登录页改用邮箱或验证码登录；或在系统浏览器登录 ${platform.name} 后，把该网站的 Cookie 粘贴到这里，只会写入这个账号的独立会话。` };
  }
  // The desktop only sees "the platform left cookies for its host", which any visit does (consent, analytics,
  // anti-bot). That is a hint, not a sign-in: the user confirms before the account counts as usable.
  // A new reservation stays pending (hidden from the pool and its summary) until confirmed or discarded.
  if (result.signedIn || (opts.accountId && result.windowClosed)) {
    return { state: "confirm", account: started.account, isNew: !opts.accountId };
  }
  await discardReservation();
  return { state: "cancelled" };
}

/** The user said they did not finish signing in: a new reservation is dropped, an existing account is left as it was. */
export async function declinePlatformLogin(outcome: { account: BotAccountItem; isNew: boolean }) {
  if (outcome.isNew) await cancelPlatformLogin(outcome.account.id);
}

export function completePlatformLogin(accountId: string) {
  return apiFetch<BotAccountItem>(`/api/bot-accounts/${encodeURIComponent(accountId)}/complete`, { method: "POST", body: "{}" });
}

export function cancelPlatformLogin(accountId: string) {
  return apiFetch(`/api/bot-accounts/${encodeURIComponent(accountId)}/cancel`, { method: "POST", body: "{}" }).catch(() => undefined);
}

/** The credential was saved to the account, but its cookies could not be written into the account's page session. */
export class SessionImportError extends Error {
  readonly account: BotAccountItem;
  constructor(account: BotAccountItem, reason: string) {
    super(`凭据已保存，但没能写入这个账号的网页会话，Bot 原生页仍会是未登录：${reason}`);
    this.name = "SessionImportError";
    this.account = account;
  }
}

export async function pasteCredential(accountId: string, kind: "token" | "cookie" | "json", value: string) {
  const account = await apiFetch<BotAccountItem>(`/api/bot-accounts/${encodeURIComponent(accountId)}/import`, { method: "POST", body: JSON.stringify({ kind, value }) });
  // On desktop, a pasted Cookie header / cookie JSON also signs this account's own partition in
  // (the shell derives the partition from the account id and keeps only the platform's own cookies).
  // iter-1203 (user image 4): a failed write used to be swallowed, so the import "succeeded" while the Bot's native page
  // stayed signed out. Now it is reported: the credential is saved, but the page session was not signed in.
  const bridge = typeof window !== "undefined" ? window.CraneDesktop?.botAccountImportSession : undefined;
  if (bridge && kind !== "token") {
    let result: { ok?: boolean; reason?: string } | undefined;
    try { result = await Promise.resolve(bridge(accountId, value)) as { ok?: boolean; reason?: string } | undefined; }
    catch (problem) { result = { ok: false, reason: problem instanceof Error ? problem.message : String(problem) }; }
    if (!result?.ok) throw new SessionImportError(account, result?.reason || "桌面端没有返回结果");
  }
  return account;
}
