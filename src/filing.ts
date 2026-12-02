// R2a (ADR-0007): optional "filing" fields the unified sidebar reads from Bot conversations and rooms.
// Kept apart from bots.ts / rooms.ts so both stores share one validator and neither imports the other.

/** Where a forked room came from (P3 writes it when a Bot is added to an existing conversation); the source never changes. */
export type RoomForkSource = { kind: "bot-session" | "room"; id: string; botId?: string; uptoTs?: number };

/**
 * R2a (ADR-0007): the one validator for the optional sidebar filing fields shared by Bot conversations and rooms.
 * `projectId: null | ""` removes the field (the conversation goes back to 「最近」); `pinned: false` removes the flag,
 * so records that never used either stay byte-identical to the old format.
 */
export function applyFiling(target: { projectId?: string; pinned?: boolean }, patch: { projectId?: unknown; pinned?: unknown }) {
  if (patch.projectId !== undefined) {
    if (patch.projectId === null || patch.projectId === "") delete target.projectId;
    else if (typeof patch.projectId === "string" && patch.projectId.length <= 128 && patch.projectId.trim() === patch.projectId) target.projectId = patch.projectId;
    else throw Object.assign(new Error("projectId must be a project id or null"), { status: 400 });
  }
  if (patch.pinned !== undefined) {
    if (typeof patch.pinned !== "boolean") throw Object.assign(new Error("pinned must be a boolean"), { status: 400 });
    if (patch.pinned) target.pinned = true;
    else delete target.pinned;
  }
}
