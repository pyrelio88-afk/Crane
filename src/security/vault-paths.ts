// Workspace Vault 的路径边界：哪些文件和文件夹永远不交给 Bot（密钥、登录凭据、Crane 自己的数据目录）。
import { realpathSync } from "node:fs";
import { isAbsolute, relative } from "node:path";

const SENSITIVE_NAME_RE = /^(\.env(\..+)?|id_rsa.*|id_ed25519.*|.*\.pem|.*\.key|.*\.p12|.*\.pfx|\.?credentials\.json|\.claude\.json|\.npmrc|\.netrc|_netrc|\.pypirc|\.git-credentials)$/i;
/** Folders that hold sign-ins: SSH/GPG/cloud keys, and the CLI logins Crane reads but never hands to a model (Claude Code, Codex, Gemini, CC Switch, gh, Docker). */
const BLOCKED_SEGMENTS = new Set([".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".crane", ".git", ".claude", ".codex", ".gemini", ".cc-switch"]);
const BLOCKED_PAIRS = [[".config", "gh"], [".config", "gcloud"]];

export function isSensitiveVaultRelPath(rel: string): boolean {
  const segs = rel.split(/[\\/]/).filter(Boolean);
  const lower = segs.map((s) => s.toLowerCase());
  if (lower.some((seg) => BLOCKED_SEGMENTS.has(seg))) return true;
  if (lower.some((seg, i) => BLOCKED_PAIRS.some(([a, b]) => seg === a && lower[i + 1] === b))) return true;
  const base = segs.at(-1) ?? "";
  return SENSITIVE_NAME_RE.test(base);
}

/** `real` is `dir` itself or inside it (both compared as real paths; a `dir` that does not exist yet is compared as given). */
export function insideDir(dir: string, real: string): boolean {
  let base = dir;
  try { base = realpathSync(dir); } catch { /* not created yet */ }
  const rel = relative(base, real);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}
