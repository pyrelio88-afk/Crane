import type { IncomingMessage } from "node:http";
import { parseProxyUrl } from "./local-proxy-bridge.ts";

/**
 * The upstream proxy of a web Bot (or of its pool account) for the desktop shell, which hands it to the
 * system WebView's own proxy settings (WebView2 `--proxy-server` + its authentication event, macOS 14+
 * `WKWebsiteDataStore.proxyConfigurations` with `nw_proxy_config_set_username_and_password`, WebKitGTK's
 * per-session proxy settings + `authenticate`). No local relay: the WebView talks to the proxy itself.
 *
 * Only the desktop device may read it (the shell process, never the window page or a paired phone), only
 * from this computer, never from a browser context. The answer carries the proxy's own user name and
 * password, so it is never cached or logged (the password is registered with the redactor by the stores).
 */
export interface DesktopWebProxy {
  scheme: "http" | "https" | "socks5";
  host: string;
  port: number;
  username?: string;
  password?: string;
}

const LOOPBACK = /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1|::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/;

/** Whether `req` is the desktop shell itself: desktop device, loopback peer, no browser fetch metadata. */
export function isDesktopShellRequest(req: IncomingMessage, device: { desktop?: boolean } | null | undefined): boolean {
  if (!device?.desktop || !LOOPBACK.test(req.socket.remoteAddress ?? "")) return false;
  return req.headers.origin === undefined && !Object.keys(req.headers).some((h) => h.startsWith("sec-fetch-") || h === "x-forwarded-for" || h === "forwarded");
}

/** The WebView form of a stored proxy URL. socks5h is socks5: every WebView resolves names on the proxy side. */
export function toDesktopWebProxy(rawUrl: string): DesktopWebProxy {
  const p = parseProxyUrl(rawUrl);
  const host = p.host.replace(/^\[|\]$/g, "");
  if (!host || /[\s/@?#\\]/.test(host)) throw Object.assign(new Error("Invalid proxy host"), { status: 400 });
  return {
    scheme: p.protocol === "socks5h" ? "socks5" : p.protocol,
    host,
    port: p.port,
    ...(p.username !== undefined ? { username: p.username } : {}),
    ...(p.password !== undefined ? { password: p.password } : {}),
  };
}

/**
 * POST /api/bots/:id/desktop-proxy and POST /api/bot-accounts/:id/desktop-proxy.
 * Returns [status, body]; `rawUrl` is the stored proxy URL of that Bot / account (undefined = none).
 */
export function desktopWebProxyRoute(req: IncomingMessage, device: { desktop?: boolean } | null | undefined, rawUrl: string | null | undefined): [number, object] {
  if (!isDesktopShellRequest(req, device)) return [403, { error: "only the desktop app can read a Bot's proxy" }];
  if (!rawUrl) return [400, { error: "no dedicated proxy" }];
  try {
    return [200, { proxy: toDesktopWebProxy(rawUrl) }];
  } catch (e) {
    return [(e as { status?: number }).status ?? 400, { error: "invalid dedicated proxy" }];
  }
}
