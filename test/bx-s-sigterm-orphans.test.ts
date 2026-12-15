// BX-S: `crane serve` 没有 SIGTERM/SIGINT 处理。进程被 kill（systemd stop、终端 Ctrl+C、容器停止）时不走 shutdown()，
// 正在跑的 bash 工具子进程（detached，自成进程组）不会被杀，Crane 退出后继续运行成孤儿。本机假模型，不调用真实上游。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DeviceStore } from "../src/auth.ts";
import { fakeModel, tempHome } from "./helpers.ts";

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  // Windows ChildProcess.kill(signal) invokes uncatchable TerminateProcess and Git Bash $! emits an MSYS PID;
  // graceful shutdown + Windows tree cleanup are covered by the parent-pipe shutdown regression test below.
  test(`BX-S ${signal} to crane serve must not leave a running bash tool's process behind`, { skip: process.platform === "win32" }, async (t: TestContext) => {
    const fm = await fakeModel([{ tools: [{ name: "bash", args: { command: "(sleep 300 & echo $! > child.txt; wait)", timeout_sec: 600 } }] }, { text: "done" }]);
    const { home } = tempHome([{ id: "coder", name: "c", persona: "p", runtime: "agent", tools: ["bash"], snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", baseUrl: fm.url, model: "m", apiKey: "local-test-key" }] }]);
    const { token } = new DeviceStore(home).create("bx");
    const port = 20000 + Math.floor(Math.random() * 20000);
    const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    const proc = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", cli, "serve", "--port", String(port)], { env: { ...process.env, CRANE_HOME: home }, stdio: ["ignore", "pipe", "pipe"] });
    let child = 0;
    t.after(async () => {
      try { proc.kill("SIGKILL"); } catch {}
      if (child) try { process.kill(child, "SIGKILL"); } catch {}
      await fm.close();
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    let out = ""; proc.stdout.on("data", (d) => { out += d; }); proc.stderr.on("data", (d) => { out += d; });
    for (let i = 0; i < 200 && !/running|listening/i.test(out); i++) await sleep(50);
    const api = (p: string, method = "GET", body?: unknown) => fetch(`http://127.0.0.1:${port}/api${p}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const sess = await (await api("/roles/coder/sessions", "POST", {})).json() as any;
    const sid = sess.id ?? sess.sessionId;
    void api(`/roles/coder/sessions/${sid}/messages`, "POST", { text: "go" }).then((r) => r.body?.cancel()).catch(() => {});
    const roles = await (await api("/roles")).json() as any[];
    const ws = roles.find((r) => r.id === "coder").workspace as string;
    for (let i = 0; i < 200 && !existsSync(join(ws, "child.txt")); i++) {
      for (const a of await (await api("/approvals")).json() as any[]) await api(`/approvals/${a.requestId}`, "POST", { allow: true });
      await sleep(50);
    }
    assert.ok(existsSync(join(ws, "child.txt")), `bash tool started (${out.slice(0, 300)})`);
    child = Number(readFileSync(join(ws, "child.txt"), "utf8"));
    assert.ok(alive(child));
    proc.kill(signal);
    await new Promise((r) => proc.once("exit", r));
    await sleep(1000);
    assert.equal(alive(child), false, `after ${signal} the Crane process is gone but its tool child ${child} still runs`);
  });
}

test("BX-S graceful shutdown (parent pipe close) to crane serve must not leave a running bash tool's process behind", async (t: TestContext) => {
  const command = `"${process.execPath}" -e "require('node:fs').writeFileSync('child.txt',String(process.pid)),setInterval(()=>{},1000)"`;
  const fm = await fakeModel([{ tools: [{ name: "bash", args: { command, timeout_sec: 600 } }] }, { text: "done" }]);
  const { home } = tempHome([{ id: "coder", name: "c", persona: "p", runtime: "agent", tools: ["bash"], snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", baseUrl: fm.url, model: "m", apiKey: "local-test-key" }] }]);
  const { token } = new DeviceStore(home).create("bx");
  const port = 20000 + Math.floor(Math.random() * 20000);
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const proc = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", cli, "serve", "--port", String(port)], {
    env: { ...process.env, CRANE_HOME: home, CRANE_DESKTOP_PARENT_PID: String(process.pid) },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let child = 0;
  t.after(async () => {
    try { proc.kill("SIGKILL"); } catch {}
    if (child) try { process.kill(child, "SIGKILL"); } catch {}
    await fm.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  let out = ""; proc.stdout.on("data", (d) => { out += d; }); proc.stderr.on("data", (d) => { out += d; });
  for (let i = 0; i < 200 && !/running|listening/i.test(out); i++) await sleep(50);
  const api = (p: string, method = "GET", body?: unknown) => fetch(`http://127.0.0.1:${port}/api${p}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const sess = await (await api("/roles/coder/sessions", "POST", {})).json() as any;
  const sid = sess.id ?? sess.sessionId;
  void api(`/roles/coder/sessions/${sid}/messages`, "POST", { text: "go" }).then((r) => r.body?.cancel()).catch(() => {});
  const roles = await (await api("/roles")).json() as any[];
  const ws = roles.find((r) => r.id === "coder").workspace as string;
  for (let i = 0; i < 200 && !existsSync(join(ws, "child.txt")); i++) {
    for (const a of await (await api("/approvals")).json() as any[]) await api(`/approvals/${a.requestId}`, "POST", { allow: true });
    await sleep(50);
  }
  assert.ok(existsSync(join(ws, "child.txt")), `bash tool started (${out.slice(0, 300)})`);
  child = Number(readFileSync(join(ws, "child.txt"), "utf8"));
  assert.ok(alive(child));
  const exited = new Promise<number | null>((r) => proc.once("exit", (code) => r(code)));
  proc.stdin!.end();
  const exitCode = await exited;
  assert.equal(exitCode, 0);
  await sleep(1000);
  assert.equal(alive(child), false, `after graceful shutdown the Crane process is gone but its tool child ${child} still runs`);
});

test("BX-S04 (修复回归): first signal runs shutdown() once, a second one exits at once", async () => {
  const { installShutdownSignals } = await import("../src/shutdown-signals.ts");
  const exits: number[] = [];
  let shutdowns = 0;
  let release!: () => void;
  const off = installShutdownSignals(() => { shutdowns++; return new Promise<void>((r) => { release = r; }); }, (code) => { exits.push(code); });
  try {
    process.emit("SIGTERM", "SIGTERM");
    assert.equal(shutdowns, 1);
    assert.deepEqual(exits, []);
    process.emit("SIGINT", "SIGINT");
    assert.deepEqual(exits, [1], "second signal forces the exit");
    release();
    await new Promise((r) => setImmediate(r));
    assert.equal(shutdowns, 1);
  } finally { off(); }
});
