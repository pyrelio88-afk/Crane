/**
 * Last-resort guard for the Core process (B02).
 *
 * A stray async error (an unlistened 'error' event, a rejected promise nobody awaited) used to
 * take the whole Core down and every session with it. This guard logs and audits the error and
 * keeps serving. It does not swallow silently: every hit is printed to stderr and written to the
 * audit log, and a burst of errors (a crash loop) still exits non-zero so a supervisor restarts us.
 */
import { redactLogText } from "./security/redact.ts";

export interface CrashGuardOptions {
  /** Audit sink (crane.audit.append). */
  audit?: (kind: string, data: Record<string, unknown>) => void;
  log?: (msg: string) => void;
  /** More than this many errors inside `windowMs` exits the process with code 1. */
  maxErrors?: number;
  windowMs?: number;
  exit?: (code: number) => void;
}

export function crashHandlers(opts: CrashGuardOptions = {}) {
  const log = opts.log ?? ((m: string) => console.error(m));
  const maxErrors = opts.maxErrors ?? 20;
  const windowMs = opts.windowMs ?? 60_000;
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const hits: number[] = [];
  const handle = (kind: "uncaught_exception" | "unhandled_rejection") => (err: unknown) => {
    const e = err instanceof Error ? err : new Error(String(err));
    const now = Date.now();
    hits.push(now);
    while (hits.length && now - hits[0] > windowMs) hits.shift();
    log(`[crane] ${kind.replace("_", " ")} (Core keeps running): ${redactLogText(e.stack ?? e.message)}`);
    const code = (e as NodeJS.ErrnoException).code;
    try { opts.audit?.(`core_${kind}`, { message: redactLogText(e.message).slice(0, 300), code: typeof code === "string" ? redactLogText(code) : null }); } catch { /* audit must never re-throw here */ }
    if (hits.length > maxErrors) {
      log(`[crane] ${hits.length} unexpected errors within ${Math.round(windowMs / 1000)}s; exiting so the supervisor can restart Core.`);
      exit(1);
    }
  };
  return { onException: handle("uncaught_exception"), onRejection: handle("unhandled_rejection") };
}

export function installCrashGuard(opts: CrashGuardOptions = {}): () => void {
  const { onException, onRejection } = crashHandlers(opts);
  process.on("uncaughtException", onException);
  process.on("unhandledRejection", onRejection);
  return () => {
    process.off("uncaughtException", onException);
    process.off("unhandledRejection", onRejection);
  };
}
