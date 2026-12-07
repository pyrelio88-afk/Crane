// BX-C08 同路径：号池里同指纹的 Key 已被用户停用（enabled:false）时，「一键迁入号池」不得复用它（Bot 会立即不可用），
// 应另建只含这把 Key 的 Bot 专用渠道。只用本机 mock 与假 Key。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { tempHome } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { botPoolBindingError } from "../src/bot-pool-routes.ts";

const K_BOT = "sk-bxc08b-bot-own-key-3333";

test("BX-C08 迁入命中已停用的同指纹 Key：不复用它，另建 Bot 专用渠道且 Bot 能对话", async (t) => {
  const s = createServer((req, res) => { req.resume(); req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }] })); }); });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  t.after(() => { s.closeAllConnections?.(); s.close(); });
  const url = `http://127.0.0.1:${(s.address() as any).port}/v1`;
  const dirs = tempHome([{ id: "coder", name: "Coder", persona: "p", runtime: "chat", accounts: [{ id: "a", use: "*" }] }]);
  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  const p = crane.changePool((v: any) => v.add({ id: "relay", name: "Relay", protocol: "openai", baseUrl: url, key: K_BOT, defaultModel: "m", models: ["m"] }));
  crane.changePool((v: any) => v.updateKey("relay", p.keys[0].id, { enabled: false }));
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false } as any);
  t.after(async () => { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); await crane.close(); });
  const headers = { authorization: `Bearer ${devices.create("bxc08b").token}`, "content-type": "application/json" };
  const bot = crane.bots.create({ kind: "api", name: "B", transport: "native",
    runtimeBinding: { mode: "chat", credentialSource: "bot-api", botApiProvider: "openai", botApiModel: "m", botApiBaseUrl: url }, hasBotApiKey: true } as any);
  crane.botRuntimeCredentials.setApiKey(bot.id, K_BOT);
  const res = await fetch(`http://127.0.0.1:${port}/api/bots/${bot.id}/move-api-key-to-pool`, { method: "POST", headers, body: JSON.stringify({ confirm: true }) });
  const body = await res.json() as any;
  assert.equal(res.status, 200, JSON.stringify(body).slice(0, 120));
  assert.notEqual(body.providerId, "relay", "不应复用含已停用 Key 的渠道");
  assert.equal(body.created, true);
  const binding = crane.bots.get(bot.id)!.runtimeBinding as any;
  assert.equal(botPoolBindingError(crane.vault, bot.id, binding), undefined);
  assert.deepEqual(crane.vault.get("relay")?.botAllow ?? [], [], "不应对 Bot 放行 relay");
  const chat = await (await fetch(`http://127.0.0.1:${port}/api/bots/${bot.id}/chat`, { method: "POST", headers, body: JSON.stringify({ text: "hi" }) })).text();
  assert.match(chat, /OK/);
});
