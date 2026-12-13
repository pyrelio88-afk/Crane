import { useRef, type MouseEvent, type PointerEvent, type RefObject } from "react";
import type { ToastItem } from "../store/app-store.ts";

export type PreviousAction = Pick<ToastItem, "id" | "actionIntent"> & { bounds: DOMRect };
type Press = { generation: ToastItem; button: HTMLButtonElement; pointerId: number };

// A receipt keeps its id through pending and settled states. Each replacement
// is a new immutable item, even if React reuses the button or a callback.
export function useReceiptGesture(toast: ToastItem, previous: RefObject<PreviousAction | null>) {
  const press = useRef<Press | null>(null);
  return {
    onPointerDown(event: PointerEvent<HTMLButtonElement>) {
      if (event.isPrimary === false || event.button > 0) return;
      press.current = { generation: toast, button: event.currentTarget, pointerId: event.pointerId };
    },
    onPointerCancel(event: PointerEvent<HTMLButtonElement>) {
      if (press.current?.pointerId === event.pointerId) press.current = null;
    },
    accept(event: MouseEvent<HTMLButtonElement>) {
      const origin = press.current;
      press.current = null;
      if (event.detail === 0) { // Keyboard and assistive activation have no pointer sequence.
        previous.current = null;
        return true;
      }
      if (origin?.generation !== toast || origin.button !== event.currentTarget) return false;
      if ("pointerId" in event.nativeEvent && event.nativeEvent.pointerId !== origin.pointerId) return false;

      const prior = previous.current;
      if (event.detail > 1 && prior) {
        // A deliberate review can follow a mutation in the same slot. Never
        // repeat the mutation, or hit a different receipt exposed by reflow.
        if (prior.id === toast.id) {
          if (prior.actionIntent !== "mutate" || toast.actionIntent !== "inspect") return false;
        } else {
          const { left, right, top, bottom } = prior.bounds;
          const { clientX: x, clientY: y } = event;
          if (x >= left && x < right && y >= top && y < bottom) return false;
        }
      }
      previous.current = { id: toast.id, actionIntent: toast.actionIntent, bounds: event.currentTarget.getBoundingClientRect() };
      return true;
    },
  };
}
