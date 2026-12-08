/**
 * 统一号池 S1–S4：账号「用途」（Code 或 Bot）。纯类型与纯函数（L0），存储与运行时各处据此把两边隔开。
 * - 渠道（VaultProvider）与 CLI 账号（ProviderInstance）各带一个 purpose，只在创建或迁移时写一次，之后任何修改都 409。
 * - 没有 purpose 的老条目按 Code 处理（启动迁移会补上）；Bot 网页登录账号天生是 Bot，不带这个字段。
 * - 取凭据的每个口子都要说明是谁在取：默认身份是 Code，Bot 必须显式声明，所以新加的调用方默认拿不到 Bot 的渠道。
 */

export type PoolPurpose = "code" | "bot";
/** Who is taking a credential: a Code role / the local gateway, a Bot, or the 「测试连接」 probe (never joins a pool). */
export type PoolConsumer = PoolPurpose | "probe";
export type PurposeNote = "migrated" | "migrated-conflict" | "migrated-bot-profile";

const PURPOSE_NOTES: readonly PurposeNote[] = ["migrated", "migrated-conflict", "migrated-bot-profile"];

export const PURPOSE_LOCKED_MESSAGE = "用途创建后不能修改；要换到另一边，请删除后重新添加";

const isPurpose = (x: unknown): x is PoolPurpose => x === "code" || x === "bot";

/** The purpose a stored entry runs under: unset (written before purposes existed) counts as Code. */
export const purposeOf = (x: { purpose?: PoolPurpose } | undefined): PoolPurpose => x?.purpose === "bot" ? "bot" : "code";

/** Read-side check of the purpose fields on a stored channel or CLI account (unset is fine; anything else must be exact). */
export function purposeFieldsValid(x: { purpose?: unknown; purposeSince?: unknown; purposeNote?: unknown }): boolean {
  return (x.purpose === undefined || isPurpose(x.purpose))
    && (x.purposeSince === undefined || (typeof x.purposeSince === "number" && Number.isFinite(x.purposeSince)))
    && (x.purposeNote === undefined || PURPOSE_NOTES.includes(x.purposeNote as PurposeNote));
}

/** 409: a patch tried to change (or even restate) a purpose. The text is the same everywhere the UI shows it. */
export function purposeLockedError(): Error & { status: number; code: string } {
  return Object.assign(new Error(PURPOSE_LOCKED_MESSAGE), { status: 409, code: "purpose_locked" });
}

/** A patch object that names any purpose field is refused before anything else is checked. */
export function assertNoPurposeInPatch(patch: unknown): void {
  if (patch && typeof patch === "object" && ["purpose", "purposeSince", "purposeNote"].some((k) => Object.hasOwn(patch, k))) throw purposeLockedError();
}

/** Creation over HTTP: the user must pick a side. */
export function requirePurpose(x: unknown): PoolPurpose {
  if (isPurpose(x)) return x;
  throw Object.assign(new Error("请选择用途：code（给 Code 用）或 bot（给 Bot 用）；选定后不能修改"), { status: 400, code: "purpose_required" });
}

/** Optional purpose on a store-level create: a wrong value is refused, unset stays unset (the store writes "code"). */
export function optionalPurpose(x: unknown): PoolPurpose | undefined {
  if (x === undefined) return undefined;
  return requirePurpose(x);
}

/** The fields a freshly created entry carries. */
export const purposeStamp = (purpose: PoolPurpose | undefined, now = Date.now()) => ({ purpose: purpose ?? "code", purposeSince: now });

/** A credential of the other side was asked for: never a silent fallback. */
export function crossPurposeError(kind: "channel" | "cli", label: string, owner: PoolPurpose): Error & { status: number; code: string } {
  const what = kind === "channel" ? `渠道「${label}」` : `CLI 账号「${label}」`;
  const text = owner === "bot"
    ? `${what}是 Bot 专用，Code 不能使用。要给 Code 用，请以「Code」用途重新添加。`
    : `${what}归 Code 使用，Bot 不能使用。要给 Bot 用，请以「Bot」用途重新添加。`;
  return Object.assign(new Error(text), { status: 403, code: "purpose_mismatch" });
}

/** The purpose fields of a stored record, exactly as stored (load paths copy only these, never a guessed value). */
export function storedPurposeFields(x: { purpose?: unknown; purposeSince?: unknown; purposeNote?: unknown }): { purpose?: PoolPurpose; purposeSince?: number; purposeNote?: PurposeNote } {
  return {
    ...(isPurpose(x.purpose) ? { purpose: x.purpose } : {}),
    ...(typeof x.purposeSince === "number" && Number.isFinite(x.purposeSince) ? { purposeSince: x.purposeSince } : {}),
    ...(PURPOSE_NOTES.includes(x.purposeNote as PurposeNote) ? { purposeNote: x.purposeNote as PurposeNote } : {}),
  };
}

/**
 * The purpose a channel created over HTTP / the CLI gets: the user's pick, required. A role's own channel (owner set)
 * is always Code's, so it may leave the purpose out (and may not say "bot").
 */
export function creationPurpose(input: { owner?: unknown; purpose?: unknown } | null | undefined): PoolPurpose {
  if (typeof input?.owner === "string" && input.owner) {
    if (optionalPurpose(input.purpose) === "bot") throw Object.assign(new Error("角色专属渠道只能是 Code 用途"), { status: 400 });
    return "code";
  }
  return requirePurpose(input?.purpose);
}
