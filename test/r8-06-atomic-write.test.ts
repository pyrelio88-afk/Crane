// R8-06（D-27，ADR-0008）：原子写 JSON 归 src/fs/atomic.ts；auth.ts 不再承载它，所有调用方都从新位置引入。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeJsonAtomic } from "../src/fs/atomic.ts";

const SRC = join(import.meta.dirname, "..", "src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? sourceFiles(p) : e.name.endsWith(".ts") ? [p] : [];
  });
}

test("writeJsonAtomic: 两空格缩进 JSON + 末尾换行，覆盖旧内容，不留临时文件", () => {
  const dir = mkdtempSync(join(tmpdir(), "r8-06-"));
  const file = join(dir, "state.json");
  writeFileSync(file, "old");
  writeJsonAtomic(file, { a: 1, b: ["x"] });
  assert.equal(readFileSync(file, "utf8"), '{\n  "a": 1,\n  "b": [\n    "x"\n  ]\n}\n');
  writeJsonAtomic(file, { a: 2 });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { a: 2 });
  assert.deepEqual(readdirSync(dir), ["state.json"], "no *.tmp left behind");
});

test("writeJsonAtomic: 新文件默认权限 0o600，可显式指定 mode", { skip: process.platform === "win32" && "POSIX 权限位" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "r8-06-mode-"));
  const a = join(dir, "a.json");
  const b = join(dir, "b.json");
  writeJsonAtomic(a, {});
  writeJsonAtomic(b, {}, 0o644);
  assert.equal(statSync(a).mode & 0o777, 0o600);
  assert.equal(statSync(b).mode & 0o777 & ~process.umask(), 0o644 & ~process.umask());
});

test("writeJsonAtomic: 写入失败时目标文件保持原样", () => {
  const dir = mkdtempSync(join(tmpdir(), "r8-06-fail-"));
  const file = join(dir, "keep.json");
  writeJsonAtomic(file, { keep: true });
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(() => writeJsonAtomic(file, cyclic));
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { keep: true });
  assert.deepEqual(readdirSync(dir), ["keep.json"]);
});

test("D-27：writeJsonAtomic 只在 src/fs/atomic.ts 定义，src/ 下没有文件再从 auth.ts 引入它", () => {
  const defs: string[] = [];
  const viaAuth: string[] = [];
  for (const f of sourceFiles(SRC)) {
    const text = readFileSync(f, "utf8");
    if (/export function writeJsonAtomic\b/.test(text)) defs.push(f.slice(SRC.length + 1));
    if (/import\s*\{[^}]*\bwriteJsonAtomic\b[^}]*\}\s*from\s*"[./]*auth\.ts"/.test(text)) viaAuth.push(f.slice(SRC.length + 1));
  }
  assert.deepEqual(defs.map((p) => p.replaceAll("\\", "/")), ["fs/atomic.ts"]);
  assert.deepEqual(viaAuth, []);
});
