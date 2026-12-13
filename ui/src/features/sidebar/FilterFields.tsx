import { Button } from "../../components/ui/Button.tsx";
import { Archive, ArchiveRestore, Clock3 } from "../../components/Icons.tsx";
import { DEFAULT_FILTER, ENV_LABEL, STATUS_LABEL, type SessionFilter } from "./filter.ts";
import { openProjectTrash } from "./project-recovery.ts";
import { showCodeView } from "./code-view.ts";

/*
 * The filter popover's fields (R2a), moved from the old Code list (ProjectSidebar) unchanged in options, labels and
 * behaviour: 分组 / 状态 / 环境 radio groups with 重置 / 完成. In the shell (lean column, 2026-12-03) 状态 offers
 * 未读 / 运行中 in place of 进行中 (still read when saved), and the 已归档 / 延后 views open from here. Its own module so the shell loads it on first open
 * (S-3, first-screen bundle); the old list imports it directly.
 */

function FilterGroup({ label, value, options, onChange }: { label: string; value: string; options: Array<readonly [string, string, string?]>; onChange: (value: string) => void }) {
  return <div className="crane-sr-fgroup" role="radiogroup" aria-label={label}>
    <span className="crane-sr-fgroup-label">{label}</span>
    <div className="crane-sr-fgroup-options">
      {options.map(([id, text, disabledReason]) => <button key={id} type="button" role="radio" aria-checked={value === id} disabled={Boolean(disabledReason)}
        title={disabledReason} className="crane-sr-fopt" onClick={() => onChange(id)}>{text}</button>)}
    </div>
  </div>;
}

export function FilterFields({ filter, onChange, onDone, views }: {
  filter: SessionFilter;
  onChange: (patch: Partial<SessionFilter>) => void;
  onDone: () => void;
  /** The shell only: links to the Code list's 已归档 (always) and 延后 (while something is snoozed) views. */
  views?: { snoozed: boolean };
}) {
  const statuses: Array<readonly [string, string]> = views
    ? [["all", "全部"], ["unread", STATUS_LABEL.unread], ["running", STATUS_LABEL.running], ["attention", STATUS_LABEL.attention], ["failed", STATUS_LABEL.failed]]
    : [["all", "全部"], ["active", STATUS_LABEL.active], ["attention", STATUS_LABEL.attention], ["failed", STATUS_LABEL.failed]];
  const open = (view: "archived" | "snoozed") => { onDone(); showCodeView(view); };
  return <>
    <FilterGroup label="分组" value={filter.group} onChange={(group) => onChange({ group: group as SessionFilter["group"] })}
      options={[["project", "按项目"], ["recent", "按时间"]]} />
    <FilterGroup label="状态" value={filter.status} onChange={(status) => onChange({ status: status as SessionFilter["status"] })}
      options={statuses} />
    <FilterGroup label="环境" value={filter.env} onChange={(env) => onChange({ env: env as SessionFilter["env"] })}
      options={[["all", "全部"], ["local", ENV_LABEL.local], ["worktree", ENV_LABEL.worktree], ["cloud", "云端", "Crane 目前没有云端环境"]]} />
    {views && <div className="crane-sb-filter-views">
      <button type="button" className="crane-sr-fopt" onClick={() => open("archived")}><Archive aria-hidden />已归档</button>
      <button type="button" className="crane-sr-fopt" aria-haspopup="dialog" onClick={() => { onDone(); openProjectTrash(); }}>
        <ArchiveRestore aria-hidden />项目回收区
      </button>
      {views.snoozed && <button type="button" className="crane-sr-fopt" onClick={() => open("snoozed")}><Clock3 aria-hidden />延后</button>}
    </div>}
    <div className="crane-sr-popover-foot">
      <Button size="sm" onClick={() => onChange(DEFAULT_FILTER)}>重置</Button>
      <Button variant="primary" size="sm" onClick={onDone}>完成</Button>
    </div>
  </>;
}
