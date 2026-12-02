/**
 * QA1 NT-SEC-08: the worktrees API takes an optional `cwd`. It must stay inside a workspace Crane already knows
 * (a role's workspace, a bound worktree or its repo, a registered project's repos); any other absolute path is refused,
 * so a paired device cannot run status/diff/stage/discard/commit/push on an arbitrary git repo on this machine.
 */
import { existsSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";

const real = (p: string) => { const r = resolve(p); try { return existsSync(r) ? realpathSync(r) : r; } catch { return r; } };

export function scopedWorktreeCwd(raw: unknown, fallback: string, roots: Iterable<string | undefined>): string {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  const target = real(raw.trim());
  for (const root of roots) {
    if (!root) continue;
    const r = real(root);
    if (target === r || target.startsWith(r.endsWith(sep) ? r : r + sep)) return target;
  }
  throw Object.assign(new Error("cwd 不在已登记的工作区内（只接受角色工作区、已绑定的 worktree 或已登记项目的仓库）"), { status: 403 });
}
