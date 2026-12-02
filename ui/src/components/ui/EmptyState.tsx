import { useId, type ReactNode } from "react";

/**
 * EmptyState (R1-26, ADR-0006): the one empty / nothing-loaded block (spec §四.12) — optional art, one title,
 * optional details, the primary actions. The section is named by its title (`aria-labelledby`); the art is
 * decorative. Pass the frozen plush avatar as `media` (`<CraneBotAvatar … />`, used as is) or the faces it
 * stands for; this primitive never imports avatar code (`components/ui/` sits below `components/`).
 * Styles: `components/ui/empty-state.css` (+ the long-title wrap rule in r177.css).
 */
export function EmptyState({ title, titleId, media, actions, className, children }: {
  title: ReactNode;
  titleId?: string;
  media?: ReactNode;
  actions?: ReactNode;
  className?: string;
  children?: ReactNode;
}) {
  const autoId = useId();
  const id = titleId ?? `${autoId}-title`;
  return (
    <section className={className ? `crane-empty-state ${className}` : "crane-empty-state"} aria-labelledby={id}>
      {media && <div className="crane-empty-media" aria-hidden>{media}</div>}
      <h2 id={id} className="crane-empty-title">{title}</h2>
      {children}
      {actions && <div className="crane-empty-actions">{actions}</div>}
    </section>
  );
}
