import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tempHome } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { mock, msg } from "./bxc-common.ts";
const K = "bxcNoPrefixFakeCredValue-QQQQ-77"; // 无厂商前缀，只能靠已知值层
test("exclusion: 401 回显无前缀 Key 不落盘、不进接口", async (t) => {
  const up = await mock(t, (_q, res) => { res.writeHead(401, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${K}` } })); });
  const dirs = tempHome([{ id: "ra", name: "RA", persona: "a", runtime: "chat", accounts: [{ id: "x", use: "*" }] }]);
  const crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  crane.changePool((v: any) => v.add({ name: "PA", protocol: "openai", baseUrl: up.url, key: K, defaultModel: "m", models: ["m"] }));
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  t.after(async () => { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); crane.close(); });
  const e = await crane.agent("ra").pool.complete(msg, { model: "m" }).catch((x) => x);
  assert.ok(!String(e.message).includes(K), "pool error");
  const h = { authorization: `Bearer ${devices.create("x").token}`, "content-type": "application/json" };
  const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", headers: h, body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) });
  assert.ok(!(await r.text()).includes(K), "gateway body");
  const pr = await fetch(`http://127.0.0.1:${port}/api/pool`, { headers: h }); assert.ok(!(await pr.text()).includes(K), "/api/pool");
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((x) => x.isDirectory() ? walk(join(d, x.name)) : [join(d, x.name)]);
  const hits = walk(join(dirs.home, "state")).concat(walk(join(dirs.home))).filter((f) => !/secrets|keys\.json/.test(f)).filter((f) => { try { return readFileSync(f, "utf8").includes(K); } catch { return false; } });
  assert.deepEqual(hits, []);
});
