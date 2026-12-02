/**
 * 权限规则：{ action, pattern, effect }。
 *  - action：风险类别 "exec" | "write" | "read" | "net"，或具体工具名（"bash"、"web_fetch"…），或 "*"
 *  - pattern：对资源做 glob 匹配 —— bash 是命令、文件工具是工作区内相对路径、web_fetch 是主机名
 *  - effect：allow | ask | deny
 * 判定：任何匹配到的 deny 永远胜出；否则最后一条匹配的规则生效；都不匹配时回落到风险类别默认值。
 * 按实际 shell 拆分复合命令；不能可靠静态解析的展开/控制语法不认 allow（至少询问），deny 始终优先。
 * Inspired by opencode / Codex execpolicy / Claude Code rules (ideas only).
 */
import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { dirname, relative, resolve, isAbsolute } from "node:path";
import type { Decision, Risk, Rule, ToolCall, ToolSpec } from "./types.ts";
import { writeJsonAtomic } from "./fs/atomic.ts";

export type Scope = "once" | "session" | "always";

const EFFECTS = new Set(["allow", "ask", "deny"]);

export function validateRules(rules: unknown, where: string): Rule[] {
  if (rules === undefined) return [];
  if (!Array.isArray(rules)) throw new Error(`${where}: rules must be an array`);
  return rules.map((r: any, i) => {
    if (!r || typeof r.action !== "string" || !EFFECTS.has(r.effect))
      throw new Error(`${where}: rule #${i + 1} needs action and effect (allow|ask|deny)`);
    if (r.pattern !== undefined && typeof r.pattern !== "string") throw new Error(`${where}: rule #${i + 1} pattern must be a string`);
    const rule: Rule = { action: r.action, effect: r.effect };
    if (r.pattern !== undefined) rule.pattern = r.pattern;
    if (r.note !== undefined) rule.note = r.note;
    return rule;
  });
}

/**
 * Glob → RegExp. `**` matches anything; `*` matches anything except the separator (if one is given);
 * `?` one char; `\\` escapes. With no separator (commands) `*` matches anything including spaces and slashes.
 */
export function globToRegExp(glob: string, sep?: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "\\" && i + 1 < glob.length) { re += escapeRe(glob[++i]); continue; }
    if (c === "*") {
      if (glob[i + 1] === "*") { re += ".*"; i++; if (sep && glob[i + 1] === sep) { re = re.slice(0, -2) + `(?:.*${escapeRe(sep)})?`; i++; } continue; }
      re += sep ? `[^${escapeRe(sep)}]*` : ".*";
      continue;
    }
    if (c === "?") { re += sep ? `[^${escapeRe(sep)}]` : "."; continue; }
    re += escapeRe(c);
  }
  return new RegExp(`^${re}$`, "s");
}
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
/** Escape a literal so it can be used as an exact pattern. */
export const globEscape = (s: string) => s.replace(/[\\*?]/g, "\\$&");

export type ShellPlatform = NodeJS.Platform | "posix";

/** A conservative lexer, not a shell interpreter. Never expand anything while checking permissions. */
function parseCommand(cmd: string, platform: ShellPlatform) {
  const windows = platform === "win32";
  const parts: string[] = [], canonical: string[] = [];
  let cur = "", word = "", words: string[] = [], started = false;
  let q: string | null = null, redirect = false, uncertain = false, posixRedirectAt = -2;
  const endWord = () => {
    if (!started) return;
    if (redirect) redirect = false;
    else words.push(word);
    word = ""; started = false;
  };
  const endPart = () => {
    endWord();
    if (redirect) uncertain = true;
    if (cur.trim()) {
      parts.push(cur.trim());
      const normalized = words.join(" ");
      canonical.push(windows ? normalized.replace(/^(?:@\s*)+/, "").trim() : normalized);
    }
    cur = ""; words = []; redirect = false;
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    // cmd expands percent variables even inside quotes; ! is conservative even with /v:off.
    if (windows ? c === "%" || c === "!" : q !== "'" && (c === "$" || c === "`")) uncertain = true;
    if (c === "\0" || c === "\r" || (windows && c === "\n" && q)) uncertain = true;
    if (q) {
      cur += c;
      if (c === q) q = null;
      else if (!windows && c === "\\" && q === '"' && /[$`"\\\n]/.test(cmd[i + 1] ?? "")) {
        cur += cmd[++i]; word += cmd[i];
      } else word += c;
      continue;
    }
    if (c === '"' || (!windows && c === "'")) { q = c; cur += c; started = true; continue; }
    if (c === (windows ? "^" : "\\")) {
      cur += c; started = true;
      if (i + 1 === cmd.length) { uncertain = true; continue; }
      const next = cmd[++i]; cur += next;
      if (next === "\n" || next === "\r") uncertain = true; // continuation rules differ by shell/context
      else word += next;
      // A caret does not prevent cmd's earlier percent expansion.
      if (windows && (next === "%" || next === "!")) uncertain = true;
      continue;
    }
    if (c === "(" || c === ")") { uncertain = true; endPart(); continue; }
    if (windows && (c === ">" || c === "<")) {
      // cmd only recognizes an adjacent, single digit as a file descriptor.
      if (started && /^\d$/.test(word)) { word = ""; started = false; }
      endWord();
      if (redirect) uncertain = true;
      redirect = true; cur += c;
      if (cmd[i + 1] === c) cur += cmd[++i];
      if (cmd[i + 1] === "&" && /\d/.test(cmd[i + 2] ?? "")) {
        cur += cmd[++i] + cmd[++i]; redirect = false;
      }
      continue;
    }
    const two = cmd.slice(i, i + 2);
    const posixRedirect = !windows && c === "&" && (posixRedirectAt === i - 1 || cmd[i + 1] === ">");
    if (c === ">" || c === "<") posixRedirectAt = i;
    // cmd pipelines re-parse their sides in another cmd, changing caret/expansion semantics.
    if (windows && c === "|" && two !== "||") uncertain = true;
    if (two === "&&" || two === "||") { endPart(); i++; continue; }
    if (c === "|" || c === "\n" || (!windows && c === ";") || (c === "&" && !posixRedirect)) { endPart(); continue; }
    cur += c;
    if (/\s/.test(c)) endWord();
    else { word += c; started = true; }
  }
  if (q) uncertain = true;
  endPart();
  // These constructs re-parse text or have control-flow syntax beyond this lexer.
  if (canonical.some((p) => windows
    ? /^(?:call|cmd(?:\.exe)?|for|if)\b/i.test(p)
    : /^(?:eval|exec|sh|bash|dash|for|while|until|if|case)\b/.test(p))) uncertain = true;
  return { parts, canonical, uncertain };
}

/** Use the executor's native shell by default; tests may explicitly select POSIX or cmd.exe. */
export function splitCommand(cmd: string, platform: ShellPlatform = process.platform): string[] {
  return parseCommand(cmd, platform).parts;
}

/** What a tool call touches, for rule matching. */
export function resourceOf(tool: ToolSpec, call: ToolCall, workspace: string, platform: ShellPlatform = process.platform): string[] {
  const a = call.args ?? {};
  if (tool.mcp) return [JSON.stringify(a)];
  switch (tool.name) {
    case "bash": return typeof a.command === "string" ? splitCommand(a.command, platform) : [""];
    case "browser": {
      if (typeof a.script !== "string") return [String(a.args ?? "")];
      const url = /https?:\/\/[^\s'"`)]+/.exec(a.script)?.[0];
      return [`nodejs${url ? " " + url : ""}`];
    }
    case "web_fetch": {
      try { return [new URL(String(a.url)).hostname]; } catch { return [String(a.url ?? "")]; }
    }
    default: {
      const p = a.path ?? (tool.name === "list_dir" || tool.name === "grep" ? "." : undefined);
      if (typeof p !== "string") return [""];
      const abs = resolve(workspace, p);
      const rel = relative(workspace, abs);
      return [isAbsolute(rel) ? abs : rel.split("\\").join("/") || "."];
    }
  }
}

/** Paths use "/" as the segment separator for `*`; commands and hosts do not. */
const sepFor = (tool: ToolSpec) => (tool.mcp || tool.name === "bash" || tool.name === "browser" || tool.name === "web_fetch" ? undefined : "/");

/** Does a rule's action name this tool? Exact name, risk class, "*", "mcp" (any MCP tool) or a glob like "mcp__github__*". */
function actionMatches(action: string, tool: ToolSpec): boolean {
  if (action === "*" || action === tool.name || action === tool.risk) return true;
  if (action === "mcp") return !!tool.mcp;
  if (action.includes("*")) return globToRegExp(action).test(tool.name);
  return false;
}

function ruleMatches(rule: Rule, tool: ToolSpec, resource: string, platform: ShellPlatform): boolean {
  if (!actionMatches(rule.action, tool)) return false;
  if (rule.pattern === undefined || rule.pattern === "*" || rule.pattern === "**") return true;
  const re = globToRegExp(rule.pattern, sepFor(tool));
  return (tool.name === "bash" && platform === "win32" ? new RegExp(re.source, "is") : re).test(resource);
}

export interface Verdict { decision: Decision; rule?: Rule; resources: string[]; reason: string }

/**
 * Evaluate rules for one tool call. Each resource (sub-command) is judged on its own:
 * any deny → deny; else any ask → ask; else allow.
 */
export function evaluate(rules: Rule[], tool: ToolSpec, call: ToolCall, workspace: string, fallback: Decision, platform: ShellPlatform = process.platform): Verdict {
  const parsed = tool.name === "bash" ? parseCommand(String(call.args?.command ?? ""), platform) : undefined;
  const resources = parsed ? parsed.parts : resourceOf(tool, call, workspace, platform);
  // Raw text plus dequoted/de-escaped command words catch deny rules such as v^er, "ver",
  // @ver and >file ver. Canonical forms NEVER broaden allow rules.
  const denyResources = parsed ? [...resources, ...parsed.canonical, String(call.args?.command ?? "").trim()] : resources;
  const deny = rules.find((r) => r.effect === "deny" && denyResources.some((res) => ruleMatches(r, tool, res, platform)));
  if (deny) return { decision: "deny", rule: deny, resources, reason: `denied by rule ${fmt(deny)}` };
  let worst: Decision = "allow";
  let worstRule: Rule | undefined;
  let reason = "";
  const rank = { allow: 0, ask: 1, deny: 2 } as const;
  for (const res of resources.length ? resources : [""]) {
    const matched = rules.filter((r) => ruleMatches(r, tool, res, platform));
    const by = matched.at(-1);
    let d = by?.effect ?? fallback;
    let why = by ? `rule ${fmt(by)}` : `default for ${tool.risk}`;
    if (d === "allow" && parsed?.uncertain) {
      d = fallback === "deny" ? "deny" : "ask";
      why = "shell expansion or ambiguous syntax: allow rules do not apply";
    }
    if (rank[d] >= rank[worst]) { worst = d; worstRule = by; reason = why; }
  }
  return { decision: worst, rule: worstRule, resources, reason };
}

const fmt = (r: Rule) => `${r.action}${r.pattern !== undefined ? ` "${r.pattern}"` : ""} → ${r.effect}`;

/** The rule an "always/session allow" decision would add: exact resource, escaped. Compound commands get one rule per part. */
export function suggestRules(tool: ToolSpec, call: ToolCall, workspace: string, platform: ShellPlatform = process.platform): Rule[] {
  if (tool.mcp) return [{ action: tool.name, effect: "allow" }]; // "always allow this MCP tool"
  return resourceOf(tool, call, workspace, platform).map((res) => ({ action: tool.name, pattern: globEscape(res), effect: "allow" as Decision }));
}

/** Per-role rules file written by "always" decisions (keeps the hand-written role JSON clean). */
export class RulesFile {
  path: string;
  constructor(path: string) { this.path = path; }
  load(): Rule[] {
    if (!existsSync(this.path)) return [];
    try { return validateRules(JSON.parse(readFileSync(this.path, "utf8")).rules ?? [], this.path); } catch { return []; }
  }
  append(rules: Rule[]) {
    const cur = this.load();
    for (const r of rules) if (!cur.some((c) => c.action === r.action && c.pattern === r.pattern && c.effect === r.effect)) cur.push(r);
    mkdirSync(dirname(this.path), { recursive: true });
    writeJsonAtomic(this.path, { note: "Rules added from approval cards (\"always\"). Deny rules elsewhere still win.", rules: cur });
  }
}

export type { Risk };
