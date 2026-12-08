// BX-C01：Bot「alpha」的号池凭据会用到「只给角色 bot-alpha 用」的 Key（VaultKey.only 与 Bot 共用 roleId 命名空间）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { tempHome } from "./helpers.ts";
import { ProviderVault } from "../src/vault.ts";
import { expandForBot, botOptions } from "../src/vault-bots.ts";
import { FAKE_A, FAKE_B } from "./bxc-common.ts";

test("BX-C01 只给角色 bot-alpha 的 Key 不得被 Bot alpha 使用", () => {
  const { home } = tempHome([]);
  const v = new ProviderVault(home);
  const p = v.add({ name: "P", protocol: "openai", baseUrl: "http://127.0.0.1:9/v1", key: FAKE_A, defaultModel: "m", models: ["m"], purpose: "bot" }); // 统一号池: Bot 渠道
  const k2 = v.addKey(p.id, FAKE_B, "second");
  v.updateKey(p.id, p.keys[0].id, { only: "bot-alpha" }); // 角色 id「bot-alpha」合法（role.ts validId）
  v.editProvider(p.id, (q) => { q.botAllow = ["alpha"]; });
  // 选择器正确地隐藏了它……
  assert.deepEqual(botOptions(v, "alpha")[0].keys.map((k) => k.id), [k2.id]);
  // ……但运行时展开把它交给了 Bot
  const slots = expandForBot(v, "alpha", { providerId: p.id });
  const used = slots.map((s) => s.poolKey);
  assert.ok(!used.includes(p.keys[0].id), `Bot alpha 拿到了角色 bot-alpha 专属的 Key：${JSON.stringify(used)}`);
});
