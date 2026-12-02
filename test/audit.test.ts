import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { AuditLog, GENESIS } from "../src/security/audit.ts";
import { Crane } from "../src/engine.ts";
import { fakeModel, tempHome } from "./helpers.ts";

test("audit log: hash chain verifies; editing, deleting, reordering or inserting a line is caught", () => {
  const { home } = tempHome([]);
  const a = new AuditLog(home);
  assert.deepEqual(a.verify(), { ok: true, count: 0, head: GENESIS });
  a.append("mode_change", { from: "plan", to: "act" }, "coder");
  a.append("approval", { tool: "bash", allow: true, scope: "once" }, "coder");
  a.append("permission_change", { rules: [{ action: "bash", pattern: "npm test", effect: "allow" }] }, "coder");
  const ok = a.verify();
  assert.equal(ok.ok, true);
  assert.equal(ok.count, 3);
  const lines = readFileSync(a.path, "utf8").trim().split("\n");
  assert.equal(JSON.parse(lines[0]).prev, GENESIS);
  assert.equal(JSON.parse(lines[1]).prev, JSON.parse(lines[0]).hash);

  // 1. edit one field of line 2
  writeFileSync(a.path, [lines[0], lines[1].replace('"allow":true', '"allow":false'), lines[2]].join("\n") + "\n");
  let v = a.verify();
  assert.equal(v.ok, false); assert.equal(v.line, 2); assert.match(v.reason!, /edited/);
  // 2. delete line 2
  writeFileSync(a.path, [lines[0], lines[2]].join("\n") + "\n");
  v = a.verify(); assert.equal(v.ok, false); assert.equal(v.line, 2);
  // 3. reorder
  writeFileSync(a.path, [lines[1], lines[0], lines[2]].join("\n") + "\n");
  v = a.verify(); assert.equal(v.ok, false); assert.equal(v.line, 1);
  // 4. insert a forged line (even with a self-consistent hash it breaks the next line's prev)
  writeFileSync(a.path, lines.join("\n") + "\n");
  const forged = { ...JSON.parse(lines[1]), data: { tool: "bash", allow: true, scope: "always" } };
  writeFileSync(a.path, [lines[0], lines[1], JSON.stringify(forged), lines[2]].join("\n") + "\n");
  v = a.verify(); assert.equal(v.ok, false); assert.equal(v.line, 3);
  // 5. torn last line
  writeFileSync(a.path, lines.join("\n") + "\n");
  appendFileSync(a.path, '{"seq":4,"ts":');
  v = a.verify(); assert.equal(v.ok, false); assert.equal(v.line, 4); assert.match(v.reason!, /JSON/);
});

test("audit log redacts secrets in its data", () => {
  const { home } = tempHome([]);
  const a = new AuditLog(home);
  a.append("approval", { resources: ["curl -H 'Authorization: Bearer abcdefghijk12345' https://x"] });
  assert.doesNotMatch(readFileSync(a.path, "utf8"), /abcdefghijk12345/);
  assert.equal(a.verify().ok, true);
});

test("engine writes approvals, 'always' permission changes and mode changes to the audit log", async () => {
  const model = await fakeModel([
    { tools: [{ name: "write_file", args: { path: "a.txt", content: "x" } }] },
    { text: "ok" },
  ]);
  const { home, rolesDir } = tempHome([{
    id: "r", name: "R", persona: "p", runtime: "agent", tools: ["write_file"], snapshots: { enabled: false },
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKey: "k" }],
  }]);
  const crane = new Crane({ home, rolesDir, userHome: home });
  crane.setMode("r", "s", "ask");
  crane.setMode("r", "s", "act");
  await crane.send("r", "s", "go", { approve: async () => ({ allow: true, scope: "always" }) });
  const kinds = crane.audit.entries().map((e) => e.kind);
  assert.deepEqual(kinds, ["mode_change", "mode_change", "approval", "permission_change"]);
  const ap = crane.audit.entries()[2];
  assert.equal(ap.role, "r");
  assert.equal((ap.data as any).tool, "write_file");
  assert.equal((ap.data as any).scope, "always");
  assert.equal(crane.audit.verify().ok, true);
  await model.close();
});
