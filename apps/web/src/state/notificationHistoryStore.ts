import type { ScopedThreadRef } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

export const NOTIFICATION_HISTORY_MAX_ENTRIES = 30;
const NOTIFICATION_HISTORY_DEDUPE_WINDOW_MS = 1_500;
const MAX_TITLE_CHARS = 140;
const MAX_DESCRIPTION_CHARS = 240;

export type NotificationHistoryTone = "success" | "warning" | "error" | "info";
export type NotificationHistorySource = "thread" | "provider-update" | "undo" | "toast";

export interface NotificationHistoryEntry {
  readonly id: string;
  readonly title: string;
  readonly description: string | null;
  readonly source: NotificationHistorySource;
  readonly tone: NotificationHistoryTone;
  readonly createdAtMs: number;
  readonly projectName: string | null;
  readonly threadRef: ScopedThreadRef | null;
  readonly routeTo: "/settings/providers" | null;
  readonly dedupeKey: string | null;
}

export interface RecordNotificationHistoryInput {
  readonly title: string;
  readonly description?: string | null | undefined;
  readonly source: NotificationHistorySource;
  readonly tone: NotificationHistoryTone;
  readonly createdAtMs?: number | undefined;
  readonly projectName?: string | null | undefined;
  readonly threadRef?: ScopedThreadRef | null | undefined;
  readonly routeTo?: "/settings/providers" | null | undefined;
  readonly dedupeKey?: string | null | undefined;
  /** When true, records the entry without incrementing the unread indicator dot. */
  readonly markSeen?: boolean | undefined;
}

export interface NotificationHistorySnapshot {
  readonly entries: readonly NotificationHistoryEntry[];
  readonly unseenCount: number;
  readonly popoverOpen: boolean;
  readonly hasHost: boolean;
  readonly openRequestSeq: number;
}

let entries: NotificationHistoryEntry[] = [];
let unseenCount = 0;
let popoverOpen = false;
let hostCount = 0;
let openRequestSeq = 0;
let nextIdSeq = 1;
const listeners = new Set<() => void>();

let snapshot: NotificationHistorySnapshot = {
  entries: [],
  unseenCount: 0,
  popoverOpen: false,
  hasHost: false,
  openRequestSeq: 0,
};

function emit(): void {
  snapshot = {
    entries: [...entries],
    unseenCount,
    popoverOpen,
    hasHost: hostCount > 0,
    openRequestSeq,
  };
  for (const listener of listeners) listener();
}

function normalizeText(value: string | null | undefined, maxChars: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  const codePoints = Array.from(trimmed);
  if (codePoints.length <= maxChars) return trimmed;
  return `${codePoints.slice(0, maxChars - 1).join("")}…`;
}

/** Records a transient notification so users can inspect missed chimes, pills, and toasts. */
export function recordNotificationHistory(input: RecordNotificationHistoryInput): void {
  const title = normalizeText(input.title, MAX_TITLE_CHARS);
  if (title === null) return;
  const description = normalizeText(input.description, MAX_DESCRIPTION_CHARS);
  const projectName = normalizeText(input.projectName, 80);
  const createdAtMs = input.createdAtMs ?? Date.now();
  const dedupeKey = input.dedupeKey?.trim() || null;

  if (dedupeKey !== null && entries.some((entry) => entry.dedupeKey === dedupeKey)) {
    return;
  }

  const latest = entries[0];
  if (
    latest &&
    latest.source === input.source &&
    latest.tone === input.tone &&
    latest.title === title &&
    latest.description === description &&
    latest.projectName === projectName &&
    latest.threadRef?.environmentId === (input.threadRef?.environmentId ?? undefined) &&
    latest.threadRef?.threadId === (input.threadRef?.threadId ?? undefined) &&
    Math.abs(createdAtMs - latest.createdAtMs) <= NOTIFICATION_HISTORY_DEDUPE_WINDOW_MS
  ) {
    return;
  }

  const nextEntry: NotificationHistoryEntry = {
    id: `notice:${nextIdSeq++}`,
    title,
    description,
    source: input.source,
    tone: input.tone,
    createdAtMs,
    projectName,
    threadRef: input.threadRef ?? null,
    routeTo: input.routeTo ?? null,
    dedupeKey,
  };

  entries = [nextEntry, ...entries].slice(0, NOTIFICATION_HISTORY_MAX_ENTRIES);
  if (!popoverOpen && !input.markSeen) {
    unseenCount = Math.min(entries.length, unseenCount + 1);
  }
  emit();
}

/** Tracks mounted sidebar hosts so routes without a sidebar never latch popover state or drop unseen counts. */
export function registerNotificationHistoryHost(): () => void {
  hostCount += 1;
  if (hostCount === 1) emit();
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    hostCount = Math.max(0, hostCount - 1);
    if (hostCount === 0) {
      popoverOpen = false;
      emit();
    }
  };
}

export function setNotificationHistoryOpen(open: boolean): void {
  if (open && hostCount === 0) return;
  const nextUnseen = open ? 0 : unseenCount;
  if (popoverOpen === open && unseenCount === nextUnseen) return;
  popoverOpen = open;
  unseenCount = nextUnseen;
  emit();
}

/**
 * Requests opening the notification history popover from outside the sidebar (e.g. Command Palette).
 * The mounted sidebar host reveals a collapsed/mobile sidebar before opening the popover so Floating UI
 * anchors to the settled button position.
 */
export function requestNotificationHistoryOpen(): void {
  if (hostCount === 0) return;
  openRequestSeq += 1;
  emit();
}

export function clearNotificationHistory(): void {
  if (entries.length === 0 && unseenCount === 0) return;
  entries = [];
  unseenCount = 0;
  emit();
}

export function pruneNotificationHistory(
  shouldDrop: (entry: NotificationHistoryEntry) => boolean,
): void {
  const remaining = entries.filter((entry) => !shouldDrop(entry));
  if (remaining.length === entries.length) return;
  entries = remaining;
  unseenCount = Math.min(unseenCount, entries.length);
  emit();
}

export function getNotificationHistorySnapshot(): NotificationHistorySnapshot {
  return snapshot;
}

export function subscribeNotificationHistory(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useNotificationHistorySnapshot(): NotificationHistorySnapshot {
  return useSyncExternalStore(
    subscribeNotificationHistory,
    getNotificationHistorySnapshot,
    getNotificationHistorySnapshot,
  );
}

const getHasNotificationHistoryHost = () => snapshot.hasHost;

/** Subscribes only to whether a sidebar notification-history host is mounted (avoids rerenders on new notices). */
export function useHasNotificationHistoryHost(): boolean {
  return useSyncExternalStore(
    subscribeNotificationHistory,
    getHasNotificationHistoryHost,
    getHasNotificationHistoryHost,
  );
}
