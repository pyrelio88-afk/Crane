/**
 * 供应商预设：账号里写 "preset": "deepseek" 即可自动补全协议、baseUrl 和默认 key 环境变量，
 * 任何字段都可以在账号里覆盖。收录官方接口与用户自己管理的本地网关。
 * Base URLs verified against vendor docs on 2026-11-17 (see `docs` for each).
 *
 * Note: Crane's anthropic adapter posts to `${baseUrl}/messages`, so Anthropic-compatible
 * vendor endpoints carry the trailing `/v1` that the official SDKs would append.
 */
import { CRANE_USER_AGENT } from "../version.ts";

export interface Preset {
  id: string;
  label: string;
  provider: "openai" | "anthropic";
  baseUrl: string;
  apiKeyEnv?: string;
  /** Credential header: Anthropic-compatible APIs default to x-api-key, OpenAI-compatible ones to a Bearer token;
   *  "api-key" is Azure OpenAI's header. */
  apiKeyAuth?: "x-api-key" | "bearer" | "api-key";
  keyOptional?: boolean;           // local servers ignore the key
  region?: "cn" | "intl" | "local" | "global";
  headers?: Record<string, string>;
  /** Set false for servers that reject stream_options.include_usage. */
  streamUsage?: boolean;
  docs: string;
}

export function isMagpieLoopbackGateway(url: URL, configuredPort?: string | ((port: string) => boolean)): boolean {
  const host = url.hostname.replace(/\.$/, "");
  const loopback = host === "localhost" || host.startsWith("127.") || host === "[::1]" || host === "0.0.0.0";
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return loopback && (port === "3425" || (typeof configuredPort === "function" ? configuredPort(port) : port === configuredPort));
}

export const PRESETS: Record<string, Preset> = {
  openai: { id: "openai", label: "OpenAI", provider: "openai", baseUrl: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY", region: "global", docs: "https://platform.openai.com/docs/api-reference" },
  anthropic: { id: "anthropic", label: "Anthropic", provider: "anthropic", baseUrl: "https://api.anthropic.com/v1", apiKeyEnv: "ANTHROPIC_API_KEY", region: "global", docs: "https://docs.anthropic.com/en/api/messages" },
  deepseek: { id: "deepseek", label: "DeepSeek", provider: "openai", baseUrl: "https://api.deepseek.com", apiKeyEnv: "DEEPSEEK_API_KEY", region: "cn", docs: "https://api-docs.deepseek.com/" },
  "deepseek-anthropic": { id: "deepseek-anthropic", label: "DeepSeek (Anthropic API)", provider: "anthropic", baseUrl: "https://api.deepseek.com/anthropic/v1", apiKeyEnv: "DEEPSEEK_API_KEY", region: "cn", docs: "https://api-docs.deepseek.com/" },
  "kimi-cn": { id: "kimi-cn", label: "Kimi 月之暗面（国内）", provider: "openai", baseUrl: "https://api.moonshot.cn/v1", apiKeyEnv: "MOONSHOT_API_KEY", region: "cn", docs: "https://platform.moonshot.cn/docs/guide/start-using-kimi-api" },
  "kimi-intl": { id: "kimi-intl", label: "Kimi Platform API (international, pay-as-you-go)", provider: "openai", baseUrl: "https://api.moonshot.ai/v1", apiKeyEnv: "MOONSHOT_API_KEY", region: "intl", docs: "https://platform.moonshot.ai/docs/guide/start-using-kimi-api" },
  // Kimi Code is a separate membership product. Its official docs explicitly authorize third-party tools
  // when users supply a Kimi Code Console API key, and require the client to retain its truthful User-Agent.
  "kimi-code-cn": { id: "kimi-code-cn", label: "Kimi Code 订阅 API Key（中国）", provider: "openai", baseUrl: "https://api.kimi.com/coding/v1", apiKeyEnv: "KIMI_CODE_API_KEY", region: "cn", headers: { "User-Agent": CRANE_USER_AGENT }, docs: "https://www.kimi.com/code/docs/en/" },
  "kimi-code-intl": { id: "kimi-code-intl", label: "Kimi Code subscription API key (international)", provider: "openai", baseUrl: "https://api.kimi.ai/coding/v1", apiKeyEnv: "KIMI_CODE_API_KEY", region: "intl", headers: { "User-Agent": CRANE_USER_AGENT }, docs: "https://www.kimi.com/code/docs/en/" },
  "kimi-code-anthropic-cn": { id: "kimi-code-anthropic-cn", label: "Kimi Code 订阅 API Key · Anthropic 协议（中国）", provider: "anthropic", baseUrl: "https://api.kimi.com/coding/v1", apiKeyEnv: "KIMI_CODE_API_KEY", region: "cn", headers: { "User-Agent": CRANE_USER_AGENT }, docs: "https://www.kimi.com/code/docs/en/" },
  "kimi-code-anthropic-intl": { id: "kimi-code-anthropic-intl", label: "Kimi Code subscription API key · Anthropic protocol (international)", provider: "anthropic", baseUrl: "https://api.kimi.ai/coding/v1", apiKeyEnv: "KIMI_CODE_API_KEY", region: "intl", headers: { "User-Agent": CRANE_USER_AGENT }, docs: "https://www.kimi.com/code/docs/en/" },
  // MiniMax's M Plan docs explicitly provide API keys for third-party AI tools. Crane's Anthropic
  // adapter appends /messages directly, so these base URLs include the documented /v1 path.
  "minimax-m-plan": { id: "minimax-m-plan", label: "MiniMax M Plan subscription API key", provider: "openai", baseUrl: "https://api.minimax.io/v1", apiKeyEnv: "MINIMAX_M_PLAN_API_KEY", region: "intl", docs: "https://platform.minimax.io/docs/m-plan/other-tools" },
  "minimax-m-plan-anthropic": { id: "minimax-m-plan-anthropic", label: "MiniMax M Plan subscription API key · Anthropic protocol", provider: "anthropic", baseUrl: "https://api.minimax.io/anthropic/v1", apiKeyEnv: "MINIMAX_M_PLAN_API_KEY", apiKeyAuth: "bearer", region: "intl", docs: "https://platform.minimax.io/docs/m-plan/other-tools" },
  // Xiaomi Token Plan is distinct from pay-as-you-go MiMo API keys; plans use a dedicated regional endpoint.
  "mimo-token-plan-cn": { id: "mimo-token-plan-cn", label: "Xiaomi MiMo Token Plan subscription key (China)", provider: "openai", baseUrl: "https://token-plan-cn.xiaomimimo.com/v1", apiKeyEnv: "MIMO_TOKEN_PLAN_API_KEY", region: "cn", docs: "https://mimo.mi.com/docs/en-US/quick-start/summary/first-api-call" },
  "mimo-token-plan-sgp": { id: "mimo-token-plan-sgp", label: "Xiaomi MiMo Token Plan subscription key (Singapore)", provider: "openai", baseUrl: "https://token-plan-sgp.xiaomimimo.com/v1", apiKeyEnv: "MIMO_TOKEN_PLAN_API_KEY", region: "intl", docs: "https://mimo.mi.com/docs/en-US/tokenplan/Token%20Plan/subscription" },
  "mimo-token-plan-ams": { id: "mimo-token-plan-ams", label: "Xiaomi MiMo Token Plan subscription key (Europe)", provider: "openai", baseUrl: "https://token-plan-ams.xiaomimimo.com/v1", apiKeyEnv: "MIMO_TOKEN_PLAN_API_KEY", region: "intl", docs: "https://mimo.mi.com/docs/en-US/tokenplan/Token%20Plan/subscription" },
  "mimo-token-plan-anthropic-cn": { id: "mimo-token-plan-anthropic-cn", label: "Xiaomi MiMo Token Plan · Anthropic protocol (China)", provider: "anthropic", baseUrl: "https://token-plan-cn.xiaomimimo.com/anthropic/v1", apiKeyEnv: "MIMO_TOKEN_PLAN_API_KEY", region: "cn", docs: "https://mimo.mi.com/docs/en-US/quick-start/summary/first-api-call" },
  "mimo-token-plan-anthropic-sgp": { id: "mimo-token-plan-anthropic-sgp", label: "Xiaomi MiMo Token Plan · Anthropic protocol (Singapore)", provider: "anthropic", baseUrl: "https://token-plan-sgp.xiaomimimo.com/anthropic/v1", apiKeyEnv: "MIMO_TOKEN_PLAN_API_KEY", region: "intl", docs: "https://mimo.mi.com/docs/en-US/tokenplan/Token%20Plan/subscription" },
  "mimo-token-plan-anthropic-ams": { id: "mimo-token-plan-anthropic-ams", label: "Xiaomi MiMo Token Plan · Anthropic protocol (Europe)", provider: "anthropic", baseUrl: "https://token-plan-ams.xiaomimimo.com/anthropic/v1", apiKeyEnv: "MIMO_TOKEN_PLAN_API_KEY", region: "intl", docs: "https://mimo.mi.com/docs/en-US/tokenplan/Token%20Plan/subscription" },
  "glm-cn": { id: "glm-cn", label: "智谱 GLM（国内）", provider: "openai", baseUrl: "https://open.bigmodel.cn/api/paas/v4", apiKeyEnv: "ZHIPU_API_KEY", region: "cn", docs: "https://docs.bigmodel.cn/cn/guide/develop/openai/introduction" },
  zai: { id: "zai", label: "Z.ai GLM (international)", provider: "openai", baseUrl: "https://api.z.ai/api/paas/v4", apiKeyEnv: "ZAI_API_KEY", region: "intl", docs: "https://docs.z.ai/guides/overview/quick-start" },
  "qwen-cn": { id: "qwen-cn", label: "通义千问 DashScope（北京）", provider: "openai", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", apiKeyEnv: "DASHSCOPE_API_KEY", region: "cn", docs: "https://help.aliyun.com/zh/model-studio/base-url" },
  "qwen-intl": { id: "qwen-intl", label: "Qwen DashScope (Singapore)", provider: "openai", baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", apiKeyEnv: "DASHSCOPE_API_KEY", region: "intl", docs: "https://www.alibabacloud.com/help/en/model-studio/base-url" },
  openrouter: { id: "openrouter", label: "OpenRouter", provider: "openai", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", region: "global", headers: { "X-OpenRouter-Title": "Crane" }, docs: "https://openrouter.ai/docs/quickstart" },
  "siliconflow-cn": { id: "siliconflow-cn", label: "硅基流动（国内）", provider: "openai", baseUrl: "https://api.siliconflow.cn/v1", apiKeyEnv: "SILICONFLOW_API_KEY", region: "cn", docs: "https://docs.siliconflow.cn/cn/userguide/quickstart" },
  "siliconflow-intl": { id: "siliconflow-intl", label: "SiliconFlow (global)", provider: "openai", baseUrl: "https://api.siliconflow.com/v1", apiKeyEnv: "SILICONFLOW_API_KEY", region: "intl", docs: "https://docs.siliconflow.com/en/userguide/quickstart" },
  gemini: { id: "gemini", label: "Google Gemini (OpenAI-compatible, beta)", provider: "openai", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", apiKeyEnv: "GEMINI_API_KEY", region: "global", docs: "https://ai.google.dev/gemini-api/docs/openai" },
  nvidia: { id: "nvidia", label: "NVIDIA NIM", provider: "openai", baseUrl: "https://integrate.api.nvidia.com/v1", apiKeyEnv: "NVIDIA_API_KEY", region: "global", docs: "https://build.nvidia.com/explore/discover" },
  kilo: { id: "kilo", label: "Kilo Gateway", provider: "openai", baseUrl: "https://api.kilo.ai/api/openrouter", apiKeyEnv: "KILO_API_KEY", region: "global", docs: "https://kilo.ai/docs/gateway" },
  tokenrhythm: { id: "tokenrhythm", label: "基元律动 (TokenRhythm)", provider: "openai", baseUrl: "https://tokenrhythm.studio/v1", apiKeyEnv: "TOKENRHYTHM_API_KEY", region: "cn", docs: "https://tokenrhythm.studio/" },
  xai: { id: "xai", label: "xAI Grok", provider: "openai", baseUrl: "https://api.x.ai/v1", apiKeyEnv: "XAI_API_KEY", region: "global", docs: "https://docs.x.ai/docs/api-reference" },
  volcengine: { id: "volcengine", label: "火山引擎 豆包 (Volcengine Ark)", provider: "openai", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", apiKeyEnv: "ARK_API_KEY", region: "cn", docs: "https://www.volcengine.com/docs/82379" },
  hunyuan: { id: "hunyuan", label: "腾讯混元 (Tencent Hunyuan)", provider: "openai", baseUrl: "https://api.hunyuan.cloud.tencent.com/v1", apiKeyEnv: "HUNYUAN_API_KEY", region: "cn", docs: "https://cloud.tencent.com/document/product/1729" },
  stepfun: { id: "stepfun", label: "阶跃星辰 (StepFun)", provider: "openai", baseUrl: "https://api.stepfun.com/v1", apiKeyEnv: "STEPFUN_API_KEY", region: "cn", docs: "https://platform.stepfun.com/docs/overview/concept" },
  groq: { id: "groq", label: "Groq", provider: "openai", baseUrl: "https://api.groq.com/openai/v1", apiKeyEnv: "GROQ_API_KEY", region: "global", docs: "https://console.groq.com/docs/openai" },
  mistral: { id: "mistral", label: "Mistral AI", provider: "openai", baseUrl: "https://api.mistral.ai/v1", apiKeyEnv: "MISTRAL_API_KEY", region: "global", docs: "https://docs.mistral.ai/api/" },
  "new-api": { id: "new-api", label: "New API / One API 聚合网关", provider: "openai", baseUrl: "http://127.0.0.1:3000/v1", apiKeyEnv: "NEW_API_KEY", region: "local", docs: "https://github.com/QuantumNous/new-api" },
  ollama: { id: "ollama", label: "Ollama (local)", provider: "openai", baseUrl: "http://localhost:11434/v1", keyOptional: true, region: "local", docs: "https://docs.ollama.com/api/openai-compatibility" },
  lmstudio: { id: "lmstudio", label: "LM Studio (local)", provider: "openai", baseUrl: "http://localhost:1234/v1", keyOptional: true, region: "local", streamUsage: false, docs: "https://lmstudio.ai/docs/developer/openai-compat" },
  // From the Magpie preset collection (yetone/magpie internal/provider/presets.go, MIT) plus common OpenAI-compatible vendors.
  minimax: { id: "minimax", label: "MiniMax 按量付费 (international)", provider: "openai", baseUrl: "https://api.minimax.io/v1", apiKeyEnv: "MINIMAX_API_KEY", region: "intl", docs: "https://platform.minimax.io" },
  "minimax-cn": { id: "minimax-cn", label: "MiniMax 按量付费（国内）", provider: "openai", baseUrl: "https://api.minimaxi.com/v1", apiKeyEnv: "MINIMAX_API_KEY", region: "cn", docs: "https://platform.minimaxi.com" },
  "zhipu-coding": { id: "zhipu-coding", label: "智谱 GLM Coding Plan（国内）", provider: "openai", baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4", apiKeyEnv: "ZHIPU_API_KEY", region: "cn", docs: "https://open.bigmodel.cn" },
  "zai-coding": { id: "zai-coding", label: "Z.ai GLM Coding Plan (international)", provider: "openai", baseUrl: "https://api.z.ai/api/coding/paas/v4", apiKeyEnv: "ZAI_API_KEY", region: "intl", docs: "https://z.ai" },
  "stepfun-intl": { id: "stepfun-intl", label: "StepFun (international)", provider: "openai", baseUrl: "https://api.stepfun.ai/v1", apiKeyEnv: "STEPFUN_API_KEY", region: "intl", docs: "https://platform.stepfun.ai" },
  longcat: { id: "longcat", label: "美团 LongCat", provider: "openai", baseUrl: "https://api.longcat.chat/openai/v1", apiKeyEnv: "LONGCAT_API_KEY", region: "cn", docs: "https://longcat.chat/platform/docs/zh/api-docs" },
  "baidu-qianfan": { id: "baidu-qianfan", label: "百度千帆 Qianfan", provider: "openai", baseUrl: "https://qianfan.baidubce.com/v2", apiKeyEnv: "QIANFAN_API_KEY", region: "cn", docs: "https://cloud.baidu.com/doc/qianfan/s/Dmrabu8b6" },
  "tencent-tokenhub": { id: "tencent-tokenhub", label: "腾讯云 TokenHub", provider: "openai", baseUrl: "https://tokenhub.tencentmaas.com/v1", apiKeyEnv: "TENCENT_TOKENHUB_API_KEY", region: "cn", docs: "https://cloud.tencent.com/document/product/1823/130060" },
  huaweicloud: { id: "huaweicloud", label: "华为云 MaaS", provider: "openai", baseUrl: "https://api.modelarts-maas.com/openai/v1", apiKeyEnv: "HUAWEICLOUD_MAAS_API_KEY", region: "cn", docs: "https://support.huaweicloud.com/Token-plan-maas/tokenplan-maas-0001.html" },
  "volcengine-coding": { id: "volcengine-coding", label: "火山方舟 Coding Plan", provider: "openai", baseUrl: "https://ark.cn-beijing.volces.com/api/coding/v3", apiKeyEnv: "ARK_API_KEY", region: "cn", docs: "https://www.volcengine.com/docs/82379/1925114" },
  "qwen-token-plan": { id: "qwen-token-plan", label: "千问 Token Plan", provider: "openai", baseUrl: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1", apiKeyEnv: "QWEN_TOKEN_PLAN_API_KEY", region: "cn", docs: "https://platform.qianwenai.com/docs/token-plan/overview" },
  "bailian-token-plan": { id: "bailian-token-plan", label: "阿里云百炼 Token Plan（北京）", provider: "openai", baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1", apiKeyEnv: "DASHSCOPE_API_KEY", region: "cn", docs: "https://help.aliyun.com/zh/model-studio/token-plan-overview" },
  azure: { id: "azure", label: "Azure OpenAI（填写你的资源地址）", provider: "openai", baseUrl: "https://YOUR-RESOURCE.openai.azure.com/openai/v1", apiKeyEnv: "AZURE_OPENAI_API_KEY", apiKeyAuth: "api-key", region: "global", docs: "https://ai.azure.com" },
  bedrock: { id: "bedrock", label: "Amazon Bedrock (API key, us-east-1)", provider: "openai", baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1", apiKeyEnv: "AWS_BEARER_TOKEN_BEDROCK", region: "global", docs: "https://aws.amazon.com/bedrock/" },
  "ollama-cloud": { id: "ollama-cloud", label: "Ollama Cloud", provider: "openai", baseUrl: "https://ollama.com/v1", apiKeyEnv: "OLLAMA_API_KEY", region: "global", docs: "https://docs.ollama.com/cloud" },
  nous: { id: "nous", label: "Nous Portal", provider: "openai", baseUrl: "https://inference-api.nousresearch.com/v1", apiKeyEnv: "NOUS_API_KEY", region: "global", docs: "https://portal.nousresearch.com" },
  vercel: { id: "vercel", label: "Vercel AI Gateway", provider: "openai", baseUrl: "https://ai-gateway.vercel.sh/v1", apiKeyEnv: "AI_GATEWAY_API_KEY", region: "global", docs: "https://vercel.com/docs/ai-gateway" },
  together: { id: "together", label: "Together AI", provider: "openai", baseUrl: "https://api.together.xyz/v1", apiKeyEnv: "TOGETHER_API_KEY", region: "global", docs: "https://api.together.ai" },
  fireworks: { id: "fireworks", label: "Fireworks AI", provider: "openai", baseUrl: "https://api.fireworks.ai/inference/v1", apiKeyEnv: "FIREWORKS_API_KEY", region: "global", docs: "https://fireworks.ai" },
  modelscope: { id: "modelscope", label: "魔搭 ModelScope", provider: "openai", baseUrl: "https://api-inference.modelscope.cn/v1", apiKeyEnv: "MODELSCOPE_API_KEY", region: "cn", docs: "https://modelscope.cn/docs/model-service/API-Inference/intro" },
  aihubmix: { id: "aihubmix", label: "AiHubMix", provider: "openai", baseUrl: "https://aihubmix.com/v1", apiKeyEnv: "AIHUBMIX_API_KEY", region: "global", docs: "https://aihubmix.com" },
  "302ai": { id: "302ai", label: "302.AI", provider: "openai", baseUrl: "https://api.302.ai/v1", apiKeyEnv: "AI302_API_KEY", region: "global", docs: "https://302.ai" },
  cherryin: { id: "cherryin", label: "CherryIN", provider: "openai", baseUrl: "https://open.cherryin.ai/v1", apiKeyEnv: "CHERRYIN_API_KEY", region: "global", docs: "https://open.cherryin.ai" },
  pipellm: { id: "pipellm", label: "PipeLLM", provider: "openai", baseUrl: "https://api.pipellm.ai/openai/v1", apiKeyEnv: "PIPELLM_API_KEY", region: "global", docs: "https://www.pipellm.ai" },
  gmicloud: { id: "gmicloud", label: "GMI Cloud", provider: "openai", baseUrl: "https://api.gmi-serving.com/v1", apiKeyEnv: "GMI_API_KEY", region: "global", docs: "https://www.gmicloud.ai" },
  "opencode-zen": { id: "opencode-zen", label: "OpenCode Zen", provider: "openai", baseUrl: "https://opencode.ai/zen/v1", apiKeyEnv: "OPENCODE_API_KEY", region: "global", docs: "https://opencode.ai/docs/zen" },
  clinepass: { id: "clinepass", label: "ClinePass", provider: "openai", baseUrl: "https://api.cline.bot/api/v1", apiKeyEnv: "CLINE_API_KEY", region: "global", docs: "https://docs.cline.bot/getting-started/clinepass" },
  commandcode: { id: "commandcode", label: "Command Code", provider: "openai", baseUrl: "https://api.commandcode.ai/provider/v1", apiKeyEnv: "COMMANDCODE_API_KEY", region: "global", docs: "https://commandcode.ai/docs/provider" },
  yylx: { id: "yylx", label: "鱼鱼连线", provider: "openai", baseUrl: "https://app.yylx.io/v1", apiKeyEnv: "YYLX_API_KEY", region: "global", docs: "https://yylx.io" },
  aigocode: { id: "aigocode", label: "AIGoCode", provider: "openai", baseUrl: "https://api.aigocode.dev/v1", apiKeyEnv: "AIGOCODE_API_KEY", region: "global", docs: "https://www.aigocode.net" },
  perplexity: { id: "perplexity", label: "Perplexity Sonar", provider: "openai", baseUrl: "https://api.perplexity.ai", apiKeyEnv: "PERPLEXITY_API_KEY", region: "global", docs: "https://docs.perplexity.ai" },
  cerebras: { id: "cerebras", label: "Cerebras", provider: "openai", baseUrl: "https://api.cerebras.ai/v1", apiKeyEnv: "CEREBRAS_API_KEY", region: "global", docs: "https://inference-docs.cerebras.ai" },
  deepinfra: { id: "deepinfra", label: "DeepInfra", provider: "openai", baseUrl: "https://api.deepinfra.com/v1/openai", apiKeyEnv: "DEEPINFRA_API_KEY", region: "global", docs: "https://deepinfra.com/docs" },
  novita: { id: "novita", label: "Novita AI", provider: "openai", baseUrl: "https://api.novita.ai/v3/openai", apiKeyEnv: "NOVITA_API_KEY", region: "global", docs: "https://novita.ai/docs" },
  sambanova: { id: "sambanova", label: "SambaNova Cloud", provider: "openai", baseUrl: "https://api.sambanova.ai/v1", apiKeyEnv: "SAMBANOVA_API_KEY", region: "global", docs: "https://docs.sambanova.ai" },
  omlx: { id: "omlx", label: "oMLX (local)", provider: "openai", baseUrl: "http://localhost:8000/v1", keyOptional: true, region: "local", docs: "https://omlx.ai" },
  "mlx-serve": { id: "mlx-serve", label: "MLX-Serve (local)", provider: "openai", baseUrl: "http://localhost:11234/v1", keyOptional: true, region: "local", docs: "https://github.com/ddalcu/mlx-serve" },
  gpustack: { id: "gpustack", label: "GPUStack (self-hosted)", provider: "openai", baseUrl: "http://localhost/v1", apiKeyEnv: "GPUSTACK_API_KEY", region: "local", docs: "https://github.com/gpustack/gpustack" },
};

/** Aliases accepted for convenience. */
const ALIASES: Record<string, string> = {
  moonshot: "kimi-cn", "moonshot-cn": "kimi-cn", kimi: "kimi-cn", zhipu: "glm-cn", glm: "glm-cn", bigmodel: "glm-cn", "z.ai": "zai",
  qwen: "qwen-cn", dashscope: "qwen-cn", siliconflow: "siliconflow-cn", "lm-studio": "lmstudio", google: "gemini",
  oneapi: "new-api", newapi: "new-api", "one-api": "new-api",
  "nvidia-nim": "nvidia", "kilo-gateway": "kilo", doubao: "volcengine", ark: "volcengine", grok: "xai",
  "azure-openai": "azure", "aws-bedrock": "bedrock", qianfan: "baidu-qianfan", wenxin: "baidu-qianfan", tokenhub: "tencent-tokenhub", "together-ai": "together", "302.ai": "302ai",
};

export function getPreset(id: string): Preset | undefined {
  return PRESETS[id] ?? PRESETS[ALIASES[id]];
}

/** Fill an account from its preset. Explicit account fields always win. */
export function applyPreset<T extends Record<string, any>>(account: T): T & Partial<Preset> & { apiKey?: string } {
  if (!account.preset) return account;
  const p = getPreset(account.preset);
  if (!p) throw new Error(`account ${account.id}: unknown preset "${account.preset}" (known: ${Object.keys(PRESETS).join(", ")})`);
  return {
    provider: p.provider,
    baseUrl: p.baseUrl,
    ...(p.apiKeyEnv && !account.apiKey ? { apiKeyEnv: p.apiKeyEnv } : {}),
    ...(p.apiKeyAuth ? { apiKeyAuth: p.apiKeyAuth } : {}),
    ...(p.keyOptional ? { keyOptional: true } : {}),
    ...(p.headers ? { headers: p.headers } : {}),
    ...(p.streamUsage === false ? { streamUsage: false } : {}),
    ...account,
    preset: p.id,
  };
}
