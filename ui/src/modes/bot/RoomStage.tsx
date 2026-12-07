import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { sameAvatarHue } from "../../lib/avatar-hue.ts";
import { ArrowDown, ArrowUp, AtSign, Award, Check, Copy, Download, Pause, Play, Square, Stamp, X } from "../../components/Icons.tsx";
import { apiFetch, connectTicketSSE } from "../../lib/api.ts";
import { tactileAudio } from "../../lib/audio.ts";
import { newId } from "../../lib/ids.ts";
import { appendVoiceSegment } from "../../lib/use-voice-caret.ts";
import { useWorkspaceDraft, writeWorkspacePreference } from "../../lib/workspace-preferences.ts";
import { useAppStore } from "../../store/app-store.ts";
import { PersonaAvatar } from "../../components/BrandIcons.tsx";
import { ComposerApprovalDeck } from "../../components/ComposerApprovalDeck.tsx";
import { FieldError, InlineBanner } from "../../components/InlineFeedback.tsx";
import { VoiceCaretButton } from "../../components/VoiceCaretButton.tsx";
import { EmptyState } from "../../components/ui/EmptyState.tsx";
import { streamStore } from "../../stream/stream-store.ts";
import { StreamingMessage, useDeterministicScroll } from "../../stream/StreamingMessage.tsx";
import type { BotItem, CanvasQuoteItem, RoomEntryItem, RoomItem, RoomMemberIssueItem } from "../../lib/types/bot.ts";
import { roomMode } from "./room-mode.ts";
import { MemberErrorBanner, RoomMembersBar, useRoleNames } from "./room-members.tsx";

const ROOM_PAGE_LIMIT = 60;
const roomPosts = new Map<string, { draftEdited: boolean }>();
const roomPostEvents = new EventTarget();

export function RoomStage({
  room,
  bots,
  pendingQuotes,
  onRemoveQuote,
  onConsumeQuotes,
  locateEventId,
  onLocated,
  onRefreshRoom,
  onFixMember,
}: {
  room: RoomItem;
  bots: BotItem[];
  pendingQuotes: CanvasQuoteItem[];
  onRemoveQuote: (id: string) => void;
  onConsumeQuotes?: (ids: string[]) => void;
  onClearQuotes: () => void;
  locateEventId?: string | number | null;
  onLocated?: () => void;
  onRefreshRoom: () => void;
  /** Open what fixes a member Bot that could not answer (its run configuration, or its archived state). */
  onFixMember?: (issue: RoomMemberIssueItem) => void;
}) {
  const [entries, setEntries] = useState<RoomEntryItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const roleNames = useRoleNames();
  const [hasMore, setHasMore] = useState(false);
  const [oldestId, setOldestId] = useState<number | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [running, setRunning] = useState(Boolean(room.running));
  const [stopping, setStopping] = useState(Boolean(room.stopping));
  const [discussion, setDiscussion] = useState<any>(room.discussion ?? null);
  const [seal, setSeal] = useState(room.seal ?? null);
  const [liveSpeakers, setLiveSpeakers] = useState<Record<string, string>>({});
  const retiredTurns = useRef(new Set<string>());
  const [memberSessions, setMemberSessions] = useState<Record<string, string>>({});
  const draftKey = `crane_room_draft:${room.id}`;
  const [text, setText] = useWorkspaceDraft(draftKey);
  const [sending, setSending] = useState(() => roomPosts.has(room.id));
  const [pickedMentions, setPickedMentions] = useState<Array<{ id: string; name: string }>>([]);
  const debateErrorId = useId();
  const debateTurnsErrorId = useId();
  const debateInputRef = useRef<HTMLInputElement>(null);
  const debateTurnsInputRef = useRef<HTMLInputElement>(null);
  const [debateOpen, setDebateOpen] = useState(false);
  const [debateTopic, setDebateTopic] = useState("");
  const [debateTopicError, setDebateTopicError] = useState("");
  const [debateMaxTurnsText, setDebateMaxTurnsText] = useState("6");
  const [debateTurnsError, setDebateTurnsError] = useState("");
  const [debateBusy, setDebateBusy] = useState(false);
  const [sealCopied, setSealCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const sseEpochRef = useRef(0);
  const entryIdsRef = useRef(new Set<string | number>());
  const lastIdRef = useRef(0);
  const anchorAdjustRef = useRef<{ prevScrollHeight: number; prevScrollTop: number } | null>(null);

  function editDraft(next: React.SetStateAction<string>) {
    const sending = roomPosts.get(room.id);
    if (sending) sending.draftEdited = true;
    setText(next);
  }

  const { showToBottom, scrollToBottom } = useDeterministicScroll(
    scrollRef,
    `${room.id}:${entries.length}`,
    { scrollKey: `room:${room.id}`, targetEventId: locateEventId, onLocated },
  );

  useLayoutEffect(() => {
    const pending = anchorAdjustRef.current;
    const el = scrollRef.current;
    if (!pending || !el) return;
    anchorAdjustRef.current = null;
    const delta = el.scrollHeight - pending.prevScrollHeight;
    if (delta > 0) el.scrollTop = pending.prevScrollTop + delta;
  }, [entries]);

  const memberName = (id: string) => {
    if (id === "user") return "你";
    if (id === "system") return "系统";
    return bots.find((b) => b.id === id || b.roleId === id)?.name || roleNames[id] || id;
  };

  const fetchRoomState = useCallback(async () => {
    const startEpoch = sseEpochRef.current;
    try {
      const [meta, evRes] = await Promise.all([
        apiFetch<RoomItem & { running: boolean }>(`/api/rooms/${encodeURIComponent(room.id)}`),
        apiFetch<{ running: boolean; entries: RoomEntryItem[]; hasMore?: boolean; oldestId?: number | null; latestId?: number | null }>(
          `/api/rooms/${encodeURIComponent(room.id)}/events?stream=0&limit=${ROOM_PAGE_LIMIT}`,
        ),
      ]);
      if (Array.isArray(evRes?.entries)) {
        let maxNumeric = lastIdRef.current;
        for (const e of evRes.entries) {
          entryIdsRef.current.add(e.id);
          if (typeof e.id === "number" && e.id > maxNumeric) maxNumeric = e.id;
        }
        if (typeof evRes.latestId === "number" && evRes.latestId > maxNumeric) maxNumeric = evRes.latestId;
        lastIdRef.current = maxNumeric;
        setEntries((prev) => {
          const byId = new Map<string | number, RoomEntryItem>();
          for (const e of evRes.entries) byId.set(e.id, e);
          for (const e of prev) {
            if (!byId.has(e.id)) byId.set(e.id, e);
          }
          return [...byId.values()].sort((a, b) => Number(a.id) - Number(b.id));
        });
        setHasMore(Boolean(evRes.hasMore));
        setOldestId((cur) => {
          const nextOld = evRes.oldestId ?? (evRes.entries[0]?.id !== undefined ? Number(evRes.entries[0].id) : null);
          if (cur !== null && nextOld !== null) return Math.min(cur, nextOld);
          return nextOld;
        });
      }
      if (sseEpochRef.current === startEpoch) {
        const nextRunning = Boolean(meta?.running ?? evRes?.running);
        setRunning(nextRunning);
        setStopping(nextRunning && Boolean((meta as any)?.stopping ?? (evRes as any)?.stopping));
        setDiscussion(meta?.discussion ?? null);
        setSeal(meta?.seal ?? null);
      }
      setMemberSessions((prev) => ({ ...prev, ...meta?.sessions }));
    } catch {}
  }, [room.id]);

  useEffect(() => {
    function onPost(event: Event) {
      const { clearedDraft, error } = (event as CustomEvent<{ clearedDraft?: boolean; error?: string }>).detail;
      setSending(roomPosts.has(room.id));
      setError(error ?? null);
      if (clearedDraft) {
        setText("");
        setPickedMentions([]);
      }
      if (clearedDraft !== undefined) void fetchRoomState();
    }
    roomPostEvents.addEventListener(room.id, onPost);
    return () => roomPostEvents.removeEventListener(room.id, onPost);
  }, [room.id, setText, fetchRoomState]);

  useEffect(() => {
    for (const turnId of retiredTurns.current) streamStore.clear(turnId);
    retiredTurns.current.clear();
  }, [liveSpeakers]);

  const loadOlderEntries = useCallback(async () => {
    if (loadingOlder || !hasMore || oldestId === null || oldestId <= 0) return;
    setLoadingOlder(true);
    try {
      const el = scrollRef.current;
      const snap = el ? { prevScrollHeight: el.scrollHeight, prevScrollTop: el.scrollTop } : null;
      const page = await apiFetch<{ entries: RoomEntryItem[]; hasMore?: boolean; oldestId?: number | null }>(
        `/api/rooms/${encodeURIComponent(room.id)}/events?stream=0&limit=${ROOM_PAGE_LIMIT}&before=${oldestId}`,
      );
      const older = Array.isArray(page?.entries) ? page.entries.filter((e) => !entryIdsRef.current.has(e.id)) : [];
      if (older.length) {
        for (const e of older) entryIdsRef.current.add(e.id);
        if (snap) anchorAdjustRef.current = snap;
        setEntries((prev) => [...older, ...prev]);
      }
      setHasMore(Boolean(page?.hasMore));
      if (typeof page?.oldestId === "number") setOldestId(page.oldestId);
      else if (older.length) setOldestId(Number(older[0].id));
    } catch {
    } finally {
      setLoadingOlder(false);
    }
  }, [hasMore, loadingOlder, oldestId, room.id]);

  useEffect(() => {
    let cancelled = false;
    let disconnectSse: (() => void) | null = null;
    const speakers = new Map<string, { turnId: string; afterEntry: number }>();
    const publishSpeakers = () => setLiveSpeakers(Object.fromEntries(
      Array.from(speakers, ([role, speaker]) => [role, speaker.turnId]),
    ));
    const startSpeaker = (role: string) => {
      const previous = speakers.get(role);
      if (previous) retiredTurns.current.add(previous.turnId);
      const turnId = `room-live:${room.id}:${newId()}`;
      streamStore.seed(turnId, "", "", false);
      speakers.set(role, { turnId, afterEntry: lastIdRef.current });
      publishSpeakers();
      return turnId;
    };
    const stopSpeakers = () => {
      for (const speaker of speakers.values()) retiredTurns.current.add(speaker.turnId);
      speakers.clear();
      setLiveSpeakers({});
    };
    entryIdsRef.current.clear();
    lastIdRef.current = 0;
    setEntries([]);
    setLoaded(false);
    setHasMore(false);
    setOldestId(null);
    setMemberSessions({});
    setLiveSpeakers({});

    void (async () => {
      await fetchRoomState();
      if (cancelled) return;
      setLoaded(true);
      disconnectSse = connectTicketSSE(
        () => `/api/rooms/${encodeURIComponent(room.id)}/events?since=${lastIdRef.current}`,
        (ev) => {
          if (cancelled) return;
          sseEpochRef.current += 1;
          if (ev.type === "entry") {
            const entry = ev as unknown as RoomEntryItem;
            if (typeof entry.id === "number" && entry.id > lastIdRef.current) {
              lastIdRef.current = entry.id;
            }
            if (!entryIdsRef.current.has(entry.id)) {
              entryIdsRef.current.add(entry.id);
              setEntries((prev) => [...prev, entry]);
            }
            const speaker = speakers.get(entry.from);
            if (speaker && entry.id > speaker.afterEntry) {
              speakers.delete(entry.from);
              retiredTurns.current.add(speaker.turnId);
              publishSpeakers();
            }
          } else if (ev.type === "speaking" && typeof ev.role === "string") {
            startSpeaker(ev.role);
          } else if (ev.type === "member" && typeof ev.role === "string" && ev.event) {
            if (typeof ev.sessionId === "string") {
              setMemberSessions((prev) => prev[ev.role] === ev.sessionId ? prev : { ...prev, [ev.role]: ev.sessionId });
            }
            if ((ev.event.type === "delta" || ev.event.type === "thought") && typeof ev.event.text === "string") {
              const turnId = speakers.get(ev.role)?.turnId ?? startSpeaker(ev.role);
              streamStore.pushDelta(turnId, ev.event.type === "delta" ? "text" : "reasoning", ev.event.text);
            }
          } else if (ev.type === "round") {
            const nextRunning = Boolean(ev.running);
            setRunning(nextRunning);
            setStopping(nextRunning && Boolean(ev.stopping));
            if (!nextRunning) stopSpeakers();
          } else if (ev.type === "discussion" && ev.discussion) {
            setDiscussion(ev.discussion);
          } else if (ev.type === "seal" && ev.seal) {
            setSeal(ev.seal);
            tactileAudio.play("done");
          }
        },
      );
    })();
    return () => {
      cancelled = true;
      disconnectSse?.();
      // Wait until children have unsubscribed before clearing their snapshots.
      const turns = [...Array.from(speakers.values(), (speaker) => speaker.turnId), ...retiredTurns.current];
      retiredTurns.current.clear();
      queueMicrotask(() => turns.forEach((turnId) => streamStore.clear(turnId)));
    };
  }, [room.id, fetchRoomState]);

  const sendMessage = async () => {
    if (roomPosts.has(room.id) || (!text.trim() && !pendingQuotes.length)) return;
    const post = { draftEdited: false };
    roomPosts.set(room.id, post);
    roomPostEvents.dispatchEvent(new CustomEvent(room.id, { detail: {} }));
    const snapshotText = text;
    const snapshotQuotes = [...pendingQuotes];
    const sentIds = snapshotQuotes.map((q) => q.id);
    const activeMentionIds = [...new Set(
      pickedMentions
        .filter((m) => snapshotText.includes(`@${m.name}`))
        .map((m) => m.id),
    )];
    const quotePrefix = snapshotQuotes.length
      ? `${snapshotQuotes.map((q) => `> [引用 ${q.sourceLabel}]\n> ${q.text}`).join("\n\n")}\n\n`
      : "";
    const payload = `${quotePrefix}${snapshotText.trim()}`.trim();
    tactileAudio.play("send");
    try {
      await apiFetch(`/api/rooms/${encodeURIComponent(room.id)}/messages`, {
        method: "POST",
        body: JSON.stringify({ text: payload, ...(activeMentionIds.length ? { mentionIds: activeMentionIds } : {}) }),
      });
    } catch (problem) {
      roomPosts.delete(room.id);
      roomPostEvents.dispatchEvent(new CustomEvent(room.id, { detail: {
        error: problem instanceof Error ? problem.message : "发送房间消息失败",
      } }));
      return;
    }
    roomPosts.delete(room.id);
    if (!post.draftEdited) writeWorkspacePreference(draftKey, "");
    roomPostEvents.dispatchEvent(new CustomEvent(room.id, { detail: { clearedDraft: !post.draftEdited } }));
    if (onConsumeQuotes) onConsumeQuotes(sentIds);
    else sentIds.forEach(onRemoveQuote);
    onRefreshRoom();
  };

  const stopRelay = async () => {
    if (!running || stopping) return;
    setStopping(true);
    setError(null);
    try {
      await apiFetch(`/api/rooms/${encodeURIComponent(room.id)}/cancel`, { method: "POST" });
      await fetchRoomState();
    } catch (err: any) {
      setStopping(false);
      setError(err?.message || "停止房间接力失败");
    }
  };

  const startDiscussion = async (e: React.FormEvent) => {
    e.preventDefault();
    let firstInvalid: HTMLInputElement | null = null;
    if (!debateTopic.trim()) {
      setDebateTopicError("请输入辩论议题后再开始");
      firstInvalid = debateInputRef.current;
    } else {
      setDebateTopicError("");
    }
    const parsedTurns = Number(debateMaxTurnsText.trim());
    if (!Number.isInteger(parsedTurns) || parsedTurns < 2 || parsedTurns > 40) {
      setDebateTurnsError("预算轮次需为 2–40 的整数");
      if (!firstInvalid) firstInvalid = debateTurnsInputRef.current;
    } else {
      setDebateTurnsError("");
    }
    if (firstInvalid) {
      firstInvalid.focus();
      return;
    }
    setError(null);
    try {
      await apiFetch(`/api/rooms/${encodeURIComponent(room.id)}/discussion`, {
        method: "POST",
        body: JSON.stringify({
          topic: debateTopic.trim(),
          members: room.members,
          maxTurns: parsedTurns,
          stop: "concluded",
        }),
      });
      setDebateTopic("");
      setDebateOpen(false);
      setRunning(true);
      await fetchRoomState();
    } catch (err: any) {
      setError(err?.message || "启动辩论失败");
    }
  };

  const controlDebate = async (action: "pause" | "resume" | "stop") => {
    if (debateBusy) return;
    setDebateBusy(true);
    setError(null);
    try {
      await apiFetch(`/api/rooms/${encodeURIComponent(room.id)}/discussion/${action}`, { method: "POST" });
      await fetchRoomState();
    } catch (err: any) {
      setError(err?.message || "辩论控制操作失败");
    } finally {
      setDebateBusy(false);
    }
  };

  const hasBotReply = entries.some((e) => e.from !== "user" && e.from !== "system");
  const showMentionMenu = text.endsWith("@") || /(?:^|\s)@[^\s]*$/.test(text);
  const sessions = { ...room.sessions, ...memberSessions };
  const activeDebate = discussion && discussion.state !== "done";
  const roomBusy = Boolean(activeDebate || stopping || running);
  const roomStatus = activeDebate
    ? `${discussion.state === "paused" ? "已暂停" : "辩论中"} · ${discussion.turn}/${discussion.maxTurns} 轮`
    : stopping ? "正在停止接力" : running ? "接力中" : roomMode(room) === "auto" ? "自动接力" : "手动 @";

  return (
    <main className="crane-main flex min-w-0 flex-1 flex-col overflow-hidden">
      <header role="toolbar" aria-label="会话顶栏" className="crane-bc-top">
        <div className="crane-bc-identity">
          <h1 className="crane-bc-title truncate" title={room.title} aria-describedby={`${debateErrorId}-members`}>{room.title}</h1>
          <span className="sr-only" id={`${debateErrorId}-members`}>{room.members.length} 位成员</span>
        </div><RoomMembersBar room={room} bots={bots} roleNames={roleNames} busy={roomBusy} onChanged={onRefreshRoom} />
        <span className={roomBusy ? "shrink-0 text-xs tabular-nums text-[var(--fg-2)]" : "sr-only"} role="status">{roomStatus}</span>
      </header>
        <div className="crane-room-toolbar-controls" role="group" aria-label="会话操作">
          {activeDebate && (
            <>
              {discussion.state === "running" ? (
                <button
                  type="button"
                  disabled={debateBusy}
                  onClick={() => void controlDebate("pause")}
                  className="crane-ghost crane-btn-sm"
                >
                  <Pause /> 暂停
                </button>
              ) : (
                <button
                  type="button"
                  disabled={debateBusy}
                  onClick={() => void controlDebate("resume")}
                  className="crane-ghost crane-btn-sm"
                >
                  <Play /> 继续
                </button>
              )}
              <button
                type="button"
                disabled={debateBusy}
                onClick={() => void controlDebate("stop")}
                className="crane-ghost crane-btn-sm text-[var(--err)]"
              >
                <Square /> 结束
              </button>
            </>
          )}
          {running && (!discussion || discussion.state === "done") && (
            <button
              type="button"
              disabled={stopping}
              onClick={() => void stopRelay()}
              className="crane-ghost crane-btn-sm text-[var(--err)]"
            >
              <Square /> {stopping ? "正在停止…" : "停止接力"}
            </button>
          )}
          {!activeDebate && !running && <button
            type="button"
            aria-expanded={debateOpen}
            aria-controls={`${debateErrorId}-debate`}
            onClick={() => setDebateOpen((v) => !v)}
            className="crane-ghost crane-btn-sm"
          >
            结构化辩论
          </button>}
          {hasBotReply && (
          <button
            type="button"
            onClick={async () => {
              const lastBotMsg = [...entries].reverse().find((e) => e.from !== "user" && e.from !== "system");
              if (!lastBotMsg) return;
              setError(null);
              try {
                await apiFetch(`/api/rooms/${encodeURIComponent(room.id)}/seal`, {
                  method: "POST",
                  body: JSON.stringify({
                    from: lastBotMsg.from,
                    title: `${room.title} 共识交付物`,
                    content: lastBotMsg.text,
                  }),
                });
                await fetchRoomState();
                onRefreshRoom();
              } catch (err: any) {
                setError(err?.message || "定稿交付失败");
              }
            }}
            className="crane-ghost crane-btn-sm"
          >
            <Stamp /> 定稿交付
          </button>
          )}
        </div>

      {debateOpen && (
        <form noValidate onSubmit={startDiscussion} id={`${debateErrorId}-debate`} aria-label="结构化辩论" className="crane-room-debate">
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={debateInputRef}
              type="text"
              value={debateTopic}
              aria-label="辩论议题"
              aria-invalid={debateTopicError ? "true" : "false"}
              aria-describedby={debateTopicError ? debateErrorId : undefined}
              onChange={(e) => { setDebateTopic(e.target.value); if (debateTopicError) setDebateTopicError(""); }}
              placeholder="输入辩论议题…"
              className="crane-field min-w-[min(220px,100%)] flex-1"
            />
            <label className="inline-flex items-center gap-1.5 text-[var(--fg-2)]">
              <span>预算轮次</span>
              <input
                ref={debateTurnsInputRef}
                type="text"
                inputMode="numeric"
                aria-label="预算轮次"
                aria-invalid={debateTurnsError ? "true" : "false"}
                aria-describedby={debateTurnsError ? debateTurnsErrorId : undefined}
                value={debateMaxTurnsText}
                onChange={(e) => {
                  setDebateMaxTurnsText(e.target.value.replace(/[^\d]/g, "").slice(0, 3));
                  if (debateTurnsError) setDebateTurnsError("");
                }}
                className="crane-field w-16 tabular-nums"
              />
            </label>
            <button type="submit" className="crane-primary">
              开始交接辩论
            </button>
          </div>
          <FieldError id={debateErrorId} message={debateTopicError} />
          <FieldError id={debateTurnsErrorId} message={debateTurnsError} />
        </form>
      )}

      <InlineBanner tone="error" message={error} onDismiss={() => setError(null)} dense className="mx-4 mt-2" />

      {seal && (
        <section
          data-testid="room-final-seal"
          className="crane-room-seal"
          aria-labelledby={`${debateErrorId}-seal`}
        >
          <div className="crane-room-seal-heading">
            <h2 id={`${debateErrorId}-seal`}><Award aria-hidden />{seal.title}</h2>
            <span className="text-xs text-[var(--fg-2)]"><span className="sr-only">定稿成员 </span>{memberName(seal.from)}</span>
          </div>
          <p className="crane-room-seal-content">{seal.content}</p>
          <div className="flex items-center gap-1">
            <button
              type="button"
              className="crane-icon-button text-xs"
              onClick={() => void navigator.clipboard.writeText(`# ${seal.title}\n\n${seal.content}`)
                .then(() => {
                  tactileAudio.play("done");
                  setSealCopied(true);
                  setTimeout(() => setSealCopied(false), 1800);
                })
                .catch(() => setError("复制失败，请使用 Markdown 导出。"))}
            >
              <span key={sealCopied ? "ok" : "cp"} className="crane-icon-swap">
                {sealCopied ? <Check className="text-[var(--ok)]" /> : <Copy />}
              </span>
              {sealCopied ? "已复制" : "复制"}
            </button>
            <button type="button" className="crane-icon-button text-xs" onClick={() => {
              const url = URL.createObjectURL(new Blob([`# ${seal.title}\n\n${seal.content}\n`], { type: "text/markdown;charset=utf-8" }));
              const anchor = document.createElement("a");
              anchor.href = url;
              anchor.download = `${seal.title.replace(/[<>:"/\\|?*]/g, "_").slice(0, 80) || "FINAL"}.md`;
              anchor.click();
              setTimeout(() => URL.revokeObjectURL(url), 1000);
            }}><Download />Markdown</button>
          </div>
        </section>
      )}

      {/* Room Transcript (calm Image 1 editorial flow) */}
      <div
        ref={scrollRef}
        tabIndex={-1}
        onScroll={(e) => {
          if (hasMore && !loadingOlder && e.currentTarget.scrollTop <= 36) {
            void loadOlderEntries();
          }
        }}
        className="crane-stream-log flex-1 px-5 py-6 outline-none"
      >
        <div className="mx-auto max-w-[760px] space-y-5">
          {hasMore && (
            <div className="flex justify-center">
              <button
                type="button"
                disabled={loadingOlder}
                onClick={() => void loadOlderEntries()}
                className="crane-secondary crane-btn-sm text-xs"
              >
                {loadingOlder ? "加载更早消息中…" : "加载更早消息"}
              </button>
            </div>
          )}
          {loaded && entries.length === 0 && Object.keys(liveSpeakers).length === 0 && (
            <EmptyState className="crane-room-empty" titleId={`${debateErrorId}-empty`} title="讨论室已就绪"
              media={room.members.length > 0 && <div className="crane-room-empty-stack">
                  {room.members.slice(0, 4).map((m, i, shown) => {
                    const b = bots.find((x) => x.id === m || x.roleId === m);
                    // Same-hue neighbours get an offset + ring so two red faces never merge into one blob.
                    const prev = i > 0 ? bots.find((x) => x.id === shown[i - 1] || x.roleId === shown[i - 1]) : undefined;
                    const sameHue = i > 0 && sameAvatarHue(
                      { seed: prev?.id || shown[i - 1], color: prev?.avatarColor, shape: prev?.avatarShape, avatar: prev?.avatar },
                      { seed: b?.id || m, color: b?.avatarColor, shape: b?.avatarShape, avatar: b?.avatar });
                    return (
                      <span key={m} className="crane-room-empty-face" data-same-hue={sameHue ? "true" : undefined}>
                        <PersonaAvatar id={b?.id || m} name={memberName(m)} avatar={b?.avatar} avatarShape={b?.avatarShape}
                          avatarColor={b?.avatarColor} avatarExpression={b?.avatarExpression}
                          avatarAccessory={b?.avatarAccessory} avatarAccessories={b?.avatarAccessories}
                          kind={b?.kind} presetId={b?.presetId} size={40} />
                      </span>
                    );
                  })}
              </div>}
              actions={room.members.length > 0 && <>
                  <button type="button" className="crane-primary"
                    onClick={() => { editDraft((cur) => (cur.trim() ? `@所有人 ${cur}` : "@所有人 ")); inputRef.current?.focus(); }}>
                    <AtSign /> 请全员发言
                  </button>
                  {room.members.slice(0, 3).map((m) => (
                    <button key={m} type="button" className="crane-secondary"
                      onClick={() => {
                        const nm = memberName(m);
                        editDraft((cur) => (cur.trim() ? `@${nm} ${cur}` : `@${nm} `));
                        setPickedMentions((prev) => (prev.some((x) => x.id === m) ? prev : [...prev, { id: m, name: nm }]));
                        inputRef.current?.focus();
                      }}>
                      @{memberName(m)}
                    </button>
                  ))}
              </>}
            />
          )}
          {entries.map((ent, idx) => {
            const perfCls = idx < entries.length - 8 ? "crane-msg-row-offscreen" : "";
            const eventIdAttr = String(ent.id);
            if (ent.from === "system") {
              return (
                <div key={ent.id} data-event-id={eventIdAttr} className={`py-1 text-center text-[11px] text-[var(--fg-3)] ${perfCls}`}>
                  {ent.text}
                </div>
              );
            }
            const isUser = ent.from === "user";
            const speakerBot = bots.find((b) => b.id === ent.from || b.roleId === ent.from);
            if (isUser) {
              return (
                <div key={ent.id} data-event-id={eventIdAttr} className={`flex justify-end ${perfCls}`}>
                  <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-[var(--radius-bubble)] border border-[var(--line)] bg-[var(--surface-2)] px-4 py-2.5 text-[1rem] leading-relaxed text-[var(--fg)]">
                    {ent.text}
                  </div>
                </div>
              );
            }
            return (
              <div key={ent.id} data-event-id={eventIdAttr} className={`flex flex-col items-start ${perfCls}`}>
                <div className="mb-1.5 flex items-center gap-2 text-[12px] text-[var(--fg-3)]">
                  <PersonaAvatar
                    id={speakerBot?.id || ent.from}
                    name={memberName(ent.from)}
                    avatar={speakerBot?.avatar}
                    avatarShape={speakerBot?.avatarShape}
                    avatarColor={speakerBot?.avatarColor}
                    avatarExpression={speakerBot?.avatarExpression}
                    avatarAccessory={speakerBot?.avatarAccessory}
                    avatarAccessories={speakerBot?.avatarAccessories}
                    kind={speakerBot?.kind}
                    presetId={speakerBot?.presetId}
                    size={22}
                  />
                  <span className="font-semibold text-[var(--fg)]">{memberName(ent.from)}</span>
                  {ent.to?.length ? <span>→ {ent.to.map(memberName).join(", ")}</span> : null}
                </div>
                <div className="w-full min-w-0 pl-7">
                  {ent.status === "error" ? <MemberErrorBanner entry={ent} bots={bots} onFix={onFixMember} />
                    : <StreamingMessage turnId={`room-${room.id}-${ent.id}`} staticText={ent.text} />}
                </div>
              </div>
            );
          })}

          {Object.entries(liveSpeakers).map(([role, liveTurnId]) => {
            const speakerBot = bots.find((b) => b.id === role || b.roleId === role);
            return (
              <div key={liveTurnId} className="flex flex-col items-start">
                <div className="mb-1.5 flex items-center gap-2 text-[12px] text-[var(--fg-2)]">
                  <PersonaAvatar
                    id={speakerBot?.id || role}
                    name={memberName(role)}
                    avatar={speakerBot?.avatar}
                    avatarShape={speakerBot?.avatarShape}
                    avatarColor={speakerBot?.avatarColor}
                    avatarExpression={speakerBot?.avatarExpression}
                    avatarAccessory={speakerBot?.avatarAccessory}
                    avatarAccessories={speakerBot?.avatarAccessories}
                    kind={speakerBot?.kind}
                    presetId={speakerBot?.presetId}
                    size={22}
                    isStreaming
                  />
                  <span className="font-semibold text-[var(--fg)]">{memberName(role)}</span>
                  <span className="text-[11px] text-[var(--fg-3)]">正在发言…</span>
                </div>
                <div className="w-full min-w-0 pl-7">
                  <StreamingMessage turnId={liveTurnId} streaming={true} />
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="crane-jump-rail" data-open={showToBottom ? "true" : "false"} data-jump-rail="true">
        {showToBottom && <button type="button" onClick={scrollToBottom} aria-label="回到最新" className="crane-fab"><ArrowDown /></button>}
      </div>
      {/* Room Composer with @mention chips */}
      <div className="relative mx-auto w-full max-w-[760px] px-4 pb-4">
        <ComposerApprovalDeck scopeFilter={{ sessionIds: room.members.flatMap((id) => sessions[id] ? [sessions[id]] : []) }} />
        {showMentionMenu && (
          <div className="crane-pop-in mb-1.5 flex flex-wrap gap-1" role="group" aria-label="群聊成员建议">
            <button
              type="button"
              onClick={() => {
                editDraft((cur) => cur.replace(/@[^\s]*$/, "@所有人 "));
              }}
              className="rounded-lg px-2 py-1 text-xs font-medium hover:bg-[var(--surface-2)]"
            >
              @所有人
            </button>
            {room.members.map((m) => {
              const nm = memberName(m);
              return (
                <button
                  key={m}
                  type="button"
                  onClick={() => {
                    editDraft((cur) => cur.replace(/@[^\s]*$/, `@${nm} `));
                    setPickedMentions((prev) => (prev.some((x) => x.id === m) ? prev : [...prev, { id: m, name: nm }]));
                  }}
                  className="rounded-lg px-2 py-1 text-xs hover:bg-[var(--surface-2)]"
                >
                  @{nm}
                </button>
              );
            })}
          </div>
        )}

        <div className="crane-composer-card crane-bot-capsule-composer">
          {pendingQuotes.length > 0 && (
            <div className="crane-bot-quotes">
              {pendingQuotes.map((q) => (
                <span key={q.id} className="inline-flex items-center gap-1 rounded-md border border-[var(--line)] bg-[var(--surface-2)] px-2 py-0.5 text-[11px]">
                  <span className="font-medium text-[var(--fg)]">@引用 {q.sourceLabel}</span>
                  <button type="button" onClick={() => onRemoveQuote(q.id)} aria-label="移除引用">
                    <X />
                  </button>
                </span>
              ))}
            </div>
          )}

          <div className="crane-bot-composer-row">
            <textarea
              ref={inputRef}
              rows={1}
              aria-label="群聊消息"
              value={text}
              onChange={(e) => editDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void sendMessage();
                }
              }}
              placeholder="输入消息或 @成员…"
              className="crane-bot-composer-input"
            />
            <VoiceCaretButton
              compact
              onCommitTranscript={(segment) => {
                editDraft((prev) => appendVoiceSegment(prev, segment));
                inputRef.current?.focus();
              }}
            />
            <button
              type="button"
              aria-label="发送房间消息"
              title="发送消息"
              disabled={sending || (!text.trim() && !pendingQuotes.length)}
              onClick={() => void sendMessage()}
              className="crane-send-btn"
            >
              <ArrowUp />
            </button>
          </div>
        </div>
      </div>
    </main>
  );
}
