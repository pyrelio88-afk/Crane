import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Memory } from "../src/memory.ts";
import { createEvidenceTools, evidence_add, evidence_check, evidence_list } from "../src/tools/evidence.ts";
import { safeFetch, type SafeResponse } from "../src/security/net.ts";
import { evaluate } from "../src/permissions.ts";
import type { ToolContext, ToolSpec } from "../src/types.ts";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const run = async (tool: ToolSpec, args: Record<string, unknown>, ctx: ToolContext) => JSON.parse(await tool.run(args, ctx));

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "crane-evidence-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const workspace = join(home, "workspace");
  mkdirSync(workspace);
  const ctx: ToolContext = { workspace, roleId: "writer", memory: new Memory(home, "writer") };
  const path = join(workspace, "paper.txt"), ledger = join(ctx.memory.dir, "evidence.json");
  const raw = "Study methods: 42 observations.\nThe effect was uncertain.\nLimitations must be read in full.";
  writeFileSync(path, raw);
  return { home, workspace, ctx, path, ledger, raw };
}

function response(text: string, url = "https://example.org/paper", type = "text/plain"): SafeResponse {
  return { status: 200, text, url, headers: { "content-type": type } };
}

test("add reads the source, rejects fake/noncontiguous quotes, and returns stable numbered records", async (t) => {
  const { ctx, ledger, raw } = fixture(t);
  for (const quote of ["invented finding", "Study methods: The effect", "the effect was uncertain."]) {
    await assert.rejects(evidence_add.run({ path: "paper.txt", quote }, ctx), /exact contiguous/);
    assert.equal(existsSync(ledger), false);
  }
  const quote = "The effect was uncertain.", claim = "No certain effect was established.";
  const first = await run(evidence_add, { path: "./paper.txt", quote, claim }, ctx);
  const second = await run(evidence_add, { path: "paper.txt", quote, claim }, ctx);
  assert.equal(first.added, true);
  assert.equal(second.added, false);
  assert.deepEqual(second.evidence, first.evidence);
  const e = first.evidence;
  assert.equal(e.source, "paper.txt");
  assert.equal(e.number, 1);
  assert.equal(e.contentHash, hash(raw));
  assert.equal(e.quoteHash, hash(quote));
  assert.match(e.id, /^ev_[a-f0-9]{64}$/);
  assert.equal(new Date(e.retrievedAt).toISOString(), e.retrievedAt);
  const stored = JSON.parse(readFileSync(ledger, "utf8"));
  assert.equal(stored.items.length, 1);
  assert.equal(stored.items[0].quote, quote);
  assert.equal(JSON.stringify(stored).includes("Limitations must be read in full"), false);
  assert.deepEqual(Object.keys(stored.items[0]).sort(), ["claim", "contentHash", "format", "id", "quote", "quoteHash", "retrievedAt", "source", "sourceType"].sort());
  assert.match(first.notice, /not proof of factual correctness/);
  assert.equal(first.validated, undefined);
});

test("check separates source changes, retained quotes, removed quotes and missing IDs from claim truth", async (t) => {
  const { ctx, path, raw } = fixture(t);
  const quote = "The effect was uncertain.", claim = "A recorded claim";
  const { evidence: e } = await run(evidence_add, { path: "paper.txt", quote, claim }, ctx);
  const references = [{ id: e.id, claim, quote }, { id: "ev_nonexistent", claim: "unsupported" }];
  const checked = await run(evidence_check, { references }, ctx);
  assert.deepEqual(checked.coverage, { requested: 2, found: 1, missing: 1 });
  assert.equal(checked.results[0].status, "source_unchanged");
  assert.equal(checked.results[0].exactQuoteMatches, true);
  assert.equal(checked.results[0].claimMatchesRecorded, true);
  assert.equal(checked.results[0].draftQuoteMatches, true);
  assert.equal(checked.claimAssessment, "not_evaluated");
  assert.equal(checked.results[1].status, "missing_id");
  assert.equal(JSON.stringify(checked).includes('"validated"'), false);

  writeFileSync(path, raw + "\nNew appendix.");
  const changed = await run(evidence_check, { references: [{ id: e.id, claim: "Entirely different assertion", quote: "wrong quote" }] }, ctx);
  assert.equal(changed.results[0].sourceChanged, true);
  assert.equal(changed.results[0].exactQuoteMatches, true);
  assert.equal(changed.results[0].claimMatchesRecorded, false);
  assert.equal(changed.results[0].draftQuoteMatches, false);
  const newVersion = await run(evidence_add, { path: "paper.txt", quote, claim }, ctx);
  assert.notEqual(newVersion.evidence.id, e.id);
  writeFileSync(path, "The result was changed.");
  const removed = await run(evidence_check, { references: [{ id: e.id }] }, ctx);
  assert.equal(removed.results[0].status, "source_changed");
  assert.equal(removed.results[0].exactQuoteMatches, false);
  rmSync(path);
  assert.equal((await run(evidence_check, { references: [{ id: e.id }] }, ctx)).results[0].status, "source_missing");
});

test("list searches snippets/claims/sources and preserves ledger numbers across pagination", async (t) => {
  const { ctx } = fixture(t);
  for (const claim of ["alpha", "beta", "alpha next"]) await run(evidence_add, { path: "paper.txt", quote: "42 observations", claim }, ctx);
  const found = await run(evidence_list, { query: "ALPHA", limit: 1 }, ctx);
  assert.equal(found.matched, 2);
  assert.equal(found.items[0].number, 1);
  assert.equal(found.nextOffset, 1);
  const next = await run(evidence_list, { query: "alpha", offset: found.nextOffset, limit: 1 }, ctx);
  assert.equal(next.items[0].number, 3);
  assert.equal(next.nextOffset, null);
  assert.equal((await run(evidence_list, { query: "paper.txt" }, ctx)).matched, 3);
  assert.equal((await run(evidence_list, { query: "not found" }, ctx)).items.length, 0);
});

test("workspace escape, absolute paths, hard links, symlinks and Windows junctions are refused", async (t) => {
  const { home, workspace, ctx, path } = fixture(t);
  const outside = join(home, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "private.txt"), "private text");
  for (const p of ["../outside/private.txt", "/etc/passwd", "C:\\outside.txt", "paper.txt:stream", "paper\0.txt"]) {
    await assert.rejects(evidence_add.run({ path: p, quote: "private text" }, ctx), /path|workspace/);
  }
  symlinkSync(outside, join(workspace, "linked"), process.platform === "win32" ? "junction" : "dir");
  symlinkSync(workspace, join(workspace, "loop"), process.platform === "win32" ? "junction" : "dir");
  for (const p of ["linked/private.txt", "loop/paper.txt"]) await assert.rejects(evidence_add.run({ path: p, quote: "private text" }, ctx), /symbolic link/);
  linkSync(path, join(workspace, "hard.txt"));
  await assert.rejects(evidence_add.run({ path: "hard.txt", quote: "42 observations" }, ctx), /without links/);
});

test("local check refuses a source replaced by a linked directory without leaking its contents", async (t) => {
  const { home, workspace, ctx } = fixture(t);
  mkdirSync(join(workspace, "nested"));
  writeFileSync(join(workspace, "nested", "source.txt"), "original quote");
  const { evidence: e } = await run(evidence_add, { path: "nested/source.txt", quote: "original quote" }, ctx);
  const external = join(home, "external");
  mkdirSync(external);
  writeFileSync(join(external, "source.txt"), "OUTSIDE PRIVATE MARKER");
  rmSync(join(workspace, "nested"), { recursive: true });
  symlinkSync(external, join(workspace, "nested"), process.platform === "win32" ? "junction" : "dir");
  const result = await run(evidence_check, { references: [{ id: e.id }] }, ctx);
  assert.equal(result.results[0].status, "source_unavailable");
  assert.equal(JSON.stringify(result).includes("OUTSIDE PRIVATE MARKER"), false);
});

test("role ledgers are isolated, including copied or misbound memory and changed workspaces", async (t) => {
  const { home, workspace, ctx, ledger } = fixture(t);
  const other: ToolContext = { workspace, roleId: "other", memory: new Memory(home, "other") };
  const { evidence: e } = await run(evidence_add, { path: "paper.txt", quote: "42 observations" }, ctx);
  assert.equal((await run(evidence_list, {}, other)).total, 0);
  assert.equal((await run(evidence_check, { references: [{ id: e.id }] }, other)).results[0].status, "missing_id");
  writeFileSync(join(other.memory.dir, "evidence.json"), readFileSync(ledger));
  await assert.rejects(evidence_list.run({}, other), /corrupt or belongs/);
  await assert.rejects(evidence_list.run({}, { ...ctx, roleId: "other" }), /role mismatch/);
  const nextWorkspace = join(home, "next-workspace");
  mkdirSync(nextWorkspace);
  await assert.rejects(evidence_list.run({}, { ...ctx, workspace: nextWorkspace }), /corrupt or belongs/);
});

test("corrupt JSON, tampered hashes/fields and unsupported ledger versions fail closed without overwrite", async (t) => {
  const { ctx, ledger } = fixture(t);
  const { evidence: e } = await run(evidence_add, { path: "paper.txt", quote: "42 observations" }, ctx);
  const original = JSON.parse(readFileSync(ledger, "utf8"));
  const changed = (edit: (data: any) => void) => { const data = structuredClone(original); edit(data); return JSON.stringify(data); };
  for (const invalid of [
    "{broken", "null", "[]", changed((d) => d.version = 2), changed((d) => d.items[0].quote = "invented"),
    changed((d) => d.items[0].contentHash = "not-a-hash"), changed((d) => d.items[0].id = "ev_fake"),
    changed((d) => d.items[0].retrievedAt = "tomorrow"), changed((d) => d.items.push(d.items[0])),
    changed((d) => d.items[0].validated = true), changed((d) => d.deviceToken = "must-not-be-accepted"),
  ]) {
    writeFileSync(ledger, invalid);
    await assert.rejects(evidence_list.run({}, ctx), /ledger/);
    await assert.rejects(evidence_check.run({ references: [{ id: e.id }] }, ctx), /ledger/);
    await assert.rejects(evidence_add.run({ path: "paper.txt", quote: "42 observations" }, ctx), /ledger/);
    assert.equal(readFileSync(ledger, "utf8"), invalid);
  }
});

test("ledger link and oversized ledger fail closed", async (t) => {
  const { home, ctx, ledger } = fixture(t);
  const outside = join(home, "external-ledger.json");
  writeFileSync(outside, "do not overwrite");
  linkSync(outside, ledger);
  await assert.rejects(evidence_list.run({}, ctx), /ledger unreadable/);
  await assert.rejects(evidence_add.run({ path: "paper.txt", quote: "42 observations" }, ctx), /ledger unreadable/);
  assert.equal(readFileSync(outside, "utf8"), "do not overwrite");
  rmSync(ledger);
  writeFileSync(ledger, " ".repeat(12_000_001));
  await assert.rejects(evidence_list.run({}, ctx), /ledger unreadable/);
});

test("URL add uses injected fetch with policy, signal and budgets; stores canonical final URL and text-only quote", async (t) => {
  const { ctx, ledger } = fixture(t);
  ctx.net = { egress: { mode: "allowlist", allow: ["example.org"] } };
  const controller = new AbortController();
  ctx.signal = controller.signal;
  let calls = 0;
  const html = "<style>hidden-style</style><script>globalThis.BAD=true</script><p>Exact <b>finding</b> &amp; context</p>";
  const tools = createEvidenceTools(async (url, options) => {
    calls++;
    assert.equal(url, "https://example.org/start");
    assert.equal(options?.policy, ctx.net);
    assert.ok(options?.signal instanceof AbortSignal);
    assert.equal(options?.maxBytes, 1_000_000);
    assert.equal(options?.timeoutMs, 15_000);
    assert.equal(options?.headers, undefined);
    return response(html, "https://EXAMPLE.org:443/paper#fragment", "text/html; charset=utf-8");
  });
  const { evidence: e } = await run(tools.evidence_add, { url: "https://EXAMPLE.org:443/start#section", quote: "Exact finding &amp; context" }, ctx);
  assert.equal(e.source, "https://example.org/paper");
  assert.equal(e.format, "html-text-v1");
  assert.equal(e.contentHash, hash(html));
  assert.equal((globalThis as any).BAD, undefined);
  assert.equal(readFileSync(ledger, "utf8").includes("hidden-style"), false);
  for (const quote of ["globalThis.BAD=true", "hidden-style", "Exact finding & context", "made up"]) {
    await assert.rejects(tools.evidence_add.run({ url: "https://example.org/start", quote }, ctx), /exact contiguous/);
  }
  const before = calls;
  const result = await run(tools.evidence_check, { references: [{ id: e.id }] }, ctx);
  await run(tools.evidence_list, {}, ctx);
  assert.equal(calls, before, "read tools never call fetch");
  assert.equal(result.results[0].status, "url_not_refreshed");
  assert.equal(result.results[0].sourceChanged, null);
  assert.equal(result.results[0].exactQuoteMatches, null);
  await assert.rejects(tools.evidence_check.run({ references: [{ id: e.id }], refreshUrls: true }, ctx), /unsupported fields/);
  assert.equal(calls, before);
});

test("malformed bounded HTML cannot trigger quadratic tag rescanning", { timeout: 2000 }, async (t) => {
  const { ctx } = fixture(t);
  const tools = createEvidenceTools(async () => response("<p>safe quote</p>" + "<".repeat(999_970), undefined, "text/html"));
  const result = await run(tools.evidence_add, { url: "https://example.org/paper", quote: "safe quote" }, ctx);
  assert.equal(result.evidence.quote, "safe quote");
});

test("URL refresh is explicitly a new net add, not a read check; corrupt ledger stops fetch first", async (t) => {
  const { ctx, ledger } = fixture(t);
  let body = "original quote", calls = 0;
  const tools = createEvidenceTools(async () => { calls++; return response(body); });
  const args = { url: "https://example.org/paper", quote: "original quote" };
  const first = await run(tools.evidence_add, args, ctx);
  body += " with new context";
  const next = await run(tools.evidence_add, args, ctx);
  assert.notEqual(first.evidence.id, next.evidence.id);
  assert.equal(next.evidence.number, 2);
  writeFileSync(ledger, "bad JSON");
  await assert.rejects(tools.evidence_add.run(args, ctx), /ledger/);
  assert.equal(calls, 2);
});

test("malformed, credential and non-HTTP URLs are rejected before injected network access", async (t) => {
  const { ctx } = fixture(t);
  let calls = 0;
  const tools = createEvidenceTools(async () => { calls++; return response("quote"); });
  for (const url of ["not a url", "file:///etc/passwd", "javascript:alert(1)", "https://", "https://user:pass@example.org/",
    "https://example.org/?token=abc", "https://example.org/?api_key=abc", "https://example.org/?X-Amz-Signature=abc",
    "https://example.org/with space", "https://example.org/\\x", "https://example.org/%ZZ"]) {
    await assert.rejects(tools.evidence_add.run({ url, quote: "quote" }, ctx));
  }
  assert.equal(calls, 0);
});

test("production safeFetch boundary rejects private IPs, local names and denied egress without external I/O", async (t) => {
  const { ctx } = fixture(t);
  for (const url of ["http://127.0.0.1/", "http://0.0.0.0/", "http://10.0.0.1/", "http://169.254.169.254/latest/meta-data",
    "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://2130706433/", "http://localhost/", "http://a.internal/"]) {
    await assert.rejects(evidence_add.run({ url, quote: "quote" }, ctx), /blocked/);
  }
  await assert.rejects(evidence_add.run({ url: "https://example.org/", quote: "quote" }, { ...ctx, net: { egress: { mode: "none" } } }), /network access is off/);
  await assert.rejects(evidence_add.run({ url: "https://example.org/", quote: "quote" }, { ...ctx, net: { egress: { mode: "allowlist", allow: ["other.example"] } } }), /allowlist/);
  // Explicit private exceptions remain the trusted role policy, not tool arguments.
  const options: Parameters<typeof safeFetch>[1] = { policy: { allowPrivate: ["127.0.0.1"] } };
  const tools = createEvidenceTools(async (_url, opts) => { assert.equal(opts?.policy, options.policy); return response("quote", "http://127.0.0.1/"); });
  await tools.evidence_add.run({ url: "http://127.0.0.1/", quote: "quote" }, { ...ctx, net: options.policy });
});

test("failed HTTP, unsupported binary, over-limit and safeFetch-truncated bodies are never registered", async (t) => {
  const { ctx, ledger } = fixture(t);
  for (const res of [
    { ...response("quote"), status: 404 }, response("quote", undefined, "application/pdf"), response("quote\0binary"),
    response("q".repeat(1_000_001)), response("quote\n…[truncated: body too large]"),
    response("quote", "https://user:password@example.org/final"),
  ]) {
    const tools = createEvidenceTools(async () => res);
    await assert.rejects(tools.evidence_add.run({ url: "https://example.org/paper", quote: "quote" }, ctx));
    assert.equal(existsSync(ledger), false);
  }
});

test("cancellation propagates into fetch, including an uncooperative injected fetch", async (t) => {
  const { ctx, ledger } = fixture(t);
  const controller = new AbortController();
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  let fetchSignal: AbortSignal | undefined;
  const tools = createEvidenceTools(async (_url, opts) => {
    fetchSignal = opts?.signal; started();
    return await new Promise<SafeResponse>(() => {});
  });
  const pending = tools.evidence_add.run({ url: "https://example.org/paper", quote: "quote" }, { ...ctx, signal: controller.signal });
  await ready;
  controller.abort(new Error("caller cancelled"));
  await assert.rejects(pending, /caller cancelled/);
  assert.equal(fetchSignal?.aborted, true);
  assert.equal(existsSync(ledger), false);
  await assert.rejects(evidence_add.run({ path: "paper.txt", quote: "42 observations" }, { ...ctx, signal: controller.signal }), /caller cancelled/);
});

test("wall timeout bounds a stuck fetch without mocking clocks", { timeout: 20_000 }, async (t) => {
  const { ctx, ledger } = fixture(t);
  const tools = createEvidenceTools(async () => await new Promise<SafeResponse>(() => {}));
  await assert.rejects(tools.evidence_add.run({ url: "https://example.org/paper", quote: "quote" }, ctx), /timed out/);
  assert.equal(existsSync(ledger), false);
});

test("quote, claim, source, list and reference limits are enforced at runtime, not just in schemas", async (t) => {
  const { ctx, path, ledger } = fixture(t);
  for (const args of [
    { path: "paper.txt", quote: "q".repeat(2001) }, { path: "paper.txt", quote: " " },
    { path: "paper.txt", quote: "42 observations", claim: "c".repeat(1001) },
    { path: "p".repeat(2049), quote: "quote" }, { quote: "quote" },
    { path: "paper.txt", url: "https://example.org", quote: "quote" },
  ]) await assert.rejects(evidence_add.run(args, ctx));
  writeFileSync(path, "q".repeat(1_000_001));
  await assert.rejects(evidence_add.run({ path: "paper.txt", quote: "q" }, ctx), /byte limit/);
  writeFileSync(path, Buffer.from([0xff, 0xfe, 0x00]));
  await assert.rejects(evidence_add.run({ path: "paper.txt", quote: "q" }, ctx));
  writeFileSync(path, "quote\0binary");
  await assert.rejects(evidence_add.run({ path: "paper.txt", quote: "quote" }, ctx), /binary/);
  assert.equal(existsSync(ledger), false);
  for (const args of [{ limit: 101 }, { limit: 0 }, { limit: "2" }, { offset: -1 }, { offset: 501 }, { query: "q".repeat(201) }])
    await assert.rejects(evidence_list.run(args, ctx));
  for (const references of [[], Array.from({ length: 101 }, () => ({ id: "id" })), ["id"], [{ id: "" }], [{ id: "id", validated: true }]])
    await assert.rejects(evidence_check.run({ references }, ctx));
  writeFileSync(path, "q".repeat(2000));
  await evidence_add.run({ path: "paper.txt", quote: "q".repeat(2000) }, ctx);
});

test("500 actual additions hit the item cap without eviction; duplicates remain idempotent", { timeout: 120_000 }, async (t) => {
  const { ctx, ledger } = fixture(t);
  for (let i = 0; i < 500; i++) await evidence_add.run({ path: "paper.txt", quote: "42 observations", claim: `claim ${i}` }, ctx);
  assert.equal((await run(evidence_list, {}, ctx)).total, 500);
  const before = readFileSync(ledger, "utf8");
  await assert.rejects(evidence_add.run({ path: "paper.txt", quote: "42 observations", claim: "claim 501" }, ctx), /item limit/);
  assert.equal(readFileSync(ledger, "utf8"), before);
  assert.equal((await run(evidence_add, { path: "paper.txt", quote: "42 observations", claim: "claim 0" }, ctx)).added, false);
});

test("concurrent network additions reload before atomic writes and preserve both records", async (t) => {
  const { ctx } = fixture(t);
  let release!: (value: SafeResponse) => void;
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  const tools = createEvidenceTools(async (url) => {
    if (url.endsWith("/slow")) { started(); return await new Promise<SafeResponse>((resolve) => { release = resolve; }); }
    return response("second quote", url);
  });
  const first = tools.evidence_add.run({ url: "https://example.org/slow", quote: "first quote" }, ctx);
  await ready;
  await tools.evidence_add.run({ url: "https://example.org/fast", quote: "second quote" }, ctx);
  release(response("first quote", "https://example.org/slow"));
  await first;
  assert.equal((await run(evidence_list, {}, ctx)).total, 2);
});

test("secret/override fields never enter schemas or storage; net risk does not match read allow rules", async (t) => {
  const { ctx, path, ledger } = fixture(t);
  for (const tool of [evidence_add, evidence_list, evidence_check]) {
    assert.doesNotMatch(JSON.stringify(tool.parameters), /token|apiKey|headers|cookie|password|validated|policy|fetchSource/);
    assert.equal(tool.parameters.additionalProperties, false);
  }
  assert.equal(evidence_add.risk, "net");
  assert.equal(evidence_list.risk, "read");
  assert.equal(evidence_check.risk, "read");
  const call = { id: "call", name: "evidence_add", args: { url: "https://example.org/paper", quote: "quote" } };
  assert.equal(evaluate([{ action: "read", effect: "allow" }], evidence_add, call, ctx.workspace, "ask").decision, "ask");
  for (const field of ["token", "deviceToken", "headers", "net", "policy", "fetchSource", "validated", "contentHash", "retrievedAt"]) {
    await assert.rejects(evidence_add.run({ path: "paper.txt", quote: "42 observations", [field]: "synthetic secret" }, ctx), /unsupported fields/);
  }
  const deviceToken = "crd_" + "a".repeat(43);
  writeFileSync(path, `literal quote ${deviceToken}`);
  await assert.rejects(evidence_add.run({ path: "paper.txt", quote: deviceToken }, ctx), /credential-like/);
  await assert.rejects(evidence_add.run({ path: "paper.txt", quote: "literal quote", claim: deviceToken }, ctx), /credential-like/);
  assert.equal(existsSync(ledger), false);
  await evidence_add.run({ path: "paper.txt", quote: "literal quote" }, ctx);
  assert.equal(readFileSync(ledger, "utf8").includes(deviceToken), false);
});
