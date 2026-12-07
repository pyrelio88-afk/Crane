// was: 「数据格式兼容（只新增可选字段）」（AGENTS.md、NEXT_AGENT_PROMPT.md §3、ADR-0010 约束）
// Ratchet on the TypeScript shapes Crane writes to disk. test/fixtures/persisted-format.json records, for each
// persisted record type, every field and whether it is optional. A change fails when a recorded field
// disappears (removed or renamed), when its optionality flips, or when a NEW field is required.
// New optional fields need no baseline change. To start tracking another persisted type, add its entry by hand.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const ROOT = join(import.meta.dirname, "..");
type Shape = Record<string, "required" | "optional">;
type Baseline = Record<string, { file: string; fields: Shape }>;
const baseline = (): Baseline => JSON.parse(readFileSync(join(ROOT, "test/fixtures/persisted-format.json"), "utf8"));

/** Own fields of `interface Name {}` or `type Name = { } (& { })*` in one source text. */
function shapeOf(source: string, name: string): Shape | undefined {
  const sf = ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest, true);
  let members: ts.NodeArray<ts.TypeElement>[] | undefined;
  sf.forEachChild((n) => {
    if (ts.isInterfaceDeclaration(n) && n.name.text === name) members = [n.members];
    if (ts.isTypeAliasDeclaration(n) && n.name.text === name) {
      const t = n.type;
      const parts: readonly ts.TypeNode[] = ts.isIntersectionTypeNode(t) ? t.types : [t];
      members = parts.flatMap((p) => (ts.isTypeLiteralNode(p) ? [p.members] : []));
    }
  });
  if (!members) return undefined;
  const shape: Shape = {};
  for (const list of members) for (const m of list) {
    if (!ts.isPropertySignature(m) || !m.name) continue;
    const key = ts.isIdentifier(m.name) || ts.isStringLiteral(m.name) ? m.name.text : m.name.getText(sf);
    shape[key] = m.questionToken ? "optional" : "required";
  }
  return shape;
}

function formatBreaks(baseline: Baseline, read: (file: string) => string): string[] {
  const out: string[] = [];
  for (const [name, { file, fields }] of Object.entries(baseline)) {
    const now = shapeOf(read(file), name);
    if (!now) { out.push(`${file}: persisted type ${name} not found (renamed or removed)`); continue; }
    for (const [k, was] of Object.entries(fields)) {
      if (!(k in now)) out.push(`${file}: ${name}.${k} was removed or renamed (old data still has it)`);
      else if (now[k] !== was) out.push(`${file}: ${name}.${k} changed ${was} → ${now[k]}`);
    }
    for (const [k, is] of Object.entries(now)) {
      if (!(k in fields) && is === "required") out.push(`${file}: ${name}.${k} is a new REQUIRED field; old data lacks it — make it optional`);
    }
  }
  return out;
}

test("persisted record types only ever gain optional fields", () => {
  const BASELINE = baseline();
  assert.ok(Object.keys(BASELINE).length >= 15);
  assert.deepEqual(formatBreaks(BASELINE, (f) => readFileSync(join(ROOT, f), "utf8")), []);
});

test("the ratchet catches removal, rename, optionality flips and new required fields", () => {
  const base: Baseline = { Rec: { file: "r.ts", fields: { id: "required", note: "optional" } } };
  const run = (src: string) => formatBreaks(base, () => src);
  assert.deepEqual(run("export interface Rec { id: string; note?: string; extra?: number }"), []);
  assert.deepEqual(run("export type Rec = { id: string } & { note?: string };"), []);
  assert.match(run("export interface Rec { id: string }").join(), /Rec\.note was removed/);
  assert.match(run("export interface Rec { key: string; note?: string }").join(), /Rec\.id was removed or renamed/);
  assert.match(run("export interface Rec { id?: string; note?: string }").join(), /Rec\.id changed required → optional/);
  assert.match(run("export interface Rec { id: string; note: string }").join(), /Rec\.note changed optional → required/);
  assert.match(run("export interface Rec { id: string; note?: string; owner: string }").join(), /Rec\.owner is a new REQUIRED field/);
  assert.match(run("export interface Other { id: string }").join(), /Rec not found/);
});
