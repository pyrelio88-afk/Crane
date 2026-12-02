/*
 * Persisted UI state of the unified sidebar (R2a, ADR-0007): which sections and projects are folded.
 * Storage keys are the ones the app already wrote (hard rule: never renamed), so state saved by the old
 * two-list column carries straight over:
 *   crane_shell_collapsed          section ids — "bot" = Bot (as before), "code" = 项目, "room" = 群聊, "loose" = 会话
 *                                  (spec §4: four sections). A saved "library" (the R2a Bot 库 section, removed) is ignored.
 *   crane_code_collapsed_projects  project ids folded in the old Code list (ProjectSidebar), read and written as-is
 */
import { useCallback, useState } from "react";
import { readWorkspacePreference, writeWorkspacePreference } from "../../lib/workspace-preferences.ts";

export type SectionId = "bot" | "code" | "room" | "loose";
const SECTIONS_KEY = "crane_shell_collapsed";
const PROJECTS_KEY = "crane_code_collapsed_projects";
const SECTION_IDS: readonly SectionId[] = ["bot", "code", "room", "loose"];
/** With nothing saved yet, every section starts open. */
const DEFAULT_FOLDED: SectionId[] = [];

function readList<T extends string>(key: string, allowed: (value: unknown) => value is T, fallback: T[]): T[] {
  const saved = readWorkspacePreference<unknown>(key, null);
  return Array.isArray(saved) ? saved.filter(allowed) : fallback;
}
const isSection = (value: unknown): value is SectionId => SECTION_IDS.includes(value as SectionId);
const isId = (value: unknown): value is string => typeof value === "string" && value.length > 0;

function toggled<T>(list: readonly T[], item: T): T[] {
  return list.includes(item) ? list.filter((value) => value !== item) : [...list, item];
}

export interface SidebarFolding {
  sectionOpen: (id: SectionId) => boolean;
  toggleSection: (id: SectionId) => void;
  /** Opens a section if folded (used when a create flow should make the new object visible). */
  revealSection: (id: SectionId) => void;
  projectFolded: (id: string) => boolean;
  toggleProject: (id: string) => void;
}

export function useSidebarFolding(): SidebarFolding {
  const [sections, setSections] = useState<SectionId[]>(() => readList(SECTIONS_KEY, isSection, DEFAULT_FOLDED));
  const [projects, setProjects] = useState<string[]>(() => readList(PROJECTS_KEY, isId, []));
  const saveSections = useCallback((change: (list: SectionId[]) => SectionId[]) => setSections((list) => {
    const next = change(list);
    if (next !== list) writeWorkspacePreference(SECTIONS_KEY, next);
    return next;
  }), []);
  return {
    sectionOpen: (id) => !sections.includes(id),
    toggleSection: (id) => saveSections((list) => toggled(list, id)),
    revealSection: (id) => saveSections((list) => list.includes(id) ? list.filter((value) => value !== id) : list),
    projectFolded: (id) => projects.includes(id),
    toggleProject: (id) => setProjects((list) => {
      const next = toggled(list, id);
      writeWorkspacePreference(PROJECTS_KEY, next);
      return next;
    }),
  };
}
