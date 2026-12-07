/*
 * The conversation filter (R2a S-1), moved here from the old Code list (modes/agent/ProjectSidebar) so the unified
 * sidebar and the old list read one value. Storage is unchanged (hard rule): key `crane_code_session_filter_v1`,
 * values exactly as the old list wrote them — group "project" | "recent", status "all" | "active" | "attention" |
 * "failed" (plus "unread" and "running", added 2026-12-03 for the lean column), env "all" | "local" | "worktree". An unknown stored value falls back to its default instead of hiding rows.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { Attention } from "../../lib/attention.ts";
import { readWorkspacePreference, writeWorkspacePreference } from "../../lib/workspace-preferences.ts";

export interface SessionFilter { group: "project" | "recent"; status: "all" | "active" | "attention" | "failed" | "unread" | "running"; env: "all" | "local" | "worktree" }

export const FILTER_KEY = "crane_code_session_filter_v1";
export const DEFAULT_FILTER: SessionFilter = { group: "project", status: "all", env: "all" };
/** Stored filter values (kept as they are in localStorage) → the attention states each one shows. */
export const FILTER_ATTENTION: Record<Exclude<SessionFilter["status"], "all">, readonly Attention[]> = {
  active: ["running", "needsYou"],
  attention: ["needsYou"],
  failed: ["error"],
  running: ["running"],
  // The old Code list has no unread mark; there 未读 reads as 需处理 (the unified list uses the Bot's unread flag).
  unread: ["needsYou"],
};
/** Labels the old list used for each value (chips and options). */
export const STATUS_LABEL: Record<Exclude<SessionFilter["status"], "all">, string> = { active: "进行中", attention: "需处理", failed: "失败", unread: "未读", running: "运行中" };
export const ENV_LABEL: Record<Exclude<SessionFilter["env"], "all">, string> = { local: "本地", worktree: "Worktree" };

const GROUPS: readonly SessionFilter["group"][] = ["project", "recent"];
const STATUSES: readonly SessionFilter["status"][] = ["all", "active", "attention", "failed", "unread", "running"];
const ENVS: readonly SessionFilter["env"][] = ["all", "local", "worktree"];

function pick<T extends string>(allowed: readonly T[], value: unknown, fallback: T): T {
  return allowed.includes(value as T) ? value as T : fallback;
}

/** Reads the saved filter; missing or unknown fields take their default. */
export function readSessionFilter(): SessionFilter {
  const saved = readWorkspacePreference<Partial<Record<keyof SessionFilter, unknown>> | null>(FILTER_KEY, null) ?? {};
  return {
    group: pick(GROUPS, saved.group, DEFAULT_FILTER.group),
    status: pick(STATUSES, saved.status, DEFAULT_FILTER.status),
    env: pick(ENVS, saved.env, DEFAULT_FILTER.env),
  };
}

/** Whether the filter hides any row (grouping by time only reorders). */
export function filterNarrows(filter: SessionFilter): boolean {
  return filter.status !== "all" || filter.env !== "all";
}

// Every mounted user of the filter (the shell's button, the old list kept for its dialogs) hears each change.
const changes = new EventTarget();

/**
 * The filter as saved, read when the caller mounts (as the old list did) and kept in step with every other caller:
 * an update writes the same key and tells the others.
 */
export function useSessionFilter(): [SessionFilter, (patch: Partial<SessionFilter>) => void] {
  const [filter, setFilter] = useState<SessionFilter>(readSessionFilter);
  const latest = useRef(filter);
  latest.current = filter;
  useEffect(() => {
    const onChange = (event: Event) => setFilter((event as CustomEvent<SessionFilter>).detail);
    changes.addEventListener("change", onChange);
    return () => changes.removeEventListener("change", onChange);
  }, []);
  const update = useCallback((patch: Partial<SessionFilter>) => {
    const next = { ...latest.current, ...patch };
    writeWorkspacePreference(FILTER_KEY, next);
    changes.dispatchEvent(new CustomEvent<SessionFilter>("change", { detail: next }));
  }, []);
  return [filter, update];
}
