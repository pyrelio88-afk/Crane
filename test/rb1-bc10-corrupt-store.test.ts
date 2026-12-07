// RB1 / BC-10（BUG-AUDIT-CORE.md，改写自 bc-corrupt-store.ts）：bots.json / projects.json / threads.json / marks.json
// 解析失败时不再当成空表、下一次保存把它覆盖。修复后：原文件改名备份为 `<name>.corrupt-<UTC 时间戳>`，console.error 一行，
// 本进程拒绝覆盖写（503 store_corrupt）。修复前：Bot「keep-me」丢失，没有任何备份。合成数据，临时 CRANE_HOME。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { ThreadFlags, ThreadMarks } from "../src/rooms.ts";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), `rb1-bc10-${p}`));
const backups = (dir: string, name: string) => readdirSync(dir).filter((f) => f.startsWith(`${name}.corrupt-`));
const quiet = (t: TestContext) => t.mock.method(console, "error", () => {});

test("BC-10 bots.json: a torn file is backed up, the Bots are not overwritten, saving answers 503 store_corrupt", async (t) => {
  const errors = quiet(t);
  const home = tmp("h-");
  const first = new Crane({ home, userHome: tmp("u-") });
  first.bots.create({ id: "keep-me", name: "Keep me", transport: "api" } as any);
  first.close();
  const file = join(home, "bots.json");
  const original = readFileSync(file, "utf8");
  writeFileSync(file, original.slice(0, original.length - 3)); // torn tail

  const crane = new Crane({ home, userHome: tmp("u2-") });
  t.after(() => crane.close());
  assert.deepEqual(crane.bots.list().map((b: any) => b.id), [], "nothing readable to show");
  const kept = backups(home, "bots.json");
  assert.equal(kept.length, 1, "the unreadable file is kept as a backup");
  assert.match(kept[0], /^bots\.json\.corrupt-\d{8}T\d{9}Z$/);
  assert.ok(readFileSync(join(home, kept[0]), "utf8").includes("keep-me"), "the backup holds the original bytes");
  assert.ok(errors.mock.calls.some((c) => String(c.arguments[0]).includes("bots.json")), "logged with console.error");

  assert.throws(() => crane.bots.create({ id: "new-one", name: "New", transport: "api" } as any), (e: any) => e.status === 503 && e.code === "store_corrupt");
  assert.ok(!existsSync(file) || !readFileSync(file, "utf8").includes("new-one"), "nothing saved over it");

  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false, recover: false });
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const r = await fetch(`http://127.0.0.1:${port}/api/bots`, { method: "POST", headers: { authorization: `Bearer ${devices.create("rb1").token}`, "content-type": "application/json" },
    body: JSON.stringify({ id: "via-api", name: "Via API", transport: "api" }) });
  const body: any = await r.json();
  assert.equal(r.status, 503);
  assert.equal(body.code, "store_corrupt");
});

test("BC-10 projects.json: a torn file is backed up and project saves are refused", (t) => {
  quiet(t);
  const home = tmp("h-");
  const repo = tmp("repo-");
  mkdirSync(repo, { recursive: true });
  const first = new Crane({ home, userHome: tmp("u-") });
  first.projects.create({ name: "P", primaryRepo: repo } as any);
  first.close();
  const file = join(home, "projects.json");
  writeFileSync(file, readFileSync(file, "utf8").slice(0, -3));
  const crane = new Crane({ home, userHome: tmp("u2-") });
  t.after(() => crane.close());
  assert.equal(crane.projects.list().length, 0);
  assert.equal(backups(home, "projects.json").length, 1);
  assert.throws(() => crane.projects.create({ name: "Q", primaryRepo: repo } as any), (e: any) => e.code === "store_corrupt");
});

test("BC-10 threads.json / marks.json: unreadable → backed up, set() refuses instead of writing {} over it", (t) => {
  quiet(t);
  for (const [name, open, write] of [
    ["threads.json", (h: string) => new ThreadFlags(h), (s: any) => s.set("room:a", { pinned: true })],
    ["marks.json", (h: string) => new ThreadMarks(h), (s: any) => s.set("room:a", "0:abc", "阅")],
  ] as const) {
    const home = tmp("h-");
    write(open(home)); // a healthy file first
    assert.ok(JSON.parse(readFileSync(join(home, name), "utf8"))["room:a"], `${name} written`);
    writeFileSync(join(home, name), "{\"room:a\": {\"pin");
    const store = open(home);
    assert.deepEqual(store.get("room:a"), {}, `${name}: nothing readable`);
    assert.equal(backups(home, name).length, 1, `${name}: backed up`);
    assert.throws(() => write(store), (e: any) => e.status === 503 && e.code === "store_corrupt", `${name}: save refused`);
    assert.ok(!existsSync(join(home, name)), `${name}: not recreated empty`);
  }
});

test("BC-10 control: a missing store file is not corrupt (fresh home saves normally, no backup)", (t) => {
  const errors = quiet(t);
  const home = tmp("h-");
  const crane = new Crane({ home, userHome: tmp("u-") });
  t.after(() => crane.close());
  crane.bots.create({ id: "fresh", name: "Fresh", transport: "api" } as any);
  new ThreadFlags(home).set("room:x", { settled: true });
  new ThreadMarks(home).set("room:x", "1:abc", "好");
  assert.deepEqual(readdirSync(home).filter((f) => f.includes(".corrupt-")), []);
  assert.equal(errors.mock.callCount(), 0);
});

// RB1 评审 S-1：拒写必须发生在改动之前。修复前 create() 先 bots.set + 写代理密钥，再 save() 抛 503，
// 结果 API 报失败、list() 却有「幽灵」Bot，代理 URL 已落盘。
test("BC-10 (RB1 S-1): a refused save leaves no ghost — create/remove/reorder/network mode of a corrupt bots.json change nothing in memory or secrets", (t) => {
  quiet(t);
  const home = tmp("h-");
  const first = new Crane({ home, userHome: tmp("u-") });
  first.close();
  const file = join(home, "bots.json");
  writeFileSync(file, "{\"version\":1,\"bots\":[{\"id\":\"tor"); // torn
  const crane = new Crane({ home, userHome: tmp("u2-") });
  t.after(() => crane.close());
  const before = JSON.stringify(crane.bots.list());
  const proxy = "http://user:pa55word@127.0.0.1:8899";
  const refused = (e: any) => e.status === 503 && e.code === "store_corrupt";
  assert.throws(() => crane.bots.create({ id: "ghost", name: "Ghost", transport: "api", proxyUrl: proxy } as any), refused);
  assert.ok(!crane.bots.list().some((b: any) => b.id === "ghost"), "no ghost Bot in list() after the 503");
  assert.equal(crane.bots.get("ghost"), undefined);
  assert.equal(crane.bots.getProxyUrl("ghost"), undefined, "the proxy secret was not written");
  const secretFiles = readdirSync(home, { recursive: true }).map(String).filter((f) => /prox/i.test(f));
  for (const f of secretFiles) assert.ok(!readFileSync(join(home, f), "latin1").includes("pa55word"), `${f}: proxy not on disk`);
  assert.throws(() => crane.bots.setDefaultNetworkMode(crane.bots.getDefaultNetworkMode() === "direct" ? "system" : "direct"), refused);
  assert.throws(() => crane.bots.reorder([]), refused);
  assert.throws(() => crane.bots.remove("anything"), refused);
  assert.equal(JSON.stringify(crane.bots.list()), before, "list() unchanged by every refused call");
});

test("BC-10 (RB1 S-1): a refused project save leaves no ghost project", (t) => {
  quiet(t);
  const home = tmp("h-");
  const repo = tmp("repo-");
  const first = new Crane({ home, userHome: tmp("u-") });
  const p = first.projects.create({ name: "P", primaryRepo: repo } as any);
  first.close();
  writeFileSync(join(home, "projects.json"), readFileSync(join(home, "projects.json"), "utf8").slice(0, -3));
  const crane = new Crane({ home, userHome: tmp("u2-") });
  t.after(() => crane.close());
  assert.throws(() => crane.projects.create({ id: "ghost", name: "Ghost", primaryRepo: repo } as any), (e: any) => e.code === "store_corrupt");
  assert.deepEqual(crane.projects.list(), [], "no ghost project");
  assert.throws(() => crane.projects.remove(p.id), (e: any) => e.code === "store_corrupt");
});

// RB1 评审 S-2：threads.json / marks.json 曾是 writeFileSync 原地截断再写，另一个进程（不拿 home lease 的 CLI 子命令）
// 恰好读到半截文件会判为损坏并把它改名。改为 writeJsonAtomic（临时文件 + rename）：读者只会看到旧文件或完整的新文件。
// 判据：原地写同一个 inode；原子写换成新 inode，先前打开/硬链接的旧文件内容完整不变。bots.json / projects.json 一并守住。
test("BC-10 (RB1 S-2): threads.json, marks.json, bots.json and projects.json are replaced atomically (new inode), never truncated in place", (t) => {
  quiet(t);
  const home = tmp("h-");
  const repo = tmp("repo-");
  const flags = new ThreadFlags(home);
  const marks = new ThreadMarks(home);
  const crane = new Crane({ home, userHome: tmp("u-") });
  t.after(() => crane.close());
  flags.set("room:a", { pinned: true });
  marks.set("room:a", "0:abc", "阅");
  crane.bots.create({ id: "b1", name: "B1", transport: "api" } as any);
  crane.projects.create({ name: "P", primaryRepo: repo } as any);
  for (const [name, write] of [
    ["threads.json", () => flags.set("room:b", { settled: true })],
    ["marks.json", () => marks.set("room:b", "1:def", "好")],
    ["bots.json", () => crane.bots.create({ id: "b2", name: "B2", transport: "api" } as any)],
    ["projects.json", () => crane.projects.create({ name: "Q", primaryRepo: repo } as any)],
  ] as const) {
    const file = join(home, name);
    const old = readFileSync(file, "utf8");
    const link = join(home, `${name}.held`);
    linkSync(file, link); // what a concurrent reader holding the old file sees
    const ino = statSync(file).ino;
    write();
    assert.notEqual(statSync(file).ino, ino, `${name}: replaced by rename, not rewritten in place`);
    assert.equal(readFileSync(link, "utf8"), old, `${name}: the old file a reader holds stays whole`);
    assert.ok(JSON.parse(readFileSync(file, "utf8")), `${name}: the new file is complete JSON`);
    assert.deepEqual(readdirSync(home).filter((f) => f.endsWith(".tmp")), [], `${name}: no temp file left behind`);
  }
});

// RB1 评审 S-3：文件在、但读失败（EPERM/EBUSY/EACCES，这里用「同名目录」稳定地制造 EISDIR）曾被当成「不存在」，
// store 从空表开始，下一次保存就用空表覆盖。修复后只有 ENOENT 算不存在；其他读失败进入拒写状态，原文件不改名、不动。
test("BC-10 (RB1 S-3): a store file that exists but cannot be read is not treated as missing — saves are refused and it is left in place", (t) => {
  const errors = quiet(t);
  for (const [name, open, write] of [
    ["threads.json", (h: string) => new ThreadFlags(h), (s: any) => s.set("room:a", { pinned: true })],
    ["marks.json", (h: string) => new ThreadMarks(h), (s: any) => s.set("room:a", "0:abc", "阅")],
  ] as const) {
    const home = tmp("h-");
    mkdirSync(join(home, name)); // exists, readFileSync throws (EISDIR) — stands in for a locked or unreadable file
    writeFileSync(join(home, name, "keep"), "x");
    const store = open(home);
    assert.throws(() => write(store), (e: any) => e.status === 503 && e.code === "store_corrupt", `${name}: save refused`);
    assert.ok(statSync(join(home, name)).isDirectory() && existsSync(join(home, name, "keep")), `${name}: left in place`);
    assert.equal(backups(home, name).length, 0, `${name}: not renamed`);
  }
  assert.ok(errors.mock.calls.some((c) => /exists but could not be read/.test(String(c.arguments[0]))), "logged with console.error");
});

test("BC-10 (RB1 S-3): loadJsonStore — only ENOENT counts as missing", async (t) => {
  quiet(t);
  const { loadJsonStore } = await import("../src/store-guard.ts");
  const home = tmp("h-");
  assert.deepEqual(loadJsonStore(join(home, "absent.json")), { state: "missing" });
  mkdirSync(join(home, "dir.json"));
  const r = loadJsonStore(join(home, "dir.json"));
  assert.equal(r.state, "corrupt");
  assert.equal((r as any).corrupt.backup, undefined, "an unreadable file is not renamed");
});
