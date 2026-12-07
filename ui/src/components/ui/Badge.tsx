import type { ComponentPropsWithoutRef, ReactNode } from "react";
import type { Attention } from "../../lib/attention.ts";

/**
 * Badge (R1-24, ADR-0006): the only count / status-text pill (`components/ui/badge.css`, tokens only).
 *
 * - `count`: a tabular number; renders nothing unless the count is a positive number, and caps at `max`
 *   (default 99 → 「99+」), so call sites stop writing `n > 0 && …`.
 * - `attention` + children: a short status word tinted by the attention state (`lib/attention.ts`).
 */
type SpanProps = Omit<ComponentPropsWithoutRef<"span">, "children">;
type BadgeProps = SpanProps & ({ count: number | undefined; max?: number; attention?: never; children?: never }
  | { attention: Attention; children: ReactNode; count?: never; max?: never });

export function Badge(props: BadgeProps) {
  if (props.attention === undefined) {
    const { count, max = 99, className, ...rest } = props;
    if (typeof count !== "number" || !(count > 0)) return null;
    return <span {...rest} className={join("crane-ui-badge crane-ui-badge--count", className)}>{count > max ? `${max}+` : count}</span>;
  }
  const { attention, children, className, ...rest } = props;
  return <span {...rest} className={join("crane-ui-badge crane-ui-badge--status", className)} data-attention={attention}>{children}</span>;
}

const join = (base: string, extra?: string) => (extra ? `${base} ${extra}` : base);
