// BX-S: 线程终端（src/pty-host.ts）kill/closeAll 只给 shell 本身发 SIGTERM，不杀进程组：
// 在终端里起的命令（npm run dev、测试进程……）在「关闭终端」、crane.close()、/api/shutdown 之后继续运行成孤儿。
// 另：runOneShot 的记录（含最多 5000 行回滚）结束后永不移除，长跑累积。不调用任何上游。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersistentPtyHost } from "../src/pty-host.ts";

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("BX-S terminal: closeAll() must not leave commands started in a terminal running", { skip: process.platform === "win32" }, async (t: TestContext) => {
  const ws = mkdtempSync(join(tmpdir(), "bx-pty-"));
  const h = new PersistentPtyHost();
  const pids: number[] = [];
  t.after(() => { h.closeAll(); for (const p of pids) try { process.kill(p, "SIGKILL"); } catch {} });
  h.ensure("t1", { cwd: ws });
  h.write("t1", "sh -c 'echo $$ > inner.txt; exec sleep 300'\n");
  h.runOneShot("k", "sh -c 'echo $$ > one.txt; exec sleep 301'; echo after", ws);
  for (let i = 0; i < 100 && !(existsSync(join(ws, "inner.txt")) && existsSync(join(ws, "one.txt"))); i++) await sleep(50);
  pids.push(Number(readFileSync(join(ws, "inner.txt"), "utf8")), Number(readFileSync(join(ws, "one.txt"), "utf8")));
  h.closeAll();
  await sleep(1000);
  assert.deepEqual(pids.map(alive), [false, false], "interactive-terminal child / one-shot child still running after closeAll()");
});

test("BX-S terminal: finished one-shot terminals are never dropped from the host", { skip: process.platform === "win32" }, async (t: TestContext) => {
  const ws = mkdtempSync(join(tmpdir(), "bx-pty-"));
  const h = new PersistentPtyHost();
  t.after(() => h.closeAll());
  for (let i = 0; i < 50; i++) h.runOneShot("k", "true", ws);
  for (let i = 0; i < 100 && h.list().some((x) => x.running); i++) await sleep(50);
  assert.equal(h.list().filter((x) => x.running).length, 0);
  assert.ok(h.list().length < 50, `${h.list().length} finished one-shot records (with scrollback) are still held`);
});
