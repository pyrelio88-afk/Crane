// R2a (ADR-0007): the unified sidebar files Bot conversations and rooms under projects with optional fields only.
// Old data (no projectId / pinned / forkedFrom, crane:/hebao:/botark: avatar prefixes) must load unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotRegistry } from "../src/bots.ts";
import { applyFiling } from "../src/filing.ts";
import { Crane } from "../src/engine.ts";
import { tempHome } from "./helpers.ts";

const freshHome = () => mkdtempSync(join(tmpdir(), "crane-r2a-"));

const LEGACY_BOTS = [
  { id: "legacy-crane", kind: "platform", presetId: "grok", name: "旧 Crane 头像", avatar: "crane:blob:blue", transport: "webview", partition: "x", pinned: true, createdAt: 1, updatedAt: 2 },
  { id: "legacy-hebao", kind: "platform", presetId: "dot", name: "旧荷包头像", avatar: "hebao:squircle:yellow", transport: "webview", partition: "x", createdAt: 1, updatedAt: 2 },
  { id: "legacy-botark", kind: "platform", presetId: "cue", name: "旧 BotArk 头像", avatar: "botark:star:orange", avatarAccessory: "crown", transport: "webview", partition: "x", group: "工作", createdAt: 1, updatedAt: 2 },
];

test("old bots.json and sessions.json (crane:/hebao:/botark: prefixes, no filing fields) load unchanged", (t) => {
  const home = freshHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, "bots.json"), JSON.stringify({ version: 1, bots: LEGACY_BOTS }));
  mkdirSync(join(home, "bot-sessions"), { recursive: true });
  writeFileSync(join(home, "bot-sessions", "sessions.json"), JSON.stringify({ version: 1, sessions: {
    "legacy-hebao": [{ id: "sub-old", botId: "legacy-hebao", title: "旧派生会话", scope: "session:sub-old", createdAt: 5, updatedAt: 6 }],
  } }));
  const reg = new BotRegistry(home, { userHome: home });
  const list = reg.list();
  assert.deepEqual(list.map((bot) => bot.avatar).sort(), ["botark:star:orange", "crane:blob:blue", "hebao:squircle:yellow"]);
  for (const bot of list) {
    assert.equal(bot.projectId, undefined, `${bot.id}: no projectId invented`);
  }
  assert.equal(reg.get("legacy-crane")?.pinned, true, "existing pinned flag kept");
  assert.equal(reg.get("legacy-botark")?.avatarAccessory, "crown", "single legacy accessory field still read");
  const [session] = reg.listSessions("legacy-hebao");
  assert.deepEqual(session, { id: "sub-old", botId: "legacy-hebao", title: "旧派生会话", scope: "session:sub-old", createdAt: 5, updatedAt: 6 },
    "an old session record reads back with exactly its old fields");
});

test("Bot main conversation and derived sessions take projectId / pinned, persist them and clear them with null / false", (t) => {
  const home = freshHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, "bots.json"), JSON.stringify({ version: 1, bots: LEGACY_BOTS }));
  const reg = new BotRegistry(home, { userHome: home });
  reg.update("legacy-hebao", { projectId: "proj-1" });
  const session = reg.createSession("legacy-hebao", { title: "整理需求" });
  reg.updateSession("legacy-hebao", session.id, { projectId: "proj-1", pinned: true });

  const again = new BotRegistry(home, { userHome: home });
  assert.equal(again.get("legacy-hebao")?.projectId, "proj-1");
  assert.equal(again.get("legacy-hebao")?.avatar, "hebao:squircle:yellow", "filing does not touch the avatar spec");
  assert.deepEqual(again.getSession("legacy-hebao", session.id)?.projectId, "proj-1");
  assert.equal(again.getSession("legacy-hebao", session.id)?.pinned, true);

  again.update("legacy-hebao", { projectId: null });
  again.updateSession("legacy-hebao", session.id, { projectId: null, pinned: false });
  const stored = JSON.parse(readFileSync(join(home, "bots.json"), "utf8")).bots.find((bot: any) => bot.id === "legacy-hebao");
  assert.equal("projectId" in stored, false, "cleared field is removed, not stored as null");
  const index = JSON.parse(readFileSync(join(home, "bot-sessions", "sessions.json"), "utf8"));
  const rec = index.sessions["legacy-hebao"].find((item: any) => item.id === session.id);
  assert.equal("projectId" in rec || "pinned" in rec, false, "cleared session fields are removed");
  assert.throws(() => again.updateSession("legacy-hebao", "sub-missing", { pinned: true }), /No such bot session/);
});

test("applyFiling validates: ids are strings, pinned is boolean, empty string clears", () => {
  const target: { projectId?: string; pinned?: boolean } = { projectId: "a", pinned: true };
  assert.throws(() => applyFiling(target, { projectId: 42 }), /projectId/);
  assert.throws(() => applyFiling(target, { projectId: " padded " }), /projectId/);
  assert.throws(() => applyFiling(target, { pinned: "yes" }), /pinned/);
  applyFiling(target, { projectId: "" });
  assert.deepEqual(target, { pinned: true });
  applyFiling(target, {});
  assert.deepEqual(target, { pinned: true }, "absent fields change nothing");
});

test("rooms: old meta without filing fields reads; pinned / projectId round-trip; forkedFrom from disk is kept", async (t) => {
  const { home, rolesDir } = tempHome([
    { id: "coder", name: "码匠", persona: "x", runtime: "chat", accounts: [] },
    { id: "writer", name: "文书", persona: "x", runtime: "chat", accounts: [] },
  ] as any);
  const crane = new Crane({ home, rolesDir });
  t.after(async () => { await crane.close(); });
  const dir = join(home, "rooms");
  mkdirSync(dir, { recursive: true });
  // An R1-era room file, written exactly as the old code wrote it.
  writeFileSync(join(dir, "r1-old.json"), JSON.stringify({ id: "r1-old", title: "旧群聊", members: ["coder", "writer"], sessions: {}, created: 10 }));
  const [old] = crane.rooms.list().filter((room) => room.id === "r1-old");
  assert.equal(old.title, "旧群聊");
  assert.equal(old.pinned, undefined);
  assert.equal(old.forkedFrom, undefined);

  const updated = crane.rooms.update("r1-old", { pinned: true, projectId: "proj-1" });
  assert.equal(updated.pinned, true);
  assert.equal(updated.projectId, "proj-1");
  assert.deepEqual(updated.members, ["coder", "writer"], "members untouched");
  crane.rooms.update("r1-old", { pinned: false, projectId: null });
  const raw = JSON.parse(readFileSync(join(dir, "r1-old.json"), "utf8"));
  assert.deepEqual(Object.keys(raw).sort(), ["created", "id", "members", "sessions", "title"], "back to the old shape");

  writeFileSync(join(dir, "r2-fork.json"), JSON.stringify({ id: "r2-fork", title: "派生群聊", members: ["coder", "writer"], sessions: {}, created: 11,
    forkedFrom: { kind: "bot-session", id: "sub-1", botId: "b1", uptoTs: 9 } }));
  assert.deepEqual(crane.rooms.get("r2-fork").forkedFrom, { kind: "bot-session", id: "sub-1", botId: "b1", uptoTs: 9 });
  assert.throws(() => crane.rooms.update("r2-fork", { pinned: "x" as any }), /pinned/);
});
