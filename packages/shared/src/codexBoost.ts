import {
  DEFAULT_CODEX_BOOST_TIER,
  type CodexBoostTier,
  type ModelCapabilities,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export const CODEX_BOOST_TIER_PRIORITY = ["ultrafast", "priority", "fast"] as const;
export const CODEX_BOOST_FAST_TIER_PRIORITY = ["priority", "fast"] as const;
export type CodexBoostTargetTier = (typeof CODEX_BOOST_TIER_PRIORITY)[number];

export interface CodexBoostModeLike {
  readonly enabled: boolean;
  readonly tier?: CodexBoostTier | undefined;
  readonly autoDisableAt?: string | null | undefined;
}

export function resolveCodexBoostModeTier(
  boost: Pick<CodexBoostModeLike, "tier"> | null | undefined,
): CodexBoostTier {
  return boost?.tier === "fast" ? "fast" : DEFAULT_CODEX_BOOST_TIER;
}

export interface CodexBoostProviderLike {
  readonly driver: string;
  readonly enabled?: boolean;
  readonly usageLimits?: {
    readonly windows?: ReadonlyArray<{
      readonly resetsAt?: string | null | undefined;
    }> | null;
  } | null;
}

function parseAutoDisableDeadline(
  autoDisableAt: string | null | undefined,
): { readonly hasDeadline: false } | { readonly hasDeadline: true; readonly ms: number } {
  if (autoDisableAt === null || autoDisableAt === undefined) {
    return { hasDeadline: false };
  }
  const trimmed = autoDisableAt.trim();
  if (trimmed.length === 0) {
    // Explicit blank string is malformed input — fail closed instead of enabling indefinitely.
    return { hasDeadline: true, ms: Number.NaN };
  }
  return { hasDeadline: true, ms: Date.parse(trimmed) };
}

export function isCodexBoostActive(
  boost: CodexBoostModeLike | null | undefined,
  nowMs = DateTime.toEpochMillis(DateTime.nowUnsafe()),
): boolean {
  if (!boost || boost.enabled !== true) {
    return false;
  }
  const deadline = parseAutoDisableDeadline(boost.autoDisableAt);
  if (!deadline.hasDeadline) {
    return true;
  }
  if (!Number.isFinite(nowMs) || !Number.isFinite(deadline.ms)) {
    return false;
  }
  return nowMs < deadline.ms;
}

export function isCodexBoostExpired(
  boost: CodexBoostModeLike | null | undefined,
  nowMs = DateTime.toEpochMillis(DateTime.nowUnsafe()),
): boolean {
  if (!boost || boost.enabled !== true) {
    return false;
  }
  const deadline = parseAutoDisableDeadline(boost.autoDisableAt);
  if (!deadline.hasDeadline) {
    return false;
  }
  if (!Number.isFinite(nowMs) || !Number.isFinite(deadline.ms)) {
    return true;
  }
  return nowMs >= deadline.ms;
}

export function resolveCodexBoostTargetTier(
  capabilities: ModelCapabilities | null | undefined,
  requestedTier: CodexBoostTier = DEFAULT_CODEX_BOOST_TIER,
): CodexBoostTargetTier | null {
  const descriptor = capabilities?.optionDescriptors?.find(
    (candidate) => candidate.id === "serviceTier",
  );
  if (descriptor?.type !== "select") {
    return null;
  }
  const priorities =
    requestedTier === "fast" ? CODEX_BOOST_FAST_TIER_PRIORITY : CODEX_BOOST_TIER_PRIORITY;
  for (const tier of priorities) {
    if (descriptor.options.some((option) => option.id === tier)) {
      return tier;
    }
  }
  return null;
}

export function resolveEarliestCodexResetAt(
  providers: ReadonlyArray<CodexBoostProviderLike>,
  nowMs = DateTime.toEpochMillis(DateTime.nowUnsafe()),
): string | null {
  if (!Number.isFinite(nowMs)) {
    return null;
  }
  let earliestMs: number | null = null;
  for (const provider of providers) {
    if (provider.driver !== "codex" || provider.enabled === false) {
      continue;
    }
    const windows = provider.usageLimits?.windows;
    if (!windows) {
      continue;
    }
    for (const window of windows) {
      if (typeof window.resetsAt !== "string") {
        continue;
      }
      const trimmed = window.resetsAt.trim();
      if (trimmed.length === 0) {
        continue;
      }
      const parsedMs = Date.parse(trimmed);
      if (!Number.isFinite(parsedMs) || parsedMs <= nowMs) {
        continue;
      }
      if (earliestMs === null || parsedMs < earliestMs) {
        earliestMs = parsedMs;
      }
    }
  }
  return earliestMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(earliestMs));
}
