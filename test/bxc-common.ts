// BX-C 复现测试共用：本机 mock 上游（不连任何真实 API），只用假 Key。
import type { TestContext } from "node:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export type H = (req: IncomingMessage, res: ServerResponse, n: number) => void;
export const okJson = (text: string): H => (_q, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { content: text }, finish_reason: "stop" }] })); };
export const failJson = (code: number, message: string): H => (_q, res) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message } })); };

export async function mock(t: TestContext, h: H) {
  let hits = 0;
  const s = createServer((req, res) => { const n = ++hits; let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => { (req as any).body = body; h(req, res, n); }); });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  t.after(() => { s.closeAllConnections?.(); s.close(); });
  return { url: `http://127.0.0.1:${(s.address() as any).port}/v1`, hits: () => hits };
}

// 假 Key：带明显前缀，不匹配 [0-9a-f]{32}\.[A-Za-z0-9]{16}
export const FAKE_A = "sk-bxc-fake-key-aaaa-1111-zzzz";
export const FAKE_B = "sk-bxc-fake-key-bbbb-2222-zzzz";
export const msg = { system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [] };
