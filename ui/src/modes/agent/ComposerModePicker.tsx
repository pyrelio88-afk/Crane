import React, { useId } from "react";
import { Check } from "../../components/Icons.tsx";
import type { ThreadRuntime } from "./types.ts";

type Mode = ThreadRuntime["mode"];
export const modeLabels = { act: "执行", ask: "逐次审批", plan: "计划" } satisfies Record<Mode, string>;
const modeOrder = Object.keys(modeLabels) as Mode[];

// Native radios keep one tab stop. The standalone picker focuses the current mode without selecting another.
export function ComposerModePicker({ effectiveMode, focusSelection, disabled, onChange }: {
  effectiveMode: Mode;
  focusSelection: boolean;
  disabled: boolean;
  onChange: (mode: Mode) => void;
}) {
  const modeName = useId();
  return (
    <div className="grid grid-cols-3 gap-1" role="radiogroup" aria-label="计划与权限">
      {modeOrder.map((id) => (
        <label key={id} className="relative">
          <input type="radio" name={modeName} className="peer sr-only"
            data-autofocus={focusSelection && effectiveMode === id ? "" : undefined}
            disabled={disabled} checked={effectiveMode === id}
            onChange={() => onChange(id)} />
          <span className="flex min-h-8 cursor-pointer items-center justify-center rounded-[var(--radius-sm)] text-xs text-[var(--fg-2)] hover:bg-[var(--cr-hover)] peer-checked:bg-[var(--cr-fill)] peer-checked:font-semibold peer-checked:text-[var(--fg)] peer-focus-visible:outline-2 peer-focus-visible:outline-[var(--accent)] peer-disabled:cursor-not-allowed">
            <Check aria-hidden className={effectiveMode === id ? "mr-1" : "invisible mr-1"} />{modeLabels[id]}
          </span>
        </label>
      ))}
    </div>
  );
}
