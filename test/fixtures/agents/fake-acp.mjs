#!/usr/bin/env node
// Fake ACP agent (Agent Client Protocol, JSON-RPC 2.0 over stdio), like `gemini --acp`.
import { mode, record, out, lines } from "./common.mjs";
if (process.argv.includes("--version")) { console.log("0.68.0"); process.exit(0); }
record();
if (mode === "crash") { process.stderr.write("acp agent crashed\n"); process.exit(2); }
if (process.argv.includes("--crash-on-start")) { process.stderr.write("adapter failed to start\n"); process.exit(4); }
const send = (m) => out({ jsonrpc: "2.0", ...m });
let sid = "", promptId, permId = 500;
const update = (u) => send({ method: "session/update", params: { sessionId: sid, update: u } });
lines((m) => {
  if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } });
  if (m.method === "session/new") {
    if (mode === "auth") return send({ id: m.id, error: { code: -32000, message: "Authentication required" } });
    sid = "acp-sess-1"; return send({ id: m.id, result: { sessionId: sid } });
  }
  if (m.method === "session/load") {
    sid = m.params.sessionId;
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "REPLAYED HISTORY" } });
    return send({ id: m.id, result: {} });
  }
  if (m.method === "session/prompt") {
    promptId = m.id;
    if (mode === "malformed") process.stdout.write("{not json}\n");
    if (mode === "hang") return;
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Edit " } });
    update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Write notes.md", kind: "edit", status: "pending", locations: [{ path: "notes.md" }], rawInput: { path: "notes.md" } });
    send({ id: permId, method: "session/request_permission", params: { sessionId: sid, toolCall: { toolCallId: "t1", title: "Write notes.md", kind: "edit" },
      options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "always", name: "Always", kind: "allow_always" }, { optionId: "no", name: "Reject", kind: "reject_once" }] } });
    globalThis.prompt = m.params.prompt[0].text;
    return;
  }
  if (m.id === permId) {
    const allowed = m.result?.outcome?.optionId === "yes";
    update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: allowed ? "completed" : "failed", content: [{ type: "content", content: { type: "text", text: allowed ? "wrote notes.md" : "rejected" } }] });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: allowed ? `ok [${globalThis.prompt.slice(0, 40)}] ${sid}` : "skipped" } });
    return send({ id: promptId, result: { stopReason: "end_turn" } });
  }
  if (m.method === "session/cancel") return send({ id: promptId, result: { stopReason: "cancelled" } });
});
process.stdin.on("end", () => process.exit(0));
