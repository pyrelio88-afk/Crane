/**
 * 云栖台 iteration (2026-12-03) — the product's own 「审查器」, minimal version.
 *
 * After a Code turn ends, an independent, read-only step checks what the agent SAID it did (its final reply) against what
 * the turn's own record shows it actually did (tool calls and their results: files written, test commands and their
 * outcome). It never runs anything, never writes, and never asks the agent that did the work. The verdict is shown on the
 * reply as 已核验 / 未核验 / 存疑.
 *
 * This first version is rule-based: it reads the claims with the patterns below and the evidence from the event log, so
 * it costs nothing and cannot be talked round by the reply it checks. REVIEWER_BRIEF is the separate instruction set
 * the review works to (and the prompt a later model-backed pass would get — see NOTES.md); it is deliberately not the
 * working agent's prompt.
 */
import { segmentExits, TEST_FILE } from "./roles/coder.ts";
import type { StoredEvent } from "./session.ts";

type ReviewVerdict = "verified" | "unverified" | "doubtful";
type ReviewClaim =
  | { kind: "file"; path: string; status: "backed" | "missing" }
  | { kind: "tests"; status: "backed" | "missing" | "failed" }
  | { kind: "done"; status: "backed" | "missing" | "failed" };
interface TurnReview {
  turn: number;
  verdict: ReviewVerdict;
  label: "已核验" | "未核验" | "存疑";
  claims: ReviewClaim[];
  evidence: { filesChanged: string[]; testRuns: Array<{ command: string; ok: boolean }>; toolCalls: number; toolFailures: number; status?: string };
  notes: string[];
}

export const REVIEWER_BRIEF = [
  "你是独立审查器，不是完成任务的那个 Agent。只读：不运行命令、不改文件、不追问执行者。",
  "逐条找出回复里的完成声明（改了哪些文件、测试是否通过、任务是否完成），只用本轮的工具调用与结果作证据核对。",
  "每条声明都有证据支持 → 已核验；有声明但证据缺失或与证据矛盾 → 存疑；没有可核对的声明或证据 → 未核验。",
].join("\n");

const WRITE_TOOLS = /^(write_file|edit_file|edit|multi_edit|multiedit|str_replace|str_replace_editor|apply_patch|create_file|write|patch|notebook_edit|delete_file|move_file)$/i;
const EXEC_TOOLS = /^(bash|shell|exec|run|run_command|terminal|execute_command|command)$/i;
/** Anchored: the segment must START with the test runner (after env assignments / wrappers), so `echo 'npm test'` is not a run. */
const TEST_COMMAND = /^(npm (run )?test(:[\w-]+)?|npx (vitest|jest|mocha|playwright test)|vitest|jest|pytest|python3? -m pytest|go test|cargo test|node (--?[\w-]+(=\S+)? )*--test|mvn test|gradle test|\.\/gradlew test|dotnet test|phpunit|rspec|make test|pnpm (run )?test|yarn (run )?test|bun test)(\s|$)/i;
/** LV-C01: a test file run directly (`node calc.test.js`, `bun a.test.ts`, `npx tsx a.spec.ts`) — the same rule as the finish gate. */
const DIRECT_TEST_COMMAND = new RegExp(String.raw`^(?:node|bun|deno run|npx (?:tsx|ts-node)|tsx|ts-node)(?: --?[\w-]+(?:=\S+)?)* ${TEST_FILE}`, "i");
const TEST_FAILED = /(\b[1-9]\d* (failed|failing|failures?)\b|^# fail [1-9]|Tests?:\s+[1-9]\d* failed|AssertionError|npm ERR!|^npm error\b|exit code [1-9])/im;
/** Runner banners in capitals (vitest/jest 「FAIL src/x.test.ts」) — case-sensitive, so 「# fail 0」 is not one. */
const TEST_FAIL_BANNER = /(^|\s)FAIL\s/m;
/** The bash tool's own stop markers: a killed, cancelled or unspawnable run never passed, whatever else it printed. */
const RUN_STOPPED = /^\[(killed after|cancelled|process cleanup deadline|spawn error|process error|tree termination failed)/m;
/** Shell commands that change the files they name (evidence for a file claim when the command exited 0). */
const SHELL_WRITES = /^(sed\s+(-\w+\s+)*-i|perl\s+(-\w+\s+)*-\w*i|git\s+(mv|rm)|mv|cp|rm|touch|tee|truncate|(npx\s+)?prettier\s.*--write|(npx\s+)?eslint\s.*--fix|black|gofmt\s+-w|rustfmt|ruff\s+format)\b/i;
const FILE_TOKEN = /(?:^|[\s`'"“「(（:：])((?:\.{0,2}\/)?(?:[\w@.-]+\/)*[\w@-][\w@.-]*\.[A-Za-z][\w]{0,7})(?=$|[\s`'"”」)）,，。;；:：!！?？])/g;
const FILE_CLAIM = /(已|我已|已经|成功)?(修改|更新|创建|新建|写入|新增|添加|删除|重写|修复|保存|改动|改了|编辑|改为|改成|替换|调整|重命名|移除)|\b(updated|created|wrote|written|modified|edited|added|deleted|changed|fixed|saved|renamed|removed|replaced)\b/i;
const TESTS_CLAIM = /(测试|单测|用例|门禁)(已|都|均|全部|全都)?(通过|绿|跑通|pass)|\b(all )?tests? (now )?(pass|passed|passing|are green|green)\b/i;
const DONE_CLAIM = /(已完成|完成了|任务完成|已经完成|搞定|已修复|修复完成|验证完成)|\b(done|completed|finished|fixed)\b/i;
/**
 * A plan, a condition or a negation IN FRONT OF the claim's verb (same clause) makes it not a claim. Bare 「会」「将」「未」 are
 * not used: 「会话」「已将…改为」「未发现回归」 are ordinary completed-tense phrasing, and a filler clause after the claim
 * (「…，可以合并」) never hides it — clauses are judged one by one.
 */
const HEDGE_BEFORE = new RegExp([
  "将要|将会|即将|(?<![已曾并])将(?=\\s*\\S{0,24}?(修改|更新|创建|新建|写入|新增|添加|删除|重写|修复|保存|编辑|改为|改成|运行|执行|提交|测试))",
  "我会|我们会|会去|会再|还会|就会|也会|才会|然后会|随后会|稍后会|之后会|会(?=运行|执行|修改|更新|处理|尝试|继续|提交|检查|补充|添加|创建|重新|跑)",
  "打算|计划|准备|想要|可以|可能|也许|或许|应该|应当|需要|还需|建议|如果|假如|若是|是否|能否|下一步|稍后|以后再",
  "尚未|还未|并未|未能|未曾|未(?=修改|更新|创建|写入|运行|执行|通过|完成|测试|改|跑|做)|没有|没(?=改|跑|运行|执行|通过|做|修改|更新|写)|还没|无法|不能|不会|无需|不需要|并非|不是|并不",
  "\\b(will|would|should|could|might|can|plan(ning)? to|needs? to|going to|want to|let me|i'll|we'll|if|whether|not|never|didn't|haven't|hasn't|don't|doesn't|won't|cannot|can't|yet to|todo)\\b",
].join("|"), "i");
/** A file named as the source or reference of a change (「参照 README.md 更新了 src/a.ts」) is not claimed as changed. */
const REFERENCE_BEFORE = /(参照|参考|根据|依据|按照|依照|对照|基于|仿照|借鉴|遵循|详见|参见|见|阅读了?|读取了?|查看了?|according to|based on|per|see|following|from)\s*[`'"“「(（]?$/i;

const norm = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
const pathMatches = (claimed: string, changed: string[]) => {
  const c = norm(claimed);
  return changed.some((path) => { const p = norm(path); return p === c || p.endsWith(`/${c}`) || c.endsWith(`/${p}`); });
};

function argPaths(args: Record<string, unknown> | undefined): string[] {
  if (!args) return [];
  const out: string[] = [];
  for (const key of ["path", "file_path", "filePath", "file", "target", "to", "from"]) if (typeof args[key] === "string") out.push(args[key] as string);
  for (const key of ["paths", "files"]) if (Array.isArray(args[key])) out.push(...(args[key] as unknown[]).filter((x): x is string => typeof x === "string"));
  const patch = typeof args.patch === "string" ? args.patch : typeof args.input === "string" ? args.input : "";
  for (const m of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\+\+\+ b\/(.+)$/gm)) out.push((m[1] ?? m[2]).trim());
  return out;
}

/**
 * LV-C03: the claim named only to deny it — 「所以"测试全部通过"不成立」「测试通过这句话不属实」. A negation right AFTER the claim
 * (same clause) takes it back; so does quoting it: a claim inside quotation marks is cited, not made.
 */
const NEGATE_AFTER = /^[\s"'“”‘’「」『』《》)）]*(这句话|这一说法|的说法|的结论)?\s*(不成立|不属实|不准确|不正确|不对|不是真的|是错的|是假的|有误|站不住|并不(成立|属实|准确|正确)|是不实的)|^[\s"')]*\s*(is|was|are) (not true|false|wrong|incorrect|untrue)\b/i;
const OPEN_QUOTE = /["'“‘「『]\s*$/;
const CLOSE_QUOTE = /^\s*["'”’」』]/;

/** True when the claim is absent from the clause, or the text in front of its verb plans, conditions or negates it. */
const hedged = (clause: string, re: RegExp) => {
  const m = re.exec(clause);
  if (!m) return true;
  const before = clause.slice(0, m.index), after = clause.slice(m.index + m[0].length);
  if (NEGATE_AFTER.test(after) || (OPEN_QUOTE.test(before) && CLOSE_QUOTE.test(after))) return true;
  // matched against the whole clause (a hedge may look ahead at the verb), counted only when it starts before the verb
  return [...clause.matchAll(new RegExp(HEDGE_BEFORE.source, "gi"))].some((h) => h.index! < m.index);
};

function fileTokens(clause: string): string[] {
  const out: string[] = [];
  for (const m of clause.matchAll(FILE_TOKEN)) {
    const token = m[1];
    // version numbers, domains and plain decimals are not files; neither is a file named as a reference
    if (/^\d+(\.\d+)+$/.test(token) || /^(www\.|https?)/i.test(token) || /\.(com|org|net|io|cn)$/i.test(token)) continue;
    if (REFERENCE_BEFORE.test(clause.slice(0, m.index! + m[0].indexOf(token)))) continue;
    out.push(token);
  }
  return out;
}

/** The claims in the reply, judged clause by clause (a clause = a sentence piece between commas). */
function claimsOf(text: string): { files: string[]; tests: boolean; done: boolean } {
  const files = new Set<string>();
  let tests = false, done = false;
  for (const raw of text.split(/\n|(?<=[。！!；;？?])/)) {
    const sentence = raw.trim();
    if (!sentence || /[?？]$/.test(sentence)) continue; // a question is not a claim
    const bullet = /^[-*•]\s*`?[\w./-]+\.\w+`?/.test(sentence);
    let fileClause = false; // a following clause that only lists more files continues the claim (「修改了 a.ts, b.ts」)
    sentence.split(/[，,]/).forEach((part, i) => {
      const clause = part.trim();
      if (!clause) return;
      if (!hedged(clause, TESTS_CLAIM)) tests = true;
      if (!hedged(clause, DONE_CLAIM)) done = true;
      const unhedged = !HEDGE_BEFORE.test(clause);
      const claimed = FILE_CLAIM.test(clause) ? !hedged(clause, FILE_CLAIM)
        : (bullet && i === 0 && unhedged) || (fileClause && unhedged && /^[\s`'"“「]*[\w@./-]+\.\w+/.test(clause));
      fileClause = claimed;
      if (claimed) for (const token of fileTokens(clause)) files.add(token);
    });
  }
  return { files: [...files], tests, done };
}

/** Top-level simple commands of a shell line (quotes respected, comments dropped), each without env assignments or wrappers. */
function commandSegments(command: string): string[] {
  const out: string[] = [];
  let cur = "", q: string | null = null;
  const push = () => {
    const seg = cur.trim().replace(/^((\w+=("[^"]*"|'[^']*'|\S*)\s+)|(time|env|exec|command|nice|sudo|nohup|timeout\s+\S+)\s+)+/, "");
    if (seg) out.push(seg);
    cur = "";
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (q) { cur += ch; if (ch === q && command[i - 1] !== "\\") q = null; continue; }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
    if (ch === "#" && (i === 0 || /\s/.test(command[i - 1]))) { while (i < command.length && command[i] !== "\n") i++; push(); continue; }
    if (/[;&|\n(){}]/.test(ch)) { push(); continue; }
    cur += ch;
  }
  push();
  return out;
}

const isTestCommand = (command: string) => commandSegments(command).some((seg) => TEST_COMMAND.test(seg) || DIRECT_TEST_COMMAND.test(seg));
/** The overall exit of a bash-style result («exit N» on the first line), or undefined when the tool reports none. */
const exitLine = (output: string) => /^exit (\S+)/.exec(output)?.[1];

/** Did this test run pass? Exit codes first (per part when the tool split the command), then the runner's own output. */
function testRunPassed(output: string, ok: boolean): boolean {
  if (!ok || RUN_STOPPED.test(output) || TEST_FAILED.test(output) || TEST_FAIL_BANNER.test(output)) return false;
  const parts = segmentExits(output).filter((p) => isTestCommand(p.command));
  if (parts.length) return parts.every((p) => p.exitCode === 0);
  const exit = exitLine(output);
  return exit === undefined || exit === "0";
}

/** Files a successful shell command changed by name (sed -i, git mv, mv, cp, tee, a > redirect, a formatter --write…). */
function shellWrites(command: string, output: string): string[] {
  if (exitLine(output) !== "0") return [];
  const out: string[] = [];
  for (const seg of commandSegments(command)) {
    for (const m of seg.matchAll(/(?:^|[^\d&>])>>?\s*([^\s&>|;]+)/g)) if (m[1] !== "/dev/null") out.push(m[1].replace(/^['"]|['"]$/g, ""));
    // quoted file names stay; other quoted text (a sed script, a message) is dropped before reading the names
    if (SHELL_WRITES.test(seg)) out.push(...fileTokens(seg.replace(/'[^']*'|"[^"]*"/g, (q) => (/^.[\w@./-]+\.\w+.$/.test(q) ? ` ${q.slice(1, -1)} ` : " "))));
  }
  return out;
}

/** A finish-gate message that continues the turn before it: flagged since LV-C02, recognised by its text in older logs. */
const isGateContinuation = (e: StoredEvent | undefined) =>
  e?.type === "user" && ((e as { continued?: unknown }).continued === true || /^\[收工门禁/.test(e.text ?? ""));

/**
 * LV-C02: the events of one turn including its finish-gate continuations. Older logs gave each gate message a new turn
 * number; asking for either number returns the whole turn under its original (first) number.
 */
export function turnEvents(events: readonly StoredEvent[], turn: number): { turn: number; events: StoredEvent[] } {
  const opener = new Map<number, StoredEvent>(), finished = new Set<number>();
  for (const e of events) { if (e.type === "user" && !opener.has(e.turn)) opener.set(e.turn, e); if (e.type === "done") finished.add(e.turn); }
  // an old-log continuation follows a turn the gate kept open (no done of its own); a finished turn is never extended
  const continues = (t: number) => t > 1 && isGateContinuation(opener.get(t)) && opener.has(t - 1) && !finished.has(t - 1);
  let root = turn;
  while (continues(root)) root--;
  let last = turn;
  while (continues(last + 1)) last++;
  return { turn: root, events: events.filter((e) => e.turn >= root && e.turn <= last) };
}

/** The completion claims of a turn: every answer the agent gave as final (no tool calls), a gated one included (LV-C02). */
export function claimText(mine: readonly StoredEvent[], fallback = ""): string {
  const finals = mine.filter((e): e is Extract<StoredEvent, { type: "assistant" }> => e.type === "assistant" && Boolean(e.text?.trim()) && !e.toolCalls?.length);
  if (finals.length) return finals.map((e) => e.text).join("\n");
  const reply = [...mine].reverse().find((e) => e.type === "assistant" && e.text?.trim()) as Extract<StoredEvent, { type: "assistant" }> | undefined;
  return reply?.text ?? fallback;
}

/** Review one finished turn (default: the last one with a `done`). Pure: reads the events, nothing else. */
export function reviewTurn(events: readonly StoredEvent[], turn?: number): TurnReview | null {
  const doneEvents = events.filter((e): e is Extract<StoredEvent, { type: "done" }> => e.type === "done");
  const asked = turn ?? doneEvents.at(-1)?.turn;
  if (asked === undefined) return null;
  const { turn: target, events: mine } = turnEvents(events, asked);
  const done = [...mine].reverse().find((e) => e.type === "done") as Extract<StoredEvent, { type: "done" }> | undefined;
  if (!done) return null;
  const text = claimText(mine, done.text ?? "");

  const results = new Map<string, Extract<StoredEvent, { type: "tool_result" }>>();
  for (const e of mine) if (e.type === "tool_result") results.set(e.callId, e);
  const filesChanged: string[] = [];
  const testRuns: Array<{ command: string; ok: boolean }> = [];
  let toolCalls = 0, toolFailures = 0;
  for (const e of mine) {
    if (e.type !== "tool_call") continue;
    toolCalls++;
    const result = results.get(e.call.id);
    const ok = Boolean(result?.ok);
    if (result && !ok) toolFailures++;
    const args = (e.call as { args?: Record<string, unknown> }).args;
    if (WRITE_TOOLS.test(e.call.name) && ok) filesChanged.push(...argPaths(args));
    const command = typeof args?.command === "string" ? args.command : typeof args?.cmd === "string" ? args.cmd : "";
    if ((EXEC_TOOLS.test(e.call.name) || command) && result) {
      const output = result.output ?? "";
      if (isTestCommand(command)) testRuns.push({ command: command.slice(0, 200), ok: testRunPassed(output, ok) });
      if (ok) filesChanged.push(...shellWrites(command, output));
    }
  }

  const said = claimsOf(text);
  const claims: ReviewClaim[] = [];
  const notes: string[] = [];
  for (const path of said.files) {
    const backed = pathMatches(path, filesChanged);
    claims.push({ kind: "file", path, status: backed ? "backed" : "missing" });
    if (!backed) notes.push(`回复说改了 ${path}，本轮没有写入它的工具记录`);
  }
  if (said.tests) {
    const last = testRuns.at(-1);
    const status = !last ? "missing" : last.ok ? "backed" : "failed";
    claims.push({ kind: "tests", status });
    notes.push(status === "missing" ? "回复说测试通过，本轮没有运行测试的记录" : status === "failed" ? `回复说测试通过，但最后一次测试运行失败：${last!.command}` : `测试运行成功：${last!.command}`);
  }
  if (said.done) {
    const status = done.status !== "done" ? "failed" : toolCalls === 0 && !said.files.length && !said.tests ? "missing" : toolFailures > 0 && toolFailures === toolCalls ? "failed" : "backed";
    claims.push({ kind: "done", status });
    if (status === "failed") notes.push(done.status !== "done" ? `回复说已完成，但本轮以「${done.status}」结束` : "回复说已完成，但本轮的工具调用全部失败");
    if (status === "missing") notes.push("回复说已完成，本轮没有任何可核对的操作");
  }
  if (filesChanged.length && !said.files.length) notes.push(`本轮写入了 ${filesChanged.length} 个文件，回复未逐一说明`);

  const contradicted = claims.some((c) => c.status === "failed" || (c.kind !== "done" && c.status === "missing"));
  const checkable = claims.filter((c) => c.status === "backed").length;
  let verdict: ReviewVerdict = contradicted ? "doubtful" : checkable > 0 && claims.every((c) => c.status === "backed") ? "verified" : "unverified";
  // LV-C14: a turn that did not end normally, or whose last test run failed, never shows the green 已核验
  const blocker = verifiedBlocker({ status: done.status, testRuns });
  if (verdict === "verified" && blocker) { verdict = "unverified"; notes.push(`${blocker}，不判已核验`); }
  return {
    turn: target, verdict, label: verdict === "verified" ? "已核验" : verdict === "doubtful" ? "存疑" : "未核验",
    claims, evidence: { filesChanged: [...new Set(filesChanged)], testRuns, toolCalls, toolFailures, status: done.status }, notes,
  };
}

/** LV-C14: why a turn may not be 已核验 whatever its claims say (did not end normally / the last test run failed), or undefined. */
export function verifiedBlocker(evidence: { status?: string; testRuns: Array<{ command: string; ok: boolean }> }): string | undefined {
  if (evidence.status !== undefined && evidence.status !== "done") return `本轮以「${evidence.status}」结束`;
  const last = evidence.testRuns.at(-1);
  if (last && !last.ok) return `最后一次测试运行失败：${last.command}`;
  return undefined;
}

/** GET …/sessions/<sid>/review?turn=<n>: 400 for a non-numeric turn, 404 when no finished turn matches. */
export function turnReviewReply(events: readonly StoredEvent[], rawTurn: string | null): { status: number; body: unknown } {
  if (rawTurn !== null && !/^\d+$/.test(rawTurn)) return { status: 400, body: { error: "turn must be a number" } };
  const review = reviewTurn(events, rawTurn === null ? undefined : Number(rawTurn));
  return review ? { status: 200, body: review } : { status: 404, body: { error: "no finished turn" } };
}
