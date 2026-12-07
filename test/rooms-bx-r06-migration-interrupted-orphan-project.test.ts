// BX-R06 回归：迁移在「默认项目已建、meta 已改」之后、「state/rooms-into-projects.json 写入」之前中断（进程被杀/写 marker 失败），
// 下次启动重跑时 ensureMigratedProject 看到项目已存在 → created=false，新 marker 记 projectCreated:false；
// 之后 rollbackRoomsIntoProjects 只在 record.projectCreated 为真时删默认项目 → 「群聊（已迁移）」空项目永久残留。
// 这里用「跑完迁移后删掉 marker」精确构造中断后的磁盘状态。回归测试（iter-1203 会话层修复前在 2502c76 上失败）。合成数据，不调用任何模型。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ProjectStore } from "../src/projects.ts";
import { migrateRoomsIntoProjects, rollbackRoomsIntoProjects, MIGRATED_PROJECT_ID } from "../src/room-migration.ts";

test("BX-R06 rollback after an interrupted migration still removes the default project it created", () => {
  const home = mkdtempSync(join(tmpdir(), "bx-r06-"));
  mkdirSync(join(home, "rooms"), { recursive: true });
  writeFileSync(join(home, "rooms", "r1-a.json"), JSON.stringify({ id: "r1-a", title: "老群聊", members: ["a", "b"], sessions: {}, created: 1 }));
  migrateRoomsIntoProjects(home, new ProjectStore(home));
  rmSync(join(home, "state", "rooms-into-projects.json")); // killed before the marker reached disk
  migrateRoomsIntoProjects(home, new ProjectStore(home)); // next start
  const projects = new ProjectStore(home);
  rollbackRoomsIntoProjects(home, projects);
  assert.equal(projects.get(MIGRATED_PROJECT_ID), undefined, "the empty 「群聊（已迁移）」 project is left behind");
});
