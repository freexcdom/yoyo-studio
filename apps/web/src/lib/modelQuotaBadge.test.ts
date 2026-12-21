import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  UsageLimitSourceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyModelQuotaTone,
  MODEL_QUOTA_STALE_MS,
  resolveModelQuotaBadge,
  resolveProviderQuotaSummary,
} from "./modelQuotaBadge";

const ENV_LOCAL = EnvironmentId.make("env-local");
const ENV_REMOTE = EnvironmentId.make("env-remote");
const NOW = Date.parse("2026-11-28T12:00:00.000Z");
const FRESH_CHECKED_AT = "2026-11-28T11:55:00.000Z";
const FUTURE_RESET = "2026-11-28T16:00:00.000Z";

function makeProvider(
  overrides: Partial<ServerProvider> & {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ServerProvider["driver"];
  },
): ServerProvider {
  return {
    enabled: true,
    installed: true,
    status: "ready",
    version: null,
    auth: { status: "authenticated" },
    checkedAt: FRESH_CHECKED_AT,
    slashCommands: [],
    skills: [],
    models: [],
    ...overrides,
  };
}

describe("modelQuotaBadge", () => {
  it("resolves the tightest window for Codex, Claude model-specific windows, and Antigravity model groups", () => {
    const codexLimits: ServerProviderUsageLimits = {
      checkedAt: FRESH_CHECKED_AT,
      windows: [
        {
          id: "primary",
          kind: "session",
          label: "5h window",
          usedPercent: 72,
          resetsAt: FUTURE_RESET,
          windowDurationMins: 300,
        },
        {
          id: "secondary",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 30,
          resetsAt: "2026-12-03T00:00:00.000Z",
          windowDurationMins: 10_080,
        },
      ],
    };

    const claudeLimits: ServerProviderUsageLimits = {
      checkedAt: FRESH_CHECKED_AT,
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "5-hour limit",
          usedPercent: 40,
          resetsAt: FUTURE_RESET,
          windowDurationMins: 300,
        },
        {
          id: "seven_day_opus",
          kind: "weekly",
          label: "Opus weekly",
          usedPercent: 92,
          resetsAt: "2026-12-02T00:00:00.000Z",
          windowDurationMins: 10_080,
        },
        {
          id: "seven_day_sonnet",
          kind: "weekly",
          label: "Sonnet weekly",
          usedPercent: 18,
          resetsAt: "2026-12-02T00:00:00.000Z",
          windowDurationMins: 10_080,
        },
      ],
    };

    const agLimits: ServerProviderUsageLimits = {
      checkedAt: FRESH_CHECKED_AT,
      windows: [
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini 5h",
          usedPercent: 25,
          resetsAt: FUTURE_RESET,
        },
        {
          id: "3p-5h",
          kind: "session",
          label: "Claude / GPT 5h",
          usedPercent: 100,
          resetsAt: FUTURE_RESET,
        },
      ],
    };

    const codexId = ProviderInstanceId.make("codex-work");
    const claudeId = ProviderInstanceId.make("claude-main");
    const agId = ProviderInstanceId.make("ag-main");
    const providers = [
      makeProvider({
        instanceId: codexId,
        driver: ProviderDriverKind.make("codex"),
        usageLimits: codexLimits,
      }),
      makeProvider({
        instanceId: claudeId,
        driver: ProviderDriverKind.make("claudeAgent"),
        usageLimits: claudeLimits,
      }),
      makeProvider({
        instanceId: agId,
        driver: ProviderDriverKind.make("antigravity"),
        usageLimits: agLimits,
      }),
    ];

    const codexBadge = resolveModelQuotaBadge({
      environmentId: ENV_LOCAL,
      instanceId: codexId,
      modelSlug: "gpt-6.2-sol",
      providers,
      now: NOW,
    });
    expect(codexBadge).toMatchObject({
      remainingPercent: 28,
      usedPercent: 72,
      windowId: "primary",
      windowKind: "session",
      tone: "warning",
      isStale: false,
      isPooled: false,
    });
    expect(codexBadge?.windows).toHaveLength(2);

    // Claude Opus sees `seven_day_opus` (8% remaining, critical) while Sonnet excludes Opus window.
    const opusBadge = resolveModelQuotaBadge({
      environmentId: ENV_LOCAL,
      instanceId: claudeId,
      modelSlug: "claude-opus-5-5",
      providers,
      now: NOW,
    });
    expect(opusBadge).toMatchObject({
      remainingPercent: 8,
      windowId: "seven_day_opus",
      tone: "critical",
    });

    const sonnetBadge = resolveModelQuotaBadge({
      environmentId: ENV_LOCAL,
      instanceId: claudeId,
      modelSlug: "claude-sonnet-4-6",
      providers,
      now: NOW,
    });
    expect(sonnetBadge).toMatchObject({
      remainingPercent: 60,
      windowId: "five_hour",
      tone: "healthy",
    });
    expect(sonnetBadge?.windows.some((window) => window.id === "seven_day_opus")).toBe(false);

    // Antigravity isolates Gemini vs Claude/GPT pools cleanly.
    const geminiBadge = resolveModelQuotaBadge({
      environmentId: ENV_LOCAL,
      instanceId: agId,
      modelSlug: "gemini-4-neon",
      providers,
      now: NOW,
    });
    expect(geminiBadge).toMatchObject({
      remainingPercent: 75,
      windowId: "gemini-5h",
      tone: "healthy",
    });

    const agClaudeBadge = resolveModelQuotaBadge({
      environmentId: ENV_LOCAL,
      instanceId: agId,
      modelSlug: "claude-opus-5-5",
      providers,
      now: NOW,
    });
    expect(agClaudeBadge).toMatchObject({
      remainingPercent: 0,
      windowId: "3p-5h",
      tone: "exhausted",
    });

    // When Antigravity reports no usageLimits (the current default after removing internal probes),
    // both model and provider quota resolvers silently return null without affecting Codex/Claude.
    const agNoLimitsId = ProviderInstanceId.make("ag-no-limits");
    const providersWithSilentAg = [
      ...providers,
      makeProvider({
        instanceId: agNoLimitsId,
        driver: ProviderDriverKind.make("antigravity"),
      }),
    ];
    expect(
      resolveModelQuotaBadge({
        environmentId: ENV_LOCAL,
        instanceId: agNoLimitsId,
        modelSlug: "gemini-4-neon",
        providers: providersWithSilentAg,
        now: NOW,
      }),
    ).toBeNull();
    expect(
      resolveProviderQuotaSummary({
        environmentId: ENV_LOCAL,
        instanceId: agNoLimitsId,
        providers: providersWithSilentAg,
        now: NOW,
      }),
    ).toBeNull();
  });

  it("returns null when data is missing, unauthenticated, or failed and isolates separate accounts/environments", () => {
    const codexA = ProviderInstanceId.make("codex-a");
    const codexB = ProviderInstanceId.make("codex-b");
    const unauth = ProviderInstanceId.make("claude-unauth");
    const failedProbe = ProviderInstanceId.make("cursor-failed");

    const providers = [
      makeProvider({
        instanceId: codexA,
        driver: ProviderDriverKind.make("codex"),
        usageLimits: {
          checkedAt: FRESH_CHECKED_AT,
          windows: [{ id: "primary", kind: "session", label: "5h", usedPercent: 10 }],
        },
      }),
      makeProvider({
        instanceId: codexB,
        driver: ProviderDriverKind.make("codex"),
        // No usageLimits reported on account B: must NEVER borrow account A's quota.
      }),
      makeProvider({
        instanceId: unauth,
        driver: ProviderDriverKind.make("claudeAgent"),
        auth: { status: "unauthenticated" },
        usageLimits: {
          checkedAt: FRESH_CHECKED_AT,
          windows: [{ id: "five_hour", kind: "session", label: "5h", usedPercent: 5 }],
        },
      }),
      makeProvider({
        instanceId: failedProbe,
        driver: ProviderDriverKind.make("cursor"),
        usageLimits: {
          checkedAt: FRESH_CHECKED_AT,
          windows: [],
          unavailable: { reason: "probeFailed", message: "Timeout" },
        },
      }),
    ];

    expect(
      resolveModelQuotaBadge({
        environmentId: ENV_LOCAL,
        instanceId: codexB,
        modelSlug: "gpt-6.2-sol",
        providers,
        now: NOW,
      }),
    ).toBeNull();
    expect(
      resolveModelQuotaBadge({
        environmentId: ENV_LOCAL,
        instanceId: unauth,
        modelSlug: "claude-sonnet-4-6",
        providers,
        now: NOW,
      }),
    ).toBeNull();
    expect(
      resolveModelQuotaBadge({
        environmentId: ENV_LOCAL,
        instanceId: failedProbe,
        modelSlug: "composer-1",
        providers,
        now: NOW,
      }),
    ).toBeNull();
    expect(
      resolveModelQuotaBadge({
        environmentId: ENV_REMOTE,
        instanceId: codexA,
        modelSlug: "gpt-6.2-sol",
        providers: [],
        now: NOW,
      }),
    ).toBeNull();

    const summary = resolveProviderQuotaSummary({
      environmentId: ENV_LOCAL,
      instanceId: codexA,
      providers,
      now: NOW,
    });
    expect(summary).toMatchObject({
      environmentId: ENV_LOCAL,
      instanceId: codexA,
      modelSlug: null,
      remainingPercent: 90,
      tone: "healthy",
    });
  });

  it("aggregates pooled hub accounts routed to a model and flags stale snapshots", () => {
    const hubInstanceId = ProviderInstanceId.make("codex-hub");
    const providers = [
      makeProvider({
        instanceId: hubInstanceId,
        driver: ProviderDriverKind.make("codex"),
        auth: { status: "authenticated", endpoint: "https://hub.example.test" },
      }),
    ];
    const staleCheckedAt = new Date(NOW - MODEL_QUOTA_STALE_MS - 60_000).toISOString();
    const sources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("hub-1"),
        kind: "cliproxy",
        label: "Team Hub",
        origin: "https://hub.example.test",
        checkedAt: staleCheckedAt,
        accounts: [
          {
            id: "acc-1",
            driver: ProviderDriverKind.make("codex"),
            models: ["gpt-6.2-sol"],
            usageLimits: {
              checkedAt: staleCheckedAt,
              windows: [
                {
                  id: "primary",
                  kind: "session",
                  label: "5h window",
                  usedPercent: 100,
                  resetsAt: FUTURE_RESET,
                },
              ],
            },
          },
          {
            id: "acc-2",
            driver: ProviderDriverKind.make("codex"),
            models: ["gpt-6.2-sol"],
            usageLimits: {
              checkedAt: staleCheckedAt,
              windows: [
                {
                  id: "primary",
                  kind: "session",
                  label: "5h window",
                  usedPercent: 20,
                  resetsAt: "2026-11-28T15:00:00.000Z",
                },
              ],
            },
          },
        ],
      },
    ];

    const badge = resolveModelQuotaBadge({
      environmentId: ENV_LOCAL,
      instanceId: hubInstanceId,
      modelSlug: "gpt-6.2-sol",
      providers,
      sources,
      now: NOW,
    });
    expect(badge).toMatchObject({
      remainingPercent: 40,
      usedPercent: 60,
      isPooled: true,
      pooledAccountCount: 2,
      isStale: true,
      tone: "healthy",
      resetAt: "2026-11-28T15:00:00.000Z",
    });

    expect(classifyModelQuotaTone(0)).toBe("exhausted");
    expect(classifyModelQuotaTone(10)).toBe("critical");
    expect(classifyModelQuotaTone(30)).toBe("warning");
    expect(classifyModelQuotaTone(80)).toBe("healthy");
  });

  it("deprioritizes already-reset stale windows behind active windows and suppresses pooled session when weekly is exhausted", () => {
    const codexId = ProviderInstanceId.make("codex-reset");
    const providers = [
      makeProvider({
        instanceId: codexId,
        driver: ProviderDriverKind.make("codex"),
        usageLimits: {
          checkedAt: FRESH_CHECKED_AT,
          windows: [
            {
              id: "primary",
              kind: "session",
              label: "5h window",
              usedPercent: 100,
              resetsAt: "2026-11-28T11:30:00.000Z", // already passed relative to NOW (12:00)
            },
            {
              id: "secondary",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 45,
              resetsAt: "2026-12-03T00:00:00.000Z",
            },
          ],
        },
      }),
    ];

    const badge = resolveModelQuotaBadge({
      environmentId: ENV_LOCAL,
      instanceId: codexId,
      modelSlug: "gpt-6.2-sol",
      providers,
      now: NOW,
    });
    expect(badge).toMatchObject({
      windowId: "secondary",
      remainingPercent: 55,
      isStale: false,
      tone: "healthy",
    });

    // Pooled hub account with exhausted weekly suppresses its 5h session capacity.
    const hubId = ProviderInstanceId.make("codex-hub-weekly");
    const hubProviders = [
      makeProvider({
        instanceId: hubId,
        driver: ProviderDriverKind.make("codex"),
        auth: { status: "authenticated", endpoint: "https://hub2.example.test" },
      }),
    ];
    const sources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("hub-weekly"),
        kind: "cliproxy",
        label: "Weekly Hub",
        origin: "https://hub2.example.test",
        checkedAt: FRESH_CHECKED_AT,
        accounts: [
          {
            id: "acc-capped",
            driver: ProviderDriverKind.make("codex"),
            models: ["gpt-6.2-sol"],
            usageLimits: {
              checkedAt: FRESH_CHECKED_AT,
              windows: [
                {
                  id: "primary",
                  kind: "session",
                  label: "5h window",
                  usedPercent: 20,
                  resetsAt: FUTURE_RESET,
                },
                {
                  id: "secondary",
                  kind: "weekly",
                  label: "Weekly",
                  usedPercent: 100,
                  resetsAt: "2026-12-03T00:00:00.000Z",
                },
              ],
            },
          },
          {
            id: "acc-fresh",
            driver: ProviderDriverKind.make("codex"),
            models: ["gpt-6.2-sol"],
            usageLimits: {
              checkedAt: FRESH_CHECKED_AT,
              windows: [
                {
                  id: "primary",
                  kind: "session",
                  label: "5h window",
                  usedPercent: 0,
                  resetsAt: FUTURE_RESET,
                },
                {
                  id: "secondary",
                  kind: "weekly",
                  label: "Weekly",
                  usedPercent: 0,
                  resetsAt: "2026-12-03T00:00:00.000Z",
                },
              ],
            },
          },
        ],
      },
    ];
    const pooled = resolveModelQuotaBadge({
      environmentId: ENV_LOCAL,
      instanceId: hubId,
      modelSlug: "gpt-6.2-sol",
      providers: hubProviders,
      sources,
      now: NOW,
    });
    // Capped account's 5h is suppressed to 100% used, so average across 2 accounts is 50% used -> 50% remaining.
    expect(pooled).toMatchObject({
      remainingPercent: 50,
      usedPercent: 50,
      isPooled: true,
      pooledAccountCount: 2,
    });
  });

  it("matches Cursor Auto dual-pool fallback semantics so Auto is not marked exhausted while API pool has headroom", () => {
    const cursorId = ProviderInstanceId.make("cursor-main");
    const providers = [
      makeProvider({
        instanceId: cursorId,
        driver: ProviderDriverKind.make("cursor"),
        usageLimits: {
          checkedAt: FRESH_CHECKED_AT,
          windows: [
            {
              id: "autoPercentUsed",
              kind: "monthly",
              label: "Cursor Models",
              usedPercent: 100,
              resetsAt: "2026-12-01T00:00:00.000Z",
            },
            {
              id: "apiPercentUsed",
              kind: "monthly",
              label: "Other Models",
              usedPercent: 10,
              resetsAt: "2026-12-01T00:00:00.000Z",
            },
          ],
        },
      }),
    ];

    // Auto is 100% used, API is 10% used -> Auto model still has 90% effective remaining via API fallback.
    const autoBadge = resolveModelQuotaBadge({
      environmentId: ENV_LOCAL,
      instanceId: cursorId,
      modelSlug: "auto",
      providers,
      now: NOW,
    });
    expect(autoBadge).toMatchObject({
      remainingPercent: 90,
      usedPercent: 10,
      windowId: "apiPercentUsed",
      tone: "healthy",
    });
    expect(autoBadge?.windows).toHaveLength(2);

    // Exhausted ONLY when both Auto and API pools are at 100%.
    const bothExhaustedProviders = [
      makeProvider({
        instanceId: cursorId,
        driver: ProviderDriverKind.make("cursor"),
        usageLimits: {
          checkedAt: FRESH_CHECKED_AT,
          windows: [
            {
              id: "autoPercentUsed",
              kind: "monthly",
              label: "Cursor Models",
              usedPercent: 100,
              resetsAt: "2026-12-01T00:00:00.000Z",
            },
            {
              id: "apiPercentUsed",
              kind: "monthly",
              label: "Other Models",
              usedPercent: 100,
              resetsAt: "2026-12-02T00:00:00.000Z",
            },
          ],
        },
      }),
    ];
    const exhaustedAuto = resolveModelQuotaBadge({
      environmentId: ENV_LOCAL,
      instanceId: cursorId,
      modelSlug: "composer-1",
      providers: bothExhaustedProviders,
      now: NOW,
    });
    expect(exhaustedAuto).toMatchObject({
      remainingPercent: 0,
      usedPercent: 100,
      tone: "exhausted",
      resetAt: "2026-12-01T00:00:00.000Z",
    });

    // If only autoPercentUsed is reported without apiPercentUsed, do not fabricate exhaustion.
    const singlePoolProviders = [
      makeProvider({
        instanceId: cursorId,
        driver: ProviderDriverKind.make("cursor"),
        usageLimits: {
          checkedAt: FRESH_CHECKED_AT,
          windows: [
            {
              id: "autoPercentUsed",
              kind: "monthly",
              label: "Cursor Models",
              usedPercent: 100,
            },
          ],
        },
      }),
    ];
    expect(
      resolveModelQuotaBadge({
        environmentId: ENV_LOCAL,
        instanceId: cursorId,
        modelSlug: "auto",
        providers: singlePoolProviders,
        now: NOW,
      }),
    ).toBeNull();

    // If API pool's resetsAt has already passed while Auto is 100% used, API headroom is unknown
    // (already reset), so Cursor Auto must NOT display a fresh 0% / exhausted badge.
    const apiAlreadyResetProviders = [
      makeProvider({
        instanceId: cursorId,
        driver: ProviderDriverKind.make("cursor"),
        usageLimits: {
          checkedAt: FRESH_CHECKED_AT,
          windows: [
            {
              id: "autoPercentUsed",
              kind: "monthly",
              label: "Cursor Models",
              usedPercent: 100,
              resetsAt: "2026-12-01T00:00:00.000Z",
            },
            {
              id: "apiPercentUsed",
              kind: "monthly",
              label: "Other Models",
              usedPercent: 100,
              resetsAt: "2026-11-28T11:00:00.000Z", // already passed relative to NOW (12:00)
            },
          ],
        },
      }),
    ];
    expect(
      resolveModelQuotaBadge({
        environmentId: ENV_LOCAL,
        instanceId: cursorId,
        modelSlug: "auto",
        providers: apiAlreadyResetProviders,
        now: NOW,
      }),
    ).toBeNull();

    // Fractional usage below 100% (e.g. Auto 100% + API 99.6%) must NOT round down to 0%/exhausted.
    const fractionalHeadroomProviders = [
      makeProvider({
        instanceId: cursorId,
        driver: ProviderDriverKind.make("cursor"),
        usageLimits: {
          checkedAt: FRESH_CHECKED_AT,
          windows: [
            {
              id: "autoPercentUsed",
              kind: "monthly",
              label: "Cursor Models",
              usedPercent: 100,
              resetsAt: "2026-12-01T00:00:00.000Z",
            },
            {
              id: "apiPercentUsed",
              kind: "monthly",
              label: "Other Models",
              usedPercent: 99.6,
              resetsAt: "2026-12-02T00:00:00.000Z",
            },
          ],
        },
      }),
    ];
    expect(
      resolveModelQuotaBadge({
        environmentId: ENV_LOCAL,
        instanceId: cursorId,
        modelSlug: "auto",
        providers: fractionalHeadroomProviders,
        now: NOW,
      }),
    ).toMatchObject({
      windowId: "apiPercentUsed",
      remainingPercent: 1,
      usedPercent: 99,
      tone: "critical",
    });
  });
});
