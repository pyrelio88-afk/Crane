// deep-test-3：state/bash-jobs.json、state/scheduler.json 写坏（截断、手改、未知版本）时，修复前被当成空状态、
// 下一次保存直接覆盖，原内容无备份。修复后照 bots.json（store-guard）：先改名为 `<name>.corrupt-<UTC 时间戳>`，
// 再从空状态重建并照常保存；改不了名（读不出来）就只在内存里运行、绝不覆盖原文件。合成数据，临时目录。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GatewayScheduler } from "../src/gateway/scheduler.ts";
import { useJobRegistry } from "../src/tools/bash.ts";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), `state-corrupt-${p}`));
const backups = (dir: string, name: string) => readdirSync(dir).filter((f) => f.startsWith(`${name}.corrupt-`));
const quiet = (t: TestContext) => t.mock.method(console, "error", () => {});
const task = (taskId: string) => ({ taskId, kind: "quota" as const, targetId: "acct", intervalMs: 60_000, run: async () => ({ ok: true }) });

test("scheduler.json 截断：改名为 .corrupt-<时间>，备份是原字节，调度从空状态重建并写出合法文件", (t) => {
  const errors = quiet(t);
  const home = tmp("sched-");
  const first = new GatewayScheduler(home);
  first.register(task("keep-me"));
  const file = join(home, "state", "scheduler.json");
  const original = readFileSync(file, "utf8");
  writeFileSync(file, original.slice(0, original.length - 4));

  const s = new GatewayScheduler(home);
  assert.deepEqual(s.list(), [], "nothing readable to restore");
  const kept = backups(join(home, "state"), "scheduler.json");
  assert.equal(kept.length, 1, "the torn file is kept as a backup");
  assert.match(kept[0], /^scheduler\.json\.corrupt-\d{8}T\d{9}Z$/);
  assert.equal(readFileSync(join(home, "state", kept[0]), "utf8"), original.slice(0, original.length - 4), "the backup holds the original bytes");
  assert.ok(errors.mock.calls.some((c) => String(c.arguments[0]).includes("scheduler.json")), "logged with console.error");

  s.register(task("fresh"));
  const rebuilt = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(rebuilt.version, 1);
  assert.deepEqual(Object.keys(rebuilt.tasks), ["fresh"], "rebuilt from the registrations");
  assert.equal(backups(join(home, "state"), "scheduler.json").length, 1, "the backup is not touched by later saves");
});

test("scheduler.json 不是对象 / 版本未知 / 缺 tasks：都备份后重建，不当成空表覆盖", (t) => {
  quiet(t);
  for (const bad of ["[]", "null", '{"version":2,"tasks":{}}', '{"version":1}', '{"version":1,"tasks":[]}']) {
    const home = tmp("sched-shape-");
    mkdirSync(join(home, "state"));
    const file = join(home, "state", "scheduler.json");
    writeFileSync(file, bad);
    const s = new GatewayScheduler(home);
    const kept = backups(join(home, "state"), "scheduler.json");
    assert.equal(kept.length, 1, `${bad}: backed up`);
    assert.equal(readFileSync(join(home, "state", kept[0]), "utf8"), bad, `${bad}: backup is the original`);
    s.register(task("t"));
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, "utf8")).tasks), ["t"], `${bad}: rebuilt`);
  }
});

test("scheduler.json 合法：照常读回，不产生备份", (t) => {
  quiet(t);
  const home = tmp("sched-ok-");
  new GatewayScheduler(home).register(task("a"));
  const s = new GatewayScheduler(home);
  assert.deepEqual(s.list().map((r) => r.taskId), ["a"]);
  assert.equal(backups(join(home, "state"), "scheduler.json").length, 0);
});

test("scheduler.json 读不出来（这里用同名目录代替被锁的文件）：不改名、不覆盖，调度只在内存里运行", (t) => {
  quiet(t);
  const home = tmp("sched-locked-");
  const file = join(home, "state", "scheduler.json");
  mkdirSync(file, { recursive: true });
  writeFileSync(join(file, "keep"), "x");
  const s = new GatewayScheduler(home);
  assert.doesNotThrow(() => s.register(task("mem-only")));
  assert.deepEqual(s.list().map((r) => r.taskId), ["mem-only"], "still schedules in memory");
  assert.ok(statSync(file).isDirectory() && readFileSync(join(file, "keep"), "utf8") === "x", "left in place");
  assert.equal(backups(join(home, "state"), "scheduler.json").length, 0, "not renamed");
});

test("bash-jobs.json 截断 / 形状不对：改名为 .corrupt-<时间>，备份是原字节，登记表重建为合法文件", (t) => {
  const errors = quiet(t);
  for (const bad of ['{"v":1,"jobs":[{"pgid":4', "[]", '{"v":1}', '{"v":1,"jobs":{}}']) {
    const dir = tmp("jobs-");
    const file = join(dir, "bash-jobs.json");
    writeFileSync(file, bad);
    const r = useJobRegistry(file);
    assert.deepEqual(r, { reaped: 0, kept: 0 }, `${bad}: nothing to reap from an unreadable registry`);
    const kept = backups(dir, "bash-jobs.json");
    assert.equal(kept.length, 1, `${bad}: backed up`);
    assert.match(kept[0], /^bash-jobs\.json\.corrupt-\d{8}T\d{9}Z$/);
    assert.equal(readFileSync(join(dir, kept[0]), "utf8"), bad, `${bad}: backup is the original`);
    if (process.platform !== "win32") assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { v: 1, jobs: [] }, `${bad}: rebuilt`);
  }
  assert.ok(errors.mock.calls.some((c) => String(c.arguments[0]).includes("bash-jobs.json")), "logged with console.error");
});

test("bash-jobs.json 合法：不产生备份；读不出来：不改名、不覆盖", (t) => {
  quiet(t);
  const dir = tmp("jobs-ok-");
  const file = join(dir, "bash-jobs.json");
  writeFileSync(file, JSON.stringify({ v: 1, jobs: [] }));
  useJobRegistry(file);
  assert.equal(backups(dir, "bash-jobs.json").length, 0);

  const locked = join(dir, "locked.json");
  mkdirSync(locked);
  writeFileSync(join(locked, "keep"), "x");
  assert.deepEqual(useJobRegistry(locked), { reaped: 0, kept: 0 });
  assert.ok(statSync(locked).isDirectory() && readFileSync(join(locked, "keep"), "utf8") === "x", "left in place");
  assert.equal(backups(dir, "locked.json").length, 0, "not renamed");
});
