import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsError, SettingsStore, type SettingsSnapshot } from "../src/settings.ts";

const DEFAULTS: SettingsSnapshot = {
  revision: 0,
  updated: 0,
  values: { theme: "system", language: "zh-CN", font: "system", fontSize: 15, serverName: "我的 Crane" },
};

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "crane-settings-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, file: join(home, "settings.json"), store: new SettingsStore(home) };
}

function expectError(run: () => unknown, status: SettingsError["status"]): SettingsError {
  let caught: SettingsError | undefined;
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof SettingsError);
    assert.equal(error.status, status);
    assert.ok(error.message.length > 0);
    if (status !== 409) assert.equal(error.current, undefined);
    caught = error;
    return true;
  });
  assert.ok(caught);
  return caught;
}

test("settings: exact defaults, detached reads, and no eager writes", (t) => {
  const { home, store } = fixture(t);
  const snapshot = store.read();
  assert.deepEqual(snapshot, DEFAULTS);
  snapshot.revision = 90;
  snapshot.values.theme = "dark";
  assert.deepEqual(store.read(), DEFAULTS);
  assert.deepEqual(new SettingsStore(home).read(), DEFAULTS);
  assert.deepEqual(readdirSync(home), []);
});

test("settings: round-trip, reopen, and create only the requested home", (t) => {
  const { home } = fixture(t);
  const nestedHome = join(home, "nested", "preferences");
  const file = join(nestedHome, "settings.json");
  const store = new SettingsStore(nestedHome);
  assert.deepEqual(store.read(), DEFAULTS);
  assert.equal(existsSync(nestedHome), false);
  const before = Date.now();
  const saved = store.update(0, { theme: "dark", language: "en", font: "serif", fontSize: 18, serverName: "  家里的 Crane \n" });
  assert.equal(saved.revision, 1);
  assert.ok(Number.isSafeInteger(saved.updated) && saved.updated >= before && saved.updated <= Date.now());
  assert.deepEqual(saved.values, { theme: "dark", language: "en", font: "serif", fontSize: 18, serverName: "家里的 Crane" });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), saved);
  assert.deepEqual(new SettingsStore(nestedHome).read(), saved);
  assert.deepEqual(readdirSync(nestedHome), ["settings.json"], "atomic write leaves no temporary file");
  saved.values.language = "zh-CN";
  assert.equal(store.read().values.language, "en", "returned update snapshot is detached from disk");
});

test("settings: two clients conflict, receive a safe current snapshot, then retry", (t) => {
  const { home, file, store: pc } = fixture(t);
  const mobile = new SettingsStore(home);
  const pcBase = pc.read();
  const mobileBase = mobile.read();
  const first = pc.update(pcBase.revision, { theme: "dark" });
  const bytes = readFileSync(file);
  const conflict = expectError(() => mobile.update(mobileBase.revision, { language: "en" }), 409);
  assert.deepEqual(conflict.current, first);
  assert.deepEqual(JSON.parse(JSON.stringify(conflict.current)), first);
  assert.deepEqual(readFileSync(file), bytes);
  assert.deepEqual(mobile.read(), first);
  assert.deepEqual(expectError(() => mobile.update(0, { theme: "dark" }), 409).current, first, "stale no-op is still a conflict");
  assert.deepEqual(expectError(() => mobile.update(100, {}), 409).current, first, "future revisions cannot skip ahead");
  conflict.current!.values.theme = "light";
  assert.deepEqual(mobile.read(), first, "mutating conflict details cannot change settings");
  const second = mobile.update(first.revision, { language: "en" });
  assert.equal(second.revision, 2);
  assert.equal(second.values.theme, "dark");
  assert.equal(second.values.language, "en");
  // pc last read revision 1: update must re-read rather than use a cached snapshot.
  assert.deepEqual(expectError(() => pc.update(1, { font: "mono" }), 409).current, second);
  assert.deepEqual(pc.read(), second);
  assert.equal(pc.update(second.revision, { font: "mono" }).revision, 3);
});

test("settings: missing revisions are 428, invalid revisions are 400", (t) => {
  const { home, file, store } = fixture(t);
  expectError(() => store.update(undefined, {}), 428);
  assert.deepEqual(readdirSync(home), []);
  store.update(0, { theme: "light" });
  const bytes = readFileSync(file);
  const invalid = [null, "1", "", true, false, -1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, 1n, {}, []];
  for (const revision of invalid) {
    expectError(() => store.update(revision, { theme: "dark" }), 400);
    assert.deepEqual(readFileSync(file), bytes);
  }
  expectError(() => store.update(undefined, { theme: "dark" }), 428);
  assert.deepEqual(readFileSync(file), bytes);
});

test("settings: patches must be plain data objects", (t) => {
  const { home, store } = fixture(t);
  class CustomPatch { theme = "dark"; }
  for (const patch of [undefined, null, true, 12, "dark", [], new Date(), new Map(), new CustomPatch(), () => ({})]) {
    expectError(() => store.update(0, patch), 400);
    assert.deepEqual(readdirSync(home), []);
  }
});

test("settings: reject invalid and extraneous fields without partial writes", (t) => {
  const { file, store } = fixture(t);
  const initial = store.update(0, { theme: "light" });
  const bytes = readFileSync(file);
  const invalid: unknown[] = [
    { theme: "auto" }, { theme: "DARK" }, { theme: null }, { theme: undefined },
    { language: "zh" }, { language: "en-US" }, { language: false }, { language: undefined },
    { font: "cursive" }, { font: ["sans"] }, { font: undefined },
    { fontSize: 11 }, { fontSize: 21 }, { fontSize: 15.5 }, { fontSize: "15" },
    { fontSize: NaN }, { fontSize: Infinity }, { fontSize: null }, { fontSize: undefined },
    { serverName: "" }, { serverName: " \t\n" }, { serverName: "x".repeat(61) },
    { serverName: 1 }, { serverName: null }, { serverName: {} }, { serverName: undefined },
    { theme: "dark", fontSize: 200 },
  ];
  for (const field of ["credentials", "apiKey", "token", "password", "path", "workspace", "command", "commands", "revision", "updated", "values", "unknown"]) {
    invalid.push({ theme: "dark", [field]: "private-input-marker" });
  }
  for (const patch of invalid) {
    const error = expectError(() => store.update(initial.revision, patch), 400);
    assert.ok(!error.message.includes("private-input-marker"));
    assert.deepEqual(readFileSync(file), bytes);
    assert.deepEqual(store.read(), initial);
  }
});

test("settings: allow every enum and accept inclusive size/name limits", (t) => {
  const { store } = fixture(t);
  let current = store.read();
  const patches = [
    { theme: "dark" }, { theme: "light" }, { theme: "system" },
    { language: "en" }, { language: "zh-CN" },
    { font: "sans" }, { font: "serif" }, { font: "mono" }, { font: "system" }, { font: "dyslexic" }, { font: "system" },
    { fontSize: 12 }, { fontSize: 20 }, { serverName: "a" }, { serverName: "x".repeat(60) },
  ];
  for (const patch of patches) {
    const next = store.update(current.revision, Object.freeze(patch));
    assert.equal(next.revision, current.revision + 1);
    assert.deepEqual(next.values, { ...current.values, ...patch });
    current = next;
  }
  const padded = " \t" + "界".repeat(60) + "\n ";
  assert.equal(store.update(current.revision, { serverName: padded }).values.serverName, "界".repeat(60));
});

test("settings: no-op patches preserve revision, timestamp, original bytes and file identity", (t) => {
  const { home, file, store } = fixture(t);
  assert.deepEqual(store.update(0, {}), DEFAULTS);
  assert.deepEqual(store.update(0, { ...DEFAULTS.values, serverName: "  我的 Crane  " }), DEFAULTS);
  assert.deepEqual(readdirSync(home), []);
  const current = store.update(0, { font: "mono" });
  // A non-default serialization detects even an otherwise identical rewrite.
  writeFileSync(file, JSON.stringify(current));
  const bytes = readFileSync(file);
  const before = statSync(file);
  for (const patch of [{}, { font: "mono" }, { ...current.values, serverName: " 我的 Crane " }]) {
    assert.deepEqual(store.update(current.revision, patch), current);
    assert.deepEqual(readFileSync(file), bytes);
    assert.equal(statSync(file).mtimeMs, before.mtimeMs);
    assert.equal(statSync(file).ino, before.ino);
  }
  assert.deepEqual(readdirSync(home), ["settings.json"]);
});

test("settings: malformed persisted settings produce safe 500s and are never overwritten", (t) => {
  const { home, file, store } = fixture(t);
  const snapshot = store.update(0, { theme: "dark" });
  const withValues = (values: unknown) => JSON.stringify({ ...snapshot, values });
  const malformed: (string | Buffer)[] = [
    "", '{"secret":"private-file-marker",', "null", "[]", "{}",
    JSON.stringify({ revision: 1, values: snapshot.values }),
    JSON.stringify({ ...snapshot, revision: -1 }),
    JSON.stringify({ ...snapshot, revision: 1.5 }),
    JSON.stringify({ ...snapshot, revision: "1" }),
    JSON.stringify({ ...snapshot, revision: Number.MAX_SAFE_INTEGER + 1 }),
    JSON.stringify({ ...snapshot, updated: -1 }),
    JSON.stringify({ ...snapshot, updated: 0.5 }),
    JSON.stringify({ ...snapshot, updated: "today" }),
    JSON.stringify({ ...snapshot, token: "private-file-marker" }),
    withValues(null), withValues([]), withValues({}), withValues({ theme: "dark" }),
    withValues({ ...snapshot.values, theme: "invalid" }),
    withValues({ ...snapshot.values, language: "fr" }),
    withValues({ ...snapshot.values, font: "unknown" }),
    withValues({ ...snapshot.values, fontSize: 21 }),
    withValues({ ...snapshot.values, serverName: " " }),
    withValues({ ...snapshot.values, serverName: " padded " }),
    withValues({ ...snapshot.values, path: "private-file-marker" }),
    withValues({ ...snapshot.values, ["__proto__"]: { polluted: true } }),
    JSON.stringify({ ...snapshot, ["__proto__"]: { polluted: true } }),
    Buffer.concat([
      Buffer.from('{"revision":1,"updated":1,"values":{"theme":"dark","language":"en","font":"sans","fontSize":15,"serverName":"'),
      Buffer.from([0xff]), Buffer.from('"}}'),
    ]),
  ];
  for (const raw of malformed) {
    writeFileSync(file, raw);
    const bytes = readFileSync(file);
    for (const instance of [store, new SettingsStore(home)]) {
      for (const run of [() => instance.read(), () => instance.update(1, { theme: "light" }), () => instance.update(1, {})]) {
        const error = expectError(run, 500);
        assert.ok(!error.message.includes(home));
        assert.ok(!error.message.includes("private-file-marker"));
        assert.equal(error.cause, undefined);
        assert.deepEqual(readFileSync(file), bytes);
      }
    }
    assert.deepEqual(readdirSync(home), ["settings.json"]);
  }
  writeFileSync(file, JSON.stringify(snapshot));
  assert.deepEqual(store.read(), snapshot, "external repair is visible without reopening");
  assert.equal(store.update(snapshot.revision, { font: "mono" }).revision, 2);
});

test("settings: unreadable storage is not treated as missing settings", (t) => {
  const { home, file, store } = fixture(t);
  mkdirSync(file);
  for (const run of [() => store.read(), () => store.update(0, { theme: "dark" })]) {
    const error = expectError(run, 500);
    assert.ok(!error.message.includes(home));
  }
  assert.equal(statSync(file).isDirectory(), true);
  assert.deepEqual(readdirSync(file), []);
  assert.deepEqual(readdirSync(home), ["settings.json"]);
});

test("settings: prototype keys, inherited fields, symbols and accessors cannot enter snapshots", (t) => {
  const { file, store } = fixture(t);
  const initial = store.update(0, { theme: "light" });
  const bytes = readFileSync(file);
  const prototypeBefore = Object.getOwnPropertyDescriptors(Object.prototype);
  let getterCalls = 0;
  const getter = Object.defineProperty({}, "theme", { enumerable: true, get() { getterCalls++; return "dark"; } });
  const hidden = Object.defineProperty({ theme: "dark" }, "command", { value: "private-input-marker" });
  const invalid = [
    JSON.parse('{"__proto__":{"polluted":true}}'),
    JSON.parse('{"constructor":{"prototype":{"polluted":true}}}'),
    { prototype: { polluted: true } },
    Object.create({ theme: "dark" }),
    Object.assign(Object.create({ command: "private-input-marker" }), { theme: "dark" }),
    Object.assign(Object.create(null), JSON.parse('{"__proto__":{"polluted":true}}')),
    { theme: "dark", [Symbol("credential")]: "private-input-marker" },
    getter, hidden,
  ];
  for (const patch of invalid) {
    expectError(() => store.update(initial.revision, patch), 400);
    assert.deepEqual(readFileSync(file), bytes);
  }
  assert.equal(getterCalls, 0);
  assert.deepEqual(Object.getOwnPropertyDescriptors(Object.prototype), prototypeBefore);
  const nullPrototype = Object.assign(Object.create(null), { theme: "dark", language: "en" });
  const saved = store.update(initial.revision, nullPrototype);
  assert.equal(saved.values.theme, "dark");
  assert.equal(saved.values.language, "en");
  assert.equal(Object.getPrototypeOf(saved.values), Object.prototype);
  assert.deepEqual(Object.keys(saved.values).sort(), ["font", "fontSize", "language", "serverName", "theme"]);
  assert.deepEqual(new SettingsStore(join(file, "..")).read(), saved);
});

test("settings: revisions and timestamps increase even within one millisecond or after clock rollback", (t) => {
  const { store } = fixture(t);
  const clock = t.mock.method(Date, "now", () => 1000);
  const first = store.update(0, { theme: "dark" });
  const second = store.update(first.revision, { language: "en" });
  clock.mock.mockImplementation(() => 900);
  const third = store.update(second.revision, { font: "mono" });
  assert.deepEqual([first.revision, second.revision, third.revision], [1, 2, 3]);
  assert.deepEqual([first.updated, second.updated, third.updated], [1000, 1001, 1002]);
});

test("settings: exhausted safe integer counters cannot wrap or overwrite the file", (t) => {
  const { file, store } = fixture(t);
  for (const field of ["revision", "updated"] as const) {
    const snapshot = { ...DEFAULTS, [field]: Number.MAX_SAFE_INTEGER };
    writeFileSync(file, JSON.stringify(snapshot));
    const bytes = readFileSync(file);
    assert.deepEqual(store.update(snapshot.revision, {}), snapshot);
    expectError(() => store.update(snapshot.revision, { theme: "dark" }), 500);
    assert.deepEqual(readFileSync(file), bytes);
  }
});
