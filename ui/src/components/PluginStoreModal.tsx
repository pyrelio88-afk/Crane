import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { AlertTriangle, Check, Download, KeyRound, LogIn, OctagonAlert, RefreshCw, Search, Target, Trash2, X } from "./Icons.tsx";
import { ApiError, apiFetch } from "../lib/api.ts";
import { useAppStore } from "../store/app-store.ts";
import { Dialog } from "./ui/Dialog.tsx";
import { VendorBrandIcon } from "./BrandIcons.tsx";
import { ConfirmActionButton, FieldError, InlineBanner } from "./InlineFeedback.tsx";
import { Button } from "./ui/Button.tsx";

const KIND_TABS = [
  { id: "", label: "全部" },
  { id: "provider-auth", label: "账号插件" },
  { id: "acp-agent", label: "代理引擎" },
  { id: "mcp-server", label: "MCP 工具" },
  { id: "skill-pack", label: "技能包" },
  { id: "gw-middleware", label: "网关扩展" },
];

const KIND_LABELS: Record<string, string> = {
  "provider-auth": "账号插件",
  "acp-agent": "代理引擎",
  "mcp-server": "MCP 工具",
  "skill-pack": "技能包",
  "gw-middleware": "网关扩展",
};

export function PluginStoreModal() {
  const authTokenErrId = useId();
  const authTokenRef = useRef<HTMLInputElement>(null);
  const open = useAppStore((s) => s.pluginsOpen);
  const setModal = useAppStore((s) => s.setModal);

  const [kind, setKind] = useState("");
  const [query, setQuery] = useState("");
  const [catalog, setCatalog] = useState<any[]>([]);
  const [installed, setInstalled] = useState<any[]>([]);
  const [roles, setRoles] = useState<Array<{ id: string; name: string }>>([]);
  const [pluginAccounts, setPluginAccounts] = useState<Record<string, Array<{ handle: string; label?: string }>>>({});
  const [authFormId, setAuthFormId] = useState<string | null>(null);
  const [authLabel, setAuthLabel] = useState("");
  const [authToken, setAuthToken] = useState("");
  const [authTokenError, setAuthTokenError] = useState("");
  const [scopeEditId, setScopeEditId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [breaker, setBreaker] = useState<{
    message: string;
    pluginId: string;
    replacementPluginId?: string;
    replacementNativeAgent?: string;
  } | null>(null);
  const loadSeqRef = useRef(0);

  const load = useCallback(async (refresh = false) => {
    const seq = ++loadSeqRef.current;
    try {
      const qs = new URLSearchParams();
      if (kind) qs.set("kind", kind);
      if (query.trim()) qs.set("q", query.trim());
      if (refresh) qs.set("refresh", "1");
      const [catRes, instRes, rolesRes] = await Promise.all([
        apiFetch<{ items: any[] }>(`/api/plugins/catalog?${qs.toString()}`),
        apiFetch<{ plugins: any[] }>("/api/plugins/installed"),
        apiFetch<any[]>("/api/roles").catch(() => []),
      ]);
      if (seq !== loadSeqRef.current) return;
      const instList = instRes?.plugins ?? [];
      setCatalog(catRes?.items ?? []);
      setInstalled(instList);
      setRoles((rolesRes ?? []).map((r) => ({ id: r.id, name: r.name || r.id })));
      const authPlugs = instList.filter((p) => p.kind === "provider-auth");
      if (authPlugs.length) {
        const accEntries = await Promise.all(
          authPlugs.map(async (p) => {
            try {
              const r = await apiFetch<{ accounts: Array<{ handle: string; label?: string }> }>(
                `/api/plugins/${encodeURIComponent(p.id)}/accounts`,
              );
              return [p.id, r.accounts ?? []] as const;
            } catch {
              return [p.id, []] as const;
            }
          }),
        );
        if (seq !== loadSeqRef.current) return;
        setPluginAccounts(Object.fromEntries(accEntries));
      } else {
        setPluginAccounts({});
      }
    } catch (err: any) {
      if (seq === loadSeqRef.current) setError(err?.message || "加载插件目录失败");
    }
  }, [kind, query]);

  useEffect(() => {
    if (open) {
      setBreaker(null);
      setNotice(null);
      setError(null);
      void load(false);
    }
  }, [open, load]);

  const installedIds = new Set(installed.map((p) => p.id));

  const installPlugin = async (id: string) => {
    setBusyId(id);
    setBreaker(null);
    setNotice(null);
    setError(null);
    try {
      const res = await apiFetch<any>("/api/plugins/install", {
        method: "POST",
        body: JSON.stringify({ id }),
      });
      setNotice(`已按需安装 ${res.name} (${res.version})`);
      await load(false);
    } catch (err: any) {
      if (err instanceof ApiError && err.status === 409 && err.payload) {
        setBreaker({
          message: err.payload.error || err.message,
          pluginId: err.payload.pluginId || id,
          replacementPluginId: err.payload.replacementPluginId,
          replacementNativeAgent: err.payload.replacementNativeAgent,
        });
      } else {
        setError(err?.message || "安装失败");
      }
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={() => setModal("pluginsOpen", false)}
      title="插件与扩展商店"
      maxWidth="max-w-5xl"
    >
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div className="crane-segmented" role="tablist" aria-label="插件分类">
          {KIND_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={kind === t.id}
              onClick={() => setKind(t.id)}
              className="crane-segmented-tab"
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <div role="search">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 text-[var(--fg-3)]" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="搜索插件 / 供应商 / ACP…"
                aria-label="搜索插件、供应商或 ACP"
                className="crane-field pl-8 pr-3"
              />
            </div>
          </div>
          <Button
            onClick={() => load(true)}
          >
            <RefreshCw />
            <span>同步注册表</span>
          </Button>
        </div>
      </div>

      {breaker && (
        <InlineBanner tone="error" onDismiss={() => setBreaker(null)} className="mb-3">
          <div className="space-y-2">
            <div className="flex items-center gap-1.5 font-semibold">
              <OctagonAlert className="shrink-0" />
              <span>风险熔断：禁止安装已下架插件 ({breaker.pluginId})</span>
            </div>
            <div className="text-[var(--fg-2)]">{breaker.message}</div>
            <div className="flex flex-wrap gap-2">
              {breaker.replacementNativeAgent && (
                <Button
                  onClick={() => {
                    setModal("pluginsOpen", false);
                    setModal("quotaOpen", true);
                  }}
                  variant="primary" size="sm"
                >
                  改用原生合规 CLI ({breaker.replacementNativeAgent})
                </Button>
              )}
              {breaker.replacementPluginId && (
                <Button
                  onClick={() => installPlugin(breaker.replacementPluginId!)}
                  variant="primary" size="sm"
                >
                  安装推荐替代 ({breaker.replacementPluginId})
                </Button>
              )}
            </div>
          </div>
        </InlineBanner>
      )}

      <InlineBanner tone="success" message={notice} onDismiss={() => setNotice(null)} className="mb-3" />
      <InlineBanner tone="error" message={error} onDismiss={() => setError(null)} className="mb-3" />

      {/* Installed plugins */}
      {installed.length > 0 && (
        <section className="mb-5">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-[var(--fg-3)]">
            已安装 ({installed.length})
          </h3>
          <div className="space-y-3">
            {installed.map((p) => {
              const accounts = pluginAccounts[p.id] ?? [];
              const currentAgents: string[] = Array.isArray(p.agents) && p.agents.length ? p.agents : ["*"];
              const isAllScope = currentAgents.includes("*");
              return (
                <div
                  key={p.id}
                  className="min-w-0 space-y-3 py-4 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <VendorBrandIcon idOrName={p.id || p.vendor || p.name} size={28} />
                      <div className="space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-[var(--fg)]">{p.name}</span>
                          <span className="font-mono text-[11px] text-[var(--fg-3)]">v{p.version}</span>
                          <span className="rounded-full bg-[var(--cr-fill)] px-2 py-0.5 text-[11px] text-[var(--fg-2)]">{KIND_LABELS[p.kind] ?? p.kind}</span>
                          {p.kind === "provider-auth" && (
                            <span className="rounded-full bg-[var(--cr-fill)] px-2 py-0.5 text-[11px] font-medium text-[var(--fg)]">
                              {accounts.length} 个已绑定账号
                            </span>
                          )}
                          {p.riskStatus !== "active" && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-[var(--cr-fill)] px-2 py-0.5 text-[11px] text-[var(--warn)]">
                              <AlertTriangle /> {p.riskStatus}
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-[var(--fg-3)]">
                          作用域：{isAllScope ? "全部 Agent & Bot (*)" : currentAgents.join(", ")}
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {p.kind === "provider-auth" && (
                        <>
                          <Button
                            onClick={async () => {
                              setError(null);
                              try {
                                const res = await apiFetch<any>(`/api/plugins/${encodeURIComponent(p.id)}/signin`, {
                                  method: "POST",
                                  body: JSON.stringify({}),
                                });
                                setNotice(
                                  res.account
                                    ? `已完成插件授权并绑定句柄 ${res.account.handle}`
                                    : res.signInResult?.url
                                      ? `请访问授权链接完成登录: ${res.signInResult.url}`
                                      : res.signInResult?.message || "已发起插件授权流程；也可点击「录入凭据」直接绑定令牌",
                                );
                                await load(false);
                              } catch (err: any) {
                                setError(err?.message || "触发插件登录失败，请使用「录入凭据」绑定");
                              }
                            }}
                            size="sm"
                          >
                            <LogIn /> <span>授权登录</span>
                          </Button>
                          <Button
                            onClick={() => setAuthFormId((cur) => (cur === p.id ? null : p.id))}
                            size="sm"
                          >
                            <KeyRound /> <span>录入凭据</span>
                          </Button>
                        </>
                      )}
                      <Button
                        onClick={() => setScopeEditId((cur) => (cur === p.id ? null : p.id))}
                        size="sm"
                      >
                        <Target /> <span>作用域</span>
                      </Button>
                      <Button
                        onClick={async () => {
                          setError(null);
                          try {
                            await apiFetch(`/api/plugins/${encodeURIComponent(p.id)}/toggle`, {
                              method: "POST",
                              body: JSON.stringify({ enabled: !p.enabled }),
                            });
                            await load(false);
                          } catch (err: any) {
                            setError(err?.message || "切换插件状态失败");
                          }
                        }}
                        size="sm"
                        className={p.enabled ? "font-medium text-[var(--fg)]" : "text-[var(--fg-2)]"}
                      >
                        {p.enabled ? "已启用" : "已停用"}
                      </Button>
                      <ConfirmActionButton
                        ariaLabel={`卸载 ${p.name}`}
                        confirmLabel="确认卸载"
                        onConfirm={async () => {
                          setError(null);
                          try {
                            await apiFetch(`/api/plugins/${encodeURIComponent(p.id)}`, { method: "DELETE" });
                            setNotice(`已卸载插件 ${p.name}`);
                            await load(false);
                          } catch (err: any) {
                            setError(err?.message || "卸载插件失败");
                          }
                        }}
                      >
                        <Trash2 />
                      </ConfirmActionButton>
                    </div>
                  </div>

                  {/* Bound opaque account handles */}
                  {accounts.length > 0 && (
                    <div className="flex flex-wrap gap-2 pt-1">
                      {accounts.map((acc) => (
                        <span
                          key={acc.handle}
                          className="inline-flex items-center gap-1.5 rounded-full bg-[var(--cr-fill)] px-3 py-1 text-[11px]"
                        >
                          <span className="font-medium text-[var(--fg)]">{acc.label || acc.handle}</span>
                          <span className="font-mono text-[11px] text-[var(--fg-3)]">({acc.handle.slice(0, 9)}…)</span>
                          <ConfirmActionButton
                            ariaLabel={`移除插件账号 ${acc.label || acc.handle}`}
                            confirmLabel="移除"
                            className="inline-flex items-center text-[var(--fg-3)] hover:text-[var(--err)]"
                            onConfirm={async () => {
                              setError(null);
                              try {
                                await apiFetch(
                                  `/api/plugins/${encodeURIComponent(p.id)}/accounts/${encodeURIComponent(acc.handle)}`,
                                  { method: "DELETE" },
                                );
                                await load(false);
                              } catch (err: any) {
                                setError(err?.message || "移除插件账号失败");
                              }
                            }}
                          >
                            <X aria-hidden />
                          </ConfirmActionButton>
                        </span>
                      ))}
                    </div>
                  )}

                  {/* Inline Credential Binding Form */}
                  {authFormId === p.id && (
                    <form
                      noValidate
                      onSubmit={async (e) => {
                        e.preventDefault();
                        if (!authToken.trim()) {
                          setAuthTokenError("请输入订阅 Token、Cookie 或 JSON 凭据包");
                          authTokenRef.current?.focus();
                          return;
                        }
                        setAuthTokenError("");
                        setError(null);
                        let payload: Record<string, unknown> = { token: authToken.trim() };
                        if (authToken.trim().startsWith("{")) {
                          try {
                            const parsed = JSON.parse(authToken.trim());
                            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed;
                          } catch {}
                        }
                        try {
                          await apiFetch(`/api/plugins/${encodeURIComponent(p.id)}/accounts`, {
                            method: "POST",
                            body: JSON.stringify({ label: authLabel.trim() || undefined, payload }),
                          });
                          setAuthToken("");
                          setAuthLabel("");
                          setAuthFormId(null);
                          setNotice(`已加密保存 ${p.name} 账号凭据（不透明句柄隔离）并加入自动调度`);
                          await load(false);
                        } catch (err: any) {
                          setError(err?.message || "保存插件凭据失败");
                        }
                      }}
                      className="space-y-2 pt-2"
                    >
                      <div className="flex flex-wrap items-center gap-2.5">
                        <input
                          type="text"
                          value={authLabel}
                          onChange={(e) => setAuthLabel(e.target.value)}
                          placeholder="账号备注 (如 Kiro 副号 #1)"
                          className="crane-field h-8 w-auto min-w-[min(160px,100%)] text-xs"
                        />
                        <input
                          ref={authTokenRef}
                          type="password"
                          value={authToken}
                          aria-label="插件账号凭据"
                          aria-invalid={authTokenError ? "true" : "false"}
                          aria-describedby={authTokenError ? authTokenErrId : undefined}
                          onChange={(e) => {
                            setAuthToken(e.target.value);
                            if (authTokenError) setAuthTokenError("");
                          }}
                          autoCorrect="off"
                          autoCapitalize="none"
                          spellCheck={false}
                          placeholder="输入订阅 Token / Cookie 或 JSON 凭据包…"
                          className="crane-field h-8 min-w-[min(220px,100%)] flex-1 font-mono text-xs"
                        />
                        <Button type="submit" variant="primary" size="sm">
                          加密绑定
                        </Button>
                      </div>
                      <FieldError id={authTokenErrId} message={authTokenError} />
                    </form>
                  )}

                  {/* Per-Agent / Bot Scope Matrix */}
                  {scopeEditId === p.id && (
                    <div className="space-y-2.5 pt-2">
                      <div className="text-[11px] font-semibold text-[var(--fg-2)]">勾选允许挂载该插件的 Agent / Persona Bot 作用域</div>
                      <div className="flex flex-wrap gap-2">
                        <label className="inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] bg-[var(--cr-fill)] px-3 py-1.5">
                          <input
                            type="checkbox"
                            checked={isAllScope}
                            onChange={async (e) => {
                              const next = e.target.checked ? ["*"] : roles.slice(0, 1).map((r) => r.id);
                              await apiFetch(`/api/plugins/${encodeURIComponent(p.id)}/scope`, {
                                method: "POST",
                                body: JSON.stringify({ agents: next }),
                              });
                              await load(false);
                            }}
                          />
                          <span>全局通配 (*)</span>
                        </label>
                        {roles.map((r) => {
                          const checked = !isAllScope && currentAgents.includes(r.id);
                          return (
                            <label key={r.id} className="inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] bg-[var(--cr-fill)] px-3 py-1.5">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={async (e) => {
                                  const base = isAllScope ? [] : currentAgents;
                                  const next = e.target.checked
                                    ? [...new Set([...base, r.id])]
                                    : base.filter((x) => x !== r.id);
                                  await apiFetch(`/api/plugins/${encodeURIComponent(p.id)}/scope`, {
                                    method: "POST",
                                    body: JSON.stringify({ agents: next.length ? next : ["*"] }),
                                  });
                                  await load(false);
                                }}
                              />
                              <span>{r.name} ({r.id})</span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Catalog Grid */}
      <section>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-[var(--fg-3)]">
          可按需下载目录 ({catalog.length})
        </h3>
        <div className="grid grid-cols-1 gap-x-8 gap-y-4 md:grid-cols-2">
          {catalog.map((item) => {
            const isInstalled = installedIds.has(item.id);
            const isWithdrawn = item.riskStatus === "withdrawn";
            return (
              <div
                key={item.id}
                className="flex min-w-0 flex-col justify-between py-4"
              >
                <div>
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-start gap-3">
                      <VendorBrandIcon idOrName={item.id || item.vendor || item.name} size={28} className="mt-0.5" />
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold text-[var(--fg)]">{item.name}</span>
                          {isWithdrawn && (
                            <span className="rounded-full bg-[var(--cr-fill)] px-2 py-0.5 text-[11px] font-medium text-[var(--err)]">
                              已下架熔断
                            </span>
                          )}
                        </div>
                        <div className="mt-1 font-mono text-[11px] text-[var(--fg-3)]">
                          {KIND_LABELS[item.kind] ?? item.kind} · {item.vendor || "Community"} · v{item.version}
                        </div>
                      </div>
                    </div>

                    {isInstalled ? (
                      <span className="inline-flex items-center gap-1 rounded-full bg-[var(--cr-fill)] px-3 py-1 text-[11px] font-medium text-[var(--fg-2)]">
                        <Check /> 已安装
                      </span>
                    ) : (
                      <Button
                        disabled={busyId === item.id}
                        onClick={() => installPlugin(item.id)}
                        variant={isWithdrawn ? "secondary" : "primary"}
                        size="sm"
                        className={isWithdrawn ? "text-[var(--err)]" : undefined}
                      >
                        <Download />
                        <span>{busyId === item.id ? "下载中…" : isWithdrawn ? "查看替代" : "按需安装"}</span>
                      </Button>
                    )}
                  </div>

                  <p className="mt-3 text-xs leading-relaxed text-[var(--fg-2)]">{item.description}</p>
                  {item.riskNotice && <p className="mt-2 text-[11px] text-[var(--err)]">{item.riskNotice}</p>}
                </div>

                {item.permissions?.egressAllow?.length ? (
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {item.permissions.egressAllow.map((d: string) => (
                      <span key={d} className="rounded-[var(--radius-sm)] bg-[var(--cr-fill)] px-2 py-0.5 font-mono text-[11px] text-[var(--fg-3)]">
                        {d}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </section>
    </Dialog>
  );
}
