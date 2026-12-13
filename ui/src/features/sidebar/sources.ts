/*
 * Where the unified sidebar reads its data (R2a, ADR-0007). The Code and Bot workspaces keep loading and owning
 * their own data exactly as before; each publishes a read-only snapshot plus the few row actions it can perform.
 * The sidebar never writes either store and never imports modes/* — the workspaces import this module instead.
 */
import { useLayoutEffect, useRef } from "react";
import { create } from "zustand";
import type { BotInput, CodeThreadInput, ProjectInput, RoleInput, RoomInput, SidebarEntry } from "./model.ts";

/** Row actions a source performs for its own entries; absent = the row menu does not offer it. */
export interface SourceActions {
  togglePin?: (entry: SidebarEntry) => void;
  /** `null` files the conversation back under 「最近」. */
  moveToProject?: (entry: SidebarEntry, projectId: string | null) => void;
  rename?: (entry: SidebarEntry, title: string) => Promise<void> | void;
  archive?: (entry: SidebarEntry) => void;
  /** Hide for an hour (or bring back early); the 「延后」 view lists what is snoozed. */
  snooze?: (entry: SidebarEntry) => void;
  /** Delete for good, through the source's own confirm dialog. */
  remove?: (entry: SidebarEntry) => void;
}

interface CodeSource {
  threads: readonly CodeThreadInput[];
  projects: readonly ProjectInput[];
  roles: readonly RoleInput[];
  /** The open Code session's key (`roleId/sessionId`), or null. */
  activeKey: string | null;
  actions: SourceActions;
}
interface BotSource {
  listError?: string;
  loading?: boolean;
  retry?: () => void;
  bots: readonly BotInput[];
  rooms: readonly RoomInput[];
  running: readonly string[];
  /** Bots with unread activity (`crane_bot_seen_v1`, lib/bot-seen). */
  unread?: readonly string[];
  /** The open Bot conversation or room as an entry key (see SidebarEntry.key), or null. */
  activeKey: string | null;
  actions: SourceActions;
}
interface Sources { code: CodeSource | null; bot: BotSource | null }

export const useSidebarSources = create<Sources>(() => ({ code: null, bot: null }));

type ACTION = keyof SourceActions;
const ACTION_NAMES: readonly ACTION[] = ["togglePin", "moveToProject", "rename", "archive", "snooze", "remove"];

/**
 * A workspace publishes its snapshot (`null` = not hosted in the shell) and its row actions. The snapshot is
 * republished only when one of its fields changed (shallow); actions always call the latest render's closures,
 * and only the actions given on first render are offered (the set a source supports does not change).
 */
export function useSidebarSource<K extends keyof Sources>(kind: K, snapshot: Omit<NonNullable<Sources[K]>, "actions"> | null, actions: SourceActions) {
  const latest = useRef(actions);
  latest.current = actions;
  const stable = useRef<SourceActions | null>(null);
  stable.current ??= Object.fromEntries(ACTION_NAMES.filter((name) => actions[name])
    .map((name) => [name, (...args: unknown[]) => (latest.current[name] as (...a: unknown[]) => unknown)?.(...args)])) as SourceActions;
  // Layout effect, not a passive one: the sidebar must show what the stage shows in the same commit. A passive effect
  // runs one scheduler task later, so for a frame (or longer under load) the stage showed a Bot while its rooms were missing.
  useLayoutEffect(() => {
    const previous = useSidebarSources.getState()[kind] as Record<string, unknown> | null;
    if (!snapshot) { if (previous) useSidebarSources.setState({ [kind]: null }); return; }
    const fields = snapshot as Record<string, unknown>;
    if (previous && Object.keys(fields).every((key) => previous[key] === fields[key])) return;
    useSidebarSources.setState({ [kind]: { ...snapshot, actions: stable.current } });
  });
  useLayoutEffect(() => () => useSidebarSources.setState({ [kind]: null }), [kind]);
}
