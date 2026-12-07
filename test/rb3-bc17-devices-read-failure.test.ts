/**
 * RB3 / BC-17：devices.json 一次读失败 / 读到坏内容不能把设备表当空（所有设备 401，下一次配对把空表落盘）；
 * verify() 刷新 lastSeen 时落盘失败不能让鉴权抛错；原子写失败不留 .tmp，EPERM/EBUSY 短退避重试。
 * 用 node:fs monkeypatch + syncBuiltinESMExports 模拟 Windows 的一次性 EPERM（与审计复现 p2/d03 同法）。
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DeviceStore } from "../src/auth.ts";
import { writeJsonAtomic } from "../src/fs/atomic.ts";

function home(t: TestContext) {
  const h = mkdtempSync(join(tmpdir(), "crane-rb3-bc17-"));
  t.after(() => rmSync(h, { recursive: true, force: true }));
  return h;
}

/** Make `name` fail `times` times for calls whose first argument matches `match`, then behave normally. */
function failFs(t: TestContext, name: "readFileSync" | "renameSync", match: (p: string) => boolean, code: string, times: number) {
  const real = (fs as any)[name];
  let left = times;
  (fs as any)[name] = function (...args: any[]) {
    if (left > 0 && match(String(args[0]))) { left--; throw Object.assign(new Error(`${code}: simulated`), { code }); }
    return real.apply(this, args);
  };
  syncBuiltinESMExports();
  const restore = () => { (fs as any)[name] = real; syncBuiltinESMExports(); };
  t.after(restore);
  return restore;
}

test("BC-17: a one-off EPERM while re-reading devices.json keeps the device table; tokens stay valid during and after", (t) => {
  const h = home(t);
  const store = new DeviceStore(h);
  const phone = store.create("phone");
  // Another process (`crane pair`) changes the file, so the next verify re-reads it.
  new DeviceStore(h).createPairing();
  failFs(t, "readFileSync", (p) => p.endsWith("devices.json"), "EPERM", 1);
  assert.ok(store.verify(phone.token), "valid during the failed read");
  assert.ok(store.verify(phone.token), "valid right after (the file is re-read, not skipped as unchanged)");
});

test("BC-17: half-written / garbage devices.json does not wipe the table; the next pairing keeps every device", (t) => {
  const h = home(t);
  const store = new DeviceStore(h);
  const phone = store.create("phone");
  writeFileSync(join(h, "devices.json"), '{"version":1,"devi');
  assert.ok(store.verify(phone.token), "the last good table stays in memory");
  const { code } = store.createPairing();
  assert.ok(store.redeem(code, "laptop"));
  const saved = JSON.parse(readFileSync(join(h, "devices.json"), "utf8"));
  assert.deepEqual(saved.devices.map((d: any) => d.name).sort(), ["laptop", "phone"], "no device is lost on the next save");
});

test("BC-17: a corrupt devices.json at startup is backed up before anything is written over it", (t) => {
  const h = home(t);
  writeFileSync(join(h, "devices.json"), "not json at all");
  const store = new DeviceStore(h);
  store.create("new");
  assert.ok(readdirSync(h).some((f) => /^devices\.json\.corrupt-/.test(f)), "the unreadable original is kept as devices.json.corrupt-*");
});

test("BC-17: a lastSeen save that fails (rename EPERM) does not fail authentication and leaves no temp file", (t) => {
  const h = home(t);
  const store = new DeviceStore(h);
  const phone = store.create("phone");
  (store as any).data.devices[0].lastSeen = 0; // due for a lastSeen refresh
  failFs(t, "renameSync", (p) => p.includes("devices.json."), "EPERM", 10);
  assert.doesNotThrow(() => assert.ok(store.verify(phone.token)));
  assert.deepEqual(readdirSync(h).filter((f) => f.endsWith(".tmp")), []);
});

test("BC-17: writeJsonAtomic retries a transient EBUSY rename and removes its temp file when it finally fails", (t) => {
  const h = home(t);
  const file = join(h, "x.json");
  const restore = failFs(t, "renameSync", (p) => p.startsWith(file + "."), "EBUSY", 1);
  writeJsonAtomic(file, { a: 1 });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { a: 1 });
  restore();
  failFs(t, "renameSync", (p) => p.startsWith(file + "."), "EPERM", 100);
  assert.throws(() => writeJsonAtomic(file, { a: 2 }), /EPERM/);
  assert.deepEqual(readdirSync(h).filter((f) => f.endsWith(".tmp")), [], "no temp file left behind");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { a: 1 }, "the target keeps its old content");
});
