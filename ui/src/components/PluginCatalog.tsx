import { useEffect, useRef, useState } from "react";
import { apiFetch } from "../lib/api.ts";
import { VendorBrandIcon } from "./BrandIcons.tsx";
import { Download, RefreshCw, Search } from "./Icons.tsx";
import { InlineBanner } from "./InlineFeedback.tsx";
import { ModalTabs } from "./ModalTabs.tsx";
import { Button } from "./ui/Button.tsx";
import { EmptyState } from "./ui/EmptyState.tsx";

const kinds = [
  { id: "", label: "全部" },
  { id: "provider-auth", label: "账号插件" },
  { id: "acp-agent", label: "代理引擎" },
  { id: "mcp-server", label: "MCP 工具" },
  { id: "skill-pack", label: "技能包" },
  { id: "gw-middleware", label: "网关扩展" },
];

export const kindLabel = (id: string) => kinds.find((kind) => kind.id === id)?.label ?? id;

interface Plugin {
  id: string;
  kind: string;
  name: string;
  description: string;
  version: string;
  vendor?: string;
  source?: { type: string; packageName?: string; repo?: string; agentId?: string };
  riskStatus: "active" | "deprecated" | "withdrawn";
  riskNotice?: string;
  permissions?: { egressAllow?: string[]; envVars?: string[] };
  replacementPluginId?: string;
  replacementNativeAgent?: string;
}

interface Catalog {
  items: Plugin[];
  acpRegistryError?: string;
}

export function PluginCatalog({ installed, busyId, onInstall, onWithdrawn, onSync }: {
  installed: Set<string> | null;
  busyId: string | null;
  onInstall: (id: string) => void;
  onWithdrawn: (item: Plugin) => void;
  onSync: () => void;
}) {
  const [kind, setKind] = useState("");
  const [query, setQuery] = useState("");
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [error, setError] = useState("");
  const [sync, setSync] = useState(0);
  const lastSync = useRef(0);
  const search = useRef<HTMLInputElement>(null);

  // Filtering the catalog must not reload every installed plugin's accounts and roles.
  useEffect(() => {
    const controller = new AbortController();
    const qs = new URLSearchParams();
    if (kind) qs.set("kind", kind);
    if (query.trim()) qs.set("q", query.trim());
    const refreshing = lastSync.current !== sync;
    if (refreshing) qs.set("refresh", "1");
    setCatalog(null);
    setError("");
    void apiFetch<Catalog>(`/api/plugins/catalog?${qs}`, { signal: controller.signal }).then((data) => {
      if (controller.signal.aborted) return;
      if (!Array.isArray(data?.items)) throw new Error("插件目录格式错误");
      setCatalog(data);
      if (refreshing) {
        lastSync.current = sync;
        onSync();
      }
    }).catch((err) => {
      if (!controller.signal.aborted) setError(err?.message || "请检查网络连接");
    });
    return () => controller.abort();
  }, [kind, query, sync, onSync]);

  const filtered = !!kind || !!query.trim();
  const loading = !catalog && !error;
  return (
    <section className="min-w-0 [overflow-wrap:anywhere]" aria-label="插件目录">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div role="search" className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 text-[var(--fg-3)]" aria-hidden />
          <input
            ref={search} type="search" value={query} onChange={(event) => setQuery(event.target.value)}
            autoCorrect="off" autoCapitalize="none" spellCheck={false}
            placeholder="搜索插件" aria-label="搜索插件、供应商或 ACP" className="crane-field pl-8 pr-3"
          />
        </div>
        <Button size="sm" onClick={() => setSync((n) => n + 1)} loading={loading && sync !== lastSync.current}>
          <RefreshCw />
          {error || catalog?.acpRegistryError ? "重试同步" : "同步注册表"}
        </Button>
      </div>
      <ModalTabs label="插件分类" items={kinds} value={kind} onChange={setKind}>
        {loading && <p role="status" className="text-xs">正在加载插件目录…</p>}
        {error && <InlineBanner tone="error">目录加载失败：{error}</InlineBanner>}
        {catalog?.acpRegistryError && (
          <InlineBanner tone="warning" dense>ACP 注册表同步失败，目录可能不完整：{catalog.acpRegistryError}</InlineBanner>
        )}
        {catalog?.items.length === 0 && (
          <EmptyState
            title={filtered ? "没有匹配的插件" : "暂无可用插件"}
            actions={filtered && (
              <Button size="sm" onClick={() => {
                setKind("");
                setQuery("");
                search.current?.focus();
              }}>清除筛选</Button>
            )}
          />
        )}
        <div className="grid grid-cols-1 gap-x-8 md:grid-cols-2">
          {catalog?.items.map((item) => {
            const withdrawn = item.riskStatus === "withdrawn";
            const source = item.source;
            const origin = source?.packageName ?? source?.repo ?? source?.agentId;
            const details = [
              !kind && kindLabel(item.kind), item.vendor, `v${item.version}`,
              source && [source.type, origin].filter(Boolean).join(": "),
            ].filter(Boolean).join(" · ");
            return (
              <article key={item.id} className="min-w-0 space-y-1.5 py-3 text-xs">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-start gap-2">
                    <VendorBrandIcon idOrName={item.id || item.vendor || item.name} size={24} />
                    <div className="min-w-0">
                      <h3 className="text-sm font-semibold">{item.name}</h3>
                      <p className="text-[var(--fg-2)]">{details}</p>
                    </div>
                  </div>
                  {installed?.has(item.id) ? (
                    <span className="shrink-0 text-[var(--fg-2)]">已安装</span>
                  ) : (
                    <Button
                      disabled={!installed || (!!busyId && busyId !== item.id)}
                      loading={busyId === item.id}
                      onClick={() => withdrawn ? onWithdrawn(item) : onInstall(item.id)}
                      variant={withdrawn ? "secondary" : "primary"} size="sm"
                    >
                      {!withdrawn && <Download />}
                      {withdrawn ? "查看替代" : "安装"}
                    </Button>
                  )}
                </div>
                {item.description && <p className="text-[var(--fg-2)]">{item.description}</p>}
                {withdrawn && <p className="font-medium text-[var(--err)]">已下架，禁止安装</p>}
                {item.riskStatus === "deprecated" && <p className="font-medium text-[var(--warn)]">已弃用</p>}
                {item.riskNotice && <p className="text-[var(--err)]">{item.riskNotice}</p>}
                {!!item.permissions?.egressAllow?.length && <p>允许访问：{item.permissions.egressAllow.join("、")}</p>}
                {!!item.permissions?.envVars?.length && <p>环境变量：{item.permissions.envVars.join("、")}</p>}
              </article>
            );
          })}
        </div>
      </ModalTabs>
    </section>
  );
}
