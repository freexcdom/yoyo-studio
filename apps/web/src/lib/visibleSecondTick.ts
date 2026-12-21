import { secondTick } from "@t3tools/client-runtime/clock";

const listeners = new Set<() => void>();
let stopTick: (() => void) | undefined;
let lastVisibleSecond: number | undefined;

function readSecond(): number {
  if (typeof document === "undefined" || !document.hidden) {
    lastVisibleSecond = secondTick.getSnapshot();
  }
  return (lastVisibleSecond ??= secondTick.getSnapshot());
}

function publishSecond() {
  readSecond();
  for (const listener of listeners) listener();
}

function syncVisibility() {
  if (document.hidden) {
    stopTick?.();
    stopTick = undefined;
  } else if (!stopTick) {
    stopTick = secondTick.subscribe(publishSecond);
    publishSecond();
  }
}

/** A shared second clock that stops scheduling work while the document is hidden. */
export const visibleSecondTick = {
  getSnapshot: readSecond,
  subscribe(listener: () => void) {
    listeners.add(listener);
    if (listeners.size === 1) {
      document.addEventListener("visibilitychange", syncVisibility);
      syncVisibility();
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size !== 0) return;
      document.removeEventListener("visibilitychange", syncVisibility);
      stopTick?.();
      stopTick = undefined;
    };
  },
};
