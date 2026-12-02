/**
 * RL1 复审 N-9 / 修复复审 R-1：号池槽位「配置了 1:1 专属代理、但本机读不到代理地址」时一律 fail closed。
 * 这是唯一的判定处：AccountPool.run、网关 /v1/*、`crane accounts test`（Crane.testAccounts）
 * 和 POST /api/pool/:id/test 的插件账号分支都调这里，被拦下的槽位按 config 失败处理，不向上游发任何请求。
 * 标记来源：vault.expand 给槽位写 `proxyUnavailable`；vault.view 给号池里的账号写同名字段。
 */
import { PROXY_UNAVAILABLE } from "./security/secret-store.ts";

/** The pool-slot flags this guard reads (a slot cfg from vault.expand, or an account row from vault.view). */
interface SlotGuardFlags {
  proxyUnavailable?: boolean;
  credentialLocked?: boolean;
}

/**
 * Why this slot must not be used at all, or undefined when it may be tried.
 * A locked credential store wins: that slot already fails as config with the clearer "sign in again" message.
 */
export function slotBlockedReason(slot: object | undefined): string | undefined {
  const flags = slot as SlotGuardFlags | undefined;
  if (!flags?.proxyUnavailable || flags.credentialLocked) return undefined;
  return PROXY_UNAVAILABLE;
}
