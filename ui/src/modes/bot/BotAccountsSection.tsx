import React, { useEffect, useRef, useState } from "react";
import { Plus, Route } from "../../components/Icons.tsx";
import { STATUS_COPY, completePlatformLogin, declinePlatformLogin, signInPlatformAccount, type BotAccountItem, type PlatformLoginDriver } from "../../lib/bot-pool.ts";
import { Button } from "../../components/ui/Button.tsx";
import { InlineBanner } from "../../components/InlineFeedback.tsx";
import { useBotAccounts } from "../../store/use-bot-accounts.ts";
import { useAppStore } from "../../store/app-store.ts";
import type { BotItem } from "../../lib/types/bot.ts";

/** BotArk InfoPanel "Accounts" section: the Bot-pool accounts this bot uses, plus "+ 登录账号". Read-only otherwise. */
export function BotAccountsSection({ bot, driver }: { bot: BotItem; driver?: PlatformLoginDriver }) {
  const enabled = Boolean(bot.presetId && bot.kind === "platform");
  const { data, loadError, refreshing, load } = useBotAccounts(enabled);
  const accounts = data?.accounts.filter((a) => a.botIds.includes(bot.id)) ?? [];
  const signedIn = accounts.filter((a) => a.status === "signed-in").length;
  const platform = data?.platforms.find((p) => p.id === bot.presetId);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  // The login window only reports "the platform set cookies"; the account counts once the user confirms.
  const [confirmation, setConfirmation] = useState<{ account: BotAccountItem; isNew: boolean } | null>(null);
  const pendingConfirm = useRef<{ account: BotAccountItem; isNew: boolean } | null>(null);
  pendingConfirm.current = confirmation;
  useEffect(() => () => { if (pendingConfirm.current) void declinePlatformLogin(pendingConfirm.current); }, []);
  if (!enabled) return null;
  async function add() {
    if (!platform) return;
    setBusy(true); setMsg("");
    try {
      const out = await signInPlatformAccount(platform, { botId: bot.id, driver });
      if (out.state === "confirm") { setConfirmation({ account: out.account, isNew: out.isNew }); return; }
      if (out.state === "needs-paste") { setMsg(out.reason ?? ""); useAppStore.getState().setModal("botPoolOpen", true); }
      else if (out.state === "blocked") setMsg(out.reason);
      else setMsg("登录窗口已关闭，没有检测到登录");
      await load();
    } catch (err: any) { setMsg(err?.message || "登录失败"); }
    finally { setBusy(false); }
  }
  async function confirm(signedIn: boolean) {
    const c = confirmation;
    if (!c) return;
    pendingConfirm.current = null;
    setConfirmation(null);
    setBusy(true);
    try {
      if (signedIn) { await completePlatformLogin(c.account.id); setMsg("已登录"); }
      else { await declinePlatformLogin(c); setMsg("没有添加账号"); }
      await load();
    } catch (err: any) { setMsg(err?.message || "确认登录失败"); }
    finally { setBusy(false); }
  }
  return (
    <section className="crane-inspector-accounts" aria-label="账号列表">
      {!data && !loadError && <p role="status">正在读取账号…</p>}
      {loadError && <InlineBanner dense tone="error">
        <span>{data ? "刷新失败，显示上次结果" : "账号列表加载失败"}：{loadError}</span>
        <Button size="sm" loading={refreshing} onClick={() => void load()}>重试</Button>
      </InlineBanner>}
      {data && !confirmation && <header className="flex flex-wrap items-center gap-2">
        <p className="flex-1 text-xs text-[var(--fg-2)] tabular-nums">
          {accounts.length ? `${signedIn} 个已登录` : !loadError && "尚未关联账号"}
        </p>
        {platform
          ? <Button size="sm" disabled={busy || Boolean(loadError)} onClick={add}>
            <Plus aria-hidden />{busy ? "等待登录…" : "登录账号"}
          </Button>
          : <Button size="sm" onClick={() => useAppStore.getState().setModal("botPoolOpen", true)}>管理平台账号</Button>}
      </header>}
      {accounts.length > 0 && (
        <ul role="list" className="min-w-0 space-y-1">
          {accounts.map((a) => (
            <li key={a.id} className="crane-botpool-row crane-inspector-account" data-status={a.status}>
              <span className="crane-botpool-dot" aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[12px] font-medium">{a.displayName}</span>
                <span className="block truncate text-[11px] text-[var(--fg-2)]">
                  {[a.handle, a.hasProxy ? a.proxyLabel : "无专用代理", a.quota ? `${a.quota.label} ${a.quota.remaining ?? "?"}${a.quota.limit ? `/${a.quota.limit}` : ""}` : ""].filter(Boolean).join(" · ")}
                </span>
              </span>
              {a.hasProxy && <Route aria-label="代理断开即离线" className="shrink-0 text-[var(--fg-2)]" />}
              <span className="crane-botpool-status">{STATUS_COPY[a.status]}</span>
            </li>
          ))}
        </ul>
      )}
      {confirmation && (
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="确认登录">
          <p className="min-w-0 flex-1 text-[12px]">在 {platform?.name ?? "平台"} 窗口里登录好了吗？</p>
          <button type="button" className="crane-secondary crane-btn-sm" disabled={busy} onClick={() => void confirm(false)}>没有登录</button>
          <button type="button" className="crane-primary crane-btn-sm" disabled={busy} onClick={() => void confirm(true)}>确认已登录</button>
        </div>
      )}
      {msg && <p role="status" className="text-[11px] text-[var(--fg-2)]">{msg}</p>}
    </section>
  );
}
