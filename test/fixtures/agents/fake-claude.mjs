#!/usr/bin/env node
// Fake `claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio`.
import { mode, record, out, lines } from "./common.mjs";
if (process.argv.includes("--version")) { console.log("9.9.9 (Claude Code fake)"); process.exit(0); }
if (process.argv[2] === "auth" && process.argv[3] === "status") { console.log(JSON.stringify({ loggedIn: mode !== "signedout" })); process.exit(mode === "signedout" ? 1 : 0); }
record();
if (mode === "crash") { process.stderr.write("fatal: something broke in the fake CLI\n"); process.exit(3); }
const resumed = process.argv.includes("--resume") ? process.argv[process.argv.indexOf("--resume") + 1] : undefined;
const sid = resumed ?? "claude-session-1";
let pending;
lines((m) => {
  if (m.type === "user") {
    out({ type: "system", subtype: "init", session_id: sid, model: "fake" });
    if (mode === "malformed") process.stdout.write("this is not json\n{broken\n");
    if (mode === "hang") return; // waits for an interrupt
    const text = m.message.content[0].text;
    for (const piece of ["Hel", "lo"]) out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: piece } } });
    out({ type: "assistant", message: { content: [{ type: "text", text: "Hello" }, { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "npm test" } }] } });
    pending = { text, resumed };
    out({ type: "control_request", request_id: "req-1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "npm test" }, tool_use_id: "toolu_1" } });
  } else if (m.type === "control_response") {
    const r = m.response.response;
    if (r.behavior === "allow") out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "42 passing", is_error: false }] } });
    else out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", content: `denied: ${r.message}`, is_error: true }] } });
    const final = r.behavior === "allow" ? `done (${pending.text}${pending.resumed ? `, resumed ${pending.resumed}` : ""})` : "could not run tests";
    out({ type: "result", subtype: "success", is_error: false, result: final, session_id: sid });
  } else if (m.type === "control_request" && m.request.subtype === "interrupt") {
    out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } });
    out({ type: "result", subtype: "error_during_execution", is_error: true, result: "interrupted", session_id: sid });
    setTimeout(() => process.exit(0), 50);
  }
});
process.stdin.on("end", () => process.exit(0));
