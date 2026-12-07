// LV-C12（live-code 12-04）：routing trace 的 tokens（路由规则按它判断请求大小）只算了系统提示与消息，没算工具 schema，
// 实测少约 5.6k token。本机假上游。
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { Crane } from "../src/engine.ts";
import { estimateTools } from "../src/context.ts";
import { fakeModel, tempHome } from "./helpers.ts";

process.env.LV_C12_KEY = "sk-lv-c12-synthetic";

test("LV-C12 agent 回合的 routing trace tokens 计入工具 schema", async (t) => {
  const model = await fakeModel([{ text: "好" }]);
  const { home, rolesDir } = tempHome([{
    id: "coder", name: "C", persona: "c", runtime: "agent",
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "LV_C12_KEY" }],
  }]);
  const crane = new Crane({ home, rolesDir });
  t.after(async () => { await crane.close(); await model.close(); rmSync(home, { recursive: true, force: true }); });
  const traces: any[] = [];
  await crane.send("coder", "s1", "你好", { emit: (e: any) => { if (e.type === "routing") traces.push(e.trace); } });
  const wireTools = (model.requests[0].body.tools ?? []).map((x: any) => ({ name: x.function.name, description: x.function.description, parameters: x.function.parameters }));
  assert.ok(wireTools.length > 0, "the agent role sends tools");
  const toolTokens = estimateTools(wireTools);
  assert.ok(traces.length >= 1);
  assert.ok(traces[0].tokens >= toolTokens, `trace tokens ${traces[0].tokens} < tool schema alone ${toolTokens}`);
});
