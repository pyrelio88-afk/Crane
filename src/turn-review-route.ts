/**
 * iter-1203 补漏 B — HTTP side of the 审查器 (server.ts only routes here).
 *  GET  /api/roles/:rid/sessions/:sid/review?turn=N   rule review; with the model layer on and a rule 未核验/存疑, plus
 *                                                     `model` (the cached or fresh model pass) and the merged verdict.
 *  GET|PUT /api/reviewer                              the reviewer settings (model layer on/off, review model, timeout).
 * The model pass goes through the role's own pool (usage → ledger with the session id); with no review model set it uses
 * the session's execution (provider/account/model) or the role's model. The request carries no tools.
 */
import type { Crane } from "./engine.ts";
import { turnReviewReply } from "./turn-review.ts";
import {
  cacheModelReview, cachedModelReview, mergedVerdict, readReviewerSettings, reviewInput, runModelReview, saveReviewerSettings, type ModelReview,
} from "./turn-review-model.ts";

const LABEL = { verified: "已核验", unverified: "未核验", doubtful: "存疑" } as const;
const inflight = new Map<string, Promise<ModelReview>>();

export function reviewerSettingsRoute(crane: Crane, method: string, body: unknown): { status: number; body: unknown } {
  if (method === "GET") return { status: 200, body: readReviewerSettings(crane.home) };
  try {
    const saved = saveReviewerSettings(crane.home, body);
    crane.audit.append("reviewer_settings_updated", { modelReview: saved.modelReview, model: saved.model ?? null, timeoutMs: saved.timeoutMs });
    return { status: 200, body: saved };
  }
  catch (problem) { return { status: (problem as { status?: number }).status ?? 500, body: { error: (problem as Error).message } }; }
}

export async function turnReviewRoute(crane: Crane, rid: string, sid: string, rawTurn: string | null): Promise<{ status: number; body: unknown }> {
  if (!crane.hasSession(rid, sid)) return { status: 404, body: { error: "no finished turn" } }; // BX-S09: never cache an unknown id
  const events = crane.session(rid, sid).since(0);
  const reply = turnReviewReply(events, rawTurn);
  if (reply.status !== 200) return reply;
  const rule = reply.body as Parameters<typeof reviewInput>[1];
  const settings = readReviewerSettings(crane.home);
  if (!settings.modelReview || rule.verdict === "verified") return reply;

  const runtime = crane.getThreadRuntime(rid, sid);
  const execution = !settings.model && runtime.execution?.kind === "pool" ? runtime.execution : undefined;
  const alias = settings.model ?? execution?.model ?? runtime.model;
  const modelKey = execution ? `execution:${execution.providerId}:${execution.accountId ?? "*"}:${alias}` : `model:${alias ?? ""}`;
  const key = `${rid}\0${sid}\0${rule.turn}\0${modelKey}`;
  let model = cachedModelReview(crane.home, rid, sid, rule.turn, modelKey);
  if (!model) {
    let pending = inflight.get(key);
    if (!pending) {
      const pool = crane.agent(rid).pool;
      pending = runModelReview(reviewInput(events, rule), async (req) => {
        let accountId: string | undefined;
        const out = await pool.complete(req, { ...(execution ? { execution } : { model: alias }), session: sid, affinity: "off", onPick: (a) => { accountId = a; } });
        return { text: out.text, servedModel: out.servedModel, accountId, usage: out.usage && { input: out.usage.input, output: out.usage.output }, stop: out.stop };
      }, settings, modelKey).then((result) => {
        if (!result.retry) cacheModelReview(crane.home, rid, sid, rule.turn, result);
        return result;
      }).finally(() => inflight.delete(key));
      inflight.set(key, pending);
    }
    model = await pending;
  }
  const verdict = mergedVerdict(rule.verdict, model, rule.evidence);
  return { status: 200, body: { ...rule, ruleVerdict: rule.verdict, verdict, label: LABEL[verdict], model } };
}
