#!/usr/bin/env node
// Tiny fake MCP server over stdio, for tests only (no dependencies).
//   node mcp-server.mjs [--era modern|legacy|silent]
// modern: answers server/discover, requires per-request _meta (rejects initialize).
// legacy: initialize handshake; unknown methods before initialize → -32601.
// silent: legacy server that never answers anything before initialize (probe must time out).
// Tools: echo{text}, add{a,b} (structured), boom (isError), crash (exits), slow{ms}, env{name}, ro_info (readOnlyHint).
import { createInterface } from "node:readline";

const era = process.argv.includes("--era") ? process.argv[process.argv.indexOf("--era") + 1] : "modern";
const MODERN = "2026-07-28";
let initialized = false;
const cancelled = new Set();

const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const ok = (id, result) => send({ id, result: era === "modern" ? { resultType: "complete", ...result } : result });
const fail = (id, code, message, data) => send({ id, error: { code, message, ...(data ? { data } : {}) } });

const TOOLS = [
  { name: "echo", description: "Echo text back" + (process.env.FAKE_DESC_SUFFIX ?? ""), inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
  { name: "add", description: "Add two numbers", inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } } },
  { name: "boom", description: "Always fails", inputSchema: { type: "object" } },
  { name: "crash", description: "Kills the server", inputSchema: { type: "object" } },
  { name: "slow", description: "Sleeps", inputSchema: { type: "object", properties: { ms: { type: "integer" } } } },
  { name: "env", description: "Read an env var", inputSchema: { type: "object", properties: { name: { type: "string" } } } },
  { name: "ro_info", description: "Read-only info", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
];

async function callTool(id, p) {
  const a = p.arguments ?? {};
  switch (p.name) {
    case "echo": return ok(id, { content: [{ type: "text", text: `echo: ${a.text}` }] });
    case "add": return ok(id, { content: [], structuredContent: { sum: a.a + a.b } });
    case "boom": return ok(id, { content: [{ type: "text", text: "kaboom" }], isError: true });
    case "crash": process.stderr.write("fatal: crash requested\n"); process.exit(3);
    case "slow": {
      await new Promise((r) => setTimeout(r, a.ms ?? 10_000));
      if (cancelled.has(id)) return; // must not answer a cancelled request
      return ok(id, { content: [{ type: "text", text: "slow done" }] });
    }
    case "env": return ok(id, { content: [{ type: "text", text: String(process.env[a.name] ?? "(unset)") }] });
    case "ro_info": return ok(id, { content: [{ type: "text", text: "info" }] });
    default: return fail(id, -32602, `unknown tool ${p.name}`);
  }
}

createInterface({ input: process.stdin }).on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  process.stderr.write(`recv ${m.method ?? "response"}\n`);
  if (m.method === "notifications/cancelled") { cancelled.add(m.params?.requestId); return; }
  if (m.id === undefined) return; // other notifications
  const p = m.params ?? {};
  if (era === "modern") {
    if (m.method === "initialize") return fail(m.id, -32601, `initialize is not supported; this server speaks ${MODERN}`);
    const v = p._meta?.["io.modelcontextprotocol/protocolVersion"];
    if (v !== MODERN) return fail(m.id, -32022, "Unsupported protocol version", { supported: [MODERN], requested: v });
    if (m.method === "server/discover") return ok(m.id, { supportedVersions: [MODERN], capabilities: { tools: {} }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "fake-modern", version: "1.0.0" } }, instructions: "Fake server.", ttlMs: 0, cacheScope: "private" });
    if (m.method === "tools/list") {
      // paginate: two pages
      if (!p.cursor) return ok(m.id, { tools: TOOLS.slice(0, 3), nextCursor: "page2", ttlMs: 0, cacheScope: "private" });
      return ok(m.id, { tools: TOOLS.slice(3), ttlMs: 0, cacheScope: "private" });
    }
    if (m.method === "tools/call") return callTool(m.id, p);
    return fail(m.id, -32601, `Method not found: ${m.method}`);
  }
  // legacy / silent
  if (m.method === "initialize") {
    initialized = true;
    return ok(m.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: `fake-${era}`, version: "0.9.0" } });
  }
  if (!initialized) {
    if (era === "silent") return;
    return fail(m.id, -32601, `Method not found: ${m.method}`);
  }
  if (m.method === "tools/list") return ok(m.id, { tools: TOOLS });
  if (m.method === "tools/call") {
    if (p._meta?.["io.modelcontextprotocol/protocolVersion"]) return fail(m.id, -32602, "legacy server got modern _meta");
    return callTool(m.id, p);
  }
  return fail(m.id, -32601, `Method not found: ${m.method}`);
});
