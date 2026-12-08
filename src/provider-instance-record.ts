/**
 * One stored CLI account record (`~/.crane/provider-instances.json`) read back into its clean shape. Split out of
 * provider-instances.ts (纯函数，无 I/O)。统一号池：用途字段不合法的记录返回 "held"——不归任何一边、不猜，
 * 由存储原样留在文件里（保存时写回），用户删除或重新添加。
 */
import { purposeFieldsValid, storedPurposeFields } from "./pool-purpose.ts";

export const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function normalizeTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const out: string[] = [];
  for (const t of tags) {
    if (typeof t !== "string") continue;
    const s = t.trim().slice(0, 64);
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

export function normalizeModels(models: unknown): string[] {
  if (!Array.isArray(models)) return [];
  const out: string[] = [];
  for (const m of models) {
    if (typeof m !== "string") continue;
    const s = m.trim().slice(0, 128);
    if (s && !out.includes(s)) out.push(s);
  }
  return out.slice(0, 200);
}

/** The clean record, "held" when its purpose fields are not valid, or undefined when it is not a record at all (skipped). */
export function readInstanceRecord(item: any) { // the shape is provider-instances.ts ProviderInstance minus activeLeases (no import back: no cycle)
  if (!item || typeof item !== "object" || typeof item.id !== "string" || !ID_RE.test(item.id)) return undefined;
  if (typeof item.agent !== "string" || !item.agent.trim()) return undefined;
  if (!purposeFieldsValid(item)) return "held" as const;
  return {
    id: item.id,
    agent: item.agent.trim(),
    displayName: typeof item.displayName === "string" && item.displayName.trim() ? item.displayName.trim().slice(0, 80) : item.id,
    enabled: item.enabled !== false,
    concurrencyLimit: Number.isInteger(item.concurrencyLimit) && item.concurrencyLimit >= 1 ? item.concurrencyLimit : 1,
    poolTags: normalizeTags(item.poolTags),
    ...(typeof item.binaryPath === "string" && item.binaryPath.trim() ? { binaryPath: item.binaryPath.trim() } : {}),
    ...(Array.isArray(item.args) ? { args: item.args.filter((a: any) => typeof a === "string") } : {}),
    ...(typeof item.profileDir === "string" && item.profileDir.trim() ? { profileDir: item.profileDir.trim() } : {}),
    ...(typeof item.sharedFromPrimary === "boolean" ? { sharedFromPrimary: item.sharedFromPrimary } : {}),
    ...(item.backend === "acp" || item.backend === "stream-json" ? { backend: item.backend } : {}),
    ...(typeof item.defaultModel === "string" && item.defaultModel.trim() ? { defaultModel: item.defaultModel.trim() } : {}),
    discoveredModels: normalizeModels(item.discoveredModels),
    authStatus: ["unknown", "signed_in", "signed_out", "auth_required", "not_installed"].includes(item.authStatus) ? item.authStatus : "unknown",
    ...(typeof item.plan === "string" && item.plan.trim() ? { plan: item.plan.trim().slice(0, 60) } : {}),
    ...(Array.isArray(item.quotaWindows) ? { quotaWindows: item.quotaWindows } : {}),
    ...(typeof item.cooldownUntil === "number" && Number.isFinite(item.cooldownUntil) ? { cooldownUntil: item.cooldownUntil } : {}),
    ...(typeof item.cooldownReason === "string" && item.cooldownReason ? { cooldownReason: item.cooldownReason.slice(0, 200) } : {}),
    ...(typeof item.lastProbedAt === "number" ? { lastProbedAt: item.lastProbedAt } : {}),
    ...(typeof item.lastUsedAt === "number" ? { lastUsedAt: item.lastUsedAt } : {}),
    ...(typeof item.lastError === "string" && item.lastError ? { lastError: item.lastError.slice(0, 400) } : {}),
    ...(item.importedFrom && typeof item.importedFrom === "object" ? { importedFrom: item.importedFrom } : {}), ...storedPurposeFields(item),
    createdAt: typeof item.createdAt === "number" ? item.createdAt : Date.now(),
    updatedAt: typeof item.updatedAt === "number" ? item.updatedAt : Date.now(),
  };
}
