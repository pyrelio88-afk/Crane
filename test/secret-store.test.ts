import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDecipheriv, randomBytes } from "node:crypto";
import childProcess from "node:child_process";
import { readSecrets, writeSecrets, SecretStoreError } from "../src/security/secret-store.ts";
import { ProviderVault } from "../src/vault.ts";

// Every file belongs to a fresh throwaway home. No CLI/default home, user credential
// discovery, or real provider/network is used by this suite.
function fixture(t: TestContext) {
  const home = fs.mkdtempSync(join(tmpdir(), "crane-secret-store-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = join(home, "secrets", "keys.json");
  return { home, file, master: join(home, "secrets", "master.key"), vault: new ProviderVault(home) };
}
const credentials = { kOne: "sk-synthetic-only-11111111", kTwo: "测试-quote'\"-$value\nsecond-line" };
function putRaw(file: string, value: string) {
  fs.mkdirSync(join(file, ".."), { recursive: true });
  fs.writeFileSync(file, value, { mode: 0o600 });
}
function failsSafely(fn: () => unknown) {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof SecretStoreError);
    for (const secret of Object.values(credentials)) {
      assert.ok(!String(error).includes(secret));
      assert.ok(!JSON.stringify(error).includes(secret));
    }
    assert.equal((error as any).cause, undefined, "no underlying error containing credential data");
    return true;
  });
}

test("secret store: missing and explicitly empty stores are distinct from corruption", (t) => {
  const { file, vault, master } = fixture(t);
  assert.deepEqual(readSecrets(file), {});
  assert.equal(vault.secret("missing"), undefined);
  assert.equal(fs.existsSync(file), false, "a read must not create a file");
  assert.equal(fs.existsSync(master), false);
  writeSecrets(file, {});
  assert.deepEqual(readSecrets(file), {});
  const envelope = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(envelope.version, 1);
  assert.ok(envelope.ciphertext.length > 0, "an empty map is still encrypted");
});

test("secret store: authenticated ciphertext survives reload and is randomized on writes", (t) => {
  const { file, home, master } = fixture(t);
  writeSecrets(file, credentials);
  const first = fs.readFileSync(file, "utf8");
  const envelope = JSON.parse(first);
  assert.equal(envelope.format, "crane-secrets");
  assert.equal(envelope.version, 1);
  assert.equal(envelope.algorithm, process.platform === "win32" ? "dpapi-current-user" : "aes-256-gcm");
  for (const secret of Object.values(credentials)) assert.ok(!first.includes(secret));
  assert.notEqual(envelope.ciphertext, Buffer.from(JSON.stringify(credentials)).toString("base64"));
  assert.deepEqual(readSecrets(file), credentials);
  assert.equal(new ProviderVault(home).secret("kOne"), credentials.kOne);
  writeSecrets(file, credentials);
  assert.notEqual(fs.readFileSync(file, "utf8"), first, "fresh DPAPI randomness / GCM nonce");
  assert.deepEqual(readSecrets(file), credentials);
  if (process.platform === "win32") assert.equal(fs.existsSync(master), false, "DPAPI stores no app-managed master key");
});

test("secret store: legacy plaintext stays untouched until a real vault credential write", (t) => {
  const { file, vault, master, home } = fixture(t);
  const provider = vault.add({ name: "fixture", baseUrl: "http://127.0.0.1:1/v1" });
  const legacy = JSON.stringify(credentials, null, 4) + "\n";
  putRaw(file, legacy);
  assert.equal(vault.secret("kOne"), credentials.kOne);
  assert.deepEqual(readSecrets(file), credentials);
  vault.update(provider.id, { name: "metadata only" });
  assert.equal(fs.readFileSync(file, "utf8"), legacy);
  assert.equal(fs.existsSync(master), false, "read-only legacy access never creates a master key");
  assert.throws(() => vault.addKey(provider.id, "bad"), /key looks wrong/);
  assert.equal(fs.readFileSync(file, "utf8"), legacy);
  const key = vault.addKey(provider.id, "sk-new-synthetic-22222222");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).format, "crane-secrets");
  const reloaded = new ProviderVault(home);
  assert.equal(reloaded.secret("kOne"), credentials.kOne, "migration keeps all old entries");
  assert.equal(reloaded.secret(key.id), "sk-new-synthetic-22222222");
  assert.ok(!JSON.stringify(reloaded.view(reloaded.get(provider.id)!)).includes("sk-new-synthetic"));
  assert.ok(!fs.readdirSync(join(file, "..")).some((name) => name.endsWith(".tmp")));
});

test("secret store: deleting the last vault key writes an encrypted empty map", (t) => {
  const { file, home, vault } = fixture(t);
  const provider = vault.add({ name: "fixture", baseUrl: "http://127.0.0.1:1/v1", key: credentials.kOne });
  const keyId = provider.keys[0].id;
  assert.equal(vault.removeKey(provider.id, keyId), true);
  assert.deepEqual(readSecrets(file), {});
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).format, "crane-secrets");
  assert.equal(new ProviderVault(home).secret(keyId), undefined);
});

for (const target of ["provider", "key"] as const) {
  const remove = (vault: ProviderVault, providerId: string, keyId: string) =>
    target === "provider" ? vault.remove(providerId) : vault.removeKey(providerId, keyId);

  test(`secret store: removing a ${target} from a corrupt store leaves metadata bytes unchanged`, (t) => {
    const { file, vault } = fixture(t);
    const provider = vault.add({ name: "fixture", baseUrl: "http://127.0.0.1:1/v1", key: credentials.kOne });
    const keyId = provider.keys[0].id;
    const metadata = fs.readFileSync(vault.file);
    const envelope = JSON.parse(fs.readFileSync(file, "utf8"));
    const ciphertext = Buffer.from(envelope.ciphertext, "base64");
    ciphertext[Math.floor(ciphertext.length / 2)] ^= 1;
    for (const raw of ["{", JSON.stringify({ ...envelope, ciphertext: ciphertext.toString("base64") })]) {
      putRaw(file, raw);
      assert.equal(remove(vault, "missing-provider", keyId), false);
      assert.equal(vault.removeKey(provider.id, "missing-key"), false);
      failsSafely(() => remove(vault, provider.id, keyId));
      assert.deepEqual(fs.readFileSync(vault.file), metadata);
      assert.deepEqual(fs.readFileSync(file), Buffer.from(raw));
    }
  });

  test(`secret store: removing a ${target} preserves metadata when the encrypted write fails`, (t) => {
    const { file, vault } = fixture(t);
    const provider = vault.add({ name: "fixture", baseUrl: "http://127.0.0.1:1/v1", key: credentials.kOne });
    const keyId = provider.keys[0].id;
    const metadata = fs.readFileSync(vault.file);
    const before = fs.readFileSync(file);
    const realRename = fs.renameSync;
    const staged: string[] = [];
    const spy = t.mock.method(fs, "renameSync", (from: string, to: string) => {
      if (to === file) {
        staged.push(fs.readFileSync(from, "utf8"));
        throw Object.assign(new Error("synthetic encrypted replacement failure"), { code: "EACCES" });
      }
      return realRename(from, to);
    });
    failsSafely(() => remove(vault, provider.id, keyId));
    spy.mock.restore();
    assert.equal(staged.length, 1);
    assert.equal(JSON.parse(staged[0]).format, "crane-secrets");
    assert.deepEqual(fs.readFileSync(vault.file), metadata);
    assert.deepEqual(fs.readFileSync(file), before);
    assert.deepEqual(readSecrets(file), { [keyId]: credentials.kOne });
    assert.ok(!fs.readdirSync(join(file, "..")).some((name) => name.endsWith(".tmp")));
  });

  test(`secret store: removing a ${target} removes only the selected credentials`, (t) => {
    const { file, home, vault } = fixture(t);
    const provider = vault.add({ name: "fixture", baseUrl: "http://127.0.0.1:1/v1", key: credentials.kOne });
    const siblingValue = "sk-synthetic-only-22222222";
    const sibling = vault.addKey(provider.id, siblingValue);
    const otherValue = "sk-synthetic-only-33333333";
    const other = vault.add({ name: "other", baseUrl: "http://127.0.0.1:1/v1", key: otherValue });
    assert.equal(remove(vault, provider.id, provider.keys[0].id), true);
    const expected = { [other.keys[0].id]: otherValue };
    if (target === "key") expected[sibling.id] = siblingValue;
    assert.deepEqual(readSecrets(file), expected);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).format, "crane-secrets");
    const reloaded = new ProviderVault(home);
    assert.deepEqual(reloaded.list(), target === "provider" ? [other] : [{ ...provider, keys: [sibling] }, other]);
    const metadata = fs.readFileSync(vault.file);
    const secrets = fs.readFileSync(file);
    assert.equal(remove(reloaded, provider.id, provider.keys[0].id), false);
    assert.deepEqual(fs.readFileSync(vault.file), metadata);
    assert.deepEqual(fs.readFileSync(file), secrets);
  });
}

test("secret store: malformed JSON, invalid maps and unknown envelopes fail without overwriting", (t) => {
  const { file, vault, master } = fixture(t);
  const provider = vault.add({ name: "fixture", baseUrl: "http://127.0.0.1:1/v1" });
  const metadata = fs.readFileSync(vault.file, "utf8");
  const invalid = [
    "", "null", "[]", "42", '"not a map"', `{"kOne":"${credentials.kOne}",`,
    JSON.stringify({ kOne: { value: credentials.kOne } }),
    JSON.stringify({ format: "crane-secrets", version: 99, algorithm: "dpapi-current-user", ciphertext: "AAAA" }),
    JSON.stringify({ format: "crane-secrets", version: 1, algorithm: "unknown", ciphertext: "AAAA" }),
    JSON.stringify({ format: "crane-secrets", version: "1", algorithm: "dpapi-current-user", ciphertext: "AAAA" }),
  ];
  for (const raw of invalid) {
    putRaw(file, raw);
    failsSafely(() => readSecrets(file));
    failsSafely(() => vault.secret("kOne"));
    failsSafely(() => writeSecrets(file, {}));
    failsSafely(() => vault.addKey(provider.id, "sk-new-synthetic-22222222"));
    assert.equal(fs.readFileSync(file, "utf8"), raw);
    assert.equal(fs.readFileSync(vault.file, "utf8"), metadata);
    assert.equal(fs.existsSync(master), false);
  }
});

test("secret store: tampering with ciphertext or envelope fails authentication and blocks writes", (t) => {
  const { file, home, master } = fixture(t);
  writeSecrets(file, credentials);
  const saved = fs.readFileSync(file, "utf8");
  const savedMaster = fs.existsSync(master) ? fs.readFileSync(master) : undefined;
  const original = JSON.parse(saved);
  const flipped = Buffer.from(original.ciphertext, "base64");
  flipped[Math.floor(flipped.length / 2)] ^= 1;
  const mutations = [
    { ...original, ciphertext: flipped.toString("base64") },
    { ...original, ciphertext: original.ciphertext.slice(0, -4) },
    { ...original, ciphertext: "not base64!" },
    { ...original, ciphertext: "" },
    { ...original, version: 2 },
    { ...original, algorithm: "plaintext" },
    { ...original, unexpected: credentials.kOne },
  ];
  if (original.algorithm === "aes-256-gcm") {
    mutations.push({ ...original, tag: randomBytes(16).toString("base64") });
    mutations.push({ ...original, iv: randomBytes(12).toString("base64") });
    mutations.push({ ...original, tag: "AAAA" });
  }
  for (const mutated of mutations) {
    const raw = JSON.stringify(mutated);
    putRaw(file, raw);
    failsSafely(() => new ProviderVault(home).secret("kOne"));
    failsSafely(() => writeSecrets(file, { replacement: "sk-synthetic-replacement" }));
    assert.equal(fs.readFileSync(file, "utf8"), raw);
    if (savedMaster) assert.deepEqual(fs.readFileSync(master), savedMaster);
  }
  putRaw(file, saved);
  assert.deepEqual(readSecrets(file), credentials);
});

test("secret store: file read errors are not treated as missing credentials", (t) => {
  const { file } = fixture(t);
  putRaw(file, JSON.stringify(credentials));
  const realRead = fs.readFileSync;
  const spy = t.mock.method(fs, "readFileSync", (...args: any[]) => {
    if (args[0] === file) throw Object.assign(new Error(credentials.kOne), { code: "EACCES" });
    return (realRead as any)(...args);
  });
  failsSafely(() => readSecrets(file));
  failsSafely(() => writeSecrets(file, {}));
  spy.mock.restore();
  assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify(credentials));
});

test("secret store: failed atomic replacement preserves legacy and encrypted data", async (t) => {
  for (const legacy of [true, false]) {
    await t.test(legacy ? "legacy migration" : "encrypted update", (t) => {
      const { file, vault } = fixture(t);
      const provider = vault.add({ name: "fixture", baseUrl: "http://127.0.0.1:1/v1" });
      if (legacy) putRaw(file, JSON.stringify(credentials)); else writeSecrets(file, credentials);
      const before = fs.readFileSync(file, "utf8");
      const metadata = fs.readFileSync(vault.file, "utf8");
      const staged: string[] = [];
      const spy = t.mock.method(fs, "renameSync", (from: string, to: string) => {
        if (to === file) staged.push(fs.readFileSync(from, "utf8"));
        throw Object.assign(new Error(credentials.kOne), { code: "EACCES" });
      });
      failsSafely(() => vault.addKey(provider.id, "sk-new-synthetic-22222222"));
      spy.mock.restore();
      assert.equal(staged.length, 1);
      assert.equal(JSON.parse(staged[0]).format, "crane-secrets");
      assert.ok(!staged[0].includes("sk-"), "even a failed write stages only ciphertext");
      assert.equal(fs.readFileSync(file, "utf8"), before);
      assert.equal(fs.readFileSync(vault.file, "utf8"), metadata);
      assert.ok(!fs.readdirSync(join(file, "..")).some((name) => name.endsWith(".tmp")));
      assert.deepEqual(readSecrets(file), credentials);
    });
  }
});

test("secret store: interrupted temporary-file write preserves the encrypted destination", (t) => {
  const { file } = fixture(t);
  writeSecrets(file, credentials);
  const before = fs.readFileSync(file, "utf8");
  const realWrite = fs.writeFileSync;
  const spy = t.mock.method(fs, "writeFileSync", (path: any, data: any, ...rest: any[]) => {
    if (typeof path === "number") {
      (realWrite as any)(path, data.slice(0, 8), ...rest);
      throw Object.assign(new Error(credentials.kOne), { code: "ENOSPC" });
    }
    return (realWrite as any)(path, data, ...rest);
  });
  failsSafely(() => writeSecrets(file, {}));
  spy.mock.restore();
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.deepEqual(readSecrets(file), credentials);
  assert.ok(!fs.readdirSync(join(file, "..")).some((name) => name.endsWith(".tmp")));
});

test("secret store: Windows uses real CurrentUser DPAPI and sends data only over stdin", { skip: process.platform !== "win32" }, (t) => {
  const { file } = fixture(t);
  const realSpawn = childProcess.spawnSync;
  const calls: any[][] = [];
  const spy = t.mock.method(childProcess, "spawnSync", (...args: any[]) => {
    calls.push(args);
    return (realSpawn as any)(...args);
  });
  writeSecrets(file, credentials);
  assert.deepEqual(readSecrets(file), credentials);
  spy.mock.restore();
  assert.equal(calls.length, 2);
  const root = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows";
  for (const [executable, args, options] of calls) {
    assert.equal(executable, join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
    assert.deepEqual(args.slice(0, 4), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    const script = Buffer.from(args[4], "base64").toString("utf16le");
    assert.ok(script.includes("[Security.Cryptography.DataProtectionScope]::CurrentUser"));
    assert.ok(script.includes("[Console]::In.ReadToEnd()"));
    assert.ok(!script.includes("Add-Type"), "no cmdlet autoload: Add-Type prepares PowerShell modules on every call");
    assert.ok(!script.includes("LocalMachine"));
    assert.equal(options.shell, false);
    assert.deepEqual(options.stdio, ["pipe", "pipe", "pipe"]);
    for (const secret of Object.values(credentials)) {
      assert.ok(!JSON.stringify([executable, args, options.env, script]).includes(secret));
      assert.ok(!JSON.stringify(args).includes(Buffer.from(secret).toString("base64")));
    }
  }
  assert.equal(calls[0][2].input, Buffer.from(JSON.stringify(credentials), "utf8").toString("base64"));
  // Independently decrypt the real on-disk blob using .NET, not readSecrets().
  // This static command has no secret/path interpolation and emits only to a pipe.
  const verify = `
$ErrorActionPreference = 'Stop'
try {
  [void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')
  $blob = [Convert]::FromBase64String([Console]::In.ReadToEnd())
  $bytes = [Security.Cryptography.ProtectedData]::Unprotect($blob, [Text.Encoding]::UTF8.GetBytes('crane-secrets:v1:dpapi-current-user'), [Security.Cryptography.DataProtectionScope]::CurrentUser)
  [Console]::Out.Write([Convert]::ToBase64String($bytes))
} catch { exit 1 }
`;
  const result = realSpawn(calls[0][0], ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(verify, "utf16le").toString("base64")], {
    input: JSON.parse(fs.readFileSync(file, "utf8")).ciphertext, encoding: "utf8", shell: false,
    env: { SystemRoot: root, WINDIR: root }, windowsHide: true, timeout: 15_000, stdio: ["pipe", "pipe", "pipe"],
  });
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(Buffer.from(result.stdout.trim(), "base64").toString("utf8")), credentials);
});

test("secret store: Windows DPAPI failures never fall back or disclose subprocess output", { skip: process.platform !== "win32" }, async (t) => {
  for (const legacy of [true, false]) {
    await t.test(legacy ? "encryption fails during migration" : "decryption fails on an existing store", (t) => {
      const { file, master } = fixture(t);
      if (legacy) putRaw(file, JSON.stringify(credentials)); else writeSecrets(file, credentials);
      const before = fs.readFileSync(file, "utf8");
      const spy = t.mock.method(childProcess, "spawnSync", () => ({
        status: null, error: Object.assign(new Error(credentials.kOne), { code: "ETIMEDOUT" }),
        stdout: credentials.kOne, stderr: credentials.kOne,
      }));
      if (!legacy) failsSafely(() => readSecrets(file));
      failsSafely(() => writeSecrets(file, {}));
      spy.mock.restore();
      assert.equal(fs.readFileSync(file, "utf8"), before);
      assert.equal(fs.existsSync(master), false);
      assert.deepEqual(readSecrets(file), credentials);
    });
  }
});

test("secret store: POSIX uses independent 0600 AES-256-GCM master keys, not a keychain", { skip: process.platform === "win32" }, (t) => {
  const { file, master } = fixture(t);
  const other = fixture(t);
  writeSecrets(file, credentials);
  writeSecrets(other.file, credentials);
  const key = fs.readFileSync(master);
  assert.equal(key.length, 32);
  assert.notDeepEqual(key, fs.readFileSync(other.master));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(master).mode & 0o777, 0o600);
  const envelope = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(envelope.algorithm, "aes-256-gcm");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.iv, "base64"));
  decipher.setAAD(Buffer.from("crane-secrets:v1:aes-256-gcm"));
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
  const plaintext = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, "base64")), decipher.final()]);
  assert.deepEqual(JSON.parse(plaintext.toString("utf8")), credentials, "same-user access to the master key can decrypt the file");
});

test("secret store: missing, wrong and truncated AES keys cannot be silently regenerated", { skip: process.platform === "win32" }, (t) => {
  const { file, master } = fixture(t);
  writeSecrets(file, credentials);
  const before = fs.readFileSync(file, "utf8");
  const originalKey = fs.readFileSync(master);
  fs.unlinkSync(master);
  failsSafely(() => readSecrets(file));
  failsSafely(() => writeSecrets(file, {}));
  assert.equal(fs.existsSync(master), false);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  for (const badKey of [randomBytes(32), randomBytes(8)]) {
    fs.writeFileSync(master, badKey, { mode: 0o600 });
    failsSafely(() => readSecrets(file));
    failsSafely(() => writeSecrets(file, {}));
    assert.deepEqual(fs.readFileSync(master), badKey);
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }
  fs.writeFileSync(master, originalKey);
  assert.deepEqual(readSecrets(file), credentials);
});
