/** Small JSON-over-HTTP helper shared by the channel adapters. Tokens never appear in errors. */
import { RateLimited } from "./types.ts";

export class PlatformError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.name = "PlatformError"; this.status = status; }
}

/** Remove anything that looks like the token from a message before it is shown or logged. */
export function scrub(text: string, secret?: string): string {
  let s = String(text);
  if (secret) s = s.split(secret).join("***");
  return s.replace(/bot\d+:[\w-]{20,}/g, "bot***").slice(0, 300);
}

export async function callJson(url: string, init: { method?: string; headers?: Record<string, string>; body?: unknown; signal?: AbortSignal; secret?: string }): Promise<any> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: { ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...init.headers },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: init.signal ?? AbortSignal.timeout(65_000),
    });
  } catch (e) {
    if ((e as Error)?.name === "AbortError" && init.signal?.aborted) throw e;
    throw new PlatformError(0, scrub(`network: ${(e as Error)?.message ?? e}`, init.secret));
  }
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (res.status === 429) {
    const after = Number(data?.parameters?.retry_after ?? data?.retry_after ?? res.headers.get("retry-after") ?? 1);
    throw new RateLimited(Math.ceil((after < 100 ? after * 1000 : after)));
  }
  if (!res.ok) throw new PlatformError(res.status, scrub(data?.description ?? data?.message ?? data?.msg ?? `HTTP ${res.status}`, init.secret));
  return data;
}
