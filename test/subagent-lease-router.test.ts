import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Crane } from "../src/engine.ts";
import { ProviderInstanceStore } from "../src/provider-instances.ts";
import { NoIdleAccountError, QuotaAggregator } from "../src/quota-aggregator.ts";
import { QuotaStore } from "../src/quota-store.ts";
import { UsageLedger } from "../src/usage.ts";
import { ProviderVault } from "../src/vault.ts";
import { fakeModel, tempHome } from "./helpers.ts";

function makeTempDir(t: any, prefix = "crane-lease-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

test("QuotaAggregator: builds per-vendor segmented 5h & weekly bars and redacts unified-quotas.json", async (t) => {
  const root = makeTempDir(t);
  const home = join(root, "crane");
  const userHome = join(root, "user");
  mkdirSync(userHome, { recursive: true });

  const instances = new ProviderInstanceStore(home, { userHome });
  const vault = new ProviderVault(home);
  const quotas = new QuotaStore(home);
  const ledger = new UsageLedger(home);

  instances.create({
    id: "agy-1",
    agent: "antigravity",
    displayName: "owner@example.com Main",
    authStatus: "signed_in",
    poolTags: ["main"],
    quotaWindows: [
      { name: "5 hours", used: 30, remaining: 70, resetsAt: "2099-01-01T05:00:00Z" },
      { name: "Weekly", used: 10, remaining: 90, resetsAt: "2099-01-07T00:00:00Z" },
    ],
    sharedFromPrimary: false,
  });
  instances.create({
    id: "agy-2",
    agent: "antigravity",
    displayName: "Backup Agy",
    authStatus: "signed_in",
    poolTags: ["subagent-idle"],
    quotaWindows: [
      { name: "5h", used: 0, remaining: 100 },
    ],
    sharedFromPrimary: false,
  });
  instances.create({
    id: "claude-1",
    agent: "claude-code",
    displayName: "Claude Team",
    authStatus: "unknown",
    poolTags: ["main"],
    sharedFromPrimary: false,
  });

  // Seed QuotaStore for a vault provider as well
  const p = vault.add({ preset: "ollama", name: "Local" });
  await quotas.refresh(p.id, async () => ({
    accounts: [
      {
        provider: "claude",
        kind: "subscription",
        user: "secret-user@example.com",
        plan: "max",
        windows: [{ name: "5 hours", used: 40, remaining: 60 }],
      },
    ],
  }));

  // Seed 5h usage ledger entry for agy-1
  ledger.record("assistant", {
    accountId: "agy-1",
    provider: "antigravity",
    model: "gemini-4-hydrogen",
    status: "ok",
    usage: { input: 1200, output: 300 },
    latencyMs: 120,
  });

  const agg = new QuotaAggregator({ home, instances, vault, quotas, ledger });
  t.after(() => agg.close());

  const snap = agg.snapshot();
  assert.equal(snap.summary.totalAccounts, 4);
  assert.equal(snap.summary.healthyAccounts, 4);

  const g5 = snap.bars.find((b) => b.id === "google:5h")!;
  assert.ok(g5);
  assert.equal(g5.segments.length, 2);
  assert.equal(g5.totalRemainingPercent, 85);
  assert.equal(g5.segments[0].usageTokens5h, 1500);
  assert.equal(g5.segments[0].usageCalls5h, 1);

  const gw = snap.bars.find((b) => b.id === "google:weekly")!;
  assert.ok(gw);
  assert.equal(gw.segments.length, 2);
  assert.equal(gw.segments.find((s) => s.accountId === "agy-2")?.remainingPercent, null, "unknown window stays null");

  const a5 = snap.bars.find((b) => b.id === "anthropic:5h")!;
  assert.ok(a5);
  assert.equal(a5.segments.length, 2);

  const raw = readFileSync(agg.file, "utf8");
  assert.equal(raw.includes("owner@example.com"), false, "emails are masked before persistence");
  assert.equal(raw.includes("secret-user@example.com"), false);
  assert.deepEqual(agg.readCached(), snap);
});

test("QuotaAggregator counts configured Code credentials without snapshots and excludes retired or orphaned accounts", async (t) => {
  const root = makeTempDir(t);
  const home = join(root, "crane");
  const userHome = join(root, "user");
  const instances = new ProviderInstanceStore(home, { userHome });
  const vault = new ProviderVault(home, { userHome });
  const quotas = new QuotaStore(home);
  const agg = new QuotaAggregator({ home, instances, vault, quotas });
  t.after(() => agg.close());
  const now = Date.now();

  const api = vault.add({ preset: "openai", name: "API fixture" });
  const ready = vault.addKey(api.id, "fixture-ready-quota-key");
  vault.addKey(api.id, "fixture-expired-quota-key", "Expired", { expiresAt: new Date(now - 60_000).toISOString() });
  const disabled = vault.addKey(api.id, "fixture-disabled-quota-key");
  vault.updateKey(api.id, disabled.id, { enabled: false });
  const withoutQuotas = agg.snapshot({ now, persist: false });
  assert.deepEqual(withoutQuotas.summary, { totalAccounts: 3, healthyAccounts: 1, activeLeases: 0 });
  assert.deepEqual(withoutQuotas.bars, [], "unknown provider quota remains unmeasured");

  const oauthProvider = vault.linkChatGPT({ id: "cgfixture92", label: "Native fixture" }, ["fixture-model"]);
  const native = oauthProvider.accounts![0];
  const magpieDir = join(userHome, ".config", "magpie");
  mkdirSync(magpieDir, { recursive: true });
  writeFileSync(join(magpieDir, "gateway.json"), JSON.stringify({ addr: "127.0.0.1:4556" }));
  const retired = vault.add({ protocol: "openai", name: "Retired fixture", baseUrl: "http://127.0.0.1:4556/v1", key: "fixture-retired-quota-key" });
  const credentialless = vault.add({ preset: "anthropic", name: "No credentials" });
  vault.add({ preset: "ollama", name: "Keyless fixture" });
  instances.create({ id: "cli-fixture", agent: "codex", authStatus: "signed_in", sharedFromPrimary: false });
  assert.deepEqual(agg.snapshot({ now, persist: false }).summary, { totalAccounts: 6, healthyAccounts: 4, activeLeases: 0 });

  await quotas.refresh(api.id, async () => ({ accounts: [
    { id: ready.id, provider: "openai", kind: "balance", windows: [{ name: "Daily", remaining: 80 }] },
    { id: "alternate-row", poolAccountId: ready.id, provider: "openai", kind: "balance", windows: [{ name: "Weekly", remaining: 70 }] },
    { id: "removed-row", poolAccountId: "removed-key", provider: "openai", kind: "balance", windows: [] },
  ] }), now);
  await quotas.refresh(oauthProvider.id, async () => ({ accounts: [
    { id: "native-row", poolAccountId: native.id, provider: "chatgpt", kind: "subscription", windows: [{ name: "5h", remaining: 0, resetsAt: new Date(now + 60_000).toISOString() }] },
  ] }), now);
  await quotas.refresh(retired.id, async () => ({ accounts: [{ id: "retired-row", provider: "grok" }] }), now);
  await quotas.refresh(credentialless.id, async () => ({ accounts: [{ id: "legacy-report", provider: "anthropic" }] }), now);

  const snapshot = agg.snapshot({ now, persist: false });
  assert.deepEqual(snapshot.summary, { totalAccounts: 6, healthyAccounts: 3, activeLeases: 0 });
  const segments = snapshot.bars.flatMap((bar) => bar.segments);
  assert.equal(segments.filter((segment) => segment.accountId === ready.id && segment.healthy && segment.source === "vault").length, 2);
  assert.equal(segments.find((segment) => segment.accountId === native.id)?.healthy, false);
  assert.equal(segments.find((segment) => segment.accountId === native.id)?.source, "subscription");
  assert.equal(segments.some((segment) => segment.vendor === "grok" || segment.accountId === "removed-key"
    || segment.accountId.endsWith(".legacy-report")), false);
});

test("Idle-First lease router: prefers activeLeases === 0, enforces concurrencyLimit, tags, and quota exhaustion", (t) => {
  const root = makeTempDir(t);
  const home = join(root, "crane");
  const instances = new ProviderInstanceStore(home, { userHome: root });

  instances.create({ id: "main-1", agent: "antigravity", poolTags: ["main"], authStatus: "signed_in", concurrencyLimit: 2, sharedFromPrimary: false });
  instances.create({ id: "sub-1", agent: "antigravity", poolTags: ["subagent-idle"], authStatus: "signed_in", concurrencyLimit: 2, sharedFromPrimary: false });
  instances.create({ id: "sub-2", agent: "antigravity", poolTags: ["subagent-idle"], authStatus: "signed_in", concurrencyLimit: 2, sharedFromPrimary: false });
  instances.create({ id: "sub-3", agent: "antigravity", poolTags: ["subagent-idle"], authStatus: "signed_in", concurrencyLimit: 2, sharedFromPrimary: false });
  instances.create({
    id: "sub-empty",
    agent: "antigravity",
    poolTags: ["subagent-idle"],
    authStatus: "signed_in",
    concurrencyLimit: 2,
    quotaWindows: [{ name: "5h", used: 100, remaining: 0, resetsAt: "2099-01-01T00:00:00Z" }],
    sharedFromPrimary: false,
  });

  const agg = new QuotaAggregator({ home, instances });
  t.after(() => agg.close());

  // 3 concurrent leases on subagent-idle pick the 3 distinct idle accounts (never main-1 or sub-empty)
  const l1 = agg.acquireAccountLease({ poolTags: ["subagent-idle"], excludeAccountIds: ["main-1"] })!;
  const l2 = agg.acquireAccountLease({ poolTags: ["subagent-idle"], excludeAccountIds: ["main-1"] })!;
  const l3 = agg.acquireAccountLease({ poolTags: ["subagent-idle"], excludeAccountIds: ["main-1"] })!;
  assert.deepEqual(new Set([l1.accountId, l2.accountId, l3.accountId]), new Set(["sub-1", "sub-2", "sub-3"]));
  assert.equal(instances.get("main-1")?.activeLeases, 0);

  // Release l2 -> sub-2 becomes idle (activeLeases === 0) and MUST be picked ahead of busy sub-1/sub-3!
  const freedId = l2.accountId;
  l2.release();
  const l4 = agg.acquireAccountLease({ poolTags: ["subagent-idle"] })!;
  assert.equal(l4.accountId, freedId, "idle account (activeLeases === 0) beats busy accounts");

  // Fill remaining capacity up to concurrencyLimit=2 (total 6 slots across 3 accounts)
  const l5 = agg.acquireAccountLease({ poolTags: ["subagent-idle"] })!;
  const l6 = agg.acquireAccountLease({ poolTags: ["subagent-idle"] })!;
  const l7 = agg.acquireAccountLease({ poolTags: ["subagent-idle"] })!;
  assert.ok(l5 && l6 && l7);
  assert.equal(agg.acquireAccountLease({ poolTags: ["subagent-idle"] }), null, "all subagent slots saturated");

  for (const l of [l1, l3, l4, l5, l6, l7]) l.release();
  assert.equal(instances.get("sub-1")?.activeLeases, 0);
  assert.equal(instances.get("sub-2")?.activeLeases, 0);
  assert.equal(instances.get("sub-3")?.activeLeases, 0);
});

test("Lease watchdog auto-releases leaked leases after leaseTimeoutMs and renew() extends lifetime", async (t) => {
  const root = makeTempDir(t);
  const home = join(root, "crane");
  const instances = new ProviderInstanceStore(home, { userHome: root });
  instances.create({ id: "sub-wd", agent: "codex", poolTags: ["subagent-idle"], concurrencyLimit: 1, sharedFromPrimary: false });

  const agg = new QuotaAggregator({ home, instances });
  t.after(() => agg.close());

  const lease = agg.acquireAccountLease({ poolTags: ["subagent-idle"], leaseTimeoutMs: 40 })!;
  assert.equal(instances.get("sub-wd")?.activeLeases, 1);
  assert.equal(lease.released, false);

  await new Promise((r) => setTimeout(r, 90));
  assert.equal(lease.released, true, "watchdog released leaked lease");
  assert.equal(instances.get("sub-wd")?.activeLeases, 0);

  // Renew keeps lease alive past initial window
  const lease2 = agg.acquireAccountLease({ poolTags: ["subagent-idle"], leaseTimeoutMs: 50 })!;
  await new Promise((r) => setTimeout(r, 25));
  lease2.renew(120);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(lease2.released, false, "renewed lease stayed active");
  assert.equal(instances.get("sub-wd")?.activeLeases, 1);
  lease2.release();
  assert.equal(instances.get("sub-wd")?.activeLeases, 0);
});

test("runWithAccountLease handles 429 cooldown failover across idle pool and fails cleanly when all exhausted", async (t) => {
  const root = makeTempDir(t);
  const home = join(root, "crane");
  const instances = new ProviderInstanceStore(home, { userHome: root });
  instances.create({ id: "s1", agent: "antigravity", poolTags: ["subagent-idle"], authStatus: "signed_in", sharedFromPrimary: false });
  instances.create({ id: "s2", agent: "antigravity", poolTags: ["subagent-idle"], authStatus: "signed_in", sharedFromPrimary: false });
  instances.create({ id: "s3", agent: "antigravity", poolTags: ["subagent-idle"], authStatus: "signed_in", sharedFromPrimary: false });

  const agg = new QuotaAggregator({ home, instances });
  t.after(() => agg.close());

  const now = 1_000_000;
  const tried: string[] = [];
  const res = await agg.runWithAccountLease({ poolTags: ["subagent-idle"], now }, async (lease) => {
    tried.push(lease.accountId);
    if (lease.accountId === "s1") {
      throw Object.assign(new Error("429 Too Many Requests"), { status: 429, retryAfterMs: 30_000 });
    }
    return `ok-from-${lease.accountId}`;
  });

  assert.equal(res.value, "ok-from-s2");
  assert.equal(res.attempts, 2);
  assert.deepEqual(tried, ["s1", "s2"]);
  assert.ok((instances.get("s1")?.cooldownUntil ?? 0) === now + 30_000);
  assert.equal(instances.get("s1")?.activeLeases, 0);
  assert.equal(instances.get("s2")?.activeLeases, 0);

  // s1 remains skipped during cooldown
  const nextLease = agg.acquireAccountLease({ poolTags: ["subagent-idle"], now: now + 10_000 })!;
  assert.notEqual(nextLease.accountId, "s1");
  nextLease.release();

  // After cooldown passes, s1 is eligible again
  const recovered = agg.acquireAccountLease({ poolTags: ["subagent-idle"], now: now + 35_000 });
  assert.ok(recovered);
  recovered.release();

  // When all candidates return 429, error propagates and zero leases remain held
  await assert.rejects(
    agg.runWithAccountLease({ poolTags: ["subagent-idle"], now: now + 40_000 }, async () => {
      throw Object.assign(new Error("429 exhausted"), { status: 429, retryAfterMs: 60_000 });
    }),
    /429 exhausted/,
  );
  for (const id of ["s1", "s2", "s3"]) assert.equal(instances.get(id)?.activeLeases, 0);

  // Empty tag throws NoIdleAccountError
  await assert.rejects(
    agg.runWithAccountLease({ poolTags: ["non-existent-tag"] }, async () => "never"),
    (e: unknown) => e instanceof NoIdleAccountError,
  );
});

test("Crane delegateTask integrates Idle-First subagentRouting: excludes parent account and fails over on 429", async (t) => {
  const root = makeTempDir(t);
  const logFile = join(root, "acp-calls.jsonl");

  // Fake ACP script that logs which --gemini-dir ran, and returns 429 auth/rate error for sub-1
  const fakeAcp = join(root, "fake-sub-agy.mjs");
  writeFileSync(fakeAcp, `
import { appendFileSync } from "node:fs";
const argv = process.argv.slice(2);
const gIdx = argv.indexOf("--gemini-dir");
const geminiDir = gIdx >= 0 ? argv[gIdx + 1] : "";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let buf = "", sid = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!l) continue;
    const m = JSON.parse(l);
    if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    else if (m.method === "session/new") { sid = "s-1"; send({ id: m.id, result: { sessionId: sid } }); }
    else if (m.method === "session/prompt") {
      appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ geminiDir }) + "\\n");
      if (geminiDir.endsWith("prof-sub-1")) {
        send({ id: m.id, error: { code: -32029, message: "429 rate limit exceeded on sub-1" } });
      } else {
        send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "report-from-" + geminiDir.split(/[\\\\/]/).pop() } } } });
        send({ id: m.id, result: { stopReason: "end_turn" } });
      }
    }
  }
});
`);

  const model = await fakeModel([
    { tools: [{ name: "task", args: { role: "researcher", prompt: "Analyze module A" } }] },
    { text: "Parent finished using delegated finding." },
  ]);

  const dirs = tempHome([
    {
      id: "lead",
      name: "Lead",
      persona: "Lead planner",
      runtime: "agent",
      tools: ["task"],
      delegates: ["researcher"],
      permissions: { exec: "allow" },
      subagentRouting: { mode: "idle-first", poolTags: ["subagent-idle"], agent: "antigravity", excludeParentAccount: true },
      accounts: [{ id: "m", provider: "openai", model: "test-m", apiKey: "sk-lead-12345678", baseUrl: model.url }],
      snapshots: { enabled: false },
    },
    {
      id: "researcher",
      name: "Researcher",
      persona: "Careful researcher",
      runtime: "agent",
      tools: [],
      accounts: [],
      snapshots: { enabled: false },
    },
  ]);

  const crane = new Crane(dirs);
  t.after(() => crane.close());

  crane.providerInstances.create({
    id: "agy-main",
    agent: "antigravity",
    poolTags: ["main", "subagent-idle"],
    authStatus: "signed_in",
    binaryPath: process.execPath,
    args: [fakeAcp],
    profileDir: join(root, "prof-main"),
    sharedFromPrimary: false,
  });
  crane.providerInstances.create({
    id: "agy-sub-1",
    agent: "antigravity",
    poolTags: ["subagent-idle"],
    authStatus: "signed_in",
    binaryPath: process.execPath,
    args: [fakeAcp],
    profileDir: join(root, "prof-sub-1"),
    sharedFromPrimary: false,
  });
  crane.providerInstances.create({
    id: "agy-sub-2",
    agent: "antigravity",
    poolTags: ["subagent-idle"],
    authStatus: "signed_in",
    binaryPath: process.execPath,
    args: [fakeAcp],
    profileDir: join(root, "prof-sub-2"),
    sharedFromPrimary: false,
  });

  // Pretend parent turn also holds agy-main busy so both excludeParentAccount AND idle-first avoid agy-main
  assert.equal(crane.providerInstances.acquireLeaseSlot("agy-main", true), true);
  t.after(() => crane.providerInstances.releaseLeaseSlot("agy-main"));

  const final = await crane.send("lead", "lead-sess-1", "Run research on module A");
  assert.equal(final, "Parent finished using delegated finding.");

  const calls = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(calls.length, 2, "sub-1 failed with 429 then failed over to sub-2");
  assert.ok(calls[0].geminiDir.endsWith("prof-sub-1"));
  assert.ok(calls[1].geminiDir.endsWith("prof-sub-2"));
  assert.ok(!calls.some((c) => c.geminiDir.endsWith("prof-main")), "parent account was never burned");
  assert.ok((crane.providerInstances.get("agy-sub-1")?.cooldownUntil ?? 0) > Date.now(), "sub-1 entered 429 cooldown");
  assert.equal(crane.providerInstances.get("agy-sub-1")?.activeLeases, 0);
  assert.equal(crane.providerInstances.get("agy-sub-2")?.activeLeases, 0);
  await model.close();
});

test("QuotaAggregator uses bottleneck window and case/tilde-safe excludeProfileDirs", (t) => {
  const root = makeTempDir(t);
  const home = join(root, "crane");
  const userHome = join(root, "user");
  mkdirSync(userHome, { recursive: true });
  const instances = new ProviderInstanceStore(home, { userHome });

  instances.create({
    id: "agy-multi",
    agent: "antigravity",
    authStatus: "signed_in",
    poolTags: ["subagent-idle"],
    profileDir: "~/agy-prof-1",
    provision: false,
    quotaWindows: [
      { name: "5h Pro", used: 10, remaining: 90, resetsAt: "2099-01-01T05:00:00Z" },
      { name: "5h Flash", used: 100, remaining: 0, resetsAt: "2099-01-01T05:00:00Z" },
    ],
  });
  instances.create({
    id: "agy-healthy",
    agent: "antigravity",
    authStatus: "signed_in",
    poolTags: ["subagent-idle"],
    profileDir: join(root, "agy-prof-2"),
    sharedFromPrimary: false,
  });

  const agg = new QuotaAggregator({ home, instances });
  t.after(() => agg.close());

  const snap = agg.snapshot({ persist: false });
  const g5 = snap.bars.find((b) => b.id === "google:5h")!;
  const multiSeg = g5.segments.find((s) => s.accountId === "agy-multi")!;
  assert.equal(multiSeg.healthy, false);
  assert.equal(multiSeg.remainingPercent, 0, "bottleneck 0% window wins over 90% window");

  // Exclude agy-healthy via tilde or uppercase Windows path
  const excludePath = process.platform === "win32" ? join(root, "agy-prof-2").toUpperCase() : join(root, "agy-prof-2");
  assert.equal(agg.acquireAccountLease({ poolTags: ["subagent-idle"], excludeProfileDirs: [excludePath] }), null);
});
