import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { Crane } from "../src/engine.ts";
import { validateExternalRuntime } from "../src/runtimes/catalog.ts";
import { tempHome } from "./helpers.ts";

const FIX = (name: string) => fileURLToPath(new URL(`./fixtures/agents/${name}`, import.meta.url));
const node = process.execPath;

/** A Claude Code role: `command` runs the fake claude CLI (stream-json); `acpCommand` the fake ACP adapter. */
function claudeRole(runtime: any = {}) {
  return {
    id: "ext", name: "Ext", persona: "You are Crane's test role.",
    runtime: { kind: "external", agent: "claude-code", command: node, args: [FIX("fake-claude.mjs")], ...runtime },
    accounts: [], tools: [], snapshots: { enabled: false }, permissions: { read: "allow", write: "ask", exec: "ask", net: "ask" },
    envPassthrough: ["FAKE_MODE", "FAKE_LOG"],
  };
}
function setup(t: TestContext, r: any) {
  const crane = new Crane(tempHome([r]));
  t.after(() => crane.close());
  return { crane, logFile: join(mkdtempSync(join(tmpdir(), "crane-claude-acp-")), "fake.json") };
}
const withEnv = async <T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> => {
  const old: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) { old[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally { for (const [k, v] of Object.entries(old)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
};
/** Status lines are live-only (not persisted): collect them through the turn's emit hook. */
const collector = () => { const seen: string[] = []; return { seen, emit: (e: any) => { if (e.type === "status") seen.push(e.text); } }; };
const sentLines = (logFile: string) => readFileSync(logFile + ".in", "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("claude backend validation: backend/acpCommand/acpArgs are Claude-only and typed", () => {
  assert.deepEqual(validateExternalRuntime({ kind: "external", agent: "claude-code", backend: "acp", acpCommand: "npx", acpArgs: ["-y", "@agentclientprotocol/claude-agent-acp@0.108.0"] }), []);
  assert.deepEqual(validateExternalRuntime({ kind: "external", agent: "claude-code", backend: "stream-json" }), []);
  assert.match(validateExternalRuntime({ kind: "external", agent: "claude-code", backend: "v2" }).join(), /backend must be/);
  assert.match(validateExternalRuntime({ kind: "external", agent: "gemini", backend: "acp" }).join(), /only supported for agent "claude-code"/);
  assert.match(validateExternalRuntime({ kind: "external", agent: "claude-code", acpArgs: "x" }).join(), /acpArgs/);
});

test("claude backend default: stream-json, no ACP traffic", async (t) => {
  const { crane, logFile } = setup(t, claudeRole());
  const text = await withEnv({ FAKE_LOG: logFile }, () => crane.send("ext", "s1", "hi", { approve: async () => true }));
  assert.match(text, /done/);
  assert.ok(sentLines(logFile).every((m: any) => m.jsonrpc === undefined), "stream-json messages carry no jsonrpc header");
});

test("claude backend acp: drives the adapter over ACP, approvals reach Crane, model and claude binary are handed over, resume via session/load", async (t) => {
  const { crane, logFile } = setup(t, claudeRole({ backend: "acp", acpCommand: node, acpArgs: [FIX("fake-acp.mjs")], model: "sonnet" }));
  const text = await withEnv({ FAKE_LOG: logFile }, () => crane.send("ext", "s1", "write notes", { approve: async (call, risk) => { assert.equal(risk, "write"); assert.equal(call.args.path, "notes.md"); return true; } }));
  assert.match(text, /^Edit ok \[You are Crane/);
  const sent = sentLines(logFile);
  assert.ok(sent.some((m: any) => m.method === "initialize" && m.params.protocolVersion === 1));
  const started = JSON.parse(readFileSync(logFile, "utf8"));
  assert.equal(started.env.ANTHROPIC_MODEL, "sonnet");
  assert.equal(started.env.CLAUDE_CODE_EXECUTABLE, node, "the role's claude binary is used by the adapter");
  const a = crane.session("ext", "s1").all().find((e: any) => e.type === "assistant") as any;
  assert.equal(a.accountId, "external:claude-agent-acp");
  const again = await withEnv({ FAKE_LOG: logFile }, () => crane.send("ext", "s1", "again", { approve: async () => false }));
  assert.equal(again, "Edit skipped");
  assert.ok(sentLines(logFile).some((m: any) => m.method === "session/load" && m.params.sessionId === "acp-sess-1"));
});

test("claude backend acp: a missing adapter falls back to stream-json with a visible notice", async (t) => {
  const { crane, logFile } = setup(t, claudeRole({ backend: "acp", acpCommand: "crane-no-such-claude-agent-acp" }));
  const c = collector();
  const text = await withEnv({ FAKE_LOG: logFile }, () => crane.send("ext", "s1", "hi", { approve: async () => true, emit: c.emit }));
  assert.match(text, /done/);
  assert.ok(c.seen.some((s) => /not found; using stream-json/.test(s)), c.seen.join("|"));
});

test("claude backend acp: an adapter that fails before any output is retried once over stream-json", async (t) => {
  const { crane, logFile } = setup(t, claudeRole({ backend: "acp", acpCommand: node, acpArgs: [FIX("fake-acp.mjs"), "--crash-on-start"] }));
  const c = collector();
  const text = await withEnv({ FAKE_LOG: logFile }, () => crane.send("ext", "s1", "hi", { approve: async () => true, emit: c.emit }));
  assert.match(text, /done/);
  assert.ok(c.seen.some((s) => /ACP backend failed .*falling back to stream-json/.test(s)), c.seen.join("|"));
  const a = crane.session("ext", "s1").all().filter((e: any) => e.type === "assistant").at(-1) as any;
  assert.equal(a.accountId, "external:claude-code");
});
