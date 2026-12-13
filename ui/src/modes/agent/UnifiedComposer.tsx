import { newId } from "../../lib/ids.ts";
import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { ArrowUp, BookUser, ChevronDown, ChevronLeft, ChevronRight, FileText, Folder, Image, ImagePlus, ListPlus, Paperclip, Plus, ShieldCheck, Square, Trash2, X, Inbox } from "../../components/Icons.tsx";
import { apiFetch } from "../../lib/api.ts";
import { tactileAudio } from "../../lib/audio.ts";
import { Popover } from "../../components/ui/Popover.tsx";
import { readWorkspacePreference, writeWorkspacePreference } from "../../lib/workspace-preferences.ts";
import { ComposerApprovalDeck } from "../../components/ComposerApprovalDeck.tsx";
import { InlineBanner } from "../../components/InlineFeedback.tsx";
import { RoleCardMenuBody, useRoleCards } from "../../components/RoleCardPicker.tsx";
import { filterTemplates, findNextSlotRange, slashQuery, SlashTemplateMenu, type PromptTemplateItem } from "../../components/SlashTemplateMenu.tsx";
import {
  atMentionQuery,
  BotMentionMenu,
  filterMentionBots,
  findEmptyLeadingBotMention,
  resolveLeadingBotMention,
} from "../../components/BotMentionMenu.tsx";
import { VoiceCaretButton } from "../../components/VoiceCaretButton.tsx";
import { Button, IconButton } from "../../components/ui/Button.tsx";
import { appendVoiceSegment } from "../../lib/use-voice-caret.ts";
import { useAppStore } from "../../store/app-store.ts";
import { ComposerModePicker, modeLabels } from "./ComposerModePicker.tsx";
import { ExecutionPicker } from "./ExecutionPicker.tsx";
import { usePromptDraft } from "./usePromptDraft.tsx";
import { useCodeDraftInput } from "./useCodeDraftInput.ts";
import { reportCodeSendFailure } from "./submit-feedback.ts";
import type { BotItem, BotSessionItem } from "../../lib/types/bot.ts";
import type { AgentProject, CodeMessage, ReviewCommentItem, ThreadRuntime, ThreadSummaryItem } from "./types.ts";

const STASH_KEY = "crane_prompt_stash";
type StashedPrompt = { id: string; text: string };
type FileEntry = { name: string; dir: boolean };
const dataURL = (file: File) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onerror = () => reject(reader.error);
  reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
  reader.readAsDataURL(file);
});

export function UnifiedComposer({ thread, project, runtime, running, reviewComments, pendingStarter, onRemoveComment, onClearComments, onSend, onCancel, onRuntimeUpdated, onProjectUpdated, onMentionBot }: {
  thread: ThreadSummaryItem;
  project?: AgentProject;
  runtime: ThreadRuntime | null;
  running: boolean;
  reviewComments: ReviewCommentItem[];
  pendingStarter?: { nonce: number; text: string } | null;
  onRemoveComment: (id: string) => void;
  onClearComments: () => void;
  onSend: (message: CodeMessage) => Promise<void>;
  onCancel: () => Promise<unknown>;
  onRuntimeUpdated: (runtime: ThreadRuntime) => void;
  onProjectUpdated: () => void;
  onMentionBot?: (payload: { bot: BotItem; prompt: string }) => Promise<{ session: BotSessionItem }>;
}) {
  const { text, setText, composition, controls, isDraftCurrent } = usePromptDraft(thread.key);
  const [stash, setStash] = useState<StashedPrompt[]>(() => readWorkspacePreference(STASH_KEY, []));
  const workspaceRevision = useAppStore((s) => s.workspaceRevision);
  // R18-F1 · "/" template menu: ↑↓ move, Enter/Tab insert, Esc closes until the draft changes.
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState<string | null>(null);
  const slashListId = useId();
  const slash = slashQuery(text);
  const slashOpen = slash !== null && slashDismissed !== text;
  const slashList = slashOpen ? filterTemplates(slash) : [];
  // M1.3-F7 · "@" Bot mention menu: triggers only when slash menu is closed.
  const [bots, setBots] = useState<BotItem[]>([]);
  const [caret, setCaret] = useState(0);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState<string | null>(null);
  const [pickedBot, setPickedBot] = useState<{ id: string; name: string } | null>(null);
  const mentionListId = useId();
  const mentionMatch = !slashOpen ? atMentionQuery(text, caret) : null;
  const mentionList = mentionMatch ? filterMentionBots(mentionMatch.query, bots) : [];
  const mentionOpen = Boolean(mentionMatch && mentionList.length > 0 && mentionDismissed !== text);
  const [panel, setPanel] = useState<"files" | "stash" | "add" | "role-cards" | "mode" | "prompt" | null>(null);
  const [filePath, setFilePath] = useState("");
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [fileState, setFileState] = useState<"loading" | "ready" | "error">("loading");
  const [fileReload, setFileReload] = useState(0);
  const [references, setReferences] = useState<string[]>(() =>
    readWorkspacePreference<string[]>(`crane_code_refs:${thread.key}`, []),
  );
  const [images, setImages] = useState<string[]>(() =>
    readWorkspacePreference<string[]>(`crane_code_imgs:${thread.key}`, []),
  );

  useEffect(() => {
    setReferences(readWorkspacePreference<string[]>(`crane_code_refs:${thread.key}`, []));
    setImages(readWorkspacePreference<string[]>(`crane_code_imgs:${thread.key}`, []));
  }, [thread.key]);

  useEffect(() => {
    writeWorkspacePreference(`crane_code_refs:${thread.key}`, references);
  }, [thread.key, references]);

  useEffect(() => {
    writeWorkspacePreference(`crane_code_imgs:${thread.key}`, images);
  }, [thread.key, images]);
  const [cardChoice, setCardChoice] = useState<string | null | undefined>(undefined);
  const [modeChoice, setModeChoice] = useState<ThreadRuntime["mode"] | null>(null);
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const input = useCodeDraftInput(thread.key, pendingStarter, setText);
  const upload = useRef<HTMLInputElement>(null);
  const attachTriggerRef = useRef<HTMLButtonElement>(null);
  const modeTriggerRef = useRef<HTMLButtonElement>(null);
  const attachPanelId = useId();
  const closeAttachPopover = useCallback(() => setPanel(null), []);
  const { cards: roleCards, setCards: setRoleCards } = useRoleCards(panel === "add" || panel === "role-cards");
  const prompt = controls({
    editor: input, disabled: submitting || uploading, open: () => setPanel("prompt"), close: closeAttachPopover,
  });
  const rolePath = `/api/roles/${encodeURIComponent(thread.roleId)}`;
  const hasContent = Boolean(text.trim() || reviewComments.length || references.length || images.length);
  const selectedCardId = cardChoice !== undefined ? cardChoice : runtime?.roleCardId;
  const effectiveMode = (modeChoice ?? runtime?.mode ?? "act") as ThreadRuntime["mode"];
  const selectedCard = roleCards.find((card) => card.id === selectedCardId);
  const showMode = effectiveMode !== "act" || modeChoice !== null;
  const attachOpen = Boolean(panel && panel !== "mode");
  const closePanel = () => {
    setPanel(null);
    (panel === "mode" ? modeTriggerRef : attachTriggerRef).current?.focus();
  };

  useEffect(() => {
    if (panel !== "files") return;
    const request = new AbortController();
    setFiles([]);
    setFileState("loading");
    const query = new URLSearchParams({ session: thread.sessionId, path: filePath || "." });
    void apiFetch<{ items: FileEntry[] }>(`${rolePath}/files?${query}`, { signal: request.signal }).then((result) => {
      if (request.signal.aborted) return;
      setFiles(result.items ?? []);
      setFileState("ready");
    }).catch(() => { if (!request.signal.aborted) setFileState("error"); });
    return () => request.abort();
  }, [rolePath, filePath, thread.sessionId, panel, fileReload]);

  useEffect(() => {
    const controller = new AbortController();
    void apiFetch<{ bots?: BotItem[] }>("/api/bots", { signal: controller.signal }).then((res) => {
      if (controller.signal.aborted) return;
      if (Array.isArray(res?.bots)) {
        setBots(res.bots.filter((bot) => bot && bot.kind !== "persona" && !bot.archivedAt));
      }
    }).catch(() => {});
    return () => controller.abort();
  }, [workspaceRevision]);

  function updateStash(items: StashedPrompt[]) {
    setStash(items);
    writeWorkspacePreference(STASH_KEY, items);
  }

  async function attach(selected: File[]) {
    setError("");
    setUploading(true);
    try {
      if (images.length + selected.length > 4) throw new Error("每轮最多附加 4 张图片");
      for (const file of selected) {
        if (file.size > 3_750_000) throw new Error("图片最多 3.75 MB");
        const result = await apiFetch<{ path: string }>(`${rolePath}/uploads?session=${encodeURIComponent(thread.sessionId)}`, {
          method: "POST", body: JSON.stringify({ name: file.name, data: await dataURL(file) }),
        });
        setImages((paths) => [...paths, result.path]);
      }
    } catch (problem) { setError(problem instanceof Error ? problem.message : "上传图片失败"); }
    finally { setUploading(false); }
  }

  async function submit() {
    if (!hasContent || uploading || submitting) return;
    setError("");
    setPanel(null);
    setSubmitting(true);
    const snapText = text;
    const snapRefs = references;
    const snapImages = images;

    const emptyMentionBot = !reviewComments.length && !snapRefs.length && !snapImages.length
      ? findEmptyLeadingBotMention(snapText, bots, pickedBot)
      : null;
    if (emptyMentionBot) {
      setError(`请输入要发送给 @${emptyMentionBot.name} 的内容`);
      setSubmitting(false);
      return;
    }

    const mention = resolveLeadingBotMention(snapText, bots, pickedBot);
    if (mention) {
      try {
        const res = onMentionBot
          ? await onMentionBot({ bot: mention.bot, prompt: mention.prompt })
          : await apiFetch<{ session: BotSessionItem }>(
              `/api/threads/${encodeURIComponent(thread.roleId)}/${encodeURIComponent(thread.sessionId)}/mention-bot`,
              {
                method: "POST",
                body: JSON.stringify({
                  botId: mention.bot.id,
                  prompt: mention.prompt,
                  threadTitle: thread.title,
                }),
              },
            );
        tactileAudio.play("send");
        setText("");
        setCaret(0);
        setMentionIndex(0);
        setMentionDismissed(null);
        setPickedBot(null);
        useAppStore.getState().refreshWorkspace();
        useAppStore.getState().pushToast({
          tone: "success",
          message: `已派发给 @${mention.bot.name}`,
          actionLabel: "查看",
          onAction: () => useAppStore.getState().openConversation({
            kind: "bot",
            botId: mention.bot.id,
            sessionId: res.session.id,
          }),
        });
      } catch (problem) {
        if (!readWorkspacePreference(`crane_code_draft:${thread.key}`, "")) setText(snapText);
        setError(problem instanceof Error ? problem.message : "派发给 Bot 失败");
      } finally {
        setSubmitting(false);
      }
      return;
    }

    const notes = reviewComments.length ? `[代码审阅批注]\n${reviewComments.map((comment) => `- ${comment.file}:${comment.line} ${comment.comment}`).join("\n")}` : "";
    const refs = snapRefs.length ? `[工作区文件]\n${snapRefs.map((path) => `- ${path}`).join("\n")}` : "";
    const message = [notes, refs, snapText.trim()].filter(Boolean).join("\n\n");
    const turn = onSend({
      text: message || (running ? "请查看附图。" : ""),
      ...(snapImages.length ? { images: snapImages } : {}),
      ...(modeChoice ? { mode: modeChoice } : {}),
      ...(cardChoice !== undefined ? { roleCardId: cardChoice } : {}),
    });
    tactileAudio.play("send");
    setText("");
    setPickedBot(null);
    setReferences([]);
    setImages([]);
    try {
      await turn;
      onClearComments();
      if (cardChoice !== undefined) setCardChoice(undefined);
      if (modeChoice) setModeChoice(null);
    } catch (problem) {
      if (!readWorkspacePreference(`crane_code_draft:${thread.key}`, "")) setText(snapText);
      setReferences((values) => [...new Set([...snapRefs, ...values])]);
      setImages((values) => [...new Set([...snapImages, ...values])]);
      reportCodeSendFailure(problem, setError);
    } finally { setSubmitting(false); }
  }

  function useTemplate(template: PromptTemplateItem) {
    setSlashIndex(0);
    setText(template.body);
    requestAnimationFrame(() => {
      input.current?.focus();
      const range = findNextSlotRange(template.body, 0);
      if (range) input.current?.setSelectionRange(...range);
    });
  }

  function pickBotMention(bot: BotItem) {
    if (!mentionMatch) return;
    const inserted = `@${bot.name} `;
    const nextText = `${text.slice(0, mentionMatch.start)}${inserted}${text.slice(mentionMatch.end)}`;
    const nextCaret = mentionMatch.start + inserted.length;
    setMentionIndex(0);
    setMentionDismissed(null);
    setPickedBot({ id: bot.id, name: bot.name });
    setCaret(nextCaret);
    setText(nextText);
    requestAnimationFrame(() => {
      input.current?.focus();
      try { input.current?.setSelectionRange(nextCaret, nextCaret); } catch {}
    });
  }

  const activeListboxId = slashOpen && slashList.length
    ? slashListId
    : mentionOpen
      ? mentionListId
      : undefined;
  const activeDescendantId = slashOpen && slashList.length
    ? `${slashListId}-${slashList[Math.min(slashIndex, slashList.length - 1)].id}`
    : mentionOpen
      ? `${mentionListId}-${mentionList[Math.min(mentionIndex, mentionList.length - 1)].id}`
      : undefined;

  const modes = <ComposerModePicker effectiveMode={effectiveMode} focusSelection={panel === "mode"}
    disabled={running || submitting} onChange={setModeChoice} />;

  return (
    <div className="crane-composer-dock mx-auto w-full max-w-[760px] shrink-0 px-3 pb-4 sm:px-5">
      <ComposerApprovalDeck scopeFilter={{ roleId: thread.roleId, sessionId: thread.sessionId }} />
      {slashOpen && <SlashTemplateMenu filter={slash} onSelect={useTemplate} activeIndex={slashIndex} id={slashListId} onHover={setSlashIndex} />}
      {mentionOpen && <BotMentionMenu bots={mentionList} onSelect={pickBotMention} activeIndex={mentionIndex} id={mentionListId} onHover={setMentionIndex} />}
      <div className="crane-composer-card px-3.5 pb-2.5 pt-2.5">
        {(reviewComments.length > 0 || references.length > 0 || images.length > 0 || showMode || selectedCardId) && <div className="mb-2 flex max-h-24 flex-wrap gap-1.5 overflow-y-auto">
          {showMode && (
            <button type="button" ref={modeTriggerRef} aria-haspopup="dialog" aria-expanded={panel === "mode"}
              aria-controls={panel === "mode" ? attachPanelId : undefined}
              title="执行模式" disabled={running || submitting} onClick={() => setPanel(panel === "mode" ? null : "mode")}
              className="inline-flex min-h-7 max-w-full items-center gap-1 rounded-[var(--radius-sm)] bg-[var(--accent-soft)] px-2.5 text-[11px] font-medium text-[var(--fg)]">
              <ShieldCheck aria-hidden /><span>{modeLabels[effectiveMode] ?? modeLabels.act}</span><ChevronDown aria-hidden />
            </button>
          )}
          {selectedCardId && (
            <button type="button" title="移除附加角色卡" aria-label={`移除角色卡：${selectedCard?.name ?? selectedCardId}`} disabled={submitting} onClick={() => setCardChoice(null)}
              className="inline-flex max-w-full items-center gap-1 rounded-[var(--radius-sm)] border border-[var(--line-2)] bg-[var(--surface-2)] px-2.5 py-1 text-[11px] font-medium text-[var(--fg)]">
              <BookUser /><span className="truncate">角色卡：{selectedCard?.name ?? selectedCardId}</span><X />
            </button>
          )}
          {reviewComments.map((comment) => <button type="button" key={comment.id} title={comment.comment} aria-label={`移除批注 ${comment.file}:${comment.line} ${comment.comment}`} onClick={() => onRemoveComment(comment.id)}
            className="inline-flex max-w-full items-center gap-1 rounded-[var(--radius-sm)] bg-[var(--surface-2)] px-2 py-1 text-[11px]"><FileText /><span className="truncate">{comment.file}:{comment.line}</span><X /></button>)}
          {references.map((path) => <button type="button" key={path} title={path} aria-label={`移除引用 ${path}`} onClick={() => setReferences((paths) => paths.filter((item) => item !== path))}
            className="inline-flex max-w-full items-center gap-1 rounded-[var(--radius-sm)] bg-[var(--surface-2)] px-2 py-1 text-[11px]"><FileText /><span className="truncate">{path}</span><X /></button>)}
          {images.map((path) => <button type="button" key={path} title={path} aria-label={`移除图片 ${path.split("/").at(-1)}`} onClick={() => setImages((paths) => paths.filter((item) => item !== path))}
            className="inline-flex max-w-full items-center gap-1 rounded-[var(--radius-sm)] bg-[var(--surface-2)] px-2 py-1 text-[11px]"><Image /><span className="truncate">{path.split("/").at(-1)}</span><X /></button>)}
        </div>}
        <textarea ref={input} {...composition} rows={2} aria-label="开发指令" value={text}
          onChange={(event) => {
            const nextVal = event.target.value;
            setText(nextVal);
            setCaret(event.target.selectionStart ?? nextVal.length);
            setSlashIndex(0);
            setMentionIndex(0);
            if (!nextVal.trimStart().startsWith("@")) setPickedBot(null);
          }}
          onClick={(event) => setCaret(event.currentTarget.selectionStart ?? text.length)}
          onKeyUp={(event) => setCaret(event.currentTarget.selectionStart ?? text.length)}
          onSelect={(event) => setCaret(event.currentTarget.selectionStart ?? text.length)}
          aria-controls={activeListboxId} aria-expanded={Boolean(activeListboxId)}
          aria-autocomplete="list" aria-activedescendant={activeDescendantId}
          placeholder={running ? "补充当前任务，或排到下一轮…" : "描述要做的改动…"}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (slashOpen && !event.nativeEvent.isComposing) {
              if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setSlashDismissed(text); return; }
              if (slashList.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
                event.preventDefault();
                setSlashIndex((index) => (Math.min(index, slashList.length - 1) + (event.key === "ArrowDown" ? 1 : -1) + slashList.length) % slashList.length);
                return;
              }
              if (slashList.length && (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey))) {
                event.preventDefault();
                useTemplate(slashList[Math.min(slashIndex, slashList.length - 1)]);
                return;
              }
            }
            if (mentionOpen && !event.nativeEvent.isComposing) {
              if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setMentionDismissed(text); return; }
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                setMentionIndex((index) => (Math.min(index, mentionList.length - 1) + (event.key === "ArrowDown" ? 1 : -1) + mentionList.length) % mentionList.length);
                return;
              }
              if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
                event.preventDefault();
                pickBotMention(mentionList[Math.min(mentionIndex, mentionList.length - 1)]);
                return;
              }
            }
            if (event.key === "Tab" && input.current) {
              const range = findNextSlotRange(text, input.current.selectionEnd ?? 0);
              if (range) { event.preventDefault(); input.current.setSelectionRange(...range); }
            }
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void submit();
            }
          }} className="max-h-35 w-full resize-none bg-transparent px-1 py-1 text-[1rem] leading-relaxed outline-none placeholder:text-[var(--fg-3)]" />
        <InlineBanner tone="error" message={error} onDismiss={() => setError("")} dense className="mb-1.5" />
        <div className="flex min-w-0 items-center gap-1.5">
          <div className="relative">
            <IconButton ref={attachTriggerRef} className="relative" tooltip="附件、执行模式与角色卡" aria-label="附件和文件" aria-haspopup="dialog" data-testid="composer-add" aria-expanded={attachOpen} aria-controls={attachOpen ? attachPanelId : undefined}
              onClick={() => setPanel(attachOpen ? null : "add")}>
              <Plus />
            </IconButton>
            <input ref={upload} type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple className="hidden"
              onChange={(event) => { const selection = Array.from(event.target.files ?? []); event.target.value = ""; if (selection.length) void attach(selection); }} />
            <Popover key={panel} id={attachPanelId} open={Boolean(panel)} onClose={closeAttachPopover}
              triggerRef={panel === "mode" ? modeTriggerRef : attachTriggerRef} initialFocus="first"
              placement={{ align: "start", gap: 8 }}
              className="crane-composer-popover max-h-[min(440px,68vh)] w-[min(320px,calc(100vw-32px))] overflow-y-auto" role="dialog"
              aria-label={panel === "mode" ? "执行模式" : panel === "prompt" ? "整理提示词（本机）" : "附件选项"}>
              {panel === "prompt" && prompt.page()}
              {panel !== "role-cards" && panel !== "prompt" && (
                <div className="mb-1 flex items-center gap-1">
                  {(panel === "files" || panel === "stash") && <IconButton aria-label="返回附件选项" onClick={() => setPanel("add")}><ChevronLeft /></IconButton>}
                  <span className="flex-1 text-xs font-semibold">{panel === "files" ? "工作区文件" : panel === "stash" ? "暂存草稿" : panel === "mode" ? "执行模式" : "添加"}</span>
                  <IconButton aria-label={panel === "mode" ? "关闭执行模式" : "关闭附件选项"} onClick={closePanel}><X /></IconButton>
                </div>
              )}
              {panel === "mode" && modes}
              {panel === "add" && <>
                <div role="group" aria-label="附件和文件">
                  <button type="button" data-autofocus="" className="flex w-full items-center gap-2 rounded-[var(--radius-sm)] p-2.5 text-xs hover:bg-[var(--surface-2)]"
                    onClick={() => { closePanel(); upload.current?.click(); }}><ImagePlus aria-hidden />附加图片</button>
                  <button type="button" className="flex w-full items-center gap-2 rounded-[var(--radius-sm)] p-2.5 text-xs hover:bg-[var(--surface-2)]"
                    onClick={() => { setFilePath(""); setPanel("files"); }}><Paperclip aria-hidden />引用工作区文件</button>
                </div>
                {(text.trim() || stash.length > 0) && <div role="group" aria-label="草稿">
                  {text.trim() && prompt.items}
                  {text.trim() && <button type="button" className="flex w-full items-center gap-2 rounded-[var(--radius-sm)] p-2.5 text-xs hover:bg-[var(--surface-2)]"
                    onClick={() => { updateStash([{ id: newId(), text }, ...stash].slice(0, 50)); setText(""); setPanel(null); input.current?.focus(); }}><Inbox aria-hidden />暂存当前草稿</button>}
                  {stash.length > 0 && <button type="button" className="flex w-full items-center gap-2 rounded-[var(--radius-sm)] p-2.5 text-xs hover:bg-[var(--surface-2)]"
                    onClick={() => setPanel("stash")}><Inbox aria-hidden />暂存草稿 ({stash.length})</button>}
                </div>}
                <div className="mt-1 space-y-1 border-t border-[var(--line)] pt-2">
                  <div className="px-2.5 text-xs font-medium text-[var(--fg-2)]">执行模式</div>
                  {modes}
                  <button type="button" aria-label="角色卡" disabled={submitting} className="flex w-full items-center gap-2 rounded-[var(--radius-sm)] p-2.5 text-xs hover:bg-[var(--surface-2)]"
                    onClick={() => setPanel("role-cards")}>
                    <BookUser aria-hidden />
                    <span className="flex-1 text-left">角色卡</span>
                    {selectedCardId && <span className="max-w-28 truncate text-[11px] text-[var(--fg-2)]">{selectedCard?.name ?? selectedCardId}</span>}
                    <ChevronRight aria-hidden className="text-[var(--fg-3)]" />
                  </button>
                </div>
              </>}
              {panel === "role-cards" && (
                <RoleCardMenuBody
                  cards={roleCards}
                  setCards={setRoleCards}
                  value={selectedCardId}
                  onChange={setCardChoice}
                  onBack={() => setPanel("add")}
                  onDone={() => { setPanel(null); input.current?.focus(); }}
                  onClose={closePanel}
                />
              )}
              {panel === "files" && <>
                {filePath && <button type="button" title={filePath} aria-label={`返回上级目录，当前：${filePath}`} className="inline-flex max-w-full items-center gap-1 p-1.5 text-xs text-[var(--fg-2)] hover:text-[var(--fg)]" onClick={() => setFilePath(filePath.split("/").slice(0, -1).join("/"))}><ArrowUp aria-hidden /><span className="truncate">{filePath}</span></button>}
                {fileState === "loading" && <p className="p-2 text-xs text-[var(--fg-2)]" role="status">正在读取文件…</p>}
                {fileState === "ready" && !files.length && <p className="p-2 text-xs text-[var(--fg-2)]">此目录为空</p>}
                {fileState === "error" && <div className="flex items-center gap-2 p-2 text-xs" role="status">
                  <span>无法读取此目录</span>
                  <Button size="sm" onClick={() => setFileReload((retry) => retry + 1)}>重试</Button>
                </div>}
                {files.map((file) => <button type="button" key={file.name} title={file.name} className="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-2 text-left text-xs hover:bg-[var(--surface-2)]"
                  onClick={() => {
                    const path = [filePath, file.name].filter(Boolean).join("/");
                    if (file.dir) setFilePath(path);
                    else { setReferences((paths) => [...new Set([...paths, path])]); setPanel(null); input.current?.focus(); }
                  }}>{file.dir ? <Folder /> : <FileText />}<span className="truncate">{file.name}</span></button>)}
              </>}
              {panel === "stash" && stash.map((item) => <div key={item.id} className="flex items-center gap-1 rounded-[var(--radius-sm)] text-xs hover:bg-[var(--surface-2)]">
                <button type="button" className="min-w-0 flex-1 truncate px-2.5 py-2 text-left" onClick={() => {
                  setText(text ? `${text}\n${item.text}` : item.text);
                  updateStash(stash.filter((entry) => entry.id !== item.id));
                  setPanel(null);
                  input.current?.focus();
                }}>{item.text}</button>
                <IconButton aria-label="删除暂存草稿" onClick={() => {
                  updateStash(stash.filter((entry) => entry.id !== item.id));
                  if (stash.length === 1) setPanel("add");
                }}><Trash2 /></IconButton>
              </div>)}
            </Popover>
          </div>
          <span className="flex-1" />
          <ExecutionPicker thread={thread} project={project} runtime={runtime} comments={reviewComments} running={running}
            onRuntimeUpdated={onRuntimeUpdated} onProjectUpdated={onProjectUpdated} />
          <VoiceCaretButton
            disabled={submitting}
            isDraftCurrent={isDraftCurrent}
            onCommitTranscript={(segment) => {
              setText((prev) => appendVoiceSegment(prev, segment));
              input.current?.focus();
            }}
          />
          {running && <IconButton tooltip="停止当前轮" aria-label="停止当前轮"
            onClick={() => void onCancel().catch((problem: Error) => setError(problem.message))}><Square /></IconButton>}
          {(!running || hasContent) && <button type="button" className="crane-send-btn crane-send-btn-code"
            disabled={!hasContent || uploading || submitting} title={running ? "补充或排队" : "发送"} aria-label={running ? "补充或排队" : "发送"} onClick={() => void submit()}>
            <span key={running ? "queue" : "send"} className="crane-icon-swap">
              {running ? <ListPlus /> : <ArrowUp />}
            </span>
          </button>}
        </div>
      </div>
    </div>
  );
}
