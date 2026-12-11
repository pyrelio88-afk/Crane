// 端到端测试用的本地假模型（OpenAI 兼容 /chat/completions，流式与非流式都支持）。不出网、不消耗任何额度。
// 行为由最后一条用户消息里的标记决定：
//   E2E-AUTH-FAIL   → HTTP 401（错误提示应给出「打开算力舱」）
//   E2E-SLOW:<n>    → 流式慢慢吐 n 段（每段 60ms），用来验证「向上阅读时新内容不顶走视图」
//   E2E-TOOL-ASK    → 先发一次 bash 工具调用（命令带 $HOME 展开，Core 一定要审批），拿到工具结果后再回一段话
//   其他            → 一段两三行的普通回复
import { createServer } from "node:http";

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function startFakeModel() {
  const stats = { requests: 0 };
  const sockets = new Set();
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    stats.requests++;
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ object: "list", data: [{ id: "e2e-model", object: "model" }] }));
    }
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch { /* 空体 */ }
    const text = lastUserText(body);
    if (text.includes("E2E-AUTH-FAIL")) {
      res.writeHead(401, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "Incorrect API key provided (synthetic e2e key).", type: "invalid_request_error", code: "invalid_api_key" } }));
    }
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    const last = msgs.at(-1);
    // Mid-turn steer appends a user message after tool results. Skip trailing user msgs so we still
    // see role=tool and reply 「工具已执行」 (approval UITest); do not re-fire E2E-TOOL-ASK for the steer.
    let lastNonUser = last;
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i]?.role !== "user") { lastNonUser = msgs[i]; break; }
    }
    if (text.includes("E2E-TOOL-ASK") && last?.role === "user" && lastNonUser?.role !== "tool") {
      const call = { id: "call_e2e_ask", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "echo e2e-approval $HOME" }) } };
      if (!body.stream) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ model: body.model, choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [call] } }], usage: { prompt_tokens: 3, completion_tokens: 3 } }));
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`data: ${JSON.stringify({ model: body.model, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, ...call }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
      return res.end("data: [DONE]\n\n");
    }
    const slow = /E2E-SLOW:(\d+)/.exec(text);
    const n = msgs.filter((m) => m?.role === "user").length;
    const pieces = slow
      ? Array.from({ length: Number(slow[1]) }, (_, k) => `流式第 ${k + 1} 段。\n\n`)
      : lastNonUser?.role === "tool"
        ? ["工具已执行，", "这是本地假模型的收尾回复。"]
        : [`第 ${n} 轮回复：收到「${text.slice(0, 40)}」。`, "\n\n这是本地假模型，", "不会调用任何外部服务。"];
    if (!body.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ model: body.model, choices: [{ finish_reason: "stop", message: { role: "assistant", content: pieces.join("") } }], usage: { prompt_tokens: 3, completion_tokens: 3 } }));
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    for (const p of pieces) {
      send({ model: body.model, choices: [{ index: 0, delta: { content: p } }] });
      if (slow) await sleep(60);
    }
    send({ model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    send({ model: body.model, choices: [], usage: { prompt_tokens: 3, completion_tokens: pieces.length } });
    res.end("data: [DONE]\n\n");
  });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1`,
    stats,
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}
