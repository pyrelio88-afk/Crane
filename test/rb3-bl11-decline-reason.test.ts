/**
 * RB3 / BL-11：Code（agent）会话拒绝工具时，用户填写的原因要透传给模型，并写进 approval_decision（与 Bot 路径一致）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Crane } from "../src/engine.ts";
import { fakeModel, tempHome } from "./helpers.ts";

process.env.RB3_KEY_A = "sk-rb3-a";

test("BL-11: declining a tool with feedback hands the reason to the model and records it", async () => {
  const model = await fakeModel([
    { tools: [{ name: "bash", args: { command: "npm install typescript" } }] },
    { text: "ok" },
  ]);
  const { home, rolesDir } = tempHome([{
    id: "r", name: "R", persona: "You are R.", runtime: "agent",
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "RB3_KEY_A" }],
    permissions: { exec: "ask" },
  }]);
  const crane = new Crane({ home, rolesDir });
  const events: any[] = [];
  const feedback = "不要联网装包，用 npm run typecheck。";
  await crane.send("r", "s", "go", {
    emit: (e) => events.push(e),
    approve: async () => ({ allow: false, feedback }),
  });
  const result = events.find((e) => e.type === "tool_result" && e.name === "bash");
  assert.ok(result, "a tool_result for the declined call");
  assert.match(result.output, /declined/);
  assert.ok(result.output.includes(feedback), `reason reaches the tool result: ${result.output}`);
  const second = model.requests[1].body.messages;
  const toolMsg = second.find((m: any) => m.role === "tool");
  assert.ok(String(toolMsg.content).includes(feedback), "the model sees the user's reason");
  const decision = events.find((e) => e.type === "approval_decision");
  assert.equal(decision.allow, false);
  assert.equal(decision.feedback, feedback);
  await model.close();
});

test("BL-11: declining without feedback keeps the plain reason", async () => {
  const model = await fakeModel([
    { tools: [{ name: "bash", args: { command: "echo hi" } }] },
    { text: "ok" },
  ]);
  const { home, rolesDir } = tempHome([{
    id: "r", name: "R", persona: "You are R.", runtime: "agent",
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "RB3_KEY_A" }],
    permissions: { exec: "ask" },
  }]);
  const crane = new Crane({ home, rolesDir });
  const events: any[] = [];
  await crane.send("r", "s", "go", { emit: (e) => events.push(e), approve: async () => ({ allow: false, feedback: "   " }) });
  const result = events.find((e) => e.type === "tool_result" && e.name === "bash");
  assert.match(result.output, /the user declined this action$/);
  const decision = events.find((e) => e.type === "approval_decision");
  assert.equal(decision.feedback, undefined);
  await model.close();
});
