import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";
import vm from "node:vm";
import { importCharacterCard, importDevaMarkdownCard, MOTION_KEY_IDS, MOTION_PRESET_IDS, MOTION_STATE_IDS, duplicateRoleFields, editableRole, exportRoleCard, importRoleCard, loadRoles, resolveRoleInheritance, saveEditableRole } from "../src/role.ts";

// 动效 (per-role motion) on the server side: the role file keeps a preset id, validated against the same list the web UI uses.
function fixture(t: TestContext) {
  const home = mkdtempSync(join(os.tmpdir(), "crane-role-motion-"));
  const dir = join(home, "roles.d");
  mkdirSync(dir);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, dir };
}
const basic = (id = "poet", extra: Record<string, unknown> = {}) => ({ id, name: "诗人", persona: "你是诗人。", runtime: "chat", ...extra });

test("role motion: a valid preset is saved, loaded and shown in the editable view", (t) => {
  const { home, dir } = fixture(t);
  saveEditableRole(dir, home, basic("poet", { motion: "ink" }));
  const role = loadRoles(dir, home).find((r) => r.id === "poet");
  assert.equal(role?.motion, "ink");
  assert.equal(editableRole(role).motion, "ink");
});

test("role motion: an unknown preset or a non-string is rejected without touching the file", (t) => {
  const { home, dir } = fixture(t);
  for (const motion of ["bounce", 3, ""]) assert.throws(() => saveEditableRole(dir, home, basic("poet", { motion })), /motion must be/);
});

test("role motion: export → import keeps the preset; duplicates and children inherit it", () => {
  const card = exportRoleCard(basic("poet", { motion: "seal" }));
  assert.equal(card.data.motion, "seal");
  assert.equal(importRoleCard(JSON.parse(JSON.stringify(card))).motion, "seal");
  assert.throws(() => importRoleCard({ ...card, data: { ...card.data, motion: "spin" } }), /motion must be/);
  assert.equal(duplicateRoleFields(basic("poet", { motion: "director" }), "poet2").motion, "director");
  const parent = basic("poet", { motion: "brush" });
  assert.equal(resolveRoleInheritance({ id: "kid", name: "小诗人", extends: "poet" }, () => parent).motion, "brush");
  assert.equal(resolveRoleInheritance({ id: "kid", name: "小诗人", extends: "poet", motion: "still" }, () => parent).motion, "still");
});

test("role motion: null clears a saved preset back to the built-in default", (t) => {
  const { home, dir } = fixture(t);
  saveEditableRole(dir, home, basic("poet", { motion: "ink" }));
  const { raw } = saveEditableRole(dir, home, { motion: null }, { id: "poet" });
  assert.equal("motion" in raw, false);
  assert.equal("motion" in saveEditableRole(dir, home, basic("poet2", { motion: null })).raw, false);
});

test("role motion: per-state custom overrides are validated, cleared by null, and mirror the web lists", (t) => {
  const { home, dir } = fixture(t);
  const { raw } = saveEditableRole(dir, home, basic("poet", { motion: "ink", motionStates: { streaming: "unroll", done: "seal" } }));
  assert.deepEqual(raw.motionStates, { streaming: "unroll", done: "seal" });
  for (const motionStates of [{ streaming: "spin" }, { dancing: "ink" }, "ink", []]) assert.throws(() => saveEditableRole(dir, home, basic("poet9", { motionStates })), /motionStates/);
  assert.equal("motionStates" in saveEditableRole(dir, home, { motionStates: null }, { id: "poet" }).raw, false);
});

test("role motion: a Markdown (Deva) card carries motion in its front matter; unknown presets are dropped", () => {
  assert.equal(importDevaMarkdownCard("---\nname: 诗人\nmotion: scroll\n---\n你是诗人。").motion, "scroll");
  assert.equal(importDevaMarkdownCard("---\nname: 诗人\nmotion: spin\n---\n你是诗人。").motion, undefined);
});

test("role motion: a SillyTavern card keeps motion under data.extensions.crane; other extensions and getters are ignored", () => {
  const card = (extensions: unknown) => ({ spec: "chara_card_v2", spec_version: "2.0", data: { name: "诗人", description: "你是诗人。", extensions } });
  assert.equal(importCharacterCard(card({ crane: { motion: "ink" }, other: { x: 1 } })).motion, "ink");
  assert.equal(importCharacterCard(card({ crane: { motion: "spin" } })).motion, undefined);
  let touched = false;
  const sneaky = { crane: {} };
  Object.defineProperty(sneaky.crane, "motion", { enumerable: true, get() { touched = true; return "ink"; } });
  assert.equal(importCharacterCard(card(sneaky)).motion, undefined);
  assert.equal(touched, false);
});
