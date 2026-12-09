/** 算力舱（QuotaConsoleModal）里的静态选项表：纯数据，从组件文件拆出。 */
export const QUICK_VAULT_BRANDS = [
  { id: "openrouter", label: "OpenRouter" },
  { id: "deepseek", label: "DeepSeek" },
  { id: "anthropic", label: "Anthropic" },
  { id: "openai", label: "OpenAI" },
  { id: "gemini", label: "Gemini" },
  { id: "qwen", label: "通义千问" },
  { id: "kimi", label: "Kimi" },
  { id: "nvidia", label: "NVIDIA" },
  { id: "volcengine", label: "火山方舟" },
  { id: "groq", label: "Groq" },
  { id: "ollama", label: "Ollama" },
];

export const CLI_AGENT_OPTIONS = [
  { value: "claude-code", label: "Claude Code" },
  { value: "codex", label: "Codex CLI" },
  { value: "antigravity", label: "Antigravity ACP" },
  { value: "gemini", label: "Gemini CLI" },
  { value: "copilot", label: "Copilot CLI" },
];

export const AUTH_STATUS_LABELS: Record<string, string> = {
  signed_in: "已登录",
  not_installed: "未安装",
  needs_login: "需登录",
  unknown: "待探测",
};

export const PICK_MODES = [
  { value: "rotate", label: "权重轮换" },
  { value: "order", label: "顺序优先" },
  { value: "usage", label: "最少使用" },
  { value: "fast", label: "首字最快" },
  { value: "drain", label: "用完再换" },
  { value: "smart", label: "智能余量" },
  { value: "pace", label: "到期前用完" },
  { value: "weight", label: "权重均衡" },
  { value: "cheap", label: "低价优先" },
  { value: "expiring", label: "临期优先" },
];

export const GROUP_STRATEGIES = [
  { value: "highest-quota", label: "最高余量优先" },
  { value: "idle-first", label: "闲置实例优先" },
  { value: "order", label: "顺序故障转移" },
  { value: "rotate", label: "负载均衡轮换" },
] as const;
