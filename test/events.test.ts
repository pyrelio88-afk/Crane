import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { SessionLog } from "../src/session.ts";
import { fakeModel, tempHome, readSSE } from "./helpers.ts";

process.env.EV_KEY = "sk-ev";
const role = (url: string, over: any = {}) => ({
  id: "r", name: "R", persona: "p", runtime: "agent",
  accounts: [{ id: "a", provider: "openai", baseUrl: url, model: "m", apiKeyEnv: "EV_KEY" }],
  permissions: { exec: "ask", write: "allow" }, ...over,
});
const until = async (fn: () => boolean, ms = 12_000) => {
  const t = Date.now();
  while (!fn()) { if (Date.now() - t > ms) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 10)); }
};

test("every step is written to the session JSONL as it happens, with increasing ids", async () => {
  const model = await fakeModel([{ text: "我先看看", tools: [{ name: "list_dir", args: {} }] }, { text: "完成" }]);
  const { home, rolesDir } = tempHome([role(model.url, { snapshots: { enabled: false } })]); // checkpoint events are covered in snapshots.test.ts
  const crane = new Crane({ home, rolesDir });
  const live: any[] = [];
  const linesAtToolResult: number[] = [];
  const path = crane.agent("r").memory.sessionPath("s1");
  await crane.send("r", "s1", "看一下目录", {
    emit: (e) => {
      live.push(e);
      if (e.type === "tool_result") linesAtToolResult.push(readFileSync(path, "utf8").trim().split("\n").length);
    },
  });
  const lines = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  // Each model request also logs its routing decision trace (see routing.test.ts).
  assert.deepEqual(lines.map((e) => e.type), ["session_start", "user", "account", "routing", "assistant", "tool_call", "tool_result", "account", "routing", "assistant", "done"]);
  assert.deepEqual(lines.map((e) => e.id), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.ok(lines.every((e) => e.turn === (e.type === "session_start" ? 0 : 1)));
  assert.equal(linesAtToolResult[0], 7, "tool_result was on disk before the turn finished");
  assert.equal(lines[4].accountId, "a", "which account served each reply is logged");
  assert.equal(lines[3].trace.chosen, "a", "and why it was chosen");
  assert.ok(live.some((e) => e.type === "delta"), "token deltas are streamed live");
  assert.ok(!lines.some((e) => e.type === "delta"), "but never written to disk");
  assert.equal(lines.at(-1).status, "done");
  // the model history is derived from the log
  assert.deepEqual(crane.agent("r").memory.load("s1").map((m) => m.role), ["user", "assistant", "tool", "assistant"]);
  await model.close();
});

test("crash-safe: a torn last line is ignored; v0.1 transcripts are migrated", () => {
  const { home } = tempHome([]);
  mkdirSync(join(home, "s"), { recursive: true });
  const p = join(home, "s", "x.jsonl");
  writeFileSync(p, JSON.stringify({ id: 1, ts: 1, turn: 0, type: "session_start", v: 2, roleId: "r" }) + "\n" + JSON.stringify({ id: 2, ts: 1, turn: 1, type: "user", text: "hi" }) + "\n");
  appendFileSync(p, '{"id":3,"ts":1,"turn":1,"type":"assis'); // power cut mid-write
  const log = new SessionLog(p, "r");
  assert.equal(log.lastId, 2);
  assert.ok(log.openTurn());

  const v1 = join(home, "s", "old.jsonl");
  writeFileSync(v1, [{ role: "user", content: "q" }, { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "bash", args: {} }] }, { role: "tool", toolCallId: "c1", toolName: "bash", content: "ok" }, { role: "assistant", content: "a" }].map((m) => JSON.stringify(m)).join("\n") + "\n");
  const mig = new SessionLog(v1, "r");
  assert.ok(existsSync(v1 + ".v1"), "original kept");
  assert.deepEqual(mig.all().map((e) => e.type), ["session_start", "user", "assistant", "tool_result", "assistant", "done"]);
  assert.deepEqual(mig.messages().map((m) => m.content), ["q", "", "ok", "a"]);
});

test("SSE replay: ?since= and Last-Event-ID; closing the stream does not cancel the turn", async () => {
  const model = await fakeModel([{ tools: [{ name: "bash", args: { command: "echo hi" } }] }, { text: "跑完了，一切正常。" }]);
  const { home, rolesDir } = tempHome([role(model.url)]);
  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0 });
  const { token } = devices.create("phone");
  const base = `http://127.0.0.1:${port}/api/roles/r/sessions/s`;
  const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };

  // phone sends a message, then loses its connection as soon as the approval card arrives
  const res = await fetch(`${base}/messages`, { method: "POST", headers: auth, body: JSON.stringify({ text: "run" }) });
  const first = await readSSE(res, undefined, (e) => e.type === "approval");
  const approval = first.at(-1);
  const lastSeen = Math.max(...first.filter((e) => e._sseId).map((e) => e._sseId));
  assert.ok(crane.isRunning("r", "s"), "turn keeps running without a client");
  assert.equal((await (await fetch(`http://127.0.0.1:${port}/api/approvals`, { headers: auth })).json()).length, 1);

  // reconnect with Last-Event-ID, approve, and read the rest of the turn on the new stream
  const r2 = await fetch(`${base}/events`, { headers: { ...auth, "last-event-id": String(lastSeen) } });
  const restP = readSSE(r2, (e) => {
    if (e.type === "approval") assert.fail("approval was already seen, must not be replayed");
  }, (e) => e.type === "done");
  await fetch(`http://127.0.0.1:${port}/api/approvals/${approval.requestId}`, { method: "POST", headers: auth, body: JSON.stringify({ allow: true }) });
  const rest = await restP;
  assert.equal(rest[0]._sseId, lastSeen + 1);
  assert.ok(rest.some((e) => e.type === "delta"), "tokens stream to the reconnected phone");
  assert.equal(rest.at(-1).type, "done");
  await crane.settle("r", "s");

  // ?since= replays exactly the missed tail
  const all = await (await fetch(`${base}/events?since=0&stream=0`, { headers: auth })).json();
  const ids = all.events.map((e: any) => e.id);
  assert.deepEqual(ids, [...ids].sort((a: number, b: number) => a - b));
  const tail = await (await fetch(`${base}/events?since=${lastSeen}&stream=0`, { headers: auth })).json();
  assert.equal(tail.events[0].id, lastSeen + 1);
  assert.equal(tail.events.at(-1).type, "done");
  assert.ok(tail.events.some((e: any) => e.type === "tool_result" && /hi/.test(e.output)));
  server.close(); await model.close();
});

test("live SSE stream: replays history then continues with new events (and a one-time ticket works for EventSource)", async () => {
  const model = await fakeModel([{ text: "第一轮" }, { text: "第二轮回答比较长一些" }]);
  const { home, rolesDir } = tempHome([role(model.url)]);
  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0 });
  const { token } = devices.create("phone");
  const auth = { authorization: `Bearer ${token}` };
  await crane.send("r", "s", "one");
  const { ticket } = await (await fetch(`http://127.0.0.1:${port}/api/tickets`, { method: "POST", headers: auth })).json();
  const res = await fetch(`http://127.0.0.1:${port}/api/roles/r/sessions/s/events?since=0&ticket=${ticket}`);
  assert.equal(res.status, 200);
  let sent = false;
  const seen = await readSSE(res, (e) => {
    if (e.type === "done" && !sent) { sent = true; crane.send("r", "s", "two"); }
  }, (e) => e.type === "done" && e.turn === 2);
  assert.deepEqual(seen.filter((e) => e.type === "user").map((e) => e.text), ["one", "two"]);
  assert.ok(seen.some((e) => e.type === "delta"), "live deltas are forwarded");
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/roles/r/sessions/s/events?ticket=${ticket}`)).status, 401, "ticket is single use");
  server.close(); await model.close();
});

test("pending approvals survive a restart: re-asked, and the turn resumes when answered", async () => {
  const model = await fakeModel([
    { text: "要跑命令", tools: [{ name: "bash", args: { command: "echo resumed-ok" } }, { name: "list_dir", args: {} }] },
    { text: "命令跑完了" },
  ]);
  const { home, rolesDir } = tempHome([role(model.url)]);
  const a = new Crane({ home, rolesDir });
  a.send("r", "s", "go").catch(() => {});
  await until(() => a.pendingApprovals().length === 1);
  const oldId = a.pendingApprovals()[0].requestId;
  // --- the process dies here (no done event). A new process starts on the same home: ---
  const b = new Crane({ home, rolesDir });
  const rec = b.recover();
  assert.deepEqual(rec, [{ roleId: "r", sessionId: "s", reasked: 1, closed: false }]);
  await until(() => b.pendingApprovals().length === 1);
  const p = b.pendingApprovals()[0];
  assert.notEqual(p.requestId, oldId);
  assert.equal(p.call.args.command, "echo resumed-ok");
  b.decide(p.requestId, { allow: true });
  await b.settle("r", "s");
  const ev = b.session("r", "s").all();
  assert.equal(ev.at(-1)!.type, "done");
  assert.equal((ev.at(-1) as any).status, "done");
  assert.ok(ev.some((e: any) => e.type === "tool_result" && /resumed-ok/.test(e.output)));
  assert.ok(ev.some((e: any) => e.type === "approval_decision" && e.requestId === oldId && e.by?.startsWith("restart")));
  // the model saw both tool results (the second call was answered after the resume too)
  const last = model.requests.at(-1).body.messages;
  assert.equal(last.filter((m: any) => m.role === "tool").length, 2);
  await model.close();
});

test("a turn interrupted mid-tool is closed as interrupted on restart (never silently re-run)", async () => {
  const model = await fakeModel([{ tools: [{ name: "bash", args: { command: "sleep 5" } }] }]);
  const { home, rolesDir } = tempHome([role(model.url, { permissions: { exec: "allow" } })]);
  const a = new Crane({ home, rolesDir });
  a.send("r", "s", "go").catch(() => {});
  await until(() => a.session("r", "s").all().some((e) => e.type === "tool_call"));
  const b = new Crane({ home, rolesDir });
  assert.deepEqual(b.recover(), [{ roleId: "r", sessionId: "s", reasked: 0, closed: true }]);
  const ev = b.session("r", "s").all();
  assert.match((ev.find((e) => e.type === "tool_result") as any).output, /interrupted/);
  assert.equal((ev.at(-1) as any).status, "interrupted");
  a.cancel("r", "s");
  await model.close();
});

test("cancel stops the turn, declines the pending approval and logs done{cancelled}", async () => {
  const model = await fakeModel([{ tools: [{ name: "bash", args: { command: "echo x" } }] }]);
  const { home, rolesDir } = tempHome([role(model.url)]);
  const crane = new Crane({ home, rolesDir });
  const p = crane.send("r", "s", "go");
  await until(() => crane.pendingApprovals().length === 1);
  assert.equal(crane.cancel("r", "s"), true);
  assert.equal(await p, "");
  assert.equal(crane.pendingApprovals().length, 0);
  assert.equal((crane.session("r", "s").all().at(-1) as any).status, "cancelled");
  await model.close();
});
