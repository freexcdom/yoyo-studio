import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  clampPinRatio,
  countPreviewPins,
  decodePersistedPreviewPinsState,
  filterPreviewPins,
  MAX_PERSISTED_PINS_PER_THREAD,
  MAX_PERSISTED_PIN_THREADS,
  MAX_PIN_COMMENT_LENGTH,
  normalizePreviewPinPageKey,
  PREVIEW_PINS_STORAGE_KEY,
  previewPinMatchesPage,
  revokePreviewPinCropUrl,
  sanitizePersistedPreviewPinsState,
  sanitizePinComment,
  sanitizePreviewPinViewport,
  type PreviewPinCrop,
} from "./previewPins";
import {
  createPreviewPinsStore,
  previewPinsStore,
  usePreviewPinCrop,
  usePreviewPinMode,
  usePreviewPinsStore,
  useSelectedPreviewPinId,
  useThreadPreviewPins,
  type PreviewPinsStorageLike,
} from "../previewPinsStore";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const THREAD_1: ScopedThreadRef = { environmentId: ENV_A, threadId: ThreadId.make("thread-1") };
const THREAD_2: ScopedThreadRef = { environmentId: ENV_A, threadId: ThreadId.make("thread-2") };
const THREAD_OTHER_ENV: ScopedThreadRef = {
  environmentId: ENV_B,
  threadId: ThreadId.make("thread-1"),
};

const T0 = "2026-11-28T10:00:00.000Z";
const T1 = "2026-11-28T10:05:00.000Z";
const T2 = "2026-11-28T10:10:00.000Z";

function makeMemoryStorage() {
  const map = new Map<string, string>();
  const storage: PreviewPinsStorageLike = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
  return { map, storage };
}

function makeCrop(name: string, previewUrl: string): PreviewPinCrop {
  return {
    file: new File([new Uint8Array([137, 80, 78, 71])], name, { type: "image/png" }),
    previewUrl,
    width: 320,
    height: 240,
    capturedAt: T0,
  };
}

describe("previewPins & previewPinsStore", () => {
  it("normalizes page URLs consistently while separating distinct routes and SPA hash routes", () => {
    expect(normalizePreviewPinPageKey("http://localhost:5173")).toBe("http://localhost:5173/");
    expect(normalizePreviewPinPageKey("http://localhost:5173/")).toBe("http://localhost:5173/");
    expect(normalizePreviewPinPageKey("http://localhost:5173/dashboard/#section-1")).toBe(
      "http://localhost:5173/dashboard",
    );
    expect(normalizePreviewPinPageKey("http://localhost:5173/dashboard")).toBe(
      "http://localhost:5173/dashboard",
    );
    expect(normalizePreviewPinPageKey("http://localhost:5173/items?b=2&a=1")).toBe(
      normalizePreviewPinPageKey("http://localhost:5173/items?a=1&b=2"),
    );
    expect(normalizePreviewPinPageKey("http://localhost:5173/#/billing")).not.toBe(
      normalizePreviewPinPageKey("http://localhost:5173/#/profile"),
    );
    expect(normalizePreviewPinPageKey("   ")).toBe("");
    expect(clampPinRatio(-0.2)).toBe(0);
    expect(clampPinRatio(1.4)).toBe(1);
    expect(clampPinRatio(Number.NaN)).toBe(0.5);
    expect(clampPinRatio(0.333333)).toBe(0.3333);
    expect(sanitizePreviewPinViewport({ width: 0, height: -10 })).toEqual({ width: 1, height: 1 });
    expect(sanitizePinComment("a".repeat(MAX_PIN_COMMENT_LENGTH + 25))).toHaveLength(
      MAX_PIN_COMMENT_LENGTH,
    );
  });

  it("isolates pins by environment+thread and page, preserves monotonic numbering, and supports reversible actions", () => {
    const { map, storage } = makeMemoryStorage();
    const store = createPreviewPinsStore({ storage });

    const pin1 = store.getState().addPin(
      THREAD_1,
      {
        id: "pin-1",
        xRatio: 0.25,
        yRatio: 0.4,
        pageUrl: "http://localhost:5173/pricing#hero",
        viewport: { width: 1280, height: 720 },
        comment: "Tighten hero spacing",
        nowIso: T0,
      },
      makeCrop("pin-1.png", "blob:mock/pin-1"),
    );
    const pin2 = store.getState().addPin(THREAD_1, {
      id: "pin-2",
      xRatio: 0.8,
      yRatio: 0.15,
      pageUrl: "http://localhost:5173/pricing/",
      viewport: { width: 1280, height: 720 },
      comment: "Header contrast",
      nowIso: T0,
    });
    const pinOtherPage = store.getState().addPin(THREAD_1, {
      id: "pin-3",
      xRatio: 0.5,
      yRatio: 0.5,
      pageUrl: "http://localhost:5173/settings",
      viewport: { width: 1280, height: 720 },
      comment: "Settings border",
      nowIso: T0,
    });
    const pinOtherThread = store.getState().addPin(THREAD_2, {
      id: "pin-t2",
      xRatio: 0.1,
      yRatio: 0.2,
      pageUrl: "http://localhost:5173/pricing",
      viewport: { width: 1280, height: 720 },
      comment: "Different thread",
      nowIso: T0,
    });
    const pinOtherEnv = store.getState().addPin(THREAD_OTHER_ENV, {
      id: "pin-env-b",
      xRatio: 0.1,
      yRatio: 0.2,
      pageUrl: "http://localhost:5173/pricing",
      viewport: { width: 1280, height: 720 },
      comment: "Different env",
      nowIso: T0,
    });

    expect(pin1.number).toBe(1);
    expect(pin2.number).toBe(2);
    expect(pinOtherPage.number).toBe(3);
    expect(pinOtherThread.number).toBe(1);
    expect(pinOtherEnv.number).toBe(1);

    // Persisted JSON must NEVER contain crop blobs / preview URLs.
    const persistedJson = map.get(PREVIEW_PINS_STORAGE_KEY) ?? "";
    expect(persistedJson).not.toContain("blob:mock/pin-1");
    expect(persistedJson).not.toContain("cropsByPinId");

    // Page matching & counts.
    const t1Pins = store.getState().byThreadKey[`${ENV_A}:${THREAD_1.threadId}`]?.pins ?? [];
    expect(previewPinMatchesPage(pin1, "http://localhost:5173/pricing")).toBe(true);
    expect(previewPinMatchesPage(pinOtherPage, "http://localhost:5173/pricing")).toBe(false);
    expect(filterPreviewPins(t1Pins, { pageUrl: "http://localhost:5173/pricing" })).toHaveLength(2);
    expect(countPreviewPins(t1Pins, "http://localhost:5173/pricing")).toEqual({
      total: 2,
      open: 2,
      resolved: 0,
    });
    expect(countPreviewPins(t1Pins)).toEqual({ total: 3, open: 3, resolved: 0 });

    // Edit comment, toggle open <-> resolved, mark sent.
    store.getState().updatePinComment(THREAD_1, "pin-1", "Tighten CTA spacing", T1);
    store.getState().togglePinStatus(THREAD_1, "pin-1", T1);
    store.getState().markPinsSent(THREAD_1, ["pin-1", "pin-2"], T2);

    const updatedT1Pins = store.getState().byThreadKey[`${ENV_A}:${THREAD_1.threadId}`]?.pins ?? [];
    expect(updatedT1Pins[0]).toMatchObject({
      id: "pin-1",
      comment: "Tighten CTA spacing",
      status: "resolved",
      sentAt: T2,
    });
    expect(
      filterPreviewPins(updatedT1Pins, {
        pageUrl: "http://localhost:5173/pricing",
        filter: "open",
      }).map((p) => p.id),
    ).toEqual(["pin-2"]);
    expect(
      filterPreviewPins(updatedT1Pins, {
        pageUrl: "http://localhost:5173/pricing",
        filter: "resolved",
      }).map((p) => p.id),
    ).toEqual(["pin-1"]);

    // Reopen resolved pin (reversible state).
    store.getState().togglePinStatus(THREAD_1, "pin-1", T2);
    expect(store.getState().byThreadKey[`${ENV_A}:${THREAD_1.threadId}`]?.pins[0]?.status).toBe(
      "open",
    );

    // Re-resolve pin-1 and clear resolved only for /pricing, keeping /settings untouched.
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    store.getState().setPinStatus(THREAD_1, "pin-1", "resolved", T2);
    store.getState().clearResolvedPins(THREAD_1, "http://localhost:5173/pricing");
    expect(revokeSpy).toHaveBeenCalledWith("blob:mock/pin-1");
    expect(store.getState().cropsByPinId["pin-1"]).toBeUndefined();

    // Deleting pin-2 does NOT renumber subsequent pins; next pin is #4.
    store.getState().removePin(THREAD_1, "pin-2");
    const pin4 = store.getState().addPin(THREAD_1, {
      id: "pin-4",
      xRatio: 0.6,
      yRatio: 0.6,
      pageUrl: "http://localhost:5173/pricing",
      viewport: { width: 1280, height: 720 },
      nowIso: T2,
    });
    expect(pin4.number).toBe(4);

    // Reloading from persisted storage restores metadata cleanly with empty runtime crop cache.
    const rehydrated = createPreviewPinsStore({ storage });
    expect(
      rehydrated.getState().byThreadKey[`${ENV_A}:${THREAD_1.threadId}`]?.pins.map((p) => p.id),
    ).toEqual(["pin-3", "pin-4"]);
    expect(rehydrated.getState().cropsByPinId).toEqual({});

    // Ephemeral UI state helpers + clearAllPins reset.
    store.getState().setPinMode(THREAD_1, true);
    store.getState().selectPin(THREAD_1, "pin-4");
    expect(store.getState().pinModeByThreadKey[`${ENV_A}:${THREAD_1.threadId}`]).toBe(true);
    expect(store.getState().selectedPinIdByThreadKey[`${ENV_A}:${THREAD_1.threadId}`]).toBe(
      "pin-4",
    );
    store.getState().setPinCrop("pin-4", makeCrop("pin-4.png", "blob:mock/pin-4"));
    store.getState().clearAllPins(THREAD_1);
    expect(revokeSpy).toHaveBeenCalledWith("blob:mock/pin-4");
    expect(store.getState().byThreadKey[`${ENV_A}:${THREAD_1.threadId}`]).toBeUndefined();
    expect(store.getState().selectedPinIdByThreadKey[`${ENV_A}:${THREAD_1.threadId}`]).toBeNull();

    revokePreviewPinCropUrl(makeCrop("extra.png", "blob:mock/extra"));
    expect(revokeSpy).toHaveBeenCalledWith("blob:mock/extra");
    revokeSpy.mockRestore();
  });

  it("degrades silently to in-memory state when localStorage throws QuotaExceededError and handles corrupt JSON", () => {
    const throwingStorage: PreviewPinsStorageLike = {
      getItem: () => "{not-valid-json",
      setItem: () => {
        throw new DOMException("Storage quota exceeded", "QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("Storage unavailable");
      },
    };

    const store = createPreviewPinsStore({ storage: throwingStorage });
    expect(store.getState().byThreadKey).toEqual({});

    const added = store.getState().addPin(THREAD_1, {
      id: "pin-quota",
      xRatio: 0.3,
      yRatio: 0.7,
      pageUrl: "http://localhost:5173/",
      viewport: { width: 1024, height: 768 },
      comment: "Still works in memory",
      nowIso: T0,
    });
    expect(added.number).toBe(1);
    expect(store.getState().byThreadKey[`${ENV_A}:${THREAD_1.threadId}`]?.pins).toHaveLength(1);

    // Decoding corrupt/mismatched payloads returns empty state safely.
    expect(decodePersistedPreviewPinsState(null)).toEqual({ version: 1, byThreadKey: {} });
    expect(
      decodePersistedPreviewPinsState(JSON.stringify({ version: 2, byThreadKey: {} })),
    ).toEqual({ version: 1, byThreadKey: {} });

    // Trims per-thread pins & thread count to bounded limits.
    const hugeByThread: Record<
      string,
      {
        nextPinNumber: number;
        pins: ReturnType<typeof store.getState>["byThreadKey"][string]["pins"];
      }
    > = {};
    for (let t = 0; t < MAX_PERSISTED_PIN_THREADS + 5; t += 1) {
      const pins = Array.from(
        { length: t === 0 ? MAX_PERSISTED_PINS_PER_THREAD + 10 : 1 },
        (_, i) => ({
          id: `t${t}-p${i}`,
          number: i + 1,
          xRatio: 0.5,
          yRatio: 0.5,
          pageUrl: "http://localhost:5173/",
          pageKey: "http://localhost:5173/",
          viewport: { width: 800, height: 600 },
          comment: "",
          status: "open" as const,
          createdAt: T0,
          updatedAt: `2026-11-28T10:${String(t % 60).padStart(2, "0")}:00.000Z`,
          sentAt: null,
        }),
      );
      hugeByThread[`env:t-${t}`] = { nextPinNumber: pins.length + 1, pins };
    }
    const sanitized = sanitizePersistedPreviewPinsState(hugeByThread);
    expect(Object.keys(sanitized.byThreadKey)).toHaveLength(MAX_PERSISTED_PIN_THREADS);
    if (sanitized.byThreadKey["env:t-0"]) {
      expect(sanitized.byThreadKey["env:t-0"].pins).toHaveLength(MAX_PERSISTED_PINS_PER_THREAD);
    }

    // Exported store & React selector hooks are defined for Stage 2 consumers.
    expect(previewPinsStore.getState).toBeTypeOf("function");
    expect(usePreviewPinsStore).toBeTypeOf("function");
    expect(useThreadPreviewPins).toBeTypeOf("function");
    expect(usePreviewPinCrop).toBeTypeOf("function");
    expect(usePreviewPinMode).toBeTypeOf("function");
    expect(useSelectedPreviewPinId).toBeTypeOf("function");
  });

  it("merges per-thread writes across independent store instances sharing storage and rejects out-of-order stale crops", () => {
    const { storage } = makeMemoryStorage();
    const windowA = createPreviewPinsStore({ storage });
    const windowB = createPreviewPinsStore({ storage });

    // Window A writes to THREAD_1; a newly hydrated store sees THREAD_1.
    windowA.getState().addPin(THREAD_1, {
      id: "pin-a1",
      xRatio: 0.2,
      yRatio: 0.3,
      pageUrl: "http://localhost:5173/a",
      viewport: { width: 1280, height: 720 },
      comment: "Window A pin",
      nowIso: T0,
    });
    const afterA = createPreviewPinsStore({ storage });
    expect(
      afterA.getState().byThreadKey[`${ENV_A}:${THREAD_1.threadId}`]?.pins.map((p) => p.id),
    ).toEqual(["pin-a1"]);

    // Window B (initialized earlier with empty snapshot) also writes to the SAME THREAD_1;
    // both pins survive with non-colliding monotonic numbers (#1 and #2).
    const sameThreadPinB = windowB.getState().addPin(THREAD_1, {
      id: "pin-a2-from-b",
      xRatio: 0.45,
      yRatio: 0.55,
      pageUrl: "http://localhost:5173/a",
      viewport: { width: 1280, height: 720 },
      comment: "Window B pin on thread 1",
      nowIso: T1,
    });
    expect(sameThreadPinB.number).toBe(2);
    const afterSameThread = createPreviewPinsStore({ storage });
    expect(
      afterSameThread.getState().byThreadKey[`${ENV_A}:${THREAD_1.threadId}`]?.pins.map((p) => ({
        id: p.id,
        number: p.number,
      })),
    ).toEqual([
      { id: "pin-a1", number: 1 },
      { id: "pin-a2-from-b", number: 2 },
    ]);

    // Window A edits pin-a1 without wiping Window B's pin-a2-from-b.
    windowA.getState().updatePinComment(THREAD_1, "pin-a1", "Updated by A", T2);
    const afterEditA = createPreviewPinsStore({ storage });
    expect(
      afterEditA.getState().byThreadKey[`${ENV_A}:${THREAD_1.threadId}`]?.pins.map((p) => ({
        id: p.id,
        comment: p.comment,
      })),
    ).toEqual([
      { id: "pin-a1", comment: "Updated by A" },
      { id: "pin-a2-from-b", comment: "Window B pin on thread 1" },
    ]);

    // Window B writes to THREAD_2; both threads survive.
    windowB.getState().addPin(THREAD_2, {
      id: "pin-b1",
      xRatio: 0.6,
      yRatio: 0.4,
      pageUrl: "http://localhost:5173/b",
      viewport: { width: 1280, height: 720 },
      comment: "Window B pin",
      nowIso: T1,
    });
    const afterBoth = createPreviewPinsStore({ storage });
    expect(
      afterBoth.getState().byThreadKey[`${ENV_A}:${THREAD_1.threadId}`]?.pins.map((p) => p.id),
    ).toEqual(["pin-a1", "pin-a2-from-b"]);
    expect(
      afterBoth.getState().byThreadKey[`${ENV_A}:${THREAD_2.threadId}`]?.pins.map((p) => p.id),
    ).toEqual(["pin-b1"]);

    // Window A clearing THREAD_1 preserves THREAD_2 in shared storage.
    windowA.getState().clearAllPins(THREAD_1);
    const afterClearA = createPreviewPinsStore({ storage });
    expect(afterClearA.getState().byThreadKey[`${ENV_A}:${THREAD_1.threadId}`]).toBeUndefined();
    expect(
      afterClearA.getState().byThreadKey[`${ENV_A}:${THREAD_2.threadId}`]?.pins.map((p) => p.id),
    ).toEqual(["pin-b1"]);

    // Out-of-order async crop captures: newer capture finishes first, older capture finishes late.
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const genOlder = windowB.getState().beginPinCropCapture("pin-b1");
    const genNewer = windowB.getState().beginPinCropCapture("pin-b1");
    const cropNewer = makeCrop("newer.png", "blob:mock/newer");
    const cropOlder = makeCrop("older.png", "blob:mock/older");

    expect(windowB.getState().setPinCrop("pin-b1", cropNewer, genNewer)).toBe(true);
    expect(windowB.getState().cropsByPinId["pin-b1"]).toBe(cropNewer);

    // Late older capture MUST be rejected, its blob URL revoked, and newer crop kept intact.
    expect(windowB.getState().setPinCrop("pin-b1", cropOlder, genOlder)).toBe(false);
    expect(windowB.getState().cropsByPinId["pin-b1"]).toBe(cropNewer);
    expect(revokeSpy).toHaveBeenCalledWith("blob:mock/older");
    expect(revokeSpy).not.toHaveBeenCalledWith("blob:mock/newer");

    // In-flight capture that resolves after pin removal is also rejected and revoked.
    const genBeforeRemove = windowB.getState().beginPinCropCapture("pin-b1");
    windowB.getState().removePin(THREAD_2, "pin-b1");
    const cropAfterDelete = makeCrop("orphan.png", "blob:mock/orphan");
    expect(windowB.getState().setPinCrop("pin-b1", cropAfterDelete, genBeforeRemove)).toBe(false);
    expect(windowB.getState().cropsByPinId["pin-b1"]).toBeUndefined();
    expect(revokeSpy).toHaveBeenCalledWith("blob:mock/orphan");
    revokeSpy.mockRestore();
  });
});
