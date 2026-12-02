// R8-10：/api/* 对外 HTTP 契约（拆分 server.ts 前的安全网，见 ADR-0008）。
// 只断言「状态码 + 响应形状的关键字段 + 错误形状」；字段只许增加（硬规则：数据格式只增可选字段），
// 所以这里检查的是必需字段的子集，不是完整等值。合成数据、临时 CRANE_HOME，不触网（账号指向 127.0.0.1:9）。
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

process.env.R8_CONTRACT_KEY = "sk-contract-test-0000";
const role = {
  id: "r", name: "R", persona: "p", runtime: "agent",
  accounts: [{ id: "a", provider: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKeyEnv: "R8_CONTRACT_KEY" }],
};

let crane: Crane;
let server: Awaited<ReturnType<typeof startServer>>["server"];
let base = "";
let auth: Record<string, string> = {};

before(async () => {
  const { home, rolesDir } = tempHome([role]);
  crane = new Crane({ home, rolesDir });
  const started = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  server = started.server;
  base = `http://127.0.0.1:${started.port}`;
  auth = { authorization: `Bearer ${started.devices.create("contract").token}` };
});

after(async () => {
  await crane.gateway.stop().catch(() => {});
  server.closeAllConnections?.();
  server.close();
});

const get = (path: string, headers: Record<string, string> = auth) => fetch(`${base}${path}`, { headers });

/** Every /api answer is JSON, never cached, nosniff. */
function assertApiHeaders(res: Response) {
  assert.match(res.headers.get("content-type") ?? "", /^application\/json; charset=utf-8$/);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
}

function assertKeys(body: unknown, keys: string[], where: string) {
  assert.ok(body && typeof body === "object" && !Array.isArray(body), `${where}: expected a JSON object`);
  for (const k of keys) assert.ok(k in (body as object), `${where}: missing key "${k}"`);
}

/** The /api error shape: { error: string } plus optional fields (code, current). */
function assertApiError(body: any, where: string) {
  assertKeys(body, ["error"], where);
  assert.equal(typeof body.error, "string", `${where}: error must be a string`);
  assert.ok(body.error.length > 0, `${where}: error must not be empty`);
}

// [path, kind, required keys of the object (or of the first array item when present)]
const OBJECT_ROUTES: [string, string[]][] = [
  ["/api/ping", ["ok"]],
  ["/api/health", ["ok", "recovered"]],
  ["/api/status", ["runningRoles", "pendingApprovals"]],
  ["/api/agents", ["agents"]],
  ["/api/settings", ["revision", "updated", "values"]],
  ["/api/pool", ["providers", "presets", "lockedCredentialStores"]],
  ["/api/projects", ["projects"]],
  ["/api/bots", ["bots", "presets", "network"]],
  ["/api/bot-accounts", ["accounts", "summary", "platforms"]],
  ["/api/provider-instances", ["instances", "subagentRouting"]],
  ["/api/role-cards", ["cards"]],
  ["/api/usage", ["totals", "rows", "byDay", "byProvider"]],
  ["/api/audit", ["entries"]],
  ["/api/terminals", ["terminals"]],
  ["/api/security", ["supported", "ok", "files"]],
  ["/api/subagent-routing", ["mode", "excludeParentAccount"]],
  ["/api/release", ["version", "date", "highlights"]],
  ["/api/connection", ["serverName", "host", "port", "lan", "tls", "addresses"]],
  ["/api/host", ["name", "platform", "arch", "node"]],
  ["/api/ports", ["ports"]],
  ["/api/worktrees", ["bindings"]],
  ["/api/proxy-bridge", ["bridges"]],
  ["/api/quotas/unified", ["version", "at", "bars", "summary"]],
  ["/api/plugins/installed", ["plugins"]],
  ["/api/scheduler/tasks", ["tasks"]],
  ["/api/gateway/status", ["enabled", "running", "port", "baseUrl", "maskingEnabled", "tokenHint"]],
  ["/api/execution-options/r", ["accounts"]],
  ["/api/vault/mounts", ["mounts"]],
  ["/api/roles/r", ["id", "name", "persona", "runtime", "tools", "permissions", "accounts", "credentials", "models"]],
  ["/api/roles/r/card", ["spec", "spec_version", "data"]],
];

for (const [path, keys] of OBJECT_ROUTES) {
  test(`contract GET ${path} → 200 object with ${keys.join(", ")}`, async () => {
    const res = await get(path);
    assert.equal(res.status, 200, `${path} status`);
    assertApiHeaders(res);
    assertKeys(await res.json(), keys, path);
  });
}

const ARRAY_ROUTES: [string, string[]][] = [
  ["/api/roles", ["id", "name", "runtime", "accounts"]],
  ["/api/presets", ["id", "label", "provider", "baseUrl"]],
  ["/api/rooms", []],
  ["/api/automations", []],
  ["/api/devices", ["id", "name", "created", "lastSeen", "current"]],
  ["/api/approvals", []],
  ["/api/channels", []],
  ["/api/threads", []],
  ["/api/search?q=x", []],
  ["/api/roles/r/sessions", []],
];

for (const [path, keys] of ARRAY_ROUTES) {
  test(`contract GET ${path} → 200 array${keys.length ? ` of {${keys.join(", ")}}` : ""}`, async () => {
    const res = await get(path);
    assert.equal(res.status, 200, `${path} status`);
    assertApiHeaders(res);
    const body = await res.json();
    assert.ok(Array.isArray(body), `${path}: expected a JSON array`);
    if (keys.length) {
      assert.ok(body.length > 0, `${path}: synthetic home should yield at least one item`);
      assertKeys(body[0], keys, `${path}[0]`);
    }
  });
}

test("contract GET /api/roles lists the synthetic role with its id", async () => {
  const body = await (await get("/api/roles")).json();
  assert.deepEqual(body.map((r: any) => r.id), ["r"]);
});

test("contract GET /api/devices marks the calling device as current", async () => {
  const body = await (await get("/api/devices")).json();
  assert.equal(body.filter((d: any) => d.current).length, 1);
  assert.equal(body.find((d: any) => d.current).name, "contract");
});

// ---- error shapes ----

test("contract 401: missing device token → { error } with WWW-Authenticate Bearer", async () => {
  const res = await get("/api/roles", {});
  assert.equal(res.status, 401);
  assertApiHeaders(res);
  assert.equal(res.headers.get("www-authenticate"), 'Bearer realm="Crane Core"');
  assertApiError(await res.json(), "401");
});

test("contract 401: a wrong device token is refused the same way", async () => {
  const res = await get("/api/roles", { authorization: "Bearer crd_not-a-token" });
  assert.equal(res.status, 401);
  assertApiError(await res.json(), "401 bad token");
});

test("contract 403: a cross-origin request is refused before auth", async () => {
  const res = await get("/api/roles", { ...auth, origin: "http://evil.example" });
  assert.equal(res.status, 403);
  assertApiHeaders(res);
  assertApiError(await res.json(), "403");
});

test("contract 403: Sec-Fetch-Site cross-site is refused", async () => {
  const res = await get("/api/roles", { ...auth, "sec-fetch-site": "cross-site" });
  assert.equal(res.status, 403);
  assertApiError(await res.json(), "403 fetch-site");
});

test("contract 404: an unknown /api route → { error }", async () => {
  const res = await get("/api/no-such-route");
  assert.equal(res.status, 404);
  assertApiHeaders(res);
  assertApiError(await res.json(), "404 route");
});

test("contract 404: an unknown role → { error: \"role not found\" }", async () => {
  const res = await get("/api/roles/no-such-role");
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: "role not found" });
});

test("contract 400: invalid ?since= on /api/usage → { error }", async () => {
  const res = await get("/api/usage?since=bogus");
  assert.equal(res.status, 400);
  assertApiError(await res.json(), "400 since");
});

test("contract 400: gateway snippet for an unknown agent → { error }", async () => {
  const res = await get("/api/gateway/snippet?agent=bad");
  assert.equal(res.status, 400);
  assertApiError(await res.json(), "400 snippet");
});

test("contract 400: malformed JSON body → { error: \"invalid JSON body\" }", async () => {
  const res = await fetch(`${base}/api/settings`, { method: "PATCH", headers: { ...auth, "content-type": "application/json" }, body: "{" });
  assert.equal(res.status, 400);
  assertApiHeaders(res);
  assert.deepEqual(await res.json(), { error: "invalid JSON body" });
});

test("contract settings: PATCH with the current revision → 200 snapshot; stale revision → 409 { error, current }", async () => {
  const current = await (await get("/api/settings")).json();
  const ok = await fetch(`${base}/api/settings`, { method: "PATCH", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ revision: current.revision, values: { fontSize: current.values.fontSize === 15 ? 16 : 15 } }) });
  assert.equal(ok.status, 200);
  const saved = await ok.json();
  assertKeys(saved, ["revision", "updated", "values"], "PATCH settings");
  assert.notEqual(saved.revision, current.revision, "a save moves the revision on");
  const stale = await fetch(`${base}/api/settings`, { method: "PATCH", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ revision: current.revision, values: current.values }) });
  assert.equal(stale.status, 409);
  const body = await stale.json();
  assertApiError(body, "409 settings");
  assertKeys(body.current, ["revision", "updated", "values"], "409 settings.current");
});

test("contract settings: PATCH with unexpected keys → 400 { error }", async () => {
  const res = await fetch(`${base}/api/settings`, { method: "PATCH", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ nope: 1 }) });
  assert.equal(res.status, 400);
  assertApiError(await res.json(), "400 settings keys");
});

test("contract POST /api/tickets → { ticket, ttlSec: 60 }", async () => {
  const res = await fetch(`${base}/api/tickets`, { method: "POST", headers: auth });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(typeof body.ticket, "string");
  assert.equal(body.ttlSec, 60);
});

test("contract: the unauthenticated surface is only ping / pair / hooks / bootstrap / local-session", async () => {
  assert.equal((await get("/api/ping", {})).status, 200);
  const pair = await fetch(`${base}/api/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "000000" }) });
  assert.equal(pair.status, 401);
  assertApiError(await pair.json(), "pair");
  const boot = await fetch(`${base}/api/desktop/bootstrap`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ secret: "x" }) });
  assert.equal(boot.status, 403);
  assertApiError(await boot.json(), "bootstrap");
  for (const path of ["/api/health", "/api/settings", "/api/pool", "/api/gateway/status"]) {
    assert.equal((await get(path, {})).status, 401, `${path} needs a device token`);
  }
});
