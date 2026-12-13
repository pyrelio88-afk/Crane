/** Native Bot approvals carry the log key (src/bot-turn.ts), not the optional UI session id.
 * A log key never identifies a Bot on its own: match botId separately. */
export function botApprovalSessionId(botId: string, sessionId?: string): string {
  return (sessionId || `bot-${botId}`).replace(/[^\w-]/g, "-");
}
