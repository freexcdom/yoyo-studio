import type { RoomMemberLiveInfo } from "~/state/rooms/types";

export type RoomsEntranceSource = "hotkey" | "navigation";
export type RoomsEntranceTone = "classic" | "running" | "approval";

export const ROOMS_ENTRANCE_DURATION_MS = 1_280;

export function deriveRoomsEntranceTone(
  phases: readonly RoomMemberLiveInfo["phase"][],
): RoomsEntranceTone {
  if (phases.includes("approval")) return "approval";
  if (phases.includes("running")) return "running";
  return "classic";
}

export interface RoomsEntranceEvent {
  readonly nonce: number;
  readonly source: RoomsEntranceSource;
  readonly shouldFocusComposer: boolean;
  readonly triggeredAtMs: number;
}

export interface GlobalRoomsToggleKeyEvent {
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  readonly code: string;
  readonly key: string;
  readonly keyCode?: number;
  readonly defaultPrevented: boolean;
  readonly isComposing: boolean;
  readonly repeat?: boolean;
  readonly getModifierState?: (key: string) => boolean;
}

const PENDING_ENTRANCE_TTL_MS = 1_500;

const IGNORED_RETURN_PREFIXES = [
  "/rooms",
  "/pair",
  "/welcome",
  "/guest",
  "/connect",
  "/approve-agent",
] as const;

let entranceNonce = 0;
let pendingEntrance: RoomsEntranceEvent | null = null;
let lastNonRoomsHref: string | null = null;
let lastRoomsHref: string | null = null;
let latchedStandaloneRoomsWindow: boolean | null = null;
const listeners = new Set<(event: RoomsEntranceEvent) => void>();

export function isRoomsPathname(pathname: string): boolean {
  return pathname === "/rooms" || pathname.startsWith("/rooms/");
}

export function parseStandaloneSearchFlag(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "true";
}

export function isStandaloneRoomsLocation(pathname: string, search: unknown): boolean {
  if (!isRoomsPathname(pathname) || typeof search !== "object" || search === null) {
    return false;
  }
  return parseStandaloneSearchFlag((search as { readonly standalone?: unknown }).standalone);
}

export function isStandaloneRoomsWindowHref(
  location: Pick<Location, "pathname" | "search" | "hash">,
): boolean {
  const hashRoute = location.hash.startsWith("#") ? location.hash.slice(1) : "";
  if (hashRoute.startsWith("/")) {
    try {
      const parsed = new URL(hashRoute, "http://t3code.local");
      return (
        isRoomsPathname(parsed.pathname) &&
        parseStandaloneSearchFlag(parsed.searchParams.get("standalone"))
      );
    } catch {
      return false;
    }
  }
  if (!isRoomsPathname(location.pathname)) {
    return false;
  }
  return parseStandaloneSearchFlag(new URLSearchParams(location.search).get("standalone"));
}

export function latchStandaloneRoomsWindow(
  location: Pick<Location, "pathname" | "search" | "hash"> = window.location,
): boolean {
  if (latchedStandaloneRoomsWindow === null) {
    latchedStandaloneRoomsWindow = isStandaloneRoomsWindowHref(location);
  }
  return latchedStandaloneRoomsWindow;
}

export function isLatchedStandaloneRoomsWindow(): boolean {
  if (latchedStandaloneRoomsWindow === null && typeof window !== "undefined") {
    latchedStandaloneRoomsWindow = isStandaloneRoomsWindowHref(window.location);
  }
  return latchedStandaloneRoomsWindow === true;
}

export function setStandaloneRoomsWindowForTests(value: boolean | null): void {
  latchedStandaloneRoomsWindow = value;
}

function isRoomsHref(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed.startsWith("/")) return false;
  const pathname = trimmed.split(/[?#]/, 1)[0] ?? "";
  return isRoomsPathname(pathname);
}

function isRecordableNonRoomsHref(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed.startsWith("/")) return false;
  const pathname = trimmed.split(/[?#]/, 1)[0] ?? "";
  return !IGNORED_RETURN_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

export function recordNonRoomsLocation(href: string): void {
  if (!isRecordableNonRoomsHref(href)) return;
  lastNonRoomsHref = href;
}

export function readLastNonRoomsHref(): string | null {
  return lastNonRoomsHref;
}

export function recordRoomsLocation(href: string): void {
  if (!isRoomsHref(href)) return;
  lastRoomsHref = href;
}

export function readLastRoomsHref(): string | null {
  return lastRoomsHref;
}

export function triggerRoomsEntrance(
  source: RoomsEntranceSource,
  nowMs: number = Date.now(),
): RoomsEntranceEvent {
  entranceNonce += 1;
  const event: RoomsEntranceEvent = {
    nonce: entranceNonce,
    source,
    shouldFocusComposer: source === "hotkey",
    triggeredAtMs: nowMs,
  };
  pendingEntrance = event;
  for (const listener of listeners) {
    listener(event);
  }
  return event;
}

export function consumePendingRoomsEntrance(nowMs: number = Date.now()): RoomsEntranceEvent | null {
  const current = pendingEntrance;
  pendingEntrance = null;
  if (!current) return null;
  if (nowMs - current.triggeredAtMs > PENDING_ENTRANCE_TTL_MS) {
    return null;
  }
  return current;
}

export function subscribeRoomsEntrance(listener: (event: RoomsEntranceEvent) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isGlobalRoomsToggleShortcut(
  event: GlobalRoomsToggleKeyEvent,
  blocked: boolean,
): boolean {
  if (blocked || event.defaultPrevented || event.isComposing || event.repeat) {
    return false;
  }
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
    return false;
  }
  if (event.getModifierState?.("AltGraph")) {
    return false;
  }
  // Windows CJK IMEs emit key="Process" / keyCode=229 even when idle (isComposing=false); match physical KeyG.
  if (event.code === "KeyG") {
    return true;
  }
  if (event.key === "Process" || event.keyCode === 229) {
    return false;
  }
  return event.key.toLowerCase() === "g";
}

export function resetRoomsEntranceForTests(): void {
  entranceNonce = 0;
  pendingEntrance = null;
  lastNonRoomsHref = null;
  lastRoomsHref = null;
  latchedStandaloneRoomsWindow = null;
  listeners.clear();
}
