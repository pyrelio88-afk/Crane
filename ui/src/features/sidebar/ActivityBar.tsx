import { StatusDot } from "../../components/ui/StatusDot.tsx";
import { STATUS_LABEL, type SessionFilter } from "./filter.ts";
import { activityStates, useActivity } from "./activity.ts";

interface Props {
  search: string;
  filter: SessionFilter;
  onChange: (patch: Partial<SessionFilter>) => void;
}

export function ActivityBar({ search, filter, onChange }: Props) {
  const { counts } = useActivity(search, filter.env);
  if (!activityStates.some(([, state]) => counts[state])) return null;
  return <div className="crane-activity" role="group" aria-label="会话动态">
    {activityStates.map(([status, state]) => {
      const active = filter.status === status;
      return <button type="button" key={status} aria-pressed={active} disabled={!counts[state] && !active}
        onClick={() => onChange({ status: active ? "all" : status })}>
        <StatusDot attention={state} decorative />{STATUS_LABEL[status]} <strong>{counts[state]}</strong>
      </button>;
    })}
  </div>;
}
