/**
 * RB2 BL-06: request parameters beyond temperature / max tokens, kept in one neutral shape (ModelRequest) and
 * written out in each wire format. The gateway reads them from either protocol; the providers write them.
 */
import type { ModelReply, ModelRequest, ToolChoice } from "../types.ts";
import { HttpError } from "../types.ts";

/** OpenAI Chat Completions `tool_choice`. */
function openAIToolChoice(choice: ToolChoice): unknown {
  return typeof choice === "string" ? choice : { type: "function", function: { name: choice.name } };
}

/** Anthropic Messages `tool_choice`. */
function anthropicToolChoice(choice: ToolChoice): unknown {
  if (choice === "required") return { type: "any" };
  if (typeof choice === "string") return { type: choice };
  return { type: "tool", name: choice.name };
}

/** Write the optional parameters into an outgoing body (only those set; tool_choice only when tools are sent). */
export function writeRequestParams(body: Record<string, unknown>, req: ModelRequest, wire: "openai" | "anthropic"): void {
  if (req.stop?.length) body[wire === "openai" ? "stop" : "stop_sequences"] = req.stop;
  if (req.topP !== undefined) body.top_p = req.topP;
  if (req.toolChoice && req.tools.length) body.tool_choice = wire === "openai" ? openAIToolChoice(req.toolChoice) : anthropicToolChoice(req.toolChoice);
}

/** OpenAI Responses API `tool_choice` (function choices are flat: `{type:"function", name}`). */
function responsesToolChoice(choice: ToolChoice): unknown {
  return typeof choice === "string" ? choice : { type: "function", name: choice.name };
}

/**
 * RB2 review S-3: a parameter a wire cannot carry, named for a 501 (never silently dropped). The Responses API has
 * no stop sequences; the other wires carry everything ModelRequest holds.
 */
function unsupportedParamFor(protocol: string | undefined, req: Pick<ModelRequest, "stop">): string | undefined {
  return protocol === "openai-responses" && req.stop?.length ? "the Responses API does not support stop sequences" : undefined;
}

/** The gateway candidates whose wire carries every requested parameter; when none does, a 501 (nothing sent, no penalty). */
export function paramCarriers<T extends { slot: { cfg: { provider?: string } } }>(candidates: T[], params: Pick<ModelRequest, "stop"> = {}): T[] {
  const out = candidates.filter((c) => !unsupportedParamFor(c.slot.cfg.provider, params));
  if (!out.length && candidates.length) throw new HttpError(501, unsupportedParamFor(candidates[0].slot.cfg.provider, params) ?? "unsupported parameter");
  return out;
}

/** Write the optional parameters into an OpenAI Responses body; a stop list cannot be sent there and is refused. */
export function writeResponsesParams(body: Record<string, unknown>, req: ModelRequest): void {
  const refused = unsupportedParamFor("openai-responses", req);
  if (refused) throw new HttpError(501, refused);
  if (req.topP !== undefined) body.top_p = req.topP;
  if (req.toolChoice && req.tools.length) body.tool_choice = responsesToolChoice(req.toolChoice);
}

/**
 * RB2 review N-2: the Anthropic stop fields of a reply. A stop on a stop sequence is reported as such when the
 * upstream named the sequence (Anthropic upstreams do; an OpenAI `finish_reason: "stop"` does not say, so it stays end_turn).
 */
export function anthropicStop(reply: ModelReply): { stop_reason: string; stop_sequence: string | null } {
  if (reply.stopSequence !== undefined) return { stop_reason: "stop_sequence", stop_sequence: reply.stopSequence };
  return { stop_reason: reply.stop === "max_tokens" ? "max_tokens" : reply.toolCalls?.length ? "tool_use" : "end_turn", stop_sequence: null };
}

type Params = Pick<ModelRequest, "stop" | "topP" | "toolChoice">;
type Parsed = { params: Params } | { unsupported: string };

const stopList = (value: unknown): string[] | undefined | null => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value ? [value] : undefined;
  if (Array.isArray(value) && value.every((s) => typeof s === "string")) return value.length ? value : undefined;
  return null;
};

const topP = (value: unknown): number | undefined | null =>
  value === undefined || value === null ? undefined : typeof value === "number" && Number.isFinite(value) ? value : null;

/** Parameters of an OpenAI Chat Completions body; the ones Crane cannot honor are named for a 501. */
export function openAIRequestParams(body: any): Parsed {
  if (body?.response_format && body.response_format.type !== "text") return { unsupported: "Chat Completions does not support response_format yet" };
  if (body?.n !== undefined && body.n !== null && body.n !== 1) return { unsupported: "Chat Completions supports n=1 only" };
  if (body?.logprobs === true || (body?.top_logprobs !== undefined && body.top_logprobs !== null)) return { unsupported: "Chat Completions does not support logprobs" };
  const stop = stopList(body?.stop), p = topP(body?.top_p);
  if (stop === null) return { unsupported: "stop must be a string or an array of strings" };
  if (p === null) return { unsupported: "top_p must be a number" };
  const raw = body?.tool_choice;
  let toolChoice: ToolChoice | undefined;
  if (raw === "auto" || raw === "none" || raw === "required") toolChoice = raw;
  else if (raw && typeof raw === "object" && typeof raw.function?.name === "string") toolChoice = { name: raw.function.name };
  else if (raw !== undefined && raw !== null) return { unsupported: "tool_choice must be auto, none, required or a function" };
  return { params: { ...(stop ? { stop } : {}), ...(p !== undefined ? { topP: p } : {}), ...(toolChoice ? { toolChoice } : {}) } };
}

/** Parameters of an Anthropic Messages body. */
export function anthropicRequestParams(body: any): Parsed {
  const stop = stopList(body?.stop_sequences), p = topP(body?.top_p);
  if (stop === null) return { unsupported: "stop_sequences must be an array of strings" };
  if (p === null) return { unsupported: "top_p must be a number" };
  const raw = body?.tool_choice;
  let toolChoice: ToolChoice | undefined;
  if (raw && typeof raw === "object") {
    if (raw.type === "auto" || raw.type === "none") toolChoice = raw.type;
    else if (raw.type === "any") toolChoice = "required";
    else if (raw.type === "tool" && typeof raw.name === "string") toolChoice = { name: raw.name };
    else return { unsupported: "tool_choice must be auto, any, none or tool" };
  } else if (raw !== undefined && raw !== null) return { unsupported: "tool_choice must be an object" };
  return { params: { ...(stop ? { stop } : {}), ...(p !== undefined ? { topP: p } : {}), ...(toolChoice ? { toolChoice } : {}) } };
}
