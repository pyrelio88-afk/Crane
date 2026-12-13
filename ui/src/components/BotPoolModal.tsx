import React, { useEffect, useMemo, useRef, useState } from "react";
import { ExternalLink, KeyRound, LogIn, RefreshCw, ShieldOff, Import, Route } from "./Icons.tsx";
import { Dialog } from "./ui/Dialog.tsx";
import { VendorBrandIcon } from "./BrandIcons.tsx";
import { InlineBanner } from "./InlineFeedback.tsx";
import { apiFetch } from "../lib/api.ts";
import { ADD_BOT_EVENT } from "../lib/nav-slots.ts";
import { useAppStore } from "../store/app-store.ts";
import {
  STATUS_COPY, cancelPlatformLogin, completePlatformLogin, declinePlatformLogin, pasteCredential, signInPlatformAccount,
  type BotAccountItem, type BotPlatformItem, type PlatformLoginDriver,
} from "../lib/bot-pool.ts";
import { useBotAccounts } from "../store/use-bot-accounts.ts";
import { shortAgo } from "../lib/time.ts";
import type { BotComputeCapabilities } from "../lib/types/bot.ts";
import { Button, IconButton } from "./ui/Button.tsx";
import { EmptyState } from "./ui/EmptyState.tsx";
import { Skeleton } from "./ui/Skeleton.tsx";

interface BotArkImportResult {
  bothubDir?: string | null;
  sourceFound?: boolean;
  accountsFound?: number;
  botPoolAdded?: number;
  importedBots?: unknown[];
  updatedBots?: unknown[];
  importedRooms?: unknown[];
  importedMessages?: number;
}

/**
 * Bot pool panel (Bot mode). A read-only overview of the user's own platform accounts:
 * status, quota, bound proxy/IP and which bot each belongs to, plus adding an account via the
 * platform's own login. It is NOT the Code pool: no routing, no rotation, no CLI/API accounts.
 */
export function BotPoolModal({ driver }: { driver?: PlatformLoginDriver } = {}) {
  const open = useAppStore((s) => s.botPoolOpen);
  const setModal = useAppStore((s) => s.setModal);
  const { data, loadError, refreshing, load } = useBotAccounts(open);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [adding, setAdding] = useState(false);
  const [reconnecting, setReconnecting] = useState<string | null>(null);
  const [computeCaps, setComputeCaps] = useState<BotComputeCapabilities | null>(null);
  const [capsError, setCapsError] = useState(false);
  const [capsAttempt, retryCaps] = useState(0);
  const retryTrigger = useRef<HTMLButtonElement>(null);
  const loginTrigger = useRef<HTMLButtonElement>(null);
  const refreshTrigger = useRef<HTMLButtonElement>(null);
  const focusAfterLoad = useRef(false);

  useEffect(() => {
    if (refreshing || !focusAfterLoad.current) return;
    focusAfterLoad.current = false;
    if (document.activeElement === document.body) {
      (retryTrigger.current ?? loginTrigger.current ?? refreshTrigger.current)?.focus();
    }
  }, [data, loadError, refreshing]);

  useEffect(() => {
    if (!open) {
      setAdding(false); setReconnecting(null); setError(""); setNotice("");
      focusAfterLoad.current = false;
      return;
    }
    let active = true;
    setComputeCaps(null);
    setCapsError(false);
    void apiFetch<BotComputeCapabilities>("/api/bot-compute/capabilities", { signal: AbortSignal.timeout(15_000) })
      .then((caps) => {
        if (!active) return;
        if (Array.isArray(caps?.clis)) setComputeCaps(caps);
        else setCapsError(true);
      })
      .catch(() => { if (active) setCapsError(true); });
    return () => { active = false; };
  }, [open, capsAttempt]);

  const groups = useMemo(() => {
    const map = new Map<string, BotAccountItem[]>();
    for (const a of data?.accounts ?? []) map.set(a.platformId, [...(map.get(a.platformId) ?? []), a]);
    return [...map.entries()];
  }, [data]);
  const platformName = (id: string) => data?.platforms.find((p) => p.id === id)?.name ?? id;

  async function importBotArk() {
    setBusy(true); setError(""); setNotice("");
    try {
      const res = await apiFetch<BotArkImportResult>("/api/bots/import-botark", {
        method: "POST", body: JSON.stringify({ includeDirectories: false }),
      });
      const imported = res.importedBots?.length ?? 0;
      const accounts = res.accountsFound ?? 0;
      const found = res.sourceFound ?? Boolean(res.bothubDir || accounts || imported || res.importedRooms?.length);
      if (!found) {
        setError("在本机未找到 BotArk 数据。请先在 BotArk 打开要迁移的工作台，然后重试。");
        return;
      }
      const updated = res.updatedBots?.length ?? 0;
      const rooms = res.importedRooms?.length ?? 0;
      const messages = res.importedMessages ?? 0;
      const details = [imported ? `新增 ${imported} 个 Bot` : "", updated ? `更新 ${updated} 个 Bot` : "",
        rooms ? `迁移 ${rooms} 个协作室` : "", messages ? `导入 ${messages} 条历史消息` : ""].filter(Boolean);
      setNotice(`找到 ${accounts} 个平台账号，新增 ${res.botPoolAdded ?? 0} 个。${details.length ? `${details.join("，")}。` : "没有新的 Bot 或历史消息。"}`);
      useAppStore.getState().refreshWorkspace();
      await load();
    } catch (err: any) { setError(err?.message || "导入 BotArk 失败"); }
    finally { setBusy(false); }
  }

  const summary = data?.summary;
  const hasAccounts = groups.length > 0;
  const retry = <Button ref={retryTrigger} size="sm" loading={refreshing} onClick={() => {
    focusAfterLoad.current = true;
    void load();
  }}>重试</Button>;
  const actions = <div className="crane-botpool-actions flex flex-wrap items-center gap-2">
    {data?.platforms.length ? <Button size="sm" ref={loginTrigger} variant={adding ? "secondary" : "primary"}
      aria-expanded={adding} onClick={() => { setReconnecting(null); setAdding(!adding); }}>
      {!adding && <LogIn aria-hidden className="hidden sm:block" />}{adding ? "收起登录" : "登录平台账号"}
    </Button> : <span className="text-xs text-[var(--fg-2)]">暂无可登录的平台</span>}
    <Button size="sm" loading={busy} onClick={importBotArk}><Import aria-hidden className="hidden sm:block" />导入 BotArk</Button>
    {!loadError && <IconButton ref={refreshTrigger} aria-label="刷新账号列表" tooltip="刷新"
      aria-disabled={refreshing || undefined} aria-busy={refreshing || undefined} onClick={() => {
        if (refreshing) return;
        focusAfterLoad.current = true;
        void load();
      }}><RefreshCw className={refreshing ? "crane-spin" : undefined} aria-hidden /></IconButton>}
  </div>;

  return (
    <Dialog open={open} onClose={() => { setAdding(false); setReconnecting(null); setModal("botPoolOpen", false); }}
      title="Bot 算力舱 (Ctrl+U)" maxWidth="max-w-3xl">
      <div className="crane-botpool" data-testid="bot-pool">
        {loadError && hasAccounts && <InlineBanner tone="error" dense>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>刷新失败，显示上次结果：{loadError}</span>{retry}
          </div>
        </InlineBanner>}
        <InlineBanner tone="error" message={error} onDismiss={() => setError("")} dense />
        <InlineBanner tone="success" message={notice} onDismiss={() => setNotice("")} dense />
        {(hasAccounts || adding) && <div className="crane-botpool-summary" aria-label="Bot 算力舱概况">
          {summary && hasAccounts && (groups.length > 1 || summary.signedIn !== summary.totalAccounts || summary.withProxy > 0) && <>
            <Stat label="账号" value={summary.totalAccounts} />
            <Stat label="已登录" value={summary.signedIn} />
            {summary.withProxy > 0 && <Stat label="绑定代理" value={summary.withProxy} />}
          </>}
          <span className="flex-1" />
          {actions}
        </div>}
        {adding && data && <AddAccount platforms={data.platforms} driver={driver}
          onDone={(msg) => { setAdding(false); setNotice(msg); focusAfterLoad.current = true; void load(); }} onError={setError} />}
        {!data && !loadError ? (
          <div className="crane-botpool-loading" role="status" aria-live="polite" aria-label="正在读取账号">
            {[0, 1, 2].map((i) => <Skeleton key={i} height={52} />)}
          </div>
        ) : !hasAccounts && loadError ? (
          <EmptyState className="crane-botpool-empty-state" titleId="crane-botpool-error-title" title="账号列表没有读出来" actions={retry}>
            <details className="crane-botpool-error-detail">
              <summary>查看错误详情</summary>
              <code>{loadError}</code>
            </details>
          </EmptyState>
        ) : !hasAccounts ? (
          !adding && <EmptyState className="crane-botpool-empty-state" titleId="crane-botpool-empty-title"
            title="还没有平台登录账号" actions={actions} />
        ) : groups.map(([platformId, accounts]) => (
          <section key={platformId} className="crane-botpool-group" aria-label={platformName(platformId)}>
            <h3><VendorBrandIcon idOrName={platformId} size={15} framed={false} />{platformName(platformId)}<span className="crane-row-meta">{accounts.length}</span></h3>
            <ul role="list">
              {accounts.map((account) => {
                const active = reconnecting === account.id;
                const canReconnect = account.source === "botark" && (account.status === "unknown" || account.status === "expired");
                return <React.Fragment key={account.id}>
                  <AccountRow account={account} reconnecting={active} onNetwork={async (mode) => {
                    setError("");
                    try {
                      await apiFetch(`/api/bot-accounts/${encodeURIComponent(account.id)}/network`, { method: "PUT", body: JSON.stringify({ mode }) });
                      useAppStore.getState().refreshWorkspace();
                      await load();
                    } catch (err: any) { setError(err?.message || "保存网络方式失败"); }
                  }} onReconnect={canReconnect ? () => {
                    setAdding(false);
                    setError("");
                    setReconnecting(active ? null : account.id);
                  } : undefined} />
                  {active && data && <li><AddAccount platforms={data.platforms} existing={account} driver={driver}
                    onDone={(msg) => { setReconnecting(null); setNotice(msg); void load(); }} onError={setError} /></li>}
                </React.Fragment>;
              })}
            </ul>
          </section>
        ))}
        <div className="flex flex-wrap items-center justify-between gap-3 py-2 text-xs text-[var(--fg-2)]" data-testid="bot-compute-guide">
          <details className="min-w-0">
            <summary className="cursor-pointer py-1">Crane 角色（Agent 模式）</summary>
            {capsError ? <p role="alert">无法读取 CLI 状态。<Button size="sm" onClick={() => retryCaps((n) => n + 1)}>重新检查</Button></p>
              : !computeCaps ? <p role="status">正在检查 CLI…</p> : (
              <div className="flex flex-wrap items-center gap-2" data-testid="bot-pool-capabilities-strip">
                {computeCaps.clis.filter((c) => c.installed).map((c) => (
                  <span key={c.id} className="inline-flex items-center gap-1.5">
                    <VendorBrandIcon idOrName={c.id} size={14} framed={false} />
                    <span>{c.label} CLI 已安装</span>
                  </span>
                ))}
                <span className="inline-flex items-center gap-1.5">
                  <VendorBrandIcon idOrName="instabox" size={14} framed={false} />
                  <span>{computeCaps.instabox?.cliInstalled ? "InstaBox CLI 已安装" : "InstaBox CLI 待安装"}</span>
                </span>
              </div>
            )}
          </details>
          <Button
            variant="secondary" size="sm"
            onClick={() => {
              setModal("botPoolOpen", false);
              window.dispatchEvent(new CustomEvent(ADD_BOT_EVENT, { detail: { agentMode: true } }));
            }}
          >
            新建 Agent 角色
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return <span className="crane-botpool-stat">
    <b className="tabular-nums">{value}</b>{label}
  </span>;
}

function AccountRow({ account: a, reconnecting, onReconnect, onNetwork }: {
  account: BotAccountItem; reconnecting: boolean; onReconnect?: () => void; onNetwork?: (mode: "system" | "direct" | null) => Promise<void>;
}) {
  const [savingNet, setSavingNet] = useState(false);
  const quota = a.quota ? `${a.quota.label}${a.quota.remaining !== undefined ? ` ${a.quota.remaining}${a.quota.limit ? `/${a.quota.limit}` : ""}` : ""}` : "额度未知";
  return (
    <li className="crane-botpool-row" data-status={a.status}>
      <span className="crane-botpool-dot" aria-hidden />
      <span className="crane-botpool-identity min-w-0 flex-1">
        <span className="block truncate text-[13px] font-medium" title={a.displayName}>{a.displayName}{a.handle ? <span className="text-[var(--fg-2)]"> · {a.handle}</span> : null}</span>
        <span className="block truncate text-[11px] text-[var(--fg-2)]">
          {a.bots?.length ? `用于 ${a.bots.map((b) => b.name).join("、")}` : "未挂到 Bot"}
          {a.lastCheckedAt ? ` · ${shortAgo(a.lastCheckedAt)} 检查` : ""}
        </span>
      </span>
      <span className="crane-botpool-cell" title="额度">{quota}</span>
      {a.hasProxy || !onNetwork ? <span className="crane-botpool-cell" title={a.hasProxy ? "代理断开时该账号直接离线，不会用本机 IP" : "没有专用代理"}>
        {a.hasProxy ? <><Route aria-hidden />{a.proxyLabel}</> : <><ShieldOff aria-hidden />无专用代理</>}
      </span> : <label className="crane-botpool-cell crane-botpool-net" title="没有专用代理：这个账号的所有 Bot 与登录窗口共用这一种网络方式">
        <ShieldOff aria-hidden />
        <select className="crane-botpool-net-select" aria-label={`${a.displayName} 的网络方式`} disabled={savingNet} aria-busy={savingNet || undefined}
          value={a.networkMode ?? "default"} onChange={(event) => {
            const v = event.target.value;
            setSavingNet(true);
            void onNetwork(v === "system" || v === "direct" ? v : null).finally(() => setSavingNet(false));
          }}>
          <option value="default">跟随默认</option>
          <option value="system">跟随系统代理</option>
          <option value="direct">直连</option>
        </select>
      </label>}
      <span className="crane-botpool-status">{a.source === "botark" && a.status === "unknown" ? "需在 Crane 登录" : STATUS_COPY[a.status]}</span>
      {onReconnect && <Button size="sm" aria-expanded={reconnecting}
        aria-label={`在 Crane 登录 ${a.displayName}`} onClick={onReconnect}>登录</Button>}
    </li>
  );
}

function AddAccount({ platforms, existing, driver, onDone, onError }: {
  platforms: BotPlatformItem[]; existing?: BotAccountItem; driver?: PlatformLoginDriver; onDone: (msg: string) => void; onError: (msg: string) => void;
}) {
  const [platformId, setPlatformId] = useState(existing?.platformId ?? platforms[0]?.id ?? "grok");
  const [proxyUrl, setProxyUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [paste, setPaste] = useState<{ accountId: string; reason?: string; hopUrl?: string } | null>(null);
  const [confirmation, setConfirmation] = useState<{ account: BotAccountItem; isNew: boolean } | null>(null);
  const [pasteKind, setPasteKind] = useState<"token" | "cookie" | "json">("token");
  const [pasteValue, setPasteValue] = useState("");
  const platform = platforms.find((p) => p.id === platformId);
  useEffect(() => () => { if (paste) void cancelPlatformLogin(paste.accountId); }, [paste]);
  // Leaving the panel with an unconfirmed new reservation drops it, so it can never turn into a usable account later.
  const pendingConfirm = useRef<string | null>(null);
  pendingConfirm.current = confirmation?.isNew ? confirmation.account.id : null;
  useEffect(() => () => { if (pendingConfirm.current) void cancelPlatformLogin(pendingConfirm.current); }, []);

  async function start() {
    if (!platform) return;
    setBusy(true);
    try {
      const out = await signInPlatformAccount(platform, { accountId: existing?.id, accountLabel: existing?.displayName, proxyUrl: proxyUrl.trim() || undefined, driver });
      if (out.state === "confirm") setConfirmation({ account: out.account, isNew: out.isNew });
      else if (out.state === "needs-paste") {
        // IdP refused the embedded window: one hop to the system browser (never for a proxied account,
        // the browser would bypass its proxy), then paste the site's cookies back into this account only.
        if (out.signInRejected) setPasteKind("cookie");
        setPaste({ accountId: out.account.id, reason: out.reason, ...(out.signInRejected && out.allowBrowserHop !== false && !out.account.hasProxy && platform.url ? { hopUrl: platform.url } : {}) });
      }
      else if (out.state === "blocked") onError(out.reason);
      else onError("登录窗口已关闭，没有检测到登录");
    } catch (err: any) { onError(err?.message || "登录失败"); }
    finally { setBusy(false); }
  }

  async function confirmLogin() {
    if (!confirmation) return;
    setBusy(true);
    try {
      const account = await completePlatformLogin(confirmation.account.id);
      // Completed: the unmount cleanup must not cancel it.
      pendingConfirm.current = null;
      setConfirmation(null);
      onDone(`${account.displayName} 已登录`);
    } catch (err: any) { onError(err?.message || "确认登录失败"); }
    finally { setBusy(false); }
  }

  async function submitPaste(event: React.FormEvent) {
    event.preventDefault();
    if (!paste) return;
    setBusy(true);
    try {
      await pasteCredential(paste.accountId, pasteKind, pasteValue);
      setPaste(null);
      onDone(`${platform?.name ?? "平台"} 账号已导入`);
    } catch (err: any) { onError(err?.message || "导入失败"); }
    finally { setBusy(false); }
  }

  return (
    <div className="crane-botpool-add crane-pop-in">
      {confirmation ? <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-[min(200px,100%)] flex-1 text-xs text-[var(--fg-2)]">请确认你在平台窗口登录了 {confirmation.account.displayName}。</p>
        <Button disabled={busy} onClick={() => { const c = confirmation; pendingConfirm.current = null; setConfirmation(null); void declinePlatformLogin(c); }}>没有登录</Button>
        <Button variant="primary" disabled={busy} onClick={confirmLogin}>确认已登录</Button>
      </div> : !paste ? <>
        {!existing && <div className="crane-botpool-platforms" role="radiogroup" aria-label="选择平台">
          {platforms.map((p) => (
            <button key={p.id} type="button" role="radio" aria-checked={p.id === platformId} tabIndex={p.id === platformId ? 0 : -1}
              autoFocus={p.id === platformId} disabled={busy} className="crane-botpool-platform" onClick={() => setPlatformId(p.id)}
              onKeyDown={(event) => {
                const step = ["ArrowRight", "ArrowDown"].includes(event.key) ? 1 : ["ArrowLeft", "ArrowUp"].includes(event.key) ? -1 : 0;
                if (!step) return;
                event.preventDefault();
                const radios = event.currentTarget.parentElement!.querySelectorAll<HTMLButtonElement>('[role="radio"]');
                const next = (platforms.indexOf(p) + step + platforms.length) % platforms.length;
                setPlatformId(platforms[next].id);
                radios[next].focus();
              }}>
              <VendorBrandIcon idOrName={p.id} size={18} framed={false} /><span className="truncate" title={p.name}>{p.name}</span>
            </button>
          ))}
        </div>}
        <div className="flex flex-wrap items-center gap-2">
          {!existing && <details className="min-w-[min(240px,100%)] flex-1 text-xs">
            <summary className="cursor-pointer py-2">{proxyUrl.trim() ? "已填写专用代理" : "专用代理（可选）"}</summary>
            <input className="crane-field h-8 w-full text-xs" type="password" autoComplete="off" spellCheck={false}
              aria-label="专用代理（可选）" placeholder="socks5://user:pass@ip:port" disabled={busy}
              value={proxyUrl} onChange={(e) => setProxyUrl(e.target.value)} />
            <p className="mt-1 text-[var(--fg-2)]">代理断开时账号离线，不会改用本机 IP。</p>
          </details>}
          <Button variant="primary" className="max-w-full" disabled={busy || !platform} onClick={start}>
            <LogIn /><span className="truncate">{busy ? "等待登录…" : `打开 ${platform?.name ?? ""} 登录窗口`}</span>
          </Button>
        </div>
      </> : (
        <form noValidate onSubmit={submitPaste} className="grid gap-2">
          <p className="text-xs text-[var(--fg-2)]">{paste.reason ?? "粘贴凭据导入"}</p>
          {paste.hopUrl && <Button asChild className="justify-self-start"><a href={paste.hopUrl} target="_blank" rel="noreferrer">
            <ExternalLink aria-hidden /><span>在系统浏览器登录 {platform?.name}</span></a></Button>}
          <div className="crane-segmented" role="tablist" aria-label="凭据类型">
            {(["token", "cookie", "json"] as const).map((k) => (
              <button key={k} type="button" role="tab" aria-selected={pasteKind === k} className="crane-segmented-tab" onClick={() => setPasteKind(k)}>{k === "json" ? "JSON" : k === "token" ? "Token" : "Cookie"}</button>
            ))}
          </div>
          <textarea className="crane-field min-h-20 text-xs" aria-label="粘贴凭据" value={pasteValue} onChange={(e) => setPasteValue(e.target.value)}
            placeholder="只保存在本机加密凭据库，不会出现在账号列表里" />
          <div className="flex justify-end gap-2">
            <Button onClick={() => { void cancelPlatformLogin(paste.accountId); setPaste(null); }}>取消</Button>
            <Button type="submit" variant="primary" disabled={busy || !pasteValue.trim()}><KeyRound /><span>导入</span></Button>
          </div>
        </form>
      )}
    </div>
  );
}
