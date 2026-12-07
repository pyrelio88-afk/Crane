// BX-S: bash 工具（src/tools/index.ts）等子进程 stdio 'close' 才结束：
// (1) 命令里有继承 stdout 的后台进程（`npm run dev &`）时，前台早已 exit 0，工具仍阻塞到超时，
//     结果同时写「exit 0」和「[killed after Ns]」，并把后台进程一起杀掉；
// (2) 后台进程重定向了输出时工具立即返回，但这个进程组之后再也不受 Crane 管理：回合取消 / 关闭都不清理。不调用上游。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bash } from "../src/tools/index.ts";

test("BX-S bash: a background job sharing stdout makes the tool wait for the full timeout", { skip: process.platform === "win32" }, async () => {
  const ws = mkdtempSync(join(tmpdir(), "bx-bash-"));
  const t0 = Date.now();
  const out = await bash.run({ command: "sleep 30 & echo started", timeout_sec: 3 }, { workspace: ws, roleId: "r" } as any);
  const secs = (Date.now() - t0) / 1000;
  assert.ok(secs < 2, `foreground finished at once but the tool returned after ${secs}s: ${JSON.stringify(out)}`);
});

test("BX-S bash: a redirected background job outlives the tool and its cancellation", { skip: process.platform === "win32" }, async (t: TestContext) => {
  const ws = mkdtempSync(join(tmpdir(), "bx-bash-"));
  const ac = new AbortController();
  await bash.run({ command: "sleep 300 >/dev/null 2>&1 & echo $! > bg.txt" }, { workspace: ws, roleId: "r", signal: ac.signal } as any);
  for (let i = 0; i < 40 && !existsSync(join(ws, "bg.txt")); i++) await new Promise((r) => setTimeout(r, 25));
  const pid = Number(readFileSync(join(ws, "bg.txt"), "utf8"));
  t.after(() => { try { process.kill(pid, "SIGKILL"); } catch {} });
  ac.abort(); // the turn is cancelled
  await new Promise((r) => setTimeout(r, 500));
  let alive = true; try { process.kill(pid, 0); } catch { alive = false; }
  assert.equal(alive, false, `background process ${pid} started by the tool is unmanaged after the turn is cancelled`);
});

test("BX-S08 (修复回归): the early return says what is still running, keeps the exit code, and Crane.close stops the job", { skip: process.platform === "win32" }, async (t: TestContext) => {
  const { stopBackgroundJobs } = await import("../src/tools/index.ts");
  const ws = mkdtempSync(join(tmpdir(), "bx-bash-"));
  const out = await bash.run({ command: "sleep 300 & echo $! > bg.txt; echo started", timeout_sec: 5 }, { workspace: ws, roleId: "r" } as any);
  assert.match(out, /^exit 0\n/);
  assert.doesNotMatch(out, /killed after/);
  assert.match(out, /background process/);
  const pid = Number(readFileSync(join(ws, "bg.txt"), "utf8"));
  t.after(() => { try { process.kill(pid, "SIGKILL"); } catch {} });
  stopBackgroundJobs(); // what Crane.close() calls — no turn was cancelled
  await new Promise((r) => setTimeout(r, 500));
  let alive = true; try { process.kill(pid, 0); } catch { alive = false; }
  assert.equal(alive, false);
});
