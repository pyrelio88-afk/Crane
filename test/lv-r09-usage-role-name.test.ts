// LV-R09（服务端）：/api/usage 的每一行带上 roleName（角色 / Bot 的名字，网关为「本地网关」），账单页据此区分各行。
import { test } from "node:test";
import assert from "node:assert/strict";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

test("LV-R09 /api/usage rows carry the role's or Bot's name", async (t) => {
  const dirs = tempHome([{ id: "coder", name: "码匠", persona: "p", runtime: "chat", accounts: [{ id: "a", use: "*" }] }]);
  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false } as any);
  t.after(async () => { server.closeAllConnections?.(); server.close(); await crane.close(); });
  const bot = crane.bots.create({ kind: "api", name: "丙鹤", transport: "native", runtimeBinding: { mode: "chat", credentialSource: "none" } } as any);
  const line = { accountId: "a", provider: "openai", model: "m", latencyMs: 1, status: "ok" as const, usage: { input: 3, output: 1 } };
  crane.ledger.record("coder", line);
  crane.ledger.record(`bot-${bot.id}`, line);
  crane.ledger.record("gateway", line);
  const r = await fetch(`http://127.0.0.1:${port}/api/usage?since=month`, { headers: { authorization: `Bearer ${devices.create("lv-r09").token}` } });
  const body = await r.json() as any;
  const names = Object.fromEntries(body.rows.map((x: any) => [x.role, x.roleName]));
  assert.deepEqual(names, { coder: "码匠", [`bot-${bot.id}`]: "丙鹤", gateway: "本地网关" });
});
