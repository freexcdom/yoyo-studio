import { DEFAULT_SERVER_SETTINGS, UsageDay } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSettings from "../serverSettings.ts";
import { parseRateTable } from "./usagePricing.ts";
import {
  extractModelSelectionEffort,
  resolveUsageProviderKind,
  UsageBreakdownService,
  layer as usageBreakdownLayer,
} from "./UsageBreakdownService.ts";
import * as UsageService from "./UsageService.ts";

const SCHEMA_STATEMENTS = [
  `CREATE TABLE projection_projects (
    project_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    workspace_root TEXT NOT NULL,
    archived_at TEXT,
    deleted_at TEXT
  )`,
  `CREATE TABLE orchestration_v2_projection_threads (
    thread_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    default_provider TEXT NOT NULL,
    archived_at TEXT,
    deleted_at TEXT,
    updated_at TEXT NOT NULL,
    payload_json TEXT NOT NULL
  )`,
  `CREATE TABLE orchestration_v2_projection_runs (
    run_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    provider TEXT NOT NULL,
    provider_thread_id TEXT,
    status TEXT NOT NULL,
    requested_at TEXT NOT NULL,
    completed_at TEXT,
    payload_json TEXT NOT NULL
  )`,
  `CREATE TABLE orchestration_v2_projection_run_attempts (
    attempt_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    provider_turn_id TEXT
  )`,
  `CREATE TABLE orchestration_v2_projection_provider_threads (
    provider_thread_id TEXT PRIMARY KEY,
    thread_id TEXT,
    provider TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    payload_json TEXT NOT NULL
  )`,
  `CREATE TABLE orchestration_v2_projection_provider_turns (
    provider_turn_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    provider_thread_id TEXT NOT NULL,
    run_attempt_id TEXT,
    ordinal INTEGER NOT NULL,
    status TEXT NOT NULL,
    started_at TEXT,
    completed_at TEXT,
    payload_json TEXT NOT NULL
  )`,
];

const TEST_RATE_TABLE = parseRateTable({
  "gemini/gemini-4-neon": {
    input_cost_per_token: 3e-6,
    cache_read_input_token_cost: 1.5e-7,
    output_cost_per_token: 15e-6,
  },
  "gemini/gemini-helium": {
    input_cost_per_token: 1.5e-6,
    cache_read_input_token_cost: 7.5e-8,
    output_cost_per_token: 7.5e-6,
  },
  "gemini/gemini-4-helium": {
    alias_of: "gemini/gemini-helium",
  },
  "gpt-6.2-sol": {
    input_cost_per_token: 2e-6,
    cache_read_input_token_cost: 1e-7,
    cache_creation_input_token_cost: 2.5e-6,
    output_cost_per_token: 10e-6,
  },
});

const makeTestLayer = () => {
  const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const settingsLayer = Layer.succeed(ServerSettings.ServerSettingsService, {
    getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
  } as unknown as ServerSettings.ServerSettingsService["Service"]);
  const usageLayer = Layer.succeed(UsageService.UsageService, {
    readCurrentRates: () =>
      Effect.succeed({
        rates: TEST_RATE_TABLE,
        pricing: {
          status: "fresh" as const,
          source: "test://rates",
          fetchedAt: "2026-12-25T10:00:00.000Z",
          knownModels: TEST_RATE_TABLE.size,
        },
      }),
  } as unknown as UsageService.UsageService["Service"]);

  return Layer.mergeAll(
    sqlLayer,
    usageBreakdownLayer.pipe(Layer.provide(Layer.mergeAll(sqlLayer, settingsLayer, usageLayer))),
  );
};

describe("UsageBreakdownService", () => {
  it("extracts effort from array options, legacy objects, boolean thinking, and trailing suffixes", () => {
    assert.strictEqual(
      extractModelSelectionEffort({
        model: "gpt-6.2-sol",
        options: [{ id: "reasoningEffort", value: "High" }],
      }),
      "high",
    );
    assert.strictEqual(
      extractModelSelectionEffort({
        model: "gemini-4-neon",
        options: [{ id: "effort", value: "xhigh" }],
      }),
      "xhigh",
    );
    assert.strictEqual(
      extractModelSelectionEffort({
        model: "custom-model",
        options: { thought_level: "medium" },
      }),
      "medium",
    );
    assert.strictEqual(
      extractModelSelectionEffort({
        model: "claude-opus-5-5",
        options: [{ id: "thinking", value: true }],
      }),
      "thinking",
    );
    assert.strictEqual(extractModelSelectionEffort({ model: "claude-opus-5-5-high" }), "high");
    assert.strictEqual(extractModelSelectionEffort({ model: "gemini-4-neon-s" }), null);
    assert.strictEqual(resolveUsageProviderKind("claudeAgent"), "claude");
    assert.strictEqual(resolveUsageProviderKind("antigravity"), "antigravity");
  });

  it.effect(
    "aggregates project, thread, model, and effort usage with live pricing, cumulative baseline delta, and rolled-back exclusion",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* UsageBreakdownService;
        for (const stmt of SCHEMA_STATEMENTS) {
          yield* sql.unsafe(stmt);
        }

        // Projects
        yield* sql.unsafe(
          `INSERT INTO projection_projects VALUES ('proj-alpha', 'Alpha Studio', '/work/alpha', NULL, NULL)`,
        );
        yield* sql.unsafe(
          `INSERT INTO projection_projects VALUES ('proj-beta', 'Beta App', '/work/beta', '2026-12-20T00:00:00.000Z', NULL)`,
        );

        // Threads (including one deleted thread that must be excluded)
        yield* sql.unsafe(
          `INSERT INTO orchestration_v2_projection_threads VALUES
            ('thread-a1', 'proj-alpha', 'Fix pricing & breakdown', 'antigravity', NULL, NULL, '2026-12-25T10:00:00.000Z', '{}'),
            ('thread-b1', 'proj-beta', 'Cumulative legacy thread', 'codex', NULL, NULL, '2026-12-25T10:00:00.000Z', '{}'),
            ('thread-del', 'proj-alpha', 'Deleted thread', 'codex', NULL, '2026-12-25T09:00:00.000Z', '2026-12-25T09:00:00.000Z', '{}')`,
        );

        // Runs: thread-a1 uses gemini-4-neon-s (xhigh) and gemini-4-helium (default) plus a rolled-back run
        yield* sql.unsafe(
          `INSERT INTO orchestration_v2_projection_runs VALUES
            ('run-a1', 'thread-a1', 1, 'antigravity', 'pt-a1', 'completed', '2026-12-25T08:00:00.000Z', '2026-12-25T08:02:00.000Z', ?),
            ('run-a2', 'thread-a1', 2, 'antigravity', 'pt-a1', 'completed', '2026-12-25T09:00:00.000Z', '2026-12-25T09:02:00.000Z', ?),
            ('run-a3-rb', 'thread-a1', 3, 'antigravity', 'pt-a1', 'rolled_back', '2026-12-25T09:30:00.000Z', '2026-12-25T09:31:00.000Z', ?),
            ('run-b1', 'thread-b1', 1, 'codex', 'pt-b1', 'completed', '2026-12-25T08:30:00.000Z', '2026-12-25T08:35:00.000Z', ?)`,
          [
            JSON.stringify({
              modelSelection: {
                instanceId: "antigravity",
                model: "gemini-4-neon-s",
                options: [{ id: "effort", value: "xhigh" }],
              },
            }),
            JSON.stringify({
              modelSelection: {
                instanceId: "antigravity",
                model: "gemini-4-helium",
                options: [],
              },
            }),
            JSON.stringify({
              modelSelection: {
                instanceId: "antigravity",
                model: "gemini-4-neon",
                options: [{ id: "effort", value: "high" }],
              },
            }),
            JSON.stringify({
              modelSelection: {
                instanceId: "codex",
                model: "gpt-6.2-sol",
                options: [{ id: "reasoningEffort", value: "high" }],
              },
            }),
          ],
        );

        yield* sql.unsafe(
          `INSERT INTO orchestration_v2_projection_run_attempts VALUES
            ('att-a1', 'thread-a1', 'run-a1', 'turn-a1'),
            ('att-a2', 'thread-a1', 'run-a2', 'turn-a2'),
            ('att-a3', 'thread-a1', 'run-a3-rb', 'turn-a3'),
            ('att-b1', 'thread-b1', 'run-b1', 'turn-b2')`,
        );

        // Turns: per-turn for thread-a1, cumulative before+inside window for thread-b1, plus deleted thread turn
        yield* sql.unsafe(
          `INSERT INTO orchestration_v2_projection_provider_turns VALUES
            ('turn-a1', 'thread-a1', 'pt-a1', 'att-a1', 1, 'completed', '2026-12-25T08:00:00.000Z', '2026-12-25T08:02:00.000Z', ?),
            ('turn-a2', 'thread-a1', 'pt-a1', 'att-a2', 2, 'completed', '2026-12-25T09:00:00.000Z', '2026-12-25T09:02:00.000Z', ?),
            ('turn-a3', 'thread-a1', 'pt-a1', 'att-a3', 3, 'completed', '2026-12-25T09:30:00.000Z', '2026-12-25T09:31:00.000Z', ?),
            ('turn-b1-old', 'thread-b1', 'pt-b1', NULL, 1, 'completed', '2026-12-20T08:00:00.000Z', '2026-12-20T08:02:00.000Z', ?),
            ('turn-b2', 'thread-b1', 'pt-b1', 'att-b1', 2, 'completed', '2026-12-25T08:30:00.000Z', '2026-12-25T08:35:00.000Z', ?),
            ('turn-del', 'thread-del', 'pt-del', NULL, 1, 'completed', '2026-12-25T08:00:00.000Z', '2026-12-25T08:01:00.000Z', ?)`,
          [
            JSON.stringify({
              model: "gemini-4-neon-s",
              turnTokenUsage: {
                usageStatus: "complete",
                inputTokens: 1_000_000,
                cachedInputTokens: 800_000,
                cacheCreationTokens: 0,
                outputTokens: 100_000,
                reasoningTokens: 20_000,
              },
            }),
            JSON.stringify({
              model: "gemini-4-helium",
              turnTokenUsage: {
                usageStatus: "complete",
                inputTokens: 500_000,
                cachedInputTokens: 400_000,
                cacheCreationTokens: 0,
                outputTokens: 50_000,
                reasoningTokens: 0,
              },
            }),
            // Rolled back turn (must be ignored!)
            JSON.stringify({
              model: "gemini-4-neon",
              turnTokenUsage: {
                usageStatus: "complete",
                inputTokens: 9_000_000,
                cachedInputTokens: 0,
                cacheCreationTokens: 0,
                outputTokens: 1_000_000,
              },
            }),
            // Pre-window cumulative snapshot for thread-b1: 1M in (500k cached), 100k out
            JSON.stringify({
              model: "gpt-6.2-sol",
              tokenUsage: {
                inputTokens: 1_000_000,
                cachedInputTokens: 500_000,
                outputTokens: 100_000,
                updatedAt: "2026-12-20T08:02:00.000Z",
              },
            }),
            // In-window cumulative snapshot for thread-b1: 1.5M in (900k cached), 150k out -> delta 500k in (400k cached, 100k uncached), 50k out
            JSON.stringify({
              model: "gpt-6.2-sol",
              tokenUsage: {
                inputTokens: 1_500_000,
                cachedInputTokens: 900_000,
                outputTokens: 150_000,
                updatedAt: "2026-12-25T08:35:00.000Z",
              },
            }),
            // Deleted thread turn (must be ignored!)
            JSON.stringify({
              model: "gpt-6.2-sol",
              turnTokenUsage: {
                usageStatus: "complete",
                inputTokens: 5_000_000,
                outputTokens: 500_000,
              },
            }),
          ],
        );

        const result = yield* service.readBreakdown({
          sinceDay: UsageDay.make("2026-12-25"),
          untilDay: UsageDay.make("2026-12-25"),
          timeZone: "UTC",
        });

        assert.strictEqual(result.projects.length, 2);

        const alpha = result.projects[0]!;
        assert.strictEqual(alpha.projectId, "proj-alpha");
        assert.strictEqual(alpha.projectTitle, "Alpha Studio");
        assert.strictEqual(alpha.threadCount, 1);
        assert.strictEqual(alpha.turns, 2);
        // Neon-s: (200k*3 + 800k*0.15 + 100k*15)/1M = 0.6 + 0.12 + 1.5 = $2.22
        // Helium: (100k*1.5 + 400k*0.075 + 50k*7.5)/1M = 0.15 + 0.03 + 0.375 = $0.555
        assert.closeTo(alpha.costUsd, 2.775, 1e-6);
        assert.strictEqual(alpha.costSource, "modelPriced");
        assert.deepStrictEqual(
          alpha.slices.map((s) => [s.model, s.effort, s.turns, s.costSource]),
          [
            ["gemini-4-neon-s", "xhigh", 1, "modelPriced"],
            ["gemini-4-helium", null, 1, "modelPriced"],
          ],
        );

        const beta = result.projects[1]!;
        assert.strictEqual(beta.projectId, "proj-beta");
        assert.strictEqual(beta.archived, true);
        assert.strictEqual(beta.threads[0]?.slices[0]?.model, "gpt-6.2-sol");
        assert.strictEqual(beta.threads[0]?.slices[0]?.effort, "high");
        // Delta = 100k uncached ($0.20) + 400k cached ($0.04) + 50k output ($0.50) = $0.74
        assert.closeTo(beta.costUsd, 0.74, 1e-6);

        // Provider filter excludes Codex cleanly.
        const antigravityOnly = yield* service.readBreakdown({
          sinceDay: UsageDay.make("2026-12-25"),
          untilDay: UsageDay.make("2026-12-25"),
          timeZone: "UTC",
          providers: ["antigravity"],
        });
        assert.deepStrictEqual(
          antigravityOnly.projects.map((p) => p.projectId),
          ["proj-alpha"],
        );
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "guards against lifetime contextUsage double-counts, honors pre-alias overrides, resolves deleted custom instances, steps cumulative switches, and skips localCommand",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* UsageBreakdownService;
        for (const stmt of SCHEMA_STATEMENTS) {
          yield* sql.unsafe(stmt);
        }

        yield* sql.unsafe(
          `INSERT INTO projection_projects VALUES ('proj-edge', 'Edge Suite', '/work/edge', NULL, NULL)`,
        );

        yield* sql.unsafe(
          `INSERT INTO orchestration_v2_projection_threads VALUES
            ('thread-old-ctx', 'proj-edge', 'Old thread touched today', 'codex', NULL, NULL, '2026-12-25T10:00:00.000Z', '{}'),
            ('thread-deleted-inst', 'proj-edge', 'Deleted custom instance', 'codex', NULL, NULL, '2026-12-25T10:00:00.000Z', '{}'),
            ('thread-cum-switch', 'proj-edge', 'Cumulative switch + localCommand', 'codex', NULL, NULL, '2026-12-25T10:00:00.000Z', '{}')`,
        );

        // 1. Old thread whose turn usage was 10 days ago, but provider_threads.updated_at was touched today.
        yield* sql.unsafe(
          `INSERT INTO orchestration_v2_projection_provider_threads VALUES
            ('pt-old-ctx', 'thread-old-ctx', 'codex', '2026-12-25T09:00:00.000Z', ?)`,
          [
            JSON.stringify({
              contextUsage: {
                inputTokens: 9_000_000,
                outputTokens: 1_000_000,
              },
            }),
          ],
        );
        yield* sql.unsafe(
          `INSERT INTO orchestration_v2_projection_provider_turns VALUES
            ('turn-old-1', 'thread-old-ctx', 'pt-old-ctx', NULL, 1, 'completed', '2026-12-10T08:00:00.000Z', '2026-12-10T08:01:00.000Z', ?)`,
          [
            JSON.stringify({
              model: "gpt-6.2-sol",
              turnTokenUsage: {
                usageStatus: "complete",
                inputTokens: 9_000_000,
                outputTokens: 1_000_000,
              },
            }),
          ],
        );

        // 2. Thread with a deleted custom instanceId ("codex-work") and pre-alias custom model override.
        yield* sql.unsafe(
          `INSERT INTO orchestration_v2_projection_runs VALUES
            ('run-del-inst', 'thread-deleted-inst', 1, 'codex', 'pt-del-inst', 'completed', '2026-12-25T08:00:00.000Z', '2026-12-25T08:01:00.000Z', ?)`,
          [
            JSON.stringify({
              modelSelection: {
                instanceId: "codex-work-deleted",
                model: "my-custom-alias",
                options: [{ id: "reasoningEffort", value: "high" }],
              },
            }),
          ],
        );
        yield* sql.unsafe(
          `INSERT INTO orchestration_v2_projection_run_attempts VALUES
            ('att-del-inst', 'thread-deleted-inst', 'run-del-inst', 'turn-del-inst')`,
        );
        yield* sql.unsafe(
          `INSERT INTO orchestration_v2_projection_provider_turns VALUES
            ('turn-del-inst', 'thread-deleted-inst', 'pt-del-inst', 'att-del-inst', 1, 'completed', '2026-12-25T08:00:00.000Z', '2026-12-25T08:01:00.000Z', ?)`,
          [
            JSON.stringify({
              model: "my-custom-alias",
              turnTokenUsage: {
                usageStatus: "complete",
                inputTokens: 1_000_000,
                cachedInputTokens: 0,
                cacheCreationTokens: 0,
                outputTokens: 100_000,
              },
            }),
          ],
        );

        // 3. Cumulative-only thread switching effort mid-window + a localCommand turn carrying tokenUsage.
        yield* sql.unsafe(
          `INSERT INTO orchestration_v2_projection_runs VALUES
            ('run-cs-1', 'thread-cum-switch', 1, 'codex', 'pt-cs', 'completed', '2026-12-25T08:00:00.000Z', '2026-12-25T08:02:00.000Z', ?),
            ('run-cs-2', 'thread-cum-switch', 2, 'codex', 'pt-cs', 'completed', '2026-12-25T09:00:00.000Z', '2026-12-25T09:02:00.000Z', ?)`,
          [
            JSON.stringify({
              modelSelection: {
                instanceId: "codex",
                model: "gpt-6.2-sol",
                options: [{ id: "reasoningEffort", value: "medium" }],
              },
            }),
            JSON.stringify({
              modelSelection: {
                instanceId: "codex",
                model: "gpt-6.2-sol",
                options: [{ id: "reasoningEffort", value: "xhigh" }],
              },
            }),
          ],
        );
        yield* sql.unsafe(
          `INSERT INTO orchestration_v2_projection_run_attempts VALUES
            ('att-cs-1', 'thread-cum-switch', 'run-cs-1', 'turn-cs-1'),
            ('att-cs-2', 'thread-cum-switch', 'run-cs-2', 'turn-cs-2')`,
        );
        yield* sql.unsafe(
          `INSERT INTO orchestration_v2_projection_provider_turns VALUES
            ('turn-cs-1', 'thread-cum-switch', 'pt-cs', 'att-cs-1', 1, 'completed', '2026-12-25T08:00:00.000Z', '2026-12-25T08:02:00.000Z', ?),
            ('turn-cs-local', 'thread-cum-switch', 'pt-cs', NULL, 2, 'completed', '2026-12-25T08:30:00.000Z', '2026-12-25T08:30:05.000Z', ?),
            ('turn-cs-2', 'thread-cum-switch', 'pt-cs', 'att-cs-2', 3, 'completed', '2026-12-25T09:00:00.000Z', '2026-12-25T09:02:00.000Z', ?)`,
          [
            JSON.stringify({
              model: "gpt-6.2-sol",
              tokenUsage: { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 10_000 },
            }),
            // localCommand with huge stale cumulative tokenUsage must be ignored completely.
            JSON.stringify({
              model: "gpt-6.2-sol",
              turnTokenUsage: { localCommand: true },
              tokenUsage: { inputTokens: 9_999_999, cachedInputTokens: 0, outputTokens: 999_999 },
            }),
            JSON.stringify({
              model: "gpt-6.2-sol",
              tokenUsage: { inputTokens: 350_000, cachedInputTokens: 0, outputTokens: 30_000 },
            }),
          ],
        );

        const result = yield* service.readBreakdown({
          sinceDay: UsageDay.make("2026-12-25"),
          untilDay: UsageDay.make("2026-12-25"),
          timeZone: "UTC",
        });

        assert.strictEqual(result.projects.length, 1);
        const edge = result.projects[0]!;
        // thread-old-ctx must be excluded (no double-count of old lifetime contextUsage).
        assert.deepStrictEqual(edge.threads.map((t) => t.threadId).sort(), [
          "thread-cum-switch",
          "thread-deleted-inst",
        ]);

        // Deleted custom instanceId still resolved via run.provider = "codex", and pre-alias override priced it:
        // 1M input * $10 + 100k output * $50 = $15.00 (overrides > aliased gpt-6.2-sol rate).
        const deletedInstThread = edge.threads.find((t) => t.threadId === "thread-deleted-inst")!;
        assert.closeTo(deletedInstThread.costUsd, 15, 1e-6);
        assert.strictEqual(deletedInstThread.slices[0]?.provider, "codex");
        assert.strictEqual(deletedInstThread.slices[0]?.model, "gpt-6.2-sol");

        // Cumulative switch attributed 100k/10k to medium and 250k/20k to xhigh (ignoring localCommand).
        const cumSwitchThread = edge.threads.find((t) => t.threadId === "thread-cum-switch")!;
        const byEffort = new Map(cumSwitchThread.slices.map((s) => [s.effort, s]));
        assert.strictEqual(byEffort.get("medium")?.totals.uncachedInputTokens, 100_000);
        assert.strictEqual(byEffort.get("medium")?.totals.outputTokens, 10_000);
        assert.strictEqual(byEffort.get("xhigh")?.totals.uncachedInputTokens, 250_000);
        assert.strictEqual(byEffort.get("xhigh")?.totals.outputTokens, 20_000);
      }).pipe(
        Effect.provide(
          (() => {
            const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
            const settingsLayer = Layer.succeed(ServerSettings.ServerSettingsService, {
              getSettings: Effect.succeed({
                ...DEFAULT_SERVER_SETTINGS,
                usageModelAliases: { "my-custom-alias": "gpt-6.2-sol" },
                usagePriceOverrides: {
                  "my-custom-alias": {
                    inputCostPerMillionTokens: 10,
                    outputCostPerMillionTokens: 50,
                  },
                },
              }),
            } as unknown as ServerSettings.ServerSettingsService["Service"]);
            const usageLayer = Layer.succeed(UsageService.UsageService, {
              readCurrentRates: () =>
                Effect.succeed({
                  rates: TEST_RATE_TABLE,
                  pricing: {
                    status: "fresh" as const,
                    source: "test://rates",
                    fetchedAt: "2026-12-25T10:00:00.000Z",
                    knownModels: TEST_RATE_TABLE.size,
                  },
                }),
            } as unknown as UsageService.UsageService["Service"]);
            return Layer.mergeAll(
              sqlLayer,
              usageBreakdownLayer.pipe(
                Layer.provide(Layer.mergeAll(sqlLayer, settingsLayer, usageLayer)),
              ),
            );
          })(),
        ),
      ),
  );
});
