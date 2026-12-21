import { observeViewportPresence } from "./visibleAnimation";
import { visibleSecondTick } from "./visibleSecondTick";

/**
 * Ref callback that writes `format(Date.now())` into a node and, while `live`,
 * rewrites it on the shared second tick while in view. Running timers update through the DOM
 * so a ticking label never re-renders the timeline or composer around it.
 */
export function tickTextContent(format: (nowMs: number) => string, live: boolean) {
  return (node: HTMLElement | null) => {
    if (!node) return;
    const write = () => {
      const text = format(Date.now());
      if (node.textContent !== text) node.textContent = text;
    };
    write();
    if (!live) return;
    if (typeof IntersectionObserver === "undefined") return visibleSecondTick.subscribe(write);

    let stopTick: (() => void) | undefined;
    const stopObserving = observeViewportPresence(node, (visible) => {
      if (visible) {
        write();
        stopTick = visibleSecondTick.subscribe(write);
      } else {
        stopTick?.();
        stopTick = undefined;
      }
    });
    return () => {
      stopObserving?.();
      stopTick?.();
    };
  };
}
