import { BOT_ALLOW_RE, ROLE_ONLY_RE, splitPinnedUse } from "./vault-pins.ts";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { mergeVisionFlags, visionGuess } from "./vision.ts";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { writeJsonAtomic } from "./fs/atomic.ts";
import { keyFingerprint } from "./accounts.ts";
import { LOCKED_CREDENTIALS, SecretStoreError, readSecrets, writeSecrets } from "./security/secret-store.ts";
import { registerPoolSecrets } from "./security/redact.ts";
import { probeErrorText } from "./vendor-error.ts";
import { CONTEXT_WINDOW_RULE, isContextWindow } from "./context-window.ts";
import { assertNoPurposeInPatch, crossPurposeError, optionalPurpose, purposeFieldsValid, purposeLockedError, purposeOf, purposeStamp, type PoolConsumer, type PoolPurpose, type PurposeNote } from "./pool-purpose.ts";
import { getPreset, PRESETS } from "./providers/presets.ts";
import {
  AFFINITY_MODES, effectiveRateAt, parseBatchCredentials, parseProviderImportUri,
  planProxyPoolAssignment, redactProxyUrl, validateModelMap, validateProxyList, validateRateWindows,
} from "./routing.ts";
import type { AffinityMode, RateWindow } from "./types/routing.ts";

/**
 * 号池：用户自己的 API Key，按供应商收拢（思路参考 new-api 的渠道/多 Key，未复用代码）。
 *  - providers.json 只存元数据（名称、地址、模型、Key 的别名与指纹），0600。
 *  - secrets/keys.json 存 Key 原文，0600，从不经 API 返回。
 *  - 角色在 accounts 里写 { "id": "ds", "use": "<供应商 id>", "models": {...} }，加载时按启用的 Key 展开成多个账号，
 *    由角色自己的 AccountPool 轮换/冷却/禁用。每个角色仍是独立的池，只是 Key 统一在这里管理。
 */
export const LEGACY_GATEWAY_PRESETS = new Set(["magpie", "hark2api", "muse-local", "hark", "muse", "bothub"]); // 已停用（含已移除 Magpie 集成留下的）：照常加载可删，不发请求
export const RETIRED_GATEWAY_MESSAGE = "此旧版网关已停用，请配置直连渠道或原生订阅。";

function isLegacyGatewayPreset(preset?: string): boolean {
  return typeof preset === "string" && LEGACY_GATEWAY_PRESETS.has(preset.trim().toLowerCase());
}

/** 号池内部怎么在多个 Key / 账号之间分请求（路由策略）。 */
export type PickMode =
  | "rotate"   // 同级按权重随机轮换
  | "order"    // 按列表顺序：前一个冷却/失败才用下一个
  | "usage"    // 最少使用：成功回合最少的先用
  | "fast"     // 速度优先：最近成功且首字最快的先用
  | "drain"    // 用完再换：一直用上次成功的那个，它不可用才换；前面的恢复了也不切回
  | "smart"    // 智能：额度快照有余量的账号里，最先重置的先用；额度未知的保持原顺序
  | "pace"     // 到期前用完：剩余% ÷ 距重置小时数，最高的先用；额度未知的保持原顺序
  | "weight"   // 权重均衡：按各 Key/账号权重平滑分配（确定性加权均衡）
  | "cheap"    // 价格优先：当前有效费率/单价最低的先用（结合时段折扣率）
  | "expiring"; // 临期优先：最快到期/重置的 Key 或额度窗口先用
export const PICK_MODES: PickMode[] = ["rotate", "order", "usage", "fast", "drain", "smart", "pace", "weight", "cheap", "expiring"];
export interface VaultKey {
  id: string;
  name: string;          // 用户给的别名，界面只显示它
  fp: string;            // sha256 前缀，用来对上用量与状态
  hint: string;          // 末 4 位，帮用户认出是哪把 Key
  enabled: boolean;
  added: number;
  weight?: number;       // 1..100，默认 1
  models?: string[];     // 该 Key 允许/排除的模型 glob（!pattern 排除）
  expiresAt?: string;    // ISO 有效期时间
  note?: string;         // 备注
  /** 只给某个角色用（角色 id），与 VaultAccount.only 对称；未设置 = 用这个渠道的角色都能用。网关与 Bot 看不到限定了角色的 Key。 */
  only?: string;
}

export interface VaultProvider {
  id: string;
  name: string;
  preset?: string;
  protocol: "openai" | "anthropic" | "openai-responses";
  baseUrl: string;
  region?: string;
  enabled: boolean;
  mode: PickMode;        // rotate：同级轮换；order：按列表顺序；usage：最少使用；fast：首字最快 …
  keys: VaultKey[];
  /** 订阅账号（登录态在厂商/网关侧，这里只记寻址方式）。与 keys 并列，都可当角色账号用。 */
  accounts?: VaultAccount[];
  models: string[];      // 最近一次「测试/拉取模型」得到的列表
  defaultModel?: string;
  keyOptional?: boolean;
  apiKeyAuth?: "x-api-key" | "bearer" | "api-key";
  headers?: Record<string, string>;
  added: number;
  /** Unset: shared by every role (共享号池). A role id: that role's own provider (专属), no other role sees it. */
  owner?: string;
  checked?: { at: number; ok: boolean; ms?: number; error?: string };
  /** 额度快照里某账号窗口剩余 0 且重置时间在未来 → 让它休息到重置。默认关（快照可能误判）。 */
  autoCooldown?: boolean;
  /** 会话粘性（覆盖角色的 routing.affinity）：auto / session / turn / off / strict。未设置 = 跟随角色。 */
  affinity?: AffinityMode;
  /** UseFirst: 共享号池中优先排在普通厂商之前。 */
  useFirst?: boolean;
  /** NoStandIn: 不加入 use:"*" 通配兜底池，只允许显式绑定。 */
  noStandIn?: boolean;
  /** MaxImages: 单次请求最大允许携带的图片数，超出时跳过并故障转移。 */
  maxImages?: number;
  /** BL-16: this channel's context window in tokens (optional). Unset: guessed from the model name. */
  contextWindow?: number;
  /** 看图：按模型手动标记能否接收图片；未标记的模型按名字判断（vision.ts）。 */
  vision?: Record<string, boolean>;
  /** New API 连续失败自动停用阈值 (2..20)。 */
  autoDisableAfter?: number;
  /** New API / One API 模型名称映射表（请求模型 -> 上游实际模型）。 */
  modelMap?: Record<string, string>;
  /** 时段倍率/闲时折扣窗口。 */
  rateWindows?: RateWindow[];
  /** 脱敏后的代理地址列表（含账密的原地址仅存 secrets/keys.json）。 */
  proxiesRedacted?: string[];
  /** slotId -> proxy sha256 前缀的 1:1 粘性绑定。 */
  proxyBindings?: Record<string, string>;
  tags?: string[];
  keyChecks?: Record<string, { at: number; ok: boolean; ms?: number; error?: string }>;
  /** iter-1203 P0-3: Bots this channel is opened to, one by one (a channel whose purpose is "bot" only). Unset/empty = no Bot can use it. */
  botAllow?: string[];
  /** 统一号池：Code 或 Bot 专用（pool-purpose.ts），创建或迁移时写一次后锁定；未设置 = Code（启动迁移会补上）。 */
  purpose?: PoolPurpose; purposeSince?: number; purposeNote?: Exclude<PurposeNote, "migrated-bot-profile">;
}

interface VaultFile { version: 1; providers: VaultProvider[] }

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/;
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "p";
const badInput = (message: string) => Object.assign(new Error(message), { status: 400 });

/**
 * 订阅账号：没有可存的凭据——登录态在厂商或本机网关手里。
 * 这里只记「怎么把请求指到它」：网关用 header + value，留空则由网关自己挑。
 */
export interface VaultAccount {
  id: string;
  name: string;            // 用户给的别名，界面只显示它
  plan?: string;           // 订阅套餐（Team / Plus / Free…），仅展示
  header?: string;         // 高级 · 手动指定：账号路由请求头
  value?: string;          // 高级 · 手动指定：用户自己填的账号名
  /** 经厂商登录流加入的账号：agent（codex / claude …）。 */
  agent?: string;
  /** 本机 HMAC(agent, 身份) 前缀：能对上 discover() 的账号，不能反推身份。身份本身绝不落盘。 */
  ref?: string;
  /** 用户起的别名。 */
  alias?: string;
  /** 只给某个角色用（角色 id）；未设置 = 用这个厂商的角色都能用。 */
  only?: string;
  /** 原生「用 ChatGPT 登录」的账号 id（providers/chatgpt.ts）；令牌在 secrets/chatgpt.json，这里只有 id。 */
  chatgpt?: string;
  /** 原生插件鉴权账户（PluginHost 不透明句柄 ph_...，真实令牌仅保存在加密 secrets/plugin-accounts.json）。 */
  plugin?: { id: string; handle: string; fp?: string };
  enabled: boolean;
  added: number;
  weight?: number;
  expiresAt?: string;
  note?: string;
}
const PROXY_SECRET_PREFIX = "__proxies__:";
const proxySecretKey = (providerId: string) => `${PROXY_SECRET_PREFIX}${providerId}`;

export function baseAddress(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { throw badInput("baseUrl must be http(s)"); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || /\s/.test(value)) throw badInput("baseUrl must be http(s) without credentials");
  return value.trim().replace(/\/+$/, "");
}
interface KeyMetaInput { weight?: number; models?: string[]; expiresAt?: string; note?: string }
function validateKeyMeta(meta: KeyMetaInput) {
  if (meta.weight !== undefined && !(typeof meta.weight === "number" && Number.isFinite(meta.weight) && meta.weight >= 1 && meta.weight <= 100))
    throw badInput("key weight must be a number in [1, 100]");
  if (meta.models !== undefined && (!Array.isArray(meta.models) || meta.models.length > 64 || meta.models.some((m) => typeof m !== "string" || !m.trim() || /[\s\0]/.test(m))))
    throw badInput("key models must be a list of non-empty model patterns");
  if (meta.expiresAt !== undefined && (typeof meta.expiresAt !== "string" || !Number.isFinite(Date.parse(meta.expiresAt))))
    throw badInput("key expiresAt must be a valid ISO timestamp");
  if (meta.note !== undefined && (typeof meta.note !== "string" || meta.note.length > 120))
    throw badInput("key note must be a string of at most 120 characters");
}
function makeKey(value: string, name: string | undefined, count: number, meta: KeyMetaInput = {}): { key: VaultKey; value: string } {
  if (typeof value !== "string" || (name !== undefined && typeof name !== "string")) throw badInput("key and name must be strings");
  validateKeyMeta(meta);
  const v = value.trim();
  if (v.length < 8 || v.length > 16_384 || /\s/.test(v)) throw badInput("key looks wrong (too short or has spaces)");
  return {
    value: v,
    key: {
      id: `k${randomBytes(4).toString("hex")}`,
      name: (name?.trim() || `Key ${count + 1}`).slice(0, 40),
      fp: keyFingerprint(v),
      hint: v.slice(-4),
      enabled: true,
      added: Date.now(),
      ...(meta.weight !== undefined ? { weight: meta.weight } : {}),
      ...(meta.models?.length ? { models: meta.models.map((m) => m.trim()) } : {}),
      ...(meta.expiresAt ? { expiresAt: new Date(Date.parse(meta.expiresAt)).toISOString() } : {}),
      ...(meta.note?.trim() ? { note: meta.note.trim().slice(0, 120) } : {}),
    },
  };
}

const PROBE_MAX_BYTES = 1_000_000;
const PROBE_TIMEOUT = "超时（15 秒）";
const PROBE_INVALID = "模型列表响应无效，可手动填写模型";
class ModelProbeError extends Error {}

function probeIdentity(p: VaultProvider, k?: VaultKey, secret?: string): string {
  // Only connection/credential identity matters; display-name and model edits may stand.
  return JSON.stringify([p.id, p.added, p.baseUrl, p.protocol, p.preset, p.enabled, !!p.keyOptional, p.apiKeyAuth,
    Object.entries(p.headers ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    k ? [k.id, k.added, k.fp, k.enabled, secret ? keyFingerprint(secret) : null] : null]);
}

function parseProbeModels(bytes: Uint8Array, key?: string): string[] {
  let data: any;
  try { data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new ModelProbeError(PROBE_INVALID); }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new ModelProbeError(PROBE_INVALID);
  const fields = ["data", "models"].filter((field) => Object.hasOwn(data, field));
  if (!fields.length) throw new ModelProbeError(probeErrorText(data, key) ?? PROBE_INVALID);
  const validName = (value: unknown): value is string => typeof value === "string" && value.length > 0
    && value.length <= 256 && value.trim() === value && !/[\u0000-\u001f\u007f-\u009f]/.test(value)
    && (!key || !value.includes(key)); // A credential echo is not model metadata.
  const lists = fields.map((field) => {
    const list = data[field];
    if (!Array.isArray(list) || list.length > 500) throw new ModelProbeError(PROBE_INVALID);
    return list.map((model: any) => {
      if (!model || typeof model !== "object" || Array.isArray(model)
        || (!Object.hasOwn(model, "id") && !Object.hasOwn(model, "name"))
        || (Object.hasOwn(model, "id") && !validName(model.id))
        || (Object.hasOwn(model, "name") && !validName(model.name))) throw new ModelProbeError(PROBE_INVALID);
      return (model.id ?? model.name) as string;
    });
  });
  return lists[0]; // An explicitly empty list is a successful connection, not a default model.
}

async function fetchProbeModels(url: string, headers: Record<string, string>, key: string | undefined, fetchImpl: typeof fetch): Promise<string[]> {
  const controller = new AbortController();
  const expires = Date.now() + 15_000;
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new ModelProbeError(PROBE_TIMEOUT));
      controller.abort();
    }, 15_000);
  });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const read = async () => {
    const response = await fetchImpl(url, { method: "GET", headers, redirect: "error", signal: controller.signal });
    // Even a fetch implementation that ignores abort must not leave a late body open.
    if (controller.signal.aborted || Date.now() >= expires) {
      void response.body?.cancel().catch(() => {}); throw new ModelProbeError(PROBE_TIMEOUT);
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new ModelProbeError(`HTTP ${response.status}（模型列表请求失败）`);
    }
    if (!response.body) throw new ModelProbeError(PROBE_INVALID);
    reader = response.body.getReader();
    // Fixed storage also bounds overhead for tiny or empty stream chunks.
    const bytes = new Uint8Array(PROBE_MAX_BYTES);
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      // Continuously-ready streams must not starve the deadline timer.
      if (controller.signal.aborted || Date.now() >= expires) throw new ModelProbeError(PROBE_TIMEOUT);
      if (done) break;
      if (length + value.byteLength > PROBE_MAX_BYTES) throw new ModelProbeError("模型列表响应超过 1 MB，可手动填写模型");
      bytes.set(value, length); length += value.byteLength;
    }
    return parseProbeModels(bytes.subarray(0, length), key);
  };
  try { return await Promise.race([read(), deadline]); }
  finally {
    clearTimeout(timer!);
    controller.abort();
    // Cancellation is best-effort: a stalled cancel promise must not extend the deadline.
    if (reader) { void reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
}

export class ProviderVault {
  file: string;
  secretsFile: string;
  private readonly userHome?: string;
  constructor(home: string, opts: { userHome?: string } = {}) {
    this.file = join(home, "providers.json");
    this.secretsFile = join(home, "secrets", "keys.json");
    this.userHome = opts.userHome;
  }

  isRetiredGateway(provider: Pick<VaultProvider, "preset" | "baseUrl">): boolean {
    return isLegacyGatewayPreset(provider.preset);
  }

  private draft?: { data: VaultFile; dirty: boolean; secrets?: Record<string, string>; secretsDirty: boolean };

  /**
   * Parsed providers.json / decrypted keys.json, reused while the file is byte-for-byte the same one (inode, size, mtime and
   * ctime in ns; every write here is an atomic rename). Without it a "*" role or /api/pool re-read and re-decrypted the whole
   * store once per channel: O(N²) in the number of channels (300 channels: cold start 0.25 s → 2.9 s).
   */
  private memo?: { sig: string; data: VaultFile };
  private secretsMemo?: { sig: string; secrets: Record<string, string> };
  private static sig(...files: string[]): string {
    return files.map((f) => { try { const st = statSync(f, { bigint: true }); return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`; } catch { return "-"; } }).join("|");
  }

  /** The current store, shared and never to be modified: the draft, the memo, or a fresh read that becomes the memo. */
  private peek(): VaultFile {
    if (this.draft) return this.draft.data;
    const sig = ProviderVault.sig(this.file);
    if (this.memo?.sig === sig) return this.memo.data;
    const d = this.readFresh();
    if (sig !== "-") this.memo = { sig, data: d };
    return d;
  }
  /** A private copy the caller may change. */
  private read(): VaultFile { return structuredClone(this.peek()); }

  private readFresh(): VaultFile {
    let text: string;
    try { text = readFileSync(this.file, "utf8"); }
    catch (e: any) {
      if (e.code === "ENOENT") return { version: 1, providers: [] };
      throw new Error("Cannot read provider metadata; data was not changed");
    }
    try {
      const d = JSON.parse(text);
      const ids = new Set<string>(), keys = new Set<string>();
      if (d?.version !== 1 || !Array.isArray(d.providers)) throw new Error();
      for (const p of d.providers) {
        if (!p || typeof p.id !== "string" || !ID_RE.test(p.id) || ids.has(p.id)
          || typeof p.name !== "string" || typeof p.baseUrl !== "string" || !["openai", "anthropic", "openai-responses"].includes(p.protocol)
          || (p.apiKeyAuth !== undefined && !["x-api-key", "bearer", "api-key"].includes(p.apiKeyAuth))
          || typeof p.enabled !== "boolean" || !PICK_MODES.includes(p.mode)
          || !Array.isArray(p.models) || p.models.some((m: any) => typeof m !== "string") || !Array.isArray(p.keys)
          || (p.defaultModel !== undefined && typeof p.defaultModel !== "string")
          || (p.owner !== undefined && typeof p.owner !== "string")
          || (p.autoCooldown !== undefined && typeof p.autoCooldown !== "boolean")
          || (p.useFirst !== undefined && typeof p.useFirst !== "boolean")
          || (p.noStandIn !== undefined && typeof p.noStandIn !== "boolean")
          || (p.maxImages !== undefined && !(Number.isInteger(p.maxImages) && p.maxImages >= 0 && p.maxImages <= 64))
          || (p.contextWindow !== undefined && !isContextWindow(p.contextWindow))
          || (p.autoDisableAfter !== undefined && !(Number.isInteger(p.autoDisableAfter) && p.autoDisableAfter >= 2 && p.autoDisableAfter <= 20))
          || (p.modelMap !== undefined && validateModelMap(p.modelMap).length > 0)
          || (p.rateWindows !== undefined && validateRateWindows(p.rateWindows).length > 0)
          || (p.proxiesRedacted !== undefined && (!Array.isArray(p.proxiesRedacted) || p.proxiesRedacted.some((x: any) => typeof x !== "string")))
          || (p.proxyBindings !== undefined && (!p.proxyBindings || typeof p.proxyBindings !== "object" || Array.isArray(p.proxyBindings)))
          || (p.tags !== undefined && (!Array.isArray(p.tags) || p.tags.length > 16 || p.tags.some((x: any) => typeof x !== "string")))
          || (p.affinity !== undefined && !AFFINITY_MODES.includes(p.affinity))
          || (p.botAllow !== undefined && (!Array.isArray(p.botAllow) || p.botAllow.length > 256 || p.botAllow.some((x: any) => typeof x !== "string" || !BOT_ALLOW_RE.test(x)))) || !purposeFieldsValid(p) || p.purposeNote === "migrated-bot-profile") throw new Error();
        baseAddress(p.baseUrl);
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
          || (a.only !== undefined && (typeof a.only !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(a.only)))))) throw new Error();
        for (const k of p.keys) {
          if (!k || typeof k.id !== "string" || !k.id || keys.has(k.id) || typeof k.name !== "string"
            || typeof k.fp !== "string" || typeof k.hint !== "string" || typeof k.enabled !== "boolean"
            || (k.weight !== undefined && !(typeof k.weight === "number" && Number.isFinite(k.weight) && k.weight >= 1 && k.weight <= 100))
            || (k.models !== undefined && (!Array.isArray(k.models) || k.models.some((m: any) => typeof m !== "string")))
            || (k.expiresAt !== undefined && typeof k.expiresAt !== "string")
            || (k.note !== undefined && typeof k.note !== "string")
            || (k.only !== undefined && (typeof k.only !== "string" || !ROLE_ONLY_RE.test(k.only)))) throw new Error();
          keys.add(k.id);
        }
      }
      return d;
    } catch { throw new Error(`Invalid provider metadata in ${this.file}; data was not changed`); }
  }
  private write(d: VaultFile) {
    if (this.draft) { this.draft.data = JSON.parse(JSON.stringify(d)); this.draft.dirty = true; return; }
    this.memo = undefined; mkdirSync(join(this.file, ".."), { recursive: true }); writeJsonAtomic(this.file, d);
  }
  /** The decrypted keys, shared and never to be modified (read paths); mutableSecrets() for a copy to change and write back. */
  private secrets(): Readonly<Record<string, string>> {
    if (this.draft) { const s = (this.draft.secrets ??= readSecrets(this.secretsFile)); registerPoolSecrets(s); return s; }
    const sig = ProviderVault.sig(this.secretsFile, join(dirname(this.secretsFile), "master.key"));
    if (this.secretsMemo?.sig !== sig) { const s = readSecrets(this.secretsFile); registerPoolSecrets(s); this.secretsMemo = { sig, secrets: s }; }
    return this.secretsMemo.secrets;
  }
  private mutableSecrets(): Record<string, string> { return { ...this.secrets() }; }
  /** Read paths keep working when the store cannot be decrypted here; writes still refuse to replace it. */
  private readableSecrets(): { secrets: Readonly<Record<string, string>>; locked: boolean } {
    try { return { secrets: this.secrets(), locked: false }; }
    catch (e) {
      if (e instanceof SecretStoreError) return { secrets: {}, locked: true };
      throw e;
    }
  }
  private writeSecrets(s: Record<string, string>) {
    registerPoolSecrets(s); // a new or changed key is redacted from the moment it is saved (BC-22)
    if (this.draft) { this.draft.secrets = { ...s }; this.draft.secretsDirty = true; return; }
    this.secretsMemo = undefined; writeSecrets(this.secretsFile, s);
  }

  /** Synchronous, memory-only candidate. Validate roles and busy guards before commit. */
  prepare<T>(edit: (vault: ProviderVault) => T) {
    const vault = new ProviderVault(join(this.file, ".."), { userHome: this.userHome });
    vault.draft = { data: this.read(), dirty: false, secretsDirty: false };
    const result = edit(vault);
    let committed = false;
    return { vault, result, commit: (related: { path: string; raw: unknown }[] = []) => {
      if (committed) throw new Error("pool candidate already committed");
      committed = true;
      const draft = vault.draft!;
      const writes = [...(draft.dirty ? [{ path: this.file, raw: draft.data }] : []), ...related];
      const staged: { path: string; temp: string; backup?: string; replaced: boolean }[] = [];
      let oldSecrets: Record<string, string> | undefined;
      let secretsWritten = false, persisted = false;
      try {
        // Stage every destination before replacing anything, including an owned role binding.
        for (const { path, raw } of writes) {
          mkdirSync(join(path, ".."), { recursive: true });
          const suffix = `.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
          const entry = { path, temp: path + suffix, backup: existsSync(path) ? path + suffix + ".bak" : undefined, replaced: false };
          staged.push(entry);
          if (entry.backup) writeFileSync(entry.backup, readFileSync(path), { flag: "wx", mode: 0o600 });
          writeFileSync(entry.temp, JSON.stringify(raw, null, 2) + "\n", { flag: "wx", mode: 0o600 });
        }
        if (draft.secretsDirty) {
          oldSecrets = this.mutableSecrets();
          this.writeSecrets(draft.secrets!); // deletion remains fail-closed: credentials first
          secretsWritten = true;
        }
        for (const entry of staged) { renameSync(entry.temp, entry.path); entry.replaced = true; }
        persisted = true;
      } catch (error) {
        const failures: unknown[] = [error];
        for (const entry of staged.toReversed()) if (entry.replaced) {
          try {
            if (entry.backup) renameSync(entry.backup, entry.path); else unlinkSync(entry.path);
            entry.replaced = false;
          } catch (e) { failures.push(e); }
        }
        // Remove new credentials on failure, but NEVER resurrect a deleted secret.
        if (secretsWritten && oldSecrets && Object.keys(draft.secrets!).some((k) => !Object.hasOwn(oldSecrets!, k))) {
          try { this.writeSecrets(Object.fromEntries(Object.entries(oldSecrets).filter(([k]) => Object.hasOwn(draft.secrets!, k)))); }
          catch (e) { failures.push(e); }
        }
        if (failures.length > 1) throw new AggregateError(failures, "Pool persistence and rollback failed");
        throw error;
      } finally {
        for (const entry of staged) {
          // Preserve recovery bytes if rollback itself failed.
          for (const file of [entry.temp, ...(persisted || !entry.replaced ? [entry.backup] : [])])
            if (file && existsSync(file)) unlinkSync(file);
        }
      }
    } };
  }

  list(): VaultProvider[] { return this.read().providers; }
  get(id: string): VaultProvider | undefined { const p = this.peek().providers.find((x) => x.id === id); return p && structuredClone(p); } // copy one channel, not the whole store (per-channel callers)
  secret(keyId: string): string | undefined { return this.secrets()[keyId]; }

  private readProxies(id: string, s: Readonly<Record<string, string>> = this.secrets()): string[] {
    const raw = s[proxySecretKey(id)];
    if (!raw) return [];
    try { const parsed = JSON.parse(raw); return Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : []; }
    catch { return []; }
  }

  private syncProxies(p: VaultProvider, s: Record<string, string>, rawProxies?: string[]) {
    const list = rawProxies ?? this.readProxies(p.id, s);
    if (!list.length) {
      delete s[proxySecretKey(p.id)];
      delete p.proxiesRedacted;
      delete p.proxyBindings;
      return;
    }
    const clean = [...new Set(list.map((x) => x.trim()).filter(Boolean))];
    s[proxySecretKey(p.id)] = JSON.stringify(clean);
    p.proxiesRedacted = clean.map(redactProxyUrl);
    const byFp = new Map(clean.map((url) => [keyFingerprint(url), url]));
    const existingRaw: Record<string, string> = {};
    for (const [slotId, fp] of Object.entries(p.proxyBindings ?? {})) {
      const url = byFp.get(fp);
      if (url) existingRaw[slotId] = url;
    }
    const slotIds = [...(p.accounts ?? []).filter((a) => a.enabled).map((a) => a.id), ...p.keys.filter((k) => k.enabled).map((k) => k.id)];
    const { assigned } = planProxyPoolAssignment(clean, slotIds, existingRaw);
    const bindings: Record<string, string> = {};
    for (const [slotId, url] of Object.entries(assigned)) bindings[slotId] = keyFingerprint(url);
    p.proxyBindings = Object.keys(bindings).length ? bindings : undefined;
  }

  add(input: {
    id?: string; owner?: string; preset?: string; name?: string; baseUrl?: string; protocol?: "openai" | "anthropic" | "openai-responses";
    key?: string; keyName?: string; mode?: PickMode; defaultModel?: string; models?: string[]; keyOptional?: boolean;
    useFirst?: boolean; noStandIn?: boolean; maxImages?: number; autoDisableAfter?: number; contextWindow?: number;
    modelMap?: Record<string, string>; rateWindows?: RateWindow[]; proxies?: string[]; tags?: string[]; purpose?: PoolPurpose;
  }): VaultProvider {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw badInput("provider must be an object");
    const allowed = ["id", "owner", "preset", "name", "baseUrl", "protocol", "key", "keyName", "mode", "defaultModel", "models", "keyOptional", "useFirst", "noStandIn", "maxImages", "autoDisableAfter", "modelMap", "rateWindows", "proxies", "tags", "contextWindow", "purpose"];
    if (Object.keys(input).some((k) => !allowed.includes(k))) throw badInput("unsupported provider field");
    for (const field of ["id", "owner", "preset", "name", "baseUrl", "defaultModel", "key", "keyName"] as const)
      if (input[field] !== undefined && typeof input[field] !== "string") throw badInput(`${field} must be a string`);
    if (input.id !== undefined && !ID_RE.test(input.id.trim())) throw badInput("id must match ^[a-z0-9][a-z0-9_-]{0,40}$");
    if (input.owner !== undefined && !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(input.owner)) throw badInput("owner must be a role id");
    if (input.mode !== undefined && !PICK_MODES.includes(input.mode)) throw badInput("unsupported mode");
    if (input.defaultModel !== undefined && (input.defaultModel.length > 256 || input.defaultModel.includes("\0"))) throw badInput("invalid defaultModel");
    if (input.keyOptional !== undefined && typeof input.keyOptional !== "boolean") throw badInput("keyOptional must be a boolean");
    if (input.useFirst !== undefined && typeof input.useFirst !== "boolean") throw badInput("useFirst must be a boolean");
    if (input.noStandIn !== undefined && typeof input.noStandIn !== "boolean") throw badInput("noStandIn must be a boolean");
    if (input.maxImages !== undefined && !(Number.isInteger(input.maxImages) && input.maxImages >= 0 && input.maxImages <= 64)) throw badInput("maxImages must be an integer in [0, 64]");
    if (input.contextWindow !== undefined && !isContextWindow(input.contextWindow)) throw badInput(CONTEXT_WINDOW_RULE);
    if (input.autoDisableAfter !== undefined && !(Number.isInteger(input.autoDisableAfter) && input.autoDisableAfter >= 2 && input.autoDisableAfter <= 20)) throw badInput("autoDisableAfter must be an integer in [2, 20]");
    const mapErr = validateModelMap(input.modelMap); if (mapErr.length) throw badInput(mapErr[0]);
    const rwErr = validateRateWindows(input.rateWindows); if (rwErr.length) throw badInput(rwErr[0]);
    const pxErr = validateProxyList(input.proxies); if (pxErr.length) throw badInput(pxErr[0]); const purpose = optionalPurpose(input.purpose); if (input.owner && purpose === "bot") throw badInput("角色专属渠道只能是 Code 用途");
    const initialKey = input.key ? makeKey(input.key, input.keyName, 0) : undefined;
    const pr = input.preset ? getPreset(input.preset) : undefined;
    if (input.preset && !pr) throw Object.assign(new Error(`unknown preset ${input.preset}`), { status: 400 });
    const baseUrl = baseAddress((input.baseUrl ?? pr?.baseUrl ?? "").trim());
    const protocol = input.protocol ?? pr?.provider ?? "openai";
    if (!["openai", "anthropic", "openai-responses"].includes(protocol)) throw Object.assign(new Error("protocol must be openai, anthropic, or openai-responses"), { status: 400 });
    const d = this.read();
    const base = input.id?.trim() ? input.id.trim() : slug(input.name ?? pr?.id ?? new URL(baseUrl).hostname);
    let id = base; let n = 2;
    while (d.providers.some((p) => p.id === id)) id = `${base}-${n++}`;
    const p: VaultProvider = {
      id, name: (input.name ?? pr?.label ?? new URL(baseUrl).hostname).slice(0, 60), preset: pr?.id, protocol, baseUrl,
      region: pr?.region, enabled: true, mode: input.mode ?? "rotate", keys: [],
      models: Array.isArray(input.models) ? input.models.filter((m) => typeof m === "string").slice(0, 500) : [],
      defaultModel: input.defaultModel?.trim() || undefined, keyOptional: input.keyOptional ?? pr?.keyOptional, apiKeyAuth: pr?.apiKeyAuth, headers: pr?.headers, added: Date.now(), ...purposeStamp(purpose),
      ...(typeof input.owner === "string" && input.owner ? { owner: input.owner } : {}),
      ...(input.useFirst ? { useFirst: true } : {}),
      ...(input.noStandIn ? { noStandIn: true } : {}),
      ...(input.maxImages !== undefined ? { maxImages: input.maxImages } : {}),
      ...(input.contextWindow !== undefined ? { contextWindow: input.contextWindow } : {}),
      ...(input.autoDisableAfter !== undefined ? { autoDisableAfter: input.autoDisableAfter } : {}),
      ...(input.modelMap && Object.keys(input.modelMap).length ? { modelMap: input.modelMap } : {}),
      ...(input.rateWindows?.length ? { rateWindows: input.rateWindows } : {}),
      ...(Array.isArray(input.tags) && input.tags.length ? { tags: input.tags.filter((x) => typeof x === "string").slice(0, 16) } : {}),
    };
    const s = this.mutableSecrets();
    let secretsTouched = false;
    if (initialKey) {
      p.keys.push(initialKey.key);
      s[initialKey.key.id] = initialKey.value;
      secretsTouched = true;
    }
    if (input.proxies?.length) {
      this.syncProxies(p, s, input.proxies);
      secretsTouched = true;
    }
    if (secretsTouched) this.writeSecrets(s);
    d.providers.push(p);
    this.write(d);
    return this.get(id)!;
  }

  update(id: string, patch: Partial<Pick<VaultProvider, "name" | "baseUrl" | "enabled" | "mode" | "defaultModel" | "models" | "autoCooldown" | "affinity" | "useFirst" | "noStandIn" | "maxImages" | "autoDisableAfter" | "modelMap" | "rateWindows" | "tags">> & { proxies?: string[] | null; vision?: Record<string, boolean | null> | null; contextWindow?: number | null }): VaultProvider {
    const d = this.read();
    const p = d.providers.find((x) => x.id === id);
    if (!p) throw Object.assign(new Error("no such provider"), { status: 404 });
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw badInput("provider patch must be an object");
    assertNoPurposeInPatch(patch); const allowed = ["name", "baseUrl", "enabled", "mode", "defaultModel", "models", "autoCooldown", "affinity", "useFirst", "noStandIn", "maxImages", "autoDisableAfter", "modelMap", "rateWindows", "proxies", "tags", "vision", "contextWindow"];
    if (Object.keys(patch).some((k) => !allowed.includes(k))) throw badInput("unsupported provider field");
    if (patch.affinity !== undefined && patch.affinity !== null && !AFFINITY_MODES.includes(patch.affinity)) throw badInput("unsupported affinity");
    if (patch.autoCooldown !== undefined && typeof patch.autoCooldown !== "boolean") throw badInput("autoCooldown must be a boolean");
    if (patch.useFirst !== undefined && typeof patch.useFirst !== "boolean") throw badInput("useFirst must be a boolean");
    if (patch.noStandIn !== undefined && typeof patch.noStandIn !== "boolean") throw badInput("noStandIn must be a boolean");
    if (patch.maxImages !== undefined && patch.maxImages !== null && !(Number.isInteger(patch.maxImages) && patch.maxImages >= 0 && patch.maxImages <= 64))
      throw badInput("maxImages must be an integer in [0, 64]");
    if (patch.contextWindow !== undefined && patch.contextWindow !== null && !isContextWindow(patch.contextWindow)) throw badInput(CONTEXT_WINDOW_RULE);
    if (patch.autoDisableAfter !== undefined && patch.autoDisableAfter !== null && !(Number.isInteger(patch.autoDisableAfter) && patch.autoDisableAfter >= 2 && patch.autoDisableAfter <= 20))
      throw badInput("autoDisableAfter must be an integer in [2, 20]");
    if (patch.modelMap !== undefined && patch.modelMap !== null) {
      const e = validateModelMap(patch.modelMap); if (e.length) throw badInput(e[0]);
    }
    if (patch.rateWindows !== undefined && patch.rateWindows !== null) {
      const e = validateRateWindows(patch.rateWindows); if (e.length) throw badInput(e[0]);
    }
    if (patch.proxies !== undefined && patch.proxies !== null) {
      const e = validateProxyList(patch.proxies); if (e.length) throw badInput(e[0]);
    }
    if (patch.tags !== undefined && (!Array.isArray(patch.tags) || patch.tags.length > 16 || patch.tags.some((t) => typeof t !== "string")))
      throw badInput("tags must be a string list of at most 16 entries");
    for (const field of ["name", "baseUrl", "defaultModel"] as const)
      if (patch[field] !== undefined && typeof patch[field] !== "string") throw badInput(`${field} must be a string`);
    if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") throw badInput("enabled must be a boolean");
    if (patch.mode !== undefined && !PICK_MODES.includes(patch.mode)) throw badInput("unsupported mode");
    if (patch.defaultModel !== undefined && (patch.defaultModel.length > 256 || patch.defaultModel.includes("\0"))) throw badInput("invalid defaultModel");
    if (patch.models !== undefined && (!Array.isArray(patch.models) || patch.models.some((m) => typeof m !== "string"))) throw badInput("models must be a string list");
    if (typeof patch.name === "string" && patch.name.trim()) p.name = patch.name.trim().slice(0, 60);
    if (typeof patch.baseUrl === "string") p.baseUrl = baseAddress(patch.baseUrl.trim());
    if (typeof patch.enabled === "boolean") p.enabled = patch.enabled;
    if (patch.mode !== undefined) p.mode = patch.mode;
    if (patch.affinity !== undefined) { if (patch.affinity === null) delete p.affinity; else p.affinity = patch.affinity; }
    if (patch.autoCooldown !== undefined) { if (patch.autoCooldown) p.autoCooldown = true; else delete p.autoCooldown; }
    if (patch.useFirst !== undefined) { if (patch.useFirst) p.useFirst = true; else delete p.useFirst; }
    if (patch.noStandIn !== undefined) { if (patch.noStandIn) p.noStandIn = true; else delete p.noStandIn; }
    if (patch.maxImages !== undefined) { if (patch.maxImages === null) delete p.maxImages; else p.maxImages = patch.maxImages; }
    if (patch.contextWindow !== undefined) { if (patch.contextWindow === null) delete p.contextWindow; else p.contextWindow = patch.contextWindow; }
    if (patch.vision !== undefined) {
      const next = mergeVisionFlags(p.vision, patch.vision);
      if (!next) throw badInput("vision must map model ids to true, false or null");
      if (Object.keys(next).length) p.vision = next; else delete p.vision;
    }
    if (patch.autoDisableAfter !== undefined) { if (patch.autoDisableAfter === null) delete p.autoDisableAfter; else p.autoDisableAfter = patch.autoDisableAfter; }
    if (patch.modelMap !== undefined) { if (patch.modelMap === null || !Object.keys(patch.modelMap).length) delete p.modelMap; else p.modelMap = patch.modelMap; }
    if (patch.rateWindows !== undefined) { if (patch.rateWindows === null || !patch.rateWindows.length) delete p.rateWindows; else p.rateWindows = patch.rateWindows; }
    if (Array.isArray(patch.tags)) p.tags = patch.tags.map((t) => t.trim().slice(0, 32)).filter(Boolean);
    if (typeof patch.defaultModel === "string") p.defaultModel = patch.defaultModel.trim() || undefined;
    if (Array.isArray(patch.models)) p.models = patch.models.filter((m) => typeof m === "string").slice(0, 500);
    if (patch.proxies !== undefined) {
      const s = this.mutableSecrets();
      this.syncProxies(p, s, patch.proxies ?? []);
      this.writeSecrets(s);
    }
    this.write(d);
    return p;
  }

  /** Move a provider within the list (the list order is the order shown). */
  move(id: string, to: number) {
    if (!Number.isInteger(to)) throw badInput("to must be an integer");
    const d = this.read();
    const i = d.providers.findIndex((x) => x.id === id);
    if (i < 0) throw Object.assign(new Error("no such provider"), { status: 404 });
    const [p] = d.providers.splice(i, 1);
    d.providers.splice(Math.max(0, Math.min(d.providers.length, to)), 0, p);
    this.write(d);
  }

  remove(id: string): boolean {
    const d = this.read();
    const p = d.providers.find((x) => x.id === id);
    if (!p) return false;
    // Prefer dangling metadata over usable orphan credentials if the metadata write fails.
    const s = this.mutableSecrets();
    for (const k of p.keys) delete s[k.id];
    delete s[proxySecretKey(id)];
    this.writeSecrets(s);
    d.providers = d.providers.filter((x) => x.id !== id);
    this.write(d);
    return true;
  }

  addKey(id: string, value: string, name?: string, extra: KeyMetaInput = {}): VaultKey {
    const d = this.read();
    const p = d.providers.find((x) => x.id === id);
    if (!p) throw Object.assign(new Error("no such provider"), { status: 404 });
    const { key: k, value: v } = makeKey(value, name, p.keys.length, extra);
    if (p.keys.some((key) => key.fp === k.fp)) throw Object.assign(new Error("this key is already in the pool"), { status: 409 });
    p.keys.push(k);
    const s = this.mutableSecrets();
    s[k.id] = v;
    if (this.readProxies(p.id, s).length) this.syncProxies(p, s);
    this.writeSecrets(s);
    this.write(d);
    return k;
  }

  /** Batch-add API keys from multi-line text (`Name | sk-...`, `Name----sk-...`, CSV/tab, comments), deduplicating by fingerprint. */
  addKeysBatch(id: string, rawText: string): { added: VaultKey[]; skippedDuplicates: number; invalidLines: number } {
    const d = this.read();
    const p = d.providers.find((x) => x.id === id);
    if (!p) throw Object.assign(new Error("no such provider"), { status: 404 });
    if (typeof rawText !== "string" || rawText.length > 512_000) throw badInput("batch text must be a string <= 512 KB");
    const parsed = parseBatchCredentials(rawText);
    const existingFp = new Set(p.keys.map((k) => k.fp));
    const added: VaultKey[] = [];
    let skippedDuplicates = 0;
    let invalidLines = parsed.invalidLines;
    const s = this.mutableSecrets();
    for (const item of parsed.items) {
      let created: { key: VaultKey; value: string };
      try {
        created = makeKey(item.key, item.name, p.keys.length, { weight: item.weight, expiresAt: item.expiresAt, note: item.note });
      } catch {
        invalidLines++;
        continue;
      }
      if (existingFp.has(created.key.fp)) { skippedDuplicates++; continue; }
      existingFp.add(created.key.fp);
      p.keys.push(created.key);
      s[created.key.id] = created.value;
      added.push(created.key);
    }
    if (added.length) {
      if (this.readProxies(p.id, s).length) this.syncProxies(p, s);
      this.writeSecrets(s);
      this.write(d);
    }
    return { added, skippedDuplicates, invalidLines };
  }

  updateKey(id: string, keyId: string, patch: { name?: string; enabled?: boolean; weight?: number | null; models?: string[] | null; expiresAt?: string | null; note?: string | null; only?: string | null }): VaultKey {
    const d = this.read();
    const p = d.providers.find((x) => x.id === id);
    const k = p?.keys.find((x) => x.id === keyId);
    if (!p || !k) throw Object.assign(new Error("no such key"), { status: 404 });
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw badInput("key patch must be an object");
    if (Object.keys(patch).some((f) => !["name", "enabled", "weight", "models", "expiresAt", "note", "only"].includes(f))) throw badInput("unsupported key field");
    if (patch.only !== undefined && patch.only !== null && (typeof patch.only !== "string" || (patch.only !== "" && !ROLE_ONLY_RE.test(patch.only)))) throw badInput("key only must be a role id");
    if (patch.name !== undefined && typeof patch.name !== "string") throw badInput("name must be a string");
    if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") throw badInput("enabled must be a boolean");
    validateKeyMeta({
      weight: patch.weight === null ? undefined : patch.weight,
      models: patch.models === null ? undefined : patch.models,
      expiresAt: patch.expiresAt === null ? undefined : patch.expiresAt,
      note: patch.note === null ? undefined : patch.note,
    });
    if (typeof patch.name === "string" && patch.name.trim()) k.name = patch.name.trim().slice(0, 40);
    if (typeof patch.enabled === "boolean") k.enabled = patch.enabled;
    if (patch.weight !== undefined) { if (patch.weight === null || patch.weight === 1) delete k.weight; else k.weight = patch.weight; }
    if (patch.models !== undefined) { if (patch.models === null || !patch.models.length) delete k.models; else k.models = patch.models.map((m) => m.trim()); }
    if (patch.expiresAt !== undefined) { if (patch.expiresAt === null || !patch.expiresAt) delete k.expiresAt; else k.expiresAt = new Date(Date.parse(patch.expiresAt)).toISOString(); }
    if (patch.note !== undefined) { if (patch.note === null || !patch.note.trim()) delete k.note; else k.note = patch.note.trim().slice(0, 120); }
    if (patch.only !== undefined) { if (!patch.only) delete k.only; else k.only = patch.only; }
    const s = this.mutableSecrets();
    if (patch.enabled !== undefined && this.readProxies(p.id, s).length) {
      this.syncProxies(p, s);
      this.writeSecrets(s);
    }
    this.write(d);
    return k;
  }

  removeKey(id: string, keyId: string): boolean {
    const d = this.read();
    const p = d.providers.find((x) => x.id === id);
    if (!p || !p.keys.some((k) => k.id === keyId)) return false;
    // Keep metadata intact until the encrypted credential removal succeeds.
    const s = this.mutableSecrets();
    delete s[keyId];
    p.keys = p.keys.filter((k) => k.id !== keyId);
    if (this.readProxies(p.id, s).length) this.syncProxies(p, s);
    this.writeSecrets(s);
    this.write(d);
    return true;
  }

  /** Change one channel in place (iter-1203: Bot 放行 / 迁入 live in bot-pool-routes.ts). */
  editProvider<T>(id: string, change: (p: VaultProvider) => T): T {
    const d = this.read();
    const p = d.providers.find((x) => x.id === id);
    if (!p) throw Object.assign(new Error("no such provider"), { status: 404 });
    const was = p.purpose, out = change(p); if (was !== undefined && p.purpose !== was) throw purposeLockedError(); // purpose: written once (migration fills an unset one)
    this.write(d);
    return out;
  }

  /** One-click import from `crane://import-provider?...`. */
  importFromUri(uri: string, owner?: string, purpose?: PoolPurpose): VaultProvider {
    const parsed = parseProviderImportUri(uri);
    return this.add({
      ...(owner ? { owner } : {}), ...(purpose ? { purpose } : {}),
      ...(parsed.preset ? { preset: parsed.preset } : {}),
      ...(parsed.name ? { name: parsed.name } : {}),
      ...(parsed.baseUrl ? { baseUrl: parsed.baseUrl } : {}),
      ...(parsed.protocol ? { protocol: parsed.protocol } : {}),
      ...(parsed.defaultModel ? { defaultModel: parsed.defaultModel } : {}),
      ...(parsed.models ? { models: parsed.models } : {}),
      ...(parsed.mode && PICK_MODES.includes(parsed.mode as PickMode) ? { mode: parsed.mode as PickMode } : {}),
      ...(parsed.key ? { key: parsed.key } : {}),
      ...(parsed.keyName ? { keyName: parsed.keyName } : {}),
      ...(parsed.useFirst !== undefined ? { useFirst: parsed.useFirst } : {}),
      ...(parsed.noStandIn !== undefined ? { noStandIn: parsed.noStandIn } : {}),
      ...(parsed.maxImages !== undefined ? { maxImages: parsed.maxImages } : {}),
      ...(parsed.modelMap ? { modelMap: parsed.modelMap } : {}),
      ...(parsed.rateWindows ? { rateWindows: parsed.rateWindows } : {}),
    });
  }

  /** Auto-discovered cross-provider model groups (models offered by >= 2 enabled shared providers). */
  foundModelGroups(): Record<string, { name: string; members: string[]; providers: string[] }> {
    const byModel = new Map<string, Set<string>>();
    for (const p of this.list()) {
      if (p.owner || !p.enabled || this.isRetiredGateway(p) || purposeOf(p) === "bot") continue;
      const list = new Set<string>([...(p.models ?? []), ...(p.defaultModel ? [p.defaultModel] : []), ...Object.keys(p.modelMap ?? {}).filter((k) => !k.includes("*"))]);
      for (const m of list) {
        const clean = m.trim();
        if (!clean) continue;
        (byModel.get(clean) ?? byModel.set(clean, new Set()).get(clean)!).add(p.id);
      }
    }
    const out: Record<string, { name: string; members: string[]; providers: string[] }> = {};
    for (const [model, provSet] of byModel) {
      if (provSet.size < 2) continue;
      const providers = [...provSet];
      const baseSlug = `auto-${slug(model)}`.slice(0, 41);
      let id = baseSlug; let n = 2;
      while (Object.hasOwn(out, id)) id = `${baseSlug.slice(0, 36)}-${n++}`;
      out[id] = { name: model, members: providers.map((pid) => `${pid}/${model}`), providers };
    }
    return out;
  }

  /** CC-Switch style non-destructive CLI profile env snippet (never writes global user configs or leaks raw secrets). */
  cliSnippet(id: string, agent: "claude" | "codex" | "gemini" = "claude") {
    const p = this.get(id);
    if (!p) throw Object.assign(new Error("no such provider"), { status: 404 });
    if (this.isRetiredGateway(p)) throw badInput(RETIRED_GATEWAY_MESSAGE);
    if (!["claude", "codex", "gemini"].includes(agent)) throw badInput("agent must be claude, codex, or gemini");
    const envVar = p.protocol === "anthropic" || agent === "claude" ? "ANTHROPIC_BASE_URL" : agent === "gemini" ? "GEMINI_API_BASE" : "OPENAI_BASE_URL";
    const keyVar = agent === "claude" ? "ANTHROPIC_API_KEY" : agent === "gemini" ? "GEMINI_API_KEY" : "OPENAI_API_KEY";
    const profileDir = agent === "claude" ? `CLAUDE_CONFIG_DIR="$HOME/.crane/profiles/${p.id}-claude"` : agent === "codex" ? `CODEX_HOME="$HOME/.crane/profiles/${p.id}-codex"` : `GEMINI_CLI_HOME="$HOME/.crane/profiles/${p.id}-gemini"`;
    const psProfile = agent === "claude" ? `$env:CLAUDE_CONFIG_DIR="$HOME\\.crane\\profiles\\${p.id}-claude"` : agent === "codex" ? `$env:CODEX_HOME="$HOME\\.crane\\profiles\\${p.id}-codex"` : `$env:GEMINI_CLI_HOME="$HOME\\.crane\\profiles\\${p.id}-gemini"`;
    const proxy = p.proxiesRedacted?.[0];
    const hint = p.keys.find((k) => k.enabled)?.hint;
    const keyPlaceholder = p.keyOptional ? "not-needed" : hint ? `<YOUR_${p.id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_KEY_ENDING_${hint}>` : "<YOUR_API_KEY>";
    const base = agent === "claude" && p.protocol === "anthropic" ? p.baseUrl.replace(/\/v1$/, "") : p.baseUrl;
    const bash = [
      profileDir,
      `export ${envVar}="${base}"`,
      `export ${keyVar}="${keyPlaceholder}"`,
      ...(p.defaultModel && agent === "claude" ? [`export ANTHROPIC_MODEL="${p.defaultModel}"`] : []),
      ...(proxy ? [`export HTTPS_PROXY="${proxy}"`] : []),
    ].join("\n");
    const powershell = [
      psProfile,
      `$env:${envVar}="${base}"`,
      `$env:${keyVar}="${keyPlaceholder}"`,
      ...(p.defaultModel && agent === "claude" ? [`$env:ANTHROPIC_MODEL="${p.defaultModel}"`] : []),
      ...(proxy ? [`$env:HTTPS_PROXY="${proxy}"`] : []),
    ].join("\n");
    return {
      agent,
      providerId: p.id,
      baseUrl: base,
      model: p.defaultModel ?? p.models[0],
      bash,
      powershell,
      note: "已隔离配置目录到 ~/.crane/profiles/，不会覆盖 ~/.claude 或 ~/.codex 原有配置；Key 仅用占位符表示。",
    };
  }

  /**
   * 往厂商里加一个订阅账号。
   *  - { agent, ref, alias?, plan? }：厂商登录流发现的账号，身份不存，只存 ref。
   *  - { name, plan?, header?, value? }：高级 · 手动指定。
   */
  /**
   * 原生「用 ChatGPT 登录」：一个固定的厂商 chatgpt（Responses API），每个登录的账号是它的一个账号。
   * 只记账号 id 与打码的名字；令牌由 providers/chatgpt.ts 放在 secret-store。
   */
  linkChatGPT(profile: { id: string; label: string }, models: string[] = [], apiBase = "https://api.openai.com/v1"): VaultProvider {
    const d = this.read();
    let p = d.providers.find((x) => x.preset === "chatgpt" && !x.owner && purposeOf(x) === "code");
    if (!p) {
      let id = "chatgpt", n = 2;
      while (d.providers.some((x) => x.id === id)) id = `chatgpt-${n++}`;
      p = { id, name: "ChatGPT", preset: "chatgpt", protocol: "openai-responses", baseUrl: baseAddress(apiBase), enabled: true, mode: "order", keys: [], models: [], added: Date.now(), ...purposeStamp("code") };
      d.providers.push(p);
    }
    const accounts = (p.accounts ??= []);
    const have = accounts.find((a) => a.chatgpt === profile.id);
    if (have) have.name = profile.label.slice(0, 60);
    else accounts.push({ id: `a${randomBytes(4).toString("hex")}`, name: profile.label.slice(0, 60), plan: "ChatGPT", chatgpt: profile.id, enabled: true, added: Date.now() });
    const list = models.filter((m) => typeof m === "string").slice(0, 200);
    if (list.length) { p.models = [...new Set([...list, ...p.models])].slice(0, 500); if (!p.defaultModel) p.defaultModel = list[0]; }
    this.write(d);
    return this.get(p.id)!;
  }

  /** Upsert a Crane-native plugin-backed OAuth provider & opaque account handle into the pool. */
  upsertPluginAccount(input: {
    id: string;
    name: string;
    preset?: string;
    protocol: "openai" | "anthropic" | "openai-responses";
    baseUrl: string;
    pluginId: string;
    handle: string;
    fp?: string;
    accountLabel: string;
    plan?: string;
    models: string[];
    defaultModel?: string;
    owner?: string;
  }): VaultProvider {
    const d = this.read();
    const cleanId = slug(input.id);
    let p = d.providers.find((x) => x.id === cleanId && (x.owner ?? undefined) === input.owner && purposeOf(x) === "code");
    if (!p) {
      let id = cleanId, n = 2;
      while (d.providers.some((x) => x.id === id)) id = `${cleanId}-${n++}`;
      p = {
        id,
        name: input.name.slice(0, 60) || id,
        ...(input.preset ? { preset: input.preset } : {}),
        protocol: input.protocol,
        baseUrl: baseAddress(input.baseUrl),
        enabled: true,
        mode: "rotate",
        keys: [],
        accounts: [],
        models: [],
        ...(input.owner ? { owner: input.owner } : {}),
        added: Date.now(), ...purposeStamp("code"),
      };
      d.providers.push(p);
    }
    const accounts = (p.accounts ??= []);
    const existing = accounts.find(
      (a) => a.plugin?.id === input.pluginId && (a.plugin.handle === input.handle || (input.fp && a.plugin.fp === input.fp)),
    );
    if (existing) {
      existing.name = input.accountLabel.slice(0, 60);
      if (input.plan) existing.plan = input.plan.slice(0, 40);
      existing.plugin = { id: input.pluginId, handle: input.handle, ...(input.fp ? { fp: input.fp } : {}) };
    } else {
      let label = input.accountLabel.slice(0, 54) || input.pluginId;
      let idx = 2;
      while (accounts.some((a) => a.name.toLowerCase() === label.toLowerCase())) {
        label = `${input.accountLabel.slice(0, 50)} #${idx++}`;
      }
      accounts.push({
        id: `a${randomBytes(4).toString("hex")}`,
        name: label,
        ...(input.plan ? { plan: input.plan.slice(0, 40) } : {}),
        plugin: { id: input.pluginId, handle: input.handle, ...(input.fp ? { fp: input.fp } : {}) },
        enabled: true,
        added: Date.now(),
      });
    }
    const cleanModels = input.models.filter((m) => typeof m === "string" && m.trim()).map((m) => m.trim()).slice(0, 300);
    if (cleanModels.length) {
      p.models = [...new Set([...cleanModels, ...p.models])].slice(0, 500);
      if (!p.defaultModel) p.defaultModel = input.defaultModel || cleanModels[0];
    }
    this.write(d);
    return this.get(p.id)!;
  }

  recordCheck(id: string, keyId: string | undefined, r: { ok: boolean; ms?: number; error?: string; models?: string[] }, expectedIdentity?: string) {    const d = this.read();
    const p = d.providers.find((x) => x.id === id);
    const k = keyId !== undefined ? p?.keys.find((x) => x.id === keyId) : p?.keys.find((x) => x.enabled) ?? p?.keys[0];
    if (expectedIdentity !== undefined && (!p || (keyId !== undefined && !k)
      || probeIdentity(p, k, k ? this.secret(k.id) : undefined) !== expectedIdentity))
      throw Object.assign(new Error("Provider connection or key changed during probe; retry."), { status: 409 });
    if (!p || (keyId !== undefined && !k)) return;
    const c = { at: Date.now(), ok: r.ok, ms: r.ms, error: r.error?.slice(0, 200) };
    if (keyId) (p.keyChecks ??= {})[keyId] = c; else p.checked = c;
    if (r.ok) p.checked = c;
    if (r.ok && r.models) p.models = r.models.slice(0, 500);
    this.write(d);
  }

  /** Model list with one key: GET {base}/models (no tokens). A channel with proxies goes only through the slot's own proxy, as expand() hands it to a real turn (fail-closed). */
  async test(id: string, keyId?: string, fetchImpl: typeof fetch = fetch, proxied?: (url: string, init: { method: string; headers: Record<string, string>; signal?: AbortSignal }, proxyUrl: string) => Promise<Response>): Promise<{ ok: boolean; ms: number; models: string[]; error?: string; keyId?: string }> {
    const p = this.get(id);
    if (!p) throw Object.assign(new Error("no such provider"), { status: 404 });
    if (this.isRetiredGateway(p)) throw badInput(RETIRED_GATEWAY_MESSAGE);
    const k = keyId !== undefined ? p.keys.find((x) => x.id === keyId) : p.keys.find((x) => x.enabled) ?? p.keys[0];
    if (keyId !== undefined && !k) throw Object.assign(new Error("no such key"), { status: 404 });
    const { secrets, locked } = this.readableSecrets();
    if (k && locked) return { ok: false, ms: 0, models: [], error: LOCKED_CREDENTIALS, keyId: k.id };
    const key = k ? secrets[k.id] : undefined;
    if (!key && (k || !p.keyOptional)) return { ok: false, ms: 0, models: [], error: "还没有 Key", keyId: k?.id };
    const identity = probeIdentity(p, k, key);
    const headers: Record<string, string> = { ...(p.headers ?? {}) };
    if (p.protocol === "anthropic") {
      if (key) headers[p.apiKeyAuth === "bearer" ? "authorization" : "x-api-key"] = p.apiKeyAuth === "bearer" ? `Bearer ${key}` : key;
      headers["anthropic-version"] = "2023-06-01";
    } else if (key && p.apiKeyAuth === "api-key") headers["api-key"] = key;
    else if (key) headers.authorization = `Bearer ${key}`;
    const t0 = Date.now(), slot = p.proxiesRedacted?.length ? this.expand({ id: "probe", use: p.id, model: "probe", ...(k ? { credentials: [k.id] } : {}) }, p.owner ?? k?.only, "probe")[0] : undefined;
    const probeFetch: typeof fetch = !p.proxiesRedacted?.length ? fetchImpl : async (u, i) => slot?.proxyUrl && proxied // proxied: net/proxied-fetch.ts, injected (L1 may not import net)
      ? proxied(String(u), { method: "GET", headers: i?.headers as Record<string, string>, ...(i?.signal ? { signal: i.signal } : {}) }, slot.proxyUrl) : Promise.reject(new ModelProbeError("专属代理不可用（未取得该渠道的代理通道），已拒绝直连"));
    let out: { ok: boolean; ms: number; models: string[]; error?: string };
    try {
      const models = await fetchProbeModels(`${baseAddress(p.baseUrl)}/models`, headers, key, probeFetch);
      out = { ok: true, ms: Date.now() - t0, models };
    } catch (e: any) {
      out = { ok: false, ms: Date.now() - t0, models: [], error: e instanceof ModelProbeError || e?.name === "ProxyTunnelError" ? e.message
        : e?.name === "TimeoutError" ? PROBE_TIMEOUT : e?.name === "AbortError" ? "连接测试已取消" : "连接失败，请检查地址、网络和访问权限" };
    }
    this.recordCheck(id, k?.id, out, identity);
    return { ...out, keyId: k?.id };
  }

  /**
   * Expand a role account:
   *  use: "*"        → the shared pool excluding `noStandIn` providers, `useFirst` providers ahead of others
   *  use: "<id>"     → one provider (shared, or this role's own)
   * Each enabled key becomes one account in the role's pool.
   */
  expand(a: any, roleId?: string, consumer: PoolConsumer = "code"): any[] {
    // iter-1203 P0-1: "prov#cred" pins one credential, the same as { use: "prov", credentials: ["cred"] }.
    if (typeof a.use === "string" && a.use.includes("#")) a = { ...a, ...splitPinnedUse(a) };
    if (a.use === "*") {
      const prio = a.priority ?? 0;
      const shared = this.list().filter((p) => !p.owner && p.enabled && !p.noStandIn && purposeOf(p) === "code"); // "*" is Code's pool; a Bot never widens to it
      const ordered = [...shared.filter((p) => p.useFirst), ...shared.filter((p) => !p.useFirst)];
      return ordered.flatMap((p, i) => this.expand({ ...a, id: `${a.id}.${p.id}`, use: p.id, priority: prio + i }, roleId, consumer));
    }
    const p = this.get(a.use);
    if (p?.owner && roleId && p.owner !== roleId) throw new Error(`account ${a.id}: provider "${a.use}" belongs to another role`);
    if (!p) throw new Error(`account ${a.id}: provider "${a.use}" is not in the key pool`); if (consumer !== "probe" && purposeOf(p) !== consumer) throw crossPurposeError("channel", p.name, purposeOf(p)); // 统一号池：两边绝不串用
    if (!p.enabled || this.isRetiredGateway(p)) return [];
    const { use, credentials, ...rest } = a;
    // Pinned credentials: only these keys/accounts. An id that is gone stays in the list and matches nothing —
    // the role never widens to the rest of the channel ("gone is kept, matching nothing").
    const pinned: Set<string> | undefined = Array.isArray(credentials) ? new Set(credentials.filter((x: unknown): x is string => typeof x === "string")) : undefined;
    const base = {
      ...rest,
      provider: p.protocol,
      baseUrl: p.baseUrl,
      ...(p.apiKeyAuth ? { apiKeyAuth: p.apiKeyAuth } : {}),
      ...(p.headers ? { headers: { ...p.headers, ...(a.headers ?? {}) } } : {}),
      keyOptional: p.keyOptional,
      poolProvider: p.id,
      poolMode: p.mode,
      ...(p.affinity ? { poolAffinity: p.affinity } : {}),
      ...(p.modelMap && Object.keys(p.modelMap).length ? { modelMap: p.modelMap } : {}),
      ...(p.rateWindows?.length ? { rateWindows: p.rateWindows } : {}),
      ...(p.maxImages !== undefined ? { maxImages: p.maxImages } : {}),
      // BL-16: the channel's window, unless the role's account sets its own.
      ...(p.contextWindow !== undefined && rest.contextWindow === undefined ? { contextWindow: p.contextWindow } : {}),
      ...(p.autoDisableAfter !== undefined ? { autoDisableAfter: p.autoDisableAfter } : {}),
      ...(p.vision && Object.keys(p.vision).length ? { vision: p.vision } : {}),
      ...(p.models?.length ? { poolModels: p.models } : {}),
    };
    const hasModels = base.models && Object.keys(base.models).length > 0;
    if (!base.model && !hasModels) base.model = p.defaultModel ?? (p.modelMap ? Object.keys(p.modelMap)[0] : undefined);
    if (!base.model && !hasModels) return [];
    // 「只给某个角色用」的 Key 和账号，别的角色（以及不知道是谁在用时：网关、Bot）都看不到。
    const keys = p.keys.filter((k) => k.enabled && (!k.only || k.only === roleId) && (!pinned || pinned.has(k.id)));
    const accounts = (p.accounts ?? []).filter((acct) =>
      acct.enabled && !acct.agent && !acct.ref && acct.header?.toLowerCase() !== "x-magpie-account" /* legacy gateway account */ && (!acct.only || acct.only === roleId)
      && (!pinned || pinned.has(acct.id)));
    if (pinned && !keys.length && !accounts.length) return [];
    // Neither a key nor a named account: a keyless local gateway still serves this provider without decrypting secrets unless proxies exist.
    if (!keys.length && !accounts.length) {
      if (!p.keyOptional) return [];
      const rawPx = p.proxiesRedacted?.length ? this.readProxies(p.id, this.readableSecrets().secrets) : [];
      return [{ ...base, id: a.id, ...(rawPx[0] ? { proxyUrl: rawPx[0] } : p.proxiesRedacted?.length ? { proxyUnavailable: true } : {}) }];
    }
    // A locked store (another machine/OS account) keeps its keys as slots that fail as config: "sign in again".
    const { secrets, locked } = this.readableSecrets();
    const rawPx = p.proxiesRedacted?.length ? this.readProxies(p.id, secrets) : [];
    // Proxies are configured but their URLs are unreadable (locked or reset store): every slot fails closed (RL1 N-9).
    const pxLost = !!p.proxiesRedacted?.length && !rawPx.length;
    const byFp = new Map(rawPx.map((u) => [keyFingerprint(u), u]));
    const existingPx: Record<string, string> = {};
    for (const [sid, fp] of Object.entries(p.proxyBindings ?? {})) {
      const u = byFp.get(fp);
      if (u) existingPx[sid] = u;
    }
    const { assigned: assignedPx } = planProxyPoolAssignment(
      rawPx,
      [...accounts.map((x) => x.id), ...keys.map((x) => x.id)],
      existingPx,
    );
    const prio = a.priority ?? 0;
    // 账号与 Key 在同一个优先级里，按号池顺序整体轮换/按顺序尝试。
    const slots: any[] = [
      ...accounts.map((acct, i) => ({ ...base, id: `${a.id}.${acct.id}`, accountLabel: acct.alias || acct.name, accountPlan: acct.plan,
        poolAccount: acct.id, ...(pinned ? { poolCredential: acct.id } : {}),
        ...(acct.chatgpt ? { chatgptProfile: acct.chatgpt } : {}),
        ...(acct.plugin ? { pluginAccount: { id: acct.plugin.id, handle: acct.plugin.handle } } : {}),
        ...(acct.weight !== undefined ? { weight: acct.weight } : {}),
        ...(acct.expiresAt ? { expiresAt: acct.expiresAt } : {}),
        ...(assignedPx[acct.id] ? { proxyUrl: assignedPx[acct.id] } : pxLost ? { proxyUnavailable: true } : {}),
        priority: p.mode === "order" ? prio + i / 1000 : prio })),
      ...keys.map((k, i) => ({ ...base, id: `${a.id}.${k.id}`, apiKey: secrets[k.id], poolKey: k.id, keyLabel: k.name, ...(pinned ? { poolCredential: k.id } : {}),
        ...(locked ? { credentialLocked: true } : {}),
        ...(k.weight !== undefined ? { weight: k.weight } : {}),
        ...(k.models?.length ? { keyModels: k.models } : {}),
        ...(k.expiresAt ? { expiresAt: k.expiresAt } : {}),
        ...(assignedPx[k.id] ? { proxyUrl: assignedPx[k.id] } : pxLost ? { proxyUnavailable: true } : {}),
        priority: p.mode === "order" ? prio + (accounts.length + i) / 1000 : prio })),
    ];
    return slots.filter((x) => x.apiKey || x.keyOptional || x.poolAccount || x.credentialLocked);
  }

  /** Public view: never the key or raw proxy credentials themselves. */
  view(p: VaultProvider) {
    const { secrets, locked } = this.readableSecrets();
    const rawPx = p.proxiesRedacted?.length ? this.readProxies(p.id, secrets) : []; // read once (RL1 R-6)
    const pxByFp = new Map(rawPx.map((u) => [keyFingerprint(u), redactProxyUrl(u)]));
    const pxState = !p.proxiesRedacted?.length ? undefined : locked ? "locked" : rawPx.length ? "present" : "missing";
    return {
      ...p,
      ...(this.isRetiredGateway(p) ? { retired: true, retiredReason: RETIRED_GATEWAY_MESSAGE } : {}),
      ...(pxState ? { proxyCredential: pxState } : {}),
      rateNow: effectiveRateAt(p.rateWindows),
      visionAuto: Object.fromEntries([...new Set([p.defaultModel, ...(p.models ?? [])].filter((m): m is string => !!m))].slice(0, 300).map((m) => [m, visionGuess(m)])),
      keys: p.keys.map((k) => ({
        ...k,
        check: p.keyChecks?.[k.id],
        credential: locked ? "locked" : secrets[k.id] ? "present" : "missing",
        ...(p.proxyBindings?.[k.id] && pxByFp.get(p.proxyBindings[k.id]) ? { assignedProxy: pxByFp.get(p.proxyBindings[k.id]) } : {}),
      })),
      ...(p.accounts ? {
        accounts: p.accounts.map((a) => ({
          ...a,
          ...(pxState && pxState !== "present" ? { proxyUnavailable: true } : {}), // same flag as its pool slot (pool-guard.ts)
          ...(p.proxyBindings?.[a.id] && pxByFp.get(p.proxyBindings[a.id]) ? { assignedProxy: pxByFp.get(p.proxyBindings[a.id]) } : {}),
        })),
      } : {}),
      keyChecks: undefined,
    };
  }
}

export const presetList = () => Object.values(PRESETS).map((p) => ({ id: p.id, label: p.label, protocol: p.provider, baseUrl: p.baseUrl, region: p.region, keyOptional: !!p.keyOptional, docs: p.docs }));
export { ID_RE as PROVIDER_ID_RE };
