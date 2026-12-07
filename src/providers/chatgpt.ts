import { createHash, createPublicKey, randomBytes, randomUUID, verify as verifySig } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeJsonAtomic } from "../fs/atomic.ts";
import { readSecrets, writeSecrets } from "../security/secret-store.ts";
import { registerSecret } from "../security/redact.ts";
import { HttpError } from "../types.ts";

/**
 * 原生「用 ChatGPT 登录」：OpenAI 官方为开源 / 本机工具开放的 Sign in with ChatGPT（ChatGPT plan usage）流程，
 * 依 developers.openai.com/siwc/token-sharing-open-source（2026-11）实现：
 *  - 首次注册 client_id=dynamic_agent_client + agent_name_hint=Crane + ext_agent_host_id（本机持久 urn:uuid），
 *    回调返回 OpenAI 签发的 client_id（oaiapp_…），之后同一账号复用它。不冒用任何厂商 CLI 的 client id。
 *  - PKCE S256 + state + nonce，回调只监听 127.0.0.1 的 /auth/callback。
 *  - 令牌（access / refresh / id_token）只存 secret-store（secrets/chatgpt.json），永不进日志、API 或事件；
 *    元数据（chatgpt.json）只有打码的邮箱、主体指纹、是否允许用 plan。
 *  - 推理走公开的 POST https://api.openai.com/v1/responses（store:false, stream:true），见 providers/responses.ts。
 *  - 刷新：到期前 5 分钟内刷新，同一账号串行，轮换的 refresh token 一起替换；不可用的 refresh token 清掉并要求重新登录。
 * 只用于 ChatGPT。Claude / Gemini / Antigravity / Qoder / Trae 的订阅不在这里，只能经它们的官方 CLI（runtimes/external.ts）。
 */

export const SIWC = {
  issuer: "https://auth.openai.com",
  apiBase: "https://api.openai.com/v1",
  resource: "https://api.openai.com/v1",
  scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
  planScope: "chatgpt.tokens.use.direct",
  dynamicClient: "dynamic_agent_client",
  appName: "Crane",
  usageUrl: "https://chatgpt.com/settings/usage",
};

export interface ChatGPTProfile {
  id: string;
  label: string;           // masked email, e.g. s***@example.test
  subjectFp: string;       // sha256 prefix of iss|sub: matches a returning sign-in, cannot be reversed
  sharing: boolean;        // ChatGPT plan usage granted (scope chatgpt.tokens.use.direct)
  signedIn: boolean;       // tokens present
  added: number;
  updated: number;
}
interface Cred {
  client_id: string; subject: string; email?: string; id_token?: string;
  access_token?: string; refresh_token?: string; expires_at?: number; scopes: string[]; saved_at: number;
}
interface Attempt {
  id: string; state: string; nonce: string; verifier: string; redirect: string; clientId: string; profileId?: string;
  status: "pending" | "done" | "error"; error?: string; result?: string; server: Server; timer: ReturnType<typeof setTimeout>;
}

export interface ChatGPTAuthOptions {
  issuer?: string; apiBase?: string; fetch?: typeof fetch; port?: number;
  /** Called after a profile signs in successfully (pool wiring). */
  onSignedIn?: (profile: ChatGPTProfile, models: string[]) => void;
}

const b64url = (b: Buffer) => b.toString("base64url");
export const maskEmail = (e?: string) => {
  if (!e || !e.includes("@")) return "ChatGPT";
  const [u, d] = e.split("@");
  return `${u.slice(0, 1)}***@${d}`;
};
const html = (title: string, body: string) => `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:15px/1.6 system-ui,sans-serif;margin:15vh auto;max-width:420px;color:#1a1a1a"><h1 style="font-size:18px;font-weight:600">${title}</h1><p>${body}</p></body>`;

export class ChatGPTAuth {
  home: string;
  issuer: string;
  apiBase: string;
  private fetch: typeof fetch;
  private port: number;
  private attempts = new Map<string, Attempt>();
  private refreshing = new Map<string, Promise<string>>();
  private discovery?: { jwks_uri?: string; revocation_endpoint?: string; at: number };
  private opts: ChatGPTAuthOptions;

  constructor(home: string, opts: ChatGPTAuthOptions = {}) {
    this.home = home;
    this.issuer = (opts.issuer ?? SIWC.issuer).replace(/\/+$/, "");
    this.apiBase = (opts.apiBase ?? SIWC.apiBase).replace(/\/+$/, "");
    this.fetch = opts.fetch ?? fetch;
    this.port = opts.port ?? 1455;
    this.opts = opts;
  }

  private get metaFile() { return join(this.home, "chatgpt.json"); }
  private get secretFile() { return join(this.home, "secrets", "chatgpt.json"); }
  private get hostFile() { return join(this.home, "state", "chatgpt-host.json"); }

  /** Stable per-installation host id (ext_agent_host_id). Not a secret. */
  hostId(): string {
    try { const d = JSON.parse(readFileSync(this.hostFile, "utf8")); if (typeof d?.hostId === "string" && d.hostId.startsWith("urn:uuid:")) return d.hostId; } catch {}
    const id = `urn:uuid:${randomUUID()}`;
    mkdirSync(dirname(this.hostFile), { recursive: true });
    writeJsonAtomic(this.hostFile, { version: 1, hostId: id });
    return id;
  }

  list(): ChatGPTProfile[] {
    try { const d = JSON.parse(readFileSync(this.metaFile, "utf8")); return Array.isArray(d?.profiles) ? d.profiles : []; } catch { return []; }
  }
  get(id: string) { return this.list().find((p) => p.id === id); }
  private saveList(list: ChatGPTProfile[]) { mkdirSync(this.home, { recursive: true }); writeJsonAtomic(this.metaFile, { version: 1, profiles: list }); }
  private creds(): Record<string, string> { return readSecrets(this.secretFile); }
  private cred(id: string): Cred | undefined {
    const raw = this.creds()[id];
    if (!raw) return undefined;
    try { const c = JSON.parse(raw) as Cred; for (const v of [c.access_token, c.refresh_token, c.id_token]) registerSecret(v, "chatgpt"); return c; } catch { return undefined; }
  }
  private putCred(id: string, c: Cred | undefined) {
    const all = this.creds();
    if (c) { all[id] = JSON.stringify(c); for (const v of [c.access_token, c.refresh_token, c.id_token]) registerSecret(v, "chatgpt"); }
    else delete all[id];
    mkdirSync(dirname(this.secretFile), { recursive: true });
    writeSecrets(this.secretFile, all);
  }

  private async discover() {
    if (this.discovery && Date.now() - this.discovery.at < 3_600_000) return this.discovery;
    try {
      const r = await this.fetch(`${this.issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(15_000), redirect: "error" });
      const d: any = r.ok ? await r.json() : {};
      this.discovery = { jwks_uri: typeof d.jwks_uri === "string" ? d.jwks_uri : undefined, revocation_endpoint: typeof d.revocation_endpoint === "string" ? d.revocation_endpoint : undefined, at: Date.now() };
    } catch { this.discovery = { at: Date.now() }; }
    return this.discovery;
  }

  /**
   * Start a browser sign-in. `profileId` re-authorizes a saved account with its issued client id.
   * Returns the authorization URL to open on THIS computer (the callback listens on 127.0.0.1).
   */
  async begin(profileId?: string): Promise<{ attempt: string; url: string }> {
    let clientId = SIWC.dynamicClient, idHint: string | undefined, loginHint: string | undefined;
    if (profileId) {
      const c = this.cred(profileId);
      if (!c || !this.get(profileId)) throw Object.assign(new Error("no such ChatGPT account"), { status: 404 });
      clientId = c.client_id; idHint = c.id_token; loginHint = c.email;
    }
    const state = b64url(randomBytes(24)), nonce = b64url(randomBytes(24)), verifier = b64url(randomBytes(48));
    const challenge = b64url(createHash("sha256").update(verifier).digest());
    const server = createServer((req, res) => this.callback(req, res));
    const port = await new Promise<number>((ok, no) => {
      const tryListen = (p: number) => {
        server.once("error", (e: any) => (e.code === "EADDRINUSE" && p !== 0 ? tryListen(0) : no(e)));
        server.listen(p, "127.0.0.1", () => ok((server.address() as any).port));
      };
      tryListen(this.port);
    });
    const redirect = `http://127.0.0.1:${port}/auth/callback`;
    const q = new URLSearchParams({
      client_id: clientId, response_type: "code", redirect_uri: redirect, scope: SIWC.scope, resource: SIWC.resource,
      state, nonce, code_challenge_method: "S256", code_challenge: challenge, ext_agent_host_id: this.hostId(),
    });
    if (clientId === SIWC.dynamicClient) q.set("agent_name_hint", SIWC.appName);
    if (idHint) q.set("id_token_hint", idHint);
    if (loginHint) q.set("login_hint", loginHint);
    const id = `cga_${b64url(randomBytes(9))}`;
    const timer = setTimeout(() => this.finish(id, "error", "sign-in timed out (10 minutes)"), 10 * 60_000);
    timer.unref?.();
    this.attempts.set(id, { id, state, nonce, verifier, redirect, clientId, profileId, status: "pending", server, timer });
    return { attempt: id, url: `${this.issuer}/api/accounts/authorize?${q}` };
  }

  /** Status of a sign-in attempt (never contains tokens). */
  status(attempt: string): { status: "pending" | "done" | "error"; profile?: ChatGPTProfile; error?: string } {
    const a = this.attempts.get(attempt);
    if (!a) return { status: "error", error: "unknown or expired sign-in attempt" };
    return { status: a.status, ...(a.result ? { profile: this.get(a.result) } : {}), ...(a.error ? { error: a.error } : {}) };
  }

  cancel(attempt: string) { this.finish(attempt, "error", "cancelled"); }

  private finish(id: string, status: "done" | "error", info?: string) {
    const a = this.attempts.get(id);
    if (!a || a.status !== "pending") return;
    a.status = status;
    if (status === "done") a.result = info; else a.error = info;
    clearTimeout(a.timer);
    setTimeout(() => { a.server.close(); a.server.closeAllConnections?.(); }, 300).unref?.();
    // Forget finished attempts after a while; their status stays readable until then.
    setTimeout(() => this.attempts.delete(id), 10 * 60_000).unref?.();
  }

  close() { for (const a of this.attempts.values()) { clearTimeout(a.timer); a.server.close(); a.server.closeAllConnections?.(); } }

  private async callback(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const page = (code: number, title: string, body: string) => { res.writeHead(code, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); res.end(html(title, body)); };
    if (url.pathname !== "/auth/callback") return page(404, "Not found", "");
    const state = url.searchParams.get("state") ?? "";
    const a = [...this.attempts.values()].find((x) => x.state === state && x.status === "pending");
    if (!a) return page(400, "Crane", "这个登录请求已失效，请回到 Crane 重新开始。/ This sign-in request has expired; start again in Crane.");
    const fail = (msg: string) => { this.finish(a.id, "error", msg); page(400, "Crane", `登录未完成：${msg} / Sign-in did not complete.`); };
    const err = url.searchParams.get("error");
    if (err) return fail(err === "access_denied" ? "你拒绝了授权（access_denied）" : err.slice(0, 80));
    const code = url.searchParams.get("code");
    if (!code) return fail("no authorization code");
    const issued = url.searchParams.get("client_id") ?? undefined;
    let clientId = a.clientId;
    if (a.clientId === SIWC.dynamicClient) {
      if (!issued || issued === SIWC.dynamicClient) return fail("registration incomplete: no issued client id");
      clientId = issued;
    } else if (issued && issued !== a.clientId) return fail("the callback named a different client; refused");
    try {
      const tok = await this.tokenRequest({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: a.verifier, redirect_uri: a.redirect, resource: SIWC.resource });
      if (typeof tok.id_token !== "string") throw new Error("ChatGPT did not return a verifiable identity");
      const claims = await this.verifyIdToken(tok.id_token, clientId, a.nonce);
      const scopes = String(tok.scope ?? "").split(/\s+/).filter(Boolean);
      const subjectFp = createHash("sha256").update(`${claims.iss}|${claims.sub}`).digest("hex").slice(0, 16);
      const list = this.list();
      let profile = a.profileId ? list.find((p) => p.id === a.profileId) : undefined;
      if (profile && profile.subjectFp !== subjectFp) throw new Error("signed in as a different ChatGPT account than the one being reconnected");
      const now = Date.now();
      if (!profile) {
        profile = { id: `cg${b64url(randomBytes(6)).replace(/[^A-Za-z0-9]/g, "x").toLowerCase()}`, label: maskEmail(claims.email), subjectFp, sharing: false, signedIn: false, added: now, updated: now };
        list.push(profile);
      }
      profile.sharing = scopes.includes(SIWC.planScope);
      profile.signedIn = true; profile.updated = now; profile.label = maskEmail(claims.email);
      this.putCred(profile.id, {
        client_id: clientId, subject: String(claims.sub), email: typeof claims.email === "string" ? claims.email : undefined, id_token: tok.id_token,
        access_token: tok.access_token, refresh_token: tok.refresh_token, expires_at: now + Math.max(60, Number(tok.expires_in) || 3600) * 1000, scopes, saved_at: now,
      });
      this.saveList(list);
      if (profile.sharing) {
        // Join the pool before reporting success, so the account is usable the moment the UI says "done".
        let models: string[] = [];
        try { models = await this.models(profile.id); } catch { models = []; }
        try { this.opts.onSignedIn?.(profile, models); } catch {}
      }
      this.finish(a.id, "done", profile.id);
      page(200, "Crane", profile.sharing
        ? "已连接 ChatGPT，可以关闭这个页面回到 Crane。/ ChatGPT is connected. You can close this tab."
        : "已登录，但没有允许使用 ChatGPT 套餐；Crane 不会用它发请求。/ Signed in, but ChatGPT plan usage was not allowed, so Crane will not send requests with it.");
    } catch (e: any) { fail(String(e?.message ?? e).slice(0, 200)); }
  }

  private async tokenRequest(form: Record<string, string>): Promise<any> {
    const reqInit: RequestInit = {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(form).toString(),
      redirect: "error",
    };
    let r: Response;
    try {
      r = await this.fetch(`${this.issuer}/api/accounts/oauth/token`, { ...reqInit, signal: AbortSignal.timeout(20_000) });
    } catch (e: any) {
      if (e?.name === "TimeoutError" || e?.name === "AbortError") throw e;
      // Retry once if a pooled keep-alive socket was closed by the upstream peer before sending headers.
      r = await this.fetch(`${this.issuer}/api/accounts/oauth/token`, { ...reqInit, signal: AbortSignal.timeout(20_000) });
    }
    let body: any = {};
    try { body = await r.json(); } catch {}
    if (!r.ok) throw Object.assign(new Error(`token endpoint ${r.status}: ${String(body?.error ?? "error").slice(0, 60)}`), { oauthError: body?.error, status: r.status });
    return body;
  }

  /** RS256 signature (published JWKS), issuer, audience = issued client id, expiry and nonce. */
  async verifyIdToken(jwt: string, clientId: string, nonce: string): Promise<any> {
    const parts = jwt.split(".");
    if (parts.length !== 3) throw new Error("malformed id token");
    let header: any, claims: any;
    try { header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")); claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")); }
    catch { throw new Error("malformed id token"); }
    if (header.alg !== "RS256") throw new Error(`unexpected id token algorithm ${String(header.alg).slice(0, 10)}`);
    const disc = await this.discover();
    const jwksUrl = disc.jwks_uri ?? `${this.issuer}/.well-known/jwks.json`;
    const jr = await this.fetch(jwksUrl, { signal: AbortSignal.timeout(15_000), redirect: "error" });
    const jwks: any = jr.ok ? await jr.json() : {};
    const jwk = (Array.isArray(jwks?.keys) ? jwks.keys : []).find((k: any) => k.kid === header.kid && k.kty === "RSA");
    if (!jwk) throw new Error("id token key not found in the published JWKS");
    const ok = verifySig("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(parts[2], "base64url"));
    if (!ok) throw new Error("id token signature is invalid");
    const now = Math.floor(Date.now() / 1000);
    if (claims.iss !== this.issuer) throw new Error("id token issuer mismatch");
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(clientId)) throw new Error("id token audience mismatch");
    if (typeof claims.exp !== "number" || claims.exp < now - 60) throw new Error("id token expired");
    if (claims.nonce !== nonce) throw new Error("id token nonce mismatch");
    if (typeof claims.sub !== "string" || !claims.sub) throw new Error("id token has no subject");
    return claims;
  }

  /** A fresh access token for a profile (refreshed within 5 minutes of expiry, serialized per profile). */
  async token(profileId: string, opts: { force?: boolean } = {}): Promise<string> {
    const p = this.get(profileId);
    if (!p) throw new HttpError(401, "ChatGPT 账号不存在，请重新登录");
    if (!p.sharing) throw new HttpError(401, "这个 ChatGPT 账号没有允许 Crane 使用套餐，请重新登录并允许");
    const c = this.cred(profileId);
    if (!c?.access_token) throw new HttpError(401, "ChatGPT 未登录或已退出，请重新登录");
    // force (iter-1203): the API called this access token expired although its exp has time left — one refresh mends it
    // (Magpie codex_expired.go). Without force, refresh only near expiry.
    if (!opts.force && (c.expires_at ?? 0) - Date.now() > 5 * 60_000) return c.access_token;
    const running = this.refreshing.get(profileId);
    if (running) return running;
    const job = this.refresh(profileId, c).finally(() => this.refreshing.delete(profileId));
    this.refreshing.set(profileId, job);
    return job;
  }

  private async refresh(profileId: string, c: Cred): Promise<string> {
    if (!c.refresh_token) { this.markSignedOut(profileId, c); throw new HttpError(401, "ChatGPT 登录已过期，请重新登录"); }
    let tok: any;
    try {
      tok = await this.tokenRequest({ grant_type: "refresh_token", client_id: c.client_id, refresh_token: c.refresh_token, resource: SIWC.resource });
    } catch (e: any) {
      // These are the token endpoint's refusals of the REFRESH token (grant_type=refresh_token): it will never work again, so the
      // account is signed out. `token_expired` here is the refresh token's expiry, not the access token's — refreshing again
      // cannot mend it (same list as Magpie siwcDead, internal/provider/chatgpt_api.go). The access token's own "token_expired"
      // from the API is handled by the pool: one forced refresh, then the same account once more (accounts.ts, iter-1203).
      const unusable = ["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"];
      if (unusable.includes(e?.oauthError)) { this.markSignedOut(profileId, c); throw new HttpError(401, "ChatGPT 登录已失效，请重新登录"); }
      if (e?.oauthError === "invalid_client") throw new HttpError(401, "ChatGPT 客户端注册无效，请重新登录");
      // Network / 5xx: keep the credentials (a temporary failure is not a sign-out).
      throw new HttpError(503, "ChatGPT 刷新登录暂时失败，稍后会重试");
    }
    if (typeof tok.access_token !== "string") throw new HttpError(503, "ChatGPT 刷新登录返回无效");
    const now = Date.now();
    const scopes = typeof tok.scope === "string" ? tok.scope.split(/\s+/).filter(Boolean) : c.scopes;
    this.putCred(profileId, { ...c, access_token: tok.access_token, refresh_token: tok.refresh_token ?? c.refresh_token, expires_at: now + Math.max(60, Number(tok.expires_in) || 3600) * 1000, scopes, saved_at: now });
    if (!scopes.includes(SIWC.planScope)) { this.setSharing(profileId, false); throw new HttpError(401, "ChatGPT 套餐使用权限已被撤回"); }
    return tok.access_token;
  }

  private setSharing(id: string, sharing: boolean) { const l = this.list(); const p = l.find((x) => x.id === id); if (p) { p.sharing = sharing; p.updated = Date.now(); this.saveList(l); } }
  private markSignedOut(id: string, c: Cred) {
    // Keep the account/client mapping and id_token (login hint); drop the unusable tokens.
    this.putCred(id, { ...c, access_token: undefined, refresh_token: undefined });
    const l = this.list(); const p = l.find((x) => x.id === id); if (p) { p.signedIn = false; p.updated = Date.now(); this.saveList(l); }
  }

  /** Models the signed-in account may use (GET /v1/models, visibility "list"), as slugs. */
  async models(profileId: string): Promise<string[]> {
    const token = await this.token(profileId);
    const r = await this.fetch(`${this.apiBase}/models`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000), redirect: "error" });
    if (!r.ok) throw new HttpError(r.status, `models ${r.status}`);
    const d: any = await r.json();
    const list = Array.isArray(d?.models) ? d.models.filter((m: any) => !m.visibility || m.visibility === "list").map((m: any) => m.slug)
      : Array.isArray(d?.data) ? d.data.map((m: any) => m.id) : [];
    return list.filter((s: any) => typeof s === "string" && /^[\w.:\/@+-]{1,128}$/.test(s)).slice(0, 200);
  }

  /** Sign out: revoke the renewable session, then clear tokens locally (the client mapping is kept). */
  async signOut(profileId: string): Promise<{ revoked: boolean }> {
    const c = this.cred(profileId);
    if (!c) return { revoked: false };
    let revoked = false;
    if (c.refresh_token) {
      try {
        const disc = await this.discover();
        if (disc.revocation_endpoint) {
          const r = await this.fetch(disc.revocation_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: c.refresh_token, token_type_hint: "refresh_token", client_id: c.client_id }).toString(), signal: AbortSignal.timeout(15_000), redirect: "error" });
          revoked = r.status === 200;
        }
      } catch { revoked = false; }
    }
    this.markSignedOut(profileId, c);
    return { revoked };
  }
}
