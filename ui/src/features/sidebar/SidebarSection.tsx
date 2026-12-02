import { useId, type ReactNode } from "react";
import { ChevronRight } from "../../components/Icons.tsx";

/**
 * A foldable sidebar section (R2a): the head is a real `<button aria-expanded aria-controls>` drawn as a small muted
 * text label (no icon; the chevron shows on hover or focus); hover/focus actions sit beside it (never inside the
 * button). The body stays mounted while folded (`hidden`) so portalled lists keep state; an empty section is
 * `hidden` whole, its slots kept for whatever portals into them.
 */
export function SidebarSection({ id, label, open, hidden, onToggle, actionsRef, action, children }: {
  id: string;
  label: string;
  open: boolean;
  hidden?: boolean;
  onToggle: () => void;
  actionsRef?: (element: HTMLElement | null) => void;
  /** The section's own create action (e.g. 「+」 添加 Bot), shown beside the head on hover or focus. */
  action?: ReactNode;
  children: ReactNode;
}) {
  const bodyId = useId();
  return <section className="crane-shell-section" data-section={id} aria-label={label} hidden={hidden}>
    <div className="crane-shell-section-headrow">
      <button type="button" className="crane-shell-section-head" data-sb-nav data-sb-head={id} tabIndex={-1} aria-expanded={open} aria-controls={bodyId} onClick={onToggle}>
        <span className="flex-1 text-left">{label}</span>
        <ChevronRight aria-hidden className="crane-project-chevron crane-sb-head-chevron" data-open={open} />
      </button>
      {(actionsRef || action) && <div ref={actionsRef} className="crane-shell-section-actions" data-slot={`${id}-actions`}>{action}</div>}
    </div>
    <div id={bodyId} className="crane-shell-slot crane-sb-body" data-slot={id} hidden={!open}>{children}</div>
  </section>;
}
