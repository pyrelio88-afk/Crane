import React, { useEffect, useState } from "react";
import { apiFetch } from "../lib/api.ts";

/** Core's reviewer settings (src/turn-review-model.ts): the model layer is off unless turned on here. */
interface ReviewerSettingsValue { modelReview: boolean; model?: string; timeoutMs: number }

/**
 * iter-1203 补漏 B · 设置 → 审查器: turns on the model pass that re-checks a turn the rules left 未核验 / 存疑. It is read-only
 * (no tools), runs at most once per turn, falls back to the rule verdict on timeout or error, and its tokens count as usage.
 */
export function ReviewerSettings() {
  const [value, setValue] = useState<ReviewerSettingsValue | null>(null);
  const [model, setModel] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void apiFetch<ReviewerSettingsValue>("/api/reviewer").then((v) => { if (live && v) { setValue(v); setModel(v.model ?? ""); } }).catch(() => {});
    return () => { live = false; };
  }, []);
  const save = (patch: Partial<Omit<ReviewerSettingsValue, "model">> & { model?: string | null }) => {
    setError(null);
    void apiFetch<ReviewerSettingsValue>("/api/reviewer", { method: "PUT", body: JSON.stringify(patch) })
      .then((v) => { if (v) { setValue(v); setModel(v.model ?? ""); } })
      .catch((err: Error) => setError(err?.message || "保存失败"));
  };
  if (!value) return null;
  return (
    <section className="crane-section-card space-y-3 text-xs" data-testid="reviewer-settings">
      <h3 className="text-[14px] font-semibold tracking-[-0.01em] text-[var(--fg)]">审查器</h3>
      <p className="text-[var(--fg-2)]">每个 Code 回合结束后，审查器先按规则只读核对回复里的完成声明。开启模型复核后，规则判为「未核验」或「存疑」的回合会再交给模型只读复核一次（不带任何工具，不写文件、不执行命令），结论与理由显示在徽标详情里；模型不能把「存疑」改成「已核验」。超时或失败时沿用规则结论。复核会产生用量，计入该会话。</p>
      <label className="inline-flex items-center gap-2 text-[var(--fg)]">
        <input type="checkbox" checked={value.modelReview} onChange={(e) => save({ modelReview: e.target.checked })} />
        <span>规则判为未核验 / 存疑时，用模型复核</span>
      </label>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="mb-1.5 block font-medium text-[var(--fg-2)]">审查模型</span>
          <input className="crane-field" value={model} placeholder="留空 = 使用该会话自己的模型" disabled={!value.modelReview}
            onChange={(e) => setModel(e.target.value)} onBlur={() => { if (model.trim() !== (value.model ?? "")) save({ model: model.trim() || null }); }} />
        </label>
        <label className="block">
          <span className="mb-1.5 block font-medium text-[var(--fg-2)]">超时（秒）</span>
          <input className="crane-field" type="number" min={5} max={120} value={Math.round(value.timeoutMs / 1000)} disabled={!value.modelReview}
            onChange={(e) => { const s = Number(e.target.value); if (Number.isInteger(s) && s >= 5 && s <= 120) save({ timeoutMs: s * 1000 }); }} />
        </label>
      </div>
      {error ? <p role="alert" className="text-[var(--cr-err)]">{error}</p> : null}
    </section>
  );
}
