import { useEffect, useId, useRef, useState, type MouseEvent, type PointerEvent } from "react";
import { ApiError, apiFetch } from "../../lib/api.ts";
import { useAppStore } from "../../store/app-store.ts";
import { isTopLayer } from "../../components/ui/layer.ts";
import { Dialog } from "../../components/ui/Dialog.tsx";
import { Button } from "../../components/ui/Button.tsx";
import { offerProjectRestore, total, type ProjectCounts } from "./project-recovery.ts";
import { keepDecisionVisible } from "./project-decision-focus.ts";

type Contact = Pick<MouseEvent, "clientX" | "clientY" | "detail">;
export interface ProjectToDelete { id: string; name: string; duplicate?: boolean; opener?: Contact }
interface Entry { id: string; title: string }
interface Contents { projectId: string; projectName: string; count: number; revision: string; rooms: Entry[]; sessions: Entry[]; botSessions: Entry[] }
type Review = { contents: Contents } | { error: string; stop?: boolean };

const message = (problem: unknown) => problem instanceof Error ? problem.message : "未知错误";

export function cascadeLine(count: number | null): string {
  if (count === null) return "正在统计项目内的会话…";
  return count > 0 ? `将同时删除项目内的 ${count} 个会话（可在回收区恢复）。` : "项目内没有会话。";
}

async function readContents(path: string, id: string, signal: AbortSignal) {
  const data = await apiFetch<Contents>(`${path}/contents`, { cache: "no-store", signal });
  if (!Number.isSafeInteger(data?.count) || data.count < 0) throw new Error("会话数量无效");
  if (typeof data.revision !== "string" || !/^[0-9a-f]{64}$/i.test(data.revision)) throw new Error("项目版本无效，请检查 Crane 版本");
  if (typeof data.projectName !== "string" || !data.projectName.trim()) throw new Error("无法确认项目名称，请检查 Crane 版本");
  const groups = [data.rooms, data.sessions, data.botSessions];
  if (data.projectId !== id || !groups.every(Array.isArray) || groups.reduce((n, group) => n + group.length, 0) !== data.count
    || !groups.every((group) => group.every((entry) => typeof entry?.id === "string" && typeof entry.title === "string"))) {
    throw new Error("项目清单不匹配");
  }
  return data;
}

// Touch browsers can group the launcher and the first decision as a double-click.
// Their hit boxes can overlap: in that case accept only a distinct press aimed
// closer to the new button's centre than to the old contact. A tie is ambiguous.
function aimsAtDecision(button: HTMLButtonElement, point: Contact, opener: Contact) {
  const { left, top, width, height } = button.getBoundingClientRect();
  const distance = (x: number, y: number) => Math.hypot(point.clientX - x, point.clientY - y);
  return distance(left + width / 2, top + height / 2) < distance(opener.clientX, opener.clientY);
}

// Retry and Delete can occupy the same slot. Store the old hit box before
// React replaces its label; the browser's click count can restart mid-tap.
type Retry = { point: Contact; bounds: DOMRect };
function overlaps(button: HTMLButtonElement, old: DOMRect) {
  const box = button.getBoundingClientRect();
  return box.left < old.right && old.left < box.right && box.top < old.bottom && old.top < box.bottom;
}

type Press = {
  button: HTMLButtonElement; pointerId: number; project: ProjectToDelete; review: Review;
  opener?: Contact; released: boolean; repeatsPrevious: boolean; first: boolean;
  loading: Contact[];
};

function useReviewGesture(project: ProjectToDelete | null, review: Review | null) {
  const action = useRef<HTMLButtonElement>(null);
  const press = useRef<Press | null>(null);
  const interacted = useRef<ProjectToDelete | null>(null);
  const previous = useRef<{ project: ProjectToDelete; contact: Contact } | null>(null);
  const retry = useRef<Retry | null>(null);
  const waiting = useRef<Contact | null>(null);
  const [heldForReview, hold] = useState<Review | null>(null);
  function rearm() {
    previous.current = null;
    retry.current = null;
    waiting.current = null;
    hold(null);
  }
  useEffect(rearm, [project]);
  const active = (button: HTMLButtonElement) => !button.disabled && isTopLayer(button.closest("dialog[open]"));

  // A disabled, stale or cancelled press must not follow the reused button into
  // another review, even when the new contents have exactly the same count.
  function down(event: PointerEvent) {
    press.current = null;
    const first = interacted.current !== project;
    interacted.current = project;
    const button = action.current;
    if (!project || !review || !button || !active(button) || !(event.target instanceof Node && button.contains(event.target))
      || !event.isPrimary || event.button !== 0) return;
    const opener = first ? project.opener : undefined;
    const prior = previous.current?.project === project ? previous.current.contact : undefined;
    const loading: Contact[] = [];
    if (retry.current && overlaps(button, retry.current.bounds)) loading.push(retry.current.point);
    if (waiting.current) loading.push(waiting.current);
    const repeatsPrevious = (!!prior && !aimsAtDecision(button, event, prior))
      || loading.some(point => !aimsAtDecision(button, event, point));
    press.current = { button, pointerId: event.pointerId, project, review, repeatsPrevious, first, loading, released: false,
      opener: opener && aimsAtDecision(button, event, opener) ? opener : undefined };
  }

  function up(event: PointerEvent) {
    const held = press.current;
    if (!held) {
      // Completed taps during a pending read can have no click at all.
      const button = action.current;
      if (!review && button?.disabled && event.isPrimary && event.button === 0
        && event.target instanceof Node && button.contains(event.target) && isTopLayer(button.closest("dialog[open]"))) {
        const { clientX, clientY, detail } = event;
        waiting.current = { clientX, clientY, detail };
      }
      return;
    }
    const { button } = held;
    // Implicit touch capture can deliver an up over a backdrop or another layer.
    const hit = document.elementFromPoint ? document.elementFromPoint(event.clientX, event.clientY) : event.target;
    if (event.pointerId !== held.pointerId || !(hit instanceof Node && button.contains(hit)) || !active(button)) {
      press.current = null;
      return;
    }
    held.repeatsPrevious ||= held.loading.some(point => !aimsAtDecision(button, event, point));
    held.released = true;
  }

  function accept(event: MouseEvent<HTMLButtonElement>) {
    const held = press.current;
    press.current = null;
    interacted.current = project;
    if (!active(event.currentTarget)) return false;
    // Keyboard / assistive activation has no pointer sequence.
    if (event.detail === 0) {
      if ("pointerType" in event.nativeEvent && event.nativeEvent.pointerType) return false;
      if (review && "contents" in review) {
        retry.current = null;
        waiting.current = null;
      }
      return true;
    }
    if (!held?.released || held.button !== event.currentTarget || held.project !== project || held.review !== review) return false;
    if ("pointerId" in event.nativeEvent && event.nativeEvent.pointerId !== held.pointerId) return false;
    // A disabled trailing tap can reset the browser count to one. An old
    // decision's contact must not consent to the replacement overview.
    const prior = previous.current;
    const deciding = "contents" in held.review;
    if (deciding && (held.repeatsPrevious
      || (prior?.project === project && !aimsAtDecision(held.button, event, prior.contact))
      || held.loading.some(point => !aimsAtDecision(held.button, event, point)))) {
      hold(held.review);
      return false;
    }
    const { opener } = held;
    const distinctAfterLoad = deciding && held.loading.length > 0;
    if (event.detail > 1 && !distinctAfterLoad
      && (!opener || event.detail !== opener.detail + 1 || !aimsAtDecision(held.button, event, opener))) return false;
    const { clientX, clientY, detail } = event;
    if (deciding) {
      const launch = held.project.opener;
      if (held.first && launch?.clientX === clientX && launch.clientY === clientY) return false;
      previous.current = { project: held.project, contact: { clientX, clientY, detail } };
      retry.current = null;
      waiting.current = null;
    } else {
      retry.current = { point: { clientX, clientY, detail }, bounds: held.button.getBoundingClientRect() };
    }
    return true;
  }

  return { action, down, up, accept, rearm, needsReview: !!review && heldForReview === review, cancel: () => { press.current = null; } };
}

export function ProjectDeleteDialog({ project, onClose }: { project: ProjectToDelete | null; onClose: () => void }) {
  const [review, setReview] = useState<Review | null>(null);
  const [changed, setChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [ambiguous, setAmbiguous] = useState<Review | null>(null);
  const gesture = useReviewGesture(project, review);
  const status = useRef<HTMLParagraphElement>(null);
  const statusId = useId();
  const identityId = useId();
  const path = project ? `/api/projects/${encodeURIComponent(project.id)}` : "";
  const contents = review && "contents" in review && review.contents.projectId === project?.id ? review.contents : null;
  const failure = review && "error" in review ? review : null;
  // Only the revision-bound preview may identify an enabled action. The row can already be stale.
  const renamed = contents && contents.projectName !== project?.name;
  const name = contents?.projectName ?? (changed ? null : project?.name);
  const showId = project?.duplicate || renamed || (changed && !contents);
  const notice = !busy && (changed || renamed) ? "项目内容已变更，未删除。" : "";

  useEffect(() => { setReview(null); setChanged(false); setAmbiguous(null); }, [path]);
  useEffect(() => {
    if (!project || review) return;
    const controller = new AbortController();
    readContents(path, project.id, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]))
      .then((data) => { if (!controller.signal.aborted) setReview({ contents: data }); })
      .catch((problem) => {
        if (!controller.signal.aborted) setReview({ error: `无法统计项目内的会话：${message(problem)}` });
      });
    return () => controller.abort();
  }, [path, project, review]);

  const confirm = async () => {
    if (!project || !contents || busy) return;
    // Move before disabling the button: repeat Enter cannot acknowledge a refreshed snapshot.
    status.current?.focus();
    setBusy(true);
    try {
      const done = await apiFetch<{ ok: boolean; deleted: ProjectCounts; trashRevision?: string }>(path, {
        method: "DELETE", headers: { "If-Match": `"${contents.revision}"` }, signal: AbortSignal.timeout(30_000),
      });
      const n = total(done?.deleted);
      if (done?.ok !== true || n === null) throw new Error("无法确认删除结果，请核对项目和会话列表");
      const store = useAppStore.getState();
      store.refreshWorkspace();
      // The mobile navigation traps Tab; the restore action lives outside that drawer.
      if (store.navigationOpen) store.toggleNavigation(false);
      offerProjectRestore(path, showId ? `${contents.projectName} · ${contents.projectId}` : contents.projectName, n, contents.count, done.trashRevision);
      onClose();
      requestAnimationFrame(() => {
        const active = document.activeElement;
        if (active === document.body || active?.matches(".crane-sb-project-delete")) document.getElementById("crane-nav-trigger")?.focus();
      });
    } catch (problem) {
      const conflict = problem instanceof ApiError && problem.status === 409 ? problem.payload?.code : null;
      if (conflict === "project_contents_changed") {
        setChanged(true);
        setReview(null);
      } else if (conflict === "project_mutation_in_progress") {
        setChanged(false);
        setReview({ error: "项目正在更新，未删除。请稍后重新统计。" });
      } else {
        setChanged(false);
        const moved = problem instanceof ApiError && total(problem.payload?.moved);
        if (!(problem instanceof ApiError)) {
          useAppStore.getState().refreshWorkspace();
          setReview({ stop: true, error: "无法确认删除结果，请核对项目和会话列表。" });
        } else if (moved) {
          useAppStore.getState().refreshWorkspace();
          setReview({ stop: true, error: `删除中断，已有 ${moved} 个会话移入回收区。请核对项目和会话列表。` });
        } else {
          setReview({ error: `删除失败：${message(problem)}` });
        }
      }
    } finally { setBusy(false); }
  };

  // A disabled action still gets pointerdown but no mousedown. After a fast reply the
  // second press can instead land on the refreshed list or Retry; mousedown carries the click count.
  const keepFeedbackFocus = (event: MouseEvent) => {
    const feedback = status.current, target = event.target;
    if (!feedback || feedback !== document.activeElement || !(target instanceof Element) || feedback.contains(target)) return;
    if (target.closest("button:disabled") || event.detail > 1) event.preventDefault();
  };

  return <Dialog open={Boolean(project)} onClose={onClose} dismissible={!busy} title="删除项目" maxWidth="max-w-sm" trackOverlay>
    <div ref={keepDecisionVisible} className="grid min-w-0 gap-3 wrap-anywhere text-sm" data-testid="project-delete-confirm"
      onPointerDownCapture={(event) => { keepFeedbackFocus(event); gesture.down(event); }}
      onPointerUpCapture={gesture.up} onPointerCancelCapture={gesture.cancel}
      onBlurCapture={(event) => {
        if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) gesture.cancel();
      }}
      onMouseDownCapture={keepFeedbackFocus}>
      <div>
        <div id={identityId}>
          {showId && <p className="text-xs text-[var(--fg-2)]">{project?.id}</p>}
          {name && <p className="max-h-32 overflow-y-auto font-medium" tabIndex={name.length > 60 ? 0 : undefined}>确定删除项目「{name}」吗？</p>}
        </div>
        <p ref={status} id={statusId} role={notice || failure ? "alert" : "status"} aria-atomic="true" tabIndex={-1}
          className="mt-1 text-[var(--fg-2)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]">
          {notice && <span className="block font-medium text-[var(--fg)]">{notice}{contents && !gesture.needsReview && "请重新确认。"}</span>}
          {failure ? <span className="text-[var(--cr-err)]">{failure.error}</span>
            : busy ? "正在删除…" : cascadeLine(contents?.count ?? null)}
          {gesture.needsReview ? (notice ? "重复点击未生效。请先核对变更。" : "重复点击未生效。请先核对项目。")
            : !busy && contents && ambiguous === review && "请单独点击确认。"}
        </p>
      </div>
      {changed && contents && contents.count > 0 && <ul tabIndex={0} aria-label="当前会话" className="max-h-20 list-disc overflow-y-auto pl-5 text-[var(--fg-2)]">
        {[...contents.rooms, ...contents.sessions, ...contents.botSessions].map((entry, i) => <li key={i}>
          {"role" in entry && (!entry.title || entry.title === entry.id) ? `新线程 · ${entry.id}` : entry.title || entry.id}
        </li>)}
      </ul>}
      {gesture.needsReview && <Button className="justify-self-start" aria-describedby={`${identityId} ${statusId}`} onClick={(event) => {
        if (event.detail > 1 || !isTopLayer(event.currentTarget.closest("dialog[open]"))) return;
        status.current?.focus();
        gesture.rearm();
      }}>{notice ? "已核对变更" : "已核对项目"}</Button>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button data-autofocus disabled={busy} onClick={onClose}>{failure?.stop ? "关闭" : "取消"}</Button>
        {failure ? !failure.stop && <Button ref={gesture.action} onClick={(event) => {
          if (!gesture.accept(event)) return;
          status.current?.focus();
          setReview(null);
        }}>重新统计</Button>
          : <Button ref={gesture.action} variant="danger" className="[--cr-on-danger:var(--cr-primary-fg)]"
            aria-describedby={`${identityId} ${statusId}`} disabled={busy || !contents || gesture.needsReview} onClick={(event) => {
            if (gesture.accept(event)) void confirm();
            else if (isTopLayer(event.currentTarget.closest("dialog[open]"))) {
              status.current?.focus();
              setAmbiguous(review);
            }
          }}>
            {changed || renamed ? "确认删除" : "删除"}
          </Button>}
      </div>
    </div>
  </Dialog>;
}
