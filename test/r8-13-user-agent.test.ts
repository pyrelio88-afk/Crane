// R8-13（D-33，ADR-0008）：Crane 自己发出的请求只用一个 User-Agent 常量 `Crane/<package.json 版本>`。
// 只声明真实身份、不模仿浏览器或第三方客户端；不改写调用方传入的其他请求头（硬规则 3，PENDING P-07）。
// 各调用点用假 fetch / 127.0.0.1 上的本地服务器截获请求头，不触网。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CRANE_USER_AGENT, CRANE_VERSION } from "../src/version.ts";
import { ForgeClient, type ForgeRemoteInfo } from "../src/forge.ts";
import { PluginInstaller } from "../src/plugins/installer.ts";
import { PluginRegistry } from "../src/plugins/registry.ts";
import { PRESETS } from "../src/providers/presets.ts";
import { safeFetch } from "../src/security/net.ts";
import { zotero_search } from "../src/tools/zotero.ts";
import { research_lookup } from "../src/tools/roles.ts";
import { McpClient } from "../src/mcp.ts";
import { CRANE_CLIENT } from "../src/runtimes/external.ts";
import { Memory } from "../src/memory.ts";
import type { ToolContext } from "../src/types.ts";

const ROOT = join(import.meta.dirname, "..");
const PKG_VERSION: string = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;

type Seen = { url: string; headers: Record<string, string> };

/** A fetch stand-in that records each request's headers (lower-cased) and answers with `reply`. */
function recordingFetch(reply: (url: string, init?: RequestInit) => Response) {
  const seen: Seen[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    seen.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
    return reply(url, init);
  }) as typeof fetch;
  return { fn, seen };
}

async function loopbackServer(handler: (headers: IncomingHttpHeaders, url: string) => { status: number; body: string; type?: string }) {
  const seen: { url: string; headers: IncomingHttpHeaders }[] = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url ?? "", headers: req.headers });
    const r = handler(req.headers, req.url ?? "");
    res.writeHead(r.status, { "content-type": r.type ?? "application/json" });
    res.end(r.body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { port, seen, close: () => new Promise<void>((r) => server.close(() => r())) };
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? sourceFiles(p) : e.name.endsWith(".ts") ? [p] : [];
  });
}

test("CRANE_USER_AGENT = \"Crane/\" + package.json version；CRANE_VERSION = package.json version", () => {
  assert.equal(CRANE_VERSION, PKG_VERSION);
  assert.equal(CRANE_USER_AGENT, `Crane/${PKG_VERSION}`);
  assert.match(CRANE_USER_AGENT, /^Crane\/\d+\.\d+\.\d+(?:[-+][\w.]+)?$/, "truthful product token only — no browser / third-party client tokens");
});

test("D-33：src/ 里除 src/version.ts 外没有 Crane/<版本> 字面量，也没有写死的 version: \"x.y.z\" 客户端信息", () => {
  const offenders: string[] = [];
  for (const f of sourceFiles(join(ROOT, "src"))) {
    const rel = f.slice(ROOT.length + 1).replaceAll("\\", "/");
    if (rel === "src/version.ts") continue;
    readFileSync(f, "utf8").split("\n").forEach((line, i) => {
      if (/["'`]Crane\/\d/.test(line)) offenders.push(`${rel}:${i + 1} UA literal`);
      if (/user-agent"?\s*:\s*["'`]Crane\//i.test(line)) offenders.push(`${rel}:${i + 1} UA header literal`);
      if (/version:\s*["']\d+\.\d+\.\d+["']/.test(line) && /name:\s*["']crane["']/.test(line)) offenders.push(`${rel}:${i + 1} client version literal`);
    });
  }
  assert.deepEqual(offenders, []);
});

test("调用点 forge.ts（3 处）：GitHub PR 列表 / 创建 PR / Issue 列表 带 CRANE_USER_AGENT，其余请求头不变", async () => {
  const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });
  const { fn, seen } = recordingFetch((_url, init) => init?.method === "POST"
    ? json({ number: 1, html_url: "https://x.test/pr/1", title: "t", state: "open", head: { ref: "h" }, base: { ref: "b" } })
    : json([]));
  const forge = new ForgeClient({ fetch: fn });
  const remote: ForgeRemoteInfo = { platform: "github", host: "github.com", owner: "o", repo: "r", remoteUrl: "https://github.com/o/r", apiBaseUrl: "https://api.github.test" };
  await forge.listPullRequests(remote, { token: "tk" });
  await forge.createPullRequest(remote, { title: "t", head: "h", base: "b", token: "tk" });
  await forge.listGitHubIssues(remote, "tk");
  assert.equal(seen.length, 3);
  for (const s of seen) {
    assert.equal(s.headers["user-agent"], CRANE_USER_AGENT, s.url);
    assert.equal(s.headers.accept, "application/vnd.github+json");
    assert.equal(s.headers.authorization, "Bearer tk");
  }
  assert.equal(seen[1].headers["content-type"], "application/json");
});

test("调用点 plugins/installer.ts（2 处）：npm 元数据与归档下载带 CRANE_USER_AGENT", async () => {
  const home = mkdtempSync(join(tmpdir(), "r8-13-plug-"));
  const { fn, seen } = recordingFetch(() => new Response("nope", { status: 404 }));
  const installer = new PluginInstaller(new PluginRegistry(home, { fetch: fn }), { fetch: fn, npmRegistryUrl: "https://registry.test" });
  await assert.rejects(() => installer.install("ua-npm-plug", { sourceOverride: { type: "npm", packageName: "ua-npm-plug", registryUrl: "https://registry.test" } }));
  await assert.rejects(() => installer.install("ua-gh-plug", {
    sourceOverride: { type: "github", repo: "example/pack", commit: "0123456789abcdef0123456789abcdef01234567", sha256: "0".repeat(64), archiveUrl: "https://cdn.test/pack.tar.gz" },
  }));
  const meta = seen.find((s) => s.url === "https://registry.test/ua-npm-plug");
  const archive = seen.find((s) => s.url === "https://cdn.test/pack.tar.gz");
  assert.ok(meta && archive, JSON.stringify(seen.map((s) => s.url)));
  assert.deepEqual(meta.headers, { accept: "application/json", "user-agent": CRANE_USER_AGENT });
  assert.deepEqual(archive.headers, { "user-agent": CRANE_USER_AGENT });
});

test("调用点 plugins/registry.ts（1 处）：ACP 注册表拉取带 CRANE_USER_AGENT", async () => {
  const home = mkdtempSync(join(tmpdir(), "r8-13-acp-"));
  const { fn, seen } = recordingFetch(() => new Response(JSON.stringify({ version: "1", agents: [] }), { status: 200, headers: { "content-type": "application/json" } }));
  const reg = new PluginRegistry(home, { acpRegistryUrl: "https://cdn.test/registry.json", fetch: fn });
  await reg.fetchAcpRegistry({ refresh: true });
  const hit = seen.find((s) => s.url === "https://cdn.test/registry.json");
  assert.ok(hit);
  assert.deepEqual(hit.headers, { accept: "application/json", "user-agent": CRANE_USER_AGENT });
});

test("调用点 providers/presets.ts（4 处）：Kimi Code 预设的 User-Agent 就是 CRANE_USER_AGENT", () => {
  const ids = ["kimi-code-cn", "kimi-code-intl", "kimi-code-anthropic-cn", "kimi-code-anthropic-intl"];
  for (const id of ids) assert.deepEqual(PRESETS[id].headers, { "User-Agent": CRANE_USER_AGENT }, id);
  const withUa = Object.values(PRESETS).filter((p) => p.headers && Object.keys(p.headers).some((k) => k.toLowerCase() === "user-agent")).map((p) => p.id).sort();
  assert.deepEqual(withUa, [...ids].sort(), "no other preset sets a User-Agent");
});

test("调用点 security/net.ts（1 处）：safeFetch 默认带 CRANE_USER_AGENT，调用方传入的请求头原样保留且优先", async () => {
  const srv = await loopbackServer(() => ({ status: 200, body: "ok", type: "text/plain" }));
  try {
    const policy = { allowPrivate: [`127.0.0.1:${srv.port}`] };
    assert.equal((await safeFetch(`http://127.0.0.1:${srv.port}/a`, { policy })).text, "ok");
    assert.equal((await safeFetch(`http://127.0.0.1:${srv.port}/b`, { policy, headers: { "user-agent": "caller-ua", "x-extra": "1" } })).text, "ok");
    assert.equal(srv.seen[0].headers["user-agent"], CRANE_USER_AGENT);
    assert.equal(srv.seen[0].headers.accept, "*/*");
    assert.equal(srv.seen[0].headers["accept-encoding"], "gzip, deflate, br");
    assert.equal(srv.seen[1].headers["user-agent"], "caller-ua", "the caller's own header is not rewritten");
    assert.equal(srv.seen[1].headers["x-extra"], "1");
  } finally { await srv.close(); }
});

test("调用点 tools/zotero.ts（1 处）：Zotero 本地连接器请求带 CRANE_USER_AGENT", async () => {
  const srv = await loopbackServer(() => ({ status: 200, body: "[]" }));
  try {
    const home = mkdtempSync(join(tmpdir(), "r8-13-zot-"));
    const workspace = mkdtempSync(join(tmpdir(), "r8-13-zotws-"));
    const ctx = { workspace, roleId: "w", memory: new Memory(home, "w") } as ToolContext;
    await zotero_search.run({ query: "x", limit: 1, endpointUrl: `http://127.0.0.1:${srv.port}` }, ctx);
    assert.equal(srv.seen.length, 1);
    assert.equal(srv.seen[0].headers["user-agent"], CRANE_USER_AGENT);
    assert.equal(srv.seen[0].headers.accept, "application/json");
  } finally { await srv.close(); }
});

test("调用点 tools/roles.ts（1 处）：research_lookup 的 CrossRef 请求带 `CRANE_USER_AGENT (research check)`", async (t) => {
  const { fn, seen } = recordingFetch((url) => url.includes("crossref")
    ? new Response(JSON.stringify({ message: { title: ["A Paper"] } }), { status: 200, headers: { "content-type": "application/json" } })
    : new Response("{}", { status: 404 }));
  const original = globalThis.fetch;
  globalThis.fetch = fn;
  t.after(() => { globalThis.fetch = original; });
  await research_lookup.run({ doi: `10.9999/r8-13-${Date.now()}`, title: "A Paper" }, {} as ToolContext);
  const crossref = seen.find((s) => s.url.startsWith("https://api.crossref.org/works/"));
  assert.ok(crossref);
  assert.deepEqual(crossref.headers, { "user-agent": `${CRANE_USER_AGENT} (research check)` });
});

test("同一版本来源：MCP clientInfo 与外部运行时 CRANE_CLIENT 的 version = package.json version（不是 UA，只是去重）", async () => {
  assert.equal(CRANE_CLIENT.version, PKG_VERSION);
  const bodies: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : null;
    bodies.push(body);
    res.writeHead(200, { "content-type": "application/json" });
    if (body?.method === "server/discover") return res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } }));
    return res.end(JSON.stringify({ jsonrpc: "2.0", id: body?.id, result: { resultType: "complete", ttlMs: 0, cacheScope: "private", tools: [] } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
  const c = new McpClient("ua", { url }, { env: { PATH: process.env.PATH ?? "" }, cwd: process.cwd() });
  try {
    await c.start();
    const discover = bodies.find((b) => b?.method === "server/discover");
    assert.deepEqual(discover.params._meta["io.modelcontextprotocol/clientInfo"], { name: "crane", version: PKG_VERSION });
  } finally {
    await c.close();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
