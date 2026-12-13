import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { AlertTriangle, KeyRound, LogIn, Target, Trash2, X } from "./Icons.tsx";
import { ApiError, apiFetch } from "../lib/api.ts";
import { useAppStore } from "../store/app-store.ts";
import { Dialog } from "./ui/Dialog.tsx";
import { VendorBrandIcon } from "./BrandIcons.tsx";
import { ConfirmActionButton, FieldError, InlineBanner } from "./InlineFeedback.tsx";
import { Button } from "./ui/Button.tsx";
import { kindLabel, PluginCatalog } from "./PluginCatalog.tsx";

export function PluginStoreModal() {
  const authTokenErrId = useId();
  const authTokenRef = useRef<HTMLInputElement>(null);
  const open = useAppStore((s) => s.pluginsOpen);
  const setModal = useAppStore((s) => s.setModal);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [rolesFailed, setRolesFailed] = useState(false);
  const [savingScope, setSavingScope] = useState(false);
  const [installed, setInstalled] = useState<any[]>([]);
  const [roles, setRoles] = useState<Array<{ id: string; name: string }>>([]);
  const [pluginAccounts, setPluginAccounts] = useState<Record<string, Array<{ handle: string; label?: string }> | null>>({});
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

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadError("");
    try {
      const [instRes, rolesRes] = await Promise.all([
        apiFetch<{ plugins: any[] }>("/api/plugins/installed"),
        apiFetch<any[]>("/api/roles").catch(() => null),
      ]);
      if (seq !== loadSeqRef.current) return;
      const instList = instRes.plugins;
      if (!Array.isArray(instList)) throw new Error("已安装插件列表格式错误");
      setRolesFailed(!Array.isArray(rolesRes));
      setInstalled(instList);
      setRoles((Array.isArray(rolesRes) ? rolesRes : []).map((r) => ({ id: r.id, name: r.name || r.id })));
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
              return [p.id, null] as const;
            }
          }),
        );
        if (seq !== loadSeqRef.current) return;
        setPluginAccounts(Object.fromEntries(accEntries));
      } else {
        setPluginAccounts({});
      }
    } catch (err: any) {
      if (seq === loadSeqRef.current) setLoadError(err?.message || "请检查网络连接");
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  const editCredentials = (id: string | null) => {
    setAuthToken("");
    setAuthTokenError("");
    setAuthLabel("");
    setAuthFormId(id);
  };

  const saveScope = async (id: string, agents: string[]) => {
    if (rolesFailed || savingScope || loading) return;
    setSavingScope(true);
    setError(null);
    try {
      await apiFetch(`/api/plugins/${encodeURIComponent(id)}/scope`, {
        method: "POST", body: JSON.stringify({ agents }),
      });
      await load();
    } catch (err: any) {
      setError(err?.message || "保存作用域失败，请重试");
    } finally {
      setSavingScope(false);
    }
  };

  useEffect(() => {
    if (open) {
      setBreaker(null);
      setNotice(null);
      setError(null);
      void load();
    } else {
      editCredentials(null);
      setScopeEditId(null);
    }
    return () => { loadSeqRef.current++; };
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
      await load();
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
      {loadError && (
        <InlineBanner tone="error" className="mb-3">
          已安装插件加载失败：{loadError}
          <Button size="sm" className="ml-2" onClick={() => load()}>重试</Button>
        </InlineBanner>
      )}
      {loading && <div role="status" className="mb-3 text-xs">正在读取已安装插件…</div>}
      {breaker && (
        <InlineBanner tone="error" onDismiss={() => setBreaker(null)} className="mb-3">
          <div className="space-y-2">
            <div className="flex items-center gap-1.5 font-semibold">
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
      {!loadError && installed.length > 0 && (
        <section className="mb-5 [overflow-wrap:anywhere]">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-[var(--fg-3)]">
            已安装 ({installed.length})
          </h3>
          <div className="space-y-3">
            {installed.map((p) => {
              const accounts = pluginAccounts[p.id] ?? [];
              const currentAgents: string[] = Array.isArray(p.agents) ? p.agents : [];
              const isAllScope = currentAgents.includes("*");
              return (
                <div
                  key={p.id}
                  className="min-w-0 space-y-3 py-4 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <VendorBrandIcon idOrName={p.id || p.vendor || p.name} size={28} />
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-[var(--fg)]">{p.name}</span>
                          <span className="font-mono text-[11px] text-[var(--fg-3)]">v{p.version}</span>
                          <span className="text-[var(--fg-2)]">{kindLabel(p.kind)}</span>
                          {p.kind === "provider-auth" && !loading && pluginAccounts[p.id] === null && (
                            <Button size="sm" onClick={() => load()}>账号读取失败，重试</Button>
                          )}
                          {p.kind === "provider-auth" && !loading && pluginAccounts[p.id]?.length === 0 && (
                            <span className="text-[var(--fg-2)]">未绑定账号</span>
                          )}
                          {p.riskStatus !== "active" && (
                            <span className="inline-flex items-center gap-1 text-[var(--warn)]">
                              <AlertTriangle /> {p.riskStatus === "withdrawn" ? "已下架" : "已弃用"}
                            </span>
                          )}
                        </div>
                        {p.riskNotice && <p className="text-[var(--err)]">{p.riskNotice}</p>}
                        {scopeEditId !== p.id && (
                          <p className="text-[var(--fg-2)]">作用域：{isAllScope ? "全部 Agent / Bot" : currentAgents.join(", ") || "未分配"}</p>
                        )}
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
                                await load();
                              } catch (err: any) {
                                setError(err?.message || "触发插件登录失败，请使用「录入凭据」绑定");
                              }
                            }}
                            size="sm"
                          >
                            <LogIn /> <span>授权登录</span>
                          </Button>
                          <Button
                            aria-expanded={authFormId === p.id}
                            onClick={() => editCredentials(authFormId === p.id ? null : p.id)}
                            size="sm"
                          >
                            <KeyRound /> <span>录入凭据</span>
                          </Button>
                        </>
                      )}
                      <Button
                        aria-expanded={scopeEditId === p.id}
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
                            await load();
                          } catch (err: any) {
                            setError(err?.message || "切换插件状态失败");
                          }
                        }}
                        size="sm"
                        aria-pressed={!!p.enabled}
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
                            await load();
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
                          {acc.label && <span className="font-mono text-[11px] text-[var(--fg-3)]">({acc.handle.slice(0, 9)}…)</span>}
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
                                await load();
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
                          await load();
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
                          aria-label="账号备注"
                          placeholder="账号备注（可选）"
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
                    <fieldset className="min-w-0 space-y-2 pt-2" disabled={savingScope || loading}>
                      <legend className="font-medium">允许挂载的 Agent / Bot</legend>
                      {rolesFailed && <Button size="sm" onClick={() => load()}>角色读取失败，重试</Button>}
                      <div className="flex flex-wrap gap-3">
                        <label className="inline-flex items-center gap-1.5">
                          <input
                            type="checkbox"
                            disabled={rolesFailed}
                            checked={isAllScope}
                            onChange={(event) => saveScope(p.id, event.target.checked ? ["*"] : [])}
                          />
                          全部 Agent / Bot
                        </label>
                        {roles.map((r) => (
                          <label key={r.id} className="inline-flex min-w-0 items-center gap-1.5">
                            <input
                              type="checkbox"
                              disabled={rolesFailed}
                              checked={!isAllScope && currentAgents.includes(r.id)}
                              onChange={(event) => {
                                const base = isAllScope ? [] : currentAgents;
                                const next = event.target.checked ? [...new Set([...base, r.id])] : base.filter((x) => x !== r.id);
                                void saveScope(p.id, next);
                              }}
                            />
                            <span>{r.name}{r.name !== r.id && ` (${r.id})`}</span>
                          </label>
                        ))}
                      </div>
                      {!currentAgents.length && <p>未分配作用域</p>}
                    </fieldset>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {open && (
        <PluginCatalog
          busyId={busyId}
          installed={loading || loadError ? null : installedIds}
          onSync={load}
          onInstall={installPlugin}
          onWithdrawn={(item) => setBreaker({
            pluginId: item.id,
            message: item.riskNotice || "请使用其他可用插件",
            replacementPluginId: item.replacementPluginId,
            replacementNativeAgent: item.replacementNativeAgent,
          })}
        />
      )}
    </Dialog>
  );
}
