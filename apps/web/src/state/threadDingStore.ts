import { useSyncExternalStore } from "react";

export const THREAD_DING_HIGHLIGHT_MS = 2 * 60_000;

export type ThreadDingKind = "completion" | "attention";

export interface ThreadDingRecord {
  readonly atMs: number;
  readonly kind: ThreadDingKind;
}

export interface ThreadDingSnapshot {
  readonly lastDingedThreadKey: string | null;
  readonly dingedAtByThreadKey: ReadonlyMap<string, number>;
  readonly dingByThreadKey: ReadonlyMap<string, ThreadDingRecord>;
}

const dingByThreadKey = new Map<string, ThreadDingRecord>();
const listeners = new Set<() => void>();

let snapshot: ThreadDingSnapshot = {
  lastDingedThreadKey: null,
  dingedAtByThreadKey: new Map(),
  dingByThreadKey: new Map(),
};

function computeLastDingedKey(): string | null {
  let bestKey: string | null = null;
  let bestAt = -1;
  for (const [key, entry] of dingByThreadKey) {
    if (entry.atMs >= bestAt) {
      bestAt = entry.atMs;
      bestKey = key;
    }
  }
  return bestKey;
}

function emit(): void {
  const nextAtMap = new Map<string, number>();
  const nextRecordMap = new Map<string, ThreadDingRecord>();
  for (const [key, entry] of dingByThreadKey) {
    nextAtMap.set(key, entry.atMs);
    nextRecordMap.set(key, entry);
  }
  snapshot = {
    lastDingedThreadKey: computeLastDingedKey(),
    dingedAtByThreadKey: nextAtMap,
    dingByThreadKey: nextRecordMap,
  };
  for (const listener of listeners) listener();
}

/** Records a notification chime/alert for a non-active thread, keyed by `scopedThreadKey`. */
export function recordThreadDing(
  scopedKey: string,
  kind: ThreadDingKind = "completion",
  atMs: number = Date.now(),
): void {
  const existing = dingByThreadKey.get(scopedKey);
  if (existing && existing.atMs === atMs && existing.kind === kind) return;
  dingByThreadKey.set(scopedKey, { atMs, kind });
  emit();
}

export function clearThreadDing(scopedKey: string): void {
  if (!dingByThreadKey.delete(scopedKey)) return;
  emit();
}

export function clearThreadDings(scopedKeys: Iterable<string>): void {
  let changed = false;
  for (const key of scopedKeys) {
    if (dingByThreadKey.delete(key)) changed = true;
  }
  if (changed) emit();
}

export function pruneThreadDings(shouldDrop: (scopedKey: string) => boolean): void {
  let changed = false;
  for (const key of dingByThreadKey.keys()) {
    if (shouldDrop(key)) {
      dingByThreadKey.delete(key);
      changed = true;
    }
  }
  if (changed) emit();
}

export function clearAllThreadDings(): void {
  if (dingByThreadKey.size === 0) return;
  dingByThreadKey.clear();
  emit();
}

export function getThreadDingSnapshot(): ThreadDingSnapshot {
  return snapshot;
}

export function subscribeThreadDingStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useThreadDingSnapshot(): ThreadDingSnapshot {
  return useSyncExternalStore(
    subscribeThreadDingStore,
    getThreadDingSnapshot,
    getThreadDingSnapshot,
  );
}

/** Subscribes a single sidebar row to only its own ding timestamp, avoiding whole-list rerenders. */
export function useThreadDingedAt(scopedKey: string): number | null {
  const getRowSnapshot = () => snapshot.dingedAtByThreadKey.get(scopedKey) ?? null;
  return useSyncExternalStore(subscribeThreadDingStore, getRowSnapshot, getRowSnapshot);
}
