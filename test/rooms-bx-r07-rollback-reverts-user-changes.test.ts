// BX-R07 回归：rollbackRoomsIntoProjects 用迁移前的备份「逐字节」覆盖 meta，迁移之后用户做的一切都被抹掉：
// 改名、新加成员、成员会话映射 sessions（成员丢失上下文、下一轮新开会话）、FINAL 封存 seal、memberCompute、pinned……
// 记录（jsonl）还在，但 meta 回到旧状态，seal 指向的条目失去封存。回滚本意只是撤掉 projectId/migratedFrom。
// 回归测试（iter-1203 会话层修复前在 2502c76 上失败）。合成数据，不调用任何模型。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ProjectStore } from "../src/projects.ts";
import { migrateRoomsIntoProjects, rollbackRoomsIntoProjects } from "../src/room-migration.ts";

test("BX-R07 rollback undoes the migration only, not what the user changed afterwards", () => {
  const home = mkdtempSync(join(tmpdir(), "bx-r07-"));
  mkdirSync(join(home, "rooms"), { recursive: true });
  const path = join(home, "rooms", "r1-a.json");
  writeFileSync(path, JSON.stringify({ id: "r1-a", title: "老群聊", members: ["a", "b"], sessions: {}, created: 1 }));
  migrateRoomsIntoProjects(home, new ProjectStore(home));
  // days of use after the upgrade (what Rooms.update / speak / seal write)
  const used = JSON.parse(readFileSync(path, "utf8"));
  Object.assign(used, { title: "改过的名字", members: ["a", "b", "c"], sessions: { a: "s-a", c: "s-c" }, pinned: true,
    seal: { id: "seal-9", from: "a", title: "结论", content: "定稿", sealedAt: 2, entryId: 9 } });
  writeFileSync(path, JSON.stringify(used));

  rollbackRoomsIntoProjects(home, new ProjectStore(home));
  const back = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(back.projectId, undefined, "filing undone");
  assert.deepEqual({ title: back.title, members: back.members, sessions: back.sessions, pinned: back.pinned, seal: back.seal?.id },
    { title: "改过的名字", members: ["a", "b", "c"], sessions: { a: "s-a", c: "s-c" }, pinned: true, seal: "seal-9" });
});
