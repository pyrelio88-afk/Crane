import React, { useEffect, useState } from "react";
import { apiFetch } from "../lib/api.ts";
import { Button } from "./ui/Button.tsx";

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
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let live = true;
    setError(null);
    void apiFetch<ReviewerSettingsValue>("/api/reviewer")
      .then((v) => { if (live && v) { setValue(v); setModel(v.model ?? ""); } })
      .catch(() => { if (live) setError("无法读取审查设置。"); });
    return () => { live = false; };
  }, [attempt]);
  const save = (patch: Partial<Omit<ReviewerSettingsValue, "model">> & { model?: string | null }) => {
    setError(null);
    void apiFetch<ReviewerSettingsValue>("/api/reviewer", { method: "PUT", body: JSON.stringify(patch) })
      .then((v) => { if (v) { setValue(v); setModel(v.model ?? ""); } })
      .catch((err: Error) => setError(err?.message || "保存失败"));
  };
  if (!value) return <section className="crane-section-card space-y-2 text-xs" data-testid="reviewer-settings">
    <h3 className="text-[14px] font-semibold">审查器</h3>
    {error ? <div className="flex flex-wrap items-center gap-2">
      <span role="alert" className="text-[var(--cr-err)]">{error}</span>
      <Button size="sm" onClick={() => retry((n) => n + 1)}>重试</Button>
    </div> : <p role="status" className="text-[var(--fg-2)]">正在读取审查设置…</p>}
  </section>;
  return (
    <section className="crane-section-card space-y-3 text-xs" data-testid="reviewer-settings">
      <h3 className="text-[14px] font-semibold tracking-[-0.01em] text-[var(--fg)]">审查器</h3>
      <label className="flex items-center gap-2 text-[var(--fg)]">
        <input type="checkbox" checked={value.modelReview} onChange={(e) => save({ modelReview: e.target.checked })} />
        <span>规则判为未核验 / 存疑时，用模型复核</span>
        <span className="sr-only">，计入该会话用量</span>
      </label>
      <p className="text-[var(--fg-2)]">复核用量计入该会话。</p>
      {value.modelReview && <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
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
      </div>}
      <details className="text-[var(--fg-2)]">
        <summary className="cursor-pointer">复核范围</summary>
        <p className="pt-2">每轮只读复核一次，不带任何工具，不写文件、不执行命令。模型不会把「存疑」改为「已核验」；超时或失败沿用规则结论。结果与理由在徽标详情里。</p>
      </details>
      {error ? <p role="alert" className="text-[var(--cr-err)]">{error}</p> : null}
    </section>
  );
}
