// iter-1203 补漏 C：群聊并入项目的回滚有了 CLI 入口 `crane rooms rollback-migration`。
// 回滚后自动写入「不再迁移」标记（state/rooms-migration-off.json），下次启动不会再把会话归到项目；
// `crane rooms migrate` 撤掉标记并重新归档；CRANE_NO_ROOM_MIGRATION=1 仍然有效。运行中的 Crane（持有 home 租约）时拒绝执行。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { acquireHomeLease } from "../src/home-lease.ts";
import { MIGRATED_PROJECT_ID, migrateRoomsOnStartup, roomMigrationDisabled } from "../src/room-migration.ts";
import { tempHome } from "./helpers.ts";

const CLI = join(import.meta.dirname, "..", "src", "cli.ts");
const role = (id: string) => ({ id, name: id, persona: "p", runtime: "chat", accounts: [{ id: "a", provider: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKeyEnv: "RRC_KEY" }] });

function runCli(args: string[], home: string, env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const clean = { ...process.env };
  delete clean.CRANE_NO_ROOM_MIGRATION;
  return new Promise((resolve) => {
    execFile(process.execPath, ["--experimental-strip-types", "--no-warnings", CLI, ...args], { env: { ...clean, CRANE_HOME: home, ...env }, timeout: 20_000 },
      (err, stdout, stderr) => resolve({ code: err ? ((err as any).code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }));
  });
}
const snapshot = (home: string) => Object.fromEntries(readdirSync(join(home, "rooms")).filter((f) => f.endsWith(".json")).sort().map((f) => [f, readFileSync(join(home, "rooms", f), "utf8")]));

/** A home with two loose rooms (written before the migration existed), then one start that migrated them. */
async function migratedHome(t: TestContext) {
  const dirs = tempHome([role("coder"), role("writer")]);
  t.after(() => rmSync(dirs.home, { recursive: true, force: true }));
  const prev = process.env.CRANE_NO_ROOM_MIGRATION;
  process.env.CRANE_NO_ROOM_MIGRATION = "1"; // build the pre-migration home without migrating it
  const old = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  const ids = [old.rooms.create(["coder", "writer"], "老群聊一").id, old.rooms.create(["coder", "writer"], "老群聊二").id];
  await old.close();
  if (prev === undefined) delete process.env.CRANE_NO_ROOM_MIGRATION; else process.env.CRANE_NO_ROOM_MIGRATION = prev;
  const original = snapshot(dirs.home);
  const first = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  assert.equal(first.rooms.get(ids[0]).projectId, MIGRATED_PROJECT_ID, "precondition: the start migrated them");
  await first.close();
  return { ...dirs, ids, original };
}

test("crane rooms rollback-migration restores every meta and writes the off mark, so the next start does not migrate again", async (t) => {
  const { home, rolesDir, ids, original } = await migratedHome(t);
  const res = await runCli(["rooms", "rollback-migration"], home);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /Restored 2 room meta file/);
  assert.deepEqual(snapshot(home), original, "rooms/ is byte-identical to before the migration");
  assert.ok(existsSync(join(home, "state", "rooms-migration-off.json")), "the off mark is written by the rollback itself");
  assert.equal(existsSync(join(home, "state", "rooms-into-projects.json")), false, "the migration record is gone");
  assert.equal(roomMigrationDisabled(home), true);

  const status = await runCli(["rooms", "migration-status"], home);
  assert.match(status.stdout, /startup migration off \(rolled back\)/);

  // No CRANE_NO_ROOM_MIGRATION in this process or the CLI's: the mark alone keeps the next start from migrating.
  assert.equal(process.env.CRANE_NO_ROOM_MIGRATION, undefined);
  const next = new Crane({ home, rolesDir, userHome: home });
  t.after(() => next.close());
  assert.deepEqual(snapshot(home), original, "a start after the rollback leaves the rooms as they were");
  assert.equal(next.rooms.get(ids[0]).projectId, undefined);
  assert.equal(next.projects.get(MIGRATED_PROJECT_ID), undefined, "and does not recreate the default project");
});

test("crane rooms migrate lifts the off mark and files the rooms again", async (t) => {
  const { home, ids } = await migratedHome(t);
  assert.equal((await runCli(["rooms", "rollback-migration"], home)).code, 0);
  const res = await runCli(["rooms", "migrate"], home);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /Filed 2 room\(s\) under projects/);
  assert.equal(existsSync(join(home, "state", "rooms-migration-off.json")), false);
  assert.equal(JSON.parse(readFileSync(join(home, "rooms", `${ids[0]}.json`), "utf8")).projectId, MIGRATED_PROJECT_ID);
  assert.match((await runCli(["rooms", "migration-status"], home)).stdout, /2 room\(s\) migrated; startup migration on/);
});

test("the CLI refuses while Crane holds the home, and CRANE_NO_ROOM_MIGRATION=1 still turns the startup migration off", async (t) => {
  const { home } = await migratedHome(t);
  const migrated = snapshot(home);
  const release = acquireHomeLease(home); // stands in for a running `crane serve`
  const busy = await runCli(["rooms", "rollback-migration"], home);
  release();
  assert.notEqual(busy.code, 0);
  assert.match(busy.stderr, /already in use/);
  assert.deepEqual(snapshot(home), migrated, "nothing was rolled back");
  assert.equal(existsSync(join(home, "state", "rooms-migration-off.json")), false, "and no off mark was written");
  assert.match((await runCli(["rooms", "nope"], home)).stderr, /usage: crane rooms rollback-migration/);

  // Env switch (kept for compatibility): a fresh unfiled room stays unfiled on start while it is set.
  const fresh = join(home, "rooms", "room-env-check.json");
  mkdirSync(join(home, "rooms"), { recursive: true });
  const raw = JSON.parse(readFileSync(join(home, "rooms", Object.keys(migrated)[0]), "utf8"));
  const { projectId: _p, migratedFrom: _m, ...loose } = raw;
  (await import("node:fs")).writeFileSync(fresh, JSON.stringify({ ...loose, id: "room-env-check" }));
  const prev = process.env.CRANE_NO_ROOM_MIGRATION;
  process.env.CRANE_NO_ROOM_MIGRATION = "1";
  try {
    assert.equal(roomMigrationDisabled(home), true);
    const { ProjectStore } = await import("../src/projects.ts");
    migrateRoomsOnStartup(home, new ProjectStore(home));
    assert.equal(JSON.parse(readFileSync(fresh, "utf8")).projectId, undefined, "env set → not filed");
  } finally { if (prev === undefined) delete process.env.CRANE_NO_ROOM_MIGRATION; else process.env.CRANE_NO_ROOM_MIGRATION = prev; }
  assert.match((await runCli(["rooms", "migration-status"], home, { CRANE_NO_ROOM_MIGRATION: "1" })).stdout, /off \(CRANE_NO_ROOM_MIGRATION=1\)/);
});
