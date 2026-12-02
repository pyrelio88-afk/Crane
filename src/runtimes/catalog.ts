import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import type { ExternalRuntimeConfig } from "../types.ts";

/**
 * 外部 Agent 目录：Crane 能当作角色 runtime 驱动的官方 CLI / ACP agent。
 * 原则（与 T3 Code 相同）：
 *  - 只驱动用户自己装好、自己登录过的官方程序；登录用厂商自己的命令，凭据留在厂商自己的存储里。
 *  - Crane 不读、不存、不转发这些 CLI 的令牌，不复用厂商的 OAuth client id，不调私有端点。
 *  - profileDir 只是把厂商 CLI 指到另一个配置目录（CODEX_HOME / CLAUDE_CONFIG_DIR …），
 *    让不同角色绑定用户自己的不同账号；同厂商多账号之间不做自动轮换。
 *  - 未经 Crane 原生授权适配的订阅不作为本地 runtime。
 * 命令与参数来自各家官方文档与 ACP Registry（cdn.agentclientprotocol.com/registry/v1/latest/registry.json，2026-11）。
 */
export type Transport = "claude-stream" | "codex-app-server" | "acp";

export interface AgentDef {
  id: string;
  label: string;
  vendor: string;
  transport: Transport;
  /** Default executable and arguments that start the agent's machine protocol. */
  command?: string;
  args?: string[];
  /** Read-only status command (exit code / output say whether a user is signed in). Absent = 未检测. */
  status?: { args: string[]; parse: (code: number | null, out: string) => boolean | undefined };
  /** The vendor's own sign-in command (argv after the executable). */
  login?: string[];
  /** When there is no separate sign-in command: what the user runs instead. */
  loginHint?: { zh: string; en: string };
  install?: string;
  docs?: string;
  /** Env var that moves the CLI's config/credential home (per-role profileDir). */
  profileEnv?: string;
  /** Whether Crane's approval cards see the agent's permission prompts. */
  approvals: "crane" | "agent" | "none";
  note?: { zh: string; en: string };
}

const claudeStatus = (code: number | null, out: string) => {
  if (/not\s+logged\s+in|"loggedIn"\s*:\s*false|logged\s*out/i.test(out)) return false;
  if (/"loggedIn"\s*:\s*true|logged\s+in/i.test(out) && code === 0) return true;
  return undefined;
};
const codexStatus = (code: number | null, out: string) => {
  if (/not\s+logged\s+in/i.test(out)) return false;
  if (code === 0 && /logged\s+in/i.test(out)) return true;
  return undefined;
};

export const AGENTS: AgentDef[] = [
  {
    id: "claude-code", label: "Claude Code", vendor: "Anthropic", transport: "claude-stream", command: "claude", args: [],
    status: { args: ["auth", "status"], parse: claudeStatus }, login: ["auth", "login"],
    install: "npm install -g @anthropic-ai/claude-code", docs: "https://code.claude.com/docs/en/headless", profileEnv: "CLAUDE_CONFIG_DIR", approvals: "crane",
    note: { zh: "Claude 订阅只通过官方 claude CLI 使用（Anthropic 不允许第三方直接用订阅登录）。", en: "Claude plans run only through the official claude CLI (Anthropic does not allow third-party subscription sign-in)." },
  },
  {
    id: "codex", label: "Codex", vendor: "OpenAI", transport: "codex-app-server", command: "codex", args: ["app-server"],
    status: { args: ["login", "status"], parse: codexStatus }, login: ["login"],
    install: "npm install -g @openai/codex", docs: "https://developers.openai.com/codex/app-server", profileEnv: "CODEX_HOME", approvals: "crane",
  },
  {
    id: "gemini", label: "Gemini CLI", vendor: "Google", transport: "acp", command: "gemini", args: ["--acp"],
    loginHint: { zh: "在终端运行 gemini，按提示选择登录方式。", en: "Run gemini in a terminal and pick a sign-in method." },
    install: "npm install -g @google/gemini-cli", docs: "https://geminicli.com", profileEnv: "GEMINI_CLI_HOME", approvals: "crane",
    note: { zh: "Gemini CLI 的 Google 登录只在官方 CLI 内使用。", en: "Gemini CLI's Google sign-in stays inside the official CLI." },
  },
  {
    id: "copilot", label: "GitHub Copilot CLI", vendor: "GitHub", transport: "acp", command: "copilot", args: ["--acp"],
    loginHint: { zh: "在终端运行 copilot，输入 /login。", en: "Run copilot in a terminal and enter /login." },
    install: "npm install -g @github/copilot", docs: "https://docs.github.com/en/copilot/how-tos/use-copilot-agents/use-copilot-cli", profileEnv: "COPILOT_HOME", approvals: "crane",
  },
  {
    id: "factory-droid", label: "Factory Droid", vendor: "Factory", transport: "acp", command: "droid", args: ["exec", "--output-format", "acp-daemon"],
    loginHint: { zh: "在终端运行 droid，按提示登录 Factory。", en: "Run droid in a terminal and sign in to Factory." },
    install: "npm install -g droid", docs: "https://factory.ai/product/cli", approvals: "crane",
  },
  {
    id: "grok", label: "Grok Build", vendor: "xAI", transport: "acp", command: "grok", args: ["agent", "stdio"], login: ["login"],
    install: "npm install -g @xai-official/grok", docs: "https://x.ai/cli", approvals: "crane",
  },
  {
    id: "opencode", label: "OpenCode", vendor: "OpenCode", transport: "acp", command: "opencode", args: ["acp"], login: ["auth", "login"],
    install: "npm install -g opencode-ai", docs: "https://opencode.ai", approvals: "crane",
  },
  {
    id: "qoder", label: "Qoder CLI", vendor: "Qoder", transport: "acp", command: "qodercli", args: ["--acp"],
    loginHint: { zh: "在终端运行 qodercli，按提示登录。", en: "Run qodercli in a terminal and sign in." },
    install: "npm install -g @qoder-ai/qodercli", docs: "https://qoder.com", approvals: "crane",
    note: { zh: "Qoder 订阅只通过官方 qodercli 使用。", en: "Qoder plans run only through the official qodercli." },
  },
  {
    id: "kimi-code", label: "Kimi Code", vendor: "Moonshot AI", transport: "acp", command: "kimi", args: ["acp"],
    loginHint: { zh: "在终端运行 kimi，按提示登录。", en: "Run kimi in a terminal and sign in." },
    install: "npm install -g @moonshot-ai/kimi-code", docs: "https://moonshotai.github.io/kimi-code/", approvals: "crane",
  },
  {
    id: "goose", label: "goose", vendor: "Block", transport: "acp", command: "goose", args: ["acp"], login: ["configure"],
    install: "https://block.github.io/goose/docs/getting-started/installation", docs: "https://block.github.io/goose/", approvals: "crane",
  },
  {
    id: "cursor", label: "Cursor CLI", vendor: "Cursor", transport: "acp", command: "cursor-agent", args: ["acp"], login: ["login"],
    install: "https://cursor.com/cli", docs: "https://cursor.com/cli", approvals: "crane",
  },
  {
    id: "claude-agent-acp", label: "Claude Agent (ACP)", vendor: "ACP · Zed", transport: "acp", command: "claude-agent-acp", args: [],
    loginHint: { zh: "它使用本机 claude CLI 的登录：先运行 claude auth login。", en: "It uses the local claude CLI's sign-in: run claude auth login first." },
    install: "npm install -g @agentclientprotocol/claude-agent-acp", docs: "https://github.com/agentclientprotocol/claude-agent-acp", profileEnv: "CLAUDE_CONFIG_DIR", approvals: "crane",
  },
  {
    id: "codex-acp", label: "Codex (ACP)", vendor: "ACP · Zed", transport: "acp", command: "codex-acp", args: [],
    loginHint: { zh: "它使用本机 codex 的登录：先运行 codex login。", en: "It uses the local codex sign-in: run codex login first." },
    install: "npm install -g @agentclientprotocol/codex-acp", docs: "https://github.com/agentclientprotocol/codex-acp", profileEnv: "CODEX_HOME", approvals: "crane",
  },
  {
    id: "antigravity", label: "Antigravity", vendor: "Google", transport: "acp", command: "agy", args: ["acp"],
    login: ["acp", "--login"],
    loginHint: {
      zh: "在终端运行 agy acp --login（隔离账号加 --gemini-dir <目录> --app-data-dir antigravity-acp）完成 Google 登录。",
      en: "Run agy acp --login (with --gemini-dir <dir> --app-data-dir antigravity-acp for isolated accounts) to complete Google sign-in.",
    },
    approvals: "crane",
    note: {
      zh: "原生驱动 Google Antigravity ACP（agy acp），支持 --gemini-dir 多账号配置隔离。",
      en: "Drives Google Antigravity ACP (agy acp) natively with --gemini-dir multi-account isolation.",
    },
    docs: "https://antigravity.google",
  },
  {
    id: "acp", label: "ACP agent", vendor: "Agent Client Protocol", transport: "acp", approvals: "crane",
    loginHint: { zh: "按该 agent 自己的文档登录。", en: "Sign in as that agent's own docs describe." },
    docs: "https://agentclientprotocol.com/get-started/registry",
  },
];

export const agentDef = (id: string) => AGENTS.find((a) => a.id === id);

/** Claude Code backends: the stream-json CLI path (default, fallback) and the official ACP adapter. */
export const CLAUDE_BACKENDS = ["stream-json", "acp"] as const;
/** npm package of the official adapter (renamed from @zed-industries/claude-code-acp, which is frozen at 0.16.2). */
export const CLAUDE_ACP_PACKAGE = "@agentclientprotocol/claude-agent-acp";

const ARG_RE = /^[^\0\r\n]{0,4096}$/;

const INSTANCE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

/** Validate role.runtime when it is an external runtime object. Returns errors (empty = valid). */
export function validateExternalRuntime(r: any): string[] {
  const e: string[] = [];
  if (!r || typeof r !== "object" || Array.isArray(r)) return ["runtime must be \"chat\", \"agent\" or an external runtime object"];
  for (const k of Object.keys(r)) if (!["kind", "agent", "command", "binaryPath", "args", "profileDir", "providerInstanceId", "model", "backend", "acpCommand", "acpArgs"].includes(k)) e.push(`runtime.${k} is not supported`);
  if (r.kind !== "external") e.push('runtime.kind must be "external"');
  const def = typeof r.agent === "string" ? agentDef(r.agent) : undefined;
  if (!def) e.push(`runtime.agent must be one of ${AGENTS.map((a) => a.id).join(", ")}`);
  if (r.command !== undefined && (typeof r.command !== "string" || !r.command.trim() || !ARG_RE.test(r.command))) e.push("runtime.command must be a non-empty string");
  if (r.binaryPath !== undefined && (typeof r.binaryPath !== "string" || !r.binaryPath.trim() || !ARG_RE.test(r.binaryPath))) e.push("runtime.binaryPath must be a non-empty string");
  if (def && !def.command && r.command === undefined && r.binaryPath === undefined) e.push(`runtime.agent "${def.id}" needs runtime.command`);
  if (r.args !== undefined && (!Array.isArray(r.args) || r.args.length > 64 || r.args.some((a: any) => typeof a !== "string" || !ARG_RE.test(a)))) e.push("runtime.args must be a list of at most 64 strings");
  if (r.profileDir !== undefined && (typeof r.profileDir !== "string" || !r.profileDir.trim() || !ARG_RE.test(r.profileDir) || /["'`$%]/.test(r.profileDir)))
    e.push("runtime.profileDir must be a path without quotes, $ or %");
  if (r.providerInstanceId !== undefined && (typeof r.providerInstanceId !== "string" || !INSTANCE_ID_RE.test(r.providerInstanceId)))
    e.push("runtime.providerInstanceId must be a valid instance id");
  if (r.model !== undefined && (typeof r.model !== "string" || !/^[\w.:/@+-]{1,128}$/.test(r.model))) e.push("runtime.model must be a model id");
  const claudeOnly = ["backend", "acpCommand", "acpArgs"].filter((k) => r[k] !== undefined);
  if (claudeOnly.length && r.agent !== "claude-code") e.push(`runtime.${claudeOnly[0]} is only supported for agent "claude-code"`);
  if (r.backend !== undefined && !CLAUDE_BACKENDS.includes(r.backend)) e.push(`runtime.backend must be ${CLAUDE_BACKENDS.map((b) => `"${b}"`).join(" or ")}`);
  if (r.acpCommand !== undefined && (typeof r.acpCommand !== "string" || !r.acpCommand.trim() || !ARG_RE.test(r.acpCommand))) e.push("runtime.acpCommand must be a non-empty string");
  if (r.acpArgs !== undefined && (!Array.isArray(r.acpArgs) || r.acpArgs.length > 64 || r.acpArgs.some((a: any) => typeof a !== "string" || !ARG_RE.test(a)))) e.push("runtime.acpArgs must be a list of at most 64 strings");
  return e;
}

/** Absolute profile dir (~ and relative paths resolved against the roles dir). */
export function resolveProfileDir(p: string | undefined, baseDir: string): string | undefined {
  if (!p) return undefined;
  const x = p.replace(/^~(?=$|[\\/])/, () => homedir());
  return isAbsolute(x) ? x : resolve(baseDir, x);
}

/**
 * Env the vendor CLI reads for its config home.
 * Never overrides HOME or USERPROFILE (preserving OS Keychain / Credential Manager).
 */
export function profileEnv(def: AgentDef, profileDir: string | undefined): Record<string, string> {
  if (!profileDir || !def.profileEnv) return {};
  return { [def.profileEnv]: profileDir };
}

function isExecutableFile(p: string): boolean {
  try { return statSync(p).isFile(); } catch { return false; }
}

function findExeOnPath(cmd: string, env: Record<string, string | undefined> = process.env): string | undefined {
  const exts = process.platform === "win32"
    ? ["", ...(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((e) => e.toLowerCase())]
    : [""];
  const tryFile = (p: string) => { for (const e of exts) { const f = p + e; if (isExecutableFile(f)) return f; } return undefined; };
  if (isAbsolute(cmd) || cmd.includes("/") || (process.platform === "win32" && cmd.includes("\\"))) return tryFile(cmd);
  for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter)) {
    if (!dir) continue;
    const f = tryFile(join(dir, cmd));
    if (f) return f;
  }
  return undefined;
}

function findManagedAntigravityBinary(toolsBase: string): string | undefined {
  if (!existsSync(toolsBase)) return undefined;
  const exeNames = process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy", "antigravity-acp"];
  const platKey = `${process.platform}-${process.arch}`;
  const platDirs = [join(toolsBase, platKey)];
  try {
    for (const ent of readdirSync(toolsBase, { withFileTypes: true })) {
      if (ent.isDirectory() && ent.name !== platKey) platDirs.push(join(toolsBase, ent.name));
    }
  } catch {}
  for (const platDir of platDirs) {
    if (!existsSync(platDir)) continue;
    const activePath = join(platDir, "active.json");
    if (existsSync(activePath)) {
      try {
        const active = JSON.parse(readFileSync(activePath, "utf8"));
        if (typeof active?.releaseId === "string" && active.releaseId) {
          for (const exe of exeNames) {
            const p = join(platDir, "versions", active.releaseId, exe);
            if (isExecutableFile(p)) return p;
          }
        }
      } catch {}
    }
    const versionsDir = join(platDir, "versions");
    if (existsSync(versionsDir)) {
      try {
        for (const ver of readdirSync(versionsDir, { withFileTypes: true })) {
          if (!ver.isDirectory()) continue;
          for (const exe of exeNames) {
            const p = join(versionsDir, ver.name, exe);
            if (isExecutableFile(p)) return p;
          }
        }
      } catch {}
    }
    for (const exe of exeNames) {
      const p = join(platDir, exe);
      if (isExecutableFile(p)) return p;
    }
  }
  for (const exe of exeNames) {
    const p = join(toolsBase, exe);
    if (isExecutableFile(p)) return p;
  }
  return undefined;
}

/**
 * Resolve the Antigravity ACP binary (`agy` / `agy.exe`) in strict precedence:
 *  1. explicit binaryPath
 *  2. ~/.crane/tools/antigravity-acp
 *  3. ~/.t3/tools/antigravity-acp
 *  4. PATH (agy / antigravity-acp)
 */
export function resolveAntigravityBinary(opts: { explicitPath?: string; craneHome?: string; userHome?: string; t3Dir?: string; env?: Record<string, string | undefined> } = {}): string | undefined {
  const userHome = opts.userHome ?? process.env.CRANE_USER_HOME ?? homedir();
  const craneHome = opts.craneHome ?? process.env.CRANE_HOME ?? join(userHome, ".crane");
  const t3Dir = opts.t3Dir ?? join(userHome, ".t3");
  const env = opts.env ?? process.env;
  if (opts.explicitPath) {
    const p = opts.explicitPath.replace(/^~(?=$|[\\/])/, () => userHome);
    const resolved = findExeOnPath(p, env) ?? (isExecutableFile(p) ? p : undefined);
    if (resolved) return resolved;
  }
  const fromCrane = findManagedAntigravityBinary(join(craneHome, "tools", "antigravity-acp"));
  if (fromCrane) return fromCrane;
  const fromT3 = findManagedAntigravityBinary(join(t3Dir, "tools", "antigravity-acp"));
  if (fromT3) return fromT3;
  return findExeOnPath("agy", env) ?? findExeOnPath("antigravity-acp", env);
}

/** Resolve executable for an external runtime config. */
export function resolveAgentCommand(
  def: AgentDef,
  cfg: Pick<ExternalRuntimeConfig, "command" | "binaryPath"> = {},
  opts: { craneHome?: string; userHome?: string; t3Dir?: string; env?: Record<string, string | undefined> } = {},
): string | undefined {
  const userHome = opts.userHome ?? process.env.CRANE_USER_HOME ?? homedir();
  const env = opts.env ?? process.env;
  if (cfg.binaryPath) {
    const p = cfg.binaryPath.replace(/^~(?=$|[\\/])/, () => userHome);
    return findExeOnPath(p, env) ?? p;
  }
  if (cfg.command) return cfg.command;
  if (def.id === "antigravity") return resolveAntigravityBinary(opts) ?? def.command;
  return def.command;
}

/** Build argv for an external runtime; Antigravity injects --gemini-dir when profileDir is set. */
export function resolveAgentArgs(def: AgentDef, cfg: Pick<ExternalRuntimeConfig, "args" | "profileDir"> = {}): string[] {
  if (def.id === "antigravity") {
    if (cfg.args?.length) {
      if (cfg.profileDir && !cfg.args.includes("--gemini-dir")) {
        return [...cfg.args, "--gemini-dir", cfg.profileDir, "--app-data-dir", "antigravity-acp"];
      }
      return [...cfg.args];
    }
    if (cfg.profileDir) {
      return ["acp", "--gemini-dir", cfg.profileDir, "--app-data-dir", "antigravity-acp"];
    }
    return [...(def.args ?? ["acp"])];
  }
  return [...(cfg.args ?? def.args ?? [])];
}
