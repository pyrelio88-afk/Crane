// LV-C10（live-code 12-04）：Crane 被 kill -9 后，bash 工具留下的后台进程（python -m http.server &）与正在运行的命令
// 成了孤儿，重启后不回收（SIGTERM 正常退出时会清理）。重启时应回收上次进程登记过、仍带 Crane 标记的进程组。
// 只动本测试自己起的进程；不带 Crane 标记的进程组绝不碰。不调上游。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { useJobRegistry } from "../src/tools/bash.ts";

const posix = process.platform !== "win32";
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const groupAlive = (pgid: number) => { try { process.kill(-pgid, 0); return true; } catch { return false; } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean, ms = 8_000) { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await sleep(50); } return fn(); }

test("LV-C10 kill -9 之后重启：回收上次登记的后台进程与运行中的 bash", { skip: !posix }, async (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "lv-c10-"));
  const ws = join(dir, "ws"); const reg = join(dir, "bash-jobs.json");
  await import("node:fs").then((fs) => fs.mkdirSync(ws));
  const bashUrl = pathToFileURL(join(import.meta.dirname, "..", "src", "tools", "bash.ts")).href;
  const script = join(dir, "old-crane.mjs");
  writeFileSync(script, `
import { bash, useJobRegistry } from ${JSON.stringify(bashUrl)};
useJobRegistry(process.env.LV_REG);
const ctx = { workspace: process.env.LV_WS, roleId: "r" };
await bash.run({ command: "sleep 300 >/dev/null 2>&1 & echo $! > bg.txt" }, ctx);
bash.run({ command: "echo $$ > fg.txt; sleep 300" }, ctx);
setTimeout(() => process.kill(process.pid, "SIGKILL"), 600);
`);
  let bg = 0, fg = 0;
  t.after(() => { for (const p of [bg, fg]) if (p) { try { process.kill(-p, "SIGKILL"); } catch {} try { process.kill(p, "SIGKILL"); } catch {} } rmSync(dir, { recursive: true, force: true }); });
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", script], { env: { ...process.env, LV_REG: reg, LV_WS: ws }, stdio: "ignore" });
  const code = await new Promise((r) => child.once("exit", (c, s) => r(s ?? c)));
  assert.equal(code, "SIGKILL");
  assert.ok(await waitFor(() => existsSync(join(ws, "bg.txt")) && existsSync(join(ws, "fg.txt"))));
  bg = Number(readFileSync(join(ws, "bg.txt"), "utf8")); fg = Number(readFileSync(join(ws, "fg.txt"), "utf8"));
  assert.ok(alive(bg), "the background job outlived the killed Crane (the orphan this finding is about)");
  assert.ok(groupAlive(fg), "the running bash outlived the killed Crane");

  const r = useJobRegistry(reg); // what a restarted Crane does at start-up
  assert.ok(r.reaped >= 2, JSON.stringify(r));
  assert.ok(await waitFor(() => !alive(bg)), `background job ${bg} reaped`);
  assert.ok(await waitFor(() => !groupAlive(fg)), `running bash group ${fg} reaped`);
  const left = JSON.parse(readFileSync(reg, "utf8"));
  assert.deepEqual(left.jobs.filter((j: any) => j.pgid === bg || j.pgid === fg), []);
});

test("LV-C10 登记里的进程组若不带 Crane 标记（编号被别的进程复用），绝不杀", { skip: process.platform !== "linux" }, async (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "lv-c10b-"));
  const reg = join(dir, "bash-jobs.json");
  const stranger = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
  t.after(() => { try { process.kill(-stranger.pid!, "SIGKILL"); } catch {} rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(reg, JSON.stringify({ v: 1, jobs: [{ pgid: stranger.pid, owner: "previous-crane", ownerPid: 999_999_999, at: Date.now() }] }));
  const r = useJobRegistry(reg);
  assert.equal(r.reaped, 0);
  await sleep(300);
  assert.ok(alive(stranger.pid!), "an unmarked process group is left alone");
});
