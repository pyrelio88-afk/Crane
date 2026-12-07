import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ProviderVault, type VaultProvider } from "../src/vault.ts";

const TEST_KEY = "synthetic-probe-exact-key-123456";
const PRIVATE_URL = "https://private-gateway.example.test/custom/v1";
const CAP = 1_000_000;
const encode = (text: string) => new TextEncoder().encode(text);

function fixture(t: TestContext, input: Parameters<ProviderVault["add"]>[0] = { name: "private", baseUrl: PRIVATE_URL, key: TEST_KEY }) {
  const home = mkdtempSync(join(tmpdir(), "crane-probe-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const vault = new ProviderVault(home);
  // Credentials are synthetic and memory-only; never invoke OS credential storage.
  let secrets: Record<string, string> = {};
  t.mock.method(vault as any, "secrets", () => ({ ...secrets }));
  const writes = t.mock.method(vault as any, "writeSecrets", (value: Record<string, string>) => { secrets = { ...value }; });
  const provider = vault.add(input);
  const editMetadata = (edit: (p: VaultProvider) => void) => {
    const data = JSON.parse(readFileSync(vault.file, "utf8"));
    edit(data.providers.find((p: VaultProvider) => p.id === provider.id));
    writeFileSync(vault.file, JSON.stringify(data));
  };
  return { vault, provider, writes, editMetadata, setSecret: (id: string, value?: string) => {
    if (value === undefined) delete secrets[id]; else secrets[id] = value;
  } };
}

function streamed(text: string, init?: ResponseInit) {
  const bytes = encode(text);
  let offset = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset === bytes.length) { controller.close(); return; }
      const end = Math.min(offset + 31_337, bytes.length);
      controller.enqueue(bytes.subarray(offset, end)); offset = end;
    },
  }, { highWaterMark: 0 }), init);
}
const reply = (text: string, init?: ResponseInit) => (async () => streamed(text, init)) as typeof fetch;

function safeFailure(vault: ProviderVault, provider: VaultProvider, result: Awaited<ReturnType<ProviderVault["test"]>>) {
  assert.equal(result.ok, false);
  assert.deepEqual(result.models, []);
  assert.ok(result.error);
  const saved = vault.get(provider.id)!;
  assert.equal(provider.keys.length ? saved.keyChecks?.[provider.keys[0].id]?.ok : saved.checked?.ok, false);
  for (const text of [JSON.stringify(result), JSON.stringify(vault.view(saved)), readFileSync(vault.file, "utf8")]) {
    assert.ok(!text.includes(TEST_KEY), "no exact request key in results or metadata");
  }
  assert.equal(saved.defaultModel, provider.defaultModel);
  assert.equal(existsSync(vault.secretsFile), false);
}

test("probe: private gateway discovery is a single metadata-only GET, never default selection or credential export", async (t) => {
  const { vault, provider, writes } = fixture(t);
  const beforeWrites = writes.mock.callCount();
  let calls = 0;
  const result = await vault.test(provider.id, undefined, (async (url, init) => {
    calls++;
    assert.equal(String(url), `${PRIVATE_URL}/models`);
    assert.equal(init?.method, "GET"); assert.equal(init?.body, undefined);
    assert.equal(init?.redirect, "error"); assert.ok(init?.signal);
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${TEST_KEY}`);
    return streamed(JSON.stringify({ data: [{ id: "private/vendor:custom-model" }, { name: "模型/本地" }], token: TEST_KEY }));
  }) as typeof fetch);
  assert.equal(calls, 1); assert.equal(result.ok, true);
  assert.deepEqual(result.models, ["private/vendor:custom-model", "模型/本地"]);
  assert.equal(result.keyId, provider.keys[0].id);
  const saved = vault.get(provider.id)!;
  assert.deepEqual(saved.models, result.models); assert.equal(saved.checked?.ok, true);
  assert.equal(saved.defaultModel, undefined); assert.deepEqual(vault.expand({ id: "bound", use: provider.id }), []);
  assert.ok(!JSON.stringify([result, vault.view(saved)]).includes(TEST_KEY));
  assert.equal(writes.mock.callCount(), beforeWrites); assert.equal(existsSync(vault.secretsFile), false);
});

test("probe: Anthropic authentication and models/name shape preserve a manually chosen model", async (t) => {
  const { vault, provider } = fixture(t, { name: "private-anthropic", baseUrl: PRIVATE_URL, protocol: "anthropic", key: TEST_KEY, defaultModel: "manual-only" });
  const result = await vault.test(provider.id, provider.keys[0].id, (async (_url, init) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("x-api-key"), TEST_KEY); assert.equal(headers.get("anthropic-version"), "2023-06-01");
    assert.equal(headers.get("authorization"), null);
    return streamed(JSON.stringify({ models: [{ name: "private/model" }, { id: "private/other", name: "Other model" }] }));
  }) as typeof fetch);
  assert.equal(result.ok, true); assert.deepEqual(result.models, ["private/model", "private/other"]);
  assert.equal(vault.get(provider.id)!.defaultModel, "manual-only");
});

for (const field of ["data", "models"]) test(`probe: empty ${field} accepts a keyless connection and permits manual model entry`, async (t) => {
  const { vault, provider } = fixture(t, { preset: "ollama" });
  vault.update(provider.id, { models: ["old-advertisement"] });
  const result = await vault.test(provider.id, undefined, (async (url, init) => {
    assert.equal(String(url), "http://localhost:11434/v1/models");
    assert.equal(new Headers(init?.headers).get("authorization"), null);
    return streamed(JSON.stringify({ [field]: [] }));
  }) as typeof fetch);
  assert.equal(result.ok, true); assert.equal(result.error, undefined); assert.deepEqual(result.models, []);
  assert.equal(vault.get(provider.id)!.checked?.ok, true); assert.deepEqual(vault.get(provider.id)!.models, []);
  assert.equal(vault.get(provider.id)!.defaultModel, undefined);
  vault.update(provider.id, { defaultModel: "unadvertised-manual-model" });
  assert.equal(vault.expand({ id: "bound", use: provider.id })[0].model, "unadvertised-manual-model");
});

const invalidBodies: [string, string][] = [
  ["HTML with exact key echo", `<html>Login: ${TEST_KEY}</html>`],
  ["plain text with exact key echo", TEST_KEY],
  ["truncated JSON", '{"data":['], ["null", "null"], ["array root", "[]"], ["missing list", "{}"],
  ["error object", JSON.stringify({ error: TEST_KEY })],
  ["non-array data", '{"data":{}}'], ["non-array models", '{"models":"m"}'],
  ["invalid data with valid fallback", '{"data":null,"models":[]}'],
  ["valid data with invalid models", '{"data":[],"models":42}'],
  ["null entry", '{"data":[null]}'], ["string entry", '{"models":["m"]}'],
  ["missing id/name", '{"data":[{}]}'], ["numeric id", '{"data":[{"id":42}]}'],
  ["empty id", '{"data":[{"id":""}]}'], ["padded name", '{"models":[{"name":" m "}]}'],
  ["control character", JSON.stringify({ data: [{ id: "bad\nmodel" }] })],
  ["oversized id", JSON.stringify({ data: [{ id: "m".repeat(257) }] })],
  ["invalid id with name fallback", '{"data":[{"id":null,"name":"m"}]}'],
  ["invalid name alongside id", '{"data":[{"id":"m","name":false}]}'],
  ["partially valid list", '{"data":[{"id":"m"},{}]}'],
  ["too many entries", JSON.stringify({ data: Array.from({ length: 501 }, (_, i) => ({ id: `m-${i}` })) })],
  ["credential echoed as id", JSON.stringify({ data: [{ id: `prefix/${TEST_KEY}/suffix` }] })],
  ["credential echoed as name", JSON.stringify({ models: [{ id: "m", name: TEST_KEY }] })],
];
for (const [name, text] of invalidBodies) test(`probe: HTTP 200 rejects ${name} without replacing prior models`, async (t) => {
  const { vault, provider } = fixture(t);
  vault.update(provider.id, { models: ["previously-advertised"] });
  const result = await vault.test(provider.id, undefined, reply(text));
  safeFailure(vault, provider, result);
  assert.deepEqual(vault.get(provider.id)!.models, ["previously-advertised"]);
});

test("probe: invalid UTF-8 is rejected instead of becoming a replacement-character model", async (t) => {
  const { vault, provider } = fixture(t);
  const body = Buffer.concat([Buffer.from('{"data":[{"id":"'), Buffer.from([0xff]), Buffer.from('"}]}')]);
  safeFailure(vault, provider, await vault.test(provider.id, undefined, (async () => new Response(body)) as typeof fetch));
});

test("probe: absent response body is not a legitimate empty model list", async (t) => {
  const { vault, provider } = fixture(t);
  safeFailure(vault, provider, await vault.test(provider.id, undefined, (async () => new Response(null, { status: 204 })) as typeof fetch));
});

for (const status of [302, 401, 403, 404, 429, 500]) test(`probe: HTTP ${status} cancels without reading or publishing upstream text`, async (t) => {
  const { vault, provider } = fixture(t);
  let reads = 0, cancelled = 0;
  const result = await vault.test(provider.id, undefined, (async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(encode(`${TEST_KEY} https://upstream.test/?token=${TEST_KEY}`)); },
    pull() { reads++; },
    cancel() { cancelled++; return new Promise<void>(() => {}); },
  }, { highWaterMark: 0 }), { status, statusText: `private ${TEST_KEY}` })) as typeof fetch);
  safeFailure(vault, provider, result);
  assert.match(result.error!, new RegExp(`^HTTP ${status}`));
  assert.ok(!result.error!.includes("https://")); assert.equal(reads, 0); assert.equal(cancelled, 1);
});

test("probe: cap counts streamed bytes, ignores a false Content-Length and cancels without awaiting cancellation", async (t) => {
  const { vault, provider } = fixture(t);
  let reads = 0, cancelled = 0;
  let signal: AbortSignal | undefined;
  const chunk = encode("界".repeat(133_334));
  const result = await vault.test(provider.id, undefined, (async (_url, init) => {
    signal = init!.signal!;
    return new Response(new ReadableStream({
      pull(controller) { reads++; controller.enqueue(chunk); },
      cancel() { cancelled++; return new Promise<void>(() => {}); },
    }, { highWaterMark: 0 }), { headers: { "content-length": "1" } });
  }) as typeof fetch);
  safeFailure(vault, provider, result);
  assert.match(result.error!, /1 MB/); assert.equal(reads, 3); assert.equal(cancelled, 1); assert.equal(signal?.aborted, true);
});

test("probe: exactly 1 MB, 500 entries and 256-character ids are supported", async (t) => {
  const { vault, provider } = fixture(t);
  const ids = Array.from({ length: 500 }, (_, i) => i === 499 ? "m".repeat(256) : `model-${i}`);
  const text = JSON.stringify({ data: ids.map((id) => ({ id })) });
  const result = await vault.test(provider.id, undefined, reply(text + " ".repeat(CAP - encode(text).length)));
  assert.equal(result.ok, true); assert.deepEqual(result.models, ids); assert.deepEqual(vault.get(provider.id)!.models, ids);
});

test("probe: the 15-second deadline bounds even an uncooperative fetch and cancels its late response", async (t) => {
  const { vault, provider } = fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const response = Promise.withResolvers<Response>(), cancelled = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined;
  const pending = vault.test(provider.id, undefined, ((_url, init) => { signal = init!.signal!; return response.promise; }) as typeof fetch);
  t.mock.timers.tick(14_999); assert.equal(signal?.aborted, false);
  t.mock.timers.tick(1);
  const result = await pending;
  safeFailure(vault, provider, result); assert.match(result.error!, /15/); assert.equal(result.ms, 15_000); assert.equal(signal?.aborted, true);
  response.resolve(new Response(new ReadableStream({ cancel() { cancelled.resolve(); } }, { highWaterMark: 0 })));
  await cancelled.promise;
});

test("probe: headers and stalled body share one deadline, including partial body consumption", async (t) => {
  const { vault, provider } = fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const response = Promise.withResolvers<Response>(), reading = Promise.withResolvers<void>();
  let cancelled = 0, reads = 0;
  const pending = vault.test(provider.id, undefined, (() => response.promise) as typeof fetch);
  t.mock.timers.tick(10_000);
  response.resolve(new Response(new ReadableStream({
    pull(controller) {
      if (reads++ === 0) { controller.enqueue(encode('{"data":[')); return; }
      reading.resolve(); return new Promise<void>(() => {});
    },
    cancel() { cancelled++; return new Promise<void>(() => {}); },
  }, { highWaterMark: 0 })));
  await reading.promise;
  t.mock.timers.tick(4_999); assert.equal(cancelled, 0);
  t.mock.timers.tick(1);
  const result = await pending;
  safeFailure(vault, provider, result); assert.match(result.error!, /15/); assert.equal(result.ms, 15_000); assert.equal(cancelled, 1);
});

test("probe: continuously ready empty chunks cannot starve the deadline", async (t) => {
  const { vault, provider } = fixture(t);
  let now = 10_000, reads = 0, cancelled = 0;
  t.mock.method(Date, "now", () => now);
  const result = await vault.test(provider.id, undefined, (async () => new Response(new ReadableStream({
    pull(controller) { reads++; now += 5_000; controller.enqueue(new Uint8Array()); },
    cancel() { cancelled++; },
  }, { highWaterMark: 0 }))) as typeof fetch);
  safeFailure(vault, provider, result); assert.match(result.error!, /15/);
  assert.equal(reads, 3); assert.equal(cancelled, 1); assert.equal(result.ms, 15_000);
});

for (const name of ["Error", "AbortError", "TimeoutError"]) test(`probe: ${name} cannot echo a key, URL or error cause`, async (t) => {
  const { vault, provider } = fixture(t);
  const result = await vault.test(provider.id, undefined, (async () => {
    throw Object.assign(new Error(`https://gateway.test/?key=${TEST_KEY}`, { cause: TEST_KEY }), { name });
  }) as typeof fetch);
  safeFailure(vault, provider, result); assert.ok(!result.error!.includes("https://"));
});

test("probe: stream errors use a generic diagnosis and retain the manual default", async (t) => {
  const { vault, provider } = fixture(t, { baseUrl: PRIVATE_URL, key: TEST_KEY, defaultModel: "manual" });
  const result = await vault.test(provider.id, undefined, (async () => new Response(new ReadableStream({
    pull(controller) { controller.error(new Error(`read failed: ${TEST_KEY}`)); },
  }))) as typeof fetch);
  safeFailure(vault, provider, result);
});

for (const optional of [false, true]) test(`probe: explicit unknown key returns 404 before fetch (keyOptional=${optional})`, async (t) => {
  const { vault, provider } = fixture(t, optional ? { preset: "ollama", key: TEST_KEY } : undefined);
  const other = vault.add({ name: "other", preset: "ollama", key: "synthetic-other-key" });
  const before = readFileSync(vault.file);
  const fetcher = t.mock.fn(async () => { throw new Error("must not fetch"); });
  for (const id of ["missing", "", other.keys[0].id]) await assert.rejects(vault.test(provider.id, id, fetcher as typeof fetch), { status: 404 });
  await assert.rejects(vault.test("missing-provider", undefined, fetcher as typeof fetch), { status: 404 });
  assert.equal(fetcher.mock.callCount(), 0); assert.deepEqual(readFileSync(vault.file), before);
});

test("probe: a missing selected credential never downgrades to anonymous authentication", async (t) => {
  const { vault, provider, setSecret } = fixture(t, { preset: "ollama", key: TEST_KEY });
  setSecret(provider.keys[0].id);
  const before = readFileSync(vault.file);
  const fetcher = t.mock.fn(async () => { throw new Error("must not fetch"); });
  const result = await vault.test(provider.id, provider.keys[0].id, fetcher as typeof fetch);
  assert.equal(result.ok, false); assert.deepEqual(result.models, []); assert.equal(fetcher.mock.callCount(), 0);
  assert.deepEqual(readFileSync(vault.file), before);
});

type Fixture = ReturnType<typeof fixture>;
const changes: [string, (f: Fixture) => void][] = [
  ["removed provider", ({ vault, provider }) => { vault.remove(provider.id); }],
  ["base URL", ({ vault, provider }) => { vault.update(provider.id, { baseUrl: "https://changed.example.test/v1" }); }],
  ["protocol", ({ editMetadata }) => { editMetadata((p) => { p.protocol = "anthropic"; }); }],
  ["headers", ({ editMetadata }) => { editMetadata((p) => { p.headers = { "x-gateway-route": "changed" }; }); }],
  ["key optional policy", ({ editMetadata }) => { editMetadata((p) => { p.keyOptional = true; }); }],
  ["provider generation", ({ editMetadata }) => { editMetadata((p) => { p.added++; }); }],
  ["provider disabled", ({ vault, provider }) => { vault.update(provider.id, { enabled: false }); }],
  ["removed key", ({ vault, provider }) => { vault.removeKey(provider.id, provider.keys[0].id); }],
  ["key fingerprint", ({ editMetadata }) => { editMetadata((p) => { p.keys[0].fp = "changed-fingerprint"; }); }],
  ["key generation", ({ editMetadata }) => { editMetadata((p) => { p.keys[0].added++; }); }],
  ["key disabled", ({ vault, provider }) => { vault.updateKey(provider.id, provider.keys[0].id, { enabled: false }); }],
  ["changed credential", ({ provider, setSecret }) => { setSecret(provider.keys[0].id, "synthetic-replacement-key"); }],
  ["deleted credential", ({ provider, setSecret }) => { setSecret(provider.keys[0].id); }],
];
for (const [name, change] of changes) test(`probe: rejects stale results after ${name} without touching current metadata`, async (t) => {
  const f = fixture(t), response = Promise.withResolvers<Response>();
  const pending = f.vault.test(f.provider.id, undefined, (() => response.promise) as typeof fetch);
  change(f);
  const before = readFileSync(f.vault.file);
  response.resolve(streamed('{"data":[{"id":"stale-model"}]}'));
  await assert.rejects(pending, { status: 409, message: "Provider connection or key changed during probe; retry." });
  assert.deepEqual(readFileSync(f.vault.file), before);
});

test("probe: anonymous results become stale when a credential is added", async (t) => {
  const { vault, provider } = fixture(t, { preset: "ollama" });
  const response = Promise.withResolvers<Response>();
  const pending = vault.test(provider.id, undefined, (() => response.promise) as typeof fetch);
  vault.addKey(provider.id, TEST_KEY);
  const before = readFileSync(vault.file);
  response.resolve(streamed('{"models":[]}'));
  await assert.rejects(pending, { status: 409 }); assert.deepEqual(readFileSync(vault.file), before);
});

test("probe: stale failures also cannot overwrite a changed provider's check", async (t) => {
  const { vault, provider } = fixture(t), response = Promise.withResolvers<Response>();
  const pending = vault.test(provider.id, undefined, (() => response.promise) as typeof fetch);
  vault.update(provider.id, { baseUrl: "https://changed.example.test/v1" });
  const before = readFileSync(vault.file);
  response.resolve(streamed(TEST_KEY, { status: 401 }));
  await assert.rejects(pending, { status: 409 }); assert.deepEqual(readFileSync(vault.file), before);
});

test("probe: display-name changes and manual model choice can stand while a probe is pending", async (t) => {
  const { vault, provider } = fixture(t), response = Promise.withResolvers<Response>();
  const pending = vault.test(provider.id, undefined, (() => response.promise) as typeof fetch);
  vault.update(provider.id, { name: "renamed provider", defaultModel: "manual-choice" });
  vault.updateKey(provider.id, provider.keys[0].id, { name: "renamed key" });
  response.resolve(streamed('{"data":[{"id":"advertised-only"}]}'));
  assert.equal((await pending).ok, true);
  const saved = vault.get(provider.id)!;
  assert.equal(saved.name, "renamed provider"); assert.equal(saved.keys[0].name, "renamed key");
  assert.equal(saved.defaultModel, "manual-choice"); assert.deepEqual(saved.models, ["advertised-only"]);
});

test("probe: direct recordCheck cannot recreate deleted key checks or deleted providers", (t) => {
  const { vault, provider } = fixture(t);
  vault.removeKey(provider.id, provider.keys[0].id);
  let before = readFileSync(vault.file);
  vault.recordCheck(provider.id, provider.keys[0].id, { ok: true, models: ["stale"] });
  assert.deepEqual(readFileSync(vault.file), before);
  vault.remove(provider.id); before = readFileSync(vault.file);
  vault.recordCheck(provider.id, undefined, { ok: true, models: ["stale"] });
  assert.deepEqual(readFileSync(vault.file), before);
});
