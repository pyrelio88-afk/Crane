/**
 * BX-S04 (iter-1203 server fixes): `crane serve` shuts down gracefully on SIGTERM / SIGINT (and SIGBREAK on Windows).
 *
 * The first signal runs the same shutdown() as POST /api/shutdown — turns are aborted (which kills each bash tool's process
 * group), bash background jobs and terminal process groups are stopped, channels and the HTTP server close — and the
 * process then exits through the caller's onShutdown. A second signal, or shutdown taking longer than FORCE_AFTER_MS,
 * exits at once (the process 'exit' hooks still SIGKILL any remembered background process group).
 *
 * The desktop shell going away counts as such a signal (CRANE_DESKTOP_PARENT_PID, see watchParent): a shell that was
 * killed outright (`kill -9`, a crash) has no chance to stop its Core, so the Core notices on its own and stops.
 */
const FORCE_AFTER_MS = 8000;
const PARENT_POLL_MS = 1000;

interface ParentWatch {
  /** The shell's pid, as it handed it over (CRANE_DESKTOP_PARENT_PID). */
  parentPid: number;
  /** The pipe the shell holds open for the Core's whole life; end/close = the shell is gone. Omitted when stdin is a TTY. */
  stdin?: NodeJS.ReadableStream | null;
  /** Current parent pid (Unix re-parents an orphan, so it changes when the shell dies). */
  ppid?: () => number;
  /** Whether a pid is alive (Windows keeps the old ppid, so the shell's own pid is probed too). */
  alive?: (pid: number) => boolean;
  pollMs?: number;
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException)?.code === "EPERM"; }
}

/**
 * Call `onGone(reason)` once when the desktop shell that started this Core is gone: its stdin pipe ended, this
 * process was re-parented, or the shell's pid no longer exists. Returns a function that stops watching.
 */
export function watchParent(onGone: (reason: string) => void, w: ParentWatch): () => void {
  let done = false;
  const fire = (reason: string) => { if (!done) { done = true; stop(); onGone(reason); } };
  const ppid = w.ppid ?? (() => process.ppid);
  const alive = w.alive ?? pidAlive;
  const startPpid = ppid();
  const onEnd = () => fire("desktop shell closed its pipe");
  const stdin = w.stdin;
  if (stdin) {
    stdin.on("end", onEnd);
    stdin.on("close", onEnd);
    stdin.on("error", onEnd);
    stdin.on("data", () => {}); // nothing is ever written; reading keeps 'end' coming
    stdin.resume?.();
  }
  const timer = setInterval(() => {
    if (w.parentPid > 0 && startPpid === w.parentPid && ppid() !== w.parentPid) fire("desktop shell exited (re-parented)");
    else if (w.parentPid > 0 && !alive(w.parentPid)) fire("desktop shell exited");
  }, w.pollMs ?? PARENT_POLL_MS);
  timer.unref?.();
  function stop() {
    clearInterval(timer);
    if (stdin) { stdin.off("end", onEnd); stdin.off("close", onEnd); stdin.off("error", onEnd); }
  }
  return stop;
}

export function installShutdownSignals(shutdown: () => Promise<void>, exit: (code: number) => void = (code) => process.exit(code)): () => void {
  const signals: NodeJS.Signals[] = process.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK"] : ["SIGINT", "SIGTERM"];
  let started = false;
  const onSignal = (signal: string) => {
    if (started) { console.error(`Crane: ${signal} again — exiting now.`); exit(1); return; }
    started = true;
    console.log(`Crane: ${signal} received — shutting down (send it again to exit at once).`);
    setTimeout(() => { console.error("Crane: shutdown is taking too long — exiting now."); exit(1); }, FORCE_AFTER_MS).unref();
    shutdown().then(() => exit(0), (error) => { console.error(`Crane: shutdown failed: ${(error as Error)?.message ?? error}`); exit(1); });
  };
  for (const s of signals) process.on(s, onSignal);
  // The desktop shell's pid; scrubbed at once so nothing Core starts inherits it.
  const parentPid = Number(process.env.CRANE_DESKTOP_PARENT_PID);
  delete process.env.CRANE_DESKTOP_PARENT_PID;
  const unwatch = Number.isInteger(parentPid) && parentPid > 0
    ? watchParent((reason) => onSignal(reason), { parentPid, stdin: process.stdin.isTTY ? null : process.stdin })
    : () => {};
  return () => { unwatch(); for (const s of signals) process.off(s, onSignal); };
}
