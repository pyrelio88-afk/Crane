// BX-C03：网关 sharedPools 按槽位 id 缓存 AccountPool，渠道改了上游地址（槽位 id 不变）后网关仍按旧 cfg 的凭据身份读写健康状态：
// 旧上游留下的禁用/冷却继续挡住网关，而角色已按新身份恢复；网关在新上游上的失败也记到旧身份上，不与角色共享。
import { test } from "node:test";
import assert from "node:assert/strict";
import { tempHome } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { mock, okJson, failJson, FAKE_A, msg } from "./bxc-common.ts";

test("BX-C03 渠道换上游地址后，网关应与角色一样按新凭据身份判断健康", async (t) => {
  const bad = await mock(t, failJson(401, "invalid api key"));
  const good = await mock(t, okJson("NEW"));
  const dirs = tempHome([{ id: "ra", name: "RA", persona: "a", runtime: "chat", accounts: [{ id: "x", use: "*" }] }]);
  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  const p = crane.changePool((v: any) => v.add({ name: "PA", protocol: "openai", baseUrl: bad.url, key: FAKE_A, defaultModel: "m", models: ["m"] }));
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  t.after(async () => { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); crane.close(); });
  const h = { authorization: `Bearer ${devices.create("bxc03").token}`, "content-type": "application/json" };
  const call = async () => { const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", headers: h, body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) }); const body = await r.text(); return { status: r.status, body }; };

  const first = await call();
  assert.notEqual(first.status, 200, "旧上游 401");
  // 用户把渠道改到正确的上游（Key 不变）
  crane.changePool((v: any) => v.update(p.id, { baseUrl: good.url }));
  const roleReply = await crane.agent("ra").pool.complete(msg, { model: "m" });
  assert.equal(roleReply.text, "NEW", "角色按新身份（新上游）立即可用");
  const second = await call();
  assert.equal(second.status, 200, `网关仍按旧上游的禁用拒绝：${second.status} ${second.body.slice(0, 160)}；good 命中 ${good.hits()} 次`);
});
