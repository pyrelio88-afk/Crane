import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { credentialsView } from "../src/credentials.ts";

const SRC = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

const providers = [
  { id: "ds", accounts: [{ only: "coder", enabled: true }, { only: "writer", enabled: true }] },
  { id: "mine", owner: "coder", accounts: [{ only: "coder", enabled: true }, { only: "coder", enabled: false }] },
  { id: "theirs", owner: "writer", accounts: [{ only: "writer" }] },
];

test("credentials view: source, bound and own providers, role-only accounts, stand-in, profile folder", () => {
  assert.deepEqual(credentialsView({ id: "coder", runtime: "agent", poolBindings: ["*"] }, providers),
    { source: "shared", providers: ["*"], ownProviders: [], roleOnlyAccounts: 1, standIn: true });
  assert.deepEqual(credentialsView({ id: "coder", runtime: "agent", poolBindings: ["mine"] }, providers),
    { source: "own", providers: ["mine"], ownProviders: ["mine"], roleOnlyAccounts: 1, standIn: false });
  assert.equal(credentialsView({ id: "coder", runtime: "agent", poolBindings: ["mine", "ds"] }, providers).source, "provider");
  assert.equal(credentialsView({ id: "coder", runtime: "agent", poolBindings: ["mine", "*"] }, providers).source, "own");
  assert.equal(credentialsView({ id: "coder", runtime: "agent", poolBindings: ["mine", "*"] }, providers).standIn, true);
  assert.equal(credentialsView({ id: "coder", runtime: "agent", poolBindings: [] }, providers).source, "inline");
  const ext = credentialsView({ id: "coder", runtime: { kind: "external", agent: "codex", profileDir: "/h/.crane/p/coder" }, poolBindings: [] }, providers);
  assert.equal(ext.source, "external"); assert.equal(ext.profileDir, "/h/.crane/p/coder"); assert.equal(ext.agent, "codex");
  assert.equal("profileDir" in credentialsView({ id: "coder", runtime: { kind: "external", agent: "codex" } }), false);
});

test("credentials view: never carries a secret, whatever the providers hold", () => {
  const leaky = [{ id: "ds", keys: [{ id: "k1", value: "sk-live-SECRET" }], headers: { Authorization: "Bearer SECRET" }, proxies: ["socks5://u:SECRET@h"], accounts: [{ only: "coder", value: "SECRET" }] }] as any;
  const out = JSON.stringify(credentialsView({ id: "coder", runtime: "agent", poolBindings: ["ds"] }, leaky));
  assert.doesNotMatch(out, /SECRET|sk-live|Bearer|socks5/);
  assert.deepEqual(Object.keys(JSON.parse(out)).sort(), ["ownProviders", "providers", "roleOnlyAccounts", "source", "standIn"]);
});

test("credentials wiring: info() carries the view and GET /roles/:id/credentials serves it", () => {
  const engine = SRC("src/engine.ts"), server = SRC("src/server.ts");
  assert.match(engine, /credentials: this\.credentials\(\),/);
  assert.match(engine, /a\.poolProviders = \(\) => this\.vault\.list\(\);/);
  assert.match(server, /parts\[2\] === "credentials" && parts\.length === 3 && m === "GET"\) return json\(res, 200, agent\.credentials\(\)\)/);
});

test("credentials view: the shared pool does not count accounts on noStandIn providers unless bound by name", () => {
  const ps = [{ id: "a", accounts: [{ only: "coder" }] }, { id: "solo", noStandIn: true, accounts: [{ only: "coder" }, { only: "coder" }] }];
  assert.equal(credentialsView({ id: "coder", runtime: "agent", poolBindings: ["*"] }, ps).roleOnlyAccounts, 1);
  assert.equal(credentialsView({ id: "coder", runtime: "agent", poolBindings: ["*", "solo"] }, ps).roleOnlyAccounts, 3);
});

test("promptTokens wiring on engine", () => {
  assert.match(SRC("src/engine.ts"), /promptTokens: this\.promptTokens\(\),/);
});
