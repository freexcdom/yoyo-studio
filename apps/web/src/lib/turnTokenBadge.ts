import type {
  NodeId,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  TurnTokenUsage,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export const MIN_SPEED_DURATION_MS = 1_000;

export interface NormalizedTurnTokenCounts {
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalInputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly hasInputTokens: boolean;
  readonly hasOutputTokens: boolean;
  readonly hasCacheReadMetric: boolean;
  readonly hasCacheWriteMetric: boolean;
  readonly hasReasoningMetric: boolean;
}

export interface TurnTokenBadgeSummary {
  readonly runId: RunId;
  readonly totalTokens: number;
  /** Exact input total when every delivered root turn reported `inputTokens`; otherwise null. */
  readonly totalInputTokens: number | null;
  /** Exact uncached input when input, cache read, and cache write were all reported; otherwise null. */
  readonly uncachedInputTokens: number | null;
  /** Exact cache reads when every delivered root turn reported `cachedInputTokens`; otherwise null. */
  readonly cacheReadTokens: number | null;
  /** Exact cache writes when every delivered root turn reported `cacheCreationTokens`; otherwise null. */
  readonly cacheWriteTokens: number | null;
  /** Exact output total when every delivered root turn reported `outputTokens`; otherwise null. */
  readonly outputTokens: number | null;
  /** Exact reasoning subset when every delivered root turn reported `reasoningTokens`; otherwise null. */
  readonly reasoningTokens: number | null;
  /** Ratio in [0, 1] when `totalInputTokens > 0` and `cacheReadTokens !== null`; otherwise null. */
  readonly cacheHitRate: number | null;
  /** End-to-end settled turn duration in ms (includes thinking & tool wait); null while live or unavailable. */
  readonly durationMs: number | null;
  /** Effective end-to-end output throughput (outputTokens / durationSec) only for completed turns >= 1s; otherwise null. */
  readonly outputTokensPerSecond: number | null;
  /** Actual wire speed tier reported on the provider turn (never inferred from saved modelSelection); null when unrecorded. */
  readonly serviceTier: string | null;
  readonly usageStatus: "complete" | "partial";
  readonly isLive: boolean;
  readonly turnCount: number;
}

export type TurnTokenBadgeRunInput = Pick<
  OrchestrationV2Run,
  "id" | "status" | "rootNodeId" | "activeAttemptId"
> &
  Partial<
    Pick<OrchestrationV2Run, "startedAt" | "workStartedAt" | "completedAt" | "modelSelection">
  >;

export type TurnTokenBadgeAttemptInput = Pick<
  OrchestrationV2RunAttempt,
  "id" | "runId" | "providerTurnId"
>;

export type TurnTokenBadgeNodeInput = Pick<
  OrchestrationV2ExecutionNode,
  "id" | "runId" | "kind" | "countsForRun"
>;

export type TurnTokenBadgeProviderTurnInput = Pick<
  OrchestrationV2ProviderTurn,
  "id" | "nodeId" | "runAttemptId" | "status" | "turnTokenUsage" | "promptDropped"
> &
  Partial<Pick<OrchestrationV2ProviderTurn, "startedAt" | "completedAt" | "serviceTier">> & {
    readonly durationMs?: number | null | undefined;
  };

export interface DeriveTurnTokenBadgesInput {
  readonly runs?: ReadonlyArray<TurnTokenBadgeRunInput> | undefined;
  readonly attempts?: ReadonlyArray<TurnTokenBadgeAttemptInput> | undefined;
  readonly nodes?: ReadonlyArray<TurnTokenBadgeNodeInput> | undefined;
  readonly providerTurns?: ReadonlyArray<TurnTokenBadgeProviderTurnInput> | undefined;
}

export const EMPTY_TURN_TOKEN_USAGE_BY_RUN_ID: ReadonlyMap<RunId, TurnTokenBadgeSummary> =
  new Map();

function nonNegativeInt(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function isReportedCount(value: number | null | undefined): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isActiveRunStatus(status: OrchestrationV2Run["status"]): boolean {
  return (
    status === "preparing" || status === "starting" || status === "running" || status === "waiting"
  );
}

function isActiveProviderTurnStatus(status: OrchestrationV2ProviderTurn["status"]): boolean {
  return status === "pending" || status === "running";
}

function toTimestampMs(value: DateTime.DateTime | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const epoch = DateTime.toEpochMillis(value);
  return Number.isFinite(epoch) ? epoch : null;
}

function resolveTurnDurationMs(turn: TurnTokenBadgeProviderTurnInput): number | null {
  if (
    typeof turn.durationMs === "number" &&
    Number.isFinite(turn.durationMs) &&
    turn.durationMs >= 0
  ) {
    return Math.round(turn.durationMs);
  }
  const startMs = toTimestampMs(turn.startedAt);
  const endMs = toTimestampMs(turn.completedAt);
  if (startMs !== null && endMs !== null && endMs >= startMs) {
    return endMs - startMs;
  }
  return null;
}

function resolveRunDurationMs(run: TurnTokenBadgeRunInput | undefined): number | null {
  if (!run) return null;
  const startMs = toTimestampMs(run.workStartedAt ?? run.startedAt);
  const endMs = toTimestampMs(run.completedAt);
  if (startMs !== null && endMs !== null && endMs >= startMs) {
    return endMs - startMs;
  }
  return null;
}

/**
 * Computes effective end-to-end output throughput (tok/s) strictly from output tokens
 * (which already include reasoning tokens and never include input/cache tokens).
 * Returns `null` when duration is below `MIN_SPEED_DURATION_MS` (1s) or output is <= 0.
 */
export function computeOutputTokensPerSecond(
  outputTokens: number | null | undefined,
  durationMs: number | null | undefined,
): number | null {
  if (
    typeof outputTokens !== "number" ||
    !Number.isFinite(outputTokens) ||
    outputTokens <= 0 ||
    typeof durationMs !== "number" ||
    !Number.isFinite(durationMs) ||
    durationMs < MIN_SPEED_DURATION_MS
  ) {
    return null;
  }
  return outputTokens / (durationMs / 1_000);
}

/**
 * Formats an output throughput value for compact badges and tooltips:
 * `8.5 tok/s`, `84 tok/s`, `1.2k tok/s`. Returns `null` for non-positive or invalid inputs.
 */
export function formatTokensPerSecond(tps: number | null | undefined): string | null {
  if (typeof tps !== "number" || !Number.isFinite(tps) || tps <= 0) {
    return null;
  }
  if (tps < 9.95) {
    return `${tps.toFixed(1)} tok/s`;
  }
  const rounded = Math.round(tps);
  if (rounded < 1_000) {
    return `${rounded} tok/s`;
  }
  const k = tps / 1_000;
  const kRounded = k >= 100 ? Math.round(k) : Number(k.toFixed(1));
  return `${kRounded}k tok/s`;
}

/**
 * Normalizes one authoritative per-turn `TurnTokenUsage` payload.
 * Contract: `inputTokens` includes cache reads and writes; `outputTokens` includes `reasoningTokens`.
 */
export function normalizeTurnTokenUsage(
  usage: TurnTokenUsage | null | undefined,
): NormalizedTurnTokenCounts | null {
  if (usage == null || usage.usageStatus === "unavailable" || usage.localCommand === true) {
    return null;
  }
  const hasInputTokens = isReportedCount(usage.inputTokens);
  const hasOutputTokens = isReportedCount(usage.outputTokens);
  const hasCacheReadMetric = isReportedCount(usage.cachedInputTokens);
  const hasCacheWriteMetric = isReportedCount(usage.cacheCreationTokens);
  const hasReasoningMetric = isReportedCount(usage.reasoningTokens);

  const cacheReadTokens = nonNegativeInt(usage.cachedInputTokens);
  const cacheWriteTokens = nonNegativeInt(usage.cacheCreationTokens);
  const reportedInput = nonNegativeInt(usage.inputTokens);
  const totalInputTokens = Math.max(reportedInput, cacheReadTokens + cacheWriteTokens);
  const uncachedInputTokens = Math.max(0, totalInputTokens - cacheReadTokens - cacheWriteTokens);
  const outputTokens = nonNegativeInt(usage.outputTokens);
  const reasoningTokens = hasOutputTokens
    ? Math.min(nonNegativeInt(usage.reasoningTokens), outputTokens)
    : nonNegativeInt(usage.reasoningTokens);
  return {
    uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalInputTokens,
    outputTokens,
    reasoningTokens,
    totalTokens: totalInputTokens + outputTokens,
    hasInputTokens,
    hasOutputTokens,
    hasCacheReadMetric,
    hasCacheWriteMetric,
    hasReasoningMetric,
  };
}

interface MutableRunTokenAccumulator {
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  allTurnsReportedInput: boolean;
  allTurnsReportedOutput: boolean;
  allTurnsReportedCacheRead: boolean;
  allTurnsReportedCacheWrite: boolean;
  allTurnsReportedReasoning: boolean;
  allTurnsComplete: boolean;
  allMeasuredTurnsCompleted: boolean;
  allMeasuredTurnsHaveDuration: boolean;
  measuredTurnsDurationMs: number;
  serviceTier: string | null;
  hasActiveTurn: boolean;
  measuredTurnCount: number;
}

/**
 * Builds an O(1) lookup map from `RunId` to true per-run token consumption.
 * Strictly reads `providerTurn.turnTokenUsage` (never context-window `tokenUsage`
 * or thread-level `contextUsage` snapshots) so cumulative context is never misreported
 * as single-turn usage, and preserves unreported breakdown fields as `null`.
 */
export function deriveTurnTokenBadgesByRunId(
  input: DeriveTurnTokenBadgesInput,
): ReadonlyMap<RunId, TurnTokenBadgeSummary> {
  const providerTurns = input.providerTurns;
  if (!providerTurns || providerTurns.length === 0) {
    return EMPTY_TURN_TOKEN_USAGE_BY_RUN_ID;
  }

  const runs = input.runs ?? [];
  const attempts = input.attempts ?? [];
  const nodes = input.nodes ?? [];

  const rolledBackRunIds = new Set<RunId>();
  const activeRunIds = new Set<RunId>();
  const runById = new Map<RunId, TurnTokenBadgeRunInput>();
  const runIdByRootNodeId = new Map<NodeId, RunId>();
  const runIdByActiveAttemptId = new Map<RunAttemptId, RunId>();
  for (const run of runs) {
    if (run.status === "rolled_back") {
      rolledBackRunIds.add(run.id);
      continue;
    }
    runById.set(run.id, run);
    if (isActiveRunStatus(run.status)) {
      activeRunIds.add(run.id);
    }
    if (run.rootNodeId !== null) {
      runIdByRootNodeId.set(run.rootNodeId, run.id);
    }
    if (run.activeAttemptId !== null) {
      runIdByActiveAttemptId.set(run.activeAttemptId, run.id);
    }
  }

  const runIdByAttemptId = new Map<RunAttemptId, RunId>(runIdByActiveAttemptId);
  const runIdByAttemptProviderTurnId = new Map<ProviderTurnId, RunId>();
  for (const attempt of attempts) {
    runIdByAttemptId.set(attempt.id, attempt.runId);
    if (attempt.providerTurnId !== null) {
      runIdByAttemptProviderTurnId.set(attempt.providerTurnId, attempt.runId);
    }
  }

  const rootTurnRunIdByNodeId = new Map<NodeId, RunId>();
  for (const node of nodes) {
    if (node.runId !== null && node.kind === "root_turn" && node.countsForRun) {
      rootTurnRunIdByNodeId.set(node.id, node.runId);
    }
  }

  // Deduplicate replayed provider turns by id, keeping the latest record.
  const latestTurnById = new Map<ProviderTurnId, TurnTokenBadgeProviderTurnInput>();
  for (const turn of providerTurns) {
    latestTurnById.set(turn.id, turn);
  }

  const resolveRunId = (turn: TurnTokenBadgeProviderTurnInput): RunId | null => {
    if (turn.runAttemptId !== null) {
      const attemptRunId = runIdByAttemptId.get(turn.runAttemptId);
      if (attemptRunId !== undefined) return attemptRunId;
    }
    const directTurnRunId = runIdByAttemptProviderTurnId.get(turn.id);
    if (directTurnRunId !== undefined) return directTurnRunId;
    // Only fall back to node ownership when the turn is not attached to a native subagent node.
    if (turn.runAttemptId === null) {
      const rootNodeRunId = runIdByRootNodeId.get(turn.nodeId);
      if (rootNodeRunId !== undefined) return rootNodeRunId;
      const nodeRunId = rootTurnRunIdByNodeId.get(turn.nodeId);
      if (nodeRunId !== undefined) return nodeRunId;
    }
    return null;
  };

  const accumulators = new Map<RunId, MutableRunTokenAccumulator>();
  for (const turn of latestTurnById.values()) {
    if (turn.promptDropped === true || turn.turnTokenUsage?.localCommand === true) {
      continue;
    }
    const runId = resolveRunId(turn);
    if (runId === null || rolledBackRunIds.has(runId)) {
      continue;
    }
    let acc = accumulators.get(runId);
    if (acc === undefined) {
      acc = {
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalInputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        allTurnsReportedInput: true,
        allTurnsReportedOutput: true,
        allTurnsReportedCacheRead: true,
        allTurnsReportedCacheWrite: true,
        allTurnsReportedReasoning: true,
        allTurnsComplete: true,
        allMeasuredTurnsCompleted: true,
        allMeasuredTurnsHaveDuration: true,
        measuredTurnsDurationMs: 0,
        serviceTier: null,
        hasActiveTurn: false,
        measuredTurnCount: 0,
      };
      accumulators.set(runId, acc);
    }

    if (typeof turn.serviceTier === "string" && turn.serviceTier.trim().length > 0) {
      acc.serviceTier = turn.serviceTier.trim();
    }

    if (isActiveProviderTurnStatus(turn.status)) {
      acc.hasActiveTurn = true;
    }

    const normalized = normalizeTurnTokenUsage(turn.turnTokenUsage);
    if (normalized === null) {
      acc.allTurnsComplete = false;
      acc.allMeasuredTurnsCompleted = false;
      acc.allTurnsReportedInput = false;
      acc.allTurnsReportedOutput = false;
      acc.allTurnsReportedCacheRead = false;
      acc.allTurnsReportedCacheWrite = false;
      acc.allTurnsReportedReasoning = false;
      acc.allMeasuredTurnsHaveDuration = false;
      continue;
    }

    if (turn.turnTokenUsage?.usageStatus !== "complete") {
      acc.allTurnsComplete = false;
    }
    acc.allTurnsReportedInput &&= normalized.hasInputTokens;
    acc.allTurnsReportedOutput &&= normalized.hasOutputTokens;
    acc.allTurnsReportedCacheRead &&= normalized.hasCacheReadMetric;
    acc.allTurnsReportedCacheWrite &&= normalized.hasCacheWriteMetric;
    acc.allTurnsReportedReasoning &&= normalized.hasReasoningMetric;

    acc.uncachedInputTokens += normalized.uncachedInputTokens;
    acc.cacheReadTokens += normalized.cacheReadTokens;
    acc.cacheWriteTokens += normalized.cacheWriteTokens;
    acc.totalInputTokens += normalized.totalInputTokens;
    acc.outputTokens += normalized.outputTokens;
    acc.reasoningTokens += normalized.reasoningTokens;
    if (normalized.totalTokens > 0) {
      acc.measuredTurnCount += 1;
      acc.allMeasuredTurnsCompleted &&= turn.status === "completed";
      const turnDurationMs = resolveTurnDurationMs(turn);
      if (turnDurationMs !== null) {
        acc.measuredTurnsDurationMs += turnDurationMs;
      } else {
        acc.allMeasuredTurnsHaveDuration = false;
      }
    }
  }

  if (accumulators.size === 0) {
    return EMPTY_TURN_TOKEN_USAGE_BY_RUN_ID;
  }

  const summaries = new Map<RunId, TurnTokenBadgeSummary>();
  for (const [runId, acc] of accumulators) {
    const totalTokens = acc.totalInputTokens + acc.outputTokens;
    if (totalTokens <= 0) {
      continue;
    }
    const isLive = activeRunIds.has(runId) || acc.hasActiveTurn;
    const totalInputTokens = acc.allTurnsReportedInput ? acc.totalInputTokens : null;
    const outputTokens = acc.allTurnsReportedOutput ? acc.outputTokens : null;
    const cacheReadTokens = acc.allTurnsReportedCacheRead ? acc.cacheReadTokens : null;
    const cacheWriteTokens = acc.allTurnsReportedCacheWrite ? acc.cacheWriteTokens : null;
    const reasoningTokens =
      acc.allTurnsReportedReasoning && acc.allTurnsReportedOutput ? acc.reasoningTokens : null;
    const uncachedInputTokens =
      totalInputTokens !== null && cacheReadTokens !== null && cacheWriteTokens !== null
        ? acc.uncachedInputTokens
        : null;
    const cacheHitRate =
      totalInputTokens !== null && totalInputTokens > 0 && cacheReadTokens !== null
        ? cacheReadTokens / totalInputTokens
        : null;
    const run = runById.get(runId);
    const isCompletedRun =
      !isLive && (run === undefined || run.status === "completed") && acc.allMeasuredTurnsCompleted;
    const durationMs = isLive
      ? null
      : acc.measuredTurnCount > 0 &&
          acc.allMeasuredTurnsHaveDuration &&
          acc.measuredTurnsDurationMs > 0
        ? acc.measuredTurnsDurationMs
        : resolveRunDurationMs(run);
    const outputTokensPerSecond = isCompletedRun
      ? computeOutputTokensPerSecond(outputTokens, durationMs)
      : null;
    // Never fall back to run.modelSelection: temporary Boost overrides can elevate the actual wire
    // tier above the saved selection, so unrecorded turns omit serviceTier rather than misreporting.
    const serviceTier = acc.serviceTier;
    summaries.set(runId, {
      runId,
      totalTokens,
      totalInputTokens,
      uncachedInputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens,
      cacheHitRate,
      durationMs,
      outputTokensPerSecond,
      serviceTier,
      usageStatus: acc.allTurnsComplete && !isLive ? "complete" : "partial",
      isLive,
      turnCount: acc.measuredTurnCount,
    });
  }

  return summaries.size === 0 ? EMPTY_TURN_TOKEN_USAGE_BY_RUN_ID : summaries;
}

function formatOptionalNumberSignature(value: number | null): string {
  return value === null ? "" : String(value);
}

export function turnTokenUsageMapSignature(map: ReadonlyMap<RunId, TurnTokenBadgeSummary>): string {
  if (map.size === 0) return "";
  const parts: string[] = [];
  for (const [runId, summary] of map) {
    parts.push(
      `${runId}:${summary.totalTokens}:${formatOptionalNumberSignature(summary.totalInputTokens)}:${formatOptionalNumberSignature(summary.uncachedInputTokens)}:${formatOptionalNumberSignature(summary.cacheReadTokens)}:${formatOptionalNumberSignature(summary.cacheWriteTokens)}:${formatOptionalNumberSignature(summary.outputTokens)}:${formatOptionalNumberSignature(summary.reasoningTokens)}:${summary.cacheHitRate === null ? "" : summary.cacheHitRate.toFixed(4)}:${formatOptionalNumberSignature(summary.durationMs)}:${summary.outputTokensPerSecond === null ? "" : summary.outputTokensPerSecond.toFixed(2)}:${summary.serviceTier ?? ""}:${summary.usageStatus}:${summary.isLive ? 1 : 0}:${summary.turnCount}`,
    );
  }
  return parts.join("|");
}

/**
 * Formats a token count compactly for inline timeline badges and tooltip rows:
 * `856`, `1k`, `12.4k`, `125k`, `1M`, `1.2M`, `1.2B`.
 */
export function formatCompactTurnTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  const safe = Math.round(tokens);
  if (safe < 1_000) return String(safe);
  if (safe < 1_000_000) {
    const k = safe / 1_000;
    const rounded = k >= 100 ? Math.round(k) : Number(k.toFixed(1));
    if (rounded >= 1_000) return "1M";
    return `${rounded}k`;
  }
  if (safe < 1_000_000_000) {
    const m = safe / 1_000_000;
    const rounded = m >= 100 ? Math.round(m) : Number(m.toFixed(1));
    if (rounded >= 1_000) return "1B";
    return `${rounded}M`;
  }
  const b = safe / 1_000_000_000;
  const rounded = b >= 100 ? Math.round(b) : Number(b.toFixed(1));
  return `${rounded}B`;
}
