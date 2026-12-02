/**
 * R17.6 · Collapsible titled card — the Bot details pane's only building block.
 * Structure adapted from BotArk components/info/Section.tsx (MIT, see THIRD_PARTY_NOTICES): chevron + title + count on
 * the left, an optional action (e.g. refresh) on the right, open state persisted per title.
 */
import React, { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight } from "../../components/Icons.tsx";
import { Badge } from "../../components/ui/Badge.tsx";
import { readWorkspacePreference, writeWorkspacePreference } from "../../lib/workspace-preferences.ts";

const STORE_KEY = "crane_bot_inspector_sections_v1";

export function InspectorSection({ id, title, count, action, children, flush = false, defaultOpen = true, demo = false, reveal = false }: {
  id: string;
  title: string;
  count?: number;
  action?: ReactNode;
  children: ReactNode;
  /** Rows run edge to edge and pad themselves. */
  flush?: boolean;
  defaultOpen?: boolean;
  /** Content is sample data from the demo fixture. */
  demo?: boolean;
  reveal?: boolean;
}) {
  const [open, setOpen] = useState(() => {
    const saved = readWorkspacePreference<Record<string, boolean>>(STORE_KEY, {})?.[id];
    return typeof saved === "boolean" ? saved : defaultOpen;
  });
  const bodyId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!reveal) return;
    setOpen(true);
    toggle.current?.focus();
  }, [reveal]);
  return (
    <section className="crane-isec" data-open={open} aria-label={title}>
      <header className="crane-isec-head">
        <h3 className="crane-isec-heading">
          <button ref={toggle} type="button" className="crane-isec-toggle" aria-expanded={open} aria-controls={bodyId}
            onClick={() => {
              const next = !open;
              setOpen(next);
              writeWorkspacePreference(STORE_KEY, { ...readWorkspacePreference<Record<string, boolean>>(STORE_KEY, {}), [id]: next });
            }}>
            <ChevronRight aria-hidden className="crane-isec-chevron" />
            <span className="crane-isec-title">{title}</span>
            <Badge count={count} />
            {demo && <span className="crane-demo-tag" title="来自演示环境的样例数据，不是真实账号数据">演示数据</span>}
          </button>
        </h3>
        {action && open && <div className="crane-isec-action">{action}</div>}
      </header>
      {open && <div id={bodyId} className="crane-isec-card" data-flush={flush}>{children}</div>}
    </section>
  );
}

export function EmptyLine({ children }: { children: ReactNode }) {
  return <p className="crane-isec-empty">{children}</p>;
}

/** Thin progress bar with label and tabular value, as in BotArk's quota card. */
export function QuotaBar({ label, used, limit, unit = "", tone = "neutral" }: { label: string; used: number; limit: number; unit?: string; tone?: "neutral" | "accent" }) {
  const ratio = limit > 0 ? Math.max(0, Math.min(1, used / limit)) : 0;
  return (
    <div className="crane-quota">
      <div className="crane-quota-row"><span>{label}</span><span className="tabular-nums">{used}{unit} / {limit}{unit}</span></div>
      <div className="crane-quota-track" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={limit} aria-valuenow={used}>
        <span className="crane-quota-fill" data-tone={tone} style={{ transform: `scaleX(${ratio})` }} />
      </div>
    </div>
  );
}
