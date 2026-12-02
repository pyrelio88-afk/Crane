import React, { useCallback, useEffect, useRef, useState } from "react";
import { Plus, Route } from "../../components/Icons.tsx";
import { STATUS_COPY, completePlatformLogin, declinePlatformLogin, fetchBotPool, signInPlatformAccount, type BotAccountItem, type BotPlatformItem, type PlatformLoginDriver } from "../../lib/bot-pool.ts";
import { useAppStore } from "../../store/app-store.ts";
import type { BotItem } from "../../lib/types/bot.ts";

/** BotArk InfoPanel "Accounts" section: the Bot-pool accounts this bot uses, plus "+ 登录账号". Read-only otherwise. */
export function BotAccountsSection({ bot, driver }: { bot: BotItem; driver?: PlatformLoginDriver }) {
  const [accounts, setAccounts] = useState<BotAccountItem[]>([]);
  const [platform, setPlatform] = useState<BotPlatformItem | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  // The login window only reports "the platform set cookies"; the account counts once the user confirms.
  const [confirmation, setConfirmation] = useState<{ account: BotAccountItem; isNew: boolean } | null>(null);
  const pendingConfirm = useRef<{ account: BotAccountItem; isNew: boolean } | null>(null);
  pendingConfirm.current = confirmation;
  useEffect(() => () => { if (pendingConfirm.current) void declinePlatformLogin(pendingConfirm.current); }, []);
  const revision = useAppStore((s) => s.workspaceRevision);

  const load = useCallback(async () => {
    try {
      const pool = await fetchBotPool();
      setAccounts(pool.accounts.filter((a) => a.botIds.includes(bot.id)));
      setPlatform(pool.platforms.find((p) => p.id === bot.presetId) ?? null);
      useAppStore.getState().setBotPoolSummary(pool.summary);
    } catch {}
  }, [bot.id, bot.presetId]);
  useEffect(() => { void load(); }, [load, revision]);

  if (!bot.presetId || bot.kind !== "platform") return null;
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
      <header className="flex items-center gap-2">
        {/* the enclosing inspector section is already titled 「账号」: say how many, not the title again */}
        <p className="flex-1 text-[12px] text-[var(--fg-3)] tabular-nums">{accounts.length ? `${accounts.length} 个已登录` : "还没有登录的账号"}</p>
        <button type="button" className="crane-secondary crane-btn-sm" disabled={busy || !platform} onClick={add}>
          <Plus aria-hidden />{busy ? "等待登录…" : "登录账号"}
        </button>
      </header>
      {accounts.length === 0 ? (
        <p className="text-[11px] text-[var(--fg-2)]">还没有挂上账号。点“登录账号”在{platform?.name ? ` ${platform.name} ` : "平台"}自己的登录窗口里登录。</p>
      ) : (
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
