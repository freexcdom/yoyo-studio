import {
  isProviderAvailable,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type UsageLimitSourceAccount,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import { antigravityWindowLimitsModel, hubRoutes, instanceHubs } from "@t3tools/shared/usageLimits";

export type ModelQuotaTone = "healthy" | "warning" | "critical" | "exhausted";

export const MODEL_QUOTA_STALE_MS = 30 * 60_000;

export interface ModelQuotaWindowDetail {
  readonly id: string;
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly label: string;
  readonly remainingPercent: number;
  readonly usedPercent: number;
  readonly resetAt: string | null;
  readonly tone: ModelQuotaTone;
  readonly isStale: boolean;
  readonly windowDurationMins: number | null;
}

export interface ModelQuotaBadge {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ServerProvider["driver"];
  readonly modelSlug: string | null;
  readonly remainingPercent: number;
  readonly usedPercent: number;
  readonly windowId: string;
  readonly windowKind: ServerProviderUsageWindow["kind"];
  readonly windowLabel: string;
  readonly resetAt: string | null;
  readonly tone: ModelQuotaTone;
  readonly isStale: boolean;
  readonly isPooled: boolean;
  readonly pooledAccountCount: number;
  readonly checkedAt: string;
  readonly windows: readonly ModelQuotaWindowDetail[];
}

export interface ResolveModelQuotaBadgeInput {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly modelSlug: string;
  readonly providers: readonly ServerProvider[];
  readonly sources?: UsageLimitSourceSnapshots | undefined;
  readonly now?: number | undefined;
}

export interface ResolveProviderQuotaSummaryInput {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly providers: readonly ServerProvider[];
  readonly sources?: UsageLimitSourceSnapshots | undefined;
  readonly now?: number | undefined;
}

const WINDOW_KIND_PRIORITY: Readonly<Record<ServerProviderUsageWindow["kind"], number>> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

export function classifyModelQuotaTone(remaining: number): ModelQuotaTone {
  if (remaining <= 0) return "exhausted";
  if (remaining <= 15) return "critical";
  if (remaining <= 35) return "warning";
  return "healthy";
}

function normalizeModelForWindowMatch(modelSlug: string): {
  readonly full: string;
  readonly base: string;
  readonly subProvider: string | null;
} {
  const trimmed = modelSlug.trim();
  const withoutContext = trimmed.replace(/\[[^\]]+\]$/u, "");
  const withoutEffort = withoutContext.replace(/\([^)]*\)$/u, "");
  const slash = withoutEffort.indexOf("/");
  const subProvider = slash > 0 ? withoutEffort.slice(0, slash) : null;
  const bare = slash >= 0 ? withoutEffort.slice(slash + 1) : withoutEffort;
  return {
    full: trimmed,
    base: bare,
    subProvider,
  };
}

function claudeWindowAppliesToModel(windowId: string, modelBase: string): boolean {
  const id = windowId.toLowerCase();
  const base = modelBase.toLowerCase();
  const familyMatch = id.match(/(?:^|_)(opus|sonnet|haiku|fable)(?:$|_)/u);
  if (!familyMatch) return true;
  const family = familyMatch[1]!;
  return base.includes(family);
}

const CURSOR_AUTO_MODEL_PATTERN = /^(?:auto|default|grok|composer)/u;

function isCursorAutoModel(modelSlug: string | null): boolean {
  if (modelSlug === null) return false;
  return CURSOR_AUTO_MODEL_PATTERN.test(normalizeModelForWindowMatch(modelSlug).base.toLowerCase());
}

function isWindowResetPassed(resetAt: string | null | undefined, now: number): boolean {
  if (!resetAt) return false;
  const resetMs = Date.parse(resetAt);
  return Number.isFinite(resetMs) && resetMs <= now;
}

function computeWindowPercentState(rawUsedPercent: number): {
  readonly remainingPercent: number;
  readonly usedPercent: number;
  readonly tone: ModelQuotaTone;
} {
  const clampedUsed = Math.max(0, Math.min(100, rawUsedPercent));
  const isExhausted = clampedUsed >= 100;
  // Never round a strictly non-exhausted window (e.g. 99.6% used) down to 0% / exhausted.
  const rem = isExhausted ? 0 : Math.max(1, Math.round(100 - clampedUsed));
  const used = isExhausted ? 100 : Math.min(99, Math.round(clampedUsed));
  return {
    remainingPercent: rem,
    usedPercent: used,
    tone: classifyModelQuotaTone(rem),
  };
}

function filterWindowsForModel(
  driver: ServerProvider["driver"],
  windows: readonly ServerProviderUsageWindow[],
  modelSlug: string | null,
  now: number,
): readonly ServerProviderUsageWindow[] {
  if (windows.length === 0) return [];

  let candidates = windows;
  if (modelSlug !== null) {
    const normalized = normalizeModelForWindowMatch(modelSlug);
    candidates = candidates.filter((window) => {
      if (window.modelIds !== undefined) {
        const matchedModel =
          window.modelIds.includes(normalized.full) || window.modelIds.includes(normalized.base);
        if (!matchedModel) return false;
      }
      if (window.providerIds !== undefined) {
        const providerPrefix = normalized.subProvider ?? "";
        if (!window.providerIds.includes(providerPrefix)) return false;
      }
      return true;
    });
  }

  switch (driver) {
    case "cursor": {
      const hasAuto = candidates.some((window) => window.id === "autoPercentUsed");
      const hasApi = candidates.some((window) => window.id === "apiPercentUsed");
      const withoutRedundantTotal =
        hasAuto && hasApi
          ? candidates.filter((window) => window.id !== "totalPercentUsed")
          : candidates;
      if (modelSlug === null) return withoutRedundantTotal;
      if (isCursorAutoModel(modelSlug)) {
        // Cursor auto/default/grok/composer models can fall back across both auto and api pools,
        // so both pools must be present AND active (not already past resetsAt) to prove a floor
        // or exhaustion; otherwise treat quota as unknown, matching assessProviderQuota.
        const auto = withoutRedundantTotal.find((window) => window.id === "autoPercentUsed");
        const api = withoutRedundantTotal.find((window) => window.id === "apiPercentUsed");
        if (auto && api) {
          if (isWindowResetPassed(auto.resetsAt, now) || isWindowResetPassed(api.resetsAt, now)) {
            return [];
          }
          return [auto, api];
        }
        if (auto || api) return [];
        return withoutRedundantTotal;
      }
      const api = withoutRedundantTotal.find((window) => window.id === "apiPercentUsed");
      if (api) return [api];
      return withoutRedundantTotal.filter((window) => window.id !== "autoPercentUsed");
    }
    case "antigravity": {
      if (modelSlug === null) return candidates;
      return candidates.filter((window) =>
        antigravityWindowLimitsModel(window, modelSlug.trim().toLowerCase()),
      );
    }
    case "codex": {
      const hasPlanWindows = candidates.some(
        (window) => window.id === "primary" || window.id === "secondary",
      );
      return hasPlanWindows
        ? candidates.filter((window) => window.id !== "individual")
        : candidates;
    }
    case "claudeAgent": {
      if (modelSlug === null) return candidates;
      const base = normalizeModelForWindowMatch(modelSlug).base;
      return candidates.filter((window) => claudeWindowAppliesToModel(window.id, base));
    }
    case "opencode": {
      if (modelSlug === null) return candidates;
      return candidates.filter(
        (window) => !window.id.startsWith("go_") || modelSlug.startsWith("opencode-go/"),
      );
    }
    default:
      return candidates;
  }
}

function isLimitsUsable(
  limits: ServerProviderUsageLimits | undefined,
): limits is ServerProviderUsageLimits {
  return limits !== undefined && limits.unavailable === undefined && limits.windows.length > 0;
}

function isSnapshotStale(checkedAt: string, resetAt: string | null, now: number): boolean {
  const checkedMs = Date.parse(checkedAt);
  if (Number.isFinite(checkedMs) && now - checkedMs > MODEL_QUOTA_STALE_MS) {
    return true;
  }
  if (resetAt !== null) {
    const resetMs = Date.parse(resetAt);
    if (Number.isFinite(resetMs) && resetMs <= now) {
      return true;
    }
  }
  return false;
}

function sortWindowDetailsByCriticality(
  details: readonly ModelQuotaWindowDetail[],
  now: number,
): readonly ModelQuotaWindowDetail[] {
  const isResetPassed = (detail: ModelQuotaWindowDetail): boolean => {
    if (detail.resetAt === null) return false;
    const ms = Date.parse(detail.resetAt);
    return Number.isFinite(ms) && ms <= now;
  };
  return [...details].sort((left, right) => {
    // Prefer windows whose reset has not already passed over stale already-reset windows.
    const leftExpired = isResetPassed(left) ? 1 : 0;
    const rightExpired = isResetPassed(right) ? 1 : 0;
    if (leftExpired !== rightExpired) return leftExpired - rightExpired;
    if (left.remainingPercent !== right.remainingPercent) {
      return left.remainingPercent - right.remainingPercent;
    }
    const leftDuration = left.windowDurationMins ?? Number.POSITIVE_INFINITY;
    const rightDuration = right.windowDurationMins ?? Number.POSITIVE_INFINITY;
    if (leftDuration !== rightDuration) {
      return leftDuration - rightDuration;
    }
    return WINDOW_KIND_PRIORITY[left.kind] - WINDOW_KIND_PRIORITY[right.kind];
  });
}

function toWindowDetail(
  window: ServerProviderUsageWindow,
  checkedAt: string,
  now: number,
): ModelQuotaWindowDetail {
  const percent = computeWindowPercentState(window.usedPercent);
  const resetAt = window.resetsAt ?? null;
  return {
    id: window.id,
    kind: window.kind,
    label: window.label,
    remainingPercent: percent.remainingPercent,
    usedPercent: percent.usedPercent,
    resetAt,
    tone: percent.tone,
    isStale: isSnapshotStale(checkedAt, resetAt, now),
    windowDurationMins: window.windowDurationMins ?? null,
  };
}

function aggregatePooledWindows(
  driver: ServerProvider["driver"],
  accounts: readonly UsageLimitSourceAccount[],
  modelSlug: string | null,
  now: number,
): {
  readonly details: readonly ModelQuotaWindowDetail[];
  readonly checkedAt: string;
  readonly accountCount: number;
} | null {
  const usableAccounts = accounts.filter((account) => isLimitsUsable(account.usageLimits));
  if (usableAccounts.length === 0) return null;

  const grouped = new Map<
    string,
    {
      readonly id: string;
      readonly kind: ServerProviderUsageWindow["kind"];
      readonly label: string;
      readonly entries: Array<{
        readonly window: ServerProviderUsageWindow;
        readonly checkedAt: string;
      }>;
    }
  >();

  let latestCheckedAt = usableAccounts[0]!.usageLimits.checkedAt;
  for (const account of usableAccounts) {
    if (Date.parse(account.usageLimits.checkedAt) > Date.parse(latestCheckedAt)) {
      latestCheckedAt = account.usageLimits.checkedAt;
    }
    const weeklyBlocked = account.usageLimits.windows.some(
      (window) =>
        window.usedPercent >= 100 &&
        (window.resetsAt === undefined ||
          !Number.isFinite(Date.parse(window.resetsAt)) ||
          Date.parse(window.resetsAt) > now) &&
        (account.driver === "claudeAgent"
          ? window.id === "seven_day"
          : account.driver === "codex" && window.kind === "weekly"),
    );
    const filtered = filterWindowsForModel(
      account.driver,
      account.usageLimits.windows,
      modelSlug,
      now,
    );
    for (const reported of filtered) {
      const window =
        weeklyBlocked && reported.kind === "session" ? { ...reported, usedPercent: 100 } : reported;
      const key = driver === "codex" ? window.kind : `${window.kind}:${window.id}`;
      const existing = grouped.get(key);
      if (existing) {
        existing.entries.push({ window, checkedAt: account.usageLimits.checkedAt });
      } else {
        grouped.set(key, {
          id: driver === "codex" ? window.kind : window.id,
          kind: window.kind,
          label: window.label,
          entries: [{ window, checkedAt: account.usageLimits.checkedAt }],
        });
      }
    }
  }

  if (grouped.size === 0) return null;

  const details: ModelQuotaWindowDetail[] = [];
  for (const group of grouped.values()) {
    const avgUsed =
      group.entries.reduce(
        (sum, entry) => sum + Math.max(0, Math.min(100, entry.window.usedPercent)),
        0,
      ) / group.entries.length;
    const percent = computeWindowPercentState(avgUsed);
    const earliestReset =
      group.entries
        .map((entry) => entry.window.resetsAt)
        .filter(
          (value): value is string => value !== undefined && Number.isFinite(Date.parse(value)),
        )
        .sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;
    const minDuration =
      group.entries
        .map((entry) => entry.window.windowDurationMins)
        .filter((value): value is number => value !== undefined)
        .sort((a, b) => a - b)[0] ?? null;
    const stale = group.entries.every((entry) =>
      isSnapshotStale(entry.checkedAt, entry.window.resetsAt ?? null, now),
    );
    details.push({
      id: group.id,
      kind: group.kind,
      label: group.label,
      remainingPercent: percent.remainingPercent,
      usedPercent: percent.usedPercent,
      resetAt: earliestReset,
      tone: percent.tone,
      isStale: stale,
      windowDurationMins: minDuration,
    });
  }

  return {
    details: sortWindowDetailsByCriticality(details, now),
    checkedAt: latestCheckedAt,
    accountCount: usableAccounts.length,
  };
}

function selectPrimaryWindowDetail(input: {
  readonly driver: ServerProvider["driver"];
  readonly modelSlug: string | null;
  readonly details: readonly ModelQuotaWindowDetail[];
  readonly now: number;
}): {
  readonly primary: ModelQuotaWindowDetail;
  readonly ordered: readonly ModelQuotaWindowDetail[];
} | null {
  if (input.details.length === 0) return null;

  if (input.driver === "cursor" && isCursorAutoModel(input.modelSlug)) {
    const auto = input.details.find((detail) => detail.id === "autoPercentUsed");
    const api = input.details.find((detail) => detail.id === "apiPercentUsed");
    if (auto && api) {
      if (
        isWindowResetPassed(auto.resetAt, input.now) ||
        isWindowResetPassed(api.resetAt, input.now)
      ) {
        return null;
      }
      // Cursor Auto is only exhausted when BOTH active pools are exhausted; pick the higher
      // remaining pool as primary (or earlier future reset when both are at 0%).
      const ordered = [...input.details].sort((left, right) => {
        if (left.remainingPercent !== right.remainingPercent) {
          return right.remainingPercent - left.remainingPercent;
        }
        const leftReset = left.resetAt ? Date.parse(left.resetAt) : Number.POSITIVE_INFINITY;
        const rightReset = right.resetAt ? Date.parse(right.resetAt) : Number.POSITIVE_INFINITY;
        return leftReset - rightReset;
      });
      return { primary: ordered[0]!, ordered };
    }
  }

  return { primary: input.details[0]!, ordered: input.details };
}

function buildBadgeFromDetails(input: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ServerProvider["driver"];
  readonly modelSlug: string | null;
  readonly details: readonly ModelQuotaWindowDetail[];
  readonly checkedAt: string;
  readonly isPooled: boolean;
  readonly pooledAccountCount: number;
  readonly now: number;
}): ModelQuotaBadge | null {
  const selection = selectPrimaryWindowDetail({
    driver: input.driver,
    modelSlug: input.modelSlug,
    details: input.details,
    now: input.now,
  });
  if (!selection) return null;
  const { primary, ordered } = selection;
  return {
    environmentId: input.environmentId,
    instanceId: input.instanceId,
    driver: input.driver,
    modelSlug: input.modelSlug,
    remainingPercent: primary.remainingPercent,
    usedPercent: primary.usedPercent,
    windowId: primary.id,
    windowKind: primary.kind,
    windowLabel: primary.label,
    resetAt: primary.resetAt,
    tone: primary.tone,
    isStale: primary.isStale,
    isPooled: input.isPooled,
    pooledAccountCount: input.pooledAccountCount,
    checkedAt: input.checkedAt,
    windows: ordered,
  };
}

function resolveQuotaInternal(input: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly modelSlug: string | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly now: number;
}): ModelQuotaBadge | null {
  const selected = input.providers.find((provider) => provider.instanceId === input.instanceId);
  if (
    !selected ||
    !selected.enabled ||
    !selected.installed ||
    !isProviderAvailable(selected) ||
    selected.auth.status === "unauthenticated"
  ) {
    return null;
  }

  // Pooled CLI-Proxy hub instances resolve strictly from the hubs this instance points to,
  // never mixing unrelated environments or other local provider instances.
  const hubs = instanceHubs(selected, input.sources);
  if (hubs.length > 0) {
    const matcher = hubRoutes(hubs, selected.driver, input.modelSlug);
    const routedAccounts = hubs.flatMap((source) => source.accounts.filter(matcher));
    const pooled = aggregatePooledWindows(
      selected.driver,
      routedAccounts,
      input.modelSlug,
      input.now,
    );
    if (!pooled) return null;
    return buildBadgeFromDetails({
      environmentId: input.environmentId,
      instanceId: selected.instanceId,
      driver: selected.driver,
      modelSlug: input.modelSlug,
      details: pooled.details,
      checkedAt: pooled.checkedAt,
      isPooled: pooled.accountCount > 1,
      pooledAccountCount: pooled.accountCount,
      now: input.now,
    });
  }

  // Native direct instance: read ONLY this exact provider instance's own usageLimits so two
  // accounts of the same driver (e.g. codex-work vs codex-personal) never bleed into each other.
  if (!isLimitsUsable(selected.usageLimits)) {
    return null;
  }

  const applicable = filterWindowsForModel(
    selected.driver,
    selected.usageLimits.windows,
    input.modelSlug,
    input.now,
  );
  if (applicable.length === 0) return null;

  const details = sortWindowDetailsByCriticality(
    applicable.map((window) => toWindowDetail(window, selected.usageLimits!.checkedAt, input.now)),
    input.now,
  );
  return buildBadgeFromDetails({
    environmentId: input.environmentId,
    instanceId: selected.instanceId,
    driver: selected.driver,
    modelSlug: input.modelSlug,
    details,
    checkedAt: selected.usageLimits.checkedAt,
    isPooled: false,
    pooledAccountCount: 1,
    now: input.now,
  });
}

export function resolveModelQuotaBadge(input: ResolveModelQuotaBadgeInput): ModelQuotaBadge | null {
  const slug = input.modelSlug.trim();
  if (slug.length === 0) return null;
  return resolveQuotaInternal({
    environmentId: input.environmentId,
    instanceId: input.instanceId,
    modelSlug: slug,
    providers: input.providers,
    sources: input.sources ?? [],
    now: input.now ?? Date.now(),
  });
}

export function resolveProviderQuotaSummary(
  input: ResolveProviderQuotaSummaryInput,
): ModelQuotaBadge | null {
  return resolveQuotaInternal({
    environmentId: input.environmentId,
    instanceId: input.instanceId,
    modelSlug: null,
    providers: input.providers,
    sources: input.sources ?? [],
    now: input.now ?? Date.now(),
  });
}
