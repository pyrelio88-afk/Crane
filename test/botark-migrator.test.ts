import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BotAccountStore } from "../src/bot-accounts.ts";
import { applyBotArkDiscovery, discoverBotArkData } from "../src/botark-migrator.ts";
import { Crane } from "../src/engine.ts";

const workspaceKey = Buffer.from("_file://\0\x01bothub-workspace-v1");
const roomsKey = Buffer.from("_file://\0\x01botark-collaboration-rooms");
const blockSize = 32_768;

function size(value: number) {
  const bytes: number[] = [];
  while (value > 127) {
    bytes.push((value & 0x7f) | 0x80);
    value >>>= 7;
  }
  bytes.push(value);
  return Buffer.from(bytes);
}

function field(bytes: Buffer) {
  return Buffer.concat([size(bytes.length), bytes]);
}

function state(value: unknown) {
  return Buffer.concat([Buffer.from([0]), Buffer.from(JSON.stringify({ state: value }), "utf16le")]);
}

function batch(sequence: bigint, operations: Array<{ key: Buffer; val?: Buffer }>): Buffer {
  const header = Buffer.alloc(12);
  header.writeBigUInt64LE(sequence, 0);
  header.writeUInt32LE(operations.length, 8);
  return Buffer.concat([header, ...operations.map(({ key, val }) =>
    Buffer.concat([Buffer.from([val ? 1 : 0]), field(key), ...(val ? [field(val)] : [])]))]);
}

function physical(type: number, data: Buffer) {
  let crc = 0xffffffff;
  for (const byte of Buffer.concat([Buffer.from([type]), data])) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0x82f63b78 : 0);
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  const head = Buffer.alloc(7);
  head.writeUInt32LE((((crc >>> 15) | (crc << 17)) + 0xa282ead8) >>> 0, 0);
  head.writeUInt16LE(data.length, 4);
  head[6] = type;
  return Buffer.concat([head, data]);
}

function log(...batches: Buffer[]) {
  const fragments: Buffer[] = [];
  let used = 0;
  for (const bytes of batches) {
    for (let offset = 0; offset < bytes.length;) {
      const unused = blockSize - used;
      if (unused <= 7) {
        fragments.push(Buffer.alloc(unused));
        used = 0;
      }
      const length = Math.min(bytes.length - offset, blockSize - used - 7);
      const last = offset + length === bytes.length;
      const type = offset === 0 ? (last ? 1 : 2) : (last ? 4 : 3);
      const fragment = physical(type, bytes.subarray(offset, offset + length));
      fragments.push(fragment);
      used = (used + fragment.length) % blockSize;
      offset += length;
    }
  }
  return Buffer.concat(fragments);
}

function fixture() {
  const temp = mkdtempSync(join(tmpdir(), "crane-botark-wal-"));
  const source = join(temp, "botark");
  const leveldb = join(source, "Local Storage", "leveldb");
  mkdirSync(leveldb, { recursive: true });
  return { temp, source, leveldb, remove: () => rmSync(temp, { recursive: true, force: true }) };
}

test("BotArk discovers current complete WAL snapshots and applies tombstones across compacted logs", (t) => {
  const { temp, source, leveldb, remove } = fixture();
  t.after(remove);
  const message = "本地多分片历史".repeat(9000);
  const snapshot = state({
    bots: [{ id: "current", name: "Crane", platformId: "grok", messages: [{ id: "m1", role: "assistant", text: message, createdAt: 1 }] }],
  });
  writeFileSync(join(source, "bothub-workspace-v1.json"), JSON.stringify({ bots: [{ id: "fallback", name: "Fallback" }] }));
  writeFileSync(join(leveldb, "CURRENT"), "MANIFEST-000001\n");
  writeFileSync(join(leveldb, "MANIFEST-000001"), log(Buffer.from([2, 10])));
  const obsolete = batch(200n, [{ key: workspaceKey, val: state({ bots: [{ id: "obsolete", name: "Obsolete" }] }) }]);
  writeFileSync(join(leveldb, "000009.log"), log(obsolete));
  const newer = batch(103n, [{ key: workspaceKey, val: state({ bots: [{ id: "uncommitted", name: "Partial" }] }) }]);
  writeFileSync(join(leveldb, "000010.log"), log(
    batch(100n, [{ key: workspaceKey, val: snapshot }, { key: roomsKey, val: state({ rooms: [{ id: "room_1", name: "Room", members: [{ botId: "current" }] }] }) }]),
    newer,
  ).subarray(0, -1));
  const found = discoverBotArkData({ userHome: temp, bothubDir: source });
  assert.equal(found.bots[0]?.id, "current");
  assert.equal(found.bots[0]?.messages[0]?.text, message);
  assert.deepEqual(found.rooms[0]?.botIds, ["current"]);

  const invalidChecksum = log(newer);
  invalidChecksum[0] ^= 1;
  writeFileSync(join(leveldb, "000011.log"), invalidChecksum);
  assert.equal(discoverBotArkData({ userHome: temp, bothubDir: source }).bots[0]?.id, "current");
  writeFileSync(join(leveldb, "000012.log"), log(batch(104n, [{ key: workspaceKey }, { key: roomsKey }])));
  const deleted = discoverBotArkData({ userHome: temp, bothubDir: source });
  assert.deepEqual(deleted.bots, []);
  assert.deepEqual(deleted.rooms, []);
});

test("BotArk refresh is source-scoped, idempotent, and preserves local memory and directory grants", (t) => {
  const { temp, source, leveldb, remove } = fixture();
  const crane = new Crane({ home: join(temp, "crane"), userHome: temp });
  t.after(() => { crane.close(); remove(); });
  const vaultRoot = join(temp, "trusted");
  const untrustedRoot = join(temp, "untrusted");
  mkdirSync(vaultRoot);
  mkdirSync(untrustedRoot);
  writeFileSync(join(vaultRoot, "note.txt"), "fixture");
  writeFileSync(join(source, "mcp-registry.json"), JSON.stringify({
    trustedDirectories: { [vaultRoot]: { realpath: vaultRoot } },
    scopes: { "room_1": { directory: vaultRoot }, "bot-unrelated": { directory: untrustedRoot } },
  }));
  const original = crane.bots.create({ id: "bot-real", name: "Old", presetId: "hark", migratedFrom: "botark" });
  crane.bots.appendMessages(original.id, [{ id: "old-message", type: "assistant", text: "old imported message", ts: 1 }]);
  crane.botMemory(original.id).remember("Existing local note");
  const roomHistory = state({ rooms: [{ id: "room_1", name: "Restored Room", members: [{ botId: original.id }], messages: [
    { id: "room-message", authorBotId: original.id, text: "room history", createdAt: 3 },
  ] }] });
  writeFileSync(join(leveldb, "000003.log"), log(batch(1n, [
    { key: workspaceKey, val: state({
      bots: [{ id: original.id, name: "Fresh", platformId: "hark", groupId: "group", avatarColor: "red", notes: "BotArk source note", memory: ["not active memory"] },
        { id: "bot-unrelated", name: "Unrelated", platformId: "grok" }],
      groups: [{ id: "group", name: "Research" }],
      messages: { [original.id]: [{ id: "old-message", role: "assistant", text: "old imported message", createdAt: 1 },
        { id: "new-message", role: "user", text: "new imported message", createdAt: 2 }] },
    }) },
    { key: roomsKey, val: roomHistory },
  ])));
  const discovered = discoverBotArkData({ userHome: temp, bothubDir: source });
  const applied = applyBotArkDiscovery(discovered, crane.bots, crane.rooms, crane.workspaceVault, true);
  assert.equal(applied.updatedBots[0]?.id, original.id);
  assert.equal(applied.importedMessages, 1);
  assert.equal(applied.importedRooms[0]?.added, 1);
  assert.equal(applied.importedMounts.length, 1);
  const mountId = applied.importedMounts[0].id;
  assert.deepEqual(applied.importedRooms[0]?.room.vaultMountIds, [mountId]);
  assert.deepEqual(crane.workspaceVault.listEntries(mountId).map((entry) => entry.name), ["note.txt"]);
  assert.equal(crane.bots.get(original.id)?.vaultMountIds, undefined);
  assert.equal(crane.bots.get("bot-unrelated")?.vaultMountIds, undefined);
  assert.equal(crane.bots.get(original.id)?.group, "Research");
  assert.equal(crane.bots.get(original.id)?.avatarColor, "red");
  assert.equal(crane.bots.get(original.id)?.botArkNotes, "BotArk source note");
  assert.match(crane.botMemory(original.id).notes(), /Existing local note/);
  assert.doesNotMatch(crane.botMemory(original.id).notes(), /BotArk|not active memory/);
  assert.equal(crane.bots.getBotArkSourceDirectory(original.id), source);
  assert.equal("botArkSourceDirectory" in crane.bots.get(original.id)!, false);
  assert.deepEqual(crane.bots.getMessages(original.id).map((entry) => entry.origin), ["botark", "botark"]);

  const again = applyBotArkDiscovery(discovered, crane.bots, crane.rooms, crane.workspaceVault, true);
  assert.equal(again.importedMessages + again.importedRooms[0].added + again.importedMounts.length + again.updatedBots.length, 0);
  const attempt = applyBotArkDiscovery({ ...discovered, bothubDir: join(temp, "another-source") },
    crane.bots, crane.rooms, crane.workspaceVault, false, "botark", undefined, original.id);
  assert.equal(attempt.botIdsByExternal.size, 0);
  assert.equal(attempt.importedRooms.length, 0);
  const other = applyBotArkDiscovery({ ...discovered, bots: [discovered.bots[1]] },
    crane.bots, crane.rooms, crane.workspaceVault, false, "botark", undefined, original.id);
  assert.equal(other.botIdsByExternal.size, 0);
});

test("BotArk accounts are metadata-only until Crane checks its own partition", (t) => {
  const { temp, remove } = fixture();
  t.after(remove);
  const accounts = new BotAccountStore(temp);
  const profile = [{ id: "external", platformId: "grok", displayName: "Local account", status: "online", partitionExists: true }];
  assert.equal(accounts.importDiscovered(profile, new Map([["external", ["bot1"]]])).added, 1);
  const account = accounts.list()[0];
  assert.equal(account.status, "unknown");
  assert.equal(accounts.hasCredential(account.id), false);
  const reconnect = accounts.beginLogin({ platformId: "grok", accountId: account.id });
  assert.equal(reconnect.partition, account.partition);
  assert.equal(reconnect.account.id, account.id);
  assert.equal(accounts.list().length, 1);
  assert.equal(accounts.cancelLogin(account.id), false);
  assert.throws(() => accounts.beginLogin({ platformId: "dot", accountId: account.id }), /平台不匹配/);
  assert.equal(accounts.importDiscovered(profile, new Map([["external", ["bot2"]]])).updated, 1);
  assert.deepEqual(accounts.get(account.id)?.botIds, ["bot1", "bot2"]);
  accounts.completeLogin(account.id);
  accounts.importDiscovered(profile);
  assert.equal(new BotAccountStore(temp).get(account.id)?.status, "signed-in");

  writeFileSync(accounts.file, JSON.stringify({ accounts: [{ ...account, status: "signed-in", lastCheckedAt: undefined }] }));
  assert.equal(new BotAccountStore(temp).get(account.id)?.status, "unknown");
});
