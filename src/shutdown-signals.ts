/**
 * BX-S04 (iter-1203 server fixes): `crane serve` shuts down gracefully on SIGTERM / SIGINT (and SIGBREAK on Windows).
 *
 * The first signal runs the same shutdown() as POST /api/shutdown — turns are aborted (which kills each bash tool's process
 * group), bash background jobs and terminal process groups are stopped, channels and the HTTP server close — and the
 * process then exits through the caller's onShutdown. A second signal, or shutdown taking longer than FORCE_AFTER_MS,
 * exits at once (the process 'exit' hooks still SIGKILL any remembered background process group).
 */
const FORCE_AFTER_MS = 8000;

export function installShutdownSignals(shutdown: () => Promise<void>, exit: (code: number) => void = (code) => process.exit(code)): () => void {
  const signals: NodeJS.Signals[] = process.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK"] : ["SIGINT", "SIGTERM"];
  let started = false;
  const onSignal = (signal: NodeJS.Signals) => {
    if (started) { console.error(`Crane: ${signal} again — exiting now.`); exit(1); return; }
    started = true;
    console.log(`Crane: ${signal} received — shutting down (send it again to exit at once).`);
    setTimeout(() => { console.error("Crane: shutdown is taking too long — exiting now."); exit(1); }, FORCE_AFTER_MS).unref();
    shutdown().then(() => exit(0), (error) => { console.error(`Crane: shutdown failed: ${(error as Error)?.message ?? error}`); exit(1); });
  };
  for (const s of signals) process.on(s, onSignal);
  return () => { for (const s of signals) process.off(s, onSignal); };
}
