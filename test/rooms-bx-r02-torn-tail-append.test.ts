// BX-R02 回归：rooms/<id>.jsonl 末行被撕裂（崩溃/断电/磁盘满，半行无换行）后，Rooms.append 直接 appendFileSync，
// 下一条记录被接在半行后面，两条合成一行无法解析——重启后这条新消息静默消失，且它的 id 会被下一条复用。
// 项目里已有 src/fs/append-line.ts appendJsonlText 专门处理这个问题，rooms.ts 没用。回归测试（iter-1203 会话层修复前在 2502c76 上失败）。
// 合成数据，本机，不调用任何模型。
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { tempHome } from "./helpers.ts";

const role = (id: string) => ({ id, name: id, persona: "测试", runtime: "chat", tools: [], snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", model: "m", apiKey: "local-test-key" }] });

test("BX-R02 an entry appended after a torn transcript tail survives a restart", async () => {
  const dirs = tempHome([role("writer"), role("editor")]);
  let crane = new Crane(dirs);
  const room = crane.rooms.create(["writer", "editor"], "撕裂尾行");
  (crane.rooms as any).append(room.id, { from: "user", text: "第一句" });
  (crane.rooms as any).append(room.id, { from: "user", text: "第二句" });
  await crane.close();

  // crash while writing entry 3: half a line, no trailing newline
  appendFileSync(join(dirs.home, "rooms", `${room.id}.jsonl`), '{"id":3,"ts":1,"from":"writer","text":"写到一半');

  crane = new Crane(dirs);
  assert.deepEqual(crane.rooms.entries(room.id).map((e) => e.text), ["第一句", "第二句"], "torn line is skipped on read");
  (crane.rooms as any).append(room.id, { from: "user", text: "重启后的第三句" });
  await crane.close();

  crane = new Crane(dirs);
  try {
    const texts = crane.rooms.entries(room.id).map((e) => e.text);
    assert.deepEqual(texts, ["第一句", "第二句", "重启后的第三句"], `after restart: ${JSON.stringify(texts)}`);
  } finally { await crane.close(); }
});
