// BX-C05：2xx 的 SSE 里全是解析不了的帧、最后一个 [DONE]：被当成「成功、空回复」——记 ok、清掉健康状态、调用方收到空文本。
import { test } from "node:test";
import assert from "node:assert/strict";
import { AccountPool } from "../src/accounts.ts";
import { HealthStore } from "../src/pool-health.ts";
import { mock, FAKE_A, msg } from "./bxc-common.ts";

test("BX-C05 畸形 SSE 帧 + [DONE] 不应被当作成功的空回复", async (t) => {
  const up = await mock(t, (_q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: {\"choices\":[{\"delta\":{\"content\":\"hel\n\n"); // 截断/畸形 JSON
    res.write("data: <html>502 Bad Gateway</html>\n\n");
    res.end("data: [DONE]\n\n");
  });
  const records: any[] = [];
  const pool = new AccountPool([{ id: "s1", provider: "openai", baseUrl: up.url, model: "m", apiKey: FAKE_A }] as any,
    { health: new HealthStore(), onAttempt: (r) => records.push(r) });
  const r = await pool.complete(msg, { model: "m" }).then((x) => ({ ok: true, text: x.text }), (e) => ({ ok: false, text: e.message }));
  assert.equal(r.ok, false, `畸形流被当成成功：text=${JSON.stringify(r.text)}，用量记录 status=${records.map((x) => x.status).join(",")}`);
});
