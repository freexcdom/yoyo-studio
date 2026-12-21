interface ObservedElement {
  intersecting: boolean;
  visible: boolean;
  readonly respectReducedMotion: boolean;
  readonly update: (visible: boolean) => void;
}

const observedElements = new Map<Element, ObservedElement>();
let observer: IntersectionObserver | null = null;
let reducedMotion: MediaQueryList | null = null;

function updatePresence(entry: ObservedElement) {
  const visible =
    entry.intersecting &&
    !document.hidden &&
    document.visibilityState === "visible" &&
    (!entry.respectReducedMotion || !reducedMotion?.matches);
  if (visible === entry.visible) return;
  entry.visible = visible;
  entry.update(visible);
}

function updateAll() {
  for (const entry of observedElements.values()) updatePresence(entry);
}

export function observeViewportPresence(
  element: Element | null,
  update: (visible: boolean) => void,
  respectReducedMotion = false,
) {
  if (element === null) return;
  if (typeof IntersectionObserver === "undefined") return;

  if (observer === null) {
    reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    reducedMotion.addEventListener("change", updateAll);
    document.addEventListener("visibilitychange", updateAll);
    observer = new IntersectionObserver((entries, source) => {
      if (source !== observer) return;
      for (const entry of entries) {
        const observation = observedElements.get(entry.target);
        if (!observation) continue;
        observation.intersecting = entry.isIntersecting;
        updatePresence(observation);
      }
    });
  }

  const observation = { intersecting: false, visible: false, respectReducedMotion, update };
  observedElements.set(element, observation);
  observer.observe(element);

  return () => {
    if (observedElements.get(element) !== observation) return;
    observedElements.delete(element);
    observer?.unobserve(element);
    if (observedElements.size === 0) {
      observer?.disconnect();
      observer = null;
      reducedMotion?.removeEventListener("change", updateAll);
      reducedMotion = null;
      document.removeEventListener("visibilitychange", updateAll);
    }
  };
}

export function observeVisibleAnimation(element: HTMLElement | SVGElement | null) {
  if (element === null) return;
  const update = (running: boolean) => {
    element.style.setProperty("--visible-animation-state", running ? "running" : "paused");
    element.style.setProperty("--visible-animation-will-change", running ? "transform" : "auto");
  };
  update(false);
  const stop = observeViewportPresence(element, update, true);
  return () => {
    stop?.();
    update(false);
  };
}
