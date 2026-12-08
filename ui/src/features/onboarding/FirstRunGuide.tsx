/**
 * UX 第 2 批 · 首次启动三步引导：① 接入账号或 Key ② 建 Bot 或会话 ③ 发出第一条消息。
 * 进度来自 Core 的真实数据，随时可跳过，做完或跳过后不再出现。没有账号的新安装才会出现；
 * 第一次检查时已有账号的老用户直接记为完成。导入预览弹窗也挂在这里，任何地方都能用事件打开它。
 */
import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "../../lib/api.ts";
import { useAppStore } from "../../store/app-store.ts";
import { openCreateFlow } from "../../components/UnifiedShell.tsx";
import { Button } from "../../components/ui/Button.tsx";
import { Check, X } from "../../components/Icons.tsx";
import { OPEN_LOCAL_IMPORT_EVENT, firstRunSteps, readFirstRun, writeFirstRun, type FirstRunFacts, type FirstRunState } from "./first-run.ts";
import { LocalImportDialog } from "./LocalImportDialog.tsx";


async function loadFacts(): Promise<FirstRunFacts> {
  const [pool, bots, threads] = await Promise.all([
    apiFetch<{ providers?: unknown[] }>("/api/pool"),
    apiFetch<{ bots?: unknown[] }>("/api/bots"),
    apiFetch<FirstRunFacts["threads"]>("/api/threads"),
  ]);
  return { providers: pool?.providers?.length ?? 0, bots: bots?.bots?.length ?? 0, threads: Array.isArray(threads) ? threads : [] };
}

export function FirstRunGuide() {
  const [state, setState] = useState<FirstRunState | null>(() => readFirstRun());
  const [facts, setFacts] = useState<FirstRunFacts | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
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
  const doneCount = steps.filter((s) => s.done).length;
  const allDone = steps.length > 0 && doneCount === steps.length;
  const show = state === "active" && facts !== null;
  const close = (next: FirstRunState) => { writeFirstRun(next); setState(next); };

  return (
    <>
      {show && collapsed && (
        <button type="button" aria-label="展开新手引导" onClick={() => setCollapsed(false)}
          className="crane-first-run-pill fixed bottom-5 right-5 z-40 rounded-full border border-[var(--line)] bg-[var(--bg)] px-3 py-1.5 text-xs shadow-[var(--shadow-popover)]">
          新手引导 · {allDone ? "已完成" : `还剩 ${3 - doneCount} 步`}
        </button>
      )}
      {show && !collapsed && (
        <aside aria-label="新手引导" className="crane-first-run fixed bottom-5 right-5 z-40 w-[340px] max-w-[calc(100vw-40px)] rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--bg)] p-4 shadow-[var(--shadow-popover)]">
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <h2 className="text-[15px] font-semibold">{allDone ? "三步都完成了" : "三步开始使用 Crane"}</h2>
              <p className="mt-0.5 text-xs text-[var(--fg-2)]">{allDone ? "之后在命令面板（Ctrl+K）里能找到所有功能。" : `第 ${Math.min(doneCount + 1, 3)} 步，共 3 步 · `}{!allDone && <span>{`还剩 ${3 - doneCount} 步`}</span>}</p>
            </div>
            {!allDone && <button type="button" aria-label="跳过引导" title="跳过引导" className="crane-banner-dismiss shrink-0" onClick={() => close("skipped")}><X /></button>}
          </div>
          <div role="progressbar" aria-label="引导进度" aria-valuemin={0} aria-valuemax={3} aria-valuenow={doneCount} className="mt-3 h-1.5 overflow-hidden rounded-full bg-[var(--surface-2)]">
            <div className="h-full rounded-full bg-[var(--accent)] transition-[width]" style={{ width: `${(doneCount / 3) * 100}%` }} />
          </div>
          <ol className="mt-3 space-y-3">
            {steps.map((step, i) => (
              <li key={step.id} data-done={step.done} className="flex gap-3">
                <span aria-hidden className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] ${step.done ? "bg-[var(--accent)] text-[var(--bg)]" : "border border-[var(--line)] text-[var(--fg-2)]"}`}>{step.done ? <Check /> : i + 1}</span>
                <div className="min-w-0 flex-1">
                  <p className={`text-sm font-medium ${step.done ? "text-[var(--fg-2)] line-through" : ""}`}>{step.title}{step.done && <span className="sr-only">（已完成）</span>}</p>
                  {!step.done && <p className="mt-0.5 text-xs leading-relaxed text-[var(--fg-2)]">{step.detail}</p>}
                  {!step.done && <div className="mt-2 flex flex-wrap gap-2">
                    {step.id === "account" && <>
                      <Button size="sm" variant="primary" onClick={() => setImportOpen(true)}>导入已有配置</Button>
                      <Button size="sm" onClick={() => useAppStore.getState().setModal("quotaOpen", true)}>打开算力舱</Button>
                    </>}
                    {step.id === "create" && <>
                      <Button size="sm" onClick={() => openCreateFlow("thread")}>新建会话</Button>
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
              : <Button size="sm" variant="ghost" onClick={() => setCollapsed(true)}>收起</Button>}
          </div>
        </aside>
      )}
      <LocalImportDialog open={importOpen} onClose={() => setImportOpen(false)} onImported={refresh} />
    </>
  );
}
