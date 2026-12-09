// 深测发现：roles.d 里一个角色文件写坏了（JSON 截断、缺 id），整个 Core 起不来——桌面版直接打不开。
// loadRoles 的约定本来是「一个角色坏了就报告并跳过，其他照常启动」，但解析 JSON 和校验 id 发生在那之前，没走这条路。
// 现在坏文件按文件名报告进 roleLoadErrors、原样留在磁盘上，其他角色照常加载；一个都加载不了时才像以前一样报错。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { loadRoles } from "../src/role.ts";
import { tempHome } from "./helpers.ts";

const good = { id: "coder", name: "Coder", persona: "p", runtime: "chat", accounts: [] };

test("one broken role file (truncated JSON, no id, not an object) is reported by file name and skipped; the others start, and the file is left as it was", async (t) => {
  const { home, rolesDir } = tempHome([good]);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const broken: Record<string, string> = {
    "writer.json": JSON.stringify({ id: "writer", name: "W", persona: "p" }).slice(0, 20),
    "noid.json": JSON.stringify({ name: "no id" }),
    "list.json": "[1,2]",
  };
  for (const [f, body] of Object.entries(broken)) writeFileSync(join(rolesDir, f), body);
  const errors: Array<{ id: string; message: string }> = [];
  const roles = loadRoles(rolesDir, home, (id, e) => errors.push({ id, message: e.message }));
  assert.deepEqual(roles.map((r) => r.id), ["coder"]);
  assert.deepEqual(errors.map((e) => e.id).sort(), ["list.json", "noid.json", "writer.json"]);
  const crane = new Crane({ home, rolesDir, userHome: home });
  t.after(() => crane.close());
  assert.ok(crane.agents.has("coder"));
  assert.deepEqual(crane.roleLoadErrors.map((e) => e.id).sort(), ["list.json", "noid.json", "writer.json"]);
  for (const [f, body] of Object.entries(broken)) assert.equal(readFileSync(join(rolesDir, f), "utf8"), body);
  // Without a reporter (and when nothing loads) the old behaviour stands: the first problem is thrown.
  assert.throws(() => loadRoles(rolesDir, home));
  rmSync(join(rolesDir, "coder.json"));
  assert.throws(() => loadRoles(rolesDir, home, () => {}));
});
