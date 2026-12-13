/// <reference types="vite/client" />
import { cleanSvg } from "./clean-brand-svg.mjs";

type BrandIconEntry = { mono: boolean; svg: string };

export interface ResolvedBrandSpec {
  key: string;
  fallback: boolean;
  mono: boolean;
  svg?: string;
  asset?: string;
  svgUrl?: string;
}

const svgAssets = typeof window === "undefined" ? {} : import.meta.glob<string>("../../../assets/brand-icons/*.svg", { query: "?url&no-inline", import: "default", eager: true });
const pngAssets = typeof window === "undefined" ? {} : import.meta.glob<string>("../../../assets/brand-icons/*.png", { query: "?url&no-inline", import: "default", eager: true });
const assetDirectory = "../../../assets/brand-icons/";
const loadedSvg = new Map<string, Promise<string>>();

// Every brand mark is an official asset in assets/brand-icons/ (sources: assets/brand-icons/SOURCES.md).
// No hand-drawn marks: unknown or generic ids fall back to the neutral agent glyph.
const BESPOKE_SVGS: Record<string, BrandIconEntry> = {};

const ALIAS_MAP: Record<string, string> = {
  // Routes identify the provider. An Anthropic wire format does not mean Claude.
  "deepseek-anthropic": "deepseek-color",
  "kimi-code-anthropic-cn": "kimi",
  "kimi-code-anthropic-intl": "kimi",
  "minimax-m-plan-anthropic": "minimax-color",
  "mimo-token-plan-anthropic-cn": "xiaomimimo",
  "mimo-token-plan-anthropic-sgp": "xiaomimimo",
  "mimo-token-plan-anthropic-ams": "xiaomimimo",
  "azure-openai": "azure-color",
  "baidu-qianfan": "baiducloud-color",
  "bailian-token-plan": "bailian-color",
  "tencent-tokenhub": "tencentcloud-color",
  "zai-coding": "zai",
  "new-api": "newapi-color",
  "302ai": "ai302-color",
  nous: "nousresearch",
  "opencode-zen": "opencode",
  clinepass: "cline",
  "factory-droid": "factory",
  "claude-agent-acp": "claude-color",
  "codex-acp": "codex-color",
  "antigravity-acp": "antigravity-color",
  "mcp-filesystem": "mcp",
  "crane-persona": "crane-color",
  "lm-studio": "lmstudio",
  "aws-bedrock": "bedrock-color",
  "kilo-gateway": "kilo",
  "together-ai": "together-color",
  "moonshot-cn": "kimi",
  "openai-responses": "openai",
  "飞书": "lark-color",
  "企业微信": "wecom-color",
  "微信": "wechat-color",
  "钉钉": "dingtalk-color",
  "基元律动": "tokenrhythm-color",
  claude: "claude-color",
  "claude-code": "claude-color",
  anthropic: "anthropic",
  codex: "codex-color",
  openai: "openai",
  dot: "chatgpt",
  "chatgpt-dot": "chatgpt",
  chatgpt: "chatgpt",
  hark: "hark",
  muse: "muse-color",
  "meta-muse": "muse-color",
  hermes: "hermes-color",
  cue: "cue-color",
  antigravity: "antigravity-color",
  "antigravity-web": "antigravity-color",
  "agy-cli": "antigravity-color",
  google: "google-color",
  gemini: "gemini-color",
  "gemini-cli": "gemini-color",
  copilot: "githubcopilot",
  "github-copilot": "githubcopilot",
  deepseek: "deepseek-color",
  grok: "grok-color",
  xai: "xai",
  kiro: "kiro-color",
  workbuddy: "workbuddy-color",
  "workbuddy-ai": "workbuddy-color",
  trae: "trae",
  "trae-cn": "trae",
  "trae-global": "trae",
  codearts: "huaweicloud-color",
  huawei: "huawei-color",
  "minimax-code": "minimax-color",
  "minimax-code-global": "minimax-color",
  minimax: "minimax-color",
  zcode: "zcode-color",
  qoder: "qoder",
  kimi: "kimi",
  moonshot: "moonshot",
  zed: "zed",
  factory: "factory",
  mimo: "xiaomimimo",
  xiaomimimo: "xiaomimimo",
  magpie: "magpie",
  openrouter: "openrouter",
  nvidia: "nvidia-color",
  "nvidia-nim": "nvidia-color",
  kilo: "kilo",
  volcengine: "volcengine-color",
  doubao: "doubao-color",
  hunyuan: "hunyuan-color",
  stepfun: "stepfun-color",
  groq: "groq",
  mistral: "mistral-color",
  cursor: "cursor",
  qwen: "qwen-color",
  dashscope: "bailian-color",
  alibabacloud: "alibabacloud-color",
  glm: "zhipu-color",
  zhipu: "zhipu-color",
  zai: "zai",
  siliconflow: "siliconcloud-color",
  siliconcloud: "siliconcloud-color",
  ollama: "ollama",
  lmstudio: "lmstudio",
  cloudflare: "cloudflare-color",
  vercel: "vercel",
  perplexity: "perplexity-color",
  huggingface: "huggingface-color",
  bedrock: "bedrock-color",
  aws: "aws",
  azure: "azure-color",
  vertexai: "vertexai-color",
  cline: "cline",
  opencode: "opencode",
  slack: "slack-color",
  "slack-socket": "slack-color",
  telegram: "telegram-color",
  discord: "discord-color",
  lark: "lark-color",
  feishu: "lark-color",
  larksuite: "lark-color",
  github: "github",
  gitlab: "gitlab-color",
  gitea: "gitea-color",
  forgejo: "forgejo-color",
  linear: "linear-color",
  wechat: "wechat-color",
  weixin: "wechat-color",
  wecom: "wecom-color",
  "wechat-work": "wecom-color",
  dingtalk: "dingtalk-color",
  dingding: "dingtalk-color",
  qq: "qq",
  whatsapp: "whatsapp-color",
  mcp: "mcp",
  tokenrhythm: "tokenrhythm-color",
  raccoon: "raccoon-color",
  officeace: "raccoon-color",
  crane: "crane-color",
  "crane-role": "crane-color",
  "crane-app": "crane-color",
  "crane-color": "crane-color",
  instabox: "instabox-color",
  vps: "vps-color",
};

export const FALLBACK_SVG: BrandIconEntry = {
  mono: true,
  svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false"><rect x="3.5" y="3.5" width="17" height="17" rx="4.5" stroke="currentColor" stroke-width="1.8"/><path d="M8.5 12H15.5M12 8.5V15.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
};

function exactBrand(key: string, embedded?: Record<string, BrandIconEntry>): ResolvedBrandSpec | undefined {
  if (Object.hasOwn(BESPOKE_SVGS, key)) return { key, ...BESPOKE_SVGS[key], fallback: false };
  if (embedded && Object.hasOwn(embedded, key)) return { key, ...embedded[key], fallback: false };
  const asset = pngAssets[`${assetDirectory}${key}.png`];
  if (asset) return { key, mono: false, asset, fallback: false };
  const svgUrl = svgAssets[`${assetDirectory}${key}.svg`];
  if (svgUrl) return { key, mono: !key.endsWith("-color"), svgUrl, fallback: false };
  return undefined;
}

export function loadBrandSvg(url: string, mono: boolean) {
  let promise = loadedSvg.get(url);
  if (!promise) {
    promise = fetch(url).then((response) => {
      if (!response.ok) throw new Error("Local brand icon unavailable");
      return response.text();
    }).then((source) => {
      if (!source.trimStart().startsWith("<")) throw new Error("Invalid local SVG");
      const svg = cleanSvg(source, mono);
      if (!svg.startsWith("<svg ")) throw new Error("Invalid local SVG");
      return svg;
    }).catch((error) => {
      loadedSvg.delete(url);
      throw error;
    });
    loadedSvg.set(url, promise);
  }
  return promise;
}

// Known regional/plan variants and anchored model IDs. Keep free-form account names generic.
const BRAND_FAMILIES: ReadonlyArray<[RegExp, string]> = [
  [/^kimi(?:-code)?(?:-cn|-intl)?$/, "kimi"],
  [/^minimax-(?:m-plan|cn)$/, "minimax"],
  [/^mimo-token-plan-(?:cn|sgp|ams)$/, "mimo"],
  [/^(?:glm-cn|zhipu-coding)$/, "zhipu"],
  [/^qwen-(?:cn|intl|token-plan)$/, "qwen"],
  [/^siliconflow-(?:cn|intl)$/, "siliconflow"],
  [/^stepfun-intl$/, "stepfun"],
  [/^volcengine-coding$/, "volcengine"],
  [/^ollama-cloud$/, "ollama"],
  [/^(?:openai\/)?gpt-\d[\w.-]*$/, "openai"],
  [/^(?:anthropic\/)?claude-(?:\d|opus|sonnet|haiku)[\w.-]*$/, "claude"],
  [/^(?:google\/)?gemini-\d[\w.-]*$/, "gemini"],
  [/^deepseek-(?:chat|reasoner|[rv]\d[\w.-]*)$/, "deepseek"],
  [/^qwen\d[\w.-]*$/, "qwen"],
];

export function resolveBrandSpec(rawInput?: string | null, embedded?: Record<string, BrandIconEntry>): ResolvedBrandSpec {
  const raw = String(rawInput ?? "").trim().toLowerCase();
  if (!raw) return { key: "unknown", ...FALLBACK_SVG, fallback: true };

  // 1. Direct match in bespoke or vendored maps
  const mapped = Object.hasOwn(ALIAS_MAP, raw) ? ALIAS_MAP[raw] : raw;
  const exact = Object.hasOwn(BESPOKE_SVGS, raw) ? exactBrand(raw, embedded)
    : exactBrand(mapped, embedded) ?? exactBrand(raw, embedded) ?? exactBrand(`${raw}-color`, embedded);
  if (exact) return exact;

  // A substring is not an identity: e.g. "personalized" is not Zed, "animal" is not NIM.
  const plugin = /^opencode-(kiro|workbuddy|trae|codearts|raccoon|qoder|minimax|cursor|zed|factory|grok|mimo|antigravity)-auth$/.exec(raw);
  const target = plugin?.[1] ?? BRAND_FAMILIES.find(([pattern]) => pattern.test(raw))?.[1];
  if (target) {
    const family = exactBrand(ALIAS_MAP[target] ?? target, embedded);
    if (family) return family;
  }

  return { key: raw, ...FALLBACK_SVG, fallback: true };
}
