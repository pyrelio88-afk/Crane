import { request as httpRequest, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { Readable } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { dialViaHttpUpstream, dialViaSocks5, parseProxyUrl } from "./local-proxy-bridge.ts";

/**
 * A9 / R6-08a: one request through one Code-pool slot's own dedicated proxy (HTTP CONNECT, HTTPS CONNECT,
 * SOCKS5, SOCKS5h; user:pass supported). Zero dependencies: the tunnel reuses the dialers of
 * local-proxy-bridge.ts, then plain node:http (and node:tls for https targets) runs over that socket.
 *
 * Fail-closed: there is no fallback. If the proxy cannot be reached or refuses the tunnel, the promise
 * rejects with a connect-style error (cause.code = "ECONNREFUSED"-like, never a reset), so the caller
 * treats it as "never sent" and the request never leaves through the machine's real IP.
 * The request headers are passed through exactly as given (no User-Agent or header rewriting);
 * the proxy's own credentials only ever travel to the proxy, never to the target.
 */
interface ProxiedInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

/** Error thrown when the dedicated proxy is unusable. Its message never contains the proxy's user:password. */
export class ProxyTunnelError extends Error {
  constructor(message: string, code = "PROXY_TUNNEL_FAILED") {
    super(message);
    this.name = "ProxyTunnelError";
    (this as any).cause = { code };
  }
}

function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  return reason instanceof Error ? reason : Object.assign(new Error("aborted"), { name: "AbortError" });
}

async function openTunnel(proxyUrl: string, host: string, port: number, signal?: AbortSignal): Promise<Socket> {
  if (signal?.aborted) throw abortError(signal);
  let proxy;
  try { proxy = parseProxyUrl(proxyUrl); } catch { throw new ProxyTunnelError("专属代理地址无效，已拒绝直连"); }
  const dial = proxy.protocol === "socks5" || proxy.protocol === "socks5h"
    ? dialViaSocks5(proxy, host, port, proxy.protocol === "socks5h")
    : dialViaHttpUpstream(proxy, host, port);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortError(signal));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const { upstream, extraHead } = await Promise.race([dial, aborted]);
    if (extraHead.length) upstream.unshift(extraHead);
    return upstream;
  } catch (e: any) {
    // A dial that finishes after the abort must not leak its socket.
    dial.then(({ upstream }) => { if (signal?.aborted) upstream.destroy(); }, () => {});
    if (signal?.aborted) throw abortError(signal);
    const detail = String(e?.message ?? e).replace(/\/\/[^/@\s]*@/g, "//");
    throw new ProxyTunnelError(`专属代理不可用（${detail.slice(0, 160)}），已拒绝直连`, e?.code === "ENOTFOUND" ? "ENOTFOUND" : "ECONNREFUSED");
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

function decoded(res: IncomingMessage): Readable {
  const enc = String(res.headers["content-encoding"] ?? "").trim().toLowerCase();
  if (enc === "gzip" || enc === "x-gzip") return res.pipe(createGunzip());
  if (enc === "deflate") return res.pipe(createInflate());
  if (enc === "br") return res.pipe(createBrotliDecompress());
  return res;
}

function toHeaders(res: IncomingMessage): Headers {
  const h = new Headers();
  const raw = res.rawHeaders;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    // fetch() hands back decoded bodies; keep that contract for the proxied path too.
    if (/^content-(encoding|length)$/i.test(raw[i]) && res.headers["content-encoding"]) continue;
    try { h.append(raw[i], raw[i + 1]); } catch {}
  }
  return h;
}

/** fetch()-shaped request through `proxyUrl`. Resolves with a WHATWG Response whose body streams. */
export async function proxiedFetch(url: string, init: ProxiedInit, proxyUrl: string): Promise<Response> {
  const target = new URL(url);
  if (target.protocol !== "http:" && target.protocol !== "https:") throw new TypeError(`unsupported URL protocol ${target.protocol}`);
  const secure = target.protocol === "https:";
  const host = target.hostname.replace(/^\[|\]$/g, "");
  const port = Number(target.port || (secure ? 443 : 80));
  const tunnel = await openTunnel(proxyUrl, host, port, init.signal);
  let socket: Socket = tunnel;
  if (secure) {
    socket = tlsConnect({ socket: tunnel, servername: /^[\d.]+$|:/.test(host) ? undefined : host, ALPNProtocols: ["http/1.1"] });
    let onTlsAbort: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        if (init.signal?.aborted) { reject(abortError(init.signal)); return; }
        onTlsAbort = () => reject(abortError(init.signal));
        init.signal?.addEventListener("abort", onTlsAbort, { once: true });
        socket.once("secureConnect", () => resolve());
        socket.once("error", reject);
      });
    } catch (e: any) {
      socket.destroy();
      if (init.signal?.aborted) throw abortError(init.signal);
      // TLS failed inside the tunnel: the request was never sent.
      throw Object.assign(new Error(`TLS via dedicated proxy failed: ${e?.message ?? e}`), { cause: { code: e?.code ?? "ERR_TLS" } });
    } finally {
      if (onTlsAbort) init.signal?.removeEventListener("abort", onTlsAbort);
    }
  }
  const body = init.body === undefined ? undefined : Buffer.from(init.body, "utf8");
  return await new Promise<Response>((resolve, reject) => {
    const req = httpRequest({
      host, port, method: init.method, path: `${target.pathname}${target.search}`,
      headers: { host: target.host, ...init.headers, ...(body ? { "content-length": String(body.length) } : {}) }, // Host as fetch() sends it
      // No `agent` option: with any agent node:http ignores createConnection and dials host:port directly.
      createConnection: () => socket, ...(init.signal ? { signal: init.signal } : {}),
    }, (res) => {
      const status = res.statusCode ?? 502;
      const nullBody = status === 204 || status === 304 || init.method === "HEAD";
      resolve(new Response(nullBody ? null : (Readable.toWeb(decoded(res)) as unknown as ReadableStream), {
        status, statusText: res.statusMessage ?? "", headers: toHeaders(res),
      }));
    });
    req.on("error", (e: any) => {
      socket.destroy();
      reject(init.signal?.aborted ? abortError(init.signal) : Object.assign(new Error(e?.message ?? "request failed"), { cause: { code: e?.code ?? "ECONNRESET" } }));
    });
    if (body) req.write(body);
    req.end();
  });
}
