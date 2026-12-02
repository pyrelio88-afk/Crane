import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, symlinkSync, linkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Crane } from "../src/engine.ts";
import { splitFrontmatter } from "../src/frontmatter.ts";
import { scanSkills, skillDirs, parseAllowedTools, intersectLimits, withinLimit } from "../src/skills.ts";
import { loadInstructions } from "../src/instructions.ts";
import { fakeModel, tempHome } from "./helpers.ts";

process.env.SK_KEY = "sk-skill";
const writeSkill = (root: string, folder: string, fm: string, body = "Body of " + folder) => {
  mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, folder, "SKILL.md"), `---\n${fm}\n---\n${body}\n`);
};

test("front matter subset: scalars, quotes, block scalars, lists, nested maps, comments", () => {
  const { data, body } = splitFrontmatter([
    "---",
    "name: pdf-tools",
    'description: "Extract text: from PDFs"',
    "summary: >",
    "  folded line one",
    "  line two",
    "notes: |",
    "  keep",
    "  lines",
    "allowed-tools: Bash(git:*) Read  # comment",
    "tags: [a, 'b c']",
    "list:",
    "  - x",
    "  - \"y\"",
    "metadata:",
    "  author: me",
    "  version: \"1.0\"",
    "disable-model-invocation: true",
    "---",
    "# Title",
  ].join("\n"));
  assert.equal(data.name, "pdf-tools");
  assert.equal(data.description, "Extract text: from PDFs");
  assert.equal(data.summary, "folded line one line two");
  assert.equal(data.notes, "keep\nlines");
  assert.equal(data["allowed-tools"], "Bash(git:*) Read");
  assert.deepEqual(data.tags, ["a", "b c"]);
  assert.deepEqual(data.list, ["x", "y"]);
  assert.deepEqual(data.metadata, { author: "me", version: "1.0" });
  assert.equal(data["disable-model-invocation"], true);
  assert.equal(body, "# Title");
  assert.equal(splitFrontmatter("no front matter").hasFrontmatter, false);
});

test("skill scan: role dir shadows ~/.crane, ~/.claude and ~/.agents; invalid skills are reported, not loaded", () => {
  const home = mkdtempSync(join(tmpdir(), "crane-sk-"));
  const user = mkdtempSync(join(tmpdir(), "crane-user-"));
  writeSkill(join(home, "roles", "r", "skills"), "deploy", "name: deploy\ndescription: role version");
  writeSkill(join(home, "skills"), "deploy", "name: deploy\ndescription: global version");
  writeSkill(join(home, "skills"), "notes", "name: notes\ndescription: take notes");
  writeSkill(join(user, ".claude", "skills"), "claude-one", "name: claude-one\ndescription: from claude\nallowed-tools: Read, Grep");
  writeSkill(join(user, ".agents", "skills"), "agents-one", "name: agents-one\ndescription: from agents");
  writeSkill(join(user, ".agents", "skills"), "broken", "name: broken");
  writeSkill(join(user, ".agents", "skills"), "Bad Name", "name: Bad Name\ndescription: x");
  const { skills, errors } = scanSkills(skillDirs({ home, roleId: "r", userHome: user }));
  assert.deepEqual(skills.map((s) => `${s.name}:${s.source}`), ["deploy:role", "notes:crane", "claude-one:claude", "agents-one:agents"]);
  assert.equal(skills[0].description, "role version");
  assert.deepEqual(skills[2].allowedTools, ["Read", "Grep"]);
  assert.equal(errors.length, 2);
  assert.ok(errors.some((e) => /description is required/.test(e)));
  assert.ok(skills.every((s) => /^[0-9a-f]{64}$/.test(s.hash)));
});

test("allowed-tools only narrows: parsing, intersection and matching", () => {
  const a = parseAllowedTools(["Bash(git:*)", "Read", "mcp__gh__list"]);
  assert.deepEqual([...a.entries()], [["bash", ["git*"]], ["read_file", null], ["mcp__gh__list", null]]);
  const b = parseAllowedTools(["Bash", "Grep"]);
  const both = intersectLimits(a, b);
  assert.deepEqual([...both.entries()], [["bash", ["git*"]]]);
  assert.equal(withinLimit(a, "bash", ["git status", "git log"], false), true);
  assert.equal(withinLimit(a, "bash", ["git status", "rm -rf x"], false), false);
  assert.equal(withinLimit(a, "write_file", ["x"], true), false);
});

test("skills end to end: descriptions in the prompt, body on demand, turn-scoped narrowing that never grants", async () => {
  const model = await fakeModel([
    { tools: [{ name: "skill", args: { name: "git-helper" } }] },
    { tools: [{ name: "bash", args: { command: "git --version" } }, { name: "bash", args: { command: "ls" } }, { name: "write_file", args: { path: "x.txt", content: "x" } }, { name: "skill", args: { name: "git-helper", file: "references/cheats.md" } }, { name: "skill", args: { name: "git-helper", file: "../../../etc/passwd" } }] },
    { text: "turn one done" },
    { tools: [{ name: "write_file", args: { path: "x.txt", content: "x" } }] },
    { text: "turn two done" },
  ]);
  const { home, rolesDir } = tempHome([{
    id: "r", name: "R", persona: "p", runtime: "agent", tools: ["bash", "write_file", "read_file"],
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "SK_KEY" }],
    permissions: { write: "allow", exec: "ask" },
  }]);
  const user = mkdtempSync(join(tmpdir(), "crane-user-"));
  writeSkill(join(home, "skills"), "git-helper", "name: git-helper\ndescription: Use for git questions.\nallowed-tools: Bash(git:*) Read", "SECRET-BODY: always run git status first.");
  mkdirSync(join(home, "skills", "git-helper", "references"), { recursive: true });
  writeFileSync(join(home, "skills", "git-helper", "references", "cheats.md"), "git log --oneline");
  writeSkill(join(home, "skills"), "hidden", "name: hidden\ndescription: user-only\ndisable-model-invocation: true");
  const crane = new Crane({ home, rolesDir, userHome: user });
  const asked: string[] = [];
  await crane.send("r", "s", "how is git?", { approve: async (c) => { asked.push(String(c.args.command)); return true; } });

  const sys = model.requests[0].body.messages[0].content;
  assert.match(sys, /## Skills[\s\S]*- git-helper: Use for git questions\./);
  assert.ok(!sys.includes("SECRET-BODY"), "body is not in the prompt");
  assert.ok(!sys.includes("hidden"), "disable-model-invocation skills are not listed");
  assert.ok(model.requests[0].body.tools.some((t: any) => t.function.name === "skill"));

  const res = crane.session("r", "s").all().filter((e: any) => e.type === "tool_result") as any[];
  assert.match(res[0].output, /# Skill: git-helper[\s\S]*limits your tools[\s\S]*SECRET-BODY/);
  assert.deepEqual(asked, ["git --version"], "allowed-tools did not pre-approve: exec still asked");
  assert.match(res[2].output, /skill git-helper limits this turn to: bash\(git\*\), read_file/);
  assert.match(res[3].output, /skill git-helper limits this turn/);
  assert.equal(res[4].output, "git log --oneline");
  assert.match(res[5].output, /escapes the skill folder/);
  const loaded = crane.session("r", "s").all().find((e: any) => e.type === "skill_loaded") as any;
  assert.match(loaded.hash, /^[0-9a-f]{64}$/);

  // next turn: the narrowing is gone (write_file allowed by the role again)
  await crane.send("r", "s", "now write");
  const last = crane.session("r", "s").all().filter((e: any) => e.type === "tool_result").at(-1) as any;
  assert.match(last.output, /^wrote x\.txt/);
  await model.close();
});

test("skill files are tracked by hash: a changed SKILL.md is flagged until acknowledged", () => {
  const { home, rolesDir } = tempHome([{ id: "r", name: "R", persona: "p", runtime: "agent", accounts: [{ id: "a", provider: "openai", model: "m" }] }]);
  const user = mkdtempSync(join(tmpdir(), "crane-user-"));
  writeSkill(join(home, "skills"), "s1", "name: s1\ndescription: one");
  const crane = new Crane({ home, rolesDir, userHome: user });
  const a = crane.agent("r");
  assert.equal(a.skillList()[0].changed, undefined);
  writeSkill(join(home, "skills"), "s1", "name: s1\ndescription: one (edited)");
  const changed = a.skillList()[0];
  assert.ok(changed.changed?.since, "flagged as changed");
  assert.equal(changed.description, "one (edited)");
  a.skills.acknowledge("s1");
  assert.equal(a.skillList()[0].changed, undefined);
  // roles can restrict which skills they see
  const only = new Crane({ home, rolesDir, userHome: user });
  only.agent("r").role.skills = [];
  assert.ok(!only.agent("r").tools.some((t) => t.name === "skill"));
});

test("project instructions: global dir, then project root down to the working dir; 32 KiB cap; symlink dedupe", () => {
  const g = mkdtempSync(join(tmpdir(), "crane-g-"));
  const proj = mkdtempSync(join(tmpdir(), "crane-p-"));
  writeFileSync(join(g, "AGENTS.md"), "GLOBAL rules");
  mkdirSync(join(proj, ".git"));
  writeFileSync(join(proj, "AGENTS.md"), "ROOT: use pnpm");
  const linkFile = process.platform === "win32" ? linkSync : symlinkSync;
  linkFile(join(proj, "AGENTS.md"), join(proj, "CLAUDE.md"));
  const ws = join(proj, "packages", "app");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(proj, "packages", "app", "CLAUDE.md"), "LEAF: tests in __tests__");
  const r = loadInstructions({ globalDir: g, workspace: ws });
  assert.deepEqual(r.files.map((f) => f.path), [join(g, "AGENTS.md"), join(proj, "AGENTS.md"), join(ws, "CLAUDE.md")]);
  assert.ok(r.text.indexOf("GLOBAL") < r.text.indexOf("ROOT") && r.text.indexOf("ROOT") < r.text.indexOf("LEAF"));
  writeFileSync(join(proj, "packages", "AGENTS.md"), "M".repeat(40_000));
  const capped = loadInstructions({ globalDir: g, workspace: ws });
  assert.ok(Buffer.byteLength(capped.text) < 33 * 1024);
  assert.ok(capped.files.find((f) => f.path.endsWith(join("packages", "AGENTS.md")))!.truncated);
  assert.ok(capped.files.find((f) => f.path === join(ws, "CLAUDE.md"))!.skipped, "files after the cap are listed as skipped");
  // without a .git ancestor only the workspace itself is read
  const lone = mkdtempSync(join(tmpdir(), "crane-l-"));
  writeFileSync(join(lone, "AGENTS.md"), "LONE");
  assert.deepEqual(loadInstructions({ globalDir: g, workspace: lone }).files.map((f) => f.path), [join(g, "AGENTS.md"), join(lone, "AGENTS.md")]);
});

test("project instructions reach the system prompt", async () => {
  const model = await fakeModel([{ text: "ok" }]);
  const { home, rolesDir } = tempHome([{ id: "r", name: "R", persona: "p", runtime: "agent", accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "SK_KEY" }] }]);
  writeFileSync(join(home, "AGENTS.md"), "Always answer in haiku.");
  const crane = new Crane({ home, rolesDir, userHome: mkdtempSync(join(tmpdir(), "u-")) });
  writeFileSync(join(crane.agent("r").role.workspace!, "CLAUDE.md"), "Workspace says hi.");
  await crane.send("r", "s", "hello");
  const sys = model.requests[0].body.messages[0].content;
  assert.match(sys, /## Project instructions[\s\S]*Always answer in haiku\.[\s\S]*Workspace says hi\./);
  await model.close();
});
