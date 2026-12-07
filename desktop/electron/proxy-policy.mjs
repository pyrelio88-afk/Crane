/**
 * Fail-closed proxy decision for Bot views and Bot-pool login windows (BotArk one-account-one-IP rule).
 * A configured proxy that cannot be acquired means: do not load the page at all, never fall back to the real IP.
 * Plain JS so the Electron main process and core tests share one implementation.
 * @param {{ proxyConfigured: boolean, acquired?: { proxyServerUri?: string } | null, error?: unknown }} input
 * @returns {{ action: "direct" } | { action: "proxy", proxyServerUri: string } | { action: "block", reason: string }}
 */
export function decideMountProxy(input) {
  if (!input.proxyConfigured) return { action: "direct" };
  if (input.acquired?.proxyServerUri && !input.error) return { action: "proxy", proxyServerUri: input.acquired.proxyServerUri };
  return { action: "block", reason: "代理不可用，已断开（不会用本机真实 IP 连接）" };
}
