/**
 * 统一号池 S5 的 HTTP 处理（server.ts 只做路由）：
 * - GET  /api/pool/entries                 只读统一索引 + 还没确认的迁移提示（pool-registry.ts 的白名单字段，不含 Key、代理、身份）
 * - POST /api/pool/notices/<key>/ack       「知道了」：这条提示以后不再返回
 */
import type { Crane } from "./engine.ts";
import { ackPurposeNotice, pendingPurposeNotices } from "./pool-purpose-migration.ts";
import { buildPoolIndex } from "./pool-registry.ts";

type IndexOwner = Pick<Crane, "home" | "userHome" | "vault" | "providerInstances" | "botAccounts" | "botRuntimeCredentials" | "bots" | "agents" | "gateway" | "audit">;

export function poolIndexRoute(crane: IndexOwner, m: string, parts: string[], by: string): { status: number; body: unknown } | undefined {
  if (m === "GET" && parts[1] === "entries" && !parts[2]) {
    const gw = crane.gateway.status();
    const entries = buildPoolIndex({
      channels: crane.vault.list().map((provider) => {
        const v = crane.vault.view(provider);
        return { provider, retired: Boolean(v.retired), locked: v.keys.some((k) => k.credential === "locked") };
      }),
      instances: crane.providerInstances.list(),
      botAccounts: crane.botAccounts.list(),
      bots: crane.bots.list(),
      roles: [...crane.agents.values()].map((a) => a.role as typeof a.role & { poolBindings?: string[] }),
      gateway: { enabled: gw.enabled, supports: (p) => crane.gateway.supportsProvider(p) },
      hasBotKey: (id) => crane.botRuntimeCredentials.hasApiKey(id),
      userHome: crane.userHome,
    });
    return { status: 200, body: { entries, notices: pendingPurposeNotices(crane.home) } };
  }
  if (m === "POST" && parts[1] === "notices" && parts[2] && parts[3] === "ack" && !parts[4]) {
    let key = parts[2];
    try { key = decodeURIComponent(key); } catch { return { status: 404, body: { error: "没有这条提示" } }; }
    if (!ackPurposeNotice(crane.home, key)) return { status: 404, body: { error: "没有这条提示" } };
    crane.audit.append("pool_purpose_notice_acked", { key, by });
    return { status: 200, body: { ok: true } };
  }
  return undefined;
}
