import type { WorktreeBinding } from "./types.ts";

export interface ThreadPullRequest {
  number: number;
  state: string;
  url: string;
  headBranch: string;
  baseBranch: string;
  headFromOrigin?: boolean;
  createdAt?: number;
  mergedAt?: number;
}

export function mergedWorktreePr(binding: WorktreeBinding | undefined, prs: ThreadPullRequest[]) {
  if (!binding || binding.mode !== "worktree" || !binding.branch || !binding.baseBranch) return;
  return prs.find((pr) => pr.state === "merged" && pr.headFromOrigin === true
    && pr.headBranch === binding.branch && pr.baseBranch === binding.baseBranch
    && typeof pr.createdAt === "number" && pr.createdAt >= binding.createdAt
    && typeof pr.mergedAt === "number" && pr.mergedAt >= pr.createdAt);
}
