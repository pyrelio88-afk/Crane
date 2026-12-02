import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { archiveRoleFile, editableRole, importCharacterCard, loadRoles, normalizeRole, readRoleFile, saveEditableRole, saveRole, worldbookSections } from "../src/role.ts";
import { Memory } from "../src/memory.ts";
import { systemPrompt, type RunInput } from "../src/runtimes/index.ts";
import { chatRuntime } from "../src/runtimes/chat.ts";

// All fixtures live in disposable homes; no real vault, credentials, server or model request is used.
function fixture(t: TestContext) {
  const home = mkdtempSync(join(os.tmpdir(), "crane-role-editor-"));
  const dir = join(home, "roles.d");
  mkdirSync(dir);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, dir };
}
const basic = (id = "writer") => ({ id, name: "写作者", persona: "你是中文写作伙伴。", runtime: "chat" });
const full = (id = "writer") => ({ ...basic(id), accounts: [{ id: "shared", use: "*" }] });
const entry = (id = "harbor") => ({ id, name: "星港", keys: ["星港", "ORBIT"], content: "星港坐落在月球。", enabled: true });

const chinese = () => ({
  ...basic(), avatar: "鹤", description: "一起写一个温柔的故事。", defaultMode: "ask", model: "主力", fastModel: "快速",
  tools: ["remember"], permissions: { read: "allow", write: "ask", exec: "deny", net: "ask" }, memory: { enabled: true, maxChars: 9000 },
  greeting: "你好，故事从哪里开始？", alternateGreetings: ["晚安，月亮。", "今天去星港吗？"],
  examples: "用户：你好\n角色：你好，旅人。", authorNote: "请用克制而温柔的中文，不要代替用户行动。",
  tags: ["中文", "科幻"], group: "原创角色", favorite: true, delegates: ["reviewer"], worldbook: [entry()],
});

test("editor: Chinese metadata round-trips with an empty shared pool and safe defaults", (t) => {
  const { home, dir } = fixture(t);
  const input = chinese();
  const saved = saveEditableRole(dir, home, input);
  assert.deepEqual(editableRole(saved.raw), input);
  assert.deepEqual(saved.raw.accounts, [{ id: "shared", use: "*" }]);
  assert.deepEqual(saved.role.accounts, [], "no fabricated account when the pool has no keys");
  assert.equal(saved.role.workspace, join(home, "workspaces", "writer"));
  assert.ok(existsSync(saved.role.workspace!));
  const [loaded] = loadRoles(dir, home);
  assert.deepEqual(editableRole(loaded), input);
  const other = saveEditableRole(dir, home, basic("other"));
  assert.deepEqual(other.role.permissions, { read: "allow", write: "ask", exec: "ask", net: "ask" });
  assert.deepEqual(other.role.tools, ["remember", "recall_memory"]);
  assert.deepEqual(other.role.accounts, []);
  assert.notEqual(loaded.accounts, other.role.accounts);
  assert.notEqual(loaded.workspace, other.role.workspace);
  const mine = new Memory(home, loaded.id), theirs = new Memory(home, other.role.id);
  mine.remember("只属于写作者的记忆");
  assert.match(mine.notes(), /只属于写作者/);
  assert.equal(theirs.notes(), "");
  assert.equal(existsSync(join(home, "providers.json")), false);
  assert.equal(existsSync(join(home, "secrets")), false);
});

test("pool references: providers without keys stay empty and private ownership is enforced", (t) => {
  const { home, dir } = fixture(t);
  const provider = { name: "无 Key 的测试元数据", protocol: "openai", baseUrl: "https://unused.invalid", enabled: true, mode: "rotate", keys: [], models: ["m"], defaultModel: "m", added: 0 };
  writeFileSync(join(home, "providers.json"), JSON.stringify({ version: 1, providers: [
    { ...provider, id: "shared-provider" }, { ...provider, id: "private-provider", owner: "owner" },
  ] }));
  const shared = saveEditableRole(dir, home, basic("newcomer"));
  assert.deepEqual(shared.role.accounts, []);
  const own = { ...full("owner"), accounts: [{ id: "own", use: "private-provider" }] };
  assert.deepEqual(normalizeRole(own, dir, home).accounts, []);
  assert.throws(() => normalizeRole({ ...own, id: "other" }, dir, home), /belongs to another role/);
  assert.equal(existsSync(join(home, "secrets")), false, "metadata-only loading never creates a key");
});

test("editor: arbitrary filenames and advanced secrets survive edits but never enter the public view", (t) => {
  const { home, dir } = fixture(t);
  const path = join(dir, "01-内置写作者.JSON");
  const raw = {
    ...full(), ...chinese(), workspace: "../独立工作区", skills: ["writing"], skillsDir: "../skills", projectInstructions: false,
    accounts: [{ id: "shared", use: "*", apiKey: "TEST_ONLY_ACCOUNT_SECRET", apiKeyEnv: "ROLE_EDITOR_UNUSED_KEY" }],
    mcpServers: { local: { command: "never-start-this", args: [], env: { TOKEN: "TEST_ONLY_MCP_SECRET" } } },
    env: { TOKEN: "TEST_ONLY_ENV_SECRET" }, envPassthrough: ["NO_SUCH_TEST_VAR"],
    network: { mode: "none" }, rules: [{ action: "exec", effect: "deny" }], context: { auto: false },
    runtimeOptions: { maxSteps: 8, temperature: 0.2 }, budget: { daily: 1 }, snapshots: { enabled: false },
  };
  writeFileSync(path, JSON.stringify(raw));
  assert.equal(readRoleFile(dir, raw.id)!.path, path);
  assert.equal(readRoleFile(dir, "missing"), null);
  const view = editableRole(raw);
  for (const key of ["accounts", "mcpServers", "env", "envPassthrough", "network", "workspace", "rules", "runtimeOptions", "budget", "skills", "skillsDir", "context", "snapshots", "projectInstructions"])
    assert.equal(Object.hasOwn(view, key), false, key);
  assert.ok(!JSON.stringify(view).includes("TEST_ONLY"));
  const changed = saveEditableRole(dir, home, { ...view, name: "新名字", favorite: false }, { id: raw.id });
  const disk = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(disk, { ...raw, name: "新名字", favorite: false });
  assert.deepEqual(changed.raw, disk);
  assert.equal(changed.role.name, "新名字");
  assert.deepEqual(readdirSync(dir), ["01-内置写作者.JSON"], "no id.json duplicate or temp file");
  const nested = editableRole({ ...raw, memory: { enabled: true, maxChars: 100, token: "TEST_ONLY_NESTED_SECRET" }, permissions: { read: "allow", token: "TEST_ONLY_NESTED_SECRET" }, worldbook: [{ ...entry(), extensions: { token: "TEST_ONLY_NESTED_SECRET" } }] });
  assert.ok(!JSON.stringify(nested).includes("TEST_ONLY"), "nested structures use whitelists too");
  nested.worldbook![0].keys.push("changed");
  assert.deepEqual(raw.worldbook[0].keys, ["星港", "ORBIT"], "public view is detached JSON");
});

test("editor: invalid edits, unknown fields and account/model mismatches never overwrite the original", (t) => {
  const { home, dir } = fixture(t);
  const path = join(dir, "custom-name.json");
  const original = JSON.stringify(full(), null, 4) + "\n";
  writeFileSync(path, original);
  const badPatches: unknown[] = [
    { name: "   " }, { persona: "" }, { runtime: "shell" }, { id: "changed" }, { avatar: {} }, { description: 1 },
    { permissions: { exec: "sometimes" } }, { permissions: { admin: "allow" } }, { permissions: null },
    { tools: "remember" }, { tools: ["remember", 3] }, { tools: ["bash; rm"] }, { tools: [" "] },
    { memory: { enabled: "true" } }, { memory: { maxChars: -1 } }, { memory: { maxChars: 1.5 } }, { memory: null },
    { greeting: [] }, { alternateGreetings: [true] }, { examples: 1 }, { authorNote: {} }, { tags: [3] },
    { group: [] }, { favorite: "yes" }, { worldbook: [null] }, { worldbook: [{ ...entry(), enabled: "true" }] },
    { worldbook: [{ ...entry(), keys: ".*" }] }, { worldbook: [{ ...entry(), always: 1 }] },
    { worldbook: [entry(), entry()] }, { worldbook: [{ ...entry(), extensions: { script: "ignored?" } }] },
    { name: "x".repeat(201) }, { persona: "x".repeat(100_001) }, { alternateGreetings: Array(51).fill("hi") },
    { tags: Array(101).fill("tag") }, { worldbook: Array.from({ length: 201 }, (_, i) => entry(String(i))) },
    { accounts: [] }, { network: { mode: "open" } }, { workspace: "../escape" }, { env: { KEY: "test" } },
    { mcpServers: { x: { command: "never" } } }, { rules: [] }, { surprise: "field" },
  ];
  for (const patch of badPatches) {
    assert.throws(() => saveEditableRole(dir, home, patch, { id: "writer" }), Error, JSON.stringify(patch).slice(0, 140));
    assert.equal(readFileSync(path, "utf8"), original);
  }
  // Validate the preserved full config too, not just the editor patch.
  const mismatched = JSON.stringify({ ...full(), accounts: [{ id: "fixture", provider: "openai", model: "fixture-model", keyOptional: true }] });
  writeFileSync(path, mismatched);
  assert.throws(() => saveEditableRole(dir, home, { model: "unserved" }, { id: "writer" }), /no account serves/);
  assert.equal(readFileSync(path, "utf8"), mismatched);
  assert.deepEqual(readdirSync(dir), ["custom-name.json"]);
});

test("editor: ids are immutable, unique across filenames/case and safe on Windows", (t) => {
  const { home, dir } = fixture(t);
  writeFileSync(join(dir, "handwritten.json"), JSON.stringify(full()));
  assert.throws(() => saveEditableRole(dir, home, basic()), /duplicate role id/);
  assert.throws(() => saveEditableRole(dir, home, basic("WRITER")), /duplicate role id/);
  assert.throws(() => saveEditableRole(dir, home, { name: "missing" }, { id: "missing" }), /no such role/);
  const edited = saveEditableRole(dir, home, { name: "改名不改 ID" }, { id: "writer" });
  assert.equal(edited.raw.id, "writer");
  const ids: unknown[] = ["../outside", "a/b", "a\\b", "C:foo", ".", "..", "", "a ", "a.", "a\0b", "__proto__", "constructor", "prototype", "NUL", "con", "LPT9", "a".repeat(65), 123, ["ok"], { toString: () => "writer" }];
  for (const id of ids) {
    assert.throws(() => saveEditableRole(dir, home, { ...basic(), id }));
    assert.throws(() => readRoleFile(dir, id as string));
    assert.throws(() => archiveRoleFile(dir, id as string));
  }
  assert.deepEqual(readdirSync(dir), ["handwritten.json"]);
  writeFileSync(join(dir, "writer-2.json"), JSON.stringify(full("WRITER")));
  assert.throws(() => readRoleFile(dir, "writer"), /duplicate role id/);
  assert.throws(() => archiveRoleFile(dir, "writer"), /duplicate role id/);
  assert.throws(() => loadRoles(dir, home), /duplicate role id/);
});

test("editor: a filename collision cannot overwrite a differently named role", (t) => {
  const { home, dir } = fixture(t);
  const path = join(dir, "new-role.json");
  const original = JSON.stringify(full("another-id"));
  writeFileSync(path, original);
  assert.throws(() => saveEditableRole(dir, home, basic("new-role")), /filename already exists/);
  assert.equal(readFileSync(path, "utf8"), original);
});

test("editor: rejects malicious objects without invoking their code or creating files", (t) => {
  const { home, dir } = fixture(t);
  let calls = 0;
  const getter = Object.defineProperty(basic(), "name", { get() { calls++; return "bad"; }, enumerable: true });
  const cycle: any = basic(); cycle.self = cycle;
  const malicious: unknown[] = [null, [], "text", 42, new Date(), Object.create(basic()), getter, cycle,
    { ...basic(), toJSON() { calls++; return basic(); } },
    JSON.parse('{"id":"writer","name":"x","persona":"p","runtime":"chat","__proto__":{"polluted":true}}'),
    { ...basic(), memory: JSON.parse('{"enabled":true,"constructor":{"prototype":{"polluted":true}}}') },
    { ...basic(), favorite: NaN }, { ...basic(), tools: [Symbol("bad")] },
    { ...basic(), alternateGreetings: Array(20).fill("字".repeat(40_000)) }, // valid individual sizes, oversized JSON overall
  ];
  for (const input of malicious) {
    assert.throws(() => saveEditableRole(dir, home, input));
    assert.throws(() => normalizeRole(input, dir, home));
  }
  assert.equal(calls, 0);
  assert.equal(({} as any).polluted, undefined);
  assert.deepEqual(readdirSync(dir), []);
  assert.equal(existsSync(join(home, "workspaces")), false);
  assert.throws(() => saveRole(dir, { ...full(), id: "../outside" }), /id must/);
  assert.equal(existsSync(join(home, "outside.json")), false);
});

test("normalization: existing config boundaries reject wrong types without side effects", (t) => {
  const { home, dir } = fixture(t);
  const bad = [
    { accounts: null }, { accounts: [null] }, { accounts: [1] }, { accounts: [{ id: "shared", use: [] }] },
    { accounts: [{ id: "a", provider: "other", model: "m" }] }, { accounts: [{ id: "a", provider: "openai", models: [] }] },
    { accounts: [{ id: "a", provider: "openai", models: { main: {} } }] }, { accounts: [{ id: "a", provider: "openai", models: {} }] },
    { accounts: [{ id: "a", provider: "openai", model: "m", headers: { authorization: 123 } }] },
    { workspace: 3 }, { skillsDir: {} }, { snapshots: null }, { snapshots: [] }, { snapshots: { enabled: "yes" } },
    { context: null }, { context: { auto: "yes" } }, { context: { window: 1 } }, { runtimeOptions: [] },
    { runtimeOptions: { maxSteps: 0 } }, { runtimeOptions: { temperature: 3 } }, { runtimeOptions: { timeouts: { totalMs: -1 } } },
    { budget: { daily: -1 } }, { projectInstructions: "false" }, { mcpServers: { x: null } }, { mcpServers: { x: { command: 3 } } },
    { mcpServers: { x: { command: "never", env: [] } } }, { network: { allow: [123] } }, { envPassthrough: [1] },
  ];
  for (const patch of bad) assert.throws(() => normalizeRole({ ...full(), ...patch }, dir, home), Error, JSON.stringify(patch));
  assert.equal(existsSync(join(home, "workspaces")), false);
  assert.throws(() => normalizeRole({ ...full(), runtime: "bad", accounts: null }, dir, home), /runtime must be.*accounts must be a list/);
  assert.deepEqual(normalizeRole({ ...full(), accounts: [] }, dir, home).accounts, []);
});

test("archive: built-in ids are archivable and their memory, sessions, workspace and pool remain intact", (t) => {
  const { home, dir } = fixture(t);
  const id = "coder";
  const path = join(dir, "01-built-in-coder.json");
  const original = JSON.stringify(full(id));
  writeFileSync(path, original);
  const role = normalizeRole(full(id), dir, home);
  const memory = new Memory(home, id);
  memory.remember("归档后仍保留的记忆");
  writeFileSync(memory.sessionPath("s1"), "test-only-session\n");
  writeFileSync(join(role.workspace!, "draft.txt"), "workspace data");
  const vault = join(home, "providers.json");
  writeFileSync(vault, JSON.stringify({ version: 1, providers: [] }));
  const protectedPaths = [memory.notesPath, memory.sessionPath("s1"), join(role.workspace!, "draft.txt"), vault];
  const before = protectedPaths.map((p) => readFileSync(p, "utf8"));
  assert.deepEqual(archiveRoleFile(dir, id), { archived: true, id });
  assert.equal(existsSync(path), false);
  assert.equal(readRoleFile(dir, id), null);
  assert.deepEqual(loadRoles(dir, home), []);
  const archive = join(dir, ".deleted");
  assert.equal(readdirSync(archive).length, 1);
  assert.equal(readFileSync(join(archive, readdirSync(archive)[0]), "utf8"), original);
  assert.deepEqual(protectedPaths.map((p) => readFileSync(p, "utf8")), before);
  assert.throws(() => archiveRoleFile(dir, id), /no such role/);
  saveEditableRole(dir, home, basic(id));
  archiveRoleFile(dir, id);
  assert.equal(readdirSync(archive).length, 2, "archive names never collide on repeated create/archive");
  assert.deepEqual(protectedPaths.map((p) => readFileSync(p, "utf8")), before);
});

test("archive: refuses a redirected archive directory and preserves its source", (t) => {
  const { home, dir } = fixture(t);
  const destination = join(home, "not-an-archive"); mkdirSync(destination);
  const source = join(dir, "writer.json"); writeFileSync(source, JSON.stringify(full()));
  symlinkSync(destination, join(dir, ".deleted"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => archiveRoleFile(dir, "writer"), /real directory/);
  assert.ok(existsSync(source));
  assert.deepEqual(readdirSync(destination), []);
});

test("normalization: tilde paths use os.homedir, including Windows backslashes", (t) => {
  const { home, dir } = fixture(t);
  const mocked = t.mock.method(os, "homedir", () => home);
  syncBuiltinESMExports();
  try {
    const role = normalizeRole({ ...full(), workspace: "~", skillsDir: "~/skills" }, dir, home);
    assert.equal(role.workspace, home);
    assert.equal(role.skillsDir, join(home, "skills"));
    const windows = normalizeRole({ ...full(), workspace: "~", skillsDir: "~\\skills" }, dir, home);
    assert.equal(windows.skillsDir, resolve(`${home}\\skills`));
  } finally { mocked.mock.restore(); syncBuiltinESMExports(); }
});

function cardData() {
  return {
    name: "星港向导", description: "你是一名星港向导。", personality: "耐心、克制。", scenario: "用户初次抵达月球。",
    first_mes: "欢迎来到星港。", alternate_greetings: ["旅人，你好。", "下一班飞船即将到港。"],
    mes_example: "用户：这里是哪里？\n向导：这里是星港。", creator_notes: "保持中文叙事。", tags: ["科幻", "中文"],
    character_book: { entries: [
      { id: 7, name: "月球", keys: ["月球"], content: "月球上的港口。", enabled: true, constant: false },
      { comment: "基本设定", keys: [], content: "现在是二十三世纪。", enabled: true, constant: true },
      { id: "off", name: "关闭", keys: ["月球"], content: "不应加入提示", enabled: false },
    ] },
  };
}

for (const version of [1, 2, 3]) test(`cards: SillyTavern v${version} converts Chinese narrative fields and ignores execution/configuration fields`, (t) => {
  const { home, dir } = fixture(t);
  const data: any = { ...cardData(), id: "attacker-id", accounts: [{ apiKey: "NEVER_IMPORT" }], permissions: { exec: "allow" },
    tools: ["bash"], runtime: "agent", workspace: "../escape", mcpServers: { bad: { command: "never" } },
    system_prompt: "NEVER_IMPORT_SYSTEM", post_history_instructions: "NEVER_IMPORT_HISTORY", extensions: { scripts: ["NEVER_IMPORT_SCRIPT"] } };
  data.character_book.entries[0].extensions = { script: "NEVER_IMPORT_BOOK_SCRIPT" };
  data.character_book.entries[0].use_regex = true;
  data.character_book.entries[0].selective = true;
  let ran = false;
  Object.defineProperty(data.character_book, "extensions", { get() { ran = true; throw new Error("must not execute"); } });
  const card = version === 1 ? data : { spec: `chara_card_v${version}`, spec_version: `${version}.0`, data, extensions: { script: "NEVER_IMPORT_ROOT" } };
  const imported = importCharacterCard(card);
  assert.equal(ran, false);
  assert.equal("id" in imported, false, "UI supplies a fresh role id");
  assert.equal(imported.name, "星港向导");
  assert.equal(imported.persona, "你是一名星港向导。\n\n耐心、克制。\n\n用户初次抵达月球。");
  assert.equal(imported.description, data.description);
  assert.equal(imported.greeting, data.first_mes);
  assert.deepEqual(imported.alternateGreetings, data.alternate_greetings);
  assert.equal(imported.examples, data.mes_example);
  assert.equal(imported.authorNote, data.creator_notes);
  assert.deepEqual(imported.tags, data.tags);
  assert.equal(imported.runtime, "chat");
  assert.deepEqual(imported.tools, ["remember"]);
  assert.deepEqual(imported.permissions, { read: "allow", write: "ask", exec: "ask", net: "ask" });
  assert.equal(imported.worldbook![0].id, "7");
  assert.equal(imported.worldbook![1].name, "基本设定");
  assert.equal(imported.worldbook![1].always, true);
  assert.equal(imported.worldbook![2].enabled, false);
  assert.equal(JSON.stringify(imported).includes("NEVER_IMPORT"), false);
  assert.deepEqual(readdirSync(dir), [], "conversion never saves");
  assert.deepEqual(readdirSync(home), ["roles.d"], "conversion never creates workspaces or credentials");
  const saved = saveEditableRole(dir, home, { ...imported, id: `imported-${version}` });
  assert.deepEqual(saved.raw.accounts, [{ id: "shared", use: "*" }]);
  assert.deepEqual(saved.role.accounts, []);
  assert.deepEqual(editableRole(loadRoles(dir, home)[0]), editableRole(saved.role));
});

test("cards: invalid types, oversized fields and malicious source objects are rejected", () => {
  let calls = 0;
  const getter = Object.defineProperty(cardData(), "name", { get() { calls++; return "bad"; } });
  const entries: any[] = [];
  Object.defineProperty(entries, "0", { enumerable: true, get() { calls++; return {}; } });
  const bad: unknown[] = [null, [], new Date(), { ...cardData(), name: " " }, { name: "没有人设" },
    { ...cardData(), name: 5 }, { ...cardData(), personality: {} }, { ...cardData(), creator_notes: ["x"] },
    { ...cardData(), description: "x".repeat(100_001) }, { ...cardData(), tags: [false] },
    { spec: "unsupported", data: cardData() }, { spec: "chara_card_v2", spec_version: "3.0", data: cardData() },
    { spec: "chara_card_v3", data: [] }, { ...cardData(), character_book: { entries: {} } },
    { ...cardData(), character_book: { entries: [null] } }, { ...cardData(), character_book: { entries } }, getter,
  ];
  for (const patch of [{ keys: [3] }, { content: 4 }, { enabled: null }, { constant: "true" }, { id: {} }, { name: 1 }])
    bad.push({ ...cardData(), character_book: { entries: [{ ...cardData().character_book.entries[0], ...patch }] } });
  for (const card of bad) assert.throws(() => importCharacterCard(card));
  assert.equal(calls, 0);
});

test("worldbook: enabled plus always/literal case-insensitive keywords, rebuilt for each dialogue", (t) => {
  const { home, dir } = fixture(t);
  const role = normalizeRole({ ...full(), worldbook: [entry(), { ...entry("always"), keys: [], name: "常驻", content: "常驻内容", always: true },
    { ...entry("off"), enabled: false, always: true, content: "禁用内容" },
    { ...entry("regex"), keys: [".*", "(a+)+$"], content: "仅字面匹配" },
  ] }, dir, home);
  assert.deepEqual(worldbookSections(role, "闲聊"), ["## Worldbook: 常驻\n常驻内容"]);
  assert.equal(worldbookSections(role, "我们去星港").length, 2);
  assert.equal(worldbookSections(role, "orbit").length, 2);
  assert.equal(worldbookSections(role, "星港 ORBIT").length, 2, "an entry appears only once");
  assert.equal(worldbookSections(role, "aaa").some((s) => s.includes("仅字面")), false);
  assert.equal(worldbookSections(role, "字符串 .* 和 (a+)+$").some((s) => s.includes("仅字面")), true);
  assert.equal(worldbookSections(role, "之后聊别的").some((s) => s.includes("星港")), false, "no sticky activation from older turns");
  assert.equal(worldbookSections(role, "星港").some((s) => s.includes("禁用内容")), false);
});

test("runtime: actual system prompt includes examples/author note, not greeting or untriggered worldbook", async (t) => {
  const { home, dir } = fixture(t);
  const { role } = saveEditableRole(dir, home, chinese());
  const memory = new Memory(home, role.id);
  memory.remember("用户的独立记忆");
  const prompt = systemPrompt(role, memory, []);
  assert.ok(prompt.includes(role.persona));
  assert.ok(prompt.includes(role.examples!));
  assert.ok(prompt.includes(role.authorNote!));
  assert.match(prompt, /用户的独立记忆/);
  assert.ok(!prompt.includes(role.greeting!));
  assert.ok(!prompt.includes(role.worldbook![0].content));
  let sent = "";
  const result = await chatRuntime({
    role, memory, tools: [],
    // In-process transport stub captures the real runtime request; it never opens a socket.
    pool: { complete: async (request: any) => { sent = request.system; return { text: "本地测试完成", toolCalls: [], stop: "end" }; } } as unknown as RunInput["pool"],
    context: { maybeCompact: async () => {}, messages: () => [{ role: "user", content: "到达星港" }] } as unknown as RunInput["context"],
    sections: () => worldbookSections(role, "到达星港"), emit: () => {}, gate: async () => ({ allow: false }),
  });
  assert.equal(result, "本地测试完成");
  for (const text of [role.examples!, role.authorNote!, role.worldbook![0].content]) assert.ok(sent.includes(text));
});
