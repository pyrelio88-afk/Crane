// QA1 NT-bench-2（out/repro/bench-report/FINDINGS.md）：上游用另一个模型回答（响应体 model ≠ 请求的模型）时，
// 网关账本行要像号池路径一样记 servedModel。本机合成上游，不调用真实上游。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

for (const stream of [false, true]) {
  test(`NT-bench-2: gateway ledger records servedModel when the upstream answers with another model (stream=${stream})`, async () => {
    const up = createServer((req, res) => {
      let raw = ""; req.on("data", (c) => raw += c);
      req.on("end", () => {
        const body = JSON.parse(raw || "{}");
        if (body.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ model: "glm-5.3-flash", choices: [{ index: 0, delta: { content: "hi" } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ model: "glm-5.3-flash", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1 } })}\n\n`);
          res.end("data: [DONE]\n\n");
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ model: "glm-5.3-flash", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "hi" } }], usage: { prompt_tokens: 3, completion_tokens: 1 } }));
        }
      });
    });
    await new Promise<void>((r) => up.listen(0, "127.0.0.1", () => r()));
    const home = tmp("qa1-sm-gw-");
    const crane = new Crane({ home, userHome: tmp("qa1-sm-gwu-") });
    crane.changePool((v: any) => v.add({ name: "P0", protocol: "openai", baseUrl: `http://127.0.0.1:${(up.address() as any).port}/v1`, key: "sk-qa1-sm-key-aaaaaaaaaaaa", defaultModel: "glm-4.6", models: ["glm-4.6"] }));
    const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
    try {
      const { token } = devices.create("qa"); const h2 = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const st: any = await (await fetch(`http://127.0.0.1:${port}/api/gateway/config`, { method: "PATCH", headers: h2, body: JSON.stringify({ enabled: true, port: 0 }) })).json();
      const { token: gw } = await (await fetch(`http://127.0.0.1:${port}/api/gateway/rotate-token`, { method: "POST", headers: h2 })).json() as any;
      const r = await fetch(`${st.baseUrl}/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${gw}`, "content-type": "application/json" }, body: JSON.stringify({ model: "glm-4.6", stream, messages: [{ role: "user", content: "hi" }] }) });
      assert.equal(r.status, 200);
      await r.text();
      const rows = readdirSync(join(home, "usage")).flatMap((f) => readFileSync(join(home, "usage", f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
      const g = rows.filter((l) => l.role === "gateway");
      assert.equal(g.length, 1, JSON.stringify(rows));
      assert.equal(g[0].status, "ok");
      assert.equal(g[0].servedModel, "glm-5.3-flash");
    } finally { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); up.closeAllConnections(); up.close(); await crane.close().catch(() => {}); }
  });
}
