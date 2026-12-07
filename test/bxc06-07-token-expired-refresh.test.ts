// BX-C06：API 401 token_expired 的「强制刷新重试一次」两处缺陷（合成令牌、本机假上游与假 token 端点）。
//  BX-C06 强制刷新遇到 token 端点暂时故障（5xx/网络，ChatGPTAuth 抛 503 且保留凭据），池却按 auth 处理：共享禁用这个 ChatGPT 账号，
//      所有角色/Bot 都不再用它，直到手动重置。
//  BX-C07 强制刷新不看「被拒的是不是当前令牌」：并发请求先后收到同一个旧令牌的 401，第二个在第一个刷新完成后又强制刷新一次。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { tempHome } from "./helpers.ts";
import { ChatGPTAuth } from "../src/providers/chatgpt.ts";
import { AccountPool } from "../src/accounts.ts";
import { HealthStore } from "../src/pool-health.ts";

function auth(refreshReply: (n: number) => { status: number; body: any }) {
  const { home } = tempHome([]);
  let refreshes = 0;
  const fetchImpl = (async (url: string | URL) => {
    if (String(url).endsWith("/api/accounts/oauth/token")) {
      const r = refreshReply(++refreshes);
      return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const a = new ChatGPTAuth(home, { issuer: "http://issuer.test", apiBase: "http://issuer.test/v1", fetch: fetchImpl, port: 0 }) as any;
  a.saveList([{ id: "cgbx01", label: "s***@example.test", subjectFp: "x", sharing: true, signedIn: true, added: 1, updated: 1 }]);
  a.putCred("cgbx01", { client_id: "oaiapp_test", subject: "s", access_token: "at-old-fake-access-value", refresh_token: "rt-old-fake-refresh-value",
    expires_at: Date.now() + 3_600_000, scopes: ["chatgpt.tokens.use.direct"], saved_at: Date.now() });
  return { a, refreshes: () => refreshes };
}
const okRefresh = (n: number) => ({ status: 200, body: { access_token: `at-new-${n}-fake-access-value`, refresh_token: `rt-new-${n}-fake-refresh-value`, expires_in: 3600, scope: "chatgpt.tokens.use.direct" } });
const expired = { status: 401, body: { error: { message: "Provided authentication token is expired. Please try refreshing it.", code: "token_expired" } } };
const ok = { status: 200, body: { choices: [{ message: { content: "OK" }, finish_reason: "stop" }] } };

async function api(t: TestContext, reply: (authz: string, n: number) => { status: number; body: any; delayMs?: number }) {
  let n = 0;
  const s = createServer((req, res) => {
    const i = ++n; req.resume();
    req.on("end", () => { const r = reply(String(req.headers.authorization), i); setTimeout(() => { res.writeHead(r.status, { "content-type": "application/json" }); res.end(JSON.stringify(r.body)); }, r.delayMs ?? 0); });
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  t.after(() => { s.closeAllConnections?.(); s.close(); });
  return `http://127.0.0.1:${(s.address() as any).port}/v1`;
}
const slot = (url: string) => ({ id: "r.chatgpt.a1", provider: "openai" as const, baseUrl: url, model: "m", chatgptProfile: "cgbx01", poolProvider: "chatgpt", poolAccount: "a1" });
const req = { system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [] };

test("BX-C06 强制刷新时 token 端点 503：不应把 ChatGPT 账号按鉴权失败共享禁用", async (t) => {
  const { a } = auth(() => ({ status: 503, body: { error: "temporarily_unavailable" } }));
  const url = await api(t, () => expired);
  const health = new HealthStore();
  const pool = new AccountPool([slot(url)] as any, { health, resolveChatGPT: (p, force) => a.token(p, { force }) });
  await pool.complete(req, { model: "m" }).catch(() => {});
  assert.equal(a.get("cgbx01").signedIn, true, "ChatGPTAuth 自己认为这是暂时故障、保留了登录");
  assert.equal(pool.slots[0].st.disabled, undefined, `却被共享禁用：${pool.slots[0].st.disabled?.reason}`);
});

test("BX-C07 两个并发请求先后收到同一旧令牌的 401：只应刷新一次", async (t) => {
  const { a, refreshes } = auth(okRefresh);
  // 第 1 个旧令牌请求立刻 401；第 2 个旧令牌请求 300ms 后才 401（此时第 1 次刷新早已完成）
  const url = await api(t, (h, n) => (h.includes("at-old") ? { ...expired, delayMs: n === 1 ? 0 : 300 } : ok));
  const health = new HealthStore();
  const mk = () => new AccountPool([slot(url)] as any, { health, resolveChatGPT: (p, force) => a.token(p, { force }) });
  const [r1, r2] = await Promise.all([mk().complete(req, { model: "m" }), mk().complete(req, { model: "m" })]);
  assert.equal(r1.text, "OK"); assert.equal(r2.text, "OK");
  assert.equal(refreshes(), 1, `同一个旧令牌被拒两次，刷新了 ${refreshes()} 次（刷新令牌被多轮换一次）`);
});
