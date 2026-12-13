import { useId, type ReactNode } from "react";

/** Keep the active tab as the only Tab stop. The panel is shared so switching tabs
 * doesn't remount unrelated form controls or move focus into the new content. */
export function ModalTabs<T extends string>({ label, items, value, onChange, children }: {
  label: string;
  items: readonly { id: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
  children: ReactNode;
}) {
  const panel = useId();
  return (
    <>
      <div role="tablist" aria-label={label} className="crane-settings-tabs mb-4 flex flex-wrap gap-1">
        {items.map((item, index) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            className="crane-segmented-tab"
            id={`${panel}-tab-${item.id}`}
            aria-controls={panel}
            aria-selected={value === item.id}
            tabIndex={value === item.id ? 0 : -1}
            onClick={() => onChange(item.id)}
            onKeyDown={(event) => {
              if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
              const count = items.length;
              const next = event.key === "ArrowRight" ? (index + 1) % count
                : event.key === "ArrowLeft" ? (index + count - 1) % count
                : event.key === "Home" ? 0 : event.key === "End" ? count - 1 : -1;
              if (next < 0) return;
              event.preventDefault();
              onChange(items[next].id);
              document.getElementById(`${panel}-tab-${items[next].id}`)?.focus();
            }}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div id={panel} role="tabpanel" aria-labelledby={`${panel}-tab-${value}`}>
        {children}
      </div>
    </>
  );
}
