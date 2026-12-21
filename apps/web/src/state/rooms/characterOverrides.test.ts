import { describe, expect, it, vi } from "vite-plus/test";
import {
  clearThreadCharacterOverride,
  readThreadCharacterOverrides,
  resetThreadCharacterOverridesForTests,
  setThreadCharacterOverride,
  THREAD_CHARACTER_OVERRIDE_KEY_PREFIX,
  THREAD_CHARACTER_OVERRIDES_STORAGE_KEY,
} from "./characterOverrides";

const VALID_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function createMemoryStorage(options?: {
  readonly maxTotalChars?: number;
  readonly onSetItem?: (key: string, value: string, store: Map<string, string>) => void;
}): Storage {
  const store = new Map<string, string>();
  const totalSize = () => {
    let sum = 0;
    for (const [k, v] of store) {
      sum += k.length + v.length;
    }
    return sum;
  };
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      options?.onSetItem?.(key, value, store);
      const prev = store.get(key);
      const nextTotal =
        totalSize() -
        (prev !== undefined ? key.length + prev.length : 0) +
        key.length +
        value.length;
      if (options?.maxTotalChars !== undefined && nextTotal > options.maxTotalChars) {
        throw new DOMException("Storage quota exceeded", "QuotaExceededError");
      }
      store.set(key, value);
    },
  };
}

describe("characterOverrides store", () => {
  it("persists each thread under an independent key, reads, updates, and clears overrides", () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("window", {
      localStorage: storage,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    try {
      resetThreadCharacterOverridesForTests();

      const writeRes = setThreadCharacterOverride("env:thread-1", {
        characterId: "panda-arch",
        accent: "cyan",
        customAvatarDataUrl: VALID_PNG_DATA_URL,
      });
      expect(writeRes).toEqual({ ok: true });
      expect(storage.getItem(`${THREAD_CHARACTER_OVERRIDE_KEY_PREFIX}env:thread-1`)).not.toBeNull();
      expect(readThreadCharacterOverrides()["env:thread-1"]).toMatchObject({
        characterId: "panda-arch",
        accent: "cyan",
        customAvatarDataUrl: VALID_PNG_DATA_URL,
      });

      expect(clearThreadCharacterOverride("env:thread-1")).toEqual({ ok: true });
      expect(storage.getItem(`${THREAD_CHARACTER_OVERRIDE_KEY_PREFIX}env:thread-1`)).toBeNull();
      expect(readThreadCharacterOverrides()["env:thread-1"]).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("recovers cleanly from malformed legacy/per-thread JSON and strips unsafe SVG/URL values", () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("window", {
      localStorage: storage,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    try {
      resetThreadCharacterOverridesForTests();
      storage.setItem(THREAD_CHARACTER_OVERRIDES_STORAGE_KEY, "{broken-json");
      storage.setItem(`${THREAD_CHARACTER_OVERRIDE_KEY_PREFIX}env:corrupt`, "{bad");
      expect(readThreadCharacterOverrides()).toEqual({});

      storage.setItem(
        THREAD_CHARACTER_OVERRIDES_STORAGE_KEY,
        JSON.stringify({
          "env:bad-svg": {
            characterId: "koala-docs",
            accent: "emerald",
            customAvatarDataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
          },
          "env:bad-url": {
            characterId: "not-valid-id",
            accent: "invalid-accent",
            customAvatarDataUrl: "https://evil.example/x.png",
          },
        }),
      );
      const sanitized = readThreadCharacterOverrides();
      expect(sanitized["env:bad-svg"]).toMatchObject({
        characterId: "koala-docs",
        accent: "emerald",
      });
      expect(sanitized["env:bad-svg"]?.customAvatarDataUrl).toBeUndefined();
      expect(sanitized["env:bad-url"]).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("fails cleanly on QuotaExceededError without ever touching or losing existing saved avatars", () => {
    const storage = createMemoryStorage({ maxTotalChars: 420 });
    vi.stubGlobal("window", {
      localStorage: storage,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    try {
      resetThreadCharacterOverridesForTests();
      expect(
        setThreadCharacterOverride("env:keep-photo", {
          characterId: "corgi-growth",
          customAvatarDataUrl: VALID_PNG_DATA_URL,
        }),
      ).toEqual({ ok: true });

      // Second large photo exceeds remaining quota: MUST fail atomically without touching env:keep-photo.
      const failed = setThreadCharacterOverride("env:over-quota", {
        characterId: "rabbit-fast",
        customAvatarDataUrl: VALID_PNG_DATA_URL,
      });
      expect(failed).toEqual({ ok: false });

      const current = readThreadCharacterOverrides();
      expect(current["env:keep-photo"]?.customAvatarDataUrl).toBe(VALID_PNG_DATA_URL);
      expect(current["env:over-quota"]).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("never loses concurrent writes across tabs even when reads and writes interleave", () => {
    let injectedTabB = false;
    const storage = createMemoryStorage({
      onSetItem(key, _value, store) {
        if (!injectedTabB && key === `${THREAD_CHARACTER_OVERRIDE_KEY_PREFIX}env:tab-a`) {
          injectedTabB = true;
          store.set(
            `${THREAD_CHARACTER_OVERRIDE_KEY_PREFIX}env:tab-b`,
            JSON.stringify({
              characterId: "corgi-growth",
              accent: "amber",
              updatedAt: "2026-01-01T00:00:01.000Z",
            }),
          );
        }
      },
    });
    vi.stubGlobal("window", {
      localStorage: storage,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    try {
      resetThreadCharacterOverridesForTests();
      expect(setThreadCharacterOverride("env:tab-a", { characterId: "panda-arch" })).toEqual({
        ok: true,
      });

      const persisted = readThreadCharacterOverrides();
      expect(persisted["env:tab-a"]?.characterId).toBe("panda-arch");
      expect(persisted["env:tab-b"]?.characterId).toBe("corgi-growth");

      expect(clearThreadCharacterOverride("env:tab-a")).toEqual({ ok: true });
      const afterClear = readThreadCharacterOverrides();
      expect(afterClear["env:tab-a"]).toBeUndefined();
      expect(afterClear["env:tab-b"]?.characterId).toBe("corgi-growth");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("never resurrects cleared legacy blob entries across interleaved tabs and clears legacy entries even when storage is full", () => {
    let injectedTabBClear = false;
    const storage = createMemoryStorage({
      onSetItem(key, _value, store) {
        if (!injectedTabBClear && key === `${THREAD_CHARACTER_OVERRIDE_KEY_PREFIX}env:legacy-a`) {
          injectedTabBClear = true;
          store.set(`${THREAD_CHARACTER_OVERRIDE_KEY_PREFIX}env:legacy-b`, '{"cleared":true}');
        }
      },
    });
    vi.stubGlobal("window", {
      localStorage: storage,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    try {
      resetThreadCharacterOverridesForTests();
      storage.setItem(
        THREAD_CHARACTER_OVERRIDES_STORAGE_KEY,
        JSON.stringify({
          "env:legacy-a": {
            characterId: "panda-arch",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          "env:legacy-b": {
            characterId: "koala-docs",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        }),
      );

      expect(clearThreadCharacterOverride("env:legacy-a")).toEqual({ ok: true });
      expect(readThreadCharacterOverrides()).toEqual({});

      expect(setThreadCharacterOverride("env:legacy-a", { characterId: "rabbit-fast" })).toEqual({
        ok: true,
      });
      expect(readThreadCharacterOverrides()["env:legacy-a"]?.characterId).toBe("rabbit-fast");
      expect(readThreadCharacterOverrides()["env:legacy-b"]).toBeUndefined();

      // Now test clearing a legacy-only entry when storage is 100% full (cannot add tombstone).
      const payload = JSON.stringify({
        "env:legacy-full": {
          characterId: "panda-arch",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      });
      const exactFullStorage = createMemoryStorage({
        maxTotalChars: THREAD_CHARACTER_OVERRIDES_STORAGE_KEY.length + payload.length,
      });
      exactFullStorage.setItem(THREAD_CHARACTER_OVERRIDES_STORAGE_KEY, payload);
      vi.stubGlobal("window", {
        localStorage: exactFullStorage,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      });
      expect(clearThreadCharacterOverride("env:legacy-full")).toEqual({ ok: true });
      expect(readThreadCharacterOverrides()).toEqual({});

      // When a multi-entry legacy blob fills 100% of storage so tombstones cannot be written,
      // clearing MUST fail cleanly without rewriting the shared legacy blob (preventing cross-tab resurrection).
      const multiPayload = JSON.stringify({
        "env:legacy-1": { characterId: "panda-arch", updatedAt: "2026-01-01T00:00:00.000Z" },
        "env:legacy-2": { characterId: "koala-docs", updatedAt: "2026-01-01T00:00:00.000Z" },
      });
      const multiFullStorage = createMemoryStorage({
        maxTotalChars: THREAD_CHARACTER_OVERRIDES_STORAGE_KEY.length + multiPayload.length,
      });
      multiFullStorage.setItem(THREAD_CHARACTER_OVERRIDES_STORAGE_KEY, multiPayload);
      vi.stubGlobal("window", {
        localStorage: multiFullStorage,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      });
      expect(clearThreadCharacterOverride("env:legacy-1")).toEqual({ ok: false });
      expect(readThreadCharacterOverrides()["env:legacy-1"]?.characterId).toBe("panda-arch");
      expect(readThreadCharacterOverrides()["env:legacy-2"]?.characterId).toBe("koala-docs");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
