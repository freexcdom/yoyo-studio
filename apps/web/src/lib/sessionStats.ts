import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  UsageModelPriceOverride,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../i18n/messages";
import {
  computeOutputTokensPerSecond,
  MIN_SPEED_DURATION_MS,
  normalizeTurnTokenUsage,
} from "./turnTokenBadge";

/** Published USD per 1M tokens for common coding models; user overrides always win. */
export interface SessionModelRatePerMillion {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
}

const REFERENCE_MODEL_RATES_PER_MILLION: Readonly<Record<string, SessionModelRatePerMillion>> = {
  // OpenAI / Codex
  "gpt-6.3-astra": { input: 8, cacheRead: 0.4, cacheWrite: 10, output: 40 },
  "gpt-6.2-sol": { input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 10 },
  "gpt-6.2-astra": { input: 8, cacheRead: 0.4, cacheWrite: 10, output: 40 },
  "gpt-5.4": { input: 2.5, cacheRead: 0.25, cacheWrite: 2.5, output: 15 },
  "gpt-5.3-codex": { input: 1.75, cacheRead: 0.175, cacheWrite: 1.75, output: 14 },
  "gpt-5.2-codex": { input: 1.75, cacheRead: 0.175, cacheWrite: 1.75, output: 14 },
  "gpt-5.2": { input: 1.75, cacheRead: 0.175, cacheWrite: 1.75, output: 14 },
  "gpt-5.1-codex": { input: 1.25, cacheRead: 0.125, cacheWrite: 1.25, output: 10 },
  "gpt-5": { input: 1.25, cacheRead: 0.125, cacheWrite: 1.25, output: 10 },
  "gpt-5-mini": { input: 0.25, cacheRead: 0.025, cacheWrite: 0.25, output: 2 },
  "gpt-4.1": { input: 2, cacheRead: 0.5, cacheWrite: 2, output: 8 },
  "gpt-4o": { input: 2.5, cacheRead: 1.25, cacheWrite: 2.5, output: 10 },
  o3: { input: 2, cacheRead: 0.5, cacheWrite: 2, output: 8 },
  "o4-mini": { input: 1.1, cacheRead: 0.275, cacheWrite: 1.1, output: 4.4 },
  // Anthropic / Claude
  "claude-opus-5-6": { input: 4, cacheRead: 0.2, cacheWrite: 5, output: 20 },
  "claude-sonnet-5-6": { input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 10 },
  "claude-opus-5-5": { input: 15, cacheRead: 1.5, cacheWrite: 18.75, output: 75 },
  "claude-sonnet-5-5": { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 },
  "claude-opus-4-6": { input: 15, cacheRead: 1.5, cacheWrite: 18.75, output: 75 },
  "claude-opus-4-5": { input: 15, cacheRead: 1.5, cacheWrite: 18.75, output: 75 },
  "claude-opus-4-1": { input: 15, cacheRead: 1.5, cacheWrite: 18.75, output: 75 },
  "claude-sonnet-4-6": { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 },
  "claude-sonnet-4-5": { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 },
  "claude-sonnet-4": { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 },
  "claude-haiku-4-5": { input: 0.8, cacheRead: 0.08, cacheWrite: 1, output: 4 },
  "claude-3-7-sonnet": { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 },
  // Google / Gemini / Antigravity
  "gemini-4-neon": { input: 3, cacheRead: 0.15, cacheWrite: 3, output: 15 },
  "gemini-4-helium": { input: 1.5, cacheRead: 0.075, cacheWrite: 1.5, output: 7.5 },
  "gemini-helium": { input: 1.5, cacheRead: 0.075, cacheWrite: 1.5, output: 7.5 },
  "gemini-4-hydrogen": { input: 1.5, cacheRead: 0.075, cacheWrite: 1.5, output: 7.5 },
  "gemini-4-carbon": { input: 4, cacheRead: 0.2, cacheWrite: 4, output: 20 },
  "gemini-4-argon": { input: 4, cacheRead: 0.2, cacheWrite: 4, output: 20 },
  "gemini-3.8-flash": { input: 0.3, cacheRead: 0.03, cacheWrite: 0.3, output: 2.5 },
  "gemini-3.1-pro": { input: 2, cacheRead: 0.2, cacheWrite: 2, output: 12 },
  "gemini-2.5-pro": { input: 1.25, cacheRead: 0.3125, cacheWrite: 1.25, output: 10 },
  "gemini-2.5-flash": { input: 0.3, cacheRead: 0.075, cacheWrite: 0.3, output: 2.5 },
  // DeepSeek & xAI
  "deepseek-r1": { input: 0.55, cacheRead: 0.14, cacheWrite: 0.55, output: 2.19 },
  "deepseek-v3": { input: 0.27, cacheRead: 0.07, cacheWrite: 0.27, output: 1.1 },
  "grok-4": { input: 3, cacheRead: 0.75, cacheWrite: 3, output: 15 },
  "grok-3": { input: 3, cacheRead: 0.75, cacheWrite: 3, output: 15 },
};

export type SessionPricingStatus = "complete" | "partial" | "unavailable" | "empty";

export interface SessionModelBreakdown {
  readonly model: string;
  readonly efforts?: readonly string[];
  readonly turnCount: number;
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly totalInputTokens: number;
  readonly totalTokens: number;
  readonly cacheHitRate: number | null;
  readonly priced: boolean;
  readonly estimatedCostUsd: number | null;
  readonly estimatedCacheSavingsUsd: number | null;
}

export interface ThreadSessionStats {
  readonly turnCount: number;
  readonly settledDurationMs: number;
  readonly activeTurnStartedAtMs: number | null;
  readonly isRunning: boolean;
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalInputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly cacheHitRate: number | null;
  /** Weighted average effective end-to-end output throughput (tok/s) across completed turns with valid output & duration >= 1s (includes thinking & tool wait). */
  readonly averageOutputTokensPerSecond: number | null;
  /** Number of completed turns contributing to `averageOutputTokensPerSecond`. */
  readonly speedSampleTurns: number;
  readonly pricingStatus: SessionPricingStatus;
  readonly estimatedCostUsd: number | null;
  readonly estimatedCacheSavingsUsd: number | null;
  readonly unpricedModels: readonly string[];
  readonly models: readonly SessionModelBreakdown[];
  readonly hasUsageData: boolean;
}

export type SessionStatsRunInput = Pick<
  OrchestrationV2Run,
  | "id"
  | "status"
  | "startedAt"
  | "completedAt"
  | "workStartedAt"
  | "modelSelection"
  | "providerThreadId"
>;

export type SessionStatsProviderTurnInput = Pick<
  OrchestrationV2ProviderTurn,
  | "id"
  | "providerThreadId"
  | "status"
  | "startedAt"
  | "completedAt"
  | "tokenUsage"
  | "turnTokenUsage"
  | "model"
  | "promptDropped"
>;

export type SessionStatsProviderThreadInput = Pick<
  OrchestrationV2ProviderThread,
  "id" | "contextUsage"
>;

export interface DeriveThreadSessionStatsInput {
  readonly runs?: ReadonlyArray<SessionStatsRunInput> | undefined;
  readonly providerTurns?: ReadonlyArray<SessionStatsProviderTurnInput> | undefined;
  readonly providerThreads?: ReadonlyArray<SessionStatsProviderThreadInput> | undefined;
  readonly fallbackModel?: string | null | undefined;
  readonly activeRunStartedAt?: string | null | undefined;
  readonly priceOverrides?: Readonly<Record<string, UsageModelPriceOverride>> | undefined;
  readonly modelAliases?: Readonly<Record<string, string>> | undefined;
  readonly liveRates?: Readonly<Record<string, SessionModelRatePerMillion>> | undefined;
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

const SESSION_EFFORT_OPTION_IDS = [
  "reasoningEffort",
  "effort",
  "thought_level",
  "thinkingLevel",
  "reasoning_effort",
  "reasoning",
] as const;

const SESSION_UNIVERSAL_EFFORT_SUFFIX = /-(?:extra-low|xhigh|low|medium|high|thinking)$/u;
const SESSION_GEMINI_ROUTING_SUFFIX = /-(?:tiered|control|agent|orchestrator|trial|[bhsnr])$/u;

function stripAntigravityVariantSuffixes(model: string): string {
  let current = model.trim().toLowerCase();
  for (let steps = 0; steps < 16; steps += 1) {
    const afterEffort = current.replace(SESSION_UNIVERSAL_EFFORT_SUFFIX, "");
    const stripped =
      afterEffort !== current
        ? afterEffort
        : current.startsWith("gemini-")
          ? current.replace(SESSION_GEMINI_ROUTING_SUFFIX, "")
          : current;
    if (stripped === current || stripped.length === 0) return current;
    current = stripped;
  }
  return current;
}

function normalizeModelLookupKey(rawModel: string): string {
  const trimmed = rawModel.trim().toLowerCase();
  const withoutContext = trimmed.replace(/\[[^\]]+\]$/u, "");
  const withoutEffort = withoutContext.replace(/\([^)]*\)$/u, "");
  const slash = withoutEffort.lastIndexOf("/");
  const bare = (slash >= 0 ? withoutEffort.slice(slash + 1) : withoutEffort).replace(
    /^openai\.(?=.+)/u,
    "",
  );
  return bare.replace(/(?:-\d{8}|-\d{4}-\d{2}-\d{2}|-latest)$/u, "");
}

function extractRunSelectionEffort(
  selection: SessionStatsRunInput["modelSelection"],
): string | null {
  const options = selection.options;
  if (Array.isArray(options)) {
    for (const optionId of SESSION_EFFORT_OPTION_IDS) {
      const match = options.find((option) => option.id === optionId);
      if (match && typeof match.value === "string" && match.value.trim().length > 0) {
        return match.value.trim().toLowerCase();
      }
    }
    const thinking = options.find(
      (option) =>
        (option.id === "thinking" ||
          option.id === "reasoning" ||
          option.id === "extendedThinking") &&
        option.value === true,
    );
    if (thinking) return "thinking";
  }
  return null;
}

export function lookupSessionModelRate(
  rawModel: string | null | undefined,
  priceOverrides?: Readonly<Record<string, UsageModelPriceOverride>>,
  modelAliases?: Readonly<Record<string, string>>,
  liveRates?: Readonly<Record<string, SessionModelRatePerMillion>>,
): SessionModelRatePerMillion | null {
  if (!rawModel) return null;
  const trimmed = rawModel.trim();
  if (trimmed.length === 0) return null;

  let current = trimmed;
  if (modelAliases) {
    const seen = new Set<string>([current]);
    while (Object.hasOwn(modelAliases, current)) {
      const next = modelAliases[current]?.trim();
      if (!next || seen.has(next)) break;
      seen.add(next);
      current = next;
    }
  }

  const normalized = normalizeModelLookupKey(current);
  const strippedVariant = stripAntigravityVariantSuffixes(normalized);
  if (priceOverrides) {
    const override =
      priceOverrides[current] ??
      priceOverrides[trimmed] ??
      Object.entries(priceOverrides).find(
        ([key]) => normalizeModelLookupKey(key) === normalized,
      )?.[1];
    if (override !== undefined) {
      return {
        input: override.inputCostPerMillionTokens,
        cacheRead: override.cacheReadCostPerMillionTokens ?? override.inputCostPerMillionTokens,
        cacheWrite: override.cacheWriteCostPerMillionTokens ?? override.inputCostPerMillionTokens,
        output: override.outputCostPerMillionTokens,
      };
    }
  }

  if (liveRates) {
    const live =
      liveRates[current] ??
      liveRates[trimmed] ??
      liveRates[normalized] ??
      liveRates[strippedVariant] ??
      Object.entries(liveRates).find(([key]) => {
        const keyNorm = normalizeModelLookupKey(key);
        return keyNorm === normalized || keyNorm === strippedVariant;
      })?.[1];
    if (live !== undefined) return live;
  }

  // Exact match only (after stripping date/latest and Antigravity effort/routing suffixes): never
  // apply a base model's rate to distinct sibling tiers such as `gpt-5.4-mini` or `gpt-5.3-codex-spark`.
  return (
    REFERENCE_MODEL_RATES_PER_MILLION[normalized] ??
    REFERENCE_MODEL_RATES_PER_MILLION[strippedVariant] ??
    null
  );
}

interface MutableModelTotals {
  turnCount: number;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
}

function addModelTokens(
  byModel: Map<string, MutableModelTotals>,
  model: string,
  delta: {
    readonly turnIncrement: number;
    readonly uncachedInputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
    readonly outputTokens: number;
    readonly reasoningTokens: number;
  },
): void {
  const existing = byModel.get(model);
  if (existing) {
    existing.turnCount += delta.turnIncrement;
    existing.uncachedInputTokens += delta.uncachedInputTokens;
    existing.cacheReadTokens += delta.cacheReadTokens;
    existing.cacheWriteTokens += delta.cacheWriteTokens;
    existing.outputTokens += delta.outputTokens;
    existing.reasoningTokens += delta.reasoningTokens;
    return;
  }
  byModel.set(model, {
    turnCount: delta.turnIncrement,
    uncachedInputTokens: delta.uncachedInputTokens,
    cacheReadTokens: delta.cacheReadTokens,
    cacheWriteTokens: delta.cacheWriteTokens,
    outputTokens: delta.outputTokens,
    reasoningTokens: delta.reasoningTokens,
  });
}

function nonNegativeInt(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function isActiveRunStatus(status: OrchestrationV2Run["status"]): boolean {
  return (
    status === "preparing" || status === "starting" || status === "running" || status === "waiting"
  );
}

export function deriveThreadSessionStats(input: DeriveThreadSessionStatsInput): ThreadSessionStats {
  const runs = (input.runs ?? []).filter((run) => run.status !== "rolled_back");
  const turns = (input.providerTurns ?? []).filter(
    (turn) => turn.promptDropped !== true && turn.turnTokenUsage?.localCommand !== true,
  );
  const providerThreads = input.providerThreads ?? [];

  // Map each providerThreadId to the latest run modelSelection for fallback attribution,
  // and collect distinct reasoning efforts observed per model (exact + normalized + providerThread).
  const modelByProviderThreadId = new Map<string, string>();
  const effortsByModel = new Map<string, Set<string>>();
  const effortsByNormalizedModel = new Map<string, Set<string>>();
  const effortsByProviderThreadId = new Map<string, Set<string>>();
  const recordEffort = (map: Map<string, Set<string>>, key: string, effort: string) => {
    const existing = map.get(key);
    if (existing) existing.add(effort);
    else map.set(key, new Set([effort]));
  };
  for (const run of runs) {
    const runModel = run.modelSelection.model.trim();
    if (run.providerThreadId !== null && runModel.length > 0) {
      modelByProviderThreadId.set(run.providerThreadId, runModel);
    }
    const effort = extractRunSelectionEffort(run.modelSelection);
    if (effort !== null) {
      if (runModel.length > 0) {
        recordEffort(effortsByModel, runModel, effort);
        recordEffort(effortsByNormalizedModel, normalizeModelLookupKey(runModel), effort);
      }
      if (run.providerThreadId !== null) {
        recordEffort(effortsByProviderThreadId, run.providerThreadId, effort);
      }
    }
  }
  const latestRunModel = runs.at(-1)?.modelSelection.model.trim() || null;
  const fallbackModel = input.fallbackModel?.trim() || latestRunModel || "unknown";

  // 1. Elapsed duration: aggregate settled runs + track active turn start timestamp for live tick.
  let settledDurationMs = 0;
  let activeTurnStartedAtMs: number | null = null;
  let isRunning = false;

  for (const run of runs) {
    const startMs = toTimestampMs(run.workStartedAt ?? run.startedAt);
    const endMs = toTimestampMs(run.completedAt);
    if (isActiveRunStatus(run.status)) {
      if (startMs !== null) {
        isRunning = true;
        if (activeTurnStartedAtMs === null || startMs < activeTurnStartedAtMs) {
          activeTurnStartedAtMs = startMs;
        }
      }
      continue;
    }
    if (startMs !== null && endMs !== null && endMs >= startMs) {
      settledDurationMs += endMs - startMs;
    }
  }

  if (settledDurationMs === 0 && activeTurnStartedAtMs === null && turns.length > 0) {
    for (const turn of turns) {
      const startMs = toTimestampMs(turn.startedAt);
      const endMs = toTimestampMs(turn.completedAt);
      if (turn.status === "running" || turn.status === "pending") {
        isRunning = true;
        if (
          startMs !== null &&
          (activeTurnStartedAtMs === null || startMs < activeTurnStartedAtMs)
        ) {
          activeTurnStartedAtMs = startMs;
        }
        continue;
      }
      if (startMs !== null && endMs !== null && endMs >= startMs) {
        settledDurationMs += endMs - startMs;
      }
    }
  }

  if (settledDurationMs === 0 && !isRunning) {
    for (const providerThread of providerThreads) {
      settledDurationMs += nonNegativeInt(providerThread.contextUsage?.durationMs);
    }
  }

  if (activeTurnStartedAtMs === null && input.activeRunStartedAt) {
    const parsedActiveStart = toTimestampMs(input.activeRunStartedAt);
    if (parsedActiveStart !== null) {
      activeTurnStartedAtMs = parsedActiveStart;
      isRunning = true;
    }
  }

  // 2. Token aggregation: prefer exact per-turn `turnTokenUsage`; fall back per providerThreadId
  // to latest cumulative `tokenUsage` or `providerThread.contextUsage` without double-counting.
  const byModel = new Map<string, MutableModelTotals>();
  const providerThreadIdsByModel = new Map<string, Set<string>>();
  const recordModelProviderThread = (model: string, providerThreadId: string) => {
    const existing = providerThreadIdsByModel.get(model);
    if (existing) {
      existing.add(providerThreadId);
    } else {
      providerThreadIdsByModel.set(model, new Set([providerThreadId]));
    }
  };
  const providerThreadsWithPerTurnUsage = new Set<string>();
  let speedTotalOutputTokens = 0;
  let speedTotalDurationMs = 0;
  let speedSampleTurns = 0;
  const latestCumulativeByProviderThread = new Map<
    string,
    {
      readonly updatedAtMs: number;
      readonly model: string;
      readonly turnCount: number;
      readonly inputTokens: number;
      readonly cacheReadTokens: number;
      readonly outputTokens: number;
      readonly reasoningTokens: number;
    }
  >();

  for (const turn of turns) {
    const turnModel =
      turn.model?.trim() ||
      turn.turnTokenUsage?.models?.[0]?.trim() ||
      modelByProviderThreadId.get(turn.providerThreadId) ||
      fallbackModel;

    const normalizedTurnUsage = normalizeTurnTokenUsage(turn.turnTokenUsage);
    if (normalizedTurnUsage !== null) {
      providerThreadsWithPerTurnUsage.add(turn.providerThreadId);
      if (normalizedTurnUsage.totalTokens > 0) {
        recordModelProviderThread(turnModel, turn.providerThreadId);
      }
      if (
        turn.status === "completed" &&
        normalizedTurnUsage.hasOutputTokens &&
        normalizedTurnUsage.outputTokens > 0
      ) {
        const startMs = toTimestampMs(turn.startedAt);
        const endMs = toTimestampMs(turn.completedAt);
        if (startMs !== null && endMs !== null) {
          const durationMs = endMs - startMs;
          if (durationMs >= MIN_SPEED_DURATION_MS) {
            speedTotalOutputTokens += normalizedTurnUsage.outputTokens;
            speedTotalDurationMs += durationMs;
            speedSampleTurns += 1;
          }
        }
      }
      addModelTokens(byModel, turnModel, {
        turnIncrement: 1,
        uncachedInputTokens: normalizedTurnUsage.uncachedInputTokens,
        cacheReadTokens: normalizedTurnUsage.cacheReadTokens,
        cacheWriteTokens: normalizedTurnUsage.cacheWriteTokens,
        outputTokens: normalizedTurnUsage.outputTokens,
        reasoningTokens: normalizedTurnUsage.reasoningTokens,
      });
      continue;
    }

    if (turn.tokenUsage) {
      const updatedAtMs = Date.parse(turn.tokenUsage.updatedAt);
      const previous = latestCumulativeByProviderThread.get(turn.providerThreadId);
      const nextCount = (previous?.turnCount ?? 0) + 1;
      if (
        previous === undefined ||
        (Number.isFinite(updatedAtMs) && updatedAtMs >= previous.updatedAtMs)
      ) {
        const cacheRead = nonNegativeInt(turn.tokenUsage.cachedInputTokens);
        const reportedInput = nonNegativeInt(turn.tokenUsage.inputTokens);
        const output = nonNegativeInt(turn.tokenUsage.outputTokens);
        const reasoning = Math.min(nonNegativeInt(turn.tokenUsage.reasoningOutputTokens), output);
        latestCumulativeByProviderThread.set(turn.providerThreadId, {
          updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : 0,
          model: turnModel,
          turnCount: nextCount,
          inputTokens: Math.max(reportedInput, cacheRead),
          cacheReadTokens: cacheRead,
          outputTokens: output,
          reasoningTokens: reasoning,
        });
      } else {
        latestCumulativeByProviderThread.set(turn.providerThreadId, {
          ...previous,
          turnCount: nextCount,
        });
      }
    }
  }

  for (const [providerThreadId, snapshot] of latestCumulativeByProviderThread) {
    if (providerThreadsWithPerTurnUsage.has(providerThreadId)) continue;
    const uncachedInput = Math.max(0, snapshot.inputTokens - snapshot.cacheReadTokens);
    if (snapshot.inputTokens > 0 || snapshot.outputTokens > 0) {
      recordModelProviderThread(snapshot.model, providerThreadId);
    }
    addModelTokens(byModel, snapshot.model, {
      turnIncrement: snapshot.turnCount,
      uncachedInputTokens: uncachedInput,
      cacheReadTokens: snapshot.cacheReadTokens,
      cacheWriteTokens: 0,
      outputTokens: snapshot.outputTokens,
      reasoningTokens: snapshot.reasoningTokens,
    });
  }

  // Final fallback: providerThread.contextUsage when neither per-turn nor cumulative turn usage exists.
  const reportedUsdByProviderThreadId = new Map<string, number>();
  for (const providerThread of providerThreads) {
    const usage = providerThread.contextUsage;
    if (!usage) continue;
    if (
      usage.cost &&
      usage.cost.currency.toUpperCase() === "USD" &&
      Number.isFinite(usage.cost.amount) &&
      usage.cost.amount >= 0
    ) {
      reportedUsdByProviderThreadId.set(providerThread.id, usage.cost.amount);
    }
    if (
      providerThreadsWithPerTurnUsage.has(providerThread.id) ||
      latestCumulativeByProviderThread.has(providerThread.id)
    ) {
      continue;
    }
    const cacheRead = nonNegativeInt(usage.cachedInputTokens);
    const reportedInput = nonNegativeInt(usage.inputTokens);
    const output = nonNegativeInt(usage.outputTokens);
    const reasoning = Math.min(nonNegativeInt(usage.reasoningOutputTokens), output);
    const totalInput = Math.max(reportedInput, cacheRead);
    if (totalInput === 0 && output === 0) continue;
    const model = modelByProviderThreadId.get(providerThread.id) ?? fallbackModel;
    recordModelProviderThread(model, providerThread.id);
    addModelTokens(byModel, model, {
      turnIncrement: Math.max(
        1,
        runs.filter((run) => run.providerThreadId === providerThread.id).length,
      ),
      uncachedInputTokens: Math.max(0, totalInput - cacheRead),
      cacheReadTokens: cacheRead,
      cacheWriteTokens: 0,
      outputTokens: output,
      reasoningTokens: reasoning,
    });
  }

  // 3. Price each model breakdown and aggregate totals.
  const models: SessionModelBreakdown[] = [];
  const unpricedModels: string[] = [];
  const pricedProviderThreadIds = new Set<string>();
  const unpricedProviderThreadIds = new Set<string>();
  let uncachedInputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let pricedModelCount = 0;
  let pricedCostSum = 0;
  let pricedNetCacheSavingsSum = 0;

  for (const [model, totals] of byModel) {
    const totalInput =
      totals.uncachedInputTokens + totals.cacheReadTokens + totals.cacheWriteTokens;
    const totalTokens = totalInput + totals.outputTokens;
    const modelHitRate = totalInput === 0 ? null : totals.cacheReadTokens / totalInput;
    const rate = lookupSessionModelRate(
      model,
      input.priceOverrides,
      input.modelAliases,
      input.liveRates,
    );
    const modelProviderThreads = providerThreadIdsByModel.get(model);

    let estimatedCostUsd: number | null = null;
    let estimatedCacheSavingsUsd: number | null = null;
    if (rate !== null && totalTokens > 0) {
      estimatedCostUsd =
        (totals.uncachedInputTokens * rate.input +
          totals.cacheReadTokens * rate.cacheRead +
          totals.cacheWriteTokens * rate.cacheWrite +
          totals.outputTokens * rate.output) /
        1_000_000;
      // Net cache savings compares actual cached+write input cost against billing all input at
      // the uncached input rate, so cache write premiums are deducted before claiming savings.
      const netCacheDeltaUsd =
        (totals.cacheReadTokens * (rate.input - rate.cacheRead) -
          totals.cacheWriteTokens * (rate.cacheWrite - rate.input)) /
        1_000_000;
      estimatedCacheSavingsUsd = Math.max(0, netCacheDeltaUsd);
      pricedModelCount += 1;
      pricedCostSum += estimatedCostUsd;
      pricedNetCacheSavingsSum += netCacheDeltaUsd;
      if (modelProviderThreads) {
        for (const ptId of modelProviderThreads) pricedProviderThreadIds.add(ptId);
      }
    } else if (totalTokens > 0) {
      unpricedModels.push(model);
      if (modelProviderThreads) {
        for (const ptId of modelProviderThreads) unpricedProviderThreadIds.add(ptId);
      }
    }

    uncachedInputTokens += totals.uncachedInputTokens;
    cacheReadTokens += totals.cacheReadTokens;
    cacheWriteTokens += totals.cacheWriteTokens;
    outputTokens += totals.outputTokens;
    reasoningTokens += totals.reasoningTokens;

    const resolvedEfforts = new Set<string>(
      effortsByModel.get(model) ??
        effortsByNormalizedModel.get(normalizeModelLookupKey(model)) ??
        [],
    );
    if (resolvedEfforts.size === 0 && modelProviderThreads) {
      for (const ptId of modelProviderThreads) {
        for (const effort of effortsByProviderThreadId.get(ptId) ?? []) {
          resolvedEfforts.add(effort);
        }
      }
    }
    models.push({
      model,
      ...(resolvedEfforts.size > 0 ? { efforts: [...resolvedEfforts] } : {}),
      turnCount: totals.turnCount,
      uncachedInputTokens: totals.uncachedInputTokens,
      cacheReadTokens: totals.cacheReadTokens,
      cacheWriteTokens: totals.cacheWriteTokens,
      outputTokens: totals.outputTokens,
      reasoningTokens: totals.reasoningTokens,
      totalInputTokens: totalInput,
      totalTokens,
      cacheHitRate: modelHitRate,
      priced: rate !== null,
      estimatedCostUsd,
      estimatedCacheSavingsUsd,
    });
  }

  models.sort((left, right) => right.totalTokens - left.totalTokens);

  // Provider-reported USD costs cover unpriced provider threads (including ACP sessions that
  // report `{ usedTokens, maxTokens, cost }` without split input/output tokens) without
  // double-counting rate-priced threads, and only yield "complete" when every unpriced active
  // provider thread is covered by a reported USD cost.
  const unpricedUsageProviderThreadIds = new Set<string>(unpricedProviderThreadIds);
  for (const providerThread of providerThreads) {
    if (pricedProviderThreadIds.has(providerThread.id)) continue;
    const usage = providerThread.contextUsage;
    if (!usage) continue;
    if (
      nonNegativeInt(usage.usedTokens) > 0 ||
      reportedUsdByProviderThreadId.has(providerThread.id)
    ) {
      unpricedUsageProviderThreadIds.add(providerThread.id);
    }
  }
  if (reportedUsdByProviderThreadId.size > 0) {
    for (const turn of turns) {
      if (turn.status === "completed" && !pricedProviderThreadIds.has(turn.providerThreadId)) {
        unpricedUsageProviderThreadIds.add(turn.providerThreadId);
      }
    }
    for (const run of runs) {
      if (
        run.status === "completed" &&
        run.providerThreadId !== null &&
        !pricedProviderThreadIds.has(run.providerThreadId)
      ) {
        unpricedUsageProviderThreadIds.add(run.providerThreadId);
      }
    }
  }

  let coveredReportedUsd = 0;
  let coveredReportedThreadCount = 0;
  let hasUncoveredUnpricedTokens = false;
  for (const ptId of unpricedUsageProviderThreadIds) {
    const reported = reportedUsdByProviderThreadId.get(ptId);
    if (reported !== undefined && !pricedProviderThreadIds.has(ptId)) {
      coveredReportedUsd += reported;
      coveredReportedThreadCount += 1;
    } else {
      hasUncoveredUnpricedTokens = true;
    }
  }
  if (unpricedModels.length > 0 && unpricedProviderThreadIds.size === 0) {
    hasUncoveredUnpricedTokens = true;
  }

  const totalInputTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens;
  const totalTokens = totalInputTokens + outputTokens;
  const cacheHitRate = totalInputTokens === 0 ? null : cacheReadTokens / totalInputTokens;
  const averageOutputTokensPerSecond =
    speedSampleTurns > 0
      ? computeOutputTokensPerSecond(speedTotalOutputTokens, speedTotalDurationMs)
      : null;
  const turnCount = Math.max(turns.length, runs.length);

  const hasAnyPricedCost = pricedModelCount > 0 || coveredReportedThreadCount > 0;
  let pricingStatus: SessionPricingStatus;
  let estimatedCostUsd: number | null;
  let estimatedCacheSavingsUsd: number | null;

  if (totalTokens === 0 && !hasAnyPricedCost) {
    pricingStatus = "empty";
    estimatedCostUsd = null;
    estimatedCacheSavingsUsd = null;
  } else if (hasAnyPricedCost && !hasUncoveredUnpricedTokens) {
    pricingStatus = "complete";
    estimatedCostUsd = pricedCostSum + coveredReportedUsd;
    estimatedCacheSavingsUsd = pricedModelCount > 0 ? Math.max(0, pricedNetCacheSavingsSum) : null;
  } else if (hasAnyPricedCost) {
    pricingStatus = "partial";
    estimatedCostUsd = pricedCostSum + coveredReportedUsd;
    estimatedCacheSavingsUsd = pricedModelCount > 0 ? Math.max(0, pricedNetCacheSavingsSum) : null;
  } else {
    pricingStatus = "unavailable";
    estimatedCostUsd = null;
    estimatedCacheSavingsUsd = null;
  }

  return {
    turnCount,
    settledDurationMs,
    activeTurnStartedAtMs,
    isRunning,
    uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalInputTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
    cacheHitRate,
    averageOutputTokensPerSecond,
    speedSampleTurns,
    pricingStatus,
    estimatedCostUsd,
    estimatedCacheSavingsUsd,
    unpricedModels,
    models,
    hasUsageData: totalTokens > 0 || settledDurationMs > 0 || isRunning || hasAnyPricedCost,
  };
}

export function resolveLiveSessionDurationMs(
  stats: Pick<ThreadSessionStats, "settledDurationMs" | "activeTurnStartedAtMs">,
  nowMs: number,
): number {
  const activeDelta =
    stats.activeTurnStartedAtMs !== null && Number.isFinite(nowMs)
      ? Math.max(0, nowMs - stats.activeTurnStartedAtMs)
      : 0;
  return Math.max(0, stats.settledDurationMs + activeDelta);
}

export function formatSessionDuration(durationMs: number, resolve: MessageResolver = m): string {
  const totalSeconds = Math.max(0, Math.floor(durationMs / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes === 0) {
    return resolve(msg("{seconds}s", { seconds: totalSeconds, $context: "elapsed time, seconds" }));
  }
  const hours = Math.floor(minutes / 60);
  if (hours === 0) {
    return resolve(
      msg("{minutes}m {seconds}s", {
        minutes,
        seconds: String(totalSeconds % 60).padStart(2, "0"),
        $context: "elapsed time, minutes and seconds",
      }),
    );
  }
  return resolve(
    msg("{hours}h {minutes}m", {
      hours,
      minutes: String(minutes % 60).padStart(2, "0"),
      $context: "elapsed time, hours and minutes",
    }),
  );
}

export function formatCompactTokenCount(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  if (safe < 1_000) return String(safe);
  if (safe < 1_000_000) {
    const k = safe / 1_000;
    return `${k >= 100 ? Math.round(k) : Number(k.toFixed(1))}K`;
  }
  const mVal = safe / 1_000_000;
  return `${mVal >= 100 ? Math.round(mVal) : Number(mVal.toFixed(2))}M`;
}

export function formatUsdAmount(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.00";
  if (amount < 0.01) return "<$0.01";
  if (amount < 10) return `$${amount.toFixed(2)}`;
  return `$${amount.toFixed(1)}`;
}
