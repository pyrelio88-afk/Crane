import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Memory } from "../src/memory.ts";
import { evaluate } from "../src/permissions.ts";
import { normalizeRole } from "../src/role.ts";
import { registerSecret, clearKnownSecrets } from "../src/security/redact.ts";
import { SessionLog } from "../src/session.ts";
import { evidence_add } from "../src/tools/evidence.ts";
import { workspace_quarantine } from "../src/tools/guard.ts";
import { BUILTIN_TOOLS } from "../src/tools/index.ts";
import { zotero_search, provenance_export } from "../src/tools/zotero.ts";
import type { ToolContext } from "../src/types.ts";

const sha256 = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");

function makeFixture(t: TestContext, roleId = "guard-scholar") {
  const root = mkdtempSync(join(tmpdir(), "crane-gzp-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  const craneHome = join(root, "crane-home");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(craneHome, { recursive: true });
  const memory = new Memory(craneHome, roleId);
  const ctx: ToolContext = { workspace, roleId, memory };
  const put = (rel: string, content: string | Buffer) => {
    const abs = join(workspace, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
    return abs;
  };
  return { root, workspace, outside, craneHome, memory, ctx, put };
}

function assertNoLeaks(text: string, forbidden: string[]) {
  for (const needle of forbidden) {
    if (!needle) continue;
    assert.ok(!text.includes(needle), `unexpected leak detected: ${needle.slice(0, 32)}`);
  }
}

test("BUILTIN_TOOLS registers workspace_quarantine, zotero_search, provenance_export and role cards pass normalizeRole", (t) => {
  assert.equal(BUILTIN_TOOLS.workspace_quarantine, workspace_quarantine);
  assert.equal(BUILTIN_TOOLS.zotero_search, zotero_search);
  assert.equal(BUILTIN_TOOLS.provenance_export, provenance_export);
  assert.equal(workspace_quarantine.risk, "write");
  assert.equal(zotero_search.risk, "read");
  assert.equal(provenance_export.risk, "write");

  const { craneHome } = makeFixture(t);
  const rolesDir = new URL("../roles/", import.meta.url);
  for (const name of ["guard.json", "writer.json", "designer.json"]) {
    const raw = JSON.parse(readFileSync(new URL(name, rolesDir), "utf8"));
    const normalized = normalizeRole({ ...raw, accounts: [{ id: "a", provider: "openai", model: "m", apiKey: "test-key" }] }, craneHome, craneHome);
    assert.equal(normalized.id, raw.id);
  }

  const writer = JSON.parse(readFileSync(new URL("writer.json", rolesDir), "utf8"));
  assert.ok(writer.tools.includes("zotero_search"));
  assert.ok(writer.tools.includes("provenance_export"));
  assert.deepEqual(writer.network, { allowPrivate: ["127.0.0.1:23119"], mode: "open" });
  assert.match(writer.persona, /zotero_search/);
  assert.match(writer.persona, /provenance_export/);
  assert.match(writer.persona, /crane-provenance-v1/);

  const designer = JSON.parse(readFileSync(new URL("designer.json", rolesDir), "utf8"));
  assert.deepEqual(designer.tags, ["design", "ui", "frontend"]);
  assert.match(designer.persona, /60-30-10/);
  assert.match(designer.persona, /WCAG/);
  assert.match(designer.persona, /Emoji/);
  assert.match(designer.persona, /ego lite/);
  assert.match(designer.persona, /桌面/);
  assert.match(designer.persona, /移动/);
});

test("workspace_quarantine scan is dry-run, matches all clutter patterns, skips protected/links, and redacts secrets", async (t) => {
  const { ctx, workspace, outside, put } = makeFixture(t, "guard");
  const token = "ghp_" + "Z1".repeat(20);
  put("draft.tmp", "tmp-data");
  put("old.bak", "bak-data");
  put("patch.orig", "orig-data");
  put("edit.swp", "swp");
  put("edit2.swo", "swo");
  put(".DS_Store", "ds");
  put("nested/Thumbs.db", "thumbs");
  put("session.crane-tmp", "crane-tmp");
  put(".playwright-mcp/console.log", "pw");
  put("pkg/.pytest_cache/v/cache/nodeids", "pytest");
  put("pkg/__pycache__/mod.cpython-312.pyc", "pyc");
  put(`${token}.tmp`, "secret-name");
  put("src/app.ts", "export const ok = true;\n");

  // Protected dirs and links must be ignored.
  put(".git/index.tmp", "git-tmp");
  put("node_modules/pkg/foo.tmp", "nm-tmp");
  put(".crane/state.tmp", "crane-tmp");
  writeFileSync(join(outside, "ext.tmp"), "outside");
  symlinkSync(outside, join(workspace, "ext-link"), process.platform === "win32" ? "junction" : "dir");
  linkSync(join(outside, "ext.tmp"), join(workspace, "hardlink.tmp"));

  const raw = await workspace_quarantine.run({ action: "scan" }, ctx);
  const res = JSON.parse(raw);
  assert.equal(res.tool, "workspace_quarantine");
  assert.equal(res.action, "scan");
  assert.equal(existsSync(join(workspace, ".crane-quarantine")), false, "scan must be dry-run");
  assertNoLeaks(raw, [workspace, outside, token, "git-tmp", "nm-tmp"]);

  const paths = res.candidates.map((c: any) => c.path);
  for (const expected of [
    "draft.tmp", "old.bak", "patch.orig", "edit.swp", "edit2.swo",
    ".DS_Store", "nested/Thumbs.db", "session.crane-tmp",
    ".playwright-mcp/console.log", "pkg/.pytest_cache/v/cache/nodeids",
    "pkg/__pycache__/mod.cpython-312.pyc", "[redacted]",
  ]) {
    assert.ok(paths.includes(expected), `missing candidate: ${expected}`);
  }
  assert.ok(!paths.some((p: string) => p.includes("app.ts") || p.includes(".git") || p.includes("node_modules") || p.includes("hardlink") || p.includes("ext-link")));
  const expectedTotal = res.candidates.reduce((s: number, c: any) => s + c.sizeBytes, 0);
  assert.equal(res.totalBytes, expectedTotal);
  assert.ok(res.totalBytes > 0);
});

test("workspace_quarantine quarantine/list/restore lifecycle enforces write gate, SHA-256 verification, and overwrite rules", async (t) => {
  const { ctx, workspace, outside, put } = makeFixture(t, "guard");
  const contentA = "temporary log bytes\n";
  const contentB = "nested pycache bytes";
  put("scratch.tmp", contentA);
  put("pkg/__pycache__/a.pyc", contentB);
  put("src/keep.ts", "export const x = 1;\n");

  // Permission evaluation requires write approval (never allowed by read rules).
  assert.equal(evaluate([{ action: "read", effect: "allow" }], workspace_quarantine, { id: "1", name: "workspace_quarantine", args: { action: "quarantine", paths: ["scratch.tmp"] } }, workspace, "ask").decision, "ask");

  // Empty list does not create .crane-quarantine.
  const emptyList = JSON.parse(await workspace_quarantine.run({ action: "list" }, ctx));
  assert.deepEqual(emptyList.batches, []);
  assert.equal(existsSync(join(workspace, ".crane-quarantine")), false);

  // Refuses non-residual path unless allowCustomPaths: true.
  await assert.rejects(workspace_quarantine.run({ action: "quarantine", paths: ["src/keep.ts"] }, ctx), /not a recognized residual/);
  assert.equal(existsSync(join(workspace, "src/keep.ts")), true);

  // Quarantine residual files.
  const qRes = JSON.parse(await workspace_quarantine.run({
    action: "quarantine",
    paths: ["scratch.tmp", "pkg/__pycache__/a.pyc", "./scratch.tmp"],
  }, ctx));
  assert.equal(qRes.action, "quarantine");
  assert.equal(qRes.items.length, 2);
  assert.equal(existsSync(join(workspace, "scratch.tmp")), false);
  assert.equal(existsSync(join(workspace, "pkg/__pycache__/a.pyc")), false);

  const manifestPath = join(workspace, ".crane-quarantine", qRes.batchId, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.batchId, qRes.batchId);
  assert.equal(manifest.items.find((i: any) => i.path === "scratch.tmp").sha256, sha256(contentA));
  assert.equal(readFileSync(join(workspace, ".crane-quarantine", qRes.batchId, "files", "scratch.tmp"), "utf8"), contentA);

  // List reports the batch.
  const listRes = JSON.parse(await workspace_quarantine.run({ action: "list" }, ctx));
  assert.equal(listRes.batches.length, 1);
  assert.equal(listRes.batches[0].batchId, qRes.batchId);

  // Custom path quarantine works when allowCustomPaths: true.
  const customRes = JSON.parse(await workspace_quarantine.run({
    action: "quarantine",
    paths: ["src/keep.ts"],
    allowCustomPaths: true,
  }, ctx));
  assert.equal(existsSync(join(workspace, "src/keep.ts")), false);

  // Restore restores files and sets restoredAt.
  const restoreRes = JSON.parse(await workspace_quarantine.run({ action: "restore", batchId: qRes.batchId }, ctx));
  assert.equal(restoreRes.action, "restore");
  assert.ok(typeof restoreRes.restoredAt === "string");
  assert.equal(readFileSync(join(workspace, "scratch.tmp"), "utf8"), contentA);
  assert.equal(readFileSync(join(workspace, "pkg/__pycache__/a.pyc"), "utf8"), contentB);
  const updatedManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(updatedManifest.restoredAt, restoreRes.restoredAt);

  // Refuses overwrite unless overwrite: true.
  writeFileSync(join(workspace, "scratch.tmp"), "modified local file");
  await assert.rejects(workspace_quarantine.run({ action: "restore", batchId: qRes.batchId }, ctx), /already exists/);
  assert.equal(readFileSync(join(workspace, "scratch.tmp"), "utf8"), "modified local file");

  // Succeeds when overwrite: true.
  await workspace_quarantine.run({ action: "restore", batchId: qRes.batchId, overwrite: true }, ctx);
  assert.equal(readFileSync(join(workspace, "scratch.tmp"), "utf8"), contentA);

  // Refuses restoring over a hardlink or junctioned parent directory even when overwrite: true.
  rmSync(join(workspace, "scratch.tmp"));
  const extTarget = join(outside, "ext-target.txt");
  writeFileSync(extTarget, "do not overwrite");
  linkSync(extTarget, join(workspace, "scratch.tmp"));
  await assert.rejects(workspace_quarantine.run({ action: "restore", batchId: qRes.batchId, overwrite: true }, ctx), /hardlink/);
  assert.equal(readFileSync(extTarget, "utf8"), "do not overwrite");
  rmSync(join(workspace, "scratch.tmp"));
  rmSync(join(workspace, "pkg"), { recursive: true, force: true });
  symlinkSync(outside, join(workspace, "pkg"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(workspace_quarantine.run({ action: "restore", batchId: qRes.batchId, overwrite: true }, ctx), /unsafe workspace/);

  // Tampered quarantined file causes restore to fail closed without restoring customRes.
  const qKeepPath = join(workspace, ".crane-quarantine", customRes.batchId, "files", "src", "keep.ts");
  writeFileSync(qKeepPath, "tampered payload!!!");
  await assert.rejects(workspace_quarantine.run({ action: "restore", batchId: customRes.batchId }, ctx), /SHA-256|size mismatch|integrity/);
  assert.equal(existsSync(join(workspace, "src/keep.ts")), false);
});

test("workspace_quarantine rejects traversal, symlinks, hardlinks, protected dirs, and leaks zero host paths", async (t) => {
  const { ctx, workspace, outside, put } = makeFixture(t, "guard");
  put("good.tmp", "good");
  put(".git/HEAD.tmp", "git");
  put("node_modules/a.tmp", "nm");
  writeFileSync(join(outside, "secret.tmp"), "outside-secret");
  symlinkSync(outside, join(workspace, "symdir"), process.platform === "win32" ? "junction" : "dir");
  linkSync(join(outside, "secret.tmp"), join(workspace, "hard.tmp"));

  const badPaths = [
    "../outside/secret.tmp",
    join(outside, "secret.tmp"),
    "/etc/passwd.tmp",
    "good.tmp:ads",
    "symdir/secret.tmp",
    "hard.tmp",
    ".git/HEAD.tmp",
    "node_modules/a.tmp",
    "missing.tmp",
    ".",
  ];
  for (const bad of badPaths) {
    await assert.rejects(async () => {
      try {
        await workspace_quarantine.run({ action: "quarantine", paths: ["good.tmp", bad], allowCustomPaths: true }, ctx);
      } catch (err: any) {
        assertNoLeaks(err.message, [workspace, outside, "outside-secret"]);
        throw err;
      }
    });
    assert.equal(existsSync(join(workspace, "good.tmp")), true, "failed batch must leave good.tmp untouched");
  }

  for (const badBatch of ["../x", "..", ".", "bad/id", "nonexistent-batch"]) {
    await assert.rejects(async () => {
      try {
        await workspace_quarantine.run({ action: "restore", batchId: badBatch }, ctx);
      } catch (err: any) {
        assertNoLeaks(err.message, [workspace, outside]);
        throw err;
      }
    });
  }
});

test("zotero_search queries loopback Zotero mock + workspace .bib/.csl.json/references.json and refuses non-loopback URLs", async (t) => {
  const { ctx, workspace, outside, put } = makeFixture(t, "writer");
  put("refs/library.bib", `% @article{commented_out, title={Should Ignore}}
@string{ignored = "Ignored"}
@article{vaswani2017attention,
  title = {{Attention} Is All You Need},
  author = {Vaswani, Ashish and Shazeer, Noam},
  journal = {Advances in Neural Information Processing Systems},
  year = {2017},
  doi = {10.5555/3295222.3295349},
  url = {https://arxiv.org/abs/1706.03762}
}
@inproceedings(lewis2020rag,
  title = "Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks",
  author = "Lewis, Patrick and Perez, Ethan",
  booktitle = "NeurIPS",
  year = 2020
)`);
  put("refs/extra.csl.json", JSON.stringify([
    {
      id: "csl2024",
      title: "Structured Provenance for Scientific Agents",
      author: [{ given: "Ada", family: "Lovelace" }],
      issued: { "date-parts": [[2024, 5]] },
      "container-title": "Journal of Reproducible Science",
      DOI: "10.1000/prov2024",
      URL: "https://user:secretpass@example.org/paper?token=leak",
    },
  ]));
  put("references.json", JSON.stringify({
    references: [
      { id: "ref2025", title: "Guardrails for Local Tools", author: ["Grace Hopper"], year: 2025, venue: "SecConf" },
    ],
  }));

  // Symlinked directory outside workspace must never be read.
  writeFileSync(join(outside, "private.bib"), `@article{outsideSecret, title={Outside Secret Paper}}`);
  symlinkSync(outside, join(workspace, "extbib"), process.platform === "win32" ? "junction" : "dir");

  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url ?? "");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify([
      {
        key: "ZOT123",
        data: {
          itemType: "journalArticle",
          title: "Attention Mechanisms in Vision",
          creators: [{ creatorType: "author", firstName: "Alex", lastName: "Dosovitskiy" }],
          publicationTitle: "ICLR",
          date: "2021-01-15",
          DOI: "10.48550/arXiv.2010.11929",
          url: "https://arxiv.org/abs/2010.11929",
        },
      },
      { key: "ATT1", data: { itemType: "attachment", title: "PDF" } },
    ]));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const port = (server.address() as any).port;

  // Connected loopback server + workspace bibliography search.
  const raw = await zotero_search.run({ query: "Attention", limit: 10, endpointUrl: `http://127.0.0.1:${port}` }, ctx);
  const res = JSON.parse(raw);
  assert.equal(res.zoteroDesktopStatus, "connected");
  assert.match(requests[0], /\/api\/users\/0\/items\?format=json&limit=10&q=Attention/);
  assert.equal(res.items.length, 2);
  assert.deepEqual(res.items.find((i: any) => i.key === "ZOT123"), {
    key: "ZOT123",
    title: "Attention Mechanisms in Vision",
    authors: ["Alex Dosovitskiy"],
    year: "2021",
    venue: "ICLR",
    doi: "10.48550/arXiv.2010.11929",
    url: "https://arxiv.org/abs/2010.11929",
    source: "zotero-desktop",
  });
  assert.deepEqual(res.items.find((i: any) => i.key === "vaswani2017attention"), {
    key: "vaswani2017attention",
    title: "Attention Is All You Need",
    authors: ["Ashish Vaswani", "Noam Shazeer"],
    year: "2017",
    venue: "Advances in Neural Information Processing Systems",
    doi: "10.5555/3295222.3295349",
    url: "https://arxiv.org/abs/1706.03762",
    source: "refs/library.bib",
  });
  assertNoLeaks(raw, [workspace, outside, "Outside Secret Paper", "Should Ignore"]);

  // CSL-JSON and references.json parsing, plus stripping credential URLs.
  const allRes = JSON.parse(await zotero_search.run({ query: "Provenance", endpointUrl: `http://127.0.0.1:${port}` }, ctx));
  const csl = allRes.items.find((i: any) => i.key === "csl2024");
  assert.ok(csl);
  assert.deepEqual(csl.authors, ["Ada Lovelace"]);
  assert.equal(csl.year, "2024");
  assert.equal(csl.url, null, "credentialed URL must be stripped");

  const refRes = JSON.parse(await zotero_search.run({ query: "Guardrails", endpointUrl: `http://127.0.0.1:${port}` }, ctx));
  assert.equal(refRes.items.some((i: any) => i.key === "ref2025" && i.source === "references.json"), true);

  // Localhost loopback endpoint also works.
  const localhostRes = JSON.parse(await zotero_search.run({ query: "Vision", endpointUrl: `http://localhost:${port}` }, ctx));
  assert.equal(localhostRes.zoteroDesktopStatus, "connected");
  assert.equal(localhostRes.items[0].key, "ZOT123");

  // Offline fallback: unreachable loopback port still returns local items without throwing.
  const deadServer = createServer();
  await new Promise<void>((r) => deadServer.listen(0, "127.0.0.1", r));
  const deadPort = (deadServer.address() as any).port;
  await new Promise<void>((r) => deadServer.close(() => r()));
  const offlineRes = JSON.parse(await zotero_search.run({ query: "Retrieval", endpointUrl: `http://127.0.0.1:${deadPort}` }, ctx));
  assert.equal(offlineRes.zoteroDesktopStatus, "offline");
  assert.equal(offlineRes.items.length, 1);
  assert.equal(offlineRes.items[0].key, "lewis2020rag");

  // Hanging Zotero connector times out (~2500ms) and fails soft as offline while preserving local items.
  const openSockets = new Set<any>();
  const hangingServer = createServer((_req, _res) => { /* intentionally never reply */ });
  hangingServer.on("connection", (s) => { openSockets.add(s); s.on("close", () => openSockets.delete(s)); });
  await new Promise<void>((r) => hangingServer.listen(0, "127.0.0.1", r));
  t.after(() => { for (const s of openSockets) s.destroy(); hangingServer.close(); });
  const hangPort = (hangingServer.address() as any).port;
  const hangRes = JSON.parse(await zotero_search.run({ query: "Retrieval", endpointUrl: `http://127.0.0.1:${hangPort}` }, ctx));
  assert.equal(hangRes.zoteroDesktopStatus, "offline");
  assert.equal(hangRes.items.length, 1);
  assert.equal(hangRes.items[0].key, "lewis2020rag");

  // Refuses non-loopback / non-http / credentialed endpointUrl values.
  for (const badUrl of [
    "https://127.0.0.1:23119",
    "http://example.com/api",
    "http://10.0.0.1:23119",
    "http://169.254.169.254/latest/meta-data",
    "http://[::1]:23119",
    "http://user:pass@127.0.0.1:23119",
    "file:///etc/passwd",
  ]) {
    await assert.rejects(zotero_search.run({ endpointUrl: badUrl }, ctx));
  }
});

test("provenance_export produces crane-provenance-v1 5-tuple, skips secrets/links, verifies evidence.json read-only, and leaks zero host paths", async (t) => {
  const { ctx, workspace, outside, memory, put } = makeFixture(t, "writer");
  const knownSecret = "sk-ant-test-registered-secret-1234567890";
  registerSecret(knownSecret, "test-role-key");
  t.after(() => clearKnownSecrets());

  put("analysis.py", "def compute():\n    return 42\n");
  put("paper.txt", "Exact study observation: p < 0.01 across all 30 trials.\n");
  put(".env", `OPENAI_API_KEY=${knownSecret}\n`);
  put("secrets.json", `{"api_key":"${knownSecret}"}`);
  put("private.pem", "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n");
  put("leaked_in_code.ts", `export const k = "${knownSecret}";\n`);
  put(".git/config", "[core]\n");
  put("node_modules/pkg/index.js", "module.exports = {};\n");
  put(".crane-quarantine/qb_1/files/old.tmp", "tmp\n");
  writeFileSync(join(outside, "ext.py"), "outside");
  symlinkSync(outside, join(workspace, "ext-link"), process.platform === "win32" ? "junction" : "dir");

  // Record a session log with user message + tool execution events containing a host path to test scrubbing.
  const log = new SessionLog(memory.sessionPath("sess-1"), "writer");
  log.append({ type: "user", text: `Analyze ${workspace}/analysis.py with key ${knownSecret}` });
  log.append({ type: "tool_call", call: { id: "c1", name: "read_file", args: { path: "analysis.py" } }, risk: "read" });
  log.append({ type: "tool_result", callId: "c1", name: "read_file", output: "ok", ok: true });
  log.append({ type: "assistant", text: "Analyzed analysis.py." });
  log.append({ type: "done", text: "Analyzed analysis.py.", status: "done" });

  // Export before evidence.json exists.
  const preRes = JSON.parse(await provenance_export.run({ outputPath: "out/pre.json", includeExecutionLog: false }, ctx));
  assert.equal(preRes.schema, "crane-provenance-v1");
  const preBundle = JSON.parse(readFileSync(join(workspace, "out/pre.json"), "utf8"));
  assert.equal(preBundle.executionLog.included, false);
  assert.deepEqual(preBundle.executionLog.events, []);
  assert.equal(preBundle.review.status, "absent");
  assert.equal(preBundle.review.evidencePresent, false);

  // Add real evidence via evidence_add.
  await evidence_add.run({ path: "paper.txt", quote: "Exact study observation: p < 0.01", claim: "Significant trial effect" }, ctx);
  const ledgerPath = join(memory.dir, "evidence.json");
  const ledgerBefore = readFileSync(ledgerPath, "utf8");

  const res = JSON.parse(await provenance_export.run({}, ctx));
  assert.equal(res.outputPath, "provenance.json");
  const bundleRaw = readFileSync(join(workspace, "provenance.json"), "utf8");
  const bundle = JSON.parse(bundleRaw);

  // Must NOT mutate evidence.json.
  assert.equal(readFileSync(ledgerPath, "utf8"), ledgerBefore);

  // Zero host path / secret / username / env leaks.
  assertNoLeaks(bundleRaw, [workspace, memory.dir, homedir(), outside, knownSecret, "OPENAI_API_KEY", "ext.py"]);

  // 1. messagesSummary
  assert.equal(bundle.schema, "crane-provenance-v1");
  assert.equal(bundle.messagesSummary.roleId, "writer");
  assert.equal(bundle.messagesSummary.sessionCount, 1);
  assert.equal(bundle.messagesSummary.totalTurns, 1);

  // 2. code
  const codePaths = bundle.code.map((c: any) => c.path);
  assert.ok(codePaths.includes("analysis.py"));
  assert.ok(codePaths.includes("paper.txt"));
  assert.ok(!codePaths.some((p: string) => p.includes(".env") || p.includes("secrets.json") || p.includes("private.pem") || p.includes("leaked_in_code.ts") || p.includes(".git") || p.includes("node_modules") || p.includes(".crane-quarantine") || p === "provenance.json"));
  const analysisEntry = bundle.code.find((c: any) => c.path === "analysis.py");
  assert.equal(analysisEntry.sha256, sha256("def compute():\n    return 42\n"));
  assert.equal(analysisEntry.sizeBytes, Buffer.byteLength("def compute():\n    return 42\n"));

  // 3. executionLog
  assert.equal(bundle.executionLog.included, true);
  assert.ok(bundle.executionLog.events.some((e: any) => e.type === "tool_call" && e.tool === "read_file"));
  assert.ok(bundle.executionLog.events.some((e: any) => e.type === "tool_result" && e.ok === true));

  // 4. environment
  assert.deepEqual(Object.keys(bundle.environment).sort(), ["arch", "generatedAt", "nodeVersion", "platform"]);
  assert.equal(bundle.environment.platform, process.platform);
  assert.equal(bundle.environment.arch, process.arch);
  assert.equal(bundle.environment.nodeVersion, process.version);

  // 5. review
  assert.equal(bundle.review.status, "verified");
  assert.equal(bundle.review.evidencePresent, true);
  assert.equal(bundle.review.itemCount, 1);
  assert.equal(bundle.review.integrityValid, true);
  assert.equal(bundle.review.ledgerSha256, sha256(ledgerBefore));
  assert.equal(bundle.review.items[0].localSourceStatus, "unchanged");

  // Tamper evidence.json quote & claim and verify provenance_export detects integrity failures without mutating it.
  const tampered = JSON.parse(ledgerBefore);
  tampered.items[0].quote = "Tampered quote text";
  tampered.items[0].claim = "Tampered claim text";
  const tamperedRaw = JSON.stringify(tampered);
  writeFileSync(ledgerPath, tamperedRaw);
  await provenance_export.run({ outputPath: "provenance-tampered.json" }, ctx);
  const tamperedBundle = JSON.parse(readFileSync(join(workspace, "provenance-tampered.json"), "utf8"));
  assert.equal(readFileSync(ledgerPath, "utf8"), tamperedRaw);
  assert.equal(tamperedBundle.review.status, "integrity_failed");
  assert.equal(tamperedBundle.review.integrityValid, false);
  assert.ok(tamperedBundle.review.issues.includes("quote_hash_mismatch"));
  assert.ok(tamperedBundle.review.issues.includes("id_hash_mismatch"));

  // Refuses unsafe outputPath targets.
  for (const badOut of ["../escape.json", "/tmp/abs.json", "prov.json:ads", ".git/prov.json", ".crane-quarantine/prov.json", "ext-link/prov.json"]) {
    await assert.rejects(provenance_export.run({ outputPath: badOut }, ctx));
  }
});
