import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { watchParent } from "../src/shutdown-signals.ts";

// The desktop shell killed outright (kill -9, a crash) cannot stop its Core: Core notices on its own
// (the shell's stdin pipe ends, Unix re-parents it, or the shell's pid is gone) and shuts down.
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

test("parent watch: the shell's pipe ending stops Core once", async () => {
  const stdin = new PassThrough();
  const reasons: string[] = [];
  const stop = watchParent((r) => reasons.push(r), { parentPid: 4242, stdin, ppid: () => 4242, alive: () => true, pollMs: 10 });
  try {
    await tick();
    assert.deepEqual(reasons, [], "nothing while the shell lives");
    stdin.end();
    await tick();
    stdin.emit("close");
    await tick();
    assert.equal(reasons.length, 1);
    assert.match(reasons[0], /pipe/);
  } finally { stop(); }
});

test("parent watch: re-parented (Unix) or the shell's pid gone (Windows) stops Core", async () => {
  let ppid = 4242;
  const a: string[] = [];
  const stopA = watchParent((r) => a.push(r), { parentPid: 4242, ppid: () => ppid, alive: () => true, pollMs: 10 });
  await tick();
  assert.deepEqual(a, []);
  ppid = 1;
  await tick(60);
  stopA();
  assert.equal(a.length, 1);
  assert.match(a[0], /re-parented/);

  let shellAlive = true;
  const b: string[] = [];
  const stopB = watchParent((r) => b.push(r), { parentPid: 4242, ppid: () => 4242, alive: () => shellAlive, pollMs: 10 });
  await tick();
  assert.deepEqual(b, []);
  shellAlive = false;
  await tick(60);
  stopB();
  assert.deepEqual(b.length, 1);
});

test("parent watch: a stopped watch never fires", async () => {
  const stdin = new PassThrough();
  const reasons: string[] = [];
  watchParent((r) => reasons.push(r), { parentPid: 4242, stdin, ppid: () => 1, alive: () => false, pollMs: 10 })();
  stdin.end();
  await tick(60);
  assert.deepEqual(reasons, []);
});

test("parent watch: a real Core-like child exits when its parent's pipe closes", async () => {
  // The child installs the real signal handling with CRANE_DESKTOP_PARENT_PID, as `crane serve --desktop` does.
  const script = `import("./src/shutdown-signals.ts").then(({ installShutdownSignals }) => {
    installShutdownSignals(async () => { console.log("SHUTDOWN"); }, (code) => process.exit(code));
    console.log("READY " + (process.env.CRANE_DESKTOP_PARENT_PID ?? "scrubbed"));
    setInterval(() => {}, 1000);
  });`;
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script], {
    env: { ...process.env, CRANE_DESKTOP_PARENT_PID: String(process.pid) }, stdio: ["pipe", "pipe", "inherit"],
  });
  let out = "";
  child.stdout!.on("data", (b) => { out += b; });
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  for (let i = 0; i < 100 && !out.includes("READY"); i++) await tick(50);
  assert.match(out, /READY scrubbed/, "the pid is scrubbed from Core's environment");
  child.stdin!.end(); // what the OS does when the shell dies
  const code = await Promise.race([exited, tick(10_000).then(() => "timeout")]);
  if (code === "timeout") child.kill("SIGKILL");
  assert.equal(code, 0);
  assert.match(out, /SHUTDOWN/);
});
