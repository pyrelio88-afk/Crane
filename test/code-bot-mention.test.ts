import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BotRegistry } from "../src/bots.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { fakeModel, tempHome } from "./helpers.ts";

test("BotRegistry derived sessions persist, stay backward-compatible, and isolate scope from main Bot", (t) => {
  const state = tempHome([]);
  t.after(() => rmSync(state.home, { recursive: true, force: true }));

  // Backward compatibility: corrupt or absent sessions.json does not break loading bots.
  const reg1 = new BotRegistry(state.home, { userHome: state.home });
  const bot = reg1.create({ name: "Helper Bot", transport: "native" });
  assert.equal(reg1.listSessions(bot.id).length, 0);
  assert.equal(reg1.get(bot.id)?.derivedSessions, undefined);

  mkdirSync(join(state.home, "bot-sessions"), { recursive: true });
  writeFileSync(join(state.home, "bot-sessions", "sessions.json"), "{not-valid-json");
  const regCorrupt = new BotRegistry(state.home, { userHome: state.home });
  assert.ok(regCorrupt.get(bot.id));
  assert.deepEqual(regCorrupt.listSessions(bot.id), []);

  // Create derived sub-session and test scope isolation.
  const sub = regCorrupt.createSession(bot.id, {
    title: "审查登录模块",
    derivedFromThreadId: "coder/s1",
    derivedFromThreadTitle: "登录重构",
  });
  assert.ok(sub.id.startsWith("sub-"));
  assert.equal(sub.scope, `session:${sub.id}`);

  regCorrupt.appendMessages(bot.id, [{ type: "user", text: "main hello" }]);
  regCorrupt.appendMessages(bot.id, [{ type: "user", text: "sub hello" }, { type: "assistant", text: "sub reply" }], sub.scope);

  const mainMsgs = regCorrupt.getMessages(bot.id);
  const subMsgs = regCorrupt.getMessages(bot.id, sub.scope);
  assert.equal(mainMsgs.length, 1);
  assert.equal(mainMsgs[0]?.text, "main hello");
  assert.equal(subMsgs.length, 2);
  assert.equal(subMsgs[1]?.text, "sub reply");

  // Main Bot lastActivity was NOT clobbered by sub-session messages.
  assert.equal(regCorrupt.get(bot.id)?.lastActivity, "main hello");
  assert.equal(regCorrupt.getSession(bot.id, sub.id)?.lastActivity, "sub reply");

  // Reload from disk and verify persistence + rename + delete.
  const regReloaded = new BotRegistry(state.home, { userHome: state.home });
  const loadedBot = regReloaded.get(bot.id);
  assert.equal(loadedBot?.derivedSessions?.length, 1);
  assert.equal(loadedBot?.derivedSessions?.[0]?.derivedFromThreadId, "coder/s1");

  const renamed = regReloaded.renameSession(bot.id, sub.id, "新的子会话标题");
  assert.equal(renamed.title, "新的子会话标题");
  assert.equal(regReloaded.getSession(bot.id, sub.id)?.title, "新的子会话标题");

  // Clearing sub-session only clears sub-session, not main Bot.
  regReloaded.clearMessages(bot.id, sub.scope);
  assert.equal(regReloaded.getMessages(bot.id, sub.scope).length, 0);
  assert.equal(regReloaded.getMessages(bot.id).length, 1);

  assert.equal(regReloaded.deleteSession(bot.id, sub.id), true);
  assert.equal(regReloaded.listSessions(bot.id).length, 0);
  assert.equal(regReloaded.deleteSession(bot.id, sub.id), false);

  // Removing parent Bot cleans up all derived session files.
  const sub2 = regReloaded.createSession(bot.id, { title: "will be removed" });
  regReloaded.appendMessages(bot.id, [{ type: "user", text: "orphan check" }], sub2.scope);
  const scopedFile = join(state.home, "bot-sessions");
  assert.ok(existsSync(scopedFile));
  assert.equal(regReloaded.remove(bot.id), true);
  const regAfterRemove = new BotRegistry(state.home, { userHome: state.home });
  assert.deepEqual(regAfterRemove.listSessions(bot.id), []);
});

test("HTTP POST /api/threads/:roleId/:sessionId/mention-bot derives scoped sub-session, redacts secrets, and isolates chat", async (t) => {
  const model = await fakeModel([
    { text: "这是来自 Bot 的子会话回复" },
    { text: "子会话追问回复" },
  ]);
  const state = tempHome([{ id: "coder", name: "Coder", persona: "Coder", runtime: "chat", accounts: [] }]);
  const crane = new Crane({ home: state.home, rolesDir: state.rolesDir, userHome: state.home });
  const { server, port, devices } = await startServer(crane, { port: 0, channels: false, automations: false });
  t.after(async () => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    await crane.close();
    rmSync(state.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const { token } = devices.create("Mention test");
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", connection: "close" };
  const base = `http://127.0.0.1:${port}`;

  // Seed Code thread with a secret that must be redacted before reaching the Bot prompt.
  const codeSession = crane.session("coder", "code-s1");
  codeSession.append({ type: "user", text: "请检查这段配置 sk-testsecret1234567890abcdef" });
  codeSession.append({ type: "assistant", text: "我已经检查了 auth.ts 的逻辑" });

  // Create API Bot backed by fakeModel.
  const apiBot = crane.bots.create({
    kind: "api",
    name: "Review Bot",
    transport: "native",
    runtimeBinding: {
      mode: "chat",
      credentialSource: "bot-api",
      botApiProvider: "openai",
      botApiModel: "m",
      botApiBaseUrl: model.url,
    },
    hasBotApiKey: true,
  });
  crane.botRuntimeCredentials.setApiKey(apiBot.id, "bot-only-fixture-key");

  // Create unconfigured webview Bot (triggers 503 when run).
  const unconfiguredBot = crane.bots.create({
    kind: "platform",
    presetId: "grok",
    name: "Unconfigured Grok",
    transport: "webview",
  });

  // Validation checks: 400/404.
  const missingRole = await fetch(`${base}/api/threads/no-role/code-s1/mention-bot`, {
    method: "POST",
    headers,
    body: JSON.stringify({ botId: apiBot.id, prompt: "hello" }),
  });
  assert.equal(missingRole.status, 404);
  await missingRole.json();

  const blankPrompt = await fetch(`${base}/api/threads/coder/code-s1/mention-bot`, {
    method: "POST",
    headers,
    body: JSON.stringify({ botId: apiBot.id, prompt: "   " }),
  });
  assert.equal(blankPrompt.status, 400);
  await blankPrompt.json();

  const missingBot = await fetch(`${base}/api/threads/coder/code-s1/mention-bot`, {
    method: "POST",
    headers,
    body: JSON.stringify({ botId: "nonexistent-bot", prompt: "hello" }),
  });
  assert.equal(missingBot.status, 404);
  await missingBot.json();

  // Happy path: invoke @Review Bot from Code thread.
  const res = await fetch(`${base}/api/threads/coder/code-s1/mention-bot`, {
    method: "POST",
    headers,
    body: JSON.stringify({ botId: apiBot.id, prompt: "请帮我审查一下边界条件", threadTitle: "认证模块重构" }),
  });
  assert.equal(res.status, 201);
  const created = await res.json();
  assert.equal(created.botId, apiBot.id);
  assert.equal(created.session.derivedFromThreadId, "coder/code-s1");
  assert.equal(created.session.derivedFromThreadTitle, "认证模块重构");

  // Poll GET /api/bots/:id/messages?sessionId=... until background turn finishes.
  let subMessages: any[] = [];
  for (let i = 0; i < 40; i++) {
    const msgRes = await fetch(`${base}/api/bots/${apiBot.id}/messages?sessionId=${encodeURIComponent(created.session.id)}`, { headers });
    assert.equal(msgRes.status, 200);
    const data = await msgRes.json();
    subMessages = data.messages ?? [];
    if (!data.running && subMessages.some((m: any) => m.type === "assistant")) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(subMessages.some((m: any) => m.type === "assistant" && m.text === "这是来自 Bot 的子会话回复"));

  // Verify secret was redacted in the prompt sent to fakeModel.
  const sentBody = JSON.stringify(model.requests[0]?.body ?? "");
  assert.doesNotMatch(sentBody, /sk-testsecret1234567890abcdef/);
  assert.match(sentBody, /认证模块重构/);
  assert.match(sentBody, /请帮我审查一下边界条件/);

  // Main Bot session remains isolated (empty).
  const mainRes = await fetch(`${base}/api/bots/${apiBot.id}/messages`, { headers });
  assert.equal(mainRes.status, 200);
  assert.equal((await mainRes.json()).messages.length, 0);

  // Scoped follow-up chat in sub-session stays isolated from main session.
  const chatRes = await fetch(`${base}/api/bots/${apiBot.id}/chat`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "继续分析", sessionId: created.session.id, requestId: "follow-up-1" }),
  });
  assert.equal(chatRes.status, 200);
  const chatText = await chatRes.text();
  assert.match(chatText, /子会话追问回复/);

  const mainAfter = await (await fetch(`${base}/api/bots/${apiBot.id}/messages`, { headers })).json();
  assert.equal(mainAfter.messages.length, 0);

  const subAfter = await (await fetch(`${base}/api/bots/${apiBot.id}/messages?sessionId=${encodeURIComponent(created.session.id)}`, { headers })).json();
  assert.equal(subAfter.messages.length, 4);

  // Rename and delete sub-session via /api/bots/:id/sessions/:sid.
  const patchRes = await fetch(`${base}/api/bots/${apiBot.id}/sessions/${encodeURIComponent(created.session.id)}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ title: "边界审查结果" }),
  });
  assert.equal(patchRes.status, 200);
  assert.equal((await patchRes.json()).session.title, "边界审查结果");

  const listRes = await (await fetch(`${base}/api/bots/${apiBot.id}/sessions`, { headers })).json();
  assert.equal(listRes.sessions.length, 1);
  assert.equal(listRes.sessions[0].title, "边界审查结果");

  const delRes = await fetch(`${base}/api/bots/${apiBot.id}/sessions/${encodeURIComponent(created.session.id)}`, {
    method: "DELETE",
    headers,
  });
  assert.equal(delRes.status, 200);
  assert.equal((await (await fetch(`${base}/api/bots/${apiBot.id}/sessions`, { headers })).json()).sessions.length, 0);

  // Error handling: unconfigured webview Bot records prompt + 503 error inside derived sub-session.
  const errMention = await fetch(`${base}/api/threads/coder/code-s1/mention-bot`, {
    method: "POST",
    headers,
    body: JSON.stringify({ botId: unconfiguredBot.id, prompt: "能否分析一下" }),
  });
  assert.equal(errMention.status, 201);
  const errCreated = await errMention.json();

  let errMsgs: any[] = [];
  for (let i = 0; i < 40; i++) {
    const r = await (await fetch(`${base}/api/bots/${unconfiguredBot.id}/messages?sessionId=${encodeURIComponent(errCreated.session.id)}`, { headers })).json();
    errMsgs = r.messages ?? [];
    if (!r.running && errMsgs.some((m: any) => m.type === "error")) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(errMsgs.some((m: any) => m.type === "user" && m.text === "能否分析一下"), true);
  assert.equal(errMsgs.some((m: any) => m.type === "error"), true);
});

test("GET /api/bots/:id/messages?sessionId=... falls back to local stored messages on derived Hermes sub-session when remote throws or is empty", async (t) => {
  let historyMode: "throw-404" | "empty" = "throw-404";
  const hermesServer = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ data: [{ id: "hermes-m1" }] }));
    }
    if (/^\/api\/sessions\/[^/]+\/chat\/stream$/.test(reqUrl.pathname)) {
      res.writeHead(404, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: "session not found" }));
    }
    if (/^\/api\/sessions\/[^/]+\/messages$/.test(reqUrl.pathname)) {
      if (historyMode === "throw-404") {
        res.writeHead(404, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "not found" }));
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ messages: [] }));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => hermesServer.listen(0, "127.0.0.1", () => resolve()));
  const hAddr = hermesServer.address() as { port: number };

  const state = tempHome([{ id: "coder", name: "Coder", persona: "Coder", runtime: "chat", accounts: [] }]);
  const crane = new Crane({ home: state.home, rolesDir: state.rolesDir, userHome: state.home });
  const { server, port, devices } = await startServer(crane, { port: 0, channels: false, automations: false });
  t.after(async () => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    await new Promise<void>((resolve) => hermesServer.close(() => resolve()));
    await crane.close();
    rmSync(state.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const { token } = devices.create("Hermes mention test");
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", connection: "close" };
  const base = `http://127.0.0.1:${port}`;

  const hermesBot = crane.bots.create({ presetId: "hermes", name: "Hermes Bot", transport: "native" });
  await crane.hermesBots.configure(hermesBot.id, { baseUrl: `http://127.0.0.1:${hAddr.port}` });

  const mentionRes = await fetch(`${base}/api/threads/coder/code-h1/mention-bot`, {
    method: "POST",
    headers,
    body: JSON.stringify({ botId: hermesBot.id, prompt: "检查 Hermes 远端失败回退" }),
  });
  assert.equal(mentionRes.status, 201);
  const created = await mentionRes.json();

  // Wait for background mention-bot turn to record local user + error messages.
  let msgsWhenThrow: any[] = [];
  for (let i = 0; i < 40; i++) {
    const res = await fetch(`${base}/api/bots/${hermesBot.id}/messages?sessionId=${encodeURIComponent(created.session.id)}`, { headers });
    assert.equal(res.status, 200);
    const body = await res.json();
    msgsWhenThrow = body.messages ?? [];
    if (!body.running && msgsWhenThrow.some((m: any) => m.type === "error")) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(msgsWhenThrow.some((m: any) => m.type === "user" && m.text === "检查 Hermes 远端失败回退"), true);
  assert.equal(msgsWhenThrow.some((m: any) => m.type === "error"), true);

  // When remote history succeeds with empty [] while local stored has messages, also fall back to stored.
  historyMode = "empty";
  const emptyRes = await fetch(`${base}/api/bots/${hermesBot.id}/messages?sessionId=${encodeURIComponent(created.session.id)}`, { headers });
  assert.equal(emptyRes.status, 200);
  const emptyBody = await emptyRes.json();
  assert.equal(emptyBody.messages.some((m: any) => m.type === "user" && m.text === "检查 Hermes 远端失败回退"), true);
  assert.equal(emptyBody.messages.some((m: any) => m.type === "error"), true);
});
