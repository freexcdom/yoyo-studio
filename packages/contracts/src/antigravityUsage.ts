import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { UsageTokenTotals } from "./usage.ts";

/**
 * Optional local rolling-window warning thresholds for Antigravity offline usage tracking.
 * Null or omitted disables the warning for that window.
 */
export const AntigravityLocalUsageThresholds = Schema.Struct({
  rolling5hTokens: Schema.optionalKey(Schema.NullOr(PositiveInt)),
  rolling7dTokens: Schema.optionalKey(Schema.NullOr(PositiveInt)),
});
export type AntigravityLocalUsageThresholds = typeof AntigravityLocalUsageThresholds.Type;

export const AntigravityLocalWindowModelUsage = Schema.Struct({
  model: TrimmedNonEmptyString,
  totalTokens: NonNegativeInt,
  calls: NonNegativeInt,
});
export type AntigravityLocalWindowModelUsage = typeof AntigravityLocalWindowModelUsage.Type;

export const AntigravityLocalWindowUsage = Schema.Struct({
  windowHours: PositiveInt,
  since: IsoDateTime,
  until: IsoDateTime,
  totals: UsageTokenTotals,
  totalTokens: NonNegativeInt,
  calls: NonNegativeInt,
  sessions: NonNegativeInt,
  models: Schema.Array(AntigravityLocalWindowModelUsage),
});
export type AntigravityLocalWindowUsage = typeof AntigravityLocalWindowUsage.Type;

/** Passively captured from real Antigravity turns when the upstream API returns 429 / quota exhaustion. */
export const AntigravityRateLimitCooldown = Schema.Struct({
  observedAt: IsoDateTime,
  resetAt: Schema.NullOr(IsoDateTime),
  code: Schema.NullOr(TrimmedNonEmptyString),
  message: TrimmedNonEmptyString,
  model: Schema.NullOr(TrimmedNonEmptyString),
  instanceId: Schema.NullOr(ProviderInstanceId),
});
export type AntigravityRateLimitCooldown = typeof AntigravityRateLimitCooldown.Type;

export const AntigravityOfficialQuotaCheckMode = Schema.Literals([
  "cli-print-usage",
  "interactive-terminal",
]);
export type AntigravityOfficialQuotaCheckMode = typeof AntigravityOfficialQuotaCheckMode.Type;

export const AntigravityOfficialQuotaCheckStatus = Schema.Literals([
  "ok",
  "auth_required",
  "unsupported",
  "unavailable",
  "failed",
]);
export type AntigravityOfficialQuotaCheckStatus = typeof AntigravityOfficialQuotaCheckStatus.Type;

export const AntigravityOfficialQuotaBucket = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  window: TrimmedNonEmptyString,
  remainingPercent: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  resetTime: Schema.NullOr(IsoDateTime),
});
export type AntigravityOfficialQuotaBucket = typeof AntigravityOfficialQuotaBucket.Type;

export const AntigravityOfficialQuotaGroup = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  buckets: Schema.Array(AntigravityOfficialQuotaBucket),
});
export type AntigravityOfficialQuotaGroup = typeof AntigravityOfficialQuotaGroup.Type;

export const AntigravityOfficialQuotaSnapshot = Schema.Struct({
  status: AntigravityOfficialQuotaCheckStatus,
  checkedAt: IsoDateTime,
  mode: AntigravityOfficialQuotaCheckMode,
  executablePath: Schema.NullOr(TrimmedNonEmptyString),
  version: Schema.NullOr(TrimmedNonEmptyString),
  description: Schema.NullOr(TrimmedNonEmptyString),
  groups: Schema.Array(AntigravityOfficialQuotaGroup),
  rawOutput: Schema.NullOr(Schema.String),
  errorMessage: Schema.NullOr(TrimmedNonEmptyString),
  interactiveCommand: Schema.NullOr(TrimmedNonEmptyString),
});
export type AntigravityOfficialQuotaSnapshot = typeof AntigravityOfficialQuotaSnapshot.Type;

export const AntigravityManualCheckCapability = Schema.Struct({
  available: Schema.Boolean,
  mode: AntigravityOfficialQuotaCheckMode,
  executablePath: Schema.NullOr(TrimmedNonEmptyString),
  version: Schema.NullOr(TrimmedNonEmptyString),
  interactiveCommand: Schema.NullOr(TrimmedNonEmptyString),
  reason: Schema.NullOr(TrimmedNonEmptyString),
});
export type AntigravityManualCheckCapability = typeof AntigravityManualCheckCapability.Type;

export const AntigravityUsageStatusInput = Schema.Struct({
  instanceId: Schema.optional(ProviderInstanceId),
});
export type AntigravityUsageStatusInput = typeof AntigravityUsageStatusInput.Type;

export const AntigravityOfficialQuotaCheckInput = Schema.Struct({
  instanceId: Schema.optional(ProviderInstanceId),
});
export type AntigravityOfficialQuotaCheckInput = typeof AntigravityOfficialQuotaCheckInput.Type;

export const AntigravityUsageStatus = Schema.Struct({
  source: Schema.Literal("local-estimate"),
  computedAt: IsoDateTime,
  rolling5h: AntigravityLocalWindowUsage,
  rolling7d: AntigravityLocalWindowUsage,
  cooldown: Schema.NullOr(AntigravityRateLimitCooldown),
  lastManualQuota: Schema.NullOr(AntigravityOfficialQuotaSnapshot),
  manualCheck: AntigravityManualCheckCapability,
  thresholds: AntigravityLocalUsageThresholds,
});
export type AntigravityUsageStatus = typeof AntigravityUsageStatus.Type;
