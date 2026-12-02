/**
 * 程序员角色的「做出来的东西有没有 bug」门禁（纯函数）。参照 Aider（编辑后 lint / test，失败交回模型最多 3 轮）、
 * Claude Code / OpenHands 的 Stop 门禁（测试不过不许收工）、agent-guard（防只改测试就变绿）。
 */
export interface CheckRun { slot: "lint" | "types" | "tests"; command: string; exitCode: number }

/** 收工门禁。lint / 类型 / 测试三槽分别记录，缺哪槽、哪槽非零退出都列出来；命令里吞掉退出码（|| true、; true、| tee 等）的不算数。 */
export function stopGate(runs: CheckRun[]): string[] {
  const problems: string[] = [];
  for (const slot of ["lint", "types", "tests"] as const) {
    const last = [...runs].reverse().find((r) => r.slot === slot);
    if (!last) { problems.push(`${slot} 没有运行`); continue; }
    if (/\|\|\s*(true|:|exit 0)\b|;\s*true\s*$|\|\s*tee\b|2>\s*\/dev\/null\s*\|\|/.test(last.command)) problems.push(`${slot} 的命令吞掉了退出码：${last.command}`);
    else if (last.exitCode !== 0) problems.push(`${slot} 未通过（退出码 ${last.exitCode}）`);
  }
  return problems;
}

/** 测试从红变绿，但改动的文件全是测试 / 快照，源码一行没动——判为可疑，要求说明或补源码修复。 */
export function testOnlyChange(changedFiles: string[]): boolean {
  const isTest = (f: string) => /(^|\/)(tests?|__tests__|spec|__snapshots__)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(py|go)$|(^|\/)test_[^/]+\.py$|\.snap$/.test(f);
  return changedFiles.length > 0 && changedFiles.every(isTest);
}

/**
 * 同一检查连续失败时把报错交回模型重试，最多 3 轮；第 3 轮仍失败，或这一轮的报错和
 * 上一轮一字不差（原地打转），就停下来交给用户，不再烧 token。
 */
export function shouldRetryFix(errors: string[], maxRounds = 3): { retry: boolean; reason: string } {
  const n = errors.length;
  if (!n || !errors[n - 1].trim()) return { retry: false, reason: "已通过" };
  if (n >= maxRounds) return { retry: false, reason: `已修 ${n} 轮仍失败，交给用户` };
  if (n >= 2 && errors[n - 1].trim() === errors[n - 2].trim()) return { retry: false, reason: "报错与上一轮相同，原地打转，交给用户" };
  return { retry: true, reason: `第 ${n} 轮失败，继续修` };
}

/** 从一条 shell 命令判断它是哪一槽检查（lint / 类型 / 测试），不是检查命令返回 null。 */
export function classifyCheck(command: string): CheckRun["slot"] | null {
  const c = String(command ?? "");
  if (/\b(tsc|pyright|mypy|vue-tsc|go vet)\b|npm run (typecheck|types)\b/.test(c)) return "types";
  if (/\b(eslint|ruff|flake8|pylint|golangci-lint|biome|stylelint)\b|npm run lint\b|cargo clippy/.test(c)) return "lint";
  if (/\b(pytest|jest|vitest|mocha|go test|cargo test)\b|node (--[\w-]+ )*--test\b|npm (run )?test\b|pnpm test\b|yarn test\b/.test(c)) return "tests";
  return null;
}
/** bash 工具输出的第一行是「exit N」。 */
export function exitOf(bashOutput: string): number {
  const m = /^exit (-?\d+|null)/.exec(String(bashOutput ?? ""));
  return m && m[1] !== "null" ? Number(m[1]) : 1;
}

/**
 * split a shell command at top-level ; && || (quotes and parentheses respected). Returns null when splitting is
 * not safe to rewrite: newlines, heredocs, a lone & (background), unbalanced quotes or brackets.
 */
export function splitTopLevel(command: string): { segments: string[]; ops: string[] } | null {
  const c = String(command ?? "");
  if (/\n|<<|`/.test(c)) return null;
  const segments: string[] = [], ops: string[] = [];
  let cur = "", q: string | null = null, depth = 0;
  for (let i = 0; i < c.length; i++) {
    const ch = c[i], two = c.slice(i, i + 2);
    if (q) { cur += ch; if (ch === q && c[i - 1] !== "\\") q = null; continue; }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
    if (ch === "(" || ch === "{") depth++;
    if (ch === ")" || ch === "}") depth--;
    if (depth === 0 && (two === "&&" || two === "||")) { segments.push(cur.trim()); ops.push(two); cur = ""; i++; continue; }
    if (depth === 0 && ch === ";") { segments.push(cur.trim()); ops.push(";"); cur = ""; continue; }
    if (depth === 0 && ch === "&" && c[i + 1] !== ">" && c[i - 1] !== ">" ) return null;
    cur += ch;
  }
  if (q || depth !== 0) return null;
  if (cur.trim()) segments.push(cur.trim()); else if (ops.length) ops.pop();
  return segments.every(Boolean) ? { segments, ops } : null;
}

/** a compound command with two or more checks is rewritten so each part reports its own exit code; same semantics. */
export function instrumentChecks(command: string): { script: string; segments: string[] } | null {
  const sp = splitTopLevel(command);
  if (!sp || sp.segments.length < 2 || sp.segments.filter((x) => classifyCheck(x) || /\bnpm run (review|check|ci)\b/.test(x)).length < 2) return null;
  const parts = sp.segments.map((seg, i) => `{ { ${seg} ; } ; __crane_c=$? ; printf '\\n@@crane-exit ${i} %s\\n' "$__crane_c" ; ( exit $__crane_c ) ; }`);
  let script = parts[0];
  for (let i = 1; i < parts.length; i++) script += ` ${sp.ops[i - 1]} ${parts[i]}`;
  return { script, segments: sp.segments };
}

/** strip the per-part markers and add one line with every part's exit code (未运行 when a && / || skipped it). */
export function annotateSegments(output: string, segments: string[]): string {
  const exits = new Map<number, number>();
  const clean = String(output ?? "").replace(/\n?@@crane-exit (\d+) (-?\d+)\n?/g, (_m, i, c) => { exits.set(Number(i), Number(c)); return "\n"; });
  return `${clean.replace(/\n+$/, "")}\n[分项退出码] ${segments.map((seg, i) => `${seg} → ${exits.has(i) ? exits.get(i) : "未运行"}`).join(" · ")}`;
}

/** read the per-part exit codes back from a bash result. */
export function segmentExits(output: string): { command: string; exitCode: number | null }[] {
  const m = /^\[分项退出码\] (.+)$/m.exec(String(output ?? ""));
  if (!m) return [];
  return m[1].split(" · ").map((x) => { const k = x.lastIndexOf(" → "); const v = x.slice(k + 3); return { command: x.slice(0, k), exitCode: v === "未运行" ? null : Number(v) }; });
}
