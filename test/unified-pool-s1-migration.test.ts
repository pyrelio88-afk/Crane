// 统一号池 S1：用途字段（purpose）的读写校验与老数据迁移（work/pool-design.md §1.3，用户定稿）。
// 规则：角色专属 → Code；只有 Bot 在用 → Bot；只有 Code 在用或都没用 → Code；两边都在用 → Code（关掉 Bot 的放行，绑定保留，提示一次）；
// CLI 账号：现有的归 Code；Bot 的隔离登录目录原地转成 Bot 专用 CLI 账号；复用本机默认登录的 Bot 提示重登。迁移前备份、可重复。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempHome } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { ProviderVault } from "../src/vault.ts";
import { ProviderInstanceStore } from "../src/provider-instances.ts";
import { planPurposeMigration, purposeNoticesFile } from "../src/pool-purpose-migration.ts";
import { botProfileDir } from "../src/bot-compute.ts";
import { purposeFieldsValid, purposeOf } from "../src/pool-purpose.ts";

const P = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id.toUpperCase(), protocol: "openai", baseUrl: "http://127.0.0.1:9/v1", enabled: true, mode: "rotate", keys: [], models: [], added: 1, ...extra }) as any;
const noGateway = { enabled: false, autoPickProviderIds: [] as string[], supports: () => true };

test("purpose fields: unset is Code; only exact values pass the read check", () => {
  assert.equal(purposeOf(undefined), "code");
  assert.equal(purposeOf({}), "code");
  assert.equal(purposeOf({ purpose: "bot" }), "bot");
  assert.ok(purposeFieldsValid({}));
  assert.ok(purposeFieldsValid({ purpose: "bot", purposeSince: 1, purposeNote: "migrated-conflict" }));
  for (const bad of [{ purpose: "both" }, { purpose: "" }, { purposeSince: "1" }, { purposeNote: "x" }]) assert.equal(purposeFieldsValid(bad), false, JSON.stringify(bad));
});

test("vault read: an old file without purposes loads; a wrong purpose is refused, never guessed into one side", () => {
  const { home } = tempHome([]);
  writeFileSync(join(home, "providers.json"), JSON.stringify({ version: 1, providers: [P("old")] }));
  const v = new ProviderVault(home);
  assert.equal(v.get("old")?.purpose, undefined);
  writeFileSync(join(home, "providers.json"), JSON.stringify({ version: 1, providers: [P("old", { purpose: "both" })] }));
  assert.throws(() => v.list(), /Invalid provider metadata/);
});

test("CLI accounts: old records load without a purpose; a record with a wrong purpose is held back, never guessed into one side", () => {
  const { home } = tempHome([]);
  const rec = (id: string, extra: object = {}) => ({ id, agent: "claude-code", displayName: id, enabled: true, concurrencyLimit: 1, poolTags: [], discoveredModels: [], authStatus: "unknown", createdAt: 1, updatedAt: 1, ...extra });
  writeFileSync(join(home, "provider-instances.json"), JSON.stringify({ version: 1, instances: [rec("old"), rec("bad", { purpose: "shared" }), rec("b", { purpose: "bot" })] }));
  const s = new ProviderInstanceStore(home, { userHome: home });
  assert.deepEqual(s.list().map((i) => [i.id, i.purpose]), [["old", undefined], ["b", "bot"]]);
  assert.equal(s.get("bad"), undefined);
  assert.deepEqual(s.invalidPurposeRecords(), [{ id: "bad", displayName: "bad", purpose: "shared" }]);
});

test("CLI accounts: a record with a wrong purpose survives every save byte-for-byte, keeps its id and config dir, and can be deleted", () => {
  const { home } = tempHome([]);
  const file = join(home, "provider-instances.json");
  const bad = { id: "bad", agent: "claude-code", displayName: "坏的", enabled: true, concurrencyLimit: 2, poolTags: ["x"], discoveredModels: [], authStatus: "signed_in",
    profileDir: join(home, "profiles", "bad-claude"), purpose: "both", purposeSince: 5, futureField: { keep: true }, createdAt: 1, updatedAt: 1 };
  writeFileSync(file, JSON.stringify({ version: 1, instances: [bad] }));
  const s = new ProviderInstanceStore(home, { userHome: home });
  const made = s.create({ agent: "claude-code", displayName: "新号", purpose: "code", provision: false, profileDir: join(home, "profiles", "new-claude") });
  s.update(made.id, { displayName: "新号2" });
  s.stampPurpose(made.id, "code", "migrated");
  const onDisk = () => JSON.parse(readFileSync(file, "utf8")).instances as any[];
  assert.deepEqual(onDisk().find((i) => i.id === "bad"), bad, "held-back record written back exactly as read");
  assert.equal(onDisk().length, 2);
  // its id and its config dir stay taken: nothing new can quietly take over its login
  assert.throws(() => s.create({ id: "bad", agent: "claude-code", purpose: "code" }), /already exists/);
  assert.throws(() => s.create({ agent: "claude-code", purpose: "bot", provision: false, profileDir: bad.profileDir }), /already used by instance "bad"/);
  // still held back after a reload, and still used by neither side
  const again = new ProviderInstanceStore(home, { userHome: home });
  assert.deepEqual(again.list().map((i) => i.id), [made.id]);
  assert.equal(again.invalidPurposeRecords().length, 1);
  // the user can delete it (nothing else touches it)
  assert.equal(again.remove("bad"), true);
  assert.deepEqual(onDisk().map((i) => i.id), [made.id]);
  assert.equal(again.remove("bad"), false);
});

test("startup migration: a CLI account with a wrong purpose gets a one-time notice and is not stamped", async () => {
  const { home, rolesDir } = tempHome([]);
  const file = join(home, "provider-instances.json");
  writeFileSync(file, JSON.stringify({ version: 1, instances: [{ id: "odd", agent: "codex", displayName: "怪号", purpose: "shared", createdAt: 1, updatedAt: 1 }] }));
  await new Crane({ home, rolesDir, userHome: home }).close();
  await new Crane({ home, rolesDir, userHome: home }).close();
  const notices = JSON.parse(readFileSync(purposeNoticesFile(home), "utf8")).notices.filter((n: any) => n.kind === "cli-invalid-purpose");
  assert.equal(notices.length, 1, "noticed once, not on every start");
  assert.equal(notices[0].key, "cli-invalid:odd");
  assert.match(notices[0].text, /怪号.*无法识别.*删除后/);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).instances.find((i: any) => i.id === "odd").purpose, "shared");
});

test("migration plan matrix (pure)", () => {
  const providers = [
    P("own", { owner: "coder", botAllow: ["b1"] }),          // a role's own → Code, never Bot
    P("adopted", { noStandIn: true, botAllow: ["b1"] }),     // only a Bot uses it → Bot
    P("starred", { botAllow: ["b1", "b2"] }),                 // in "*" that a role uses, and opened to Bots → conflict
    P("grouped", { noStandIn: true, botAllow: ["b2"] }),      // a route group member, and opened to a Bot → conflict
    P("named", { noStandIn: true }),                          // a role names it → Code
    P("idle", { noStandIn: true }),                           // nobody → Code
    P("bound", { noStandIn: true }),                          // a Bot's pool binding only → Bot
    P("done", { purpose: "bot", botAllow: ["b1"] }),          // already migrated → untouched
  ];
  const roles = [
    { id: "coder", accounts: [{ id: "a", use: "*" }, { id: "n", use: "named#k1" }], routing: { groups: { fast: { members: ["grouped/m#k2", "group/other"] } } } },
  ];
  const bots = [
    { id: "b1", name: "一号", runtimeBinding: { mode: "chat", credentialSource: "pool", poolProvider: "bound" } },
    { id: "b2", name: "二号", runtimeBinding: { mode: "chat", credentialSource: "subscription-cli", subscriptionAgent: "codex", cliProfileMode: "inherit" } },
    { id: "b3", name: "三号", runtimeBinding: { mode: "chat", credentialSource: "subscription-cli", subscriptionAgent: "claude-code", cliProfileMode: "isolated" } },
    { id: "b4", name: "四号", runtimeBinding: { mode: "chat", credentialSource: "subscription-cli", subscriptionAgent: "claude-code", cliProfileMode: "isolated", subscriptionInstanceId: "x" } },
  ] as any[];
  const plan = planPurposeMigration({ providers, roles, gateway: noGateway, bots, instances: [{ id: "i1" }, { id: "i2", purpose: "bot" }] });
  const by = Object.fromEntries(plan.channels.map((c) => [c.id, c]));
  assert.deepEqual(Object.keys(by).sort(), ["adopted", "bound", "grouped", "idle", "named", "own", "starred"]);
  assert.deepEqual([by.own.purpose, by.adopted.purpose, by.named.purpose, by.idle.purpose, by.bound.purpose], ["code", "bot", "code", "code", "bot"]);
  assert.deepEqual([by.starred.purpose, by.starred.note, by.starred.closeBots], ["code", "migrated-conflict", ["b1", "b2"]]);
  assert.deepEqual([by.grouped.purpose, by.grouped.note, by.grouped.closeBots], ["code", "migrated-conflict", ["b2"]]);
  assert.equal(by.own.note, "migrated"); // a role's own channel opened to a Bot was never a Bot channel (allowBot refused it)
  assert.deepEqual(plan.botCli, [{ botId: "b3", botName: "三号", agent: "claude-code" }]);
  assert.deepEqual(plan.codeInstances, ["i1"]);
  assert.deepEqual(plan.notices.map((n) => n.key).sort(), ["bot-cli:b2", "channel:grouped", "channel:starred"]);
  assert.match(plan.notices.find((n) => n.key === "bot-cli:b2")!.text, /归 Code/);

  // "*" with no role using it is no Code use; the gateway counts when it is on (eligible) or pins the channel.
  const lone = [P("open", { botAllow: ["b1"] })];
  assert.equal(planPurposeMigration({ providers: lone, roles: [], gateway: noGateway, bots: [], instances: [] }).channels[0].purpose, "bot");
  assert.equal(planPurposeMigration({ providers: lone, roles: [], gateway: { ...noGateway, enabled: true }, bots: [], instances: [] }).channels[0].note, "migrated-conflict");
  const pinned = [P("open", { noStandIn: true, botAllow: ["b1"] })];
  assert.equal(planPurposeMigration({ providers: pinned, roles: [], gateway: { ...noGateway, autoPickProviderIds: ["open"] }, bots: [], instances: [] }).channels[0].note, "migrated-conflict");
  assert.equal(planPurposeMigration({ providers: pinned, roles: [], gateway: { ...noGateway, enabled: true }, bots: [], instances: [] }).channels[0].purpose, "bot"); // noStandIn: the gateway never reaches it through "*"
});

/** Strip every purpose field, as a store written before the unified pool would look. */
function unmigrate(home: string) {
  for (const f of ["providers.json", "provider-instances.json"]) {
    const path = join(home, f);
    if (!existsSync(path)) continue;
    const d = JSON.parse(readFileSync(path, "utf8"));
    for (const x of d.providers ?? d.instances) { delete x.purpose; delete x.purposeSince; delete x.purposeNote; }
    writeFileSync(path, JSON.stringify(d));
  }
}

test("startup migration: lossless, backed up once, conflicts close the Bot side and notify once, isolated logins stay where they are; idempotent", async () => {
  const dirs = tempHome([{ id: "coder", name: "Coder", persona: "p", runtime: "chat", accounts: [{ id: "a", use: "*" }] }]);
  let crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  crane.changePool((v: any) => v.add({ id: "shared", name: "Shared", protocol: "openai", baseUrl: "http://127.0.0.1:9/v1", key: "sk-mig-shared-1111", defaultModel: "m", purpose: "code" }));
  crane.changePool((v: any) => v.add({ id: "botonly", name: "Bot only", protocol: "openai", baseUrl: "http://127.0.0.1:9/v1", key: "sk-mig-bot-2222", defaultModel: "m", noStandIn: true, purpose: "bot" }));
  const b1 = crane.bots.create({ kind: "api", name: "Pool Bot", transport: "native", runtimeBinding: { mode: "chat", credentialSource: "pool", poolProvider: "shared" } } as any);
  const b2 = crane.bots.create({ kind: "api", name: "CLI Bot", transport: "native", runtimeBinding: { mode: "chat", credentialSource: "subscription-cli", subscriptionAgent: "claude-code", cliProfileMode: "isolated" } } as any);
  const b3 = crane.bots.create({ kind: "api", name: "Inherit Bot", transport: "native", runtimeBinding: { mode: "chat", credentialSource: "subscription-cli", subscriptionAgent: "codex", cliProfileMode: "inherit" } } as any);
  crane.providerInstances.create({ agent: "codex", displayName: "Codex 主号", provision: false, profileDir: join(dirs.home, "codex-main") });
  await crane.close();
  // The Bot's isolated login (a credential file) and the old cross-side state written by a pre-purpose Crane.
  const botDir = botProfileDir(dirs.home, b2.id, "claude-code");
  mkdirSync(botDir, { recursive: true });
  writeFileSync(join(botDir, ".credentials.json"), "{\"login\":\"kept\"}");
  unmigrate(dirs.home);
  const pj = join(dirs.home, "providers.json");
  const raw = JSON.parse(readFileSync(pj, "utf8"));
  raw.providers.find((p: any) => p.id === "shared").botAllow = [b1.id];
  raw.providers.find((p: any) => p.id === "botonly").botAllow = [b1.id];
  writeFileSync(pj, JSON.stringify(raw));
  const before = readFileSync(pj, "utf8");

  crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  try {
    const shared = crane.vault.get("shared")!, botonly = crane.vault.get("botonly")!;
    assert.deepEqual([shared.purpose, shared.purposeNote, shared.botAllow], ["code", "migrated-conflict", undefined]);
    assert.deepEqual([botonly.purpose, botonly.purposeNote, botonly.botAllow], ["bot", "migrated", [b1.id]]);
    // Lossless: keys, models and everything else are as they were.
    assert.equal(crane.vault.secret(shared.keys[0].id), "sk-mig-shared-1111");
    assert.equal(crane.bots.get(b1.id)?.runtimeBinding?.poolProvider, "shared"); // binding kept, refused at run time
    // Backups of the pre-purpose files, private, written once.
    assert.equal(readFileSync(pj + ".pre-purpose.bak", "utf8"), before);
    if (process.platform !== "win32") assert.equal(statSync(pj + ".pre-purpose.bak").mode & 0o777, 0o600);
    // CLI accounts: the old one is Code's; the Bot's isolated directory became its Bot-only account, login file untouched.
    const codex = crane.providerInstances.list().find((i) => i.displayName === "Codex 主号")!;
    assert.deepEqual([codex.purpose, codex.purposeNote], ["code", "migrated"]);
    const binding = crane.bots.get(b2.id)!.runtimeBinding!;
    const botInst = crane.providerInstances.get(binding.subscriptionInstanceId!)!;
    assert.deepEqual([botInst.purpose, botInst.purposeNote, botInst.profileDir], ["bot", "migrated-bot-profile", botDir]);
    assert.equal(readFileSync(join(botDir, ".credentials.json"), "utf8"), "{\"login\":\"kept\"}");
    assert.equal(crane.bots.get(b3.id)!.runtimeBinding!.cliProfileMode, "inherit"); // kept as it was, refused at run time
    // One notice per conflict, recorded once.
    const notices = JSON.parse(readFileSync(purposeNoticesFile(dirs.home), "utf8")).notices.map((n: any) => n.key).sort();
    assert.deepEqual(notices, [`bot-cli:${b3.id}`, "channel:shared"]);
  } finally { await crane.close(); }

  // Second start: nothing changes, no new notice, the backup stays the original.
  const snap = [readFileSync(pj, "utf8"), readFileSync(join(dirs.home, "provider-instances.json"), "utf8"), readFileSync(purposeNoticesFile(dirs.home), "utf8")];
  crane = new Crane({ home: dirs.home, rolesDir: dirs.rolesDir, userHome: dirs.home });
  await crane.close();
  assert.deepEqual([readFileSync(pj, "utf8"), readFileSync(join(dirs.home, "provider-instances.json"), "utf8"), readFileSync(purposeNoticesFile(dirs.home), "utf8")], snap);
  assert.equal(readFileSync(pj + ".pre-purpose.bak", "utf8"), before);
});
