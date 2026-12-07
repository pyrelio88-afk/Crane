import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { fakeModel, tempHome } from "./helpers.ts";

process.env.R18_KEY = "sk-r18";

test("R18-F1: rename sets a title beside the log and delete moves the log to sessions-trash", async (t) => {
  const model = await fakeModel([{ text: "好的" }]);
  const { home, rolesDir } = tempHome([{ id: "coder", name: "码匠", persona: "p", runtime: "chat",
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "R18_KEY" }] }]);
  const crane = new Crane({ home, rolesDir });
  t.after(async () => { await crane.close(); await model.close(); });
  await crane.send("coder", "s1", "第一条消息：修复登录");
  crane.createSession("coder", "s2", false);
  const before = readFileSync(crane.agent("coder").memory.sessionPath("s1"));

  assert.equal(crane.sessions("coder").find((s) => s.id === "s1")?.title, "第一条消息：修复登录");
  assert.deepEqual(crane.renameSession("coder", "s1", "  登录\n修复  "), { id: "s1", title: "登录 修复" });
  const row = crane.sessions("coder").find((s) => s.id === "s1") as any;
  assert.equal(row.title, "登录 修复");
  assert.equal(row.customTitle, true);
  assert.deepEqual(readFileSync(crane.agent("coder").memory.sessionPath("s1")), before, "jsonl bytes untouched by rename");
  crane.renameSession("coder", "s1", "");
  assert.equal(crane.sessions("coder").find((s) => s.id === "s1")?.title, "第一条消息：修复登录", "empty title restores the default");
  assert.throws(() => crane.renameSession("coder", "nope", "x"), /no such session/);
  assert.throws(() => crane.renameSession("coder", "s1", 5), /title must be a string/);
  assert.throws(() => crane.renameSession("coder", "../x", "x"), /bad session id/);

  crane.renameSession("coder", "s1", "要删的");
  assert.deepEqual(crane.deleteSession("coder", "s1"), { ok: true });
  assert.deepEqual(crane.sessions("coder").map((s) => s.id), ["s2"]);
  const dir = crane.agent("coder").memory.dir;
  const trashed = readdirSync(join(dir, "sessions-trash"));
  assert.equal(trashed.filter((name) => name.startsWith("s1.") && name.endsWith(".jsonl")).length, 1);
  assert.deepEqual(readFileSync(join(dir, "sessions-trash", trashed.find((n) => n.endsWith(".jsonl"))!)), before, "bytes kept");
  assert.equal(existsSync(crane.agent("coder").memory.sessionPath("s1")), false);
  assert.deepEqual(Object.keys(crane.agent("coder").memory.sessionTitles()), [], "title dropped with the session");
  assert.deepEqual(crane.deleteSession("coder", "s1"), { ok: false });
});

test("R18-F1b: DELETE of a missing session is a quiet 404, audit carries `by`, a deleted thread is not resurrected by a send", async (t) => {
  const model = await fakeModel([{ text: "好的" }, { text: "再来" }]);
  const { home, rolesDir } = tempHome([{ id: "coder", name: "码匠", persona: "p", runtime: "chat",
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "R18_KEY" }] }]);
  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false, channels: false });
  t.after(async () => {
    await crane.close(); await model.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const device = devices.create("r18-f1b");
  const headers = { authorization: `Bearer ${device.token}`, "content-type": "application/json" };
  const api = (path: string, method: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${port}/api/roles/coder${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  const audits = () => readFileSync(crane.audit.path, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.kind === "session_deleted");

  await crane.send("coder", "s1", "第一条");
  const missing = await api("/sessions/never-existed", "DELETE");
  assert.equal(missing.status, 404);
  assert.equal(existsSync(crane.audit.path) ? audits().length : 0, 0, "no audit entry for a missing session");

  assert.equal((await api("/sessions/s1", "DELETE")).status, 200);
  const entries = audits();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].data.session, "s1");
  assert.ok(typeof entries[0].data.by === "string" && entries[0].data.by.length > 0, "audit records the device");

  const send = await api("/sessions/s1/messages", "POST", { text: "还在吗" });
  assert.equal(send.status, 410);
  assert.equal(existsSync(crane.agent("coder").memory.sessionPath("s1")), false, "deleted session not recreated");
  assert.deepEqual(crane.sessions("coder").map((s) => s.id), []);
  assert.equal((await api("/sessions/s1", "DELETE")).status, 404, "second delete is a 404");
  assert.equal(audits().length, 1);
});

test("R18-F1b: session titles ignore inherited members (null-prototype map)", async (t) => {
  const { home, rolesDir } = tempHome([{ id: "coder", name: "码匠", persona: "p", runtime: "chat",
    accounts: [{ id: "a", provider: "openai", baseUrl: "http://127.0.0.1:9", model: "m", apiKeyEnv: "R18_KEY" }] }]);
  const crane = new Crane({ home, rolesDir });
  t.after(async () => { await crane.close(); });
  crane.createSession("coder", "constructor", false);
  crane.createSession("coder", "toString", false);
  const memory = crane.agent("coder").memory;
  assert.equal(memory.sessionTitles().constructor, undefined);
  writeFileSync(memory.sessionTitlesPath, JSON.stringify({ toString: "已命名" }));
  const rows = crane.sessions("coder") as any[];
  assert.equal(rows.find((r) => r.id === "constructor")?.customTitle, undefined);
  assert.equal(typeof rows.find((r) => r.id === "constructor")?.title, "string");
  assert.equal(rows.find((r) => r.id === "toString")?.title, "已命名");
});
