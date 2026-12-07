// R8-02（MAP §2.1，ADR-0008）：src/ 分层定义（scripts/arch/layers.cjs）覆盖每个文件且互不重叠，
// .dependency-cruiser.cjs 为 L0–L3 各生成一条“不得向上依赖”规则，并有 src/types/** 叶子规则。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const { LAYERS, layerPattern } = require("../scripts/arch/layers.cjs") as {
  LAYERS: { id: string; name: string; paths: string[] }[];
  layerPattern: (l: { paths: string[] }) => string;
};
const config = require("../.dependency-cruiser.cjs") as { forbidden: { name: string; from: { path?: string }; to: { path?: string; pathNot?: string } }[] };

function srcFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? srcFiles(p) : /\.(ts|js)$/.test(e.name) ? [p.slice(ROOT.length + 1).replaceAll("\\", "/")] : [];
  });
}

test("src/ 下每个文件恰好归入一层（新文件先在 scripts/arch/layers.cjs 与 MAP §2.1 归层）", () => {
  const patterns = LAYERS.map((l) => ({ id: l.id, re: new RegExp(layerPattern(l)) }));
  const problems: string[] = [];
  for (const file of srcFiles(join(ROOT, "src"))) {
    const hits = patterns.filter((p) => p.re.test(file)).map((p) => p.id);
    if (hits.length !== 1) problems.push(`${file}: ${hits.length ? hits.join("+") : "未归层"}`);
  }
  assert.deepEqual(problems, []);
});

test("层序 L0..L4，dependency-cruiser 为 L0–L3 各有一条 no-upward 规则，目标恰为更高的层", () => {
  assert.deepEqual(LAYERS.map((l) => l.id), ["L0", "L1", "L2", "L3", "L4"]);
  LAYERS.slice(0, -1).forEach((layer, i) => {
    const rule = config.forbidden.find((r) => r.name === `src-layer-${layer.id.toLowerCase()}-no-upward`);
    assert.ok(rule, `${layer.id} rule`);
    assert.equal(rule.from.path, layerPattern(layer));
    assert.equal(rule.to.path, `(${LAYERS.slice(i + 1).map(layerPattern).join("|")})`);
  });
});

test("src/types/** 叶子规则：只许依赖自身；MAP §2.1 列出了 layers.cjs 里的每个具名文件", (t) => {
  const leaf = config.forbidden.find((r) => r.name === "src-types-leaf-only");
  assert.ok(leaf);
  assert.equal(leaf.from.path, "^src/types/");
  assert.equal(leaf.to.pathNot, "^src/types/");
  // MAP.md is prose that mirrors layers.cjs; the sync check only applies while that doc exists.
  if (!existsSync(join(ROOT, "docs/architecture/MAP.md"))) { t.skip("docs/architecture/MAP.md removed; layers.cjs is the source of truth"); return; }
  const map = readFileSync(join(ROOT, "docs/architecture/MAP.md"), "utf8");
  const section = map.slice(map.indexOf("### 2.1"), map.indexOf("### 2.2"));
  const display = (p: string) => p === "^src/botark-[^/]*\\.ts$" ? "botark-*.ts"
    : p.endsWith("/") ? `${p.slice("^src/".length, -1)}/*` : p.slice("^src/".length, -1).replaceAll("\\.", ".");
  const missing = LAYERS.flatMap((l) => l.paths.map(display)).filter((name) => !section.includes(`\`${name}\``));
  assert.deepEqual(missing, []);
});
