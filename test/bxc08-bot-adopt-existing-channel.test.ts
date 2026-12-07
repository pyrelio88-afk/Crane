// BX-C08：「一键迁入号池」按指纹命中已有渠道时直接复用：不检查那把 Key 是否被角色专属（only）/已停用，
// 也绕过 botPoolBindingError；并且对 Bot 放行了整个渠道（连同用户别的 Key）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { tempHome } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { botPoolBindingError, botPoolOptions } from "../src/bot-pool-routes.ts";

const K_SHARED = "sk-bxc08-shared-own-key-1111";   // 用户号池里已有、且只给角色 coder 用的 Key；Bot 自己的 Key 恰好是它
const K_OTHER = "sk-bxc08-other-pool-key-2222";    // 同渠道里用户的另一把 Key

test("BX-C08 迁入命中已有渠道时：Bot 不应被绑到角色专属 Key，也不应顺带拿到渠道里其它 Key", async (t) => {
  const s = createServer((req, res) => { req.resume(); req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }] })); }); });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  t.after(() => { s.closeAllConnections?.(); s.close(); });
  const url = `http://127.0.0.1:${(s.address() as any).port}/v1`;
  const dirs = tempHome([{ id: "coder", name: "Coder", persona: "p", runtime: "chat", accounts: [{ id: "a", use: "*" }] }]);
  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  const p = crane.changePool((v: any) => v.add({ id: "relay", name: "Relay", protocol: "openai", baseUrl: url, key: K_SHARED, defaultModel: "m", models: ["m"] }));
  const kOther = crane.changePool((v: any) => v.addKey("relay", K_OTHER, "other"));
  crane.changePool((v: any) => v.updateKey("relay", p.keys[0].id, { only: "coder" }));
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false } as any);
  t.after(async () => { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); await crane.close(); });
  const headers = { authorization: `Bearer ${devices.create("bxc08").token}`, "content-type": "application/json" };
  const bot = crane.bots.create({ kind: "api", name: "B", transport: "native",
    runtimeBinding: { mode: "chat", credentialSource: "bot-api", botApiProvider: "openai", botApiModel: "m", botApiBaseUrl: url }, hasBotApiKey: true } as any);
  crane.botRuntimeCredentials.setApiKey(bot.id, K_SHARED);
  const res = await fetch(`http://127.0.0.1:${port}/api/bots/${bot.id}/move-api-key-to-pool`, { method: "POST", headers, body: JSON.stringify({ confirm: true }) });
  const body = await res.json() as any;
  const binding = crane.bots.get(bot.id)!.runtimeBinding as any;
  const problems: string[] = [];
  if (res.status === 200) {
    const err = botPoolBindingError(crane.vault, bot.id, binding);
    if (err) problems.push(`迁入后保存的绑定本身通不过校验：${err}（poolCredential=${binding.poolCredential}，该 Key only=coder）`);
    const opened = botPoolOptions(crane.vault, bot.id).providers.find((x: any) => x.id === "relay");
    if (opened?.keys.some((k: any) => k.id === kOther.id)) problems.push("Bot 被放行了整个 relay 渠道，可以选用户另一把 Key");
    const chat = await (await fetch(`http://127.0.0.1:${port}/api/bots/${bot.id}/chat`, { method: "POST", headers, body: JSON.stringify({ text: "hi" }) })).text();
    if (!/OK/.test(chat)) problems.push(`迁入后 Bot 无法对话：${chat.slice(0, 120)}`);
  }
  assert.deepEqual(problems, [], `status=${res.status} ${JSON.stringify(body).slice(0, 80)}`);
});
