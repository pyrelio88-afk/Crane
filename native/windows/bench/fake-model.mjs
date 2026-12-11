// 性能门槛用的本地假模型（OpenAI 兼容 /chat/completions）。不出网，Key 只是合成占位值。
// 最后一条用户消息里带 BENCH-STREAM:<段数>:<间隔毫秒> 时按节奏流式吐出那么多段（门槛：600 段、50 ms = 每秒 20 次增量）；
// 其他消息回一段短文。与 e2e/fake-model.mjs 同一协议，单独放这里是为了不改 e2e 的行为。
import { createServer } from "node:http";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function lastUserText(body) {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m?.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) return m.content.map((p) => (typeof p?.text === "string" ? p.text : "")).join("\n");
  }
  return "";
}

/** 第 k 段：大多是一两句话，每 25 段换一个代码块，模拟真实回复里的 Markdown。 */
export function piece(k) {
  if (k % 25 === 24) return "\n\n```ts\nconst seg" + k + " = await core.request(\"GET\", \"/api/threads\");\nconsole.log(seg" + k + ".length);\n```\n\n";
  if (k % 10 === 9) return `第 ${k + 1} 段：流式输出，段落结束。\n\n`;
  return `第 ${k + 1} 段，这是流式增量（streaming delta ${k + 1}）。`;
}

export async function startFakeModel({ port = 0 } = {}) {
  const sockets = new Set();
  const stats = { requests: 0, streamed: 0 };
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    stats.requests++;
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ object: "list", data: [{ id: "bench-model", object: "model" }] }));
    }
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch { /* 空体 */ }
    const text = lastUserText(body);
    const m = /BENCH-STREAM:(\d+):(\d+)/.exec(text);
    // 最后一段是结束标记（网页版脚本靠它判断流完了；原生版看 done 事件）
    const pieces = m ? [...Array.from({ length: Number(m[1]) }, (_, k) => piece(k)), `\n\n流式结束（共 ${m[1]} 段）。`] : ["收到。", "这是性能门槛用的本地假模型。"];
    const gap = m ? Number(m[2]) : 0;
    if (!body.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ model: body.model, choices: [{ finish_reason: "stop", message: { role: "assistant", content: pieces.join("") } }], usage: { prompt_tokens: 3, completion_tokens: pieces.length } }));
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    for (const p of pieces) {
      send({ model: body.model, choices: [{ index: 0, delta: { content: p } }] });
      stats.streamed++;
      if (gap) await sleep(gap);
    }
    send({ model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    send({ model: body.model, choices: [], usage: { prompt_tokens: 3, completion_tokens: pieces.length } });
    res.end("data: [DONE]\n\n");
  });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    port: server.address().port,
    stats,
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}
