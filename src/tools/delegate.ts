/**
 * Cross-role delegation. The engine supplies the callback so a child gets a fresh session and the
 * target role's own persona, memory, workspace, tools, runtime and account pool.
 * Supports Idle-First subagent account leasing and 429 cooldown failover when `subagentRouting` is enabled.
 */
import type { SubagentRoutingConfig, ToolSpec } from "../types.ts";
import { NoIdleAccountError, type AccountLease, type QuotaAggregator } from "../quota-aggregator.ts";

const MAX_PROMPT_CHARS = 20_000;
const MAX_RESULT_CHARS = 100_000;

export interface DelegationRoutingContext {
  aggregator: QuotaAggregator;
  policy?: SubagentRoutingConfig;
  excludeAccountIds?: string[];
  excludeProfileDirs?: string[];
  runRole: (lease?: AccountLease) => Promise<{ sessionId: string; text: string }>;
}

/**
 * Execute a delegated subagent task through the Idle-First lease router when configured,
 * with automatic 429 cooldown failover and optional fallback to the target role's own pool.
 */
export async function executeDelegationWithRouting(
  ctx: DelegationRoutingContext,
): Promise<{ sessionId: string; text: string; accountId?: string; leasedFromPool: boolean }> {
  const policy = ctx.policy;
  if (!policy || policy.mode !== "idle-first") {
    const res = await ctx.runRole(undefined);
    return { ...res, leasedFromPool: false };
  }

  try {
    const out = await ctx.aggregator.runWithAccountLease(
      {
        poolTags: policy.poolTags,
        agent: policy.agent,
        excludeAccountIds: ctx.excludeAccountIds,
        excludeProfileDirs: ctx.excludeProfileDirs,
        leaseTimeoutMs: policy.leaseTimeoutMs,
        maxAttempts: policy.maxFailoverAttempts,
      },
      async (lease) => ctx.runRole(lease),
    );
    return { ...out.value, accountId: out.lease.accountId, leasedFromPool: true };
  } catch (err) {
    if (err instanceof NoIdleAccountError && policy.fallbackToRolePool !== false) {
      const res = await ctx.runRole(undefined);
      return { ...res, leasedFromPool: false };
    }
    throw err;
  }
}

export const task: ToolSpec = {
  name: "task",
  description: "Delegate one focused task to another explicitly allowed role. The other role runs as an independent agent with its own persona, memory, account pool, workspace, tools and runtime. Only its final result is returned here; its conversation is saved separately. Tool execution requires the role's exec permission.",
  risk: "exec",
  parameters: {
    type: "object",
    properties: {
      role: { type: "string", description: "The target role id from the allowed roles list." },
      prompt: { type: "string", description: "A self-contained task and the exact output or verification needed." },
    },
    required: ["role", "prompt"],
  },
  async run(args, ctx) {
    if (typeof args.role !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(args.role))
      throw new Error("role must be a valid role id");
    if (typeof args.prompt !== "string" || !args.prompt.trim()) throw new Error("prompt is required");
    const prompt = args.prompt.trim();
    if (prompt.length > MAX_PROMPT_CHARS) throw new Error(`prompt must be at most ${MAX_PROMPT_CHARS} characters`);
    if (!ctx.delegate) throw new Error("role delegation is not configured for this runtime");
    const poolTags = Array.isArray(args.pool_tags)
      ? args.pool_tags.filter((t): t is string => typeof t === "string" && !!t.trim()).map((t) => t.trim())
      : typeof args.pool_tag === "string" && args.pool_tag.trim()
        ? [args.pool_tag.trim()]
        : undefined;
    const delegateOpts = poolTags?.length ? { poolTags } : undefined;
    const result = await ctx.delegate(args.role, prompt, delegateOpts);
    const text = result.text.length > MAX_RESULT_CHARS
      ? `${result.text.slice(0, MAX_RESULT_CHARS)}\n…[child result truncated]`
      : result.text;
    return `Delegated to ${args.role}; independent session ${result.sessionId}. Only the final result is included below.\n\n${text || "(no final text)"}`;
  },
};

/** ask_role: a conversation, not a task. The other role answers in the standing private thread between the two. */
export const ask_role: ToolSpec = {
  name: "ask_role",
  description: "Ask or tell another role something and get its answer back. The two of you share a standing private thread (the user can read it); the other role answers with its own persona, memory, tools and approvals. Use the role id or name. Do not ask back a role that is asking you.",
  risk: "exec",
  parameters: {
    type: "object",
    properties: {
      role: { type: "string", description: "The role to talk to (id or name)." },
      message: { type: "string", description: "What you want to ask or tell it, with the context it needs." },
    },
    required: ["role", "message"],
  },
  async run(args, ctx) {
    if (typeof args.role !== "string" || !args.role.trim() || args.role.length > 64) throw new Error("role must be a role id or name");
    if (typeof args.message !== "string" || !args.message.trim()) throw new Error("message is required");
    const message = args.message.trim();
    if (message.length > MAX_PROMPT_CHARS) throw new Error(`message must be at most ${MAX_PROMPT_CHARS} characters`);
    if (!ctx.askRole) throw new Error("talking to other roles is not available in this runtime");
    const r = await ctx.askRole(args.role.trim(), message);
    const text = r.text.length > MAX_RESULT_CHARS ? `${r.text.slice(0, MAX_RESULT_CHARS)}\n…[reply truncated]` : r.text;
    return `${r.role} replied (private thread ${r.sessionId}):\n\n${text || "(no reply)"}`;
  },
};
