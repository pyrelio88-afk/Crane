import type { RoomItem } from "../../lib/types/bot.ts";

/**
 * RB2 BU-10: the one place the UI reads a room's relay mode. A room saved before the mode was written
 * (no `mode`) has always run as auto relay on the server, so it reads as auto here too.
 */
export function roomMode(room: Pick<RoomItem, "mode">): "manual" | "auto" {
  return room.mode === "manual" ? "manual" : "auto";
}
