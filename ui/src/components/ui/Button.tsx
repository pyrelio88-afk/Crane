import { Children, cloneElement, isValidElement, type ComponentPropsWithRef, type MouseEvent, type ReactElement } from "react";
import { isDev } from "./is-dev.ts";

/**
 * Button and IconButton: the only button primitives (R1-15a, ADR-0005). They own the button classes
 * (`components/ui/button.css`) so call sites pick a variant/size instead of stacking legacy classes.
 *
 * - `type` defaults to "button" (a form submit has to say `type="submit"`).
 * - `loading` sets `aria-busy` (spinner over the label) and `aria-disabled`, and swallows clicks, so neither the
 *   pointer nor Enter/Space (both arrive as a click) can fire `onClick` or submit the form while it runs. It does not
 *   set `disabled`: the button keeps focus and its look (the spinner is the visual). (R1-15b, TASKS N-1)
 * - `asChild` renders the single child element (an `<a href>` or a `<label>` around a file input) with the
 *   button look merged in, instead of a `<button>`. No ref/handler merging: props passed to Button (onClick, ref,
 *   style, title…) replace the child's own, so the child must not carry them (dev builds warn when it does);
 *   `disabled` becomes `aria-disabled` there, since `<a>`/`<label>` have no disabled state; like `loading`, it then
 *   swallows clicks (preventDefault, the caller's onClick is not called, a link does not navigate) and the child
 *   stays focusable so screen readers can still reach and announce it. (R1h S-2)
 * - IconButton always has an accessible name: `aria-label` or `aria-labelledby`, required by the type and checked at
 *   runtime (except with `asChild`, where the child carries its own semantics). `tooltip` becomes the native `title`
 *   until the Tooltip primitive lands (R1-23).
 */
export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "sm" | "md" | "lg";

const cx = (...parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join(" ");
/** Props Button would silently replace on an asChild child (no merging, see above). */
const ASCHILD_REPLACED = ["onClick", "ref", "style"] as const;

function buttonClass(variant: ButtonVariant, size: ButtonSize, className?: string) {
  return cx("crane-ui-button", `crane-ui-button--${variant}`, size !== "md" && `crane-ui-button--${size}`, className);
}

type NativeButtonProps = ComponentPropsWithRef<"button">;

/** Renders `<button>` or, with `asChild`, the child element carrying the merged props and classes. */
function renderButton(asChild: boolean | undefined, className: string, props: NativeButtonProps) {
  const { children, type, ...rest } = props;
  if (asChild) {
    const child = Children.only(children);
    if (!isValidElement<{ className?: string }>(child)) throw new Error("Button asChild expects one element child");
    const { disabled, onClick, ...forwarded } = rest;
    const defined = Object.fromEntries(Object.entries(forwarded).filter(([, value]) => value !== undefined));
    if (disabled) {
      defined["aria-disabled"] = true;
      defined.onClick = (event: MouseEvent) => event.preventDefault();
    } else if (onClick) {
      defined.onClick = onClick;
    }
    if (isDev()) {
      const own = child.props as Record<string, unknown>;
      const clash = ASCHILD_REPLACED.filter((key) => key in defined && own[key] !== undefined);
      if (clash.length) console.warn(`Button asChild replaces the child's own ${clash.join(", ")}`);
    }
    return cloneElement(child as ReactElement<Record<string, unknown>>, { ...defined, className: cx(className, child.props.className) });
  }
  return <button type={type ?? "button"} className={className} {...rest}>{children}</button>;
}

type ButtonProps = NativeButtonProps & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  asChild?: boolean;
};

export function Button({ variant = "secondary", size = "md", loading, asChild, className, ...props }: ButtonProps) {
  const busy = loading ? {
    "aria-disabled": true as const,
    onClick: (event: MouseEvent<HTMLButtonElement>) => event.preventDefault(),
  } : null;
  return renderButton(asChild, buttonClass(variant, size, className), { ...props, ...busy, "aria-busy": loading || props["aria-busy"] || undefined });
}

/** A nameless icon button is a bug: fail loudly in dev and tests, log in production builds. */
function missingLabel() {
  const message = "IconButton needs a non-empty aria-label or aria-labelledby";
  if (isDev()) throw new Error(message);
  console.error(message);
}

type IconButtonProps = Omit<NativeButtonProps, "aria-label" | "aria-labelledby"> & { tooltip?: string } & (
  | { asChild?: false; "aria-label": string; "aria-labelledby"?: string }
  | { asChild?: false; "aria-label"?: string; "aria-labelledby": string }
  | { asChild: true; "aria-label"?: string; "aria-labelledby"?: string }
);

export function IconButton({ tooltip, asChild, className, title, ...props }: IconButtonProps) {
  if (!asChild && !props["aria-label"]?.trim() && !props["aria-labelledby"]?.trim()) missingLabel();
  return renderButton(asChild, cx("crane-ui-icon-button", className), { ...props, title: title ?? tooltip });
}
