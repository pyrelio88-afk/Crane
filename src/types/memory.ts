// L0 叶子类型（R8-01，ADR-0008）：记忆相关的纯类型与工具侧窄端口。
// 只依赖本目录；不得 import ../types.ts 或任何实现模块（.dependency-cruiser.cjs `types-leaf-only`）。

/** 记忆写入来源的隔离维度：Code 会话写的与 Bot 对话写的互不可见。 */
export type MemoryOrigin = "code" | "bot";

/** 一条记忆写入的可信运行时坐标（由运行时填写，模型无法伪造）。 */
export type MemorySource = { sessionId: string; turn: number; origin?: MemoryOrigin };

/** 一条事实记忆；被同 key 的新写入取代时带 supersededAt。 */
export type MemoryFact = { key: string; note: string; recordedAt: number; source?: MemorySource; supersededAt?: number };

/**
 * 工具上下文（ToolContext.memory）看到的记忆窄端口：只暴露工具真正用到的成员。
 * `Memory`（src/memory.ts）implements 它，工具层因此不必依赖记忆的存储实现。
 */
export interface ToolMemory {
  readonly dir: string;
  readonly roleId: string;
  remember(note: string): void;
  rememberFact(key: string, note: string, source?: MemorySource): MemoryFact;
  fact(key: string, at?: number): MemoryFact | undefined;
}
