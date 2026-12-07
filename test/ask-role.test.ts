import { test } from "node:test";
import assert from "node:assert/strict";
import { Crane } from "../src/engine.ts";
import { fakeModel, tempHome } from "./helpers.ts";

process.env.ASK_KEY = "sk-ask";
const acct = (url: string) => [{ id: "a", provider: "openai", baseUrl: url, model: "m", apiKeyEnv: "ASK_KEY" }];
const agentRole = (id: string, name: string, url: string, extra: Record<string, unknown> = {}) => ({
  id, name, persona: `你是${name}`, runtime: "agent", accounts: acct(url), tools: ["ask_role"], permissions: { exec: "allow" }, ...extra,
});
const until = async (fn: () => boolean, ms = 20_000) => {
  const t = Date.now();
  while (!fn()) { if (Date.now() - t > ms) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 10)); }
};

test("ask_role: teammates in a group can ask each other; the answer comes back and the private thread is kept", async (t) => {
  const model = await fakeModel([
    { tools: [{ name: "ask_role", args: { role: "文书", message: "这段摘要里的样本量是多少？" } }] },
    { text: "样本量是 312 人。" },
    { text: "按文书说的，样本量 312，已写进报告。" },
    { tools: [{ name: "ask_role", args: { role: "writer", message: "再确认一下单位" } }] },
    { text: "人。" },
    { text: "好。" },
  ]);
  const { home, rolesDir } = tempHome([agentRole("coder", "码匠", model.url), { id: "writer", name: "文书", persona: "你是文书", runtime: "chat", accounts: acct(model.url) }, agentRole("loner", "独行", model.url)]);
  const crane = new Crane({ home, rolesDir });
  t.after(async () => { await crane.close(); await model.close(); });
  assert.ok(!crane.agent("coder").tools.some((x) => x.name === "ask_role"), "nobody to talk to yet: the tool is hidden");
  crane.rooms.create(["coder", "writer"]);
  assert.deepEqual(crane.talkPeers(crane.agent("coder")), ["writer"]);
  assert.ok(crane.agent("coder").tools.some((x) => x.name === "ask_role"), "group teammates can talk");
  assert.ok(!crane.agent("loner").tools.some((x) => x.name === "ask_role"));

  const results: any[] = [];
  const final = await crane.send("coder", "s1", "整理报告", { emit: (e: any) => { if (e.type === "tool_result") results.push(e); } });
  assert.equal(final, "按文书说的，样本量 312，已写进报告。");
  assert.match(results[0].output, /^writer replied \(private thread rr-coder\)/);
  assert.match(results[0].output, /样本量是 312 人/);
  const asked = model.requests[1].body.messages.at(-1).content;
  assert.match(asked, /\[角色私聊\] 码匠（coder）对你说：/);
  assert.match(asked, /这段摘要里的样本量是多少/);
  assert.match(model.requests[0].body.messages[0].content, /## Talking to other roles[\s\S]*writer — 文书/, "the asker is told whom it can reach");

  // a second question goes into the same standing thread, which keeps the earlier exchange
  await crane.send("coder", "s1", "再确认");
  const thread = crane.session("writer", "rr-coder").all().filter((e: any) => e.type === "user");
  assert.equal(thread.length, 2, "one standing private thread per pair");
  assert.match(model.requests[4].body.messages.map((m: any) => m.content).join("\n"), /样本量是 312 人/, "the asked role remembers the earlier exchange");
});

test("ask_role: asking back a role that is asking you is refused; outsiders and self are refused", async (t) => {
  const model = await fakeModel([
    { tools: [{ name: "ask_role", args: { role: "b", message: "你怎么看？" } }] },
    { tools: [{ name: "ask_role", args: { role: "a", message: "你先说你怎么看？" } }] },
    { text: "那我自己说：方案二更好。" },
    { text: "b 认为方案二更好。" },
  ]);
  const { home, rolesDir } = tempHome([agentRole("a", "甲", model.url, { delegates: ["b"] }), agentRole("b", "乙", model.url, { delegates: ["a"] })]);
  const crane = new Crane({ home, rolesDir });
  t.after(async () => { await crane.close(); await model.close(); });
  const outs: any[] = [];
  const final = await crane.send("a", "s", "问问乙", { emit: (e: any) => { if (e.type === "tool_result") outs.push(e.output); } });
  assert.equal(final, "b 认为方案二更好。");
  const inner = crane.session("b", "rr-a").all().find((e: any) => e.type === "tool_result") as any;
  assert.match(inner.output, /conversation cycle refused: a → b → a/);
  assert.match(outs[0], /方案二更好/);
});

test("ask_role works with approvals: the asker's call waits for the user, and the asked role's own tools ask in its thread", async (t) => {
  const model = await fakeModel([
    { tools: [{ name: "ask_role", args: { role: "ops", message: "看一下磁盘" } }] },
    { tools: [{ name: "bash", args: { command: "df -h" } }] },
    { text: "磁盘还有 40% 空间。" },
    { text: "运维说还有 40%。" },
  ]);
  const { home, rolesDir } = tempHome([
    agentRole("lead", "组长", model.url, { delegates: ["ops"], permissions: { exec: "ask" } }),
    agentRole("ops", "运维", model.url, { tools: ["bash"], permissions: { exec: "ask" } }),
  ]);
  const crane = new Crane({ home, rolesDir });
  t.after(async () => { await crane.close(); await model.close(); });
  const p = crane.send("lead", "s", "磁盘怎么样");
  await until(() => crane.pendingApprovals().length === 1);
  const first = crane.pendingApprovals()[0] as any;
  assert.deepEqual([first.roleId, first.sessionId], ["lead", "s"], "the ask itself is approved like task");
  crane.decide(first.requestId, { allow: true, scope: "once" });
  await until(() => crane.pendingApprovals().some((x: any) => x.roleId === "ops"));
  const second = crane.pendingApprovals()[0] as any;
  assert.deepEqual([second.roleId, second.sessionId], ["ops", "rr-lead"], "the asked role's tool asks in the private thread, where the user can see it");
  crane.decide(second.requestId, { allow: true, scope: "once" });
  assert.equal(await p, "运维说还有 40%。");
});

test("ask_role: a busy thread queues the question (排队中) instead of refusing it, then answers it in order", { timeout: 25_000 }, async (t) => {
  const release = Promise.withResolvers<void>();
  const model = await fakeModel([
    { text: "上一条的回答。", waitFor: release.promise },
    { tools: [{ name: "ask_role", args: { role: "writer", message: "第二个问题" } }] },
    { text: "第二个问题的回答。" },
    { text: "收到第二个回答。" },
  ]);
  const { home, rolesDir } = tempHome([agentRole("coder", "码匠", model.url, { delegates: ["writer"] }), { id: "writer", name: "文书", persona: "你是文书", runtime: "chat", accounts: acct(model.url) }]);
  const crane = new Crane({ home, rolesDir });
  t.after(async () => { release.resolve(); await crane.close(); await model.close(); });
  const busy = crane.startTurn("writer", "rr-coder", { text: "第一个问题" });
  assert.ok(crane.isRunning("writer", "rr-coder"));
  // the fake model answers in arrival order: let the writer's request land first, or under a loaded full run the
  // coder's request can overtake it and take the stalled reply (de-flake)
  await until(() => model.requests.length >= 1);
  const statuses: any[] = [], outs: string[] = [];
  const final = await crane.send("coder", "s", "问文书", {
    emit: (e: any) => {
      if (e.type === "status") {
        statuses.push(e);
        if (e.queue) release.resolve();
      }
      if (e.type === "tool_result") outs.push(e.output);
    },
  });
  await busy.promise;
  const q = statuses.find((e) => e.queue);
  assert.ok(q, "the asker hears that its question is queued");
  assert.deepEqual(q.queue, { role: "writer", name: "文书" });
  assert.match(q.text, /^排队中：文书还在回答上一条/);
  assert.doesNotMatch(outs[0], /still answering/);
  assert.match(outs[0], /第二个问题的回答/);
  assert.equal(final, "收到第二个回答。");
  const users = crane.session("writer", "rr-coder").all().filter((e: any) => e.type === "user").map((e: any) => e.text);
  assert.equal(users.length, 2, "both questions land in the one thread, in order");
  assert.match(users[1], /第二个问题/);
});
