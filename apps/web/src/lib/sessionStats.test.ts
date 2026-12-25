import { ProviderInstanceId, ProviderThreadId, ProviderTurnId, RunId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveThreadSessionStats,
  formatCompactTokenCount,
  formatSessionDuration,
  formatUsdAmount,
  lookupSessionModelRate,
  resolveLiveSessionDurationMs,
  type SessionStatsProviderTurnInput,
  type SessionStatsRunInput,
} from "./sessionStats";

const dt = (iso: string) => DateTime.makeUnsafe(iso);

describe("sessionStats", () => {
  it("handles empty and draft threads cleanly without NaN or fabricated costs", () => {
    const empty = deriveThreadSessionStats({});
    expect(empty).toMatchObject({
      turnCount: 0,
      settledDurationMs: 0,
      activeTurnStartedAtMs: null,
      isRunning: false,
      totalTokens: 0,
      cacheHitRate: null,
      pricingStatus: "empty",
      estimatedCostUsd: null,
      estimatedCacheSavingsUsd: null,
      hasUsageData: false,
    });
    expect(resolveLiveSessionDurationMs(empty, Date.parse("2026-11-28T10:00:00.000Z"))).toBe(0);
    expect(formatSessionDuration(0)).toBe("0s");
    expect(formatSessionDuration(75_000)).toBe("1m 15s");
    expect(formatSessionDuration(3_720_000)).toBe("1h 02m");
    expect(formatCompactTokenCount(850)).toBe("850");
    expect(formatCompactTokenCount(12_400)).toBe("12.4K");
    expect(formatCompactTokenCount(1_250_000)).toBe("1.25M");
    expect(formatUsdAmount(0)).toBe("$0.00");
    expect(formatUsdAmount(0.003)).toBe("<$0.01");
    expect(formatUsdAmount(1.426)).toBe("$1.43");
  });

  it("aggregates multi-turn tokens, cache hit rate, cache savings, and live active turn duration", () => {
    const ptId = ProviderThreadId.make("pt-1");
    const runs: SessionStatsRunInput[] = [
      {
        id: RunId.make("run-1"),
        status: "completed",
        startedAt: dt("2026-11-28T10:00:00.000Z"),
        completedAt: dt("2026-11-28T10:00:20.000Z"),
        providerThreadId: ptId,
        modelSelection: {
          instanceId: ProviderInstanceId.make("claude-main"),
          model: "claude-sonnet-4-6",
          options: [],
        },
      },
      {
        id: RunId.make("run-2"),
        status: "running",
        startedAt: dt("2026-11-28T10:01:00.000Z"),
        completedAt: null,
        providerThreadId: ptId,
        modelSelection: {
          instanceId: ProviderInstanceId.make("claude-main"),
          model: "claude-sonnet-4-6",
          options: [],
        },
      },
    ];
    const turns: SessionStatsProviderTurnInput[] = [
      {
        id: ProviderTurnId.make("turn-1"),
        providerThreadId: ptId,
        status: "completed",
        startedAt: dt("2026-11-28T10:00:00.000Z"),
        completedAt: dt("2026-11-28T10:00:20.000Z"),
        model: "claude-sonnet-4-6",
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 100_000, // 80K cached + 10K write + 10K uncached
          cachedInputTokens: 80_000,
          cacheCreationTokens: 10_000,
          outputTokens: 5_000,
          reasoningTokens: 1_500,
        },
      },
    ];

    const stats = deriveThreadSessionStats({ runs, providerTurns: turns });
    expect(stats.turnCount).toBe(2);
    expect(stats.settledDurationMs).toBe(20_000);
    expect(stats.isRunning).toBe(true);
    expect(stats.activeTurnStartedAtMs).toBe(Date.parse("2026-11-28T10:01:00.000Z"));
    expect(resolveLiveSessionDurationMs(stats, Date.parse("2026-11-28T10:01:12.000Z"))).toBe(
      32_000,
    );

    expect(stats.uncachedInputTokens).toBe(10_000);
    expect(stats.cacheReadTokens).toBe(80_000);
    expect(stats.cacheWriteTokens).toBe(10_000);
    expect(stats.totalInputTokens).toBe(100_000);
    expect(stats.outputTokens).toBe(5_000);
    expect(stats.reasoningTokens).toBe(1_500);
    expect(stats.totalTokens).toBe(105_000);
    expect(stats.cacheHitRate).toBeCloseTo(0.8, 6);
    expect(stats.pricingStatus).toBe("complete");

    // Claude Sonnet 4.6: input $3, cacheRead $0.3, cacheWrite $3.75, output $15 per 1M
    // Cost = (10k*3 + 80k*0.3 + 10k*3.75 + 5k*15)/1M = (30 + 24 + 37.5 + 75)/1000 = $0.1665
    // Net savings = (80k*(3 - 0.3) - 10k*(3.75 - 3)) / 1M = $0.216 - $0.0075 = $0.2085
    expect(stats.estimatedCostUsd).toBeCloseTo(0.1665, 6);
    expect(stats.estimatedCacheSavingsUsd).toBeCloseTo(0.2085, 6);
  });

  it("handles multi-model switches, partial/unavailable pricing, overrides, and cumulative fallback without double-counting", () => {
    const ptCodex = ProviderThreadId.make("pt-codex");
    const ptCustom = ProviderThreadId.make("pt-custom");

    const turns: SessionStatsProviderTurnInput[] = [
      {
        id: ProviderTurnId.make("t-1"),
        providerThreadId: ptCodex,
        status: "completed",
        startedAt: dt("2026-11-28T10:00:00.000Z"),
        completedAt: dt("2026-11-28T10:00:10.000Z"),
        model: "gpt-6.2-sol",
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 50_000,
          cachedInputTokens: 50_000, // 100% cache hit
          outputTokens: 2_000,
        },
      },
      {
        id: ProviderTurnId.make("t-2"),
        providerThreadId: ptCustom,
        status: "completed",
        startedAt: dt("2026-11-28T10:01:00.000Z"),
        completedAt: dt("2026-11-28T10:01:15.000Z"),
        model: "my-local-unlisted-model",
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 10_000,
          cachedInputTokens: 0,
          outputTokens: 1_000,
        },
      },
    ];

    const mixed = deriveThreadSessionStats({ providerTurns: turns });
    expect(mixed.pricingStatus).toBe("partial");
    expect(mixed.unpricedModels).toEqual(["my-local-unlisted-model"]);
    expect(mixed.models).toHaveLength(2);
    expect(mixed.cacheHitRate).toBeCloseTo(50_000 / 60_000, 6);

    // Purely unlisted model reports pricingStatus="unavailable" and null USD (never $0.00).
    const unlistedOnly = deriveThreadSessionStats({ providerTurns: [turns[1]!] });
    expect(unlistedOnly.pricingStatus).toBe("unavailable");
    expect(unlistedOnly.estimatedCostUsd).toBeNull();
    expect(unlistedOnly.estimatedCacheSavingsUsd).toBeNull();
    expect(unlistedOnly.cacheHitRate).toBe(0);

    // Price overrides + aliases price custom models cleanly.
    const rate = lookupSessionModelRate(
      "custom-alias",
      {
        "custom-target": {
          inputCostPerMillionTokens: 4,
          cacheReadCostPerMillionTokens: 0.4,
          outputCostPerMillionTokens: 12,
        },
      },
      { "custom-alias": "custom-target" },
    );
    expect(rate).toEqual({ input: 4, cacheRead: 0.4, cacheWrite: 4, output: 12 });

    // Cumulative `tokenUsage` fallback keeps only the latest snapshot per providerThreadId.
    const ptLegacy = ProviderThreadId.make("pt-legacy");
    const legacyStats = deriveThreadSessionStats({
      fallbackModel: "gemini-4-neon",
      providerTurns: [
        {
          id: ProviderTurnId.make("leg-1"),
          providerThreadId: ptLegacy,
          status: "completed",
          startedAt: dt("2026-11-28T10:00:00.000Z"),
          completedAt: dt("2026-11-28T10:00:05.000Z"),
          tokenUsage: {
            usedTokens: 12_000,
            inputTokens: 10_000,
            cachedInputTokens: 4_000,
            outputTokens: 2_000,
            updatedAt: "2026-11-28T10:00:05.000Z",
          },
        },
        {
          id: ProviderTurnId.make("leg-2"),
          providerThreadId: ptLegacy,
          status: "completed",
          startedAt: dt("2026-11-28T10:00:10.000Z"),
          completedAt: dt("2026-11-28T10:00:18.000Z"),
          tokenUsage: {
            usedTokens: 25_000,
            inputTokens: 20_000,
            cachedInputTokens: 12_000,
            outputTokens: 5_000,
            updatedAt: "2026-11-28T10:00:18.000Z",
          },
        },
      ],
    });
    expect(legacyStats.totalInputTokens).toBe(20_000);
    expect(legacyStats.cacheReadTokens).toBe(12_000);
    expect(legacyStats.outputTokens).toBe(5_000);
    expect(legacyStats.settledDurationMs).toBe(13_000);
    expect(legacyStats.cacheHitRate).toBeCloseTo(0.6, 6);
  });

  it("deducts cache-write premiums from cache savings, reports partial provider-reported coverage, and refuses prefix rate fallback for sibling models", () => {
    // 1. Cache write premium exceeding cache read discount yields $0 savings (not $0.90).
    const ptCacheWrite = ProviderThreadId.make("pt-cw");
    const writeHeavy = deriveThreadSessionStats({
      providerTurns: [
        {
          id: ProviderTurnId.make("t-cw"),
          providerThreadId: ptCacheWrite,
          status: "completed",
          startedAt: dt("2026-11-28T10:00:00.000Z"),
          completedAt: dt("2026-11-28T10:00:05.000Z"),
          model: "custom-cache-model",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 2_000_000,
            cachedInputTokens: 1_000_000,
            cacheCreationTokens: 1_000_000,
            outputTokens: 0,
          },
        },
      ],
      priceOverrides: {
        "custom-cache-model": {
          inputCostPerMillionTokens: 1,
          cacheReadCostPerMillionTokens: 0.1,
          cacheWriteCostPerMillionTokens: 2,
          outputCostPerMillionTokens: 5,
        },
      },
    });
    expect(writeHeavy.estimatedCostUsd).toBeCloseTo(2.1, 6);
    expect(writeHeavy.estimatedCacheSavingsUsd).toBe(0);

    // 2. Two unpriced provider threads where only one reports USD cost -> pricingStatus = "partial".
    const ptA = ProviderThreadId.make("pt-unpriced-a");
    const ptB = ProviderThreadId.make("pt-unpriced-b");
    const partialReported = deriveThreadSessionStats({
      fallbackModel: "unlisted-model-x",
      providerThreads: [
        {
          id: ptA,
          contextUsage: {
            usedTokens: 10_000,
            inputTokens: 8_000,
            outputTokens: 2_000,
            cost: { amount: 0.42, currency: "USD" },
          },
        },
        {
          id: ptB,
          contextUsage: {
            usedTokens: 12_000,
            inputTokens: 9_000,
            outputTokens: 3_000,
          },
        },
      ],
    });
    expect(partialReported.pricingStatus).toBe("partial");
    expect(partialReported.estimatedCostUsd).toBeCloseTo(0.42, 6);

    // When BOTH unpriced provider threads report USD cost -> pricingStatus = "complete".
    const fullReported = deriveThreadSessionStats({
      fallbackModel: "unlisted-model-x",
      providerThreads: [
        {
          id: ptA,
          contextUsage: {
            usedTokens: 10_000,
            inputTokens: 8_000,
            outputTokens: 2_000,
            cost: { amount: 0.42, currency: "USD" },
          },
        },
        {
          id: ptB,
          contextUsage: {
            usedTokens: 12_000,
            inputTokens: 9_000,
            outputTokens: 3_000,
            cost: { amount: 0.18, currency: "USD" },
          },
        },
      ],
    });
    expect(fullReported.pricingStatus).toBe("complete");
    expect(fullReported.estimatedCostUsd).toBeCloseTo(0.6, 6);

    // 3. Unlisted sibling models such as `gpt-5.4-mini` and `gpt-5.3-codex-spark` must NOT
    // inherit `gpt-5.4` or `gpt-5.3-codex` rates; date snapshots still resolve cleanly.
    expect(lookupSessionModelRate("gpt-5.4-mini")).toBeNull();
    expect(lookupSessionModelRate("gpt-5.3-codex-spark")).toBeNull();
    expect(lookupSessionModelRate("claude-sonnet-4-5-20250929")).not.toBeNull();
    expect(lookupSessionModelRate("gpt-5.4-latest")).not.toBeNull();
  });

  it("preserves provider-reported USD cost for ACP sessions without split input/output tokens", () => {
    const ptAcp = ProviderThreadId.make("pt-acp-1");
    const ptAcpUncovered = ProviderThreadId.make("pt-acp-2");
    const acpOnly = deriveThreadSessionStats({
      runs: [
        {
          id: RunId.make("run-acp-1"),
          status: "completed",
          startedAt: dt("2026-11-28T10:00:00.000Z"),
          completedAt: dt("2026-11-28T10:00:12.000Z"),
          providerThreadId: ptAcp,
          modelSelection: {
            instanceId: ProviderInstanceId.make("acp-main"),
            model: "acp-custom-agent",
            options: [],
          },
        },
      ],
      providerThreads: [
        {
          id: ptAcp,
          contextUsage: {
            usedTokens: 2_500,
            maxTokens: 10_000,
            cost: { amount: 0.42, currency: "USD" },
          },
        },
      ],
    });
    expect(acpOnly.pricingStatus).toBe("complete");
    expect(acpOnly.estimatedCostUsd).toBeCloseTo(0.42, 6);
    expect(acpOnly.estimatedCacheSavingsUsd).toBeNull();
    expect(acpOnly.hasUsageData).toBe(true);
    expect(acpOnly.settledDurationMs).toBe(12_000);

    // When a second ACP providerThread has context usage without reported cost -> partial coverage.
    const acpPartial = deriveThreadSessionStats({
      providerThreads: [
        {
          id: ptAcp,
          contextUsage: {
            usedTokens: 2_500,
            maxTokens: 10_000,
            cost: { amount: 0.42, currency: "USD" },
          },
        },
        {
          id: ptAcpUncovered,
          contextUsage: {
            usedTokens: 3_000,
            maxTokens: 10_000,
          },
        },
      ],
    });
    expect(acpPartial.pricingStatus).toBe("partial");
    expect(acpPartial.estimatedCostUsd).toBeCloseTo(0.42, 6);
    expect(acpPartial.hasUsageData).toBe(true);
  });

  it("computes weighted averageOutputTokensPerSecond across completed valid turns only", () => {
    const pt = ProviderThreadId.make("pt-speed-1");
    const stats = deriveThreadSessionStats({
      providerTurns: [
        // Turn 1: 100 output tokens in 2s (50 tok/s)
        {
          id: ProviderTurnId.make("turn-s1"),
          providerThreadId: pt,
          status: "completed",
          startedAt: dt("2026-12-01T10:00:00.000Z"),
          completedAt: dt("2026-12-01T10:00:02.000Z"),
          model: "gpt-6.2-sol",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 20_000,
            outputTokens: 100,
          },
        },
        // Turn 2: 900 output tokens (incl. 300 reasoning) in 10s (90 tok/s)
        // Weighted avg with Turn 1 = (100 + 900) / (2 + 10) = 1000 / 12 = 83.333... tok/s
        // (Unweighted mean would be (50 + 90) / 2 = 70 tok/s.)
        {
          id: ProviderTurnId.make("turn-s2"),
          providerThreadId: pt,
          status: "completed",
          startedAt: dt("2026-12-01T10:01:00.000Z"),
          completedAt: dt("2026-12-01T10:01:10.000Z"),
          model: "gpt-6.2-sol",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 50_000,
            outputTokens: 900,
            reasoningTokens: 300,
          },
        },
        // Excluded: duration < 1s (500ms)
        {
          id: ProviderTurnId.make("turn-short"),
          providerThreadId: pt,
          status: "completed",
          startedAt: dt("2026-12-01T10:02:00.000Z"),
          completedAt: dt("2026-12-01T10:02:00.500Z"),
          model: "gpt-6.2-sol",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 500,
            outputTokens: 400,
          },
        },
        // Excluded: status running
        {
          id: ProviderTurnId.make("turn-running"),
          providerThreadId: pt,
          status: "running",
          startedAt: dt("2026-12-01T10:03:00.000Z"),
          completedAt: dt("2026-12-01T10:03:05.000Z"),
          model: "gpt-6.2-sol",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "partial",
            hasSubagents: false,
            inputTokens: 500,
            outputTokens: 500,
          },
        },
        // Excluded: 0 output tokens
        {
          id: ProviderTurnId.make("turn-zero-out"),
          providerThreadId: pt,
          status: "completed",
          startedAt: dt("2026-12-01T10:04:00.000Z"),
          completedAt: dt("2026-12-01T10:04:05.000Z"),
          model: "gpt-6.2-sol",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 500,
            outputTokens: 0,
          },
        },
      ],
    });

    expect(stats.speedSampleTurns).toBe(2);
    expect(stats.averageOutputTokensPerSecond).toBeCloseTo(1_000 / 12, 6);

    // Empty / no qualifying turns -> null speed and 0 sample turns.
    const empty = deriveThreadSessionStats({});
    expect(empty.speedSampleTurns).toBe(0);
    expect(empty.averageOutputTokensPerSecond).toBeNull();
  });

  it("prices gpt-6.3-astra across normalized slugs while letting user priceOverrides win", () => {
    const expectedRate = { input: 8, cacheRead: 0.4, cacheWrite: 10, output: 40 };
    expect(lookupSessionModelRate("gpt-6.3-astra")).toEqual(expectedRate);
    expect(lookupSessionModelRate("openai/gpt-6.3-astra")).toEqual(expectedRate);
    expect(lookupSessionModelRate("gpt-6.3-astra-2026-12-01")).toEqual(expectedRate);
    expect(lookupSessionModelRate("openai.gpt-6.3-astra")).toEqual(expectedRate);
    expect(lookupSessionModelRate("openai.gpt-6.3-astra-2026-12-01")).toEqual(expectedRate);
    expect(lookupSessionModelRate("gpt-6.3-astra-mini")).toBeNull();
    expect(lookupSessionModelRate("openai.gpt-6.3-astra-mini")).toBeNull();

    const pt = ProviderThreadId.make("pt-astra-63");
    const turns: SessionStatsProviderTurnInput[] = [
      {
        id: ProviderTurnId.make("turn-astra-1"),
        providerThreadId: pt,
        status: "completed",
        startedAt: dt("2026-12-18T10:00:00.000Z"),
        completedAt: dt("2026-12-18T10:00:10.000Z"),
        model: "openai.gpt-6.3-astra",
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 100_000, // 60K cached + 10K write + 30K uncached
          cachedInputTokens: 60_000,
          cacheCreationTokens: 10_000,
          outputTokens: 5_000,
        },
      },
    ];

    const stats = deriveThreadSessionStats({ providerTurns: turns });
    expect(stats.pricingStatus).toBe("complete");
    // Cost = (30k*8 + 60k*0.4 + 10k*10 + 5k*40)/1M = (240 + 24 + 100 + 200)/1000 = $0.564
    // Net savings = (60k*(8 - 0.4) - 10k*(10 - 8))/1M = $0.456 - $0.02 = $0.436
    expect(stats.estimatedCostUsd).toBeCloseTo(0.564, 6);
    expect(stats.estimatedCacheSavingsUsd).toBeCloseTo(0.436, 6);

    const priceOverrides = {
      "gpt-6.3-astra": {
        inputCostPerMillionTokens: 6,
        cacheReadCostPerMillionTokens: 0.6,
        cacheWriteCostPerMillionTokens: 7.5,
        outputCostPerMillionTokens: 30,
      },
    };
    expect(lookupSessionModelRate("gpt-6.3-astra", priceOverrides)).toEqual({
      input: 6,
      cacheRead: 0.6,
      cacheWrite: 7.5,
      output: 30,
    });
    expect(lookupSessionModelRate("openai.gpt-6.3-astra", priceOverrides)).toEqual({
      input: 6,
      cacheRead: 0.6,
      cacheWrite: 7.5,
      output: 30,
    });

    const overridden = deriveThreadSessionStats({
      providerTurns: turns,
      priceOverrides,
    });
    expect(overridden.pricingStatus).toBe("complete");
    // Cost = (30k*6 + 60k*0.6 + 10k*7.5 + 5k*30)/1M = (180 + 36 + 75 + 150)/1000 = $0.441
    // Net savings = (60k*(6 - 0.6) - 10k*(7.5 - 6))/1M = $0.324 - $0.015 = $0.309
    expect(overridden.estimatedCostUsd).toBeCloseTo(0.441, 6);
    expect(overridden.estimatedCacheSavingsUsd).toBeCloseTo(0.309, 6);
  });

  it("prefers live server rates over reference fallbacks, prices Antigravity variants, and extracts run efforts", () => {
    expect(lookupSessionModelRate("gemini-4-neon-s")).toEqual({
      input: 3,
      cacheRead: 0.15,
      cacheWrite: 3,
      output: 15,
    });
    expect(lookupSessionModelRate("gemini-4-helium")).toEqual({
      input: 1.5,
      cacheRead: 0.075,
      cacheWrite: 1.5,
      output: 7.5,
    });

    const liveRates = {
      "brand-new-model": { input: 4, cacheRead: 0.4, cacheWrite: 5, output: 20 },
    };
    const pt = ProviderThreadId.make("pt-live");
    const stats = deriveThreadSessionStats({
      runs: [
        {
          id: RunId.make("run-live-1"),
          status: "completed",
          startedAt: dt("2026-12-25T10:00:00.000Z"),
          completedAt: dt("2026-12-25T10:00:10.000Z"),
          providerThreadId: pt,
          modelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "brand-new-model",
            options: [{ id: "effort", value: "xhigh" }],
          },
        },
      ],
      providerTurns: [
        {
          id: ProviderTurnId.make("turn-live-1"),
          providerThreadId: pt,
          status: "completed",
          startedAt: dt("2026-12-25T10:00:00.000Z"),
          completedAt: dt("2026-12-25T10:00:10.000Z"),
          model: "brand-new-model",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 100_000,
            cachedInputTokens: 50_000,
            cacheCreationTokens: 0,
            outputTokens: 10_000,
          },
        },
      ],
      liveRates,
    });
    expect(stats.pricingStatus).toBe("complete");
    // (50k*4 + 50k*0.4 + 10k*20)/1M = 0.2 + 0.02 + 0.2 = $0.42
    expect(stats.estimatedCostUsd).toBeCloseTo(0.42, 6);
    expect(stats.models[0]?.efforts).toEqual(["xhigh"]);

    // Non-Gemini models ending in -r / -n / -trial must never be stripped to unrelated models.
    expect(
      lookupSessionModelRate("command-r", {
        command: { inputCostPerMillionTokens: 99, outputCostPerMillionTokens: 99 },
      }),
    ).toBeNull();

    // Snapshot turn model IDs still inherit effort from the normalized run model selection.
    const ptSnapshot = ProviderThreadId.make("pt-snap");
    const snapshotStats = deriveThreadSessionStats({
      runs: [
        {
          id: RunId.make("run-snap-1"),
          status: "completed",
          startedAt: dt("2026-12-25T10:00:00.000Z"),
          completedAt: dt("2026-12-25T10:00:05.000Z"),
          providerThreadId: ptSnapshot,
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-sonnet-4-6",
            options: [{ id: "effort", value: "high" }],
          },
        },
      ],
      providerTurns: [
        {
          id: ProviderTurnId.make("turn-snap-1"),
          providerThreadId: ptSnapshot,
          status: "completed",
          startedAt: dt("2026-12-25T10:00:00.000Z"),
          completedAt: dt("2026-12-25T10:00:05.000Z"),
          model: "claude-sonnet-4-6-20260217",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 10_000,
            outputTokens: 1_000,
          },
        },
      ],
    });
    expect(snapshotStats.models[0]?.efforts).toEqual(["high"]);
  });
});
