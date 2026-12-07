import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tempHome } from "./helpers.ts";
import { EgoSpaces, egoStatus, parseEgoOutput, resetEgoStatus, spaceName } from "../src/ego.ts";
import { browser, resetEgoCache, spacePrelude } from "../src/tools/browser.ts";

test("ego lite: one Space per conversation, resumed by its id; hand-off is surfaced", async (t) => {
  const { home } = tempHome([]);
  const fake = join(home, "ego-browser.mjs");
  writeFileSync(fake, `
import { readFileSync } from 'node:fs';
if (process.argv[2] === '--version') { console.log('ego-browser 0.6.3'); process.exit(0); }
if (process.argv[2] === 'skill') { console.log('guide\\n[ego-browser:skill] end of guide'); process.exit(0); }
const script = readFileSync(0, 'utf8');
console.log(script.split('\\n')[0]);
if (script.includes('handOff')) console.log("{ url: 'https://1.1.1.1/login', title: 'Log in' }");
else console.log("{ taskSpaceId: 41, page: 'p1' }\\n{ title: 'Example Domain', url: 'https://1.1.1.1/' }");
`);
  const previous = process.env.CRANE_EGO_BROWSER;
  t.after(() => { if (previous === undefined) delete process.env.CRANE_EGO_BROWSER; else process.env.CRANE_EGO_BROWSER = previous; resetEgoCache(); resetEgoStatus(); });
  process.env.CRANE_EGO_BROWSER = fake; resetEgoCache(); resetEgoStatus();

  const spaces = new EgoSpaces(home);
  const name = spaceName("码匠", "s-20261117-3f9a");
  assert.equal(name, "Crane · 码匠 · 3f9a");
  const ctx: any = { workspace: home, roleId: "coder", ego: { spaces, key: "coder/s1", name } };

  const first = await browser.run({ script: "const task = await taskSpace(CRANE_SPACE);\nawait task.page('p1').goto('https://1.1.1.1');" }, ctx);
  assert.match(first, /const CRANE_SPACE = "Crane · 码匠 · 3f9a";/);   // new conversation: create by name
  assert.match(first, /\[crane:space 41\]/);
  const s = spaces.get("coder/s1")!;
  assert.equal(s.spaceId, 41); assert.equal(s.title, "Example Domain"); assert.deepEqual(s.pages, ["p1"]);

  const second = await browser.run({ script: "const task = await taskSpace(CRANE_SPACE);\nawait task.handOff();" }, ctx);
  assert.match(second, /const CRANE_SPACE = 41;/);                    // same conversation: resume by id
  assert.match(second, /\[crane:handoff\]/);
  assert.equal(spaces.get("coder/s1")!.handoff, true);
  spaces.resume("coder/s1");
  assert.equal(spaces.get("coder/s1")!.handoff, false);

  // The usage guide is cached per binary.
  assert.match(await browser.run({ args: "skill" }, ctx), /end of guide/);
  writeFileSync(fake, "console.log(process.argv[2] === '--version' ? '0.6.3' : 'changed');");
  assert.match(await browser.run({ args: "skill" }, ctx), /end of guide/);

  // Status: installed, version, shared skill under ~/.agents/skills.
  mkdirSync(join(home, ".agents", "skills", "ego-browser"), { recursive: true });
  writeFileSync(join(home, ".agents", "skills", "ego-browser", "SKILL.md"), "---\nname: ego-browser\ndescription: x\n---\n");
  const st = egoStatus(home, 0);
  assert.equal(st.installed, true); assert.equal(st.version, "0.6.3"); assert.equal(st.skill, true);

  assert.equal(spacePrelude(undefined), "");
  assert.equal(parseEgoOutput("await task.handOff()").handoff, true);
  delete process.env.CRANE_EGO_BROWSER; resetEgoCache(); resetEgoStatus();
});

test("browser permission resource names the page a script opens", async () => {
  const { resourceOf } = await import("../src/permissions.ts") as any;
  if (typeof resourceOf !== "function") return;
  const res = resourceOf({ name: "browser" }, { args: { script: "await page.goto('https://example.com/a')" } }, "/w");
  assert.deepEqual(res, ["nodejs https://example.com/a"]);
});
