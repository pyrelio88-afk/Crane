import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter, getEventListeners } from "node:events";
import { PassThrough } from "node:stream";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { bash } from "../src/tools/index.ts";

const windows = process.platform === "win32";
const quote = (value: string) => windows ? `"${value}"` : `'${value.replaceAll("'", "'\\''")}'`;
function fixture(t: any) {
  const workspace = mkdtempSync(join(tmpdir(), "crane-shell-test-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  return { workspace, roleId: "shell-test", memory: {} as any };
}
function script(ctx: { workspace: string }, source: string, name = "local script.cjs") {
  const path = join(ctx.workspace, name);
  writeFileSync(path, source);
  return `${quote(process.execPath)} ${quote(path)}`;
}
async function waitFor(check: () => boolean, timeout = 4000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) throw new Error("local test process did not reach expected state");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    // A killed orphan may briefly remain a zombie on Linux; it is no longer executing.
    if (process.platform === "linux" && /\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"))) return false;
    return true;
  } catch { return false; }
}

test("shell executes a quoted local program with bounded stdout/stderr and exit status", async (t) => {
  const ctx = fixture(t);
  const command = script(ctx, `process.stdout.write('local stdout'); process.stderr.write('local stderr'); process.exitCode = 7;`);
  const out = await bash.run({ command }, ctx);
  assert.match(out, /^exit 7\n--- stdout\nlocal stdout\n--- stderr\nlocal stderr$/);
});

test("Windows uses cmd quote semantics and disables delayed expansion without trusting role COMSPEC", { skip: !windows }, async (t) => {
  const ctx = fixture(t);
  const out = await bash.run({ command: "echo 'safe & ver & echo '" }, ctx);
  assert.match(out, /Microsoft Windows/i);
  const literal = await bash.run({ command: "echo !CRANE_SHELL_PROBE!" }, {
    ...ctx, env: { set: { CRANE_SHELL_PROBE: "expanded-unexpectedly", COMSPEC: join(ctx.workspace, "missing.exe"), PATH: ctx.workspace } },
  });
  assert.match(literal, /^exit 0/);
  assert.match(literal, /!CRANE_SHELL_PROBE!/);
  assert.doesNotMatch(literal, /expanded-unexpectedly/);
});

test("shell retains UTF-8 characters across output chunks", async (t) => {
  const ctx = fixture(t);
  const command = script(ctx, `const b = Buffer.from('本地'); process.stdout.write(b.subarray(0, 1)); setTimeout(() => process.stdout.write(b.subarray(1)), 30);`);
  assert.match(await bash.run({ command }, ctx), /本地/);
});

test("both streams are continuously drained after their independent output caps", async (t) => {
  const ctx = fixture(t);
  const command = script(ctx, `
    const { once } = require('node:events');
    async function flood(stream, char) {
      stream.write(char + '-start\\n');
      for (let i = 0; i < 128; i++) if (!stream.write(char.repeat(16384))) await once(stream, 'drain');
    }
    Promise.all([flood(process.stdout, 'O'), flood(process.stderr, 'E')]).then(() => require('node:fs').writeFileSync('drained.txt', 'done'));
  `);
  const out = await bash.run({ command, timeout_sec: 10 }, ctx);
  assert.match(out, /^exit 0/);
  assert.match(out, /--- stdout\nO-start/);
  assert.match(out, /--- stderr\nE-start/);
  assert.equal((out.match(/\[truncated \d+ chars\]/g) ?? []).length, 2);
  assert.ok(out.length <= 400_000, `output grew to ${out.length}`);
  assert.equal(readFileSync(join(ctx.workspace, "drained.txt"), "utf8"), "done");
});

test("pre-aborted calls never execute and completed calls remove their abort listener", async (t) => {
  const ctx = fixture(t), controller = new AbortController();
  const command = script(ctx, `require('node:fs').writeFileSync('must-not-exist', 'bad');`);
  controller.abort();
  assert.match(await bash.run({ command }, { ...ctx, signal: controller.signal }), /cancelled before start/);
  assert.equal(existsSync(join(ctx.workspace, "must-not-exist")), false);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  const normal = new AbortController();
  for (let i = 0; i < 3; i++) {
    assert.match(await bash.run({ command: "echo local" }, { ...ctx, signal: normal.signal }), /^exit 0/);
    assert.equal(getEventListeners(normal.signal, "abort").length, 0);
  }
  normal.abort();
});

test("spawn errors (asynchronous bad cwd and synchronous NUL) return rather than crashing", async (t) => {
  const ctx = fixture(t), controller = new AbortController();
  for (const [command, workspace] of [["echo local", join(ctx.workspace, "missing")], ["echo \0", ctx.workspace]]) {
    const out = await bash.run({ command }, { ...ctx, workspace, signal: controller.signal });
    assert.match(out, /spawn error:/);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  }
  for (const timeout_sec of [NaN, Infinity, -1, 0])
    await assert.rejects(bash.run({ command: "echo local", timeout_sec }, ctx), /positive and finite/);
});

for (const mode of ["timeout", "abort"] as const) {
  test(`${mode} terminates only the local fixture shell's foreground process tree`, { timeout: 25000 }, async (t) => {
    const ctx = fixture(t), controller = new AbortController();
    // Every process is created by this fixture, records its own PID, and self-expires as a safety net.
    const command = script(ctx, `
      const fs = require('node:fs');
      const depth = Number(process.argv[2] || 0);
      fs.writeFileSync('pid-' + depth, String(process.pid));
      if (depth < 2) require('node:child_process').spawn(process.execPath, [__filename, String(depth + 1)], { stdio: 'inherit' });
      else fs.writeFileSync('ready', 'ready');
      setTimeout(() => process.exit(0), 10000);
    `);
    const owned = new Set<number>();
    const pids = () => {
      for (const depth of [0, 1, 2]) {
        const path = join(ctx.workspace, `pid-${depth}`);
        if (existsSync(path)) { const pid = Number(readFileSync(path, "utf8")); if (pid > 0) owned.add(pid); }
      }
      return [...owned];
    };
    t.after(() => {
      // No process enumeration or image-name termination: only PIDs written by our own fixture.
      for (const pid of pids()) if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && alive(pid)) {
        try { process.kill(pid, "SIGKILL"); } catch {}
      }
    });
    const start = Date.now();
    const result = bash.run({ command, timeout_sec: mode === "timeout" ? 2 : 10 }, { ...ctx, signal: controller.signal });
    await waitFor(() => { pids(); return existsSync(join(ctx.workspace, "ready")); }, 8000);
    assert.equal(pids().length, 3);
    if (mode === "abort") controller.abort();
    const out = await result;
    assert.match(out, mode === "timeout" ? /killed after 2s/ : /cancelled/);
    assert.ok(Date.now() - start < 7000, "termination did not return promptly");
    await waitFor(() => pids().every((pid) => !alive(pid)), 8000);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  });
}

function fakeChild(pid?: number) {
  const child: any = new EventEmitter();
  child.pid = pid;
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.kill = () => true; child.unref = () => {};
  return child;
}

test("cleanup deadline settles even if termination fails and inherited pipes never close", async (t) => {
  const ctx = fixture(t), controller = new AbortController(), child = fakeChild(43210);
  const calls: any[] = [], groupKills: number[] = [];
  let fallbackKills = 0;
  child.kill = () => { fallbackKills++; return false; };
  t.mock.method(process, "kill", (pid: number) => { groupKills.push(pid); throw new Error("synthetic kill failure"); });
  t.mock.method(childProcess, "spawn", (...args: any[]) => {
    calls.push(args);
    if (calls.length === 1) return child;
    const killer = new EventEmitter();
    queueMicrotask(() => killer.emit("error", new Error("synthetic taskkill failure")));
    return killer;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = bash.run({ command: "echo local", timeout_sec: 1 }, { ...ctx, signal: controller.signal });
  child.stdout.write("O".repeat(500_000));
  child.stderr.write("E".repeat(500_000));
  t.mock.timers.tick(1000);
  await Promise.resolve();
  child.emit("error", new Error("synthetic error while stopping"));
  child.emit("error", new Error("synthetic repeated error"));
  t.mock.timers.tick(3000);
  const out = await result;
  assert.match(out, /killed after 1s/);
  assert.match(out, /process cleanup deadline reached/);
  assert.match(out, /synthetic repeated error/);
  assert.ok(out.length <= 400_000, "termination status must fit alongside capped output");
  assert.ok(fallbackKills > 0);
  assert.equal(child.stdout.destroyed, true);
  assert.equal(child.stderr.destroyed, true);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  if (windows) {
    assert.match(calls[0][0], /[\\/]System32[\\/]cmd\.exe$/i);
    assert.deepEqual(calls[0][1], ["/d", "/s", "/v:off", "/c", '"echo local"']);
    assert.equal(calls[0][2].windowsVerbatimArguments, true);
    assert.match(calls[1][0], /[\\/]System32[\\/]taskkill\.exe$/i);
    assert.deepEqual(calls[1][1], ["/pid", "43210", "/t", "/f"]);
    assert.match(out, /tree termination failed/);
  } else {
    assert.equal(calls[0][2].detached, true);
    assert.deepEqual(groupKills, [-43210]);
  }
  controller.abort();
  assert.equal(calls.length, windows ? 2 : 1, "late abort must not start another termination");
});

test("abort during spawn setup is observed and no abort callback survives completion", async (t) => {
  const ctx = fixture(t), controller = new AbortController(), child = fakeChild();
  t.mock.method(childProcess, "spawn", () => { controller.abort(); return child; });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const result = bash.run({ command: "echo local" }, { ...ctx, signal: controller.signal });
  child.emit("close", 0);
  assert.match(await result, /cancelled/);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});
