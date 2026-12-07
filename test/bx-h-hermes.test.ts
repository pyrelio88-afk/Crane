// 回归测试 BX-H06 / H07：Hermes Bot（原生 API 连接）。
// 本地假 Hermes 服务（127.0.0.1），不连真实网关。在 291d241 上全部失败，修复后通过。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { tempHome } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { readSecrets } from "../src/security/secret-store.ts";

const KEY = "hermes-fake-key-for-tests-0001";

async function fakeHermes() {
  const hits: string[] = []; const open: ServerResponse[] = [];
  const srv = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    const send = (d: any) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(d)); };
    if (req.url === "/v1/models") return send({ data: [{ id: "hermes-fake" }] });
    if (req.url === "/api/sessions" && req.method === "POST") return send({ session: { id: "s-1" } });
    if (/\/chat\/stream$/.test(req.url!)) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ type: "run.started", run_id: "run-1" })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: "assistant.delta", delta: "正在执行…", run_id: "run-1" })}\n\n`);
      open.push(res); return; // 长任务：不结束
    }
    if (/\/v1\/runs\/run-1\/stop$/.test(req.url!)) { for (const r of open) r.end(); return send({ ok: true }); }
    send({});
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { hits, url: `http://127.0.0.1:${(srv.address() as any).port}`, close: () => new Promise((r) => { for (const x of open) x.destroy(); srv.closeAllConnections(); srv.close(r); }) };
}
const userHome = () => mkdtempSync(join(tmpdir(), "crane-uh-"));

test("BX-H06 删除正在回答的 Hermes Bot：本地回合与远端 run 都停下，「停止」不 404，API Key 和连接配置被清掉", async (t) => {
  const hm = await fakeHermes(); t.after(hm.close);
  const { home, rolesDir } = tempHome([]);
  const crane = new Crane({ home, rolesDir, userHome: userHome() } as any);
  t.after(() => crane.close());
  const bot = crane.bots.create({ presetId: "hermes", name: "Hermes 测试" });
  await crane.hermesBots.configure(bot.id, { baseUrl: hm.url, apiKey: KEY });
  const running = crane.hermesBots.send(bot.id, "跑一下全量迁移").catch((e) => e);
  for (let i = 0; i < 200 && !hm.hits.some((h) => h.includes("/chat/stream")); i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(crane.bots.remove(bot.id));                          // 与 DELETE /api/bots/:id 相同
  const stop = await crane.hermesBots.action(bot.id, { action: "stop" }).then(() => 200, (e) => e.status);
  const stillRunning = crane.hermesBots.isRunning(bot.id);
  const keyLeft = readSecrets(join(home, "secrets", "hermes-bots.json"))[bot.id];
  // 收尾：让挂着的流结束
  if (stillRunning) { (crane.hermesBots as any).runs.get(bot.id)?.controller.abort(); await running; }
  const problems = [
    stop !== 200 && `删除后无法停止正在运行的 Hermes 回合（stop → ${stop}）`,
    stillRunning && "Bot 已删除，回合仍在运行",
    !hm.hits.some((h) => h.includes("/v1/runs/run-1/stop")) && "远端 run 没有收到停止请求",
    keyLeft !== undefined && "已删除 Bot 的 Hermes API Key 仍留在 secrets/hermes-bots.json",
    crane.hermesBots.isConfigured(bot.id) && "连接配置仍留在 hermes-bots.json",
  ].filter(Boolean);
  assert.deepEqual(problems, []);
});

test("BX-H07 hermes-bots.json 截断：Crane 照常启动，坏文件另存为 .corrupt-*，并给出提示", () => {
  const { home, rolesDir } = tempHome([]);
  writeFileSync(join(home, "hermes-bots.json"), '{"version":1,"connections":{"b1":{"baseUrl":"http://127');
  let problem: string | undefined;
  assert.doesNotThrow(() => { const c = new Crane({ home, rolesDir, userHome: userHome() } as any); problem = c.hermesBots.loadProblem; void c.close(); });
  assert.match(String(problem), /Hermes 连接配置损坏/);
  assert.ok(readdirSync(home).some((f) => f.startsWith("hermes-bots.json.corrupt-")), "坏文件应另存保留");
  const again = new Crane({ home, rolesDir, userHome: userHome() } as any);
  try { assert.equal(again.hermesBots.isConfigured("b1"), false); } finally { void again.close(); }
});

test("BX-H07b hermes-bots.json 为 {}（缺 connections）：isConfigured 返回 false，不抛错", () => {
  const { home, rolesDir } = tempHome([]);
  writeFileSync(join(home, "hermes-bots.json"), "{}");
  const crane = new Crane({ home, rolesDir, userHome: userHome() } as any);
  try { assert.doesNotThrow(() => crane.hermesBots.isConfigured("any")); assert.equal(crane.hermesBots.isConfigured("any"), false); }
  finally { void crane.close(); }
  assert.ok(existsSync(home));
});
