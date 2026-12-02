/**
 * R17.6 · Bot right pane model.
 *
 * Tabs: BotArk's platformInspector.ts idea (MIT, see THIRD_PARTY_NOTICES) — every platform gets its own segmented
 * tabs. Each tab here is mapped onto something Crane really has:
 *   overview  → the stacked sections (account, quota, approvals, session, tasks, schedules, memory, skills, suggestions)
 *   library   → authorised workspace folders/documents (vault mounts)
 *   computer  → isolated web connection or Hermes API tools
 *   sessions  → Hermes native sessions (only when Hermes is connected and reports them)
 *   devices   → Crane's own paired devices (/api/devices)
 *   agents    → Crane roles this bot can hand work to (/api/roles)
 * Nothing is invented: a platform without one of these simply does not get that tab.
 *
 * Demo data: `demoInspector()` returns clearly labelled sample content and is ONLY used when the core reports a demo
 * environment (`GET /api/demo-environment` → `{ demo: true }`, i.e. the screenshot fixture server). Every demo item is
 * rendered with a 「演示数据」 tag. Outside the demo environment those sections show real data or an honest empty state.
 */
import { useEffect, useState } from "react";
import { apiFetch } from "../../lib/api.ts";

export type PlatformTabId = "overview" | "library" | "computer" | "sessions" | "devices" | "agents";
export interface PlatformTab { id: PlatformTabId; label: string }
export interface PlatformInspectorSpec { platformKey: string; displayName: string; tabs: PlatformTab[] }

const O: PlatformTab = { id: "overview", label: "概览" };
const LIBRARY: PlatformTab = { id: "library", label: "资料库" };

export const PLATFORM_INSPECTOR: Record<string, PlatformInspectorSpec> = {
  hark: { platformKey: "hark", displayName: "Hark", tabs: [O, { id: "computer", label: "网页" }, LIBRARY, { id: "devices", label: "设备" }] },
  grok: { platformKey: "grok", displayName: "Grok Bot", tabs: [O, { id: "computer", label: "网页" }, LIBRARY, { id: "agents", label: "协作" }] },
  muse: { platformKey: "muse", displayName: "Meta Muse", tabs: [O, { id: "computer", label: "网页" }, LIBRARY] },
  dot: { platformKey: "dot", displayName: "ChatGPT Dot", tabs: [O, { id: "computer", label: "网页" }, LIBRARY] },
  hermes: { platformKey: "hermes", displayName: "Hermes", tabs: [O, { id: "sessions", label: "会话" }, { id: "computer", label: "工具" }, LIBRARY] },
  "antigravity-web": { platformKey: "antigravity-web", displayName: "Antigravity", tabs: [O, { id: "computer", label: "网页" }, LIBRARY, { id: "agents", label: "协作" }] },
  cue: { platformKey: "cue", displayName: "Cue", tabs: [O, { id: "computer", label: "网页" }, LIBRARY, { id: "agents", label: "协作" }] },
};

const NATIVE: PlatformInspectorSpec = { platformKey: "native", displayName: "Crane 角色", tabs: [O, LIBRARY, { id: "agents", label: "智能体" }] };

/** Tabs for a bot. Hermes' 会话 tab only exists while Hermes is connected and lists sessions. */
export function platformInspector(presetId: string | null | undefined, live?: { hermesSessions?: boolean }): PlatformInspectorSpec {
  const spec = (presetId && PLATFORM_INSPECTOR[presetId]) || NATIVE;
  if (spec.platformKey === "hermes" && !live?.hermesSessions) return { ...spec, tabs: spec.tabs.filter((tab) => tab.id !== "sessions") };
  return spec;
}

export function resolvePlatformTab(spec: PlatformInspectorSpec, requested: string | null | undefined): PlatformTabId {
  return spec.tabs.find((tab) => tab.id === requested)?.id ?? "overview";
}

export const ROOM_TABS: PlatformTab[] = [{ id: "overview", label: "成员与调度" }, { id: "computer", label: "工具" }, { id: "library", label: "资料" }];

/* ------------------------------------------------------------------ demo environment */

let demoCache: boolean | null = null;
let demoPromise: Promise<boolean> | null = null;
export function readDemoEnvironment(): Promise<boolean> {
  if (demoCache !== null) return Promise.resolve(demoCache);
  if (!demoPromise) {
    demoPromise = apiFetch<{ demo: boolean }>("/api/demo-environment")
      .then((value) => (demoCache = value?.demo === true))
      .catch(() => (demoCache = false));
  }
  return demoPromise;
}
/** Test hook. */
export function resetDemoEnvironmentCache(value: boolean | null = null) { demoCache = value; demoPromise = null; }

export function useDemoEnvironment(): boolean {
  const [demo, setDemo] = useState(() => demoCache === true || (typeof window !== "undefined" && new URLSearchParams(window.location.search).get("demo") === "1"));
  useEffect(() => {
    let live = true;
    void readDemoEnvironment().then((value) => { if (live && value) setDemo(true); });
    return () => { live = false; };
  }, []);
  return demo;
}

export interface DemoInspector {
  plan: { name: string; bars: Array<{ label: string; used: number; limit: number; unit: string }> };
  tasks: Array<{ id: string; title: string; kind: "task" | "subagent"; state: "running" | "queued" | "done"; progress?: number }>;
  schedules: Array<{ id: string; title: string; when: string; enabled: boolean }>;
  memory: string[];
  skills: Array<{ id: string; name: string; description: string }>;
  suggestions: Array<{ id: string; title: string; body: string }>;
}

/** Sample content for the screenshot fixture only. Every caller must tag it 「演示数据」. */
export function demoInspector(botName: string): DemoInspector {
  return {
    plan: { name: "演示套餐", bars: [
      { label: "今日额度", used: 3.59, limit: 8, unit: "M" },
      { label: "周期额度", used: 24.32, limit: 40, unit: "M" },
    ] },
    tasks: [
      { id: "t1", title: `${botName}：整理发布会资料`, kind: "task", state: "running", progress: 0.62 },
      { id: "t2", title: "子代理 · 文案校对", kind: "subagent", state: "queued" },
      { id: "t3", title: "子代理 · 竞品截图归档", kind: "subagent", state: "done" },
    ],
    schedules: [
      { id: "s1", title: "每日站会摘要", when: "工作日 09:30", enabled: true },
      { id: "s2", title: "周报草稿", when: "每周五 17:00", enabled: false },
    ],
    memory: ["偏好中文回答，结论先行", "发布会定在 12 月第一周", "设计评审由 Muse 负责"],
    skills: [
      { id: "k1", name: "表格整理", description: "把散乱数据整理成 Markdown 表格" },
      { id: "k2", name: "会议纪要", description: "提取决议、负责人与截止时间" },
    ],
    suggestions: [
      { id: "g1", title: "起草发布会 Q&A 清单", body: "根据最近三次对话，整理 10 个可能被问到的问题与建议回答。" },
      { id: "g2", title: "把退避参数表同步到项目文档", body: "上一轮给出的重试参数表还没有落到项目文档里。" },
    ],
  };
}

/** A Bot's web session address when it is a plain http(s) URL without embedded credentials (moved from BotWorkbench). */
export function webSessionUrl(raw?: string): URL | null {
  if (!raw) return null;
  try {
    const address = new URL(raw);
    return (address.protocol === "https:" || address.protocol === "http:") && !address.username && !address.password ? address : null;
  } catch {
    return null;
  }
}
