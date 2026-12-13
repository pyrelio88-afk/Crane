/**
 * UX 第 2 批 · 首次启动三步引导：① 接入账号或 Key ② 建 Bot 或会话 ③ 发出第一条消息。
 * 进度来自 Core 的真实数据，随时可跳过，做完或跳过后不再出现。没有账号的新安装才会出现；
 * 第一次检查时已有账号的老用户直接记为完成。导入预览弹窗也挂在这里，任何地方都能用事件打开它。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { apiFetch } from "../../lib/api.ts";
import { BENCH_DRAWER_QUERY, DRAWER_QUERY } from "../../lib/layout.ts";
import { useMediaQuery } from "../../lib/use-media-query.ts";
import { useAppStore } from "../../store/app-store.ts";
import { quotaPanelUpdate } from "../../lib/quota-panel.ts";
import { openCreateFlow } from "../../components/UnifiedShell.tsx";
import { Popover } from "../../components/ui/Popover.tsx";
import { Button, IconButton } from "../../components/ui/Button.tsx";
import { Check, ListChecks, X } from "../../components/Icons.tsx";
import { OPEN_LOCAL_IMPORT_EVENT, firstRunSteps, readFirstRun, writeFirstRun, type FirstRunFacts, type FirstRunState } from "./first-run.ts";
import { LocalImportDialog } from "./LocalImportDialog.tsx";


async function loadFacts(): Promise<FirstRunFacts> {
  const [pool, bots, threads, local] = await Promise.all([
    apiFetch<{ providers?: unknown[] }>("/api/pool"),
    apiFetch<{ bots?: unknown[] }>("/api/bots"),
    apiFetch<FirstRunFacts["threads"]>("/api/threads"),
    apiFetch<{ instances?: Array<{ authStatus?: string }> }>("/api/provider-instances").catch(() => null),
  ]);
  const signedIn = Array.isArray(local?.instances) ? local.instances.filter((item) => item?.authStatus === "signed_in").length : 0;
  return { providers: (pool?.providers?.length ?? 0) + signedIn, bots: bots?.bots?.length ?? 0, threads: Array.isArray(threads) ? threads : [] };
}

/** Both floating variants normally sit at the bottom right. Leave room for overlapping receipts. */
function useFloatingGuide() {
  const [panel, setPanel] = useState<HTMLElement | null>(null);
  const toasts = useAppStore((s) => s.toasts);
  useLayoutEffect(() => {
    if (!panel || !toasts.length) return;
    const stack = document.querySelector<HTMLElement>(".crane-toast-stack");
    if (!stack) return;
    const trigger = document.getElementById("crane-nav-trigger");
    const reset = () => { panel.style.bottom = ""; panel.style.maxHeight = ""; };
    const place = () => {
      const bounds = stack.getBoundingClientRect();
      if (panel.getBoundingClientRect().left >= bounds.right) return reset();
      const gap = 8;
      panel.style.bottom = `${window.innerHeight - bounds.top + gap}px`;
      // Keep the toolbar and its below-bar navigation trigger clear on short screens.
      const top = trigger?.getBoundingClientRect().bottom ?? 0;
      panel.style.maxHeight = `${Math.max(0, bounds.top - top - 2 * gap)}px`;
    };
    place();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(place) : null;
    observer?.observe(stack);
    window.addEventListener("resize", place);
    return () => { observer?.disconnect(); window.removeEventListener("resize", place); reset(); };
  }, [panel, toasts]);
  return setPanel;
}

export function FirstRunGuide({ host }: { host?: HTMLDivElement | null } = {}) {
  const [state, setState] = useState<FirstRunState | null>(() => readFirstRun());
  const [facts, setFacts] = useState<FirstRunFacts | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const drawer = useMediaQuery(DRAWER_QUERY);
  const benchDrawer = useMediaQuery(BENCH_DRAWER_QUERY);
  const workbenchOpen = useAppStore((s) => s.workbenchOpen);
  const bot = useAppStore((s) => s.mode === "bot");
  const trigger = useRef<HTMLButtonElement>(null);
  const [expanded, setExpanded] = useState(false);
  const setFloatingGuide = useFloatingGuide();
  const navigationOpen = useAppStore((s) => s.navigationOpen);
  const watching = state === null || state === "active";

  const refresh = useCallback(() => {
    void loadFacts().then((next) => {
      setFacts(next);
      setState((prev) => {
        // 第一次检查：已经有账号的不是新安装，不打扰。
        if (prev === null) { const first: FirstRunState = next.providers > 0 ? "done" : "active"; writeFirstRun(first); return first; }
        if (prev === "active" && firstRunSteps(next).every((s) => s.done)) writeFirstRun("done"); // 仍显示一次「完成」，直到用户关掉
        return prev;
      });
    }).catch(() => {});
  }, []);

  useEffect(() => {
    if (!watching) return;
    refresh();
    const timer = setInterval(refresh, 4000);
    window.addEventListener("focus", refresh);
    return () => { clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [watching, refresh]);

  useEffect(() => {
    const open = () => setImportOpen(true);
    window.addEventListener(OPEN_LOCAL_IMPORT_EVENT, open);
    return () => window.removeEventListener(OPEN_LOCAL_IMPORT_EVENT, open);
  }, []);

  const steps = facts ? firstRunSteps(facts) : [];
  const current = steps.find((step) => !step.done)?.id;
  const doneCount = steps.filter((s) => s.done).length;
  const allDone = steps.length > 0 && doneCount === steps.length;
  // 浮动引导和折叠后的入口都在顶栏，不能盖住模态侧栏。只让出画面，不改变进度或收起状态。
  const hideFloating = !host && ((drawer && navigationOpen) || (benchDrawer && workbenchOpen));
  // Bot has no start-area slot: progress stays in the toolbar, not on the composer.
  const inBar = bot && !host;
  const show = state === "active" && facts !== null && !hideFloating;
  useLayoutEffect(() => {
    if (!show || !inBar) setExpanded(false);
  }, [show, inBar]);
  const collapse = () => {
    if (!inBar) return setCollapsed(true);
    setExpanded(false);
    trigger.current?.focus();
  };
  const close = (next: FirstRunState) => { writeFirstRun(next); setState(next); };

  const surface = "rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--bg)]";
  const guide = (
    <>
      {show && !inBar && collapsed && (
        <button ref={host ? undefined : setFloatingGuide} type="button" aria-label="展开新手引导" onClick={() => setCollapsed(false)}
          className={`crane-first-run-pill ${host ? "" : "fixed bottom-5 right-5 z-40"} rounded-full border border-[var(--line)] bg-[var(--bg)] px-3 py-1.5 text-xs shadow-[var(--shadow-popover)]`}>
          新手引导 · {allDone ? "已完成" : `还剩 ${3 - doneCount} 步`}
        </button>
      )}
      {show && (inBar || !collapsed) && (
        <aside ref={host || inBar ? undefined : setFloatingGuide} aria-label="新手引导"
          className={`crane-first-run text-left ${inBar ? "px-3 py-2" : surface + " p-4"} ${host ? "mt-4 w-full" : inBar ? "" : "fixed bottom-5 right-5 z-40 w-[340px] max-w-[calc(100vw-40px)] overflow-y-auto shadow-[var(--shadow-popover)]"}`}>
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <h2 className="text-[15px] font-semibold">{allDone ? "三步都完成了" : "开始使用 Crane"}</h2>
              {!allDone && <p className="mt-0.5 text-xs text-[var(--fg-2)]">{`还剩 ${steps.length - doneCount} 步`}</p>}
            </div>
            {!allDone && <button type="button" aria-label="跳过引导" title="跳过引导" className="crane-banner-dismiss shrink-0" onClick={() => close("skipped")}><X /></button>}
          </div>
          <div role="progressbar" aria-label="引导进度" aria-valuemin={0} aria-valuemax={3} aria-valuenow={doneCount} className="mt-3 h-1.5 overflow-hidden rounded-full bg-[var(--surface-2)]">
            <div className="h-full rounded-full bg-[var(--accent)] transition-[width]" style={{ width: `${(doneCount / 3) * 100}%` }} />
          </div>
          <ol className="mt-3 space-y-3">
            {steps.map((step, i) => (
              <li key={step.id} data-done={step.done} aria-current={step.id === current ? "step" : undefined} className="flex gap-3">
                <span aria-hidden className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] ${step.done ? "bg-[var(--accent)] text-[var(--bg)]" : "border border-[var(--line)] text-[var(--fg-2)]"}`}>{step.done ? <Check /> : i + 1}</span>
                <div className="min-w-0 flex-1">
                  <p className={`text-sm ${step.id === current ? "font-semibold" : "text-[var(--fg-2)]"}`}>{step.title}{step.done && <span className="sr-only">（已完成）</span>}</p>
                  {step.id === current && step.id !== "message" && <div className="mt-2 flex flex-wrap gap-2">
                    {step.id === "account" && <>
                      <Button size="sm" variant="primary" onClick={() => useAppStore.setState(quotaPanelUpdate("vault"))}>API 渠道</Button>
                      <Button size="sm" onClick={() => useAppStore.setState(quotaPanelUpdate("quotas"))}>原生账号</Button>
                      <Button size="sm" variant="ghost" onClick={() => setImportOpen(true)}>导入已有配置</Button>
                    </>}
                    {step.id === "create" && <>
                      <Button size="sm" variant="primary" onClick={() => openCreateFlow("thread")}>新建代码会话</Button>
                      <Button size="sm" onClick={() => openCreateFlow("bot")}>添加 Bot</Button>
                    </>}
                  </div>}
                </div>
              </li>
            ))}
          </ol>
          <div className="mt-4 flex justify-end">
            {allDone
              ? <Button size="sm" variant="primary" onClick={() => setState("done")}>完成</Button>
              : <Button size="sm" variant="ghost" onClick={collapse}>收起</Button>}
          </div>
        </aside>
      )}
    </>
  );
  return <>
    {host ? createPortal(guide, host) : !inBar ? guide : show && <>
      <IconButton ref={trigger} aria-label={expanded ? "收起新手引导" : "展开新手引导"} aria-expanded={expanded}
        tooltip={`新手引导 · ${allDone ? "已完成" : `还剩 ${3 - doneCount} 步`}`}
        onClick={() => setExpanded(!expanded)}><ListChecks aria-hidden /></IconButton>
      {/* Reserve the navigation gutter and an eight-line draft + toolbar. The short-screen floor keeps Skip reachable. */}
      <Popover open={expanded} triggerRef={trigger} onClose={() => setExpanded(false)}
        initialFocus="first" placement={{ align: "start" }}
        onBlur={(e) => {
          if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget) && e.relatedTarget !== trigger.current) setExpanded(false);
        }}
        className={`${surface} z-40 w-[340px] max-w-[calc(100vw-64px)] max-h-[max(52px,100dvh-280px)] overflow-y-auto overscroll-contain shadow-[var(--shadow-popover)]`}>
        {guide}
      </Popover>
    </>}
    <LocalImportDialog open={importOpen} onClose={() => setImportOpen(false)} onImported={refresh} />
  </>;
}
