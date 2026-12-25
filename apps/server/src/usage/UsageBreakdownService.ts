// @effect-diagnostics globalDate:off
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ServerSettings as ServerSettingsValue,
  type UsageBreakdownInput,
  type UsageBreakdownResult,
  type UsageCostSource,
  type UsageModelEffortSlice,
  type UsageProjectBreakdown,
  type UsageProviderKind,
  type UsageThreadBreakdown,
  type UsageTokenTotals,
  UsageReadError,
} from "@t3tools/contracts";
import { EMPTY_TOTALS, totalTokens } from "@t3tools/provider-core/server/usage";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { BUILT_IN_USAGE_DRIVERS } from "../provider/builtInDrivers.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveModelAliases, usageTimestampFilter } from "./usageAggregation.ts";
import {
  createOverrideRateTable,
  lookupOverrideRate,
  priceUsage,
  type RateTable,
} from "./usagePricing.ts";
import * as UsageService from "./UsageService.ts";

const MAX_THREADS_PER_PROJECT = 50;
const SQL_IN_CHUNK_SIZE = 400;
const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;

const EFFORT_OPTION_IDS = [
  "reasoningEffort",
  "effort",
  "thought_level",
  "thinkingLevel",
  "reasoning_effort",
  "reasoning",
] as const;

const BOOLEAN_THINKING_OPTION_IDS = ["thinking", "reasoning", "extendedThinking"] as const;

const MODEL_TRAILING_EFFORT = /-(extra-low|xhigh|high|medium|low|minimal)$/i;

const PLACEHOLDER_MODELS = new Set(["default", "auto", "antigravity-default", "unknown"]);

const providerRateModels = new Map(
  BUILT_IN_USAGE_DRIVERS.flatMap(({ usage }) =>
    usage?.rateModel === undefined ? [] : [[usage.provider, usage.rateModel] as const],
  ),
);

export class UsageBreakdownService extends Context.Service<
  UsageBreakdownService,
  {
    readonly readBreakdown: (
      input: UsageBreakdownInput,
    ) => Effect.Effect<UsageBreakdownResult, UsageReadError>;
  }
>()("t3/usage/UsageBreakdownService") {}

export function resolveUsageProviderKind(
  rawProvider: string | null | undefined,
  settings?: ServerSettingsValue,
): UsageProviderKind | null {
  if (!rawProvider) return null;
  const trimmed = rawProvider.trim();
  if (trimmed.length === 0) return null;
  const configuredDriver = settings?.providerInstances[ProviderInstanceId.make(trimmed)]?.driver;
  const normalized = (configuredDriver ?? trimmed).toLowerCase();
  if (normalized === "claudeagent" || normalized === "claude") return "claude";
  if (normalized === "codex") return "codex";
  if (normalized === "antigravity") return "antigravity";
  if (normalized === "cursor") return "cursor";
  if (normalized === "grok") return "grok";
  if (normalized === "opencode") return "opencode";
  if (normalized === "pi") return "pi";
  if (normalized === "muse") return "muse";
  return null;
}

function resolveObservationProvider(
  candidates: ReadonlyArray<string | null | undefined>,
  settings?: ServerSettingsValue,
): UsageProviderKind | null {
  for (const candidate of candidates) {
    const resolved = resolveUsageProviderKind(candidate, settings);
    if (resolved !== null) return resolved;
  }
  return null;
}

interface RawModelSelection {
  readonly instanceId?: unknown;
  readonly provider?: unknown;
  readonly model?: unknown;
  readonly options?: unknown;
}

function readSelectionOptions(
  rawOptions: unknown,
): ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> {
  if (Array.isArray(rawOptions)) {
    const out: Array<{ readonly id: string; readonly value: string | boolean }> = [];
    for (const entry of rawOptions) {
      if (typeof entry !== "object" || entry === null) continue;
      const record = entry as { id?: unknown; value?: unknown };
      if (typeof record.id !== "string") continue;
      const id = record.id.trim();
      if (id.length === 0) continue;
      if (typeof record.value === "string") {
        const value = record.value.trim();
        if (value.length > 0) out.push({ id, value });
      } else if (typeof record.value === "boolean") {
        out.push({ id, value: record.value });
      }
    }
    return out;
  }
  if (typeof rawOptions === "object" && rawOptions !== null) {
    const out: Array<{ readonly id: string; readonly value: string | boolean }> = [];
    for (const [rawId, rawValue] of Object.entries(rawOptions as Record<string, unknown>)) {
      const id = rawId.trim();
      if (id.length === 0) continue;
      if (typeof rawValue === "string") {
        const value = rawValue.trim();
        if (value.length > 0) out.push({ id, value });
      } else if (typeof rawValue === "boolean") {
        out.push({ id, value: rawValue });
      }
    }
    return out;
  }
  return [];
}

/** Extracts normalized reasoning/thinking effort from a run's `modelSelection` or trailing effort suffix. */
export function extractModelSelectionEffort(
  rawSelection: RawModelSelection | null | undefined,
  fallbackModel?: string | null,
): string | null {
  const options = readSelectionOptions(rawSelection?.options);
  for (const optionId of EFFORT_OPTION_IDS) {
    const found = options.find((entry) => entry.id === optionId);
    if (found && typeof found.value === "string") {
      return found.value.toLowerCase();
    }
  }
  for (const optionId of BOOLEAN_THINKING_OPTION_IDS) {
    const found = options.find((entry) => entry.id === optionId);
    if (found && found.value === true) {
      return "thinking";
    }
  }
  const modelName =
    (typeof rawSelection?.model === "string" ? rawSelection.model.trim() : "") ||
    fallbackModel?.trim() ||
    "";
  const match = MODEL_TRAILING_EFFORT.exec(modelName);
  return match?.[1] ? match[1].toLowerCase() : null;
}

function nonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function pickConcreteModel(...candidates: ReadonlyArray<string | null | undefined>): string | null {
  let fallback: string | null = null;
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (trimmed.length === 0) continue;
    if (!PLACEHOLDER_MODELS.has(trimmed.toLowerCase())) return trimmed;
    fallback ??= trimmed;
  }
  return fallback;
}

function isLocalCommandTurnUsage(raw: unknown): boolean {
  return (
    typeof raw === "object" &&
    raw !== null &&
    (raw as { localCommand?: unknown }).localCommand === true
  );
}

function normalizePerTurnUsage(raw: unknown): UsageTokenTotals | null {
  if (typeof raw !== "object" || raw === null) return null;
  const usage = raw as Record<string, unknown>;
  if (usage.usageStatus === "unavailable" || usage.localCommand === true) return null;
  const cacheRead = nonNegativeInt(usage.cachedInputTokens);
  const cacheWrite = nonNegativeInt(usage.cacheCreationTokens);
  const reportedInput = nonNegativeInt(usage.inputTokens);
  const totalInput = Math.max(reportedInput, cacheRead + cacheWrite);
  const uncachedInput = Math.max(0, totalInput - cacheRead - cacheWrite);
  const output = nonNegativeInt(usage.outputTokens);
  const reasoning = Math.min(
    nonNegativeInt(usage.reasoningTokens),
    output || Number.MAX_SAFE_INTEGER,
  );
  if (totalInput === 0 && output === 0) return null;
  return {
    uncachedInputTokens: uncachedInput,
    cachedInputTokens: cacheRead,
    cacheCreationTokens: cacheWrite,
    outputTokens: output,
    reasoningTokens: output > 0 ? Math.min(reasoning, output) : reasoning,
  };
}

function normalizeCumulativeUsage(raw: unknown): UsageTokenTotals | null {
  if (typeof raw !== "object" || raw === null) return null;
  const usage = raw as Record<string, unknown>;
  const cacheRead = nonNegativeInt(usage.cachedInputTokens);
  const reportedInput = nonNegativeInt(usage.inputTokens);
  const totalInput = Math.max(reportedInput, cacheRead);
  const uncachedInput = Math.max(0, totalInput - cacheRead);
  const output = nonNegativeInt(usage.outputTokens);
  const reasoning = Math.min(nonNegativeInt(usage.reasoningOutputTokens), output);
  if (totalInput === 0 && output === 0) return null;
  return {
    uncachedInputTokens: uncachedInput,
    cachedInputTokens: cacheRead,
    cacheCreationTokens: 0,
    outputTokens: output,
    reasoningTokens: reasoning,
  };
}

function subtractCumulativeUsage(
  current: UsageTokenTotals,
  baseline: UsageTokenTotals | null,
): UsageTokenTotals {
  if (baseline === null) return current;
  const currentTotalInput = current.uncachedInputTokens + current.cachedInputTokens;
  const baselineTotalInput = baseline.uncachedInputTokens + baseline.cachedInputTokens;
  const deltaTotalInput = Math.max(0, currentTotalInput - baselineTotalInput);
  const deltaCacheRead = Math.min(
    deltaTotalInput,
    Math.max(0, current.cachedInputTokens - baseline.cachedInputTokens),
  );
  const deltaOutput = Math.max(0, current.outputTokens - baseline.outputTokens);
  const deltaReasoning = Math.min(
    deltaOutput,
    Math.max(0, current.reasoningTokens - baseline.reasoningTokens),
  );
  return {
    uncachedInputTokens: Math.max(0, deltaTotalInput - deltaCacheRead),
    cachedInputTokens: deltaCacheRead,
    cacheCreationTokens: 0,
    outputTokens: deltaOutput,
    reasoningTokens: deltaReasoning,
  };
}

function readReportedUsdCost(rawContextUsage: unknown): number | null {
  if (typeof rawContextUsage !== "object" || rawContextUsage === null) return null;
  const cost = (rawContextUsage as { cost?: unknown }).cost;
  if (typeof cost !== "object" || cost === null) return null;
  const { amount, currency } = cost as { amount?: unknown; currency?: unknown };
  if (
    typeof currency === "string" &&
    currency.toUpperCase() === "USD" &&
    typeof amount === "number" &&
    Number.isFinite(amount) &&
    amount >= 0
  ) {
    return amount;
  }
  return null;
}

function parseTimestampMs(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function resolveWindowBounds(input: UsageBreakdownInput): {
  readonly sinceTimeMs?: number;
  readonly untilTimeMs?: number;
  readonly coarseStartIso: string;
  readonly coarseEndIso: string;
} | null {
  if (input.sinceDay > input.untilDay) return null;
  if ((input.sinceTime === undefined) !== (input.untilTime === undefined)) return null;
  if (input.sinceTime !== undefined && input.untilTime !== undefined) {
    const sinceTimeMs = parseTimestampMs(input.sinceTime);
    const untilTimeMs = parseTimestampMs(input.untilTime);
    if (sinceTimeMs === null || untilTimeMs === null || sinceTimeMs >= untilTimeMs) return null;
    return {
      sinceTimeMs,
      untilTimeMs,
      coarseStartIso: new Date(sinceTimeMs - ONE_HOUR_MS).toISOString(),
      coarseEndIso: new Date(untilTimeMs + ONE_HOUR_MS).toISOString(),
    };
  }
  const sinceDayMs = Date.parse(`${input.sinceDay}T00:00:00.000Z`);
  const untilDayMs = Date.parse(`${input.untilDay}T23:59:59.999Z`);
  if (!Number.isFinite(sinceDayMs) || !Number.isFinite(untilDayMs)) return null;
  return {
    coarseStartIso: new Date(sinceDayMs - TWO_DAYS_MS).toISOString(),
    coarseEndIso: new Date(untilDayMs + TWO_DAYS_MS).toISOString(),
  };
}

interface AttributedObservation {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly threadArchived: boolean;
  readonly timestampMs: number;
  readonly provider: UsageProviderKind;
  readonly model: string;
  readonly effort: string | null;
  readonly turns: number;
  readonly totals: UsageTokenTotals;
  readonly reportedCostUsd: number | null;
}

interface MutableSlice {
  readonly provider: UsageProviderKind;
  readonly model: string;
  readonly effort: string | null;
  turns: number;
  totals: { -readonly [K in keyof UsageTokenTotals]: number };
  costUsd: number;
  pricedCount: number;
  unpricedCount: number;
  providerReportedCount: number;
}

interface MutableThread {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly archived: boolean;
  lastActivityMs: number;
  turns: number;
  totals: { -readonly [K in keyof UsageTokenTotals]: number };
  costUsd: number;
  pricedCount: number;
  unpricedCount: number;
  providerReportedCount: number;
  readonly slices: Map<string, MutableSlice>;
}

interface MutableProject {
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly workspaceRoot: string | null;
  readonly archived: boolean;
  turns: number;
  totals: { -readonly [K in keyof UsageTokenTotals]: number };
  costUsd: number;
  pricedCount: number;
  unpricedCount: number;
  providerReportedCount: number;
  readonly slices: Map<string, MutableSlice>;
  readonly threads: Map<string, MutableThread>;
}

function addTotals(
  target: { -readonly [K in keyof UsageTokenTotals]: number },
  delta: UsageTokenTotals,
): void {
  target.uncachedInputTokens += delta.uncachedInputTokens;
  target.cachedInputTokens += delta.cachedInputTokens;
  target.cacheCreationTokens += delta.cacheCreationTokens;
  target.outputTokens += delta.outputTokens;
  target.reasoningTokens += delta.reasoningTokens;
}

function resolveAggregateCostSource(counts: {
  readonly pricedCount: number;
  readonly unpricedCount: number;
  readonly providerReportedCount: number;
}): UsageCostSource {
  const total = counts.pricedCount + counts.unpricedCount + counts.providerReportedCount;
  if (total === 0 || counts.unpricedCount === total) return "unpriced";
  if (counts.providerReportedCount === total) return "providerReported";
  return "modelPriced";
}

function roundUsd(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function finalizeSlices(map: ReadonlyMap<string, MutableSlice>): UsageModelEffortSlice[] {
  return [...map.values()]
    .map((slice) => ({
      provider: slice.provider,
      model: slice.model,
      effort: slice.effort,
      turns: slice.turns,
      totals: { ...slice.totals },
      costUsd: roundUsd(slice.costUsd),
      costSource: resolveAggregateCostSource(slice),
    }))
    .sort(
      (a, b) =>
        totalTokens(b.totals) - totalTokens(a.totals) ||
        b.costUsd - a.costUsd ||
        a.model.localeCompare(b.model) ||
        (a.effort ?? "").localeCompare(b.effort ?? ""),
    );
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

interface TurnSqlRow {
  readonly providerTurnId: string;
  readonly threadId: string;
  readonly projectId: string;
  readonly threadTitle: string;
  readonly threadDefaultProvider: string;
  readonly threadArchivedAt: string | null;
  readonly threadModelSelectionJson: string | null;
  readonly providerThreadId: string;
  readonly runAttemptId: string | null;
  readonly ordinal: number;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly turnModel: string | null;
  readonly promptDropped: number | boolean | null;
  readonly turnTokenUsageJson: string | null;
  readonly tokenUsageJson: string | null;
}

interface ProviderThreadSqlRow {
  readonly providerThreadId: string;
  readonly threadId: string;
  readonly projectId: string;
  readonly threadTitle: string;
  readonly threadDefaultProvider: string;
  readonly threadArchivedAt: string | null;
  readonly threadModelSelectionJson: string | null;
  readonly provider: string;
  readonly updatedAt: string;
  readonly contextUsageJson: string | null;
}

interface RunSqlRow {
  readonly runId: string;
  readonly threadId: string;
  readonly ordinal: number;
  readonly status: string;
  readonly provider: string;
  readonly providerThreadId: string | null;
  readonly requestedAt: string;
  readonly completedAt: string | null;
  readonly modelSelectionJson: string | null;
}

interface AttemptSqlRow {
  readonly attemptId: string;
  readonly runId: string;
  readonly providerTurnId: string | null;
}

interface ProjectSqlRow {
  readonly projectId: string;
  readonly title: string;
  readonly workspaceRoot: string | null;
  readonly archivedAt: string | null;
}

interface BaselineTurnSqlRow {
  readonly providerThreadId: string;
  readonly tokenUsageJson: string | null;
}

interface ProviderThreadIdSqlRow {
  readonly providerThreadId: string;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const usageService = yield* UsageService.UsageService;
  const settingsService = yield* ServerSettings.ServerSettingsService;

  const readBreakdown = Effect.fn("UsageBreakdownService.readBreakdown")(function* (
    input: UsageBreakdownInput,
  ) {
    const bounds = resolveWindowBounds(input);
    if (bounds === null) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: "Invalid usage breakdown date or time window.",
      });
    }

    const providerFilter =
      input.providers === undefined ? null : new Set<UsageProviderKind>(input.providers);

    const readAt = DateTime.formatIso(yield* DateTime.now);
    if (providerFilter !== null && providerFilter.size === 0) {
      const { pricing } = yield* usageService.readCurrentRates();
      return {
        readAt,
        sinceDay: input.sinceDay,
        untilDay: input.untilDay,
        timeZone: input.timeZone,
        pricing,
        totalTokens: 0,
        totalCostUsd: 0,
        projects: [],
      } satisfies UsageBreakdownResult;
    }

    const inWindow = usageTimestampFilter({
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      ...(bounds.sinceTimeMs === undefined ? {} : { sinceTimeMs: bounds.sinceTimeMs }),
      ...(bounds.untilTimeMs === undefined ? {} : { untilTimeMs: bounds.untilTimeMs }),
    });
    const dayFormatter =
      bounds.sinceTimeMs !== undefined
        ? null
        : (() => {
            try {
              return new Intl.DateTimeFormat("en-CA", {
                timeZone: input.timeZone,
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
              });
            } catch {
              return new Intl.DateTimeFormat("en-CA", {
                timeZone: "UTC",
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
              });
            }
          })();
    const isBeforeWindow = (timestampMs: number): boolean =>
      bounds.sinceTimeMs !== undefined
        ? timestampMs < bounds.sinceTimeMs
        : dayFormatter!.format(new Date(timestampMs)) < input.sinceDay;

    const settings = yield* settingsService.getSettings.pipe(
      Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS),
    );

    const [turnRows, providerThreadRows] = yield* Effect.all([
      sql<TurnSqlRow>`
        SELECT
          pt.provider_turn_id AS "providerTurnId",
          pt.thread_id AS "threadId",
          t.project_id AS "projectId",
          t.title AS "threadTitle",
          t.default_provider AS "threadDefaultProvider",
          t.archived_at AS "threadArchivedAt",
          json_extract(t.payload_json, '$.modelSelection') AS "threadModelSelectionJson",
          pt.provider_thread_id AS "providerThreadId",
          pt.run_attempt_id AS "runAttemptId",
          pt.ordinal AS "ordinal",
          pt.started_at AS "startedAt",
          pt.completed_at AS "completedAt",
          json_extract(pt.payload_json, '$.model') AS "turnModel",
          json_extract(pt.payload_json, '$.promptDropped') AS "promptDropped",
          json_extract(pt.payload_json, '$.turnTokenUsage') AS "turnTokenUsageJson",
          json_extract(pt.payload_json, '$.tokenUsage') AS "tokenUsageJson"
        FROM orchestration_v2_projection_provider_turns AS pt
        JOIN orchestration_v2_projection_threads AS t
          ON t.thread_id = pt.thread_id
        WHERE t.deleted_at IS NULL
          AND COALESCE(pt.completed_at, pt.started_at) >= ${bounds.coarseStartIso}
          AND COALESCE(pt.completed_at, pt.started_at) <= ${bounds.coarseEndIso}
        ORDER BY pt.thread_id ASC, pt.provider_thread_id ASC, pt.ordinal ASC
      `,
      sql<ProviderThreadSqlRow>`
        SELECT
          pth.provider_thread_id AS "providerThreadId",
          pth.thread_id AS "threadId",
          t.project_id AS "projectId",
          t.title AS "threadTitle",
          t.default_provider AS "threadDefaultProvider",
          t.archived_at AS "threadArchivedAt",
          json_extract(t.payload_json, '$.modelSelection') AS "threadModelSelectionJson",
          pth.provider AS "provider",
          pth.updated_at AS "updatedAt",
          json_extract(pth.payload_json, '$.contextUsage') AS "contextUsageJson"
        FROM orchestration_v2_projection_provider_threads AS pth
        JOIN orchestration_v2_projection_threads AS t
          ON t.thread_id = pth.thread_id
        WHERE t.deleted_at IS NULL
          AND pth.thread_id IS NOT NULL
          AND pth.updated_at >= ${bounds.coarseStartIso}
          AND pth.updated_at <= ${bounds.coarseEndIso}
          AND json_type(pth.payload_json, '$.contextUsage') = 'object'
      `,
    ]).pipe(
      Effect.mapError(
        (cause) =>
          new UsageReadError({
            reason: "scanFailed",
            detail: "Could not read thread usage rows from the local database.",
            cause,
          }),
      ),
    );

    const activeThreadIds = new Set<string>();
    const activeProjectIds = new Set<string>();
    for (const row of turnRows) {
      activeThreadIds.add(row.threadId);
      activeProjectIds.add(row.projectId);
    }
    for (const row of providerThreadRows) {
      activeThreadIds.add(row.threadId);
      activeProjectIds.add(row.projectId);
    }

    if (activeThreadIds.size === 0) {
      const { pricing } = yield* usageService.readCurrentRates();
      return {
        readAt,
        sinceDay: input.sinceDay,
        untilDay: input.untilDay,
        timeZone: input.timeZone,
        pricing,
        totalTokens: 0,
        totalCostUsd: 0,
        projects: [],
      } satisfies UsageBreakdownResult;
    }

    const threadIdList = [...activeThreadIds];
    const projectIdList = [...activeProjectIds];

    const [runRows, attemptRows, projectRows] = yield* Effect.all([
      Effect.forEach(
        chunkArray(threadIdList, SQL_IN_CHUNK_SIZE),
        (chunk) =>
          sql<RunSqlRow>`
          SELECT
            run_id AS "runId",
            thread_id AS "threadId",
            ordinal AS "ordinal",
            status AS "status",
            provider AS "provider",
            provider_thread_id AS "providerThreadId",
            requested_at AS "requestedAt",
            completed_at AS "completedAt",
            json_extract(payload_json, '$.modelSelection') AS "modelSelectionJson"
          FROM orchestration_v2_projection_runs
          WHERE ${sql.in("thread_id", chunk)}
          ORDER BY thread_id ASC, ordinal ASC
        `,
      ).pipe(Effect.map((chunks) => chunks.flat())),
      Effect.forEach(
        chunkArray(threadIdList, SQL_IN_CHUNK_SIZE),
        (chunk) =>
          sql<AttemptSqlRow>`
          SELECT
            attempt_id AS "attemptId",
            run_id AS "runId",
            provider_turn_id AS "providerTurnId"
          FROM orchestration_v2_projection_run_attempts
          WHERE ${sql.in("thread_id", chunk)}
        `,
      ).pipe(Effect.map((chunks) => chunks.flat())),
      Effect.forEach(
        chunkArray(projectIdList, SQL_IN_CHUNK_SIZE),
        (chunk) =>
          sql<ProjectSqlRow>`
          SELECT
            project_id AS "projectId",
            title AS "title",
            workspace_root AS "workspaceRoot",
            archived_at AS "archivedAt"
          FROM projection_projects
          WHERE ${sql.in("project_id", chunk)}
        `,
      ).pipe(Effect.map((chunks) => chunks.flat())),
    ]).pipe(
      Effect.mapError(
        (cause) =>
          new UsageReadError({
            reason: "scanFailed",
            detail: "Could not read run metadata for thread usage breakdown.",
            cause,
          }),
      ),
    );

    const projectById = new Map<string, ProjectSqlRow>();
    for (const row of projectRows) projectById.set(row.projectId, row);

    interface ParsedRun {
      readonly runId: string;
      readonly threadId: string;
      readonly provider: string;
      readonly providerThreadId: string | null;
      readonly requestedMs: number;
      readonly completedMs: number | null;
      readonly modelSelection: RawModelSelection | null;
    }

    const rolledBackRunIds = new Set<string>();
    const runById = new Map<string, ParsedRun>();
    const runsByProviderThreadId = new Map<string, ParsedRun[]>();
    const runsByThreadId = new Map<string, ParsedRun[]>();
    for (const row of runRows) {
      if (row.status === "rolled_back") {
        rolledBackRunIds.add(row.runId);
        continue;
      }
      const modelSelection = parseJsonObject(row.modelSelectionJson) as RawModelSelection | null;
      const parsed: ParsedRun = {
        runId: row.runId,
        threadId: row.threadId,
        provider: row.provider,
        providerThreadId: row.providerThreadId,
        requestedMs: parseTimestampMs(row.requestedAt) ?? 0,
        completedMs: parseTimestampMs(row.completedAt),
        modelSelection,
      };
      runById.set(row.runId, parsed);
      const threadRuns = runsByThreadId.get(row.threadId);
      if (threadRuns) threadRuns.push(parsed);
      else runsByThreadId.set(row.threadId, [parsed]);
      if (row.providerThreadId) {
        const ptRuns = runsByProviderThreadId.get(row.providerThreadId);
        if (ptRuns) ptRuns.push(parsed);
        else runsByProviderThreadId.set(row.providerThreadId, [parsed]);
      }
    }

    const runIdByAttemptId = new Map<string, string>();
    const runIdByProviderTurnId = new Map<string, string>();
    for (const attempt of attemptRows) {
      runIdByAttemptId.set(attempt.attemptId, attempt.runId);
      if (attempt.providerTurnId) {
        runIdByProviderTurnId.set(attempt.providerTurnId, attempt.runId);
      }
    }

    const threadSelectionCache = new Map<string, RawModelSelection | null>();
    const readThreadSelection = (
      threadId: string,
      selectionJson: string | null,
    ): RawModelSelection | null => {
      if (threadSelectionCache.has(threadId)) return threadSelectionCache.get(threadId) ?? null;
      const selection = parseJsonObject(selectionJson) as RawModelSelection | null;
      threadSelectionCache.set(threadId, selection);
      return selection;
    };

    const resolveRunForTurn = (row: TurnSqlRow, timestampMs: number): ParsedRun | null => {
      if (row.runAttemptId) {
        const runId = runIdByAttemptId.get(row.runAttemptId);
        if (runId) return runById.get(runId) ?? null;
      }
      const turnRunId = runIdByProviderTurnId.get(row.providerTurnId);
      if (turnRunId) return runById.get(turnRunId) ?? null;
      const ptRuns = runsByProviderThreadId.get(row.providerThreadId);
      if (ptRuns && ptRuns.length > 0) {
        let best: ParsedRun = ptRuns[0]!;
        for (const candidate of ptRuns) {
          if (candidate.requestedMs <= timestampMs) best = candidate;
        }
        return best;
      }
      const threadRuns = runsByThreadId.get(row.threadId);
      if (threadRuns && threadRuns.length > 0) {
        let best: ParsedRun = threadRuns[0]!;
        for (const candidate of threadRuns) {
          if (candidate.requestedMs <= timestampMs) best = candidate;
        }
        return best;
      }
      return null;
    };

    const isRolledBackTurn = (row: TurnSqlRow): boolean => {
      if (row.runAttemptId) {
        const runId = runIdByAttemptId.get(row.runAttemptId);
        if (runId && rolledBackRunIds.has(runId)) return true;
      }
      const turnRunId = runIdByProviderTurnId.get(row.providerTurnId);
      return turnRunId !== undefined && rolledBackRunIds.has(turnRunId);
    };

    const observations: AttributedObservation[] = [];
    const providerThreadsWithPerTurn = new Set<string>();
    const providerThreadsWithAnyTurnUsage = new Set<string>();

    interface CumulativeCandidate {
      readonly row: TurnSqlRow;
      readonly timestampMs: number;
      readonly usage: UsageTokenTotals;
      readonly run: ParsedRun | null;
    }
    const cumulativeInWindowByPt = new Map<string, CumulativeCandidate[]>();
    const cumulativeBeforeWindowByPt = new Map<string, UsageTokenTotals>();

    // First pass: collect exact per-turn usage and identify cumulative-only provider threads.
    for (const row of turnRows) {
      if (isRolledBackTurn(row)) continue;
      if (row.promptDropped === 1 || row.promptDropped === true) continue;
      const turnTimestampMs = parseTimestampMs(row.completedAt ?? row.startedAt);
      if (turnTimestampMs === null) continue;
      const turnTokenUsageObj = parseJsonObject(row.turnTokenUsageJson);
      if (isLocalCommandTurnUsage(turnTokenUsageObj)) continue;

      const perTurn = normalizePerTurnUsage(turnTokenUsageObj);
      if (perTurn !== null) {
        providerThreadsWithPerTurn.add(row.providerThreadId);
        providerThreadsWithAnyTurnUsage.add(row.providerThreadId);
        if (!inWindow(turnTimestampMs)) continue;
        const run = resolveRunForTurn(row, turnTimestampMs);
        const selection =
          run?.modelSelection ?? readThreadSelection(row.threadId, row.threadModelSelectionJson);
        const provider = resolveObservationProvider(
          [
            typeof selection?.instanceId === "string" ? selection.instanceId : null,
            run?.provider,
            row.threadDefaultProvider,
          ],
          settings,
        );
        if (provider === null) continue;
        const reportedTurnModel =
          Array.isArray(turnTokenUsageObj?.models) &&
          typeof turnTokenUsageObj.models[0] === "string"
            ? turnTokenUsageObj.models[0]
            : null;
        const model = pickConcreteModel(
          row.turnModel,
          reportedTurnModel,
          typeof selection?.model === "string" ? selection.model : null,
        );
        if (model === null) continue;
        const effort = extractModelSelectionEffort(selection, model);
        observations.push({
          projectId: ProjectId.make(row.projectId),
          threadId: ThreadId.make(row.threadId),
          threadTitle: row.threadTitle,
          threadArchived: row.threadArchivedAt !== null,
          timestampMs: turnTimestampMs,
          provider,
          model,
          effort,
          turns: 1,
          totals: perTurn,
          reportedCostUsd: null,
        });
        continue;
      }

      const cumulative = normalizeCumulativeUsage(parseJsonObject(row.tokenUsageJson));
      if (cumulative !== null) {
        providerThreadsWithAnyTurnUsage.add(row.providerThreadId);
        if (inWindow(turnTimestampMs)) {
          const run = resolveRunForTurn(row, turnTimestampMs);
          const candidate: CumulativeCandidate = {
            row,
            timestampMs: turnTimestampMs,
            usage: cumulative,
            run,
          };
          const list = cumulativeInWindowByPt.get(row.providerThreadId);
          if (list) list.push(candidate);
          else cumulativeInWindowByPt.set(row.providerThreadId, [candidate]);
        } else if (isBeforeWindow(turnTimestampMs)) {
          cumulativeBeforeWindowByPt.set(row.providerThreadId, cumulative);
        }
      }
    }

    // Fetch at most one latest pre-window cumulative snapshot per cumulative-only provider thread.
    const cumulativePtsNeedingBaseline = [...cumulativeInWindowByPt.keys()].filter(
      (ptId) => !providerThreadsWithPerTurn.has(ptId) && !cumulativeBeforeWindowByPt.has(ptId),
    );
    if (cumulativePtsNeedingBaseline.length > 0) {
      const baselineRows = yield* Effect.forEach(
        chunkArray(cumulativePtsNeedingBaseline, SQL_IN_CHUNK_SIZE),
        (chunk) =>
          sql<BaselineTurnSqlRow>`
            SELECT
              provider_thread_id AS "providerThreadId",
              token_usage_json AS "tokenUsageJson"
            FROM (
              SELECT
                provider_thread_id,
                json_extract(payload_json, '$.tokenUsage') AS token_usage_json,
                ROW_NUMBER() OVER (
                  PARTITION BY provider_thread_id
                  ORDER BY ordinal DESC
                ) AS row_num
              FROM orchestration_v2_projection_provider_turns
              WHERE ${sql.in("provider_thread_id", chunk)}
                AND COALESCE(completed_at, started_at) < ${bounds.coarseStartIso}
                AND COALESCE(json_extract(payload_json, '$.promptDropped'), 0) != 1
                AND COALESCE(json_extract(payload_json, '$.turnTokenUsage.localCommand'), 0) != 1
                AND json_type(payload_json, '$.tokenUsage') = 'object'
                AND (
                  json_type(payload_json, '$.tokenUsage.inputTokens') IN ('integer', 'real')
                  OR json_type(payload_json, '$.tokenUsage.outputTokens') IN ('integer', 'real')
                )
            )
            WHERE row_num = 1
          `,
      ).pipe(
        Effect.map((chunks) => chunks.flat()),
        Effect.mapError(
          (cause) =>
            new UsageReadError({
              reason: "scanFailed",
              detail: "Could not read baseline cumulative token snapshots.",
              cause,
            }),
        ),
      );
      for (const row of baselineRows) {
        if (cumulativeBeforeWindowByPt.has(row.providerThreadId)) continue;
        const cumulative = normalizeCumulativeUsage(parseJsonObject(row.tokenUsageJson));
        if (cumulative !== null) {
          cumulativeBeforeWindowByPt.set(row.providerThreadId, cumulative);
        }
      }
    }

    // Step cumulative deltas turn-by-turn so mid-window model/effort switches stay attributed accurately.
    for (const [providerThreadId, candidates] of cumulativeInWindowByPt) {
      if (providerThreadsWithPerTurn.has(providerThreadId) || candidates.length === 0) continue;
      let previous = cumulativeBeforeWindowByPt.get(providerThreadId) ?? null;
      for (const candidate of candidates) {
        const delta = subtractCumulativeUsage(candidate.usage, previous);
        previous = candidate.usage;
        if (totalTokens(delta) === 0) continue;
        const selection =
          candidate.run?.modelSelection ??
          readThreadSelection(candidate.row.threadId, candidate.row.threadModelSelectionJson);
        const provider = resolveObservationProvider(
          [
            typeof selection?.instanceId === "string" ? selection.instanceId : null,
            candidate.run?.provider,
            candidate.row.threadDefaultProvider,
          ],
          settings,
        );
        if (provider === null) continue;
        const model = pickConcreteModel(
          candidate.row.turnModel,
          typeof selection?.model === "string" ? selection.model : null,
        );
        if (model === null) continue;
        const effort = extractModelSelectionEffort(selection, model);
        observations.push({
          projectId: ProjectId.make(candidate.row.projectId),
          threadId: ThreadId.make(candidate.row.threadId),
          threadTitle: candidate.row.threadTitle,
          threadArchived: candidate.row.threadArchivedAt !== null,
          timestampMs: candidate.timestampMs,
          provider,
          model,
          effort,
          turns: 1,
          totals: delta,
          reportedCostUsd: null,
        });
      }
    }

    // Before falling back to lifetime `contextUsage`, exclude any provider thread that has ever
    // recorded turn-level token usage (even prior to this window) so old lifetime totals are never
    // double-counted when metadata or an unavailable turn updates `provider_threads.updated_at`.
    const contextFallbackCandidates = providerThreadRows.filter(
      (row) =>
        !providerThreadsWithAnyTurnUsage.has(row.providerThreadId) && row.contextUsageJson !== null,
    );
    if (contextFallbackCandidates.length > 0) {
      const candidateIds = [
        ...new Set(contextFallbackCandidates.map((row) => row.providerThreadId)),
      ];
      const historicalTurnPts = yield* Effect.forEach(
        chunkArray(candidateIds, SQL_IN_CHUNK_SIZE),
        (chunk) =>
          sql<ProviderThreadIdSqlRow>`
            SELECT DISTINCT provider_thread_id AS "providerThreadId"
            FROM orchestration_v2_projection_provider_turns
            WHERE ${sql.in("provider_thread_id", chunk)}
              AND COALESCE(json_extract(payload_json, '$.promptDropped'), 0) != 1
              AND COALESCE(json_extract(payload_json, '$.turnTokenUsage.localCommand'), 0) != 1
              AND (
                (
                  json_type(payload_json, '$.turnTokenUsage') = 'object'
                  AND COALESCE(json_extract(payload_json, '$.turnTokenUsage.usageStatus'), '') != 'unavailable'
                )
                OR (
                  json_type(payload_json, '$.tokenUsage') = 'object'
                  AND (
                    json_type(payload_json, '$.tokenUsage.inputTokens') IN ('integer', 'real')
                    OR json_type(payload_json, '$.tokenUsage.outputTokens') IN ('integer', 'real')
                  )
                )
              )
          `,
      ).pipe(
        Effect.map((chunks) => chunks.flat()),
        Effect.mapError(
          (cause) =>
            new UsageReadError({
              reason: "scanFailed",
              detail: "Could not verify historical turn usage for contextUsage fallback.",
              cause,
            }),
        ),
      );
      for (const row of historicalTurnPts) {
        providerThreadsWithAnyTurnUsage.add(row.providerThreadId);
      }
    }

    for (const row of contextFallbackCandidates) {
      if (providerThreadsWithAnyTurnUsage.has(row.providerThreadId)) continue;
      const updatedMs = parseTimestampMs(row.updatedAt);
      if (updatedMs === null || !inWindow(updatedMs)) continue;
      const ptRuns = runsByProviderThreadId.get(row.providerThreadId);
      // Skip lifetime contextUsage if the provider thread has recorded runs and none ran in this window.
      if (
        ptRuns &&
        ptRuns.length > 0 &&
        !ptRuns.some((run) => inWindow(run.completedMs ?? run.requestedMs))
      ) {
        continue;
      }
      const contextUsage = parseJsonObject(row.contextUsageJson);
      if (!contextUsage) continue;
      const totals = normalizeCumulativeUsage(contextUsage);
      const reportedCostUsd = readReportedUsdCost(contextUsage);
      if (totals === null && reportedCostUsd === null) continue;
      const latestRun = ptRuns?.[ptRuns.length - 1] ?? null;
      const selection =
        latestRun?.modelSelection ??
        readThreadSelection(row.threadId, row.threadModelSelectionJson);
      const provider = resolveObservationProvider(
        [
          typeof selection?.instanceId === "string" ? selection.instanceId : null,
          latestRun?.provider,
          row.provider,
          row.threadDefaultProvider,
        ],
        settings,
      );
      if (provider === null) continue;
      const model = pickConcreteModel(
        typeof selection?.model === "string" ? selection.model : null,
      );
      if (model === null) continue;
      const effort = extractModelSelectionEffort(selection, model);
      observations.push({
        projectId: ProjectId.make(row.projectId),
        threadId: ThreadId.make(row.threadId),
        threadTitle: row.threadTitle,
        threadArchived: row.threadArchivedAt !== null,
        timestampMs: updatedMs,
        provider,
        model,
        effort,
        turns: Math.max(1, ptRuns?.length ?? 1),
        totals: totals ?? EMPTY_TOTALS,
        reportedCostUsd,
      });
    }

    const filteredObservations =
      providerFilter === null
        ? observations
        : observations.filter((obs) => providerFilter.has(obs.provider));

    const overrides = createOverrideRateTable(settings.usagePriceOverrides);
    const aliases = resolveModelAliases(settings.usageModelAliases);
    const candidateModels = new Set<string>();
    for (const obs of filteredObservations) {
      const aliased = aliases.get(obs.model) ?? obs.model;
      if (lookupOverrideRate(overrides, aliased, obs.model) !== null) continue;
      candidateModels.add(aliased);
      const mapped = providerRateModels.get(obs.provider)?.(aliased);
      if (mapped && mapped !== aliased) candidateModels.add(mapped);
    }

    const { rates, pricing } = yield* usageService.readCurrentRates(candidateModels);

    const projectMap = new Map<string, MutableProject>();
    let grandTotalTokens = 0;
    let grandTotalCostUsd = 0;

    const recordSlice = (
      map: Map<string, MutableSlice>,
      obs: AttributedObservation,
      displayModel: string,
      costUsd: number,
      costSource: UsageCostSource,
    ) => {
      const sliceKey = `${obs.provider}\0${displayModel}\0${obs.effort ?? ""}`;
      let slice = map.get(sliceKey);
      if (!slice) {
        slice = {
          provider: obs.provider,
          model: displayModel,
          effort: obs.effort,
          turns: 0,
          totals: { ...EMPTY_TOTALS },
          costUsd: 0,
          pricedCount: 0,
          unpricedCount: 0,
          providerReportedCount: 0,
        };
        map.set(sliceKey, slice);
      }
      slice.turns += obs.turns;
      addTotals(slice.totals, obs.totals);
      slice.costUsd += costUsd;
      if (costSource === "unpriced") slice.unpricedCount += 1;
      else if (costSource === "providerReported") slice.providerReportedCount += 1;
      else slice.pricedCount += 1;
    };

    const priceObservation = (table: RateTable, obs: AttributedObservation) => {
      const aliasedModel = aliases.get(obs.model) ?? obs.model;
      const matchedOverride = lookupOverrideRate(overrides, aliasedModel, obs.model);
      const effectiveOverrides =
        matchedOverride === null ? undefined : new Map([[aliasedModel.trim(), matchedOverride]]);
      const rateModel = providerRateModels.get(obs.provider)?.(aliasedModel);
      const priced = priceUsage(
        table,
        {
          model: aliasedModel,
          ...(rateModel && rateModel !== aliasedModel ? { rateModel } : {}),
          totals: obs.totals,
          speed: "standard",
          reportedCostUsd: obs.reportedCostUsd,
        },
        effectiveOverrides,
      );
      return { displayModel: aliasedModel, priced };
    };

    for (const obs of filteredObservations) {
      const { displayModel, priced } = priceObservation(rates, obs);
      const obsTokens = totalTokens(obs.totals);
      grandTotalTokens += obsTokens;
      grandTotalCostUsd += priced.costUsd;

      let project = projectMap.get(obs.projectId);
      if (!project) {
        const meta = projectById.get(obs.projectId);
        project = {
          projectId: obs.projectId,
          projectTitle: meta?.title ?? obs.projectId,
          workspaceRoot: meta?.workspaceRoot ?? null,
          archived: meta?.archivedAt != null,
          turns: 0,
          totals: { ...EMPTY_TOTALS },
          costUsd: 0,
          pricedCount: 0,
          unpricedCount: 0,
          providerReportedCount: 0,
          slices: new Map(),
          threads: new Map(),
        };
        projectMap.set(obs.projectId, project);
      }

      project.turns += obs.turns;
      addTotals(project.totals, obs.totals);
      project.costUsd += priced.costUsd;
      if (priced.costSource === "unpriced") project.unpricedCount += 1;
      else if (priced.costSource === "providerReported") project.providerReportedCount += 1;
      else project.pricedCount += 1;
      recordSlice(project.slices, obs, displayModel, priced.costUsd, priced.costSource);

      let thread = project.threads.get(obs.threadId);
      if (!thread) {
        thread = {
          threadId: obs.threadId,
          title: obs.threadTitle,
          archived: obs.threadArchived,
          lastActivityMs: obs.timestampMs,
          turns: 0,
          totals: { ...EMPTY_TOTALS },
          costUsd: 0,
          pricedCount: 0,
          unpricedCount: 0,
          providerReportedCount: 0,
          slices: new Map(),
        };
        project.threads.set(obs.threadId, thread);
      }

      thread.lastActivityMs = Math.max(thread.lastActivityMs, obs.timestampMs);
      thread.turns += obs.turns;
      addTotals(thread.totals, obs.totals);
      thread.costUsd += priced.costUsd;
      if (priced.costSource === "unpriced") thread.unpricedCount += 1;
      else if (priced.costSource === "providerReported") thread.providerReportedCount += 1;
      else thread.pricedCount += 1;
      recordSlice(thread.slices, obs, displayModel, priced.costUsd, priced.costSource);
    }

    const projects: UsageProjectBreakdown[] = [...projectMap.values()]
      .map((project) => {
        const allThreads: UsageThreadBreakdown[] = [...project.threads.values()]
          .map((thread) => ({
            threadId: thread.threadId,
            title: thread.title,
            archived: thread.archived,
            lastActivityAt: new Date(thread.lastActivityMs).toISOString(),
            turns: thread.turns,
            totals: { ...thread.totals },
            costUsd: roundUsd(thread.costUsd),
            costSource: resolveAggregateCostSource(thread),
            slices: finalizeSlices(thread.slices),
          }))
          .sort(
            (a, b) =>
              totalTokens(b.totals) - totalTokens(a.totals) ||
              b.costUsd - a.costUsd ||
              b.lastActivityAt.localeCompare(a.lastActivityAt),
          );
        const cappedThreads = allThreads.slice(0, MAX_THREADS_PER_PROJECT);
        return {
          projectId: project.projectId,
          projectTitle: project.projectTitle,
          workspaceRoot: project.workspaceRoot,
          archived: project.archived,
          threadCount: allThreads.length,
          turns: project.turns,
          totals: { ...project.totals },
          costUsd: roundUsd(project.costUsd),
          costSource: resolveAggregateCostSource(project),
          slices: finalizeSlices(project.slices),
          threads: cappedThreads,
          omittedThreadCount: Math.max(0, allThreads.length - cappedThreads.length),
        };
      })
      .sort(
        (a, b) =>
          totalTokens(b.totals) - totalTokens(a.totals) ||
          b.costUsd - a.costUsd ||
          a.projectTitle.localeCompare(b.projectTitle),
      );

    return {
      readAt,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      timeZone: input.timeZone,
      pricing,
      totalTokens: grandTotalTokens,
      totalCostUsd: roundUsd(grandTotalCostUsd),
      projects,
    } satisfies UsageBreakdownResult;
  });

  return { readBreakdown } as const;
});

export const layer = Layer.effect(UsageBreakdownService, make);
