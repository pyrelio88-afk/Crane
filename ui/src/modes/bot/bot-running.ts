import { apiFetch } from "../../lib/api.ts";
import { BOT_RUNNING_EVENT, type BotRunningDetail } from "../../lib/nav-slots.ts";

// The shell outlives a chat panel. Retain only active scope identities, never messages or animation state.
// A new POST owns a distinct object even when a retry reuses the delivery id.
type Run = { botId: string; sessionId?: string; requestId?: string; local: boolean; read?: AbortController };
const active = new Map<string, Run>();
const key = (botId: string, sessionId?: string) => JSON.stringify([botId, sessionId]);

export function announceBotRunning(botId: string, running: boolean, sessionId?: string) {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<BotRunningDetail>(BOT_RUNNING_EVENT, {
      detail: { botId, ...(sessionId ? { sessionId } : {}), running },
    }));
  }
}

function publish(run: Run, running: boolean) {
  const id = key(run.botId, run.sessionId);
  active.get(id)?.read?.abort();
  if (running) active.set(id, run);
  else active.delete(id);
  announceBotRunning(run.botId, running, run.sessionId);
}

// A truncated stream is not evidence that Core stopped. Check only that scope, once,
// and retain the last known state if disconnected. A reconnect can reconcile it.
async function recheck(run: Run) {
  // A ready frame may race a pre-disconnect read. Replace it rather than dropping the reconnect.
  run.read?.abort();
  const read = new AbortController();
  run.read = read;
  const { botId, sessionId } = run;
  const query = sessionId ? "?sessionId=" + encodeURIComponent(sessionId) : "";
  const result = await apiFetch<{ running?: boolean }>(`/api/bots/${encodeURIComponent(botId)}/deliveries${query}`,
    { signal: AbortSignal.any([read.signal, AbortSignal.timeout(15_000)]), cache: "no-store" }).catch(() => null);
  if (run.read !== read || read.signal.aborted) return;
  run.read = undefined;
  if (active.get(key(botId, sessionId)) === run && result?.running === false) publish(run, false);
}

export function activeLocalRequest(botId: string, sessionId?: string) {
  const run = active.get(key(botId, sessionId));
  return run?.local ? run.requestId : undefined;
}

export function beginBotRun(botId: string, requestId: string, sessionId?: string) {
  const run: Run = { botId, sessionId, requestId, local: true };
  publish(run, true);
  return (terminal: boolean) => {
    if (!run.local || active.get(key(botId, sessionId)) !== run) return;
    if (terminal) publish(run, false);
    else {
      run.local = false;
      void recheck(run);
    }
  };
}

// Only a current, successful history read may seed a run. A panel's initial false or
// its unmount says nothing about the work, and an older read cannot retire a newer POST.
export function captureBotRun(botId: string, sessionId?: string) {
  const id = key(botId, sessionId);
  const snapshot = active.get(id);
  return (running: unknown) => {
    if (typeof running !== "boolean" || active.get(id) !== snapshot) return;
    if (snapshot?.local) {
      // Rehydrate the newly mounted header without giving an old read ownership.
      if (running) announceBotRunning(botId, true, sessionId);
      return;
    }
    publish({ botId, sessionId, local: false }, running);
  };
}

export function receiveBotRun(frame: Record<string, unknown>) {
  if (frame.type === "ready") {
    for (const run of active.values()) if (!run.local) void recheck(run);
    return;
  }
  const { botId, sessionId, running } = frame;
  if (frame.type !== "bots_updated" || typeof botId !== "string" || !botId || typeof running !== "boolean") return;
  if (sessionId !== undefined && (typeof sessionId !== "string" || !sessionId)) return;
  // Only Core frames for a Bot and this exact optional session are meaningful.
  captureBotRun(botId, sessionId)(running);
}

export function resetBotRuns() {
  for (const run of active.values()) run.read?.abort();
  active.clear();
}
