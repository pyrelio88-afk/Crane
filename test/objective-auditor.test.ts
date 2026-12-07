import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { editableRole, importDevaMarkdownCard } from "../src/role.ts";
import { startServer } from "../src/server.ts";
import { PRESETS, applyPreset } from "../src/providers/presets.ts";
// @ts-ignore — ESM audit runner
import { contrastRatio } from "../scripts/objective-audit.mjs";
import { tempHome } from "./helpers.ts";

test("Deva markdown role cards: YAML frontmatter, CRLF, color seal & malformed edge cases", () => {
  const card = importDevaMarkdownCard([
    "---",
    'name: "墨竹导演"',
    'description: "宋画留白与东方分镜"',
    'color: "#3D6E68"',
    'tags: "video, song, crane"',
    "---",
    "",
    "# 墨竹导演",
    "专注光影节奏与克制叙事。",
  ].join("\r\n"));

  assert.equal(card.name, "墨竹导演");
  assert.equal(card.description, "宋画留白与东方分镜");
  assert.equal(card.avatar, "crane-seal:#3D6E68:seal:墨竹");
  assert.deepEqual(card.tags, ["video", "song", "crane"]);
  assert.match(card.persona, /专注光影节奏与克制叙事/);

  // Fallback when color is invalid and frontmatter is absent, extracting # Heading
  const headingCard = importDevaMarkdownCard("# 青松客\n只读审阅架构与边界。");
  assert.equal(headingCard.name, "青松客");
  assert.equal(headingCard.avatar, "crane-seal:#C83E2B:seal:青松");

  // Error path: empty / whitespace input or missing name & heading
  assert.throws(() => importDevaMarkdownCard(""), /empty/i);
  assert.throws(() => importDevaMarkdownCard("   \n  "), /empty/i);
  assert.throws(() => importDevaMarkdownCard("plain body without heading or frontmatter"), /needs a name/i);
});

test("Custom role avatar boundary: accepts 64KB data URI / seal spec and rejects > 65536 chars", () => {
  const okSeal = editableRole({
    id: "custom-seal",
    name: "松鹤",
    persona: "清雅克制。",
    avatar: "crane-seal:#C83E2B:crest:松鹤",
  });
  assert.equal(okSeal.avatar, "crane-seal:#C83E2B:crest:松鹤");

  const maxDataUri = "data:image/png;base64," + "A".repeat(65_536 - "data:image/png;base64,".length);
  assert.equal(maxDataUri.length, 65_536);
  const atBoundary = editableRole({ id: "max-av", name: "Max", persona: "p", avatar: maxDataUri });
  assert.equal(atBoundary.avatar?.length, 65_536);

  assert.throws(
    () => editableRole({ id: "too-big", name: "Big", persona: "p", avatar: maxDataUri + "A" }),
    /65536|avatar/i,
  );
});

test("Mainstream presets resolve cleanly, POST /api/pool/sync-magpie returns 404, and roles/import works", async (t) => {
  for (const p of ["nvidia", "kilo", "tokenrhythm", "xai", "volcengine", "hunyuan", "stepfun", "groq", "mistral"]) {
    assert.ok(PRESETS[p], `preset ${p}`);
  }
  assert.equal(PRESETS.magpie, undefined, "Magpie gateway preset removed");
  assert.equal(applyPreset({ id: "tr", preset: "tokenrhythm" }).baseUrl, "https://tokenrhythm.studio/v1");
  assert.equal(applyPreset({ id: "nv", preset: "nvidia-nim" }).baseUrl, "https://integrate.api.nvidia.com/v1");

  const { home, rolesDir } = tempHome([{ id: "coder", name: "Coder", persona: "p", runtime: "chat", accounts: [] }]);
  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false, recover: false });
  t.after(async () => {
    await crane.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(home, { recursive: true, force: true });
  });

  const { token } = devices.create("SyncTest");
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

  const removedRes = await fetch(`http://127.0.0.1:${port}/api/pool/sync-magpie`, { method: "POST", headers, body: "{}" });
  assert.equal(removedRes.status, 404, "POST /api/pool/sync-magpie must be deleted (404)");

  // Deva markdown import over HTTP
  const mdRes = await fetch(`http://127.0.0.1:${port}/api/roles/import`, {
    method: "POST",
    headers,
    body: JSON.stringify({ markdown: "---\nname: 云鹤仙\ndescription: 清谈雅集\n---\n\n雅正温和。" }),
  });
  assert.equal(mdRes.status, 200);
  const imported = await mdRes.json() as any;
  assert.equal(imported.name, "云鹤仙");
});

test("Core high-contrast WCAG pairs stay compliant", () => {
  assert.ok(contrastRatio("#FAF7F0", "#1F2321") >= 12);
  assert.ok(contrastRatio("#17191A", "#EAE5DA") >= 12);
  assert.equal(contrastRatio("invalid", "#000000"), 0);
});
