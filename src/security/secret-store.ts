import fs from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import childProcess from "node:child_process";

/**
 * Windows: CurrentUser DPAPI, with no plaintext fallback or credential-manager changes.
 * Other OSes: AES-256-GCM with a separate 0600 master.key, NOT an OS keychain.
 * Neither backend isolates secrets from processes running as the same user. Back up
 * the master.key alongside AES data; DPAPI data needs the original Windows identity.
 * Legacy maps are read only; an actual write replaces them with an encrypted envelope.
 */
type Secrets = Record<string, string>;
const FORMAT = "crane-secrets";
const AES_AAD = Buffer.from("crane-secrets:v1:aes-256-gcm", "utf8");
/**
 * Windows only: decrypting runs a PowerShell subprocess synchronously. Successes are cached by the exact
 * envelope bytes; so are DPAPI refusals (RL1 S-5: a store from another machine/OS account would otherwise spawn
 * one PowerShell per read on every /api/pool, /v1 and role load). A refusal is retried after DPAPI_RETRY_MS
 * and forgotten as soon as the bytes change (saved again, reset/moved away, or replaced); a spawn error or
 * timeout is transient and never cached.
 */
const dpapiCache = new Map<string, { raw: string; secrets?: Secrets; failed?: { message: string; at: number } }>();
const DPAPI_RETRY_MS = 60_000;
function rememberDpapi(file: string, entry: { raw: string; secrets?: Secrets; failed?: { message: string; at: number } }) {
  if (entry.raw.length > 1_048_576) return;
  if (dpapiCache.size >= 64 && !dpapiCache.has(file)) dpapiCache.delete(dpapiCache.keys().next().value!);
  dpapiCache.set(file, entry);
}

export class SecretStoreError extends Error {
  constructor(message: string) { super(`Secret store: ${message}`); this.name = "SecretStoreError"; }
}
class DpapiRefused extends SecretStoreError {}

function isMap(value: unknown): value is Secrets {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.values(value).every((v) => typeof v === "string");
}

function parse(text: string): unknown {
  // JSON.parse errors can quote plaintext. Never attach them as a cause or log them.
  try { return JSON.parse(text); }
  catch { throw new SecretStoreError("invalid JSON; credentials were not changed"); }
}

function base64(value: unknown, length?: number): Buffer {
  if (typeof value !== "string" || !value.length) throw new SecretStoreError("invalid encrypted envelope");
  const data = Buffer.from(value, "base64");
  if (data.toString("base64") !== value || (length !== undefined && data.length !== length))
    throw new SecretStoreError("invalid encrypted envelope");
  return data;
}

function dpapi(data: Buffer, operation: "Protect" | "Unprotect"): Buffer {
  const root = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows";
  if (!isAbsolute(root)) throw new SecretStoreError("Windows system directory is not absolute");
  // Only this static script is in argv. All data travels through piped stdin/stdout,
  // base64-encoded to avoid PowerShell/console encoding and interpolation issues. The assembly is loaded by its
  // strong name, not with Add-Type: in this bare environment Add-Type re-runs PowerShell's module preparation on
  // every call (17–28 s measured on a Windows CI runner, blocking Core), the direct load takes about 0.2 s.
  const script = `
$ErrorActionPreference = 'Stop'
try {
  [void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')
  $data = [Convert]::FromBase64String([Console]::In.ReadToEnd())
  $entropy = [Text.Encoding]::UTF8.GetBytes('crane-secrets:v1:dpapi-current-user')
  $result = [Security.Cryptography.ProtectedData]::${operation}($data, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
  [Console]::Out.Write([Convert]::ToBase64String($result))
} catch { [Console]::Error.Write('DPAPI operation failed'); exit 1 }
`;
  const result = childProcess.spawnSync(join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      input: data.toString("base64"), encoding: "utf8", shell: false, windowsHide: true,
      env: { SystemRoot: root, WINDIR: root }, stdio: ["pipe", "pipe", "pipe"],
      timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
    });
  // Do not expose stdout, stderr, or spawn errors, even on timeout or missing PowerShell.
  if (result.error || result.status !== 0) {
    const message = `DPAPI ${operation === "Protect" ? "encryption" : "decryption"} failed; credentials were not changed`;
    // PowerShell ran and DPAPI refused (wrong machine/OS account): deterministic. A spawn error/timeout is transient.
    throw !result.error && typeof result.status === "number" ? new DpapiRefused(message) : new SecretStoreError(message);
  }
  return base64(result.stdout.trim());
}

function masterKey(file: string, create: boolean): Buffer {
  const path = join(dirname(file), "master.key");
  let key: Buffer;
  try { key = fs.readFileSync(path); }
  catch (e: any) {
    if (e?.code !== "ENOENT") throw e;
    if (!create) throw new SecretStoreError("master key is missing; refusing to replace encrypted credentials");
    const fresh = randomBytes(32);
    // Exclusive creation: never regenerate/overwrite an existing key, including on
    // concurrent first writes. A partial/invalid key fails closed on the next read.
    let fd: number | undefined;
    try {
      fd = fs.openSync(path, "wx", 0o600);
      fs.writeFileSync(fd, fresh);
      fs.fsyncSync(fd);
    } catch (err: any) { if (err?.code !== "EEXIST") throw err; }
    finally { if (fd !== undefined) fs.closeSync(fd); fresh.fill(0); }
    key = fs.readFileSync(path);
  }
  if (key.length !== 32) throw new SecretStoreError("master key is invalid; credentials were not changed");
  if ((fs.statSync(path).mode & 0o077) !== 0)
    throw new SecretStoreError("master key must be private (0600); permissions were not changed");
  return key;
}

export function readSecrets(file: string): Secrets {
  try {
    let raw: string;
    try { raw = fs.readFileSync(file, "utf8"); }
    catch (e: any) {
      dpapiCache.delete(file);
      if (e?.code === "ENOENT") return {};
      throw e;
    }
    // Always read the current bytes so an external replacement or corruption cannot
    // be hidden by a timestamp collision. Only Windows needs to avoid a subprocess.
    const cached = dpapiCache.get(file);
    if (cached?.raw === raw && cached.secrets) return { ...cached.secrets };
    if (cached?.raw === raw && cached.failed && Date.now() - cached.failed.at < DPAPI_RETRY_MS)
      throw new SecretStoreError(cached.failed.message);
    dpapiCache.delete(file);
    const value: any = parse(raw);
    if (isMap(value) && value.format !== FORMAT) return value;
    if (!value || value.format !== FORMAT || value.version !== 1)
      throw new SecretStoreError("invalid or unsupported encrypted envelope");
    const fields = value.algorithm === "aes-256-gcm"
      ? ["format", "version", "algorithm", "ciphertext", "iv", "tag"]
      : ["format", "version", "algorithm", "ciphertext"];
    if (Object.keys(value).length !== fields.length || !fields.every((k) => Object.hasOwn(value, k)))
      throw new SecretStoreError("invalid encrypted envelope");
    const ciphertext = base64(value.ciphertext);
    let plaintext: Buffer;
    if (value.algorithm === "dpapi-current-user" && process.platform === "win32") {
      try { plaintext = dpapi(ciphertext, "Unprotect"); }
      catch (e) {
        if (e instanceof DpapiRefused) rememberDpapi(file, { raw, failed: { message: e.message.replace(/^Secret store: /, ""), at: Date.now() } });
        throw e;
      }
    } else if (value.algorithm === "aes-256-gcm" && process.platform !== "win32") {
      const key = masterKey(file, false);
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, base64(value.iv, 12));
        decipher.setAAD(AES_AAD);
        decipher.setAuthTag(base64(value.tag, 16));
        plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      } finally { key.fill(0); }
    } else throw new SecretStoreError("unsupported encryption algorithm on this platform");
    try {
      const secrets = parse(plaintext.toString("utf8"));
      if (!isMap(secrets)) throw new SecretStoreError("invalid decrypted credential map");
      if (process.platform === "win32") rememberDpapi(file, { raw, secrets: { ...secrets } });
      return secrets;
    } finally { plaintext.fill(0); }
  } catch (e) {
    if (e instanceof SecretStoreError) throw e;
    throw new SecretStoreError("cannot read or decrypt credentials; data was not changed");
  }
}

/**
 * Every encrypted credential store under <CRANE_HOME>/secrets (single list; test/rl1-fix-secrets.test.ts checks that
 * no module joins another "secrets/<name>.json"). The locked-store report and the reset cover exactly these.
 */
export const CREDENTIAL_STORE_FILES = [
  "keys.json", "plugin-accounts.json", "bot-proxies.json", "channels.json", "chatgpt.json", "hermes-bots.json",
  "room-mcp.json", "bot-account-credentials.json", "bot-account-proxies.json", "bot-runtime-credentials.json",
] as const;

/** Shown wherever a credential store exists but cannot be read here (another machine or OS account, DPAPI failure). */
export const LOCKED_CREDENTIALS = "凭证无法在本机解密（可能来自另一台机器或另一个系统账号），需要重新登录或重新填写";

/** A pool slot whose dedicated proxy is configured but unreadable here (locked or reset store) fails closed with this. */
export const PROXY_UNAVAILABLE = "专属代理地址无法在本机读取（凭证库已锁定或已重置），需要重新填写代理；在此之前该账号不会被使用";

/**
 * For read-only callers that must keep Crane running: an unreadable store is reported as
 * locked instead of thrown. Writers still go through writeSecrets, which refuses to replace it.
 */
export function tryReadSecrets(file: string): { secrets: Secrets; locked: boolean } {
  try { return { secrets: readSecrets(file), locked: false }; }
  catch (e) {
    if (e instanceof SecretStoreError) return { secrets: {}, locked: true };
    throw e;
  }
}

function writeAtomic(file: string, envelope: object) {
  const tmp = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  let fd: number | undefined;
  let created = false;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    created = true;
    fs.writeFileSync(fd, JSON.stringify(envelope, null, 2) + "\n");
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(tmp, file);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    // Only encrypted bytes can reach the temporary file. Cleanup must not hide the
    // original write error or remove the destination if replacement failed.
    if (created) { try { fs.unlinkSync(tmp); } catch {} }
  }
}

export function writeSecrets(file: string, secrets: Secrets): void {
  try {
    if (!isMap(secrets)) throw new SecretStoreError("credentials must be a string map");
    // Even direct/stale callers cannot silently overwrite a corrupt or undecryptable
    // store. Reads never migrate; this is the only encrypted replacement point.
    readSecrets(file);
    fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const plaintext = Buffer.from(JSON.stringify(secrets), "utf8");
    let envelope: object;
    try {
      if (process.platform === "win32") {
        envelope = { format: FORMAT, version: 1, algorithm: "dpapi-current-user", ciphertext: dpapi(plaintext, "Protect").toString("base64") };
      } else {
        const key = masterKey(file, true);
        try {
          const iv = randomBytes(12);
          const cipher = createCipheriv("aes-256-gcm", key, iv);
          cipher.setAAD(AES_AAD);
          const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
          envelope = { format: FORMAT, version: 1, algorithm: "aes-256-gcm", iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") };
        } finally { key.fill(0); }
      }
    } finally { plaintext.fill(0); }
    writeAtomic(file, envelope);
    dpapiCache.delete(file);
  } catch (e) {
    if (e instanceof SecretStoreError) throw e;
    throw new SecretStoreError("cannot encrypt or write credentials; existing data was not replaced");
  }
}
