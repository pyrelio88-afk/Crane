// L0 叶子类型（R8-01，ADR-0008）：ego lite Space 记录与浏览器工具侧的窄端口。
// 只依赖本目录；不得 import ../types.ts 或任何实现模块（.dependency-cruiser.cjs `types-leaf-only`）。

export interface EgoSpace {
  key: string;               // "<roleId>/<sessionId>"
  name: string;              // Space name passed to taskSpace()
  spaceId?: number;
  pages: string[];
  url?: string;
  title?: string;
  handoff?: boolean;         // waiting for the user to act inside ego lite
  finished?: boolean;
  calls: number;
  updatedAt: string;
}

/**
 * 浏览器工具（ToolContext.ego.spaces）看到的 Space 窄端口：读当前 Space、记一次调用。
 * `EgoSpaces`（src/ego.ts）implements 它。
 */
export interface ToolEgoSpaces {
  get(key: string): EgoSpace | undefined;
  note(key: string, name: string, script: string, out: string): EgoSpace;
}
