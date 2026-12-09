import { statSync } from "node:fs";
import { BOT_ALLOW_RE, ROLE_ONLY_RE } from "./vault-pins.ts";
import { isContextWindow } from "./context-window.ts";
import { purposeFieldsValid } from "./pool-purpose.ts";

/** providers.json 的形状校验与按文件签名复用解析结果；从 vault.ts 拆出，ProviderVault 是唯一调用方。 */

/** inode、大小、mtime、ctime（纳秒）；文件不在为 "-"。这里的写入都是原子改名，签名不变即内容不变。 */
export function fileSig(...files: string[]): string {
  return files.map((f) => { try { const st = statSync(f, { bigint: true }); return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`; } catch { return "-"; } }).join("|");
}

/** 签名不变时复用上次读到的值（只读共享，调用方不得修改）；签名 "-"（文件不在）不缓存。 */
export class FileMemo<T> {
  private m?: { sig: string; value: T };
  get(sig: string, load: () => T): T {
    if (this.m?.sig === sig) return this.m.value;
    const value = load();
    if (sig !== "-") this.m = { sig, value };
    return value;
  }
  clear(): void { this.m = undefined; }
}

/** vault.ts 与 routing.ts（L2）里的规则由调用方传入，本文件只依赖 L0/L1。 */
export interface VaultShapeRules {
  idRe: RegExp; pickModes: readonly string[]; affinityModes: readonly string[];
  checkBase: (url: string) => unknown; modelMapErrors: (v: unknown) => unknown[]; rateWindowErrors: (v: unknown) => unknown[];
}

/** providers.json 解析后的整份数据是否合法；checkBase 对非法地址抛错（同样视为不合法）。 */
export function vaultShapeOk(d: any, r: VaultShapeRules): boolean {
  const ids = new Set<string>(), keys = new Set<string>();
  if (d?.version !== 1 || !Array.isArray(d.providers)) return false;
  for (const p of d.providers) {
    if (!p || typeof p.id !== "string" || !r.idRe.test(p.id) || ids.has(p.id)
      || typeof p.name !== "string" || typeof p.baseUrl !== "string" || !["openai", "anthropic", "openai-responses"].includes(p.protocol)
      || (p.apiKeyAuth !== undefined && !["x-api-key", "bearer", "api-key"].includes(p.apiKeyAuth))
      || typeof p.enabled !== "boolean" || !r.pickModes.includes(p.mode)
      || !Array.isArray(p.models) || p.models.some((m: any) => typeof m !== "string") || !Array.isArray(p.keys)
      || (p.defaultModel !== undefined && typeof p.defaultModel !== "string")
      || (p.owner !== undefined && typeof p.owner !== "string")
      || (p.autoCooldown !== undefined && typeof p.autoCooldown !== "boolean")
      || (p.useFirst !== undefined && typeof p.useFirst !== "boolean")
      || (p.noStandIn !== undefined && typeof p.noStandIn !== "boolean")
      || (p.maxImages !== undefined && !(Number.isInteger(p.maxImages) && p.maxImages >= 0 && p.maxImages <= 64))
      || (p.contextWindow !== undefined && !isContextWindow(p.contextWindow))
      || (p.autoDisableAfter !== undefined && !(Number.isInteger(p.autoDisableAfter) && p.autoDisableAfter >= 2 && p.autoDisableAfter <= 20))
      || (p.modelMap !== undefined && r.modelMapErrors(p.modelMap).length > 0)
      || (p.rateWindows !== undefined && r.rateWindowErrors(p.rateWindows).length > 0)
      || (p.proxiesRedacted !== undefined && (!Array.isArray(p.proxiesRedacted) || p.proxiesRedacted.some((x: any) => typeof x !== "string")))
      || (p.proxyBindings !== undefined && (!p.proxyBindings || typeof p.proxyBindings !== "object" || Array.isArray(p.proxyBindings)))
      || (p.tags !== undefined && (!Array.isArray(p.tags) || p.tags.length > 16 || p.tags.some((x: any) => typeof x !== "string")))
      || (p.affinity !== undefined && !r.affinityModes.includes(p.affinity))
      || (p.botAllow !== undefined && (!Array.isArray(p.botAllow) || p.botAllow.length > 256 || p.botAllow.some((x: any) => typeof x !== "string" || !BOT_ALLOW_RE.test(x)))) || !purposeFieldsValid(p) || p.purposeNote === "migrated-bot-profile") return false;
    r.checkBase(p.baseUrl);
    ids.add(p.id);
    if (p.accounts !== undefined && (!Array.isArray(p.accounts) || p.accounts.some((a: any) =>
      !a || typeof a.id !== "string" || !a.id || typeof a.name !== "string" || typeof a.enabled !== "boolean"
      || (a.plan !== undefined && typeof a.plan !== "string")
      || (a.header !== undefined && (typeof a.header !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/i.test(a.header)))
      || (a.value !== undefined && typeof a.value !== "string")
      || (a.agent !== undefined && typeof a.agent !== "string")
      || (a.ref !== undefined && typeof a.ref !== "string")
      || (a.alias !== undefined && typeof a.alias !== "string")
      || (a.chatgpt !== undefined && (typeof a.chatgpt !== "string" || !/^cg[a-z0-9]{4,40}$/.test(a.chatgpt)))
      || (a.plugin !== undefined && (!a.plugin || typeof a.plugin !== "object" || typeof a.plugin.id !== "string" || !a.plugin.id || typeof a.plugin.handle !== "string" || !/^ph_[0-9a-f]{12,40}$/.test(a.plugin.handle) || (a.plugin.fp !== undefined && typeof a.plugin.fp !== "string")))
      || (a.weight !== undefined && !(typeof a.weight === "number" && Number.isFinite(a.weight) && a.weight >= 1 && a.weight <= 100))
      || (a.expiresAt !== undefined && typeof a.expiresAt !== "string")
      || (a.note !== undefined && typeof a.note !== "string")
      || (a.only !== undefined && (typeof a.only !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(a.only)))))) return false;
    for (const k of p.keys) {
      if (!k || typeof k.id !== "string" || !k.id || keys.has(k.id) || typeof k.name !== "string"
        || typeof k.fp !== "string" || typeof k.hint !== "string" || typeof k.enabled !== "boolean"
        || (k.weight !== undefined && !(typeof k.weight === "number" && Number.isFinite(k.weight) && k.weight >= 1 && k.weight <= 100))
        || (k.models !== undefined && (!Array.isArray(k.models) || k.models.some((m: any) => typeof m !== "string")))
        || (k.expiresAt !== undefined && typeof k.expiresAt !== "string")
        || (k.note !== undefined && typeof k.note !== "string")
        || (k.only !== undefined && (typeof k.only !== "string" || !ROLE_ONLY_RE.test(k.only)))) return false;
      keys.add(k.id);
    }
  }
  return true;
}
