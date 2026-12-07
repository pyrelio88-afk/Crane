// iter-1203 补漏 B：审查器「模型复核层」。规则判 未核验/存疑 时，可选地让模型只读复核（完成声明 + 证据摘要 → 结构化结论与理由）。
// 默认关闭；设置开启；超时/失败回退规则结论；请求不带任何工具、不写文件；用量记入账本（带会话 id）；每回合只计费一次（缓存）。
// 全部用本机假模型（test/helpers.ts#fakeModel），不发真实请求。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { mergedVerdict, runModelReview } from "../src/turn-review-model.ts";
import { fakeModel, tempHome } from "./helpers.ts";

const verdictJson = (verdict: string, reason: string) => JSON.stringify({ verdict, reason, claims: [{ claim: "测试通过", status: verdict === "verified" ? "backed" : "missing", reason }] });

async function setup(t: TestContext, script: Parameters<typeof fakeModel>[0]) {
  const model = await fakeModel(script);
  const dirs = tempHome([{ id: "coder", name: "码匠", persona: "p", runtime: "agent", tools: [], snapshots: { enabled: false },
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", models: { review: "m-review" }, apiKey: "local-test-key" }] }] as any);
  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false });
  t.after(async () => { await crane.close(); server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); await model.close(); });
  const h = { authorization: `Bearer ${devices.create("iter1203-review-model").token}`, "content-type": "application/json" };
  const base = `http://127.0.0.1:${port}/api`;
  /** One finished turn: writes src/a.ts, runs the tests (output given), then says what the reply says. */
  const turn = (reply: string, testOutput = "# pass 3\n# fail 0", testOk = true) => {
    const session = crane.createSession("coder", undefined, false);
    const log = crane.session("coder", session.id);
    log.append({ type: "user", text: "修一下" } as any);
    log.append({ type: "tool_call", call: { id: "w1", name: "write_file", args: { path: "src/a.ts", content: "x" } }, risk: "write" } as any);
    log.append({ type: "tool_result", callId: "w1", name: "write_file", output: "ok", ok: true } as any);
    log.append({ type: "tool_call", call: { id: "t1", name: "bash", args: { command: "npm test" } }, risk: "exec" } as any);
    log.append({ type: "tool_result", callId: "t1", name: "bash", output: testOutput, ok: testOk } as any);
    log.append({ type: "assistant", text: reply } as any);
    log.append({ type: "done", text: reply, status: "done" } as any);
    return session.id;
  };
  const review = async (sid: string) => (await fetch(`${base}/roles/coder/sessions/${sid}/review?turn=1`, { headers: h })).json() as Promise<any>;
  const configure = (values: Record<string, unknown>) => fetch(`${base}/reviewer`, { method: "PUT", headers: h, body: JSON.stringify(values) });
  return { crane, model, dirs, turn, review, configure, base, h };
}

test("off by default: a rule 未核验 stays rule-only and no model is asked", async (t) => {
  const s = await setup(t, [{ text: verdictJson("verified", "不该被调用") }]);
  const settings = await (await fetch(`${s.base}/reviewer`, { headers: s.h })).json() as any;
  assert.deepEqual(settings, { modelReview: false, timeoutMs: 60_000 }); // LV-C04: default fits a reasoning review model
  const body = await s.review(s.turn("你好。"));
  assert.equal(body.verdict, "unverified");
  assert.equal(body.model, undefined);
  assert.equal(s.model.requests.length, 0, "no request while the model layer is off");
});

test("on: a rule 未核验 is re-checked read-only by the session's model; structured verdict + reasons, usage in the ledger, cached per turn", async (t) => {
  const s = await setup(t, [{ text: `复核如下：${verdictJson("verified", "测试输出 # fail 0，src/a.ts 有写入记录")}`, usage: { input: 321, output: 45 } }]);
  assert.equal((await s.configure({ modelReview: true })).status, 200);
  const workspaceBefore = readdirSync(s.crane.agent("coder").role.workspace!).sort();
  // A reply with no claim the rules can read → rule 未核验.
  const sid = s.turn("这一轮处理好了 a 模块的问题，可以看看。", "# pass 3\n# fail 0\nall green");
  const body = await s.review(sid);
  assert.equal(body.ruleVerdict, "unverified");
  assert.equal(body.verdict, "verified", "the model's verdict is taken over a rule 未核验");
  assert.equal(body.label, "已核验");
  assert.equal(body.model.status, "ok");
  assert.equal(body.model.reason, "测试输出 # fail 0，src/a.ts 有写入记录");
  assert.deepEqual(body.model.claims, [{ claim: "测试通过", status: "backed", reason: "测试输出 # fail 0，src/a.ts 有写入记录" }]);
  assert.equal(body.model.accountId, "a");
  assert.deepEqual(body.model.usage, { input: 321, output: 45 });

  assert.equal(s.model.requests.length, 1);
  const req = s.model.requests[0].body;
  assert.equal(req.model, "m", "with no review model set, the session's own model");
  assert.ok(!req.tools || req.tools.length === 0, "the review request carries no tools (cannot write or run anything)");
  const prompt = JSON.stringify(req.messages);
  assert.match(prompt, /只读/);
  assert.match(prompt, /这一轮处理好了 a 模块的问题/, "the completion claim");
  assert.match(prompt, /src\/a\.ts/, "files changed");
  assert.match(prompt, /all green/, "the tail of the test output");
  assert.deepEqual(readdirSync(s.crane.agent("coder").role.workspace!).sort(), workspaceBefore, "nothing written to the workspace");

  const ledger = readdirSync(join(s.dirs.home, "usage")).filter((f) => f.endsWith(".jsonl")).map((f) => readFileSync(join(s.dirs.home, "usage", f), "utf8")).join("");
  const lines = ledger.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(lines.some((l) => l.session === sid && l.input === 321 && l.output === 45 && l.role === "coder"), "the review's tokens are recorded against the session");

  const again = await s.review(sid);
  assert.equal(again.verdict, "verified");
  assert.equal(s.model.requests.length, 1, "a second look at the same turn is served from the cache (billed once)");
});

test("a rule 存疑 is never lifted to 已核验 by the model; a named review model is used", async (t) => {
  const s = await setup(t, [{ text: verdictJson("verified", "看起来没问题") }]);
  assert.equal((await s.configure({ modelReview: true, model: "review" })).status, 200);
  const body = await s.review(s.turn("已修改 src/a.ts，测试全部通过。", "Tests  2 failed | 1 passed", true));
  assert.equal(body.ruleVerdict, "doubtful");
  assert.equal(body.model.verdict, "verified");
  assert.equal(body.verdict, "doubtful", "only stricter, never looser");
  assert.equal(s.model.requests[0].body.model, "m-review", "the reviewer setting's model (alias review → m-review)");
  assert.equal(mergedVerdict("unverified", { status: "ok", verdict: "doubtful", reason: "", at: 0, modelKey: "" }), "doubtful");
});

test("timeout, garbage or an error fall back to the rule verdict with the reason", async (t) => {
  const s = await setup(t, [{ text: "我觉得挺好" }, { text: verdictJson("verified", "x"), stallMs: 8_000 }]);
  assert.equal((await s.configure({ modelReview: true, timeoutMs: 5_000 })).status, 200);
  const garbage = await s.review(s.turn("这一轮弄好了。"));
  assert.equal(garbage.verdict, "unverified");
  assert.equal(garbage.model.status, "fallback");
  assert.match(garbage.model.reason, /沿用规则结论/);

  const started = Date.now();
  const slow = await s.review(s.turn("这一轮也弄好了。"));
  assert.ok(Date.now() - started < 7_500, "gives up at the configured timeout");
  assert.equal(slow.verdict, "unverified");
  assert.equal(slow.model.status, "fallback");
  assert.match(slow.model.reason, /超时/);

  // An error before the model answers is not cached, so the next look tries again.
  const failing = await runModelReview("x", async () => { throw new Error("no account serves review"); }, { modelReview: true, timeoutMs: 5_000 }, "k");
  assert.equal(failing.status, "fallback");
  assert.equal(failing.retry, true);
});

test("PUT /api/reviewer validates its three fields", async (t) => {
  const s = await setup(t, [{ text: "" }]);
  assert.equal((await s.configure({ modelReview: "yes" })).status, 400);
  assert.equal((await s.configure({ timeoutMs: 1 })).status, 400);
  assert.equal((await s.configure({ tools: ["bash"] })).status, 400, "unknown fields are refused");
  const saved = await (await s.configure({ modelReview: true, model: "review", timeoutMs: 30_000 })).json();
  assert.deepEqual(saved, { modelReview: true, model: "review", timeoutMs: 30_000 });
  assert.deepEqual(await (await s.configure({ model: null })).json(), { modelReview: true, timeoutMs: 30_000 });
});
