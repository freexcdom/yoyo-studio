import { LRUCache } from "../../../lib/lruCache";

const MAX_THOUGHT_TRANSLATION_CACHE_ENTRIES = 400;
const MAX_THOUGHT_TRANSLATION_CACHE_MEMORY_BYTES = 4 * 1024 * 1024;
const MAX_CLIENT_CONCURRENT_TRANSLATIONS = 3;

const thoughtTranslationCache = new LRUCache<string>(
  MAX_THOUGHT_TRANSLATION_CACHE_ENTRIES,
  MAX_THOUGHT_TRANSLATION_CACHE_MEMORY_BYTES,
);

const FENCED_CODE_BLOCK_RE =
  /(^|\n)[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]{0,3}\2[ \t]*(?=\n|$)|$)/g;
const INLINE_CODE_RE = /`[^`\n]+`/g;
const URL_RE = /\b(?:https?|file):\/\/[^\s<>)]+/gi;
const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/g;
const LATIN_CHAR_RE = /[A-Za-z]/g;

/**
 * Returns true when a reasoning segment is already predominantly Chinese or
 * contains no translatable prose (e.g. code/paths/URLs only).
 */
export function isPredominantlyChinese(text: string): boolean {
  const prose = text
    .replace(FENCED_CODE_BLOCK_RE, "\n")
    .replace(INLINE_CODE_RE, " ")
    .replace(URL_RE, " ")
    .trim();
  if (prose.length === 0) return true;

  const cjkCount = prose.match(CJK_CHAR_RE)?.length ?? 0;
  const latinCount = prose.match(LATIN_CHAR_RE)?.length ?? 0;
  const totalLetters = cjkCount + latinCount;
  if (totalLetters === 0) return true;
  if (cjkCount >= 4 && cjkCount / totalLetters >= 0.3) return true;
  if (latinCount < 8) return true;
  return false;
}

/**
 * Splits reasoning Markdown into paragraph segments on blank lines without
 * ever splitting inside fenced code blocks (``` or ~~~).
 */
export function splitReasoningSegments(text: string): ReadonlyArray<string> {
  const normalized = text.replace(/\r\n?/g, "\n");
  if (normalized.trim().length === 0) return [];

  const lines = normalized.split("\n");
  const segments: string[] = [];
  let buffer: string[] = [];
  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLength = 0;

  const flush = () => {
    const joined = buffer.join("\n").trim();
    if (joined.length > 0) {
      segments.push(joined);
    }
    buffer = [];
  };

  for (const line of lines) {
    const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const char = marker[0] as "`" | "~";
      const rest = fenceMatch[2] ?? "";
      if (activeFenceChar === null) {
        activeFenceChar = char;
        activeFenceLength = marker.length;
      } else if (
        char === activeFenceChar &&
        marker.length >= activeFenceLength &&
        rest.trim().length === 0
      ) {
        activeFenceChar = null;
        activeFenceLength = 0;
      }
      buffer.push(line);
      continue;
    }

    if (activeFenceChar === null && line.trim().length === 0) {
      flush();
      continue;
    }

    buffer.push(line);
  }

  flush();
  return segments;
}

/** Fast deterministic 64-bit FNV-1a pair hash for in-memory cache keys. */
export function hashThoughtSegment(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + index;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export function buildThoughtTranslationCacheKey(
  endpoint: string,
  model: string,
  segment: string,
): string {
  return `${endpoint.trim()}|${model.trim()}|${segment.length}:${hashThoughtSegment(segment)}`;
}

export function getCachedThoughtTranslation(cacheKey: string): string | null {
  return thoughtTranslationCache.get(cacheKey);
}

export function setCachedThoughtTranslation(cacheKey: string, translatedText: string): void {
  const bytes = (cacheKey.length + translatedText.length) * 2;
  thoughtTranslationCache.set(cacheKey, translatedText, bytes);
}

export function clearThoughtTranslationCache(): void {
  thoughtTranslationCache.clear();
}

let inFlightCount = 0;
const waiters: Array<() => void> = [];

export async function runWithThoughtTranslationSlot<T>(
  task: () => Promise<T>,
  maxConcurrent: number = MAX_CLIENT_CONCURRENT_TRANSLATIONS,
): Promise<T> {
  if (inFlightCount >= maxConcurrent) {
    await new Promise<void>((resolve) => {
      waiters.push(resolve);
    });
  }
  inFlightCount += 1;
  try {
    return await task();
  } finally {
    inFlightCount -= 1;
    const next = waiters.shift();
    if (next) next();
  }
}
