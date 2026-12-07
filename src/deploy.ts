import { isIP } from "node:net";

export interface ServeNetworkRequest {
  lan?: boolean;
  host?: string;
  tls?: boolean;
  apiOnly?: boolean;
  publicUrl?: string;
  desktop?: boolean;
}
export interface ServeNetwork { host: string; tls: boolean; apiOnly: boolean; publicUrl?: string }

/** Only explicit interface addresses are accepted; hostnames can resolve differently after startup. */
export function parseBindHost(value: unknown): string {
  if (typeof value !== "string" || !value || /[\s/\\?#@]/.test(value))
    throw new Error("--host must be localhost, an IPv4 address, or an IPv6 address");
  if (value.toLowerCase() === "localhost") return "localhost";
  if (isIP(value)) return value;
  throw new Error("--host must be localhost, an IPv4 address, or an IPv6 address");
}

export function isLoopbackBindHost(host: string): boolean {
  return host.toLowerCase() === "localhost" || host === "::1" || /^127\./.test(host);
}

/** The shareable pairing URL is HTTPS-only, origin-only, and contains no credentials or data. */
export function parsePublicUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("--public-url must be an HTTPS origin, such as https://crane.example.com");
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("--public-url must be an HTTPS origin, such as https://crane.example.com"); }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
    throw new Error("--public-url must be a bare HTTPS origin (no path, query, fragment, username or password)");
  return `${url.origin}/`;
}

/**
 * Resolve listen and client-facing settings before anything binds a socket. A public VPS should
 * normally bind loopback behind a trusted HTTPS reverse proxy; direct non-loopback HTTP is refused
 * unless the user deliberately chooses the existing --lan warning path.
 */
export function resolveServeNetwork(request: ServeNetworkRequest): ServeNetwork {
  if (request.desktop && (request.host || request.publicUrl || request.apiOnly || (request.tls && !request.lan)))
    throw new Error("--desktop cannot be combined with --host, --public-url, --api-only, or --tls without --lan");
  if (request.lan && request.host) throw new Error("use either --lan or --host, not both");
  const host = request.lan ? "0.0.0.0" : request.host ? parseBindHost(request.host) : "127.0.0.1";
  const publicUrl = request.publicUrl === undefined ? undefined : parsePublicUrl(request.publicUrl);
  const tls = request.tls === true;
  if (publicUrl && !request.apiOnly)
    throw new Error("--public-url is for --api-only native clients; expose the legacy browser UI only if you intentionally choose that mode");
  if (!request.lan && request.host && !isLoopbackBindHost(host) && !tls)
    throw new Error("binding to a non-loopback address needs --tls; for a VPS, bind 127.0.0.1 behind a trusted HTTPS reverse proxy");
  if (publicUrl && tls)
    throw new Error("--public-url uses your reverse proxy's trusted HTTPS; do not pair it with Crane's self-signed --tls certificate");
  if (publicUrl && !isLoopbackBindHost(host))
    throw new Error("--public-url requires a loopback bind; terminate HTTPS at a reverse proxy on this host");
  return { host, tls, apiOnly: request.apiOnly === true, ...(publicUrl ? { publicUrl } : {}) };
}
