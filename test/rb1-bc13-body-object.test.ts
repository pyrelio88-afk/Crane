// RB1 / BC-13（BUG-AUDIT-CORE.md，改写自 bc-api-fuzz.ts）：`/api/*` 收到 `null`、`[]`、`"x"` 这类非对象 JSON 体时
// 返回 400 `body must be a JSON object`，不再是 500 + 内部 TypeError 文本。修复前：/pair、/approvals/x、/rooms、/projects 等返回 500。
// 例外保持原行为：POST /api/roles/:id/duplicate 允许 null（按空对象复制）。合成数据，临时 CRANE_HOME。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tempHome } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), `rb1-bc13-${p}`));

const role = { id: "coder", name: "coder", persona: "p", runtime: "chat", model: "m", snapshots: { enabled: false }, projectInstructions: false, accounts: [] };

async function serve(t: TestContext) {
  const { home, rolesDir } = tempHome([role]);
  const crane = new Crane({ home, rolesDir, userHome: tmp("u-") });
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  t.after(async () => { await crane.terminals.closeAll?.(); server.closeAllConnections?.(); server.close(); crane.close(); });
  const H = { authorization: `Bearer ${devices.create("rb1").token}`, "content-type": "application/json" };
  return { crane, call: (m: string, p: string, body: string) => fetch(`http://127.0.0.1:${port}/api${p}`, { method: m, headers: H, body, signal: AbortSignal.timeout(5000) }) };
}

const ENDPOINTS: [string, string][] = [["POST", "/pair"], ["POST", "/approvals/x"], ["POST", "/rooms"], ["POST", "/projects"], ["POST", "/terminals"],
  ["POST", "/bots"], ["POST", "/pool"], ["PATCH", "/gateway/config"], ["POST", "/automations"], ["POST", "/roles"], ["POST", "/channels"], ["POST", "/devices/pair-code"]];

test("BC-13: null / [] / \"x\" bodies answer 4xx (never 500, never an internal TypeError), and the object guard says why", async (t) => {
  let rejections = 0;
  const count = () => { rejections++; };
  process.on("unhandledRejection", count);
  t.after(() => process.off("unhandledRejection", count));
  const { call } = await serve(t);
  const fiveHundreds: string[] = [];
  for (const [m, p] of ENDPOINTS) for (const body of ["null", "[]", "\"x\""]) {
    const r = await call(m, p, body);
    const text = await r.text();
    if (r.status >= 500) fiveHundreds.push(`${m} ${p} ${body} → ${r.status} ${text.slice(0, 80)}`);
    assert.doesNotMatch(text, /Cannot (destructure|read properties)/, `${m} ${p} ${body}`);
  }
  assert.deepEqual(fiveHundreds, []);
  for (const p of ["/rooms", "/projects", "/approvals/x"]) {
    const r = await call("POST", p, "null");
    assert.equal(r.status, 400, p);
    assert.equal((await r.json() as any).error, "body must be a JSON object");
  }
  assert.equal(rejections, 0);
});

test("BC-13 control: an empty body still reads as {} and POST /roles/:id/duplicate keeps accepting null", async (t) => {
  const { crane, call } = await serve(t);
  const r = await call("POST", "/pool/reset", "");
  assert.equal(r.status, 200, "empty body is not a 400");
  const roleId = "coder";
  assert.ok(crane.agents.has(roleId));
  const dup = await call("POST", `/roles/${roleId}/duplicate`, "null");
  assert.equal(dup.status, 201, await dup.clone().text());
  const arr = await call("POST", `/roles/${roleId}/duplicate`, "[]");
  assert.equal(arr.status, 400, "an array is still refused there");
});
