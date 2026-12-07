/**
 * Gateway token helpers (RL1 复审 N-7). The token itself lives only in the encrypted keys.json; gateway.json keeps
 * its sha256 fingerprint so that, while keys.json cannot be decrypted here, the gateway can still tell its own
 * client (who should learn the store is locked) from anyone else (who gets the plain 401).
 */
import type { IncomingMessage } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";

/** The gateway token a request presents (Bearer or x-api-key), if any. */
export function presentedToken(req: IncomingMessage): string {
  const auth = req.headers.authorization;
  const bearer = typeof auth === "string" ? auth.replace(/^Bearer\s+/i, "").trim() : "";
  const xApiKey = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"].trim() : "";
  return bearer || xApiKey;
}

/** sha256 hex of a token: safe to store next to it (the token is 24 random bytes). */
export function tokenFingerprint(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Does the request present the token with this fingerprint? Without a stored fingerprint (older home): any `crg_` token. */
export function presentsToken(req: IncomingMessage, fp: string | undefined): boolean {
  const candidate = presentedToken(req);
  if (!candidate) return false;
  if (!fp) return candidate.startsWith("crg_");
  return timingSafeEqual(Buffer.from(tokenFingerprint(candidate), "hex"), Buffer.from(fp, "hex"));
}

/**
 * Keep the fingerprint of the current token in the gateway config (written once, when it changes).
 * It is only a hint for the locked-store 401 (N-7): an unwritable gateway.json (read-only home) never turns a
 * valid token into a 500 — the value stays in memory and the next successful config save persists it (RL1 R-5).
 */
export function rememberTokenFingerprint(config: { tokenFp?: string }, token: string, save: () => void): void {
  const fp = tokenFingerprint(token);
  if (config.tokenFp === fp) return;
  config.tokenFp = fp;
  try {
    save();
  } catch {
    // Not persisted this time; authentication goes on.
  }
}
