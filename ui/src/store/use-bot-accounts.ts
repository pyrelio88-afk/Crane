import { useCallback, useEffect, useRef, useState } from "react";
import { fetchBotPool, type BotPoolData } from "../lib/bot-pool.ts";
import { useAppStore } from "./app-store.ts";

/** A failed refresh leaves the last successful rows readable, never an invented zero. */
export function useBotAccounts(enabled: boolean) {
  const revision = useAppStore((s) => s.workspaceRevision);
  const [data, setData] = useState<BotPoolData | null>(null);
  const [loadError, setLoadError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const request = useRef<AbortController | null>(null);
  const mounted = useRef(false);

  const load = useCallback(async () => {
    if (!mounted.current) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setRefreshing(true);
    try {
      const next = await fetchBotPool(AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]));
      if (controller.signal.aborted) return;
      if (!Array.isArray(next?.accounts) || !Array.isArray(next.platforms) || !next.summary)
        throw new Error("账号列表数据不完整");
      setData(next);
      useAppStore.getState().setBotPoolSummary(next.summary);
      setLoadError("");
    } catch (err) {
      if (!controller.signal.aborted) setLoadError(err instanceof Error && err.message ? err.message : "账号列表加载失败");
    } finally {
      if (!controller.signal.aborted) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = enabled;
    if (enabled) void load();
    else { setData(null); setLoadError(""); }
    return () => { mounted.current = false; request.current?.abort(); };
  }, [enabled, revision, load]);
  return { data, loadError, refreshing, load };
}
