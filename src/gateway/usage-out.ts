/**
 * BB-02: usage the gateway hands back to its callers keeps what the upstream reported.
 * OpenAI chat: `prompt_tokens_details.cached_tokens` / `completion_tokens_details.reasoning_tokens`;
 * Responses: `input_tokens_details.cached_tokens` / `output_tokens_details.reasoning_tokens` / `total_tokens`.
 * Only non-zero values the upstream reported are added (optional on the wire, so the key set callers saw before
 * stays the same when there is nothing cached or no reasoning); totals keep their old meaning.
 * (Anthropic out — cache_read_input_tokens, input without the cached part — is RB2 BL-05's `anthropicUsage`.)
 */
import type { ModelReply, Usage } from "../types.ts";

function openAIUsageDetails(usage: Usage): Record<string, unknown> {
  return {
    ...(usage.cacheRead ? { prompt_tokens_details: { cached_tokens: usage.cacheRead } } : {}),
    ...(usage.reasoning ? { completion_tokens_details: { reasoning_tokens: usage.reasoning } } : {}),
  };
}

export function openAIUsage(usage: ModelReply["usage"]) {
  if (!usage) return {};
  const promptTokens = usage.input ?? 0;
  const completionTokens = usage.output ?? 0;
  return { usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens, ...openAIUsageDetails(usage) } };
}

/** Anthropic usage: input_tokens excludes the cached part, which is reported in the cache fields (when known). */
export function anthropicUsage(usage: ModelReply["usage"]) {
  const cacheRead = usage?.cacheRead, cacheWrite = usage?.cacheWrite;
  return {
    input_tokens: Math.max(0, (usage?.input ?? 0) - (cacheRead ?? 0) - (cacheWrite ?? 0)),
    output_tokens: usage?.output ?? 0,
    ...(cacheRead !== undefined ? { cache_read_input_tokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cache_creation_input_tokens: cacheWrite } : {}),
  };
}

export function responsesUsage(usage: Usage | undefined): Record<string, unknown> {
  const input = usage?.input ?? 0, output = usage?.output ?? 0;
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: input + output,
    ...(usage?.cacheRead ? { input_tokens_details: { cached_tokens: usage.cacheRead } } : {}),
    ...(usage?.reasoning ? { output_tokens_details: { reasoning_tokens: usage.reasoning } } : {}),
  };
}
