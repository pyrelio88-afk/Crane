import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { turnActivity } from "../src/session.ts";

const call = (id: string, name: string, args: any) => ({ type: "tool_call", call: { id, name, args } });
const result = (id: string) => ({ type: "tool_result", callId: id, name: "x", output: "ok", ok: true });

test("activity: the newest tool call still without its result, argument cut short", () => {
  assert.equal(turnActivity([{ type: "user", text: "hi" }]), null);
  assert.deepEqual(turnActivity([call("1", "write_file", { path: "/w/src/demo.txt" })]), { tool: "write_file", arg: "demo.txt" });
  assert.equal(turnActivity([call("1", "read_file", { path: "a" }), result("1")]), null, "between steps");
  assert.deepEqual(turnActivity([call("1", "read_file", { path: "a" }), result("1"), call("2", "bash", { command: "npm  test" })]), { tool: "bash", arg: "npm test" });
  assert.deepEqual(turnActivity([call("1", "web_fetch", { url: "https://example.com/a/b" })]), { tool: "web_fetch", arg: "example.com" });
  const long = turnActivity([call("1", "bash", { command: "x".repeat(80) })])!;
  assert.equal(long.arg.length, 40); assert.ok(long.arg.endsWith("…"));
});

test("activity: engine nudges the list while tools run", () => {
  const eng = readFileSync(new URL("../src/engine.ts", import.meta.url), "utf8");
  assert.match(eng, /if \(e\.type === "tool_call"\) this\.nudgeActivity\(roleId, sessionId\)/);
  assert.match(eng, /now - last < 1500/);
  const srv = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
  assert.match(srv, /s\.activity \? \{ activity: s\.activity \}/);
});
