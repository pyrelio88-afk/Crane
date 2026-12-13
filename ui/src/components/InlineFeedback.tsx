import { describeError } from "../lib/error-copy.ts";
import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from "./Icons.tsx";
import { useAppStore, type ToastItem } from "../store/app-store.ts";
import { DRAWER_QUERY } from "../lib/layout.ts";
import { useMediaQuery } from "../lib/use-media-query.ts";
import { Button, IconButton, type ButtonSize, type ButtonVariant } from "./ui/Button.tsx";
import { useReceiptGesture, type PreviousAction } from "./receipt-gesture.ts";
import "./toast-layout.css";

export type BannerTone = "error" | "warning" | "success" | "info";

const TONE_ICON: Record<BannerTone, React.ComponentType<{ size?: number; className?: string; "aria-hidden"?: boolean }>> = {
  error: AlertCircle,
  warning: AlertTriangle,
  success: CheckCircle2,
  info: Info,
};

/**
 * Refined inline field validation hint linked via `aria-describedby` only while visible.
 */
export function FieldError({
  id,
  message,
  className = "",
}: {
  id: string;
  message?: string | null;
  className?: string;
}) {
  if (!message) return null;
  return (
    <p id={id} role="alert" className={`crane-field-error ${className}`}>
      <AlertCircle aria-hidden="true" className="mt-[2px] shrink-0" />
      <span>{message}</span>
    </p>
  );
}

/**
 * Cohesive pure-black / Codex-light inline alert, warning, success, or info banner.
 */
export function InlineBanner({
  tone = "error",
  message,
  children,
  onDismiss,
  dense = false,
  className = "",
}: {
  tone?: BannerTone;
  message?: string | null;
  children?: React.ReactNode;
  onDismiss?: () => void;
  dense?: boolean;
  className?: string;
}) {
  // BU-08: `cond && <div/>` hands over false when cond fails; false / "" / null mean "no custom content", not "render nothing".
  // Review N-3: so do `{count && …}` with count 0 and an array of only those values ([false, null]).
  const empty = children === 0 || React.Children.toArray(children).every((child) => child === "");
  const custom = empty ? null : children;
  if (!message && custom == null) return null;
  const Icon = TONE_ICON[tone];
  const role = tone === "error" ? "alert" : "status";
  return (
    <div
      role={role}
      data-tone={tone}
      className={`crane-banner ${dense ? "crane-banner-dense" : ""} ${className}`}
    >
      <Icon aria-hidden={true} className="crane-banner-icon mt-[1px] shrink-0" />
      <div className="min-w-0 flex-1 leading-relaxed">{custom ?? <BannerText message={message ?? ""} />}</div>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label="关闭提示"
          className="crane-banner-dismiss shrink-0"
        >
          <X />
        </button>
      )}
    </div>
  );
}

function BannerText({ message }: { message: string }) {
  const copy = describeError(message);
  // The button is hidden while its target is already open: the banner is then drawn inside that panel.
  const targetOpen = useAppStore((s) => (copy?.action?.kind === "plugins" ? s.pluginsOpen : s.quotaOpen || s.botPoolOpen));
  if (!copy) return <>{message}</>;
  const act = () => (copy.action?.kind === "plugins" ? useAppStore.getState().setModal("pluginsOpen", true) : useAppStore.getState().openAccountPool());
  return (
    <>
      <span className="block font-medium">{copy.title}</span>
      {copy.detail && <span className="block text-[var(--fg-2)]">{copy.detail}</span>}
      {copy.action && !targetOpen && <Button variant="secondary" size="sm" className="mt-1.5" onClick={act}>{copy.action.label}</Button>}
      <details className="mt-1 text-[11px] text-[var(--fg-3)]"><summary className="cursor-pointer">技术细节</summary><span>{message}</span></details>
    </>
  );
}

export function isValidHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function isValidProxyUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    return ["http:", "https:", "socks:", "socks4:", "socks5:"].includes(parsed.protocol);
  } catch {
    return false;
  }
}

/** Look of a ConfirmActionButton part drawn with the Button primitive. */
type ButtonLook = { variant: ButtonVariant; size?: ButtonSize; className?: string };

/**
 * Calm inline two-step confirmation guard for destructive actions (zero stray click data loss, zero window.confirm).
 * Trigger: `look` draws it as a Button; without `look` and `className` it is the quiet delete IconButton;
 * `className` alone is a TEMPORARY legacy path (plain caller-styled `<button>`): removed or narrowed to an explicit link look in R1-15c.
 * Confirm: always a Button drawn with `confirmLook`; `confirmClassName` was removed in R1-15b. The default is secondary sm plus
 * `text-[var(--err)]`, but that utility currently does NOT apply (button.css variant colours are unlayered and beat
 * `@layer utilities`), so the default confirm renders in `--fg` like Cancel. Data-loss guards pass
 * `confirmLook={{ variant: "danger", size: "sm" }}` (git discard, R1h S-1); fixing the default is R1-15c.
 */
export function ConfirmActionButton({
  children,
  confirmLabel = "确认删除",
  cancelLabel = "取消",
  ariaLabel,
  title,
  disabled,
  look,
  className,
  confirmLook = { variant: "secondary", size: "sm", className: "text-[var(--err)]" },
  onConfirm,
}: {
  children: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Accessible name of the trigger (required: the default trigger is an icon-only IconButton). */
  ariaLabel: string;
  title?: string;
  disabled?: boolean;
  look?: ButtonLook;
  className?: string;
  confirmLook?: ButtonLook;
  onConfirm: () => void | Promise<unknown>;
}) {
  const [armed, setArmed] = useState(false);
  const [pending, setPending] = useState(false);
  const [interacting, setInteracting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!armed || pending || interacting) return;
    const timer = setTimeout(() => {
      setArmed(false);
      requestAnimationFrame(() => triggerRef.current?.focus());
    }, 4500);
    return () => clearTimeout(timer);
  }, [armed, pending, interacting]);

  useEffect(() => {
    if (!armed) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setArmed(false);
        requestAnimationFrame(() => triggerRef.current?.focus());
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [armed]);

  const cancelArm = () => {
    setArmed(false);
    setActionError(null);
    requestAnimationFrame(() => triggerRef.current?.focus());
  };

  const handleConfirm = () => {
    if (pending) return;
    setActionError(null);
    try {
      const result = onConfirm();
      if (result && typeof (result as Promise<unknown>).then === "function") {
        setPending(true);
        void (result as Promise<unknown>)
          .then(() => {
            setPending(false);
            setArmed(false);
          })
          .catch((err: any) => {
            setPending(false);
            setActionError(err?.message || "操作失败");
          });
      } else {
        setArmed(false);
      }
    } catch (err: any) {
      setActionError(err?.message || "操作失败");
    }
  };

  if (armed) {
    return (
      <span
        className="crane-pop-in inline-flex flex-wrap items-center gap-1"
        role="group"
        aria-label={ariaLabel || confirmLabel}
        onFocus={() => setInteracting(true)}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) setInteracting(false);
        }}
        onPointerEnter={() => setInteracting(true)}
        onPointerLeave={() => setInteracting(false)}
      >
        <Button variant={confirmLook.variant} size={confirmLook.size} className={confirmLook.className}
          disabled={disabled || pending} onClick={handleConfirm}>
          {pending ? "处理中…" : confirmLabel}
        </Button>
        <Button ref={cancelRef} disabled={pending} onClick={cancelArm} size="sm" className="text-[var(--fg-2)]">
          {cancelLabel}
        </Button>
        {actionError && <span role="alert" className="text-[11px] text-[var(--err)]">{actionError}</span>}
      </span>
    );
  }

  const arm = () => {
    setActionError(null);
    setArmed(true);
    requestAnimationFrame(() => cancelRef.current?.focus());
  };
  const triggerProps = { ref: triggerRef, disabled, title, onClick: arm };
  if (look) {
    return <Button {...triggerProps} aria-label={ariaLabel} variant={look.variant} size={look.size} className={look.className}>{children}</Button>;
  }
  if (className !== undefined) {
    return <button type="button" {...triggerProps} aria-label={ariaLabel} className={className}>{children}</button>;
  }
  return (
    <IconButton {...triggerProps} aria-label={ariaLabel}
      className="h-7 w-7 min-w-7 p-0 text-[var(--fg-3)] hover:text-[var(--err)]">
      {children}
    </IconButton>
  );
}

function ToastCard({ toast, dock, lastAction }: {
  toast: ToastItem;
  dock: HTMLDivElement | null;
  lastAction: React.RefObject<PreviousAction | null>;
}) {
  const dismiss = useAppStore((s) => s.dismissToast);
  const cardRef = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<React.CSSProperties>();
  const [paused, setPaused] = useState(false);
  const Icon = TONE_ICON[toast.tone];
  const messageId = React.useId();

  const close = React.useCallback(() => {
    const card = cardRef.current;
    if (card?.contains(document.activeElement)) {
      const target = card.closest("footer")?.querySelector<HTMLButtonElement>(".crane-shell-foot-main")
        ?? document.getElementById("crane-nav-trigger");
      target?.focus({ preventScroll: true });
    }
    dismiss(toast.id);
  }, [dismiss, toast.id]);

  // Only the presentation moves. An action such as a room Undo has its own real deadline;
  // neither hovering it nor opening/closing the drawer may restart its clock.
  const held = paused && !toast.onAction;
  useEffect(() => setPaused(false), [dock, toast]);
  useEffect(() => {
    const ms = toast.durationMs ?? 4500;
    if (held || ms <= 0) return;
    const timer = setTimeout(close, ms);
    return () => clearTimeout(timer);
  }, [held, toast, close]);

  const gesture = useReceiptGesture(toast, lastAction);
  const activate = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (!gesture.accept(event) || !useAppStore.getState().toasts.includes(toast)) return;
    if (!dock && cardRef.current) {
      // Computed layout retains fractional CSS pixels and excludes the entry animation.
      const { width, height } = getComputedStyle(cardRef.current);
      setAnchor({ minHeight: height, minWidth: `min(100%, ${width})` });
    }
    toast.onAction?.();
    // The handler may already have exchanged this shortcut for in-place progress.
    if (useAppStore.getState().toasts.includes(toast)) dismiss(toast.id);
  };

  const card = (
    <div
      role="status"
      ref={cardRef}
      aria-atomic="true"
      data-tone={toast.tone}
      data-action={toast.actionLabel}
      className="crane-toast"
      style={dock ? undefined : anchor}
      onPointerEnter={() => setPaused(true)}
      onPointerLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setPaused(false);
      }}
    >
      <Icon aria-hidden={true} className="shrink-0" />
      <span id={messageId} title={dock ? toast.message : undefined} className="min-w-0 whitespace-normal break-words leading-snug">{toast.message}</span>
      {toast.actionLabel && toast.onAction && (
        <button
          type="button"
          aria-describedby={messageId}
          onPointerDown={gesture.onPointerDown}
          onPointerCancel={gesture.onPointerCancel}
          onClick={activate}
          className="shrink-0 rounded-full bg-[var(--accent)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--accent-fg)] hover:opacity-88"
        >
          {toast.actionLabel}
        </button>
      )}
      <button
        type="button"
        onClick={close}
        aria-label="关闭通知"
        aria-describedby={messageId}
        className="crane-banner-dismiss shrink-0"
      >
        <X />
      </button>
    </div>
  );
  return dock ? createPortal(card, dock) : card;
}

export function ToastStack({ drawerHost = null }: { drawerHost?: HTMLDivElement | null }) {
  const toasts = useAppStore((s) => s.toasts);
  const navigationOpen = useAppStore((s) => s.navigationOpen);
  const modalNavigation = useMediaQuery(DRAWER_QUERY) && navigationOpen;
  const lastAction = useRef<PreviousAction | null>(null);
  // Persistent receipts wait outside the focus trap; timed feedback belongs *inside* it.
  const visible = modalNavigation ? toasts.filter((toast) => toast.durationMs !== 0) : toasts;
  return (
    <div className="crane-toast-stack" aria-live="polite">
      {visible.map((toast) => (
        <ToastCard key={toast.id} toast={toast} dock={modalNavigation ? drawerHost : null} lastAction={lastAction} />
      ))}
    </div>
  );
}
