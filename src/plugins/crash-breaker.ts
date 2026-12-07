/**
 * BX-P07: a plugin whose worker keeps crashing (process.exit, native crash, OOM, failing import) is not forked again on
 * every call. CRASH_LIMIT abnormal exits within CRASH_WINDOW_MS open the breaker for a cool-down that doubles each time
 * (30 s … 5 min); a call that completes closes it again. While open, calls fail fast with 503 `plugin_crashing`
 * (`config: true`, so the pool skips those accounts without resting or marking them).
 */
const CRASH_LIMIT = 3;
const CRASH_WINDOW_MS = 60_000;
const COOLDOWN_MS = 30_000;
const COOLDOWN_MAX_MS = 5 * 60_000;

export class CrashBreaker {
  private state = new Map<string, { at: number[]; strikes: number; until: number; why: string }>();

  /** A worker of this plugin exited without being asked to (or failed to load / stopped responding). */
  record(pluginId: string, why: string, now = Date.now()) {
    const c = this.state.get(pluginId) ?? { at: [], strikes: 0, until: 0, why };
    c.at = [...c.at.filter((t) => now - t < CRASH_WINDOW_MS), now];
    c.why = why;
    if (c.at.length >= CRASH_LIMIT) {
      c.strikes++;
      c.until = now + Math.min(COOLDOWN_MAX_MS, COOLDOWN_MS * 2 ** (c.strikes - 1));
      c.at = [];
    }
    this.state.set(pluginId, c);
  }

  /** Throws while the plugin is cooling down after repeated crashes. */
  assertClosed(pluginId: string, now = Date.now()) {
    const c = this.state.get(pluginId);
    if (!c || c.until <= now) return;
    throw Object.assign(new Error(`Plugin "${pluginId}" keeps crashing (${c.why}); not restarting it for ${Math.ceil((c.until - now) / 1000)}s`),
      { status: 503, code: "plugin_crashing", config: true });
  }

  /** A call completed: the plugin is healthy again. */
  clear(pluginId: string) { this.state.delete(pluginId); }
}
