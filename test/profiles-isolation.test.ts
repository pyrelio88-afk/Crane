import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  discoverExistingT3AntigravityInstances,
  linkSharedCliConfig,
  provisionCliProfile,
  resolveAntigravityBinary,
  syncClaudeMcpServers,
  syncCodexMcpConfig,
} from "../src/profiles.ts";
import { agentDef, profileEnv, resolveAgentCommand } from "../src/runtimes/catalog.ts";

function makeTempDir(t: any, prefix = "crane-prof-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

test("provisionCliProfile sets vendor-specific env vars and NEVER overrides HOME or USERPROFILE", (t) => {
  const root = makeTempDir(t);
  const craneHome = join(root, "crane");
  const userHome = join(root, "user");
  mkdirSync(userHome, { recursive: true });

  const claude = provisionCliProfile({ home: craneHome, userHome, agent: "claude-code", instanceId: "work-claude" });
  assert.deepEqual(claude.env, { CLAUDE_CONFIG_DIR: claude.profileDir });
  assert.equal("HOME" in claude.env, false);
  assert.equal("USERPROFILE" in claude.env, false);
  assert.deepEqual(claude.args, []);

  const codex = provisionCliProfile({ home: craneHome, userHome, agent: "codex", instanceId: "work-codex" });
  assert.deepEqual(codex.env, { CODEX_HOME: codex.profileDir });
  assert.equal("HOME" in codex.env, false);
  assert.equal("USERPROFILE" in codex.env, false);

  const gemini = provisionCliProfile({ home: craneHome, userHome, agent: "gemini", instanceId: "work-gemini" });
  assert.deepEqual(gemini.env, { GEMINI_CLI_HOME: gemini.profileDir });
  assert.equal("HOME" in gemini.env, false);
  assert.equal("USERPROFILE" in gemini.env, false);

  const copilot = provisionCliProfile({ home: craneHome, userHome, agent: "copilot", instanceId: "work-copilot" });
  assert.deepEqual(copilot.env, { COPILOT_HOME: copilot.profileDir });
  assert.equal("HOME" in copilot.env, false);
  assert.equal("USERPROFILE" in copilot.env, false);

  const agy = provisionCliProfile({ home: craneHome, userHome, agent: "antigravity", instanceId: "agy-2" });
  assert.deepEqual(agy.env, {});
  assert.deepEqual(agy.args, ["acp", "--gemini-dir", agy.profileDir, "--app-data-dir", "antigravity-acp"]);
  assert.deepEqual(profileEnv(agentDef("antigravity")!, agy.profileDir), {});
  assert.deepEqual(profileEnv(agentDef("acp")!, "/tmp/custom"), {});
});

test("provisionCliProfile rejects invalid ids and escaping profileDirs", (t) => {
  const root = makeTempDir(t);
  assert.throws(() => provisionCliProfile({ home: root, agent: "codex", instanceId: "../escape" }), /Invalid instanceId/);
  assert.throws(() => provisionCliProfile({ home: root, agent: "codex", instanceId: "ok", profileDir: "../../escape" }), /escapes profiles directory/);
  assert.throws(() => provisionCliProfile({ home: root, agent: "codex", instanceId: "ok", profileDir: "$HOME/bad" }), /without quotes/);
});

test("linkSharedCliConfig creates Junctions/symlinks for shared dirs, hardlinks/copies shared files, and never copies credentials", (t) => {
  const root = makeTempDir(t);
  const userHome = join(root, "user");
  const craneHome = join(root, "crane");

  // Seed ~/.claude with shared config + secret credential files
  const primaryClaude = join(userHome, ".claude");
  mkdirSync(join(primaryClaude, "skills", "refactor"), { recursive: true });
  mkdirSync(join(primaryClaude, "plugins"), { recursive: true });
  mkdirSync(join(primaryClaude, "projects"), { recursive: true });
  mkdirSync(join(primaryClaude, "rules"), { recursive: true });
  writeFileSync(join(primaryClaude, "skills", "refactor", "SKILL.md"), "# Refactor Skill\n");
  writeFileSync(join(primaryClaude, "plugins", "installed.json"), '{"v":1}');
  writeFileSync(join(primaryClaude, "CLAUDE.md"), "# Global Claude Rules\n");
  writeFileSync(join(primaryClaude, "settings.json"), '{"theme":"paper"}\n');
  writeFileSync(join(primaryClaude, ".credentials.json"), '{"claudeAiOauth":{"accessToken":"secret-tok"}}');
  writeFileSync(join(primaryClaude, "auth.json"), '{"token":"must-not-copy"}');

  const res1 = provisionCliProfile({ home: craneHome, userHome, agent: "claude-code", instanceId: "claude-alt" });
  for (const d of ["skills", "plugins", "projects", "rules"]) {
    const p = join(res1.profileDir, d);
    assert.ok(lstatSync(p).isSymbolicLink(), `${d} must be a junction/symlink`);
  }
  assert.equal(readFileSync(join(res1.profileDir, "skills", "refactor", "SKILL.md"), "utf8"), "# Refactor Skill\n");
  assert.equal(readFileSync(join(res1.profileDir, "CLAUDE.md"), "utf8"), "# Global Claude Rules\n");
  assert.equal(readFileSync(join(res1.profileDir, "settings.json"), "utf8"), '{"theme":"paper"}\n');
  assert.equal(statSync(join(res1.profileDir, "CLAUDE.md")).ino, statSync(join(primaryClaude, "CLAUDE.md")).ino, "same-volume file uses hardlink");
  assert.equal(existsSync(join(res1.profileDir, ".credentials.json")), false, "credentials are never linked");
  assert.equal(existsSync(join(res1.profileDir, "auth.json")), false, "auth.json is never linked");

  // Idempotent second run reports already_linked
  const again = linkSharedCliConfig({ agent: "claude-code", profileDir: res1.profileDir, userHome });
  for (const item of again.items.filter((i) => i.status !== "skipped_missing")) {
    assert.equal(item.status, "already_linked", `${item.name} should be idempotent`);
  }

  // Codex linking + MCP TOML sync
  const primaryCodex = join(userHome, ".codex");
  mkdirSync(join(primaryCodex, "skills", "tdd"), { recursive: true });
  mkdirSync(join(primaryCodex, "prompts"), { recursive: true });
  mkdirSync(join(primaryCodex, "rules"), { recursive: true });
  writeFileSync(join(primaryCodex, "AGENTS.md"), "# Shared Codex Agents\n");
  writeFileSync(join(primaryCodex, "instructions.md"), "# Shared Instructions\n");
  writeFileSync(join(primaryCodex, "auth.json"), '{"OPENAI_API_KEY":"sk-secret"}');
  writeFileSync(join(primaryCodex, "config.toml"), [
    'model = "gpt-5-primary"',
    'note = """',
    "[mcp_servers.fake_inside_multiline_string]",
    '"""',
    "",
    "[mcp_servers.context7]",
    'command = "npx"',
    'args = ["-y", "@upstash/context7-mcp"]',
    "",
    "[mcp_servers.context7.env]",
    'LOG_LEVEL = "info"',
    "",
    '[projects."/primary/repo"]',
    'trust_level = "trusted"',
    "",
  ].join("\n"));

  const targetCodexDir = join(craneHome, "profiles", "codex", "codex-alt");
  mkdirSync(targetCodexDir, { recursive: true });
  writeFileSync(join(targetCodexDir, "config.toml"), [
    'model = "o3-work"',
    "",
    "[mcp_servers.custom_local]",
    'command = "node"',
    "",
  ].join("\n"));

  const codexRes = provisionCliProfile({
    home: craneHome,
    userHome,
    agent: "codex",
    instanceId: "codex-alt",
    profileDir: targetCodexDir,
  });
  assert.ok(lstatSync(join(codexRes.profileDir, "skills")).isSymbolicLink());
  assert.ok(lstatSync(join(codexRes.profileDir, "prompts")).isSymbolicLink());
  assert.ok(lstatSync(join(codexRes.profileDir, "rules")).isSymbolicLink());
  assert.equal(readFileSync(join(codexRes.profileDir, "AGENTS.md"), "utf8"), "# Shared Codex Agents\n");
  assert.equal(readFileSync(join(codexRes.profileDir, "instructions.md"), "utf8"), "# Shared Instructions\n");
  assert.equal(existsSync(join(codexRes.profileDir, "auth.json")), false, "Codex auth.json must remain isolated");

  const mergedToml = readFileSync(join(codexRes.profileDir, "config.toml"), "utf8");
  assert.match(mergedToml, /model = "o3-work"/, "target preamble kept");
  assert.doesNotMatch(mergedToml, /gpt-5-primary/, "primary top-level model not copied");
  assert.doesNotMatch(mergedToml, /\/primary\/repo/, "primary non-mcp section not copied");
  assert.doesNotMatch(mergedToml, /fake_inside_multiline_string/, "multiline string text not misparsed as section");
  assert.match(mergedToml, /\[mcp_servers\.custom_local\]/, "target custom mcp server preserved");
  assert.match(mergedToml, /\[mcp_servers\.context7\]/, "primary mcp server synced");
  assert.match(mergedToml, /\[mcp_servers\.context7\.env\]/, "primary mcp subtable synced");
});

test("syncClaudeMcpServers merges ONLY mcpServers and strictly preserves oauthAccount and userID", (t) => {
  const root = makeTempDir(t);
  const primary = join(root, "primary.claude.json");
  const target = join(root, "target.claude.json");

  writeFileSync(primary, JSON.stringify({
    oauthAccount: { emailAddress: "main@example.test", accountUuid: "uuid-main" },
    userID: "user-main-999",
    anonymousId: "anon-main",
    numStartups: 99,
    mcpServers: {
      context7: { command: "npx", args: ["-y", "@upstash/context7-mcp"] },
      shared: { command: "updated-cmd", args: ["--fast"] },
      __proto__: { command: "evil" },
    },
  }));

  writeFileSync(target, JSON.stringify({
    oauthAccount: { emailAddress: "sub@example.test", accountUuid: "uuid-sub" },
    userID: "user-sub-111",
    numStartups: 3,
    mcpServers: {
      workOnly: { command: "uvx", args: ["work-mcp"] },
      shared: { command: "old-cmd" },
    },
  }));

  const r = syncClaudeMcpServers(primary, target);
  assert.equal(r.merged, 2);
  assert.deepEqual(r.added, ["context7"]);
  assert.deepEqual(r.updated, ["shared"]);

  const out = JSON.parse(readFileSync(target, "utf8"));
  assert.deepEqual(out.oauthAccount, { emailAddress: "sub@example.test", accountUuid: "uuid-sub" });
  assert.equal(out.userID, "user-sub-111");
  assert.equal(out.numStartups, 3);
  assert.equal(out.anonymousId, undefined);
  assert.deepEqual(Object.keys(out.mcpServers).sort(), ["context7", "shared", "workOnly"]);
  assert.equal(out.mcpServers.shared.command, "updated-cmd");
  assert.equal(out.mcpServers.workOnly.command, "uvx");

  // Missing primary skips cleanly; corrupt target fails closed without wiping target
  assert.equal(syncClaudeMcpServers(join(root, "missing.json"), target).skipped, true);
  const corrupt = join(root, "corrupt.json");
  writeFileSync(corrupt, "{bad json");
  assert.throws(() => syncClaudeMcpServers(primary, corrupt), /corrupt/);
  assert.equal(readFileSync(corrupt, "utf8"), "{bad json");

  // syncCodexMcpConfig skips missing primary cleanly
  assert.equal(syncCodexMcpConfig(join(root, "missing.toml"), join(root, "target.toml")).skipped, true);
});

test("discoverExistingT3AntigravityInstances and resolveAntigravityBinary scan read-only without reading token bytes", (t) => {
  const root = makeTempDir(t);
  const userHome = join(root, "user");
  const craneHome = join(userHome, ".crane");
  const t3Dir = join(userHome, ".t3");
  const platKey = `${process.platform}-${process.arch}`;
  const exeName = process.platform === "win32" ? "agy.exe" : "agy";

  // 1. Seed T3 managed binary
  const t3VerDir = join(t3Dir, "tools", "antigravity-acp", platKey, "versions", "rel-t3");
  mkdirSync(t3VerDir, { recursive: true });
  const t3Bin = join(t3VerDir, exeName);
  writeFileSync(t3Bin, "fake-t3-binary");
  writeFileSync(join(t3VerDir, ".install-complete.json"), JSON.stringify({ releaseId: "rel-t3", version: "1.5.15" }));
  writeFileSync(join(t3Dir, "tools", "antigravity-acp", platKey, "active.json"), JSON.stringify({ releaseId: "rel-t3" }));

  // 2. Seed T3 settings.json with 2 instances (hashed dir + explicit geminiDir) and token artifacts
  const hashMain = createHash("sha256").update("antigravity").digest("hex");
  const mainProfile = join(t3Dir, "userdata", "providers", "antigravity", hashMain);
  const altProfile = join(root, "custom-agy-profile");
  mkdirSync(join(mainProfile, "antigravity-acp"), { recursive: true });
  mkdirSync(join(altProfile, "antigravity-acp"), { recursive: true });
  writeFileSync(join(mainProfile, "antigravity-acp", "antigravity-oauth-token"), "ya29.SECRET-MUST-NOT-LEAK");

  mkdirSync(join(t3Dir, "userdata"), { recursive: true });
  writeFileSync(join(t3Dir, "userdata", "settings.json"), JSON.stringify({
    providerInstances: {
      antigravity: { driver: "antigravity", displayName: "Antigravity Main", enabled: true, config: { authMethod: "oauth-personal" } },
      "antigravity-alt": { driver: "antigravity", displayName: "Antigravity Alt", enabled: false, config: { geminiDir: altProfile } },
      "codex-other": { driver: "codex", displayName: "Codex", enabled: true, config: {} },
    },
  }));

  const disc = discoverExistingT3AntigravityInstances({ t3Dir, userHome });
  assert.equal(disc.binaryPath, t3Bin);
  assert.equal(disc.binaryVersion, "1.5.15");
  assert.equal(disc.instances.length, 2);
  assert.equal(JSON.stringify(disc).includes("ya29.SECRET"), false, "token bytes are never read or returned");

  const dMain = disc.instances.find((x) => x.id === "antigravity")!;
  assert.equal(dMain.profileDir, mainProfile);
  assert.equal(dMain.profileExists, true);
  assert.equal(dMain.hasAuthArtifact, true);
  assert.equal(dMain.enabled, true);

  const dAlt = disc.instances.find((x) => x.id === "antigravity-alt")!;
  assert.equal(dAlt.profileDir, altProfile);
  assert.equal(dAlt.hasAuthArtifact, false);
  assert.equal(dAlt.enabled, false);

  // Precedence check: explicit > ~/.crane/tools > ~/.t3/tools > PATH
  const pathDir = join(root, "path-bin");
  mkdirSync(pathDir, { recursive: true });
  const pathBin = join(pathDir, exeName);
  writeFileSync(pathBin, "fake-path-binary");

  assert.equal(resolveAntigravityBinary({ craneHome, userHome, t3Dir, env: { PATH: pathDir } }), t3Bin, "~/.t3 beats PATH");

  const craneVerDir = join(craneHome, "tools", "antigravity-acp", platKey, "versions", "rel-crane");
  mkdirSync(craneVerDir, { recursive: true });
  const craneBin = join(craneVerDir, exeName);
  writeFileSync(craneBin, "fake-crane-binary");
  writeFileSync(join(craneHome, "tools", "antigravity-acp", platKey, "active.json"), JSON.stringify({ releaseId: "rel-crane" }));
  assert.equal(resolveAntigravityBinary({ craneHome, userHome, t3Dir, env: { PATH: pathDir } }), craneBin, "~/.crane beats ~/.t3");

  const explicitBin = join(root, "explicit-agy.exe");
  writeFileSync(explicitBin, "fake-explicit-binary");
  assert.equal(resolveAntigravityBinary({ explicitPath: explicitBin, craneHome, userHome, t3Dir, env: { PATH: pathDir } }), explicitBin, "explicit binaryPath wins");

  // Missing / corrupt T3 settings returns empty cleanly
  writeFileSync(join(t3Dir, "userdata", "settings.json"), "{corrupt");
  assert.equal(discoverExistingT3AntigravityInstances({ t3Dir, userHome }).instances.length, 0);
});

test("syncCodexMcpConfig handles whitespace-dotted headers and provisionCliProfile rejects '.'", (t) => {
  const root = makeTempDir(t);
  const home = join(root, "crane");
  assert.throws(() => provisionCliProfile({ home, agent: "codex", instanceId: "a", profileDir: "." }), /escapes profiles directory/);

  const primaryToml = join(root, "primary.toml");
  const targetToml = join(root, "target.toml");
  writeFileSync(primaryToml, [
    'model = "gpt-5-primary"',
    "",
    "[ mcp_servers . ctx7 ]",
    'command = "npx"',
    "",
    '[ "mcp_servers" . srv2 ]',
    'command = "uvx"',
    "",
  ].join("\n"));
  const res = syncCodexMcpConfig(primaryToml, targetToml);
  assert.equal(res.merged, 2);
  const out = readFileSync(targetToml, "utf8");
  assert.match(out, /\[ mcp_servers \. ctx7 \]/);
  assert.match(out, /\[ "mcp_servers" \. srv2 \]/);
  assert.doesNotMatch(out, /gpt-5-primary/);
});

test("resolveAgentCommand never hijacks explicit missing binaryPath with ~/.t3 Antigravity", (t) => {
  const root = makeTempDir(t);
  const userHome = join(root, "user");
  const craneHome = join(userHome, ".crane");
  const t3Dir = join(userHome, ".t3");
  const platKey = `${process.platform}-${process.arch}`;
  const exeName = process.platform === "win32" ? "agy.exe" : "agy";
  const t3VerDir = join(t3Dir, "tools", "antigravity-acp", platKey, "versions", "rel-t3");
  mkdirSync(t3VerDir, { recursive: true });
  writeFileSync(join(t3VerDir, exeName), "fake-t3-binary");
  writeFileSync(join(t3Dir, "tools", "antigravity-acp", platKey, "active.json"), JSON.stringify({ releaseId: "rel-t3" }));

  const missingClaude = join(root, "missing", "claude");
  assert.equal(
    resolveAgentCommand(agentDef("claude-code")!, { binaryPath: missingClaude }, { craneHome, userHome, t3Dir, env: {} }),
    missingClaude,
  );
  const missingAgy = join(root, "missing", "agy");
  assert.equal(
    resolveAgentCommand(agentDef("antigravity")!, { binaryPath: missingAgy }, { craneHome, userHome, t3Dir, env: {} }),
    missingAgy,
  );
});
