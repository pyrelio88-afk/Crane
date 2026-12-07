// BX-C10：删除一把被禁用的 Key 再重新添加同一串 Key（用户在上游修好账号后的常见「重置」做法）：
// 共享健康按 Key 指纹记、删除 Key 时从不清理，新加的 Key（新 key id、新槽位）一出生就是禁用状态，所有角色/网关/Bot 都不用它。
// iter-1203 之前状态按槽位记，新 key id 就是全新状态。
import { test } from "node:test";
import assert from "node:assert/strict";
import { tempHome } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { mock, okJson, failJson, FAKE_A, msg } from "./bxc-common.ts";

test("BX-C10 删除后重新添加同一 Key：不应继承已删除 Key 的禁用", async (t) => {
  let broken = true;
  const up = await mock(t, (q, res, n) => (broken ? failJson(401, "account suspended") : okJson("OK"))(q, res, n));
  const dirs = tempHome([{ id: "ra", name: "RA", persona: "a", runtime: "chat", accounts: [{ id: "x", use: "*" }] }]);
  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  t.after(() => crane.close());
  const p = crane.changePool((v: any) => v.add({ name: "PA", protocol: "openai", baseUrl: up.url, key: FAKE_A, defaultModel: "m", models: ["m"] }));
  await crane.agent("ra").pool.complete(msg, { model: "m" }).catch(() => {});
  assert.ok(crane.agent("ra").pool.status()[0].disabled, "401 后禁用");
  broken = false; // 用户在上游修好了账号
  crane.changePool((v: any) => v.removeKey(p.id, p.keys[0].id));
  const k2 = crane.changePool((v: any) => v.addKey(p.id, FAKE_A, "re-added"));
  const st = crane.agent("ra").pool.status();
  assert.equal(st[0].poolKey, k2.id, "新槽位是新 key id");
  const hitsBefore = up.hits();
  const r = await crane.agent("ra").pool.complete(msg, { model: "m" }).then((x) => x.text, (e) => `ERR ${e.message}`);
  assert.equal(r, "OK", `重新添加的 Key 继承了旧禁用（disabled=${st[0].disabled}），请求未发出：hits ${hitsBefore}→${up.hits()}；${r.slice(0, 120)}`);
});
