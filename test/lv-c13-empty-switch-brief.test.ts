// LV-C13（live-code 12-04）：空会话（还没有任何消息）切换执行渠道时，也写入一份交接简报和一条 compaction，
// 简报里是「(未记录初始目标)」，之后第一回合模型就先读到这份空简报。空会话只记录新的执行配置，不注入简报。本机，不调上游。
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { Crane } from "../src/engine.ts";
import { fakeModel, tempHome } from "./helpers.ts";

process.env.LV_C13_KEY = "sk-lv-c13-synthetic";

test("LV-C13 空会话切换执行：记录配置，但不写交接简报 / compaction，首回合请求里没有简报", async (t) => {
  const model = await fakeModel([{ text: "你好" }]);
  const { home, rolesDir } = tempHome([{
    id: "coder", name: "C", persona: "c", runtime: "agent",
    accounts: [
      { id: "primary", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "LV_C13_KEY" },
      { id: "second", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "LV_C13_KEY" },
    ],
  }]);
  const crane = new Crane({ home, rolesDir });
  t.after(async () => { await crane.close(); await model.close(); rmSync(home, { recursive: true, force: true }); });
  await crane.switchThreadRuntime({ roleId: "coder", sessionId: "s1", execution: { kind: "pool", providerId: "openai", accountId: "second", model: "m" } });
  const log = crane.session("coder", "s1");
  assert.equal(crane.getThreadRuntime("coder", "s1").executionSource, "thread", "the new execution is still recorded");
  assert.equal(log.all().filter((e) => e.type === "compaction").length, 0, "no compaction for an empty session");
  assert.ok(!log.all().some((e: any) => typeof e.brief === "string" && e.brief.includes("未记录初始目标")), "no empty handoff brief");
  await crane.send("coder", "s1", "第一句话");
  const sent = JSON.stringify(model.requests[0].body.messages);
  assert.doesNotMatch(sent, /Handoff Brief|未记录初始目标/);
});
