import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { Crane } from "../src/engine.ts";
import { McpClient, McpManager, mcpToolName, headerValue, mcpHeaderParams, renderToolResult } from "../src/mcp.ts";
import { normalizeRole } from "../src/role.ts";
import { fakeModel, tempHome } from "./helpers.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/mcp-server.mjs", import.meta.url));
process.env.MCP_KEY = "sk-mcp";
process.env.MCP_TEST_SECRET = "value-from-parent";
process.env.UNRELATED_API_KEY = "must-not-leak";
const env = { PATH: process.env.PATH ?? "" };
const client = (era: string, over: any = {}) => new McpClient("fake", { command: process.execPath, args: [FIXTURE, "--era", era], ...over }, { env: { ...env, ...(over.envForTest ?? {}) }, cwd: process.cwd() });

test("stdio, modern era: server/discover, paginated tools/list, tools/call with _meta", async () => {
  const c = client("modern");
  await c.start();
  assert.equal(c.era, "modern");
  assert.equal(c.protocolVersion, "2026-07-28");
  assert.equal(c.serverInfo?.name, "fake-modern");
  assert.equal(c.instructions, "Fake server.");
  assert.deepEqual(c.tools.map((t) => t.name), ["echo", "add", "boom", "crash", "slow", "env", "ro_info"], "both pages listed");
  assert.deepEqual(await c.callTool("echo", { text: "你好" }), { text: "echo: 你好", isError: false });
  assert.deepEqual(JSON.parse((await c.callTool("add", { a: 2, b: 3 })).text), { sum: 5 });
  assert.deepEqual(await c.callTool("boom", {}), { text: "kaboom", isError: true });
  await c.close();
  assert.equal(c.state, "closed");
});

test("stdio, legacy era: probe fails → initialize handshake; silent legacy server: probe times out → initialize", async () => {
  const c = client("legacy");
  await c.start();
  assert.equal(c.era, "legacy");
  assert.equal(c.protocolVersion, "2025-06-18");
  assert.equal((await c.callTool("echo", { text: "x" })).text, "echo: x", "no modern _meta sent to a legacy server");
  await c.close();
  const s = client("silent", { startupTimeoutMs: 800 });
  const t0 = Date.now();
  await s.start();
  assert.equal(s.era, "legacy");
  assert.ok(Date.now() - t0 >= 700, "waited for the probe to time out");
  await s.close();
  const forced = client("silent", { protocol: "legacy" });
  await forced.start();
  assert.equal(forced.era, "legacy", "protocol: legacy skips the probe");
  await forced.close();
});

test("stdio: per-call timeout cancels the request and the server stays usable", async () => {
  const c = client("modern", { timeoutMs: 300 });
  await c.start();
  await assert.rejects(c.callTool("slow", { ms: 2000 }), /timed out after 0s|timed out/);
  assert.equal(c.state, "ready");
  assert.equal((await c.callTool("echo", { text: "still here" })).text, "echo: still here");
  const ac = new AbortController();
  const p = c.callTool("slow", { ms: 2000 }, ac.signal);
  setTimeout(() => ac.abort(), 50);
  await assert.rejects(p, (e: any) => e.name === "AbortError");
  await c.close();
});

test("stdio: a crash fails the in-flight call (result unknown), is reported, and the next call restarts the server", async () => {
  const c = client("modern");
  await c.start();
  await assert.rejects(c.callTool("crash", {}), /crashed during the call[\s\S]*result is unknown/);
  assert.equal(c.state, "crashed");
  assert.match(c.error!, /code 3[\s\S]*crash requested/, "stderr tail is kept for the user");
  assert.equal((await c.callTool("echo", { text: "back" })).text, "echo: back");
  assert.equal(c.state, "ready");
  const bad = new McpClient("nope", { command: "/definitely/not/here" }, { env, cwd: process.cwd() });
  await assert.rejects(bad.start(), /could not start|ENOENT|exited/);
  assert.equal(bad.state, "error");
  await c.close();
});

test("server env: scrubbed parent env + only what the server config names (with ${VAR} references)", async () => {
  const m = new McpManager({ fake: { command: process.execPath, args: [FIXTURE], env: { FROM_CONFIG: "${MCP_TEST_SECRET}" } } }, { id: "r", workspace: process.cwd() });
  await m.ensureStarted();
  const c = m.clients.get("fake")!;
  assert.equal((await c.callTool("env", { name: "FROM_CONFIG" })).text, "value-from-parent");
  assert.equal((await c.callTool("env", { name: "UNRELATED_API_KEY" })).text, "(unset)");
  assert.equal((await c.callTool("env", { name: "CRANE_ROLE" })).text, "r");
  await m.closeAll();
});

test("names, header encoding, x-mcp-header validation and result rendering", () => {
  assert.equal(mcpToolName("git hub", "list.issues"), "mcp__git_hub__list_issues");
  assert.ok(mcpToolName("s", "x".repeat(100)).length <= 64);
  assert.equal(headerValue("us-west1"), "us-west1");
  assert.equal(headerValue("Hello, 世界"), "=?base64?SGVsbG8sIOS4lueVjA==?=");
  assert.equal(headerValue(" padded "), "=?base64?IHBhZGRlZCA=?=");
  assert.deepEqual(mcpHeaderParams({ type: "object", properties: { region: { type: "string", "x-mcp-header": "Region" }, q: { type: "string" } } }).params, [{ path: ["region"], name: "Region" }]);
  assert.match(mcpHeaderParams({ type: "object", properties: { xs: { type: "array", items: { type: "string", "x-mcp-header": "X" } } } }).error!, /not reachable/);
  assert.match(mcpHeaderParams({ type: "object", properties: { n: { type: "number", "x-mcp-header": "N" } } }).error!, /string, integer or boolean/);
  assert.deepEqual(renderToolResult({ content: [{ type: "image", mimeType: "image/png", data: "AAAA" }, { type: "resource_link", name: "f", uri: "file:///x" }] }).text, "[image: image/png, 4 base64 chars — not shown]\n[resource link: f file:///x]");
});

test("MCP tools in a role: namespaced, default ask, rules can allow by glob, plan mode only allows trusted read-only tools", async () => {
  const model = await fakeModel([
    { tools: [{ name: "mcp__fake__echo", args: { text: "one" } }] },
    { text: "first done" },
    { tools: [{ name: "mcp__fake__echo", args: { text: "two" } }] },
    { text: "second done" },
    { tools: [{ name: "mcp__fake__ro_info", args: {} }, { name: "mcp__fake__echo", args: { text: "three" } }] },
    { text: "plan done" },
  ]);
  const { home, rolesDir } = tempHome([{
    id: "r", name: "R", persona: "p", runtime: "agent", tools: ["read_file"],
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "MCP_KEY" }],
    permissions: { read: "allow", exec: "allow" },
    mcpServers: { fake: { command: process.execPath, args: [FIXTURE], trusted: true } },
  }]);
  const crane = new Crane({ home, rolesDir });
  const asked: string[] = [];
  const approve = async (c: any, risk: string) => { asked.push(`${c.name}:${risk}`); return true; };
  await crane.send("r", "s", "echo please", { approve });
  const names = model.requests[0].body.tools.map((t: any) => t.function.name);
  assert.ok(names.includes("mcp__fake__echo") && names.includes("mcp__fake__ro_info"));
  assert.match(model.requests[0].body.tools.find((t: any) => t.function.name === "mcp__fake__echo").function.description, /^\[MCP fake\] Echo text back/);
  assert.deepEqual(asked, ["mcp__fake__echo:exec"], "MCP tools ask by default even though exec is allow for built-ins");
  const res = () => crane.session("r", "s").all().filter((e: any) => e.type === "tool_result") as any[];
  assert.equal(res()[0].output, "echo: one");
  assert.deepEqual(crane.agent("r").info().mcp[0].state, "ready");

  crane.agent("r").role.rules = [{ action: "mcp__fake__*", effect: "allow" }];
  await crane.send("r", "s", "again", { approve });
  assert.equal(asked.length, 1, "glob rule on the action allowed it");

  crane.agent("r").role.rules = [];
  crane.setMode("r", "s", "plan");
  await crane.send("r", "s", "plan it", { approve });
  const last = res().slice(-2);
  assert.equal(last[0].output, "info", "trusted readOnlyHint tool is read-class: allowed in plan mode");
  assert.match(last[1].output, /plan mode: mcp__fake__echo is not allowed/);
  await crane.close();
  await model.close();
});

test("a server that fails to start does not break the turn; the failure is visible", async () => {
  const model = await fakeModel([{ text: "fine without it" }]);
  const { home, rolesDir } = tempHome([{
    id: "r", name: "R", persona: "p", runtime: "agent",
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "MCP_KEY" }],
    mcpServers: { broken: { command: "/no/such/mcp-binary" } },
  }]);
  const crane = new Crane({ home, rolesDir });
  const seen: any[] = [];
  assert.equal(await crane.send("r", "s", "hi", { emit: (e) => seen.push(e) }), "fine without it");
  assert.ok(seen.some((e) => e.type === "status" && /MCP server broken unavailable/.test(e.text)));
  assert.equal(crane.agent("r").mcp.status()[0].state, "error");
  await crane.close();
  await model.close();
});

async function httpServer(handler: (req: any, body: any, res: any) => void) {
  const seen: any[] = [];
  const srv = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : null;
    seen.push({ method: req.method, headers: req.headers, body });
    handler(req, body, res);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(srv.address() as any).port}/mcp`, seen, close: () => new Promise((r) => srv.close(r)) };
}

test("Streamable HTTP, modern: headers mirror the body (Mcp-Method/Name/Param), SSE responses, invalid x-mcp-header tools excluded", async () => {
  const s = await httpServer((req, body, res) => {
    const result = (r: any) => ({ jsonrpc: "2.0", id: body.id, result: { resultType: "complete", ...r } });
    if (body.method === "server/discover") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify(result({ supportedVersions: ["2026-07-28"], capabilities: { tools: {} } }))); }
    if (body.method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(result({ ttlMs: 0, cacheScope: "private", tools: [
        { name: "query", inputSchema: { type: "object", properties: { region: { type: "string", "x-mcp-header": "Region" }, sql: { type: "string" } } } },
        { name: "bad", inputSchema: { type: "object", properties: { n: { type: "number", "x-mcp-header": "N" } } } },
      ] })));
    }
    if (body.method === "tools/call") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } })}\n\n`);
      res.end(`data: ${JSON.stringify(result({ content: [{ type: "text", text: `rows for ${body.params.arguments.region}` }] }))}\n\n`);
      return;
    }
    res.writeHead(404, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "nope" } }));
  });
  const c = new McpClient("db", { url: s.url, headers: { authorization: "Bearer ${MCP_TEST_SECRET}" } }, { env, cwd: process.cwd() });
  await c.start();
  assert.equal(c.era, "modern");
  assert.deepEqual(c.tools.map((t) => t.name), ["query"]);
  assert.match(c.warnings[0], /bad excluded/);
  assert.equal((await c.callTool("query", { region: "eu-west", sql: "select 1" })).text, "rows for eu-west");
  const call = s.seen.find((x) => x.body?.method === "tools/call")!;
  assert.equal(call.headers["mcp-protocol-version"], "2026-07-28");
  assert.equal(call.headers["mcp-method"], "tools/call");
  assert.equal(call.headers["mcp-name"], "query");
  assert.equal(call.headers["mcp-param-region"], "eu-west");
  assert.equal(call.headers.authorization, "Bearer value-from-parent");
  assert.equal(call.body.params._meta["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
  assert.ok(String(call.headers.accept).includes("text/event-stream"));
  await c.close(); await s.close();
});

test("Streamable HTTP, legacy: non-modern 400 → initialize; Mcp-Session-Id is echoed; session closed with DELETE", async () => {
  const s = await httpServer((req, body, res) => {
    if (req.method === "DELETE") { res.writeHead(200); return res.end(); }
    if (body.method === "server/discover") { res.writeHead(400, { "content-type": "text/plain" }); return res.end("Bad Request: no valid session ID"); }
    if (body.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-42" });
      return res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "legacy-http" } } }));
    }
    if (req.headers["mcp-session-id"] !== "sess-42") { res.writeHead(400); return res.end("missing session"); }
    if (body.method === "notifications/initialized") { res.writeHead(202); return res.end(); }
    res.writeHead(200, { "content-type": "application/json" });
    if (body.method === "tools/list") return res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "ping", inputSchema: { type: "object" } }] } }));
    return res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "pong" }] } }));
  });
  const c = new McpClient("old", { url: s.url }, { env, cwd: process.cwd() });
  await c.start();
  assert.equal(c.era, "legacy");
  assert.equal(c.protocolVersion, "2025-11-25");
  assert.equal((await c.callTool("ping", {})).text, "pong");
  const call = s.seen.find((x) => x.body?.method === "tools/call")!;
  assert.equal(call.headers["mcp-protocol-version"], "2025-11-25");
  assert.equal(call.headers["mcp-method"], undefined, "no modern headers on a legacy session");
  await c.close();
  assert.equal(s.seen.at(-1).method, "DELETE");
  await s.close();
});

test("mcpServers config is validated", () => {
  const base = { id: "r", name: "R", persona: "p", runtime: "agent", accounts: [{ id: "a", provider: "openai", model: "m" }] };
  const { home } = tempHome([]);
  assert.throws(() => normalizeRole({ ...base, mcpServers: { x: { command: "a", url: "http://b" } } }, home, home), /exactly one of command/);
  assert.throws(() => normalizeRole({ ...base, mcpServers: { "bad name": { command: "a" } } }, home, home), /bad server name/);
  assert.throws(() => normalizeRole({ ...base, mcpServers: { x: { url: "ftp://b" } } }, home, home), /http\(s\)/);
  assert.ok(normalizeRole({ ...base, mcpServers: { gh: { url: "https://example.com/mcp", permission: "deny" } } }, home, home));
});
