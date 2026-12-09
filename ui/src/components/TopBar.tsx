import React, { useEffect, useRef, useState } from "react";
import { ArrowLeft, PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen, Search } from "./Icons.tsx";
import { useAppStore } from "../store/app-store.ts";
import { apiFetch } from "../lib/api.ts";
import { DRAWER_QUERY, paneIds } from "../lib/layout.ts";
import { IconButton } from "./ui/Button.tsx";
import { useMediaQuery } from "../lib/use-media-query.ts";

export function TopBar({ sseStatus }: { sseStatus?: "connecting" | "open" | "closed" }) {
  const mode = useAppStore((s) => s.mode);
  const currentLabel = useAppStore((s) => s.current[s.mode]?.label ?? "");
  const currentKind = useAppStore((s) => {
    const target = s.current[s.mode]?.target;
    if (!target) return "";
    return target.kind === "code" ? "会话" : target.kind === "room" ? "项目会话" : "Bot";
  });
  const approvals = useAppStore((s) => s.approvals);
  const approvalsCount = approvals.length;
  const workbenchOpen = useAppStore((s) => s.workbenchOpen);
  const navigationOpen = useAppStore((s) => s.navigationOpen);
  const sideOpen = useAppStore((s) => s.sideOpen);
  const drawer = useMediaQuery(DRAWER_QUERY);
  const leftExpanded = drawer ? navigationOpen : sideOpen;
  const returnTo = useAppStore((s) => s.returnTo);
  const showReturn = returnTo && returnTo.mode !== mode;
  const [demoEnvironment, setDemoEnvironment] = useState(false);
  useEffect(() => {
    let current = true;
    void apiFetch<{ demo: boolean }>("/api/demo-environment").then((value) => {
      if (current) setDemoEnvironment(value.demo === true);
    }).catch(() => {});
    return () => { current = false; };
  }, []);
  // iter-1203: a desktop shell that draws its min/max/close buttons over the bar (titleBarOverlay) on win32 / linux needs
  // room reserved for them; macOS uses traffic lights on the left and the web build has none.
  const desktopPlatform = window.CraneDesktop?.isDesktopApp ? window.CraneDesktop?.platform : undefined;
  // The Tauri shell keeps the system title bar on Windows / Linux and says so with titleBarOverlay: false.
  const wcoDesktop = (desktopPlatform === "win32" || desktopPlatform === "linux") && window.CraneDesktop?.titleBarOverlay !== false;
  // RB2: one shell — the left column always has the same id; the right panel belongs to the selected object.
  const leftId = paneIds("code").left;
  const rightId = paneIds(mode).right;
  const leftLabel = "侧栏";
  const rightLabel = mode === "bot" ? (currentKind === "项目会话" ? "会话详情" : "详情面板") : "变更与终端";

  return (
    <header className={`crane-topbar crane-drag ${wcoDesktop ? "crane-topbar-wco" : ""}`} data-wco-platform={wcoDesktop ? desktopPlatform : undefined}>
      <div className="crane-no-drag flex min-w-0 items-center gap-2">
        <span className="crane-wordmark">Crane</span>
        {(demoEnvironment || new URLSearchParams(window.location.search).get("demo") === "1") && <span className="crane-demo-label"
          title={`本地演示数据 · 视口 ${window.innerWidth}×${window.innerHeight} CSS px · DPR ${window.devicePixelRatio} · 左栏 ${getComputedStyle(document.documentElement).getPropertyValue("--side-w").trim() || "默认"}`}>演示预览</span>}
        {showReturn && (
          <button id="crane-return-chip" type="button" className="crane-return-chip"
            title={`回到 ${returnTo.label} (Ctrl+[)`} aria-label={`回到 ${returnTo.label}`}
            onClick={() => useAppStore.getState().goBack()}>
            <ArrowLeft aria-hidden />
            <span className="truncate text-[var(--fg-2)]">{returnTo.label}</span>
          </button>
        )}
        {approvalsCount > 0 && (
          <button
            id="crane-approval-badge"
            type="button"
            className="rounded-full px-2.5 py-0.5 text-xs font-medium text-[var(--warn)] hover:bg-[var(--surface-2)]"
            title="跳转到待审批会话"
            onClick={(e) => {
              const first = approvals[0] as typeof approvals[0] & { roomId?: string; botId?: string };
              if (!first) return;
              const store = useAppStore.getState();
              store.setApprovalReturnEl(e.currentTarget);
              if (first.botId || first.roleId.startsWith("bot-")) {
                const botId = first.botId ?? first.roleId.replace(/^bot-/, "");
                store.openConversation({ kind: "bot", botId });
              } else if (first.roomId) {
                store.openConversation({ kind: "room", roomId: first.roomId });
              } else {
                store.openConversation({ kind: "code", roleId: first.roleId, sessionId: first.sessionId });
              }
            }}
          >
            {approvalsCount} 项待审批
          </button>
        )}
      </div>
      {/* RB2b S1: the stage header already carries the object's title, so the bar shows only a quiet
          breadcrumb of where it lives (会话 / Bot / 项目会话); the name stays announced for screen readers. */}
      <div className="crane-topbar-title crane-topbar-crumb" aria-live="polite" data-testid="topbar-title">
        {currentKind && currentKind !== "Bot" && <span aria-hidden>{currentKind}</span>}<span className="sr-only">{currentLabel}</span>
      </div>
      <IconButton id="crane-nav-trigger" className="crane-sidebar-toggle crane-nav-toggle-below crane-no-drag" data-side="left"
        aria-label={`${leftExpanded ? "隐藏" : "显示"}${leftLabel}`} tooltip={`${leftExpanded ? "隐藏" : "显示"}${leftLabel} (Ctrl+B)`}
        aria-expanded={leftExpanded} aria-controls={leftId} onClick={() => useAppStore.getState().toggleSidebar()}>
        {leftExpanded ? <PanelLeftClose aria-hidden /> : <PanelLeftOpen aria-hidden />}
      </IconButton>
      <div className="crane-no-drag flex shrink-0 items-center gap-1">
        {sseStatus === "closed" && <span className="hidden text-xs text-[var(--fg-3)] md:inline">正在重连</span>}
        <IconButton tooltip="搜索与命令 (Ctrl+K / Ctrl+Shift+P)" aria-label="搜索与命令"
          onClick={() => useAppStore.getState().setModal("paletteOpen", true)}><Search /></IconButton>
        <IconButton id="crane-workbench-trigger" className="crane-sidebar-toggle" data-side="right"
          data-open={workbenchOpen} aria-expanded={workbenchOpen} aria-controls={rightId}
          tooltip={`${workbenchOpen ? "隐藏" : "显示"}${rightLabel} (Ctrl+Alt+B / Ctrl+I)`} aria-label="切换右侧工作台抽屉"
          onClick={() => useAppStore.getState().toggleWorkbench()}>
          {workbenchOpen ? <PanelRightClose aria-hidden /> : <PanelRightOpen aria-hidden />}
        </IconButton>
      </div>
    </header>
  );
}
