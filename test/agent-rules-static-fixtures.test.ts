// The checkers in test/support/agent-rules.ts must flag real violations (and only those).
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkFailClosed, checkSecretLogging, checkUserAgent } from "./support/agent-rules.ts";

test("User-Agent checker: flags spoofed or rewritten UAs, accepts CRANE_USER_AGENT", () => {
  const bad = [
    `const h = { "user-agent": "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36" };`,
    `const h = { "User-Agent": "claude-cli/1.0.0" };`,
    `const h = { userAgent: someOtherUa };`,
    `headers.set("user-agent", "curl/8.0");`,
    `win.webContents.setUserAgent(x);`,
    `session.userAgent = "x";`,
    "const ua = `Mozilla/5.0 ${os}`;",
  ];
  for (const src of bad) assert.ok(checkUserAgent("src/x.ts", src).length > 0, src);
  const good = [
    `const h = { accept: "application/json", "user-agent": CRANE_USER_AGENT };`,
    "const h = { \"user-agent\": `${CRANE_USER_AGENT} (research check)` };",
    `headers.set("user-agent", CRANE_USER_AGENT);`,
    `const h = { ...opts.headers };`,
  ];
  for (const src of good) assert.deepEqual(checkUserAgent("src/x.ts", src), [], src);
});

test("fail-closed checker: flags a direct fetch after proxiedFetch fails, accepts the no-proxy branch", () => {
  const bad = [
    `async function f(u, i, p) { try { return await proxiedFetch(u, i, p); } catch { return await fetch(u, i); } }`,
    `async function f(u, i, p) { return proxiedFetch(u, i, p).catch(() => fetch(u, i)); }`,
    `const f = async (u, i, p) => proxiedFetch(u, i, p).then((r) => r, () => safeFetch(u, i));`,
    `async function f(u, i, p) { let r; try { r = await proxiedFetch(u, i, p); } catch (e) { if (e instanceof ProxyTunnelError) r = await fetch(u, i); } return r; }`,
  ];
  for (const src of bad) assert.ok(checkFailClosed("src/x.ts", src).length > 0, src);
  const good = [
    `async function f(u, i, p) { return p ? await proxiedFetch(u, i, p) : await fetch(u, i); }`,
    `async function f(u, i, p) { try { return await proxiedFetch(u, i, p); } catch (e) { throw new HttpError(503, String(e)); } }`,
    `async function g(u, i) { try { return await fetch(u, i); } catch { return await fetch(u, i); } }`,
  ];
  for (const src of good) assert.deepEqual(checkFailClosed("src/x.ts", src), [], src);
});

test("secret-logging checker: flags secret-named values in log calls, ignores labels and env-var names", () => {
  const bad = [
    `console.log("key", apiKey);`,
    "console.error(`proxy ${slot.proxyUrl} failed`);",
    `console.warn({ apiKey });`,
    `process.stderr.write(cfg.password + "\\n");`,
    `console.info(account.refreshToken);`,
  ];
  for (const src of bad) assert.ok(checkSecretLogging("src/x.ts", src).length > 0, src);
  const good = [
    `console.log(JSON.stringify({ pass: ok, results }));`,
    "console.log(`${p.apiKeyEnv ?? \"(no key)\"}`);",
    `console.error(redact(String(e)));`,
  ];
  for (const src of good) assert.deepEqual(checkSecretLogging("src/x.ts", src), [], src);
});
