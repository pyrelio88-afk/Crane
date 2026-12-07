/*
 * iter-1203：云栖台算力页的小块组件，从 QuotaConsoleModal 拆出（行数棘轮）：
 *  - KeyRoleOnlySelect：一把 Key「仅给某个角色」（VaultKey.only）；
 *  - LoginAccountsSection：登录账号（订阅 / OAuth）分区，与 API 渠道分开；
 *  - AutoPickMemberList：路由组（转移链）成员，每个成员可钉住一把 Key 或一个登录账号。
 */
import React, { useEffect, useState, type ReactNode } from "react";
import { LogIn, X } from "../Icons.tsx";
import { apiFetch } from "../../lib/api.ts";
import { channelCredentials } from "../../lib/pool-credential.ts";

type RoleRef = { id: string; name: string };

/** Roles for the 仅给角色 select (fetched once per channel drawer). */
export function useRoleList(): RoleRef[] {
  const [roleList, setRoleList] = useState<RoleRef[]>([]);
  useEffect(() => {
    let live = true;
    void apiFetch<RoleRef[]>("/api/roles")
      .then((list) => { if (live && Array.isArray(list)) setRoleList(list.filter((r) => r && typeof r.id === "string")); })
      .catch(() => {});
    return () => { live = false; };
  }, []);
  return roleList;
}

export function KeyRoleOnlySelect({ keyLabel, only, roles, disabled, onChange }: {
  keyLabel: string; only: unknown; roles: RoleRef[]; disabled: boolean; onChange: (only: string | null) => void;
}) {
  const pinned = typeof only === "string" ? only : "";
  const options = [...roles, ...(pinned && !roles.some((r) => r.id === pinned) ? [{ id: pinned, name: pinned }] : [])];
  return (
    <select className="crane-field h-7 w-auto py-0 text-[11px]" aria-label={`密钥 ${keyLabel} 仅给角色`}
      title="只给某个角色用：其他角色、本地网关和 Bot 都看不到这把 Key" disabled={disabled} value={pinned}
      onChange={(e) => onChange(e.target.value || null)}>
      <option value="">所有角色</option>
      {options.map((r) => <option key={r.id} value={r.id}>仅 {r.name || r.id}</option>)}
    </select>
  );
}

export function LoginAccountsSection({ count, onOpenCli, children }: { count: number; onOpenCli: () => void; children: ReactNode }) {
  return (
    <div className="crane-section-card space-y-3.5" data-testid="compute-login-accounts">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <LogIn className="text-[var(--fg-2)]" />
          <h3 className="text-[14px] font-semibold tracking-[-0.01em] text-[var(--fg)]">登录账号</h3>
          <span className="rounded-full bg-[var(--cr-fill)] px-2 py-0.5 text-[10px] text-[var(--fg-2)]">订阅 / OAuth</span>
        </div>
        <button type="button" className="text-[12px] text-[var(--fg-2)] underline-offset-2 hover:text-[var(--fg)] hover:underline" onClick={onOpenCli}>
          CLI 订阅账号见「CLI 与额度」
        </button>
      </div>
      {count ? (
        <div className="space-y-3">{children}</div>
      ) : (
        <p className="text-[12px] text-[var(--fg-3)]">还没有登录账号。用 ChatGPT 登录或导入插件账号后会出现在这里；按量付费的 Key 在上面的「API 渠道」。</p>
      )}
    </div>
  );
}

type AutoPickMember = { providerId: string; model: string; priority?: number; credentialId?: string };

export function AutoPickMemberList<T extends AutoPickMember>({ members, providers, onChange }: {
  members: T[]; providers: any[]; onChange: (next: T[]) => void;
}) {
  return (
    <ol className="space-y-1.5" aria-label="转移链成员">
      {members.map((c, idx) => {
        const prov = providers.find((p: any) => p.id === c.providerId);
        const creds = channelCredentials(prov);
        const gone = Boolean(c.credentialId && !creds.apiKeys.some((k) => k.id === c.credentialId) && !creds.logins.some((a) => a.id === c.credentialId));
        return (
          <li key={`${c.providerId}:${c.model}:${idx}`} data-testid={`autopick-member-${idx}`}
            className="flex flex-wrap items-center gap-2 rounded-[var(--radius-sm)] bg-[var(--cr-fill)] px-3 py-1.5">
            <span className="font-mono text-[11px] text-[var(--fg)]">{idx + 1}. {c.providerId}/{c.model}</span>
            <select aria-label={`成员 ${idx + 1} 账号`} title="钉住某把 Key 或某个登录账号：它失败时只走下一个成员，不换同渠道的其他 Key"
              value={c.credentialId ?? ""} className="crane-select h-7 w-auto text-[11px]"
              onChange={(e) => {
                const credentialId = e.target.value || undefined;
                onChange(members.map((x, i) => (i === idx ? { ...x, credentialId } : x)));
              }}>
              <option value="">任意账号</option>
              {creds.apiKeys.length > 0 && <optgroup label="API Key">{creds.apiKeys.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}</optgroup>}
              {creds.logins.length > 0 && <optgroup label="登录账号">{creds.logins.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}</optgroup>}
              {gone && <option value={c.credentialId}>已删除的凭据（不会改用其他 Key）</option>}
            </select>
            <button type="button" aria-label={`移除成员 ${idx + 1}`} className="ml-auto inline-flex items-center text-[var(--fg-3)] hover:text-[var(--fg)]"
              onClick={() => onChange(members.filter((_, i) => i !== idx))}>
              <X aria-hidden />
            </button>
          </li>
        );
      })}
    </ol>
  );
}
