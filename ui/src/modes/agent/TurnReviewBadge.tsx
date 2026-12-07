import React, { useEffect, useState } from "react";
import { apiFetch } from "../../lib/api.ts";

/** What Core's 审查器 returns for one finished turn (src/turn-review.ts). */
interface TurnReviewResult {
  turn: number;
  verdict: "verified" | "unverified" | "doubtful";
  label: "已核验" | "未核验" | "存疑";
  notes: string[];
  evidence: { filesChanged: string[]; testRuns: Array<{ command: string; ok: boolean }> };
  /** Present when the model layer (设置 → 审查器) re-checked a rule 未核验 / 存疑; `verdict` is then the merged one. */
  ruleVerdict?: "verified" | "unverified" | "doubtful";
  model?: {
    status: "ok" | "fallback" | "skipped"; verdict?: string; label?: string; reason: string; model?: string;
    claims?: Array<{ claim: string; status: "backed" | "missing" | "failed"; reason: string }>;
  };
}

const RULE_LABEL = { verified: "已核验", unverified: "未核验", doubtful: "存疑" } as const;
const CLAIM_LABEL = { backed: "有证据", missing: "缺证据", failed: "与证据矛盾" } as const;

/** The model pass, as lines for the badge detail: verdict and reason, then one line per claim it checked. */
function modelLines(review: TurnReviewResult): string[] {
  const m = review.model;
  if (!m) return [];
  if (m.status !== "ok") return [`模型复核未采用：${m.reason}`];
  return [
    `模型复核${m.model ? `（${m.model}，只读）` : "（只读）"}：${m.label ?? m.verdict} — ${m.reason}`,
    ...(m.claims ?? []).map((c) => `· ${c.claim}：${CLAIM_LABEL[c.status]}${c.reason ? `（${c.reason}）` : ""}`),
    review.ruleVerdict && review.ruleVerdict !== review.verdict ? `规则结论：${RULE_LABEL[review.ruleVerdict]}` : "",
  ];
}

/**
 * iter-1203 · 审查器: the independent read-only check of a finished turn, shown on its final reply. It asks Core once per
 * turn (GET …/review?turn=N); the title lists what was checked. Nothing shows while it loads or when the turn has no
 * review (an old log, a turn still running). With the model layer on, the detail adds the model's verdict, reason and
 * per-claim findings (or why it fell back to the rule verdict).
 */
export function TurnReviewBadge({ roleId, sessionId, turn }: { roleId: string; sessionId: string; turn: number }) {
  const [review, setReview] = useState<TurnReviewResult | null>(null);
  useEffect(() => {
    let live = true;
    const path = `/api/roles/${encodeURIComponent(roleId)}/sessions/${encodeURIComponent(sessionId)}/review?turn=${turn}`;
    void apiFetch<TurnReviewResult>(path).then((value) => { if (live) setReview(value); }).catch(() => {});
    return () => { live = false; };
  }, [roleId, sessionId, turn]);
  if (!review) return null;
  const detail = [
    `审查器（只读，独立于执行者）：${review.label}`,
    ...review.notes,
    ...modelLines(review),
    review.evidence.filesChanged.length ? `写入的文件：${review.evidence.filesChanged.join("、")}` : "",
    ...review.evidence.testRuns.map((run) => `测试：${run.command} → ${run.ok ? "通过" : "失败"}`),
  ].filter(Boolean).join("\n");
  return <span className="crane-turn-review" data-verdict={review.verdict} data-model-review={review.model?.status} data-testid="turn-review" title={detail} aria-label={detail}>{review.label}</span>;
}
