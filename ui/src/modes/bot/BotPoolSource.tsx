// iter-1203 P0-3: Bot 凭据来源「号池」——只列出已对这个 Bot 放行的渠道，可选具体 Key / 登录账号 / 模型；
// 未放行的渠道逐个放行；Bot 专用 Key 可（确认后）迁入号池。从 BotWorkbench 拆出。
import React, { useEffect, useState } from "react";
import { apiFetch } from "../../lib/api.ts";
import { ConfirmActionButton } from "../../components/InlineFeedback.tsx";

interface BotPoolOptions {
  providers: Array<{ id: string; name: string; defaultModel?: string; models: string[]; keys: Array<{ id: string; name: string; hint?: string; enabled?: boolean }>; accounts: Array<{ id: string; name: string; plan?: string; enabled?: boolean }> }>;
  closed: Array<{ id: string; name: string }>;
}

export interface BotPoolSelection { provider: string; credential: string; model: string }

export function poolOf(b: { runtimeBinding?: { poolProvider?: string; poolCredential?: string; poolModel?: string } }): BotPoolSelection {
  return { provider: b.runtimeBinding?.poolProvider ?? "", credential: b.runtimeBinding?.poolCredential ?? "", model: b.runtimeBinding?.poolModel ?? "" };
}

interface Feedback { onError: (message: string) => void; onNotice: (message: string) => void }

export function BotPoolSource({ botId, value, onChange, busy, setBusy, onError, onNotice }: {
  botId: string; value: BotPoolSelection; onChange: (next: BotPoolSelection) => void;
  busy: boolean; setBusy: (busy: boolean) => void;
} & Feedback) {
  const [poolOptions, setPoolOptions] = useState<BotPoolOptions | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    void apiFetch<BotPoolOptions>(`/api/bots/${encodeURIComponent(botId)}/pool-options`)
      .then((res) => { if (active && res && Array.isArray(res.providers)) setPoolOptions({ providers: res.providers, closed: Array.isArray(res.closed) ? res.closed : [] }); })
      .catch(() => { if (active) setPoolOptions({ providers: [], closed: [] }); });
    return () => { active = false; };
  }, [botId, revision]);

  async function openChannel(providerId: string) {
    setBusy(true); onError(""); onNotice("");
    try {
      await apiFetch(`/api/pool/${encodeURIComponent(providerId)}/bots`, { method: "POST", body: JSON.stringify({ botId, allow: true }) });
      onChange({ ...value, provider: providerId, credential: "" });
      setRevision((n) => n + 1);
      onNotice("已对这个 Bot 放行该渠道");
    } catch (problem) {
      onError(problem instanceof Error ? problem.message : "放行失败");
    } finally {
      setBusy(false);
    }
  }

  const { provider: poolProvider, credential: poolCredential, model: poolModel } = value;
  const opened = poolOptions?.providers ?? [];
  const chosen = opened.find((p) => p.id === poolProvider);
  const models = chosen ? chosen.models : [];
  const credGone = Boolean(poolCredential && chosen && !chosen.keys.some((k) => k.id === poolCredential) && !chosen.accounts.some((a) => a.id === poolCredential));
  return (
    <div className="grid gap-1.5" data-testid="bot-pool-source">
      <select className="crane-select" aria-label="检查器号池渠道" value={poolProvider}
        onChange={(e) => onChange({ provider: e.target.value, credential: "", model: "" })}>
        <option value="">{opened.length ? "选择已放行的渠道" : "还没有渠道对这个 Bot 放行"}</option>
        {opened.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      <div className="grid grid-cols-2 gap-1.5">
        <select className="crane-select" aria-label="检查器号池账号" value={poolCredential} disabled={!chosen} onChange={(e) => onChange({ ...value, credential: e.target.value })}>
          <option value="">渠道内任意 Key / 账号</option>
          {chosen && chosen.keys.length > 0 && <optgroup label="API Key">
            {chosen.keys.map((k) => <option key={k.id} value={k.id}>{k.name}{k.hint ? ` ···${k.hint}` : ""}{k.enabled === false ? "（已停用）" : ""}</option>)}
          </optgroup>}
          {chosen && chosen.accounts.length > 0 && <optgroup label="登录账号">
            {chosen.accounts.map((a) => <option key={a.id} value={a.id}>{a.name}{a.plan ? ` · ${a.plan}` : ""}</option>)}
          </optgroup>}
          {credGone && <option value={poolCredential}>已删除的凭据（不会改用其他 Key）</option>}
        </select>
        <select className="crane-select" aria-label="检查器号池模型" value={poolModel} disabled={!chosen} onChange={(e) => onChange({ ...value, model: e.target.value })}>
          <option value="">{chosen?.defaultModel ? `渠道默认（${chosen.defaultModel}）` : "渠道默认模型"}</option>
          {models.map((m) => <option key={m} value={m}>{m}</option>)}
        </select>
      </div>
      {poolOptions && poolOptions.closed.length > 0 && (
        <div className="space-y-1">
          <p className="text-[11px] text-[var(--fg-3)]">号池渠道默认不对 Bot 开放，需要逐个放行：</p>
          <div className="flex flex-wrap gap-1">
            {poolOptions.closed.map((p) => (
              <button key={p.id} type="button" className="crane-secondary crane-btn-sm" disabled={busy}
                aria-label={`对此 Bot 放行 ${p.name}`} onClick={() => void openChannel(p.id)}>
                放行 {p.name}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function MoveBotKeyToPool({ botId, onChanged, onError, onNotice }: { botId: string; onChanged: () => void } & Feedback) {
  async function moveKeyToPool() {
    onError(""); onNotice("");
    try {
      await apiFetch(`/api/bots/${encodeURIComponent(botId)}/move-api-key-to-pool`, { method: "POST", body: JSON.stringify({ confirm: true }) });
      onNotice("已把 Bot 专用 Key 迁入号池，并改为使用号池里的这把 Key");
      onChanged();
    } catch (problem) {
      onError(problem instanceof Error ? problem.message : "迁入号池失败");
    }
  }
  return (
    <div className="flex items-center gap-1.5">
      <span className="text-[11px] text-[var(--fg-3)]">迁入后这把 Key 在号池里统一管理（冷却、用量），只对这个 Bot 放行。</span>
      <ConfirmActionButton ariaLabel="把 Bot 专用 Key 迁入号池" confirmLabel="确认迁入" confirmLook={{ variant: "secondary", size: "sm" }}
        look={{ variant: "secondary", size: "sm" }} onConfirm={() => moveKeyToPool()}>
        迁入号池
      </ConfirmActionButton>
    </div>
  );
}
