import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { Crane } from "../src/engine.ts";
import { ProviderInstanceStore } from "../src/provider-instances.ts";
import { ReasoningDelimiterGuard, StreamBatcher } from "../src/runtimes/external.ts";
import { startServer } from "../src/server.ts";
import { fakeModel, readSSE, tempHome } from "./helpers.ts";

const FIX = (name: string) => fileURLToPath(new URL(`./fixtures/agents/${name}`, import.meta.url));
const node = process.execPath;

function makeTempDir(t: any, prefix = "crane-inst-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

function makeShim(binDir: string, name: string, scriptPath: string) {
  if (process.platform === "win32") {
    const fixture = `${name}-fixture.mjs`;
    copyFileSync(scriptPath, join(binDir, fixture));
    copyFileSync(FIX("common.mjs"), join(binDir, "common.mjs"));
    writeFileSync(join(binDir, `${name}.cmd`), `@"${node}" "%~dp0${fixture}" %*\r\n`);
  } else {
    const p = join(binDir, name);
    writeFileSync(p, `#!/bin/sh\nexec "${node}" "${scriptPath}" "$@"\n`);
    chmodSync(p, 0o755);
  }
}

test("ProviderInstanceStore: CRUD, validation, persistence, and activeLeases reset on reload", (t) => {
  const root = makeTempDir(t);
  const home = join(root, "crane");
  const userHome = join(root, "user");
  mkdirSync(userHome, { recursive: true });

  const store = new ProviderInstanceStore(home, { userHome });
  const c1 = store.create({
    id: "claude-work",
    agent: "claude-code",
    displayName: "Claude Work",
    concurrencyLimit: 3,
    poolTags: ["main", "coding"],
    backend: "acp",
  });
  assert.equal(c1.id, "claude-work");
  assert.equal(c1.agent, "claude-code");
  assert.equal(c1.concurrencyLimit, 3);
  assert.deepEqual(c1.poolTags, ["main", "coding"]);
  assert.equal(c1.activeLeases, 0);
  assert.ok(c1.profileDir?.endsWith(join("profiles", "claude-code", "claude-work")));

  const a1 = store.create({
    agent: "antigravity",
    displayName: "Antigravity Alt",
    concurrencyLimit: 2,
    poolTags: ["subagent-idle"],
    defaultModel: "gemini-4-hydrogen",
  });
  assert.equal(a1.id, "antigravity");
  assert.equal(store.list({ tag: "subagent-idle" }).length, 1);

  assert.throws(() => store.create({ id: "claude-work", agent: "claude-code" }), /already exists/);
  assert.throws(() => store.create({ agent: "mimo" }), /unsupported provider instance agent/);
  assert.throws(() => store.create({ agent: "codex", concurrencyLimit: 0 }), /concurrencyLimit/);

  const updated = store.update("claude-work", { concurrencyLimit: 5, poolTags: ["subagent-idle"], enabled: false });
  assert.equal(updated.concurrencyLimit, 5);
  assert.equal(updated.enabled, false);
  assert.equal(store.list({ enabledOnly: true }).length, 1);

  // Acquire live lease slot, reload store -> activeLeases starts at 0 so crashes never strand locks
  assert.equal(store.acquireLeaseSlot("antigravity", true), true);
  assert.equal(store.get("antigravity")?.activeLeases, 1);
  const reloaded = new ProviderInstanceStore(home, { userHome });
  assert.equal(reloaded.get("antigravity")?.activeLeases, 0);

  assert.equal(reloaded.remove("claude-work", { deleteProfileDir: true }), true);
  assert.equal(reloaded.get("claude-work"), undefined);
});

test("ProviderInstanceStore: probe discovers CLI status and ACP models without leaking HOME/USERPROFILE", async (t) => {
  const root = makeTempDir(t);
  const home = join(root, "crane");
  const userHome = join(root, "user");
  const binDir = join(root, "bin");
  mkdirSync(userHome, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const mockAcp = join(root, "mock-agy-acp.mjs");
  const probeLog = join(root, "probe-log.json");
  writeFileSync(mockAcp, `
import fs from "node:fs";
const authFail = process.argv.includes("--auth");
if (process.argv.includes("--version")) { console.log("1.5.15"); process.exit(0); }
if (process.argv.includes("--log")) {
  fs.writeFileSync(${JSON.stringify(probeLog)}, JSON.stringify({ argv: process.argv.slice(2), home: process.env.HOME, userprofile: process.env.USERPROFILE }));
}
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.method === "initialize") out({ id: m.id, result: { protocolVersion: 1, agentInfo: { version: "1.5.15" }, agentCapabilities: {} } });
    else if (m.method === "session/new") {
      if (authFail) out({ id: m.id, error: { code: -32000, message: "Authentication required" } });
      else out({ id: m.id, result: { sessionId: "s-1", models: { currentModelId: "gemini-4-hydrogen", availableModels: [{ modelId: "gemini-4-hydrogen" }, { modelId: "gemini-4-neon" }] } } });
    }
  }
});
`);

  makeShim(binDir, "claude", FIX("fake-claude.mjs"));
  makeShim(binDir, "agy", mockAcp);

  const store = new ProviderInstanceStore(home, { userHome });
  const claude = store.create({ id: "c1", agent: "claude-code" });
  const agy = store.create({ id: "agy1", agent: "antigravity", poolTags: ["subagent-idle"] });
  const agyLogged = store.create({ id: "agy-logged", agent: "antigravity", binaryPath: node, args: [mockAcp, "--log"], sharedFromPrimary: false });
  const agyAuth = store.create({ id: "agy-auth", agent: "antigravity", binaryPath: node, args: [mockAcp, "--auth"], sharedFromPrimary: false });
  const missing = store.create({ id: "cop1", agent: "copilot" });

  const baseEnv = { PATH: binDir, PATHEXT: process.env.PATHEXT, SystemRoot: process.env.SystemRoot, HOME: userHome, USERPROFILE: userHome };
  const cProbe = await store.probe(claude.id, { env: baseEnv });
  assert.equal(cProbe.installed, true);
  assert.match(cProbe.version!, /9\.9\.9/);
  assert.equal(cProbe.authStatus, "signed_in");

  const aProbe = await store.probe(agy.id, { env: baseEnv });
  assert.equal(aProbe.installed, true);
  assert.equal(aProbe.authStatus, "signed_in");
  assert.deepEqual(aProbe.discoveredModels, ["gemini-4-hydrogen", "gemini-4-neon"]);
  assert.equal(store.get(agy.id)?.defaultModel, "gemini-4-hydrogen");

  await store.probe(agyLogged.id, { env: baseEnv });
  const recorded = JSON.parse(readFileSync(probeLog, "utf8"));
  assert.ok(recorded.argv.includes("--gemini-dir"), "probe passes --gemini-dir for antigravity");
  assert.equal(recorded.home, userHome, "HOME is preserved (never overwritten by profileDir)");
  if (process.platform === "win32") assert.equal(recorded.userprofile, userHome, "USERPROFILE is preserved");

  const aFail = await store.probe(agyAuth.id, { env: baseEnv });
  assert.equal(aFail.authStatus, "auth_required");

  const mProbe = await store.probe(missing.id, { env: baseEnv });
  assert.equal(mProbe.installed, false);
  assert.equal(mProbe.authStatus, "not_installed");

  // launchLogin produces isolated commands with no HOME/USERPROFILE override
  const clLogin = store.launchLogin(claude.id, { launch: false, env: baseEnv });
  assert.match(clLogin.command, /CLAUDE_CONFIG_DIR=/);
  assert.equal("HOME" in clLogin.env, false);
  assert.equal("USERPROFILE" in clLogin.env, false);

  const agyLogin = store.launchLogin(agy.id, { launch: false, env: baseEnv });
  assert.match(agyLogin.command, /acp --login --gemini-dir/);
  assert.match(agyLogin.command, /--app-data-dir antigravity-acp/);
  assert.deepEqual(agyLogin.env, {});
});

test("ProviderInstanceStore: importT3Antigravity imports existing T3 accounts idempotently without secret leakage", (t) => {
  const root = makeTempDir(t);
  const home = join(root, "crane");
  const userHome = join(root, "user");
  const t3Dir = join(userHome, ".t3");
  const platKey = `${process.platform}-${process.arch}`;
  const exeName = process.platform === "win32" ? "agy.exe" : "agy";

  const verDir = join(t3Dir, "tools", "antigravity-acp", platKey, "versions", "r1");
  mkdirSync(verDir, { recursive: true });
  const binPath = join(verDir, exeName);
  writeFileSync(binPath, "fake-bin");
  writeFileSync(join(t3Dir, "tools", "antigravity-acp", platKey, "active.json"), JSON.stringify({ releaseId: "r1" }));

  for (const id of ["antigravity", "antigravity-sub1", "antigravity-sub2"]) {
    const h = createHash("sha256").update(id).digest("hex");
    const pDir = join(t3Dir, "userdata", "providers", "antigravity", h);
    mkdirSync(join(pDir, "antigravity-acp"), { recursive: true });
    writeFileSync(join(pDir, "antigravity-acp", "antigravity-oauth-token"), "SECRET_OAUTH_TOKEN_NEVER_COPY");
  }
  mkdirSync(join(t3Dir, "userdata"), { recursive: true });
  writeFileSync(join(t3Dir, "userdata", "settings.json"), JSON.stringify({
    providerInstances: {
      antigravity: { driver: "antigravity", displayName: "Primary Agy", enabled: true, config: {} },
      "antigravity-sub1": { driver: "antigravity", displayName: "Sub Agy 1", enabled: true, config: {} },
      "antigravity-sub2": { driver: "antigravity", displayName: "Sub Agy 2", enabled: true, config: {} },
    },
  }));

  const store = new ProviderInstanceStore(home, { userHome });
  const r1 = store.importT3Antigravity({ t3Dir, userHome });
  assert.equal(r1.imported.length, 3);
  assert.deepEqual(store.get("antigravity")?.poolTags, ["main"]);
  assert.deepEqual(store.get("antigravity-sub1")?.poolTags, ["subagent-idle"]);
  assert.equal(store.get("antigravity-sub1")?.authStatus, "signed_in");
  assert.equal(store.get("antigravity-sub1")?.binaryPath, binPath);
  assert.equal(readFileSync(store.file, "utf8").includes("SECRET_OAUTH_TOKEN"), false);

  // Second import is strictly idempotent
  const r2 = store.importT3Antigravity({ t3Dir, userHome });
  assert.equal(r2.imported.length, 0);
  assert.equal(r2.updated.length, 0);
  assert.equal(r2.skipped, 3);
});

test("ReasoningDelimiterGuard & StreamBatcher handle cross-chunk tags and 8ms micro-batching without character loss", async () => {
  const guard = new ReasoningDelimiterGuard();
  const collected: { type: string; text: string }[] = [];
  for (const chunk of ["Hello ", "<thi", "nk>step 1 ", "step 2</th", "ink>World < 5", " & <tag>"]) {
    collected.push(...guard.push(chunk));
  }
  collected.push(...guard.flush());
  const thought = collected.filter((c) => c.type === "thought").map((c) => c.text).join("");
  const delta = collected.filter((c) => c.type === "delta").map((c) => c.text).join("");
  assert.equal(thought, "step 1 step 2");
  assert.equal(delta, "Hello World < 5 & <tag>");

  // Trailing partial `<thi` at EOF flushes faithfully without dropping characters
  const g2 = new ReasoningDelimiterGuard();
  const tail = [...g2.push("end<th"), ...g2.flush()];
  assert.equal(tail.map((c) => c.text).join(""), "end<th");

  // StreamBatcher coalesces synchronous bursts into a single merged emission within ~8ms
  const batched: { type: string; text: string }[] = [];
  const batcher = new StreamBatcher((p) => batched.push(p), 8);
  batcher.push("thought", "A");
  batcher.push("thought", "B");
  batcher.push("delta", "1");
  batcher.push("delta", "2");
  batcher.push("delta", "3");
  assert.equal(batched.length, 0, "buffered inside 8ms window");
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(batched, [{ type: "thought", text: "AB" }, { type: "delta", text: "123" }]);
});

test("Crane per-turn providerInstanceId override switches Antigravity accounts cleanly & isolates ACP sessions", async (t) => {
  const dirs = tempHome([
    {
      id: "assistant",
      name: "Assistant",
      persona: "You are helpful.",
      runtime: "chat",
      accounts: [],
      tools: [],
      snapshots: { enabled: false },
      envPassthrough: ["FAKE_LOG"],
    },
  ]);
  const crane = new Crane(dirs);
  t.after(() => crane.close());

  const root = makeTempDir(t);
  const log1 = join(root, "agy1.json");
  const log2 = join(root, "agy2.json");

  const makeAgyScript = (label: string, logPath: string) => {
    const p = join(root, `agy-${label}.mjs`);
    writeFileSync(p, `
import { writeFileSync, appendFileSync } from "node:fs";
const argv = process.argv.slice(2);
writeFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv }));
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
    appendFileSync(${JSON.stringify(logPath + ".rpc")}, JSON.stringify(m) + "\\n");
    if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    else if (m.method === "session/new") { sid = "sess-${label}"; send({ id: m.id, result: { sessionId: sid } }); }
    else if (m.method === "session/load") { sid = m.params.sessionId; send({ id: m.id, result: {} }); }
    else if (m.method === "session/prompt") {
      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "<thi" } } } });
      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "nk>hidden</think>reply-${label}" } } } });
      send({ id: m.id, result: { stopReason: "end_turn" } });
    }
  }
});
`);
    return p;
  };

  crane.providerInstances.create({
    id: "agy-1",
    agent: "antigravity",
    binaryPath: node,
    args: [makeAgyScript("one", log1)],
    profileDir: join(root, "prof-1"),
    sharedFromPrimary: false,
  });
  crane.providerInstances.create({
    id: "agy-2",
    agent: "antigravity",
    binaryPath: node,
    args: [makeAgyScript("two", log2)],
    profileDir: join(root, "prof-2"),
    sharedFromPrimary: false,
  });

  const seenThoughts: string[] = [];
  const seenDeltas: string[] = [];
  const r1 = await crane.send("assistant", "s1", "hi from turn 1", {
    providerInstanceId: "agy-1",
    emit: (e) => {
      if (e.type === "thought") seenThoughts.push(e.text);
      if (e.type === "delta") seenDeltas.push(e.text);
    },
  });
  assert.equal(r1, "reply-one");
  assert.equal(seenThoughts.join(""), "hidden");
  assert.equal(seenDeltas.join(""), "reply-one");
  const argv1 = JSON.parse(readFileSync(log1, "utf8")).argv;
  assert.ok(argv1.includes("--gemini-dir") && argv1.includes(join(root, "prof-1")));
  assert.equal(crane.providerInstances.get("agy-1")?.activeLeases, 0);

  // Switching to agy-2 in the SAME Crane session must start a fresh ACP session, never load agy-1's sessionId
  const r2 = await crane.send("assistant", "s1", "hi from turn 2", { providerInstanceId: "agy-2" });
  assert.equal(r2, "reply-two");
  const rpc2 = readFileSync(log2 + ".rpc", "utf8");
  assert.ok(!rpc2.includes("session/load"), "switching providerInstanceId must not resume the previous account's session");
  assert.ok(rpc2.includes("session/new"));

  await assert.rejects(async () => crane.startTurn("assistant", "s1", { text: "x" }, { providerInstanceId: "missing" }).promise, /no such provider instance/);
});

test("ModelToolReason: optional toolReason injects reason schema, propagates to approval, and strips reason before tool.run", async (t) => {
  const seenToolArgs: any[] = [];
  const model = await fakeModel([
    {
      tools: [{ name: "remember", args: { note: "prefers concise diffs", reason: "Save user preference for later turns." } }],
    },
    { text: "Remembered!" },
  ]);

  const dirs = tempHome([
    {
      id: "coder",
      name: "Coder",
      persona: "Test",
      runtime: "agent",
      runtimeOptions: { toolReason: true },
      tools: ["remember"],
      permissions: { read: "ask" },
      accounts: [{ id: "m", provider: "openai", model: "test-m", apiKey: "sk-test-12345678", baseUrl: model.url }],
      snapshots: { enabled: false },
    },
  ]);
  const crane = new Crane(dirs);
  t.after(() => crane.close());

  // Spy on remember tool args actually passed into tool.run (and restore in t.after)
  const origRun = crane.agent("coder").tools.find((x) => x.name === "remember")!;
  const origFn = origRun.run;
  t.after(() => { origRun.run = origFn; });
  origRun.run = async (args, ctx) => {
    seenToolArgs.push({ ...args });
    return origFn(args, ctx);
  };

  const asked: any[] = [];
  const out = await crane.send("coder", "s-reason", "remember that I like concise diffs", {
    approve: async (call, _risk, info) => {
      asked.push({ call, reason: info.reason });
      return true;
    },
  });

  assert.equal(out, "Remembered!");
  // Model received `reason` in the tool schema
  const sentSchema = model.requests[0].body.tools.find((x: any) => x.function.name === "remember").function.parameters;
  assert.equal(sentSchema.properties.reason.type, "string");
  // Approval UI received the model's justification
  assert.equal(asked.length, 1);
  assert.equal(asked[0].call.reason, "Save user preference for later turns.");
  assert.match(asked[0].reason, /Save user preference for later turns/);
  // Tool execution received clean args WITHOUT injected `reason`
  assert.deepEqual(asked[0].call.args, { note: "prefers concise diffs" });
  assert.deepEqual(seenToolArgs, [{ note: "prefers concise diffs" }]);
  const mem = crane.agent("coder").memory.notes();
  assert.match(mem, /prefers concise diffs/);
  const tcEvent = crane.session("coder", "s-reason").all().find((e: any) => e.type === "tool_call") as any;
  assert.equal("reason" in tcEvent.call.args, false);
  assert.equal(tcEvent.call.reason, "Save user preference for later turns.");
  await model.close();
});

test("ProviderInstanceStore validation, ~ expansion, and case-insensitive deleteProfileDir", (t) => {
  const root = makeTempDir(t);
  const home = join(root, "crane");
  const userHome = join(root, "user");
  mkdirSync(userHome, { recursive: true });
  const store = new ProviderInstanceStore(home, { userHome });

  assert.throws(() => store.create({ agent: "claude-code", backend: "invalid" as any }), /backend/);
  assert.throws(() => store.create({ agent: "codex", authStatus: "bogus" as any }), /authStatus/);
  assert.throws(() => store.create({ agent: "codex", profileDir: "$BAD/dir" }), /profileDir/);

  const inst = store.create({
    id: "tilde-test",
    agent: "codex",
    profileDir: "~/custom-codex",
    provision: false,
    binaryPath: "~/bin/codex",
  });
  assert.equal(inst.profileDir, join(userHome, "custom-codex"));
  assert.throws(() => store.update("tilde-test", { authStatus: "bad" as any }), /authStatus/);
  assert.throws(() => store.update("tilde-test", { backend: "bad" as any }), /backend/);
  assert.throws(() => store.update("tilde-test", { cooldownUntil: -1 }), /cooldownUntil/);

  const managed = store.create({ id: "managed-del", agent: "codex", sharedFromPrimary: false });
  assert.equal(existsSync(managed.profileDir!), true);
  if (process.platform === "win32") {
    store.update("managed-del", { profileDir: managed.profileDir!.toUpperCase() });
  }
  assert.equal(store.remove("managed-del", { deleteProfileDir: true }), true);
  assert.equal(existsSync(managed.profileDir!), false);
});

test("providerInstanceId override does not leak base runtime profileDir/args and acpTurn applies model", async (t) => {
  const root = makeTempDir(t);
  const log2 = join(root, "agy2.json");
  const agy2Script = join(root, "agy2-models.mjs");
  writeFileSync(agy2Script, `
import { writeFileSync, appendFileSync } from "node:fs";
writeFileSync(${JSON.stringify(log2)}, JSON.stringify({ argv: process.argv.slice(2) }));
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let buf = "", sid = "s-model", activeModel = "gemini-4-hydrogen";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!l) continue;
    const m = JSON.parse(l);
    appendFileSync(${JSON.stringify(log2 + ".rpc")}, JSON.stringify(m) + "\\n");
    if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    else if (m.method === "session/new") send({ id: m.id, result: { sessionId: sid, models: { currentModelId: activeModel, availableModels: [{ modelId: "gemini-4-hydrogen" }, { modelId: "gemini-4-neon" }] } } });
    else if (m.method === "session/set_model") { activeModel = m.params.modelId; send({ id: m.id, result: {} }); }
    else if (m.method === "session/prompt") {
      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "used:" + activeModel } } } });
      send({ id: m.id, result: { stopReason: "end_turn" } });
    }
  }
});
`);

  const dirs = tempHome([
    {
      id: "ext",
      name: "Ext",
      persona: "Test",
      runtime: {
        kind: "external",
        agent: "antigravity",
        command: node,
        binaryPath: node,
        args: ["--base-should-not-leak"],
        profileDir: join(root, "base-prof-should-not-leak"),
        providerInstanceId: "agy-base",
      },
      accounts: [],
      tools: [],
      snapshots: { enabled: false },
    },
  ]);
  const crane = new Crane(dirs);
  t.after(() => crane.close());

  crane.providerInstances.create({
    id: "agy-base",
    agent: "antigravity",
    binaryPath: node,
    args: ["--base"],
    profileDir: join(root, "base-prof-should-not-leak"),
    sharedFromPrimary: false,
  });
  crane.providerInstances.create({
    id: "agy-override",
    agent: "antigravity",
    binaryPath: node,
    args: [agy2Script],
    defaultModel: "gemini-4-neon",
    sharedFromPrimary: false,
    provision: false,
  });

  const reply = await crane.send("ext", "s-no-leak", "check model", { providerInstanceId: "agy-override" });
  assert.equal(reply, "used:gemini-4-neon");
  const argv = JSON.parse(readFileSync(log2, "utf8")).argv as string[];
  assert.equal(argv.includes("--base-should-not-leak"), false);
  assert.equal(argv.includes("--gemini-dir"), false);
  const rpcLines = readFileSync(log2 + ".rpc", "utf8");
  assert.match(rpcLines, /"method":"session\/set_model"/);
});

test("externalRuntime strips non-streamed <think> tags from final result and preserves native tool reason schema", async (t) => {
  const root = makeTempDir(t);
  const fakeClaudeNoStream = join(root, "claude-nostream.mjs");
  writeFileSync(fakeClaudeNoStream, `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!l) continue;
    const m = JSON.parse(l);
    if (m.type === "user") {
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "<think>hidden thought</think>Clean answer", session_id: "c1" }) + "\\n");
    }
  }
});
`);

  const model = await fakeModel([
    { tools: [{ name: "custom_reason_tool", args: { reason: "native arg stays" } }] },
    { text: "Done" },
  ]);

  const dirs = tempHome([
    {
      id: "extc",
      name: "ExtC",
      persona: "Test",
      runtime: { kind: "external", agent: "claude-code", command: node, args: [fakeClaudeNoStream] },
      accounts: [],
      tools: [],
      snapshots: { enabled: false },
    },
    {
      id: "native",
      name: "Native",
      persona: "Test",
      runtime: "agent",
      runtimeOptions: { toolReason: true },
      tools: ["remember"],
      scriptTools: [{ name: "custom_reason_tool", description: "Has own reason", command: "echo ok", risk: "read" }],
      permissions: { read: "allow" },
      accounts: [{ id: "m", provider: "openai", model: "test-m", apiKey: "sk-test-12345678", baseUrl: model.url }],
      snapshots: { enabled: false },
    },
  ]);
  const crane = new Crane(dirs);
  t.after(() => crane.close());

  // Spy/swap custom_reason_tool parameters to explicitly include `reason`
  const agent = crane.agent("native");
  const seen: any[] = [];
  const customTool = {
    name: "custom_reason_tool",
    description: "Native reason tool",
    risk: "read" as const,
    parameters: { type: "object", properties: { reason: { type: "string", description: "Native domain reason" } }, required: ["reason"] },
    run: async (args: Record<string, unknown>) => { seen.push({ ...args }); return "ok"; },
  };
  Object.defineProperty(agent, "tools", { value: [customTool] });

  const extOut = await crane.send("extc", "s1", "hello");
  assert.equal(extOut, "Clean answer");
  const extAssistant = crane.session("extc", "s1").all().find((e: any) => e.type === "assistant") as any;
  assert.equal(extAssistant.reasoning, "hidden thought");

  const nativeOut = await crane.send("native", "s2", "run native tool");
  assert.equal(nativeOut, "Done");
  assert.deepEqual(seen, [{ reason: "native arg stays" }]);
  const sentNativeSchema = model.requests[0].body.tools[0].function.parameters;
  assert.equal(sentNativeSchema.properties.reason.description, "Native domain reason");
  await model.close();
});

test("HTTP POST /api/roles/:id/sessions/:sid/messages forwards providerInstanceId and toolReason", async (t) => {
  const root = makeTempDir(t);
  const agyScript = join(root, "http-agy.mjs");
  writeFileSync(agyScript, `
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let buf = "", sid = "s-http";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!l) continue;
    const m = JSON.parse(l);
    if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    else if (m.method === "session/new") send({ id: m.id, result: { sessionId: sid } });
    else if (m.method === "session/prompt") {
      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "http-agy-ok" } } } });
      send({ id: m.id, result: { stopReason: "end_turn" } });
    }
  }
});
`);

  const model = await fakeModel([
    { tools: [{ name: "remember", args: { note: "via http", reason: "Store user preference from HTTP turn." } }] },
    { text: "http-reason-done" },
  ]);
  const dirs = tempHome([
    {
      id: "assistant",
      name: "Assistant",
      persona: "Helpful",
      runtime: "agent",
      tools: ["remember"],
      permissions: { read: "ask" },
      accounts: [{ id: "m", provider: "openai", model: "test-m", apiKey: "sk-http-12345678", baseUrl: model.url }],
      snapshots: { enabled: false },
    },
  ]);
  const crane = new Crane(dirs);
  t.after(() => crane.close());
  crane.providerInstances.create({
    id: "agy-http",
    agent: "antigravity",
    binaryPath: node,
    args: [agyScript],
    sharedFromPrimary: false,
  });

  const { server, port, devices } = await startServer(crane, { port: 0 });
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); });
  const { token } = devices.create("http-test");
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

  // Unknown providerInstanceId returns 404
  const badRes = await fetch(`http://127.0.0.1:${port}/api/roles/assistant/sessions/s-bad/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "hi", providerInstanceId: "does-not-exist" }),
  });
  assert.equal(badRes.status, 404);

  // Valid providerInstanceId streams SSE and sets providerInstanceId on user + assistant events
  const agyRes = await fetch(`http://127.0.0.1:${port}/api/roles/assistant/sessions/s-agy/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "hi agy", providerInstanceId: "agy-http" }),
  });
  assert.equal(agyRes.status, 200);
  const agyEvents = await readSSE(agyRes, undefined, (e) => e.type === "done");
  const userEv = agyEvents.find((e) => e.type === "user");
  const asstEv = agyEvents.find((e) => e.type === "assistant");
  assert.equal(userEv?.providerInstanceId, "agy-http");
  assert.equal(asstEv?.providerInstanceId, "agy-http");
  assert.equal(asstEv?.text, "http-agy-ok");

  // toolReason=true over HTTP propagates modelReason onto approval event & allows completion
  const reasonRes = await fetch(`http://127.0.0.1:${port}/api/roles/assistant/sessions/s-reason/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "remember", toolReason: true }),
  });
  assert.equal(reasonRes.status, 200);
  const reasonEvents = await readSSE(reasonRes, async (e) => {
    if (e.type === "approval") {
      assert.equal(e.modelReason, "Store user preference from HTTP turn.");
      await fetch(`http://127.0.0.1:${port}/api/approvals/${e.requestId}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ allow: true, scope: "once" }),
      });
    }
  }, (e) => e.type === "done");
  assert.equal(reasonEvents.find((e) => e.type === "done")?.text, "http-reason-done");
  await model.close();
});
