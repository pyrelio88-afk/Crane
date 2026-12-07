import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, linkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, isAbsolute } from "node:path";
import { EventEmitter, getEventListeners } from "node:events";
import { PassThrough } from "node:stream";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { workspace_scan, system_health } from "../src/tools/guard.ts";
import { evaluate } from "../src/permissions.ts";
import type { ToolContext } from "../src/types.ts";

// All filesystem observations are synthetic, under a new temp directory. Every system-health
// test replaces spawn BEFORE invoking the tool: never query the host's WSC/startup/network/users.
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "crane-guard-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace"), outside = join(root, "outside");
  mkdirSync(workspace); mkdirSync(outside);
  const ctx: ToolContext = { workspace, roleId: "guard-fixture", memory: {} as ToolContext["memory"] };
  const put = (name: string, value: string | Buffer) => writeFileSync(join(workspace, name), value);
  return { root, workspace, outside, ctx, put };
}
async function scan(ctx: ToolContext, args: Record<string, unknown> = {}) {
  return JSON.parse(await workspace_scan.run(args, ctx));
}
function noLeak(text: string, secrets: string[]) {
  for (const secret of secrets) assert.ok(!text.includes(secret), "a fixture secret escaped into tool output");
}
function patchBuiltin(t: TestContext, target: object, name: string, replacement: (...args: any[]) => any) {
  const original = (target as any)[name];
  (target as any)[name] = replacement;
  syncBuiltinESMExports();
  t.after(() => { (target as any)[name] = original; syncBuiltinESMExports(); });
}
function platform(t: TestContext, value: string) {
  const old = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...old, value });
  t.after(() => Object.defineProperty(process, "platform", old));
}
class MockChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  kills = 0;
  unrefs = 0;
  kill() { this.kills++; return true; }
  unref() { this.unrefs++; }
  complete(value: unknown, code = 0) {
    this.stdout.write(typeof value === "string" ? value : JSON.stringify(value));
    this.emit("close", code);
  }
}
function runner(t: TestContext, run?: (child: MockChild) => void) {
  const calls: { file: string; args: string[]; opts: any; child: MockChild }[] = [];
  patchBuiltin(t, childProcess, "spawn", (file: string, args: string[], opts: any) => {
    const child = new MockChild(); calls.push({ file, args, opts, child });
    if (run) queueMicrotask(() => run(child));
    return child;
  });
  return calls;
}
const observed = (rows: any[]) => ({ status: "observed", truncated: false, rows });
const goodHealth = () => ({
  antivirus: observed([{ name: "Fixture AV", productState: 397568 }]),
  startup: observed([{ name: "Fixture updater", location: "machine_registry" }]),
  tcp_listeners: observed([{ address: "127.0.0.1", port: 3210, pid: 42 }]),
  hotfixes: observed([{ id: "KB1234567", installedOn: "2026-11-01" }]),
});
const allReasons = (report: any, reason: string) => {
  for (const check of Object.values(report.checks) as any[]) {
    assert.equal(check.status, "unknown"); assert.equal(check.reason, reason); assert.deepEqual(check.rows, []);
  }
};

test("workspace findings expose only relative locations and static evidence, never matched values", async (t) => {
  const { ctx, workspace, put } = fixture(t);
  const token = "ghp_" + "A1b2".repeat(10), password = "LocalOnly-Pass-9842", header = "-----BEGIN PRIVATE KEY-----";
  put("config.env", ["ordinary context must not leave this file", `GITHUB_TOKEN=${token}`, `DB_PASSWORD='${password}'`, header, "private body stays private"].join("\n"));
  put(password + ".txt", "password filename fixture");
  const original = readFileSync(join(workspace, "config.env"), "utf8");
  const raw = await workspace_scan.run({}, ctx), result = JSON.parse(raw);
  noLeak(raw, [token, password, header, "private body stays private", "ordinary context must not leave this file", workspace]);
  assert.deepEqual(result.findings.map((f: any) => [f.category, f.line]), [["token", 2], ["password_assignment", 3], ["private_key", 4]]);
  for (const finding of result.findings) {
    assert.deepEqual(Object.keys(finding).sort(), ["category", "severity", "path", "line", "evidence", "fixHint"].sort());
    assert.equal(finding.path, "config.env"); assert.equal(isAbsolute(finding.path), false);
  }
  assert.equal(result.coverage.text_files_scanned, 2);
  assert.equal(result.dependencies.vulnerabilities.status, "not_checked");
  assert.equal(readFileSync(join(workspace, "config.env"), "utf8"), original);
});

test("password placeholders/references are ignored, but literal JSON/YAML/env assignments are detected", async (t) => {
  const { ctx, put } = fixture(t);
  put("settings.txt", [
    'password="changeme"', 'password="${FROM_ENV}"', 'password="your_password"', 'password=process.env.PASSWORD',
    'password="xxxxxxxxxxxx"', '"password": "Literal-987!"', "passwd: 'Another-876!'", "export DB_PASSWORD=Literal-765!",
  ].join("\n"));
  const result = await scan(ctx);
  assert.deepEqual(result.findings.map((f: any) => f.line), [6, 7, 8]);
  noLeak(JSON.stringify(result), ["Literal-987!", "Another-876!", "Literal-765!"]);
});

test("links, junction cycles, hardlinks, excluded trees and binary files are skipped without following them", async (t) => {
  const { ctx, workspace, outside, put } = fixture(t);
  const token = "sk-" + "Z9".repeat(24);
  writeFileSync(join(outside, "outside.env"), `PASSWORD=${token}`);
  symlinkSync(outside, join(workspace, "external"), process.platform === "win32" ? "junction" : "dir");
  symlinkSync(workspace, join(workspace, "loop"), process.platform === "win32" ? "junction" : "dir");
  linkSync(join(outside, "outside.env"), join(workspace, "hardlink.env"));
  for (const dir of [".git", "node_modules"]) {
    mkdirSync(join(workspace, dir)); writeFileSync(join(workspace, dir, "secret.env"), token);
  }
  put("binary.dat", Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(token)]));
  put("legacy.dat", Buffer.from([0xc0, 0xaf])); put("safe.txt", "fixture content");
  const result = await scan(ctx);
  assert.equal(result.findings.length, 0); assert.equal(result.status, "partial");
  assert.equal(result.coverage.text_files_scanned, 1);
  assert.equal(result.coverage.unvisited_files, "unknown");
  assert.equal(result.coverage.skip_counts.link, 3);
  assert.equal(result.coverage.skip_counts.excluded_directory, 2);
  assert.equal(result.coverage.skip_counts.binary, 1);
  assert.equal(result.coverage.skip_counts.binary_or_non_utf8, 1);
  noLeak(JSON.stringify(result), [token, "outside.env"]);
  const explicit = await scan(ctx, { path: "node_modules/secret.env" });
  assert.equal(explicit.coverage.files_read, 0); assert.equal(explicit.status, "unknown");
});

test("escape paths, explicit links and linked workspace roots remain unknown with no raw errors", async (t) => {
  const { ctx, workspace, outside, root } = fixture(t);
  writeFileSync(join(outside, "hidden.txt"), "PASSWORD=OutsidePrivate-999");
  symlinkSync(outside, join(workspace, "external"), process.platform === "win32" ? "junction" : "dir");
  for (const path of ["../outside/hidden.txt", join(outside, "hidden.txt"), "external/hidden.txt", "bad\0path"]) {
    const result = await scan(ctx, { path });
    assert.equal(result.status, "unknown"); assert.equal(result.coverage.files_read, 0);
    assert.equal(result.coverage.traversal_complete, false);
    noLeak(JSON.stringify(result), ["OutsidePrivate-999", outside, path === "bad\0path" ? "bad" : "hidden"]);
  }
  const alias = join(root, "alias");
  symlinkSync(outside, alias, process.platform === "win32" ? "junction" : "dir");
  assert.equal((await scan({ ...ctx, workspace: alias })).status, "unknown");
});

test("replacing the workspace with a junction during traversal cannot redirect reads", async (t) => {
  const { ctx, workspace, outside, root, put } = fixture(t);
  put("visible.env", "ordinary fixture");
  writeFileSync(join(outside, "visible.env"), "PASSWORD=OutsideSwap-9933");
  const original = fs.opendirSync;
  let switched = false;
  patchBuiltin(t, fs, "opendirSync", (path: string) => {
    const dir = original(path);
    return {
      readSync() {
        const entry = dir.readSync();
        if (!switched) {
          switched = true;
          fs.renameSync(workspace, join(root, "moved-workspace"));
          symlinkSync(outside, workspace, process.platform === "win32" ? "junction" : "dir");
        }
        return entry;
      },
      closeSync() { dir.closeSync(); },
    };
  });
  const raw = await workspace_scan.run({}, ctx), result = JSON.parse(raw);
  assert.equal(switched, true); assert.equal(result.coverage.bytes_read, 0);
  assert.equal(result.status, "unknown"); assert.ok(result.coverage.errors > 0);
  noLeak(raw, ["OutsideSwap-9933"]);
});

test("file/total byte budgets, max file count and invalid limits cannot be bypassed", async (t) => {
  const { ctx, workspace, put } = fixture(t);
  for (let n = 0; n < 4; n++) put(`${n}.txt`, "a".repeat(16));
  const files = await scan(ctx, { max_files: 2 });
  assert.equal(files.coverage.files_considered, 2); assert.equal(files.coverage.stop_reason, "max_files");
  assert.equal(files.coverage.unvisited_files, "unknown");
  const total = await scan(ctx, { max_total_bytes: 20 });
  assert.equal(total.coverage.bytes_read, 16); assert.equal(total.coverage.stop_reason, "max_total_bytes");
  const size = await scan(ctx, { max_bytes_per_file: 8 });
  assert.equal(size.coverage.files_read, 0); assert.equal(size.coverage.skip_counts.file_size_limit, 4);
  put("large.txt", "a".repeat(1_048_577));
  const capped = await scan(ctx, { path: "large.txt", max_bytes_per_file: 1_048_576 });
  assert.equal(capped.coverage.bytes_read, 0);
  for (const [key, bad] of [["max_files", 2001], ["max_bytes_per_file", 1_048_577], ["max_total_bytes", 33_554_433], ["time_budget_ms", 10_001], ["max_files", 1.1], ["max_files", NaN], ["max_files", Infinity], ["max_files", 0], ["max_files", -1], ["max_files", "2"], ["max_files", null]] as const)
    await assert.rejects(workspace_scan.run({ [key]: bad }, ctx), /must be an integer/);
  await assert.rejects(workspace_scan.run({ script: "anything" }, ctx), /Unknown/);
  await assert.rejects(workspace_scan.run({ toString: "anything" }, ctx), /Unknown/);
  assert.equal(readFileSync(join(workspace, "0.txt"), "utf8"), "a".repeat(16));
});

test("deep trees stop at the depth limit without reading hidden content", async (t) => {
  const { ctx, workspace } = fixture(t);
  let path = workspace;
  for (let i = 0; i < 65; i++) { path = join(path, "d"); mkdirSync(path); }
  writeFileSync(join(path, "secret.env"), "PASSWORD=DeepPrivate-123");
  const result = await scan(ctx);
  assert.equal(result.coverage.skip_counts.depth_limit, 1);
  assert.equal(result.coverage.files_read, 0); assert.equal(result.coverage.unvisited_files, "unknown");
  assert.equal(result.status, "unknown");
  noLeak(JSON.stringify(result), ["DeepPrivate-123"]);
});

test("directory entry and skipped-detail budgets also bound excluded-only trees", async (t) => {
  const { ctx } = fixture(t);
  let reads = 0, closed = 0;
  // Synthetic directory iterator: no files are inspected or generated for this large-tree case.
  patchBuiltin(t, fs, "opendirSync", () => ({
    readSync() { reads++; return { name: "node_modules" }; },
    closeSync() { closed++; },
  }));
  const result = await scan(ctx, { time_budget_ms: 10_000 });
  assert.equal(result.coverage.entries_visited, 20_000);
  assert.equal(result.coverage.stop_reason, "entry_limit");
  assert.equal(result.skipped.length, 100); assert.equal(reads, 19_999); assert.equal(closed, 1);
});

test("secret-bearing metadata paths are redacted as well as content evidence", async (t) => {
  const { ctx, put } = fixture(t);
  const token = "ghp_" + "M8".repeat(20), password = "Filename-Secret-885";
  put(`${token}.env`, `PASSWORD='${password}'`);
  put(`${password}.env`, `PASSWORD='${password}'`);
  const raw = await workspace_scan.run({}, ctx), result = JSON.parse(raw);
  noLeak(raw, [token, password]);
  assert.equal(result.findings.length, 2);
  assert.ok(result.findings.every((item: any) => item.path === "[redacted]"));
});

test("inventory supports lockfile v1/v3 without returning URLs, hashes, scripts or pretending to scan CVEs", async (t) => {
  const { ctx, workspace, put } = fixture(t);
  const token = "npm_" + "Q".repeat(36);
  put("package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: {
    "": { name: "fixture-root", version: "1.0.0" },
    "node_modules/@fixture/one": { version: "1.2.3", integrity: "sha512-private-fixture", resolved: `https://user:${token}@invalid.test/file.tgz`, scripts: { install: "never return this" } },
    "node_modules/two": { version: "4.5.6" },
  } }));
  mkdirSync(join(workspace, "legacy"));
  writeFileSync(join(workspace, "legacy", "package-lock.json"), JSON.stringify({ lockfileVersion: 1, dependencies: {
    old: { version: "0.1.0", integrity: "fixture", dependencies: { nested: { version: "0.2.0", integrity: "fixture" } } },
  } }));
  const result = await scan(ctx);
  const packages = result.dependencies.lockfiles.flatMap((lock: any) => lock.packages);
  assert.deepEqual(packages.find((p: any) => p.name === "@fixture/one"), { name: "@fixture/one", version: "1.2.3", integrity: true });
  assert.deepEqual(packages.find((p: any) => p.name === "two"), { name: "two", version: "4.5.6", integrity: false });
  assert.equal(packages.length, 4); assert.equal(result.dependencies.vulnerabilities.status, "not_checked");
  assert.ok(result.findings.some((f: any) => f.category === "dependency_integrity"));
  noLeak(JSON.stringify(result), [token, "sha512-private-fixture", "invalid.test", "never return this"]);
});

test("malformed/unsupported lockfiles and unreadable files explicitly retain unknown coverage", async (t) => {
  const { ctx, workspace, put } = fixture(t);
  const secret = "ghp_" + "J".repeat(36);
  put("package-lock.json", `{ "fixture": "${secret}",`);
  let result = await scan(ctx);
  assert.equal(result.dependencies.lockfiles[0].status, "unknown");
  assert.ok(result.errors.some((e: any) => e.reason === "invalid_lockfile_json"));
  noLeak(JSON.stringify(result), [secret]);
  put("package-lock.json", '{"lockfileVersion":99}');
  result = await scan(ctx);
  assert.equal(result.errors[0].reason, "unsupported_lockfile_format");
  put("denied.txt", "PASSWORD=ReadDenied-987");
  const original = fs.lstatSync;
  patchBuiltin(t, fs, "lstatSync", (path: any, options: any) => {
    if (String(path) === join(workspace, "denied.txt")) throw Object.assign(new Error("sensitive raw error"), { code: "EACCES" });
    return original(path, options);
  });
  result = await scan(ctx);
  assert.ok(result.errors.some((e: any) => e.reason === "permission_denied"));
  assert.equal(result.coverage.status, "partial");
  noLeak(JSON.stringify(result), ["ReadDenied-987", "sensitive raw error"]);
});

test("findings and package inventories are bounded and report omitted entries", async (t) => {
  const { ctx, put } = fixture(t);
  put("many.env", Array.from({ length: 210 }, (_, i) => `PASSWORD='Fixture-Pass-${i}'`).join("\n"));
  put("package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: Object.fromEntries(
    Array.from({ length: 1005 }, (_, i) => [`node_modules/p${i}`, { version: "1.0.0", integrity: "fixture" }]),
  ) }));
  const raw = await workspace_scan.run({}, ctx), result = JSON.parse(raw);
  assert.equal(result.findings.length, 200); assert.equal(result.coverage.findings_omitted, 10);
  assert.equal(result.dependencies.lockfiles[0].packages.length, 1000); assert.equal(result.coverage.packages_omitted, 5);
  assert.equal(result.coverage.status, "partial"); assert.ok(raw.length < 250_000);
});

test("workspace pre-abort, in-flight cancellation and time budget never claim complete coverage", async (t) => {
  const { ctx, put } = fixture(t);
  for (let i = 0; i < 12; i++) put(`${i}.txt`, "safe fixture");
  const pre = new AbortController(); pre.abort();
  assert.equal((await scan({ ...ctx, signal: pre.signal })).status, "cancelled");
  const abort = new AbortController();
  const pending = scan({ ...ctx, signal: abort.signal }); abort.abort();
  const cancelled = await pending;
  assert.equal(cancelled.status, "cancelled"); assert.equal(cancelled.coverage.traversal_complete, false);
  let clock = 0;
  t.mock.method(performance, "now", () => clock += 2);
  const timeout = await scan(ctx, { time_budget_ms: 5 });
  assert.equal(timeout.coverage.stop_reason, "time_budget"); assert.equal(timeout.coverage.traversal_complete, false);
});

test("system health uses only fixed PowerShell with scrubbed environment and remains exec-gated", async (t) => {
  const { ctx, workspace } = fixture(t); platform(t, "win32");
  const calls = runner(t, (child) => child.complete(goodHealth()));
  const controller = new AbortController();
  const result = JSON.parse(await system_health.run({}, { ...ctx, signal: controller.signal,
    env: { set: { PATH: workspace, COMSPEC: "bad-shell", PSModulePath: workspace, API_KEY: "fixture-private" }, passthrough: ["API_KEY"] } }));
  assert.equal(workspace_scan.risk, "read"); assert.equal(system_health.risk, "exec");
  assert.equal(result.status, "observations_only"); assert.equal(calls.length, 1);
  assert.match(calls[0].file, /[\\/]System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i);
  assert.equal(calls[0].opts.shell, false); assert.equal(calls[0].opts.windowsHide, true);
  assert.ok(calls[0].args.includes("-NoProfile")); assert.ok(calls[0].args.includes("-NonInteractive"));
  assert.equal(calls[0].opts.env.API_KEY, undefined); assert.notEqual(calls[0].opts.env.PATH, workspace);
  assert.notEqual(calls[0].opts.env.PSModulePath, workspace); assert.notEqual(calls[0].opts.cwd, workspace);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  const script = calls[0].args.at(-1)!;
  assert.match(script, /Win32_StartupCommand -Property Name,Location/);
  assert.match(script, /Win32_QuickFixEngineering -Property HotFixID,InstalledOn/);
  assert.doesNotMatch(script, /\$_\.(?:Command|User|InstalledBy)|Get-Content|Set-MpPreference|Start-Process|Invoke-WebRequest/);
  assert.equal(evaluate([], system_health, { name: system_health.name, args: {}, id: "1" }, workspace, "ask").decision, "ask");
  await system_health.run({}, ctx);
  assert.deepEqual(calls[1].args, calls[0].args);
  await assert.rejects(system_health.run({ command: "injected" }, ctx), /accepts no arguments/);
  assert.equal(calls.length, 2);
});

test("unsupported/unknown platforms never spawn and every Windows check is not_supported", async (t) => {
  const { ctx } = fixture(t); platform(t, "unrecognized-platform");
  const calls = runner(t);
  const result = JSON.parse(await system_health.run({}, ctx));
  assert.equal(calls.length, 0); assert.equal(result.status, "not_supported");
  for (const check of Object.values(result.checks) as any[]) assert.equal(check.status, "not_supported");
});

test("permission failures and absent components stay separately unknown, without leaking errors", async (t) => {
  const { ctx } = fixture(t); platform(t, "win32");
  const data = goodHealth();
  (data as any).antivirus = { status: "unknown", reason: "permission_denied", message: "secret raw message" };
  (data as any).startup = { status: "unknown", reason: "component_unavailable", command: "secret command" };
  const calls = runner(t, (child) => child.complete(data));
  let result = JSON.parse(await system_health.run({}, ctx));
  assert.equal(result.status, "partial");
  assert.equal(result.checks.antivirus.reason, "permission_denied"); assert.equal(result.checks.startup.reason, "component_unavailable");
  assert.equal(result.checks.hotfixes.status, "observed");
  noLeak(JSON.stringify(result), ["secret raw message", "secret command"]);
  // Replace the runner's callback with an invocation-specific async spawn error.
  const pending = system_health.run({}, ctx);
  calls.at(-1)!.child.emit("error", Object.assign(new Error("never expose spawn details"), { code: "EACCES" }));
  result = JSON.parse(await pending); allReasons(result, "permission_denied");
  const missing = system_health.run({}, ctx);
  calls.at(-1)!.child.emit("error", Object.assign(new Error("missing sensitive path"), { code: "ENOENT" }));
  allReasons(JSON.parse(await missing), "component_unavailable");
});

test("synchronous permission errors are unknown and remove abort listeners", async (t) => {
  const { ctx } = fixture(t); platform(t, "win32");
  const controller = new AbortController();
  patchBuiltin(t, childProcess, "spawn", () => { throw Object.assign(new Error("private spawn error"), { code: "EPERM" }); });
  const raw = await system_health.run({}, { ...ctx, signal: controller.signal });
  allReasons(JSON.parse(raw), "permission_denied");
  noLeak(raw, ["private spawn error"]);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("UTF-8 split chunks are retained without exposing discarded stderr", async (t) => {
  const { ctx } = fixture(t); platform(t, "win32");
  const data = goodHealth(); data.antivirus.rows[0].name = "夹具杀软";
  runner(t, (child) => {
    const bytes = Buffer.from(JSON.stringify(data));
    for (let offset = 0; offset < bytes.length; offset += 7) child.stdout.write(bytes.subarray(offset, offset + 7));
    child.stderr.write("ignored fixture details"); child.emit("close", 0);
  });
  const raw = await system_health.run({}, ctx), result = JSON.parse(raw);
  assert.equal(result.checks.antivirus.rows[0].name, "夹具杀软");
  noLeak(raw, ["ignored fixture details"]);
});

test("system output projects bounded fields, redacts token names and omits accounts/commands", async (t) => {
  const { ctx } = fixture(t); platform(t, "win32");
  const data = goodHealth(), token = "sk-proj-" + "L3".repeat(24);
  data.startup.rows = Array.from({ length: 70 }, () => ({ name: token, location: "user_registry", command: "private command with secret", user: "private account" }));
  (data.antivirus.rows[0] as any).credential = "never transmit me";
  runner(t, (child) => child.complete(data));
  const raw = await system_health.run({}, ctx), result = JSON.parse(raw);
  noLeak(raw, [token, "private command with secret", "private account", "never transmit me"]);
  assert.equal(result.checks.startup.rows.length, 64); assert.equal(result.checks.startup.truncated, true);
  assert.deepEqual(result.checks.startup.rows[0], { name: "[redacted]", location: "user_registry" });
  assert.equal(result.status, "partial");
});

for (const mode of ["invalid_json", "empty", "malformed_row", "failed_exit", "stdout_limit", "stderr_limit"] as const) {
  test(`system ${mode} remains unknown and never returns raw process output`, async (t) => {
    const { ctx } = fixture(t); platform(t, "win32");
    const marker = "fixture-secret-never-return";
    runner(t, (child) => {
      if (mode === "invalid_json") child.complete(marker);
      if (mode === "empty") child.complete(Object.fromEntries(Object.keys(goodHealth()).map((key) => [key, observed([])])));
      if (mode === "malformed_row") child.complete(Object.fromEntries(Object.keys(goodHealth()).map((key) => [key, observed([{ private: marker }])])));
      if (mode === "failed_exit") { child.stderr.write(marker); child.complete(goodHealth(), 1); }
      if (mode === "stdout_limit") child.stdout.write(marker.repeat(10_000));
      if (mode === "stderr_limit") child.stderr.write(marker.repeat(10_000));
    });
    const raw = await system_health.run({}, ctx), result = JSON.parse(raw);
    allReasons(result, mode === "empty" ? "no_records" : mode === "failed_exit" ? "process_failed" : mode.endsWith("limit") ? "output_limit" : "invalid_output");
    noLeak(raw, [marker]); assert.ok(raw.length < 5000);
  });
}

test("pre-aborted system checks never spawn; in-flight abort kills only the mock and removes listeners", async (t) => {
  const { ctx } = fixture(t); platform(t, "win32");
  const calls = runner(t), controller = new AbortController();
  controller.abort();
  allReasons(JSON.parse(await system_health.run({}, { ...ctx, signal: controller.signal })), "cancelled");
  assert.equal(calls.length, 0);
  const live = new AbortController();
  const pending = system_health.run({}, { ...ctx, signal: live.signal });
  live.abort();
  allReasons(JSON.parse(await pending), "cancelled");
  assert.equal(calls[0].child.kills, 1); assert.equal(calls[0].child.unrefs, 1);
  assert.equal(calls[0].child.stdout.destroyed, true);
  assert.equal(getEventListeners(live.signal, "abort").length, 0);
  calls[0].child.emit("error", new Error("late fixture error")); // no unhandled late error
});

test("system timeout settles even when child never closes or termination throws", async (t) => {
  const { ctx } = fixture(t); platform(t, "win32");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = runner(t), controller = new AbortController();
  const pending = system_health.run({}, { ...ctx, signal: controller.signal });
  calls[0].child.kill = () => { throw new Error("fixture-only failed kill"); };
  t.mock.timers.tick(15_001);
  allReasons(JSON.parse(await pending), "timeout");
  assert.equal(calls[0].child.unrefs, 1); assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("guard role advertises the three guard tools, write/exec ask, and honest quarantine/CVE boundaries", () => {
  const role = JSON.parse(readFileSync(new URL("../roles/guard.json", import.meta.url), "utf8"));
  assert.ok(role.tools.includes("workspace_scan"));
  assert.ok(role.tools.includes("workspace_quarantine"));
  assert.ok(role.tools.includes("system_health"));
  assert.equal(role.permissions.write, "ask");
  assert.equal(role.permissions.exec, "ask");
  assert.match(role.persona, /not_checked/);
  assert.match(role.persona, /workspace_quarantine/);
  assert.match(role.persona, /\.crane-quarantine/);
  assert.match(role.persona, /SHA-256/);
  assert.match(role.persona, /OS 沙箱/);
  assert.ok(!role.tools.includes("bash"));
});
