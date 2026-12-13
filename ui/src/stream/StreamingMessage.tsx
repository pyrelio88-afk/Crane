import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Check, ChevronRight, Copy } from "../components/Icons.tsx";
import { getSavedScrollPosition, saveScrollPosition } from "../lib/scroll-memory.ts";
import { splitMarkdownBlocks, type MarkdownBlockNode } from "./markdown-blocks.ts";
import { streamStore } from "./stream-store.ts";

const CODE_KEYWORDS = new Set([
  "async", "await", "break", "case", "catch", "class", "const", "continue", "def", "default",
  "delete", "do", "elif", "else", "enum", "export", "extends", "false", "finally", "fn", "for",
  "from", "func", "function", "if", "impl", "import", "in", "interface", "let", "loop", "match",
  "mod", "mut", "new", "nil", "none", "null", "package", "private", "pub", "public", "readonly",
  "return", "self", "static", "struct", "super", "switch", "then", "this", "throw", "trait",
  "true", "try", "type", "typeof", "undefined", "use", "var", "void", "where", "while", "with", "yield",
]);

interface CodeToken {
  cls?: string;
  text: string;
}

const TOKEN_RE =
  /(\/\/.*$|#(?!!\[).*$|--\s.*$)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\b0x[0-9a-fA-F_]+\b|\b\d+(?:\.\d+)?\b)|(@[A-Za-z_]\w*)|(\b[A-Z][A-Za-z0-9_]*\b)|(\b[a-z_][A-Za-z0-9_]*\b)/gm;

function tokenizeCodeLine(line: string, lang?: string): CodeToken[] {
  if (!line || lang === "text" || lang === "plain") return [{ text: line }];
  const out: CodeToken[] = [];
  let lastIndex = 0;
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(line)) !== null) {
    if (m.index > lastIndex) {
      out.push({ text: line.slice(lastIndex, m.index) });
    }
    const full = m[0];
    if (m[1]) out.push({ cls: "text-[var(--code-muted)] italic", text: full });
    else if (m[2]) out.push({ cls: "text-[var(--code-string)]", text: full });
    else if (m[3]) out.push({ cls: "text-[var(--code-number)]", text: full });
    else if (m[4]) out.push({ cls: "text-[var(--code-type)]", text: full });
    else if (m[5]) out.push({ cls: "text-[var(--code-fn)]", text: full });
    else if (m[6] && CODE_KEYWORDS.has(full)) out.push({ cls: "text-[var(--code-keyword)] font-medium", text: full });
    else out.push({ text: full });
    lastIndex = m.index + full.length;
  }
  if (lastIndex < line.length) {
    out.push({ text: line.slice(lastIndex) });
  }
  return out;
}

/** Memoized immutable line inside a CodeFenceBlock so user text selection never breaks during live token output. */
const CodeLine = React.memo(function CodeLine({ line, lang }: { line: string; lang?: string }) {
  const tokens = useMemo(() => tokenizeCodeLine(line, lang), [line, lang]);
  if (!line) return <div className="min-h-[1.35em] whitespace-pre">{"\u200B"}</div>;
  return (
    <div className="min-h-[1.35em] whitespace-pre">
      {tokens.map((t, i) =>
        t.cls ? (
          <span key={i} className={t.cls}>
            {t.text}
          </span>
        ) : (
          t.text
        ),
      )}
    </div>
  );
});

const CodeFenceBlock = React.memo(
  function CodeFenceBlock({ block }: { block: MarkdownBlockNode }) {
    const [copied, setCopied] = useState(false);
    const lines = block.lines ?? [];
    const committedLines = block.frozen ? lines : lines.slice(0, Math.max(0, lines.length - 1));
    const tailLine = !block.frozen && lines.length > 0 ? lines[lines.length - 1] : null;

    const handleCopy = useCallback(() => {
      void navigator.clipboard?.writeText(block.raw).then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1600);
      });
    }, [block.raw]);

    return (
      <div className="my-2.5 overflow-hidden rounded-[var(--radius-code)] border border-[var(--line)]">
        <div className="flex items-center justify-between border-b border-[var(--line)] bg-[var(--code-head)] px-3 py-1 text-[12px] text-[var(--code-muted)]">
          <span className="font-mono">{block.lang || "text"}</span>
          <button
            type="button"
            onClick={handleCopy}
            className="crane-ghost crane-btn-xs crane-copy-code"
            aria-label="复制代码"
          >
            <span key={copied ? "ok" : "cp"} className="crane-icon-swap">
              {copied ? <Check className="text-[var(--ok)]" /> : <Copy />}
            </span>
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        </div>
        <pre className="crane-code-pre m-0 p-3.5 text-[13px] leading-[1.52]">
          <code>
            {committedLines.map((ln, idx) => (
              <CodeLine key={idx} line={ln} lang={block.lang} />
            ))}
            {tailLine !== null && <CodeLine line={tailLine} lang={block.lang} />}
          </code>
        </pre>
      </div>
    );
  },
  (prev, next) => prev.block.frozen && next.block.frozen && prev.block.hash === next.block.hash,
);

const StableTableBlock = React.memo(
  function StableTableBlock({ block }: { block: MarkdownBlockNode }) {
    const headers = block.tableHeaders ?? [];
    const rows = block.tableRows ?? [];
    const colWidth = headers.length > 0 ? `${(100 / headers.length).toFixed(2)}%` : undefined;

    return (
      <div className="my-2.5 overflow-x-auto rounded-[var(--radius-code)] border border-[var(--line)] bg-[var(--panel)]">
        <table className="crane-stable-table">
          <colgroup>
            {headers.map((_, idx) => (
              <col key={idx} style={{ width: colWidth }} />
            ))}
          </colgroup>
          <thead className="bg-[var(--panel-muted)]">
            <tr>
              {headers.map((h, idx) => (
                <th key={idx}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, rIdx) => (
              <tr key={rIdx}>
                {r.map((cell, cIdx) => (
                  <td key={cIdx}>{cell}</td>
                ))}
              </tr>
            ))}
            {block.pendingTableRow && (
              <tr>
                <td colSpan={Math.max(1, headers.length)} className="text-[var(--fg-3)]">
                  {block.pendingTableRow}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    );
  },
  (prev, next) => prev.block.frozen && next.block.frozen && prev.block.hash === next.block.hash,
);

const FrozenMarkdownBlock = React.memo(
  function FrozenMarkdownBlock({ block }: { block: MarkdownBlockNode }) {
    if (block.type === "code") return <CodeFenceBlock block={block} />;
    if (block.type === "table") return <StableTableBlock block={block} />;
    return (
      <div className="prose-crane my-1.5 leading-relaxed">
        <ReactMarkdown remarkPlugins={[remarkGfm]}>{block.raw}</ReactMarkdown>
      </div>
    );
  },
  (prev, next) => prev.block.frozen && next.block.frozen && prev.block.hash === next.block.hash,
);

function ActiveTailBlock({ block, tailWindow }: { block: MarkdownBlockNode; tailWindow: string[] }) {
  if (block.type === "code") return <CodeFenceBlock block={block} />;
  if (block.type === "table") return <StableTableBlock block={block} />;

  // For active streaming paragraph, coalesce prefix text and animate only newest trailing fragments
  const suffix = tailWindow.join("");
  const canSplitFx =
    suffix.length > 0 &&
    suffix.length <= block.raw.length &&
    block.raw.endsWith(suffix) &&
    !block.raw.includes("```") &&
    block.type === "paragraph";

  if (canSplitFx) {
    const stablePrefix = block.raw.slice(0, block.raw.length - suffix.length);
    return (
      <div className="my-1.5 whitespace-pre-wrap leading-relaxed">
        <span>{stablePrefix}</span>
        {tailWindow.map((frag, idx) => (
          <span key={idx} className="fx-token-in">
            {frag}
          </span>
        ))}
      </div>
    );
  }

  return (
    <div className="prose-crane my-1.5 leading-relaxed">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{block.raw}</ReactMarkdown>
    </div>
  );
}

export function ReasoningAccordion({
  reasoning,
  elapsedMs,
  streaming,
}: {
  reasoning: string;
  elapsedMs: number;
  streaming: boolean;
}) {
  const [open, setOpen] = useState(streaming);
  const userToggledRef = useRef(false);

  useEffect(() => {
    if (!userToggledRef.current) {
      setOpen(streaming);
    }
  }, [streaming]);

  if (!reasoning) return null;
  const label = streaming ? "正在思考…" : elapsedMs > 0 /* QA1 NT-UI-01: history has no measured duration */ ? `已思考 ${(elapsedMs / 1000).toFixed(1)}s · 查看推理过程` : "查看推理过程";

  return (
    <div className="mb-2 rounded-lg border border-[var(--line)] bg-[var(--surface-2)]/65 text-xs text-[var(--fg-2)]">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => {
          userToggledRef.current = true;
          setOpen((v) => !v);
        }}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left font-medium hover:text-[var(--fg)]"
      >
        <ChevronRight className={`shrink-0 transition-transform duration-[var(--dur-fast)] ease-[var(--ease-out)] ${open ? "rotate-90" : ""}`} />
        <span>{label}</span>
      </button>
      <div className="crane-collapse" data-open={open}>
        <div className="min-h-0">
          <div className="max-h-40 overflow-y-auto border-t border-[var(--line)] px-3 py-2 font-mono text-[12px] leading-relaxed whitespace-pre-wrap text-[var(--fg-2)]">
            {reasoning}
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Retained-row streaming message renderer backed directly by StreamStore.
 */
export function StreamingMessage({
  turnId,
  staticText,
  staticReasoning,
  streaming,
  showPlaceholder = true,
}: {
  turnId: string;
  staticText?: string;
  staticReasoning?: string;
  streaming?: boolean;
  /** A caller with its own delivery state can replace the generic generating cue. */
  showPlaceholder?: boolean;
}) {
  const subscribe = useCallback((cb: () => void) => streamStore.subscribe(turnId, cb), [turnId]);
  const getSnapshot = useCallback(() => streamStore.getSnapshot(turnId), [turnId]);
  const live = useSyncExternalStore(subscribe, getSnapshot);

  const isLive = live.revision > 0;
  const effectiveText = isLive ? live.text : (staticText ?? "");
  const effectiveReasoning = isLive ? live.reasoning : (staticReasoning ?? "");
  const isComplete = isLive ? live.isComplete : !streaming;

  // Reuse the stream's own blocks; parse static history lazily without adding it to StreamStore.
  const renderBlocks = useMemo(() => isLive ? live.blocks
    : staticText ? splitMarkdownBlocks(turnId, staticText, !streaming) : [],
  [isLive, live.blocks, turnId, staticText, streaming]);
  const frozenBlocks = renderBlocks.filter((b) => b.frozen);
  const activeTail = !isComplete && renderBlocks.length && !renderBlocks[renderBlocks.length - 1].frozen
    ? renderBlocks[renderBlocks.length - 1]
    : null;

  return (
    <div className="min-w-0 text-[16px]">
      {effectiveReasoning && (
        <ReasoningAccordion
          reasoning={effectiveReasoning}
          elapsedMs={live.reasoningMs}
          streaming={!isComplete && !effectiveText}
        />
      )}
      {frozenBlocks.map((b) => (
        <FrozenMarkdownBlock key={b.id} block={b} />
      ))}
      {activeTail && <ActiveTailBlock block={activeTail} tailWindow={live.tailSpanWindow} />}
      {showPlaceholder && !renderBlocks.length && streaming && !effectiveReasoning && (
        <span className="inline-flex items-center gap-1.5 text-xs text-[var(--fg-3)]">
          <span className="crane-stream-cursor inline-block h-4 w-2 rounded-sm bg-[var(--accent)]/60" />
          <span className="hidden motion-reduce:inline">正在生成…</span>
        </span>
      )}
    </div>
  );
}

function hasActiveSelectionInside(container: HTMLElement | null): boolean {
  if (!container || typeof window === "undefined" || typeof window.getSelection !== "function") return false;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount || !sel.toString()) return false;
  return Boolean((sel.anchorNode && container.contains(sel.anchorNode)) || (sel.focusNode && container.contains(sel.focusNode)));
}

/**
 * Single-writer deterministic scroll controller with selection protection,
 * per-conversation scroll memory, and search event-id target locating.
 */
export function useDeterministicScroll(
  ref: React.RefObject<HTMLDivElement | null>,
  depsKey: unknown,
  opts?: { scrollKey?: string; targetEventId?: string | number | null; onLocated?: () => void },
) {
  const scrollKey = opts?.scrollKey ?? "";
  const targetEventId = opts?.targetEventId;
  const onLocatedRef = useRef(opts?.onLocated);
  onLocatedRef.current = opts?.onLocated;

  const stickRef = useRef(true);
  const restoredKeyRef = useRef("");
  const pendingRestoreRef = useRef<{ scrollKey: string; scrollTop: number } | null>(null);
  const pendingLocateRef = useRef<string | number | null>(null);
  const writeFrameRef = useRef<number | null>(null);
  const [showToBottom, setShowToBottom] = useState(false);

  const persistCurrent = useCallback((el: HTMLElement) => {
    if (!scrollKey || !el.isConnected || el.clientHeight <= 0) return;
    if (pendingRestoreRef.current?.scrollKey === scrollKey) return;
    if (el.scrollHeight <= el.clientHeight + 24 && el.scrollTop === 0 && !el.querySelector("[data-event-id]")) return;
    const dist = el.scrollHeight - el.clientHeight - el.scrollTop;
    saveScrollPosition(scrollKey, { scrollTop: el.scrollTop, atBottom: dist <= 24 });
  }, [scrollKey]);

  const tryApplyPendingRestore = useCallback((el: HTMLElement): boolean => {
    const pending = pendingRestoreRef.current;
    if (!pending || pending.scrollKey !== scrollKey) return false;
    if (pendingLocateRef.current != null) {
      pendingRestoreRef.current = null;
      return false;
    }
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    if (maxScroll <= 24) return false;
    const target = Math.min(pending.scrollTop, maxScroll);
    pendingRestoreRef.current = null;
    restoredKeyRef.current = scrollKey;
    stickRef.current = false;
    el.scrollTop = target;
    setShowToBottom(el.scrollHeight - el.clientHeight - target > 24);
    return true;
  }, [scrollKey]);

  const scheduleStick = useCallback(() => {
    const el = ref.current;
    if (!el || !stickRef.current || pendingRestoreRef.current?.scrollKey === scrollKey) return;
    if (hasActiveSelectionInside(el)) {
      stickRef.current = false;
      setShowToBottom(true);
      return;
    }
    if (writeFrameRef.current !== null) return;
    const commit = () => {
      writeFrameRef.current = null;
      const box = ref.current;
      if (!box || !stickRef.current || pendingLocateRef.current != null || pendingRestoreRef.current?.scrollKey === scrollKey) return;
      if (hasActiveSelectionInside(box)) {
        stickRef.current = false;
        setShowToBottom(true);
        return;
      }
      box.scrollTop = Math.max(0, box.scrollHeight - box.clientHeight);
      setShowToBottom(false);
      persistCurrent(box);
    };
    if (typeof requestAnimationFrame === "function") {
      writeFrameRef.current = requestAnimationFrame(commit);
    } else {
      commit();
    }
  }, [ref, scrollKey, persistCurrent]);

  const scrollToBottom = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    pendingLocateRef.current = null;
    pendingRestoreRef.current = null;
    stickRef.current = true;
    if (writeFrameRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(writeFrameRef.current);
      writeFrameRef.current = null;
    }
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    setShowToBottom(false);
    persistCurrent(el);
    const active = document.activeElement as HTMLElement | null;
    if (active?.classList?.contains("crane-fab")) {
      el.focus({ preventScroll: true });
    }
  }, [ref, persistCurrent]);

  useEffect(() => {
    if (targetEventId !== undefined && targetEventId !== null) {
      pendingLocateRef.current = targetEventId;
    } else {
      pendingLocateRef.current = null;
    }
  }, [targetEventId]);

  // Prime saved scroll state when switching conversations so async history load never clobbers scroll-memory
  useEffect(() => {
    restoredKeyRef.current = "";
    if (!scrollKey) {
      pendingRestoreRef.current = null;
      stickRef.current = true;
      setShowToBottom(false);
      return;
    }
    const saved = getSavedScrollPosition(scrollKey);
    if (saved && !saved.atBottom && saved.scrollTop > 0) {
      pendingRestoreRef.current = { scrollKey, scrollTop: saved.scrollTop };
      stickRef.current = false;
      setShowToBottom(true);
    } else {
      pendingRestoreRef.current = null;
      stickRef.current = true;
      setShowToBottom(false);
    }
  }, [scrollKey]);

  // Apply deferred scroll restoration once conversation content populates
  useEffect(() => {
    const el = ref.current;
    if (!el || !scrollKey) return;
    if (pendingRestoreRef.current?.scrollKey === scrollKey) {
      void tryApplyPendingRestore(el);
    } else if (restoredKeyRef.current !== scrollKey) {
      restoredKeyRef.current = scrollKey;
    }
  }, [scrollKey, ref, depsKey, tryApplyPendingRestore]);

  // Locate target [data-event-id] when jumping from search or approvals
  useEffect(() => {
    const targetId = pendingLocateRef.current;
    const el = ref.current;
    if (targetId == null || !el) return;
    const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(String(targetId)) : String(targetId);
    const row = el.querySelector<HTMLElement>(`[data-event-id="${escaped}"]`);
    if (!row) return;
    pendingLocateRef.current = null;
    pendingRestoreRef.current = null;
    stickRef.current = false;
    row.scrollIntoView?.({ behavior: "instant", block: "center" });
    row.classList.add("crane-msg-locate");
    const timer = setTimeout(() => row.classList.remove("crane-msg-locate"), 1600);
    setShowToBottom(el.scrollHeight - el.clientHeight - el.scrollTop > 24);
    persistCurrent(el);
    onLocatedRef.current?.();
    return () => clearTimeout(timer);
  }, [ref, depsKey, targetEventId, persistCurrent]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onScroll = () => {
      if (pendingLocateRef.current != null || pendingRestoreRef.current?.scrollKey === scrollKey) return;
      const dist = el.scrollHeight - el.clientHeight - el.scrollTop;
      const atBottom = dist <= 24 && !hasActiveSelectionInside(el);
      stickRef.current = atBottom;
      setShowToBottom(!atBottom && dist > 24);
      persistCurrent(el);
    };
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) {
        pendingRestoreRef.current = null;
        stickRef.current = false;
        setShowToBottom(true);
      }
    };
    const onSelectionChange = () => {
      if (hasActiveSelectionInside(el)) {
        stickRef.current = false;
        setShowToBottom(el.scrollHeight - el.clientHeight - el.scrollTop > 24 || el.scrollHeight > el.clientHeight);
      }
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: true });
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      persistCurrent(el);
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onWheel);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [ref, scrollKey, persistCurrent]);

  useEffect(() => {
    if (stickRef.current && pendingLocateRef.current == null && pendingRestoreRef.current?.scrollKey !== scrollKey) {
      scheduleStick();
    }
  }, [depsKey, scrollKey, scheduleStick]);

  useEffect(() => {
    return streamStore.onAfterFlush(() => {
      if (stickRef.current && pendingLocateRef.current == null && pendingRestoreRef.current?.scrollKey !== scrollKey) {
        scheduleStick();
      }
    });
  }, [scrollKey, scheduleStick]);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (!ref.current || pendingLocateRef.current != null) return;
      if (pendingRestoreRef.current?.scrollKey === scrollKey) {
        void tryApplyPendingRestore(ref.current);
        return;
      }
      if (stickRef.current) {
        scheduleStick();
      } else {
        const dist = ref.current.scrollHeight - ref.current.clientHeight - ref.current.scrollTop;
        setShowToBottom(dist > 24);
      }
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => {
      observer.disconnect();
      if (writeFrameRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(writeFrameRef.current);
        writeFrameRef.current = null;
      }
    };
  }, [ref, scrollKey, tryApplyPendingRestore, scheduleStick]);

  return { showToBottom, scrollToBottom };
}
