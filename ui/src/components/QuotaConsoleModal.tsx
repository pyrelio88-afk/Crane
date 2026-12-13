import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Activity,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Link2,
  LogIn,
  Plus,
  RefreshCcwDot,
  RefreshCw,
  Router,
  Shield,
  SlidersHorizontal,
  TimerReset,
  Trash2,
  X,
} from "./Icons.tsx";
import { apiFetch } from "../lib/api.ts";
import {
  useAppStore,
  type ProviderInstanceSummary,
  type SegmentedQuotaBar,
  type UnifiedQuotaData,
} from "../store/app-store.ts";
import { Dialog } from "./ui/Dialog.tsx";
import { MiniQuotaRing, VendorBrandIcon } from "./BrandIcons.tsx";
import { ConfirmActionButton, FieldError, InlineBanner, isValidHttpUrl } from "./InlineFeedback.tsx";
import { Button } from "./ui/Button.tsx";
import { keyNeedsReauth, providerNeedsReauth, providerProxyLost, PROXY_LOST_LABEL, PROXY_LOST_TITLE, REAUTH_LABEL, REAUTH_TITLE } from "../lib/pool-credential.ts";
import { LockedCredentialsReset } from "./LockedCredentialsReset.tsx";
import { AutoPickMemberList, KeyRoleOnlySelect, LoginAccountsSection, useRoleList } from "./compute/PoolChannelBits.tsx";
import { VirtualList } from "./compute/VirtualList.tsx";
import { PURPOSE_REQUIRED, PurposePicker, PurposeTag, type PoolPurpose } from "./compute/PurposePicker.tsx";
import { AUTH_STATUS_LABELS, CLI_AGENT_OPTIONS, GROUP_STRATEGIES, PICK_MODES, QUICK_VAULT_BRANDS } from "./compute/quota-options.ts";

type QuotaTab = "quotas" | "vault" | "gateway" | "subagent" | "usage";
const QUOTA_TABS = [
  { id: "quotas", label: "CLI 与额度（分段额度 & CLI 多账号）", short: "CLI 与额度" },
  { id: "vault", label: "API 渠道 & 多密钥池", short: "API 渠道" },
  { id: "gateway", label: "路由与故障转移", short: "路由与故障转移" },
  { id: "subagent", label: "子智能体闲置分流", short: "子智能体" },
  { id: "usage", label: "用量账单", short: "用量账单" },
] as const;
type UsageRange = "today" | "7d" | "month" | "all";

interface AutoPickCandidate {
  providerId: string;
  model: string;
  priority?: number;
  /** iter-1203 P0-2: one key / account of the channel; unset = any account of it. */
  credentialId?: string;
}

interface AutoPickGroup {
  id: string;
  name?: string;
  strategy: "idle-first" | "highest-quota" | "order" | "rotate";
  candidates: AutoPickCandidate[];
}

interface UsageSummaryView {
  currency?: string;
  totals?: {
    calls: number;
    ok: number;
    failed: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cost: number;
    costKnown: boolean;
    cacheRate: number;
  };
  rows?: Array<{
    role: string; roleName?: string; // LV-R09: the role's or Bot's name (server-side); older cores omit it
    account: string;
    model: string;
    provider: string;
    calls: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheRate: number;
    cost: number;
  }>;
  byProvider?: Array<{ provider: string; calls: number; tokens: number; cost: number }>;
}

function fmtCompactNum(n: number | undefined | null): string {
  const v = Number(n ?? 0);
  if (!Number.isFinite(v) || v <= 0) return "0";
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(Math.round(v));
}

function SegmentedBarCard({
  bar,
  onSelectInstance,
}: {
  bar: SegmentedQuotaBar;
  onSelectInstance?: (accountId: string) => void;
}) {
  const segs = bar.segments;
  const [selectedAccountId, setSelectedAccountId] = useState<string>(() => segs[0]?.accountId ?? "");
  const activeSeg = segs.find((s) => s.accountId === selectedAccountId) ?? segs[0];
  const activeId = activeSeg?.accountId ?? "";
  const hasBalance = segs.some((s) => s.balance !== undefined);

  return (
    <div className="crane-section-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <VendorBrandIcon idOrName={bar.vendor || bar.vendorLabel} size={20} />
          <span className="text-[14px] font-semibold tracking-[-0.01em] text-[var(--fg)]">{bar.vendorLabel}</span>
          <span className="rounded-full bg-[var(--cr-fill)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--fg-2)]">
            {hasBalance && bar.windowKind === "other" ? "余额" : bar.windowLabel}
          </span>
          <span className="text-xs text-[var(--fg-3)] tabular-nums">
            {bar.healthyCount}/{bar.totalCount} 可用
          </span>
        </div>
        <div className="inline-flex items-center gap-1.5 text-[13px] font-semibold tabular-nums text-[var(--fg)]">
          <MiniQuotaRing percent={bar.totalRemainingPercent} size={15} />
          <span>{bar.totalRemainingPercent !== null ? `剩余 ${Math.round(bar.totalRemainingPercent)}%` : hasBalance ? "按账号查看" : "额度待探测"}</span>
        </div>
      </div>

      <div className="mt-3 flex h-3.5 w-full gap-1 overflow-hidden rounded-[var(--radius-sm)] bg-[var(--cr-fill)] p-0.5">
        {segs.map((seg) => {
          const pct = seg.unlimited ? 100 : seg.remainingPercent;
          const detail = seg.unlimited ? "无限" : pct !== null ? `剩余 ${Math.round(pct)}%` : seg.balance ?? "额度待探测";
          const fill = pct === null ? 0 : Math.max(0, Math.min(100, pct));
          const inCooldown = Boolean(seg.cooldownUntil && seg.cooldownUntil > Date.now());
          const barColor = !seg.healthy || inCooldown
            ? "bg-[var(--err)]/70"
            : fill >= 50
            ? "bg-[var(--ok)]"
            : fill >= 20
            ? "bg-[var(--warn)]"
            : "bg-[var(--err)]";

          return (
            <button
              key={seg.accountId}
              type="button"
              aria-pressed={activeId === seg.accountId}
              onClick={() => setSelectedAccountId(seg.accountId)}
              title={`${seg.label} · ${detail}`}
              style={{ flex: 1 }}
              className={`relative h-full overflow-hidden rounded-[var(--radius-sm)] bg-[var(--surface-2)] ${
                activeId === seg.accountId ? "border border-[var(--fg)]" : ""
              }`}
            >
              <div
                className={`h-full w-full transition-transform duration-[var(--dur-sheet)] ease-[var(--ease-out)] ${barColor}`}
                style={{ transform: `scaleX(${fill / 100})`, transformOrigin: "left center" }}
              />
            </button>
          );
        })}
      </div>

      <div className="mt-3 flex flex-wrap gap-2">
        {segs.map((seg) => {
          const quota = seg.unlimited ? "∞" : seg.remainingPercent !== null ? `${Math.round(seg.remainingPercent)}%` : seg.balance ?? "—";
          const isSelected = seg.accountId === activeId;
          return (
            <button
              key={seg.accountId}
              type="button"
              aria-pressed={isSelected}
              onClick={() => setSelectedAccountId(seg.accountId)}
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] tabular-nums ${
                isSelected
                  ? "bg-[var(--cr-fill-2)] font-medium text-[var(--fg)]"
                  : "bg-[var(--cr-fill)] text-[var(--fg-2)] hover:text-[var(--fg)]"
              }`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${seg.healthy ? "bg-[var(--ok)]" : "bg-[var(--err)]"}`} />
              <VendorBrandIcon idOrName={seg.agent || seg.vendor} size={14} framed={false} />
              <span>{seg.label}</span>
              <span className="font-mono">{quota}</span>
            </button>
          );
        })}
      </div>

      {activeSeg && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 pt-2 text-xs">
          <div className="space-y-0.5 text-[var(--fg-2)]">
            <div className="font-medium text-[var(--fg)]">
              {activeSeg.label} {activeSeg.plan ? `(${activeSeg.plan})` : ""} · 并发 {activeSeg.activeLeases}/{activeSeg.concurrencyLimit}
            </div>
            <div className="text-[11px] text-[var(--fg-3)]">
              标签：{activeSeg.poolTags.length ? activeSeg.poolTags.join(", ") : "默认"}
              {activeSeg.resetsAt ? ` · 重置：${activeSeg.resetsAt}` : ""}
            </div>
          </div>
          {onSelectInstance && activeSeg.source === "instance" && (
            <Button
              onClick={() => onSelectInstance(activeSeg.accountId)}
              variant="primary" size="sm"
            >
              用此号开新线程
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function ProviderDetailDrawer({
  prov,
  busy,
  onBusyChange,
  onReload,
  onNotice,
  onError,
}: {
  prov: any;
  busy: boolean;
  onBusyChange: (v: boolean) => void;
  onReload: () => Promise<void>;
  onNotice: (msg: string | null) => void;
  onError: (msg: string | null) => void;
}) {
  const objectKeys = useMemo(
    () => (Array.isArray(prov.keys) ? prov.keys.filter((k: unknown): k is Record<string, any> => Boolean(k && typeof k === "object")) : []),
    [prov.keys],
  );
  const [singleKey, setSingleKey] = useState("");
  const [singleKeyName, setSingleKeyName] = useState("");
  const [singleWeight, setSingleWeight] = useState("1");
  const [batchText, setBatchText] = useState("");
  const [showBatch, setShowBatch] = useState(false);
  // iter-1203 P0-1: a key can be kept for one role (VaultKey.only); other roles, the gateway and bots do not see it.
  const roleList = useRoleList();

  const [useFirst, setUseFirst] = useState(Boolean(prov.useFirst));
  const [noStandIn, setNoStandIn] = useState(Boolean(prov.noStandIn));
  const [autoCooldown, setAutoCooldown] = useState(Boolean(prov.autoCooldown));
  const [defaultModel, setDefaultModel] = useState(String(prov.defaultModel ?? ""));
  const [modelMapText, setModelMapText] = useState(() =>
    prov.modelMap && typeof prov.modelMap === "object"
      ? Object.entries(prov.modelMap).map(([k, v]) => `${k}=${String(v)}`).join("\n")
      : "",
  );

  const runKeyAction = async (fn: () => Promise<void>) => {
    onBusyChange(true);
    onError(null);
    try {
      await fn();
      await onReload();
    } catch (err: any) {
      onError(err?.message || "操作失败");
    } finally {
      onBusyChange(false);
    }
  };

  const addSingleKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!singleKey.trim()) return;
    await runKeyAction(async () => {
      await apiFetch(`/api/pool/${encodeURIComponent(prov.id)}/keys`, {
        method: "POST",
        body: JSON.stringify({
          key: singleKey.trim(),
          name: singleKeyName.trim() || undefined,
          weight: Math.max(1, Math.min(100, Number(singleWeight) || 1)),
        }),
      });
      setSingleKey("");
      setSingleKeyName("");
      onNotice(`已向 ${prov.name} 新增密钥`);
    });
  };

  const importBatchKeys = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!batchText.trim()) return;
    await runKeyAction(async () => {
      const res = await apiFetch<{ added?: unknown[]; skippedDuplicates?: number }>(
        `/api/pool/${encodeURIComponent(prov.id)}/keys/batch`,
        { method: "POST", body: JSON.stringify({ text: batchText }) },
      );
      setBatchText("");
      setShowBatch(false);
      onNotice(`已批量导入 ${res.added?.length ?? 0} 把密钥（跳过重复 ${res.skippedDuplicates ?? 0} 把）`);
    });
  };

  const saveChannelOptions = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedMap: Record<string, string> = {};
    for (const rawLine of modelMapText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || !line.includes("=")) continue;
      const eq = line.indexOf("=");
      const from = line.slice(0, eq).trim();
      const to = line.slice(eq + 1).trim();
      if (from && to) parsedMap[from] = to;
    }
    await runKeyAction(async () => {
      await apiFetch(`/api/pool/${encodeURIComponent(prov.id)}`, {
        method: "PATCH",
        body: JSON.stringify({
          useFirst,
          noStandIn,
          autoCooldown,
          defaultModel: defaultModel.trim() || undefined,
          modelMap: parsedMap,
        }),
      });
      onNotice(`已更新 ${prov.name} 的调度策略与模型映射`);
    });
  };

  return (
    <div className="mt-3 space-y-4 pt-3 text-xs" data-testid={`provider-drawer-${prov.id}`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="font-semibold text-[var(--fg)]">多密钥轮换池（{objectKeys.length} 把）</span>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            disabled={busy}
            onClick={() =>
              void runKeyAction(async () => {
                const res = await apiFetch<{ results?: Array<{ ok?: boolean }> }>(`/api/pool/${encodeURIComponent(prov.id)}/test`, {
                  method: "POST",
                  body: JSON.stringify({ all: true }),
                });
                const okCount = (res.results ?? []).filter((r) => r.ok).length;
                onNotice(`${prov.name} 全部密钥探测完成：${okCount}/${res.results?.length ?? 0} 可用`);
              })
            }
            size="sm"
          >
            测试全部密钥
          </Button>
          <Button
            disabled={busy}
            onClick={() =>
              void runKeyAction(async () => {
                await apiFetch(`/api/pool/${encodeURIComponent(prov.id)}/reset`, { method: "POST", body: "{}" });
                onNotice(`已解除 ${prov.name} 的全部冷却状态`);
              })
            }
            size="sm"
          >
            <TimerReset />
            <span>重置冷却</span>
          </Button>
          <Button
            onClick={() => setShowBatch((v) => !v)}
            size="sm"
          >
            {showBatch ? "收起批量导入" : "批量导入 Key"}
          </Button>
        </div>
      </div>

      {objectKeys.length > 0 && (
        <div className="space-y-2">
          {objectKeys.map((k: Record<string, any>) => {
            const state = k.live?.state ?? (k.enabled === false ? "off" : "ok");
            return (
              <div
                key={String(k.id)}
                className="flex flex-wrap items-center justify-between gap-2.5 rounded-[var(--radius-sm)] bg-[var(--cr-fill)] px-3.5 py-2.5"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span
                    className={`h-2 w-2 shrink-0 rounded-full ${
                      state === "ok" ? "bg-[var(--ok)]" : state === "rest" ? "bg-[var(--warn)]" : "bg-[var(--fg-3)]"
                    }`}
                  />
                  <span className="truncate font-medium text-[var(--fg)]">{k.name || "默认密钥"}</span>
                  {k.hint && <span className="font-mono text-[11px] text-[var(--fg-3)]">***{k.hint}</span>}
                  <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 font-mono text-[10px] text-[var(--fg-2)]">
                    w:{k.weight ?? 1}
                  </span>
                  {k.usage && (
                    <span className="text-[11px] text-[var(--fg-3)] tabular-nums">
                      {k.usage.calls ?? 0} 次 · {fmtCompactNum(k.usage.tokens)} tok
                    </span>
                  )}
                  {keyNeedsReauth(k) && <span title={REAUTH_TITLE} className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[10px] text-[var(--err)]">{REAUTH_LABEL}</span>}
                  {k.live?.reason && (
                    <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[10px] text-[var(--warn)]">
                      {k.live.reason}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <KeyRoleOnlySelect keyLabel={k.name || k.hint || k.id} only={k.only} roles={roleList} disabled={busy}
                    onChange={(only) => void runKeyAction(async () => {
                      await apiFetch(`/api/pool/${encodeURIComponent(prov.id)}/keys/${encodeURIComponent(k.id)}`, { method: "PATCH", body: JSON.stringify({ only }) });
                    })} />
                  <Button
                    disabled={busy}
                    onClick={() =>
                      void runKeyAction(async () => {
                        await apiFetch(`/api/pool/${encodeURIComponent(prov.id)}/keys/${encodeURIComponent(k.id)}`, {
                          method: "PATCH",
                          body: JSON.stringify({ enabled: k.enabled === false }),
                        });
                      })
                    }
                    size="sm"
                  >
                    {k.enabled === false ? "启用" : "停用"}
                  </Button>
                  <ConfirmActionButton
                    ariaLabel={`删除密钥 ${k.name || k.hint || k.id}`}
                    confirmLabel="确认删除"
                    onConfirm={() =>
                      runKeyAction(async () => {
                        await apiFetch(`/api/pool/${encodeURIComponent(prov.id)}/keys/${encodeURIComponent(k.id)}`, {
                          method: "DELETE",
                        });
                      })
                    }
                  >
                    <Trash2 />
                  </ConfirmActionButton>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {showBatch ? (
        <form noValidate onSubmit={importBatchKeys} className="space-y-2.5 pt-2">
          <textarea
            rows={3}
            className="crane-field font-mono text-[11px]"
            aria-label="批量导入多把 Key"
            placeholder="每行一把密钥，支持 key 或 名称=key 格式，自动去重"
            value={batchText}
            onChange={(e) => setBatchText(e.target.value)}
          />
          <div className="flex justify-end gap-2">
            <Button size="sm" onClick={() => setShowBatch(false)}>取消</Button>
            <Button type="submit" disabled={busy || !batchText.trim()} variant="primary" size="sm">确认批量导入</Button>
          </div>
        </form>
      ) : (
        <form noValidate onSubmit={addSingleKey} className="grid grid-cols-1 gap-2 sm:grid-cols-[120px_minmax(0,1fr)_72px_auto]">
          <input
            type="text"
            className="crane-field"
            placeholder="别名（可选）"
            aria-label="新增密钥别名"
            value={singleKeyName}
            onChange={(e) => setSingleKeyName(e.target.value)}
          />
          <input
            type="password"
            className="crane-field"
            placeholder="新增一把 API Key (sk-...)"
            aria-label="新增密钥"
            value={singleKey}
            onChange={(e) => setSingleKey(e.target.value)}
          />
          <input
            type="number"
            min={1}
            max={100}
            className="crane-field tabular-nums"
            title="权重 (1..100)"
            aria-label="密钥权重"
            value={singleWeight}
            onChange={(e) => setSingleWeight(e.target.value)}
          />
          <Button type="submit" disabled={busy || !singleKey.trim()} size="sm">
            <Plus />
            <span>新增密钥</span>
          </Button>
        </form>
      )}

      <form noValidate onSubmit={saveChannelOptions} className="space-y-3 pt-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-semibold text-[var(--fg)]">调度属性与模型映射</span>
          <Button type="submit" disabled={busy} variant="primary" size="sm">保存渠道策略</Button>
        </div>
        <div className="flex flex-wrap gap-4 text-[11px] text-[var(--fg)]">
          <label className="inline-flex items-center gap-1.5">
            <input type="checkbox" checked={useFirst} onChange={(e) => setUseFirst(e.target.checked)} />
            <span>优先调度 (UseFirst)</span>
          </label>
          <label className="inline-flex items-center gap-1.5">
            <input type="checkbox" checked={noStandIn} onChange={(e) => setNoStandIn(e.target.checked)} />
            <span>禁止通配兜底 (NoStandIn)</span>
          </label>
          <label className="inline-flex items-center gap-1.5">
            <input type="checkbox" checked={autoCooldown} onChange={(e) => setAutoCooldown(e.target.checked)} />
            <span>零额度自动休息 (AutoCooldown)</span>
          </label>
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <label className="grid gap-1">
            <span className="text-[11px] text-[var(--fg-2)]">默认模型</span>
            <input
              type="text"
              className="crane-field"
              aria-label="渠道默认模型"
              placeholder="例如 deepseek-chat"
              value={defaultModel}
              onChange={(e) => setDefaultModel(e.target.value)}
            />
          </label>
          <label className="grid gap-1">
            <span className="text-[11px] text-[var(--fg-2)]">模型名称映射（每行 请求模型=目标模型）</span>
            <textarea
              rows={2}
              className="crane-field font-mono text-[11px]"
              aria-label="模型名称映射"
              placeholder="claude-sonnet-4=deepseek-chat"
              value={modelMapText}
              onChange={(e) => setModelMapText(e.target.value)}
            />
          </label>
        </div>
      </form>
    </div>
  );
}

export function QuotaConsoleModal({
  onSelectInstance,
}: {
  onSelectInstance?: (instanceId: string) => void;
}) {
  const open = useAppStore((s) => s.quotaOpen);
  const setModal = useAppStore((s) => s.setModal);
  const instances = useAppStore((s) => s.instances);
  const setInstances = useAppStore((s) => s.setInstances);
  const quotas = useAppStore((s) => s.quotas);
  const setQuotas = useAppStore((s) => s.setQuotas);

  const entry = useAppStore((s) => s.quotaEntry);
  const [selectedTab, setTab] = useState<QuotaTab>("quotas");
  const tab = entry ?? selectedTab;
  useEffect(() => {
    if (open && entry) {
      setTab(entry);
      useAppStore.setState({ quotaEntry: undefined });
    }
  }, [open, entry]);
  const switchPanel = (next: QuotaTab) => {
    setTab(next);
    document.getElementById(`${panelId}-tab-${next}`)?.focus();
  };
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const panelId = useId();
  const overviewRequest = useRef<AbortController | null>(null);
  const usageRequest = useRef<AbortController | null>(null);

  const [newAgent, setNewAgent] = useState("claude-code");
  const [newName, setNewName] = useState("");
  const [newTags, setNewTags] = useState("subagent-idle");
  const [newPurpose, setNewPurpose] = useState<PoolPurpose | "">("");
  const [newPurposeError, setNewPurposeError] = useState("");

  const [routing, setRouting] = useState({
    mode: "idle-first" as "role" | "idle-first",
    poolTags: "subagent-idle",
    agent: "",
    model: "",
    excludeParentAccount: true,
    fallbackToRolePool: true,
    leaseTimeoutMs: 300000,
    maxFailoverAttempts: 3,
  });

  const [poolData, setPoolData] = useState<{ providers: any[]; presets: any[]; lockedCredentialStores?: unknown }>({ providers: [], presets: [] });
  const [gwStatus, setGwStatus] = useState<any>(null);
  const [gatewayRead, setGatewayRead] = useState(false);
  const [routingRead, setRoutingRead] = useState(false);
  const [schedTasks, setSchedTasks] = useState<any[]>([]);
  const [usageSummary, setUsageSummary] = useState<UsageSummaryView | null>(null);
  const [usageRange, setUsageRange] = useState<UsageRange>("month");
  const [expandedProvIds, setExpandedProvIds] = useState<string[]>([]);

  const [snippetAgent, setSnippetAgent] = useState<"claude" | "codex" | "gemini" | "opencode">("claude");
  const [snippetText, setSnippetText] = useState("");
  const [rotatedToken, setRotatedToken] = useState<string | null>(null);

  // Auto-Pick failover group draft
  const [groupIdDraft, setGroupIdDraft] = useState("");
  const [groupStrategyDraft, setGroupStrategyDraft] = useState<AutoPickGroup["strategy"]>("highest-quota");
  const [candProviderDraft, setCandProviderDraft] = useState("");
  const [candModelDraft, setCandModelDraft] = useState("");
  const [groupCandidatesDraft, setGroupCandidatesDraft] = useState<AutoPickCandidate[]>([]);

  const [vaultPreset, setVaultPreset] = useState("openai");
  const [vaultName, setVaultName] = useState("");
  const [vaultKey, setVaultKey] = useState("");
  const [vaultPurpose, setVaultPurpose] = useState<PoolPurpose | "">("");
  const [vaultPurposeError, setVaultPurposeError] = useState("");
  const [vaultBaseUrl, setVaultBaseUrl] = useState("");
  const [showCustomUrl, setShowCustomUrl] = useState(false);

  const loadUsage = useCallback(async (range: UsageRange) => {
    usageRequest.current?.abort();
    const request = new AbortController();
    usageRequest.current = request;
    setUsageError(null);
    try {
      const res = await apiFetch<UsageSummaryView>(`/api/usage?since=${encodeURIComponent(range)}`, { signal: request.signal });
      if (!request.signal.aborted && res && typeof res === "object") setUsageSummary(res);
    } catch {
      if (!request.signal.aborted) setUsageError("用量暂时无法读取");
    }
  }, []);

  const loadAll = useCallback(async () => {
    overviewRequest.current?.abort();
    const request = new AbortController();
    overviewRequest.current = request;
    setLoadError(null);
    setGatewayRead(false);
    setRoutingRead(false);
    const requestData = async <T,>(path: string, update: (value: T) => void) => {
      const value = await apiFetch<T>(path, { signal: request.signal });
      if (request.signal.aborted) return;
      if (value == null) throw new Error("未收到配置");
      update(value);
    };
    const results = await Promise.allSettled([
      requestData<{ instances: ProviderInstanceSummary[] }>("/api/provider-instances", (value) => setInstances(value.instances ?? [])),
      requestData<UnifiedQuotaData>("/api/quotas/unified", setQuotas),
      requestData<any>("/api/subagent-routing", (routeRes) => {
        if (routeRes?.mode !== "role" && routeRes?.mode !== "idle-first") throw new Error("分流配置格式不正确");
        setRouting({
          mode: routeRes.mode === "role" ? "role" : "idle-first",
          poolTags: Array.isArray(routeRes.poolTags) ? routeRes.poolTags.join(", ") : "",
          agent: routeRes.agent ?? "",
          model: routeRes.model ?? "",
          excludeParentAccount: routeRes.excludeParentAccount !== false,
          fallbackToRolePool: routeRes.fallbackToRolePool !== false,
          leaseTimeoutMs: Number(routeRes.leaseTimeoutMs ?? 300000),
          maxFailoverAttempts: Number(routeRes.maxFailoverAttempts ?? 3),
        });
        setRoutingRead(true);
      }),
      requestData<{ providers: any[]; presets: any[] }>("/api/pool", (value) => {
        if (!Array.isArray(value?.providers)) throw new Error("无效的渠道列表");
        setPoolData({ ...value, presets: Array.isArray(value.presets) ? value.presets : [] });
        const gatewayProviders = value.providers.filter((provider) => provider.gatewayEligible !== false);
        setCandProviderDraft((previous) => gatewayProviders.some((provider) => provider.id === previous) ? previous : gatewayProviders[0]?.id ?? "");
      }),
      requestData<any>("/api/gateway/status", (value) => {
        if (!Array.isArray(value?.autoPickGroups)) throw new Error("路由组配置格式不正确");
        setGwStatus(value);
        setGatewayRead(true);
      }),
      requestData<{ tasks: any[] }>("/api/scheduler/tasks", (value) => setSchedTasks(value.tasks ?? [])),
    ]);
    if (!request.signal.aborted && results.some((result) => result.status === "rejected")) {
      setLoadError("部分算力数据加载失败，已显示读取成功的内容");
    }
  }, [setInstances, setQuotas]);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setNotice(null);
    void loadAll();
    return () => overviewRequest.current?.abort();
  }, [open, loadAll]);

  useEffect(() => {
    if (!open) return;
    setUsageSummary(null);
    void loadUsage(usageRange);
    return () => usageRequest.current?.abort();
  }, [open, usageRange, loadUsage]);

  const refreshQuotas = async () => {
    setBusy(true);
    setError(null);
    try {
      const snap = await apiFetch<UnifiedQuotaData>("/api/quotas/unified/refresh", {
        method: "POST",
        body: JSON.stringify({ probeInstances: true }),
      });
      setQuotas(snap);
      const instRes = await apiFetch<{ instances: ProviderInstanceSummary[] }>("/api/provider-instances");
      setInstances(instRes.instances ?? []);
      setNotice("已探测并刷新所有实例额度");
    } catch (err: any) {
      setError(err?.message || "刷新失败");
    } finally {
      setBusy(false);
    }
  };

  const handleImportT3 = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await apiFetch<{ imported: any[]; skipped: number }>("/api/provider-instances/import-t3", {
        method: "POST",
        body: JSON.stringify({}),
      });
      await loadAll();
      setNotice(`已导入 ${res.imported?.length ?? 0} 个 Antigravity 实例（跳过 ${res.skipped ?? 0} 个已有）`);
    } catch (err: any) {
      setError(err?.message || "导入失败");
    } finally {
      setBusy(false);
    }
  };

  const handleCreateInstance = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!newPurpose) { setNewPurposeError(PURPOSE_REQUIRED); e.currentTarget.querySelector<HTMLInputElement>("input[name='purpose']")?.focus(); return; }
    setNewPurposeError("");
    setBusy(true);
    setError(null);
    try {
      const tags = newTags.split(",").map((s) => s.trim()).filter(Boolean);
      await apiFetch("/api/provider-instances", {
        method: "POST",
        body: JSON.stringify({
          agent: newAgent, purpose: newPurpose,
          displayName: newName.trim() || `${newAgent} #${instances.length + 1}`,
          poolTags: tags,
          provision: true,
          syncMcp: true,
        }),
      });
      setNewName("");
      setNewPurpose("");
      await loadAll();
      setNotice("已创建合规隔离 CLI 账号实例并同步共享配置");
    } catch (err: any) {
      setError(err?.message || "创建实例失败");
    } finally {
      setBusy(false);
    }
  };

  const runInstanceAction = async (id: string, action: "probe" | "login" | "sync-mcp" | "delete") => {
    setBusy(true);
    setError(null);
    try {
      if (action === "delete") {
        await apiFetch(`/api/provider-instances/${encodeURIComponent(id)}`, { method: "DELETE" });
        setNotice("已移除实例配置");
      } else if (action === "probe") {
        await apiFetch(`/api/provider-instances/${encodeURIComponent(id)}/probe`, { method: "POST", body: "{}" });
        setNotice("探测完成");
      } else if (action === "sync-mcp") {
        await apiFetch(`/api/provider-instances/${encodeURIComponent(id)}/sync-mcp`, { method: "POST", body: "{}" });
        setNotice("已安全合并 MCP Servers 并联接共享 Skills / 规则");
      } else {
        const res = await apiFetch<{ command?: string; hint?: string }>(`/api/provider-instances/${encodeURIComponent(id)}/login`, {
          method: "POST",
          body: JSON.stringify({ launch: true }),
        });
        setNotice(res.hint || (res.command ? `已拉起登录命令: ${res.command}` : "已触发官方登录"));
      }
      await loadAll();
    } catch (err: any) {
      setError(err?.message || "操作失败");
    } finally {
      setBusy(false);
    }
  };

  const saveSubagentRouting = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!routingRead || busy) return;
    setBusy(true);
    setError(null);
    try {
      await apiFetch("/api/subagent-routing", {
        method: "PATCH",
        body: JSON.stringify({
          mode: routing.mode,
          poolTags: routing.poolTags.split(",").map((s) => s.trim()).filter(Boolean),
          agent: routing.agent.trim() || undefined,
          model: routing.model.trim() || undefined,
          excludeParentAccount: routing.excludeParentAccount,
          fallbackToRolePool: routing.fallbackToRolePool,
          leaseTimeoutMs: routing.leaseTimeoutMs,
          maxFailoverAttempts: routing.maxFailoverAttempts,
        }),
      });
      setNotice("子智能体闲置分流策略已保存");
    } catch (err: any) {
      setError(err?.message || "保存路由策略失败");
    } finally {
      setBusy(false);
    }
  };

  const vaultUrlErrId = useId();
  const vaultUrlRef = useRef<HTMLInputElement>(null);
  const [vaultUrlError, setVaultUrlError] = useState("");

  const addVaultProvider = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (vaultBaseUrl.trim() && !isValidHttpUrl(vaultBaseUrl)) {
      setVaultUrlError("自定义 Base URL 需以 http:// 或 https:// 开头");
      vaultUrlRef.current?.focus();
      return;
    }
    setVaultUrlError("");
    if (!vaultPurpose) { setVaultPurposeError(PURPOSE_REQUIRED); e.currentTarget.querySelector<HTMLInputElement>("input[name='purpose']")?.focus(); return; }
    setVaultPurposeError("");
    setBusy(true);
    setError(null);
    try {
      await apiFetch("/api/pool", {
        method: "POST",
        body: JSON.stringify({
          preset: vaultPreset, purpose: vaultPurpose,
          name: vaultName.trim() || undefined,
          key: vaultKey.trim() || undefined,
          baseUrl: vaultBaseUrl.trim() || undefined,
        }),
      });
      setVaultName("");
      setVaultKey("");
      setVaultBaseUrl("");
      setVaultPurpose("");
      await loadAll();
      setNotice("已添加到 API 渠道");
    } catch (err: any) {
      setError(err?.message || "添加 API 提供商失败");
    } finally {
      setBusy(false);
    }
  };

  const toggleGateway = async (patch: Record<string, unknown>) => {
    if (!gatewayRead || busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = await apiFetch("/api/gateway/config", { method: "PATCH", body: JSON.stringify(patch) });
      setGwStatus(next);
      setNotice("路由配置已更新");
    } catch (err: any) {
      setError(err?.message || "路由配置更新失败");
    } finally {
      setBusy(false);
    }
  };

  const loadSnippet = async (agent: "claude" | "codex" | "gemini" | "opencode") => {
    setSnippetAgent(agent);
    try {
      const res = await apiFetch<{
        bash?: string;
        powershell?: string;
        exportScript?: string;
        env?: Record<string, string>;
      }>(`/api/gateway/snippet?agent=${agent}`);
      if (res.powershell || res.bash) {
        setSnippetText(`# PowerShell\n${res.powershell ?? ""}\n\n# Bash / Zsh\n${res.bash ?? ""}`.trim());
      } else {
        setSnippetText(res.exportScript || JSON.stringify(res.env ?? res, null, 2));
      }
    } catch (err: any) {
      setError(err?.message || "获取接入片段失败");
    }
  };

  const saveAutoPickGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!gatewayRead || busy || !Array.isArray(gwStatus?.autoPickGroups)) return;
    const id = groupIdDraft.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/^-+|-+$/g, "");
    if (!id) {
      setError("请输入故障转移路由组 ID（如 coding-auto）");
      return;
    }
    const existing: AutoPickGroup[] = gwStatus.autoPickGroups;
    const nextGroups = [
      ...existing.filter((g) => g.id !== id),
      { id, name: id, strategy: groupStrategyDraft, candidates: groupCandidatesDraft },
    ];
    setBusy(true);
    setError(null);
    try {
      const next = await apiFetch("/api/gateway/config", {
        method: "PATCH",
        body: JSON.stringify({ autoPickGroups: nextGroups }),
      });
      setGwStatus(next);
      setGroupIdDraft("");
      setGroupCandidatesDraft([]);
      setNotice(`已保存故障转移组 auto:${id}`);
    } catch (err: any) {
      setError(err?.message || "保存故障转移组失败");
    } finally {
      setBusy(false);
    }
  };

  const removeAutoPickGroup = async (id: string) => {
    if (!gatewayRead || busy || !Array.isArray(gwStatus?.autoPickGroups)) return;
    const existing: AutoPickGroup[] = gwStatus.autoPickGroups;
    const nextGroups = existing.filter((g) => g.id !== id);
    await toggleGateway({ autoPickGroups: nextGroups });
  };

  const toggleExpandProvider = (id: string) => {
    setExpandedProvIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const healthyCount = quotas?.summary?.healthyAccounts;
  const totalTokens = (usageSummary?.totals?.input ?? 0) + (usageSummary?.totals?.output ?? 0);
  const cachePct = Math.round((usageSummary?.totals?.cacheRate ?? 0) * 100);
  const activeLeases = quotas?.summary?.activeLeases ?? instances.reduce((acc, i) => acc + (i.activeLeases || 0), 0);
  const autoGroups: AutoPickGroup[] = Array.isArray(gwStatus?.autoPickGroups) ? gwStatus.autoPickGroups : [];
  const gatewayProviders = poolData.providers.filter((provider) => provider.gatewayEligible !== false);
  // iter-1203: a channel whose only credentials are sign-ins (ChatGPT / plugin OAuth) is a 登录账号; everything else is an API 渠道.
  const isLoginChannel = (p: any) => Array.isArray(p?.accounts) && p.accounts.length > 0 && !(Array.isArray(p?.keys) && p.keys.length > 0);
  const apiProviders = poolData.providers.filter((p) => !isLoginChannel(p));
  const loginProviders = poolData.providers.filter(isLoginChannel);
  /** One channel card (API 渠道 and 登录账号 blocks share it). */
  const instanceKey = useCallback((inst: ProviderInstanceSummary) => inst.id, []);
  const barKey = useCallback((bar: { id: string }) => bar.id, []);
  const providerKey = useCallback((prov: any) => String(prov.id), []);
  const providerCard = (prov: any) => {
                const expanded = expandedProvIds.includes(prov.id);
                return (
                  <div
                    key={prov.id}
                    className="rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--panel)] px-4 py-3.5 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex min-w-0 flex-1 items-center gap-3">
                        <VendorBrandIcon idOrName={prov.preset || prov.id || prov.name} size={28} />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5 font-semibold text-[var(--fg)]">
                            <span>{prov.name}</span>
                            <span className="font-mono text-[11px] font-normal text-[var(--fg-3)]">({prov.protocol})</span> <PurposeTag purpose={prov.purpose} />
                            {prov.retired && <span title={prov.retiredReason} className="rounded-full bg-[var(--cr-fill)] px-2 py-0.5 text-[10px] text-[var(--err)]">已停用</span>}
                            {prov.useFirst && <span className="rounded-full bg-[var(--cr-fill)] px-2 py-0.5 text-[10px] text-[var(--fg)]">UseFirst</span>}
                            {providerNeedsReauth(prov) && <span title={REAUTH_TITLE} className="rounded-full bg-[var(--cr-fill)] px-2 py-0.5 text-[10px] text-[var(--err)]">{REAUTH_LABEL}</span>}
                            {providerProxyLost(prov) && <span title={PROXY_LOST_TITLE} className="rounded-full bg-[var(--cr-fill)] px-2 py-0.5 text-[10px] text-[var(--err)]">{PROXY_LOST_LABEL}</span>}
                            {prov.checked && (
                              <span
                                className={`rounded-full bg-[var(--cr-fill)] px-2 py-0.5 text-[10px] tabular-nums ${
                                  prov.checked.ok ? "text-[var(--ok)]" : "text-[var(--err)]"
                                }`}
                              >
                                {prov.checked.ok ? `正常${prov.checked.ms ? ` ${prov.checked.ms}ms` : ""}` : "异常"}
                              </span>
                            )}
                          </div>
                          <div className="truncate text-[11px] text-[var(--fg-3)]">
                            {prov.accounts?.length
                              ? `${prov.accounts.length} 个原生账号`
                              : `${prov.keys?.length ?? 0} 个密钥`}{" "}
                            · {prov.models?.length ?? 0} 个模型 · {prov.baseUrl || "预设端点"}
                          </div>
                          {prov.retired && (
                            <div className="mt-0.5 text-[11px] text-[var(--err)]" role="note">{prov.retiredReason || "此旧版网关已停用，请配置直连渠道或原生订阅。"}可直接删除此渠道。</div>
                          )}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <select
                          aria-label={`${prov.name} 路由策略`}
                          value={prov.mode || "rotate"}
                          onChange={async (e) => {
                            setError(null);
                            try {
                              await apiFetch(`/api/pool/${encodeURIComponent(prov.id)}`, {
                                method: "PATCH",
                                body: JSON.stringify({ mode: e.target.value }),
                              });
                              await loadAll();
                            } catch (err: any) {
                              setError(err?.message || "更新路由策略失败");
                            }
                          }}
                          className="crane-select h-7 w-auto text-[12px]"
                        >
                          {PICK_MODES.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
                        </select>
                        <Button
                          onClick={async () => {
                            setError(null);
                            setNotice(null);
                            try {
                              const r = await apiFetch<any>(`/api/pool/${encodeURIComponent(prov.id)}/test`, { method: "POST", body: "{}" });
                              if (r.ok) {
                                setNotice(`${prov.name} 连通正常${r.ms ? ` (${r.ms}ms)` : ""}`);
                                await loadAll();
                              } else {
                                setError(`${prov.name}: ${r.error || "连通探测失败"}`);
                              }
                            } catch (err: any) {
                              setError(err?.message || `${prov.name} 探测失败`);
                            }
                          }}
                          size="sm"
                        >
                          测试
                        </Button>
                        <Button aria-expanded={expanded} onClick={() => toggleExpandProvider(prov.id)} size="sm">
                          <SlidersHorizontal />
                          <span>密钥与映射</span>
                          {expanded ? <ChevronDown /> : <ChevronRight />}
                        </Button>
                        <ConfirmActionButton
                          ariaLabel={`删除 ${prov.name}`}
                          confirmLabel="确认删除"
                          onConfirm={async () => {
                            setError(null);
                            try {
                              await apiFetch(`/api/pool/${encodeURIComponent(prov.id)}`, { method: "DELETE" });
                              await loadAll();
                              setNotice(`已删除 API 渠道 ${prov.name}`);
                            } catch (err: any) {
                              setError(err?.message || "删除 API 渠道失败");
                            }
                          }}
                        >
                          <Trash2 />
                        </ConfirmActionButton>
                      </div>
                    </div>

                    {expanded && <ProviderDetailDrawer prov={prov} busy={busy} onBusyChange={setBusy} onReload={loadAll} onNotice={setNotice} onError={setError} />}
                  </div>
                );
  };

  return (
    <Dialog
      open={open}
      onClose={() => setModal("quotaOpen", false)}
      title="Code 算力舱与额度 (Ctrl+U)"
      maxWidth="max-w-5xl"
    >
      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs tabular-nums empty:hidden text-[var(--fg-2)]" data-testid="quota-kpi-strip">
        {(instances.length > 0 || poolData.providers.length > 0 || Boolean(healthyCount)) && <>
          <span>{instances.length} CLI · {poolData.providers.length} 渠道</span>
          <span>{healthyCount === undefined ? "额度尚未读取" : `${healthyCount} 个账号可用`}</span>
        </>}
        {gwStatus?.maskingEnabled === false && <span className="text-[var(--warn)]">脱敏已关闭</span>}
        {gwStatus?.running && <span>独立端口运行中 · {gwStatus.actualPort}</span>}
        {totalTokens > 0 && <span>{fmtCompactNum(totalTokens)} tok · 缓存命中 {cachePct}%{usageSummary?.totals?.cost ? ` · $${usageSummary.totals.cost.toFixed(2)}` : ""}</span>}
        {(autoGroups.length > 0 || activeLeases > 0) && <span>{autoGroups.length} 路由组 · 租约 {activeLeases}</span>}
        {poolData.providers.length > 0 && (
            <ConfirmActionButton
              disabled={busy}
              ariaLabel="清除全部渠道冷却"
              confirmLabel="确认清除冷却"
              onConfirm={async () => {
                setBusy(true);
                setError(null);
                try {
                  await apiFetch("/api/pool/reset", { method: "POST", body: "{}" });
                  await loadAll();
                  setNotice("已清除全部通道冷却状态");
                } catch (problem) {
                  setError(problem instanceof Error ? problem.message : "清除冷却失败");
                }
                finally { setBusy(false); }
              }}
              className="text-[11px] font-medium text-[var(--fg)] hover:underline"
            >
              清除冷却
            </ConfirmActionButton>
        )}
      </div>

      <div className="mb-5 flex items-center justify-between gap-3">
        <div className="grid min-w-0 flex-1 grid-cols-3 items-center gap-1 sm:flex sm:flex-wrap" role="tablist" aria-label="额度与路由视图"
          onKeyDown={(event) => {
            const current = QUOTA_TABS.findIndex((item) => item.id === tab);
            const last = QUOTA_TABS.length - 1;
            const next = event.key === "ArrowLeft" ? (current + last) % QUOTA_TABS.length
              : event.key === "ArrowRight" ? (current + 1) % QUOTA_TABS.length
              : event.key === "Home" ? 0 : event.key === "End" ? last : -1;
            if (next < 0) return;
            event.preventDefault();
            setTab(QUOTA_TABS[next].id);
            event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
          }}>
          {QUOTA_TABS.map((t) => {
            const active = tab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                id={`${panelId}-tab-${t.id}`}
                aria-controls={panelId}
                aria-label={t.label}
                tabIndex={active ? 0 : -1}
                aria-selected={active}
                onClick={() => setTab(t.id)}
                className={`relative inline-flex min-w-0 items-center justify-center px-1 py-2.5 text-center text-xs font-medium sm:shrink-0 sm:px-3.5 ${
                  active
                    ? "text-[var(--fg)] after:absolute after:inset-x-2 after:bottom-0 after:border-b-2 after:border-[var(--accent)]"
                    : "text-[var(--fg-2)] hover:text-[var(--fg)]"
                }`}
              >
                {t.id === "gateway" ? <><span className="sm:hidden">路由</span><span className="hidden sm:inline">{t.short}</span></> : <span>{t.short}</span>}
              </button>
            );
          })}
        </div>
        <Button
          disabled={busy}
          aria-label="探测并刷新全部" title="探测并刷新全部"
          onClick={refreshQuotas}
          size="sm" className="shrink-0"
        >
          <RefreshCw className={busy ? "crane-refreshing-icon" : undefined} />
          <span className="hidden md:inline">探测并刷新全部</span>
        </Button>
      </div>

      <InlineBanner tone="success" message={notice} onDismiss={() => setNotice(null)} className="mb-3" />
      <InlineBanner tone="error" message={error} onDismiss={() => setError(null)} className="mb-3" />
      {loadError && <div className="mb-3 flex items-center gap-2 text-xs" role="status">
        <span>{loadError}</span>
        <Button size="sm" onClick={() => void loadAll()}>重试加载</Button>
      </div>}

      <div role="tabpanel" id={panelId} aria-labelledby={`${panelId}-tab-${tab}`}>
      {tab === "quotas" && (
        <div className="space-y-4">
          <div className="space-y-3">
            {quotas?.bars?.length ? (
              <VirtualList items={quotas.bars} itemKey={barKey} label="额度" estimate={120} renderItem={(bar) => (
                <SegmentedBarCard
                  key={bar.id}
                  bar={bar}
                  onSelectInstance={
                    onSelectInstance
                      ? (id) => {
                          onSelectInstance(id);
                          setModal("quotaOpen", false);
                        }
                      : undefined
                  }
                />
              )} />
            ) : (
              <div className="py-3 text-xs">
                <div className="flex flex-wrap gap-2">
                  <Button disabled={busy} onClick={refreshQuotas} variant="primary" size="sm">
                    <RefreshCw />
                    <span>探测本机 CLI 额度</span>
                  </Button>
                  <Button disabled={busy} onClick={handleImportT3} size="sm">
                    <VendorBrandIcon idOrName="antigravity" size={14} framed={false} />
                    <span>导入本机 T3 Antigravity</span>
                  </Button>
                </div>
              </div>
            )}
          </div>

          <div className="crane-section-card space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h3 className="text-[14px] font-semibold tracking-[-0.01em] text-[var(--fg)]">本地 AI CLI 隔离账号</h3>
            </div>

            {/* Unclipped responsive grid so "实例备注名 (如 Claude 副号)" fits cleanly at 862px */}
            <form noValidate onSubmit={handleCreateInstance} className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-[155px_minmax(190px,1.5fr)_minmax(120px,1fr)_auto]">
              <select
                aria-label="选择 CLI 类型"
                value={newAgent}
                onChange={(e) => setNewAgent(e.target.value)}
                className="crane-select"
              >
                {CLI_AGENT_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
              <input
                type="text"
                aria-label="实例备注名"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="实例备注名 (如 Claude 副号)"
                className="crane-field min-w-0"
              />
              <input
                type="text"
                aria-label="标签"
                value={newTags}
                onChange={(e) => setNewTags(e.target.value)}
                placeholder="标签 (main, subagent-idle)"
                className="crane-field min-w-0"
              />
              <PurposePicker className="sm:col-span-2 lg:col-span-4" value={newPurpose} error={newPurposeError} onChange={(p) => { setNewPurpose(p); setNewPurposeError(""); }} />
              <Button type="submit" disabled={busy} variant="primary" className="shrink-0 whitespace-nowrap sm:col-span-2 lg:col-span-1 lg:col-start-4 lg:row-start-1">
                <Plus />
                <span>新建隔离账号</span>
              </Button>
            </form>

            <VirtualList items={instances} itemKey={instanceKey} label="CLI 账号" estimate={72} renderItem={(inst) => (
                <div
                  key={inst.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--panel)] px-4 py-3.5 text-xs"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <VendorBrandIcon idOrName={inst.agent} size={28} />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-[var(--fg)]">{inst.displayName}</span>
                        <span className="rounded-full bg-[var(--cr-fill)] px-2 py-0.5 font-mono text-[11px] text-[var(--fg-2)]">{inst.agent}</span> <PurposeTag purpose={inst.purpose} />
                        <span
                          className={`rounded-full bg-[var(--cr-fill)] px-2 py-0.5 text-[11px] font-medium ${
                            inst.authStatus === "signed_in"
                              ? "text-[var(--ok)]"
                              : inst.authStatus === "not_installed"
                              ? "text-[var(--err)]"
                              : "text-[var(--warn)]"
                          }`}
                        >
                          {AUTH_STATUS_LABELS[inst.authStatus] ?? inst.authStatus}
                        </span>
                        <span className="text-[11px] text-[var(--fg-3)] tabular-nums">
                          租约 {inst.activeLeases}/{inst.concurrencyLimit}
                        </span>
                      </div>
                      <div className="truncate font-mono text-[11px] text-[var(--fg-3)]">
                        {inst.profileDir || "主环境默认目录"} {inst.poolTags?.length ? `· [${inst.poolTags.join(", ")}]` : ""}
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {onSelectInstance && (
                      <Button
                        onClick={() => {
                          onSelectInstance(inst.id);
                          setModal("quotaOpen", false);
                        }}
                        variant="primary" size="sm"
                      >
                        开新线程
                      </Button>
                    )}
                    <Button
                      onClick={() => runInstanceAction(inst.id, "probe")}
                      title="探测版本与登录状态"
                      size="sm"
                    >
                      <Activity />
                      <span>探测</span>
                    </Button>
                    <Button
                      onClick={() => runInstanceAction(inst.id, "sync-mcp")}
                      title="安全同步 MCP 与共享配置"
                      size="sm"
                    >
                      <Link2 />
                      <span>同步 MCP</span>
                    </Button>
                    <Button
                      onClick={() => runInstanceAction(inst.id, "login")}
                      title="官方登录"
                      size="sm"
                    >
                      <LogIn />
                      <span>登录</span>
                    </Button>
                    <ConfirmActionButton
                      onConfirm={() => runInstanceAction(inst.id, "delete")}
                      ariaLabel={`删除 ${inst.displayName}`}
                      confirmLabel="确认删除"
                    >
                      <Trash2 />
                    </ConfirmActionButton>
                  </div>
                </div>
            )} />
          </div>
        </div>
      )}

      {tab === "vault" && (
        <div className="space-y-4">
          <div className="crane-section-card space-y-3.5" data-testid="compute-api-channels">
            <form noValidate onSubmit={addVaultProvider} className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(150px,1.1fr)_minmax(0,1fr)_minmax(0,1fr)]">
              <select
                aria-label="选择 API 渠道预设"
                value={vaultPreset}
                onChange={(e) => setVaultPreset(e.target.value)}
                className="crane-select"
              >
                {(poolData.presets.length ? poolData.presets : [...QUICK_VAULT_BRANDS.map(({ id, label }) => ({ id, name: label })), { id: "custom", name: "Custom OpenAI-Compat" }]).map((p: any) => (
                  <option key={p.id} value={p.id}>{p.name || QUICK_VAULT_BRANDS.find((brand) => brand.id === p.id)?.label || p.id}</option>
                ))}
              </select>
              <input
                type="text"
                aria-label="渠道别名"
                value={vaultName}
                onChange={(e) => setVaultName(e.target.value)}
                placeholder="渠道别名 (可选)"
                className="crane-field"
              />
              <input
                type="password"
                aria-label="API Key"
                value={vaultKey}
                onChange={(e) => setVaultKey(e.target.value)}
                placeholder="API Key (sk-...)"
                className="crane-field"
              />
              {(showCustomUrl || vaultPreset === "custom" || vaultPreset === "ollama" || vaultBaseUrl.trim().length > 0) ? (
                <div className="crane-pop-in space-y-1 sm:col-span-3">
                  <div className="flex items-center gap-2">
                    <input
                      ref={vaultUrlRef}
                      type="text"
                      inputMode="url"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      aria-label="自定义 Base URL"
                      aria-invalid={vaultUrlError ? "true" : "false"}
                      aria-describedby={vaultUrlError ? vaultUrlErrId : undefined}
                      value={vaultBaseUrl}
                      onChange={(e) => {
                        setVaultBaseUrl(e.target.value);
                        if (vaultUrlError) setVaultUrlError("");
                      }}
                      placeholder="自定义接口地址 (可选，如 http://127.0.0.1:11434/v1)"
                      className="crane-field flex-1"
                    />
                    {vaultPreset !== "custom" && vaultPreset !== "ollama" && !vaultBaseUrl.trim() && (
                      <Button
                        onClick={() => setShowCustomUrl(false)}
                        size="sm" className="shrink-0 text-[11px] text-[var(--fg-2)]"
                      >
                        收起
                      </Button>
                    )}
                  </div>
                  <FieldError id={vaultUrlErrId} message={vaultUrlError} />
                </div>
              ) : (
                <div className="sm:col-span-3">
                  <button
                    type="button"
                    onClick={() => setShowCustomUrl(true)}
                    className="text-[12px] text-[var(--fg-2)] underline-offset-2 hover:text-[var(--fg)] hover:underline"
                  >
                    + 自定义接口地址
                  </button>
                </div>
              )}
              <div className="flex flex-col gap-3 sm:col-span-3 sm:flex-row sm:items-center sm:justify-between">
                <PurposePicker value={vaultPurpose} error={vaultPurposeError} onChange={(p) => { setVaultPurpose(p); setVaultPurposeError(""); }} />
                <Button type="submit" disabled={busy} variant="primary" className="shrink-0">添加 API 渠道</Button>
              </div>
            </form>

            <LockedCredentialsReset stores={poolData.lockedCredentialStores} onReset={loadAll} />
            <VirtualList items={apiProviders} itemKey={providerKey} renderItem={providerCard} estimate={104} label="API 渠道" />
          </div>

          {/* iter-1203：登录账号（订阅 / OAuth 登录）与 API Key 渠道分开显示 */}
          <LoginAccountsSection count={loginProviders.length} onOpenCli={() => switchPanel("quotas")}><VirtualList items={loginProviders} itemKey={providerKey} renderItem={providerCard} estimate={104} label="登录账号" /></LoginAccountsSection>
        </div>
      )}

      {tab === "gateway" && (
        <div className="space-y-4">
          {/* Auto-Pick Failover Groups */}
          <div className="crane-section-card space-y-4" data-testid="autopick-groups-card">
            <div className="flex items-center gap-2.5">
              <h3 className="text-[14px] font-semibold tracking-[-0.01em] text-[var(--fg)]">故障转移组</h3>
            </div>

            {autoGroups.length > 0 && (
              <div className="space-y-2">
                {autoGroups.map((grp) => (
                  <div
                    key={grp.id}
                    className="flex flex-wrap items-center justify-between gap-2.5 rounded-[var(--radius-sm)] bg-[var(--cr-fill)] px-4 py-3 text-xs"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <code className="rounded-full bg-[var(--surface-2)] px-2.5 py-0.5 font-mono font-semibold text-[var(--fg)]">
                          auto:{grp.id}
                        </code>
                        <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11px] text-[var(--fg-2)]">
                          {GROUP_STRATEGIES.find((s) => s.value === grp.strategy)?.label ?? grp.strategy}
                        </span>
                      </div>
                      <div className="truncate font-mono text-[11px] text-[var(--fg-3)]">
                        {grp.candidates.length
                          ? grp.candidates.map((c) => `${c.providerId}/${c.model}${c.credentialId ? `#${c.credentialId}` : ""}`).join("  →  ")
                          : "自动覆盖所有已启用默认模型"}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        onClick={() => {
                          void navigator.clipboard?.writeText(`auto:${grp.id}`);
                          setNotice(`已复制路由模型名 auto:${grp.id}`);
                        }}
                        size="sm"
                      >
                        复制模型名
                      </Button>
                      <ConfirmActionButton
                        ariaLabel={`删除路由组 ${grp.id}`} disabled={!gatewayRead || busy}
                        confirmLabel="确认删除"
                        onConfirm={() => removeAutoPickGroup(grp.id)}
                      >
                        <Trash2 />
                      </ConfirmActionButton>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {!gatewayProviders.length && !autoGroups.length && !groupCandidatesDraft.length ? (
              <Button size="sm" onClick={() => switchPanel("vault")}>添加 API 渠道</Button>
            ) : (
            <form noValidate onSubmit={saveAutoPickGroup} className="space-y-3 pt-2 text-xs">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(140px,1fr)_minmax(160px,1fr)]">
                <input
                  type="text"
                  aria-label="路由组 ID"
                  placeholder="路由组 ID（如 coding-auto）"
                  value={groupIdDraft}
                  onChange={(e) => setGroupIdDraft(e.target.value)}
                  className="crane-field"
                />
                <select
                  aria-label="路由组调度策略"
                  value={groupStrategyDraft}
                  onChange={(e) => setGroupStrategyDraft(e.target.value as AutoPickGroup["strategy"])}
                  className="crane-select"
                >
                  {GROUP_STRATEGIES.map((s) => (
                    <option key={s.value} value={s.value}>{s.label}</option>
                  ))}
                </select>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <select
                  aria-label="候选渠道"
                  value={candProviderDraft}
                  onChange={(e) => setCandProviderDraft(e.target.value)}
                  className="crane-select h-7 w-auto text-xs"
                >
                  {gatewayProviders.length === 0 && <option value="">请先添加共享 API 渠道</option>}
                  {gatewayProviders.map((p: any) => (
                    <option key={p.id} value={p.id}>{p.name} ({p.id})</option>
                  ))}
                </select>
                <input
                  type="text"
                  aria-label="候选模型"
                  placeholder="模型名（如 deepseek-chat）"
                  value={candModelDraft}
                  onChange={(e) => setCandModelDraft(e.target.value)}
                  className="crane-field h-7 min-w-[min(160px,100%)] flex-1 text-xs"
                />
                <Button
                  disabled={!candProviderDraft || !candModelDraft.trim()}
                  onClick={() => {
                    setGroupCandidatesDraft((prev) => [
                      ...prev,
                      { providerId: candProviderDraft, model: candModelDraft.trim(), priority: prev.length + 1 },
                    ]);
                    setCandModelDraft("");
                  }}
                  size="sm"
                >
                  加入转移链
                </Button>
              </div>

              {groupCandidatesDraft.length > 0 && (
                <AutoPickMemberList members={groupCandidatesDraft} providers={gatewayProviders} onChange={setGroupCandidatesDraft} />
              )}
              <Button type="submit" disabled={!gatewayRead || busy || !groupIdDraft.trim()} variant="primary" size="sm">
                保存路由组
              </Button>
            </form>
            )}
          </div>

          <div className="crane-section-card space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <label className="inline-flex items-center gap-1.5 text-xs text-[var(--fg)]">
                  <input
                    type="checkbox"
                    disabled={!gatewayRead || busy} checked={Boolean(gwStatus?.maskingEnabled)}
                    onChange={(e) => void toggleGateway({ maskingEnabled: e.target.checked })}
                  />
                  <Shield className="text-[var(--ok)]" />
                  <span>流式隐私脱敏</span>
                </label>
              {(gwStatus?.enabled || gwStatus?.running) && <ConfirmActionButton
                disabled={!gatewayRead || busy} ariaLabel="关闭独立端口" confirmLabel="确认关闭独立端口"
                onConfirm={() => toggleGateway({ enabled: false })}>
                关闭独立端口 {gwStatus.actualPort ?? gwStatus.port}
              </ConfirmActionButton>}
            </div>

            <details className="space-y-3 text-xs">
              <summary className="cursor-pointer py-2">外部客户端接入</summary>
            {gwStatus && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-sm)] bg-[var(--cr-fill)] px-4 py-3 text-xs">
                <div className="font-mono text-[11px] text-[var(--fg-2)]">
                  Crane 统一网关：{typeof window !== "undefined" ? `${window.location.origin}/v1` : ""}
                  {gwStatus.baseUrl ? ` · 独立端口 ${gwStatus.baseUrl}` : ""} · 令牌：{rotatedToken || (gwStatus.tokenHint ? `***${gwStatus.tokenHint}` : "自动签发")}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {(gwStatus?.tokenHint || rotatedToken) ? (
                    <ConfirmActionButton
                      ariaLabel="生成/轮换调用令牌"
                      confirmLabel="确认轮换（旧令牌失效）"
                      disabled={busy}
                      look={{ variant: "secondary", size: "sm" }}
                      confirmLook={{ variant: "secondary", size: "sm", className: "text-[var(--warn)]" }}
                      onConfirm={async () => {
                        setBusy(true);
                        setError(null);
                        try {
                          const r = await apiFetch<{ token: string }>("/api/gateway/rotate-token", { method: "POST" });
                          setRotatedToken(r.token);
                          await loadAll();
                          setNotice("已轮换本地统一网关调用令牌，已失效的旧令牌需同步更新到外部客户端");
                        } catch (err: any) {
                          setError(err?.message || "轮换令牌失败");
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      轮换调用令牌
                    </ConfirmActionButton>
                  ) : (
                    <Button
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        setError(null);
                        try {
                          const r = await apiFetch<{ token: string }>("/api/gateway/rotate-token", { method: "POST" });
                          setRotatedToken(r.token);
                          await loadAll();
                          setNotice("已生成本地统一网关调用令牌");
                        } catch (err: any) {
                          setError(err?.message || "生成令牌失败");
                        } finally {
                          setBusy(false);
                        }
                      }}
                      size="sm"
                    >
                      生成调用令牌
                    </Button>
                  )}
                  {(["claude", "codex", "gemini", "opencode"] as const).map((ag) => (
                    <Button
                      key={ag}
                      onClick={() => void loadSnippet(ag)}
                      size="sm"
                      className={snippetAgent === ag && snippetText ? "bg-[var(--cr-fill-2)] font-medium text-[var(--fg)]" : undefined}
                    >
                      <VendorBrandIcon idOrName={ag} size={14} framed={false} />
                      <span>{ag} 接入片段</span>
                    </Button>
                  ))}
                </div>
              </div>
            )}

            {snippetText && (
              <div className="space-y-2">
                <pre className="crane-code-pre rounded-[var(--radius-sm)] p-4 text-[11px]">{snippetText}</pre>
                <div className="flex justify-end">
                  <Button
                    onClick={() => {
                      void navigator.clipboard?.writeText(snippetText);
                      setNotice("已复制 Crane 本地统一网关接入片段");
                    }}
                    size="sm"
                  >
                    <Copy />
                    <span>复制接入命令</span>
                  </Button>
                </div>
              </div>
            )}

            </details>

            {schedTasks.length > 0 && (
              <div className="space-y-2.5 pt-2">
                <div className="text-xs font-semibold text-[var(--fg)]">
                  后台任务
                </div>
                <div className="space-y-2">
                  {schedTasks.map((tk: any) => (
                    <div
                      key={tk.taskId}
                      className="flex flex-wrap items-center justify-between gap-2.5 rounded-[var(--radius-sm)] bg-[var(--cr-fill)] px-3.5 py-2.5 text-[11px]"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="font-mono font-medium text-[var(--fg)]">
                          [{tk.kind}] {tk.targetId}
                          {tk.paused && (
                            <span className="ml-2 rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11px] text-[var(--err)]">
                              连续失败已暂停
                            </span>
                          )}
                        </div>
                        {tk.lastResult && <div className="text-[11px] text-[var(--fg-3)]">最近结果：{tk.lastResult}</div>}
                        {tk.lastError && <InlineBanner tone="error" dense message={tk.lastError} />}
                      </div>
                      <div className="flex items-center gap-2">
                        {tk.paused && (
                          <Button
                            onClick={async () => {
                              setError(null);
                              try {
                                await apiFetch(`/api/scheduler/tasks/${encodeURIComponent(tk.taskId)}/resume`, { method: "POST", body: "{}" });
                                await loadAll();
                                setNotice(`已恢复任务 ${tk.taskId}`);
                              } catch (err: any) {
                                setError(err?.message || "恢复任务失败");
                              }
                            }}
                            size="sm" className="text-[var(--ok)]"
                          >
                            恢复
                          </Button>
                        )}
                        <Button
                          onClick={async () => {
                            setError(null);
                            try {
                              await apiFetch(`/api/scheduler/tasks/${encodeURIComponent(tk.taskId)}/trigger`, { method: "POST", body: "{}" });
                              await loadAll();
                              setNotice(`已立即执行任务 ${tk.taskId}`);
                            } catch (err: any) {
                              setError(err?.message || "触发任务失败");
                            }
                          }}
                          size="sm"
                        >
                          立即执行
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

        </div>
      )}

      {tab === "subagent" && (
        <form noValidate onSubmit={saveSubagentRouting} className="crane-section-card space-y-5">
          <div className="flex items-center gap-2.5">
            <Router className="text-[var(--fg-2)]" />
            <h3 className="text-[14px] font-semibold tracking-[-0.01em] text-[var(--fg)]">Idle-First 子智能体自动分流策略</h3>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block text-xs">
              <span className="mb-1.5 block font-medium text-[var(--fg-2)]">分流模式</span>
              <select
                value={routing.mode}
                onChange={(e) => setRouting((r) => ({ ...r, mode: e.target.value as "role" | "idle-first" }))}
                className="crane-select"
              >
                <option value="idle-first">idle-first（自动调度闲置副账号）</option>
                <option value="role">role（沿用角色自身绑定）</option>
              </select>
            </label>

            <label className="block text-xs">
              <span className="mb-1.5 block font-medium text-[var(--fg-2)]">优先算力舱标签（逗号分隔）</span>
              <input
                type="text"
                value={routing.poolTags}
                onChange={(e) => setRouting((r) => ({ ...r, poolTags: e.target.value }))}
                className="crane-field"
              />
            </label>

            <label className="block text-xs">
              <span className="mb-1.5 block font-medium text-[var(--fg-2)]">限定 CLI / Agent（可选）</span>
              <input
                type="text"
                value={routing.agent}
                onChange={(e) => setRouting((r) => ({ ...r, agent: e.target.value }))}
                placeholder="例如 antigravity / claude-code / 留空不限"
                className="crane-field"
              />
            </label>

            <label className="block text-xs">
              <span className="mb-1.5 block font-medium text-[var(--fg-2)]">子智能体默认模型覆盖（可选）</span>
              <input
                type="text"
                value={routing.model}
                onChange={(e) => setRouting((r) => ({ ...r, model: e.target.value }))}
                placeholder="留空继承实例默认模型"
                className="crane-field"
              />
            </label>
          </div>

          <div className="flex flex-wrap gap-4 text-xs text-[var(--fg)]">
            <label className="inline-flex items-center gap-2">
              <input
                type="checkbox"
                checked={routing.excludeParentAccount}
                onChange={(e) => setRouting((r) => ({ ...r, excludeParentAccount: e.target.checked }))}
              />
              <span>强制排除主线程当前正在使用的账号（不占主号额度）</span>
            </label>
            <label className="inline-flex items-center gap-2">
              <input
                type="checkbox"
                checked={routing.fallbackToRolePool}
                onChange={(e) => setRouting((r) => ({ ...r, fallbackToRolePool: e.target.checked }))}
              />
              <span>副号全忙时回退到角色自身算力舱</span>
            </label>
          </div>

          <Button type="submit" disabled={!routingRead || busy} variant="primary">
            保存子智能体分流策略
          </Button>
        </form>
      )}

      {tab === "usage" && (
        <div className="crane-section-card space-y-5" data-testid="usage-ledger-panel">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="min-w-0 text-[14px] font-semibold tracking-[-0.01em] text-[var(--fg)]">用量账单</h3>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {([
                ["today", "今日"],
                ["7d", "近 7 天"],
                ["month", "本月"],
                ["all", "全部"],
              ] as const).map(([val, label]) => (
                <Button
                  key={val}
                  onClick={() => setUsageRange(val)}
                  variant={usageRange === val ? "primary" : "secondary"}
                  size="sm"
                >
                  {label}
                </Button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-5 text-xs">
            {[
              ["总调用", `${usageSummary?.totals?.calls ?? 0} 次`],
              ["输入 Token", fmtCompactNum(usageSummary?.totals?.input)],
              ["输出 Token", fmtCompactNum(usageSummary?.totals?.output)],
              ["缓存命中率", `${cachePct}%`],
              ["累计费用", usageSummary?.totals?.cost ? `$${usageSummary.totals.cost.toFixed(4)}` : "—"],
            ].map(([label, val]) => (
              <div key={label} className="min-w-0 py-2">
                <div className="text-[11px] text-[var(--fg-3)]">{label}</div>
                <div className="mt-1 font-mono text-[13px] font-semibold tabular-nums text-[var(--fg)]">{val}</div>
              </div>
            ))}
          </div>

          {usageError ? (
            <div className="flex items-center gap-2 text-xs" role="status">
              <span>{usageError}</span>
              <Button size="sm" onClick={() => void loadUsage(usageRange)}>重试用量</Button>
            </div>
          ) : !usageSummary ? (
            <p className="text-xs text-[var(--fg-2)]" role="status">正在读取用量…</p>
          ) : usageSummary.rows && usageSummary.rows.length > 0 ? (
            <div className="max-h-60 overflow-auto">
              <table className="w-full table-fixed text-left text-xs">
                <thead className="sticky top-0 bg-[var(--panel-muted)] text-[11px] text-[var(--fg-2)]">
                  <tr>
                    <th className="w-[24%] px-3.5 py-2.5">模型</th>
                    <th className="w-[22%] px-2.5 py-2.5">渠道 / 角色</th>
                    <th className="w-[14%] px-2.5 py-2.5 text-right">调用</th>
                    <th className="w-[24%] px-2.5 py-2.5 text-right">Token (入/出)</th>
                    <th className="w-[16%] px-3.5 py-2.5 text-right">费用</th>
                  </tr>
                </thead>
                <tbody className="bg-[var(--panel)]">
                  {usageSummary.rows.slice(0, 40).map((row, idx) => (
                    <tr key={`${row.role}-${row.model}-${idx}`}>
                      <td className="truncate px-3.5 py-2.5 font-mono text-[11px] text-[var(--fg)]" title={row.model}>{row.model}</td>
                      <td className="truncate px-2.5 py-2.5 text-[11px] text-[var(--fg-2)]" title={`${row.provider} / ${row.roleName || row.role}`}><span className="text-[var(--fg)]">{row.roleName || row.role}</span>{row.provider ? <span className="text-[var(--fg-3)]"> · {row.provider}</span> : null}</td>
                      <td className="px-2.5 py-2.5 text-right tabular-nums">{row.calls}</td>
                      <td className="px-2.5 py-2.5 text-right font-mono text-[11px] tabular-nums">
                        {fmtCompactNum(row.input)} / {fmtCompactNum(row.output)}
                      </td>
                      <td className="px-3.5 py-2.5 text-right font-mono text-[11px] tabular-nums">
                        {row.cost ? `$${row.cost.toFixed(4)}` : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="py-6 text-center text-xs text-[var(--fg-2)]">暂无用量记录</p>
          )}
        </div>
      )}
      </div>
    </Dialog>
  );
}
