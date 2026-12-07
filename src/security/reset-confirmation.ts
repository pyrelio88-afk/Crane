/**
 * What a caller must send to prove the user confirmed「重置本机凭证库」(RL1 复审 N-1: the only definition;
 * the core route and the UI both import it, so the two can never drift). No dependencies: the UI bundles it.
 */
export const RESET_CONFIRMATION = "reset-locked-credentials";
