export declare function decideMountProxy(input: { proxyConfigured: boolean; acquired?: { proxyServerUri?: string } | null; error?: unknown }):
  { action: "direct" } | { action: "proxy"; proxyServerUri: string } | { action: "block"; reason: string };
