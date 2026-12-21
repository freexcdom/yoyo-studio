import {
  NodeId,
  ProviderInstanceId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  type TurnTokenUsage,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  computeOutputTokensPerSecond,
  deriveTurnTokenBadgesByRunId,
  EMPTY_TURN_TOKEN_USAGE_BY_RUN_ID,
  formatCompactTurnTokenCount,
  formatTokensPerSecond,
  MIN_SPEED_DURATION_MS,
  normalizeTurnTokenUsage,
  turnTokenUsageMapSignature,
  type TurnTokenBadgeAttemptInput,
  type TurnTokenBadgeNodeInput,
  type TurnTokenBadgeProviderTurnInput,
  type TurnTokenBadgeRunInput,
} from "./turnTokenBadge";

const makeRun = (
  id: string,
  overrides: Partial<TurnTokenBadgeRunInput> = {},
): TurnTokenBadgeRunInput => ({
  id: RunId.make(id),
  status: "completed",
  rootNodeId: NodeId.make(`node-${id}`),
  activeAttemptId: RunAttemptId.make(`attempt-${id}`),
  ...overrides,
});

const makeAttempt = (
  id: string,
  runId: string,
  providerTurnId: string | null = null,
): TurnTokenBadgeAttemptInput => ({
  id: RunAttemptId.make(id),
  runId: RunId.make(runId),
  providerTurnId: providerTurnId === null ? null : ProviderTurnId.make(providerTurnId),
});

const makeTurn = (
  id: string,
  overrides: Partial<TurnTokenBadgeProviderTurnInput> = {},
): TurnTokenBadgeProviderTurnInput => ({
  id: ProviderTurnId.make(id),
  nodeId: NodeId.make(`node-${id}`),
  runAttemptId: null,
  status: "completed",
  ...overrides,
});

describe("turnTokenBadge", () => {
  it("formats compact token counts cleanly across boundaries and invalid inputs", () => {
    expect(formatCompactTurnTokenCount(-10)).toBe("0");
    expect(formatCompactTurnTokenCount(Number.NaN)).toBe("0");
    expect(formatCompactTurnTokenCount(0)).toBe("0");
    expect(formatCompactTurnTokenCount(856)).toBe("856");
    expect(formatCompactTurnTokenCount(999)).toBe("999");
    expect(formatCompactTurnTokenCount(1_000)).toBe("1k");
    expect(formatCompactTurnTokenCount(1_250)).toBe("1.3k");
    expect(formatCompactTurnTokenCount(12_400)).toBe("12.4k");
    expect(formatCompactTurnTokenCount(99_950)).toBe("100k");
    expect(formatCompactTurnTokenCount(125_400)).toBe("125k");
    expect(formatCompactTurnTokenCount(999_500)).toBe("1M");
    expect(formatCompactTurnTokenCount(1_200_000)).toBe("1.2M");
    expect(formatCompactTurnTokenCount(125_400_000)).toBe("125M");
    expect(formatCompactTurnTokenCount(999_600_000)).toBe("1B");
    expect(formatCompactTurnTokenCount(1_240_000_000)).toBe("1.2B");
  });

  it("normalizes per-turn usage consistently with sessionStats and rejects unavailable/local commands", () => {
    expect(normalizeTurnTokenUsage(undefined)).toBeNull();
    expect(
      normalizeTurnTokenUsage({
        usageScope: "main_agent",
        usageStatus: "unavailable",
        hasSubagents: false,
      }),
    ).toBeNull();
    expect(
      normalizeTurnTokenUsage({
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 500,
        outputTokens: 50,
        localCommand: true,
      }),
    ).toBeNull();

    const normalized = normalizeTurnTokenUsage({
      usageScope: "main_agent",
      usageStatus: "complete",
      hasSubagents: false,
      inputTokens: 10_000,
      cachedInputTokens: 7_500,
      cacheCreationTokens: 1_000,
      outputTokens: 2_400,
      reasoningTokens: 3_000, // clamped to outputTokens
    });
    expect(normalized).toEqual({
      uncachedInputTokens: 1_500,
      cacheReadTokens: 7_500,
      cacheWriteTokens: 1_000,
      totalInputTokens: 10_000,
      outputTokens: 2_400,
      reasoningTokens: 2_400,
      totalTokens: 12_400,
      hasInputTokens: true,
      hasOutputTokens: true,
      hasCacheReadMetric: true,
      hasCacheWriteMetric: true,
      hasReasoningMetric: true,
    });
  });

  it("ignores context-window snapshots and USD-only/unavailable turns without fabricating single-turn usage", () => {
    const empty = deriveTurnTokenBadgesByRunId({});
    expect(empty).toBe(EMPTY_TURN_TOKEN_USAGE_BY_RUN_ID);

    const runId = RunId.make("run-context-only");
    const attemptId = RunAttemptId.make("attempt-context-only");
    // Simulate a provider turn that only has cumulative/context `tokenUsage` (excluded from input type)
    // or `turnTokenUsage.usageStatus === "unavailable"`, plus a zero-token turn.
    const map = deriveTurnTokenBadgesByRunId({
      runs: [makeRun("run-context-only", { activeAttemptId: attemptId })],
      attempts: [makeAttempt("attempt-context-only", "run-context-only", "pt-1")],
      providerTurns: [
        makeTurn("pt-1", { runAttemptId: attemptId }),
        makeTurn("pt-2", {
          runAttemptId: attemptId,
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "unavailable",
            hasSubagents: false,
          },
        }),
        makeTurn("pt-3", {
          runAttemptId: attemptId,
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 0,
            outputTokens: 0,
          },
        }),
      ],
    });
    expect(map.get(runId)).toBeUndefined();
    expect(map.size).toBe(0);
  });

  it("aggregates Codex multi-turn goals, retries, and steering restarts per run without leaking subagent or rolled-back turns", () => {
    const run1Id = RunId.make("run-1");
    const run2Id = RunId.make("run-2");
    const rolledBackId = RunId.make("run-rolled-back");

    const runs: TurnTokenBadgeRunInput[] = [
      makeRun("run-1", {
        status: "completed",
        rootNodeId: NodeId.make("node-run-1"),
        activeAttemptId: RunAttemptId.make("attempt-1b"),
      }),
      makeRun("run-2", {
        status: "running",
        rootNodeId: NodeId.make("node-run-2"),
        activeAttemptId: RunAttemptId.make("attempt-2a"),
      }),
      makeRun("run-rolled-back", {
        status: "rolled_back",
        rootNodeId: NodeId.make("node-rolled-back"),
        activeAttemptId: RunAttemptId.make("attempt-rb"),
      }),
    ];

    const attempts: TurnTokenBadgeAttemptInput[] = [
      makeAttempt("attempt-1a", "run-1", "pt-1a"),
      makeAttempt("attempt-1b", "run-1", "pt-1b-2"),
      makeAttempt("attempt-2a", "run-2", "pt-2a"),
      makeAttempt("attempt-rb", "run-rolled-back", "pt-rb"),
    ];

    const nodes: TurnTokenBadgeNodeInput[] = [
      {
        id: NodeId.make("node-run-1"),
        runId: run1Id,
        kind: "root_turn",
        countsForRun: true,
      },
      {
        id: NodeId.make("node-subagent-1"),
        runId: run1Id,
        kind: "subagent",
        countsForRun: true,
      },
    ];

    const usage1a: TurnTokenUsage = {
      usageScope: "main_agent",
      usageStatus: "complete",
      hasSubagents: false,
      inputTokens: 4_000,
      cachedInputTokens: 3_000,
      cacheCreationTokens: 500,
      outputTokens: 600,
      reasoningTokens: 200,
    };
    const usage1b1: TurnTokenUsage = {
      usageScope: "main_agent",
      usageStatus: "complete",
      hasSubagents: true,
      inputTokens: 6_000,
      cachedInputTokens: 4_500,
      cacheCreationTokens: 0,
      outputTokens: 1_400,
      reasoningTokens: 400,
    };
    const usage1b2: TurnTokenUsage = {
      usageScope: "main_agent",
      usageStatus: "complete",
      hasSubagents: true,
      inputTokens: 2_000,
      cachedInputTokens: 1_500,
      cacheCreationTokens: 0,
      outputTokens: 400,
      reasoningTokens: 100,
    };
    const subagentUsage: TurnTokenUsage = {
      usageScope: "main_agent",
      usageStatus: "complete",
      hasSubagents: false,
      inputTokens: 99_000,
      outputTokens: 11_000,
    };
    const liveMuseUsage: TurnTokenUsage = {
      usageScope: "main_agent",
      usageStatus: "partial",
      hasSubagents: false,
      inputTokens: 5_000,
      outputTokens: 800,
    };

    const providerTurns: TurnTokenBadgeProviderTurnInput[] = [
      // Superseded steering attempt for run-1
      makeTurn("pt-1a", {
        runAttemptId: RunAttemptId.make("attempt-1a"),
        turnTokenUsage: usage1a,
      }),
      // Multi-turn Codex goal within attempt-1b (plus a replayed copy of pt-1b-1)
      makeTurn("pt-1b-1", {
        runAttemptId: RunAttemptId.make("attempt-1b"),
        turnTokenUsage: { ...usage1b1, inputTokens: 1_000 },
      }),
      makeTurn("pt-1b-1", {
        runAttemptId: RunAttemptId.make("attempt-1b"),
        turnTokenUsage: usage1b1,
      }),
      makeTurn("pt-1b-2", {
        runAttemptId: RunAttemptId.make("attempt-1b"),
        turnTokenUsage: usage1b2,
      }),
      // Dropped prompt in run-1 should be excluded
      makeTurn("pt-1-dropped", {
        runAttemptId: RunAttemptId.make("attempt-1b"),
        promptDropped: true,
        turnTokenUsage: subagentUsage,
      }),
      // Local command in run-1 should be excluded
      makeTurn("pt-1-local", {
        runAttemptId: RunAttemptId.make("attempt-1b"),
        turnTokenUsage: { ...subagentUsage, localCommand: true },
      }),
      // Native subagent turn attached only to subagent node (runAttemptId: null) must NOT leak into run-1
      makeTurn("pt-subagent", {
        nodeId: NodeId.make("node-subagent-1"),
        runAttemptId: null,
        turnTokenUsage: subagentUsage,
      }),
      // Live running turn (e.g., Muse streaming partial turnTokenUsage, no cachedInputTokens field)
      makeTurn("pt-2a", {
        runAttemptId: RunAttemptId.make("attempt-2a"),
        status: "running",
        turnTokenUsage: liveMuseUsage,
      }),
      // Rolled-back run must be excluded
      makeTurn("pt-rb", {
        runAttemptId: RunAttemptId.make("attempt-rb"),
        turnTokenUsage: usage1a,
      }),
    ];

    const map = deriveTurnTokenBadgesByRunId({ runs, attempts, nodes, providerTurns });
    expect(map.size).toBe(2);
    expect(map.has(rolledBackId)).toBe(false);

    const run1 = map.get(run1Id);
    expect(run1).toEqual({
      runId: run1Id,
      totalInputTokens: 12_000,
      uncachedInputTokens: 2_500,
      cacheReadTokens: 9_000,
      cacheWriteTokens: 500,
      outputTokens: 2_400,
      reasoningTokens: 700,
      totalTokens: 14_400,
      cacheHitRate: 0.75,
      durationMs: null,
      outputTokensPerSecond: null,
      serviceTier: null,
      usageStatus: "complete",
      isLive: false,
      turnCount: 3,
    });

    const run2 = map.get(run2Id);
    expect(run2).toEqual({
      runId: run2Id,
      totalInputTokens: 5_000,
      uncachedInputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      outputTokens: 800,
      reasoningTokens: null,
      totalTokens: 5_800,
      // Provider did not report cachedInputTokens at all -> cacheHitRate stays null.
      cacheHitRate: null,
      durationMs: null,
      outputTokensPerSecond: null,
      serviceTier: null,
      usageStatus: "partial",
      isLive: true,
      turnCount: 1,
    });

    // Synthetic steer segment fold keys naturally miss the map so tokens are never duplicated.
    expect(map.get(RunId.make("run-1:steer:msg-2"))).toBeUndefined();
    expect(map.get(RunId.make("runless:entry-1"))).toBeUndefined();

    // Signature is deterministic and detects real changes.
    expect(turnTokenUsageMapSignature(map)).toBe(
      turnTokenUsageMapSignature(
        deriveTurnTokenBadgesByRunId({ runs, attempts, nodes, providerTurns }),
      ),
    );
    expect(turnTokenUsageMapSignature(EMPTY_TURN_TOKEN_USAGE_BY_RUN_ID)).toBe("");
  });

  it("distinguishes omitted fields from explicit zeros for partial payloads and mixed-turn cache telemetry", () => {
    const partialOnlyInputRun = RunId.make("run-partial-input-only");
    const explicitZeroOutputRun = RunId.make("run-explicit-zero-output");
    const partialOnlyOutputRun = RunId.make("run-partial-output-only");
    const mixedCacheUnknownRun = RunId.make("run-mixed-cache-unknown");
    const mixedCacheExplicitZeroRun = RunId.make("run-mixed-cache-explicit-zero");

    const map = deriveTurnTokenBadgesByRunId({
      runs: [
        makeRun("run-partial-input-only"),
        makeRun("run-explicit-zero-output"),
        makeRun("run-partial-output-only"),
        makeRun("run-mixed-cache-unknown"),
        makeRun("run-mixed-cache-explicit-zero"),
      ],
      attempts: [
        makeAttempt("attempt-run-partial-input-only", "run-partial-input-only"),
        makeAttempt("attempt-run-explicit-zero-output", "run-explicit-zero-output"),
        makeAttempt("attempt-run-partial-output-only", "run-partial-output-only"),
        makeAttempt("attempt-run-mixed-cache-unknown", "run-mixed-cache-unknown"),
        makeAttempt("attempt-run-mixed-cache-explicit-zero", "run-mixed-cache-explicit-zero"),
      ],
      providerTurns: [
        // Partial turn reporting ONLY inputTokens: 120 (outputTokens omitted).
        makeTurn("pt-partial-in", {
          runAttemptId: RunAttemptId.make("attempt-run-partial-input-only"),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "partial",
            hasSubagents: false,
            inputTokens: 120,
          },
        }),
        // Complete turn explicitly reporting inputTokens: 120, outputTokens: 0.
        makeTurn("pt-zero-out", {
          runAttemptId: RunAttemptId.make("attempt-run-explicit-zero-output"),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 120,
            outputTokens: 0,
          },
        }),
        // Partial turn reporting ONLY outputTokens: 120 (inputTokens omitted).
        makeTurn("pt-partial-out", {
          runAttemptId: RunAttemptId.make("attempt-run-partial-output-only"),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "partial",
            hasSubagents: false,
            outputTokens: 120,
          },
        }),
        // Two turns: turn 1 reports cachedInputTokens: 100, turn 2 omits cachedInputTokens.
        makeTurn("pt-mixed-unknown-1", {
          runAttemptId: RunAttemptId.make("attempt-run-mixed-cache-unknown"),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 100,
            cachedInputTokens: 100,
            outputTokens: 10,
          },
        }),
        makeTurn("pt-mixed-unknown-2", {
          runAttemptId: RunAttemptId.make("attempt-run-mixed-cache-unknown"),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 100,
            outputTokens: 10,
          },
        }),
        // Two turns: turn 1 reports cachedInputTokens: 100, turn 2 explicitly reports cachedInputTokens: 0.
        makeTurn("pt-mixed-zero-1", {
          runAttemptId: RunAttemptId.make("attempt-run-mixed-cache-explicit-zero"),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 100,
            cachedInputTokens: 100,
            outputTokens: 10,
          },
        }),
        makeTurn("pt-mixed-zero-2", {
          runAttemptId: RunAttemptId.make("attempt-run-mixed-cache-explicit-zero"),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 100,
            cachedInputTokens: 0,
            outputTokens: 10,
          },
        }),
      ],
    });

    expect(map.get(partialOnlyInputRun)).toEqual({
      runId: partialOnlyInputRun,
      totalTokens: 120,
      totalInputTokens: 120,
      uncachedInputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      cacheHitRate: null,
      durationMs: null,
      outputTokensPerSecond: null,
      serviceTier: null,
      usageStatus: "partial",
      isLive: false,
      turnCount: 1,
    });

    expect(map.get(explicitZeroOutputRun)).toEqual({
      runId: explicitZeroOutputRun,
      totalTokens: 120,
      totalInputTokens: 120,
      uncachedInputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      outputTokens: 0,
      reasoningTokens: null,
      cacheHitRate: null,
      durationMs: null,
      outputTokensPerSecond: null,
      serviceTier: null,
      usageStatus: "complete",
      isLive: false,
      turnCount: 1,
    });

    expect(map.get(partialOnlyOutputRun)).toEqual({
      runId: partialOnlyOutputRun,
      totalTokens: 120,
      totalInputTokens: null,
      uncachedInputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      outputTokens: 120,
      reasoningTokens: null,
      cacheHitRate: null,
      durationMs: null,
      outputTokensPerSecond: null,
      serviceTier: null,
      usageStatus: "partial",
      isLive: false,
      turnCount: 1,
    });

    // Omitted cache telemetry on turn 2 must NOT yield a fabricated 50% hit rate.
    expect(map.get(mixedCacheUnknownRun)).toEqual({
      runId: mixedCacheUnknownRun,
      totalTokens: 220,
      totalInputTokens: 200,
      uncachedInputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      outputTokens: 20,
      reasoningTokens: null,
      cacheHitRate: null,
      durationMs: null,
      outputTokensPerSecond: null,
      serviceTier: null,
      usageStatus: "complete",
      isLive: false,
      turnCount: 2,
    });

    // Explicit cachedInputTokens: 0 on turn 2 yields an exact 50% hit rate.
    expect(map.get(mixedCacheExplicitZeroRun)).toEqual({
      runId: mixedCacheExplicitZeroRun,
      totalTokens: 220,
      totalInputTokens: 200,
      uncachedInputTokens: null,
      cacheReadTokens: 100,
      cacheWriteTokens: null,
      outputTokens: 20,
      reasoningTokens: null,
      cacheHitRate: 0.5,
      durationMs: null,
      outputTokensPerSecond: null,
      serviceTier: null,
      usageStatus: "complete",
      isLive: false,
      turnCount: 2,
    });

    // Signature must differentiate null (unreported) from explicit 0.
    const partialSig = turnTokenUsageMapSignature(
      new Map([[partialOnlyInputRun, map.get(partialOnlyInputRun)!]]),
    );
    const zeroSig = turnTokenUsageMapSignature(
      new Map([[partialOnlyInputRun, { ...map.get(partialOnlyInputRun)!, outputTokens: 0 }]]),
    );
    expect(partialSig).not.toBe(zeroSig);
  });

  it("falls back to rootNodeId when runAttemptId is null and drops certain breakdown fields when another turn is unavailable", () => {
    const runId = RunId.make("run-fallback");
    const explicitZeroCacheRunId = RunId.make("run-explicit-zero-cache");
    const map = deriveTurnTokenBadgesByRunId({
      runs: [
        makeRun("run-fallback", {
          rootNodeId: NodeId.make("root-node-fb"),
          activeAttemptId: null,
        }),
        makeRun("run-explicit-zero-cache", {
          rootNodeId: NodeId.make("root-node-zc"),
          activeAttemptId: null,
        }),
      ],
      providerTurns: [
        makeTurn("pt-fb-1", {
          nodeId: NodeId.make("root-node-fb"),
          runAttemptId: null,
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 2_000,
            cachedInputTokens: 0,
            outputTokens: 500,
          },
        }),
        makeTurn("pt-fb-2", {
          nodeId: NodeId.make("root-node-fb"),
          runAttemptId: null,
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "unavailable",
            hasSubagents: false,
          },
        }),
        makeTurn("pt-zc-1", {
          nodeId: NodeId.make("root-node-zc"),
          runAttemptId: null,
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 2_000,
            cachedInputTokens: 0,
            outputTokens: 500,
          },
        }),
      ],
    });

    // Turn 2 is unavailable, so run-wide breakdown counters stay null rather than claiming turn 2 used 0.
    expect(map.get(runId)).toEqual({
      runId,
      totalInputTokens: null,
      uncachedInputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      totalTokens: 2_500,
      cacheHitRate: null,
      durationMs: null,
      outputTokensPerSecond: null,
      serviceTier: null,
      usageStatus: "partial",
      isLive: false,
      turnCount: 1,
    });

    // Single complete turn with explicit cachedInputTokens: 0 yields 0% rather than null.
    expect(map.get(explicitZeroCacheRunId)).toEqual({
      runId: explicitZeroCacheRunId,
      totalInputTokens: 2_000,
      uncachedInputTokens: null,
      cacheReadTokens: 0,
      cacheWriteTokens: null,
      outputTokens: 500,
      reasoningTokens: null,
      totalTokens: 2_500,
      cacheHitRate: 0,
      durationMs: null,
      outputTokensPerSecond: null,
      serviceTier: null,
      usageStatus: "complete",
      isLive: false,
      turnCount: 1,
    });
  });

  it("computes and formats per-turn output tokens/s while suppressing short, zero-output, or live runs", () => {
    expect(MIN_SPEED_DURATION_MS).toBe(1_000);
    expect(computeOutputTokensPerSecond(420, 5_000)).toBeCloseTo(84, 6);
    expect(computeOutputTokensPerSecond(500, 999)).toBeNull();
    expect(computeOutputTokensPerSecond(0, 5_000)).toBeNull();
    expect(computeOutputTokensPerSecond(null, 5_000)).toBeNull();
    expect(computeOutputTokensPerSecond(100, null)).toBeNull();

    expect(formatTokensPerSecond(null)).toBeNull();
    expect(formatTokensPerSecond(0)).toBeNull();
    expect(formatTokensPerSecond(-5)).toBeNull();
    expect(formatTokensPerSecond(8.54)).toBe("8.5 tok/s");
    expect(formatTokensPerSecond(9.94)).toBe("9.9 tok/s");
    expect(formatTokensPerSecond(9.95)).toBe("10 tok/s");
    expect(formatTokensPerSecond(84.4)).toBe("84 tok/s");
    expect(formatTokensPerSecond(999.4)).toBe("999 tok/s");
    expect(formatTokensPerSecond(999.5)).toBe("1k tok/s");
    expect(formatTokensPerSecond(1_240)).toBe("1.2k tok/s");

    const dt = (iso: string) => DateTime.makeUnsafe(iso);
    const settledRunId = RunId.make("run-speed-settled");
    const legacyNoTierRunId = RunId.make("run-speed-legacy-no-tier");
    const shortRunId = RunId.make("run-speed-short");
    const liveRunId = RunId.make("run-speed-live");
    const fallbackRunTimingId = RunId.make("run-speed-fallback");

    const map = deriveTurnTokenBadgesByRunId({
      runs: [
        makeRun("run-speed-settled", {
          // Saved selection is default, while the actual wire tier on the turn was ultrafast (Boost).
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.2-sol",
            options: [{ id: "serviceTier", value: "default" }],
          },
        }),
        makeRun("run-speed-legacy-no-tier", {
          // Historical turn with saved selection but no recorded wire serviceTier must NOT infer default.
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.2-sol",
            options: [{ id: "serviceTier", value: "default" }],
          },
        }),
        makeRun("run-speed-short"),
        makeRun("run-speed-live", { status: "running" }),
        makeRun("run-speed-fallback", {
          startedAt: dt("2026-12-01T10:00:00.000Z"),
          workStartedAt: dt("2026-12-01T10:00:02.000Z"),
          completedAt: dt("2026-12-01T10:00:12.000Z"),
        }),
      ],
      attempts: [
        makeAttempt("attempt-run-speed-settled", "run-speed-settled"),
        makeAttempt("attempt-run-speed-legacy-no-tier", "run-speed-legacy-no-tier"),
        makeAttempt("attempt-run-speed-short", "run-speed-short"),
        makeAttempt("attempt-run-speed-live", "run-speed-live"),
        makeAttempt("attempt-run-speed-fallback", "run-speed-fallback"),
      ],
      providerTurns: [
        // 500 output tokens (including 200 reasoning) in 5s -> 100 tok/s (never includes 10,000 input tokens).
        makeTurn("pt-speed-settled", {
          runAttemptId: RunAttemptId.make("attempt-run-speed-settled"),
          startedAt: dt("2026-12-01T10:00:00.000Z"),
          completedAt: dt("2026-12-01T10:00:05.000Z"),
          serviceTier: "ultrafast",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 10_000,
            cachedInputTokens: 8_000,
            outputTokens: 500,
            reasoningTokens: 200,
          },
        }),
        // Historical turn with no recorded serviceTier -> summary.serviceTier stays null.
        makeTurn("pt-speed-legacy-no-tier", {
          runAttemptId: RunAttemptId.make("attempt-run-speed-legacy-no-tier"),
          startedAt: dt("2026-12-01T10:00:00.000Z"),
          completedAt: dt("2026-12-01T10:00:05.000Z"),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 2_000,
            outputTokens: 400,
          },
        }),
        // 500ms (< 1s threshold) -> speed suppressed.
        makeTurn("pt-speed-short", {
          runAttemptId: RunAttemptId.make("attempt-run-speed-short"),
          startedAt: dt("2026-12-01T10:00:00.000Z"),
          completedAt: dt("2026-12-01T10:00:00.500Z"),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 1_000,
            outputTokens: 500,
          },
        }),
        // Live run -> durationMs and outputTokensPerSecond stay null.
        makeTurn("pt-speed-live", {
          runAttemptId: RunAttemptId.make("attempt-run-speed-live"),
          status: "running",
          startedAt: dt("2026-12-01T10:00:00.000Z"),
          completedAt: dt("2026-12-01T10:00:05.000Z"),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "partial",
            hasSubagents: false,
            inputTokens: 1_000,
            outputTokens: 500,
          },
        }),
        // Turn without timestamps falls back to run workStartedAt -> completedAt (10s).
        makeTurn("pt-speed-fallback", {
          runAttemptId: RunAttemptId.make("attempt-run-speed-fallback"),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 2_000,
            outputTokens: 850,
          },
        }),
      ],
    });

    expect(map.get(settledRunId)?.durationMs).toBe(5_000);
    expect(map.get(settledRunId)?.outputTokensPerSecond).toBeCloseTo(100, 6);
    expect(map.get(settledRunId)?.serviceTier).toBe("ultrafast");

    expect(map.get(legacyNoTierRunId)?.serviceTier).toBeNull();
    expect(map.get(legacyNoTierRunId)?.outputTokensPerSecond).toBeCloseTo(80, 6);

    expect(map.get(shortRunId)?.durationMs).toBe(500);
    expect(map.get(shortRunId)?.outputTokensPerSecond).toBeNull();

    expect(map.get(liveRunId)?.durationMs).toBeNull();
    expect(map.get(liveRunId)?.outputTokensPerSecond).toBeNull();

    expect(map.get(fallbackRunTimingId)?.durationMs).toBe(10_000);
    expect(map.get(fallbackRunTimingId)?.outputTokensPerSecond).toBeCloseTo(85, 6);

    // Signature reflects durationMs / speed / serviceTier changes.
    const settled = map.get(settledRunId)!;
    const baseSig = turnTokenUsageMapSignature(new Map([[settledRunId, settled]]));
    const tierChangedSig = turnTokenUsageMapSignature(
      new Map([[settledRunId, { ...settled, serviceTier: "default" }]]),
    );
    expect(baseSig).not.toBe(tierChangedSig);
  });

  it("computes per-turn outputTokensPerSecond only for completed runs/turns, returning null for interrupted/failed/cancelled", () => {
    const dt = (iso: string) => DateTime.makeUnsafe(iso);
    const completedRunId = RunId.make("run-status-completed");
    const interruptedRunId = RunId.make("run-status-interrupted");
    const failedRunId = RunId.make("run-status-failed");
    const cancelledRunId = RunId.make("run-status-cancelled");
    const mixedStatusRunId = RunId.make("run-status-mixed-turn");

    const usage840: TurnTokenUsage = {
      usageScope: "main_agent",
      usageStatus: "complete",
      hasSubagents: false,
      inputTokens: 4_000,
      outputTokens: 840,
    };

    const map = deriveTurnTokenBadgesByRunId({
      runs: [
        makeRun("run-status-completed", { status: "completed" }),
        makeRun("run-status-interrupted", { status: "interrupted" }),
        makeRun("run-status-failed", { status: "failed" }),
        makeRun("run-status-cancelled", { status: "cancelled" }),
        makeRun("run-status-mixed-turn", { status: "completed" }),
      ],
      attempts: [
        makeAttempt("attempt-status-completed", "run-status-completed"),
        makeAttempt("attempt-status-interrupted", "run-status-interrupted"),
        makeAttempt("attempt-status-failed", "run-status-failed"),
        makeAttempt("attempt-status-cancelled", "run-status-cancelled"),
        makeAttempt("attempt-status-mixed-turn", "run-status-mixed-turn"),
      ],
      providerTurns: [
        makeTurn("pt-status-completed", {
          runAttemptId: RunAttemptId.make("attempt-status-completed"),
          status: "completed",
          startedAt: dt("2026-12-01T10:00:00.000Z"),
          completedAt: dt("2026-12-01T10:00:10.000Z"),
          turnTokenUsage: usage840,
        }),
        makeTurn("pt-status-interrupted", {
          runAttemptId: RunAttemptId.make("attempt-status-interrupted"),
          status: "interrupted",
          startedAt: dt("2026-12-01T10:00:00.000Z"),
          completedAt: dt("2026-12-01T10:00:10.000Z"),
          turnTokenUsage: usage840,
        }),
        makeTurn("pt-status-failed", {
          runAttemptId: RunAttemptId.make("attempt-status-failed"),
          status: "failed",
          startedAt: dt("2026-12-01T10:00:00.000Z"),
          completedAt: dt("2026-12-01T10:00:10.000Z"),
          turnTokenUsage: usage840,
        }),
        makeTurn("pt-status-cancelled", {
          runAttemptId: RunAttemptId.make("attempt-status-cancelled"),
          status: "cancelled",
          startedAt: dt("2026-12-01T10:00:00.000Z"),
          completedAt: dt("2026-12-01T10:00:10.000Z"),
          turnTokenUsage: usage840,
        }),
        makeTurn("pt-status-mixed-turn", {
          runAttemptId: RunAttemptId.make("attempt-status-mixed-turn"),
          status: "interrupted",
          startedAt: dt("2026-12-01T10:00:00.000Z"),
          completedAt: dt("2026-12-01T10:00:10.000Z"),
          turnTokenUsage: usage840,
        }),
      ],
    });

    expect(map.get(completedRunId)?.outputTokensPerSecond).toBeCloseTo(84, 6);
    expect(map.get(interruptedRunId)?.outputTokensPerSecond).toBeNull();
    expect(map.get(failedRunId)?.outputTokensPerSecond).toBeNull();
    expect(map.get(cancelledRunId)?.outputTokensPerSecond).toBeNull();
    expect(map.get(mixedStatusRunId)?.outputTokensPerSecond).toBeNull();
  });
});
