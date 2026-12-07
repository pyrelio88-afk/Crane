// 工作区路径边界（R8-01，ADR-0008）：从 tools/index.ts 移出，让 evidence/zotero 等工具能静态 import，
// 不再为绕开 tools/index.ts ↔ 子工具的环而在调用时动态 import("./index.ts")。
import { lstatSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ToolContext } from "../types.ts";

/** Resolve a path inside the role's workspace; refuse anything that escapes it. */
export function safePath(ctx: Pick<ToolContext, "workspace">, p: unknown): string {
  if (typeof p !== "string" || !p || p.includes("\0")) throw new Error("path is required and must not contain NUL");
  const root = resolve(ctx.workspace);
  const abs = resolve(root, p);
  const rel = relative(root, abs);
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) || (process.platform === "win32" && rel.includes(":")))
    throw new Error(`path escapes workspace: ${p}`);
  let current = root;
  for (const part of rel.split(sep).filter(Boolean)) {
    current = join(current, part);
    const entry = lstatSync(current, { throwIfNoEntry: false });
    if (!entry) break;
    // Links can alias denied paths or escape through Windows junctions.
    if (entry.isSymbolicLink()) throw new Error(`path escapes workspace through a symbolic link: ${p}`);
  }
  return abs;
}
