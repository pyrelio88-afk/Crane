import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { MoreHorizontal, Pin } from "../../components/Icons.tsx";
import { StatusDot } from "../../components/ui/StatusDot.tsx";
import { ATTENTION_LABEL } from "../../lib/attention.ts";
import { shortAgo } from "../../lib/time.ts";
import type { BotFace, EntryLead, ProjectInput, SidebarEntry } from "./model.ts";
import type { SourceActions } from "./sources.ts";

const LEAD_SIZE = 20;

// Avatar engine and brand resolver load on demand (bundle budget); the placeholder keeps the exact box so rows never shift.
const RowFace = lazy(() => import("./RowFaces.tsx").then((module) => ({ default: module.RowFace })));
const RowBrand = lazy(() => import("./RowFaces.tsx").then((module) => ({ default: module.RowBrand })));
/** The row menu only exists once opened, so it loads on first open too. */
const RowMenu = lazy(() => import("./RowMenu.tsx").then((module) => ({ default: module.RowMenu })));

function Hold({ size, round }: { size: number; round?: boolean }) {
  return <span className="crane-sb-hold" data-round={round || undefined} style={{ width: size, height: size }} aria-hidden />;
}

function Face({ face, size }: { face: BotFace; size: number }) {
  return <Suspense fallback={<Hold size={size} round />}><RowFace face={face} size={size} /></Suspense>;
}

function Brand({ brand, size, thread }: { brand: string; size: number; thread?: boolean }) {
  return <Suspense fallback={<Hold size={size} />}><RowBrand brand={brand} size={size} thread={thread} /></Suspense>;
}

/** Who the conversation is with: the agent's official icon, the Bot's plush avatar, or up to three room faces (mock). */
function Lead({ lead }: { lead: EntryLead }) {
  if (lead.type === "agent") return <span className="crane-sb-lead" data-lead="agent"><Brand brand={lead.brand} size={16} thread /></span>;
  if (lead.type === "bot") return <span className="crane-sb-lead" data-lead="bot"><Face face={lead.face} size={LEAD_SIZE} /></span>;
  const shown = lead.faces.slice(0, 3);
  return <span className="crane-sb-lead" data-lead="room" data-count={shown.length}>
    {shown.map((face, index) => <span key={`${face.id}-${index}`} className="crane-sb-face"><Face face={face} size={14} /></span>)}
  </span>;
}

/**
 * One conversation row, the same for every kind (R2a): lead · title · time · status dot · 「…」. A Bot's own row is
 * lead · name over a one-line preview · a dot only while running or waiting (spec §4).
 * The main button carries `data-sb-nav` for the column's roving focus (roving.ts); Shift+F10 opens its 「…」 menu.
 */
export function SidebarRow({ entry, active, projects, actions, now, onOpen }: {
  entry: SidebarEntry;
  onOpen: (entry: SidebarEntry) => void;
  active: boolean;
  projects: readonly ProjectInput[];
  actions: SourceActions;
  now: number;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const main = useRef<HTMLButtonElement>(null);
  const draftRef = useRef<string | null>(null);
  draftRef.current = draft;
  // After a rename is saved or cancelled the input unmounts; focus goes back to this row (not to <body>).
  const refocus = useRef(false);
  useEffect(() => {
    if (draft !== null || !refocus.current) return;
    refocus.current = false;
    main.current?.focus();
  }, [draft]);
  const hasMenu = Boolean(actions.rename || actions.togglePin || actions.moveToProject || actions.archive || actions.snooze || actions.remove);
  const status = entry.attention === "idle" ? "" : ATTENTION_LABEL[entry.attention];
  const botRow = entry.kind === "bot";

  /** `returnFocus` false when focus already left for another control (blur to a real target). */
  const commit = (returnFocus = true) => {
    if (draftRef.current === null) return;
    const value = draftRef.current.trim();
    draftRef.current = null;
    refocus.current = returnFocus;
    setDraft(null);
    if (value && value !== entry.title) void actions.rename?.(entry, value);
  };

  return <div className="crane-sb-row" data-kind={entry.kind} data-selected={active} data-attention={entry.attention} data-menu-open={menuOpen || undefined}>
    {draft !== null ? <span className="crane-sb-main">
      <Lead lead={entry.lead} />
      <input autoFocus aria-label="对话名称" maxLength={120} value={draft} className="crane-sb-rename"
        onFocus={(event) => event.currentTarget.select()} onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); commit(); }
          if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); draftRef.current = null; refocus.current = true; setDraft(null); }
        }}
        onBlur={(event) => commit(!event.relatedTarget)} />
    </span> : <button ref={main} type="button" className="crane-sb-main" data-sb-nav tabIndex={-1} aria-current={active ? "page" : undefined}
      aria-keyshortcuts={hasMenu ? "Shift+F10" : undefined}
      title={[entry.title, status].filter(Boolean).join(" · ")} onClick={() => onOpen(entry)}>
      <Lead lead={entry.lead} />
      {entry.lead.type === "bot" && entry.lead.presetId && <span className="crane-sb-mark"><Brand brand={entry.lead.presetId} size={12} /></span>}
      {botRow ? <span className="crane-sb-text">
        <span className="crane-sb-title">{entry.title}</span>
        {entry.preview && <span className="crane-sb-preview">{entry.preview}</span>}
      </span> : <span className="crane-sb-title">{entry.title}</span>}
      {entry.pinned && <Pin className="crane-sb-pin" aria-label="已置顶" />}
      {status && <span className="sr-only">（{status}）</span>}
      {/* Conversations: time and status side by side (mock, P-11). A Bot's own row (spec §4) carries no time and
          no idle mark: only a small dot while it runs or waits for you. */}
      {!botRow && <span className="crane-sb-time" aria-hidden>{shortAgo(entry.updated, now)}</span>}
      {(!botRow || entry.attention !== "idle") && <StatusDot attention={entry.attention} decorative className="crane-sb-dot" />}
    </button>}
    {hasMenu && draft === null && <button ref={trigger} type="button" tabIndex={-1} className="crane-row-action crane-sb-more" aria-haspopup="menu" aria-expanded={menuOpen}
      aria-label={`更多操作 ${entry.title}`} title="更多" onClick={() => setMenuOpen((open) => !open)}><MoreHorizontal /></button>}
    {menuOpen && <Suspense fallback={null}>
      <RowMenu entry={entry} projects={projects} actions={actions} triggerRef={trigger}
        onClose={() => setMenuOpen(false)} onRename={() => setDraft(entry.title)} />
    </Suspense>}
  </div>;
}
