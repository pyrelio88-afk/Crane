import type { AccountConfig, ModelRequest, ModelReply } from "../types.ts";
import { OpenAIProvider } from "./openai.ts";
import { AnthropicProvider } from "./anthropic.ts";
import { ResponsesProvider } from "./responses.ts";
export { proxiedFetch } from "../net/proxied-fetch.ts";

export interface Provider {
  complete(req: ModelRequest, onDelta?: (d: { type: "text" | "reasoning"; text: string }) => void): Promise<ModelReply>;
}

/** Test seam: replace provider construction (used by unit tests only). */
export const providerOverride: { fn?: (cfg: AccountConfig, apiKey: string) => Provider } = {};

export function makeProvider(cfg: AccountConfig, apiKey: string): Provider {
  if (providerOverride.fn) return providerOverride.fn(cfg, apiKey);
  switch (cfg.provider) {
    case "openai": return new OpenAIProvider(cfg.baseUrl ?? "https://api.openai.com/v1", apiKey, cfg);
    case "anthropic": return new AnthropicProvider(cfg.baseUrl ?? "https://api.anthropic.com/v1", apiKey, cfg);
    case "openai-responses": return new ResponsesProvider(cfg.baseUrl ?? "https://api.openai.com/v1", apiKey, cfg);
    default: throw new Error(`unknown provider ${(cfg as any).provider}`);
  }
}
