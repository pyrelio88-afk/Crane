/**
 * Per-mode pane layout persisted under one versioned key. Widths and open state are remembered
 * separately for Code and Bot so switching modes never resizes the other workbench.
 */
import { matchesQuery } from "./use-media-query.ts";

export type LayoutMode = "code" | "bot";
export interface PaneLayout {
  side: number;
  bench: number;
  sideOpen: boolean;
  benchOpen: boolean;
}

export const LAYOUT_KEY = "crane_layout_v1";
const DEFAULT_SIDE_WIDTH = 252;
export const LAYOUT_DEFAULTS: Readonly<Record<LayoutMode, PaneLayout>> = {
  code: { side: DEFAULT_SIDE_WIDTH, bench: 380, sideOpen: true, benchOpen: false },
  bot: { side: 300, bench: 340, sideOpen: true, benchOpen: false },
};
const WIDTH_MIN = 160;
const WIDTH_MAX = 900;

function sanitize(raw: unknown, fallback: PaneLayout): PaneLayout {
  const value = (raw && typeof raw === "object" ? raw : {}) as Partial<Record<keyof PaneLayout, unknown>>;
  const width = (v: unknown, d: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(WIDTH_MAX, Math.max(WIDTH_MIN, Math.round(v))) : d;
  const flag = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
  return {
    side: width(value.side, fallback.side),
    bench: width(value.bench, fallback.bench),
    sideOpen: flag(value.sideOpen, fallback.sideOpen),
    benchOpen: flag(value.benchOpen, fallback.benchOpen),
  };
}

export function loadLayout(): Record<LayoutMode, PaneLayout> {
  let parsed: Record<string, unknown> = {};
  try {
    const text = globalThis.localStorage?.getItem(LAYOUT_KEY);
    if (text) parsed = JSON.parse(text) ?? {};
  } catch {
    parsed = {};
  }
  return { code: sanitize(parsed.code, LAYOUT_DEFAULTS.code), bot: sanitize(parsed.bot, LAYOUT_DEFAULTS.bot) };
}

export function saveLayout(mode: LayoutMode, patch: Partial<PaneLayout>): Record<LayoutMode, PaneLayout> {
  const all = loadLayout();
  all[mode] = sanitize({ ...all[mode], ...patch }, LAYOUT_DEFAULTS[mode]);
  try {
    globalThis.localStorage?.setItem(LAYOUT_KEY, JSON.stringify(all));
  } catch {
    // storage full or disabled: layout still works for this session
  }
  return all;
}

/** Writes the saved widths for `mode` into the root CSS variables the panes read. */
export function applyLayoutVars(mode: LayoutMode): void {
  if (typeof document === "undefined") return;
  const all = loadLayout();
  const layout = all[mode];
  // RB2: the left column is shared by every object, so its width never jumps on selection.
  document.documentElement.style.setProperty("--side-w", `${all.code.side}px`);
  document.documentElement.style.setProperty("--bench-w", `${layout.bench}px`);
}

/** Below this width BOTH panes are overlay drawers with a scrim (mirrors tokens.css / modes.css). */
export const DRAWER_QUERY = "(max-width: 760px)";
/** Below this width the right pane is an overlay drawer; the left pane stays in flow (mirrors tokens.css). */
export const BENCH_DRAWER_QUERY = "(max-width: 1100px)";
export function isDrawerViewport(): boolean {
  return matchesQuery(DRAWER_QUERY);
}

/** Element ids of each mode's side panes, for aria-controls. Both stages can be mounted at once, so ids are per mode. */
export function paneIds(mode: LayoutMode): { left: string; right: string } {
  return { left: `crane-${mode}-left-pane`, right: `crane-${mode}-right-pane` };
}

/** Pixel limits shared by the drag handles; the two modes differ only in default widths. */
export const PANE_LIMITS = {
  code: { side: { min: 160, max: 680, default: DEFAULT_SIDE_WIDTH }, bench: { min: 260, max: 760, default: 380 } },
  bot: { side: { min: 168, max: 640, default: 300 }, bench: { min: 260, max: 720, default: 340 } },
} as const;
/** Bot mode's collapsed left pane is an avatar rail (BotArk), not hidden. */
export const BOT_RAIL_WIDTH = 72;
