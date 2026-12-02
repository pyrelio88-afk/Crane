import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync as readFileSyncSnap } from "node:fs";
/**
 * 上下文管理：token 估算、最小窗口、自动压缩、长工具输出头尾截断落盘。
 *
 * - The check runs before every model step against the SMALLEST context window among the accounts
 *   that may serve this turn, so failing over to a smaller-model account never overflows.
 * - Trigger (Kimi's dual rule): estimate >= window × compactAt, or estimate + reserve >= window.
 * - Compaction summarises everything except a recent tail into a `compaction` event (resumable:
 *   the model view is always derived from the log). After it, the working context is rebuilt from
 *   disk: the system prompt (persona, project instructions, memory, skills, mode, todo) is rebuilt
 *   every step anyway; the first message adds the summary, the current plan, the todo list and the
 *   ~5 most recently touched files, re-read from the workspace.
 * - Thrash guard: at most one compaction per step; after two that do not get below the threshold,
 *   auto-compaction stops for the rest of the turn.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { redactText } from "./security/redact.ts";
import { join, relative, resolve, isAbsolute, sep } from "node:path";
import type { AccountConfig, Message, RoleConfig, ToolSpec } from "./types.ts";
import { AccountPool } from "./accounts.ts";
import type { SessionLog } from "./session.ts";
import { attachImages } from "./vision.ts";

// ---------- token estimation ----------

const CJK = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef\u3000-\u303f]/g;

/** Rough token count: CJK ≈ 1 token per char, everything else ≈ 3.5 chars per token (safer than /4). */
export function estimateTokens(s: string | undefined): number {
  if (!s) return 0;
  const cjk = (s.match(CJK) ?? []).length;
  return Math.ceil(cjk + (s.length - cjk) / 3.5);
}

export function estimateMessages(msgs: Message[]): number {
  let n = 0;
  for (const m of msgs) {
    n += 4 + estimateTokens(m.content) + estimateTokens(m.reasoning);
    for (const c of m.toolCalls ?? []) n += 8 + estimateTokens(c.name) + estimateTokens(JSON.stringify(c.args ?? {}));
    n += (m.images?.length ?? 0) * 800; // a picture costs roughly this much on most vision APIs
  }
  return n;
}

export function estimateTools(tools: ToolSpec[]): number {
  return tools.reduce((n, t) => n + 10 + estimateTokens(t.name) + estimateTokens(t.description) + estimateTokens(JSON.stringify(t.parameters)), 0);
}

// ---------- context windows ----------

/**
 * Conservative fallbacks when an account does not declare `contextWindow`. These are deliberately
 * low-ish; set `contextWindow` on the account for the real value of your model.
 */
const WINDOW_GUESSES: [RegExp, number][] = [
  [/claude/i, 200_000],
  [/gemini/i, 128_000],
  [/deepseek/i, 128_000],
  [/kimi|moonshot/i, 128_000],
  [/glm/i, 128_000],
  [/qwen/i, 128_000],
  [/gpt-4o|gpt-4\.1|gpt-5|o[134]-/i, 128_000],
];
export const DEFAULT_WINDOW = 32_000;

export function guessWindow(model: string | undefined): number {
  for (const [re, n] of WINDOW_GUESSES) if (model && re.test(model)) return n;
  return DEFAULT_WINDOW;
}

export function accountWindow(cfg: AccountConfig, alias?: string): number {
  return cfg.contextWindow ?? guessWindow(AccountPool.modelFor(cfg, alias));
}

/** Smallest window among the accounts that may serve `alias` (disabled ones excluded). */
export function smallestWindow(role: RoleConfig, pool: AccountPool, alias?: string): number {
  if (alias?.startsWith("group/")) {
    // A route group: the smallest window among every member it may route to.
    const all = pool.servingSlots(alias);
    const live = all.filter((x) => !x.slot.st.disabled);
    const pick = live.length ? live : all;
    let gw = pick.length ? Math.min(...pick.map((x) => x.slot.cfg.contextWindow ?? guessWindow(x.model))) : DEFAULT_WINDOW;
    if (role.context?.window) gw = Math.min(gw, role.context.window);
    return gw;
  }
  const usable = pool.slots.filter((s) => !s.st.disabled && AccountPool.modelFor(s.cfg, alias) !== undefined);
  const list = usable.length ? usable : pool.slots.filter((s) => AccountPool.modelFor(s.cfg, alias) !== undefined);
  let w = list.length ? Math.min(...list.map((s) => accountWindow(s.cfg, alias))) : DEFAULT_WINDOW;
  if (role.context?.window) w = Math.min(w, role.context.window);
  return w;
}

/**
 * BL-16: the window the user configured for `alias` (account / channel / Bot key `contextWindow`, or the role's
 * `context.window`), or undefined when any serving account only has a guess from its model name.
 */
export function configuredWindow(role: RoleConfig, pool: AccountPool, alias?: string): number | undefined {
  const usable = pool.slots.filter((s) => !s.st.disabled && AccountPool.modelFor(s.cfg, alias) !== undefined);
  const set = usable.length && usable.every((s) => s.cfg.contextWindow !== undefined) ? Math.min(...usable.map((s) => s.cfg.contextWindow!)) : undefined;
  if (role.context?.window) return set === undefined ? role.context.window : Math.min(set, role.context.window);
  return set;
}

/** BL-16: the request is larger than the configured context window even after compaction; it is not sent. */
export class ContextOverflowError extends Error {
  constructor(tokens: number, window: number) {
    super(`本轮输入约 ${tokens} token，超过该模型的上下文窗口 ${window}（已尝试压缩仍超出），未发送。请缩短输入、手动压缩或新开对话；若窗口设置偏小，可在号池渠道或 Bot 专用 Key 上调整上下文窗口。`);
    this.name = "ContextOverflowError";
  }
}

// ---------- long tool outputs ----------

export const DEFAULT_TOOL_OUTPUT_MAX = 16_000;

/**
 * tidy a tool's output before the model reads it. Lossless for meaning:
 * ANSI colour / cursor codes go, a carriage-return progress line keeps only its final state, trailing spaces go, and a run
 * of 3+ identical lines becomes one line plus "(上一行重复 N 次)". Typical npm / cargo / pytest output shrinks a lot.
 */
/**
 * pytest output in a few lines. All green -> one summary line. Failures -> the
 * "FAILED …" lines, up to 4 "E …" lines per failure, the final summary; progress dots, PASSED lines and Captured
 * stdout / log sections are dropped. Returns null when the text is not pytest output.
 */
export function compactPytest(text: string): string | null {
  if (!/=+ test session starts =+/.test(text) && !/^=+ .*\b(passed|failed|error)s?\b.* in [\d.]+s/m.test(text)) return null;
  const lines = text.split("\n");
  const summary = [...lines].reverse().find((l) => /^=+ .*\b(passed|failed|errors?|skipped)\b.* in [\d.]+s.*=+$/.test(l.trim()));
  // anything after pytest's final summary or before its header (other than shell / npm framing) is not pytest — keep all
  const head = lines.findIndex((l) => /=+ test session starts =+/.test(l)), tail = summary ? lines.lastIndexOf(summary) : -1;
  const framing = /^\s*$|^(exit -?\d+|exit null|--- stdout|--- stderr)$|^> /;
  if ((head > 0 && lines.slice(0, head).some((l) => !framing.test(l))) || (tail >= 0 && lines.slice(tail + 1).some((l) => !framing.test(l)))) return null;
  const failed = lines.filter((l) => /^(FAILED|ERROR) /.test(l));
  if (!failed.length && summary && !/failed|error/.test(summary)) return `Pytest: ${summary.replace(/=/g, "").trim()}`;
  const out: string[] = []; let inCaptured = false, eCount = 0;
  for (const l of lines) {
    if (/^-+ Captured (stdout|stderr|log)/.test(l)) { inCaptured = true; continue; }
    if (/^_{3,} .* _{3,}$/.test(l)) { inCaptured = false; eCount = 0; out.push(l); continue; }
    if (/^=+ short test summary info =+$/.test(l)) { inCaptured = false; out.push(l); continue; }
    if (inCaptured) continue;
    if (/^E\s/.test(l)) { if (eCount++ < 4) out.push(l.slice(0, 200)); continue; }
    if (/^[^:\s]+\.py:\d+: /.test(l) || /^(FAILED|ERROR) /.test(l)) out.push(l.slice(0, 200));
  }
  if (summary) out.push(summary.trim());
  return out.join("\n");
}

/**
 * transfer chatter from git clone / fetch / push / pull — "Enumerating objects",
 * "Counting / Compressing / Writing / Receiving / Resolving …", "remote: Total …", "Delta compression …" — is dropped;
 * the lines that say what happened (branch updates "a..b  main -> main", "To …", errors, conflicts) stay.
 */
export function compactGit(text: string): string {
  const noise = /^(remote: )?(Enumerating objects|Counting objects|Compressing objects|Writing objects|Receiving objects|Resolving deltas|Total \d+ \(delta|Delta compression using|Unpacking objects|Updating files)\b/;
  const kept = text.split("\n").filter((l) => !noise.test(l.trim()));
  return kept.length < text.split("\n").length ? kept.join("\n") : text;
}

/**
 * npm / pnpm / yarn install chatter. "npm warn deprecated …" lines collapse into one count line, funding / audit
 * nags ("packages are looking for funding", "run `npm fund`", "npm audit" hints) go; "added N packages", errors stay.
 */
export function compactNpm(text: string): string {
  const lines = text.split("\n");
  const dep = lines.filter((l) => /^npm (warn|WARN) deprecated /.test(l));
  const nag = /packages? (are|is) looking for funding|run `npm fund`|^\s*npm fund\b|To address (all )?issues|run `npm audit|^\s*npm audit fix/;
  if (!dep.length && !lines.some((l) => nag.test(l))) return text;
  const out: string[] = []; let depShown = false;
  for (const l of lines) {
    if (/^npm (warn|WARN) deprecated /.test(l)) { if (!depShown) { out.push(`npm warn deprecated × ${dep.length}（首条：${l.replace(/^npm (warn|WARN) deprecated /, "").slice(0, 80)}）`); depShown = true; } continue; }
    if (nag.test(l)) continue;
    out.push(l);
  }
  return out.join("\n");
}

/**
 * node --test / vitest / jest style runs. All green -> one line with the counts. Failures -> only the ✖ / FAIL lines,
 * their assertion detail (expected / actual / Error lines, 6 per failure) and the summary counts. Not a test run -> null.
 */
export function compactNodeTest(text: string): string | null {
  const nodeSum = /^ℹ (tests|pass|fail|duration_ms) /m.test(text);
  const jestSum = /^(Tests|Test Files):\s+\d+/m.test(text);
  if (!nodeSum && !jestSum) return null;
  const lines = text.split("\n");
  // only a pure test run is condensed. Any other line (lint errors, typecheck output, the per-part exit summary of a
  // compound command …) means the output carries more than the tests — keep it whole so nothing the model needs is hidden.
  const testLine = /^\s*$|^\s|^(exit -?\d+|exit null|--- stdout|--- stderr)$|^> |^(✔|✖|ℹ|▶|﹣|✓|×|#|TAP version|ok \d|not ok \d|PASS |FAIL |Tests?:|Test Files|Test Suites:|Snapshots:|Time:|Duration|Start at|RUN |Ran all test suites)/;
  if (lines.some((l) => !testLine.test(l))) return null;
  const sum = lines.filter((l) => /^ℹ (tests|pass|fail|cancelled|skipped|duration_ms) /.test(l) || /^\s*(Tests|Test Files|Test Suites):\s+/.test(l));
  const failed = lines.some((l) => /^ℹ fail [1-9]/.test(l) || /^\s*(Tests|Test Files|Test Suites):.*\bfailed\b/.test(l));
  if (!failed) return `测试全部通过：${sum.map((l) => l.replace(/^ℹ /, "").trim()).join(" · ")}`;
  const out: string[] = []; let detail = 0;
  for (const l of lines) {
    if (/^\s*(✖|×|FAIL\b)/.test(l)) { if (!out.includes(l)) out.push(l.slice(0, 200)); detail = 0; continue; }
    if (/^\s+(AssertionError|Error|expected|actual|\+ actual|- expected|TypeError|ReferenceError)\b/.test(l) && detail++ < 6) out.push(l.slice(0, 200));
  }
  return [...out, ...sum].join("\n");
}

/**
 * TypeScript compiler output with many errors keeps the first 20 error lines (each with its
 * indented continuation) and ends with a per-file count of the rest, so 300 errors do not cost 300 lines.
 */
export function compactTsc(text: string, cap = 20): string {
  const lines = text.split("\n"), isErr = (l: string) => /^\S.*\(\d+,\d+\): error TS\d+:/.test(l) || /^\S+:\d+:\d+ - error TS\d+:/.test(l);
  const total = lines.filter(isErr).length;
  if (total <= cap) return text;
  const out: string[] = [], rest = new Map<string, number>(); let shown = 0, inErr = false;
  for (const l of lines) {
    if (isErr(l)) { inErr = shown < cap; if (inErr) { out.push(l); shown++; } else { const f = l.split(/[(:]/)[0]; rest.set(f, (rest.get(f) ?? 0) + 1); } continue; }
    if (/^\s/.test(l) && l.trim()) { if (inErr) out.push(l); continue; }
    inErr = false; if (!/^Found \d+ errors?/.test(l)) out.push(l);
  }
  out.push(`… 另有 ${total - cap} 个 TS 错误：` + [...rest].map(([f, n]) => `${f} ×${n}`).join("，"));
  return out.join("\n");
}

export function compactOutput(text: string): string {
  if (!text) return text;
  const original = text;   // the tidy result is never longer than what came in
  const py = compactPytest(text);
  if (py !== null && py.length < text.length) text = py;
  text = compactGit(text);
  text = compactNpm(text);
  text = compactTsc(text);
  const nt = compactNodeTest(text);
  if (nt !== null && nt.length < text.length) text = nt;
  let t = text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, "");
  t = t.split("\n").map((ln) => { const parts = ln.split("\r").filter((x) => x.length); return (parts.length ? parts[parts.length - 1] : "").replace(/[ \t]+$/, ""); }).join("\n");
  const lines = t.split("\n"), out: string[] = [];
  for (let i = 0; i < lines.length;) {
    let j = i + 1;
    while (j < lines.length && lines[j] === lines[i]) j++;
    const n = j - i;
    if (n >= 3 && lines[i].trim()) out.push(lines[i], `(上一行重复 ${n - 1} 次)`); else for (let k = i; k < j; k++) out.push(lines[k]);
    i = j;
  }
  const res = out.join("\n");
  return res.length <= original.length ? res : original;
}

const ERROR_LINE = /\b(error|errors|fail|failed|failure|fatal|panic|exception|traceback|assert(ion)?error|TS\d{4}|E\d{4}|not ok|✖|✗)\b|错误|失败|找不到|异常/i;
const CAUSE_LINE = /caused by|at .*\(.*:\d+:\d+\)|^\s+File ".*", line \d+/i;

/**
 * from a failed command keep each error line with 1 line before and
 * 3 after, each cause / stack line with 1 before and 8 after, and always the last 12 lines; the gaps become
 * "... (N 行省略) ...". Output with no error lines falls back to the last 12 lines.
 */
export function errorWindow(text: string, tailLines = 12): string {
  const lines = text.split("\n"), keep = new Uint8Array(lines.length);
  const mark = (a: number, b: number) => { for (let k = Math.max(0, a); k <= Math.min(lines.length - 1, b); k++) keep[k] = 1; };
  lines.forEach((ln, i) => { if (ERROR_LINE.test(ln)) mark(i - 1, i + 3); else if (CAUSE_LINE.test(ln)) mark(i - 1, i + 8); });
  mark(lines.length - tailLines, lines.length - 1);
  const out: string[] = [];
  for (let i = 0; i < lines.length;) {
    if (keep[i]) { out.push(lines[i]); i++; continue; }
    let j = i; while (j < lines.length && !keep[j]) j++;
    out.push(`... (${j - i} 行省略) ...`); i = j;
  }
  return out.join("\n");
}

/**
 * Keep head + tail of an over-long tool output; save the full text under the session dir.
 * Returns what the model sees (and the file path when spilled).
 */
export function spillOutput(outDir: string | undefined, callId: string, output: string, max = DEFAULT_TOOL_OUTPUT_MAX, failed = false): { text: string; path?: string } {
  // the limit is UTF-8 bytes, not characters: providers and spill thresholds count bytes, and one CJK character
  // is three bytes, so a character limit let Chinese output through at three times the intended size.
  const bytes = Buffer.byteLength(output, "utf8");
  if (bytes <= max) return { text: output };
  const budget = Math.max(1, Math.floor(max * (output.length / bytes)));   // the same share of characters
  const head = Math.floor(budget * 0.6), tail = Math.floor(budget * 0.3);
  let path: string | undefined;
  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    const safe = callId.replace(/[^\w-]/g, "_").slice(0, 80) || "out";
    path = join(outDir, `${safe}.txt`);
    writeFileSync(path, redactText(output));
  }
  if (failed) {
    // a failed command's useful part is around its error lines and at its end, not in the first 60% of the log
    const win = errorWindow(output);
    if (Buffer.byteLength(win, "utf8") <= max) {
      const ref = path ? `\n[完整输出 ${output.length} 字符已保存：read_output {"id":"${callId}","offset":N}]` : "";
      return { text: win + ref, path };
    }
  }
  const omitted = output.length - head - tail;
  const ref = path ? ` Full output saved (${output.length} chars): read it with read_output {"id":"${callId}","offset":N}.` : "";
  // name the omitted lines too, so the model can ask for exactly that range instead of rereading the whole output
  const fromLine = output.slice(0, head).split("\n").length, toLine = output.length - tail > 0 ? output.slice(0, output.length - tail).split("\n").length : fromLine;
  return { text: `${output.slice(0, head)}\n\n…[${omitted} chars omitted (lines ${fromLine}–${toLine}).${ref}]…\n\n${output.slice(-tail)}`, path };
}

// ---------- reinjection from disk ----------

const FILE_TOOLS = new Set(["read_file", "write_file", "edit_file"]);
const REINJECT_FILE_CHARS = 8_000;

/** The most recently touched workspace files (newest first), from tool calls in the whole log. */
export function recentFiles(log: SessionLog, n = 5): string[] {
  const out: string[] = [];
  const evs = log.all();
  for (let i = evs.length - 1; i >= 0 && out.length < n; i--) {
    const e: any = evs[i];
    if (e.type !== "tool_call" || !FILE_TOOLS.has(e.call?.name)) continue;
    const p = e.call.args?.path;
    if (typeof p === "string" && p && !out.includes(p)) out.push(p);
  }
  return out;
}

export interface SessionState { plan?: string; todo?: { id: string; text: string; status: string }[]; skills?: string[] }

function inWorkspace(ws: string, p: string): string | null {
  const abs = resolve(ws, p);
  const rel = relative(ws, abs);
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return null;
  return abs;
}

/** The block that follows a compaction summary: plan, todo, recently touched files (re-read from disk now). */
export function reinjection(log: SessionLog, workspace: string, state: SessionState): string {
  const parts: string[] = [];
  if (state.plan) parts.push(`## Current plan (approved or proposed)\n${state.plan.trim()}`);
  if (state.todo?.length) parts.push(`## Todo list\n${state.todo.map((t) => `- [${t.status}] ${t.text} (id ${t.id})`).join("\n")}`);
  if (state.skills?.length) parts.push(`## Skills loaded earlier in this session\n${state.skills.join(", ")} — load again with the skill tool if you need their instructions.`);
  const files = recentFiles(log);
  if (files.length) {
    const blocks: string[] = [];
    for (const f of files) {
      const abs = inWorkspace(workspace, f);
      if (!abs || !existsSync(abs)) { blocks.push(`### ${f}\n(no longer exists)`); continue; }
      try {
        if (statSync(abs).isDirectory()) continue;
        const text = readFileSync(abs, "utf8");
        blocks.push(text.length > REINJECT_FILE_CHARS
          ? `### ${f}\n(${text.split("\n").length} lines, too large to re-inject — read_file it when needed)`
          : `### ${f}\n\`\`\`\n${text}\n\`\`\``);
      } catch { blocks.push(`### ${f}\n(unreadable)`); }
    }
    if (blocks.length) parts.push(`## Recently touched files (current content on disk)\n${blocks.join("\n\n")}`);
  }
  return parts.join("\n\n");
}

/** Messages the model sees: summary + reinjected context + verbatim tail. */
export function modelMessages(log: SessionLog, workspace: string, state: SessionState): Message[] {
  const { compaction, entries } = log.view();
  const tail = attachImages(entries.map((e) => e.msg), workspace);
  if (!compaction || compaction.reset) return tail;
  const extra = reinjection(log, workspace, state);
  const head: Message = {
    role: "user",
    content: [
      "[Context summary — earlier parts of this conversation were compacted to save space. Treat this as what happened so far.]",
      compaction.summary.trim(),
      compaction.constraints?.length ? "[约束清单 — 用户原话，逐字保留，压缩不会改写；始终遵守]\n" + compaction.constraints.map((c) => `- ${c}`).join("\n") : "",
      extra,
      "[End of summary. The conversation continues below.]",
    ].filter(Boolean).join("\n\n"),
  };
  return tail[0]?.role === "user" ? [head, { role: "assistant", content: "Understood — continuing from the summary." }, ...tail] : [head, ...tail];
}

// ---------- compaction ----------

/**
 * the user's hard requirements, kept word for word. Sentences that say must / must not / only / at least / at most
 * (Chinese and English), up to 20, deduplicated. Compaction stores them beside the summary and re-injects them verbatim,
 * so a summariser can never paraphrase a constraint away.
 */
const CONSTRAINT = /必须|务必|一定要|不要|不能|不得|禁止|别(再)?|只(能|用|要|在)|至少|最多|不超过|不少于|\bmust\b|\bnever\b|\bdon'?t\b|\bdo not\b|\bonly\b|\bat (least|most)\b|\bno more than\b/i;
export function extractConstraints(text: string, max = 20): string[] {
  const out: string[] = [];
  for (const raw of String(text ?? "").split(/(?<=[。！？!?；;])|(?<=\.)\s+|\n/)) {
    const s = raw.trim().replace(/^[-*•\d.、)\s]+/, "");
    if (s.length < 4 || !CONSTRAINT.test(s)) continue;
    const c = s.length > 200 ? s.slice(0, 200) + "…" : s;
    if (!out.includes(c)) out.push(c);
    if (out.length >= max) break;
  }
  return out;
}

/** constraints whose distinctive words the summary no longer carries (they are still re-injected verbatim; this
 *  only measures how much the summariser dropped, recorded on the compaction event). */
export function droppedConstraints(summary: string, constraints: string[]): string[] {
  const low = (summary ?? "").toLowerCase();
  return constraints.filter((c) => {
    const keys = (c.toLowerCase().match(/[a-z0-9_.-]{3,}|[\u4e00-\u9fff]{2,}/g) ?? []).filter((k) => !/^(必须|不要|不能|只用|至少|最多|must|never|only|don't)$/.test(k));
    return keys.length > 0 && !keys.some((k) => low.includes(k));
  });
}

export const SUMMARY_SYSTEM = [
  "You compress an agent's working conversation so it can continue with less context.",
  "Write a faithful, dense summary in the conversation's language. Keep: the user's goals and constraints,",
  "decisions and their reasons, what was done (files changed, commands run and their outcome), errors still open,",
  "facts learned about the codebase or task, and the exact next steps. Keep file paths, identifiers and numbers exact.",
  "Do not invent anything. No preamble — output only the summary.",
  // fixed sections, so nothing the next turn needs is left to chance
  "Use exactly these sections: ## 进度与关键决策 (what is done, decisions and why); ## 约束与偏好 (the user's hard rules and preferences, quoted); ## 未完成与下一步 (open errors, exact next steps); ## 关键数据 (paths, ids, numbers, commands).",
].join(" ");

/** Plain-text rendering of messages for the summariser, each piece capped. */
export function renderTranscript(msgs: Message[], perPiece = 1_500): string {
  const cap = (s: string) => (s.length > perPiece ? `${s.slice(0, perPiece * 0.7)} …[${s.length - perPiece} chars cut]… ${s.slice(-perPiece * 0.3)}` : s);
  const lines: string[] = [];
  for (const m of msgs) {
    if (m.role === "user") lines.push(`USER: ${cap(m.content)}`);
    else if (m.role === "assistant") {
      if (m.content) lines.push(`ASSISTANT: ${cap(m.content)}`);
      for (const c of m.toolCalls ?? []) lines.push(`ASSISTANT → ${c.name}(${cap(JSON.stringify(c.args ?? {}))})`);
    } else if (m.role === "tool") lines.push(`TOOL ${m.toolName ?? ""}: ${cap(m.content)}`);
  }
  return lines.join("\n");
}

/** Where to cut: the earliest user/assistant boundary whose tail fits `keepBudget` tokens (never index 0). */
export function chooseKeepFrom(entries: { id: number; msg: Message }[], keepBudget: number): number {
  let best = -1;
  let tokens = 0;
  for (let i = entries.length - 1; i >= 1; i--) {
    tokens += estimateMessages([entries[i].msg]);
    const boundary = entries[i].msg.role === "user" || entries[i].msg.role === "assistant";
    if (!boundary) continue;
    if (tokens <= keepBudget || best < 0) best = i; // always keep at least the last step
    else break;
  }
  return best;
}

export interface CompactDeps {
  log: SessionLog;
  role: RoleConfig;
  pool: AccountPool;
  /** Alias of the main model (the turn's); its accounts define the window. */
  mainAlias?: string;
  /** Alias used to write the summary (the role's fast model when it has one). */
  summaryAlias?: string;
  execution?: import("./execution-selection.ts").PoolExecutionSelection;
  workspace: string;
  state: () => SessionState;
  emit: (e: any) => void;
  sessionId?: string;
}

export class ContextManager {
  d: CompactDeps;
  private failedInARow = 0;
  autoDisabled = false;

  constructor(d: CompactDeps) { this.d = d; }

  window(): number { return smallestWindow(this.d.role, this.d.pool, this.d.mainAlias); }

  messages(): Message[] { return modelMessages(this.d.log, this.d.workspace, this.d.state()); }

  estimate(system: string, tools: ToolSpec[], msgs = this.messages()): number {
    return estimateTokens(system) + estimateTools(tools) + estimateMessages(msgs);
  }

  threshold(): number { return Math.floor(this.window() * (this.d.role.context?.compactAt ?? 0.8)); }

  overLimit(est: number): boolean {
    const w = this.window();
    // Headroom for the reply: the role's maxTokens, else up to 4096 (never more than 20% of a small window).
    const reserve = this.d.role.runtimeOptions?.maxTokens ?? Math.min(4_096, Math.floor(w * 0.2));
    return est >= this.threshold() || est + reserve >= w;
  }

  /**
   * Before a model step: compact if needed. Returns true if a compaction happened.
   * BL-16: if the request is still larger than the window afterwards it is never sent silently: over a window the
   * user configured it fails the step with a readable error; over a window only guessed from the model name it says so.
   */
  async maybeCompact(system: string, tools: ToolSpec[], signal?: AbortSignal): Promise<boolean> {
    const compacted = await this.compactIfNeeded(system, tools, signal);
    this.checkFits(this.estimate(system, tools));
    return compacted;
  }

  private warnedOverflow = false;

  private checkFits(est: number): void {
    const w = this.window();
    if (est <= w) return;
    const configured = configuredWindow(this.d.role, this.d.pool, this.d.mainAlias);
    if (configured !== undefined && est > configured) throw new ContextOverflowError(est, configured);
    if (this.warnedOverflow) return;
    this.warnedOverflow = true;
    this.d.emit({ type: "status", text: `本轮输入约 ${est} token，超过按模型名估计的上下文窗口 ${w}，压缩后仍超出；照常发送，上游可能拒绝。可在号池渠道或 Bot 专用 Key 上设置上下文窗口。` });
  }

  private async compactIfNeeded(system: string, tools: ToolSpec[], signal?: AbortSignal): Promise<boolean> {
    if (this.autoDisabled || this.d.role.context?.auto === false) return false;
    const est = this.estimate(system, tools);
    if (!this.overLimit(est)) return false;
    const done = await this.compact({ system, tools, signal, by: "auto" });
    if (!done) { this.autoDisabled = true; return false; }
    const after = this.estimate(system, tools);
    if (this.overLimit(after)) {
      this.failedInARow++;
      if (this.failedInARow >= 2) {
        this.autoDisabled = true;
        this.d.emit({ type: "status", text: "auto-compaction paused for this turn: context is still too large after compacting" });
      }
    } else this.failedInARow = 0;
    return true;
  }

  /** Summarise everything but a recent tail into a `compaction` event. Returns false when there is nothing to compact. */
  async compact(o: { system?: string; tools?: ToolSpec[]; signal?: AbortSignal; by: "auto" | "manual"; focus?: string }): Promise<boolean> {
    const { log, role, pool } = this.d;
    const { compaction: prev, entries } = log.view();
    const window = this.window();
    const fixed = estimateTokens(o.system ?? "") + estimateTools(o.tools ?? []);
    const keepBudget = Math.max(1_000, Math.floor(window * (role.context?.keepRatio ?? 0.25)));
    let cut = chooseKeepFrom(entries, keepBudget);
    if (o.by === "manual") {
      // Asked for explicitly: keep only the latest exchange verbatim.
      let lastUser = -1;
      for (let i = entries.length - 1; i >= 0; i--) if (entries[i].msg.role === "user") { lastUser = i; break; }
      cut = lastUser >= 2 ? lastUser : chooseKeepFrom(entries, 0);
    }
    if (cut <= 1) return false; // nothing worth summarising (at most one message before the tail)
    const older = entries.slice(0, cut).map((e) => e.msg);
    const tokensBefore = fixed + estimateMessages(this.messages());

    // The summariser's own window may be smaller (fast model): keep its input to ~60% of it.
    const sumAlias = this.d.summaryAlias ?? this.d.mainAlias;
    const sumWindow = smallestWindow(role, pool, sumAlias);
    let transcript = renderTranscript(older);
    const budgetChars = Math.floor(sumWindow * 0.6 * 3); // ~3 chars/token, conservative for mixed text
    if (transcript.length > budgetChars) transcript = `…[earliest part cut to fit]…\n${transcript.slice(-budgetChars)}`;
    const prompt = [
      prev && !prev.reset ? `Summary of the conversation before this part:\n${prev.summary}\n` : "", // RB2 review N-6: a reset carries none
      `Conversation to summarise:\n${transcript}`,
      o.focus ? `\nFocus the summary on: ${o.focus}` : "",
      "\nWrite the updated summary now (it replaces both the earlier summary and this part).",
    ].join("\n");

    this.d.emit({ type: "status", text: `compacting context (${tokensBefore} of ${window} tokens)` });
    let accountId: string | undefined, model: string | undefined;
    const req = { system: SUMMARY_SYSTEM, messages: [{ role: "user" as const, content: prompt }], tools: [], maxTokens: 2_048, temperature: 0, signal: o.signal };
    const hooks = (alias?: string) => ({
      model: alias, session: this.d.sessionId, onPick: (a: string, m: string) => { accountId = a; model = m; },
      // A compaction is routed on its own: it neither follows nor moves the conversation's affinity.
      affinity: "off" as const, context: { compaction: true, tokens: estimateTokens(prompt) },
      execution: this.d.execution,
      onTrace: (trace: any) => this.d.emit({ type: "routing", trace }),
    });
    let reply;
    try {
      reply = await pool.complete(req, hooks(sumAlias));
    } catch (e: any) {
      // The helper (fast) model is unavailable: use the main model instead — an upgrade, never a downgrade.
      if (o.signal?.aborted || sumAlias === this.d.mainAlias || e?.name === "AbortError") throw e;
      this.d.emit({ type: "status", text: `fast model unavailable for the summary (${String(e?.message ?? e).slice(0, 120)}); using the main model` });
      reply = await pool.complete(req, hooks(this.d.mainAlias));
    }
    const summary = reply.text.trim() || "(empty summary)";
    const keepFrom = entries[cut].id;
    const coveredUpTo = entries[cut - 1].id;
    // Estimate the result before writing it, so the event carries both numbers.
    const tail = entries.slice(cut).map((e) => e.msg);
    // constraints from every user message being compacted, plus those already carried, stay verbatim (keep newest 30)
    const constraints = [...new Set([...(prev?.constraints ?? []), ...entries.slice(0, cut).filter((e) => e.msg.role === "user").flatMap((e) => extractConstraints(typeof e.msg.content === "string" ? e.msg.content : ""))])].slice(-30);
    const constraintTokens = constraints.length ? estimateTokens(constraints.join("\n")) + 20 : 0;
    const after = fixed + estimateTokens(summary) + constraintTokens + estimateTokens(reinjection(log, this.d.workspace, this.d.state())) + estimateMessages(tail) + 20;
    log.append({ type: "compaction", summary, keepFrom, coveredUpTo, tokensBefore, tokensAfter: after, window, by: o.by, focus: o.focus, accountId, model: reply.servedModel ?? model, ...(constraints.length ? { constraints, droppedInSummary: droppedConstraints(summary, constraints).length } : {}) });
    return true;
  }
}

/**
 * 会话开始时给角色一份 ≤1.5KB 的工作区速览——git 分支与改动、两层目录、可用脚本——
 * 省掉开头几轮「先 ls / git status / 看 package.json」。放在第一条用户消息里而不是系统提示，前缀缓存不受影响。
 * 入参是已采集好的信息（采集失败就传空），这里只负责拼装与限长。
 */
export function workspaceSnapshot(info: { branch?: string; changed?: string[]; tree?: string[]; scripts?: Record<string, string> }, maxBytes = 1_500): string {
  const parts: string[] = [];
  if (info.branch) parts.push(`分支 ${info.branch}` + (info.changed?.length ? `，未提交改动 ${info.changed.length} 个：${info.changed.slice(0, 8).join("，")}${info.changed.length > 8 ? "…" : ""}` : "，工作区干净"));
  if (info.tree?.length) parts.push("目录：" + info.tree.slice(0, 40).join("  "));
  const sc = Object.keys(info.scripts ?? {});
  if (sc.length) parts.push("脚本：" + sc.slice(0, 12).join(" / "));
  let out = parts.length ? `[工作区速览]\n${parts.join("\n")}` : "";
  while (Buffer.byteLength(out, "utf8") > maxBytes) out = out.slice(0, Math.floor(out.length * 0.9)) + "…";
  return out;
}

/** 采集工作区速览的原料（git 分支与改动、两层目录、package.json 脚本）。每步失败都只是少一项，绝不阻塞会话；git 限时 800ms。 */
export function gatherSnapshot(workspace: string): string {
  const info: { branch?: string; changed?: string[]; tree?: string[]; scripts?: Record<string, string> } = {};
  try {
    const out = execFileSync("git", ["-c", "core.fsmonitor=false", "-C", workspace, "status", "--porcelain", "-b"], { encoding: "utf8", timeout: 800, stdio: ["ignore", "pipe", "ignore"] });
    const lines = out.split("\n").filter(Boolean);
    info.branch = (lines[0] ?? "").replace(/^## /, "").split("...")[0] || undefined;
    info.changed = lines.slice(1).map((l) => l.slice(3));
  } catch { /* not a git repo, or git missing */ }
  try {
    const skip = new Set(["node_modules", ".git", "dist", "build", ".crane", "__pycache__", ".venv"]);
    const tree: string[] = [];
    for (const d of readdirSync(workspace, { withFileTypes: true }).filter((e) => !skip.has(e.name) && !e.name.startsWith(".")).slice(0, 30)) {
      tree.push(d.isDirectory() ? d.name + "/" : d.name);
      if (d.isDirectory()) try { for (const c of readdirSync(`${workspace}/${d.name}`, { withFileTypes: true }).filter((e) => e.isDirectory() && !skip.has(e.name) && !e.name.startsWith(".")).slice(0, 6)) tree.push(`${d.name}/${c.name}/`); } catch { /* unreadable */ }
    }
    if (tree.length) info.tree = tree;
  } catch { /* workspace missing */ }
  try { const pkg = JSON.parse(readFileSyncSnap(`${workspace}/package.json`, "utf8")); if (pkg && typeof pkg.scripts === "object") info.scripts = pkg.scripts; } catch { /* no package.json */ }
  return workspaceSnapshot(info);
}
