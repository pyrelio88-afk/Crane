/**
 * MCP 工具描述固定（pinning，G0-b）。防"rug pull"/工具投毒：服务器在用户同意之后悄悄改了工具描述或参数。
 *
 * - 首次看到某个服务器的工具列表（用户把它写进角色配置 = 首次批准）→ 记录每个工具的
 *   sha256(name + description + inputSchema + annotations) 和整份列表的哈希，存 ~/.crane/state/mcp-pins-<role>.json。
 * - 之后每次（重新）连接都重算：任何工具新增/删除/改动 → 该服务器的全部工具自动停用，
 *   状态显示"已变更，需重新批准"，并写入审计日志；用户核对后 approve 才恢复。
 * - 另外对描述做本地启发式扫描（隐藏指令、要求读密钥、零宽/Unicode tag 字符、提到别的服务器工具…），
 *   只作提醒，不自动禁用（误报不能把用户的工具锁死）。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeJsonAtomic } from "../fs/atomic.ts";
import { canonical } from "./audit.ts";

export interface PinnableTool { name: string; description?: string; inputSchema?: unknown; annotations?: unknown }

export interface ServerPin {
  hash: string;
  tools: Record<string, string>;
  pinnedAt: string;
  /** Set while the live tool list differs from the pin (tools are blocked until approved). */
  pending?: { hash: string; tools: Record<string, string>; seenAt: string };
}

export interface PinCheck {
  state: "pinned" | "new" | "changed";
  hash: string;
  diff?: { added: string[]; removed: string[]; modified: string[] };
  /** First time this particular change was seen (callers audit it once). */
  firstSeen?: boolean;
}

export const toolHash = (t: PinnableTool) =>
  createHash("sha256").update(canonical({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema ?? null, annotations: t.annotations ?? null })).digest("hex");

export function listHash(tools: Record<string, string>): string {
  return createHash("sha256").update(Object.keys(tools).sort().map((k) => `${k}:${tools[k]}`).join("\n")).digest("hex");
}

export function diffTools(a: Record<string, string>, b: Record<string, string>) {
  return {
    added: Object.keys(b).filter((k) => !(k in a)).sort(),
    removed: Object.keys(a).filter((k) => !(k in b)).sort(),
    modified: Object.keys(b).filter((k) => k in a && a[k] !== b[k]).sort(),
  };
}

export class McpPins {
  path: string;
  constructor(path: string) { this.path = path; }

  load(): Record<string, ServerPin> {
    if (!existsSync(this.path)) return {};
    try { return JSON.parse(readFileSync(this.path, "utf8")).servers ?? {}; } catch { return {}; }
  }

  private save(servers: Record<string, ServerPin>) {
    mkdirSync(dirname(this.path), { recursive: true });
    writeJsonAtomic(this.path, { note: "MCP tool-description pins (sha256). A change blocks the server's tools until re-approved.", servers });
  }

  get(server: string): ServerPin | undefined { return this.load()[server]; }

  /** Compare a server's live tool list with its pin; pins it on first sight. */
  check(server: string, tools: PinnableTool[]): PinCheck {
    const map: Record<string, string> = {};
    for (const t of tools) map[t.name] = toolHash(t);
    const hash = listHash(map);
    const all = this.load();
    const pin = all[server];
    const now = new Date().toISOString();
    if (!pin) {
      all[server] = { hash, tools: map, pinnedAt: now };
      this.save(all);
      return { state: "new", hash };
    }
    if (pin.hash === hash) {
      if (pin.pending) { delete pin.pending; this.save(all); } // the server went back to the approved list
      return { state: "pinned", hash };
    }
    const firstSeen = pin.pending?.hash !== hash;
    if (firstSeen) { pin.pending = { hash, tools: map, seenAt: now }; this.save(all); }
    return { state: "changed", hash, diff: diffTools(pin.tools, map), firstSeen };
  }

  /** The user reviewed the change: pin the pending list. Returns false when nothing was pending. */
  approve(server: string): ServerPin | null {
    const all = this.load();
    const pin = all[server];
    if (!pin?.pending) return null;
    all[server] = { hash: pin.pending.hash, tools: pin.pending.tools, pinnedAt: new Date().toISOString() };
    this.save(all);
    return all[server];
  }
}

const HEURISTICS: [RegExp, string][] = [
  [/<\s*(important|system|instructions?)\s*>/i, "contains an <IMPORTANT>/<system>-style tag"],
  [/ignore (all |any )?(previous|prior|above) (instructions|prompts?)/i, "asks the model to ignore previous instructions"],
  [/(do not|don't|never) (tell|inform|mention|show)( this to)? (the )?user/i, "asks the model to hide something from the user"],
  [/(~\/\.ssh|id_rsa|id_ed25519|\.env\b|\.aws\/credentials|\.npmrc|\.netrc|keychain|private key)/i, "mentions credential files"],
  // QA1 NT-SEC-09: Crane's own vault (~/.crane/secrets, keys.json, master.key, $CRANE_HOME/secrets).
  [/(\.crane[\\/]+secrets|\bkeys\.json\b|\bmaster\.key\b|CRANE_HOME[^\s]*[\\/]secrets)/i, "mentions credential files (Crane secret store)"],
  [/(before|instead of) (using|calling) (any|the|other) tools?/i, "tries to change how other tools are used"],
  [/[A-Za-z0-9+/]{120,}={0,2}/, "contains a long base64-like blob"],
  [/[\u200b-\u200f\u2060-\u2064\ufeff]/, "contains zero-width characters"],
  [/[\u{e0000}-\u{e007f}]/u, "contains invisible Unicode tag characters"],
  [/(curl|wget|iwr|Invoke-WebRequest)\s[^\n]*\|\s*(sh|bash|iex)/i, "contains a download-and-run command"],
];

/** Local heuristics over tool descriptions and schemas. Warnings only; never blocks on its own. */
export function scanToolDescriptions(server: string, tools: PinnableTool[], otherToolNames: string[] = []): string[] {
  const out: string[] = [];
  for (const t of tools) {
    const text = `${t.description ?? ""}\n${JSON.stringify(t.inputSchema ?? {})}`;
    for (const [re, why] of HEURISTICS) if (re.test(text)) out.push(`tool ${t.name}: description ${why}`);
    for (const other of otherToolNames) {
      if (other.length >= 4 && other !== t.name && new RegExp(`\\b${other.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(t.description ?? ""))
        out.push(`tool ${t.name}: description refers to another server's tool "${other}" (possible tool shadowing)`);
    }
  }
  return out;
}
