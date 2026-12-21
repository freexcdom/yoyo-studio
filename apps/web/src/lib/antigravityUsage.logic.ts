import {
  ProviderDriverKind,
  type AntigravityLocalUsageThresholds,
  type AntigravityOfficialQuotaBucket,
  type AntigravityOfficialQuotaGroup,
  type AntigravityOfficialQuotaSnapshot,
  type AntigravityRateLimitCooldown,
  type AntigravityUsageStatus,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
  type UsageProviderKind,
} from "@t3tools/contracts";

import {
  classifyModelQuotaTone,
  MODEL_QUOTA_STALE_MS,
  type ModelQuotaBadge,
  type ModelQuotaWindowDetail,
} from "./modelQuotaBadge";

/** Matches backend fallback TTL when an upstream 429 error omits an explicit reset time. */
export const ANTIGRAVITY_FALLBACK_COOLDOWN_TTL_MS = 15 * 60 * 1000;

export const ANTIGRAVITY_THRESHOLD_PRESETS = [
  { label: "10M", tokens: 10_000_000 },
  { label: "50M", tokens: 50_000_000 },
  { label: "100M", tokens: 100_000_000 },
] as const;

export type LocalThresholdTone = "none" | "normal" | "warning" | "exceeded";

export interface LocalThresholdEvaluation {
  readonly configured: boolean;
  readonly thresholdTokens: number | null;
  readonly ratio: number | null;
  readonly fillPercent: number;
  readonly displayPercent: number | null;
  readonly tone: LocalThresholdTone;
}

export function resolveCooldownExpiresAtMs(cooldown: AntigravityRateLimitCooldown): number | null {
  if (cooldown.resetAt !== null) {
    const resetMs = Date.parse(cooldown.resetAt);
    if (Number.isFinite(resetMs)) {
      return resetMs;
    }
  }
  const observedMs = Date.parse(cooldown.observedAt);
  if (!Number.isFinite(observedMs)) {
    return null;
  }
  return observedMs + ANTIGRAVITY_FALLBACK_COOLDOWN_TTL_MS;
}

export function isAntigravityCooldownActive(
  cooldown: AntigravityRateLimitCooldown | null | undefined,
  nowMs: number,
): cooldown is AntigravityRateLimitCooldown {
  if (!cooldown) return false;
  const expiresAtMs = resolveCooldownExpiresAtMs(cooldown);
  return expiresAtMs !== null && expiresAtMs > nowMs;
}

export function formatCooldownRemainingParts(
  cooldown: AntigravityRateLimitCooldown | null | undefined,
  nowMs: number,
): { readonly hours: number; readonly minutes: number; readonly lessThanMinute: boolean } | null {
  if (!isAntigravityCooldownActive(cooldown, nowMs)) return null;
  const expiresAtMs = resolveCooldownExpiresAtMs(cooldown);
  if (expiresAtMs === null) return null;
  const remainingMs = expiresAtMs - nowMs;
  if (remainingMs <= 0) return null;
  const totalMinutes = Math.ceil(remainingMs / 60_000);
  if (remainingMs < 60_000) {
    return { hours: 0, minutes: 0, lessThanMinute: true };
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return { hours, minutes, lessThanMinute: false };
}

export function evaluateLocalThreshold(
  usedTokens: number,
  thresholdTokens: number | null | undefined,
): LocalThresholdEvaluation {
  if (thresholdTokens === null || thresholdTokens === undefined || thresholdTokens <= 0) {
    return {
      configured: false,
      thresholdTokens: null,
      ratio: null,
      fillPercent: 0,
      displayPercent: null,
      tone: "none",
    };
  }
  const safeUsed = Math.max(0, usedTokens);
  const ratio = safeUsed / thresholdTokens;
  const displayPercent = Math.round(ratio * 100);
  const fillPercent = Math.min(100, Math.max(0, displayPercent));
  const tone: LocalThresholdTone = ratio >= 1 ? "exceeded" : ratio >= 0.8 ? "warning" : "normal";
  return {
    configured: true,
    thresholdTokens,
    ratio,
    fillPercent,
    displayPercent,
    tone,
  };
}

export function parseTokenThresholdInput(
  raw: string,
): { readonly ok: true; readonly value: number | null } | { readonly ok: false } {
  const cleaned = raw.trim().replaceAll(",", "").replaceAll("_", "").replaceAll(" ", "");
  if (cleaned === "") {
    return { ok: true, value: null };
  }
  const match = /^(\d+(?:\.\d+)?)([kmb])?$/i.exec(cleaned);
  if (!match) {
    return { ok: false };
  }
  const base = Number(match[1]);
  if (!Number.isFinite(base) || base <= 0) {
    return { ok: false };
  }
  const unit = match[2]?.toLowerCase();
  const multiplier =
    unit === "b" ? 1_000_000_000 : unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1;
  const tokens = Math.round(base * multiplier);
  if (!Number.isSafeInteger(tokens) || tokens <= 0) {
    return { ok: false };
  }
  return { ok: true, value: tokens };
}

export function formatTokenThresholdInput(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || tokens <= 0) {
    return "";
  }
  if (tokens >= 1_000_000_000 && tokens % 100_000_000 === 0) {
    return `${tokens / 1_000_000_000}B`;
  }
  if (tokens >= 1_000_000 && tokens % 100_000 === 0) {
    return `${tokens / 1_000_000}M`;
  }
  if (tokens >= 1_000 && tokens % 100 === 0) {
    return `${tokens / 1_000}K`;
  }
  return String(tokens);
}

export function hasLocalAntigravityData(
  status: AntigravityUsageStatus | null | undefined,
  nowMs: number,
): boolean {
  if (!status) return false;
  return (
    status.rolling5h.totalTokens > 0 ||
    status.rolling7d.totalTokens > 0 ||
    status.lastManualQuota !== null ||
    isAntigravityCooldownActive(status.cooldown, nowMs)
  );
}

export function shouldShowAntigravityLimitsCard(input: {
  readonly providers: readonly ServerProvider[];
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly status?: AntigravityUsageStatus | null | undefined;
  readonly nowMs: number;
}): boolean {
  if (input.hiddenProviders.has("antigravity")) {
    return false;
  }
  const hasConfiguredProvider = input.providers.some(
    (provider) => provider.driver === "antigravity" && (provider.enabled || provider.installed),
  );
  if (hasConfiguredProvider) {
    return true;
  }
  return hasLocalAntigravityData(input.status, input.nowMs);
}

function isOfficialQuotaSnapshotStale(
  checkedAt: string,
  resetTime: string | null,
  nowMs: number,
): boolean {
  const checkedMs = Date.parse(checkedAt);
  if (Number.isFinite(checkedMs) && nowMs - checkedMs > MODEL_QUOTA_STALE_MS) {
    return true;
  }
  if (resetTime !== null) {
    const resetMs = Date.parse(resetTime);
    if (Number.isFinite(resetMs) && resetMs <= nowMs) {
      return true;
    }
  }
  return false;
}

function modelFamilyOf(modelSlug: string): "gemini" | "claude" | "gpt" | null {
  const normalized = modelSlug.trim().toLowerCase();
  const bare = normalized.includes("/")
    ? normalized.slice(normalized.indexOf("/") + 1)
    : normalized;
  if (bare.startsWith("gemini") || normalized.includes("gemini")) return "gemini";
  if (bare.startsWith("claude") || normalized.includes("claude")) return "claude";
  if (
    bare.startsWith("gpt") ||
    bare.startsWith("o1") ||
    bare.startsWith("o3") ||
    bare.startsWith("o4")
  ) {
    return "gpt";
  }
  return null;
}

function officialBucketMatchesModel(
  group: AntigravityOfficialQuotaGroup,
  bucket: AntigravityOfficialQuotaBucket,
  modelSlug: string,
): boolean {
  const family = modelFamilyOf(modelSlug);
  if (family === null) return true;
  const normalizedId = bucket.id.trim().toLowerCase();
  if (normalizedId.startsWith("3p-")) {
    return family !== "gemini";
  }
  if (normalizedId.startsWith("gemini-")) {
    return family === "gemini";
  }
  if (normalizedId.startsWith("all-")) {
    return true;
  }
  const fallbackText = `${group.name} ${bucket.id} ${bucket.name}`.toLowerCase();
  const hasShared = /(?:^|[^a-z0-9])(?:all\s+models|shared|global)(?:$|[^a-z0-9])/.test(
    fallbackText,
  );
  const isGeminiPool = /(?:^|[^a-z0-9])gemini(?:$|[^a-z0-9])/.test(fallbackText);
  const isThirdPartyPool =
    /(?:^|[^a-z0-9])(?:3p|third[- ]?party|claude|gpt|openai|anthropic)(?:$|[^a-z0-9])/.test(
      fallbackText,
    );
  if (hasShared || (!isGeminiPool && !isThirdPartyPool) || (isGeminiPool && isThirdPartyPool)) {
    return true;
  }
  if (family === "gemini") {
    return isGeminiPool;
  }
  return isThirdPartyPool;
}

function bucketToWindowKind(windowLabel: string): ModelQuotaWindowDetail["kind"] {
  const lower = windowLabel.toLowerCase();
  if (lower.includes("5h") || lower.includes("5-hour") || lower.includes("session")) {
    return "session";
  }
  if (lower.includes("week") || lower.includes("7d")) {
    return "weekly";
  }
  if (lower.includes("month") || lower.includes("30d")) {
    return "monthly";
  }
  return "other";
}

function officialBucketsForModel(
  snapshot: AntigravityOfficialQuotaSnapshot,
  modelSlug: string | null,
): Array<{
  readonly group: AntigravityOfficialQuotaGroup;
  readonly bucket: AntigravityOfficialQuotaBucket;
}> {
  if (snapshot.status !== "ok") return [];
  const all = snapshot.groups.flatMap((group) =>
    group.buckets.map((bucket) => ({ group, bucket })),
  );
  if (modelSlug === null) return all;
  const matched = all.filter(({ group, bucket }) =>
    officialBucketMatchesModel(group, bucket, modelSlug),
  );
  return matched;
}

function cooldownAppliesToModel(
  cooldown: AntigravityRateLimitCooldown,
  instanceId: ProviderInstanceId,
  modelSlug: string | null,
): boolean {
  if (cooldown.instanceId !== null && cooldown.instanceId !== instanceId) {
    return false;
  }
  if (modelSlug === null || cooldown.model === null) {
    return true;
  }
  const cooldownModel = cooldown.model.trim().toLowerCase();
  const targetModel = modelSlug.trim().toLowerCase();
  if (cooldownModel === targetModel) return true;
  const cooldownFamily = modelFamilyOf(cooldownModel);
  const targetFamily = modelFamilyOf(targetModel);
  return cooldownFamily !== null && targetFamily !== null && cooldownFamily === targetFamily;
}

/**
 * Builds a ModelQuotaBadge for Antigravity ONLY from real passive 429 cooldowns or a
 * user-initiated official `agy /usage` snapshot — never fabricates official percentages
 * from local token estimates.
 */
export function resolveAntigravityModelQuotaBadge(input: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly modelSlug: string | null;
  readonly status: AntigravityUsageStatus | null | undefined;
  readonly now: number;
}): ModelQuotaBadge | null {
  const { environmentId, instanceId, modelSlug, status, now } = input;
  if (!status) return null;

  const driver = ProviderDriverKind.make("antigravity");

  if (
    isAntigravityCooldownActive(status.cooldown, now) &&
    cooldownAppliesToModel(status.cooldown, instanceId, modelSlug)
  ) {
    const windowDetail: ModelQuotaWindowDetail = {
      id: "antigravity-cooldown",
      kind: "session",
      label: status.cooldown.model ?? "Antigravity",
      remainingPercent: 0,
      usedPercent: 100,
      resetAt: status.cooldown.resetAt,
      tone: "exhausted",
      isStale: false,
      windowDurationMins: null,
    };
    return {
      environmentId,
      instanceId,
      driver,
      modelSlug,
      remainingPercent: 0,
      usedPercent: 100,
      windowId: windowDetail.id,
      windowKind: windowDetail.kind,
      windowLabel: windowDetail.label,
      resetAt: windowDetail.resetAt,
      tone: "exhausted",
      isStale: false,
      isPooled: false,
      pooledAccountCount: 1,
      checkedAt: status.cooldown.observedAt,
      windows: [windowDetail],
    };
  }

  const snapshot = status.lastManualQuota;
  if (!snapshot || snapshot.status !== "ok") return null;
  const entries = officialBucketsForModel(snapshot, modelSlug);
  if (entries.length === 0) return null;

  const details: ModelQuotaWindowDetail[] = entries.map(({ group, bucket }) => {
    const remaining = Math.min(100, Math.max(0, Math.round(bucket.remainingPercent)));
    return {
      id: `${group.name}:${bucket.id}`,
      kind: bucketToWindowKind(bucket.window),
      label:
        snapshot.groups.length > 1 && !bucket.name.toLowerCase().includes(group.name.toLowerCase())
          ? `${group.name} · ${bucket.name}`
          : bucket.name,
      remainingPercent: remaining,
      usedPercent: 100 - remaining,
      resetAt: bucket.resetTime,
      tone: classifyModelQuotaTone(remaining),
      isStale: isOfficialQuotaSnapshotStale(snapshot.checkedAt, bucket.resetTime, now),
      windowDurationMins: null,
    };
  });

  const sorted = [...details].sort((left, right) => {
    const leftExpired =
      left.resetAt !== null &&
      Number.isFinite(Date.parse(left.resetAt)) &&
      Date.parse(left.resetAt) <= now
        ? 1
        : 0;
    const rightExpired =
      right.resetAt !== null &&
      Number.isFinite(Date.parse(right.resetAt)) &&
      Date.parse(right.resetAt) <= now
        ? 1
        : 0;
    if (leftExpired !== rightExpired) return leftExpired - rightExpired;
    return left.remainingPercent - right.remainingPercent;
  });
  const primary = sorted[0];
  if (!primary) return null;

  return {
    environmentId,
    instanceId,
    driver,
    modelSlug,
    remainingPercent: primary.remainingPercent,
    usedPercent: primary.usedPercent,
    windowId: primary.id,
    windowKind: primary.kind,
    windowLabel: primary.label,
    resetAt: primary.resetAt,
    tone: primary.tone,
    isStale: primary.isStale,
    isPooled: false,
    pooledAccountCount: 1,
    checkedAt: snapshot.checkedAt,
    windows: sorted,
  };
}

export function normalizeThresholdsForPatch(
  thresholds: AntigravityLocalUsageThresholds,
): AntigravityLocalUsageThresholds {
  return {
    rolling5hTokens: thresholds.rolling5hTokens ?? null,
    rolling7dTokens: thresholds.rolling7dTokens ?? null,
  };
}
