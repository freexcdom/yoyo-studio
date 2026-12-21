export type PreviewPinStatus = "open" | "resolved";
export type PreviewPinFilter = "all" | PreviewPinStatus;

export interface PreviewPinViewport {
  readonly width: number;
  readonly height: number;
}

/** In-memory only: never serialized into localStorage to protect storage quota. */
export interface PreviewPinCrop {
  readonly file: File;
  readonly previewUrl: string;
  readonly width: number;
  readonly height: number;
  readonly capturedAt: string;
}

export interface PreviewPin {
  readonly id: string;
  readonly number: number;
  readonly xRatio: number;
  readonly yRatio: number;
  readonly pageUrl: string;
  readonly pageKey: string;
  readonly viewport: PreviewPinViewport;
  readonly comment: string;
  readonly status: PreviewPinStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly sentAt: string | null;
}

export interface CreatePreviewPinInput {
  readonly id?: string | undefined;
  readonly xRatio: number;
  readonly yRatio: number;
  readonly pageUrl: string;
  readonly viewport: PreviewPinViewport;
  readonly comment?: string | undefined;
  readonly nowIso?: string | undefined;
}

export interface PreviewPinCounts {
  readonly total: number;
  readonly open: number;
  readonly resolved: number;
}

export interface ThreadPreviewPinsBucket {
  readonly nextPinNumber: number;
  readonly pins: readonly PreviewPin[];
}

export interface PersistedPreviewPinsState {
  readonly version: 1;
  readonly byThreadKey: Readonly<Record<string, ThreadPreviewPinsBucket>>;
}

export const PREVIEW_PINS_STORAGE_KEY = "t3code:preview-pins:v1";
export const MAX_PERSISTED_PINS_PER_THREAD = 100;
export const MAX_PERSISTED_PIN_THREADS = 60;
export const MAX_PIN_COMMENT_LENGTH = 4_000;

export function clampPinRatio(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  const clamped = Math.max(0, Math.min(1, value));
  return Math.round(clamped * 10_000) / 10_000;
}

export function sanitizePreviewPinViewport(viewport: PreviewPinViewport): PreviewPinViewport {
  const width =
    Number.isFinite(viewport.width) && viewport.width >= 1 ? Math.round(viewport.width) : 1;
  const height =
    Number.isFinite(viewport.height) && viewport.height >= 1 ? Math.round(viewport.height) : 1;
  return { width, height };
}

export function sanitizePinComment(comment: string | undefined): string {
  if (typeof comment !== "string") return "";
  return comment.length > MAX_PIN_COMMENT_LENGTH
    ? comment.slice(0, MAX_PIN_COMMENT_LENGTH)
    : comment;
}

/**
 * Canonicalizes a preview page URL so trivial differences (trailing slashes, parameter ordering,
 * plain anchor hashes) stay grouped while distinct paths, query values, and SPA `#/` routes stay
 * isolated.
 */
export function normalizePreviewPinPageKey(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return "";
  try {
    const parsed = new URL(trimmed);
    const origin = parsed.origin === "null" ? `${parsed.protocol}//${parsed.host}` : parsed.origin;
    const rawPath = parsed.pathname || "/";
    const pathname = rawPath.length > 1 ? rawPath.replace(/\/+$/u, "") || "/" : "/";
    const sortedParams = [...parsed.searchParams.entries()].sort(
      ([leftKey, leftVal], [rightKey, rightVal]) =>
        leftKey === rightKey ? leftVal.localeCompare(rightVal) : leftKey.localeCompare(rightKey),
    );
    const search =
      sortedParams.length > 0
        ? `?${sortedParams.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`
        : "";
    // Preserve SPA hash-router paths (e.g. `#/settings`), ignore document anchor jumps (`#top`).
    const hash = parsed.hash.startsWith("#/") ? parsed.hash.replace(/\/+$/u, "") : "";
    return `${origin}${pathname}${search}${hash}`;
  } catch {
    return trimmed.replace(/\/+$/u, "");
  }
}

export function previewPinMatchesPage(
  pin: PreviewPin,
  pageUrl: string | null | undefined,
): boolean {
  if (!pageUrl || pageUrl.trim().length === 0) return true;
  const targetKey = normalizePreviewPinPageKey(pageUrl);
  if (targetKey.length === 0) return true;
  return pin.pageKey === targetKey;
}

export function filterPreviewPins(
  pins: readonly PreviewPin[],
  options: {
    readonly pageUrl?: string | null | undefined;
    readonly filter?: PreviewPinFilter | undefined;
  } = {},
): readonly PreviewPin[] {
  const filter = options.filter ?? "all";
  const pageKey =
    options.pageUrl && options.pageUrl.trim().length > 0
      ? normalizePreviewPinPageKey(options.pageUrl)
      : null;

  return pins.filter((pin) => {
    if (pageKey !== null && pin.pageKey !== pageKey) return false;
    if (filter !== "all" && pin.status !== filter) return false;
    return true;
  });
}

export function countPreviewPins(
  pins: readonly PreviewPin[],
  pageUrl?: string | null | undefined,
): PreviewPinCounts {
  const matching =
    pageUrl && pageUrl.trim().length > 0 ? filterPreviewPins(pins, { pageUrl }) : pins;
  let open = 0;
  let resolved = 0;
  for (const pin of matching) {
    if (pin.status === "open") open += 1;
    else resolved += 1;
  }
  return {
    total: open + resolved,
    open,
    resolved,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePersistedPin(raw: unknown): PreviewPin | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.id !== "string" || raw.id.trim().length === 0) return null;
  if (typeof raw.number !== "number" || !Number.isInteger(raw.number) || raw.number < 1) {
    return null;
  }
  if (typeof raw.xRatio !== "number" || typeof raw.yRatio !== "number") return null;
  if (typeof raw.pageUrl !== "string") return null;
  if (!isPlainRecord(raw.viewport)) return null;
  if (typeof raw.viewport.width !== "number" || typeof raw.viewport.height !== "number") {
    return null;
  }
  const status = raw.status === "resolved" ? "resolved" : raw.status === "open" ? "open" : null;
  if (status === null) return null;
  if (typeof raw.createdAt !== "string" || typeof raw.updatedAt !== "string") return null;

  const pageUrl = raw.pageUrl.trim();
  const pageKey =
    typeof raw.pageKey === "string" && raw.pageKey.trim().length > 0
      ? raw.pageKey.trim()
      : normalizePreviewPinPageKey(pageUrl);

  return {
    id: raw.id,
    number: raw.number,
    xRatio: clampPinRatio(raw.xRatio),
    yRatio: clampPinRatio(raw.yRatio),
    pageUrl,
    pageKey,
    viewport: sanitizePreviewPinViewport({
      width: raw.viewport.width,
      height: raw.viewport.height,
    }),
    comment: sanitizePinComment(typeof raw.comment === "string" ? raw.comment : ""),
    status,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    sentAt: typeof raw.sentAt === "string" ? raw.sentAt : null,
  };
}

export function sanitizePersistedPreviewPinsState(
  byThreadKey: Readonly<Record<string, ThreadPreviewPinsBucket>>,
): PersistedPreviewPinsState {
  const entries = Object.entries(byThreadKey)
    .map(([threadKey, bucket]) => {
      const trimmedPins = bucket.pins.slice(-MAX_PERSISTED_PINS_PER_THREAD);
      const maxNumber = trimmedPins.reduce((acc, pin) => Math.max(acc, pin.number), 0);
      const nextPinNumber = Math.max(bucket.nextPinNumber, maxNumber + 1, 1);
      const latestUpdatedAt = trimmedPins.reduce(
        (acc, pin) => (pin.updatedAt > acc ? pin.updatedAt : acc),
        "",
      );
      return {
        threadKey,
        latestUpdatedAt,
        bucket: {
          nextPinNumber,
          pins: trimmedPins,
        } satisfies ThreadPreviewPinsBucket,
      };
    })
    .filter((entry) => entry.bucket.pins.length > 0)
    .sort((left, right) => right.latestUpdatedAt.localeCompare(left.latestUpdatedAt))
    .slice(0, MAX_PERSISTED_PIN_THREADS);

  const nextByThreadKey: Record<string, ThreadPreviewPinsBucket> = {};
  for (const entry of entries) {
    nextByThreadKey[entry.threadKey] = entry.bucket;
  }
  return {
    version: 1,
    byThreadKey: nextByThreadKey,
  };
}

export function decodePersistedPreviewPinsState(rawJson: string | null): PersistedPreviewPinsState {
  if (!rawJson) return { version: 1, byThreadKey: {} };
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!isPlainRecord(parsed) || parsed.version !== 1 || !isPlainRecord(parsed.byThreadKey)) {
      return { version: 1, byThreadKey: {} };
    }
    const decoded: Record<string, ThreadPreviewPinsBucket> = {};
    for (const [threadKey, rawBucket] of Object.entries(parsed.byThreadKey)) {
      if (!isPlainRecord(rawBucket) || !Array.isArray(rawBucket.pins)) continue;
      const seenIds = new Set<string>();
      const pins: PreviewPin[] = [];
      for (const item of rawBucket.pins) {
        const pin = parsePersistedPin(item);
        if (!pin || seenIds.has(pin.id)) continue;
        seenIds.add(pin.id);
        pins.push(pin);
      }
      if (pins.length === 0) continue;
      const maxNumber = pins.reduce((acc, pin) => Math.max(acc, pin.number), 0);
      const rawNext =
        typeof rawBucket.nextPinNumber === "number" && Number.isInteger(rawBucket.nextPinNumber)
          ? rawBucket.nextPinNumber
          : maxNumber + 1;
      decoded[threadKey] = {
        nextPinNumber: Math.max(rawNext, maxNumber + 1, 1),
        pins,
      };
    }
    return sanitizePersistedPreviewPinsState(decoded);
  } catch {
    return { version: 1, byThreadKey: {} };
  }
}

export function revokePreviewPinCropUrl(crop: PreviewPinCrop | null | undefined): void {
  if (!crop || !crop.previewUrl.startsWith("blob:")) return;
  if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    try {
      URL.revokeObjectURL(crop.previewUrl);
    } catch {}
  }
}
