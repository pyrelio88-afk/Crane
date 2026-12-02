/**
 * Magpie Token 用量历史的一次性直接导入（用户手动触发，不定时、不调用 magpie CLI）：
 *  - 只读扫描本机 Magpie 的 usage.jsonl；数据目录来自显式文件、magpieDir 参数、CRANE_MAGPIE_DATA_DIR 或固定候选目录。
 *  - 成本按 Crane 自己的价格表计算，无价格时回退到记录里的 credits 字段。
 *  - 对 providerAccount / providerKeyId 只保留单向 sha256 指纹，报错文本经邮件与密钥双重脱敏，绝不将邮箱、token 或本地私钥写盘。
 *  - 以 sourceId (magpie:<route_id> 或条目摘要哈希) 去重，支持字节偏移增量追尾，绝不重复计算 token。
 */
import { createHash } from "node:crypto";
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { writeJsonAtomic } from "./fs/atomic.ts";
import { redactIdentities, redactText } from "./security/redact.ts";
import type { UsageLedger, UsageLine } from "./usage.ts";

export interface MagpieSyncState {
  version: 1;
  /** 旧版定时同步偏好。仍可读写以兼容旧状态文件，但不再生效（不会启动任何定时器）。 */
  autoSync: boolean;
  lastSyncAt?: number;
  fileSize?: number;
  headHash?: string;
  lastRouteId?: number;
  totalImported: number;
}

export interface MagpieSyncView {
  detected: boolean;
  /** 兼容字段：Crane 不再调用 magpie CLI，恒为 false。 */
  binAvailable: boolean;
  /** 兼容字段：定时同步已删除，恒为 false。 */
  autoSync: boolean;
  lastSyncAt: number | null;
  totalImported: number;
}

export interface MagpieSyncResult {
  detected: boolean;
  imported: number;
  skippedDuplicates: number;
  skippedMalformed: number;
  skippedCraneOwn: number;
  scannedLines: number;
  monthsTouched: string[];
  totalTokensImported: number;
  incremental: boolean;
  dryRun: boolean;
}

const SYNC_STATE_FILE = "magpie-usage-sync.json";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const slug = (s: unknown, fallback = "unknown") => {
  const clean = String(s ?? "").trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  return clean || fallback;
};
const nonNegInt = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined;
const finiteNum = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) ? v : undefined;

interface MagpieDirOptions {
  /** 显式指定的 Magpie 数据目录；目前只有测试传入（POST /api/pool/import-magpie 传的是 syncMagpieUsage 的 file）。 */
  magpieDir?: string;
  env?: NodeJS.ProcessEnv;
}

/** 只读查找 usage.jsonl：magpieDir 参数 → CRANE_MAGPIE_DATA_DIR → 固定候选目录。不启动任何子进程。 */
export function discoverMagpieDataDir(opts: MagpieDirOptions = {}): { dir: string | null; usageFile: string | null } {
  const env = opts.env ?? process.env;
  const explicit = opts.magpieDir ?? env.CRANE_MAGPIE_DATA_DIR;
  if (explicit) {
    const usage = join(explicit, "usage.jsonl");
    return { dir: explicit, usageFile: existsSync(usage) ? usage : null };
  }
  const candidates = [
    env.XDG_CONFIG_HOME ? join(env.XDG_CONFIG_HOME, "magpie") : null,
    join(homedir(), ".config", "magpie"),
    env.APPDATA ? join(env.APPDATA, "magpie") : null,
    join(homedir(), "Library", "Application Support", "magpie"),
  ].filter((p): p is string => !!p);
  for (const dir of candidates) {
    const usage = join(dir, "usage.jsonl");
    if (existsSync(usage)) return { dir, usageFile: usage };
  }
  return { dir: null, usageFile: null };
}

export function readMagpieSyncState(home: string): MagpieSyncState {
  const file = join(home, "state", SYNC_STATE_FILE);
  try {
    const raw = JSON.parse(readFileSyncStrict(file));
    if (raw && raw.version === 1) {
      return {
        version: 1,
        autoSync: typeof raw.autoSync === "boolean" ? raw.autoSync : false,
        lastSyncAt: typeof raw.lastSyncAt === "number" ? raw.lastSyncAt : undefined,
        fileSize: typeof raw.fileSize === "number" ? raw.fileSize : undefined,
        headHash: typeof raw.headHash === "string" ? raw.headHash : undefined,
        lastRouteId: typeof raw.lastRouteId === "number" ? raw.lastRouteId : undefined,
        totalImported: typeof raw.totalImported === "number" ? raw.totalImported : 0,
      };
    }
  } catch {}
  return { version: 1, autoSync: false, totalImported: 0 };
}

function readFileSyncStrict(file: string): string {
  const fd = openSync(file, "r");
  try {
    const st = statSync(file);
    if (st.size > 2_000_000) throw new Error("state too large");
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return buf.subarray(0, offset).toString("utf8");
  } finally { closeSync(fd); }
}

export function writeMagpieSyncState(home: string, state: MagpieSyncState): MagpieSyncState {
  const dir = join(home, "state");
  mkdirSync(dir, { recursive: true });
  writeJsonAtomic(join(dir, SYNC_STATE_FILE), state);
  return state;
}

export function getMagpieSyncView(home: string, opts: MagpieDirOptions = {}): MagpieSyncView {
  const st = readMagpieSyncState(home);
  const disc = discoverMagpieDataDir(opts);
  return {
    detected: !!disc.usageFile,
    binAvailable: false,
    autoSync: false,
    lastSyncAt: st.lastSyncAt ?? null,
    totalImported: st.totalImported,
  };
}

function headSignature(file: string): string {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(512);
    const n = readSync(fd, buf, 0, 512, 0);
    return sha(buf.subarray(0, n).toString("utf8"));
  } finally { closeSync(fd); }
}

function mapStatus(httpStatus: number | undefined, rejected: unknown, err: unknown): string {
  if (rejected === true) return "bad_request";
  if (typeof httpStatus === "number") {
    if (httpStatus >= 200 && httpStatus < 300 && !err) return "ok";
    if (httpStatus === 429) return "rate_limit";
    if (httpStatus === 401 || httpStatus === 403) return "auth";
    if (httpStatus === 402) return "no_credit";
    if (httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408 && httpStatus !== 409) return "bad_request";
    return "server";
  }
  return err ? "server" : "ok";
}

function mapMagpieRecord(o: any, ledger: UsageLedger): { skip?: "crane" | "invalid"; line?: UsageLine; routeId?: number } {
  if (!o || typeof o !== "object" || typeof o.t !== "string") return { skip: "invalid" };
  const tsDate = new Date(o.t);
  if (isNaN(tsDate.getTime())) return { skip: "invalid" };
  const agentRaw = String(o.agent || "gateway").trim();
  if (agentRaw.toLowerCase() === "crane") return { skip: "crane" };

  const provider = slug(o.provider, "magpie");
  const model = String(o.model || o.req || "unknown").trim().slice(0, 160) || "unknown";
  const servedModel = typeof o.served === "string" && o.served.trim() ? o.served.trim().slice(0, 160) : undefined;
  const input = nonNegInt(o.in) ?? 0;
  const output = nonNegInt(o.out) ?? 0;
  const cacheRead = nonNegInt(o.cache_read);
  const cacheWrite = nonNegInt(o.cache_write);
  const reasoning = nonNegInt(o.reasoning);
  const latencyMs = nonNegInt(o.ms) ?? 0;
  const ttftMs = nonNegInt(o.ttft_ms);
  const httpStatus = typeof o.status === "number" && Number.isInteger(o.status) ? o.status : undefined;
  const routeId = typeof o.route_id === "number" && Number.isFinite(o.route_id) ? o.route_id : undefined;

  const rawAcct = typeof o.providerAccount === "string" && o.providerAccount.trim() ? o.providerAccount.trim() : undefined;
  const rawKeyId = typeof o.providerKeyId === "string" && o.providerKeyId.trim() ? o.providerKeyId.trim() : undefined;
  const acctHash = rawAcct ? sha(`acct:${rawAcct}`).slice(0, 8) : rawKeyId ? sha(`key:${rawKeyId}`).slice(0, 8) : "default";
  const keyFp = sha(rawAcct ? `magpie-acct:${rawAcct}` : rawKeyId ? `magpie-key:${rawKeyId}` : `magpie-prov:${provider}`).slice(0, 12);
  const account = `${provider}#${acctHash}`;
  const sourceId = routeId !== undefined
    ? `magpie:${routeId}`
    : `magpie:h:${sha(`${tsDate.toISOString()}|${agentRaw}|${provider}|${model}|${input}|${output}|${latencyMs}`).slice(0, 20)}`;

  const status = mapStatus(httpStatus, o.rejected, o.err);
  const message = typeof o.err === "string" && o.err.trim() ? redactIdentities(redactText(o.err.trim())).slice(0, 240) : undefined;
  const ledgerCost = ledger.cost({
    accountId: account,
    provider,
    model,
    status: status === "ok" ? "ok" : "server",
    latencyMs,
    usage: { input, output, cacheRead, cacheWrite, reasoning },
  });
  const creditsCost = finiteNum(o.credits);
  const cost = ledgerCost !== null ? ledgerCost : (creditsCost !== undefined && creditsCost >= 0 ? creditsCost : null);
  const currency = ledgerCost !== null ? ledger.summary().currency : undefined;

  return {
    routeId,
    line: {
      ts: tsDate.toISOString(),
      role: `magpie:${slug(agentRaw, "gateway")}`,
      account,
      keyFp,
      provider,
      preset: "magpie",
      model,
      ...(servedModel && servedModel !== model ? { servedModel } : {}),
      input,
      output,
      ...(cacheRead !== undefined ? { cacheRead } : {}),
      ...(cacheWrite !== undefined ? { cacheWrite } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
      latencyMs,
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      status,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(message ? { message } : {}),
      cost,
      ...(currency ? { currency } : {}),
      source: "magpie",
      sourceId,
    },
  };
}

export async function syncMagpieUsage(ledger: UsageLedger, home: string, opts: MagpieDirOptions & {
  file?: string; dryRun?: boolean; full?: boolean;
} = {}): Promise<MagpieSyncResult> {
  const disc = opts.file ? { usageFile: existsSync(opts.file) ? opts.file : null } : discoverMagpieDataDir(opts);
  const state = readMagpieSyncState(home);
  if (!disc.usageFile) {
    return { detected: false, imported: 0, skippedDuplicates: 0, skippedMalformed: 0, skippedCraneOwn: 0, scannedLines: 0, monthsTouched: [], totalTokensImported: 0, incremental: false, dryRun: !!opts.dryRun };
  }
  const st = statSync(disc.usageFile);
  const sig = headSignature(disc.usageFile);
  const canIncremental = !opts.full && typeof state.fileSize === "number" && state.fileSize > 0 && state.fileSize <= st.size && state.headHash === sig;
  const startOffset = canIncremental ? state.fileSize! : 0;

  if (canIncremental && startOffset === st.size) {
    if (!opts.dryRun) {
      state.lastSyncAt = Date.now();
      writeMagpieSyncState(home, state);
    }
    return { detected: true, imported: 0, skippedDuplicates: 0, skippedMalformed: 0, skippedCraneOwn: 0, scannedLines: 0, monthsTouched: [], totalTokensImported: 0, incremental: true, dryRun: !!opts.dryRun };
  }

  const parsed: UsageLine[] = [];
  let scannedLines = 0, skippedMalformed = 0, skippedCraneOwn = 0, lastRouteId = state.lastRouteId;
  const rl = createInterface({ input: createReadStream(disc.usageFile, { start: startOffset, encoding: "utf8" }), crlfDelay: Infinity });
  for await (const raw of rl) {
    if (!raw.trim()) continue;
    scannedLines++;
    let obj: any;
    try { obj = JSON.parse(raw); } catch { skippedMalformed++; continue; }
    const mapped = mapMagpieRecord(obj, ledger);
    if (mapped.skip === "crane") { skippedCraneOwn++; continue; }
    if (mapped.skip === "invalid" || !mapped.line) { skippedMalformed++; continue; }
    if (mapped.routeId !== undefined) lastRouteId = mapped.routeId;
    parsed.push(mapped.line);
  }

  let imported = parsed.length, skippedDuplicates = 0;
  let monthsTouched: string[] = [];
  let totalTokensImported = parsed.reduce((acc, l) => acc + (l.input ?? 0) + (l.output ?? 0), 0);

  if (!opts.dryRun && parsed.length) {
    const res = ledger.importLines(parsed);
    imported = res.imported;
    skippedDuplicates = res.skippedDuplicates;
    monthsTouched = res.monthsTouched;
    // Approximate tokens imported proportionally when dedup skipped items.
    if (imported === 0) totalTokensImported = 0;
  } else if (opts.dryRun) {
    monthsTouched = [...new Set(parsed.map((l) => l.ts.slice(0, 7)))].sort();
  }

  if (!opts.dryRun) {
    state.lastSyncAt = Date.now();
    state.fileSize = st.size;
    state.headHash = sig;
    state.lastRouteId = lastRouteId;
    state.totalImported += imported;
    writeMagpieSyncState(home, state);
  }

  return {
    detected: true,
    imported,
    skippedDuplicates,
    skippedMalformed,
    skippedCraneOwn,
    scannedLines,
    monthsTouched,
    totalTokensImported,
    incremental: canIncremental,
    dryRun: !!opts.dryRun,
  };
}
