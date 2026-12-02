import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { BotRegistry, PLATFORM_BOT_PRESETS, WorkspaceVault, detectLocalHermes } from "../src/bots.ts";
import { parseFinalDeliverable } from "../src/rooms.ts";
import { SlackSocketAdapter } from "../src/channels/slack-socket.ts";
import { tempHome } from "./helpers.ts";

test("BotRegistry keeps Code roles out of the Bot roster, provides seven presets and detects Hermes", (t) => {
  const dirs = tempHome([
    { id: "coder", name: "码匠", persona: "资深工程助手", runtime: "chat", accounts: [{ id: "a", use: "*" }] },
    { id: "scholar", name: "学者", persona: "严谨研究助手", runtime: "chat", accounts: [{ id: "a", use: "*" }] },
  ]);
  t.after(() => rmSync(dirs.home, { recursive: true, force: true }));

  const hermesDir = join(dirs.home, ".hermes");
  mkdirSync(hermesDir, { recursive: true });
  writeFileSync(join(hermesDir, "config.json"), JSON.stringify({ apiBase: "http://127.0.0.1:9911" }));

  const detected = detectLocalHermes(dirs.home);
  assert.equal(detected?.apiBase, "http://127.0.0.1:9911");

  assert.equal(PLATFORM_BOT_PRESETS.length, 7);
  for (const id of ["hark", "muse", "dot", "grok", "antigravity-web", "hermes", "cue"]) {
    assert.ok(PLATFORM_BOT_PRESETS.some((p) => p.presetId === id), `missing preset ${id}`);
  }

  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  t.after(() => crane.close());

  assert.deepEqual(crane.bots.list(), []);
  assert.equal(crane.agent("coder").role.name, "码匠");
  assert.equal(crane.agent("scholar").role.name, "学者");

  const muse = crane.bots.create({ presetId: "muse", name: "Muse Work", proxyUrl: "socks5h://u:secret@127.0.0.1:1080" });
  assert.equal(muse.partition, `persist:crane-bot-${muse.id}`);
  assert.equal(muse.hasProxy, true);
  assert.equal(muse.proxyLabel?.includes("secret"), false, "Proxy credentials must stay masked in views");
  assert.equal(crane.bots.getProxyUrl(muse.id), "socks5h://u:secret@127.0.0.1:1080");

  const hermesBot = crane.bots.create({ presetId: "hermes" });
  assert.equal(hermesBot.transport, "native");
  assert.equal(hermesBot.hermesDetected?.apiBase, "http://127.0.0.1:9911");
});

test("WorkspaceVault blocks traversal and sensitive files (.env, .ssh, *.pem) while allowing Canvas reads", (t) => {
  const root = mkdtempSync(join(tmpdir(), "crane-vault-"));
  const docs = join(root, "docs");
  const ssh = join(docs, ".ssh");
  mkdirSync(ssh, { recursive: true });
  writeFileSync(join(docs, "spec.md"), "# Spec\nHello Canvas");
  writeFileSync(join(docs, ".env"), "SECRET=123");
  writeFileSync(join(docs, "private.pem"), "-----BEGIN KEY-----");
  writeFileSync(join(ssh, "id_rsa"), "PRIVATE");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const vault = new WorkspaceVault(join(root, "home"));
  const mount = vault.addMount(docs, "Docs");

  const entries = vault.listEntries(mount.id);
  assert.deepEqual(entries.map((e) => e.name), ["spec.md"]);
  const content = vault.readFile(mount.id, "spec.md");
  assert.equal("text" in content ? content.text : "", "# Spec\nHello Canvas");

  assert.throws(() => vault.readFile(mount.id, ".env"), /Access denied/);
  assert.throws(() => vault.readFile(mount.id, "private.pem"), /Access denied/);
  assert.throws(() => vault.readFile(mount.id, ".ssh/id_rsa"), /Access denied/);
  assert.throws(() => vault.readFile(mount.id, "../outside.txt"), /escapes vault root/);
});

test("Rooms [FINAL] consensus deliverable seal parses and persists cleanly", (t) => {
  const dirs = tempHome([
    { id: "coder", name: "码匠", persona: "coder", runtime: "chat", accounts: [{ id: "a", use: "*" }] },
    { id: "scholar", name: "学者", persona: "scholar", runtime: "chat", accounts: [{ id: "a", use: "*" }] },
  ]);
  t.after(() => rmSync(dirs.home, { recursive: true, force: true }));

  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  t.after(() => crane.close());

  const parsed = parseFinalDeliverable("讨论如下\n[FINAL] 最终架构方案\n采用 SQLite WAL + Worktree");
  assert.equal(parsed?.title, "最终架构方案");
  assert.match(parsed?.content ?? "", /SQLite WAL/);

  const room = crane.rooms.create(["coder", "scholar"], "技术评审房");
  const seal = crane.rooms.sealDeliverable(room.id, {
    from: "scholar",
    title: "架构共识定稿",
    content: "采用 Scheme B 并附压测报告",
  });
  assert.equal(seal.from, "scholar");
  assert.equal(crane.rooms.get(room.id).seal?.id, seal.id);
});

test("SlackSocketAdapter acknowledges envelopes and dispatches messages and block actions", async () => {
  const sent: string[] = [];
  const adapter = new SlackSocketAdapter({ token: "xapp-test|xoxb-test" });
  (adapter as any).ws = { readyState: 1, send: (d: string) => sent.push(d) };

  const msgs: any[] = [];
  const acts: any[] = [];
  (adapter as any).handlers = {
    onMessage: (m: any) => msgs.push(m),
    onAction: (a: any) => acts.push(a),
    onState: () => {},
  };

  await adapter.handleEnvelope(JSON.stringify({
    envelope_id: "env-1",
    type: "events_api",
    payload: { event: { channel: "C1", user: "U1", text: "<@BOT> hello room", channel_type: "channel" } },
  }));
  assert.equal(sent.length, 1);
  assert.equal(JSON.parse(sent[0]).envelope_id, "env-1");
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].dm, false);

  await adapter.handleEnvelope(JSON.stringify({
    envelope_id: "env-2",
    type: "interactive",
    payload: { type: "block_actions", channel: { id: "C1" }, user: { id: "U1" }, actions: [{ action_id: "approve_once", value: "once:req-9" }] },
  }));
  assert.equal(acts.length, 1);
  assert.equal(acts[0].requestId, "req-9");
  assert.equal(acts[0].choice, "once");
});
