// iter-1203 核实 src/providers/chatgpt.ts:306（`token_expired` 被当作吊销）：
// - 那一行处理的是**刷新端点本身**的拒绝（grant_type=refresh_token 返回 error=token_expired）：刷新令牌已不可用，再刷新也没用，
//   判登出是对的——与 Magpie `siwcDead`（internal/provider/chatgpt_api.go:437）一致，保留不变（下面第 1 个测试钉住）。
// - 真正「可刷新」的是**调用 API 时**的 401 token_expired（访问令牌按自身 exp 还没到期，但后端说过期了，Magpie codex_expired.go）：
//   以前 Crane 把它当 auth 失败直接禁用这个 ChatGPT 账号（直到重置）。现在先强制刷新一次、用新令牌在同一个账号上重试一次，
//   仍被拒才按 auth 处理。合成令牌、本机假上游，不连 OpenAI。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { tempHome } from "./helpers.ts";
import { ChatGPTAuth } from "../src/providers/chatgpt.ts";
import { AccountPool } from "../src/accounts.ts";

function auth(t: TestContext, refreshReply: (n: number) => { status: number; body: any }) {
  const { home } = tempHome([]);
  let refreshes = 0;
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith("/api/accounts/oauth/token")) {
      const form = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")));
      assert.equal(form.grant_type, "refresh_token");
      const r = refreshReply(++refreshes);
      return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const a = new ChatGPTAuth(home, { issuer: "http://issuer.test", apiBase: "http://issuer.test/v1", fetch: fetchImpl, port: 0 }) as any;
  a.saveList([{ id: "cgtest01", label: "s***@example.test", subjectFp: "x", sharing: true, signedIn: true, added: 1, updated: 1 }]);
  a.putCred("cgtest01", { client_id: "oaiapp_test", subject: "s", access_token: "at-old-access-token-value", refresh_token: "rt-old-refresh-token-value",
    expires_at: Date.now() + 3_600_000, scopes: ["chatgpt.tokens.use.direct"], saved_at: Date.now() });
  return { auth: a as ChatGPTAuth & Record<string, any>, refreshes: () => refreshes };
}

const okRefresh = (n: number) => ({ status: 200, body: { access_token: `at-new-${n}-access-token-value`, refresh_token: `rt-new-${n}-refresh-token-value`, expires_in: 3600, scope: "chatgpt.tokens.use.direct" } });

test("refresh endpoint refusing with token_expired: the sign-in is gone (kept as before, same as Magpie siwcDead)", async (t) => {
  const { auth: a } = auth(t, () => ({ status: 400, body: { error: "token_expired" } }));
  await assert.rejects(a.token("cgtest01", { force: true }), (e: any) => e.status === 401);
  assert.equal(a.get("cgtest01")!.signedIn, false);
});

test("token(id, { force: true }) refreshes even when the access token is not near its exp", async (t) => {
  const { auth: a, refreshes } = auth(t, okRefresh);
  assert.equal(await a.token("cgtest01"), "at-old-access-token-value", "not near expiry: no refresh");
  assert.equal(refreshes(), 0);
  assert.equal(await a.token("cgtest01", { force: true }), "at-new-1-access-token-value");
  assert.equal(refreshes(), 1);
  assert.equal(a.get("cgtest01")!.signedIn, true);
});

async function api(t: TestContext, reply: (auth: string) => { status: number; body: any }) {
  const seen: string[] = [];
  const s = createServer((req, res) => {
    seen.push(String(req.headers.authorization));
    req.resume();
    req.on("end", () => { const r = reply(String(req.headers.authorization)); res.writeHead(r.status, { "content-type": "application/json" }); res.end(JSON.stringify(r.body)); });
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  t.after(() => { s.closeAllConnections?.(); s.close(); });
  return { url: `http://127.0.0.1:${(s.address() as any).port}/v1`, seen };
}
const expired = { status: 401, body: { error: { message: "Provided authentication token is expired. Please try refreshing it.", code: "token_expired" } } };
const ok = { status: 200, body: { choices: [{ message: { content: "OK" } }] } };
const req = { system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [] };
const slot = (url: string) => ({ id: "r.chatgpt.a1", provider: "openai" as const, baseUrl: url, model: "m", chatgptProfile: "cgtest01", poolProvider: "chatgpt", poolAccount: "a1" });

test("API 401 token_expired with a token still valid by its exp: one forced refresh, the same account retried, not disabled", async (t) => {
  const { auth: a, refreshes } = auth(t, okRefresh);
  const up = await api(t, (h) => (h.includes("at-old") ? expired : ok));
  const pool = new AccountPool([slot(up.url)] as any, { resolveChatGPT: (p, force) => a.token(p, { force }) });
  const r = await pool.complete(req, { model: "m" });
  assert.equal(r.text, "OK");
  assert.deepEqual(up.seen, ["Bearer at-old-access-token-value", "Bearer at-new-1-access-token-value"]);
  assert.equal(refreshes(), 1);
  assert.equal(pool.slots[0].st.disabled, undefined, "a refreshable expiry is not an auth failure");
});

test("still 401 after the forced refresh (or a revoked token): handled as auth, one refresh only", async (t) => {
  const { auth: a, refreshes } = auth(t, okRefresh);
  const up = await api(t, () => expired);
  const pool = new AccountPool([slot(up.url)] as any, { resolveChatGPT: (p, force) => a.token(p, { force }) });
  await assert.rejects(pool.complete(req, { model: "m" }));
  assert.equal(up.seen.length, 2, "one retry, never more");
  assert.equal(refreshes(), 1);
  assert.match(pool.slots[0].st.disabled?.reason ?? "", /auth 401/);
  // A revoked sign-in is not "expired": no refresh is attempted for it.
  const { auth: b, refreshes: r2 } = auth(t, okRefresh);
  const revoked = await api(t, () => ({ status: 401, body: { error: { message: "Encountered invalidated oauth token for user", code: "token_revoked" } } }));
  const p2 = new AccountPool([slot(revoked.url)] as any, { resolveChatGPT: (p, force) => b.token(p, { force }) });
  await assert.rejects(p2.complete(req, { model: "m" }));
  assert.equal(revoked.seen.length, 1);
  assert.equal(r2(), 0);
});
