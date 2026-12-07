// BX-R05 回归：rooms/ 里只要有一个「合法 JSON 但不是对象」的 meta（如 `null`，同步盘/手工清空留下），
// migrateRoomsIntoProjects 在 `meta.projectId` 处抛 TypeError，整个迁移被 migrateRoomsOnStartup 吞掉——
// 其它所有群聊都不会被归入项目（每次启动都一样），只留一行 console.warn。注释写的是「unreadable meta is left for Rooms to report」，
// 但只防住了 JSON.parse 失败，没防住非对象。回归测试（iter-1203 会话层修复前在 2502c76 上失败）。合成数据，不调用任何模型。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ProjectStore } from "../src/projects.ts";
import { migrateRoomsIntoProjects, MIGRATED_PROJECT_ID } from "../src/room-migration.ts";

test("BX-R05 one non-object room meta must not stop every other room from being migrated", () => {
  const home = mkdtempSync(join(tmpdir(), "bx-r05-"));
  mkdirSync(join(home, "rooms"), { recursive: true });
  writeFileSync(join(home, "rooms", "r0-junk.json"), "null");
  const good = { id: "r1-good", title: "老群聊", members: ["a", "b"], sessions: {}, created: 1 };
  writeFileSync(join(home, "rooms", "r1-good.json"), JSON.stringify(good));
  const projects = new ProjectStore(home);
  let threw: string | undefined;
  try { migrateRoomsIntoProjects(home, projects); } catch (e) { threw = (e as Error).message; }
  const after = JSON.parse(readFileSync(join(home, "rooms", "r1-good.json"), "utf8"));
  assert.deepEqual({ threw, projectId: after.projectId }, { threw: undefined, projectId: MIGRATED_PROJECT_ID });
});
