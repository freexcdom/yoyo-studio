import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type AntigravityRateLimitCooldown,
  type AntigravityUsageStatus,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  ANTIGRAVITY_FALLBACK_COOLDOWN_TTL_MS,
  evaluateLocalThreshold,
  formatCooldownRemainingParts,
  formatTokenThresholdInput,
  isAntigravityCooldownActive,
  parseTokenThresholdInput,
  resolveAntigravityModelQuotaBadge,
  shouldShowAntigravityLimitsCard,
} from "./antigravityUsage.logic";

const ENV_ID = EnvironmentId.make("env-local");
const AG_INSTANCE = ProviderInstanceId.make("antigravity");
const NOW = Date.parse("2026-11-30T10:00:00.000Z");

function makeStatus(overrides: Partial<AntigravityUsageStatus> = {}): AntigravityUsageStatus {
  return {
    source: "local-estimate",
    computedAt: "2026-11-30T10:00:00.000Z",
    rolling5h: {
      windowHours: 5,
      since: "2026-11-30T05:00:00.000Z",
      until: "2026-11-30T10:00:00.000Z",
      totals: {
        uncachedInputTokens: 1_000_000,
        cachedInputTokens: 2_000_000,
        cacheCreationTokens: 0,
        outputTokens: 500_000,
        reasoningTokens: 0,
      },
      totalTokens: 3_500_000,
      calls: 12,
      sessions: 3,
      models: [{ model: "gemini-4-neon", totalTokens: 3_500_000, calls: 12 }],
    },
    rolling7d: {
      windowHours: 168,
      since: "2026-11-23T10:00:00.000Z",
      until: "2026-11-30T10:00:00.000Z",
      totals: {
        uncachedInputTokens: 10_000_000,
        cachedInputTokens: 20_000_000,
        cacheCreationTokens: 0,
        outputTokens: 5_000_000,
        reasoningTokens: 0,
      },
      totalTokens: 35_000_000,
      calls: 88,
      sessions: 14,
      models: [{ model: "gemini-4-neon", totalTokens: 35_000_000, calls: 88 }],
    },
    cooldown: null,
    lastManualQuota: null,
    manualCheck: {
      available: true,
      mode: "cli-print-usage",
      executablePath: "/usr/local/bin/agy",
      version: "1.5.12",
      interactiveCommand: 'agy -p "/usage"',
      reason: null,
    },
    thresholds: {},
    ...overrides,
  };
}

describe("antigravityUsage.logic", () => {
  it("evaluates active cooldowns with explicit resetAt and 15m fallback TTL", () => {
    const activeReset: AntigravityRateLimitCooldown = {
      observedAt: "2026-11-30T09:55:00.000Z",
      resetAt: "2026-11-30T11:30:00.000Z",
      code: "429",
      message: "Quota exhausted",
      model: "gemini-4-neon",
      instanceId: AG_INSTANCE,
    };
    expect(isAntigravityCooldownActive(activeReset, NOW)).toBe(true);
    expect(formatCooldownRemainingParts(activeReset, NOW)).toEqual({
      hours: 1,
      minutes: 30,
      lessThanMinute: false,
    });

    const expiredReset: AntigravityRateLimitCooldown = {
      ...activeReset,
      resetAt: "2026-11-30T09:59:00.000Z",
    };
    expect(isAntigravityCooldownActive(expiredReset, NOW)).toBe(false);
    expect(formatCooldownRemainingParts(expiredReset, NOW)).toBeNull();

    const fallbackActive: AntigravityRateLimitCooldown = {
      ...activeReset,
      resetAt: null,
      observedAt: new Date(NOW - (ANTIGRAVITY_FALLBACK_COOLDOWN_TTL_MS - 45_000)).toISOString(),
    };
    expect(isAntigravityCooldownActive(fallbackActive, NOW)).toBe(true);
    expect(formatCooldownRemainingParts(fallbackActive, NOW)).toEqual({
      hours: 0,
      minutes: 0,
      lessThanMinute: true,
    });

    const fallbackExpired: AntigravityRateLimitCooldown = {
      ...activeReset,
      resetAt: null,
      observedAt: new Date(NOW - (ANTIGRAVITY_FALLBACK_COOLDOWN_TTL_MS + 1_000)).toISOString(),
    };
    expect(isAntigravityCooldownActive(fallbackExpired, NOW)).toBe(false);
  });

  it("parses and formats friendly token threshold inputs and evaluates warning/exceeded tones", () => {
    expect(parseTokenThresholdInput("")).toEqual({ ok: true, value: null });
    expect(parseTokenThresholdInput("10M")).toEqual({ ok: true, value: 10_000_000 });
    expect(parseTokenThresholdInput("1.5m")).toEqual({ ok: true, value: 1_500_000 });
    expect(parseTokenThresholdInput("500k")).toEqual({ ok: true, value: 500_000 });
    expect(parseTokenThresholdInput("12,500,000")).toEqual({ ok: true, value: 12_500_000 });
    expect(parseTokenThresholdInput("0")).toEqual({ ok: false });
    expect(parseTokenThresholdInput("-5M")).toEqual({ ok: false });
    expect(parseTokenThresholdInput("abc")).toEqual({ ok: false });

    expect(formatTokenThresholdInput(null)).toBe("");
    expect(formatTokenThresholdInput(10_000_000)).toBe("10M");
    expect(formatTokenThresholdInput(50_000_000)).toBe("50M");
    expect(formatTokenThresholdInput(250_000)).toBe("250K");

    expect(evaluateLocalThreshold(5_000_000, null).tone).toBe("none");
    expect(evaluateLocalThreshold(5_000_000, 10_000_000)).toMatchObject({
      configured: true,
      displayPercent: 50,
      fillPercent: 50,
      tone: "normal",
    });
    expect(evaluateLocalThreshold(8_000_000, 10_000_000)).toMatchObject({
      displayPercent: 80,
      tone: "warning",
    });
    expect(evaluateLocalThreshold(12_500_000, 10_000_000)).toMatchObject({
      displayPercent: 125,
      fillPercent: 100,
      tone: "exceeded",
    });
  });

  it("never fabricates model quota badges from local estimates alone, but surfaces manual official buckets and active cooldowns", () => {
    const localOnly = makeStatus();
    expect(
      resolveAntigravityModelQuotaBadge({
        environmentId: ENV_ID,
        instanceId: AG_INSTANCE,
        modelSlug: "gemini-4-neon",
        status: localOnly,
        now: NOW,
      }),
    ).toBeNull();

    const withOfficial = makeStatus({
      lastManualQuota: {
        status: "ok",
        checkedAt: "2026-11-30T09:50:00.000Z",
        mode: "cli-print-usage",
        executablePath: "/usr/local/bin/agy",
        version: "1.5.12",
        description: null,
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-5h",
                name: "5-hour window",
                window: "5h",
                remainingPercent: 72,
                resetTime: "2026-11-30T13:00:00.000Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              {
                id: "3p-5h",
                name: "5-hour window",
                window: "5h",
                remainingPercent: 18,
                resetTime: "2026-11-30T12:00:00.000Z",
              },
            ],
          },
        ],
        rawOutput: null,
        errorMessage: null,
        interactiveCommand: null,
      },
    });

    const geminiBadge = resolveAntigravityModelQuotaBadge({
      environmentId: ENV_ID,
      instanceId: AG_INSTANCE,
      modelSlug: "gemini-4-neon",
      status: withOfficial,
      now: NOW,
    });
    expect(geminiBadge?.remainingPercent).toBe(72);
    expect(geminiBadge?.tone).toBe("healthy");

    const claudeBadge = resolveAntigravityModelQuotaBadge({
      environmentId: ENV_ID,
      instanceId: AG_INSTANCE,
      modelSlug: "claude-sonnet-4-6",
      status: withOfficial,
      now: NOW,
    });
    expect(claudeBadge?.remainingPercent).toBe(18);
    expect(claudeBadge?.tone).toBe("warning");

    const withCooldown = makeStatus({
      cooldown: {
        observedAt: "2026-11-30T09:58:00.000Z",
        resetAt: "2026-11-30T10:45:00.000Z",
        code: "429",
        message: "Rate limited",
        model: "gemini-4-neon",
        instanceId: AG_INSTANCE,
      },
    });
    const cooldownBadge = resolveAntigravityModelQuotaBadge({
      environmentId: ENV_ID,
      instanceId: AG_INSTANCE,
      modelSlug: "gemini-4-neon",
      status: withCooldown,
      now: NOW,
    });
    expect(cooldownBadge?.remainingPercent).toBe(0);
    expect(cooldownBadge?.tone).toBe("exhausted");
    expect(
      resolveAntigravityModelQuotaBadge({
        environmentId: ENV_ID,
        instanceId: AG_INSTANCE,
        modelSlug: "claude-sonnet-4-6",
        status: withCooldown,
        now: NOW,
      }),
    ).toBeNull();
  });

  it("shows the Antigravity card only when configured or when local data exists and provider is not hidden", () => {
    const codexOnly: ServerProvider[] = [
      {
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex",
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-11-30T10:00:00.000Z",
        models: [],
        slashCommands: [],
        skills: [],
      },
    ];
    expect(
      shouldShowAntigravityLimitsCard({
        providers: codexOnly,
        hiddenProviders: new Set(),
        status: null,
        nowMs: NOW,
      }),
    ).toBe(false);
    expect(
      shouldShowAntigravityLimitsCard({
        providers: codexOnly,
        hiddenProviders: new Set(),
        status: makeStatus(),
        nowMs: NOW,
      }),
    ).toBe(true);
    expect(
      shouldShowAntigravityLimitsCard({
        providers: codexOnly,
        hiddenProviders: new Set(["antigravity"]),
        status: makeStatus(),
        nowMs: NOW,
      }),
    ).toBe(false);
  });

  it("keeps Gemini and third-party pools strictly separated via server-generated pool prefixes even when group names fall back", () => {
    const withServerPoolIds = makeStatus({
      lastManualQuota: {
        status: "ok",
        checkedAt: "2026-11-30T09:50:00.000Z",
        mode: "cli-print-usage",
        executablePath: "/usr/local/bin/agy",
        version: "1.5.14",
        description: null,
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-group-1-bucket-1-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remainingPercent: 90,
                resetTime: "2026-11-30T15:00:00.000Z",
              },
            ],
          },
          {
            // Simulates server fallback name when raw "Third-party Models [Preview]" is rejected by whitelist.
            name: "Model group 2",
            buckets: [
              {
                id: "3p-group-2-bucket-1-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remainingPercent: 5,
                resetTime: "2026-11-30T14:00:00.000Z",
              },
            ],
          },
        ],
        rawOutput:
          "Gemini Models\tFive Hour Limit Remaining\t90%\t2026-11-30T15:00:00.000Z\nModel group 2\tFive Hour Limit Remaining\t5%\t2026-11-30T14:00:00.000Z",
        errorMessage: null,
        interactiveCommand: 'agy -p "/usage"',
      },
    });

    const geminiBadge = resolveAntigravityModelQuotaBadge({
      environmentId: ENV_ID,
      instanceId: AG_INSTANCE,
      modelSlug: "gemini-4-neon",
      status: withServerPoolIds,
      now: NOW,
    });
    expect(geminiBadge?.remainingPercent).toBe(90);

    const claudeBadge = resolveAntigravityModelQuotaBadge({
      environmentId: ENV_ID,
      instanceId: AG_INSTANCE,
      modelSlug: "claude-opus-5-5",
      status: withServerPoolIds,
      now: NOW,
    });
    expect(claudeBadge?.remainingPercent).toBe(5);

    const gptBadge = resolveAntigravityModelQuotaBadge({
      environmentId: ENV_ID,
      instanceId: AG_INSTANCE,
      modelSlug: "gpt-oss-120b",
      status: withServerPoolIds,
      now: NOW,
    });
    expect(gptBadge?.remainingPercent).toBe(5);
  });

  it("handles dual-family shared groups (all-) and mixed single-group gemini-/3p- buckets accurately per bucket", () => {
    const sharedStatus = makeStatus({
      lastManualQuota: {
        status: "ok",
        checkedAt: "2026-11-30T09:50:00.000Z",
        mode: "cli-print-usage",
        executablePath: "/usr/local/bin/agy",
        version: "1.5.14",
        description: null,
        groups: [
          {
            name: "All Models (Gemini and Claude)",
            buckets: [
              {
                id: "all-group-1-bucket-1-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remainingPercent: 42,
                resetTime: "2026-11-30T15:00:00.000Z",
              },
            ],
          },
        ],
        rawOutput:
          "All Models (Gemini and Claude)\tFive Hour Limit Remaining\t42%\t2026-11-30T15:00:00.000Z",
        errorMessage: null,
        interactiveCommand: 'agy -p "/usage"',
      },
    });
    expect(
      resolveAntigravityModelQuotaBadge({
        environmentId: ENV_ID,
        instanceId: AG_INSTANCE,
        modelSlug: "gemini-4-neon",
        status: sharedStatus,
        now: NOW,
      })?.remainingPercent,
    ).toBe(42);
    expect(
      resolveAntigravityModelQuotaBadge({
        environmentId: ENV_ID,
        instanceId: AG_INSTANCE,
        modelSlug: "claude-opus-5-5",
        status: sharedStatus,
        now: NOW,
      })?.remainingPercent,
    ).toBe(42);

    const mixedSingleGroupStatus = makeStatus({
      lastManualQuota: {
        status: "ok",
        checkedAt: "2026-11-30T09:50:00.000Z",
        mode: "cli-print-usage",
        executablePath: "/usr/local/bin/agy",
        version: "1.5.14",
        description: null,
        groups: [
          {
            name: "Gemini and Claude Models",
            buckets: [
              {
                id: "gemini-group-1-bucket-1-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remainingPercent: 90,
                resetTime: "2026-11-30T15:00:00.000Z",
              },
              {
                id: "3p-group-1-bucket-2-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remainingPercent: 5,
                resetTime: "2026-11-30T14:00:00.000Z",
              },
            ],
          },
        ],
        rawOutput:
          "Gemini and Claude Models\tFive Hour Limit Remaining\t90%\t2026-11-30T15:00:00.000Z\nGemini and Claude Models\tFive Hour Limit Remaining\t5%\t2026-11-30T14:00:00.000Z",
        errorMessage: null,
        interactiveCommand: 'agy -p "/usage"',
      },
    });
    expect(
      resolveAntigravityModelQuotaBadge({
        environmentId: ENV_ID,
        instanceId: AG_INSTANCE,
        modelSlug: "gemini-4-neon",
        status: mixedSingleGroupStatus,
        now: NOW,
      })?.remainingPercent,
    ).toBe(90);
    expect(
      resolveAntigravityModelQuotaBadge({
        environmentId: ENV_ID,
        instanceId: AG_INSTANCE,
        modelSlug: "claude-opus-5-5",
        status: mixedSingleGroupStatus,
        now: NOW,
      })?.remainingPercent,
    ).toBe(5);
  });
});
