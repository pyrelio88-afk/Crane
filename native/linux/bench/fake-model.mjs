// 性能门槛用的本地假模型（OpenAI 兼容 /chat/completions）。不出网、不消耗额度，Key 是合成占位值。
// 与 e2e/fake-model.mjs 同协议，另加两个标记：
//   E2E-SLOW:<n>[@<ms>]  流式慢慢吐 n 段，每段间隔 ms（默认 50 ms = 每秒 20 次增量）
//   E2E-LONG:<chars>     一条约 chars 字的长回复，含多个代码块（长会话里混入的大消息）
// 其他消息 → 两三行的普通回复。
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

export function longText(chars) {
  const parts = [];
  let n = 0, k = 0;
  while (n < chars) {
    k++;
    const para = `第 ${k} 段：这是一段用于压测的长回复正文，包含中文、English words 和数字 ${k * 7}。`.repeat(3) + "\n\n";
    const code = "```rust\nfn bench_" + k + "(x: u64) -> u64 {\n    let mut acc = 0u64;\n    for i in 0..x { acc = acc.wrapping_add(i * " + k + "); }\n    acc\n}\n```\n\n";
    parts.push(para, code);
    n += para.length + code.length;
  }
  return parts.join("").slice(0, chars);
}

export async function startFakeModel({ port = 0 } = {}) {
  const stats = { requests: 0 };
  const sockets = new Set();
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    stats.requests++;
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ object: "list", data: [{ id: "bench-model", object: "model" }] }));
    }
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch { /* empty */ }
    const text = lastUserText(body);
    const slow = /E2E-SLOW:(\d+)(?:@(\d+))?/.exec(text);
    const long = /E2E-LONG:(\d+)/.exec(text);
    const n = (body.messages ?? []).filter((m) => m?.role === "user").length;
    const pieces = slow
      ? Array.from({ length: Number(slow[1]) }, (_, k) => `流式第 ${k + 1} 段。\n\n`)
      : long
        ? [longText(Number(long[1]))]
        : [`第 ${n} 轮回复：收到「${text.slice(0, 40)}」。`, "\n\n这是本地假模型，", "不会调用任何外部服务。"];
    const gap = slow ? Number(slow[2] ?? 50) : 0;
    if (!body.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ model: body.model, choices: [{ finish_reason: "stop", message: { role: "assistant", content: pieces.join("") } }], usage: { prompt_tokens: 3, completion_tokens: 3 } }));
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    for (const p of pieces) {
      send({ model: body.model, choices: [{ index: 0, delta: { content: p } }] });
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

// 单独运行：node fake-model.mjs <port>，一直跑到被结束。
if (import.meta.url === `file://${process.argv[1]}`) {
  const m = await startFakeModel({ port: Number(process.argv[2] ?? 0) });
  console.log(`FAKE_MODEL ${m.url}`);
}
