// was: 「测试只用合成账号和临时 home，不读写真实 CRANE_USER_HOME」（AGENTS.md / NEXT_AGENT_PROMPT.md）
// scripts/test-core.mjs (npm run test:core) hands every test a fresh throwaway CRANE_USER_HOME / CRANE_HOME,
// even when the calling shell points them at a real home. The vitest side is test/vitest/home-isolation.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");

test("test:core runner gives tests a throwaway CRANE_USER_HOME / CRANE_HOME, never the caller's", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "crane-home-probe-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, "env.json");
  const probe = join(dir, "probe.test.ts");
  writeFileSync(probe, `import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.PROBE_OUT!, JSON.stringify({ user: process.env.CRANE_USER_HOME, home: process.env.CRANE_HOME }));\n`);
  const real = homedir();
  const env: NodeJS.ProcessEnv = { ...process.env, PROBE_OUT: out, CRANE_USER_HOME: real, CRANE_HOME: join(real, ".crane") };
  delete env.NODE_TEST_CONTEXT; // otherwise the nested runner reports to this one instead of running the probe
  const r = spawnSync(process.execPath, [join(ROOT, "scripts/test-core.mjs"), probe], { cwd: ROOT, encoding: "utf8", env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const seen = JSON.parse(readFileSync(out, "utf8")) as { user?: string; home?: string };
  assert.ok(seen.user && seen.home, JSON.stringify(seen));
  assert.notEqual(seen.user, real);
  assert.ok(seen.user.startsWith(realpathSync(tmpdir())) || seen.user.startsWith(tmpdir()), seen.user);
  assert.equal(seen.home, join(seen.user, ".crane"));
  assert.ok(!seen.home.startsWith(join(real, ".crane")), seen.home);
});
