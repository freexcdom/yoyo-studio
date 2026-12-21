import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { createStore, useStore } from "zustand";

import {
  clampPinRatio,
  decodePersistedPreviewPinsState,
  normalizePreviewPinPageKey,
  PREVIEW_PINS_STORAGE_KEY,
  previewPinMatchesPage,
  revokePreviewPinCropUrl,
  sanitizePersistedPreviewPinsState,
  sanitizePinComment,
  sanitizePreviewPinViewport,
  type CreatePreviewPinInput,
  type PreviewPin,
  type PreviewPinCrop,
  type PreviewPinStatus,
  type ThreadPreviewPinsBucket,
} from "./lib/previewPins";
import { randomUUID } from "./lib/utils";

export interface PreviewPinsStorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem?: (key: string) => void;
}

export interface PreviewPinsStoreState {
  readonly byThreadKey: Readonly<Record<string, ThreadPreviewPinsBucket>>;
  /** Runtime-only screenshot crops keyed by pin id; never persisted to localStorage. */
  readonly cropsByPinId: Readonly<Record<string, PreviewPinCrop>>;
  /** Ephemeral UI state: whether pin-drop mode is active for a given thread. */
  readonly pinModeByThreadKey: Readonly<Record<string, boolean>>;
  /** Ephemeral UI state: currently focused/expanded pin id for a given thread. */
  readonly selectedPinIdByThreadKey: Readonly<Record<string, string | null>>;

  addPin: (
    threadRef: ScopedThreadRef,
    input: CreatePreviewPinInput,
    crop?: PreviewPinCrop | null,
  ) => PreviewPin;
  updatePinComment: (
    threadRef: ScopedThreadRef,
    pinId: string,
    comment: string,
    nowIso?: string,
  ) => void;
  setPinStatus: (
    threadRef: ScopedThreadRef,
    pinId: string,
    status: PreviewPinStatus,
    nowIso?: string,
  ) => void;
  togglePinStatus: (threadRef: ScopedThreadRef, pinId: string, nowIso?: string) => void;
  markPinsSent: (threadRef: ScopedThreadRef, pinIds: readonly string[], sentAtIso?: string) => void;
  /** Reserves a monotonic capture generation for a pin so out-of-order crop results cannot overwrite newer crops. */
  beginPinCropCapture: (pinId: string) => number;
  /**
   * Stores or clears a pin's runtime crop. When `captureGeneration` is provided, stale captures
   * (older than the latest capture started for `pinId` or belonging to a deleted pin) are rejected
   * and their incoming blob URL is revoked without disturbing the newer crop.
   */
  setPinCrop: (pinId: string, crop: PreviewPinCrop | null, captureGeneration?: number) => boolean;
  removePin: (threadRef: ScopedThreadRef, pinId: string) => void;
  clearResolvedPins: (threadRef: ScopedThreadRef, pageUrl?: string | null) => void;
  clearAllPins: (threadRef: ScopedThreadRef, pageUrl?: string | null) => void;
  setPinMode: (threadRef: ScopedThreadRef, active: boolean) => void;
  selectPin: (threadRef: ScopedThreadRef, pinId: string | null) => void;
}

const EMPTY_PINS: readonly PreviewPin[] = [];

function getDefaultBrowserStorage(): PreviewPinsStorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function safeReadStorage(storage: PreviewPinsStorageLike | null, key: string): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

export function createPreviewPinsStore(options?: {
  readonly storage?: PreviewPinsStorageLike | null | undefined;
  readonly storageKey?: string | undefined;
}) {
  const storage = options?.storage !== undefined ? options.storage : getDefaultBrowserStorage();
  const storageKey = options?.storageKey ?? PREVIEW_PINS_STORAGE_KEY;
  const initial = decodePersistedPreviewPinsState(safeReadStorage(storage, storageKey));
  const cropGenerationByPinId = new Map<string, number>();
  let storageDegraded = storage === null;

  const bumpCropGeneration = (pinId: string): number => {
    const next = (cropGenerationByPinId.get(pinId) ?? 0) + 1;
    cropGenerationByPinId.set(pinId, next);
    return next;
  };

  return createStore<PreviewPinsStoreState>((set) => {
    const readLatestByThreadKey = (
      fallbackByThreadKey: Readonly<Record<string, ThreadPreviewPinsBucket>>,
    ): Readonly<Record<string, ThreadPreviewPinsBucket>> => {
      if (!storage || storageDegraded) return fallbackByThreadKey;
      try {
        return decodePersistedPreviewPinsState(storage.getItem(storageKey)).byThreadKey;
      } catch {
        storageDegraded = true;
        return fallbackByThreadKey;
      }
    };

    const writeMergedThreadBucket = (
      latestByThreadKey: Readonly<Record<string, ThreadPreviewPinsBucket>>,
      changedThreadKey: string,
      nextBucket: ThreadPreviewPinsBucket | undefined,
    ): void => {
      if (!storage || storageDegraded) return;
      try {
        const mergedByThreadKey: Record<string, ThreadPreviewPinsBucket> = {
          ...latestByThreadKey,
        };
        if (nextBucket && nextBucket.pins.length > 0) {
          mergedByThreadKey[changedThreadKey] = nextBucket;
        } else {
          delete mergedByThreadKey[changedThreadKey];
        }
        const sanitized = sanitizePersistedPreviewPinsState(mergedByThreadKey);
        if (Object.keys(sanitized.byThreadKey).length === 0) {
          if (typeof storage.removeItem === "function") {
            storage.removeItem(storageKey);
          } else {
            storage.setItem(storageKey, JSON.stringify(sanitized));
          }
          return;
        }
        storage.setItem(storageKey, JSON.stringify(sanitized));
      } catch {
        // QuotaExceededError or restricted storage degrades silently to in-memory state.
        storageDegraded = true;
      }
    };

    const removeCropsForPinIds = (
      currentCrops: Readonly<Record<string, PreviewPinCrop>>,
      removedIds: ReadonlySet<string>,
    ): Readonly<Record<string, PreviewPinCrop>> => {
      if (removedIds.size === 0) return currentCrops;
      for (const id of removedIds) {
        bumpCropGeneration(id);
      }
      let changed = false;
      const nextCrops: Record<string, PreviewPinCrop> = {};
      for (const [id, crop] of Object.entries(currentCrops)) {
        if (removedIds.has(id)) {
          revokePreviewPinCropUrl(crop);
          changed = true;
        } else {
          nextCrops[id] = crop;
        }
      }
      return changed ? nextCrops : currentCrops;
    };

    const hasPinId = (
      byThreadKey: Readonly<Record<string, ThreadPreviewPinsBucket>>,
      pinId: string,
    ): boolean => {
      for (const bucket of Object.values(byThreadKey)) {
        if (bucket.pins.some((pin) => pin.id === pinId)) return true;
      }
      return false;
    };

    return {
      byThreadKey: initial.byThreadKey,
      cropsByPinId: {},
      pinModeByThreadKey: {},
      selectedPinIdByThreadKey: {},

      addPin: (threadRef, input, crop = null) => {
        const key = scopedThreadKey(threadRef);
        const nowIso = input.nowIso ?? new Date().toISOString();
        const pageUrl = input.pageUrl.trim();
        let createdPin!: PreviewPin;

        set((state) => {
          // Read-modify-write against the latest persisted bucket so two windows adding pins to
          // the same thread preserve both pins and assign non-colliding monotonic numbers.
          const latestByThreadKey = readLatestByThreadKey(state.byThreadKey);
          const baseBucket = latestByThreadKey[key];
          const localNextNumber = state.byThreadKey[key]?.nextPinNumber ?? 1;
          const nextNumber = Math.max(baseBucket?.nextPinNumber ?? 1, localNextNumber);
          createdPin = {
            id: input.id && input.id.trim().length > 0 ? input.id.trim() : randomUUID(),
            number: nextNumber,
            xRatio: clampPinRatio(input.xRatio),
            yRatio: clampPinRatio(input.yRatio),
            pageUrl,
            pageKey: normalizePreviewPinPageKey(pageUrl),
            viewport: sanitizePreviewPinViewport(input.viewport),
            comment: sanitizePinComment(input.comment),
            status: "open",
            createdAt: nowIso,
            updatedAt: nowIso,
            sentAt: null,
          };

          const nextBucket: ThreadPreviewPinsBucket = {
            nextPinNumber: Math.max(nextNumber, createdPin.number) + 1,
            pins: [...(baseBucket?.pins ?? []), createdPin],
          };
          const nextByThreadKey: Record<string, ThreadPreviewPinsBucket> = {
            ...latestByThreadKey,
            [key]: nextBucket,
          };
          writeMergedThreadBucket(latestByThreadKey, key, nextBucket);

          let nextCrops = state.cropsByPinId;
          if (crop) {
            bumpCropGeneration(createdPin.id);
            const previousCrop = state.cropsByPinId[createdPin.id];
            if (previousCrop && previousCrop !== crop) {
              revokePreviewPinCropUrl(previousCrop);
            }
            nextCrops = { ...state.cropsByPinId, [createdPin.id]: crop };
          }

          return {
            byThreadKey: nextByThreadKey,
            cropsByPinId: nextCrops,
            selectedPinIdByThreadKey: {
              ...state.selectedPinIdByThreadKey,
              [key]: createdPin.id,
            },
          };
        });

        return createdPin;
      },

      updatePinComment: (threadRef, pinId, comment, nowIso) => {
        const key = scopedThreadKey(threadRef);
        const sanitized = sanitizePinComment(comment);
        const timestamp = nowIso ?? new Date().toISOString();
        set((state) => {
          const latestByThreadKey = readLatestByThreadKey(state.byThreadKey);
          const bucket = latestByThreadKey[key];
          if (!bucket) return state;
          let changed = false;
          const pins = bucket.pins.map((pin) => {
            if (pin.id !== pinId) return pin;
            if (pin.comment === sanitized) return pin;
            changed = true;
            return { ...pin, comment: sanitized, updatedAt: timestamp };
          });
          if (!changed) return state;
          const nextBucket: ThreadPreviewPinsBucket = { ...bucket, pins };
          const nextByThreadKey = {
            ...latestByThreadKey,
            [key]: nextBucket,
          };
          writeMergedThreadBucket(latestByThreadKey, key, nextBucket);
          return { byThreadKey: nextByThreadKey };
        });
      },

      setPinStatus: (threadRef, pinId, status, nowIso) => {
        const key = scopedThreadKey(threadRef);
        const timestamp = nowIso ?? new Date().toISOString();
        set((state) => {
          const latestByThreadKey = readLatestByThreadKey(state.byThreadKey);
          const bucket = latestByThreadKey[key];
          if (!bucket) return state;
          let changed = false;
          const pins = bucket.pins.map((pin) => {
            if (pin.id !== pinId || pin.status === status) return pin;
            changed = true;
            return { ...pin, status, updatedAt: timestamp };
          });
          if (!changed) return state;
          const nextBucket: ThreadPreviewPinsBucket = { ...bucket, pins };
          const nextByThreadKey = {
            ...latestByThreadKey,
            [key]: nextBucket,
          };
          writeMergedThreadBucket(latestByThreadKey, key, nextBucket);
          return { byThreadKey: nextByThreadKey };
        });
      },

      togglePinStatus: (threadRef, pinId, nowIso) => {
        const key = scopedThreadKey(threadRef);
        const timestamp = nowIso ?? new Date().toISOString();
        set((state) => {
          const latestByThreadKey = readLatestByThreadKey(state.byThreadKey);
          const bucket = latestByThreadKey[key];
          if (!bucket) return state;
          let changed = false;
          const pins = bucket.pins.map((pin) => {
            if (pin.id !== pinId) return pin;
            changed = true;
            return {
              ...pin,
              status: (pin.status === "open" ? "resolved" : "open") as PreviewPinStatus,
              updatedAt: timestamp,
            };
          });
          if (!changed) return state;
          const nextBucket: ThreadPreviewPinsBucket = { ...bucket, pins };
          const nextByThreadKey = {
            ...latestByThreadKey,
            [key]: nextBucket,
          };
          writeMergedThreadBucket(latestByThreadKey, key, nextBucket);
          return { byThreadKey: nextByThreadKey };
        });
      },

      markPinsSent: (threadRef, pinIds, sentAtIso) => {
        if (pinIds.length === 0) return;
        const key = scopedThreadKey(threadRef);
        const targetIds = new Set(pinIds);
        const timestamp = sentAtIso ?? new Date().toISOString();
        set((state) => {
          const latestByThreadKey = readLatestByThreadKey(state.byThreadKey);
          const bucket = latestByThreadKey[key];
          if (!bucket) return state;
          let changed = false;
          const pins = bucket.pins.map((pin) => {
            if (!targetIds.has(pin.id)) return pin;
            changed = true;
            return { ...pin, sentAt: timestamp, updatedAt: timestamp };
          });
          if (!changed) return state;
          const nextBucket: ThreadPreviewPinsBucket = { ...bucket, pins };
          const nextByThreadKey = {
            ...latestByThreadKey,
            [key]: nextBucket,
          };
          writeMergedThreadBucket(latestByThreadKey, key, nextBucket);
          return { byThreadKey: nextByThreadKey };
        });
      },

      beginPinCropCapture: (pinId) => bumpCropGeneration(pinId),

      setPinCrop: (pinId, crop, captureGeneration) => {
        let applied = false;
        set((state) => {
          if (captureGeneration !== undefined) {
            const latestGeneration = cropGenerationByPinId.get(pinId) ?? 0;
            const pinExists = crop === null || hasPinId(state.byThreadKey, pinId);
            if (captureGeneration < latestGeneration || !pinExists) {
              if (crop) revokePreviewPinCropUrl(crop);
              return state;
            }
            cropGenerationByPinId.set(pinId, captureGeneration);
          } else {
            bumpCropGeneration(pinId);
          }

          const existing = state.cropsByPinId[pinId];
          if (existing === crop || (!existing && !crop)) {
            applied = true;
            return state;
          }
          if (existing) revokePreviewPinCropUrl(existing);
          const nextCrops = { ...state.cropsByPinId };
          if (crop) nextCrops[pinId] = crop;
          else delete nextCrops[pinId];
          applied = true;
          return { cropsByPinId: nextCrops };
        });
        return applied;
      },

      removePin: (threadRef, pinId) => {
        const key = scopedThreadKey(threadRef);
        set((state) => {
          const latestByThreadKey = readLatestByThreadKey(state.byThreadKey);
          const bucket = latestByThreadKey[key];
          if (!bucket) return state;
          const pins = bucket.pins.filter((pin) => pin.id !== pinId);
          if (pins.length === bucket.pins.length) return state;
          const nextBucket: ThreadPreviewPinsBucket = { ...bucket, pins };
          const nextByThreadKey = {
            ...latestByThreadKey,
            [key]: nextBucket,
          };
          writeMergedThreadBucket(latestByThreadKey, key, nextBucket);

          const nextCrops = removeCropsForPinIds(state.cropsByPinId, new Set([pinId]));
          const nextSelected =
            state.selectedPinIdByThreadKey[key] === pinId
              ? { ...state.selectedPinIdByThreadKey, [key]: null }
              : state.selectedPinIdByThreadKey;
          return {
            byThreadKey: nextByThreadKey,
            cropsByPinId: nextCrops,
            selectedPinIdByThreadKey: nextSelected,
          };
        });
      },

      clearResolvedPins: (threadRef, pageUrl) => {
        const key = scopedThreadKey(threadRef);
        set((state) => {
          const latestByThreadKey = readLatestByThreadKey(state.byThreadKey);
          const bucket = latestByThreadKey[key];
          if (!bucket) return state;
          const removedIds = new Set<string>();
          const kept: PreviewPin[] = [];
          for (const pin of bucket.pins) {
            if (pin.status === "resolved" && previewPinMatchesPage(pin, pageUrl)) {
              removedIds.add(pin.id);
            } else {
              kept.push(pin);
            }
          }
          if (removedIds.size === 0) return state;
          const nextBucket: ThreadPreviewPinsBucket = { ...bucket, pins: kept };
          const nextByThreadKey = {
            ...latestByThreadKey,
            [key]: nextBucket,
          };
          writeMergedThreadBucket(latestByThreadKey, key, nextBucket);
          const selectedId = state.selectedPinIdByThreadKey[key];
          return {
            byThreadKey: nextByThreadKey,
            cropsByPinId: removeCropsForPinIds(state.cropsByPinId, removedIds),
            selectedPinIdByThreadKey:
              selectedId && removedIds.has(selectedId)
                ? { ...state.selectedPinIdByThreadKey, [key]: null }
                : state.selectedPinIdByThreadKey,
          };
        });
      },

      clearAllPins: (threadRef, pageUrl) => {
        const key = scopedThreadKey(threadRef);
        set((state) => {
          const latestByThreadKey = readLatestByThreadKey(state.byThreadKey);
          const bucket = latestByThreadKey[key];
          if (!bucket || bucket.pins.length === 0) return state;
          const removedIds = new Set<string>();
          const kept: PreviewPin[] = [];
          for (const pin of bucket.pins) {
            if (previewPinMatchesPage(pin, pageUrl)) {
              removedIds.add(pin.id);
            } else {
              kept.push(pin);
            }
          }
          if (removedIds.size === 0) return state;
          const nextByThreadKey = { ...latestByThreadKey };
          let nextBucket: ThreadPreviewPinsBucket | undefined;
          if (kept.length === 0) {
            delete nextByThreadKey[key];
          } else {
            nextBucket = { ...bucket, pins: kept };
            nextByThreadKey[key] = nextBucket;
          }
          writeMergedThreadBucket(latestByThreadKey, key, nextBucket);
          const selectedId = state.selectedPinIdByThreadKey[key];
          return {
            byThreadKey: nextByThreadKey,
            cropsByPinId: removeCropsForPinIds(state.cropsByPinId, removedIds),
            selectedPinIdByThreadKey:
              selectedId && removedIds.has(selectedId)
                ? { ...state.selectedPinIdByThreadKey, [key]: null }
                : state.selectedPinIdByThreadKey,
          };
        });
      },

      setPinMode: (threadRef, active) => {
        const key = scopedThreadKey(threadRef);
        set((state) => {
          const current = state.pinModeByThreadKey[key] ?? false;
          if (current === active) return state;
          return {
            pinModeByThreadKey: {
              ...state.pinModeByThreadKey,
              [key]: active,
            },
          };
        });
      },

      selectPin: (threadRef, pinId) => {
        const key = scopedThreadKey(threadRef);
        set((state) => {
          const current = state.selectedPinIdByThreadKey[key] ?? null;
          if (current === pinId) return state;
          return {
            selectedPinIdByThreadKey: {
              ...state.selectedPinIdByThreadKey,
              [key]: pinId,
            },
          };
        });
      },
    };
  });
}

export const previewPinsStore = createPreviewPinsStore();

export function usePreviewPinsStore<T>(selector: (state: PreviewPinsStoreState) => T): T {
  return useStore(previewPinsStore, selector);
}

export function useThreadPreviewPins(threadRef: ScopedThreadRef): readonly PreviewPin[] {
  const key = scopedThreadKey(threadRef);
  return usePreviewPinsStore((state) => state.byThreadKey[key]?.pins ?? EMPTY_PINS);
}

export function usePreviewPinCrop(pinId: string | null | undefined): PreviewPinCrop | null {
  return usePreviewPinsStore((state) => (pinId ? (state.cropsByPinId[pinId] ?? null) : null));
}

export function usePreviewPinMode(threadRef: ScopedThreadRef): boolean {
  const key = scopedThreadKey(threadRef);
  return usePreviewPinsStore((state) => state.pinModeByThreadKey[key] ?? false);
}

export function useSelectedPreviewPinId(threadRef: ScopedThreadRef): string | null {
  const key = scopedThreadKey(threadRef);
  return usePreviewPinsStore((state) => state.selectedPinIdByThreadKey[key] ?? null);
}
