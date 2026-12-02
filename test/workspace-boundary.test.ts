import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { read_file, write_file, edit_file, list_dir, grep } from "../src/tools/index.ts";
import { safePath } from "../src/tools/workspace-path.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

function fixture(t: any) {
  const { home } = tempHome([]);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const workspace = join(home, "workspace"), outside = join(home, "outside");
  mkdirSync(workspace); mkdirSync(outside);
  writeFileSync(join(workspace, "visible.txt"), "visible marker");
  writeFileSync(join(outside, "private.txt"), "private marker");
  symlinkSync(outside, join(workspace, "external"), process.platform === "win32" ? "junction" : "dir");
  symlinkSync(workspace, join(workspace, "loop"), process.platform === "win32" ? "junction" : "dir");
  return { home, workspace, outside, ctx: { workspace } as any };
}

test("workspace tools refuse symlinks and Windows junctions for reads and writes", async (t) => {
  const { ctx, outside } = fixture(t);
  for (const path of ["external/private.txt", "external/new/f.txt", "loop/visible.txt"]) {
    assert.throws(() => safePath(ctx, path), /symbolic link/);
    await assert.rejects(read_file.run({ path }, ctx), /symbolic link/);
    await assert.rejects(write_file.run({ path, content: "changed" }, ctx), /symbolic link/);
    await assert.rejects(edit_file.run({ path, old_string: "marker", new_string: "changed" }, ctx), /symbolic link/);
  }
  assert.equal(readFileSync(join(outside, "private.txt"), "utf8"), "private marker");
  assert.equal(existsSync(join(outside, "new")), false);
});

test("recursive workspace tools skip external links and cycles", async (t) => {
  const { ctx } = fixture(t);
  const files = await list_dir.run({}, ctx);
  assert.match(files, /visible.txt/);
  assert.doesNotMatch(files, /private|external|loop/);
  const result = await grep.run({ pattern: "marker" }, ctx);
  assert.match(result, /visible.txt:1: visible marker/);
  assert.doesNotMatch(result, /private|external|loop/);
});

test("workspace paths support new nested files and reject malformed paths", async (t) => {
  const { ctx, workspace } = fixture(t);
  await write_file.run({ path: "new/nested.txt", content: "normal" }, ctx);
  assert.equal(readFileSync(join(workspace, "new", "nested.txt"), "utf8"), "normal");
  assert.throws(() => safePath(ctx, "../outside/private.txt"), /escapes/);
  assert.throws(() => safePath(ctx, "bad\0.txt"), /NUL/);
  if (process.platform === "win32") assert.throws(() => safePath(ctx, "visible.txt:hidden"), /escapes/);
});

test("workspace file API never follows external junctions or lists them", async (t) => {
  const { home, workspace } = fixture(t);
  const rolesDir = join(home, "roles.d");
  writeFileSync(join(rolesDir, "r.json"), JSON.stringify({ id: "r", name: "R", persona: "p", runtime: "chat", workspace,
    snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", model: "test", apiKey: "local-test-only" }] }));
  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false, recover: false });
  t.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); await crane.close(); });
  const token = devices.create("boundary test").token;
  const get = (path: string) => fetch(`http://127.0.0.1:${port}/api/roles/r/files?path=${encodeURIComponent(path)}`, { headers: { authorization: `Bearer ${token}` } });
  for (const path of ["external/private.txt", "external", "loop/visible.txt", "../outside/private.txt"]) {
    assert.equal((await get(path)).status, 404);
  }
  const root = await (await get("")).json();
  assert.deepEqual(root.items.map((i: any) => i.name), ["visible.txt"]);
  const valid = await (await get("visible.txt")).json();
  assert.equal(valid.text, "visible marker");
});

test("workspace images: JSON says image, ?raw=1 serves the bytes with a locked CSP, still inside the workspace only", async (t) => {
  const { home, workspace } = fixture(t);
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4c80000000049454e44ae426082", "hex");
  writeFileSync(join(workspace, "dot.png"), png);
  writeFileSync(join(workspace, "pic.svg"), "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
  const rolesDir = join(home, "roles.d");
  writeFileSync(join(rolesDir, "r.json"), JSON.stringify({ id: "r", name: "R", persona: "p", runtime: "chat", workspace,
    snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", model: "test", apiKey: "local-test-only" }] }));
  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false, recover: false });
  t.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); await crane.close(); });
  const token = devices.create("image test").token;
  const get = (q: string) => fetch(`http://127.0.0.1:${port}/api/roles/r/files?${q}`, { headers: { authorization: `Bearer ${token}` } });
  const meta = await (await get("path=dot.png")).json();
  assert.equal(meta.image, "image/png"); assert.equal(meta.viewable, true); assert.equal(meta.text, undefined);
  const raw = await get("path=dot.png&raw=1");
  assert.equal(raw.status, 200); assert.equal(raw.headers.get("content-type"), "image/png");
  assert.match(raw.headers.get("content-security-policy") || "", /default-src 'none'.*sandbox/);
  assert.equal(raw.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(await raw.arrayBuffer()), png);
  const svg = await get("path=pic.svg&raw=1");
  assert.equal(svg.headers.get("content-type"), "image/svg+xml");
  assert.match(svg.headers.get("content-security-policy") || "", /sandbox/);
  assert.equal((await get("path=" + encodeURIComponent("external/private.txt") + "&raw=1")).status, 404);
  // raw=1 on a text file is still the JSON view (never a raw download path for arbitrary files)
  assert.equal((await (await get("path=visible.txt&raw=1")).json()).text, "visible marker");
  const noAuth = await fetch(`http://127.0.0.1:${port}/api/roles/r/files?path=dot.png&raw=1`);
  assert.equal(noAuth.status, 401);
  // the host card behind role detail → 电脑: signed-in only, plain facts
  const host = await (await fetch(`http://127.0.0.1:${port}/api/host`, { headers: { authorization: `Bearer ${token}` } })).json();
  assert.equal(typeof host.name, "string"); assert.equal(host.platform, process.platform); assert.equal(host.node, process.version);
  assert.ok(host.cpus >= 1);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/host`)).status, 401);
});

test("role library: ?recent lists the newest files across the workspace, never through links or .git", async (t) => {
  const { home, workspace } = fixture(t);
  const { utimesSync } = await import("node:fs");
  mkdirSync(join(workspace, "out", "deep"), { recursive: true }); mkdirSync(join(workspace, ".git")); mkdirSync(join(workspace, "node_modules"));
  writeFileSync(join(workspace, "out", "deep", "report.md"), "r"); writeFileSync(join(workspace, ".git", "HEAD"), "x"); writeFileSync(join(workspace, "node_modules", "m.js"), "x");
  writeFileSync(join(workspace, "old.txt"), "o");
  const at = (p: string, s: number) => utimesSync(join(workspace, p), s, s);
  at("old.txt", 1_000_000); at("visible.txt", 2_000_000); at("out/deep/report.md", 3_000_000);
  const rolesDir = join(home, "roles.d");
  writeFileSync(join(rolesDir, "r.json"), JSON.stringify({ id: "r", name: "R", persona: "p", runtime: "chat", workspace,
    snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", model: "test", apiKey: "local-test-only" }] }));
  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false, recover: false });
  t.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); await crane.close(); });
  const token = devices.create("library test").token;
  const get = async (q: string) => (await fetch(`http://127.0.0.1:${port}/api/roles/r/files?${q}`, { headers: { authorization: `Bearer ${token}` } })).json();
  const all = await get("recent=10");
  assert.deepEqual(all.recent.map((f: any) => f.path), ["out/deep/report.md", "visible.txt", "old.txt"]);
  assert.ok(all.recent.every((f: any) => typeof f.size === "number" && f.mtime > 0));
  assert.deepEqual((await get("recent=1")).recent.map((f: any) => f.path), ["out/deep/report.md"]);
  assert.equal((await get("recent=999")).recent.length, 3); // capped at 20, here only 3 exist
});
