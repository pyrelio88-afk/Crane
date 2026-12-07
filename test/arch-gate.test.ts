// R1-01..R1-04：`npm run arch`（scripts/arch-metrics.mjs --check）的棘轮与依赖方向门禁。
// 用临时 git 仓库做夹具，验证“超出基线 → rc=1 并打印文件与数值”“工具失败 → rc=2”“只降不升”；
// 并在真实代码上验证依赖规则报出 0 条（MAP §3.2 的 V1–V7 已由 R1-12/R1-27/R1-28 全部清零）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(REPO, "scripts/arch-metrics.mjs");

type Files = Record<string, string>;
function fixture(files: Files): string {
  const dir = mkdtempSync(join(tmpdir(), "crane-arch-fixture-"));
  copyFileSync(join(REPO, ".dependency-cruiser.cjs"), join(dir, ".dependency-cruiser.cjs"));
  // R8-02：src 分层定义由配置 require（scripts/arch/layers.cjs），夹具一并复制。
  mkdirSync(join(dir, "scripts/arch"), { recursive: true });
  copyFileSync(join(REPO, "scripts/arch/layers.cjs"), join(dir, "scripts/arch/layers.cjs"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  write(dir, files);
  return dir;
}
function write(dir: string, files: Files) {
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), body);
  }
  // collectStatic 读 git ls-files：每次写入后把文件加入索引。
  execFileSync("git", ["add", "-A"], { cwd: dir });
}
function run(dir: string, ...extra: string[]) {
  const r = spawnSync(process.execPath, [CLI, `--root=${dir}`, `--baseline=${join(dir, "baseline.json")}`, ...extra], { encoding: "utf8" });
  return { rc: r.status, out: `${r.stdout}\n${r.stderr}` };
}
function baseline(dir: string, patch: Record<string, unknown> = {}) {
  writeFileSync(join(dir, "baseline.json"), JSON.stringify({ version: 1, newFileMaxLines: 400, maxLines: {}, rawHex: { css: {}, ts: {} }, magicRadius: { css: {}, tsx: {} }, crlf: 0, unusedKeyframes: [], cycles: { src: [], ui: [], skipped: [] }, knip: { files: 0, exports: 0, types: 0 }, dependencies: { knownViolations: [] }, ...patch }));
}
const lines = (n: number) => Array.from({ length: n }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
const clean: Files = {
  "ui/src/lib/util.ts": "export const one = 1;\n",
  "ui/src/styles/app.css": "@keyframes spin { to { transform: rotate(1turn); } }\n.a { animation: spin 1s linear infinite; color: var(--fg); border-radius: var(--radius-md); }\n",
};

// --update-baseline / 完整 --check 会跑 knip，夹具需要 package.json 与 knip.json。
const knipFiles: Files = { "knip.json": "{}", "package.json": '{"name":"fx","type":"module"}' };

test("arch --check: 干净夹具完整检查 rc=0；--only 部分检查通过时 rc=3 并注明不是门禁结果", () => {
  const dir = fixture({ ...clean, ...knipFiles });
  try {
    assert.equal(run(dir, "--update-baseline").rc, 0, "无基线时生成");
    let r = run(dir, "--check");
    assert.equal(r.rc, 0, r.out);
    assert.match(r.out, /arch: OK — /);
    assert.match(r.out, /基线调高记录（raised）0 条/);
    assert.doesNotMatch(r.out, /部分检查/);
    r = run(dir, "--check", "--only=static");
    assert.equal(r.rc, 3, r.out);
    assert.match(r.out, /arch: OK（部分检查，不是门禁结果：仅 static）/);
    assert.match(r.out, /部分检查，不是门禁结果（退出码 3）/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("arch --check: 魔法圆角豁免只认冻结的 .crane-brand-raster 原规则（R1-09），改值或换文件仍计入", () => {
  const exempt = ".crane-brand-raster { border-radius: 22.5%; }\n";
  const dir = fixture({ ...clean, "ui/src/styles/system.css": exempt });
  try {
    baseline(dir);
    assert.equal(run(dir, "--check", "--only=static").rc, 3, "原规则豁免：通过（部分检查）");
    write(dir, { "ui/src/styles/system.css": ".crane-brand-raster { border-radius: 23%; }\n" });
    let r = run(dir, "--check", "--only=static");
    assert.equal(r.rc, 1, r.out);
    assert.match(r.out, /魔法圆角 CSS ui\/src\/styles\/system\.css: 1 > 0/);
    write(dir, { "ui/src/styles/system.css": exempt, "ui/src/styles/app.css": `${clean["ui/src/styles/app.css"]}${exempt}` });
    r = run(dir, "--check", "--only=static");
    assert.equal(r.rc, 1, r.out);
    assert.match(r.out, /魔法圆角 CSS ui\/src\/styles\/app\.css: 1 > 0/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("arch --check: 旧圆角别名 var(--cr-r-*) 只允许冻结的 BrandIcons.tsx（≤3 处），其他文件新增即 rc=1（R1c 修复 N-3）", () => {
  const brand = (n: number) => Array.from({ length: n }, () => 'export const a = "rounded-[var(--cr-r-1)]";').join("\n") + "\n";
  const dir = fixture({ ...clean, "ui/src/components/BrandIcons.tsx": brand(3), "ui/src/styles/tokens.css": ":root { --cr-r-1: var(--radius-sm); }\n" });
  try {
    baseline(dir);
    let r = run(dir, "--check", "--only=static");
    assert.equal(r.rc, 3, `BrandIcons 3 处 + tokens.css 别名定义：通过（部分检查）\n${r.out}`);
    write(dir, { "ui/src/modes/X.tsx": '// var(--cr-r-1) in a comment does not count\nexport const x = "rounded-[var(--cr-r-1)]";\n' });
    r = run(dir, "--check", "--only=static");
    assert.equal(r.rc, 1, r.out);
    assert.match(r.out, /旧圆角别名 var\(--cr-r-\*\) ui\/src\/modes\/X\.tsx: 1 > 0/);
    write(dir, { "ui/src/modes/X.tsx": "export const x = 1;\n", "ui/src/styles/app.css": `${clean["ui/src/styles/app.css"]}.b { border-radius: var(--cr-r-2); }\n`, "ui/src/components/BrandIcons.tsx": brand(4) });
    r = run(dir, "--check", "--only=static");
    assert.equal(r.rc, 1, r.out);
    assert.match(r.out, /旧圆角别名 var\(--cr-r-\*\) ui\/src\/styles\/app\.css: 1 > 0/);
    assert.match(r.out, /旧圆角别名 var\(--cr-r-\*\) ui\/src\/components\/BrandIcons\.tsx: 4 > 3/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("arch --check: 新文件超过 400 行、已登记文件变长都会 rc=1 并打印文件与数值", () => {
  const dir = fixture({ ...clean, "src/big.ts": lines(401), "src/old.ts": lines(450) });
  try {
    baseline(dir, { maxLines: { "src/old.ts": 450 } });
    let r = run(dir, "--check", "--only=static");
    assert.equal(r.rc, 1, r.out);
    assert.match(r.out, /max-lines src\/big\.ts: 401 > 400（未登记文件上限）/);
    assert.doesNotMatch(r.out, /src\/old\.ts/);
    write(dir, { "src/big.ts": lines(400), "src/old.ts": lines(451) });
    r = run(dir, "--check", "--only=static");
    assert.equal(r.rc, 1, r.out);
    assert.match(r.out, /max-lines src\/old\.ts: 451 > 450（棘轮）/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("arch --check: 新增裸色、魔法圆角、CRLF、未使用 keyframes 均 rc=1", () => {
  const dir = fixture(clean);
  try {
    baseline(dir);
    const cases: Array<[Files, RegExp]> = [
      [{ "ui/src/styles/app.css": `${clean["ui/src/styles/app.css"]}.b { color: #ff0000; }\n` }, /裸色 CSS ui\/src\/styles\/app\.css: 1 > 0/],
      [{ "ui/src/lib/color.ts": 'export const c = "#abcdef";\n' }, /裸色 TS ui\/src\/lib\/color\.ts: 1 > 0/],
      [{ "ui/src/styles/app.css": `${clean["ui/src/styles/app.css"]}.b { border-radius: 7px; }\n` }, /魔法圆角 CSS ui\/src\/styles\/app\.css: 1 > 0/],
      [{ "ui/src/lib/Box.tsx": 'export const Box = () => <div className="rounded-[13px]" />;\n' }, /魔法圆角 TSX ui\/src\/lib\/Box\.tsx: 1 > 0/],
      [{ "src/win.ts": "export const a = 1;\r\n" }, /CRLF src\/win\.ts/],
      [{ "ui/src/styles/app.css": `${clean["ui/src/styles/app.css"]}@keyframes ghost { to { opacity: 0; } }\n` }, /未使用 keyframes 新增: ghost/],
    ];
    for (const [files, expected] of cases) {
      const before = Object.fromEntries(Object.keys(files).map((p) => [p, clean[p]]));
      write(dir, files);
      const r = run(dir, "--check", "--only=static");
      assert.equal(r.rc, 1, `${expected}: ${r.out}`);
      assert.match(r.out, expected);
      for (const [p, body] of Object.entries(before)) {
        if (body === undefined) { rmSync(join(dir, p)); execFileSync("git", ["add", "-A"], { cwd: dir }); } else write(dir, { [p]: body });
      }
      assert.equal(run(dir, "--check", "--only=static").rc, 3, "撤销后只剩“部分检查通过”");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("arch --update-baseline: 只允许下调；调高需 --allow-raise --reason", () => {
  const dir = fixture({ ...clean, "src/old.ts": lines(450), "ui/src/styles/app.css": `${clean["ui/src/styles/app.css"]}.b { color: #ff0000; }\n` });
  try {
    baseline(dir, { maxLines: { "src/old.ts": 500 }, rawHex: { css: { "ui/src/styles/app.css": 3 }, ts: {} }, knip: { files: 99, exports: 99, types: 99 } });
    let r = run(dir, "--update-baseline", "--only=static");
    assert.equal(r.rc, 2, "--update-baseline 不能与 --only 同用");
    // --update-baseline 总是测量全部指标（knip 需要 package.json 与 knip.json）。
    write(dir, knipFiles);
    r = run(dir, "--update-baseline");
    assert.equal(r.rc, 0, r.out);
    const next = JSON.parse(readFileSync(join(dir, "baseline.json"), "utf8"));
    assert.equal(next.maxLines["src/old.ts"], 450);
    assert.deepEqual(next.rawHex.css, { "ui/src/styles/app.css": 1 });
    write(dir, { "ui/src/styles/app.css": `${clean["ui/src/styles/app.css"]}.b { color: #ff0000; background: #00ff00; }\n` });
    r = run(dir, "--update-baseline");
    assert.equal(r.rc, 1, r.out);
    assert.match(r.out, /裸色 CSS ui\/src\/styles\/app\.css: 2 > 1/);
    assert.equal(JSON.parse(readFileSync(join(dir, "baseline.json"), "utf8")).rawHex.css["ui/src/styles/app.css"], 1, "被拒绝时不写基线");
    r = run(dir, "--update-baseline", "--allow-raise", "--reason=夹具：确认的调高");
    assert.equal(r.rc, 0, r.out);
    assert.match(r.out, /调高 1 项/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("arch --update-baseline --allow-raise 缺 --reason（或理由为空白）→ rc=2，基线不变", () => {
  const dir = fixture({ ...clean, ...knipFiles, "ui/src/styles/app.css": `${clean["ui/src/styles/app.css"]}.b { color: #ff0000; }\n` });
  try {
    baseline(dir, { knip: { files: 99, exports: 99, types: 99 } });
    const before = readFileSync(join(dir, "baseline.json"), "utf8");
    for (const extra of [[], ["--reason="], ["--reason=   "]]) {
      const r = run(dir, "--update-baseline", "--allow-raise", ...extra);
      assert.equal(r.rc, 2, `${extra.join(" ")}: ${r.out}`);
      assert.match(r.out, /--allow-raise 必须同时给出 --reason=/);
      assert.equal(readFileSync(join(dir, "baseline.json"), "utf8"), before, "被拒绝时不写基线");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("arch --update-baseline --allow-raise --reason：调高的条目、理由、日期写入 raised；之后下调保留记录，--check 列出条数", () => {
  const dir = fixture({ ...clean, ...knipFiles, "ui/src/styles/app.css": `${clean["ui/src/styles/app.css"]}.b { color: #ff0000; }\n` });
  try {
    baseline(dir, { knip: { files: 99, exports: 99, types: 99 } });
    let r = run(dir, "--update-baseline", "--allow-raise", "--reason=迁移期临时放宽 app.css（见 ADR-0099）");
    assert.equal(r.rc, 0, r.out);
    let next = JSON.parse(readFileSync(join(dir, "baseline.json"), "utf8"));
    assert.equal(next.raised.length, 1);
    assert.match(next.raised[0].date, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(next.raised[0].reason, "迁移期临时放宽 app.css（见 ADR-0099）");
    assert.deepEqual(next.raised[0].items, ["裸色 CSS ui/src/styles/app.css: 1 > 0"]);
    write(dir, { "ui/src/styles/app.css": clean["ui/src/styles/app.css"] });
    r = run(dir, "--update-baseline");
    assert.equal(r.rc, 0, r.out);
    next = JSON.parse(readFileSync(join(dir, "baseline.json"), "utf8"));
    assert.deepEqual(next.rawHex.css, {}, "已下调");
    assert.equal(next.raised.length, 1, "下调时保留 raised");
    r = run(dir, "--check");
    assert.equal(r.rc, 0, r.out);
    assert.match(r.out, /基线调高记录（raised）1 条，最近一条 \d{4}-\d{2}-\d{2}：迁移期临时放宽 app\.css（见 ADR-0099）（1 项）/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("knip 按名单比较：总数不变但新增一个未使用导出（另一个变为已使用）→ rc=1 并列出该导出", () => {
  const dir = fixture({
    "knip.json": JSON.stringify({ entry: ["ui/src/main.ts"], project: ["ui/src/**/*.ts"] }),
    "package.json": '{"name":"fx","type":"module"}',
    "ui/src/main.ts": 'import { one } from "./lib/util.ts";\nconsole.log(one);\n',
    "ui/src/lib/util.ts": "export const one = 1;\nexport const two = 2;\n",
  });
  try {
    assert.equal(run(dir, "--update-baseline").rc, 0);
    const base = JSON.parse(readFileSync(join(dir, "baseline.json"), "utf8"));
    assert.deepEqual(base.knip.exportList, ["ui/src/lib/util.ts#two"]);
    assert.equal(base.knip.exports, 1);
    write(dir, {
      "ui/src/main.ts": 'import { one, two } from "./lib/util.ts";\nconsole.log(one, two);\n',
      "ui/src/lib/util.ts": "export const one = 1;\nexport const two = 2;\nexport const three = 3;\n",
    });
    const r = run(dir, "--check", "--only=knip");
    assert.equal(r.rc, 1, r.out);
    assert.match(r.out, /knip 未使用导出 新增: ui\/src\/lib\/util\.ts#three/);
    assert.doesNotMatch(r.out, /knip 未使用导出: \d+ > \d+/, "总数没有增加");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("依赖方向：lib→components、bot↔agent、stream→components（仅 StreamingMessage.tsx→Icons.tsx 除外）、net↔gateway 环均被拒绝；登记后通过", () => {
  const dir = fixture({
    "ui/src/components/Icons.tsx": "export const I = 1;\n",
    "ui/src/components/Other.tsx": "export const O = 1;\n",
    "ui/src/lib/bad.ts": 'import { O } from "../components/Other.tsx";\nexport const b = O;\n',
    "ui/src/store/s.ts": 'import { O } from "../components/Other.tsx";\nexport const s = O;\n',
    "ui/src/modes/agent/A.tsx": "export const A = 1;\n",
    "ui/src/modes/bot/B.tsx": 'import { A } from "../agent/A.tsx";\nexport const B = A;\n',
    "ui/src/stream/S.tsx": 'import { I } from "../components/Icons.tsx";\nimport { O } from "../components/Other.tsx";\nexport const S = I + O;\n',
    "ui/src/stream/StreamingMessage.tsx": 'import { I } from "../components/Icons.tsx";\nimport { O } from "../components/Other.tsx";\nexport const M = I + O;\n',
    "src/net/n.ts": 'import { g } from "../gateway/g.ts";\nexport const n = () => g;\n',
    "src/gateway/g.ts": 'import { n } from "../net/n.ts";\nexport const g = () => n;\n',
  });
  try {
    baseline(dir);
    const r = run(dir, "--check", "--only=deps");
    assert.equal(r.rc, 1, r.out);
    for (const re of [
      /ui-lib-no-upward: ui\/src\/lib\/bad\.ts → ui\/src\/components\/Other\.tsx/,
      /ui-store-no-upward: ui\/src\/store\/s\.ts → ui\/src\/components\/Other\.tsx/,
      /ui-bot-not-agent: ui\/src\/modes\/bot\/B\.tsx → ui\/src\/modes\/agent\/A\.tsx/,
      /ui-stream-no-components: ui\/src\/stream\/S\.tsx → ui\/src\/components\/Other\.tsx/,
      /ui-stream-no-components: ui\/src\/stream\/S\.tsx → ui\/src\/components\/Icons\.tsx/, // A1 只放行 StreamingMessage.tsx 这一个文件
      /ui-stream-no-components: ui\/src\/stream\/StreamingMessage\.tsx → ui\/src\/components\/Other\.tsx/,
      /src-no-cycle-net: src\/net\/n\.ts → src\/gateway\/g\.ts/,
      /src-no-cycle-gateway: src\/gateway\/g\.ts → src\/net\/n\.ts/,
      /src-layer-l2-no-upward: src\/net\/n\.ts → src\/gateway\/g\.ts/, // R8-02：net/（L2）不得 import gateway/（L4）
    ]) assert.match(r.out, re);
    assert.doesNotMatch(r.out, /StreamingMessage\.tsx → ui\/src\/components\/Icons\.tsx/, "A1：只有 stream/StreamingMessage.tsx → components/Icons.tsx 显式放行");
    const json = spawnSync(process.execPath, [CLI, `--root=${dir}`, "--deep", "--only=deps", "--json"], { encoding: "utf8" });
    const known = JSON.parse(json.stdout).dependencyViolations;
    assert.equal(known.length, 9, "8 条规则违规 + R8-02 分层规则 src-layer-l2-no-upward 1 条");
    baseline(dir, { dependencies: { knownViolations: known } });
    assert.equal(run(dir, "--check", "--only=deps").rc, 3, "登记后只剩“部分检查通过”（rc=3，不是门禁结果）");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("依赖方向（R2a，ADR-0007）：features/sidebar 不得 import modes/*、stream/ 或外壳 UnifiedShell；lib/、store/、components/ 原语照常可用", () => {
  const dir = fixture({
    "ui/src/modes/agent/types.ts": "export const T = 1;\n",
    "ui/src/stream/s.ts": "export const S = 1;\n",
    "ui/src/components/UnifiedShell.tsx": "export const U = 1;\n",
    "ui/src/components/ui/StatusDot.tsx": "export const D = 1;\n",
    "ui/src/lib/attention.ts": "export const L = 1;\n",
    "ui/src/features/sidebar/model.ts": 'import { T } from "../../modes/agent/types.ts";\nimport { L } from "../../lib/attention.ts";\nexport const m = T + L;\n',
    "ui/src/features/sidebar/Row.tsx": 'import { S } from "../../stream/s.ts";\nimport { U } from "../../components/UnifiedShell.tsx";\nimport { D } from "../../components/ui/StatusDot.tsx";\nexport const r = S + U + D;\n',
  });
  try {
    baseline(dir);
    const r = run(dir, "--check", "--only=deps");
    assert.equal(r.rc, 1, r.out);
    for (const re of [
      /ui-sidebar-no-modes: ui\/src\/features\/sidebar\/model\.ts → ui\/src\/modes\/agent\/types\.ts/,
      /ui-sidebar-no-modes: ui\/src\/features\/sidebar\/Row\.tsx → ui\/src\/stream\/s\.ts/,
      /ui-sidebar-no-modes: ui\/src\/features\/sidebar\/Row\.tsx → ui\/src\/components\/UnifiedShell\.tsx/,
    ]) assert.match(r.out, re);
    assert.doesNotMatch(r.out, /→ ui\/src\/(lib\/attention|components\/ui\/StatusDot)/, "lib/ 与 components/ui/ 原语允许");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("依赖方向：components/ui/ 原语 import components/ 业务组件被拒绝，原语之间互相 import 放行（R1-15b N-5）", () => {
  const dir = fixture({
    "ui/src/components/Feature.tsx": "export const F = 1;\n",
    "ui/src/components/ui/is-dev.ts": "export const isDev = () => true;\n",
    "ui/src/components/ui/Button.tsx": 'import { isDev } from "./is-dev.ts";\nexport const B = isDev;\n',
    "ui/src/components/ui/Bad.tsx": 'import { F } from "../Feature.tsx";\nexport const X = F;\n',
  });
  try {
    baseline(dir);
    const r = run(dir, "--check", "--only=deps");
    assert.equal(r.rc, 1, r.out);
    assert.match(r.out, /ui-primitives-no-components: ui\/src\/components\/ui\/Bad\.tsx → ui\/src\/components\/Feature\.tsx/);
    assert.doesNotMatch(r.out, /Button\.tsx → ui\/src\/components\/ui\/is-dev\.ts/, "components/ui/ 内部 import 不算违规");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("madge：src 中新增环 rc=1 并列出该环", () => {
  const dir = fixture({ "src/a.ts": 'import { b } from "./b.ts";\nexport const a = () => b;\n', "src/b.ts": 'import { a } from "./a.ts";\nexport const b = () => a;\n' });
  try {
    baseline(dir);
    const r = run(dir, "--check", "--only=madge");
    assert.equal(r.rc, 1, r.out);
    assert.match(r.out, /循环依赖 src: 1 > 0/);
    assert.match(r.out, /循环依赖 src 新增: a\.ts > b\.ts/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("工具失败（依赖规则无法加载、缺少 knip.json、基线无法读取）一律 rc=2 并写明原因", () => {
  const dir = fixture(clean);
  try {
    baseline(dir);
    writeFileSync(join(dir, ".dependency-cruiser.cjs"), "module.exports = {{ broken");
    let r = run(dir, "--check", "--only=deps");
    assert.equal(r.rc, 2, r.out);
    assert.match(r.out, /工具失败 — dependency-cruiser: 运行失败/);
    r = run(dir, "--check", "--only=knip");
    assert.equal(r.rc, 2, r.out);
    assert.match(r.out, /工具失败 — knip: 缺少 knip\.json/);
    rmSync(join(dir, "baseline.json"));
    r = run(dir, "--check", "--only=static");
    assert.equal(r.rc, 2, r.out);
    assert.match(r.out, /无法读取基线/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("真实代码：ui/ 与 src 既有规则 0 条违规（MAP §3.2 V1–V7 已由 R1-12/R1-27/R1-28 清零）；R8-02 分层规则的现存违规与 known-violations 逐条一致，且全部是 src-layer-*-no-upward", () => {
  const r = spawnSync(process.execPath, [CLI, "--deep", "--only=deps", "--json"], { cwd: REPO, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const all = JSON.parse(r.stdout).dependencyViolations as { rule: string; from: string; to: string }[];
  const key = (v: { rule: string; from: string; to: string }) => `${v.rule}|${v.from} → ${v.to}`;
  assert.deepEqual(all.filter((v) => !/^src-layer-l[0-3]-no-upward$/.test(v.rule)).map(key), [], "R8-02 之外的规则仍为 0");
  const base = JSON.parse(readFileSync(join(REPO, "scripts/arch-baseline.json"), "utf8"));
  const known = base.dependencies.knownViolations as { rule: string; from: string; to: string }[];
  assert.deepEqual(all.map(key).sort(), known.map(key).sort(), "现存违规 = 登记名单（只减不增）");
  assert.ok(known.length <= 22, `R8-02 落地时登记 22 条，只许减少（当前 ${known.length}）`);
  assert.ok(known.every((v) => /^src-layer-l[0-3]-no-upward$/.test(v.rule)), "登记名单只含 R8-02 分层违规");
});
