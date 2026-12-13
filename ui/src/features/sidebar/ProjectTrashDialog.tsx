import { useEffect, useId, useRef, useState } from "react";
import { Button } from "../../components/ui/Button.tsx";
import { Dialog } from "../../components/ui/Dialog.tsx";
import { apiFetch } from "../../lib/api.ts";
import { useAppStore } from "../../store/app-store.ts";
import { botOrigin, openProjectTrash, recoveryProblem, restoreProject, validReceipt } from "./project-recovery.ts";
import { keepDecisionVisible } from "./project-decision-focus.ts";

const kinds = { room: "群聊", code: "Code", bot: "Bot" };
const itemLabels = {
  pending: "本次将尝试恢复", unverified: "归属无法核对，不自动恢复", active: "已有同一标识的会话，不覆盖",
  detached: "原工作区绑定已解除", unavailable: "暂时无法恢复", separate: "群聊存档已核对",
  bound: "会话存档和原工作区绑定已核对",
};
const states = { deleted: "已删除", partial: "未随项目恢复", conflict: "项目标识已被使用，不覆盖现有项目", legacy: "旧版记录，需核对" };
type Item = {
  kind: keyof typeof kinds; title: string; context?: string; localReview?: string; state: keyof typeof itemLabels;
  canRestoreDetached?: true; canRestoreRoom?: true; canRestoreBound?: true; history?: "missing" | "changed" | "unverified";
};
type Row = {
  projectId: string; projectTag?: string; name: string; deletedAt: number; revision: string;
  state: keyof typeof states; items: Item[]; targetName?: string; currentOnlyRooms?: number[];
};
type Trash = { projects: Row[]; unreadable: number };
type Notice = { tone: "warning" | "success"; message: string; thread?: { roleId: string; sessionId: string }; inProject?: true; roomId?: string };

function valid(row: Row) {
  return row && typeof row.projectId === "string" && row.projectId && typeof row.name === "string" && row.name.trim()
    && validReceipt(row.revision) && Number.isSafeInteger(row.deletedAt) && Number.isFinite(new Date(row.deletedAt).getTime())
    && typeof row.state === "string" && Object.hasOwn(states, row.state) && Array.isArray(row.items) && row.items.every((item) => item
      && typeof item.title === "string" && (item.context === undefined || typeof item.context === "string")
      && typeof item.kind === "string" && Object.hasOwn(kinds, item.kind)
      && typeof item.state === "string" && Object.hasOwn(itemLabels, item.state)
      && (item.state !== "bound" || (item.kind === "code" && row.state === "partial"))
      && (item.state !== "separate" || (item.kind === "room" && row.state === "partial")))
    && (row.currentOnlyRooms === undefined || (row.state === "legacy" && Array.isArray(row.currentOnlyRooms)
      && row.currentOnlyRooms.every(i => Number.isSafeInteger(i) && row.items[i]?.kind === "room" && row.items[i].state === "pending")));
}

const title = (item: Item) => item.title.trim() || "未命名会话";
const labelFor = (item: Item) => item.kind !== "bot" && item.context?.trim() ? `${title(item)} · ${item.context.trim()}` : title(item);
const visible = (text: string) => text.normalize("NFKC").replace(/\s+/g, " ").trim();

function ambiguousTitles(row: Row, kind: "code" | "room" = "code") {
  const groups = new Map<string, Set<string>>();
  const ambiguous = new Set<string>();
  for (const item of row.items) {
    if (item.kind !== kind) continue;
    const name = visible(title(item)), context = visible(item.context ?? "");
    const seen = groups.get(name);
    if (!seen) groups.set(name, new Set([context]));
    else {
      if (!context || seen.has("") || seen.has(context)) ambiguous.add(name);
      seen.add(context);
    }
  }
  return ambiguous;
}

const detached = (row: Row, item: Item, ambiguous: Set<string>) => row.state === "partial" && item.kind === "code"
  && item.state === "detached" && item.canRestoreDetached === true && !ambiguous.has(visible(title(item)));

const retained = (row: Row, item: Item) => row.state === "partial" && item.kind === "code"
  && item.state === "bound" && item.canRestoreBound === true && !item.history && !item.canRestoreDetached
  && typeof row.targetName === "string" && !!row.targetName.trim();
const bound = (row: Row, item: Item, ambiguous: Set<string>) => retained(row, item) && !ambiguous.has(visible(title(item)));
const destination = (row: Row) => `${row.targetName} · ${row.projectId}`;

const separateRoom = (row: Row, item: Item, ambiguous: Set<string>) => row.state === "partial" && item.kind === "room"
  && item.state === "separate" && item.canRestoreRoom === true && !ambiguous.has(visible(title(item)));

function itemStatus(row: Row, item: Item, reviewing: boolean, currentOnly: boolean) {
  // Pending is an attempt, not a guarantee: Core rechecks the archive on submission.
  const skip = reviewing && item.state !== "pending" ? "本次跳过：" : "";
  // Code history is explanatory only. It never grants a restore or changes the consent scope.
  if (item.kind === "code" && row.state !== "conflict") {
    if (item.state === "unverified" && item.history === "unverified")
      return skip + "旧存档缺少核对依据，无法确认记录是否完整，不会自动恢复。";
    if (item.state === "bound" && !retained(row, item))
      return "存档已核对，但无法确认原项目或工作区绑定。不能安全迁回，请保留存档和工作区，不要为恢复而解绑。";
    if (item.state === "unavailable") {
      const reason = item.history === "missing" ? "未找到完整的会话存档。" :
        item.history === "changed" ? "会话存档有变化或无法读取。" : "";
      if (row.state === "partial") return (reason ? reason + "找回原存档后刷新回收区。" : "无法核实会话状态，请核对现有会话和存档。")
        + "不能重复恢复整个项目。";
      if (reason) return reason + "可先找回原存档，再刷新回收区。现在恢复项目会跳过此会话。";
    }
  }
  if (item.kind === "bot" && item.state === "unavailable" && row.state === "partial")
    return "这里不能单独恢复，刷新只更新列表。请在原电脑查找会话存档，保留原件。";
  if (item.kind === "room") {
    if (currentOnly) return "本次将尝试恢复当前存档，无法核对是否与删除时一致。";
    if (item.state === "unavailable" && row.state === "partial")
      return "暂时无法恢复。请在原电脑核对群聊存档。找回原文件后刷新回收区，查看能否单独恢复。";
    if (item.state === "unavailable" && (row.state === "deleted" || row.state === "legacy"))
      return "暂时无法恢复。可先在原电脑找回原群聊存档，再刷新回收区。现在恢复项目会跳过此群聊。";
    if (item.state === "active") return skip + "已有同一标识的群聊，不会覆盖。请在会话列表中核对。";
    if (item.state === "unverified" && row.state === "partial" && !item.localReview)
      return "无法核实是否为本次删除的群聊，不能在此恢复。请在原电脑核对存档。";
  }
  return skip + itemLabels[item.state];
}

async function apply(row: Row, label: string, index?: number): Promise<Notice> {
  const path = `/api/projects/${encodeURIComponent(row.projectId)}`;
  if (index === undefined) return restoreProject(path, label, row.items.length, row.revision);
  const item = row.items[index];
  if (!item) throw new Error();
  const options = {
    method: "POST", headers: { "If-Match": `"${row.revision}"` }, body: JSON.stringify({ index }), signal: AbortSignal.timeout(30_000),
  };
  if (separateRoom(row, item, ambiguousTitles(row, "room"))) {
    const result = await apiFetch<{ ok: boolean; roomId: string }>(`${path}/restore-room`, options);
    if (result?.ok !== true || typeof result.roomId !== "string" || !/^[\w-]+$/.test(result.roomId)) throw new Error();
    return { tone: "success", message: `已单独恢复群聊「${labelFor(item)}」，未归入任何项目。`, roomId: result.roomId };
  }
  const ambiguous = ambiguousTitles(row), inProject = bound(row, item, ambiguous);
  if (!inProject && !detached(row, item, ambiguous)) throw new Error();
  const route = inProject ? "restore-bound" : "restore-detached";
  const result = await apiFetch<{ ok: boolean; roleId: string; sessionId: string; projectId?: string }>(`${path}/${route}`, options);
  if (result?.ok !== true || typeof result.roleId !== "string" || !result.roleId || typeof result.sessionId !== "string" || !result.sessionId) throw new Error();
  if (result.projectId !== (inProject ? row.projectId : undefined)) throw new Error();
  const thread = { roleId: result.roleId, sessionId: result.sessionId };
  if (inProject) return { tone: "success", message: `已将「${labelFor(item)}」恢复到项目「${destination(row)}」。`, inProject: true, thread };
  return { tone: "success", message: `「${labelFor(item)}」已恢复为独立会话。`, thread };
}

function ReviewAction({ label, question, target, onConfirm }: { label: string; question: string; target?: string; onConfirm: () => void }) {
  const description = useId();
  const [armed, setArmed] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (armed) cancel.current?.focus();
    else if (restoreFocus.current) trigger.current?.focus();
  }, [armed]);
  const disarm = () => { restoreFocus.current = true; setArmed(false); };
  if (!armed) return <Button size="sm" ref={trigger} aria-label={target && `${label} ${target}`} aria-description={question} onClick={() => setArmed(true)}>{label}</Button>;
  return <div role="group" aria-labelledby={description} className="grid w-full gap-2" onKeyDown={(event) => {
    if (event.key === "Escape" && !event.nativeEvent.isComposing) {
      event.preventDefault(); event.stopPropagation(); disarm();
    }
  }}>
    <p id={description}>{question}</p>
    <div className="flex flex-wrap gap-2">
      <Button size="sm" ref={cancel} onClick={disarm}>取消</Button>
      <Button size="sm" variant="primary" aria-label={target && `确认恢复 ${target}`} aria-describedby={description} onClick={(event) => { if (event.detail < 2) onConfirm(); }}>确认恢复</Button>
    </div>
  </div>;
}

function projectLabel(row: Row, duplicate: boolean) {
  if (!duplicate) return row.name;
  const tag = typeof row.projectTag === "string" && /^[a-f0-9]{10}$/.test(row.projectTag) ? "编号 " + row.projectTag : row.projectId;
  return `${row.name} · ${tag}`;
}

function reviewScope(label: string, total: number, skipped: number) {
  if (!total) return `只恢复项目「${label}」，没有会话。`;
  if (!skipped) return `恢复项目「${label}」，尝试恢复全部 ${total} 个会话。`;
  return `恢复项目「${label}」${total === skipped ? "" : `及 ${total - skipped} 个会话`}，跳过 ${skipped} 个会话。`;
}

function TrashRow({ row, duplicate, submit }: { row: Row; duplicate: boolean; submit: (row: Row, index?: number) => void }) {
  const label = projectLabel(row, duplicate);
  const ambiguous = ambiguousTitles(row), ambiguousRooms = ambiguousTitles(row, "room");
  const canBulk = row.state === "deleted" || row.state === "legacy";
  const unique = (item: Item) => row.items.filter(i => i.kind === item.kind && visible(title(i)) === visible(title(item))).length === 1;
  const skipped = row.items.filter((item) => item.state !== "pending").length;
  const reviewing = canBulk && (row.state === "legacy" || skipped > 0);
  const currentOnly = new Set(row.currentOnlyRooms);
  const caveat = currentOnly.size ? `有 ${currentOnly.size} 个群聊只能尝试恢复当前存档，无法核对是否与删除时一致。` : "";
  const listed = <ul className="grid gap-2" aria-label={`${label}的会话`}>
    {row.items.map((item, index) => <li key={index} className="flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0">
        <span className="text-xs text-[var(--fg-2)]">{item.kind === "bot" ? botOrigin(item.context) || kinds.bot : kinds[item.kind]} · </span>{labelFor(item)}
        {(reviewing || item.state !== "pending") && <p className="text-xs text-[var(--fg-2)]">{itemStatus(row, item, reviewing, currentOnly.has(index))}</p>}
        {row.state === "partial" && item.kind !== "bot" && item.state === "unverified" && validReceipt(item.localReview) && unique(item)
          && <details className="mt-1 text-xs">
            <summary className="cursor-pointer py-1" aria-label={`在原电脑核对存档 ${labelFor(item)}`}>在原电脑核对存档</summary>
            <p>限装有新版 Crane 命令行的 macOS 或 Linux。先复制命令，退出 Crane，再用原系统账户在本机终端运行。</p>
            <textarea readOnly aria-label="本机核对命令" rows={3} onFocus={(event) => event.currentTarget.select()}
              className="my-2 block w-full resize-none break-all bg-transparent font-mono" value={"crane inspect-archive " + item.localReview} />
            <p>若找到同一标识的存档，输入 1 可只读查看文字节选。无法确认归属，不会恢复会话。</p>
          </details>}
      </div>
      {separateRoom(row, item, ambiguousRooms) && <ReviewAction label="恢复为独立群聊" target={labelFor(item)}
        onConfirm={() => submit(row, index)}
        question={`只恢复群聊「${labelFor(item)}」，不归入任何项目。`} />}
      {detached(row, item, ambiguous) && <ReviewAction label="恢复为独立会话" target={item.context ? labelFor(item) : undefined}
        onConfirm={() => submit(row, index)}
        question={`仅将「${labelFor(item)}」恢复为独立会话，不再关联项目或工作区。`} />}
      {bound(row, item, ambiguous) && <ReviewAction label="恢复到原项目" target={labelFor(item)}
        onConfirm={() => submit(row, index)}
        question={`只将「${labelFor(item)}」恢复到项目「${destination(row)}」。保留原绑定，不改动工作区文件。`} />}
    </li>)}
  </ul>;
  return <li aria-label={label} className="grid gap-3 border-t border-[var(--line)] py-4">
    <div>
      <h2 className="font-medium">{label}</h2>
      <p className="text-xs text-[var(--fg-2)]">{currentOnly.size ? "需核对群聊存档" : states[row.state]} · {new Date(row.deletedAt).toLocaleString("zh-CN")}</p>
    </div>
    {row.items.length > 0 && (canBulk && !reviewing && row.items.length > 3
      ? <details><summary className="cursor-pointer py-1">{row.items.length} 个会话</summary>{listed}</details> : listed)}
    {row.state === "partial" && row.items.some((item) => (item.state === "detached" || item.canRestoreBound) && ambiguous.has(visible(title(item))))
      && <p>同名会话无法区分，暂不单独恢复。</p>}
    {row.items.some((item) => item.state === "separate" && ambiguousRooms.has(visible(title(item))))
      && <p>同名群聊无法区分，暂不单独恢复。</p>}
    {canBulk && <div className="flex justify-end">
      {reviewing
        ? <ReviewAction label="核对恢复范围" onConfirm={() => submit(row)}
          question={reviewScope(label, row.items.length, skipped) + caveat} />
        : <Button size="sm" aria-label={`恢复项目 ${label}`} onClick={() => submit(row)}>恢复项目</Button>}
    </div>}
  </li>;
}

export default function ProjectTrashDialog() {
  const open = useAppStore((s) => s.projectTrashOpen);
  const [trash, setTrash] = useState<Trash | null>(null);
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [pending, setPending] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);
  const status = useRef<HTMLDivElement>(null);
  const sending = useRef(false);
  const close = () => useAppStore.getState().setModal("projectTrashOpen", false);
  useEffect(() => {
    setTrash(null);
    setFailed(false);
    if (!open) { setNotice(null); return; }
    if (pending) return;
    const controller = new AbortController();
    apiFetch<Trash>("/api/project-trash", { cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) })
      .then((data) => {
        if (!Array.isArray(data?.projects) || !Number.isSafeInteger(data.unreadable) || data.unreadable < 0) throw new Error();
        const projects = data.projects.filter(valid);
        if (!controller.signal.aborted) setTrash({ projects, unreadable: data.unreadable + data.projects.length - projects.length });
      })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [open, refresh, pending]);

  async function submit(row: Row, index?: number) {
    if (!useAppStore.getState().projectTrashOpen || sending.current || !trash?.projects.includes(row)) return;
    sending.current = true;
    status.current?.focus();
    setNotice(null);
    setTrash(null);
    const label = projectLabel(row, duplicates.has(visible(row.name)));
    setPending(`正在恢复「${index === undefined ? label : labelFor(row.items[index])}」…`);
    let result: Notice;
    try { result = await apply(row, label, index); }
    catch (problem) {
      const target = index === undefined ? "" : `${kinds[row.items[index].kind]}「${labelFor(row.items[index])}」：`;
      result = { tone: "warning", message: target + recoveryProblem(problem) };
    }
    sending.current = false;
    setPending("");
    setRefresh((n) => n + 1);
    const store = useAppStore.getState();
    store.refreshWorkspace();
    if (store.projectTrashOpen) setNotice(result);
    else store.pushToast({ tone: result.tone, message: result.message,
      ...(result.tone === "warning" && { durationMs: 0, actionLabel: "查看回收区", onAction: openProjectTrash }) });
  }

  const busy = !trash && !failed;
  const names = new Set<string>(), duplicates = new Set<string>();
  for (const row of trash?.projects ?? []) {
    const name = visible(row.name);
    if (names.has(name)) duplicates.add(name);
    names.add(name);
  }
  const thread = notice?.thread, roomId = notice?.roomId;
  return <Dialog title="项目回收区" open={open} onClose={close} maxWidth="max-w-lg">
    <div ref={keepDecisionVisible} className="grid min-w-0 gap-3 wrap-anywhere text-sm">
      <div ref={status} tabIndex={-1} role="status" aria-atomic="true" className="focus-visible:outline-2 focus-visible:outline-[var(--accent)]">
        {notice && <p>{notice.message}</p>}
        {pending || (busy ? "正在读取回收记录…" : null)}
        {trash && !trash.projects.length && !trash.unreadable && "回收区没有项目"}
      </div>
      {roomId && <div><Button size="sm" onClick={() => {
        close(); useAppStore.getState().openConversation({ kind: "room", roomId });
      }}>打开群聊</Button></div>}
      {thread && <div><Button size="sm" onClick={() => {
        close(); useAppStore.getState().openConversation({ kind: "code", ...thread });
      }}>{notice?.inProject ? "打开会话" : "打开独立会话"}</Button></div>}
      {failed && <p role="alert">无法读取回收记录，请检查连接和 Crane 版本。</p>}
      {!!trash?.unreadable && <p role="alert">{trash.unreadable} 条回收记录无法读取，未做更改。</p>}
      <div className="flex justify-end">
        <Button size="sm" loading={busy} onClick={() => {
          setNotice(null); setTrash(null); setRefresh((n) => n + 1);
        }}>{failed ? "重试" : "刷新回收区"}</Button>
      </div>
      {trash && trash.projects.length > 0 && <ul aria-label="项目回收记录">
        {trash.projects.map((row) => <TrashRow key={row.revision} row={row} duplicate={duplicates.has(visible(row.name))} submit={submit} />)}
      </ul>}
    </div>
  </Dialog>;
}
