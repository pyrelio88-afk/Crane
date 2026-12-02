import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { scrubbedEnv } from "../src/security/env.ts";
import { isBlockedAddress, assertPublicUrl, safeFetch } from "../src/security/net.ts";
import { bash, web_fetch } from "../src/tools/index.ts";
import { toolContext } from "../src/runtimes/index.ts";
import { tempHome } from "./helpers.ts";

test("scrubbedEnv keeps the allowlist and drops secrets", () => {
  const env = scrubbedEnv({
    PATH: "/bin", HOME: "/h", LANG: "zh_CN.UTF-8", LC_ALL: "C", TERM: "xterm",
    DEEPSEEK_API_KEY: "sk-1", GITHUB_TOKEN: "t", MY_SECRET: "s", DB_PASSWORD: "p", RANDOM_VAR: "r",
    GOPATH: "/go", NPM_AUTH_TOKEN: "x",
  }, { passthrough: ["GOPATH", "NPM_AUTH_TOKEN"], set: { CRANE_ROLE: "coder", EVIL_KEY: "k" } });
  assert.deepEqual(Object.keys(env).sort(), ["CRANE_ROLE", "GOPATH", "HOME", "LANG", "LC_ALL", "PATH", "TERM"]);
});

test("scrubbedEnv drops passed-through vars whose value is a role key", () => {
  const env = scrubbedEnv({ PATH: "/bin", FOO: "sk-very-secret" }, { passthrough: ["FOO"], forbidValues: ["sk-very-secret"] });
  assert.equal(env.FOO, undefined);
});

test("scrubbedEnv handles Windows name casing without duplicate PATH or secret aliases", () => {
  const env = scrubbedEnv({
    Path: "local-bin", systemroot: "C:\\Windows", ComSpec: "C:\\Windows\\System32\\cmd.exe",
    windir: "C:\\Windows", TEMP: "local-temp", my_var: "ordinary", mixed_Token: "synthetic-secret",
  }, { passthrough: ["MY_VAR", "MIXED_TOKEN"], set: { path: "replacement-bin", Plain: "synthetic-key" }, forbidValues: ["synthetic-key"] }, "win32");
  assert.deepEqual(env, { PATH: "replacement-bin", SYSTEMROOT: "C:\\Windows", COMSPEC: "C:\\Windows\\System32\\cmd.exe", WINDIR: "C:\\Windows", TEMP: "local-temp", MY_VAR: "ordinary" });
  assert.deepEqual(scrubbedEnv({ Path: "wrong", PATH: "right" }, {}, "linux"), { PATH: "right" });
});

test("bash tool never sees the role's API keys or other secrets", async () => {
  process.env.CRANE_TEST_API_KEY = "sk-should-not-leak";
  process.env.SOME_TOKEN = "tok-should-not-leak";
  process.env.PLAIN_VAR = "plain-should-not-leak";
  const { home } = tempHome([]);
  const role: any = { id: "r", workspace: home, accounts: [{ id: "a", apiKeyEnv: "CRANE_TEST_API_KEY" }], envPassthrough: ["PLAIN_VAR_X"] };
  const ctx: any = toolContext(role, {} as any);
  const out = await bash.run({ command: process.platform === "win32" ? "set" : "env" }, ctx);
  assert.match(out, /PATH=/);
  assert.match(out, /CRANE_ROLE=r/);
  assert.doesNotMatch(out, /should-not-leak/);
  delete process.env.CRANE_TEST_API_KEY; delete process.env.SOME_TOKEN; delete process.env.PLAIN_VAR;
});

test("isBlockedAddress covers loopback, private, link-local, ULA, mapped v4", () => {
  for (const ip of ["127.0.0.1", "127.1.2.3", "10.0.0.5", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254",
    "0.0.0.0", "100.64.0.1", "::1", "::", "fc00::1", "fd12:3456::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1",
    "::ffff:192.168.0.1", "64:ff9b::a00:1", "[::1]", "224.0.0.1", "255.255.255.255"])
    assert.equal(isBlockedAddress(ip), true, ip);
  for (const ip of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8", "100.128.0.1"])
    assert.equal(isBlockedAddress(ip), false, ip);
});

test("assertPublicUrl blocks localhost names and private literals, allows explicit exceptions", async () => {
  await assert.rejects(assertPublicUrl("http://127.0.0.1:23119/connector/ping"), /blocked/);
  await assert.rejects(assertPublicUrl("http://localhost:8080/"), /blocked/);
  await assert.rejects(assertPublicUrl("http://[::1]/"), /blocked/);
  await assert.rejects(assertPublicUrl("http://169.254.169.254/latest/meta-data"), /blocked/);
  await assert.rejects(assertPublicUrl("http://0.0.0.0:7788/"), /blocked/);
  await assert.rejects(assertPublicUrl("file:///etc/passwd"), /only http/);
  await assertPublicUrl("http://127.0.0.1:23119/", { allowPrivate: ["127.0.0.1:23119"] });
  await assertPublicUrl("http://93.184.215.14/");
});

test("web_fetch refuses loopback and redirects into private addresses", async () => {
  const inner = createServer((_q, r) => r.end("INTERNAL SECRET"));
  await new Promise<void>((r) => inner.listen(0, "127.0.0.1", r));
  const innerPort = (inner.address() as any).port;
  const outer = createServer((q, r) => {
    if (q.url === "/hop") { r.writeHead(302, { location: `http://localhost:${innerPort}/` }); return r.end(); }
    if (q.url === "/hop-ip") { r.writeHead(301, { location: `http://127.0.0.1:${innerPort}/` }); return r.end(); }
    r.writeHead(200, { "content-type": "text/html" }); r.end("<p>public <b>page</b></p>");
  });
  await new Promise<void>((r) => outer.listen(0, "127.0.0.1", r));
  const outerPort = (outer.address() as any).port;
  const ctx: any = { workspace: "/tmp", roleId: "r" };

  await assert.rejects(web_fetch.run({ url: `http://127.0.0.1:${innerPort}/` }, ctx), /blocked/);
  // pretend the outer server is "public" by allowing exactly it; redirects into others stay blocked
  const allowed: any = { ...ctx, net: { allowPrivate: [`127.0.0.1:${outerPort}`] } };
  assert.match(await web_fetch.run({ url: `http://127.0.0.1:${outerPort}/` }, allowed), /HTTP 200\n public page/);
  await assert.rejects(web_fetch.run({ url: `http://127.0.0.1:${outerPort}/hop` }, allowed), /blocked/);
  await assert.rejects(web_fetch.run({ url: `http://127.0.0.1:${outerPort}/hop-ip` }, allowed), /blocked/);
  const r = await safeFetch(`http://127.0.0.1:${innerPort}/`, { policy: { allowPrivate: [`127.0.0.1:${innerPort}`] } });
  assert.equal(r.text, "INTERNAL SECRET");
  inner.close(); outer.close();
});

test("browser tool refuses private URLs before launching ego lite", async () => {
  const { browser } = await import("../src/tools/browser.ts");
  const ctx: any = { workspace: "/tmp", roleId: "r" };
  await assert.rejects(browser.run({ args: "open http://127.0.0.1:23119/api" }, ctx), /blocked/);
  await assert.rejects(browser.run({ args: "eval", stdin: "location='http://192.168.1.1/admin'" }, ctx), /blocked/);
});
