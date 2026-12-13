export interface ProjectScript {
  id: string;
  label: string;
  command: string;
  cwd?: string;
}

export interface AgentProject {
  id: string;
  name: string;
  color: string;
  monogram: string;
  repos: string[];
  primaryRepo: string;
  wslDistro?: string;
  worktreeBaseBranch?: string;
  scripts: ProjectScript[];
  execution?: ExecutionSelection | null;
}

export interface WorktreeBinding {
  projectScope?: "project-v1" | "repo-v1";
  threadKey: string;
  projectId: string;
  repoPath: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
  mode: "local" | "worktree";
  createdAt: number;
}

/** Old servers used "default" both for a real project and for no project. Never infer the former. */
export function filedProjectId(binding?: WorktreeBinding) {
  if (binding?.projectScope === "project-v1" || (binding?.projectScope === undefined && binding?.projectId !== "default")) return binding?.projectId;
}

export interface ThreadSummaryItem {
  key: string; // `${roleId}/${sessionId}`
  roleId: string;
  sessionId: string;
  title: string;
  updated: number;
  running: boolean;
  failed?: boolean;
  /** Session file could not be parsed; kept byte-for-byte on disk, read-only in the UI. */
  corrupt?: boolean;
  pendingApprovals?: number;
  pinned?: boolean;
  snoozedUntil?: number;
  projectId?: string;
  worktree?: WorktreeBinding;
}

export interface ThreadRuntime {
  runtime?: string;
  providerInstanceId?: string;
  providerLabel?: string;
  accountLabel?: string;
  model?: string;
  execution?: ExecutionSelection;
  executionSource?: "default" | "thread" | "project";
  mode: "act" | "plan" | "ask";
  roleCardId?: string | null;
  canSteer?: boolean;
  pendingExecution?: ExecutionSelection | null;
  pendingRuntimeLabel?: string;
  pendingModel?: string;
}

export interface CodeMessage {
  text: string;
  mode?: ThreadRuntime["mode"];
  images?: string[];
  roleCardId?: string | null;
  toolReason?: boolean;
}

export interface ReviewCommentItem {
  id: string;
  file: string;
  line: number;
  snippet?: string;
  comment: string;
  createdAt: number;
}

export interface ParsedDiffLine {
  type: "ctx" | "add" | "del";
  oldNo: number | null;
  newNo: number | null;
  text: string;
}

export interface ParsedDiffHunk {
  header: string;
  patch: string;
  lines: ParsedDiffLine[];
}

export interface ParsedDiffFile {
  path: string;
  oldPath: string;
  added: number;
  removed: number;
  hunks: ParsedDiffHunk[];
}
import type { ExecutionSelection } from "../../../../src/execution-selection.ts";

