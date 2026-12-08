// UX 第 2 批 · 一键导入 Claude Code / Codex / CC Switch 已有配置：只读对方文件、导入前可预览、
// Key 只进 Crane 的 vault（不进预览、响应、审计和日志）。全部是合成 Key。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { parseCodexToml, previewLocalConfigs } from "../src/local-config-import.ts";
import { tempHome } from "./helpers.ts";

const CLAUDE_KEY = "sk-ant-synthetic-claude-0001";
const CODEX_KEY = "sk-synthetic-codex-bearer-0002";
const CC_CLAUDE_KEY = "sk-synthetic-ccswitch-claude-0003";
const CC_CODEX_KEY = "sk-synthetic-ccswitch-codex-0004";
const ALL_KEYS = [CLAUDE_KEY, CODEX_KEY, CC_CLAUDE_KEY, CC_CODEX_KEY];

function fixtureHome() {
  const user = mkdtempSync(join(tmpdir(), "crane-import-user-"));
  mkdirSync(join(user, ".claude"));
  writeFileSync(join(user, ".claude", "settings.json"), JSON.stringify({
    env: { ANTHROPIC_AUTH_TOKEN: CLAUDE_KEY, ANTHROPIC_BASE_URL: "https://claude-relay.example.test" }, model: "claude-sonnet-4-5", permissions: { allow: [] },
  }));
  mkdirSync(join(user, ".codex"));
  writeFileSync(join(user, ".codex", "config.toml"), [
    "# Codex", 'model_provider = "custom"', 'model = "gpt-5-codex"', "", "[model_providers.custom]", 'name = "custom"',
    'base_url = "https://codex-relay.example.test/v1"', 'wire_api = "responses"', `experimental_bearer_token = "${CODEX_KEY}"`, "",
    "[mcp_servers.fetch]", 'command = "uvx"', 'args = ["mcp-server-fetch"]',
  ].join("\n"));
  writeFileSync(join(user, ".codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: null, tokens: { access_token: "synthetic-oauth-not-imported" } }));
  mkdirSync(join(user, ".cc-switch"));
  const db = new DatabaseSync(join(user, ".cc-switch", "cc-switch.db"));
  db.exec("CREATE TABLE providers (id TEXT NOT NULL, app_type TEXT NOT NULL, name TEXT NOT NULL, settings_config TEXT NOT NULL, website_url TEXT, category TEXT, created_at INTEGER, sort_index INTEGER, notes TEXT, icon TEXT, icon_color TEXT, meta TEXT NOT NULL DEFAULT '{}', is_current BOOLEAN NOT NULL DEFAULT 0, in_failover_queue BOOLEAN NOT NULL DEFAULT 0, PRIMARY KEY (id, app_type))");
  const add = db.prepare("INSERT INTO providers (id, app_type, name, settings_config, sort_index) VALUES (?, ?, ?, ?, ?)");
  add.run("kimi", "claude", "Kimi", JSON.stringify({ env: { ANTHROPIC_API_KEY: CC_CLAUDE_KEY, ANTHROPIC_BASE_URL: "https://kimi.example.test/anthropic", ANTHROPIC_MODEL: "kimi-k2" } }), 1);
  add.run("relay", "codex", "Relay", JSON.stringify({ auth: {}, config: `model_provider = "custom"\nmodel = "gpt-5"\n[model_providers.custom]\nbase_url = "https://relay.example.test/v1"\nwire_api = "chat"\nexperimental_bearer_token = "${CC_CODEX_KEY}"\n` }), 2);
  add.run("routed", "codex", "Routed", JSON.stringify({ config: 'model_provider = "custom"\n[model_providers.custom]\nbase_url = "http://127.0.0.1:15721/v1"\nexperimental_bearer_token = "PROXY_MANAGED"\n' }), 3);
  add.run("gem", "gemini", "Gemini", JSON.stringify({ env: { GEMINI_API_KEY: "synthetic-gemini-not-imported" } }), 4);
  db.close();
  return user;
}

/** Hash every file under a directory (to prove nothing was written). */
function snapshot(dir: string): string {
  const h = createHash("sha256");
  const walk = (d: string) => { for (const name of readdirSync(d).sort()) { const p = join(d, name); if (statSync(p).isDirectory()) walk(p); else h.update(p).update(readFileSync(p)); } };
  walk(dir);
  return h.digest("hex");
}

test("parseCodexToml reads the top level and [model_providers.x] tables, skipping arrays", () => {
  const t = parseCodexToml('model = "m" # c\n[model_providers."my-relay"]\nbase_url = \'https://x.test/v1\'\nretries = 3\nargs = ["a"]');
  assert.equal(t.top.model, "m");
  assert.equal(t.tables["model_providers.my-relay"].base_url, "https://x.test/v1");
  assert.equal(t.tables["model_providers.my-relay"].retries, "3");
  assert.equal(t.tables["model_providers.my-relay"].args, undefined);
});

test("preview lists Claude Code, Codex and CC Switch entries with only the last 4 characters of each key", async () => {
  const user = fixtureHome();
  const before = snapshot(user);
  const { candidates, problems } = await previewLocalConfigs(user, { list: () => [] });
  assert.deepEqual(problems, []);
  const json = JSON.stringify(candidates);
  for (const key of ALL_KEYS) assert.ok(!json.includes(key), "preview must never carry a key");
  assert.ok(!json.includes("synthetic-oauth-not-imported") && !json.includes("synthetic-gemini-not-imported"));
  const by = (name: string) => candidates.find((c) => c.name === name)!;
  assert.deepEqual(
    candidates.map((c) => [c.source, c.name, c.baseUrl, c.protocol, c.model ?? null, c.keyHint ?? null, c.importable]),
    [
      ["claude-code", "Claude Code 导入", "https://claude-relay.example.test", "anthropic", "claude-sonnet-4-5", "0001", true],
      ["codex", "Codex 导入", "https://codex-relay.example.test/v1", "openai-responses", "gpt-5-codex", "0002", true],
      ["cc-switch", "CC Switch · Kimi", "https://kimi.example.test/anthropic", "anthropic", "kimi-k2", "0003", true],
      ["cc-switch", "CC Switch · Relay", "https://relay.example.test/v1", "openai", "gpt-5", "0004", true],
      ["cc-switch", "CC Switch · Routed", "http://127.0.0.1:15721/v1", "openai-responses", null, null, false],
    ],
  );
  assert.match(by("CC Switch · Routed").note ?? "", /本地路由托管/);
  assert.equal(snapshot(user), before, "the other tools' files must not change");
});

test("a Claude subscription login with no key is listed as not importable, with the reason", async () => {
  const user = mkdtempSync(join(tmpdir(), "crane-import-sub-"));
  mkdirSync(join(user, ".claude"));
  writeFileSync(join(user, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://claude-relay.example.test" } }));
  const { candidates } = await previewLocalConfigs(user, { list: () => [] });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].importable, false);
  assert.match(candidates[0].note ?? "", /订阅登录/);
});

test("POST /api/import/local-configs adds the chosen entries to the vault; keys stay out of responses and the audit log", async () => {
  const user = fixtureHome();
  const before = snapshot(user);
  const { home, rolesDir } = tempHome([{ id: "coder", name: "c", persona: "p", runtime: "agent", accounts: [{ id: "shared", use: "*" }] }]);
  const crane = new Crane({ home, rolesDir, userHome: user });
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false });
  const { token } = devices.create("import-test");
  const call = async (method: string, body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/import/local-configs`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await r.text();
    return { status: r.status, text, json: JSON.parse(text) };
  };
  try {
    const preview = await call("GET");
    assert.equal(preview.status, 200);
    const chosen = preview.json.candidates.filter((c: any) => c.source !== "cc-switch" || c.name === "CC Switch · Kimi").map((c: any) => c.id);
    const done = await call("POST", { ids: chosen });
    assert.equal(done.status, 200);
    assert.equal(done.json.imported.length, 3);
    for (const key of ALL_KEYS) assert.ok(!done.text.includes(key) && !preview.text.includes(key));
    const providers = crane.vault.list().filter((p) => p.tags?.some((t) => t.startsWith("import:")));
    assert.deepEqual(providers.map((p) => [p.name, p.protocol, p.defaultModel]).sort(), [
      ["CC Switch · Kimi", "anthropic", "kimi-k2"], ["Claude Code 导入", "anthropic", "claude-sonnet-4-5"], ["Codex 导入", "openai-responses", "gpt-5-codex"],
    ]);
    // the key itself is in the vault's secret store, and nowhere in Crane's logs / audit / state files
    const secrets = (crane.vault as any).secrets();
    assert.ok(Object.values(secrets).includes(CLAUDE_KEY) && Object.values(secrets).includes(CODEX_KEY));
    const leaks: string[] = [];
    const scan = (d: string) => { for (const name of readdirSync(d)) { const p = join(d, name); if (statSync(p).isDirectory()) { if (name !== "secrets") scan(p); } else if (ALL_KEYS.some((k) => readFileSync(p, "utf8").includes(k))) leaks.push(p); } };
    scan(home);
    assert.deepEqual(leaks, []);
    // importing again: same address + same key is a duplicate, skipped
    const again = await call("GET");
    assert.ok(again.json.candidates.filter((c: any) => chosen.includes(c.id)).every((c: any) => c.duplicate === true));
    const twice = await call("POST", { ids: chosen });
    assert.equal(twice.json.imported.length, 0);
    assert.equal(twice.json.skipped.length, 3);
    assert.equal((await call("POST", { ids: [] })).status, 400);
    assert.equal(snapshot(user), before);
  } finally {
    server.close();
    await crane.close();
  }
});
