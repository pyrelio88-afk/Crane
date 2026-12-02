/**
 * Checks for the fields a Bot PATCH may change (pure; bots.ts applies them).
 * - 名称：去掉首尾空白后不能为空、不超过 120 字（与侧栏重命名输入框的 maxLength 一致），且不能与另一个 Bot 重名
 *   （忽略大小写与首尾空白；已归档的 Bot 也算，恢复后不会出现两个同名）。名字不变时不查重，导入留下的旧重名不受影响。
 * - 预算：只保留有限、非负的上限；其余是 400。null / {} 去掉预算。
 */
import type { RoleConfig } from "./types.ts";

const BOT_NAME_MAX = 120;

const fold = (name: string) => name.trim().normalize("NFKC").toLocaleLowerCase();

/** The name a rename stores, or a 400 (empty / too long) or 409 (another Bot already has it). */
export function validBotName(raw: unknown, current: string, others: Iterable<{ name: string }>): string {
  const bad = (message: string, status: number) => Object.assign(new Error(message), { status });
  if (typeof raw !== "string" || !raw.trim()) throw bad("Bot 名称不能为空", 400);
  const name = raw.trim();
  if ([...name].length > BOT_NAME_MAX) throw bad(`Bot 名称不能超过 ${BOT_NAME_MAX} 个字`, 400);
  if (name === current) return name;
  for (const other of others) if (fold(other.name) === fold(name)) throw bad(`已有名为「${other.name}」的 Bot，请换一个名称`, 409);
  return name;
}

/** A Bot budget: only finite, non-negative limits are kept; anything else is a 400. null / {} removes it. */
export function validateBotBudget(input: unknown): RoleConfig["budget"] {
  if (input === null) return undefined;
  if (typeof input !== "object" || Array.isArray(input)) throw Object.assign(new Error("budget must be an object"), { status: 400 });
  const out: NonNullable<RoleConfig["budget"]> = {};
  for (const key of ["daily", "monthly", "dailyTokens", "monthlyTokens"] as const) {
    const value = (input as Record<string, unknown>)[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw Object.assign(new Error(`budget.${key} must be a non-negative number`), { status: 400 });
    out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}
