import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./helpers.ts";
import { AccountPool, PoolError, REST, classify } from "../src/accounts.ts";
import { HttpError } from "../src/types.ts";
import { postStream, parseRetryAfter, streamError } from "../src/providers/sse.ts";
import { responsesError } from "../src/providers/responses.ts";
import { extractRetryAfterMs, parseRetryAfterValue, upstreamBodyError, classifyUpstreamStatus } from "../src/vendor-error.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";

process.env.M2_ERR_KEY_A = "sk-m2-err-key-aaaa";
process.env.M2_ERR_KEY_B = "sk-m2-err-key-bbbb";

const MAX_RETRY_MS = 7 * 86_400_000;
const req = { system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [] };
const acct = (id: string, url: string, extra: any = {}) => ({
  id, provider: "openai" as const, baseUrl: url, model: "m", apiKeyEnv: id === "A" ? "M2_ERR_KEY_A" : "M2_ERR_KEY_B", ...extra,
});

async function mockHttp(
  t: TestContext,
  handler: (req: IncomingMessage, res: ServerResponse, hit: number) => void,
) {
  let hits = 0;
  const s = createServer((q, res) => {
    hits++;
    q.resume();
    q.on("end", () => handler(q, res, hits));
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  t.after(() => { s.closeAllConnections?.(); s.close(); });
  return { url: `http://127.0.0.1:${(s.address() as any).port}/v1`, hits: () => hits };
}

const okJson = (_q: IncomingMessage, res: ServerResponse) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ model: "m", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "from B" } }] }));
};

test("M2-ERR-01: 403 unsupported_country_region_territory classifies as region_blocked, rotates without disabling key, preserves 403 if all fail", async (t) => {
  const body = JSON.stringify({ error: { code: "unsupported_country_region_territory", message: "Country, region, or territory not supported" } });
  const c = classify(new HttpError(403, body));
  assert.equal(c.kind, "region_blocked");

  const a = await mockHttp(t, (_q, res) => { res.writeHead(403, { "content-type": "application/json" }); res.end(body); });
  const b = await mockHttp(t, okJson);
  const pool = new AccountPool([acct("A", a.url, { priority: 0 }), acct("B", b.url, { priority: 1 })]);
  const reply = await pool.complete(req);
  assert.equal(reply.text, "from B");
  const stA = pool.status()[0];
  assert.equal(stA.disabled, undefined, "region_blocked must never disable the key");
  assert.equal(stA.fails, 0);
  assert.equal(stA.cooldownMs, 0);
  assert.equal(stA.ready, true);

  const poolAllFail = new AccountPool([acct("A", a.url, { priority: 0 })]);
  await assert.rejects(poolAllFail.complete(req), (e: any) => e instanceof PoolError && e.status === 403);
  assert.equal(poolAllFail.status()[0].disabled, undefined);
});

test("M2-ERR-01: provider-scoped selection rotates on region_blocked (400/403/451) and GatewayServer rotates without disabling key", async (t) => {
  const geo400 = JSON.stringify({ error: { status: "FAILED_PRECONDITION", message: "User location is not supported for the API use." } });
  const a = await mockHttp(t, (_q, res) => { res.writeHead(400, { "content-type": "application/json" }); res.end(geo400); });
  const b = await mockHttp(t, okJson);

  const pool = new AccountPool([
    acct("A", a.url, { priority: 0, poolProvider: "gemini-gw", poolAccount: "accA" }),
    acct("B", b.url, { priority: 1, poolProvider: "gemini-gw", poolAccount: "accB" }),
  ]);
  const reply = await pool.complete(req, { execution: { kind: "pool", providerId: "gemini-gw", model: "m" } });
  assert.equal(reply.text, "from B");
  assert.equal(pool.status()[0].disabled, undefined);

  const home = mkdtempSync(join(tmpdir(), "crane-m2-geo-"));
  const userHome = mkdtempSync(join(tmpdir(), "crane-m2-geou-"));
  t.after(() => { rmSync(home, { recursive: true, force: true }); rmSync(userHome, { recursive: true, force: true }); });
  const crane = new Crane({ home, userHome });
  const geo403 = JSON.stringify({ error: { code: "unsupported_country_region_territory", message: "Country, region, or territory not supported" } });
  const ga = await mockHttp(t, (_q, res) => { res.writeHead(403, { "content-type": "application/json" }); res.end(geo403); });
  crane.changePool((v: any) => {
    v.add({ name: "PA", protocol: "openai", baseUrl: ga.url, key: "sk-m2-gw-a-111111111111", defaultModel: "m", models: ["m"] });
    v.add({ name: "PB", protocol: "openai", baseUrl: b.url, key: "sk-m2-gw-b-222222222222", defaultModel: "m", models: ["m"] });
  });
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  t.after(async () => { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); await crane.close().catch(() => {}); });
  const { token } = devices.create("m2");
  const h = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const st: any = await (await fetch(`http://127.0.0.1:${port}/api/gateway/config`, { method: "PATCH", headers: h, body: JSON.stringify({ enabled: true, port: 0 }) })).json();
  const { token: gw } = await (await fetch(`http://127.0.0.1:${port}/api/gateway/rotate-token`, { method: "POST", headers: h })).json() as any;
  const res = await fetch(`${st.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${gw}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(res.status, 200);
  const body: any = await res.json();
  assert.equal(body.choices[0].message.content, "from B");
});

test("M2-ERR-02: 400/451 location unsupported -> region_blocked vs 401 -> auth; 403 'model not available in your country' -> region_blocked; plain 403 -> auth", () => {
  assert.equal(classify(new HttpError(400, "FAILED_PRECONDITION: User location is not supported for the API use.")).kind, "region_blocked");
  assert.equal(classify(new HttpError(451, "Unavailable For Legal Reasons")).kind, "region_blocked");
  assert.equal(classify(new HttpError(401, "User location is not supported for the API use.")).kind, "auth");
  assert.equal(classify(new HttpError(403, "This model is not available in your country")).kind, "region_blocked");
  assert.equal(classify(new HttpError(403, "Forbidden")).kind, "auth");
  assert.equal(classify(responsesError({ code: "subscription_sharing_user_not_eligible" })).kind, "auth");
});

test("M2-ERR-03: 429 Gemini PerMinute containing 'quota' & 'billing details' classifies as rate_limit with ~34s cooldown, NOT 30m no_credit", async (t) => {
  const msg = "You exceeded your current quota, please check your plan and billing details. Quota exceeded for quota metric 'GenerateContentPaidTierInputTokensPerModelPerMinute'. Please retry in 33.517s.";
  const c = classify(new HttpError(429, msg));
  assert.equal(c.kind, "rate_limit");
  assert.equal(c.retryAfterMs, 33517);

  const a = await mockHttp(t, (_q, res) => { res.writeHead(429, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message: msg } })); });
  const b = await mockHttp(t, okJson);
  const pool = new AccountPool([acct("A", a.url, { priority: 0 }), acct("B", b.url, { priority: 1 })]);
  assert.equal((await pool.complete(req)).text, "from B");
  const stA = pool.status()[0];
  assert.equal(stA.restKind, "rate_limit");
  assert.ok(stA.cooldownMs >= 31_000 && stA.cooldownMs <= 35_000, `expected ~33.5s cooldown, got ${stA.cooldownMs}`);
});

test("M2-ERR-04: 429 strips docs URLs before matching 'quota' and treats DashScope AllocationQuota as rate_limit", () => {
  const urlMsg = "Rate limit exceeded. See https://example.com/docs/quota and https://help.example.com/billing for limits.";
  assert.equal(classify(new HttpError(429, urlMsg)).kind, "rate_limit");

  const dashMsg = JSON.stringify({ code: "Throttling.AllocationQuota", message: "Allocated quota exceeded, please try again later." });
  assert.equal(classify(new HttpError(429, dashMsg)).kind, "rate_limit");
});

test("M2-ERR-05: 429 OpenAI insufficient_quota and 402 '余额不足' -> no_credit; 503 credit service unavailable -> server", () => {
  assert.equal(classify(new HttpError(429, "You exceeded your current quota, please check your plan and billing details.")).kind, "no_credit");
  assert.equal(classify(new HttpError(402, "余额不足")).kind, "no_credit");
  const ube = upstreamBodyError("openai", "openai", { error: { type: "insufficient_quota", message: "You exceeded your current quota" } });
  assert.ok(ube);
  assert.equal(classify(ube).kind, "no_credit");
  assert.equal(classify(new HttpError(503, "credit balance service is unavailable")).kind, "server");
});

test("M2-ERR-06: 400 context_length_exceeded classifies as bad_request without failover or cooldown", async (t) => {
  const body = JSON.stringify({ error: { message: "context_length_exceeded: maximum is 128000" } });
  assert.equal(classify(new HttpError(400, body)).kind, "bad_request");

  const a = await mockHttp(t, (_q, res) => { res.writeHead(400, { "content-type": "application/json" }); res.end(body); });
  const b = await mockHttp(t, okJson);
  const pool = new AccountPool([acct("A", a.url, { priority: 0 }), acct("B", b.url, { priority: 1 })]);
  await assert.rejects(pool.complete(req), (e: any) => e instanceof PoolError && e.kind === "bad_request" && e.status === 400);
  assert.equal(b.hits(), 0);
  assert.equal(pool.status()[0].ready, true);
  assert.equal(pool.status()[0].fails, 0);
});

test("M2-RETRY-01: parses retry-after-ms, Retry-After seconds/HTTP-date, reset headers on 429, and guards overflow/blank/past", async (t) => {
  assert.equal(parseRetryAfter("   "), undefined);
  assert.equal(parseRetryAfter("0"), undefined);
  assert.equal(parseRetryAfterValue(new Date(Date.now() - 10_000).toUTCString()), undefined);
  assert.equal(parseRetryAfter("999999999"), MAX_RETRY_MS);

  const date45 = new Date(Date.now() + 45_000).toUTCString();
  assert.equal(extractRetryAfterMs({ headers: { "retry-after-ms": "2500", "retry-after": "12" }, status: 429 }), 2500);
  assert.equal(extractRetryAfterMs({ headers: { "retry-after": "12" }, status: 429 }), 12000);
  const dMs = extractRetryAfterMs({ headers: { "retry-after": date45 }, status: 429 })!;
  assert.ok(dMs >= 42_000 && dMs <= 46_000, `expected ~45000ms, got ${dMs}`);
  assert.equal(extractRetryAfterMs({ headers: { "x-ratelimit-reset-requests": "1m30s" }, status: 429 }), 90_000);
  assert.equal(extractRetryAfterMs({ headers: { "x-ratelimit-reset-requests": "1m30s" }, status: 500 }), undefined);

  const s = await mockHttp(t, (_q, res) => {
    res.writeHead(429, { "retry-after-ms": "2500", "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "slow down" } }));
  });
  await assert.rejects(
    postStream(`${s.url}/chat/completions`, { headers: {}, body: {}, label: "openai" }),
    (e: any) => e instanceof HttpError && e.status === 429 && e.retryAfterMs === 2500,
  );
});

test("M2-RETRY-02: parses Gemini >500-char RetryInfo.retryDelay, EN/ZH body phrases, clamped future UTC+8, and rejects calendar rollover", async (t) => {
  const pad = "x".repeat(600);
  const geminiPayload = JSON.stringify({
    error: {
      code: 429,
      message: `Quota exceeded ${pad}`,
      details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "33.517s" }],
    },
  });
  const s = await mockHttp(t, (_q, res) => { res.writeHead(429, { "content-type": "application/json" }); res.end(geminiPayload); });
  await assert.rejects(
    postStream(`${s.url}/chat/completions`, { headers: {}, body: {}, label: "openai" }),
    (e: any) => e instanceof HttpError && e.status === 429 && e.retryAfterMs === 33517,
  );

  assert.equal(extractRetryAfterMs({ text: "Please retry after 12s", status: 429 }), 12_000);
  assert.equal(extractRetryAfterMs({ text: "Try again in 2 minutes", status: 429 }), 120_000);
  assert.equal(extractRetryAfterMs({ text: "Try again in 23h 59m", status: 429 }), (23 * 60 + 59) * 60_000);
  assert.equal(extractRetryAfterMs({ text: "30秒后重试", status: 429 }), 30_000);
  assert.equal(extractRetryAfterMs({ text: "1分钟后重试", status: 429 }), 60_000);
  assert.equal(extractRetryAfterMs({ text: "将在 2099-01-01 00:00:00 UTC+8 重置", status: 429 }), MAX_RETRY_MS);
  assert.equal(extractRetryAfterMs({ text: "将在 2026-13-45 24:61:00 UTC+8 重置", status: 429 }), undefined);

  const se = streamError("openai", { type: "rate_limit_error", message: "Please retry after 12s" });
  assert.equal(se.status, 429);
  assert.equal(se.retryAfterMs, 12_000);

  const ube = upstreamBodyError("openai", "openai", { error: { type: "rate_limit_error", message: "30秒后重试" } });
  assert.ok(ube);
  assert.equal(ube.retryAfterMs, 30_000);
});

test("M2-ERR-REG-01..06: compact JSON doc URLs, 429 token limit, permission_error 403, Rate limit + quota, FreeTierOnly, and error.code HTTP-200 bodies", () => {
  // P1, P2, P3: compact JSON doc URLs must not swallow subsequent fields
  const p1 = 'openai 403: {"docs":"https://example.com/docs","error":{"code":"unsupported_country_region_territory","message":"Country not supported"}}';
  assert.equal(classifyUpstreamStatus(403, p1), "region_blocked");
  const p2 = 'openai 429: {"docs":"https://example.com/docs","error":{"type":"insufficient_quota"}}';
  assert.equal(classifyUpstreamStatus(429, p2), "no_credit");
  const p3 = 'openai 429: {"docs":"https://example.com/docs","msg":"30秒后重试"}';
  assert.equal(extractRetryAfterMs({ text: p3, status: 429 }), 30_000);

  // P4: 429 token limit is rate_limit (failover-safe), while 400 token limit / context_length stays bad_request
  assert.equal(classifyUpstreamStatus(429, "Per-minute token limit reached"), "rate_limit");
  assert.equal(classifyUpstreamStatus(429, "TPM token limit exceeded"), "rate_limit");
  assert.equal(classifyUpstreamStatus(400, "token limit exceeded"), "bad_request");
  assert.equal(classifyUpstreamStatus(429, "context_length_exceeded"), "bad_request");

  // P5: permission_error maps to 403 (region_blocked when geo wording present, auth otherwise); authentication_error stays 401 auth
  const sePermGeo = streamError("anthropic", { type: "permission_error", message: "Country, region, or territory not supported" });
  assert.equal(sePermGeo.status, 403);
  assert.equal(classify(sePermGeo).kind, "region_blocked");
  const sePermAuth = streamError("anthropic", { type: "permission_error", message: "Your API key does not have permission" });
  assert.equal(sePermAuth.status, 403);
  assert.equal(classify(sePermAuth).kind, "auth");
  const ubePermGeo = upstreamBodyError("anthropic", "anthropic", { type: "error", error: { type: "permission_error", message: "Country, region, or territory not supported" } });
  assert.ok(ubePermGeo && ubePermGeo.status === 403);
  assert.equal(classify(ubePermGeo).kind, "region_blocked");
  const seAuthGeo = streamError("anthropic", { type: "authentication_error", message: "Country, region, or territory not supported" });
  assert.equal(seAuthGeo.status, 401);
  assert.equal(classify(seAuthGeo).kind, "auth");

  // Bug 1: 429 mentioning both quota/billing AND Rate limit -> rate_limit; without Rate limit -> no_credit
  assert.equal(classifyUpstreamStatus(429, "You exceeded your current quota, please check your plan and billing details. Rate limit exceeded."), "rate_limit");
  assert.equal(classifyUpstreamStatus(429, "You exceeded your current quota, please check your plan and billing details."), "no_credit");

  // Bug 2: DashScope AllocationQuota.FreeTierOnly -> no_credit (even without standalone "free" word)
  assert.equal(classifyUpstreamStatus(429, JSON.stringify({ code: "AllocationQuota.FreeTierOnly", message: "Quota exceeded." })), "no_credit");
  assert.equal(classifyUpstreamStatus(429, JSON.stringify({ code: "AllocationQuota.FreeTierOnly", message: "Free tier exhausted." })), "no_credit");
  assert.equal(classifyUpstreamStatus(429, JSON.stringify({ code: "Throttling.AllocationQuota", message: "Allocated quota exceeded." })), "rate_limit");

  // Bug 3: upstreamBodyError inspects error.code when error.type is absent
  const geo200 = upstreamBodyError("openai", "openai", { error: { code: "unsupported_country_region_territory", message: "Country, region, or territory not supported" } })!;
  assert.equal(geo200.status, 403);
  assert.equal(classify(geo200).kind, "region_blocked");
  const quota200 = upstreamBodyError("openai", "openai", { error: { code: "insufficient_quota", message: "You exceeded your current quota" } })!;
  assert.equal(quota200.status, 429);
  assert.equal(classify(quota200).kind, "no_credit");
  const dash200 = upstreamBodyError("openai", "openai", { error: { code: "Throttling.AllocationQuota", message: "Allocated quota exceeded" } })!;
  assert.equal(dash200.status, 429);
  assert.equal(classify(dash200).kind, "rate_limit");
  const free200 = upstreamBodyError("openai", "openai", { error: { code: "AllocationQuota.FreeTierOnly", message: "Quota exceeded." } })!;
  assert.equal(classify(free200).kind, "no_credit");
  const rate200 = upstreamBodyError("openai", "openai", { error: { code: "rate_limit_exceeded", message: "Too fast, please retry in 10s" } })!;
  assert.equal(rate200.status, 429);
  assert.equal(rate200.retryAfterMs, 10_000);
  assert.equal(classify(rate200).kind, "rate_limit");
  const bal200 = upstreamBodyError("openai", "openai", { error: { code: "insufficient_balance", message: "余额不足" } })!;
  assert.equal(bal200.status, 402);
  assert.equal(classify(bal200).kind, "no_credit");
});

test("M2-RETRY-REG-07: parses Gemini JSON array error bodies (including prefixed) and UTC-0:30 negative offset", () => {
  const arr = [{ error: { code: 429, message: `Quota ${"x".repeat(600)}`, details: [{ retryDelay: "42s" }] } }];
  assert.equal(extractRetryAfterMs({ text: JSON.stringify(arr), status: 429 }), 42_000);
  assert.equal(extractRetryAfterMs({ text: `gemini 429: ${JSON.stringify(arr)}`, status: 429 }), 42_000);
  assert.equal(extractRetryAfterMs({ body: arr, status: 429 }), 42_000);

  const now = Date.UTC(2026, 11, 2, 12, 0, 0);
  assert.equal(extractRetryAfterMs({ text: "resets at 2026-12-02 12:00:00 UTC-0:30", status: 429, now }), 1_800_000);
  assert.equal(extractRetryAfterMs({ text: "resets at 2026-12-02 12:00:00 UTC+0:30", status: 429, now }), undefined);
});

test("M2-ERR-REG-08: case-insensitive streamError, brace-prefixed/trailing/nested-array retry wait, and standalone FreeTierOnly", () => {
  // Bug A: streamError handles uppercase/PascalCase error codes and types consistently with upstreamBodyError
  assert.equal(classify(streamError("openai", { code: "INSUFFICIENT_QUOTA", message: "Quota exhausted" })).kind, "no_credit");
  assert.equal(classify(streamError("anthropic", { type: "PermissionError", message: "Country, region, or territory not supported" })).kind, "region_blocked");
  assert.equal(classify(streamError("anthropic", { type: "PermissionError", message: "Missing key permission" })).kind, "auth");
  assert.equal(classify(streamError("openai", { type: "RateLimitError", message: "Slow down" })).kind, "rate_limit");
  assert.equal(classify(streamError("openai", { code: "AuthenticationError", message: "Bad token" })).kind, "auth");
  assert.equal(classify(streamError("openai", { code: "FreeTierOnly", message: "Tier exhausted" })).kind, "no_credit");

  // Bug B: extractRetryAfterMs handles brace prefixes, trailing text, and nested arrays
  assert.equal(extractRetryAfterMs({ text: 'upstream {pool-1} 429: {"error":{"details":[{"retryDelay":"15s"}]}}', status: 429 }), 15_000);
  assert.equal(extractRetryAfterMs({ text: 'upstream {pool-1} 429: {"retry_after":15}', status: 429 }), 15_000);
  assert.equal(extractRetryAfterMs({ text: 'openai 429: {"retry_after":15} (please wait)', status: 429 }), 15_000);
  assert.equal(extractRetryAfterMs({ body: [[{ error: { details: [{ retryDelay: "42s" }] } }]], status: 429 }), 42_000);
  assert.equal(extractRetryAfterMs({ text: 'gemini 429: [[{"error":{"details":[{"retryDelay":"42s"}]}}]]', status: 429 }), 42_000);

  // Bug C: standalone FreeTierOnly on 400 and AllocationQuota: FreeTierOnly on 429 classify as no_credit
  assert.equal(classifyUpstreamStatus(400, "FreeTierOnly: free tier exhausted"), "no_credit");
  assert.equal(classifyUpstreamStatus(429, "AllocationQuota: FreeTierOnly"), "no_credit");
});
