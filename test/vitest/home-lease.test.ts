// @vitest-environment node
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));

function launch(home: string, userHome: string, args: string[]) {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", cli, ...args], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CRANE_HOME: home, CRANE_USER_HOME: userHome },
  });
  const ready = Promise.withResolvers<void>();
  let output = "";
  let errors = "";
  let listening = false;
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
    if (output.includes("Crane is running on")) { listening = true; ready.resolve(); }
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
  const exit = new Promise<{ code: number | null; errors: string }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => { ready.resolve(); resolve({ code, errors }); });
  });
  const waitForServer = async () => {
    await ready.promise;
    expect(listening, errors).toBe(true);
  };
  return { child, waitForServer, exit };
}

function stop(child: ChildProcess) {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

it("keeps a single writer on different ports and reclaims a crashed process lease", async () => {
  const root = mkdtempSync(join(tmpdir(), "crane-home-lease-"));
  const home = join(root, "home");
  const userHome = join(root, "user");
  const otherHome = join(root, "other");
  const writers: ReturnType<typeof launch>[] = [];
  const run = (target: string, ...args: string[]) => {
    const writer = launch(target, userHome, args);
    writers.push(writer);
    return writer;
  };
  const serve = (target = home) => run(target, "serve", "--port", "0");
  try {
    const first = serve();
    await first.waitForServer();
    const second = await serve().exit;
    expect(second).toMatchObject({ code: 1, errors: expect.stringContaining("Crane home is already in use") });
    const chat = await run(home, "chat").exit;
    expect(chat).toMatchObject({ code: 1, errors: expect.stringContaining("Crane home is already in use") });
    const pair = await run(home, "pair", "--port", "7788").exit;
    expect(pair.code).toBe(0);
    const independent = serve(otherHome);
    await independent.waitForServer();

    stop(first.child);
    await first.exit;
    expect(existsSync(join(home, ".core-writer"))).toBe(true);
    const replacement = serve();
    await replacement.waitForServer();
    const concurrent = await serve().exit;
    expect(concurrent.errors).toContain(`PID ${replacement.child.pid}`);
  } finally {
    for (const writer of writers) stop(writer.child);
    await Promise.allSettled(writers.map((writer) => writer.exit));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 25000);
