/*
 * iter-1203 P0-4：群聊里给某个角色成员单独指定算力（渠道 / 账号 / 模型），走线程执行选择的现有通道（kind:"pool"）。
 * 只列出这个角色自己能用的账号（/api/execution-options/:role），所以不会超出角色的设置；服务端还会再校验一次。
 * 不设置 = 跟随角色。
 */
import React, { useEffect, useState } from "react";
import { apiFetch } from "../../lib/api.ts";
import { PoolAccountOptions, type PoolAccountOption } from "../../components/compute/PoolAccountOptions.tsx";
import { InlineBanner } from "../../components/InlineFeedback.tsx";

type MemberComputeSelection = { kind: "pool"; providerId: string; accountId?: string; model: string };

export function memberComputeLabel(sel: MemberComputeSelection | undefined, accounts: PoolAccountOption[] = []): string {
  if (!sel) return "跟随角色";
  const account = sel.accountId ? accounts.find((a) => a.providerId === sel.providerId && a.accountId === sel.accountId)?.label ?? sel.accountId : undefined;
  const provider = accounts.find((a) => a.providerId === sel.providerId)?.providerLabel ?? sel.providerId;
  return [provider, account, sel.model].filter(Boolean).join(" · ");
}

/** The 「本会话算力：…」 line under a member, with channel / key names (ids only while the names load). */
export function MemberComputeMeta({ roleId, sel }: { roleId: string; sel: MemberComputeSelection }) {
  const [accounts, setAccounts] = useState<PoolAccountOption[]>([]);
  useEffect(() => {
    let live = true;
    void apiFetch<{ accounts: PoolAccountOption[] }>(`/api/execution-options/${encodeURIComponent(roleId)}`)
      .then((r) => { if (live && Array.isArray(r?.accounts)) setAccounts(r.accounts); }).catch(() => {});
    return () => { live = false; };
  }, [roleId, sel.providerId, sel.accountId]);
  return <>本会话算力：{memberComputeLabel(sel, accounts)}</>;
}

export function RoomMemberCompute({ roomId, roleId, roleName, current, onSaved }: {
  roomId: string; roleId: string; roleName: string; current?: MemberComputeSelection; onSaved: () => void;
}) {
  const [accounts, setAccounts] = useState<PoolAccountOption[]>([]);
  const [provider, setProvider] = useState(current?.providerId ?? "");
  const [accountId, setAccountId] = useState(current?.accountId ?? "");
  const [model, setModel] = useState(current?.model ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    void apiFetch<{ accounts: PoolAccountOption[] }>(`/api/execution-options/${encodeURIComponent(roleId)}`)
      .then((r) => { if (live) setAccounts(Array.isArray(r?.accounts) ? r.accounts : []); })
      .catch((problem: Error) => { if (live) setError(problem.message); });
    return () => { live = false; };
  }, [roleId]);

  const providers = [...new Map(accounts.map((a) => [a.providerId, a.providerLabel ?? a.providerId])).entries()];
  const ofProvider = accounts.filter((a) => a.providerId === provider);
  const models = [...new Set(ofProvider.filter((a) => !accountId || a.accountId === accountId).flatMap((a) => a.models))];

  async function save(selection: MemberComputeSelection | null) {
    setBusy(true); setError("");
    try {
      await apiFetch(`/api/rooms/${encodeURIComponent(roomId)}`, { method: "PATCH", body: JSON.stringify({ memberCompute: { [roleId]: selection } }) });
      onSaved();
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "保存失败");
    } finally { setBusy(false); }
  }

  return <div className="grid gap-1.5 text-xs" data-testid={`room-member-compute-${roleId}`}>
    <select className="crane-select" aria-label={`${roleName} 本会话渠道`} value={provider}
      onChange={(e) => { setProvider(e.target.value); setAccountId(""); setModel(accounts.find((a) => a.providerId === e.target.value)?.models[0] ?? ""); }}>
      <option value="">跟随角色设置</option>
      {providers.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
    </select>
    {provider && <div className="grid grid-cols-2 gap-1.5">
      <select className="crane-select" aria-label={`${roleName} 本会话账号`} value={accountId}
        onChange={(e) => { setAccountId(e.target.value); setModel(ofProvider.find((a) => !e.target.value || a.accountId === e.target.value)?.models[0] ?? ""); }}>
        <option value="">渠道内自动调度</option>
        <PoolAccountOptions accounts={ofProvider} />
      </select>
      <select className="crane-select" aria-label={`${roleName} 本会话模型`} value={model} onChange={(e) => setModel(e.target.value)}>
        {!model && <option value="">选择模型</option>}
        {[...new Set([model, ...models].filter(Boolean))].map((m) => <option key={m} value={m}>{m}</option>)}
      </select>
    </div>}
    <div className="flex flex-wrap items-center gap-1.5">
      <button type="button" className="crane-pill-primary" disabled={busy || (Boolean(provider) && !model)}
        onClick={() => void save(provider ? { kind: "pool", providerId: provider, ...(accountId ? { accountId } : {}), model } : null)}>
        保存本会话算力
      </button>
      {current && <button type="button" className="crane-pill-ghost" disabled={busy} onClick={() => void save(null)}>恢复跟随角色</button>}
    </div>
    <InlineBanner tone="error" message={error} onDismiss={() => setError("")} dense />
  </div>;
}
