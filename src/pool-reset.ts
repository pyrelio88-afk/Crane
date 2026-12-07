/**
 * RB1：号池健康状态的恢复路径（BC-03 / BC-04）。
 * - 号池「重置」（`POST /api/pool/:pid/reset`、`POST /api/pool/reset`）同时作用于各角色的池和网关自己的共享池；
 *   网关的池原本没人能碰，401/403 禁用要一直等到 Core 重启。
 * - 用户主动保存插件账号凭证（重新登录，`onAccountSaved` reason "user"）时，像 ChatGPT 登录那样解除该账号的
 *   休息、鉴权禁用和「模型不支持」标记，并写回 `pool-<role>.json`，所以重启后也保持恢复。后台续期（reason "refresh"）不走这里。
 */
import type { AccountPool } from "./accounts.ts";
import { pluginCredKey } from "./pool-marks.ts";
import type { AccountConfig } from "./types.ts";

interface PoolOwners {
  agents: { values(): Iterable<{ pool: AccountPool }> };
  gateway?: { resetPools(match?: (cfg: AccountConfig) => boolean): void };
}

/** Reset the health of every slot of `poolProvider` (or all slots), in the role pools and the gateway's shared pools. */
export function resetPoolHealth(owner: PoolOwners, poolProvider?: string): void {
  const match = (cfg: AccountConfig) => !poolProvider || cfg.poolProvider === poolProvider;
  for (const a of owner.agents.values()) {
    if (!poolProvider) a.pool.reset();
    else for (const s of a.pool.slots) if (match(s.cfg)) a.pool.reset(s.cfg.id);
  }
  owner.gateway?.resetPools(poolProvider ? match : undefined);
}

/** The user saved credentials for plugin account `pluginId:handle`: lift its rests, disables and model marks everywhere (BC-04). */
export function liftPluginAccount(owner: PoolOwners, pluginId: string, handle: string): void {
  const key = `${pluginId}:${handle}`;
  const match = (cfg: AccountConfig) => pluginCredKey(cfg) === key;
  for (const a of owner.agents.values()) for (const s of a.pool.slots) if (match(s.cfg)) a.pool.reset(s.cfg.id);
  owner.gateway?.resetPools(match);
}
