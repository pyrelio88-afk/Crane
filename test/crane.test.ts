import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { safePath } from "../src/tools/workspace-path.ts";
type CraneEvent = any;
import { fakeModel, tempHome, readSSE } from "./helpers.ts";

process.env.TEST_KEY_A = "sk-a";
process.env.TEST_KEY_B = "sk-b";

const role = (over: any) => ({
  id: "r", name: "R", persona: "You are R.", runtime: "agent",
  accounts: [{ id: "a", provider: "openai", model: "m-a", apiKeyEnv: "TEST_KEY_A" }],
  ...over,
});

test("agent runtime runs a real tool loop: writes a file, runs it, verifies, finishes", async () => {
  const model = await fakeModel([
    { text: "先写脚本", tools: [{ name: "write_file", args: { path: "hello.js", content: "console.log(6*7)" } }] },
    { tools: [{ name: "bash", args: { command: "node hello.js" } }] },
    { text: "完成：hello.js 输出 42。" },
  ]);
  const { home, rolesDir } = tempHome([role({ id: "coder", accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "TEST_KEY_A" }], permissions: { write: "allow", exec: "allow" } })]);
  const crane = new Crane({ home, rolesDir });
  const events: CraneEvent[] = [];
  const final = await crane.send("coder", "s1", "写个脚本算 6*7", { emit: (e) => events.push(e) });

  assert.equal(final, "完成：hello.js 输出 42。");
  const ws = crane.agent("coder").role.workspace!;
  assert.equal(readFileSync(join(ws, "hello.js"), "utf8"), "console.log(6*7)");
  const bashResult = events.find((e) => e.type === "tool_result" && e.name === "bash") as any;
  assert.match(bashResult.output, /exit 0[\s\S]*42/);
  // the model saw the tool result fed back in the OpenAI wire format
  const third = model.requests[2].body.messages;
  assert.ok(third.some((m: any) => m.role === "tool" && /42/.test(m.content)));
  assert.equal(model.requests[0].headers.authorization, "Bearer sk-a");
  // transcript persisted
  const saved = crane.agent("coder").memory.load("s1");
  assert.equal(saved[0].content, "写个脚本算 6*7");
  assert.equal(saved.at(-1)!.content, "完成：hello.js 输出 42。");
  await model.close();
});

test("account pool fails over to the next key on 429 and cools the first one down", async () => {
  const bad = await fakeModel([{ status: 429, retryAfter: 30 }]);
  const good = await fakeModel([{ text: "ok from B" }]);
  const { home, rolesDir } = tempHome([role({
    runtime: "chat", tools: [],
    accounts: [
      { id: "A", provider: "openai", baseUrl: bad.url, model: "m", apiKeyEnv: "TEST_KEY_A", weight: 5 },
      { id: "B", provider: "openai", baseUrl: good.url, model: "m", apiKeyEnv: "TEST_KEY_B", weight: 1 },
    ],
  })]);
  const crane = new Crane({ home, rolesDir });
  const picks: string[] = [];
  const out = await crane.send("r", "s", "hi", { emit: (e) => { if (e.type === "account") picks.push(e.accountId); } });
  assert.equal(out, "ok from B");
  assert.deepEqual(picks, ["A", "B"]);
  const st = crane.agent("r").pool.status();
  assert.equal(st.find((s) => s.id === "A")!.ready, false);
  assert.ok(st.find((s) => s.id === "A")!.cooldownMs > 25_000);
  // next turn skips the cooling account entirely
  picks.length = 0;
  await crane.send("r", "s", "again", { emit: (e) => { if (e.type === "account") picks.push(e.accountId); } });
  assert.deepEqual(picks, ["B"]);
  await bad.close(); await good.close();
});

test("anthropic provider speaks tool_use / tool_result", async () => {
  const model = await fakeModel([
    { tools: [{ name: "list_dir", args: {} }] },
    { text: "done" },
  ]);
  const { home, rolesDir } = tempHome([role({ accounts: [{ id: "c", provider: "anthropic", baseUrl: model.url, model: "claude", apiKeyEnv: "TEST_KEY_A" }] })]);
  const crane = new Crane({ home, rolesDir });
  assert.equal(await crane.send("r", "s", "look", { emit: () => {} }), "done");
  assert.equal(model.requests[0].path, "/v1/messages");
  assert.equal(model.requests[0].headers["x-api-key"], "sk-a");
  const second = model.requests[1].body.messages;
  assert.equal(second[1].content[0].type, "tool_use");
  assert.equal(second[2].content[0].type, "tool_result");
  await model.close();
});

test("permissions: deny blocks, ask defers to the user, decline is reported to the model", async () => {
  const model = await fakeModel([
    { tools: [{ name: "bash", args: { command: "echo hi" } }, { name: "write_file", args: { path: "x.txt", content: "x" } }] },
    { text: "ok" },
  ]);
  const { home, rolesDir } = tempHome([role({ accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "TEST_KEY_A" }], permissions: { exec: "deny", write: "ask" } })]);
  const crane = new Crane({ home, rolesDir });
  const asked: string[] = [];
  const results: any[] = [];
  await crane.send("r", "s", "go", {
    emit: (e) => { if (e.type === "tool_result") results.push(e); },
    approve: async (call) => { asked.push(call.name); return false; },
  });
  assert.deepEqual(asked, ["write_file"]);
  assert.match(results[0].output, /not allowed/);
  assert.match(results[1].output, /declined/);
  assert.ok(!existsSync(join(crane.agent("r").role.workspace!, "x.txt")));
  await model.close();
});

test("roles are isolated: separate memory, workspace and system prompt", async () => {
  const model = await fakeModel([
    { tools: [{ name: "remember", args: { note: "用户喜欢朱红色" } }] },
    { text: "记住了" },
    { text: "hello" },
  ]);
  const acc = [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "TEST_KEY_A" }];
  const { home, rolesDir } = tempHome([
    role({ id: "one", persona: "PERSONA-ONE", runtime: "chat", tools: ["remember"], accounts: acc }),
    role({ id: "two", persona: "PERSONA-TWO", runtime: "chat", tools: [], accounts: acc }),
  ]);
  const crane = new Crane({ home, rolesDir });
  await crane.send("one", "s", "我喜欢朱红色", { emit: () => {} });
  await crane.send("two", "s", "hi", { emit: () => {} });
  assert.match(crane.agent("one").memory.notes(), /朱红色/);
  assert.equal(crane.agent("two").memory.notes(), "");
  const sysTwo = model.requests[2].body.messages[0].content;
  assert.match(sysTwo, /PERSONA-TWO/);
  assert.doesNotMatch(sysTwo, /朱红色|PERSONA-ONE/);
  assert.notEqual(crane.agent("one").role.workspace, crane.agent("two").role.workspace);
  // memory is injected into the role's own next prompt
  const reloaded = new Crane({ home, rolesDir });
  const { systemPrompt } = await import("../src/runtimes/index.ts");
  const a = reloaded.agent("one");
  assert.match(systemPrompt(a.role, a.memory, a.tools), /朱红色/);
  await model.close();
});

test("file tools cannot escape the role workspace", () => {
  const ctx = { workspace: join(tempHome([]).home, "workspace") };
  mkdirSync(ctx.workspace);
  assert.throws(() => safePath(ctx, "../etc/passwd"), /escapes/);
  assert.throws(() => safePath(ctx, "/etc/passwd"), /escapes/);
  assert.equal(safePath(ctx, "a/b.txt"), join(ctx.workspace, "a", "b.txt"));
});

test("edit_file requires a unique match", async () => {
  const { edit_file } = await import("../src/tools/index.ts");
  const ws = join(tempHome([]).home, "ws"); mkdirSync(ws);
  writeFileSync(join(ws, "f.txt"), "a a b");
  const ctx: any = { workspace: ws };
  await assert.rejects(edit_file.run({ path: "f.txt", old_string: "a", new_string: "z" }, ctx), /2 times/);
  await edit_file.run({ path: "f.txt", old_string: "b", new_string: "c" }, ctx);
  assert.equal(readFileSync(join(ws, "f.txt"), "utf8"), "a a c");
});

test("invalid role config is rejected with a clear error", () => {
  const { home, rolesDir } = tempHome([{ id: "bad", name: "x", persona: "y", runtime: "nope", accounts: null }]);
  assert.throws(() => new Crane({ home, rolesDir }), /runtime must be.*accounts must be a list/);
});

test("HTTP server: token auth, SSE stream, remote approval (the phone flow)", async (t) => {
  const model = await fakeModel([
    { tools: [{ name: "bash", args: { command: "echo from-phone" } }] },
    { text: "跑完了" },
  ]);
  const { home, rolesDir } = tempHome([role({ id: "coder", accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "TEST_KEY_A" }], permissions: { exec: "ask" } })]);
  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0 });
  // A failed assertion must never leave the server (or the fake model) open and hang the whole run.
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((done) => server.close(() => done()));
    await model.close();
  });
  const { token } = devices.create("test");
  const base = `http://127.0.0.1:${port}`;
  const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };

  assert.equal((await fetch(`${base}/api/roles`)).status, 401);
  const roles = await (await fetch(`${base}/api/roles`, { headers: auth })).json();
  assert.equal(roles[0].id, "coder");
  assert.equal(roles[0].accounts[0].id, "a");
  assert.ok(!JSON.stringify(roles).includes("TEST_KEY_A"), "role listing must not leak key config");
  // The web UI is only served once `npm run build:ui` has produced ui/dist; a fresh checkout skips this probe.
  if (existsSync(join(import.meta.dirname, "..", "ui", "dist", "index.html"))) assert.equal((await fetch(`${base}/`)).status, 200);
  else t.diagnostic("ui/dist missing: skipped the GET / probe (run npm run build:ui)");

  const { id: sid } = await (await fetch(`${base}/api/roles/coder/sessions`, { method: "POST", headers: auth })).json();
  const res = await fetch(`${base}/api/roles/coder/sessions/${sid}/messages`, { method: "POST", headers: auth, body: JSON.stringify({ text: "run it" }) });
  const seen = await readSSE(res, async (e) => {
    if (e.type === "approval") {
      // a second client (the phone) approves it
      const r = await fetch(`${base}/api/approvals/${e.requestId}`, { method: "POST", headers: auth, body: JSON.stringify({ allow: true }) });
      assert.equal(r.status, 200);
    }
  });
  const out = seen.find((e) => e.type === "tool_result");
  assert.match(out.output, /from-phone/);
  assert.equal(seen.at(-1).type, "done");
  const hist = await (await fetch(`${base}/api/roles/coder/sessions/${sid}`, { headers: auth })).json();
  assert.equal(hist.length, 4, JSON.stringify(hist));
});

test("browser tool adapts to ego lite: uses the CLI when present, explains install when missing", async (t) => {
  const { browser, resetEgoCache, splitArgs } = await import("../src/tools/browser.ts");
  const { home } = tempHome([]);
  const fake = join(home, "ego-browser.mjs");
  writeFileSync(fake, `import {readFileSync} from 'node:fs';
if (process.argv[2] === '--version') { console.log('9.9'); process.exit(0); }
console.log('role=' + process.env.CRANE_ROLE + ' args=' + process.argv.slice(2).join(' '));
console.log(readFileSync(0, 'utf8'));`);
  const ctx: any = { workspace: home, roleId: "writer" };
  const previous = process.env.CRANE_EGO_BROWSER;
  t.after(() => { if (previous === undefined) delete process.env.CRANE_EGO_BROWSER; else process.env.CRANE_EGO_BROWSER = previous; resetEgoCache(); });
  process.env.CRANE_EGO_BROWSER = fake; resetEgoCache();
  const out = await browser.run({ args: 'open "https://1.1.1.1"', stdin: "snapshot()" }, ctx);
  assert.match(out, /role=writer args=open https:\/\/1\.1\.1\.1/);
  assert.match(out, /snapshot\(\)/);

  process.env.CRANE_EGO_BROWSER = join(home, "does-not-exist"); resetEgoCache();
  assert.match(await browser.run({ args: "skill" }, ctx), /not installed[\s\S]*ego-lite/);
  delete process.env.CRANE_EGO_BROWSER; resetEgoCache();
  assert.deepEqual(splitArgs(`a "b c" 'd e'`), ["a", "b c", "d e"]);
});
