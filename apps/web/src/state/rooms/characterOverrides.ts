import { useSyncExternalStore } from "react";
import {
  isCharacterId,
  isSafeCustomAvatarDataUrl,
  type CharacterId,
  type CharacterVisualOverride,
} from "~/components/rooms/characterIdentity";
import type { RoomMemberAccent } from "./types";

export const THREAD_CHARACTER_OVERRIDES_STORAGE_KEY = "t3code:threadCharacterOverrides:v1";
export const THREAD_CHARACTER_OVERRIDE_KEY_PREFIX = "t3code:threadCharacterOverride:v1:";
const MAX_UPLOAD_FILE_BYTES = 10 * 1024 * 1024;
const AVATAR_CANVAS_SIZE = 128;
const TOMBSTONE_JSON = '{"cleared":true}';

export interface ThreadCharacterOverride extends CharacterVisualOverride {
  readonly updatedAt: string;
}

export type ThreadCharacterOverridesMap = Readonly<Record<string, ThreadCharacterOverride>>;

export type CustomAvatarUploadErrorCode =
  | "svg_not_allowed"
  | "unsupported_format"
  | "file_too_large"
  | "decode_failed"
  | "canvas_unavailable"
  | "processed_too_large";

type CustomAvatarProcessResult =
  | { readonly ok: true; readonly dataUrl: string }
  | { readonly ok: false; readonly code: CustomAvatarUploadErrorCode };

const VALID_ACCENTS: ReadonlySet<string> = new Set<RoomMemberAccent>([
  "blue",
  "emerald",
  "violet",
  "amber",
  "rose",
  "cyan",
  "indigo",
  "orange",
]);

const EMPTY_OVERRIDES: ThreadCharacterOverridesMap = {};

let cachedSnapshot: ThreadCharacterOverridesMap | undefined;
const listeners = new Set<() => void>();
let storageListenerAttached = false;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function perThreadStorageKey(threadKey: string): string {
  return `${THREAD_CHARACTER_OVERRIDE_KEY_PREFIX}${threadKey}`;
}

function isTombstoneRecord(value: unknown): boolean {
  return isRecord(value) && value.cleared === true;
}

function sanitizeOverrideEntry(value: unknown): ThreadCharacterOverride | null {
  if (!isRecord(value) || value.cleared === true) return null;
  const characterId: CharacterId | undefined = isCharacterId(value.characterId)
    ? value.characterId
    : undefined;
  const accent: RoomMemberAccent | undefined =
    typeof value.accent === "string" && VALID_ACCENTS.has(value.accent)
      ? (value.accent as RoomMemberAccent)
      : undefined;
  const customAvatarDataUrl = isSafeCustomAvatarDataUrl(value.customAvatarDataUrl)
    ? value.customAvatarDataUrl
    : undefined;

  if (!characterId && !accent && !customAvatarDataUrl) {
    return null;
  }

  return {
    ...(characterId ? { characterId } : {}),
    ...(accent ? { accent } : {}),
    ...(customAvatarDataUrl ? { customAvatarDataUrl } : {}),
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : "1970-01-01T00:00:00.000Z",
  };
}

function readLegacyBlobOverrides(
  storage: Pick<Storage, "getItem">,
): Record<string, ThreadCharacterOverride> {
  const clean: Record<string, ThreadCharacterOverride> = {};
  try {
    const raw = storage.getItem(THREAD_CHARACTER_OVERRIDES_STORAGE_KEY);
    if (!raw) return clean;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return clean;
    for (const [key, entry] of Object.entries(parsed)) {
      if (!key.trim()) continue;
      const sanitized = sanitizeOverrideEntry(entry);
      if (sanitized) clean[key] = sanitized;
    }
  } catch {
    // Ignore malformed legacy storage payloads.
  }
  return clean;
}

export function readThreadCharacterOverrides(
  storage?: Pick<Storage, "getItem" | "key" | "length">,
): ThreadCharacterOverridesMap {
  try {
    const targetStorage =
      storage ?? (typeof window !== "undefined" ? window.localStorage : undefined);
    if (!targetStorage) return EMPTY_OVERRIDES;

    const clean = readLegacyBlobOverrides(targetStorage);

    for (let index = 0; index < targetStorage.length; index += 1) {
      const storageKey = targetStorage.key(index);
      if (!storageKey || !storageKey.startsWith(THREAD_CHARACTER_OVERRIDE_KEY_PREFIX)) continue;
      const threadKey = storageKey.slice(THREAD_CHARACTER_OVERRIDE_KEY_PREFIX.length);
      if (!threadKey.trim()) continue;
      const raw = targetStorage.getItem(storageKey);
      if (!raw) continue;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isTombstoneRecord(parsed)) {
          delete clean[threadKey];
          continue;
        }
        const sanitized = sanitizeOverrideEntry(parsed);
        if (sanitized) {
          clean[threadKey] = sanitized;
        }
      } catch {
        // Ignore malformed per-thread entry without failing other entries.
      }
    }

    return Object.keys(clean).length > 0 ? clean : EMPTY_OVERRIDES;
  } catch {
    return EMPTY_OVERRIDES;
  }
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function handleStorageEvent(event: StorageEvent): void {
  if (
    event.key !== null &&
    event.key !== THREAD_CHARACTER_OVERRIDES_STORAGE_KEY &&
    !event.key.startsWith(THREAD_CHARACTER_OVERRIDE_KEY_PREFIX)
  ) {
    return;
  }
  cachedSnapshot = readThreadCharacterOverrides();
  notifyListeners();
}

function ensureStorageListener(): void {
  if (storageListenerAttached || typeof window === "undefined") return;
  window.addEventListener("storage", handleStorageEvent);
  storageListenerAttached = true;
}

function teardownStorageListenerIfUnused(): void {
  if (!storageListenerAttached || listeners.size > 0 || typeof window === "undefined") return;
  window.removeEventListener("storage", handleStorageEvent);
  storageListenerAttached = false;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  ensureStorageListener();
  return () => {
    listeners.delete(listener);
    teardownStorageListenerIfUnused();
  };
}

function getThreadCharacterOverridesSnapshot(): ThreadCharacterOverridesMap {
  return (cachedSnapshot ??= readThreadCharacterOverrides());
}

export function useThreadCharacterOverrides(): ThreadCharacterOverridesMap {
  return useSyncExternalStore(
    subscribe,
    getThreadCharacterOverridesSnapshot,
    () => EMPTY_OVERRIDES,
  );
}

/**
 * Strictly single-key atomic write so concurrent tabs never collide and failed writes
 * (e.g. QuotaExceededError) never evict or corrupt any other thread's saved avatar.
 */
export function setThreadCharacterOverride(
  threadKey: string,
  override: CharacterVisualOverride,
): { ok: true } | { ok: false } {
  const normalizedKey = threadKey.trim();
  if (!normalizedKey) return { ok: false };

  const sanitized = sanitizeOverrideEntry({
    ...override,
    updatedAt: new Date().toISOString(),
  });
  if (!sanitized) {
    return clearThreadCharacterOverride(normalizedKey);
  }

  if (typeof window !== "undefined" && window.localStorage) {
    try {
      window.localStorage.setItem(perThreadStorageKey(normalizedKey), JSON.stringify(sanitized));
    } catch {
      return { ok: false };
    }
    cachedSnapshot = readThreadCharacterOverrides();
  } else {
    cachedSnapshot = { ...getThreadCharacterOverridesSnapshot(), [normalizedKey]: sanitized };
  }
  notifyListeners();
  return { ok: true };
}

export function clearThreadCharacterOverride(threadKey: string): { ok: true } | { ok: false } {
  const normalizedKey = threadKey.trim();
  if (!normalizedKey) return { ok: false };
  if (typeof window !== "undefined" && window.localStorage) {
    const key = perThreadStorageKey(normalizedKey);
    const legacyEntries = readLegacyBlobOverrides(window.localStorage);
    if (Object.hasOwn(legacyEntries, normalizedKey)) {
      // Never rewrite the shared legacy blob (which would race across tabs). Write a per-thread
      // tombstone, or atomically remove the legacy key only when this is its sole remaining entry.
      try {
        window.localStorage.setItem(key, TOMBSTONE_JSON);
      } catch {
        if (Object.keys(legacyEntries).length === 1) {
          try {
            window.localStorage.removeItem(THREAD_CHARACTER_OVERRIDES_STORAGE_KEY);
            window.localStorage.removeItem(key);
          } catch {
            return { ok: false };
          }
        } else {
          return { ok: false };
        }
      }
    } else {
      try {
        window.localStorage.removeItem(key);
      } catch {
        return { ok: false };
      }
    }
    cachedSnapshot = readThreadCharacterOverrides();
  } else {
    const current = getThreadCharacterOverridesSnapshot();
    if (!(normalizedKey in current)) return { ok: true };
    const next: Record<string, ThreadCharacterOverride> = { ...current };
    delete next[normalizedKey];
    cachedSnapshot = Object.keys(next).length > 0 ? next : EMPTY_OVERRIDES;
  }
  notifyListeners();
  return { ok: true };
}

export function resetThreadCharacterOverridesForTests(): void {
  cachedSnapshot = undefined;
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.removeItem(THREAD_CHARACTER_OVERRIDES_STORAGE_KEY);
      const keysToRemove: string[] = [];
      for (let i = 0; i < window.localStorage.length; i += 1) {
        const key = window.localStorage.key(i);
        if (key?.startsWith(THREAD_CHARACTER_OVERRIDE_KEY_PREFIX)) {
          keysToRemove.push(key);
        }
      }
      for (const key of keysToRemove) {
        window.localStorage.removeItem(key);
      }
    }
  } catch {
    // Ignore restricted test storage.
  }
  notifyListeners();
}

function loadHtmlImageFromFile(file: File): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(null);
    };
    img.src = objectUrl;
  });
}

/**
 * Validates, center-crops, and resizes a user-selected raster image into a compact
 * 128×128 WebP/PNG base64 data URL. Rejects SVG, non-images, and oversized files.
 */
export async function processCustomAvatarFile(file: File): Promise<CustomAvatarProcessResult> {
  const mime = file.type.trim().toLowerCase();
  if (mime === "image/svg+xml" || file.name.toLowerCase().endsWith(".svg")) {
    return { ok: false, code: "svg_not_allowed" };
  }
  if (!mime.startsWith("image/")) {
    return { ok: false, code: "unsupported_format" };
  }
  if (file.size <= 0 || file.size > MAX_UPLOAD_FILE_BYTES) {
    return { ok: false, code: "file_too_large" };
  }

  let sourceWidth = 0;
  let sourceHeight = 0;
  let drawSource: CanvasImageSource | null = null;
  let cleanupBitmap: (() => void) | null = null;

  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      sourceWidth = bitmap.width;
      sourceHeight = bitmap.height;
      drawSource = bitmap;
      cleanupBitmap = () => bitmap.close();
    } catch {
      const img = await loadHtmlImageFromFile(file);
      if (img) {
        sourceWidth = img.naturalWidth || img.width;
        sourceHeight = img.naturalHeight || img.height;
        drawSource = img;
      }
    }
  } else {
    const img = await loadHtmlImageFromFile(file);
    if (img) {
      sourceWidth = img.naturalWidth || img.width;
      sourceHeight = img.naturalHeight || img.height;
      drawSource = img;
    }
  }

  try {
    if (!drawSource || sourceWidth <= 0 || sourceHeight <= 0) {
      return { ok: false, code: "decode_failed" };
    }

    const canvas = document.createElement("canvas");
    canvas.width = AVATAR_CANVAS_SIZE;
    canvas.height = AVATAR_CANVAS_SIZE;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return { ok: false, code: "canvas_unavailable" };
    }

    const cropSide = Math.min(sourceWidth, sourceHeight);
    const sx = (sourceWidth - cropSide) / 2;
    const sy = (sourceHeight - cropSide) / 2;
    ctx.drawImage(
      drawSource,
      sx,
      sy,
      cropSide,
      cropSide,
      0,
      0,
      AVATAR_CANVAS_SIZE,
      AVATAR_CANVAS_SIZE,
    );

    const webp = canvas.toDataURL("image/webp", 0.84);
    if (isSafeCustomAvatarDataUrl(webp)) {
      return { ok: true, dataUrl: webp };
    }
    const png = canvas.toDataURL("image/png");
    if (isSafeCustomAvatarDataUrl(png)) {
      return { ok: true, dataUrl: png };
    }
    const jpeg = canvas.toDataURL("image/jpeg", 0.8);
    if (isSafeCustomAvatarDataUrl(jpeg)) {
      return { ok: true, dataUrl: jpeg };
    }
    return { ok: false, code: "processed_too_large" };
  } finally {
    cleanupBitmap?.();
  }
}
