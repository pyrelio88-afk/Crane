import type { CSSProperties } from "react";

/**
 * Skeleton (R1-26, ADR-0006): one loading placeholder bar (`components/ui/skeleton.css`). Always `aria-hidden`:
 * the container that holds the bars carries the `role="status"` and the spoken 「正在读取…」 label. It breathes
 * (opacity) only when motion is allowed.
 */
export function Skeleton({ height, className }: { height: CSSProperties["height"]; className?: string }) {
  return <span className={className ? `crane-ui-skeleton ${className}` : "crane-ui-skeleton"} style={{ height }} aria-hidden />;
}
