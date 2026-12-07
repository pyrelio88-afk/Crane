/**
 * iter-1203 P0-4：群聊成员的算力覆盖（RoomMeta.memberCompute）校验。
 * `{ roleId: selection | null }` → 解析后的选择（null 清除）。只接受角色成员；每个选择必须是这个角色自己能跑的
 * （角色的号池已经只含它钉住的凭据，P0-1），交集为空就拒绝，并写清是哪一层设置导致的——绝不静默换成别的 Key。
 */
import { parseExecutionSelection, type ExecutionSelection } from "./execution-selection.ts";

interface ComputeOwner {
  agents: { has(id: string): boolean };
  validateExecution(value: ExecutionSelection, roleId?: string): void;
}

export function checkMemberCompute(crane: ComputeOwner, raw: Record<string, unknown>, members: string[]): Record<string, ExecutionSelection | null> {
  const bad = (message: string) => Object.assign(new Error(message), { status: 400 });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad("memberCompute must be an object of member → selection");
  const out: Record<string, ExecutionSelection | null> = {};
  for (const [role, value] of Object.entries(raw)) {
    if (!members.includes(role)) throw bad(`「${role}」不是这个群聊的成员`);
    if (value === null) { out[role] = null; continue; }
    if (!crane.agents.has(role)) throw bad(`成员「${role}」是 Bot，用 Bot 自己的凭据来源设置算力`);
    const sel = parseExecutionSelection(value);
    if (!sel) { out[role] = null; continue; }
    try { crane.validateExecution(sel, role); }
    catch (e: any) {
      throw bad(`群聊里给「${role}」指定的算力不在这个角色允许使用的范围内（角色设置限定了渠道或 Key）：${String(e?.message ?? e).slice(0, 160)}`);
    }
    out[role] = sel;
  }
  return out;
}
