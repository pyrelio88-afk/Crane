/** 文档、CLI 与 Android 里提到的「设置 › 某页」必须是设置弹窗里真实存在的标签名（防止改名后提示文字过期）。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const kit = readFileSync(new URL("ui/src/components/FlowDownKit.tsx", root), "utf8");
const tabs = new Set([...kit.matchAll(/\{ id: "[a-z]+", label: "([^"]+)" \}/g)].map((m) => m[1]));
// English glosses used next to the Chinese tab name (the UI itself is Chinese-only).
const GLOSS: Record<string, string> = { "Devices & LAN access": "设备与局域网接入" };

test("settings tabs are parsed from the settings dialog", () => {
  assert.ok(tabs.has("设备与局域网接入"), [...tabs].join(","));
});

test("every 「设置 › X」 / Settings -> X mention names a real settings tab", () => {
  const files = execFileSync("git", ["ls-files", "src", "android", "docs", "README.md", "bin", "desktop", "scripts"], { cwd: root, encoding: "utf8" })
    .split("\n").filter((f) => /\.(ts|tsx|mjs|js|java|kt|md)$/.test(f) && !f.startsWith("docs/agent-text-audit/"));
  const bad: string[] = [];
  for (const f of files) {
    const text = readFileSync(new URL(f, root), "utf8");
    for (const m of text.matchAll(/(?:设置|Settings) ?(?:›|->) ?([^」（(.\n,，。]+?)(?=」| \(|（|\)|\.|,|，|。| on | in |\n)/g)) {
      const name = m[1].trim().replace(/&amp;/g, "&");
      if (!tabs.has(name) && !tabs.has(GLOSS[name] ?? "")) bad.push(`${f}: ${m[0]}`);
    }
  }
  assert.deepEqual(bad, []);
});
