import type { RoomItem } from "../../lib/types/bot.ts";

export type RoomActivity = {
  last?: RoomItem["last"];
  running?: boolean;
  stopping?: boolean;
};

const events = new EventTarget();
const eventName = "room_activity";

export function publishRoomActivity(frame: Record<string, unknown>) {
  if (typeof frame.roomId !== "string") return;
  const last = frame.last as NonNullable<RoomItem["last"]> | undefined;
  const change: RoomActivity = {};
  if (last && Number.isSafeInteger(last.id) && Number.isFinite(last.ts) && typeof last.from === "string" && typeof last.text === "string") {
    change.last = { id: last.id, ts: last.ts, from: last.from, text: last.text };
  }
  if (typeof frame.running === "boolean") change.running = frame.running;
  if (typeof frame.stopping === "boolean") change.stopping = frame.stopping;
  events.dispatchEvent(new CustomEvent(eventName, { detail: { roomId: frame.roomId, change } }));
}

export function subscribeRoomActivity(notify: (roomId: string, change: RoomActivity) => void) {
  const receive = (event: Event) => {
    const { roomId, change } = (event as CustomEvent<{ roomId: string; change: RoomActivity }>).detail;
    notify(roomId, change);
  };
  events.addEventListener(eventName, receive);
  return () => events.removeEventListener(eventName, receive);
}

export function applyRoomActivity(room: RoomItem, change: RoomActivity): RoomItem {
  const last = change.last && (!room.last || change.last.id > room.last.id) ? change.last : room.last;
  const running = change.running ?? room.running;
  const stopping = change.stopping ?? room.stopping;
  if (last === room.last && running === room.running && stopping === room.stopping) return room;
  return { ...room, last, running, stopping, updated: last?.ts ?? room.updated };
}
