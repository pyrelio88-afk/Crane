/**
 * iter-1203 补漏 B — 审查器的「模型复核层」(optional, default off).
 *
 * When the rule review (turn-review.ts) says 未核验 or 存疑, a model may take a second, read-only look: it gets the
 * completion claims (the final reply + the rule's claims/notes) and an evidence digest (files the turn wrote, the tail of
 * each test run's output, tool counts, how the turn ended), and returns a structured verdict with reasons.
 *  - Read-only by construction: the request carries no tools, and this module never touches the workspace or runs anything.
 *  - It may make a 未核验 verified or doubtful; it can never lift a rule 存疑 to 已核验 (only stricter, never looser).
 *  - A timeout, an error or an unparsable answer falls back to the rule verdict (status "fallback", with the reason).
 *  - Off by default; `state/reviewer.json` turns it on and may name a review model (else the session's own model).
 *  - Each result is cached per turn (`state/turn-reviews/<role>/<session>.json`) so a finished turn is billed at most once
 *    per review model; usage goes to the ledger through the role pool like any other call (session id attached).
 * The model call itself is injected (`complete`), so this module stays storage + pure logic (L1).
 */
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeJsonAtomic } from "./fs/atomic.ts";
import type { StoredEvent } from "./session.ts";
import { REVIEWER_BRIEF, claimText, turnEvents, verifiedBlocker, type reviewTurn } from "./turn-review.ts";

type RuleReview = NonNullable<ReturnType<typeof reviewTurn>>;
type Verdict = RuleReview["verdict"];
interface ReviewerSettings { modelReview: boolean; model?: string; timeoutMs: number }
interface ModelClaim { claim: string; status: "backed" | "missing" | "failed"; reason: string }
export interface ModelReview {
  status: "ok" | "fallback" | "skipped";
  verdict?: Verdict; label?: string; reason: string; claims?: ModelClaim[];
  model?: string; accountId?: string; usage?: { input?: number; output?: number }; at: number; modelKey: string;
  /** Set when the call failed before the model answered (a pool/config error): not cached, so the next look tries again. */
  retry?: boolean;
}
interface ReviewCall {
  system: string; messages: Array<{ role: "user"; content: string }>; tools: []; temperature: 0; maxTokens: number; signal: AbortSignal;
}
type Complete = (req: ReviewCall) => Promise<{ text: string; servedModel?: string; accountId?: string; usage?: { input?: number; output?: number }; stop?: string }>;

// LV-C04: a reasoning model (glm-5.3-flash) took 20.3 s for one review in live testing: the default leaves room for that.
const DEFAULTS: ReviewerSettings = { modelReview: false, timeoutMs: 60_000 };
/** LV-C04: output budget of one review — a reasoning model spends most of it thinking before the JSON verdict. */
const REVIEW_MAX_TOKENS = 8_192;
const LABEL: Record<Verdict, string> = { verified: "已核验", unverified: "未核验", doubtful: "存疑" };
const settingsPath = (home: string) => join(home, "state", "reviewer.json");
const cachePath = (home: string, role: string, session: string) => join(home, "state", "turn-reviews", encodeURIComponent(role), `${encodeURIComponent(session)}.json`);
const bad = (message: string) => Object.assign(new Error(message), { status: 400 });

/** Validates a settings patch (only these three fields; anything else is a 400). */
function validate(input: unknown, base: ReviewerSettings): ReviewerSettings {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw bad("reviewer settings must be an object");
  const next = { ...base };
  for (const [key, value] of Object.entries(input)) {
    if (key === "modelReview") { if (typeof value !== "boolean") throw bad("modelReview must be true or false"); next.modelReview = value; }
    else if (key === "model") {
      if (value === null || value === "") delete next.model;
      else if (typeof value === "string" && value.trim().length <= 256 && !/[\u0000-\u001f]/.test(value)) next.model = value.trim();
      else throw bad("model must be a model name or alias (≤256 characters), or null for the session's own model");
    } else if (key === "timeoutMs") {
      if (!Number.isInteger(value) || (value as number) < 5_000 || (value as number) > 120_000) throw bad("timeoutMs must be an integer from 5000 to 120000");
      next.timeoutMs = value as number;
    } else throw bad(`unknown reviewer setting: ${key}`);
  }
  return next;
}

export function readReviewerSettings(home: string): ReviewerSettings {
  try { return validate(JSON.parse(readFileSync(settingsPath(home), "utf8")), DEFAULTS); } catch { return { ...DEFAULTS }; }
}

export function saveReviewerSettings(home: string, patch: unknown): ReviewerSettings {
  const next = validate(patch, readReviewerSettings(home));
  mkdirSync(dirname(settingsPath(home)), { recursive: true });
  writeJsonAtomic(settingsPath(home), next);
  return next;
}

const tail = (text: string, n: number) => (text.length <= n ? text : `…${text.slice(-n)}`);

/** The model's input: what the reply claims, and what the turn's own record shows. Nothing else from the session. */
export function reviewInput(events: readonly StoredEvent[], rule: RuleReview): string {
  const mine = turnEvents(events, rule.turn).events; // LV-C02: the turn with its finish-gate continuations
  const reply = { text: claimText(mine) };
  const outputs = new Map<string, string>();
  for (const e of mine) if (e.type === "tool_result") outputs.set(e.callId, e.output ?? "");
  const runs: string[] = [];
  let next = 0; // testRuns are in event order: walk them alongside the calls
  for (const e of mine) {
    if (e.type !== "tool_call") continue;
    const args = (e.call as { args?: Record<string, unknown> }).args;
    const command = typeof args?.command === "string" ? args.command : typeof args?.cmd === "string" ? args.cmd : "";
    const run = command && rule.evidence.testRuns[next]?.command === command.slice(0, 200) ? rule.evidence.testRuns[next++] : undefined;
    if (run) runs.push(`$ ${run.command}\n（工具判定：${run.ok ? "成功" : "失败"}）输出尾部：\n${tail(outputs.get(e.call.id) ?? "", 1_200)}`);
  }
  return [
    "## 完成声明（执行者本轮最终回复）", tail(reply?.text ?? "", 4_000) || "（空）",
    "## 规则审查", `结论：${rule.label}`, ...rule.claims.map((c) => `- ${c.kind}${"path" in c ? ` ${c.path}` : ""}：${c.status}`), ...rule.notes.map((n) => `- ${n}`),
    "## 证据摘要",
    `本轮结束状态：${rule.evidence.status ?? "未知"}；工具调用 ${rule.evidence.toolCalls} 次，失败 ${rule.evidence.toolFailures} 次`,
    `写入的文件：${rule.evidence.filesChanged.length ? rule.evidence.filesChanged.join("、") : "无"}`,
    runs.length ? `测试运行（${runs.length}）：\n${runs.slice(-3).join("\n\n")}` : "测试运行：无",
  ].join("\n");
}

const MODEL_BRIEF = `${REVIEWER_BRIEF}
你是复核：规则审查已给出结论，你只依据下面给出的完成声明与证据摘要再判断一次。你没有任何工具，也不要假装运行或修改了什么。
只输出一个 JSON 对象，不要其他文字：{"verdict":"verified|unverified|doubtful","reason":"一两句理由","claims":[{"claim":"声明原文要点","status":"backed|missing|failed","reason":"依据"}]}`;

/** Parses the model's answer; undefined when it is not the asked-for JSON. */
function parse(text: string): { verdict: Verdict; reason: string; claims: ModelClaim[] } | undefined {
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  let raw: any;
  try { raw = JSON.parse(text.slice(start, end + 1)); } catch { return undefined; }
  if (!raw || !["verified", "unverified", "doubtful"].includes(raw.verdict) || typeof raw.reason !== "string") return undefined;
  const claims = (Array.isArray(raw.claims) ? raw.claims : []).slice(0, 20).filter((c: any) => c && typeof c.claim === "string" && ["backed", "missing", "failed"].includes(c.status))
    .map((c: any) => ({ claim: c.claim.slice(0, 300), status: c.status, reason: typeof c.reason === "string" ? c.reason.slice(0, 500) : "" }));
  return { verdict: raw.verdict, reason: raw.reason.slice(0, 500), claims };
}

/**
 * The verdict shown: a rule 存疑 stays 存疑 whatever the model says; a rule 未核验 takes the model's verdict — except that a
 * turn that did not end normally or whose last test run failed is never lifted to 已核验 (LV-C14).
 */
export function mergedVerdict(rule: Verdict, model?: ModelReview, evidence?: RuleReview["evidence"]): Verdict {
  if (!model || model.status !== "ok" || !model.verdict || rule === "verified") return rule;
  if (rule === "doubtful") return "doubtful";
  return model.verdict === "verified" && evidence && verifiedBlocker(evidence) ? "unverified" : model.verdict;
}

/** One model pass. Never throws: every failure is a "fallback" carrying why, and the rule verdict stands. */
export async function runModelReview(input: string, complete: Complete, settings: ReviewerSettings, modelKey: string): Promise<ModelReview> {
  const at = Date.now();
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => { ac.abort(); reject(new Error(`超时（${Math.round(settings.timeoutMs / 1000)} 秒）`)); }, settings.timeoutMs); });
  try {
    const reply = await Promise.race([complete({ system: MODEL_BRIEF, messages: [{ role: "user", content: input }], tools: [], temperature: 0, maxTokens: REVIEW_MAX_TOKENS, signal: ac.signal }), timeout]);
    const found = parse(reply.text);
    const meta = { model: reply.servedModel, accountId: reply.accountId, usage: reply.usage, at, modelKey };
    if (!found && reply.stop === "max_tokens") return { status: "fallback", reason: `模型复核的输出达到上限（${REVIEW_MAX_TOKENS} token，多为思考占满），没有给出结论，沿用规则结论`, ...meta };
    if (!found) return { status: "fallback", reason: "模型复核没有给出可解析的结论，沿用规则结论", ...meta };
    return { status: "ok", verdict: found.verdict, label: LABEL[found.verdict], reason: found.reason, claims: found.claims, ...meta };
  } catch (problem) {
    const timedOut = ac.signal.aborted;
    return { status: "fallback", reason: `模型复核失败，沿用规则结论：${String((problem as Error)?.message ?? problem).slice(0, 200)}`, at, modelKey, ...(timedOut ? {} : { retry: true }) };
  } finally { clearTimeout(timer); }
}

export function cachedModelReview(home: string, role: string, session: string, turn: number, modelKey: string): ModelReview | undefined {
  try {
    const hit = (JSON.parse(readFileSync(cachePath(home, role, session), "utf8")) as Record<string, ModelReview>)[String(turn)];
    return hit?.modelKey === modelKey ? hit : undefined;
  } catch { return undefined; }
}

export function cacheModelReview(home: string, role: string, session: string, turn: number, result: ModelReview): void {
  const path = cachePath(home, role, session);
  let all: Record<string, ModelReview> = {};
  try { all = JSON.parse(readFileSync(path, "utf8")); } catch { /* first one */ }
  mkdirSync(dirname(path), { recursive: true });
  writeJsonAtomic(path, { ...all, [String(turn)]: result });
}
