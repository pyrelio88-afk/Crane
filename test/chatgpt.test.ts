import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { ChatGPTAuth, maskEmail } from "../src/providers/chatgpt.ts";
import { classify } from "../src/accounts.ts";
import { tempHome } from "./helpers.ts";

/** A fake OpenAI auth + API server implementing the documented Sign in with ChatGPT (OSS) contract. */
async function fakeOpenAI(t: TestContext, opts: { scope?: string; nonce?: string; omitClientId?: boolean; sub?: string; refreshError?: string; responses?: any[] } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
  const seen: any = { token: [], revoke: [], responses: [], models: [] };
  const challenges = new Map<string, { challenge: string; nonce: string; client: string; redirect: string }>();
  let n = 0, issuer = "";
  const idToken = (aud: string, nonce: string) => {
    const enc = (o: any) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const body = `${enc({ alg: "RS256", kid: "k1", typ: "JWT" })}.${enc({ iss: issuer, aud, sub: opts.sub ?? "user-123", email: "someone@example.test", nonce: opts.nonce ?? nonce, iat: now, exp: now + 3600 })}`;
    return `${body}.${sign("RSA-SHA256", Buffer.from(body), privateKey).toString("base64url")}`;
  };
  const server = createServer(async (req, res) => {
    let raw = ""; for await (const c of req) raw += c;
    const url = new URL(req.url!, "http://x");
    const json = (code: number, o: any) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (url.pathname === "/.well-known/openid-configuration") return json(200, { issuer, jwks_uri: `${issuer}/jwks`, revocation_endpoint: `${issuer}/revoke` });
    if (url.pathname === "/jwks") return json(200, { keys: [jwk] });
    if (url.pathname === "/api/accounts/oauth/token") {
      const f = Object.fromEntries(new URLSearchParams(raw));
      seen.token.push(f);
      if (f.grant_type === "authorization_code") {
        const c = challenges.get(f.code);
        if (!c || createHash("sha256").update(f.code_verifier).digest("base64url") !== c.challenge || f.redirect_uri !== c.redirect || f.client_id !== c.client || f.resource !== "https://api.openai.com/v1")
          return json(400, { error: "invalid_grant" });
        return json(200, { access_token: `at-${++n}-access-token-value`, refresh_token: `rt-${n}-refresh-token-value`, id_token: idToken(c.client, c.nonce), token_type: "Bearer", expires_in: 3600, scope: opts.scope ?? "chatgpt.tokens.use.direct email offline_access openid profile resource.invoke" });
      }
      if (f.grant_type === "refresh_token") {
        await new Promise((r) => setTimeout(r, 30));
        if (opts.refreshError) return json(400, { error: opts.refreshError });
        if (f.client_id !== "oaiapp_test123" || !f.refresh_token.startsWith("rt-") || f.resource !== "https://api.openai.com/v1") return json(400, { error: "invalid_client" });
        return json(200, { access_token: `at-${++n}-access-token-value`, refresh_token: `rt-${n}-refresh-token-value`, expires_in: 3600, scope: "chatgpt.tokens.use.direct email offline_access openid profile resource.invoke" });
      }
    }
    if (url.pathname === "/revoke") { seen.revoke.push(Object.fromEntries(new URLSearchParams(raw))); res.writeHead(200); return res.end(); }
    if (url.pathname === "/v1/models") { seen.models.push(req.headers.authorization); return json(200, { models: [{ slug: "gpt-6.1-sol", display_name: "GPT-6.1 Sol", visibility: "list" }, { slug: "internal", visibility: "hide" }] }); }
    if (url.pathname === "/v1/responses") {
      const body = JSON.parse(raw);
      seen.responses.push({ auth: req.headers.authorization, body });
      const script = opts.responses?.[Math.min(seen.responses.length - 1, opts.responses.length - 1)] ?? [
        { type: "response.created", response: { model: body.model } },
        { type: "response.output_text.delta", delta: "Hello from " },
        { type: "response.output_text.delta", delta: "your plan" },
        { type: "response.completed", response: { model: body.model, usage: { input_tokens: 12, output_tokens: 4, input_tokens_details: { cached_tokens: 2 } } } },
      ];
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const e of script) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      return res.end();
    }
    json(404, { error: "not found" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  server.keepAliveTimeout = 60_000;
  issuer = `http://127.0.0.1:${(server.address() as any).port}`;
  t.after(() => { server.closeAllConnections(); server.close(); });
  /** The user's browser: approve on the vendor page, then follow the redirect to Crane's loopback callback. */
  const browser = async (authorizeUrl: string, over: Record<string, string | null> = {}) => {
    const u = new URL(authorizeUrl);
    const q = u.searchParams;
    const code = `code-${challenges.size + 1}`;
    const client = q.get("client_id") === "dynamic_agent_client" ? "oaiapp_test123" : q.get("client_id")!;
    challenges.set(code, { challenge: q.get("code_challenge")!, nonce: q.get("nonce")!, client, redirect: q.get("redirect_uri")! });
    const back = new URL(q.get("redirect_uri")!);
    const params: Record<string, string | null> = { code, state: q.get("state"), scope: "openid", ...(q.get("client_id") === "dynamic_agent_client" && !opts.omitClientId ? { client_id: client } : {}), ...over };
    for (const [k, v] of Object.entries(params)) if (v !== null) back.searchParams.set(k, v);
    const r = await fetch(back);
    return { status: r.status, text: await r.text() };
  };
  return { issuer, apiBase: `${issuer}/v1`, seen, browser };
}

const role = { id: "r", name: "R", persona: "p", runtime: "chat", tools: [], snapshots: { enabled: false }, accounts: [{ id: "shared", use: "*" }] };

async function signIn(t: TestContext, fake: Awaited<ReturnType<typeof fakeOpenAI>>, crane?: Crane) {
  const c = crane ?? new Crane({ ...tempHome([role]), chatgpt: { issuer: fake.issuer, apiBase: fake.apiBase, port: 0 } });
  if (!crane) t.after(() => c.close());
  const { attempt, url } = await c.chatgpt.begin();
  const page = await fake.browser(url);
  for (let i = 0; i < 50 && c.chatgpt.status(attempt).status === "pending"; i++) await new Promise((r) => setTimeout(r, 20));
  return { crane: c, attempt, url, page };
}

test("ChatGPT sign-in: official dynamic registration (no borrowed client id), PKCE, verified id token, account joins the pool, Responses API turn", async (t) => {
  const fake = await fakeOpenAI(t);
  const { crane, attempt, url, page } = await signIn(t, fake);
  const q = new URL(url).searchParams;
  assert.equal(new URL(url).pathname, "/api/accounts/authorize");
  assert.equal(q.get("client_id"), "dynamic_agent_client");
  assert.equal(q.get("agent_name_hint"), "Crane");
  assert.match(q.get("ext_agent_host_id")!, /^urn:uuid:[0-9a-f-]{36}$/);
  assert.equal(q.get("code_challenge_method"), "S256");
  assert.equal(q.get("resource"), "https://api.openai.com/v1");
  assert.match(q.get("scope")!, /chatgpt\.tokens\.use\.direct/);
  assert.match(q.get("redirect_uri")!, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
  assert.ok(!url.includes("app_EMoamEEZ73f0CkXaXp7hrann"), "never the Codex CLI's client id");
  assert.equal(page.status, 200);
  const st = crane.chatgpt.status(attempt);
  assert.equal(st.status, "done");
  assert.equal(st.profile!.label, "s***@example.test"); assert.equal(st.profile!.sharing, true);
  assert.equal(fake.seen.token[0].client_id, "oaiapp_test123", "the code is exchanged with the issued client id");
  assert.ok(!JSON.stringify(st).includes("access-token"));
  // the host id is stable
  assert.equal((await crane.chatgpt.begin()).url.match(/ext_agent_host_id=([^&]+)/)![1], q.get("ext_agent_host_id")!.replace(/:/g, "%3A"));

  // pool: ChatGPT provider with the account, models from /v1/models (visibility list only)
  const p = crane.vault.list().find((x) => x.preset === "chatgpt")!;
  assert.equal(p.protocol, "openai-responses"); assert.deepEqual(p.models, ["gpt-6.1-sol"]);
  assert.equal(p.accounts![0].name, "s***@example.test");
  const slot = crane.agent("r").pool.slots.find((s) => (s.cfg as any).chatgptProfile)!;
  assert.ok(slot, "the shared-pool role got a ChatGPT slot");
  const reply = await crane.send("r", "s1", "hi");
  assert.equal(reply, "Hello from your plan");
  const r0 = fake.seen.responses[0];
  assert.match(r0.auth, /^Bearer at-1-/); assert.equal(r0.body.store, false); assert.equal(r0.body.stream, true);
  assert.equal(r0.body.model, "gpt-6.1-sol");
  assert.deepEqual(r0.body.input, [{ role: "user", content: [{ type: "input_text", text: "hi" }] }]);

  // tokens never reach plain files: metadata, session log, usage ledger, audit
  const home = crane.home;
  const scan = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((d) => d.isDirectory() ? scan(join(dir, d.name)) : [join(dir, d.name)]);
  for (const f of scan(home)) {
    const text = readFileSync(f, "utf8");
    assert.ok(!/at-1-access-token-value|rt-1-refresh-token-value|someone@example\.test/.test(text), `token or email leaked into ${f}`);
  }
});

test("ChatGPT refresh: near expiry refreshes once (serialized) with the issued client id and rotates the refresh token", async (t) => {
  const fake = await fakeOpenAI(t);
  const { crane, attempt } = await signIn(t, fake);
  const id = crane.chatgpt.status(attempt).profile!.id;
  const auth = crane.chatgpt as any;
  const c = auth.cred(id); auth.putCred(id, { ...c, expires_at: Date.now() + 60_000 });
  const [a, b] = await Promise.all([crane.chatgpt.token(id), crane.chatgpt.token(id)]);
  assert.equal(a, b);
  const refreshes = fake.seen.token.filter((f: any) => f.grant_type === "refresh_token");
  assert.equal(refreshes.length, 1, "one refresh for concurrent callers");
  assert.equal(refreshes[0].client_id, "oaiapp_test123"); assert.equal(refreshes[0].refresh_token, "rt-1-refresh-token-value");
  assert.match(auth.cred(id).refresh_token, /^rt-2-/, "rotating refresh token replaced");
  assert.equal(await crane.chatgpt.token(id), a, "fresh token is reused");
});

test("ChatGPT refresh failure: unusable refresh token signs the account out; the pool skips it without disabling it", async (t) => {
  const fake = await fakeOpenAI(t, { refreshError: "refresh_token_reused" });
  const { crane, attempt } = await signIn(t, fake);
  const id = crane.chatgpt.status(attempt).profile!.id;
  const auth = crane.chatgpt as any;
  auth.putCred(id, { ...auth.cred(id), expires_at: Date.now() });
  await assert.rejects(crane.chatgpt.token(id), (e: any) => e.status === 401);
  assert.equal(crane.chatgpt.get(id)!.signedIn, false);
  assert.equal(auth.cred(id).client_id, "oaiapp_test123", "client mapping kept for re-sign-in");
  await assert.rejects(crane.send("r", "s1", "hi"), /ChatGPT|no usable|all accounts failed/);
  const slot = crane.agent("r").pool.slots.find((s) => (s.cfg as any).chatgptProfile)!;
  assert.equal(slot.st.disabled, undefined, "not signed in is not an auth failure");
  const trace = crane.session("r", "s1").all().find((e: any) => e.type === "routing") as any;
  assert.equal(trace.trace.candidates[0].code, "not_signed_in");
});

test("ChatGPT callback hardening: wrong state, access_denied, missing issued client id, bad nonce, no plan scope", async (t) => {
  const fake = await fakeOpenAI(t);
  const crane = new Crane({ ...tempHome([role]), chatgpt: { issuer: fake.issuer, apiBase: fake.apiBase, port: 0 } });
  t.after(() => crane.close());
  const one = await crane.chatgpt.begin();
  assert.equal((await fake.browser(one.url, { state: "forged" })).status, 400);
  assert.equal(crane.chatgpt.status(one.attempt).status, "pending", "a forged state does not end the real attempt");
  const r = await fake.browser(one.url, { error: "access_denied", code: null });
  assert.equal(r.status, 400); assert.match(crane.chatgpt.status(one.attempt).error!, /access_denied/);

  const fake2 = await fakeOpenAI(t, { omitClientId: true });
  const c2 = new Crane({ ...tempHome([role]), chatgpt: { issuer: fake2.issuer, apiBase: fake2.apiBase, port: 0 } });
  t.after(() => c2.close());
  const two = await c2.chatgpt.begin();
  await fake2.browser(two.url);
  assert.match(c2.chatgpt.status(two.attempt).error!, /registration incomplete/);

  const fake3 = await fakeOpenAI(t, { nonce: "replayed" });
  const { crane: c3, attempt: a3 } = await signIn(t, fake3);
  assert.match(c3.chatgpt.status(a3).error!, /nonce/);
  assert.equal(c3.chatgpt.list().length, 0);

  const fake4 = await fakeOpenAI(t, { scope: "openid profile email offline_access" });
  const { crane: c4, attempt: a4 } = await signIn(t, fake4);
  const p4 = c4.chatgpt.status(a4).profile!;
  assert.equal(p4.sharing, false);
  await assert.rejects(c4.chatgpt.token(p4.id), /没有允许/);
  assert.ok(!c4.vault.list().some((x) => x.preset === "chatgpt"), "an account without plan usage is not added to the pool");
});

test("ChatGPT re-sign-in uses the saved client id and id_token_hint, refuses a different account; sign-out revokes the refresh token", async (t) => {
  const fake = await fakeOpenAI(t);
  const { crane, attempt } = await signIn(t, fake);
  const id = crane.chatgpt.status(attempt).profile!.id;
  const again = await crane.chatgpt.begin(id);
  const q = new URL(again.url).searchParams;
  assert.equal(q.get("client_id"), "oaiapp_test123"); assert.equal(q.get("agent_name_hint"), null); assert.ok(q.get("id_token_hint"));
  await fake.browser(again.url);
  for (let i = 0; i < 250 && crane.chatgpt.status(again.attempt).status === "pending"; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(crane.chatgpt.status(again.attempt).status, "done");
  assert.equal(crane.chatgpt.list().length, 1, "same account, same profile");
  const out = await crane.chatgpt.signOut(id);
  assert.equal(out.revoked, true);
  assert.deepEqual(fake.seen.revoke.at(-1), { token: "rt-2-refresh-token-value", token_type_hint: "refresh_token", client_id: "oaiapp_test123" });
  assert.equal(crane.chatgpt.get(id)!.signedIn, false);

  const other = await fakeOpenAI(t, { sub: "someone-else" });
  const auth = new ChatGPTAuth(crane.home, { issuer: other.issuer, apiBase: other.apiBase, port: 0 });
  t.after(() => auth.close());
  // Same home, other identity provider: a reconnect that returns another subject is refused.
  const att = await auth.begin(id);
  await other.browser(att.url);
  for (let i = 0; i < 250 && auth.status(att.attempt).status === "pending"; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(auth.status(att.attempt).status, "error");
});

test("Responses errors map to Crane's error classes (usage limit rests the account; failed stream is an error)", async (t) => {
  const fake = await fakeOpenAI(t, { responses: [[{ type: "response.created", response: {} }, { type: "response.failed", response: { error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit" } } }]] });
  const { crane } = await signIn(t, fake);
  await assert.rejects(crane.send("r", "s1", "hi"), /usage_limit_exceeded/);
  const slot = crane.agent("r").pool.slots.find((s) => (s.cfg as any).chatgptProfile)!;
  assert.equal(slot.st.restKind, "rate_limit");
  const { responsesError } = await import("../src/providers/responses.ts");
  assert.equal(classify(responsesError({ code: "subscription_sharing_user_not_eligible" })).kind, "auth");
  assert.equal(classify(responsesError({ code: "subscription_sharing_unsupported_capability", param: "tools" })).kind, "bad_request");
  assert.equal(maskEmail("ab@example.test"), "a***@example.test");
});

test("ChatGPT API: login/status/profiles over HTTP carry no tokens", async (t) => {
  const fake = await fakeOpenAI(t);
  const crane = new Crane({ ...tempHome([role]), chatgpt: { issuer: fake.issuer, apiBase: fake.apiBase, port: 0 } });
  const { server, port, devices } = await startServer(crane, { port: 0 });
  const { token } = devices.create("cg");
  t.after(async () => { await crane.close(); server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); });
  const h = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const start = await (await fetch(`http://127.0.0.1:${port}/api/chatgpt/login`, { method: "POST", headers: h, body: "{}" })).json();
  assert.match(start.url, /dynamic_agent_client/);
  await fake.browser(start.url);
  let st: any;
  for (let i = 0; i < 250; i++) { st = await (await fetch(`http://127.0.0.1:${port}/api/chatgpt/login/${start.attempt}`, { headers: h })).json(); if (st.status !== "pending") break; await new Promise((r) => setTimeout(r, 20)); }
  assert.equal(st.status, "done");
  const list = await (await fetch(`http://127.0.0.1:${port}/api/chatgpt/profiles`, { headers: h })).text();
  assert.ok(!/access-token|refresh-token|someone@example\.test|oaiapp_/.test(list));
  assert.match(list, /chatgpt\.com\/settings\/usage/);
  const pool = await (await fetch(`http://127.0.0.1:${port}/api/pool`, { headers: h })).text();
  assert.ok(!/access-token|refresh-token|someone@example\.test/.test(pool));
});
