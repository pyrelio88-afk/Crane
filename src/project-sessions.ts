import { existsSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import type { Crane } from "./engine.ts";
import { removalRecord } from "./session-archive.ts";

/** One short-lived review per device. A mutation consumes its own review,
 * never a newer one. Re-read synchronously before the ordinary move. */
export function sessionRemovalReviews(crane: Crane) {
  const pending = new Map<string, { revision: string; digest: string; expires: number }>();
  const stale = () => Object.assign(new Error("会话已变化或核对已过期，未删除。请关闭后重新核对。"), { status: 409 });
  return (roleId: string, sessionId: string, device: string, match?: string) => {
    const reviewed = pending.get(device);
    if (match !== undefined && (!reviewed || match !== `"${reviewed.revision}"`)) throw stale();
    pending.delete(device);
    const key = roleId + "/" + sessionId;
    crane.assertSessionLive(roleId, sessionId);
    crane.worktrees.assertBindingIdle(key);
    if (crane.rooms.memberSessionKeys().has(key)) throw stale();
    const record = removalRecord(crane.agent(roleId).memory, sessionId, crane.removalCursor(key));
    const digest = createHash("sha256").update(JSON.stringify([key, crane.worktrees.getBinding(key), record])).digest("hex");
    if (match !== undefined) {
      if (!reviewed || reviewed.expires <= Date.now() || reviewed.digest !== digest) throw stale();
      return { roleId, sessionId, revision: reviewed.revision };
    }
    const revision = createHash("sha256").update(randomUUID() + digest).digest("hex");
    pending.set(device, { revision, digest, expires: Date.now() + 120_000 });
    return { roleId, sessionId, revision, title: record.title, updated: record.updated };
  };
}

type SessionRequest =
  | { kind: "code"; projectId: string; worktree: boolean; baseBranch?: string }
  | { kind: "issue"; projectId?: string; repoPath?: string; branch: string };

function projectFor(crane: Crane, id: string | undefined, policy: "registered" | "allow-label") {
  if (!id) return;
  const project = crane.projects.get(id);
  // A deleted project is never an ad-hoc label, even when a client has cached its repo path.
  if (!project && (policy === "registered" || existsSync(crane.projects.trashPath(id)))) {
    throw Object.assign(new Error("project not found"), { status: 404 });
  }
  return project;
}

/** Both Code entry points hold the same project reservation before even probing Git. */
export function createProjectSession(crane: Crane, roleId: string, request: SessionRequest) {
  const projectId = request.projectId || "default";
  return crane.projects.withBindingChange(projectId, async () => {
    const issue = request.kind === "issue";
    const project = projectFor(crane, request.projectId, issue && request.repoPath ? "allow-label" : "registered");
    const repoPath = (issue && request.repoPath) || project?.primaryRepo;
    const id = crane.newSessionId(), threadKey = `${roleId}/${id}`;
    const assertNew = () => {
      if (crane.hasSession(roleId, id) || crane.agent(roleId).memory.wasTrashed(id) || crane.worktrees.getBinding(threadKey)) {
        throw Object.assign(new Error("session id already in use"), { status: 409 });
      }
    };
    assertNew();
    if (!repoPath || (issue && !await crane.worktrees.isGitRepo(repoPath))) {
      // As before, an issue outside a Git repository opens an ordinary session without a worktree.
      assertNew();
      return { created: crane.createSession(roleId, id), threadKey, binding: null };
    }
    let created: ReturnType<Crane["createSession"]> | undefined;
    const publishSession = () => {
      assertNew(); // Git yielded: don't overwrite or roll back somebody else's session
      const rollback = () => { crane.deleteSession(roleId, id); };
      try { created = crane.createSession(roleId, id, issue); }
      catch (problem) { rollback(); throw problem; }
      return rollback;
    };
    const spec = { threadKey, projectId, repoPath, publishSession, repoOnly: !project };
    const binding = issue || request.worktree
      ? await crane.worktrees.createWorktree({
          ...spec, branch: issue ? request.branch : undefined,
          baseBranch: (!issue ? request.baseBranch : undefined) ?? project?.worktreeBaseBranch,
        })
      : await crane.worktrees.bindLocal(spec);
    if (!created) throw Object.assign(new Error("session binding already in use"), { status: 409 });
    return { created, threadKey, binding };
  });
}

/** Direct API / native binding of a thread, including a standalone repo without a registered project. */
export function createThreadBinding(crane: Crane, request: {
  threadKey: string; projectId?: string; repoPath?: string; local: boolean; branch?: string; baseBranch?: string;
}) {
  const projectId = request.projectId || "default";
  return crane.projects.withBindingChange(projectId, async () => {
    // A new label without a repo must reach the same 400 as an omitted project ID.
    const project = projectFor(crane, request.projectId, "allow-label");
    const repoPath = request.repoPath || project?.primaryRepo;
    if (!repoPath) throw Object.assign(new Error("repoPath or valid projectId required"), { status: 400 });
    const [role, id, extra] = request.threadKey.split("/");
    if (!extra && id && /^[\w-]+$/.test(id) && crane.agents.has(role)) crane.assertSessionLive(role, id);
    const spec = { threadKey: request.threadKey, projectId, repoPath, repoOnly: !project };
    return request.local ? crane.worktrees.bindLocal(spec) : crane.worktrees.createWorktree({
      ...spec, branch: request.branch, baseBranch: request.baseBranch ?? project?.worktreeBaseBranch,
    });
  });
}

/** Unbinding changes which session a delete will move. Reserve before the asynchronous dirty/ahead check. */
export function removeThreadBinding(crane: Crane, threadKey: string, force: boolean, session?: { roleId: string; sessionId: string }) {
  const binding = crane.worktrees.getBinding(threadKey);
  const remove = async () => {
    if (session && crane.isRunning(session.roleId, session.sessionId)) {
      return { status: 409, body: { error: "stop the turn before removing a worktree" } };
    }
    if (!force && binding?.mode === "worktree" && existsSync(binding.worktreePath)) {
      const st = await crane.worktrees.status(binding.worktreePath);
      if (st.git && st.ahead > 0) {
        return { status: 409, body: {
          error: st.clean ? "Worktree has unpushed commits; pass ?force=1 to remove"
            : "Worktree has uncommitted changes and unpushed commits; pass ?force=1 to discard",
          removed: false, dirty: !st.clean, ahead: st.ahead, entries: st.entries,
        } };
      }
    }
    const result = await crane.removeThreadWorktree(threadKey, force);
    return result.dirty
      ? { status: 409, body: { error: "Worktree has uncommitted changes; pass ?force=1 to discard", ...result } }
      : { status: 200, body: result };
  };
  if (!binding) return remove();
  // Never queue a destructive action that could later apply to a different binding.
  crane.projects.assertIdle(binding.projectId);
  return crane.projects.withBindingChange(binding.projectId, remove);
}
