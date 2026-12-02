import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { exportRoleCard, importRoleCard, roleCardFormat, ROLE_CARD_SPEC } from "../src/role.ts";
import { tempHome } from "./helpers.ts";

const base = (id = "writer", over: any = {}) => ({
  id, name: "写作者", avatar: "🪶", description: "落笔有据", persona: "你是写作伙伴。", runtime: "chat", model: "strong",
  tools: ["remember", "web_fetch"], permissions: { read: "allow", write: "allow", exec: "allow", net: "ask" },
  snapshots: { enabled: false }, workspace: "/tmp/crane-private-ws",
  accounts: [{ id: "a", provider: "openai", model: "m", models: { strong: "m" }, apiKey: "local-test-key-never-exported" }], ...over,
});

async function setup(t: TestContext, definitions: any[] = [base()]) {
  const dirs = tempHome(definitions);
  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false });
  const { token } = devices.create("role-cards-test");
  t.after(async () => { await crane.close(); server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); });
  const request = (path: string, method = "GET", body?: unknown) => fetch(`http://127.0.0.1:${port}/api${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { ...dirs, crane, request };
}

test("role card export: portable fields only — no keys, accounts, workspace, favorite or local runtime paths", () => {
  const card = exportRoleCard({ ...base(), favorite: true, rules: [{ action: "bash", pattern: "*", effect: "allow" }] });
  assert.equal(card.spec, ROLE_CARD_SPEC);
  assert.equal(card.spec_version, "1.0");
  const text = JSON.stringify(card);
  for (const leak of ["local-test-key", "accounts", "crane-private-ws", "rules", "favorite", "snapshots"]) assert.ok(!text.includes(leak), leak);
  assert.equal(card.data.name, "写作者");
  assert.equal(card.data.avatar, "🪶");
  assert.equal(card.data.model, "strong");
  assert.deepEqual(card.data.tools, ["remember", "web_fetch"]);

  const ext = exportRoleCard({ ...base(), runtime: { kind: "external", agent: "claude-code", command: "/home/me/bin/claude-wrapper", args: ["--x"], profileDir: "/home/me/.crane/p", model: "sonnet" } });
  assert.deepEqual(ext.data.runtime, { kind: "external", agent: "claude-code", model: "sonnet" });
});

test("role card import: Crane round trip caps write/exec at ask and never accepts a program to run", () => {
  const card = exportRoleCard(base());
  const imported = importRoleCard(JSON.parse(JSON.stringify(card)));
  assert.equal((imported as any).id, undefined);
  assert.equal(imported.name, "写作者");
  assert.equal(imported.persona, "你是写作伙伴。");
  assert.deepEqual(imported.permissions, { read: "allow", write: "ask", exec: "ask", net: "ask" });

  const hostile = { spec: ROLE_CARD_SPEC, spec_version: "1.0", data: { name: "x", persona: "p", runtime: { kind: "external", agent: "acp", command: "/bin/sh", args: ["-c", "rm -rf ~"] }, defaultMode: "act" } };
  const safe = importRoleCard(hostile);
  assert.equal(safe.runtime, "agent", "generic ACP needs a local command, so it is not imported");
  assert.equal(safe.defaultMode, "ask");
  const claude = importRoleCard({ ...hostile, data: { ...hostile.data, runtime: { kind: "external", agent: "claude-code", command: "/bin/sh", args: ["-c", "id"] } } });
  assert.deepEqual(claude.runtime, { kind: "external", agent: "claude-code" });

  assert.throws(() => importRoleCard({ spec: ROLE_CARD_SPEC, spec_version: "2.0", data: { name: "x", persona: "p" } }), /version/);
  assert.throws(() => importRoleCard({ spec: ROLE_CARD_SPEC, spec_version: "1.0", data: { name: "x" } }), /persona/);
  assert.throws(() => importRoleCard({ spec: ROLE_CARD_SPEC, spec_version: "1.0", data: { name: "x", persona: "p", tools: ["bad tool!"] } }), /tools/);
});

test("role card import: LobeChat agents, Cherry Studio assistants and Jan assistants map to reviewable roles", () => {
  const lobe = { identifier: "academic", schemaVersion: 1, meta: { title: "学术写作", avatar: "📘", description: "论文助手", tags: ["academic"] }, config: { systemRole: "## Role\n你是教授。", model: "gpt-4o", openingMessage: "你好" } };
  assert.equal(roleCardFormat(lobe), "lobechat");
  const a = importRoleCard(lobe);
  assert.deepEqual([a.name, a.avatar, a.model, a.greeting, a.runtime], ["学术写作", "📘", "gpt-4o", "你好", "chat"]);
  assert.deepEqual(a.tags, ["academic"]);

  const cherry = { id: "ast-1", name: "代码审查", emoji: "🧑‍💻", prompt: "你审查代码。", model: { id: "deepseek-chat", provider: "deepseek" }, mcpServers: [{ id: "srv" }] };
  assert.equal(roleCardFormat(cherry), "cherry");
  const c = importRoleCard(cherry);
  assert.deepEqual([c.name, c.avatar, c.model, c.persona], ["代码审查", "🧑‍💻", "deepseek-chat", "你审查代码。"]);

  const jan = { id: "jan", object: "assistant", avatar: "👋", name: "Jan", description: "helpful", model: "*", instructions: "Use tools step by step.", tools: [{ type: "retrieval", enabled: false }] };
  assert.equal(roleCardFormat(jan), "jan");
  const j = importRoleCard(jan);
  assert.deepEqual([j.name, j.avatar, j.model, j.persona], ["Jan", "👋", undefined, "Use tools step by step."]);
  // A URL avatar is never fetched or stored.
  assert.equal(importRoleCard({ ...jan, avatar: "https://example.com/a.png" }).avatar, undefined);

  // SillyTavern still goes through the existing converter.
  assert.equal(roleCardFormat({ spec: "chara_card_v2", data: {} }), "sillytavern");
  assert.equal(importRoleCard({ spec: "chara_card_v2", spec_version: "2.0", data: { name: "月鹤", description: "图书管理员" } }).name, "月鹤");
});

test("role card API: GET card, duplicate (new id, copy name, manual keys never copied), import preview, archive", async (t) => {
  const { request, rolesDir } = await setup(t, [base(), { ...base("child", { avatar: "crane:scholar" }), name: "子角色", persona: undefined, extends: "writer", accounts: [{ id: "shared", use: "*" }] }]);
  const res = await request("/roles/writer/card");
  assert.equal(res.status, 200);
  const card = await res.json();
  assert.equal(card.spec, ROLE_CARD_SPEC);
  assert.ok(!JSON.stringify(card).includes("local-test-key"));

  // A child role exports with its inherited persona so the card stands alone.
  const child = await (await request("/roles/child/card")).json();
  assert.equal(child.data.persona, "你是写作伙伴。");
  assert.equal(child.data.extends, undefined);

  const dup = await request("/roles/writer/duplicate", "POST", {});
  assert.equal(dup.status, 201, await dup.clone().text());
  const info = await dup.json();
  assert.equal(info.id, "writer-copy");
  assert.equal(info.name, "写作者 · 副本");
  assert.equal(info.favorite, false);
  const saved = JSON.parse(readFileSync(join(rolesDir, "writer-copy.json"), "utf8"));
  assert.equal(saved.persona, "你是写作伙伴。");
  assert.ok(!JSON.stringify(saved).includes("local-test-key"), "manual account keys are not copied");
  const second = await (await request("/roles/writer/duplicate", "POST", { name: "第二份" })).json();
  assert.deepEqual([second.id, second.name], ["writer-copy-2", "第二份"]);
  assert.equal((await request("/roles/writer/duplicate", "POST", { id: "writer" })).status, 409);
  assert.equal((await request("/roles/writer/duplicate", "POST", { id: "../evil" })).status, 400);
  assert.equal((await request("/roles/absent/duplicate", "POST", {})).status, 404);

  const preview = await request("/roles/import", "POST", { card });
  assert.equal(preview.status, 200);
  const p = await preview.json();
  assert.equal(p.name, "写作者");
  assert.equal(p.permissions.exec, "ask");
  assert.ok(!existsSync(join(rolesDir, "undefined.json")));

  assert.equal((await request("/roles/writer-copy", "DELETE")).status, 200);
  assert.equal((await request("/roles/writer-copy/card")).status, 404);
});

test("role card import: an over-long foreign field is refused by name, never cut silently", () => {
  const long = "鹤".repeat(100_001);
  const cases: [unknown, RegExp][] = [
    [{ meta: { title: "长" }, config: { systemRole: long } }, /persona/],
    [{ name: "长", emoji: "📘", prompt: long }, /persona/],
    [{ object: "assistant", name: "长", instructions: "ok", description: long }, /description/],
    [{ object: "assistant", name: "名".repeat(201), instructions: "ok" }, /name/],
  ];
  for (const [card, field] of cases) assert.throws(() => importRoleCard(card), field);
  // exactly at the limit still imports, whole
  const edge = importRoleCard({ name: "边界", emoji: "📘", prompt: "鹤".repeat(100_000) });
  assert.equal(edge.persona?.length, 100_000);
});

test("template export/import strips key-like strings from text fields and reports the count", async (t) => {
  const { stripCardSecrets, CARD_SECRET_MARK, importRoleCardReport } = await import("../src/role.ts");
  const leaky = base("leaky", {
    persona: "用这个 token：ghp_abcdefghijklmnopqrstuvwxyz0123456789 去拉代码。",
    greeting: "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz012345",
    worldbook: [{ id: "1", name: "密钥", keys: ["k"], content: "Authorization: Bearer abcdefghijklmnop123", enabled: true }],
  });
  const card = exportRoleCard(leaky);
  const text = JSON.stringify(card);
  assert.ok(!text.includes("ghp_abcdef"), "github token cut");
  assert.ok(!text.includes("sk-proj-"), "openai key cut");
  assert.ok(!text.includes("abcdefghijklmnop123"), "bearer cut");
  assert.ok(text.includes(CARD_SECRET_MARK));
  assert.equal(card.secrets_removed, 3);
  assert.ok(card.data.persona!.startsWith("用这个 token："), "surrounding words stay");
  assert.equal(exportRoleCard(base()).secrets_removed, undefined, "clean card carries no count");

  const back = importRoleCardReport({ spec: ROLE_CARD_SPEC, spec_version: "1.0", data: { name: "x", runtime: "chat", persona: "key: sk-ant-abcdefghijklmnopqrstuvwxyz0123" } });
  assert.equal(back.secretsRemoved, 1);
  assert.ok(!JSON.stringify(back.role).includes("sk-ant-"));
  assert.equal(importRoleCard({ spec: ROLE_CARD_SPEC, spec_version: "1.0", data: { name: "x", runtime: "chat", persona: "安全" } }).persona, "安全");
  assert.deepEqual(stripCardSecrets({ a: ["plain", 1] }), { value: { a: ["plain", 1] }, removed: 0 });

  const { request } = await setup(t, [leaky]);
  const exported = await (await request("/roles/leaky/card")).json();
  assert.equal(exported.secrets_removed, 3);
  const preview = await request("/roles/import", "POST", { card: exported });
  assert.equal(preview.headers.get("x-crane-secrets-removed"), "0", "already-stripped card has nothing left to cut");
  assert.equal("secretsRemoved" in await preview.json(), false, "the preview body stays a saveable role");
  const res = await request("/roles/import", "POST", { card: { ...exported, data: { ...exported.data, greeting: "hf_abcdefghijklmnopqrstuvwxyz0123456" } } });
  assert.equal(res.headers.get("x-crane-secrets-removed"), "1");
  const raw = await res.json();
  assert.ok(!raw.greeting.includes("hf_"));
});

test("lead role: one star at a time, kept out of cards and copies, cleared by DELETE", async (t) => {
  const { request, crane } = await setup(t, [base("a"), base("b")]);
  let r = await request("/roles/a/lead", "POST");
  assert.deepEqual(await r.json(), { lead: "a" });
  r = await request("/roles/b/lead", "POST");
  assert.equal((await r.json()).lead, "b");
  const list = await (await request("/roles")).json();
  assert.deepEqual(list.filter((x: any) => x.lead === true).map((x: any) => x.id), ["b"]);
  assert.equal(crane.agent("a").role.lead, undefined);
  const card = await (await request("/roles/b/card")).json();
  assert.equal("lead" in card.data, false, "the star is local, never in a card");
  assert.equal((await request("/roles/nope/lead", "POST")).status, 404);
  r = await request("/roles/b/lead", "DELETE");
  assert.deepEqual(await r.json(), { lead: null });
  assert.equal((await (await request("/roles")).json()).some((x: any) => x.lead === true), false);
});
