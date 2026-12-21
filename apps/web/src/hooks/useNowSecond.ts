import { secondTick } from "@t3tools/client-runtime/clock";
import { useState, useSyncExternalStore } from "react";
import { observeViewportPresence } from "../lib/visibleAnimation";
import { visibleSecondTick } from "../lib/visibleSecondTick";

const subscribeNever = () => () => {};

export function useNowSecond(enabled = true): number {
  return useSyncExternalStore(
    enabled ? visibleSecondTick.subscribe : subscribeNever,
    visibleSecondTick.getSnapshot,
    secondTick.getSnapshot,
  );
}

/** A working-duration label holds a tick subscription only while it intersects the viewport. */
export function useVisibleSecond(enabled = true) {
  const [visible, setVisible] = useState(false);
  const nowMs = useNowSecond(enabled && visible);
  const observe = (element: Element | null) => {
    setVisible(element !== null && typeof IntersectionObserver === "undefined");
    if (element === null) return;
    const stop = observeViewportPresence(element, setVisible);
    return () => {
      stop?.();
      setVisible(false);
    };
  };
  return [nowMs, observe] as const;
}
