// 统一号池 S5：只读统一索引 GET /api/pool/entries 与迁移提示的确认接口。
// 反向断言：密钥库、代理表、Bot 账号文件里的每一个字符串值，以及登录身份（handle、平台上的名字），都不出现在输出里。
// 合成 Key 与假代理，不调真实上游。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempHome } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { purposeNoticesFile } from "../src/pool-purpose-migration.ts";

const CODE_KEY = "sk-s5-index-code-key-31415926", BOT_KEY = "sk-s5-index-bot-key-27182818", BOT_OWN_KEY = "sk-s5-index-bot-own-16180339";
const PROXY = "socks5://s5user:s5-proxy-pass-998877@10.77.66.55:1080", ACC_PROXY = "http://accuser:acc-proxy-pass-445566@10.88.99.11:3128";
const HANDLE = "s5-person@example.test", PROFILE_NAME = "S5 Real Person";

async function rig(t: TestContext, seedNotices?: unknown) {
  const { home, rolesDir } = tempHome([
    { id: "coder", name: "Coder", persona: "p", runtime: "chat", accounts: [{ id: "a", use: "*" }] },
    { id: "solo", name: "Solo", persona: "p", runtime: "chat", accounts: [{ id: "b", use: "codech" }], routing: { groups: { fast: { members: ["codech/m"] } } } },
    { id: "native", name: "Native", persona: "p", runtime: { kind: "external", agent: "claude-code" }, accounts: [] },
  ]);
  mkdirSync(join(home, ".claude"), { recursive: true }); // the machine's default Claude Code login (Code's)
  if (seedNotices) { mkdirSync(join(home, "state"), { recursive: true }); writeFileSync(purposeNoticesFile(home), JSON.stringify(seedNotices)); }
  const crane = new Crane({ home, rolesDir, userHome: home });
  crane.changePool((v: any) => v.add({ id: "codech", name: "Code 渠道", protocol: "openai", baseUrl: "http://127.0.0.1:9/v1", key: CODE_KEY, defaultModel: "m", purpose: "code" }));
  crane.changePool((v: any) => v.add({ id: "botch", name: "Bot 渠道", protocol: "openai", baseUrl: "http://127.0.0.1:9/v1", key: BOT_KEY, defaultModel: "m", purpose: "bot" }));
  crane.changePool((v: any) => v.update("codech", { proxies: [PROXY] }));
  const bot = crane.bots.create({ kind: "api", name: "索引 Bot", transport: "native", runtimeBinding: { mode: "chat", credentialSource: "none" } } as any);
  crane.changePool((v: any) => v.editProvider("botch", (p: any) => { p.botAllow = [bot.id]; }));
  crane.botRuntimeCredentials.setApiKey(bot.id, BOT_OWN_KEY);
  const inst = crane.providerInstances.create({ agent: "codex", provision: false, purpose: "bot", displayName: "Bot 的 Codex" } as any);
  const { account } = crane.botAccounts.beginLogin({ platformId: "grok", botId: bot.id, proxyUrl: ACC_PROXY });
  crane.botAccounts.completeLogin(account.id, { displayName: PROFILE_NAME, handle: HANDLE });
  crane.reload();
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false } as any);
  t.after(async () => { await crane.gateway.stop().catch(() => {}); server.closeAllConnections?.(); server.close(); await crane.close(); });
  const headers = { authorization: `Bearer ${devices.create("s5").token}`, "content-type": "application/json" };
  const api = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers });
  return { crane, api, home, bot, inst, account };
}

/** Every string leaf (6+ chars) of every file under these paths: what the index must never echo. */
function storedStrings(paths: string[]): string[] {
  const out = new Set<string>();
  const walk = (x: unknown) => {
    if (typeof x === "string") { if (x.length >= 6) out.add(x); }
    else if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === "object") Object.values(x).forEach(walk);
  };
  const visit = (p: string) => {
    if (!existsSync(p)) return;
    if (statSync(p).isDirectory()) { for (const f of readdirSync(p)) visit(join(p, f)); return; }
    try { walk(JSON.parse(readFileSync(p, "utf8"))); } catch { /* not JSON */ }
  };
  paths.forEach(visit);
  return [...out];
}

test("S5 index: every side's accounts in one list, purposes locked, usedBy from the real bindings", async (t) => {
  const r = await rig(t);
  const res = await r.api("/api/pool/entries");
  assert.equal(res.status, 200);
  const { entries, notices } = await res.json() as any;
  const by = (uid: string) => entries.find((e: any) => e.uid === uid);
  assert.deepEqual(notices, []);
  assert.ok(entries.every((e: any) => e.locked === true && (e.purpose === "code" || e.purpose === "bot")));
  assert.deepEqual([by("vault:codech").purpose, by("vault:codech").type, by("vault:codech").hasProxy, by("vault:codech").keys], ["code", "api-key", true, 1]);
  assert.deepEqual(by("vault:codech").usedBy.roles.sort(), ["coder", "solo"]); // "*" and a direct binding
  assert.deepEqual([by("vault:codech").usedBy.bots, by("vault:codech").usedBy.groups], [[], ["solo/fast"]]);
  assert.deepEqual([by("vault:botch").purpose, by("vault:botch").usedBy.roles, by("vault:botch").usedBy.bots], ["bot", [], [r.bot.id]]); // "*" never holds a Bot channel
  assert.deepEqual([by(`inst:${r.inst.id}`).purpose, by(`inst:${r.inst.id}`).type, by(`inst:${r.inst.id}`).label], ["bot", "cli-subscription", "Bot 的 Codex"]);
  assert.deepEqual([by("native:claude-code").purpose, by("native:claude-code").subtype, by("native:claude-code").usedBy.roles], ["code", "system-default", ["native"]]);
  assert.equal(by("native:codex"), undefined); // no ~/.codex on this machine
  const web = by(`botacc:${r.account.id}`);
  assert.deepEqual([web.type, web.purpose, web.status, web.label, web.hasProxy, web.usedBy.bots], ["bot-web", "bot", "ok", "Grok Bot 账号 1", true, [r.bot.id]]);
  assert.deepEqual([by(`botkey:${r.bot.id}`).purpose, by(`botkey:${r.bot.id}`).subtype], ["bot", "bot-private-key"]);
});

test("S5 index: no key, proxy, base URL or sign-in identity in the output (reverse check against every stored value)", async (t) => {
  const r = await rig(t);
  const text = await (await r.api("/api/pool/entries")).text();
  const forbidden = [CODE_KEY, BOT_KEY, BOT_OWN_KEY, PROXY, ACC_PROXY, "s5-proxy-pass-998877", "acc-proxy-pass-445566", "10.77.66.55", "10.88.99.11", "s5user", "accuser",
    HANDLE, PROFILE_NAME, "127.0.0.1:9",
    ...storedStrings([join(r.home, "secrets"), r.crane.vault.secretsFile, r.crane.botAccounts.secretsFile, r.crane.botAccounts.proxyFile])];
  assert.ok(forbidden.length > 14, "the stores hold the synthetic secrets");
  for (const s of forbidden) assert.ok(!text.includes(s), `leaked: ${s.slice(0, 4)}…`);
  assert.ok(!/fp|fingerprint|last4|assignedProxy|baseUrl|handle|externalId|partition/i.test(text));
});

test("S5 notices: only unconfirmed ones are shown, redacted; 「知道了」 removes one for good, also after a restart", async (t) => {
  const seed = { version: 1, notices: [
    { key: "channel:old", kind: "channel-conflict", providerId: "old", botIds: ["b1"], text: "渠道「旧」之前同时给 Code 和 Bot 用，现在归 Code。", at: 1 },
    { key: "bot-cli:b2", kind: "bot-cli-unavailable", botIds: ["b2"], text: `Bot「二」的隔离 CLI 登录没能转成 Bot 专用账号：OPENAI_API_KEY=${CODE_KEY}`, at: 2 },
    { key: "bot-cli:b3", kind: "bot-cli-inherit", botIds: ["b3"], text: "已经看过", at: 3, ackedAt: 4 },
  ] };
  const r = await rig(t, seed);
  const list = async () => ((await (await r.api("/api/pool/entries")).json()) as any).notices;
  const first = await list();
  assert.deepEqual(first.map((n: any) => n.key), ["channel:old", "bot-cli:b2"]);
  assert.ok(!JSON.stringify(first).includes(CODE_KEY));
  assert.equal((await r.api(`/api/pool/notices/${encodeURIComponent("channel:old")}/ack`, { method: "POST" })).status, 200);
  assert.equal((await r.api("/api/pool/notices/channel:old/ack", { method: "POST" })).status, 200); // idempotent
  assert.equal((await r.api("/api/pool/notices/nope/ack", { method: "POST" })).status, 404);
  assert.deepEqual((await list()).map((n: any) => n.key), ["bot-cli:b2"]);
  // Kept in the file (acked), so a later startup migration never raises it again.
  const stored = JSON.parse(readFileSync(purposeNoticesFile(r.home), "utf8")).notices;
  assert.equal(stored.length, 3);
  assert.equal(typeof stored.find((n: any) => n.key === "channel:old").ackedAt, "number");
  const again = new Crane({ home: r.home, rolesDir: join(r.home, "roles.d"), userHome: r.home });
  t.after(() => again.close());
  assert.equal(JSON.parse(readFileSync(purposeNoticesFile(r.home), "utf8")).notices.filter((n: any) => !n.ackedAt).length, 1);
});
