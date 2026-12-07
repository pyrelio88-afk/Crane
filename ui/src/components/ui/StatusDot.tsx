import type { ComponentPropsWithoutRef } from "react";
import { ATTENTION_LABEL, type Attention } from "../../lib/attention.ts";

/**
 * StatusDot: the one status dot for session / Bot attention state (R1-24, ADR-0006). Account-health dots
 * (`.crane-botpool-dot`) and the terminal process dot (`.crane-terminal-strip-dot`) are not migrated yet
 * (DUPLICATES D-13, TASKS R2-04a). Colour comes from the attention state alone
 * (`components/ui/status-dot.css`, tokens only); `running` pulses, and only when motion is allowed.
 *
 * Accessible by default: the dot is `role="img"` named by `label` (default: the state's own name, e.g. 「进行中」).
 * Pass `decorative` when visible text next to it already says the same thing; the dot is then `aria-hidden`.
 */
type StatusDotProps = Omit<ComponentPropsWithoutRef<"span">, "children" | "role"> & {
  attention: Attention;
  label?: string;
  decorative?: boolean;
};

export function StatusDot({ attention, label, decorative, className, ...rest }: StatusDotProps) {
  const a11y = decorative ? { "aria-hidden": true as const } : { role: "img", "aria-label": label || ATTENTION_LABEL[attention] };
  return <span {...rest} {...a11y} className={className ? `crane-ui-status-dot ${className}` : "crane-ui-status-dot"} data-attention={attention} />;
}
