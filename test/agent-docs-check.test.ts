// scripts/check-agent-docs.mjs (run by `npm run lint`): which tokens count as repo-path citations.
// Each case builds a throwaway repo, so the check is exercised on violations, not only on the clean tree.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
// @ts-ignore
import { checkAgentDocs } from "../scripts/check-agent-docs.mjs";

const ROOT = join(import.meta.dirname, "..");

function repo(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "crane-agent-docs-"));
  for (const [p, body] of Object.entries({ "src/vault.ts": "", "ui/src/lib/attention.ts": "", "docs/x.md": "", ...files })) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), body);
  }
  return root;
}
const errorsFor = (files: Record<string, string>) => {
  const root = repo(files);
  try { return (checkAgentDocs(root) as { errors: string[] }).errors; } finally { rmSync(root, { recursive: true, force: true }); }
};

test("the real repo passes", () => {
  assert.deepEqual(checkAgentDocs(ROOT).errors, []);
});

test("not citations: code blocks, URLs, packages, owner/repo, MIME, placeholders, shorthand of real files", () => {
  const agents = [
    "Code `src/vault.ts:12`, shorthand `vault.ts` and `lib/attention.ts`, dir `ui/src/`, link [doc](docs/x.md).",
    "Not paths: `https://example.com/a/b.ts` `@xterm/addon-fit` `guanmo-ai/ui-moments` `application/json` `origin/main`",
    "`0/N` `QuotaStore.refresh/wait` `src/<name>.ts` `{base}/models` `$CRANE_USER_HOME/accounts.json` `~/.crane/x.json` `/tmp/a.ts` `src/**/*.ts` [web](https://x.dev/y.md) [here](#anchor)",
    "```bash",
    "cat src/deleted.ts `src/also-deleted-in-example.ts`",
    "```",
  ].join("\n");
  assert.deepEqual(errorsFor({ "AGENTS.md": agents }), []);
});

test("violations fail: stale rooted path, stale directory, deleted file by name, broken link, bad relative path", () => {
  const errs = errorsFor({
    "AGENTS.md": "See `src/subscriptions.ts` and `ui/src/gone/`.\nOld `BotMotionAvatar.tsx`.\n[x](docs/missing.md)\n",
    "docs/agents/pool.md": "Read `../../src/vault.ts` (ok) and `../nope.md`.\n",
  });
  assert.equal(errs.length, 5, errs.join("\n"));
  assert.match(errs[0], /^AGENTS\.md:1: cites `src\/subscriptions\.ts`/);
  assert.match(errs[1], /`ui\/src\/gone\/`/);
  assert.match(errs[2], /^AGENTS\.md:2: cites `BotMotionAvatar\.tsx`, which matches no file/);
  assert.match(errs[3], /^AGENTS\.md:3: cites `docs\/missing\.md`/);
  assert.match(errs[4], /^docs\/agents\/pool\.md:1: cites `\.\.\/nope\.md`, which relative path resolves to docs\/nope\.md/);
});

test("other agent instruction files are in scope when present; budget is enforced", () => {
  const errs = errorsFor({ "AGENTS.md": "x".repeat(2049), "CLAUDE.md": "`src/old.ts`", ".github/copilot-instructions.md": "`test/old.test.ts`" });
  assert.ok(errs.some((e) => /AGENTS\.md is 2049 bytes; budget is 2048/.test(e)), errs.join("\n"));
  assert.ok(errs.some((e) => e.startsWith("CLAUDE.md:1: cites `src/old.ts`")), errs.join("\n"));
  assert.ok(errs.some((e) => e.startsWith(".github/copilot-instructions.md:1:")), errs.join("\n"));
  assert.deepEqual(errorsFor({}), ["AGENTS.md is missing"]);
});

test("scoped instructions and project rule and skill files check citations; ordinary and generated files do not", () => {
  const sourceFiles = [
    "packages/client/AGENTS.md",
    "packages/client/AGENTS.override.md",
    ".cursor/rules/source.mdc",
    ".cursor/rules/nested/source.md",
    ".agents/skills/format/SKILL.md",
    "skills/format/SKILL.md",
  ];
  const ignored = [
    "docs/product/README.md",
    "examples/SKILL.md",
    "packages/client/dist/AGENTS.md",
    "packages/client/node_modules/example/AGENTS.md",
    "desktop/tauri/src-tauri/gen/nested/AGENTS.md",
  ];
  const docs = Object.fromEntries([...sourceFiles, ...ignored].map((path) => [path, "See `src/gone.ts`."]));
  docs["packages/client/AGENTS.md"] = "[valid](../../src/vault.ts)\n[broken](../../src/gone.ts)\n";
  const errors = errorsFor({ "AGENTS.md": "Root", ...docs });
  assert.deepEqual(errors.map((line) => line.split(":")[0]), sourceFiles.sort());
  assert.ok(errors.some((line) => line.startsWith("packages/client/AGENTS.md:2:")));
});

test("fenced examples remain inert until a matching closing fence", () => {
  const doc = [
    "~~~~text", "~~~", "See `src/not-a-citation.ts`.", "```ts", "See `src/not-a-citation.ts`.", "~~~~",
    "See `src/real-missing.ts`.",
  ].join("\r\n");
  const errors = errorsFor({ "AGENTS.md": "Root", ".cursor/rules/example.mdc": doc });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^\.cursor\/rules\/example\.mdc:7:/);
});

test("symlinked instruction files and directories are not scanned, even at the root", {
  skip: process.platform === "win32" && !process.env.CI,
}, () => {
  const root = repo({ "nested/README.md": "" });
  const external = repo({ "AGENTS.md": "See `src/nonexistent.ts`." });
  try {
    symlinkSync(join(external, "AGENTS.md"), join(root, "AGENTS.md"), "file");
    symlinkSync(join(external, "AGENTS.md"), join(root, "nested", "AGENTS.md"), "file");
    symlinkSync(external, join(root, "link"), "dir");
    assert.deepEqual(checkAgentDocs(root).errors, ["AGENTS.md is missing"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(external, { recursive: true, force: true });
  }
});
