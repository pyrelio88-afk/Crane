/**
 * Rough token estimates (no tokenizer). Moved out of context.ts so the account pool can use it too (LV-R06) without an
 * import cycle (context.ts imports accounts.ts). Pure functions.
 */
import type { ModelRequest, Usage } from "./types.ts";

const CJK = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef\u3000-\u303f]/g;

/** Rough token count: CJK ≈ 1 token per char, everything else ≈ 3.5 chars per token (safer than /4). */
export function estimateTokens(s: string | undefined): number {
  if (!s) return 0;
  const cjk = (s.match(CJK) ?? []).length;
  return Math.ceil(cjk + (s.length - cjk) / 3.5);
}

/**
 * LV-R06: what a stream the user stopped after output began has cost — it ran upstream and was billed, but the
 * provider never sent its usage. Input: the request (or the caller's own estimate); output: the text that streamed.
 */
export function stoppedStreamUsage(req: Pick<ModelRequest, "system" | "messages" | "tools">, streamed: string, inputTokens?: number): Usage {
  let input = inputTokens ?? estimateTokens(req.system);
  if (inputTokens === undefined) {
    for (const m of req.messages ?? []) input += 4 + estimateTokens(typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")) + estimateTokens(m.toolCalls ? JSON.stringify(m.toolCalls) : "");
    for (const t of req.tools ?? []) input += 10 + estimateTokens(`${t.name} ${t.description ?? ""} ${JSON.stringify(t.parameters ?? {})}`);
  }
  return { input, output: estimateTokens(streamed) };
}
