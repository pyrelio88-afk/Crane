// iter-1203 P0-2（用户第 2 条「精确选用某个 API 配置」的路由组部分）：路由组成员可以写成 provider/model#<凭据 id>，
// 钉住某把 Key / 某个账号。钉住的凭据失败时只走**下一个成员**，不溢出到同渠道的其他 Key（Magpie MemberAccount 语义）。
// 角色 routing.groups 与网关 Auto-Pick 组（candidates[].credentialId）都支持。合成 Key、本机假上游。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tempHome } from "./helpers.ts";
import { AccountPool, PoolError } from "../src/accounts.ts";
import { validateRouting } from "../src/routing.ts";
import { formatMember, parseMember } from "../src/vault-pins.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";

type H = (req: IncomingMessage, res: ServerResponse) => void;
async function up(t: TestContext, h: H) {
  const hits: string[] = [];
  const s = createServer((req, res) => { hits.push(String(req.headers.authorization ?? "")); req.resume(); req.on("end", () => h(req, res)); });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  t.after(() => { s.closeAllConnections?.(); s.close(); });
  return { url: `http://127.0.0.1:${(s.address() as any).port}/v1`, hits };
}
const reply = (code: number, text: string): H => (_q, res) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(code === 200 ? { choices: [{ message: { content: text } }] } : { error: { message: text } }));
};
const req = { system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [] };

test("member syntax: provider/model#cred parses, formats and validates", () => {
  assert.deepEqual(parseMember("relay/gpt-4o#k1a2b3c4"), { providerId: "relay", model: "gpt-4o", credentialId: "k1a2b3c4" });
  assert.deepEqual(parseMember("relay/org/model-x"), { providerId: "relay", model: "org/model-x" });
  assert.equal(formatMember({ providerId: "relay", model: "m", credentialId: "a1" }), "relay/m#a1");
  assert.deepEqual(validateRouting({ groups: { g: { members: ["relay/m#k1", "relay/m#k2", "other/m"] } } }), []);
  assert.match(validateRouting({ groups: { g: { members: ["relay/m#"] } } }).join(), /credential/);
  assert.match(validateRouting({ groups: { g: { members: ["relay/m#bad/id"] } } }).join(), /credential/);
  assert.match(validateRouting({ groups: { g: { members: ["relay/#k1"] } } }).join(), /provider\/model/);
  // A rule can name a pinned member.
  assert.deepEqual(validateRouting({ groups: { g: { members: ["relay/m#k1", "other/m"], rules: [{ use: "relay/m#k1", images: true }] } } }), []);
});

test("a pinned member only asks its credential; when it fails the next MEMBER answers, never the channel's other key", async (t) => {
  const k1 = await up(t, reply(429, "rate limited")), k2 = await up(t, reply(200, "K2")), q = await up(t, reply(200, "Q"));
  const slot = (id: string, prov: string, url: string, key: string) => ({ id, provider: "openai", baseUrl: url, model: "m", apiKey: `sk-${id}-xxxxxxxx`, poolProvider: prov, poolKey: key });
  const slots = [slot("r.relay.k1", "relay", k1.url, "k1"), slot("r.relay.k2", "relay", k2.url, "k2"), slot("r.other.q", "other", q.url, "kq")];
  const pinned = new AccountPool(slots as any, { routing: { groups: { g: { members: ["relay/m#k1", "other/m"] } } } });
  let trace: any;
  const r = await pinned.complete(req, { model: "group/g", onTrace: (x) => { trace = x; } });
  assert.equal(r.text, "Q");
  assert.equal(k1.hits.length, 1);
  assert.equal(k2.hits.length, 0, "the other key of the same channel is never used by a pinned member");
  assert.ok(trace.candidates.some((c: any) => c.via === "relay/m#k1" && c.state === "failed"));

  // Without the pin the channel's keys are one member: k1 fails over to k2 first (old behaviour unchanged).
  const open = new AccountPool(slots.map((s) => ({ ...s, apiKey: `${s.apiKey}-open` })) as any, { routing: { groups: { g: { members: ["relay/m", "other/m"] } } } });
  const r2 = await open.complete(req, { model: "group/g" });
  assert.equal(r2.text, "K2");
});

test("a member pinned to a credential the role does not hold is skipped (credential_not_bound), the next member serves", async (t) => {
  const q = await up(t, reply(200, "Q"));
  const pool = new AccountPool([
    { id: "r.relay.k1", provider: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKey: "sk-x-unused-1111", poolProvider: "relay", poolKey: "k1" },
    { id: "r.other.q", provider: "openai", baseUrl: q.url, model: "m", apiKey: "sk-q-2222-aaaa", poolProvider: "other", poolKey: "kq" },
  ] as any, { routing: { groups: { g: { members: ["relay/m#kgone", "other/m"] } } } });
  let trace: any;
  assert.equal((await pool.complete(req, { model: "group/g", onTrace: (x) => { trace = x; } })).text, "Q");
  assert.ok(trace.candidates.some((c: any) => c.code === "credential_not_bound" && c.via === "relay/m#kgone"));
  const only = new AccountPool(pool.slots.map((s) => s.cfg) as any, { routing: { groups: { g: { members: ["relay/m#kgone"] } } } });
  await assert.rejects(only.complete(req, { model: "group/g" }), (e: any) => e instanceof PoolError && e.status === 503);
  assert.equal(only.servingSlots("group/g").length, 0, "context sizing sees nothing for an unbound pin");
});

test("gateway Auto-Pick: candidates[].credentialId pins one key of the channel", async (t) => {
  const relay = await up(t, (q, res) => (String(q.headers.authorization).includes("aaaa") ? reply(429, "busy") : reply(200, "OTHER-KEY"))(q, res));
  const b = await up(t, reply(200, "B"));
  const dirs = tempHome([]);
  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  const pa = crane.changePool((v: any) => v.add({ id: "pa", name: "PA", protocol: "openai", baseUrl: relay.url, key: "sk-iter1203-gw-aaaa", defaultModel: "m", models: ["m"] }));
  crane.changePool((v: any) => v.addKey("pa", "sk-iter1203-gw-bbbb", "second"));
  crane.changePool((v: any) => v.add({ id: "pb", name: "PB", protocol: "openai", baseUrl: b.url, key: "sk-iter1203-gw-cccc", defaultModel: "m", models: ["m"] }));
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  t.after(async () => { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); crane.close(); });
  const h = { authorization: `Bearer ${devices.create("iter1203m").token}`, "content-type": "application/json" };
  const bad = await fetch(`http://127.0.0.1:${port}/api/gateway/config`, { method: "PATCH", headers: h, body: JSON.stringify({ autoPickGroups: [{ id: "pin", strategy: "order", candidates: [{ providerId: "pa", model: "m", credentialId: "bad id" }] }] }) });
  assert.equal(bad.status, 400, "a malformed credential id is refused");
  const okCfg = await fetch(`http://127.0.0.1:${port}/api/gateway/config`, { method: "PATCH", headers: h, body: JSON.stringify({ autoPickGroups: [{ id: "pin", strategy: "order", candidates: [
    { providerId: "pa", model: "m", credentialId: pa.keys[0].id }, { providerId: "pb", model: "m" },
  ] }] }) });
  assert.equal(okCfg.status, 200);
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", headers: h, body: JSON.stringify({ model: "auto:pin", messages: [{ role: "user", content: "hi" }] }) });
  const body = await res.json() as any;
  assert.equal(body.choices[0].message.content, "B", "the pinned key failed: the next candidate answered");
  assert.equal(relay.hits.length, 1);
  assert.ok(relay.hits.every((x) => x.includes("aaaa")), "the channel's second key was never asked");
});
