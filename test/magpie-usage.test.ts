import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { DeviceStore } from "../src/auth.ts";
import { startServer } from "../src/server.ts";
import { UsageLedger } from "../src/usage.ts";
import { discoverMagpieDataDir, readMagpieSyncState, syncMagpieUsage, writeMagpieSyncState } from "../src/magpie-usage.ts";
import { tempHome } from "./helpers.ts";

test("Magpie usage import deduplicates, skips Crane's own records, and never writes emails or secrets", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "crane-magpie-imp-"));
  const mpDir = join(dir, "magpie");
  const home = join(dir, "home");
  mkdirSync(mpDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const usagePath = join(mpDir, "usage.jsonl");
  const months = ["2026-09-12T10:00:00Z", "2026-10-15T12:00:00Z", "2026-11-05T08:00:00Z"];
  const lines: string[] = [];
  let expectedInput = 0, expectedOutput = 0, expectedCacheRead = 0, expectedReasoning = 0;

  for (let i = 0; i < 2500; i++) {
    const baseTs = Date.parse(months[i % months.length]) + i * 1000;
    const isCrane = i % 25 === 0;
    const isErr = i % 19 === 0;
    const inp = 100 + (i % 50);
    const outp = 20 + (i % 30);
    const cr = (i % 7) * 10;
    const reas = i % 11;
    lines.push(JSON.stringify({
      route_id: 10_000_000 + i,
      t: new Date(baseTs).toISOString(),
      agent: isCrane ? "crane" : (i % 2 === 0 ? "claude" : "codex"),
      provider: i % 3 === 0 ? "anthropic" : "openai",
      providerAccount: "secret.user@example.test",
      providerKeyId: "pk_live_abc",
      model: i % 2 === 0 ? "claude-sonnet" : "gpt-5",
      in: inp,
      out: outp,
      cache_read: cr,
      cache_write: 5,
      reasoning: reas,
      ms: 420 + (i % 100),
      ttft_ms: 150,
      status: isErr ? 429 : 200,
      ...(isErr ? { err: "Rate limit for secret.user@example.test with Bearer sk-test-secret-1234567890abcdef" } : {}),
    }));
    if (!isCrane) {
      expectedInput += inp;
      expectedOutput += outp;
      expectedCacheRead += cr;
      expectedReasoning += reas;
    }
  }
  writeFileSync(usagePath, lines.join("\n") + "\n", "utf8");

  const ledger = new UsageLedger(home);
  const res1 = await syncMagpieUsage(ledger, home, { file: usagePath });
  assert.equal(res1.detected, true);
  assert.equal(res1.scannedLines, 2500);
  assert.equal(res1.skippedCraneOwn, 100);
  assert.equal(res1.imported, 2400);
  assert.deepEqual(res1.monthsTouched, ["2026-09", "2026-10", "2026-11"]);

  // Verify zero emails or secrets anywhere on disk in home/usage or home/state
  for (const f of readdirSync(join(home, "usage"))) {
    const raw = readFileSync(join(home, "usage", f), "utf8");
    assert.doesNotMatch(raw, /secret\.user|example\.test|sk-test-secret/);
  }
  const syncStateRaw = readFileSync(join(home, "state", "magpie-usage-sync.json"), "utf8");
  assert.doesNotMatch(syncStateRaw, /secret\.user|example\.test|sk-test-secret/);

  const sum1 = ledger.summary({ since: undefined, source: "magpie" });
  assert.equal(sum1.totals.calls, 2400);
  assert.equal(sum1.totals.input, expectedInput);
  assert.equal(sum1.totals.output, expectedOutput);
  assert.equal(sum1.totals.cacheRead, expectedCacheRead);
  assert.equal(sum1.totals.reasoning, expectedReasoning);

  // Idempotent full rescan imports zero duplicates
  const resFull = await syncMagpieUsage(ledger, home, { file: usagePath, full: true });
  assert.equal(resFull.imported, 0);
  assert.equal(resFull.skippedDuplicates, 2400);

  // Append 50 new lines -> incremental offset sync reads only those 50 lines
  const appended: string[] = [];
  for (let i = 0; i < 50; i++) {
    appended.push(JSON.stringify({
      route_id: 20_000_000 + i,
      t: "2026-11-17T10:00:00Z",
      agent: "codex",
      provider: "openai",
      providerAccount: "another.person@example.test",
      model: "gpt-5",
      in: 1000,
      out: 250,
      ms: 300,
      status: 200,
    }));
  }
  appendFileSync(usagePath, appended.join("\n") + "\n", "utf8");
  const resInc = await syncMagpieUsage(ledger, home, { file: usagePath });
  assert.equal(resInc.incremental, true);
  assert.equal(resInc.scannedLines, 50);
  assert.equal(resInc.imported, 50);
  assert.equal(ledger.summary({ source: "magpie" }).totals.calls, 2450);
});

test("Magpie usage file import prices with Crane (credits fallback, no CSV enrichment) and HTTP /api/usage/import-magpie ignores autoSync", async (t) => {
  const mpDir = mkdtempSync(join(tmpdir(), "crane-mp-api-"));
  const { home, rolesDir } = tempHome([]);
  t.after(() => {
    rmSync(mpDir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  writeFileSync(join(mpDir, "usage.jsonl"), [
    JSON.stringify({ route_id: 555001, t: new Date().toISOString(), agent: "claude", provider: "anthropic", model: "claude-sonnet", in: 500, out: 100, ms: 200, status: 200, credits: 0.425 }),
    "{broken-json-line",
  ].join("\n") + "\n");

  // One-shot direct import through the magpieDir option (no magpie CLI, no CSV cost enrichment).
  const ledger = new UsageLedger(home);
  const dry = await syncMagpieUsage(ledger, home, { magpieDir: mpDir, dryRun: true });
  assert.equal(dry.detected, true);
  assert.equal(dry.imported, 1);
  assert.equal(dry.skippedMalformed, 1);
  assert.equal(ledger.summary({ source: "magpie" }).totals.calls, 0, "dryRun must not write usage JSONL");

  const live = await syncMagpieUsage(ledger, home, { magpieDir: mpDir });
  assert.equal(live.imported, 1);
  // No Crane price for this model in a fresh home -> the record's own credits are the cost.
  assert.equal(ledger.summary({ source: "magpie" }).totals.cost, 0.425);

  // HTTP endpoint check: blocks cross-site origin, ignores arbitrary file parameters and the legacy autoSync flag
  const prevData = process.env.CRANE_MAGPIE_DATA_DIR;
  process.env.CRANE_MAGPIE_DATA_DIR = mpDir;
  t.after(() => { if (prevData === undefined) delete process.env.CRANE_MAGPIE_DATA_DIR; else process.env.CRANE_MAGPIE_DATA_DIR = prevData; });

  writeMagpieSyncState(home, { version: 1, autoSync: false, totalImported: 1 });
  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false });
  t.after(() => new Promise<void>((r) => server.close(() => r())));

  const { token } = devices.create("Phone");
  const base = `http://127.0.0.1:${port}`;
  const xOrigin = await fetch(`${base}/api/usage/import-magpie`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, origin: "https://evil.example", "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(xOrigin.status, 403);

  const synced = await fetch(`${base}/api/usage/import-magpie`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ autoSync: true, file: "/etc/passwd" }),
  });
  assert.equal(synced.status, 200);
  const body = await synced.json() as any;
  assert.equal(body.ok, true);
  assert.equal(body.magpie.detected, true);
  assert.equal(body.magpie.autoSync, false, "autoSync is ignored; Crane never schedules Magpie imports");
  assert.equal(body.magpie.binAvailable, false, "Crane never probes the magpie CLI");
  assert.equal(readMagpieSyncState(home).autoSync, false, "the legacy autoSync preference is not persisted from requests");

  const getRes = await (await fetch(`${base}/api/usage?since=all&source=magpie`, { headers: { authorization: `Bearer ${token}` } })).json() as any;
  assert.equal(getRes.totals.magpieCalls, 1);
  assert.equal(getRes.magpie.autoSync, false);
  assert.equal(getRes.magpie.binAvailable, false);
  assert.ok(crane.audit.tail(10).some((e) => e.kind === "magpie_usage_synced"));
});

test("legacy autoSync=true state: starting the server creates no Magpie timer, runs no import and spawns no magpie process", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "crane-mp-legacy-"));
  const { home, rolesDir } = tempHome([]);
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
  // Put usage.jsonl where pre-R1-31 discovery looked first without an override (XDG_CONFIG_HOME/magpie, then
  // ~/.config, APPDATA, ~/Library/Application Support), and point CRANE_MAGPIE_BIN at a mock CLI. With no
  // CRANE_MAGPIE_DATA_DIR the old code always ran `magpie data` (and `magpie usage --csv all` while importing),
  // so the old server would spawn here on startup and on every GET /api/usage.
  const xdg = join(root, "xdg");
  const mpDir = join(xdg, "magpie");
  mkdirSync(mpDir, { recursive: true });
  mkdirSync(join(root, "appdata"), { recursive: true });
  writeFileSync(join(mpDir, "usage.jsonl"), JSON.stringify({ route_id: 777001, t: new Date().toISOString(), agent: "codex", provider: "openai", model: "gpt-5", in: 10, out: 5, ms: 50, status: 200 }) + "\n");
  const mockBin = join(root, "magpie-mock.mjs");
  writeFileSync(mockBin, `process.stdout.write(process.argv[2] === "data" ? "files: ${mpDir.replace(/\\/g, "\\\\")}\\n" : "");\n`);
  const envPatch: Record<string, string | undefined> = { CRANE_MAGPIE_DATA_DIR: undefined, XDG_CONFIG_HOME: xdg, APPDATA: join(root, "appdata"), CRANE_MAGPIE_BIN: mockBin };
  const prevEnv = new Map(Object.keys(envPatch).map((k) => [k, process.env[k]] as const));
  for (const [k, v] of Object.entries(envPatch)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  t.after(() => { for (const [k, v] of prevEnv) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  // Old state file written by a pre-R1-31 build with auto sync switched on.
  writeMagpieSyncState(home, { version: 1, autoSync: true, totalImported: 3 });
  assert.equal(readMagpieSyncState(home).autoSync, true, "old autoSync field stays readable");

  // Watch every child_process entry point (CJS object + ESM named exports) and every interval created.
  // Only magpie-related calls (the mock CLI or a `magpie` binary) count, so unrelated helper processes don't trip it.
  const cp = createRequire(import.meta.url)("node:child_process");
  const names = ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const;
  const originals = new Map<string, any>();
  const spawned: string[] = [];
  const isMagpieCall = (args: any[]) => [args[0], ...(Array.isArray(args[1]) ? args[1] : [])]
    .map((a) => String(a))
    .some((a) => a === mockBin || /(^|[\\/\s])magpie(\.exe|\.cmd)?(\s|$)/i.test(a));
  for (const n of names) {
    originals.set(n, cp[n]);
    cp[n] = (...args: any[]) => { if (isMagpieCall(args)) spawned.push(`${n}:${[args[0], ...(Array.isArray(args[1]) ? args[1] : [])].join(" ")}`); return originals.get(n)(...args); };
  }
  syncBuiltinESMExports();
  const realSetInterval = globalThis.setInterval;
  const intervals: number[] = [];
  globalThis.setInterval = ((fn: any, ms?: number, ...rest: any[]) => { intervals.push(Number(ms ?? 0)); return realSetInterval(fn, ms, ...rest); }) as typeof setInterval;
  const restore = () => {
    for (const n of names) cp[n] = originals.get(n);
    syncBuiltinESMExports();
    globalThis.setInterval = realSetInterval;
  };
  t.after(restore);

  // Positive control: a call through the ESM named import (the same binding src/ modules use) is recorded.
  assert.match(execFileSync(process.execPath, [mockBin, "data"], { encoding: "utf8" }), /^files: /);
  assert.equal(spawned.length, 1, `the watch must see a magpie call made through the ESM import (saw ${JSON.stringify(spawned)})`);
  spawned.length = 0;

  const crane = new Crane({ home, rolesDir });
  // automations on (the old code restored the Magpie timer only on this path); channels/recovery off to keep the run hermetic.
  const { server, port, devices } = await startServer(crane, { port: 0, channels: false, recover: false });
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const { token } = devices.create("Phone");
  const view = await (await fetch(`http://127.0.0.1:${port}/api/usage?since=all&source=magpie`, { headers: { authorization: `Bearer ${token}` } })).json() as any;
  await new Promise((r) => setTimeout(r, 150));
  restore();

  assert.deepEqual(spawned, [], "no magpie process may be started (no magpie CLI probe, no CSV enrichment)");
  assert.ok(!intervals.includes(10 * 60_000), `no 10-minute Magpie sync interval may be created (saw ${intervals.join(",")})`);
  assert.equal(view.magpie.detected, true);
  assert.equal(view.magpie.autoSync, false, "API reports autoSync=false even when the old state says true");
  assert.equal(view.magpie.binAvailable, false);
  assert.equal(view.totals.magpieCalls ?? 0, 0, "nothing is imported until the user asks");
  const st = readMagpieSyncState(home);
  assert.equal(st.lastSyncAt, undefined, "no background import ran at startup");
  assert.equal(st.totalImported, 3);
  assert.equal(st.autoSync, true, "the legacy field is left as-is on disk");
});

test("Magpie data dir discovery: magpieDir > CRANE_MAGPIE_DATA_DIR > fixed candidates, read-only", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "crane-mp-disc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const explicit = join(dir, "explicit");
  const envDir = join(dir, "env");
  const xdg = join(dir, "xdg");
  for (const d of [explicit, envDir, join(xdg, "magpie")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(explicit, "usage.jsonl"), "");
  writeFileSync(join(envDir, "usage.jsonl"), "");
  writeFileSync(join(xdg, "magpie", "usage.jsonl"), "");

  assert.deepEqual(discoverMagpieDataDir({ magpieDir: explicit, env: { CRANE_MAGPIE_DATA_DIR: envDir } }), { dir: explicit, usageFile: join(explicit, "usage.jsonl") });
  assert.deepEqual(discoverMagpieDataDir({ env: { CRANE_MAGPIE_DATA_DIR: envDir, XDG_CONFIG_HOME: xdg } }), { dir: envDir, usageFile: join(envDir, "usage.jsonl") });
  assert.deepEqual(discoverMagpieDataDir({ env: { XDG_CONFIG_HOME: xdg } }), { dir: join(xdg, "magpie"), usageFile: join(xdg, "magpie", "usage.jsonl") });
  // An explicit dir without usage.jsonl is reported but not detected (no fallback to other dirs).
  assert.deepEqual(discoverMagpieDataDir({ magpieDir: join(dir, "missing"), env: { XDG_CONFIG_HOME: xdg } }), { dir: join(dir, "missing"), usageFile: null });
});
