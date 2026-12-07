import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { redactText, redactLogText, redactDeep, registerSecret, clearKnownSecrets, looksSecret, sanitizeUrlForError, maskIdentity, redactIdentities } from "../src/security/redact.ts";
import { parseProxyUrl } from "../src/net/local-proxy-bridge.ts";
// @ts-expect-error redact.mjs is plain JS
import { redactText as electronRedactText, redactLogText as electronRedactLogText } from "../desktop/electron/redact.mjs";
import { spillOutput } from "../src/context.ts";
import { Crane } from "../src/engine.ts";
import { fakeModel, tempHome } from "./helpers.ts";

const SAMPLES: [string, string][] = [
  ["anthropic", "key sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 end"],
  ["openai-style", "OPENAI sk-proj-AbCdEfGhIjKlMnOpQrStUvWx12345678"],
  ["openai-style", "deepseek sk-0123456789abcdef0123456789abcdef"],
  ["github", "token ghp_0123456789abcdefghijABCDEFGHIJ0123456789"],
  ["github", "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyzABCDEFGHIJ"],
  ["aws-key-id", "aws AKIAIOSFODNN7EXAMPLE"],
  ["slack", "xoxb-1234567890-abcdefghij"],
  ["google-api", "AIzaSyA-1234567890abcdefghijklmnopqrstu"],
  ["huggingface", "hf_abcdefghijklmnopqrstuvwxyzABCDEFGH"],
  ["jwt", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"],
  ["private-key", "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----"],
];

test("redactText: known provider prefixes, PEM and JWT are replaced with a stable fingerprint", () => {
  for (const [rule, s] of SAMPLES) {
    const r = redactText(s);
    assert.notEqual(r, s, `${rule}: ${s}`);
    assert.match(r, new RegExp(`«secret:${rule}:[0-9a-f]{8}»`), `${rule}: ${r}`);
    assert.equal(redactText(r), r, "idempotent");
  }
  assert.equal(redactText("sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"), redactText("sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"), "same secret, same mark");
});

test("redactText: Authorization / x-api-key headers keep the scheme, lose the value", () => {
  assert.equal(redactText("Authorization: Bearer abcdef123456789"), `Authorization: Bearer ${redactText("Authorization: Bearer abcdef123456789").split("Bearer ")[1]}`);
  for (const s of [
    `curl -H "Authorization: Bearer abcdefghijk12345" https://x`,
    `{"authorization":"token abcdefghijk12345"}`,
    `Authorization: Basic dXNlcjpwYXNzd29yZA==`,
    `x-api-key: abcdefghijk12345`,
    `"x-goog-api-key": "abcdefghijk12345"`,
  ]) {
    const r = redactText(s);
    assert.doesNotMatch(r, /abcdefghijk12345|dXNlcjpwYXNzd29yZA/, r);
    assert.match(r, /«secret:(authorization|api-key-header):/);
  }
  assert.match(redactText(`curl -H "Authorization: Bearer abcdefghijk12345"`), /Authorization: Bearer «secret/);
});

test("redactText: .env style KEY=VALUE and JSON secrets; placeholders and numbers untouched", () => {
  const env = "DEEPSEEK_API_KEY=abc123def456ghi\nexport GITHUB_TOKEN=\"qwertyuiop123\"\nDB_PASSWORD=hunter2hunter2\nPATH=/usr/bin\nMAX_TOKENS=4096\nAPI_KEY=${API_KEY}";
  const r = redactText(env);
  assert.doesNotMatch(r, /abc123def456ghi|qwertyuiop123|hunter2hunter2/);
  assert.match(r, /PATH=\/usr\/bin/);
  assert.match(r, /MAX_TOKENS=4096/, "numbers are not secrets");
  assert.match(r, /API_KEY=\$\{API_KEY\}/, "references are not secrets");
  const j = redactText(`{"client_secret": "s3cr3t-value-xyz", "password": 'pa55word!', "max_tokens": "4096"}`);
  assert.doesNotMatch(j, /s3cr3t-value-xyz|pa55word!/);
  assert.match(j, /"max_tokens": "4096"/);
});

test("redactText: ordinary prose and code are left alone", () => {
  for (const s of ["the task is done", "const tokens = countTokens(text);", "sk-short", "Bearer of bad news", "authorization flow explained in docs"])
    assert.equal(redactText(s), s);
  assert.equal(looksSecret("hello"), false);
});

test("registered (known) values are replaced exactly, longest first", () => {
  clearKnownSecrets();
  registerSecret("my-own-random-server-key-42", "key:r");
  registerSecret("short"); // ignored: too short
  const r = redactText("using my-own-random-server-key-42 and short");
  assert.match(r, /«secret:key:r:[0-9a-f]{8}» and short/);
  clearKnownSecrets();
});

test("redactDeep keeps ids and signatures, redacts nested strings", () => {
  const ev = { type: "tool_call", id: 7, callId: "call_1", reasoningSignature: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    call: { id: "c", name: "bash", args: { command: "export OPENAI_API_KEY=sk-proj-AbCdEfGhIjKlMnOpQrStUvWx12345678" } } };
  const r: any = redactDeep(ev);
  assert.equal(r.callId, "call_1");
  assert.equal(r.reasoningSignature, ev.reasoningSignature);
  assert.doesNotMatch(r.call.args.command, /AbCdEfGh/);
  assert.match(ev.call.args.command, /AbCdEfGh/, "input not mutated");
});

test("spill files are redacted", () => {
  const { home } = tempHome([]);
  const out = join(home, "out");
  const big = "x".repeat(200) + " ghp_0123456789abcdefghijABCDEFGHIJ0123456789 " + "y".repeat(200);
  const s = spillOutput(out, "c1", big, 100);
  assert.ok(s.path);
  assert.doesNotMatch(readFileSync(s.path!, "utf8"), /ghp_0123/);
});

test("session logs, usage logs and memory never contain the role key or secrets the tools printed", async () => {
  const KEY = "sk-local-role-key-that-is-long-0001";
  process.env.CRANE_REDACT_TEST_KEY = KEY;
  const leak = `config dump: DEEPSEEK_API_KEY=${KEY} and AWS AKIAIOSFODNN7EXAMPLE`;
  const model = await fakeModel([
    { tools: [{ name: "read_file", args: { path: "a.env" } }] },
    { tools: [{ name: "remember", args: { note: `the user's token is ghp_0123456789abcdefghijABCDEFGHIJ0123456789` } }] },
    { text: `done; I saw ${KEY}` },
  ]);
  const { home, rolesDir } = tempHome([{
    id: "r", name: "R", persona: "p", runtime: "agent", tools: ["read_file", "remember"], snapshots: { enabled: false },
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "CRANE_REDACT_TEST_KEY" }],
  }]);
  const crane = new Crane({ home, rolesDir, userHome: home });
  const ws = crane.agent("r").role.workspace!;
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(ws, "a.env"), leak);
  const final = await crane.send("r", "s1", "read it");
  assert.match(final, /done/);
  const files: string[] = [];
  const walk = (d: string) => { for (const n of readdirSync(d, { withFileTypes: true })) n.isDirectory() ? walk(join(d, n.name)) : files.push(join(d, n.name)); };
  walk(join(home, "roles"));
  if (existsSync(join(home, "usage"))) walk(join(home, "usage"));
  const all = files.filter((f) => !f.includes("snapshots")).map((f) => readFileSync(f, "utf8")).join("\n");
  assert.ok(all.includes("«secret:"), "something was redacted");
  assert.ok(!all.includes(KEY), "role key never on disk");
  assert.ok(!all.includes("AKIAIOSFODNN7EXAMPLE"));
  assert.ok(!all.includes("ghp_0123456789abcdef"));
  // The model received the redacted tool result too (history derives from the log).
  const second = model.requests[1].body.messages.map((m: any) => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n");
  assert.ok(!second.includes(KEY));
  delete process.env.CRANE_REDACT_TEST_KEY;
  await model.close();
  await crane.close();
});

test("electron redact.mjs maintains byte-for-byte parity with src/security/redact.ts and main.mjs wires log redaction", () => {
  const cases = [
    ...SAMPLES.map(([, s]) => s),
    `curl -H "Authorization: Bearer abcdefghijk12345" https://x`,
    `x-api-key: abcdefghijk12345`,
    "DEEPSEEK_API_KEY=abc123def456ghi\nexport GITHUB_TOKEN=\"qwertyuiop123\"\nMAX_TOKENS=4096",
    `{"client_secret": "s3cr3t-value-xyz", "password": 'pa55word!', "max_tokens": "4096"}`,
    "the task is done",
    "Bearer of bad news",
  ];
  for (const input of cases) {
    assert.equal(electronRedactText(input), redactText(input), `parity mismatch for: ${input}`);
  }
  const desktopPkg = JSON.parse(readFileSync(join(process.cwd(), "desktop", "electron", "package.json"), "utf8"));
  assert.ok(desktopPkg.build.files.includes("redact.mjs"), "desktop/electron/package.json must bundle redact.mjs");
  const mainMjs = readFileSync(join(process.cwd(), "desktop", "electron", "main.mjs"), "utf8");
  assert.match(mainMjs, /from "\.\/redact\.mjs"/);
  assert.match(mainMjs, /function log\(line\) \{\s*const safe = redactLogText\(/);
  assert.match(mainMjs, /return redactLogText\(picked\)\.slice\(0, 300\)/);
  assert.match(mainMjs, /function reportRuntimeError\(kind, err\) \{\s*console\.error\([\s\S]*?redactLogText\(String\(err\?\.stack \?\? err\)\)/);
  assert.match(mainMjs, /process\.on\("uncaughtException", \(err\) => \{ reportRuntimeError\(/);
  assert.match(mainMjs, /process\.on\("unhandledRejection", \(err\) => \{ reportRuntimeError\(/);
});

test("desktop and Core diagnostics redact identity, URL credentials and OAuth parameters while keeping failure context", () => {
  const detail = "Connection failed for fixture.operator@example.test to socks5h://fixture-user:fixture-password@proxy.test:1080 and https://accounts.google.com/o/oauth2/v2/auth?state=fixture-state#fixture-fragment with Authorization: Bearer fixture-bearer";
  const output = redactLogText(detail);
  assert.equal(electronRedactLogText(detail), output);
  assert.equal(redactLogText(output), output);
  assert.match(output, /Connection failed for <account>/);
  assert.match(output, /socks5h:\/\/proxy\.test:1080/);
  assert.match(output, /https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth/);
  assert.doesNotMatch(output, /fixture\.operator|fixture-user|fixture-password|fixture-state|fixture-fragment|fixture-bearer/);
  const malformed = "bad proxy https://fixture-user:fixture-password@[malformed?k=fixture-state";
  assert.equal(redactLogText(malformed), "bad proxy https://[malformed");
  assert.equal(electronRedactLogText(malformed), redactLogText(malformed));
});

test("ordinary provider authorization errors retain actionable text without account data in pool state, usage or sessions", async (t) => {
  const secret = "fixture-model-key-for-diagnostics";
  const identity = "fixture.operator@example.test";
  const model = await fakeModel([{ status: 401, body: `Unauthorized for ${identity} using ${secret}. Renew the model key.` }]);
  const dirs = tempHome([{ id: "fixture", name: "Fixture", persona: "Test", runtime: "chat", accounts: [{
    id: "model", provider: "openai", baseUrl: model.url, model: "fixture-model", apiKey: secret,
  }] }]);
  const crane = new Crane({ ...dirs, userHome: dirs.home });
  t.after(async () => {
    await crane.close();
    await model.close();
    rmSync(dirs.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  await assert.rejects(crane.send("fixture", "fixture-turn", "hello"), (error: Error) => {
    assert.match(error.message, /401.*Unauthorized for <account>.*Renew the model key/);
    assert.ok(!error.message.includes(secret));
    return true;
  });
  const state = readFileSync(join(dirs.home, "state", "pool-fixture.json"), "utf8");
  const usage = readdirSync(join(dirs.home, "usage")).filter((name) => name.endsWith(".jsonl"))
    .map((name) => readFileSync(join(dirs.home, "usage", name), "utf8")).join("\n");
  const session = JSON.stringify(crane.session("fixture", "fixture-turn").all());
  for (const text of [state, usage, session]) {
    assert.match(text, /Renew the model key/);
    assert.ok(!text.includes(identity));
    assert.ok(!text.includes(secret));
  }
});

test("sanitizeUrlForError, maskIdentity/redactIdentities, and parseProxyUrl never leak credentials", () => {
  assert.equal(sanitizeUrlForError("https://u:pw@example.com/a/b?token=secret#frag"), "https://example.com/a/b");
  assert.equal(sanitizeUrlForError("http://user:sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789@bad host/path?k=1"), "http://***@bad host/path");
  assert.equal(maskIdentity("someone@example.test · Team"), "s***@e***.test · Team");
  assert.equal(redactIdentities("user someone@example.test failed"), "user s***@e***.test failed");
  assert.throws(
    () => parseProxyUrl("socks5://user:supersecretpass@bad host:99999"),
    (err: any) => !String(err?.message ?? "").includes("supersecretpass") && !String(err?.message ?? "").includes("user:"),
  );
});
