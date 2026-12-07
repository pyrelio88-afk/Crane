// BX-R11 回归：Rooms.remove 先把 <id>.jsonl 挪进回收区、再挪 <id>.json；第二步失败（Windows 杀软/同步盘对 meta 的短暂
// EPERM/EBUSY 锁——writeJsonAtomic 对此有重试，remove 没有；或回收区里已有同名项）时第一步不回滚：
// 群聊仍在列表里，但记录已不在 rooms/ 下——打开显示空白，下一条消息 id 从 1 开始写进新 jsonl；restore 又因 meta 不在回收区返回 404，
// 原记录只能手工找回。这里用「回收区里已有同名目录」让第二步 rename 确定性失败。回归测试（iter-1203 会话层修复前在 2502c76 上失败）。合成数据，不调用任何模型。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { tempHome } from "./helpers.ts";

const role = (id: string) => ({ id, name: id, persona: "测试", runtime: "chat", tools: [], snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", model: "m", apiKey: "local-test-key" }] });

test("BX-R11 a delete that fails half way leaves the room whole (transcript and meta together)", async (t) => {
  const dirs = tempHome([role("writer"), role("editor")]);
  const crane = new Crane(dirs);
  t.after(() => crane.close());
  const room = crane.rooms.create(["writer", "editor"], "删一半");
  (crane.rooms as any).append(room.id, { from: "user", text: "重要记录" });
  mkdirSync(join(dirs.home, "rooms-trash", `${room.id}.json`, "x"), { recursive: true }); // meta rename will fail
  writeFileSync(join(dirs.home, "rooms-trash", `${room.id}.json`, "x", "f"), "");
  assert.throws(() => crane.rooms.remove(room.id));
  const live = existsSync(join(dirs.home, "rooms", `${room.id}.json`));
  const transcriptHere = existsSync(join(dirs.home, "rooms", `${room.id}.jsonl`));
  assert.deepEqual({ live, transcriptHere, shown: crane.rooms.entries(room.id).map((e) => e.text) },
    { live: true, transcriptHere: true, shown: ["重要记录"] });
});
