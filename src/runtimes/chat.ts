import type { Runtime } from "./index.ts";
import { agentRuntime } from "./agent.ts";

/**
 * Chat runtime: a conversational role. It may still use a small tool set
 * (by default only `remember`), but is capped at a few steps so it stays snappy.
 * Delegates to `agentRuntime`, inheriting memory origin, write-block, and external-taint gating.
 */
export const chatRuntime: Runtime = (input) =>
  agentRuntime({
    ...input,
    role: { ...input.role, runtimeOptions: { ...input.role.runtimeOptions, maxSteps: Math.min(4, input.role.runtimeOptions?.maxSteps ?? 4) } },
  });
