/**
 * Way out of a locked credential store (RL1): a home copied from another machine or OS account keeps
 * encrypted stores this machine cannot decrypt, and writeSecrets refuses to replace them, so signing
 * in again fails. Only on an explicit user confirmation, the locked stores are moved, byte for byte,
 * to secrets/locked-backup-<timestamp>/ (never deleted, never decrypted); new credentials can then be written.
 * Stores that still decrypt here are left in place. Default write protection is unchanged.
 */
import fs from "node:fs";
import { join } from "node:path";
import { CREDENTIAL_STORE_FILES, tryReadSecrets } from "./secret-store.ts";
import type { AuditLog } from "./audit.ts";
import { RESET_CONFIRMATION } from "./reset-confirmation.ts";

export { RESET_CONFIRMATION };

/** Stores that exist here but cannot be read or decrypted (all of them: pool, plugins, ChatGPT, channels, Bot accounts…). */
export function lockedCredentialStores(home: string): string[] {
  return CREDENTIAL_STORE_FILES.filter((name) => {
    const file = join(home, "secrets", name);
    return fs.existsSync(file) && tryReadSecrets(file).locked;
  });
}

const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

/**
 * Moves every locked store to a fresh backup directory. Throws 400 without the confirmation
 * and 409 when nothing is locked (nothing is moved in either case).
 */
export function resetLockedCredentials(home: string, confirm: unknown, now = new Date()): { backupDir: string; moved: string[] } {
  if (confirm !== RESET_CONFIRMATION)
    throw Object.assign(new Error("重置本机凭证库需要用户明确确认"), { status: 400 });
  const moved = lockedCredentialStores(home);
  if (!moved.length) throw Object.assign(new Error("没有无法解密的凭证库，无需重置"), { status: 409 });
  const secretsDir = join(home, "secrets");
  let name = `locked-backup-${stamp(now)}`;
  for (let i = 2; fs.existsSync(join(secretsDir, name)); i++) name = `locked-backup-${stamp(now)}-${i}`;
  const backup = join(secretsDir, name);
  fs.mkdirSync(backup, { mode: 0o700 });
  // Same directory tree, so rename keeps the exact bytes; never a copy-then-delete.
  for (const file of moved) fs.renameSync(join(secretsDir, file), join(backup, file));
  return { backupDir: `secrets/${name}`, moved };
}

/** The running-Crane side of the reset (POST /api/pool/reset-locked-credentials): no turn may be mid-flight. */
export function resetCraneLockedCredentials(crane: {
  home: string; audit: AuditLog; agents: Map<string, unknown>; roleBusy(id: string): boolean; refreshPools(): void;
}, confirm: unknown, by: string): { backupDir: string; moved: string[] } {
  if ([...crane.agents.keys()].some((id) => crane.roleBusy(id)))
    throw Object.assign(new Error("角色正在工作，请停止或等待完成后再重置凭证库。"), { status: 409 });
  const result = resetLockedCredentials(crane.home, confirm);
  crane.audit.append("credentials_reset", { ...result, by });
  crane.refreshPools(); // locked key slots disappear; the keys stay listed as "missing" until re-entered
  return result;
}
