import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { egressAllowed, safeFetch, EgressDeniedError } from "../src/security/net.ts";
import { web_fetch } from "../src/tools/index.ts";
import { browser } from "../src/tools/browser.ts";
import { toolContext } from "../src/runtimes/index.ts";
import { normalizeRole } from "../src/role.ts";
import { McpManager } from "../src/mcp.ts";
import { tempHome } from "./helpers.ts";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "mcp-server.mjs");

test("egressAllowed: open by default; allowlist exact, wildcard subdomain and port; none blocks all", () => {
  assert.equal(egressAllowed(undefined, "evil.com"), true);
  assert.equal(egressAllowed({ mode: "open" }, "evil.com"), true);
  assert.equal(egressAllowed({ mode: "none", allow: ["*"] }, "api.github.com"), false);
  const p = { mode: "allowlist" as const, allow: ["api.github.com", "*.arxiv.org", "example.com:8443"] };
  assert.equal(egressAllowed(p, "api.github.com", "443"), true);
  assert.equal(egressAllowed(p, "API.GitHub.com.", "443"), true);
  assert.equal(egressAllowed(p, "github.com", "443"), false);
  assert.equal(egressAllowed(p, "export.arxiv.org", "443"), true);
  assert.equal(egressAllowed(p, "arxiv.org", "443"), false, "wildcard does not cover the apex");
  assert.equal(egressAllowed(p, "evilarxiv.org", "443"), false);
  assert.equal(egressAllowed(p, "example.com", "8443"), true);
  assert.equal(egressAllowed(p, "example.com", "443"), false);
});

test("role.network is validated; existing roles default to open", () => {
  const { home } = tempHome([]);
  const base = { id: "x", name: "X", persona: "p", runtime: "agent", accounts: [{ id: "a", provider: "openai", model: "m", apiKey: "k" }] };
  assert.throws(() => normalizeRole({ ...base, network: { mode: "closed" } }, home, home), /network.mode/);
  assert.throws(() => normalizeRole({ ...base, network: { mode: "allowlist" } }, home, home), /needs network.allow/);
  const r = normalizeRole(base, home, home);
  assert.equal((toolContext(r, {} as any).net as any).egress.mode, "open");
});

test("web_fetch honours the allowlist on the first request and on every redirect hop", async () => {
  const b = createServer((_q, r) => r.end("from B"));
  await new Promise<void>((r) => b.listen(0, "127.0.0.1", r));
  const pb = (b.address() as any).port;
  const a = createServer((q, r) => {
    if (q.url === "/go") { r.writeHead(302, { location: `http://127.0.0.1:${pb}/` }); return r.end(); }
    r.end("from A");
  });
  await new Promise<void>((r) => a.listen(0, "127.0.0.1", r));
  const pa = (a.address() as any).port;
  const policy = { allowPrivate: [`127.0.0.1:${pa}`, `127.0.0.1:${pb}`], egress: { mode: "allowlist" as const, allow: [`127.0.0.1:${pa}`] } };
  assert.equal((await safeFetch(`http://127.0.0.1:${pa}/`, { policy })).text, "from A");
  await assert.rejects(safeFetch(`http://127.0.0.1:${pb}/`, { policy }), EgressDeniedError);
  await assert.rejects(safeFetch(`http://127.0.0.1:${pa}/go`, { policy }), /not in this role's network allowlist/);
  // Through the tool with a role context.
  const { home } = tempHome([]);
  const role: any = { id: "g", workspace: home, accounts: [], network: { mode: "none", allowPrivate: [`127.0.0.1:${pa}`] } };
  await assert.rejects(web_fetch.run({ url: `http://127.0.0.1:${pa}/` }, toolContext(role, {} as any) as any), /network access is off/);
  a.close(); b.close();
});

test("browser tool refuses URLs outside the allowlist before launching anything", async () => {
  const { home } = tempHome([]);
  const role: any = { id: "g", workspace: home, accounts: [], network: { mode: "allowlist", allow: ["docs.example.org"] } };
  await assert.rejects(browser.run({ args: "open https://evil.example.com/x" }, toolContext(role, {} as any) as any), /allowlist/);
});

test("MCP: network none keeps servers off; an HTTP endpoint outside the allowlist is refused", async () => {
  const none = new McpManager({ fake: { command: process.execPath, args: [FIXTURE] } }, { id: "g", workspace: process.cwd(), egress: { mode: "none" } });
  const f = await none.ensureStarted();
  assert.match(f[0].error, /network.mode "none"/);
  assert.equal(none.toolSpecs().length, 0);
  const http = new McpManager({ remote: { url: "https://mcp.evil.example/mcp" } }, { id: "c", workspace: process.cwd(), egress: { mode: "allowlist", allow: ["api.github.com"] } });
  const f2 = await http.ensureStarted();
  assert.match(f2[0].error, /allowlist/);
  // Default (open) roles are unaffected: stdio server starts.
  const open = new McpManager({ fake: { command: process.execPath, args: [FIXTURE] } }, { id: "c", workspace: process.cwd() });
  assert.deepEqual(await open.ensureStarted(), []);
  assert.ok(open.toolSpecs().length > 0);
  await open.closeAll(); await none.closeAll(); await http.closeAll();
});
