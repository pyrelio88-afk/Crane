import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { validateExternalRuntime, AGENTS } from "../src/runtimes/catalog.ts";
import { detectAgents, startLogin, _resetAgentCache } from "../src/runtimes/external.ts";
import { tempHome } from "./helpers.ts";

const FIX = (name: string) => fileURLToPath(new URL(`./fixtures/agents/${name}`, import.meta.url));
const node = process.execPath;

/** A role whose runtime is a fake vendor CLI run with node (works on Windows too). */
function role(agent: string, fixture: string, over: any = {}) {
  return {
    id: "ext", name: "Ext", persona: "You are Crane's test role.", runtime: { kind: "external", agent, command: node, args: [FIX(fixture)] },
    accounts: [], tools: [], snapshots: { enabled: false }, permissions: { read: "allow", write: "ask", exec: "ask", net: "ask" },
    envPassthrough: ["FAKE_MODE", "FAKE_LOG"], ...over,
  };
}
function setup(t: TestContext, r: any, others: any[] = []) {
  const dirs = tempHome([r, ...others]);
  const crane = new Crane(dirs);
  t.after(() => crane.close());
  const logFile = join(mkdtempSync(join(tmpdir(), "crane-ext-")), "fake.json");
  return { crane, dirs, logFile };
}
const withEnv = async <T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> => {
  const old: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) { old[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally { for (const [k, v] of Object.entries(old)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
};
const events = (crane: Crane, sid = "s1") => crane.session("ext", sid).all();
const types = (crane: Crane, sid = "s1") => events(crane, sid).map((e: any) => e.type);

test("claude-code: stream-json turn — deltas, a tool call through Crane's approval card, final text, resume", async (t) => {
  const { crane, logFile } = setup(t, role("claude-code", "fake-claude.mjs"));
  const asked: any[] = [];
  const text = await withEnv({ FAKE_LOG: logFile, FAKE_MODE: "ok" }, () => crane.send("ext", "s1", "run the tests", {
    approve: async (call, risk) => { asked.push({ name: call.name, args: call.args, risk }); return true; },
  }));
  assert.equal(text, "done (run the tests)");
  assert.deepEqual(asked.map((a) => [a.name, a.args.command, a.risk]), [["bash", "npm test", "exec"]], "Claude's Bash permission prompt became a Crane approval");
  const ev = events(crane);
  const tc = ev.find((e: any) => e.type === "tool_call") as any;
  assert.equal(tc.call.name, "bash"); assert.equal(tc.call.args.tool, "Bash");
  const tr = ev.find((e: any) => e.type === "tool_result") as any;
  assert.equal(tr.output, "42 passing"); assert.equal(tr.ok, true);
  const a = ev.find((e: any) => e.type === "assistant") as any;
  assert.equal(a.accountId, "external:claude-code");
  const argv = JSON.parse(readFileSync(logFile, "utf8")).argv;
  for (const f of ["-p", "--input-format", "stream-json", "--output-format", "--permission-prompt-tool", "stdio", "--append-system-prompt"]) assert.ok(argv.includes(f), f);
  // Second turn resumes the vendor session.
  const again = await withEnv({ FAKE_LOG: logFile, FAKE_MODE: "ok" }, () => crane.send("ext", "s1", "again", { approve: async () => true }));
  assert.equal(again, "done (again, resumed claude-session-1)");
  assert.ok(JSON.parse(readFileSync(logFile, "utf8")).argv.includes("--resume"));
});

test("claude-code: a declined approval is sent back as deny; the role's rules apply as to built-in tools", async (t) => {
  const { crane, logFile } = setup(t, role("claude-code", "fake-claude.mjs", { rules: [{ action: "bash", pattern: "npm test", effect: "deny" }] }));
  let asked = 0;
  const text = await withEnv({ FAKE_LOG: logFile }, () => crane.send("ext", "s1", "go", { approve: async () => { asked++; return true; } }));
  assert.equal(text, "could not run tests");
  assert.equal(asked, 0, "a deny rule answers without a card");
  const sent = readFileSync(logFile + ".in", "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const resp = sent.find((m: any) => m.type === "control_response");
  assert.equal(resp.response.response.behavior, "deny");
  const tr = events(crane).find((e: any) => e.type === "tool_result") as any;
  assert.equal(tr.ok, false);
});

test("claude-code: crash and malformed output are reported, never hang", async (t) => {
  const { crane, logFile } = setup(t, role("claude-code", "fake-claude.mjs"));
  await assert.rejects(withEnv({ FAKE_LOG: logFile, FAKE_MODE: "crash" }, () => crane.send("ext", "s1", "x")), /exited with code 3.*something broke/s);
  assert.equal((events(crane).at(-1) as any).status, "error");
  const ok = await withEnv({ FAKE_LOG: logFile, FAKE_MODE: "malformed" }, () => crane.send("ext", "s2", "x", { approve: async () => true }));
  assert.match(ok, /^done/, "junk lines are skipped and the turn completes");
});

test("cancel stops each kind of agent through its own protocol", async (t) => {
  for (const [agent, fixture] of [["claude-code", "fake-claude.mjs"], ["codex", "fake-codex.mjs"], ["acp", "fake-acp.mjs"]]) {
    const { crane, logFile } = setup(t, role(agent, fixture));
    const p = withEnv({ FAKE_LOG: logFile, FAKE_MODE: "hang" }, async () => {
      const turn = crane.startTurn("ext", "s1", { text: "wait" });
      return turn.promise;
    });
    for (let i = 0; i < 80; i++) {
      if (existsSync(logFile + ".in") && readFileSync(logFile + ".in", "utf8").includes("wait")) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(crane.cancel("ext", "s1"));
    await p;
    assert.equal((events(crane).at(-1) as any).status, "cancelled", agent);
    const sent = readFileSync(logFile + ".in", "utf8");
    if (agent === "claude-code") assert.match(sent, /"subtype":"interrupt"/);
    if (agent === "codex") assert.match(sent, /turn\/interrupt/);
    if (agent === "acp") assert.match(sent, /session\/cancel/);
  }
});

test("codex app-server: thread + turn, deltas, command and file-change approvals, unsupported requests answered, resume", async (t) => {
  const { crane, logFile } = setup(t, role("codex", "fake-codex.mjs"));
  const asked: string[] = [];
  const text = await withEnv({ FAKE_LOG: logFile }, () => crane.send("ext", "s1", "clean the build", { approve: async (call) => { asked.push(`${call.name}:${call.args.command ?? call.args.path}`); return true; } }));
  assert.match(text, /^Work done \[You are Crane's test role\./, "persona goes in front of the first prompt");
  assert.deepEqual(asked, ["bash:rm -rf build"]);
  const ev = events(crane);
  const calls = ev.filter((e: any) => e.type === "tool_call").map((e: any) => `${e.call.name}:${e.call.args.command ?? e.call.args.path}`);
  assert.deepEqual(calls, ["bash:rm -rf build", "edit_file:src/a.ts"]);
  assert.ok(ev.filter((e: any) => e.type === "tool_result").every((e: any) => e.ok));
  const sent = readFileSync(logFile + ".in", "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(sent.every((m: any) => m.jsonrpc === undefined), "Codex wire format has no jsonrpc header");
  assert.equal(sent.find((m: any) => m.id === 900).result.decision, "accept");
  assert.equal(sent.find((m: any) => m.id === 901).error.code, -32601, "unsupported server requests get an error, not silence");
  assert.equal(sent[0].params.clientInfo.name, "crane");
  const again = await withEnv({ FAKE_LOG: logFile }, () => crane.send("ext", "s1", "more", { approve: async () => false }));
  assert.equal(again, "Work skipped [more] on thr_1", "resumed the same thread, declined command");
  const sent2 = readFileSync(logFile + ".in", "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(sent2.some((m: any) => m.method === "thread/resume" && m.params.threadId === "thr_1"));
});

test("codex: crash before the turn ends fails the turn with the CLI's stderr", async (t) => {
  const { crane, logFile } = setup(t, role("codex", "fake-codex.mjs"));
  await assert.rejects(withEnv({ FAKE_LOG: logFile, FAKE_MODE: "crash" }, () => crane.send("ext", "s1", "x")), /code 101.*panic in fake/s);
});

test("ACP agent: session/new, chunks, permission → approval card → selected option, session/load replay is not shown again", async (t) => {
  const { crane, logFile } = setup(t, role("gemini", "fake-acp.mjs"));
  const text = await withEnv({ FAKE_LOG: logFile }, () => crane.send("ext", "s1", "write notes", { approve: async (call, risk) => { assert.equal(risk, "write"); assert.equal(call.args.path, "notes.md"); return true; } }));
  assert.match(text, /^Edit ok \[You are Crane/);
  const sent = readFileSync(logFile + ".in", "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(sent.every((m: any) => m.jsonrpc === "2.0"));
  assert.deepEqual(sent.find((m: any) => m.id === 500).result, { outcome: { outcome: "selected", optionId: "yes" } }, "allow once, never 'always' on the user's behalf");
  assert.equal(sent[0].params.clientCapabilities.terminal, false);
  const tr = events(crane).find((e: any) => e.type === "tool_result") as any;
  assert.equal(tr.output, "wrote notes.md");
  const again = await withEnv({ FAKE_LOG: logFile }, () => crane.send("ext", "s1", "again", { approve: async () => false }));
  assert.equal(again, "Edit skipped", "loaded session; replayed history is not echoed; rejection selected");
  const sent2 = readFileSync(logFile + ".in", "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(sent2.some((m: any) => m.method === "session/load" && m.params.sessionId === "acp-sess-1"));
  assert.equal(sent2.findLast((m: any) => m.id === 500).result.outcome.optionId, "no");
});

test("ACP agent: auth required tells the user to sign in with the agent's own command; malformed lines are skipped", async (t) => {
  const { crane, logFile } = setup(t, role("grok", "fake-acp.mjs"));
  await assert.rejects(withEnv({ FAKE_LOG: logFile, FAKE_MODE: "auth" }, () => crane.send("ext", "s1", "x")), /sign in first \(.*grok login\).*never handles its credentials/);
  const ok = await withEnv({ FAKE_LOG: logFile, FAKE_MODE: "malformed" }, () => crane.send("ext", "s2", "x", { approve: async () => true }));
  assert.match(ok, /ok/);
});

test("child env: allowlist only, no role's API key (this or another role), profileDir env set, cwd is the role workspace", async (t) => {
  const profile = mkdtempSync(join(tmpdir(), "crane-profile-"));
  const other = { id: "other", name: "O", persona: "p", runtime: "chat", tools: [], accounts: [{ id: "k", provider: "openai", model: "m", apiKey: "sk-other-role-secret-123456" }] };
  const { crane, logFile } = setup(t, role("claude-code", "fake-claude.mjs", { runtime: { kind: "external", agent: "claude-code", command: node, args: [FIX("fake-claude.mjs")], profileDir: profile } }), [other]);
  await withEnv({ FAKE_LOG: logFile, ANTHROPIC_API_KEY: "sk-ant-should-not-leak-000000000000", MY_PLAIN: "sk-other-role-secret-123456", CLAUDE_CODE_OAUTH_TOKEN: "tok-should-not-leak" },
    () => crane.send("ext", "s1", "x", { approve: async () => true }));
  const rec = JSON.parse(readFileSync(logFile, "utf8"));
  const envText = JSON.stringify(rec.env);
  assert.ok(!envText.includes("sk-ant-should-not-leak") && !envText.includes("sk-other-role-secret") && !envText.includes("tok-should-not-leak"));
  assert.equal(rec.env.CLAUDE_CONFIG_DIR, profile);
  assert.equal(rec.cwd, crane.agent("ext").role.workspace);
  assert.ok(rec.env.PATH, "PATH still reaches the CLI");
});

test("role validation: external runtime objects", () => {
  assert.deepEqual(validateExternalRuntime({ kind: "external", agent: "codex" }), []);
  assert.deepEqual(validateExternalRuntime({ kind: "external", agent: "claude-code", profileDir: "~/.crane/profiles/work", model: "sonnet" }), []);
  assert.match(validateExternalRuntime({ kind: "external", agent: "acp" }).join(), /needs runtime.command/);
  assert.deepEqual(validateExternalRuntime({ kind: "external", agent: "antigravity" }), []);
  assert.deepEqual(validateExternalRuntime({ kind: "external", agent: "antigravity", profileDir: "~/.crane/profiles/agy-1", binaryPath: "/opt/agy" }), []);
  assert.match(validateExternalRuntime({ kind: "external", agent: "mimo" }).join(), /must be one of/);
  assert.match(validateExternalRuntime({ kind: "external", agent: "nope" }).join(), /must be one of/);
  assert.match(validateExternalRuntime({ kind: "external", agent: "codex", profileDir: "$HOME/x" }).join(), /profileDir/);
  assert.match(validateExternalRuntime({ kind: "external", agent: "codex", token: "x" }).join(), /not supported/);
  assert.throws(() => new Crane(tempHome([{ ...role("codex", "fake-codex.mjs"), runtime: { kind: "external", agent: "nope" } }])), /runtime.agent/);
  for (const a of AGENTS) assert.equal(a.approvals, "crane", `${a.id} routes approvals into Crane`);
});

test("detection: installed / signed-in from the vendor's own status command; unknown stays 未检测 (null); sign-in reports the vendor command", async (t) => {
  const bin = mkdtempSync(join(tmpdir(), "crane-bin-"));
  if (process.platform === "win32") copyFileSync(FIX("common.mjs"), join(bin, "common.mjs"));
  const shim = (name: string, fixture: string) => {
    if (process.platform === "win32") {
      copyFileSync(FIX(fixture), join(bin, fixture));
      writeFileSync(join(bin, `${name}.cmd`), `@"${node}" "%~dp0${fixture}" %*\r\n`);
    }
    else { writeFileSync(join(bin, name), `#!/bin/sh\nexec "${node}" "${FIX(fixture)}" "$@"\n`); chmodSync(join(bin, name), 0o755); }
  };
  shim("claude", "fake-claude.mjs"); shim("codex", "fake-codex.mjs"); shim("gemini", "fake-acp.mjs");
  _resetAgentCache();
  const env = { PATH: bin, PATHEXT: process.env.PATHEXT, SystemRoot: process.env.SystemRoot, FAKE_MODE: "signedout" } as any;
  const list = await detectAgents({ env, userHome: bin });
  const by = (id: string) => list.find((a) => a.id === id)!;
  assert.equal(by("claude-code").installed, true); assert.match(by("claude-code").version!, /9\.9\.9/);
  assert.equal(by("codex").installed, true);
  assert.equal(by("gemini").installed, true); assert.equal(by("gemini").signedIn, null, "no status command → 未检测");
  assert.equal(by("copilot").installed, false);
  assert.equal(by("antigravity").installed, false); assert.equal(by("antigravity").transport, "acp");
  assert.equal(by("mimo"), undefined);
  // FAKE_MODE is not on the allowlist, so the shims see "ok" → signed in
  assert.equal(by("claude-code").signedIn, true); assert.equal(by("codex").signedIn, true);
  const login = startLogin("codex", "/tmp/crane-profile-a", false);
  assert.match(login.command, /CODEX_HOME=.*crane-profile-a.* codex login|set "CODEX_HOME=.*" && codex login/);
  assert.equal(login.launched, false);
  assert.match(startLogin("claude-code", undefined, false).command, /^claude auth login$/);
  assert.equal(startLogin("gemini", undefined, false).hint?.en, "Run gemini in a terminal and pick a sign-in method.");
  const agyLogin = startLogin("antigravity", "/tmp/crane-agy-p1", false);
  assert.match(agyLogin.command, /acp --login --gemini-dir .*crane-agy-p1.* --app-data-dir antigravity-acp/);
  assert.doesNotMatch(agyLogin.command, /HOME=|USERPROFILE=/);
  assert.throws(() => startLogin("mimo", undefined, false), /no Crane-native sign-in command/);
});

test("agents API: GET /api/agents and POST /api/agents/:id/login (no terminal in tests)", async (t) => {
  const { crane } = setup(t, role("codex", "fake-codex.mjs", { runtime: { kind: "external", agent: "codex", profileDir: "/tmp/crane-p1" } }));
  const { server, port, devices } = await startServer(crane, { port: 0 });
  const { token } = devices.create("agents");
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); });
  const h = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const list = await (await fetch(`http://127.0.0.1:${port}/api/agents?role=ext`, { headers: h })).json();
  assert.ok(list.agents.some((a: any) => a.id === "claude-code" && a.transport === "claude-stream"));
  const r = await withEnv({ CRANE_NO_TERMINAL: "1" }, async () => (await fetch(`http://127.0.0.1:${port}/api/agents/codex/login`, { method: "POST", headers: h, body: JSON.stringify({ role: "ext" }) })).json());
  assert.match(r.command, /crane-p1/); assert.equal(r.launched, false);
  const rExplicit = await withEnv({ CRANE_NO_TERMINAL: "0" }, async () => (await fetch(`http://127.0.0.1:${port}/api/agents/codex/login`, { method: "POST", headers: h, body: JSON.stringify({ role: "ext", launch: false }) })).json());
  assert.match(rExplicit.command, /crane-p1/); assert.equal(rExplicit.launched, false);
  const agyRes = await withEnv({ CRANE_NO_TERMINAL: "1" }, async () => (await fetch(`http://127.0.0.1:${port}/api/agents/antigravity/login`, { method: "POST", headers: h, body: JSON.stringify({ profileDir: "/tmp/crane-agy-p1" }) })).json());
  assert.match(agyRes.command, /--gemini-dir .*crane-agy-p1/); assert.equal(agyRes.launched, false);
  const bad = await fetch(`http://127.0.0.1:${port}/api/agents/mimo/login`, { method: "POST", headers: h, body: "{}" });
  assert.equal(bad.status, 400);
  assert.ok(!existsSync("/tmp/crane-p1/auth.json"), "Crane writes no credentials");
});

test("remote approval: an external agent's permission request waits as a pending approval card and is answered by decide() (the phone path)", async (t) => {
  const { crane, logFile } = setup(t, role("codex", "fake-codex.mjs"));
  const done = withEnv({ FAKE_LOG: logFile }, () => crane.startTurn("ext", "s1", { text: "clean" }).promise);
  let pending: any[] = [];
  for (let i = 0; i < 100 && !pending.length; i++) { await new Promise((r) => setTimeout(r, 30)); pending = crane.pendingApprovals(); }
  assert.equal(pending.length, 1);
  assert.equal(pending[0].call.name, "bash"); assert.equal(pending[0].call.args.command, "rm -rf build");
  assert.ok(crane.decide(pending[0].requestId, { allow: true, scope: "once" }));
  assert.match(await done, /^Work done/);
  assert.ok(events(crane).some((e: any) => e.type === "approval_decision" && e.allow === true));
});
