import { Suspense, lazy, useCallback, useRef, useState } from "react";
import { ListFilter, X } from "../../components/Icons.tsx";
import { IconButton } from "../../components/ui/Button.tsx";
import { Popover } from "../../components/ui/Popover.tsx";
import { ENV_LABEL, STATUS_LABEL, filterNarrows, type SessionFilter } from "./filter.ts";

/*
 * The conversation filter's controls (R2a S-1): the shell's 「筛选与分组」 button and removable chips for what narrows.
 * The popover's fields (FilterFields.tsx) load on first open, like the row menu (S-3); until then a placeholder of
 * the same size holds the popover so it never jumps.
 */
const loadFields = () => import("./FilterFields.tsx");
const FilterFields = lazy(() => loadFields().then((module) => ({ default: module.FilterFields })));

/** What currently narrows the list, each removable on its own (nothing renders when nothing narrows). */
export function FilterChips({ filter, onChange }: { filter: SessionFilter; onChange: (patch: Partial<SessionFilter>) => void }) {
  if (!filterNarrows(filter)) return null;
  return <div className="crane-sr-active-filters">
    {filter.status !== "all" && <button type="button" className="crane-sr-filter-chip" aria-label={`清除状态筛选：${STATUS_LABEL[filter.status]}`}
      onClick={() => onChange({ status: "all" })}>{STATUS_LABEL[filter.status]}<X aria-hidden /></button>}
    {filter.env !== "all" && <button type="button" className="crane-sr-filter-chip" aria-label={`清除环境筛选：${ENV_LABEL[filter.env]}`}
      onClick={() => onChange({ env: "all" })}>{ENV_LABEL[filter.env]}<X aria-hidden /></button>}
  </div>;
}

/** The 「筛选与分组」 button beside the shell's search box; its popover spans the column head. */
export function SidebarFilterButton({ filter, onChange, snoozed = false }: { filter: SessionFilter; onChange: (patch: Partial<SessionFilter>) => void; snoozed?: boolean }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  return <div className="relative">
    <IconButton ref={trigger} className="crane-sr-filter-btn" aria-label="筛选与分组" tooltip="筛选与分组" aria-haspopup="dialog"
      aria-expanded={open} data-on={filterNarrows(filter) || filter.group !== "project"}
      onPointerEnter={() => void loadFields()} onFocus={() => void loadFields()} onClick={() => setOpen((value) => !value)}>
      <ListFilter />
    </IconButton>
    <Popover open={open} onClose={close} triggerRef={trigger} className="crane-sr-popover crane-sb-filter-pop" role="dialog" aria-label="筛选与分组"
      initialFocus="self">
      <Suspense fallback={<div className="crane-sb-filter-hold" aria-busy="true" />}>
        <FilterFields filter={filter} onChange={onChange} views={{ snoozed }} onDone={() => { setOpen(false); trigger.current?.focus(); }} />
      </Suspense>
    </Popover>
  </div>;
}
