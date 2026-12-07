import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { Crane } from "../src/engine.ts";
import { BotRegistry } from "../src/bots.ts";
import { startServer } from "../src/server.ts";
import { applyBotArkDiscovery } from "../src/botark-migrator.ts";
import { exportBotWorkspace, openBotWorkspace } from "../src/bot-workspace-archive.ts";
import { fakeModel, tempHome } from "./helpers.ts";

test("project execution defaults and pinned thread accounts persist and use the selected worktree", async (t) => {
  const primary = await fakeModel([{ status: 429 }]);
  const second = await fakeModel([{ tools: [{ name: "write_file", args: { path: "result.txt", content: "isolated" } }] }, { text: "done" }]);
  process.env.CRANE_TEST_WORKSPACE_KEY = "fixture-account";
  const state = tempHome([{
    id: "coder", name: "Coder", persona: "Coder", runtime: "agent", permissions: { write: "allow", read: "allow" },
    accounts: [
      { id: "primary", provider: "openai", baseUrl: primary.url, apiKeyEnv: "CRANE_TEST_WORKSPACE_KEY", model: "m" },
      { id: "second", provider: "openai", baseUrl: second.url, apiKeyEnv: "CRANE_TEST_WORKSPACE_KEY", model: "m" },
    ],
  }]);
  const root = mkdtempSync(join(tmpdir(), "crane-code-test-repo-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, windowsHide: true, stdio: "ignore" });
  git("init", "--initial-branch=main");
  writeFileSync(join(repo, "base.txt"), "base");
  git("add", "base.txt");
  git("-c", "user.name=Crane", "-c", "user.email=fixture@example.test", "commit", "-m", "initial");
  let crane = new Crane({ home: state.home, rolesDir: state.rolesDir });
  t.after(() => crane.close());
  const project = crane.projects.create({ primaryRepo: repo, execution: { kind: "pool", providerId: "openai", accountId: "second", model: "m" } });
  const work = await crane.worktrees.createWorktree({ threadKey: "coder/work", projectId: project.id, repoPath: repo, baseBranch: "main" });
  await crane.worktrees.bindLocal({ threadKey: "coder/local", projectId: project.id, repoPath: repo });
  crane.setMode("coder", "work", "act");
  assert.equal(await crane.send("coder", "work", "make a file"), "done");
  assert.equal(readFileSync(join(work.worktreePath, "result.txt"), "utf8"), "isolated");
  assert.equal(primary.requests.length, 0);
  assert.equal(crane.session("coder", "work").latest("assistant")?.accountLabel, "second");
  await crane.switchThreadRuntime({ roleId: "coder", sessionId: "local", execution: { kind: "pool", providerId: "openai", accountId: "primary", model: "m" } });
  await crane.close();
  crane = new Crane({ home: state.home, rolesDir: state.rolesDir });
  assert.equal(crane.getThreadRuntime("coder", "local").executionSource, "thread");
  assert.equal(crane.getThreadRuntime("coder", "work").executionSource, "project");
  await assert.rejects(crane.send("coder", "local", "pinned"), /scripted failure/);
  assert.equal(second.requests.length, 2, "a fixed account never fails over");
  await crane.switchThreadRuntime({ roleId: "coder", sessionId: "local", execution: { kind: "pool", providerId: "openai", model: "m" } });
  assert.equal(await crane.send("coder", "local", "route automatically"), "done");
  assert.equal(primary.requests.length, 1, "automatic pool skips the cooling account");
});

test("Hermes native session delivery is scoped to the Bot and a duplicate does not post again", async (t) => {
  let posted = 0;
  let sessions = 0;
  const gateway = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume the request */ }
    const json = (value: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.headers.authorization !== "Bearer hermes-fixture") return json({}, 401);
    if (req.url === "/v1/models") return json({ data: [{ id: "hermes-agent" }] });
    if (req.url === "/api/sessions" && req.method === "POST") return json({ session: { id: `session-${++sessions}` } });
    if (req.url?.endsWith("/chat/stream")) {
      posted++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      return res.end('event: assistant.delta\ndata: {"delta":"hello"}\n\nevent: assistant.completed\ndata: {"content":"hello"}\n\n');
    }
    if (req.url?.endsWith("/messages")) return json({ messages: [{ role: "assistant", content: "hello" }] });
    return json({}, 404);
  });
  await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  t.after(() => { gateway.closeAllConnections(); gateway.close(); });
  const address = gateway.address();
  assert.ok(address && typeof address === "object");
  const state = tempHome([]);
  const crane = new Crane({ home: state.home, rolesDir: state.rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0, channels: false });
  t.after(async () => { await crane.close(); server.closeAllConnections(); server.close(); });
  const bot = crane.bots.create({ presetId: "hermes", name: "Hermes fixture" });
  const other = crane.bots.create({ presetId: "hermes", name: "Independent fixture" });
  const { token } = devices.create("Workspace test");
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const url = `http://127.0.0.1:${port}/api/bots/${bot.id}`;
  const connection = await fetch(`${url}/hermes`, { method: "POST", headers, body: JSON.stringify({
    baseUrl: `http://127.0.0.1:${address.port}`, apiKey: "hermes-fixture",
  }) });
  assert.equal(connection.status, 200);
  assert.doesNotMatch(await connection.text(), /hermes-fixture/);
  const send = () => fetch(`${url}/chat`, { method: "POST", headers, body: JSON.stringify({ text: "hello", requestId: "same-delivery" }) }).then((res) => res.text());
  assert.match(await send(), /"type":"accepted"/);
  assert.match(await send(), /"status":"done"/);
  assert.equal(posted, 1);
  assert.equal(sessions, 1);
  assert.equal(crane.hermesBots.isConfigured(other.id), false);
  assert.equal((await (await fetch(`${url}/messages`, { headers })).json()).sessionId, "session-1");
});

test("Bot avatar preferences round-trip through the API and disk and can be cleared", async (t) => {
  const state = tempHome([]);
  const crane = new Crane({ ...state, userHome: state.home });
  const { server, port, devices } = await startServer(crane, { port: 0, channels: false, automations: false });
  t.after(async () => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    await crane.close();
    rmSync(state.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const { token } = devices.create("Avatar test");
  const call = (path: string, method: string, body?: object) => fetch(`http://127.0.0.1:${port}/api/bots${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", connection: "close" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const invalidCreate = await call("", "POST", { name: "Invalid avatar", avatarAccessory: "unknown" });
  assert.equal(invalidCreate.status, 400);
  await invalidCreate.json();
  const created = await call("", "POST", { name: "Avatar fixture", avatarShape: "sprout", avatarExpression: "curious", avatarAccessory: "cap" });
  assert.equal(created.status, 201);
  const initial = await created.json();
  assert.equal(initial.avatarExpression, "curious");
  assert.equal(initial.avatarAccessory, "cap");
  assert.equal("avatarAccessories" in initial, false);
  const path = `/${initial.id}`;
  const invalidPatch = await call(path, "PATCH", { name: "Unexpected rename", avatarExpression: "unknown", avatarAccessory: "bow" });
  assert.equal(invalidPatch.status, 400);
  await invalidPatch.json();
  const unchanged = await (await call(path, "GET")).json();
  assert.equal(unchanged.name, "Avatar fixture");
  assert.equal(unchanged.avatarAccessory, "cap");

  const changed = await call(path, "PATCH", { avatarShape: "rounded-diamond", avatarExpression: "sleepy", avatarAccessories: ["crane-wing", "glasses", "feather"] });
  assert.equal(changed.status, 200);
  await changed.json();
  const persisted = new BotRegistry(state.home, { userHome: state.home }).get(initial.id);
  assert.equal(persisted?.avatarShape, "rounded-diamond");
  assert.equal(persisted?.avatarExpression, "sleepy");
  assert.equal(persisted?.avatarAccessory, "crane-wing");
  assert.deepEqual(persisted?.avatarAccessories, ["crane-wing", "glasses", "feather"]);

  for (const avatarAccessories of [["cap", "cap"], ["not-an-accessory"], ["crane-wing", "crane-wings"], "cap"]) {
    const invalidStack = await call(path, "PATCH", { name: "Unexpected change", avatarAccessories });
    assert.equal(invalidStack.status, 400);
    await invalidStack.json();
  }
  const preserved = await (await call(path, "GET")).json();
  assert.equal(preserved.name, initial.name);
  assert.deepEqual(preserved.avatarAccessories, persisted?.avatarAccessories);

  const pairedWings = await call(path, "PATCH", { avatarAccessories: ["crane-wings", "glasses", "feather", "cap", "bow"] });
  assert.equal(pairedWings.status, 200);
  assert.equal((await pairedWings.json()).avatarAccessory, "crane-wings");
  assert.deepEqual(new BotRegistry(state.home, { userHome: state.home }).get(initial.id)?.avatarAccessories,
    ["crane-wings", "glasses", "feather", "cap", "bow"]);

  const single = await call(path, "PATCH", { avatarAccessory: "bow" });
  assert.equal(single.status, 200);
  const singleResult = await single.json();
  assert.equal(singleResult.avatarAccessory, "bow");
  assert.equal("avatarAccessories" in singleResult, false);

  const stacked = await call("", "POST", { name: "Stacked", avatarAccessory: "bow", avatarAccessories: ["glasses", "crane-wings"] });
  assert.equal(stacked.status, 201);
  const stackedResult = await stacked.json();
  assert.deepEqual(stackedResult.avatarAccessories, ["glasses", "crane-wings"]);
  assert.equal(stackedResult.avatarAccessory, "glasses");
  for (const avatarAccessories of [[], null]) {
    const clearStack = await call(`/${stackedResult.id}`, "PATCH", { avatarAccessories, avatarAccessory: "bow" });
    assert.equal(clearStack.status, 200);
    const clearedStack = await clearStack.json();
    assert.equal("avatarAccessory" in clearedStack, false);
    assert.equal("avatarAccessories" in clearedStack, false);
  }

  const cleared = await call(path, "PATCH", { avatarExpression: null, avatarAccessory: null });
  assert.equal(cleared.status, 200);
  const after = await cleared.json();
  assert.equal("avatarExpression" in after, false);
  assert.equal("avatarAccessory" in after, false);
  const reloaded = new BotRegistry(state.home, { userHome: state.home }).get(initial.id);
  assert.ok(reloaded);
  assert.equal("avatarExpression" in reloaded, false);
  assert.equal("avatarAccessory" in reloaded, false);
  assert.equal(reloaded.avatarShape, "rounded-diamond");
});

test("archive and restore preserve a Bot's identity, settings, and messages", async (t) => {
  const state = tempHome([]);
  t.after(() => rmSync(state.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const registry = new BotRegistry(state.home, { userHome: state.home });
  const bot = registry.create({ id: "archive-fixture", name: "Archive fixture", group: "Review", pinned: true });
  registry.appendMessages(bot.id, [{ id: "archive-msg", type: "assistant", text: "History", ts: 1 }]);
  assert.equal(registry.get(bot.id)?.archivedAt, undefined);

  const archived = registry.update(bot.id, { archived: true });
  assert.ok(archived.archivedAt);
  assert.equal(registry.update(bot.id, { archived: true }).archivedAt, archived.archivedAt);
  const loaded = new BotRegistry(state.home, { userHome: state.home });
  assert.equal(loaded.get(bot.id)?.archivedAt, archived.archivedAt);
  assert.equal(loaded.get(bot.id)?.partition, bot.partition);
  assert.equal(loaded.get(bot.id)?.group, "Review");
  assert.equal(loaded.get(bot.id)?.pinned, true);
  assert.equal(loaded.getMessages(bot.id)[0].text, "History");

  loaded.update(bot.id, { archived: false });
  const restored = new BotRegistry(state.home, { userHome: state.home });
  assert.equal(restored.get(bot.id)?.archivedAt, undefined);
  assert.equal(restored.getMessages(bot.id)[0].text, "History");
});

test("an encrypted workspace archive restores conversations and manual seals without duplicate entries or credentials", async (t) => {
  const sourceHome = tempHome([]);
  const targetHome = tempHome([]);
  const source = new Crane(sourceHome);
  const target = new Crane(targetHome);
  t.after(async () => {
    await Promise.all([source.close(), target.close()]);
    rmSync(sourceHome.home, { recursive: true, force: true });
    rmSync(targetHome.home, { recursive: true, force: true });
  });
  const author = source.bots.create({
    kind: "api", transport: "native", name: "Author", proxyUrl: "socks5h://proxy:fixture-credential@127.0.0.1:1080",
    avatarShape: "mitten", avatarExpression: "cheery", avatarAccessories: ["feather", "crane-wings", "bow"],
  });
  const reviewer = source.bots.create({ kind: "api", transport: "native", name: "Reviewer", group: "Review", avatarShape: "legacy-avatar-alias" });
  source.bots.appendMessages(author.id, [{ id: "msg-1", type: "user", text: "Draft for review", ts: 12 }]);
  const room = source.rooms.create([author.id, reviewer.id], "Patch review");
  source.rooms.update(room.id, { mode: "manual", maxReplies: 2 });
  const seal = source.rooms.sealDeliverable(room.id, { title: "Passed review", content: "All checks passed." });
  const archivedAt = source.bots.update(author.id, { archived: true }).archivedAt;

  const passphrase = "verify-archive";
  const bundle = exportBotWorkspace(source, passphrase);
  assert.doesNotMatch(JSON.stringify(bundle), /Draft for review|All checks passed|fixture-credential/);
  assert.throws(() => openBotWorkspace(bundle, "wrong-password"), /cannot open the bundle/);
  const changedTag = Buffer.from(bundle.tag, "base64");
  changedTag[0] ^= 1;
  assert.throws(() => openBotWorkspace({ ...bundle, tag: changedTag.toString("base64") }, passphrase), /cannot open the bundle/);
  const archive = openBotWorkspace(bundle, passphrase);
  assert.equal(bundle.version, 1);
  assert.doesNotMatch(JSON.stringify(archive), /fixture-credential/);

  const apply = (crane: Crane) => applyBotArkDiscovery(archive, crane.bots, crane.rooms, crane.workspaceVault, false, "crane-backup");
  const imported = apply(target);
  assert.equal(imported.importedMessages, 1);
  assert.equal(imported.importedBots.length, 2);
  const restoredAuthor = target.bots.get(author.id);
  assert.equal(restoredAuthor?.avatarShape, "mitten");
  assert.equal(restoredAuthor?.avatarExpression, "cheery");
  assert.equal(restoredAuthor?.avatarAccessory, "feather");
  assert.deepEqual(restoredAuthor?.avatarAccessories, ["feather", "crane-wings", "bow"]);
  assert.equal(restoredAuthor?.archivedAt, archivedAt);
  const restoredReviewer = target.bots.get(reviewer.id);
  assert.ok(restoredReviewer);
  assert.equal(restoredReviewer.avatarShape, "legacy-avatar-alias");
  assert.equal("avatarExpression" in restoredReviewer, false);
  assert.equal("avatarAccessory" in restoredReviewer, false);
  assert.equal("avatarAccessories" in restoredReviewer, false);
  const restored = imported.importedRooms[0].room;
  assert.deepEqual(restored.members, [author.id, reviewer.id]);
  assert.equal(restored.mode, "manual");
  assert.equal(restored.maxReplies, 2);
  assert.deepEqual(restored.seal, seal);
  assert.equal(target.bots.getProxyUrl(author.id), undefined);
  assert.equal(apply(target).importedRooms[0].added, 0);
  assert.equal(target.rooms.entries(restored.id).length, 1);
  assert.equal(target.bots.getMessages(author.id).length, 1);
  assert.equal(apply(source).importedRooms[0].added, 0);
});
