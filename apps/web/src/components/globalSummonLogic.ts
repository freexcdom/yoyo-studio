import type { ScopedThreadRef } from "@t3tools/contracts";

import { deriveRoomBadgeSummary, latestRoomTimestamp } from "../state/rooms/notifications";
import type { StoredRoomsState } from "../state/rooms/storage";
import type { AgentIslandAttentionItem, AgentIslandCompletedItem } from "./island/agentIslandLogic";

export type GlobalSummonTarget =
  | { readonly kind: "thread"; readonly threadRef: ScopedThreadRef }
  | { readonly kind: "room"; readonly roomId: string };

export function pickHighestPrioritySummonTarget(input: {
  readonly attentionItems: ReadonlyArray<AgentIslandAttentionItem>;
  readonly completedUnreadItems: ReadonlyArray<AgentIslandCompletedItem>;
  readonly roomsStorage: StoredRoomsState;
  readonly currentThreadKey: string | null;
  readonly currentViewingRoomId: string | null;
}): GlobalSummonTarget | null {
  const nextAttention = input.attentionItems.find((item) => item.key !== input.currentThreadKey);
  if (nextAttention) {
    return { kind: "thread", threadRef: nextAttention.threadRef };
  }

  let bestRoom: { readonly roomId: string; readonly latestAt: string } | null = null;
  for (const room of input.roomsStorage.rooms) {
    if (room.id === input.currentViewingRoomId) continue;
    const timeline = input.roomsStorage.messages[room.id] ?? [];
    const badge = deriveRoomBadgeSummary(
      timeline,
      input.roomsStorage.lastReadAtByRoom?.[room.id],
      false,
    );
    if (badge.unreadCount <= 0) continue;
    const latestAt = latestRoomTimestamp(room, timeline);
    if (bestRoom === null || latestAt > bestRoom.latestAt) {
      bestRoom = { roomId: room.id, latestAt };
    }
  }
  if (bestRoom !== null) {
    return { kind: "room", roomId: bestRoom.roomId };
  }

  const nextCompleted = input.completedUnreadItems.find(
    (item) => item.key !== input.currentThreadKey,
  );
  if (nextCompleted) {
    return { kind: "thread", threadRef: nextCompleted.threadRef };
  }

  if (input.currentViewingRoomId === null) {
    const fallbackRoomId =
      input.roomsStorage.rooms.find((room) => room.id === input.roomsStorage.activeRoomId)?.id ??
      input.roomsStorage.rooms[0]?.id ??
      null;
    if (fallbackRoomId !== null) {
      return { kind: "room", roomId: fallbackRoomId };
    }
  }

  return null;
}

const MODIFIER_KEYS = new Set(["Alt", "Control", "Shift", "Meta", "AltGraph", "OS"]);

const CODE_KEY_MAP: Readonly<Record<string, string>> = {
  Space: "Space",
  Enter: "Return",
  Tab: "Tab",
  Backspace: "Backspace",
  Delete: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
};

export function keyboardEventToGlobalShortcut(event: {
  readonly key: string;
  readonly code: string;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
}): string | null {
  if (MODIFIER_KEYS.has(event.key)) return null;
  if (!event.altKey && !event.ctrlKey && !event.metaKey) return null;

  let mainKey: string | null = null;
  if (/^Key[A-Z]$/.test(event.code)) {
    mainKey = event.code.slice(3);
  } else if (/^Digit[0-9]$/.test(event.code)) {
    mainKey = event.code.slice(5);
  } else if (/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(event.code)) {
    mainKey = event.code;
  } else if (CODE_KEY_MAP[event.code]) {
    mainKey = CODE_KEY_MAP[event.code] ?? null;
  } else if (event.key.length === 1 && /^[A-Za-z0-9]$/.test(event.key)) {
    mainKey = event.key.toUpperCase();
  }
  if (mainKey === null) return null;

  const parts: string[] = [];
  if (event.metaKey) parts.push("CommandOrControl");
  if (event.ctrlKey) parts.push("Control");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  parts.push(mainKey);
  return parts.join("+");
}

export function formatGlobalShortcutLabel(shortcut: string): string {
  const trimmed = shortcut.trim();
  if (trimmed.length === 0) return "";
  return trimmed
    .split("+")
    .map((part) => {
      const normalized = part.trim();
      if (normalized === "Control") return "Ctrl";
      if (normalized === "CommandOrControl") return "Cmd/Ctrl";
      return normalized;
    })
    .join(" + ");
}

const FALLBACK_GLOBAL_SUMMON_SHORTCUTS = ["Alt+Shift+Z", "Control+Shift+Space"] as const;

const MODIFIER_ALIASES: Readonly<Record<string, string>> = {
  alt: "Alt",
  option: "Alt",
  ctrl: "Control",
  control: "Control",
  cmd: "CommandOrControl",
  command: "CommandOrControl",
  meta: "CommandOrControl",
  mod: "CommandOrControl",
  commandorcontrol: "CommandOrControl",
  cmdorctrl: "CommandOrControl",
  super: "Super",
  shift: "Shift",
};

const MODIFIER_ORDER = ["Command", "Control", "Alt", "Shift", "Super"] as const;

const KEY_ALIASES: Readonly<Record<string, string>> = {
  space: "Space",
  " ": "Space",
  spacebar: "Space",
  enter: "Return",
  return: "Return",
  tab: "Tab",
  esc: "Escape",
  escape: "Escape",
  backspace: "Backspace",
  delete: "Delete",
  del: "Delete",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  up: "Up",
  arrowup: "Up",
  down: "Down",
  arrowdown: "Down",
  left: "Left",
  arrowleft: "Left",
  right: "Right",
  arrowright: "Right",
  plus: "Plus",
  minus: "-",
  backquote: "`",
};

const ALLOWED_SINGLE_KEY = /^[A-Z0-9`\-=[\]\\;',./]$/;
const ALLOWED_FUNCTION_KEY = /^F(?:[1-9]|1[0-9]|2[0-4])$/;

function normalizeGlobalShortcutForComparison(raw: string, platform?: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";

  const parts = trimmed
    .split("+")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length < 2) return trimmed.toLowerCase();

  const commandOrControlTarget = platform === "darwin" ? "Command" : "Control";
  const modifiers = new Set<string>();
  let mainKey: string | null = null;

  for (const part of parts) {
    const lower = part.toLowerCase();
    const mappedModifier = MODIFIER_ALIASES[lower];
    if (mappedModifier !== undefined) {
      modifiers.add(
        mappedModifier === "CommandOrControl" ? commandOrControlTarget : mappedModifier,
      );
      continue;
    }
    if (mainKey !== null) return trimmed.toLowerCase();
    const mappedKey = KEY_ALIASES[lower];
    if (mappedKey !== undefined) {
      mainKey = mappedKey;
      continue;
    }
    const upper = part.toUpperCase();
    if (ALLOWED_SINGLE_KEY.test(upper) || ALLOWED_FUNCTION_KEY.test(upper)) {
      mainKey = upper;
      continue;
    }
    return trimmed.toLowerCase();
  }

  if (modifiers.size === 0 || mainKey === null) {
    return trimmed.toLowerCase();
  }

  const orderedModifiers = MODIFIER_ORDER.filter((modifier) => modifiers.has(modifier));
  return [...orderedModifiers, mainKey].join("+").toLowerCase();
}

export function getSuggestedFallbackShortcuts(
  currentShortcut: string,
  platform?: string,
): readonly string[] {
  const normalizedCurrent = normalizeGlobalShortcutForComparison(currentShortcut, platform);
  return FALLBACK_GLOBAL_SUMMON_SHORTCUTS.filter(
    (candidate) => normalizeGlobalShortcutForComparison(candidate, platform) !== normalizedCurrent,
  );
}
