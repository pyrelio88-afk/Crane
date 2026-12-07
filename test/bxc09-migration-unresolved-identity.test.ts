// BX-C09：旧 pool-<role>.json（version 1）迁移时，若槽位的 Key 暂时解析不到（apiKeyEnv 未设置 / 凭据库锁定），
// 旧禁用被并进 `slot:<渠道>:<槽位>` 身份，角色文件随即改写为 version 2；之后 Key 可解析、身份变成 key:… 时，这条禁用永久丢失。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempHome } from "./helpers.ts";
import { AccountPool, keyFingerprint } from "../src/accounts.ts";
import { HealthStore } from "../src/pool-health.ts";
import { FAKE_A } from "./bxc-common.ts";

test("BX-C09 迁移时 Key 暂不可解析，不应丢掉旧的鉴权禁用", () => {
  const { home } = tempHome([]);
  const state = join(home, "state"); mkdirSync(state, { recursive: true });
  const file = join(state, "pool-r1.json");
  const now = Date.now();
  writeFileSync(file, JSON.stringify({ version: 1, accounts: { s1: { cooldownUntil: 0, streak: 0, fails: 3, unsupported: {},
    disabled: { reason: "auth 401: invalid api key", at: now - 1000, keyFp: keyFingerprint(FAKE_A) } } } }));
  const cfg = { id: "s1", provider: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKeyEnv: "BXC09_KEY" } as any;
  delete process.env.BXC09_KEY;
  // 第一次启动：环境变量还没设置
  const p1 = new AccountPool([cfg], { stateFile: file, health: new HealthStore(join(state, "pool-health.json")) });
  assert.ok(p1.status()[0].disabled, "迁移当下禁用仍在");
  // 重启：环境变量已设置（同一把被 401 的 Key）
  process.env.BXC09_KEY = FAKE_A;
  try {
    const p2 = new AccountPool([cfg], { stateFile: file, health: new HealthStore(join(state, "pool-health.json")) });
    assert.ok(p2.status()[0].disabled, "同一把被判无效的 Key 的禁用在重启后消失了（迁移记在了 slot: 身份上）");
  } finally { delete process.env.BXC09_KEY; }
});
