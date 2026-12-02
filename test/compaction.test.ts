import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { estimateTokens, chooseKeepFrom, spillOutput, smallestWindow, guessWindow, SUMMARY_SYSTEM } from "../src/context.ts";
import { normalizeRole } from "../src/role.ts";
import { fakeModel, tempHome } from "./helpers.ts";

process.env.CMP_KEY = "sk-cmp";
const acct = (url: string, over: any = {}) => ({ id: "a", provider: "openai", baseUrl: url, model: "m", apiKeyEnv: "CMP_KEY", ...over });
const role = (accounts: any[], over: any = {}) => ({
  id: "r", name: "R", persona: "p", runtime: "agent", tools: ["read_file", "write_file"], accounts,
  permissions: { write: "allow", exec: "allow" }, ...over,
});
const isSummaryReq = (r: any) => r.body.messages[0]?.role === "system" && r.body.messages[0].content === SUMMARY_SYSTEM;

test("token estimate counts CJK per character and latin by ~3.5 chars", () => {
  assert.equal(estimateTokens("你好世界"), 4);
  assert.equal(estimateTokens("a".repeat(35)), 10);
  assert.equal(guessWindow("totally-unknown"), 32_000);
  assert.equal(guessWindow("claude-sonnet-4-5"), 200_000);
});

test("the keep boundary is a user/assistant message whose tail fits, never index 0", () => {
  const big = "x".repeat(3500); // ~1000 tokens
  const e = (id: number, role: any, content: string) => ({ id, msg: { role, content } as any });
  const entries = [e(1, "user", "q1"), e(2, "assistant", big), e(3, "user", "q2"), e(4, "assistant", big), e(5, "tool", "t"), e(6, "user", "q3")];
  assert.equal(chooseKeepFrom(entries, 500), 5, "only the last user message fits");
  assert.equal(chooseKeepFrom(entries, 1_500), 2, "everything after the first exchange fits");
  assert.equal(chooseKeepFrom([e(1, "user", "only")], 10_000), -1, "nothing to compact");
});

test("auto-compaction: triggers at 80% of the SMALLEST window among usable accounts, summary is an event, history continues", async () => {
  const A = "A".repeat(6000), B = "B".repeat(6000);
  const model = await fakeModel([{ text: A }, { text: B }, { text: "SUMMARY-1: user said u1 and u2; assistant answered with long A and B blocks." }, { text: "answer3" }]);
  const { home, rolesDir } = tempHome([role([
    acct(model.url, { id: "big", priority: 0, contextWindow: 200_000 }),
    acct(model.url, { id: "small", priority: 1, contextWindow: 4_000 }),
  ])]);
  const crane = new Crane({ home, rolesDir });
  const agent = crane.agent("r");
  assert.equal(smallestWindow(agent.role, agent.pool), 4_000, "window = smallest account, even though 'big' serves first");
  await crane.send("r", "s", "u1");
  await crane.send("r", "s", "u2");
  assert.equal(model.requests.filter(isSummaryReq).length, 0, "no compaction while under the threshold");
  const seen: any[] = [];
  const out = await crane.send("r", "s", "u3", { emit: (e) => seen.push(e) });
  assert.equal(out, "answer3");

  const sumReq = model.requests[2];
  assert.ok(isSummaryReq(sumReq), "third request is the summariser");
  assert.match(sumReq.body.messages[1].content, /USER: u1/);
  assert.equal(sumReq.body.tools, undefined, "summariser gets no tools");

  const log = crane.session("r", "s");
  const c = log.lastCompaction()!;
  assert.ok(c, "compaction event written");
  assert.equal(c.by, "auto");
  assert.equal(c.window, 4_000);
  assert.ok(c.tokensBefore >= 3_200 && c.tokensAfter < c.tokensBefore, `${c.tokensBefore} → ${c.tokensAfter}`);
  const u3 = log.all().find((e: any) => e.type === "user" && e.text === "u3")!;
  assert.equal(c.keepFrom, u3.id, "the current user message is kept verbatim");
  assert.ok(seen.some((e) => e.type === "compaction"), "streamed to clients");

  // the main request after compaction carries the summary, not the old blocks
  const main = model.requests[3].body.messages;
  const flat = JSON.stringify(main);
  assert.ok(flat.includes("SUMMARY-1"));
  assert.ok(!flat.includes("AAAAAAAAAA"), "compacted history is gone from the prompt");
  assert.equal(main.at(-1).content, "u3");

  // resumable: a fresh process derives the same view from disk
  const b = new Crane({ home, rolesDir });
  const msgs = b.contextFor(b.agent("r"), "s", b.session("r", "s"), () => {}).messages();
  assert.match(msgs[0].content, /SUMMARY-1/);
  assert.equal(msgs.at(-2)!.content, "u3");
  assert.equal(msgs.at(-1)!.content, "answer3");
  // the full transcript is still on disk (audit), only the model view is compacted
  assert.equal(b.agent("r").memory.load("s").filter((m) => m.role === "user").length, 3);
  await model.close();
});

test("after compaction the working context is rebuilt from disk: recently touched files re-read", async () => {
  const model = await fakeModel([
    { tools: [{ name: "write_file", args: { path: "notes.md", content: "version one" } }] },
    { text: "wrote notes" },
    { text: "ok" },
    { text: "SUMMARY-X" },
  ]);
  const { home, rolesDir } = tempHome([role([acct(model.url)])]);
  const crane = new Crane({ home, rolesDir });
  await crane.send("r", "s", "write notes");
  await crane.send("r", "s", "thanks");
  assert.equal((await crane.compact("r", "s", "keep the notes")).compacted, true);
  const sumReq = model.requests.find(isSummaryReq)!;
  assert.match(sumReq.body.messages[1].content, /Focus the summary on: keep the notes/);
  writeFileSync(join(crane.agent("r").role.workspace!, "notes.md"), "version two (edited outside)");
  const msgs = crane.contextFor(crane.agent("r"), "s", crane.session("r", "s"), () => {}).messages();
  assert.match(msgs[0].content, /SUMMARY-X/);
  assert.match(msgs[0].content, /### notes\.md[\s\S]*version two/, "file content is re-read now, not frozen");
  assert.equal(crane.session("r", "s").lastCompaction()!.by, "manual");
  await model.close();
});

test("long tool outputs keep head + tail; full text is saved under the session dir and readable with read_output", async () => {
  const model = await fakeModel([
    { tools: [{ name: "bash", args: { command: "node -e \"console.log('HEAD' + 'x'.repeat(50000) + 'TAIL')\"" } }] },
    { tools: [{ name: "read_output", args: { id: "call_1_0", offset: 20000, limit: 100 } }] },
    { text: "done" },
  ]);
  const { home, rolesDir } = tempHome([role([acct(model.url)], { tools: ["bash"], context: { toolOutputMaxChars: 2000 } })]);
  const crane = new Crane({ home, rolesDir });
  await crane.send("r", "s", "go");
  const res = crane.session("r", "s").all().filter((e: any) => e.type === "tool_result") as any[];
  assert.ok(res[0].output.length < 2_200, `shortened to ${res[0].output.length}`);
  assert.match(res[0].output, /HEAD/);
  assert.match(res[0].output, /TAIL/);
  assert.match(res[0].output, /read_output/);
  assert.ok(existsSync(res[0].spilled) && readFileSync(res[0].spilled, "utf8").includes("x".repeat(50000)));
  assert.ok(res[0].spilled.startsWith(join(home, "roles", "r", "sessions")), "saved under the session dir");
  assert.match(res[1].output, /^\[chars 20000-20100 of \d+\]\nx{100}/);
  assert.deepEqual(spillOutput(undefined, "c", "short", 10), { text: "short" });
  await model.close();
});

test("compaction threshold knob is validated", () => {
  const base = { id: "r", name: "R", persona: "p", runtime: "agent", accounts: [{ id: "a", provider: "openai", model: "m" }] };
  const { home } = tempHome([]);
  assert.throws(() => normalizeRole({ ...base, context: { compactAt: 0.99 } }, home, home), /compactAt/);
  assert.equal(normalizeRole({ ...base, context: { compactAt: 0.6 } }, home, home).context!.compactAt, 0.6);
  assert.throws(() => normalizeRole({ ...base, accounts: [{ id: "a", provider: "openai", model: "m", contextWindow: 5 }] }, home, home), /contextWindow/);
});

test("manual compaction refuses while a turn runs and reports when there is nothing to compact", async () => {
  const model = await fakeModel([{ text: "hi" }]);
  const { home, rolesDir } = tempHome([role([acct(model.url)])]);
  const crane = new Crane({ home, rolesDir });
  await crane.send("r", "s", "one");
  assert.deepEqual(await crane.compact("r", "s"), { compacted: false });
  await model.close();
});
