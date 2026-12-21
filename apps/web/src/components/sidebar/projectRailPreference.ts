import { useSyncExternalStore } from "react";

export const PROJECT_RAIL_WIDTH = 48;
const PROJECT_RAIL_STORAGE_KEY = "t3code:sidebar:projectRailEnabled";

const listeners = new Set<() => void>();

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

function readProjectRailEnabled(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return window.localStorage.getItem(PROJECT_RAIL_STORAGE_KEY) !== "0";
  } catch {
    return true;
  }
}

export function setProjectRailEnabled(enabled: boolean): void {
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(PROJECT_RAIL_STORAGE_KEY, enabled ? "1" : "0");
    } catch {
      // Ignore storage quota or private-mode restrictions.
    }
  }
  emitChange();
}

function subscribeProjectRailEnabled(onChange: () => void): () => void {
  listeners.add(onChange);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === PROJECT_RAIL_STORAGE_KEY) {
      onChange();
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }
  return () => {
    listeners.delete(onChange);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}

export function useProjectRailEnabled(): boolean {
  return useSyncExternalStore(subscribeProjectRailEnabled, readProjectRailEnabled, () => true);
}
