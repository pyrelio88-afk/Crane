import { chmodSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Secret-file audit (密钥保管状态): which files under ~/.crane hold credentials, whether they exist, and whether
 * only the owner can read them. `harden` only ever tightens a mode to the recommended one; it never loosens,
 * moves or rewrites a file. On Windows POSIX modes say nothing, so the report says "not checked" instead of guessing.
 */
export interface SecretFileStatus { id: string; path: string; exists: boolean; mode: string; want: string; ok: boolean; dir: boolean }
export interface SecurityStatus { supported: boolean; ok: boolean; files: SecretFileStatus[] }

const FILES: { id: string; rel: string; want: number; dir?: boolean }[] = [
  { id: "secrets-dir", rel: "secrets", want: 0o700, dir: true },
  { id: "keys", rel: "secrets/keys.json", want: 0o600 },
  { id: "chatgpt", rel: "secrets/chatgpt.json", want: 0o600 },
  { id: "devices", rel: "devices.json", want: 0o600 },
  { id: "providers", rel: "providers.json", want: 0o600 },
  { id: "token", rel: "token", want: 0o600 },
  { id: "tls-key", rel: "tls/key.pem", want: 0o600 },
];

const octal = (n: number) => "0" + (n & 0o777).toString(8).padStart(3, "0");

export function securityStatus(home: string, platform: string = process.platform): SecurityStatus {
  const supported = platform !== "win32";
  const files = FILES.map(({ id, rel, want, dir }) => {
    const path = join(home, rel);
    if (!existsSync(path)) return { id, path: rel, exists: false, mode: "", want: octal(want), ok: true, dir: !!dir };
    const mode = statSync(path).mode & 0o777;
    // ok = nobody but the owner gets anything (group/other bits clear); the owner's own bits are not judged
    return { id, path: rel, exists: true, mode: octal(mode), want: octal(want), ok: !supported || (mode & 0o077) === 0, dir: !!dir };
  });
  return { supported, ok: files.every((f) => f.ok), files };
}

/** Tighten every present secret file whose group/other bits are set. Returns the ids it changed. */
export function hardenSecrets(home: string, platform: string = process.platform): string[] {
  if (platform === "win32") return [];
  const changed: string[] = [];
  for (const { id, rel, want } of FILES) {
    const path = join(home, rel);
    if (!existsSync(path)) continue;
    const mode = statSync(path).mode & 0o777;
    if ((mode & 0o077) === 0) continue;
    chmodSync(path, want); // owner only: group and other lose everything
    changed.push(id);
  }
  return changed;
}
