import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { ChevronDown, Cpu, X } from "../../components/Icons.tsx";
import { apiFetch } from "../../lib/api.ts";
import { Popover } from "../../components/ui/Popover.tsx";
import { useAppStore } from "../../store/app-store.ts";
import { InlineBanner } from "../../components/InlineFeedback.tsx";
import { Button, IconButton } from "../../components/ui/Button.tsx";
import type { ExecutionSelection } from "../../../../src/execution-selection.ts";
import type { AgentProject, ReviewCommentItem, ThreadRuntime, ThreadSummaryItem } from "./types.ts";

type PoolAccount = { providerId: string; providerLabel: string; accountId: string; label: string; models: string[]; state: string };

const cliName = (agent: string) => ({
  "claude-code": "Claude Code", codex: "Codex", "codex-app-server": "Codex", "kimi-cli": "Kimi Code", "gemini-cli": "Gemini CLI",
}[agent] ?? agent);

export function ExecutionPicker({ thread, project, runtime, comments, running, onRuntimeUpdated, onProjectUpdated }: {
  thread: ThreadSummaryItem;
  project?: AgentProject;
  runtime: ThreadRuntime | null;
  comments: ReviewCommentItem[];
  running: boolean;
  onRuntimeUpdated: (runtime: ThreadRuntime) => void;
  onProjectUpdated: () => void;
}) {
  const modelOptions = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const instances = useAppStore((state) => state.instances);
  const [accounts, setAccounts] = useState<PoolAccount[]>([]);
  const [open, setOpen] = useState(false);
  const [provider, setProvider] = useState("");
  const [accountId, setAccountId] = useState("");
  const [model, setModel] = useState("");
  const [useForProject, setUseForProject] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const closePopover = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (!open) return;
    let current = true;
    void apiFetch<{ accounts: PoolAccount[] }>(`/api/execution-options/${encodeURIComponent(thread.roleId)}`).then((result) => {
      if (current) setAccounts(result.accounts ?? []);
    }).catch((problem: Error) => { if (current) setError(problem.message); });
    return () => { current = false; };
  }, [open, thread.roleId]);

  const external = instances.find((instance) => instance.id === runtime?.providerInstanceId);
  const needsAttention = Boolean(external && !["signed_in", "unknown"].includes(external.authStatus));
  const summary = [runtime?.providerLabel ? cliName(runtime.providerLabel) : external ? cliName(external.agent) : undefined,
    runtime?.accountLabel ?? external?.displayName, runtime?.model].filter(Boolean).join(" · ") || "项目默认";
  const providers = new Map(accounts.map((item) => [`pool:${item.providerId}`, item.providerLabel]));
  const cliAvailable = instances.filter((instance) => instance.enabled);
  for (const instance of cliAvailable) providers.set(`cli:${instance.agent}`, `${cliName(instance.agent)} · CLI`);
  const cli = provider.startsWith("cli:");
  const sourceId = provider.slice(provider.indexOf(":") + 1);
  const poolAccounts = accounts.filter((item) => item.providerId === sourceId);
  const matching = cliAvailable.filter((item) => item.agent === sourceId);
  const profile = matching.find((item) => item.id === accountId);
  const profileUsable = Boolean(profile && ["signed_in", "unknown"].includes(profile.authStatus));
  const models = cli
    ? [...new Set([profile?.defaultModel, ...(profile?.discoveredModels ?? [])].filter(Boolean))]
    : [...new Set(poolAccounts.filter((item) => !accountId || item.accountId === accountId).flatMap((item) => item.models))];
  const applyDisabled = busy || (Boolean(provider) && (cli ? !profileUsable : !model.trim()));

  function toggle() {
    if (!open) {
      const selection = runtime?.pendingExecution !== undefined ? runtime.pendingExecution : runtime?.execution;
      setProvider(selection?.kind === "pool" ? `pool:${selection.providerId}` : selection?.kind === "cli" ? `cli:${instances.find((i) => i.id === selection.providerInstanceId)?.agent ?? ""}` : external ? `cli:${external.agent}` : "");
      setAccountId(selection?.kind === "pool" ? selection.accountId ?? "" : selection?.kind === "cli" ? selection.providerInstanceId : external?.id ?? "");
      setModel(selection?.model ?? runtime?.pendingModel ?? runtime?.model ?? "");
      setUseForProject(false);
      setError("");
    }
    setOpen(!open);
  }

  async function apply() {
    const execution: ExecutionSelection | null = !provider ? null : cli
      ? { kind: "cli", providerInstanceId: accountId, ...(model.trim() ? { model: model.trim() } : {}) }
      : { kind: "pool", providerId: sourceId, ...(accountId ? { accountId } : {}), model: model.trim() };
    const path = `/api/threads/${encodeURIComponent(thread.key)}/switch-runtime`;
    setBusy(true);
    setError("");
    try {
      if (useForProject && project) {
        await apiFetch(`/api/projects/${encodeURIComponent(project.id)}`, { method: "PATCH", body: JSON.stringify({ execution }) });
        onProjectUpdated();
        if (runtime?.executionSource !== "thread") {
          const next = await apiFetch<{ active: ThreadRuntime }>(path, {
            method: "POST",
            body: JSON.stringify({ execution: null, reviewComments: comments, deferIfRunning: running }),
          });
          onRuntimeUpdated(next.active);
        }
      } else {
        const result = await apiFetch<{ active: ThreadRuntime }>(path, {
          method: "POST",
          body: JSON.stringify({ execution, reviewComments: comments, deferIfRunning: running }),
        });
        onRuntimeUpdated(result.active);
      }
      setOpen(false);
    } catch (problem) { setError(problem instanceof Error ? problem.message : "切换执行账号失败"); }
    finally { setBusy(false); }
  }

  return <div className="crane-execution-picker relative min-w-0">
    <IconButton ref={triggerRef} className="max-w-full justify-start text-xs" aria-label="供应商、账号和模型" aria-haspopup="dialog" aria-expanded={open} data-testid="execution-picker" onClick={toggle}
      tooltip={runtime?.pendingRuntimeLabel ? `当前：${summary}；下一轮使用：${runtime.pendingRuntimeLabel}` : summary}>
      <Cpu className={`shrink-0 ${needsAttention ? "text-[var(--warn)]" : ""}`} />
      <span className="crane-execution-summary truncate">{summary}</span>
      {runtime?.pendingRuntimeLabel && (
        <span className="crane-execution-pending min-w-0 truncate rounded-full bg-[var(--cr-fill)] px-2 py-0.5 text-[11px] font-medium text-[var(--fg)]">
          下一轮：{runtime.pendingRuntimeLabel}
        </span>
      )}
      <ChevronDown className="crane-chevron shrink-0" />
    </IconButton>
    <Popover as="section" open={open} onClose={closePopover} triggerRef={triggerRef} role="dialog" className="crane-composer-popover crane-composer-popover-right" aria-label="执行设置">
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-xs font-semibold">执行设置</h3>
        <IconButton aria-label="关闭执行设置" onClick={() => setOpen(false)}><X /></IconButton>
      </div>
      <div className="grid gap-2">
        <label className="grid gap-1 text-xs">供应商
          <select className="crane-select" value={provider} onChange={(event) => {
            const value = event.target.value;
            setProvider(value);
            if (value.startsWith("cli:")) {
              const targetAgent = value.slice(4);
              const firstUsable = cliAvailable.find((i) => i.agent === targetAgent && ["signed_in", "unknown"].includes(i.authStatus))
                ?? cliAvailable.find((i) => i.agent === targetAgent);
              setAccountId(firstUsable?.id ?? "");
              setModel(firstUsable?.defaultModel ?? "");
            } else {
              setAccountId("");
              setModel(value.startsWith("pool:") ? accounts.find((item) => `pool:${item.providerId}` === value)?.models[0] ?? "" : "");
            }
          }}>
            <option value="">{useForProject ? "沿用执行配置默认值" : project ? "沿用项目默认" : "沿用默认配置"}</option>
            {[...providers].map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        {provider && <>
          <label className="grid gap-1 text-xs">{cli ? "CLI 实例" : "账号"}
            <select className="crane-select" value={accountId} onChange={(event) => {
              const value = event.target.value;
              setAccountId(value);
              setModel(cli ? matching.find((item) => item.id === value)?.defaultModel ?? ""
                : poolAccounts.find((item) => !value || item.accountId === value)?.models[0] ?? "");
            }}>
              <option value="">{cli ? "选择已连接实例" : "自动调度"}</option>
              {cli ? matching.map((item) => <option key={item.id} value={item.id} disabled={!["signed_in", "unknown"].includes(item.authStatus)}>
                {item.displayName}{["signed_in", "unknown"].includes(item.authStatus) ? "" : " · 需登录"}{item.cooldownUntil && item.cooldownUntil > Date.now() ? " · 冷却中" : ""}
              </option>) : poolAccounts.map((item) => <option key={item.accountId} value={item.accountId} disabled={item.state === "paused"}>
                {item.label}{item.state === "paused" ? " · 已暂停" : item.state === "cooldown" ? " · 冷却中" : ""}
              </option>)}
            </select>
          </label>
          <label className="grid gap-1 text-xs">模型
            <input className="crane-field" list={modelOptions} value={model} placeholder={cli ? "实例默认" : "选择或输入模型 ID"} onChange={(event) => setModel(event.target.value)} />
            <datalist id={modelOptions}>{models.map((id) => <option key={id} value={id} />)}</datalist>
          </label>
        </>}
        {project && <label className="flex items-center gap-1.5 text-xs text-[var(--fg-2)]">
          <input type="checkbox" checked={useForProject} onChange={(event) => setUseForProject(event.target.checked)} />设为 {project.name} 的默认配置
        </label>}
        {running && !useForProject && <p className="text-[11px] text-[var(--fg-2)]">当前轮正在运行，保存后将在下一轮开始时生效。</p>}
        <InlineBanner tone="error" message={error} onDismiss={() => setError("")} dense />
        <div className="flex items-center justify-between gap-2">
          <button type="button" className="text-xs text-[var(--fg-2)] hover:text-[var(--accent)]" onClick={() => { setOpen(false); useAppStore.getState().setModal("quotaOpen", true); }}>管理算力舱</button>
          <Button variant="primary" disabled={applyDisabled} onClick={() => void apply()}>
            {busy ? "应用中" : useForProject ? "保存项目默认" : running ? "下一轮使用" : "应用到线程"}
          </Button>
        </div>
      </div>
    </Popover>
  </div>;
}
