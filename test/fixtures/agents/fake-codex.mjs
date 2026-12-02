#!/usr/bin/env node
// Fake `codex app-server`: JSON-RPC over stdio without the "jsonrpc" header.
import { mode, record, out, lines } from "./common.mjs";
if (process.argv.includes("--version")) { console.log("codex-cli 0.99.0"); process.exit(0); }
if (process.argv[2] === "login" && process.argv[3] === "status") { console.log(mode === "signedout" ? "Not logged in" : "Logged in using ChatGPT"); process.exit(mode === "signedout" ? 1 : 0); }
record();
if (mode === "crash") { process.stderr.write("codex: panic in fake\n"); process.exit(101); }
let threadId = "thr_1", turnId = "turn_1", approvalId = 900;
lines((m) => {
  if (m.method === "initialize") return out({ id: m.id, result: { userAgent: "fake" } });
  if (m.method === "initialized") return;
  if (m.method === "thread/start") return out({ id: m.id, result: { thread: { id: threadId } } });
  if (m.method === "thread/resume") { threadId = m.params.threadId; return out({ id: m.id, result: { thread: { id: threadId } } }); }
  if (m.method === "turn/start") {
    out({ id: m.id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
    if (mode === "malformed") process.stdout.write("garbage line\n");
    if (mode === "hang") return;
    out({ method: "turn/started", params: { turn: { id: turnId } } });
    out({ method: "item/agentMessage/delta", params: { itemId: "m1", delta: "Work" } });
    out({ method: "item/started", params: { item: { type: "commandExecution", id: "c1", command: "rm -rf build", cwd: "/" } } });
    out({ id: approvalId, method: "item/commandExecution/requestApproval", params: { itemId: "c1", threadId, turnId, command: "rm -rf build" } });
    globalThis.prompt = m.params.input[0].text;
    return;
  }
  if (m.id === approvalId) {
    const accepted = m.result.decision === "accept";
    out({ method: "item/completed", params: { item: { type: "commandExecution", id: "c1", command: "rm -rf build", status: accepted ? "completed" : "declined", aggregatedOutput: accepted ? "removed" : "", exitCode: accepted ? 0 : undefined } } });
    out({ method: "item/started", params: { item: { type: "fileChange", id: "f1", changes: [{ path: "src/a.ts", kind: "update" }], status: "inProgress" } } });
    out({ method: "item/completed", params: { item: { type: "fileChange", id: "f1", changes: [{ path: "src/a.ts", kind: "update" }], status: "completed" } } });
    globalThis.accepted = accepted;
    out({ id: 901, method: "tool/requestUserInput", params: { question: "?" } });
    return;
  }
  if (m.id === 901) { // the client's error reply to an unsupported request; then finish the turn
    out({ method: "item/completed", params: { item: { type: "agentMessage", id: "m1", text: `Work ${globalThis.accepted ? "done" : "skipped"} [${globalThis.prompt.slice(0, 40)}] on ${threadId}` } } });
    out({ method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
    return;
  }
  if (m.method === "turn/interrupt") {
    out({ id: m.id, result: {} });
    out({ method: "turn/completed", params: { turn: { id: turnId, status: "interrupted" } } });
  }
});
process.stdin.on("end", () => process.exit(0));
