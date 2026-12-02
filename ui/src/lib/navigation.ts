export type ConversationTarget =
  | { kind: "code"; roleId: string; sessionId: string; eventId?: string | number; projectId?: string }
  | { kind: "bot"; botId: string; sessionId?: string; eventId?: string | number }
  | { kind: "room"; roomId: string; eventId?: string | number };

export function normalizeSearchHit(hit: any): ConversationTarget | null {
  if (!hit || typeof hit !== "object") return null;
  const eventId = hit.eventId ?? undefined;
  if (hit.kind === "room" || hit.roomId) {
    const roomId = hit.roomId ?? hit.id;
    return typeof roomId === "string" && roomId ? { kind: "room", roomId, eventId } : null;
  }
  if (hit.kind === "bot" || hit.botId) {
    const botId = hit.botId ?? hit.id;
    return typeof botId === "string" && botId ? { kind: "bot", botId, eventId } : null;
  }
  const roleId = hit.roleId ?? hit.role;
  const sessionId = hit.sessionId ?? hit.id;
  if (typeof roleId === "string" && roleId && typeof sessionId === "string" && sessionId) {
    return { kind: "code", roleId, sessionId, eventId };
  }
  return null;
}
