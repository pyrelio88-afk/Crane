/**
 * A9 (spec §6 "必须真实测试"): features the spec lists as unverified that a Linux headless Core can verify
 * over real HTTP on an isolated temp home with synthetic data. Desktop-shell parts are covered by cargo test in desktop/tauri.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { tempHome, fakeModel } from "./helpers.ts";
import { fakeConnectProxy } from "./helpers-proxy.ts";
import { Crane } from "../src/engine.ts";
import { ProviderVault } from "../src/vault.ts";
import { startServer } from "../src/server.ts";

async function boot(t: any, roles: any[] = [{ id: "r", name: "r", persona: "p", runtime: "chat", accounts: [] }], prep?: (home: string) => void) {
  const dirs = tempHome(roles as any);
  prep?.(dirs.home);
  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false });
  const { token } = devices.create("a9");
  t.after(async () => { await crane.close(); server.closeAllConnections(); await new Promise<void>((d) => server.close(() => d())); });
  const h = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const api = async (path: string, method = "GET", body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}/api${path}`, { method, headers: h, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await r.text();
    let json: any; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, body: json };
  };
  return { crane, api, home: dirs.home };
}

test("A9-H1 归档 Bot: archive / unarchive over HTTP is idempotent, validated and listed", async (t) => {
  const { api } = await boot(t);
  const made = await api("/bots", "POST", { name: "归档测试", kind: "api" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const id = made.body.id;
  const archived = await api(`/bots/${id}`, "PATCH", { archived: true });
  assert.equal(archived.status, 200);
  assert.equal(typeof archived.body.archivedAt, "number");
  const again = await api(`/bots/${id}`, "PATCH", { archived: true });
  assert.equal(again.body.archivedAt, archived.body.archivedAt, "archiving twice keeps the first time");
  assert.equal((await api(`/bots/${id}`, "PATCH", { archived: "yes" })).status, 400);
  const listed = (await api("/bots")).body.bots.find((b: any) => b.id === id);
  assert.equal(listed.archivedAt, archived.body.archivedAt, "the list shows it as archived");
  const back = await api(`/bots/${id}`, "PATCH", { archived: false });
  assert.equal(back.status, 200);
  assert.equal(back.body.archivedAt, undefined);
});

test("A9-H2 Code pool proxy isolation end to end: a role turn goes out through the slot's own proxy", async (t) => {
  const model = await fakeModel([{ text: "经代理回复" }]);
  const proxy = await fakeConnectProxy();
  t.after(() => proxy.close());
  const roles = [{ id: "coder", name: "coder", persona: "p", runtime: "chat", model: "m", snapshots: { enabled: false }, projectInstructions: false, accounts: [{ id: "pool", use: "px" }] }];
  const { crane } = await boot(t, roles, (home) => {
    const vault = new ProviderVault(home, { userHome: home });
    vault.add({ id: "px", name: "Px", protocol: "openai", baseUrl: model.url, defaultModel: "m", models: ["m"], proxies: [`http://pu:pp@127.0.0.1:${proxy.port}`] });
    vault.addKey("px", "sk-a9-e2e-key-111111", "K");
  });
  const slots = crane.agents.get("coder")!.pool.slots;
  assert.equal(slots.length, 1);
  assert.ok((slots[0].cfg as any).proxyUrl, "the slot carries its dedicated proxy");
  const reply = await crane.agents.get("coder")!.pool.complete({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [] } as any);
  assert.equal(reply.text, "经代理回复");
  assert.equal(proxy.seen.length, 1, "exactly one tunnel through the slot's proxy");
  assert.ok(proxy.seen[0].relayed > 0);
  assert.equal(model.requests.length, 1);
  assert.equal(model.requests[0].headers.authorization, "Bearer sk-a9-e2e-key-111111");
});

test("A9-H3 Magpie is described only as a one-time import, never as a runtime or a sync (stale copy removed)", async () => {
  const { readFileSync } = await import("node:fs");
  for (const file of ["../src/cli.ts", "../src/runtimes/catalog.ts"]) {
    const src = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(src, /Magpie usage sync|无需安装或运行 Magpie|Magpie is not required/, file);
  }
});
