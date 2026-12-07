export type PlatformAccessKind = "local-gateway" | "webview";

export interface PlatformCapabilityDescriptor {
  presetId: string;
  label: string;
  defaultUrl: string;
  accessKind: PlatformAccessKind;
  accessSummary: string;
  supportsApprovals: boolean;
  supportsSessions: boolean;
  supportsJobs: boolean;
  supportsSkills: boolean;
  supportsTools: boolean;
  supportsProxy: boolean;
  supportsDeliverables: boolean;
}

export const PLATFORM_CAPABILITIES: Record<string, PlatformCapabilityDescriptor> = {
  grok: {
    presetId: "grok",
    label: "Grok Bot",
    defaultUrl: "https://grok.com",
    accessKind: "webview",
    accessSummary: "独立 Cookie 分区网页工作台（桌面端内嵌视图 / 浏览器新标签打开）",
    supportsApprovals: false,
    supportsSessions: false,
    supportsJobs: false,
    supportsSkills: false,
    supportsTools: false,
    supportsProxy: true,
    supportsDeliverables: true,
  },
  dot: {
    presetId: "dot",
    label: "ChatGPT Dot",
    defaultUrl: "https://chatgpt.com",
    accessKind: "webview",
    accessSummary: "ChatGPT 多账号隔离容器（支持资料库文件引用）",
    supportsApprovals: false,
    supportsSessions: false,
    supportsJobs: false,
    supportsSkills: false,
    supportsTools: false,
    supportsProxy: true,
    supportsDeliverables: true,
  },
  "antigravity-web": {
    presetId: "antigravity-web",
    label: "Antigravity",
    defaultUrl: "https://antigravity.google.com",
    accessKind: "webview",
    accessSummary: "Google Antigravity 网页账号沙箱（独立会话分区与代理支持）",
    supportsApprovals: false,
    supportsSessions: false,
    supportsJobs: false,
    supportsSkills: false,
    supportsTools: false,
    supportsProxy: true,
    supportsDeliverables: true,
  },
  muse: {
    presetId: "muse",
    label: "Meta Muse",
    defaultUrl: "https://muse.ai",
    accessKind: "webview",
    accessSummary: "独立 Cookie 分区网页工作台（支持多账号隔离与资料库引用）",
    supportsApprovals: false,
    supportsSessions: false,
    supportsJobs: false,
    supportsSkills: false,
    supportsTools: false,
    supportsProxy: true,
    supportsDeliverables: true,
  },
  hark: {
    presetId: "hark",
    label: "Hark",
    defaultUrl: "https://app.hark.com",
    accessKind: "webview",
    accessSummary: "Hark 工作区网页工作台（独立会话与代理配置）",
    supportsApprovals: false,
    supportsSessions: false,
    supportsJobs: false,
    supportsSkills: false,
    supportsTools: false,
    supportsProxy: true,
    supportsDeliverables: true,
  },
  cue: {
    presetId: "cue",
    label: "Cue",
    defaultUrl: "https://cue.im",
    accessKind: "webview",
    accessSummary: "Cue 独立会话与网页工作台",
    supportsApprovals: false,
    supportsSessions: false,
    supportsJobs: false,
    supportsSkills: false,
    supportsTools: false,
    supportsProxy: true,
    supportsDeliverables: true,
  },
  hermes: {
    presetId: "hermes",
    label: "Hermes",
    defaultUrl: "http://127.0.0.1:8642",
    accessKind: "local-gateway",
    accessSummary: "本地 / 远端 Hermes API 网关（会话、审批、自动化任务、技能与工具组）",
    supportsApprovals: true,
    supportsSessions: true,
    supportsJobs: true,
    supportsSkills: true,
    supportsTools: true,
    supportsProxy: false,
    supportsDeliverables: true,
  },
};

export function getPlatformCapability(presetId?: string | null): PlatformCapabilityDescriptor | null {
  if (!presetId) return null;
  return PLATFORM_CAPABILITIES[presetId] ?? null;
}

/* ---------- R7 · Inspector tabs generated from real capabilities (BotArk platformInspector pattern) ---------- */
export type InspectorTabId = "overview" | "sessions" | "jobs" | "tools" | "files";
export interface InspectorTabSpec {
  id: InspectorTabId;
  label: string;
}
export type InspectorSubject =
  | { kind: "room" }
  | { kind: "bot"; presetId?: string; transport?: string; live?: { sessions?: boolean; jobs?: boolean; tools?: boolean } };

/**
 * Tabs for the right-hand inspector. Only capabilities the subject really has right now get a tab —
 * no empty placeholders (a Hermes bot shows 会话/任务/工具 only once it is connected and reports them).
 */
export function inspectorTabs(subject: InspectorSubject): InspectorTabSpec[] {
  if (subject.kind === "room") {
    return [{ id: "overview", label: "概览" }, { id: "tools", label: "工具" }, { id: "files", label: "资料" }];
  }
  const cap = getPlatformCapability(subject.presetId);
  const tabs: InspectorTabSpec[] = [{ id: "overview", label: "概览" }];
  if (cap?.supportsSessions && subject.live?.sessions) tabs.push({ id: "sessions", label: "会话" });
  if (cap?.supportsJobs && subject.live?.jobs) tabs.push({ id: "jobs", label: "任务" });
  if ((cap?.supportsTools || cap?.supportsSkills) && subject.live?.tools) tabs.push({ id: "tools", label: "工具" });
  // Workspace documents can be mounted for every bot (gateway, webview or native); deliverables add nothing extra.
  tabs.push({ id: "files", label: "资料" });
  return tabs;
}

/** A remembered tab that this subject does not have (e.g. Hermes disconnected) falls back to 概览. */
export function resolveInspectorTab(tabs: ReadonlyArray<InspectorTabSpec>, requested: string | undefined | null): InspectorTabId {
  return tabs.find((tab) => tab.id === requested)?.id ?? "overview";
}
