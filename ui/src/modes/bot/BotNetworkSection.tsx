import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Route, X } from "../../components/Icons.tsx";
import { apiFetch } from "../../lib/api.ts";
import { FieldError, InlineBanner, isValidProxyUrl } from "../../components/InlineFeedback.tsx";
import { useAppStore } from "../../store/app-store.ts";
import { BOT_PERMISSIONS_CHANGED_EVENT } from "../../lib/nav-slots.ts";
import { NETWORK_LABELS, botNetworkOf } from "./bot-network.ts";
import type { BotItem, BotWebPermissionGrant } from "../../lib/types/bot.ts";

type Mode = "system" | "direct" | "proxy";
const OPTIONS: Array<{ mode: Mode; title: string; detail: string }> = [
  { mode: "system", title: "跟随系统代理", detail: "使用这台电脑的系统代理设置（例如 Clash 的系统代理模式）。" },
  { mode: "direct", title: "直连", detail: "不经过任何代理，直接连接平台。" },
  { mode: "proxy", title: "专用代理", detail: "只经此 Bot 自己的代理连接；代理不可用时停止加载，不会改用系统代理或本机网络。" },
];
const PERMISSION_NAMES: Record<string, string> = { microphone: "麦克风", camera: "摄像头", notifications: "通知" };

/**
 * Bot inspector: how this web Bot reaches the network (a deliberate, visible choice) and the page
 * permissions the user chose to always allow for it. Network changes remount the native page.
 */
export function BotNetworkSection({ bot, onChanged }: { bot: BotItem; onChanged: () => void }) {
  const groupId = useId();
  const proxyErrorId = useId();
  const defaultId = useId();
  const proxyInputRef = useRef<HTMLInputElement>(null);
  const [defaultMode, setDefaultMode] = useState<"system" | "direct">("system");
  const [proxy, setProxy] = useState("");
  const [proxyError, setProxyError] = useState("");
  const [wantsProxy, setWantsProxy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const current = botNetworkOf(bot);
  const accountProxy = current === "proxy" && !bot.hasProxy;
  // A pool account's session is shared by every Bot bound to it: its mode is set on the account (read-only here).
  const accountShared = !accountProxy && bot.webNetworkSource === "account";
  const locked = accountProxy || accountShared;
  const effective: Mode = current === "blocked" ? "proxy" : current;
  const selected: Mode = wantsProxy ? "proxy" : effective;

  useEffect(() => {
    let live = true;
    apiFetch<{ network?: { defaultMode?: "system" | "direct" } }>("/api/bots")
      .then((data) => { if (live && (data?.network?.defaultMode === "system" || data?.network?.defaultMode === "direct")) setDefaultMode(data.network.defaultMode); })
      .catch(() => {});
    return () => { live = false; };
  }, [bot.id]);
  useEffect(() => { setWantsProxy(false); setProxy(""); setProxyError(""); }, [bot.id, bot.hasProxy]);

  async function run(action: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await action(); onChanged(); } catch (problem) {
      setError(problem instanceof Error && problem.message ? problem.message : "保存失败");
    } finally { setBusy(false); }
  }

  const choose = (mode: Mode) => {
    if (busy || locked) return;
    if (mode === "proxy") {
      if (!bot.hasProxy) {
        setWantsProxy(true);
        requestAnimationFrame(() => proxyInputRef.current?.focus());
      }
      return;
    }
    setWantsProxy(false);
    if (mode === effective && bot.networkMode === mode) return;
    // Leaving 专用代理 clears the Bot's dedicated proxy: a visible, deliberate switch.
    void run(() => apiFetch(`/api/bots/${encodeURIComponent(bot.id)}`, { method: "PATCH",
      body: JSON.stringify({ networkMode: mode, ...(bot.hasProxy ? { proxyUrl: null } : {}) }) }));
  };

  return <div className="crane-bi-net" data-testid="bot-network-section">
    <div id={groupId} className="text-xs font-medium text-[var(--fg-2)]">网络</div>
    <div className="crane-bi-net-options" role="radiogroup" aria-labelledby={groupId} aria-readonly={locked || undefined} onKeyDown={(event) => {
      const order: Mode[] = ["system", "direct", "proxy"];
      const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
      if (!step) return;
      event.preventDefault();
      const next = order[(order.indexOf(selected) + step + order.length) % order.length];
      choose(next);
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')[order.indexOf(next)]?.focus();
    }}>
      {OPTIONS.map((option) => <button key={option.mode} type="button" role="radio" className="crane-bi-net-option"
        aria-checked={selected === option.mode} tabIndex={selected === option.mode ? 0 : -1}
        aria-disabled={busy || (accountProxy && option.mode !== "proxy") || (accountShared && option.mode !== selected)} onClick={() => choose(option.mode)}>
        <span className="crane-bi-net-radio" aria-hidden />
        <strong>{option.title}{!accountShared && option.mode !== "proxy" && !bot.networkMode && !bot.hasProxy && defaultMode === option.mode ? "（默认）" : ""}</strong>
        <span>{option.detail}</span>
      </button>)}
    </div>
    {accountProxy && <p className="crane-bi-hint">代理来自绑定的平台账号，可在 Bot 池中修改。</p>}
    {accountShared && <p className="crane-bi-hint" data-testid="bot-network-account-note">
      网络方式跟随绑定的平台账号{bot.webNetworkAccountName ? `「${bot.webNetworkAccountName}」` : ""}：使用这个账号的所有 Bot 与它的登录窗口共用一种方式，可在 Bot 算力舱修改。
    </p>}
    {locked && <button type="button" className="crane-ghost crane-btn-sm justify-self-start" data-testid="bot-network-open-pool"
      onClick={() => useAppStore.getState().setModal("botPoolOpen", true)}>
      去算力舱修改
    </button>}
    {(selected === "proxy" && !locked) && <form noValidate className="space-y-1" onSubmit={(event) => {
      event.preventDefault();
      if (proxy.trim() && !isValidProxyUrl(proxy)) {
        setProxyError("请输入有效的代理地址，例如 http://127.0.0.1:7890 或 socks5://…");
        proxyInputRef.current?.focus();
        return;
      }
      setProxyError("");
      if (!proxy.trim() && !bot.hasProxy) return;
      void run(async () => {
        await apiFetch(`/api/bots/${encodeURIComponent(bot.id)}`, { method: "PATCH", body: JSON.stringify({ proxyUrl: proxy.trim() || null }) });
        setProxy("");
        setWantsProxy(false);
      });
    }}>
      <div className="flex gap-1.5">
        <input ref={proxyInputRef} className="crane-field" aria-label="专用代理" type="password" autoComplete="off"
          aria-invalid={proxyError ? "true" : "false"} aria-describedby={proxyError ? proxyErrorId : undefined}
          placeholder={bot.hasProxy ? `已设置 ${bot.proxyLabel ?? "专用代理"}` : "http://… 或 socks5://…"} value={proxy}
          onChange={(event) => { setProxy(event.target.value); if (proxyError) setProxyError(""); }} />
        <button type="submit" className="crane-primary shrink-0" disabled={busy || (!proxy.trim() && !bot.hasProxy)}>
          {proxy || !bot.hasProxy ? <><Route aria-hidden />保存代理</> : "清除"}
        </button>
      </div>
      <FieldError id={proxyErrorId} message={proxyError} />
    </form>}
    {/* R17.7 round 10: a Bot whose network comes from its account ignores both the global default and its own mode. */}
    {!locked && <label className="crane-bi-net-default" htmlFor={defaultId}>
      <span>未单独设置的 Bot</span>
      <select id={defaultId} className="crane-field" value={defaultMode} disabled={busy} onChange={(event) => {
        const mode = event.target.value === "direct" ? "direct" : "system";
        void run(async () => {
          await apiFetch("/api/bots/network-default", { method: "PUT", body: JSON.stringify({ mode }) });
          setDefaultMode(mode);
        });
      }}>
        <option value="system">{NETWORK_LABELS.system.short}</option>
        <option value="direct">{NETWORK_LABELS.direct.short}</option>
      </select>
    </label>}
    {!locked && bot.networkMode && !bot.hasProxy && <button type="button" className="crane-ghost crane-btn-sm justify-self-start" disabled={busy}
      onClick={() => void run(() => apiFetch(`/api/bots/${encodeURIComponent(bot.id)}`, { method: "PATCH", body: JSON.stringify({ networkMode: "default" }) }))}>
      改为跟随默认设置
    </button>}
    <InlineBanner tone="error" message={error} onDismiss={() => setError("")} dense />
  </div>;
}

/** Page permissions this Bot was allowed "always"; each is revocable. Prompts themselves live in the view bar. */
export function BotPermissionsSection({ bot }: { bot: BotItem }) {
  const [grants, setGrants] = useState<BotWebPermissionGrant[] | null>(null);
  const [error, setError] = useState("");
  const path = `/api/bots/${encodeURIComponent(bot.id)}/web-permissions`;
  const load = useCallback(() => {
    apiFetch<{ permissions?: BotWebPermissionGrant[] }>(path)
      .then((data) => setGrants(Array.isArray(data?.permissions) ? data.permissions : []))
      .catch(() => setGrants([]));
  }, [path]);
  useEffect(() => {
    load();
    const onChange = (event: Event) => { if ((event as CustomEvent).detail?.botId === bot.id) load(); };
    window.addEventListener(BOT_PERMISSIONS_CHANGED_EVENT, onChange);
    return () => window.removeEventListener(BOT_PERMISSIONS_CHANGED_EVENT, onChange);
  }, [load, bot.id]);

  const revoke = async (grant?: BotWebPermissionGrant) => {
    setError("");
    try {
      const data = await apiFetch<{ permissions?: BotWebPermissionGrant[] }>(path, { method: "DELETE",
        body: JSON.stringify(grant ? { origin: grant.origin, permission: grant.permission } : {}) });
      setGrants(Array.isArray(data?.permissions) ? data.permissions : []);
      // The desktop shell re-reads the grants from Core (and forgets "allow once") for an open page.
      await Promise.resolve(window.CraneDesktop?.botView?.refreshPermissions?.(bot.id)).catch(() => undefined);
    } catch (problem) {
      setError(problem instanceof Error && problem.message ? problem.message : "撤销失败");
    }
  };

  if (bot.transport !== "webview") return null;
  return <div className="crane-bi-net" data-testid="bot-permissions-section">
    <div className="text-xs font-medium text-[var(--fg-2)]">网页权限</div>
    {grants === null ? null : grants.length === 0
      ? <p className="crane-bi-hint">没有始终允许的权限。网页请求麦克风、摄像头或通知时会先询问你。</p>
      : <ul className="crane-bi-perm-list" aria-label="已始终允许的网页权限">
        {grants.map((grant) => {
          let host = grant.origin;
          try { host = new URL(grant.origin).host; } catch {}
          const name = PERMISSION_NAMES[grant.permission] ?? grant.permission;
          return <li key={`${grant.origin} ${grant.permission}`} className="crane-bi-perm-row">
            <span><strong>{name}</strong>{host}</span>
            <button type="button" className="crane-round-btn" title={`撤销 ${host} 的${name}权限`} aria-label={`撤销 ${host} 的${name}权限`}
              onClick={() => void revoke(grant)}><X aria-hidden /></button>
          </li>;
        })}
      </ul>}
    {grants && grants.length > 1 && <button type="button" className="crane-ghost crane-btn-sm justify-self-start" onClick={() => void revoke()}>全部撤销</button>}
    <InlineBanner tone="error" message={error} onDismiss={() => setError("")} dense />
  </div>;
}
