import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { latestRelease } from "../src/changelog.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

test("changelog: the newest release, its date and up to three highlight titles", () => {
  const md = "# Changelog\n\n说明。\n\n## [0.11.0] — 2026-12-01\n\n### 新\n- **角色库**：从模板建角色。\n- 普通一行\n- **更新提示**：一次。\n- **`频道`**：流式。\n- **第四条**：不要。\n\n## [0.10.0] — 2026-11-18\n- **旧的**\n";
  assert.deepEqual(latestRelease(md), { version: "0.11.0", date: "2026-12-01", highlights: ["角色库", "更新提示", "频道"] });
  assert.equal(latestRelease("# nothing yet"), null);
  const real = latestRelease(readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8"));
  assert.ok(real && /^\d+\.\d+\.\d+/.test(real.version), "the shipped CHANGELOG.md parses");
  assert.ok(real.highlights.length > 0, "the shipped CHANGELOG.md exposes non-empty highlights");

  const unbolded = "## [0.10.1-qa] — 2026-12-02\n\n- 安全：脱敏。\n- `上游`：超时。\n- 无冒号条目\n- 第四条：忽略。\n";
  assert.deepEqual(latestRelease(unbolded), { version: "0.10.1-qa", date: "2026-12-02", highlights: ["安全", "上游", "无冒号条目"] });
});

test("GET /api/release serves the newest CHANGELOG entry to signed-in devices", async () => {
  const { home, rolesDir } = tempHome([]);
  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0, recover: false });
  try {
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/release`)).status, 401);
    const { token } = devices.create("t");
    const j = await (await fetch(`http://127.0.0.1:${port}/api/release`, { headers: { authorization: `Bearer ${token}` } })).json();
    assert.match(j.version, /^\d+\.\d+\.\d+/);
    assert.ok(Array.isArray(j.highlights) && j.highlights.length > 0);
  } finally { server.close(); await crane.close(); }
});
