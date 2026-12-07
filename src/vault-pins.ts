/**
 * iter-1203 P0-1/P0-3：号池里「钉住凭据」与 Bot 放行用到的 id 形状和 `"prov#cred"` 拆分。纯函数，从 vault.ts 拆出。
 */
/** A Bot id as `botAllow` takes it (bot-compute BOT_ID_RE). */
export const BOT_ALLOW_RE = /^[a-zA-Z0-9][\w.-]{0,127}$/;
/** A role id as `only` takes it (VaultKey / VaultAccount). */
export const ROLE_ONLY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
/** A credential id a role, route group member or bot can pin: a key id (`k…`) or an account id. */
export const CREDENTIAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;

/** `"prov#cred"` → `{ use: "prov", credentials: ["cred"] }`; anything else unchanged (iter-1203 P0-1). */
export function splitPinnedUse(a: { use?: unknown; credentials?: unknown }): { use: unknown; credentials?: unknown } {
  if (typeof a.use !== "string" || !a.use.includes("#")) return { use: a.use, credentials: a.credentials };
  const cut = a.use.indexOf("#");
  const cred = a.use.slice(cut + 1);
  const extra = Array.isArray(a.credentials) ? a.credentials : [];
  return { use: a.use.slice(0, cut), credentials: [cred, ...extra] };
}

/** A group member `provider/model[#credential]` (iter-1203 P0-2; same shape as Magpie `provider/model#account`). */
interface GroupMember { providerId: string; model: string; credentialId?: string }

/** Split `provider/model#cred`. Not for `group/<id>` references. Model ids never contain `#` (bot-compute MODEL_ID_RE). */
export function parseMember(m: string): GroupMember {
  const hash = m.indexOf("#");
  const body = hash >= 0 ? m.slice(0, hash) : m;
  const cut = body.indexOf("/");
  return { providerId: body.slice(0, cut), model: body.slice(cut + 1), ...(hash >= 0 ? { credentialId: m.slice(hash + 1) } : {}) };
}

export function formatMember(r: GroupMember): string {
  return `${r.providerId}/${r.model}${r.credentialId ? `#${r.credentialId}` : ""}`;
}

/** Shape error of a `provider/model[#credential]` member (routing memberError, after the group/<id> case). */
export function pinnedMemberError(m: string): string | undefined {
  const { credentialId } = parseMember(m);
  const body = m.split("#")[0], i = body.indexOf("/");
  if (i <= 0 || i === body.length - 1) return `group member "${m}" must be provider/model, provider/model#credential or group/<id>`;
  if (credentialId !== undefined && !CREDENTIAL_ID_RE.test(credentialId)) return `group member "${m}" names an invalid credential id after "#"`;
  return undefined;
}
