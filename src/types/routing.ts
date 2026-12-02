// L0 叶子类型（R8-01，ADR-0008）：号池路由配置的纯类型（校验与计算仍在 src/routing.ts）。
// 只依赖本目录；不得 import ../types.ts 或任何实现模块（.dependency-cruiser.cjs `types-leaf-only`）。

export type AffinityMode = "auto" | "session" | "turn" | "off" | "strict";

export interface GroupRule {
  /** 命中时排到最前的成员（必须是本组成员之一）。 */
  use: string;
  /** 估算 token ≥ minTokens。 */
  minTokens?: number;
  /** 估算 token < maxTokens。 */
  maxTokens?: number;
  /** 这一轮带图（true）/ 不带图（false）。 */
  images?: boolean;
  /** 推理强度至少为这一级。 */
  effort?: "low" | "medium" | "high";
  /** 这一轮是压缩（true）/ 不是（false）。 */
  compaction?: boolean;
  /** 本机时间段 "HH:MM-HH:MM"（可跨午夜）。 */
  hours?: string;
  /** 星期 ["mon", …]。 */
  days?: string[];
}
export interface RouteGroup { name?: string; members: string[]; rules?: GroupRule[] }
export interface RoutingConfig { affinity?: AffinityMode; affinityMinutes?: number; groups?: Record<string, RouteGroup> }

/** Magpie-style time-of-day billing multiplier window (supports cross-midnight spans like "00:30-08:30"). */
export interface RateWindow { hours: string; days?: string[]; rate: number; label?: string }
