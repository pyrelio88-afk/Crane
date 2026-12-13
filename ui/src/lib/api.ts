const TOKEN_STORAGE_KEY = "crane_token";
const DEVICE_CHALLENGE = 'Bearer realm="Crane Core"';
let localSessionRequest: Promise<string | null> | null = null;

export function extractPairCodeFromLocation(): string {
  try {
    const hash = window.location.hash || "";
    const pairMatch = /[#&?]pair=([^&]+)/.exec(hash);
    if (pairMatch) return decodeURIComponent(pairMatch[1]);
    const qMatch = /[?&]pair=([^&]+)/.exec(window.location.search || "");
    if (qMatch) return decodeURIComponent(qMatch[1]);
    return "";
  } catch {
    return "";
  }
}

export function getStoredToken(): string {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

export function setStoredToken(token: string): void {
  try {
    if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token);
    else localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {}
}

export async function redeemPairCode(code: string, deviceName?: string): Promise<string> {
  const res = await fetch("/api/pair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: code.trim(), name: deviceName || navigator.userAgent.slice(0, 40) }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.token) {
    throw new Error(data?.error || `Pairing failed (${res.status})`);
  }
  setStoredToken(data.token);
  if (window.location.hash.includes("pair=")) {
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  }
  return data.token as string;
}

export function isLocalLoopbackHost(): boolean {
  if (typeof window === "undefined") return false;
  const h = (window.location.hostname || "").toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
}

export function bootstrapLocalSession(): Promise<string | null> {
  if (!isLocalLoopbackHost()) return Promise.resolve(null);
  if (!localSessionRequest) {
    const previous = getStoredToken();
    localSessionRequest = requestLocalSession(previous).finally(() => { localSessionRequest = null; });
  }
  return localSessionRequest;
}

async function requestLocalSession(previous: string): Promise<string | null> {
  try {
    const res = await fetch("/api/local-session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (data?.token && typeof data.token === "string") {
      const current = getStoredToken();
      if (current !== previous) return current || null;
      setStoredToken(data.token);
      return data.token;
    }
    return null;
  } catch {
    return null;
  }
}

export class ApiError extends Error {
  status: number;
  payload?: any;
  constructor(status: number, message: string, payload?: any) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.payload = payload;
  }
}

async function fetchWithSession(path: string, init: RequestInit, once = false): Promise<Response> {
  const token = getStoredToken();
  const headers = new Headers(init.headers);
  const explicitAuth = headers.has("authorization");
  if (token && !explicitAuth) headers.set("authorization", `Bearer ${token}`);
  if (init.body && typeof init.body === "string" && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const url = path.startsWith("/api/") ? path : `/api${path.startsWith("/") ? "" : "/"}${path}`;
  const res = await fetch(url, { ...init, headers });
  if (once || res.status !== 401 || explicitAuth || !isLocalLoopbackHost() || init.signal?.aborted
      || (init.body != null && typeof init.body !== "string")) return res;

  // Core rejects this request before routing it, so replaying the same JSON cannot repeat a mutation.
  if (res.headers.get("www-authenticate") !== DEVICE_CHALLENGE) return res;
  init.signal?.throwIfAborted();
  const stored = getStoredToken();
  const refreshed = stored && stored !== token ? stored : await bootstrapLocalSession();
  init.signal?.throwIfAborted();
  if (!refreshed) return res;
  const retryHeaders = new Headers(headers);
  retryHeaders.set("authorization", `Bearer ${refreshed}`);
  return fetch(url, { ...init, headers: retryHeaders });
}

export async function apiFetch<T = any>(path: string, init: RequestInit = {}, policy?: "once-200"): Promise<T> {
  const once = policy === "once-200";
  const res = await fetchWithSession(path, once ? { ...init, cache: "no-store", redirect: "error" } : init, once);
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok || (once && res.status !== 200)) {
    throw new ApiError(res.status, data?.error || `HTTP ${res.status}`, data);
  }
  return data as T;
}

export interface SseFrame {
  event?: string;
  data: any;
  id?: string;
}

/** Stream POST SSE responses cleanly without EventSource limitations. */
export async function streamPostSSE(
  path: string,
  body: unknown,
  onEvent: (frame: SseFrame) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetchWithSession(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    throw new ApiError(res.status, err?.error || `HTTP ${res.status}`, err);
  }
  if (!res.body) return;
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let eventName = "";
  let dataLines: string[] = [];
  let eventId = "";

  const flush = () => {
    if (!dataLines.length && !eventName) return;
    const raw = dataLines.join("\n");
    let parsed: any = raw;
    try { parsed = JSON.parse(raw); } catch {}
    onEvent({ ...(eventName ? { event: eventName } : {}), ...(eventId ? { id: eventId } : {}), data: parsed });
    eventName = "";
    dataLines = [];
    eventId = "";
  };

  const parseLine = (line: string) => {
    if (line === "") flush();
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
    else if (line.startsWith("event:")) eventName = line.slice(6).trim();
    else if (line.startsWith("id:")) eventId = line.slice(3).trim();
  };
  const consume = (complete: boolean) => {
    let idx: number;
    while ((idx = buf.search(/\r\n|\n|\r/)) >= 0) {
      if (!complete && buf[idx] === "\r" && idx === buf.length - 1) break;
      parseLine(buf.slice(0, idx));
      buf = buf.slice(idx + (buf[idx] === "\r" && buf[idx + 1] === "\n" ? 2 : 1));
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      consume(false);
    }
    buf += dec.decode();
    consume(true);
    if (buf) parseLine(buf);
    flush();
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export interface CraneEventFrame {
  type: string;
  at?: number;
  [key: string]: any;
}

export interface SessionEventCursor {
  id: number;
  epoch?: string;
}

export async function syncSessionTimeline<Event extends { id: number }>(
  sessionPath: string,
  cursor: SessionEventCursor,
  apply: (events: Event[], cursor: SessionEventCursor, replace: boolean) => void,
  signal: AbortSignal,
): Promise<{ cursor: SessionEventCursor; running: boolean }> {
  let next = cursor;
  let replace = false;
  for (;;) {
    const params = new URLSearchParams({ stream: "0", since: String(next.id), limit: "150" });
    if (next.epoch) params.set("epoch", next.epoch);
    let page: { events: Event[]; running: boolean; epoch?: string; hasMore?: boolean };
    try {
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
      page = await apiFetch(`${sessionPath}/events?${params}`, { signal: requestSignal });
    } catch (error) {
      if (!replace && error instanceof ApiError && error.status === 409 && error.payload?.error === "cursor_reset") {
        next = { id: 0 };
        replace = true;
        continue;
      }
      throw error;
    }
    signal.throwIfAborted();
    if (!Array.isArray(page?.events) || typeof page.running !== "boolean"
        || (next.epoch && next.epoch !== page.epoch)) {
      throw new Error("Invalid session event page");
    }
    let id = next.id;
    for (const event of page.events) {
      if (!Number.isSafeInteger(event?.id) || event.id <= id) throw new Error("Invalid session event order");
      id = event.id;
    }
    if (page.hasMore && id === next.id) throw new Error("Session event page made no progress");
    next = { id, epoch: page.epoch };
    apply(page.events, next, replace);
    replace = false;
    if (!page.hasMore) return { cursor: next, running: page.running };
  }
}

/**
 * Connect to any Crane authenticated SSE GET endpoint (`/api/events`, `/api/rooms/:id/events`,
 * `/api/terminals/:id/events`) by minting a single-use `?ticket=` via `POST /api/tickets`.
 */
export function connectTicketSSE(
  path: string | ((signal: AbortSignal) => string | Promise<string>),
  onEvent: (ev: CraneEventFrame) => void,
  onStatus?: (status: "connecting" | "open" | "closed") => void,
): () => void {
  let disposed = false;
  let es: EventSource | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let backoffMs = 1000;
  const controller = new AbortController();
  const doc = typeof document !== "undefined" ? document : undefined;
  const win = typeof window !== "undefined" ? window : undefined;

  const scheduleReconnect = () => {
    if (disposed || timer) return;
    onStatus?.("closed");
    timer = setTimeout(() => {
      timer = null;
      void open();
    }, backoffMs);
    backoffMs = Math.min(10_000, Math.round(backoffMs * 1.6));
  };

  const reconnectNow = () => {
    if (disposed || !timer) return;
    clearTimeout(timer);
    timer = null;
    backoffMs = 1000;
    void open();
  };

  const onVisibilityChange = () => {
    if (doc?.visibilityState === "visible") reconnectNow();
  };
  const onOnline = () => {
    reconnectNow();
  };
  doc?.addEventListener("visibilitychange", onVisibilityChange);
  win?.addEventListener("online", onOnline);

  const open = async () => {
    if (disposed) return;
    onStatus?.("connecting");
    try {
      if (typeof EventSource === "undefined") {
        onStatus?.("closed");
        return;
      }
      const targetPath = typeof path === "function" ? await path(controller.signal) : path;
      if (disposed) return;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
      const result = await apiFetch<{ ticket: string }>("/api/tickets", { method: "POST", signal });
      if (disposed) return;
      if (!result?.ticket) {
        scheduleReconnect();
        return;
      }
      const base = targetPath.startsWith("/api/") ? targetPath : `/api${targetPath.startsWith("/") ? "" : "/"}${targetPath}`;
      const joiner = base.includes("?") ? "&" : "?";
      const source = new EventSource(`${base}${joiner}ticket=${encodeURIComponent(result.ticket)}`);
      es = source;
      source.onopen = () => {
        if (disposed || es !== source) return;
        backoffMs = 1000;
        onStatus?.("open");
      };
      source.onmessage = (msg) => {
        if (disposed || es !== source) return;
        try {
          const parsed = JSON.parse(msg.data) as CraneEventFrame;
          if (parsed && typeof parsed.type === "string") onEvent(parsed);
        } catch {}
      };
      source.onerror = () => {
        if (disposed || es !== source) return;
        source.close();
        es = null;
        scheduleReconnect();
      };
    } catch {
      scheduleReconnect();
    }
  };

  void open();

  return () => {
    disposed = true;
    controller.abort();
    doc?.removeEventListener("visibilitychange", onVisibilityChange);
    win?.removeEventListener("online", onOnline);
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (es) es.close();
    es = null;
  };
}

export function connectEventBus(
  onEvent: (ev: CraneEventFrame) => void,
  onStatus?: (status: "connecting" | "open" | "closed") => void,
): () => void {
  return connectTicketSSE("/api/events", onEvent, onStatus);
}
