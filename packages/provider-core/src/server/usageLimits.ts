import type {
  ProviderUsageLimitsUpdate,
  ServerProviderCreditBalance,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

const WINDOW_KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

export function clampPercent(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
}

function sortWindows(
  windows: Iterable<ServerProviderUsageWindow>,
): ReadonlyArray<ServerProviderUsageWindow> {
  return [...windows].toSorted(
    (left, right) =>
      WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind] ||
      left.id.localeCompare(right.id),
  );
}

export function makeUsageLimits(input: {
  readonly checkedAt: string;
  readonly windows: Iterable<ServerProviderUsageWindow>;
  readonly credits?: ServerProviderCreditBalance | null | undefined;
}): ServerProviderUsageLimits {
  return {
    checkedAt: input.checkedAt,
    windows: sortWindows(input.windows),
    ...(input.credits
      ? {
          credits: input.credits.checkedAt
            ? input.credits
            : { ...input.credits, checkedAt: input.checkedAt },
        }
      : {}),
  };
}

export function makeUnavailableUsageLimits(input: {
  readonly checkedAt: string;
  readonly reason: "unsupported" | "probeFailed";
  readonly message?: string;
}): ServerProviderUsageLimits {
  return {
    checkedAt: input.checkedAt,
    windows: [],
    unavailable: {
      reason: input.reason,
      ...(input.message ? { message: input.message } : {}),
    },
  };
}

export function applyUsageLimitsUpdate(input: {
  readonly previous: ServerProviderUsageLimits | undefined;
  readonly update: ProviderUsageLimitsUpdate;
  readonly checkedAt: string;
}): ServerProviderUsageLimits | undefined {
  const { previous, update } = input;
  if (previous?.unavailable?.reason === "unsupported" || previous?.needsUsageAccess) {
    return withoutUsageCredits(previous);
  }
  if (previous === undefined && update.windows.length === 0) return undefined;
  const credits =
    previous && !previous.unavailable
      ? mergeCreditObservation(previous, update.credits, input.checkedAt)
      : undefined;
  const merged = new Map(previous?.windows.map((window) => [window.id, window] as const));
  // Codex repeats unchanged limits on token ticks; avoid allocating snapshots for no-ops.
  let changed = credits !== previous?.credits;
  for (const window of update.windows) {
    const existing = merged.get(window.id);
    const next: ServerProviderUsageWindow = {
      ...window,
      usedPercent: clampPercent(window.usedPercent),
      ...(window.resetsAt === undefined && existing?.resetsAt !== undefined
        ? { resetsAt: existing.resetsAt }
        : {}),
      ...(window.windowDurationMins === undefined && existing?.windowDurationMins !== undefined
        ? { windowDurationMins: existing.windowDurationMins }
        : {}),
    };
    if (existing === undefined || !usageWindowEquals(existing, next)) {
      merged.set(window.id, next);
      changed = true;
    }
  }
  if (!changed && previous !== undefined) {
    return previous;
  }
  const base = previous
    ? withoutUsageCredits(previous)
    : { unavailable: { reason: "probeFailed" as const } };
  const checkedAt =
    previous && Date.parse(previous.checkedAt) > Date.parse(input.checkedAt)
      ? previous.checkedAt
      : input.checkedAt;
  return clearCreditInvalidation({
    ...base,
    ...makeUsageLimits({
      checkedAt,
      windows: merged.values(),
      credits: previous && credits === previous.credits ? creditObservation(previous) : credits,
    }),
  });
}

export function mergeUsageCredits(
  previous: ServerProviderCreditBalance | undefined,
  update: ServerProviderCreditBalance | null | undefined,
): ServerProviderCreditBalance | undefined {
  if (update == null) return previous;
  const { hasCredits, unlimited } = update;
  if (!hasCredits && !unlimited) return { hasCredits, unlimited };
  const balance =
    update.balance?.trim() || (previous?.hasCredits ? previous.balance?.trim() : undefined);
  return { hasCredits, unlimited, ...(balance ? { balance } : {}) };
}

function creditObservation(
  limits: ServerProviderUsageLimits,
): ServerProviderCreditBalance | undefined {
  const credits = limits.credits;
  return credits && credits.checkedAt === undefined
    ? { ...credits, checkedAt: limits.checkedAt }
    : credits;
}

function isCreditClear(credits: ServerProviderCreditBalance): boolean {
  return !credits.hasCredits && !credits.unlimited;
}

function mergeCreditObservation(
  previous: ServerProviderUsageLimits,
  update: ProviderUsageLimitsUpdate["credits"],
  checkedAt: string,
): ServerProviderCreditBalance | undefined {
  const prior = previous.credits;
  if (update == null) return prior;
  const observedAt = update.checkedAt ?? checkedAt;
  const nextAt = Date.parse(observedAt);
  if (previous.creditsUnavailableAt && nextAt <= Date.parse(previous.creditsUnavailableAt)) {
    return prior;
  }
  const prevAt = prior ? Date.parse(prior.checkedAt ?? previous.checkedAt) : -Infinity;
  if (
    nextAt < prevAt ||
    (nextAt === prevAt && prior && isCreditClear(prior) && !isCreditClear(update))
  ) {
    return prior;
  }
  const merged = mergeUsageCredits(prior, update);
  if (
    usageCreditsEqual(prior, merged) &&
    (nextAt === prevAt || (!isCreditClear(update) && !update.unlimited && !update.balance?.trim()))
  ) {
    return prior;
  }
  if (
    previous.creditsUnavailableAt &&
    !isCreditClear(update) &&
    !update.unlimited &&
    !update.balance?.trim()
  ) {
    return prior;
  }
  return merged && { ...merged, checkedAt: observedAt };
}

function clearCreditInvalidation(limits: ServerProviderUsageLimits): ServerProviderUsageLimits {
  if (!limits.credits || !limits.creditsUnavailableAt) return limits;
  const { creditsUnavailableAt: _invalidated, ...rest } = limits;
  return rest;
}

export function usageCreditsEqual(
  left: ServerProviderCreditBalance | undefined,
  right: ServerProviderCreditBalance | undefined,
): boolean {
  return (
    left?.hasCredits === right?.hasCredits &&
    left?.unlimited === right?.unlimited &&
    left?.balance === right?.balance
  );
}

export function withoutUsageCredits(limits: ServerProviderUsageLimits): ServerProviderUsageLimits {
  if (limits.credits === undefined) return limits;
  const { credits: _credits, ...rest } = limits;
  return rest;
}

function usageWindowEquals(a: ServerProviderUsageWindow, b: ServerProviderUsageWindow): boolean {
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.label === b.label &&
    a.usedPercent === b.usedPercent &&
    (a.modelIds === b.modelIds ||
      (a.modelIds !== undefined &&
        b.modelIds !== undefined &&
        a.modelIds.length === b.modelIds.length &&
        a.modelIds.every((id, index) => id === b.modelIds?.[index]))) &&
    (a.providerIds === b.providerIds ||
      (a.providerIds !== undefined &&
        b.providerIds !== undefined &&
        a.providerIds.length === b.providerIds.length &&
        a.providerIds.every((id, index) => id === b.providerIds?.[index]))) &&
    a.resetsAt === b.resetsAt &&
    a.windowDurationMins === b.windowDurationMins
  );
}

export function resolveUsageLimitsAfterProbe(input: {
  readonly published: ServerProviderUsageLimits | undefined;
  readonly probed: ServerProviderUsageLimits | undefined;
}): ServerProviderUsageLimits | undefined {
  const { published, probed } = input;
  if (
    probed?.unavailable?.reason === "probeFailed" &&
    published &&
    !published.unavailable &&
    !published.needsUsageAccess
  ) {
    const priorAt = published.credits
      ? (published.credits.checkedAt ?? published.checkedAt)
      : published.creditsUnavailableAt;
    if (
      (priorAt && Date.parse(priorAt) > Date.parse(probed.checkedAt)) ||
      published.creditsUnavailableAt === probed.checkedAt
    ) {
      return published;
    }
    return { ...withoutUsageCredits(published), creditsUnavailableAt: probed.checkedAt };
  }
  if (
    published &&
    probed &&
    !published.unavailable &&
    !probed.unavailable &&
    !published.needsUsageAccess &&
    !probed.needsUsageAccess
  ) {
    const windowSource =
      Date.parse(published.checkedAt) > Date.parse(probed.checkedAt) ? published : probed;
    const merged = mergeCreditObservation(published, probed.credits, probed.checkedAt);
    const credits = merged === published.credits ? creditObservation(published) : merged;
    return clearCreditInvalidation({
      ...withoutUsageCredits(probed),
      checkedAt: windowSource.checkedAt,
      windows: windowSource.windows,
      ...(published.creditsUnavailableAt
        ? { creditsUnavailableAt: published.creditsUnavailableAt }
        : {}),
      ...(credits ? { credits } : {}),
    });
  }
  return probed && (probed.unavailable || probed.needsUsageAccess)
    ? withoutUsageCredits(probed)
    : probed;
}

/** What a provider reports when its limits need the user's usage access first. */
export const needsUsageAccessLimits: Effect.Effect<ServerProviderUsageLimits> = Effect.map(
  DateTime.now,
  (now) => ({ checkedAt: DateTime.formatIso(now), windows: [], needsUsageAccess: true }),
);

/** Runs a limits read that opens the provider's own sign-in files only once the user allows usage access. */
export const withUsageAccess = <E, R>(
  usageAccess: Effect.Effect<boolean>,
  read: Effect.Effect<ServerProviderUsageLimits, E, R>,
): Effect.Effect<ServerProviderUsageLimits, E, R> =>
  Effect.flatMap(usageAccess, (allowed) => (allowed ? read : needsUsageAccessLimits));
