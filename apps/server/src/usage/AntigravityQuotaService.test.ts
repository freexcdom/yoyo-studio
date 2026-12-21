import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as AntigravityCooldown from "../provider/AntigravityCooldown.ts";
import * as AntigravityInstallation from "../provider/AntigravityInstallation.ts";
import * as AntigravityUsage from "../provider/Drivers/AntigravityUsage.ts";
import { extractAntigravityRateLimitCooldown } from "../provider/acp/AntigravityTurnOutcome.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  AntigravityQuotaService,
  aggregateAntigravityRollingWindows,
  buildAntigravityManualCheckEnvironment,
  layer as AntigravityQuotaServiceLayer,
  parseAntigravityOfficialQuotaOutput,
  sanitizeAntigravityCliOutput,
} from "./AntigravityQuotaService.ts";

const ALLOWED_ANTIGRAVITY_SERVER_SETTINGS: ServerSettingsValue = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    ...DEFAULT_SERVER_SETTINGS.providerInstances,
    [ProviderInstanceId.make("antigravity")]: {
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
      usageAccess: "allowed",
      config: { authMethod: "oauth-personal" },
      environment: [],
    },
  },
};

const OFFICIAL_JSON_FIXTURE = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response:
    "Gemini Models\tWeekly Limit Remaining\t70%\t2026-12-03T07:01:56Z\n" +
    "Gemini Models\tFive Hour Limit Remaining\t88%\t2026-11-30T05:14:47Z\n" +
    "Claude and GPT models\tWeekly Limit Remaining\t67%\t2026-12-03T01:26:18Z\n" +
    "Claude and GPT models\tFive Hour Limit Remaining\t88%\t2026-11-30T07:53:41Z\n",
  duration_seconds: 0,
  num_turns: 0,
  usage: {
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 0,
  },
  command: {
    name: "usage",
    data: {
      description: "Within each group, models share a weekly limit and a 5-hour limit.",
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Neon, Gemini 4 Argon",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.6991585493087769,
              reset_time: "2026-12-03T07:01:56Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.8788657188415527,
              reset_time: "2026-11-30T05:14:47Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.6688674688339233,
              reset_time: "2026-12-03T01:26:18Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.8783385753631592,
              reset_time: "2026-11-30T07:53:41Z",
            },
          ],
        },
      ],
    },
  },
});

const makeFakeHandle = (input: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
  readonly gate?: Deferred.Deferred<void>;
  readonly onKill?: (options?: unknown) => void;
}) => {
  const encoder = new TextEncoder();
  const wait = input.gate ? Deferred.await(input.gate) : Effect.void;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(4242),
    exitCode: wait.pipe(Effect.as(ChildProcessSpawner.ExitCode(input.exitCode ?? 0))),
    isRunning: Effect.succeed(false),
    kill: (options) => Effect.sync(() => input.onKill?.(options)),
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.fromEffect(wait).pipe(
      Stream.flatMap(() =>
        input.stdout ? Stream.make(encoder.encode(input.stdout)) : Stream.empty,
      ),
    ),
    stderr: input.stderr ? Stream.make(encoder.encode(input.stderr)) : Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
};

const makeRecord = (overrides: Partial<UsageRecord>): UsageRecord => ({
  provider: "antigravity",
  sessionId: "sess-1",
  timestampMs: 1_796_000_000_000,
  model: "gemini-4-neon",
  totals: {
    uncachedInputTokens: 100,
    cachedInputTokens: 50,
    cacheCreationTokens: 0,
    outputTokens: 30,
    reasoningTokens: 10,
  },
  reportedCostUsd: null,
  speed: "standard",
  dedupeKey: "k-1",
  ...overrides,
});

describe("AntigravityQuotaService", () => {
  it("parses official agy -p /usage JSON output and tab-separated fallback", () => {
    const parsed = parseAntigravityOfficialQuotaOutput(OFFICIAL_JSON_FIXTURE);
    assert.strictEqual(parsed.description, null);
    assert.strictEqual(parsed.groups.length, 2);
    assert.strictEqual(parsed.groups[0]?.name, "Gemini Models");
    assert.deepStrictEqual(
      parsed.groups[0]?.buckets.map((bucket) => ({
        id: bucket.id,
        window: bucket.window,
        remainingPercent: bucket.remainingPercent,
        resetTime: bucket.resetTime,
      })),
      [
        {
          id: "gemini-group-1-bucket-1-weekly",
          window: "weekly",
          remainingPercent: 70,
          resetTime: "2026-12-03T07:01:56.000Z",
        },
        {
          id: "gemini-group-1-bucket-2-5h",
          window: "5h",
          remainingPercent: 88,
          resetTime: "2026-11-30T05:14:47.000Z",
        },
      ],
    );

    const tsv = parseAntigravityOfficialQuotaOutput(
      "Gemini Models\tFive Hour Limit Remaining\t88%\t2026-11-30T05:14:47Z\n",
    );
    assert.strictEqual(tsv.groups.length, 1);
    assert.strictEqual(tsv.groups[0]?.buckets[0]?.window, "5h");
    assert.strictEqual(tsv.groups[0]?.buckets[0]?.remainingPercent, 88);
    assert.strictEqual(tsv.groups[0]?.buckets[0]?.resetTime, "2026-11-30T05:14:47.000Z");

    const zeroEpochJson = parseAntigravityOfficialQuotaOutput(
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Claude and GPT models",
                buckets: [
                  {
                    id: "3p-5h",
                    name: "Five Hour Limit Remaining",
                    window: "5h",
                    remaining_fraction: 1,
                    reset_time: "1970-01-01T00:00:00Z",
                  },
                  {
                    id: "3p-weekly",
                    name: "Weekly Limit Remaining",
                    window: "weekly",
                    remaining_fraction: 1,
                    reset_time: "0001-01-01T00:00:00Z",
                  },
                ],
              },
            ],
          },
        },
      }),
    );
    assert.strictEqual(zeroEpochJson.groups.length, 1);
    assert.strictEqual(zeroEpochJson.groups[0]?.buckets[0]?.resetTime, null);
    assert.strictEqual(zeroEpochJson.groups[0]?.buckets[1]?.resetTime, null);
    assert.isFalse(zeroEpochJson.rawOutput?.includes("1970-01-01") ?? false);

    const zeroEpochTsv = parseAntigravityOfficialQuotaOutput(
      "Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z\n",
    );
    assert.strictEqual(zeroEpochTsv.groups[0]?.buckets[0]?.resetTime, null);
  });

  it("redacts OAuth URLs from CLI output and strips isolated ACP env vars", () => {
    assert.strictEqual(
      sanitizeAntigravityCliOutput(
        "Authentication required. Visit https://accounts.google.com/o/oauth2/auth?state=secret123",
      ),
      "Authentication required. Visit [redacted URL]",
    );
    const cleaned = buildAntigravityManualCheckEnvironment({
      PATH: "/usr/bin",
      SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
      GEMINI_HOME: "/isolated/profile",
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      ELECTRON_RUN_AS_NODE: "1",
    });
    assert.strictEqual(cleaned.PATH, "/usr/bin");
    assert.strictEqual(cleaned.AGY_CLI_DISABLE_AUTO_UPDATE, "1");
    assert.isUndefined(cleaned.SSH_CONNECTION);
    assert.isUndefined(cleaned.GEMINI_HOME);
    assert.isUndefined(cleaned.AGY_ACP_FORCE_FILE_STORAGE);
    assert.isUndefined(cleaned.ELECTRON_RUN_AS_NODE);
  });

  it("aggregates local 5h and 7d rolling windows without double-counting reasoning tokens or duplicates", () => {
    const nowMs = Date.parse("2026-11-30T10:00:00.000Z");
    const records: UsageRecord[] = [
      // Inside 5h (1h ago) - duplicate key with larger output count merges max channels
      makeRecord({
        sessionId: "s1",
        timestampMs: nowMs - 60 * 60 * 1000,
        model: "gemini-4-neon",
        dedupeKey: "dup-1",
        totals: {
          uncachedInputTokens: 100,
          cachedInputTokens: 50,
          cacheCreationTokens: 0,
          outputTokens: 20,
          reasoningTokens: 10,
        },
      }),
      makeRecord({
        sessionId: "s1",
        timestampMs: nowMs - 59 * 60 * 1000,
        model: "gemini-4-neon",
        dedupeKey: "dup-1",
        totals: {
          uncachedInputTokens: 100,
          cachedInputTokens: 50,
          cacheCreationTokens: 0,
          outputTokens: 30,
          reasoningTokens: 15,
        },
      }),
      // Outside 5h, inside 7d (2 days ago)
      makeRecord({
        sessionId: "s2",
        timestampMs: nowMs - 2 * 24 * 60 * 60 * 1000,
        model: "claude-opus-5-5-high",
        dedupeKey: "k-2d",
        totals: {
          uncachedInputTokens: 200,
          cachedInputTokens: 0,
          cacheCreationTokens: 10,
          outputTokens: 40,
          reasoningTokens: 5,
        },
      }),
      // Outside 7d (9 days ago)
      makeRecord({
        sessionId: "s3",
        timestampMs: nowMs - 9 * 24 * 60 * 60 * 1000,
        model: "gemini-4-argon",
        dedupeKey: "k-9d",
      }),
    ];

    const { rolling5h, rolling7d } = aggregateAntigravityRollingWindows(records, nowMs);
    assert.strictEqual(rolling5h.windowHours, 5);
    assert.strictEqual(rolling5h.calls, 1);
    assert.strictEqual(rolling5h.sessions, 1);
    assert.strictEqual(rolling5h.totalTokens, 180); // 100 + 50 + 0 + 30 (reasoning 15 is subset of output)
    assert.deepStrictEqual(rolling5h.models, [
      { model: "gemini-4-neon", totalTokens: 180, calls: 1 },
    ]);

    assert.strictEqual(rolling7d.windowHours, 168);
    assert.strictEqual(rolling7d.calls, 2);
    assert.strictEqual(rolling7d.sessions, 2);
    assert.strictEqual(rolling7d.totalTokens, 430);
    assert.deepStrictEqual(rolling7d.models, [
      { model: "claude-opus-5-5-high", totalTokens: 250, calls: 1 },
      { model: "gemini-4-neon", totalTokens: 180, calls: 1 },
    ]);
  });

  it("extracts passive 429 cooldown timestamps and delays from upstream error text", () => {
    const now = DateTime.makeUnsafe("2026-11-30T10:00:00.000Z");
    const withTimestamp = extractAntigravityRateLimitCooldown(
      "RESOURCE_EXHAUSTED (code 429): Quota exceeded [reason:QUOTA_EXHAUSTED quotaResetTimeStamp:2026-11-30T12:30:00Z]",
      now,
    );
    assert.strictEqual(withTimestamp?.code, "RESOURCE_EXHAUSTED");
    assert.strictEqual(withTimestamp?.resetAt, "2026-11-30T12:30:00Z");

    const withDelay = extractAntigravityRateLimitCooldown(
      "Error 429, Message: Rate limit reached [retryDelay:15m30s], Status: RESOURCE_EXHAUSTED",
      now,
    );
    assert.strictEqual(withDelay?.code, "RESOURCE_EXHAUSTED");
    assert.strictEqual(withDelay?.resetAt, "2026-11-30T10:15:30.000Z");

    assert.isUndefined(
      extractAntigravityRateLimitCooldown("Error 500, Message: Boom, Status: INTERNAL", now),
    );
    // Bare "429" outside explicit HTTP/rate-limit context must never false-positive as a cooldown.
    assert.isUndefined(extractAntigravityRateLimitCooldown("Failed at line 429 in main.ts", now));
    assert.isUndefined(extractAntigravityRateLimitCooldown("process exited with 429", now));
    assert.isUndefined(extractAntigravityRateLimitCooldown("item #429 not found", now));
    assert.isUndefined(extractAntigravityRateLimitCooldown("listening on port 429", now));

    // Explicit HTTP 429 / rate-limit contexts still extract cooldown cleanly.
    assert.strictEqual(
      extractAntigravityRateLimitCooldown("HTTP 429: Slow down", now)?.code,
      "RESOURCE_EXHAUSTED",
    );
    assert.strictEqual(
      extractAntigravityRateLimitCooldown("Request failed with status code 429", now)?.code,
      "RESOURCE_EXHAUSTED",
    );
    assert.strictEqual(
      extractAntigravityRateLimitCooldown("429 Too Many Requests", now)?.code,
      "RESOURCE_EXHAUSTED",
    );
    assert.strictEqual(
      extractAntigravityRateLimitCooldown("RATE_LIMIT_EXCEEDED: retry in 45s", now)?.code,
      "RATE_LIMIT_EXCEEDED",
    );
  });

  it("redacts Google OAuth URLs, loopback callback URLs, query secrets, and bearer/Google tokens", () => {
    const raw = [
      "Visit https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&state=secretState",
      "Callback http://localhost:54321/oauth2callback?code=4/0AXSecret&state=cbState",
      "Loopback http://127.0.0.1:8765/callback?code=abc123&state=xyz789",
      "IPv6 http://[::1]:8765/cb?token=ipv6secret",
      "External https://example.com/auth?access_token=tok123&id_token=jwt456",
      "Header Authorization: Bearer eyJhbGciOiJSUzI1NiJ9.secretPayload",
      "Token ya29.a0AfH6SMC_very_secret_oauth_token",
      "ApiKey AIzaSyD1234567890abcdefghijKLMN",
      "refresh_token=1//0gSecretRefreshToken",
      "Gemini Models\tFive Hour Limit Remaining\t88%\t2026-11-30T05:14:47Z",
    ].join("\n");

    const sanitized = sanitizeAntigravityCliOutput(raw);
    assert.isNotNull(sanitized);
    assert.isFalse(sanitized?.includes("accounts.google.com"));
    assert.isFalse(sanitized?.includes("localhost:54321"));
    assert.isFalse(sanitized?.includes("127.0.0.1:8765"));
    assert.isFalse(sanitized?.includes("[::1]:8765"));
    assert.isFalse(sanitized?.includes("4/0AXSecret"));
    assert.isFalse(sanitized?.includes("cbState"));
    assert.isFalse(sanitized?.includes("xyz789"));
    assert.isFalse(sanitized?.includes("ipv6secret"));
    assert.isFalse(sanitized?.includes("tok123"));
    assert.isFalse(sanitized?.includes("jwt456"));
    assert.isFalse(sanitized?.includes("secretPayload"));
    assert.isFalse(sanitized?.includes("ya29.a0AfH6SMC"));
    assert.isFalse(sanitized?.includes("AIzaSyD1234567890"));
    assert.isFalse(sanitized?.includes("1//0gSecretRefreshToken"));
    assert.isTrue(sanitized?.includes("Gemini Models\tFive Hour Limit Remaining\t88%"));
  });

  it.effect(
    "getStatus stays purely local without spawning agy, while manual check deduplicates concurrent calls and avoids --agent",
    () =>
      Effect.gen(function* () {
        const nowMs = Date.parse("2026-11-30T10:00:00.000Z");
        yield* TestClock.setTime(nowMs);
        const gate = yield* Deferred.make<void>();
        const spawnedCommands: Array<{
          readonly command: string;
          readonly args: ReadonlyArray<string>;
        }> = [];

        const settings: ServerSettingsValue = {
          ...ALLOWED_ANTIGRAVITY_SERVER_SETTINGS,
          antigravityLocalUsageThresholds: {
            rolling5hTokens: 500_000,
            rolling7dTokens: 5_000_000,
          },
        };

        const layer = AntigravityQuotaServiceLayer.pipe(
          Layer.provideMerge(AntigravityCooldown.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AntigravityUsage.AntigravityUsage, {
                scan: () =>
                  Effect.succeed([
                    {
                      dir: "/mock/conversations",
                      status: "ok",
                      files: [
                        {
                          root: "/mock/conversations",
                          path: "/mock/conversations/s1.db",
                          records: [
                            makeRecord({
                              timestampMs: nowMs - 10 * 60 * 1000,
                              dedupeKey: "recent-1",
                            }),
                          ],
                        },
                      ],
                    },
                  ]),
              }),
              Layer.succeed(AntigravityInstallation.AntigravityInstallation, {
                resolve: () =>
                  Effect.succeed({
                    executablePath: "/opt/bin/agy",
                    source: "managed",
                    version: "1.5.14",
                    managedVersionDirectory: null,
                  }),
              } as unknown as AntigravityInstallation.AntigravityInstallation["Service"]),
              Layer.succeed(ServerSettings.ServerSettingsService, {
                getSettings: Effect.succeed(settings),
              } as unknown as ServerSettings.ServerSettingsService["Service"]),
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make((command) => {
                  const standard = ChildProcess.isStandardCommand(command) ? command : null;
                  spawnedCommands.push({
                    command: standard?.command ?? "",
                    args: (standard?.args ?? []).map((arg) =>
                      typeof arg === "string" ? arg : String(arg),
                    ),
                  });
                  return Effect.succeed(
                    makeFakeHandle({ stdout: OFFICIAL_JSON_FIXTURE, exitCode: 0, gate }),
                  );
                }),
              ),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* AntigravityQuotaService;
          const cooldownStore = yield* AntigravityCooldown.AntigravityCooldownStore;

          // Record a passive 429 cooldown that expires in 30 minutes
          yield* cooldownStore.record({
            observedAt: "2026-11-30T09:59:00.000Z",
            resetAt: "2026-11-30T10:30:00.000Z",
            code: "QUOTA_EXHAUSTED",
            message: "Quota exhausted.",
            model: "gemini-4-neon",
            instanceId: ProviderInstanceId.make("antigravity"),
          });

          const before = yield* service.getStatus({});
          assert.strictEqual(spawnedCommands.length, 0);
          assert.strictEqual(before.source, "local-estimate");
          assert.strictEqual(before.rolling5h.totalTokens, 180);
          assert.strictEqual(before.rolling7d.totalTokens, 180);
          assert.strictEqual(before.cooldown?.resetAt, "2026-11-30T10:30:00.000Z");
          assert.strictEqual(before.lastManualQuota, null);
          assert.strictEqual(before.manualCheck.available, true);
          assert.strictEqual(before.manualCheck.mode, "cli-print-usage");
          assert.strictEqual(before.thresholds.rolling5hTokens, 500_000);

          // Concurrent manual checks deduplicate to a single CLI invocation
          const firstFiber = yield* Effect.forkChild(service.checkOfficialQuota({}));
          const secondFiber = yield* Effect.forkChild(service.checkOfficialQuota({}));
          yield* Effect.yieldNow;
          yield* Deferred.succeed(gate, undefined);
          const [firstResult, secondResult] = yield* Effect.all([
            Fiber.join(firstFiber),
            Fiber.join(secondFiber),
          ]);
          assert.strictEqual(spawnedCommands.length, 1);
          assert.strictEqual(spawnedCommands[0]?.command, "/opt/bin/agy");
          assert.isFalse(spawnedCommands[0]?.args.includes("--agent"));
          assert.deepStrictEqual(spawnedCommands[0]?.args, [
            "-p",
            "/usage",
            "--output-format",
            "json",
            "--print-timeout",
            "15s",
          ]);
          assert.strictEqual(firstResult.status, "ok");
          assert.strictEqual(secondResult.status, "ok");
          assert.strictEqual(firstResult.groups.length, 2);

          // Subsequent local status surfaces the cached manual snapshot without re-spawning
          const after = yield* service.getStatus({});
          assert.strictEqual(spawnedCommands.length, 1);
          assert.strictEqual(after.lastManualQuota?.status, "ok");

          // Advancing past resetAt automatically expires the passive cooldown
          yield* TestClock.adjust("31 minutes");
          const expired = yield* service.getStatus({});
          assert.strictEqual(expired.cooldown, null);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "returns auth_required with interactive-terminal fallback and redacted output when agy CLI requires sign-in",
    () =>
      Effect.gen(function* () {
        const layer = AntigravityQuotaServiceLayer.pipe(
          Layer.provideMerge(AntigravityCooldown.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AntigravityUsage.AntigravityUsage, {
                scan: () => Effect.succeed([]),
              }),
              Layer.succeed(AntigravityInstallation.AntigravityInstallation, {
                resolve: () =>
                  Effect.succeed({
                    executablePath: "/opt/bin/agy",
                    source: "managed",
                    version: "1.5.14",
                    managedVersionDirectory: null,
                  }),
              } as unknown as AntigravityInstallation.AntigravityInstallation["Service"]),
              Layer.succeed(ServerSettings.ServerSettingsService, {
                getSettings: Effect.succeed(ALLOWED_ANTIGRAVITY_SERVER_SETTINGS),
              } as unknown as ServerSettings.ServerSettingsService["Service"]),
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() =>
                  Effect.succeed(
                    makeFakeHandle({
                      stderr:
                        "Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth?state=abc\n",
                      gate: Deferred.makeUnsafe<void>(), // Never exits, proves early abort!
                    }),
                  ),
                ),
              ),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* AntigravityQuotaService;
          const result = yield* service.checkOfficialQuota({});
          assert.strictEqual(result.status, "auth_required");
          assert.strictEqual(result.mode, "interactive-terminal");
          assert.strictEqual(result.interactiveCommand, '/opt/bin/agy -p "/usage"');
          assert.strictEqual(result.rawOutput, null);
          assert.isFalse(JSON.stringify(result).includes("accounts.google.com"));
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "isolates official quota checks, cache, and cooldowns strictly per validated instance and rejects api-key, disabled, and unregistered instances without spawning CLI",
    () =>
      Effect.gen(function* () {
        const nowMs = Date.parse("2026-11-30T10:00:00.000Z");
        yield* TestClock.setTime(nowMs);
        const oauthGate = yield* Deferred.make<void>();
        const spawnedCommands: Array<{
          readonly command: string;
          readonly args: ReadonlyArray<string>;
        }> = [];

        const oauthId = ProviderInstanceId.make("antigravity-oauth-a");
        const apiKeyId = ProviderInstanceId.make("antigravity-apikey-b");
        const disabledId = ProviderInstanceId.make("antigravity-disabled-c");
        const unregisteredId = ProviderInstanceId.make("antigravity-unregistered");

        const settings: ServerSettingsValue = {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [oauthId]: {
              driver: ProviderDriverKind.make("antigravity"),
              displayName: "OAuth A",
              enabled: true,
              usageAccess: "allowed",
              config: { authMethod: "oauth-personal", binaryPath: "/opt/bin/agy-oauth" },
              environment: [],
            },
            [apiKeyId]: {
              driver: ProviderDriverKind.make("antigravity"),
              displayName: "API Key B",
              enabled: true,
              config: { authMethod: "gemini-api-key" },
              environment: [],
            },
            [disabledId]: {
              driver: ProviderDriverKind.make("antigravity"),
              displayName: "Disabled C",
              enabled: false,
              config: { authMethod: "oauth-personal" },
              environment: [],
            },
          },
        };

        const layer = AntigravityQuotaServiceLayer.pipe(
          Layer.provideMerge(AntigravityCooldown.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AntigravityUsage.AntigravityUsage, {
                scan: () => Effect.succeed([]),
              }),
              Layer.succeed(AntigravityInstallation.AntigravityInstallation, {
                resolve: (binaryPath: string | undefined) =>
                  Effect.succeed({
                    executablePath: binaryPath ?? "/opt/bin/agy",
                    source: "managed",
                    version: "1.5.14",
                    managedVersionDirectory: null,
                  }),
              } as unknown as AntigravityInstallation.AntigravityInstallation["Service"]),
              Layer.succeed(ServerSettings.ServerSettingsService, {
                getSettings: Effect.succeed(settings),
              } as unknown as ServerSettings.ServerSettingsService["Service"]),
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make((command) => {
                  const standard = ChildProcess.isStandardCommand(command) ? command : null;
                  spawnedCommands.push({
                    command: standard?.command ?? "",
                    args: (standard?.args ?? []).map((arg) =>
                      typeof arg === "string" ? arg : String(arg),
                    ),
                  });
                  return Effect.succeed(
                    makeFakeHandle({ stdout: OFFICIAL_JSON_FIXTURE, exitCode: 0, gate: oauthGate }),
                  );
                }),
              ),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* AntigravityQuotaService;
          const cooldownStore = yield* AntigravityCooldown.AntigravityCooldownStore;

          yield* cooldownStore.record({
            observedAt: "2026-11-30T09:59:00.000Z",
            resetAt: "2026-11-30T10:30:00.000Z",
            code: "QUOTA_EXHAUSTED",
            message: "OAuth A exhausted.",
            model: "gemini-4-neon",
            instanceId: oauthId,
          });

          // Start an in-flight official check on OAuth A, then concurrently query API-key B, disabled C, and unregistered ID.
          const oauthFiber = yield* Effect.forkChild(
            service.checkOfficialQuota({ instanceId: oauthId }),
          );
          yield* Effect.yieldNow;

          const [apiKeyResult, disabledResult, unregisteredResult] = yield* Effect.all([
            service.checkOfficialQuota({ instanceId: apiKeyId }),
            service.checkOfficialQuota({ instanceId: disabledId }),
            service.checkOfficialQuota({ instanceId: unregisteredId }),
          ]);
          assert.strictEqual(apiKeyResult.status, "unsupported");
          assert.deepStrictEqual(apiKeyResult.groups, []);
          assert.strictEqual(disabledResult.status, "unavailable");
          assert.deepStrictEqual(disabledResult.groups, []);
          assert.strictEqual(unregisteredResult.status, "unavailable");
          assert.deepStrictEqual(unregisteredResult.groups, []);

          // Release OAuth A check and verify it succeeds with exactly 1 CLI spawn total.
          yield* Deferred.succeed(oauthGate, undefined);
          const oauthResult = yield* Fiber.join(oauthFiber);
          assert.strictEqual(oauthResult.status, "ok");
          assert.strictEqual(oauthResult.groups.length, 2);
          assert.strictEqual(spawnedCommands.length, 1);
          assert.strictEqual(spawnedCommands[0]?.command, "/opt/bin/agy-oauth");

          // Verify getStatus enforces strict per-instance boundaries for lastManualQuota, manualCheck, and cooldown.
          const oauthStatus = yield* service.getStatus({ instanceId: oauthId });
          assert.strictEqual(oauthStatus.lastManualQuota?.status, "ok");
          assert.strictEqual(oauthStatus.cooldown?.instanceId, oauthId);
          assert.strictEqual(oauthStatus.manualCheck.available, true);

          const apiKeyStatus = yield* service.getStatus({ instanceId: apiKeyId });
          assert.strictEqual(apiKeyStatus.lastManualQuota, null);
          assert.strictEqual(apiKeyStatus.cooldown, null);
          assert.strictEqual(apiKeyStatus.manualCheck.available, false);

          const disabledStatus = yield* service.getStatus({ instanceId: disabledId });
          assert.strictEqual(disabledStatus.lastManualQuota, null);
          assert.strictEqual(disabledStatus.cooldown, null);
          assert.strictEqual(disabledStatus.manualCheck.available, false);

          const unregisteredStatus = yield* service.getStatus({ instanceId: unregisteredId });
          assert.strictEqual(unregisteredStatus.lastManualQuota, null);
          assert.strictEqual(unregisteredStatus.cooldown, null);
          assert.strictEqual(unregisteredStatus.manualCheck.available, false);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "refuses unscoped official quota check when all configured Antigravity instances are disabled and sanitizes resolve failure detail",
    () =>
      Effect.gen(function* () {
        let spawns = 0;
        const disabledOnlySettings: ServerSettingsValue = {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [ProviderInstanceId.make("antigravity-off")]: {
              driver: ProviderDriverKind.make("antigravity"),
              displayName: "Off",
              enabled: false,
              config: { authMethod: "oauth-personal" },
              environment: [],
            },
          },
        };

        const disabledLayer = AntigravityQuotaServiceLayer.pipe(
          Layer.provideMerge(AntigravityCooldown.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AntigravityUsage.AntigravityUsage, {
                scan: () => Effect.succeed([]),
              }),
              Layer.succeed(AntigravityInstallation.AntigravityInstallation, {
                resolve: () =>
                  Effect.fail({
                    _tag: "AntigravityInstallationError",
                    detail:
                      "Resolve failed at http://localhost:4321/callback?code=leakedCode&state=leakedState with Bearer leakedToken",
                  } as unknown as AntigravityInstallation.AntigravityInstallationError),
              } as unknown as AntigravityInstallation.AntigravityInstallation["Service"]),
              Layer.succeed(ServerSettings.ServerSettingsService, {
                getSettings: Effect.succeed(disabledOnlySettings),
              } as unknown as ServerSettings.ServerSettingsService["Service"]),
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() => {
                  spawns += 1;
                  return Effect.succeed(makeFakeHandle({ stdout: OFFICIAL_JSON_FIXTURE }));
                }),
              ),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* AntigravityQuotaService;
          const res = yield* service.checkOfficialQuota({});
          assert.strictEqual(res.status, "unavailable");
          assert.strictEqual(spawns, 0);
        }).pipe(Effect.provide(disabledLayer));

        // Now verify resolve failure detail is sanitized before surfacing to clients.
        const resolveFailLayer = AntigravityQuotaServiceLayer.pipe(
          Layer.provideMerge(AntigravityCooldown.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AntigravityUsage.AntigravityUsage, {
                scan: () => Effect.succeed([]),
              }),
              Layer.succeed(AntigravityInstallation.AntigravityInstallation, {
                resolve: () =>
                  Effect.fail({
                    _tag: "AntigravityInstallationError",
                    detail:
                      "Resolve failed at http://localhost:4321/callback?code=leakedCode&state=leakedState with Bearer leakedToken and ya29.leakedOAuth",
                  } as unknown as AntigravityInstallation.AntigravityInstallationError),
              } as unknown as AntigravityInstallation.AntigravityInstallation["Service"]),
              Layer.succeed(ServerSettings.ServerSettingsService, {
                getSettings: Effect.succeed(ALLOWED_ANTIGRAVITY_SERVER_SETTINGS),
              } as unknown as ServerSettings.ServerSettingsService["Service"]),
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() => {
                  spawns += 1;
                  return Effect.succeed(makeFakeHandle({ stdout: OFFICIAL_JSON_FIXTURE }));
                }),
              ),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* AntigravityQuotaService;
          const res = yield* service.checkOfficialQuota({});
          assert.strictEqual(res.status, "unavailable");
          assert.isNotNull(res.errorMessage);
          assert.isFalse(res.errorMessage?.includes("leakedCode"));
          assert.isFalse(res.errorMessage?.includes("leakedState"));
          assert.isFalse(res.errorMessage?.includes("leakedToken"));
          assert.isFalse(res.errorMessage?.includes("ya29.leakedOAuth"));
          assert.strictEqual(spawns, 0);
        }).pipe(Effect.provide(resolveFailLayer));
      }),
  );

  it.effect(
    "deduplicates 8 concurrent checkOfficialQuota calls for the same instance into a single CLI spawn",
    () =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        let spawns = 0;

        const layer = AntigravityQuotaServiceLayer.pipe(
          Layer.provideMerge(AntigravityCooldown.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AntigravityUsage.AntigravityUsage, {
                scan: () => Effect.succeed([]),
              }),
              Layer.succeed(AntigravityInstallation.AntigravityInstallation, {
                resolve: () =>
                  Effect.succeed({
                    executablePath: "/opt/bin/agy",
                    source: "managed",
                    version: "1.5.14",
                    managedVersionDirectory: null,
                  }),
              } as unknown as AntigravityInstallation.AntigravityInstallation["Service"]),
              Layer.succeed(ServerSettings.ServerSettingsService, {
                getSettings: Effect.succeed(ALLOWED_ANTIGRAVITY_SERVER_SETTINGS),
              } as unknown as ServerSettings.ServerSettingsService["Service"]),
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() => {
                  spawns += 1;
                  return Effect.succeed(
                    makeFakeHandle({ stdout: OFFICIAL_JSON_FIXTURE, exitCode: 0, gate }),
                  );
                }),
              ),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* AntigravityQuotaService;
          const allFiber = yield* Effect.forkChild(
            Effect.all(
              Array.from({ length: 8 }, () =>
                Effect.yieldNow.pipe(Effect.andThen(service.checkOfficialQuota({}))),
              ),
              { concurrency: "unbounded" },
            ),
          );
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* Deferred.succeed(gate, undefined);
          const results = yield* Fiber.join(allFiber);
          assert.strictEqual(spawns, 1);
          assert.strictEqual(results.length, 8);
          for (const result of results) {
            assert.strictEqual(result.status, "ok");
            assert.strictEqual(result.groups.length, 2);
            assert.strictEqual(result.checkedAt, results[0]?.checkedAt);
          }
        }).pipe(Effect.provide(layer));
      }),
  );

  it("redacts quoted JSON credential keys and scrubs callback URLs from bucket.id and bucket.window", () => {
    const jsonWithSecrets = JSON.stringify({
      status: "SUCCESS",
      response:
        '{"access_token": "tokJsonSecret", "refresh_token": "refJsonSecret", "id_token": "jwtJsonSecret", "client_secret": "csSecret"}',
      command: {
        name: "usage",
        data: {
          description: 'Debug {"access_token": "descSecret"}',
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "http://localhost:9999/callback?code=idSecret&state=idState",
                  name: "Five Hour Limit Remaining",
                  window: "http://127.0.0.1:8888/callback?code=winSecret&state=winState",
                  remaining_fraction: 0.75,
                  reset_time: "2026-11-30T12:00:00Z",
                },
              ],
            },
          ],
        },
      },
    });

    const parsed = parseAntigravityOfficialQuotaOutput(jsonWithSecrets);
    const serialized = JSON.stringify(parsed);
    for (const leaked of [
      "tokJsonSecret",
      "refJsonSecret",
      "jwtJsonSecret",
      "csSecret",
      "descSecret",
      "idSecret",
      "idState",
      "winSecret",
      "winState",
      "localhost:9999",
      "127.0.0.1:8888",
    ]) {
      assert.isFalse(serialized.includes(leaked), `Expected ${leaked} to be redacted`);
    }
    const bucket = parsed.groups[0]?.buckets[0];
    assert.strictEqual(bucket?.id, "gemini-group-1-bucket-1-5h");
    assert.strictEqual(bucket?.window, "5h");
    assert.strictEqual(bucket?.remainingPercent, 75);
  });

  it("redacts Unicode-escaped JSON secret keys and truncated unterminated JSON credential prefixes", () => {
    const unicodeEscapedJson =
      '{"status":"SUCCESS","access_\\u0074oken":"unicodeAccessSecret","refresh_\\u0074oken":"unicodeRefreshSecret","nested":{"id_\\u0074oken":"unicodeIdSecret"},"command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"1p-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":0.9}]}]}}}';
    const parsedUnicode = parseAntigravityOfficialQuotaOutput(unicodeEscapedJson);
    const serializedUnicode = JSON.stringify(parsedUnicode);
    assert.isFalse(serializedUnicode.includes("unicodeAccessSecret"));
    assert.isFalse(serializedUnicode.includes("unicodeRefreshSecret"));
    assert.isFalse(serializedUnicode.includes("unicodeIdSecret"));
    assert.strictEqual(parsedUnicode.groups[0]?.buckets[0]?.remainingPercent, 90);

    // Direct text sanitization on truncated unterminated JSON values (with and without Unicode escapes)
    const truncatedLiteral = sanitizeAntigravityCliOutput('{"access_token":"secret_prefix_cut');
    assert.isNotNull(truncatedLiteral);
    assert.isFalse(truncatedLiteral?.includes("secret_prefix_cut"));

    const truncatedUnicode = sanitizeAntigravityCliOutput(
      '{"access_\\u0074oken":"unicode_prefix_cut',
    );
    assert.isNotNull(truncatedUnicode);
    assert.isFalse(truncatedUnicode?.includes("unicode_prefix_cut"));

    // Defense-in-depth: dangling trailing backslash and embedded JSON credentials object
    const danglingBackslash = sanitizeAntigravityCliOutput(
      '{"refresh_token":"danglingSecretMarker\\',
    );
    assert.isNotNull(danglingBackslash);
    assert.isFalse(danglingBackslash?.includes("danglingSecretMarker"));

    const mixedCredentials = sanitizeAntigravityCliOutput(
      'CLI error prefix: {"credentials":{"nested_value":"embeddedCredSecret","oauth_data":"embeddedOauthSecret"}}',
    );
    assert.isNotNull(mixedCredentials);
    assert.isFalse(mixedCredentials?.includes("embeddedCredSecret"));
    assert.isFalse(mixedCredentials?.includes("embeddedOauthSecret"));
  });

  it.effect(
    "never echoes untrusted stderr on early-aborted auth_required (dangling backslash) or non-zero exit with embedded JSON credentials",
    () =>
      Effect.gen(function* () {
        // Case 1: auth_required early abort where first stderr chunk ends with a dangling backslash mid-refresh_token
        const authAbortLayer = AntigravityQuotaServiceLayer.pipe(
          Layer.provideMerge(AntigravityCooldown.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AntigravityUsage.AntigravityUsage, {
                scan: () => Effect.succeed([]),
              }),
              Layer.succeed(AntigravityInstallation.AntigravityInstallation, {
                resolve: () =>
                  Effect.succeed({
                    executablePath: "/opt/bin/agy",
                    source: "managed",
                    version: "1.5.14",
                    managedVersionDirectory: null,
                  }),
              } as unknown as AntigravityInstallation.AntigravityInstallation["Service"]),
              Layer.succeed(ServerSettings.ServerSettingsService, {
                getSettings: Effect.succeed(ALLOWED_ANTIGRAVITY_SERVER_SETTINGS),
              } as unknown as ServerSettings.ServerSettingsService["Service"]),
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() =>
                  Effect.succeed(
                    makeFakeHandle({
                      stderr:
                        'Authentication required. {"refresh_token":"syntheticBackslashSecret\\',
                      gate: Deferred.makeUnsafe<void>(), // Never exits, proves early abort
                    }),
                  ),
                ),
              ),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* AntigravityQuotaService;
          const result = yield* service.checkOfficialQuota({});
          assert.strictEqual(result.status, "auth_required");
          assert.strictEqual(result.rawOutput, null);
          assert.isFalse(JSON.stringify(result).includes("syntheticBackslashSecret"));
        }).pipe(Effect.provide(authAbortLayer));

        // Case 2: exit code 1 with diagnostic prefix + JSON credentials object on stderr
        const exitFailLayer = AntigravityQuotaServiceLayer.pipe(
          Layer.provideMerge(AntigravityCooldown.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AntigravityUsage.AntigravityUsage, {
                scan: () => Effect.succeed([]),
              }),
              Layer.succeed(AntigravityInstallation.AntigravityInstallation, {
                resolve: () =>
                  Effect.succeed({
                    executablePath: "/opt/bin/agy",
                    source: "managed",
                    version: "1.5.14",
                    managedVersionDirectory: null,
                  }),
              } as unknown as AntigravityInstallation.AntigravityInstallation["Service"]),
              Layer.succeed(ServerSettings.ServerSettingsService, {
                getSettings: Effect.succeed(ALLOWED_ANTIGRAVITY_SERVER_SETTINGS),
              } as unknown as ServerSettings.ServerSettingsService["Service"]),
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() =>
                  Effect.succeed(
                    makeFakeHandle({
                      stderr:
                        'Diagnostic failure: {"credentials":{"sessionBlob":"syntheticCredMarker","raw":"syntheticRawSecret"}}',
                      exitCode: 1,
                    }),
                  ),
                ),
              ),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* AntigravityQuotaService;
          const result = yield* service.checkOfficialQuota({});
          assert.strictEqual(result.status, "failed");
          assert.strictEqual(result.rawOutput, null);
          assert.isTrue(result.errorMessage?.includes("exited with code 1"));
          const serialized = JSON.stringify(result);
          assert.isFalse(serialized.includes("syntheticCredMarker"));
          assert.isFalse(serialized.includes("syntheticRawSecret"));
        }).pipe(Effect.provide(exitFailLayer));
      }),
  );

  it.effect("omits rawOutput when CLI stdout or stderr hits the capture byte cap mid-secret", () =>
    Effect.gen(function* () {
      const padding = "x".repeat(16_360);
      const oversizedStdout = `{"padding":"${padding}","access_token":"truncatedStdoutSecretPrefix`;
      const oversizedStderr = `err ${padding} {"refresh_token":"truncatedStderrSecretPrefix`;

      const layer = AntigravityQuotaServiceLayer.pipe(
        Layer.provideMerge(AntigravityCooldown.layer),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(AntigravityUsage.AntigravityUsage, {
              scan: () => Effect.succeed([]),
            }),
            Layer.succeed(AntigravityInstallation.AntigravityInstallation, {
              resolve: () =>
                Effect.succeed({
                  executablePath: "/opt/bin/agy",
                  source: "managed",
                  version: "1.5.14",
                  managedVersionDirectory: null,
                }),
            } as unknown as AntigravityInstallation.AntigravityInstallation["Service"]),
            Layer.succeed(ServerSettings.ServerSettingsService, {
              getSettings: Effect.succeed(ALLOWED_ANTIGRAVITY_SERVER_SETTINGS),
            } as unknown as ServerSettings.ServerSettingsService["Service"]),
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make(() =>
                Effect.succeed(
                  makeFakeHandle({
                    stdout: oversizedStdout,
                    stderr: oversizedStderr,
                    exitCode: 1,
                  }),
                ),
              ),
            ),
          ),
        ),
        Layer.provide(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const service = yield* AntigravityQuotaService;
        const result = yield* service.checkOfficialQuota({});
        assert.strictEqual(result.status, "failed");
        assert.strictEqual(result.rawOutput, null);
        const serialized = JSON.stringify(result);
        assert.isFalse(serialized.includes("truncatedStdoutSecret"));
        assert.isFalse(serialized.includes("truncatedStderrSecret"));
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "rebuilds ok rawOutput strictly from parsed groups (zero payload.response passthrough) and rejects exit-0 error envelopes without overwriting cached ok snapshot",
    () =>
      Effect.gen(function* () {
        let invocation = 0;
        const okWithPkceInResponse = JSON.stringify({
          status: "SUCCESS",
          response: JSON.stringify({
            code_verifier: "syntheticPkceCodeVerifier12345",
            unrelated_blob: "syntheticUnrelatedPayload",
          }),
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [
                    {
                      id: "1p-5h",
                      name: "Five Hour Limit Remaining",
                      window: "5h",
                      remaining_fraction: 0.82,
                      reset_time: "2026-11-30T15:00:00Z",
                    },
                  ],
                },
              ],
            },
          },
        });
        const exitZeroErrorEnvelope = JSON.stringify({
          status: "ERROR",
          error: "Quota service returned an error",
          response: JSON.stringify({
            code_verifier: "syntheticErrorEnvelopeVerifier",
            access_token: "syntheticErrorEnvelopeToken",
          }),
        });

        const layer = AntigravityQuotaServiceLayer.pipe(
          Layer.provideMerge(AntigravityCooldown.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AntigravityUsage.AntigravityUsage, {
                scan: () => Effect.succeed([]),
              }),
              Layer.succeed(AntigravityInstallation.AntigravityInstallation, {
                resolve: () =>
                  Effect.succeed({
                    executablePath: "/opt/bin/agy",
                    source: "managed",
                    version: "1.5.14",
                    managedVersionDirectory: null,
                  }),
              } as unknown as AntigravityInstallation.AntigravityInstallation["Service"]),
              Layer.succeed(ServerSettings.ServerSettingsService, {
                getSettings: Effect.succeed(ALLOWED_ANTIGRAVITY_SERVER_SETTINGS),
              } as unknown as ServerSettings.ServerSettingsService["Service"]),
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() => {
                  invocation += 1;
                  return Effect.succeed(
                    makeFakeHandle({
                      stdout: invocation === 1 ? okWithPkceInResponse : exitZeroErrorEnvelope,
                      exitCode: 0,
                    }),
                  );
                }),
              ),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* AntigravityQuotaService;

          // 1. Exit-0 ok response carrying unknown PKCE code_verifier in payload.response:
          //    rawOutput must be reconstructed solely from parsed groups, with 0 passthrough.
          const first = yield* service.checkOfficialQuota({});
          assert.strictEqual(first.status, "ok");
          assert.strictEqual(first.groups.length, 1);
          assert.strictEqual(first.groups[0]?.buckets[0]?.remainingPercent, 82);
          assert.strictEqual(
            first.rawOutput,
            "Gemini Models\tFive Hour Limit Remaining\t82%\t2026-11-30T15:00:00.000Z",
          );
          assert.isFalse(JSON.stringify(first).includes("syntheticPkceCodeVerifier12345"));
          assert.isFalse(JSON.stringify(first).includes("syntheticUnrelatedPayload"));

          const statusAfterOk = yield* service.getStatus({});
          assert.strictEqual(statusAfterOk.lastManualQuota?.status, "ok");
          assert.isFalse(JSON.stringify(statusAfterOk).includes("syntheticPkceCodeVerifier12345"));

          // 2. Exit-0 JSON error envelope: must fail with rawOutput === null, 0 leakage,
          //    and preserve the previous cached ok snapshot in getStatus().
          const second = yield* service.checkOfficialQuota({});
          assert.strictEqual(second.status, "failed");
          assert.strictEqual(second.rawOutput, null);
          assert.deepStrictEqual(second.groups, []);
          assert.isFalse(JSON.stringify(second).includes("syntheticErrorEnvelopeVerifier"));
          assert.isFalse(JSON.stringify(second).includes("syntheticErrorEnvelopeToken"));

          const statusAfterError = yield* service.getStatus({});
          assert.strictEqual(statusAfterError.lastManualQuota?.status, "ok");
          assert.strictEqual(
            statusAfterError.lastManualQuota?.groups[0]?.buckets[0]?.remainingPercent,
            82,
          );
          assert.isFalse(
            JSON.stringify(statusAfterError).includes("syntheticErrorEnvelopeVerifier"),
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "enforces strict whitelist on description, group.name, and bucket.name so injected code_verifier JSON never enters checkOfficialQuota or cached getStatus",
    () =>
      Effect.gen(function* () {
        const poisonedOkJson = JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              description:
                'Quota info {"code_verifier":"syntheticDescVerifier","diag":"descDiagBlob"}',
              groups: [
                {
                  name: 'Gemini Models {"code_verifier":"syntheticGroupVerifier"}',
                  description: '{"code_verifier":"syntheticGroupDescVerifier"}',
                  buckets: [
                    {
                      id: "1p-5h",
                      name: 'Five Hour Limit Remaining {"code_verifier":"syntheticBucketVerifier"}',
                      description: '{"code_verifier":"syntheticBucketDescVerifier"}',
                      window: "5h",
                      remaining_fraction: 0.64,
                      reset_time: "2026-11-30T16:00:00Z",
                    },
                  ],
                },
              ],
            },
          },
        });

        const layer = AntigravityQuotaServiceLayer.pipe(
          Layer.provideMerge(AntigravityCooldown.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AntigravityUsage.AntigravityUsage, {
                scan: () => Effect.succeed([]),
              }),
              Layer.succeed(AntigravityInstallation.AntigravityInstallation, {
                resolve: () =>
                  Effect.succeed({
                    executablePath: "/opt/bin/agy",
                    source: "managed",
                    version: "1.5.14",
                    managedVersionDirectory: null,
                  }),
              } as unknown as AntigravityInstallation.AntigravityInstallation["Service"]),
              Layer.succeed(ServerSettings.ServerSettingsService, {
                getSettings: Effect.succeed(ALLOWED_ANTIGRAVITY_SERVER_SETTINGS),
              } as unknown as ServerSettings.ServerSettingsService["Service"]),
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() =>
                  Effect.succeed(makeFakeHandle({ stdout: poisonedOkJson, exitCode: 0 })),
                ),
              ),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* AntigravityQuotaService;
          const result = yield* service.checkOfficialQuota({});
          assert.strictEqual(result.status, "ok");
          assert.strictEqual(result.description, null);
          assert.strictEqual(result.groups.length, 1);
          assert.strictEqual(result.groups[0]?.name, "Model group 1");
          assert.isUndefined(result.groups[0]?.description);
          assert.strictEqual(result.groups[0]?.buckets[0]?.name, "Quota bucket 1");
          assert.isUndefined(result.groups[0]?.buckets[0]?.description);
          assert.strictEqual(result.groups[0]?.buckets[0]?.remainingPercent, 64);
          assert.strictEqual(
            result.rawOutput,
            "Model group 1\tQuota bucket 1\t64%\t2026-11-30T16:00:00.000Z",
          );

          const status = yield* service.getStatus({});
          assert.strictEqual(status.lastManualQuota?.status, "ok");
          assert.strictEqual(status.lastManualQuota?.description, null);

          const serializedAll = `${JSON.stringify(result)}\n${JSON.stringify(status)}`;
          for (const leaked of [
            "syntheticDescVerifier",
            "descDiagBlob",
            "syntheticGroupVerifier",
            "syntheticGroupDescVerifier",
            "syntheticBucketVerifier",
            "syntheticBucketDescVerifier",
            "code_verifier",
          ]) {
            assert.isFalse(serializedAll.includes(leaked), `Expected ${leaked} to be excluded`);
          }
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "scrubs AIza/ya29 prefix credentials from group.name, bucket.name, and bucket.id across checkOfficialQuota and cached getStatus",
    () =>
      Effect.gen(function* () {
        const syntheticApiKey = "AIzaSySyntheticTestKey1234567890abcd";
        const syntheticOAuthToken = "ya29.SyntheticOAuthTokenValue987654";
        const poisonedCredJson = JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: `Gemini ${syntheticApiKey}`,
                  buckets: [
                    {
                      id: syntheticApiKey,
                      name: `Five Hour ${syntheticOAuthToken}`,
                      window: "5h",
                      remaining_fraction: 0.77,
                      reset_time: "2026-11-30T17:00:00Z",
                    },
                  ],
                },
              ],
            },
          },
        });

        const layer = AntigravityQuotaServiceLayer.pipe(
          Layer.provideMerge(AntigravityCooldown.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AntigravityUsage.AntigravityUsage, {
                scan: () => Effect.succeed([]),
              }),
              Layer.succeed(AntigravityInstallation.AntigravityInstallation, {
                resolve: () =>
                  Effect.succeed({
                    executablePath: "/opt/bin/agy",
                    source: "managed",
                    version: "1.5.14",
                    managedVersionDirectory: null,
                  }),
              } as unknown as AntigravityInstallation.AntigravityInstallation["Service"]),
              Layer.succeed(ServerSettings.ServerSettingsService, {
                getSettings: Effect.succeed(ALLOWED_ANTIGRAVITY_SERVER_SETTINGS),
              } as unknown as ServerSettings.ServerSettingsService["Service"]),
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() =>
                  Effect.succeed(makeFakeHandle({ stdout: poisonedCredJson, exitCode: 0 })),
                ),
              ),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* AntigravityQuotaService;
          const result = yield* service.checkOfficialQuota({});
          assert.strictEqual(result.status, "ok");
          assert.strictEqual(result.groups[0]?.name, "Model group 1");
          assert.strictEqual(result.groups[0]?.buckets[0]?.id, "gemini-group-1-bucket-1-5h");
          assert.strictEqual(result.groups[0]?.buckets[0]?.name, "Quota bucket 1");

          const status = yield* service.getStatus({});
          const serialized = `${JSON.stringify(result)}\n${JSON.stringify(status)}`;
          assert.isFalse(serialized.includes(syntheticApiKey));
          assert.isFalse(serialized.includes(syntheticOAuthToken));
          assert.isFalse(serialized.includes("AIzaSy"));
          assert.isFalse(serialized.includes("ya29."));
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "blocks underscore-prefixed and separator-free AIza credentials and always uses server-generated bucket IDs",
    () =>
      Effect.gen(function* () {
        const syntheticApiKey = "AIzaSyUnderscoreBypassTest123456789";
        const poisonedJson = JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: `Gemini_${syntheticApiKey}`,
                  buckets: [
                    {
                      id: `gemini_${syntheticApiKey}`,
                      name: `Gemini${syntheticApiKey}`,
                      window: "5h",
                      remaining_fraction: 0.91,
                      reset_time: "2026-11-30T18:00:00Z",
                    },
                  ],
                },
              ],
            },
          },
        });

        const layer = AntigravityQuotaServiceLayer.pipe(
          Layer.provideMerge(AntigravityCooldown.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AntigravityUsage.AntigravityUsage, {
                scan: () => Effect.succeed([]),
              }),
              Layer.succeed(AntigravityInstallation.AntigravityInstallation, {
                resolve: () =>
                  Effect.succeed({
                    executablePath: "/opt/bin/agy",
                    source: "managed",
                    version: "1.5.14",
                    managedVersionDirectory: null,
                  }),
              } as unknown as AntigravityInstallation.AntigravityInstallation["Service"]),
              Layer.succeed(ServerSettings.ServerSettingsService, {
                getSettings: Effect.succeed(ALLOWED_ANTIGRAVITY_SERVER_SETTINGS),
              } as unknown as ServerSettings.ServerSettingsService["Service"]),
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() =>
                  Effect.succeed(makeFakeHandle({ stdout: poisonedJson, exitCode: 0 })),
                ),
              ),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* AntigravityQuotaService;
          const result = yield* service.checkOfficialQuota({});
          assert.strictEqual(result.status, "ok");
          assert.strictEqual(result.groups[0]?.name, "Model group 1");
          assert.strictEqual(result.groups[0]?.buckets[0]?.id, "gemini-group-1-bucket-1-5h");
          assert.strictEqual(result.groups[0]?.buckets[0]?.name, "Quota bucket 1");
          assert.strictEqual(
            result.rawOutput,
            "Model group 1\tQuota bucket 1\t91%\t2026-11-30T18:00:00.000Z",
          );

          const status = yield* service.getStatus({});
          const serialized = `${JSON.stringify(result)}\n${JSON.stringify(status)}`;
          assert.isFalse(serialized.includes(syntheticApiKey));
          assert.isFalse(serialized.includes("AIzaSy"));
          assert.isFalse(serialized.includes("Gemini_"));
          assert.isFalse(serialized.includes("gemini_"));
        }).pipe(Effect.provide(layer));
      }),
  );

  it("groups TSV fallback rows by raw group name before assigning a single safe fallback display label", () => {
    const tsv = [
      "Gemini Models [Preview]\tWeekly Limit Remaining\t70%\t2026-12-03T07:01:56Z",
      "Gemini Models [Preview]\tFive Hour Limit Remaining\t88%\t2026-11-30T05:14:47Z",
    ].join("\n");
    const parsed = parseAntigravityOfficialQuotaOutput(tsv);
    assert.strictEqual(parsed.groups.length, 1);
    assert.strictEqual(parsed.groups[0]?.name, "Model group 1");
    assert.deepStrictEqual(
      parsed.groups[0]?.buckets.map((bucket) => ({
        window: bucket.window,
        remainingPercent: bucket.remainingPercent,
      })),
      [
        { window: "weekly", remainingPercent: 70 },
        { window: "5h", remainingPercent: 88 },
      ],
    );
    assert.isFalse(JSON.stringify(parsed).includes("[Preview]"));
  });

  it("encodes closed quota pool prefixes (gemini/3p/all) into server-generated bucket IDs even when group names fall back", () => {
    const multiPoolJson = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "1p-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.9,
                  reset_time: "2026-11-30T15:00:00Z",
                },
              ],
            },
            {
              name: "Third-party Models",
              buckets: [
                {
                  id: "3p-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.05,
                  reset_time: "2026-11-30T14:00:00Z",
                },
              ],
            },
            {
              name: "Third-party Models [Preview]",
              buckets: [
                {
                  id: "3p-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0.12,
                  reset_time: "2026-12-03T07:00:00Z",
                },
              ],
            },
          ],
        },
      },
    });

    const parsed = parseAntigravityOfficialQuotaOutput(multiPoolJson);
    assert.strictEqual(parsed.groups.length, 3);
    assert.strictEqual(parsed.groups[0]?.name, "Gemini Models");
    assert.strictEqual(parsed.groups[0]?.buckets[0]?.id, "gemini-group-1-bucket-1-5h");
    assert.strictEqual(parsed.groups[1]?.name, "Third-party Models");
    assert.strictEqual(parsed.groups[1]?.buckets[0]?.id, "3p-group-2-bucket-1-5h");
    assert.strictEqual(parsed.groups[2]?.name, "Model group 3");
    assert.strictEqual(parsed.groups[2]?.buckets[0]?.id, "3p-group-3-bucket-1-weekly");
    assert.isFalse(JSON.stringify(parsed).includes("[Preview]"));
  });

  it("prioritizes bucket-level pool signals and classifies dual-family/shared groups as all", () => {
    const sharedGroupJson = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "All Models (Gemini and Claude)",
              buckets: [
                {
                  id: "all-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.42,
                  reset_time: "2026-11-30T15:00:00Z",
                },
              ],
            },
          ],
        },
      },
    });
    const parsedShared = parseAntigravityOfficialQuotaOutput(sharedGroupJson);
    assert.strictEqual(parsedShared.groups[0]?.buckets[0]?.id, "all-group-1-bucket-1-5h");
    assert.strictEqual(parsedShared.groups[0]?.buckets[0]?.remainingPercent, 42);

    const mixedGroupJson = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini and Claude Models",
              buckets: [
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.9,
                  reset_time: "2026-11-30T15:00:00Z",
                },
                {
                  id: "3p-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.05,
                  reset_time: "2026-11-30T14:00:00Z",
                },
              ],
            },
          ],
        },
      },
    });
    const parsedMixed = parseAntigravityOfficialQuotaOutput(mixedGroupJson);
    assert.strictEqual(parsedMixed.groups.length, 1);
    assert.deepStrictEqual(
      parsedMixed.groups[0]?.buckets.map((bucket) => ({
        id: bucket.id,
        remainingPercent: bucket.remainingPercent,
      })),
      [
        { id: "gemini-group-1-bucket-1-5h", remainingPercent: 90 },
        { id: "3p-group-1-bucket-2-5h", remainingPercent: 5 },
      ],
    );
  });

  it.effect(
    "preserves auth_required and ok quota results when temp directory cleanup fails with Windows EBUSY",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const createdTempDirs: string[] = [];
        const removeAttemptsByDir = new Map<string, number>();

        const ebusyFileSystemLayer = Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...realFs,
            makeTempDirectory: (options) =>
              realFs.makeTempDirectory(options).pipe(
                Effect.tap((dir) =>
                  Effect.sync(() => {
                    createdTempDirs.push(dir);
                  }),
                ),
              ),
            remove: (target, options) => {
              if (createdTempDirs.includes(target)) {
                removeAttemptsByDir.set(target, (removeAttemptsByDir.get(target) ?? 0) + 1);
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "Busy",
                    module: "FileSystem",
                    method: "remove",
                    pathOrDescriptor: target,
                    cause: Object.assign(new Error("EBUSY: resource busy or locked, rmdir"), {
                      code: "EBUSY",
                    }),
                  }),
                );
              }
              return realFs.remove(target, options);
            },
          }),
        );

        let invocation = 0;
        const serviceLayer = AntigravityQuotaServiceLayer.pipe(
          Layer.provideMerge(AntigravityCooldown.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AntigravityUsage.AntigravityUsage, {
                scan: () => Effect.succeed([]),
              }),
              Layer.succeed(AntigravityInstallation.AntigravityInstallation, {
                resolve: () =>
                  Effect.succeed({
                    executablePath: "/opt/bin/agy",
                    source: "managed",
                    version: "1.5.14",
                    managedVersionDirectory: null,
                  }),
              } as unknown as AntigravityInstallation.AntigravityInstallation["Service"]),
              Layer.succeed(ServerSettings.ServerSettingsService, {
                getSettings: Effect.succeed(ALLOWED_ANTIGRAVITY_SERVER_SETTINGS),
              } as unknown as ServerSettings.ServerSettingsService["Service"]),
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() => {
                  invocation += 1;
                  if (invocation === 1) {
                    return Effect.succeed(
                      makeFakeHandle({
                        stderr:
                          "Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth?state=ebusy-secret&code_verifier=xyz\n",
                        gate: Deferred.makeUnsafe<void>(),
                      }),
                    );
                  }
                  return Effect.succeed(
                    makeFakeHandle({
                      stdout: OFFICIAL_JSON_FIXTURE,
                      exitCode: 0,
                    }),
                  );
                }),
              ),
              ebusyFileSystemLayer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* AntigravityQuotaService;

          // Scenario 1: early-aborted auth_required must survive EBUSY temp-dir removal.
          const authResult = yield* service.checkOfficialQuota({});
          assert.strictEqual(authResult.status, "auth_required");
          assert.strictEqual(authResult.mode, "interactive-terminal");
          assert.strictEqual(authResult.rawOutput, null);
          assert.isFalse(authResult.errorMessage?.includes("Could not run") ?? false);
          assert.isFalse(JSON.stringify(authResult).includes("accounts.google.com"));
          assert.isFalse(JSON.stringify(authResult).includes("ebusy-secret"));
          assert.isFalse(JSON.stringify(authResult).includes("code_verifier"));
          const firstDir = createdTempDirs[0];
          assert.isDefined(firstDir);
          assert.strictEqual(removeAttemptsByDir.get(firstDir), 1);
          yield* TestClock.adjust("50 millis");
          assert.strictEqual(removeAttemptsByDir.get(firstDir), 2);
          yield* TestClock.adjust("150 millis");
          assert.strictEqual(removeAttemptsByDir.get(firstDir), 3);

          // Scenario 2: successful quota JSON must survive EBUSY temp-dir removal.
          const okResult = yield* service.checkOfficialQuota({});
          assert.strictEqual(okResult.status, "ok");
          assert.strictEqual(okResult.mode, "cli-print-usage");
          assert.strictEqual(okResult.groups.length, 2);
          assert.strictEqual(okResult.groups[0]?.name, "Gemini Models");
          assert.strictEqual(okResult.groups[1]?.name, "Claude and GPT models");
          const secondDir = createdTempDirs[1];
          assert.isDefined(secondDir);
          assert.strictEqual(removeAttemptsByDir.get(secondDir), 1);
          yield* TestClock.adjust("50 millis");
          yield* TestClock.adjust("150 millis");
          assert.strictEqual(removeAttemptsByDir.get(secondDir), 3);
        }).pipe(
          Effect.provide(serviceLayer),
          Effect.ensuring(
            Effect.forEach(
              createdTempDirs,
              (dir) => realFs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore),
              { discard: true },
            ),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "classifies stdout auth prompts and JSON authentication failed envelopes as auth_required with zero credential leakage",
    () =>
      Effect.gen(function* () {
        const cases: ReadonlyArray<{
          readonly stdout?: string;
          readonly stderr?: string;
          readonly exitCode: number;
        }> = [
          {
            stdout:
              "Authentication required. Please visit the URL to log in: https://accounts.google.com/o/oauth2/auth?state=stdout-secret",
            exitCode: 1,
          },
          {
            stdout: JSON.stringify({
              status: "ERROR",
              error: "Authentication failed: access_token=ya29.secret expired",
            }),
            exitCode: 1,
          },
          {
            stdout: JSON.stringify({
              status: "ERROR",
              error: { message: "Authentication failed: sign in required" },
            }),
            exitCode: 0,
          },
          {
            stdout: JSON.stringify({
              status: "ERROR",
              response: null,
              error: { message: "Authentication failed. Please sign in again." },
            }),
            exitCode: 1,
          },
          {
            stderr: "Authentication failed. Please sign in again.",
            exitCode: 1,
          },
        ];

        let index = 0;
        const layer = AntigravityQuotaServiceLayer.pipe(
          Layer.provideMerge(AntigravityCooldown.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AntigravityUsage.AntigravityUsage, {
                scan: () => Effect.succeed([]),
              }),
              Layer.succeed(AntigravityInstallation.AntigravityInstallation, {
                resolve: () =>
                  Effect.succeed({
                    executablePath: "/opt/bin/agy",
                    source: "managed",
                    version: "1.5.14",
                    managedVersionDirectory: null,
                  }),
              } as unknown as AntigravityInstallation.AntigravityInstallation["Service"]),
              Layer.succeed(ServerSettings.ServerSettingsService, {
                getSettings: Effect.succeed(ALLOWED_ANTIGRAVITY_SERVER_SETTINGS),
              } as unknown as ServerSettings.ServerSettingsService["Service"]),
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() => {
                  const current = cases[index] ?? cases[cases.length - 1]!;
                  index += 1;
                  return Effect.succeed(
                    makeFakeHandle({
                      ...(current.stdout === undefined ? {} : { stdout: current.stdout }),
                      ...(current.stderr === undefined ? {} : { stderr: current.stderr }),
                      exitCode: current.exitCode,
                    }),
                  );
                }),
              ),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* AntigravityQuotaService;
          for (const _ of cases) {
            const result = yield* service.checkOfficialQuota({});
            assert.strictEqual(result.status, "auth_required");
            assert.strictEqual(result.rawOutput, null);
            assert.isFalse(JSON.stringify(result).includes("accounts.google.com"));
            assert.isFalse(JSON.stringify(result).includes("stdout-secret"));
            assert.isFalse(JSON.stringify(result).includes("ya29.secret"));
          }
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "does not misclassify a SUCCESS quota JSON with benign auth phrases in description or stderr as auth_required",
    () =>
      Effect.gen(function* () {
        const successWithBenignAuthPhrase = JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              description: "You do not need to re-authenticate.",
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [
                    {
                      id: "gemini-5h",
                      name: "Five Hour Limit Remaining",
                      window: "5h",
                      remaining_fraction: 0.85,
                      reset_time: "2026-11-30T18:00:00Z",
                    },
                  ],
                },
              ],
            },
          },
        });

        const stderrCases = [
          undefined,
          JSON.stringify({
            status: "SUCCESS",
            description: "No authentication required. Using cached login.",
          }),
          "No authentication required. Using cached login.",
        ] as const;
        let index = 0;

        const layer = AntigravityQuotaServiceLayer.pipe(
          Layer.provideMerge(AntigravityCooldown.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AntigravityUsage.AntigravityUsage, {
                scan: () => Effect.succeed([]),
              }),
              Layer.succeed(AntigravityInstallation.AntigravityInstallation, {
                resolve: () =>
                  Effect.succeed({
                    executablePath: "/opt/bin/agy",
                    source: "managed",
                    version: "1.5.14",
                    managedVersionDirectory: null,
                  }),
              } as unknown as AntigravityInstallation.AntigravityInstallation["Service"]),
              Layer.succeed(ServerSettings.ServerSettingsService, {
                getSettings: Effect.succeed(ALLOWED_ANTIGRAVITY_SERVER_SETTINGS),
              } as unknown as ServerSettings.ServerSettingsService["Service"]),
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() => {
                  const stderr = stderrCases[index];
                  index += 1;
                  return Effect.succeed(
                    makeFakeHandle({
                      stdout: successWithBenignAuthPhrase,
                      ...(stderr === undefined ? {} : { stderr }),
                      exitCode: 0,
                    }),
                  );
                }),
              ),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* AntigravityQuotaService;
          for (const _ of stderrCases) {
            const result = yield* service.checkOfficialQuota({});
            assert.strictEqual(result.status, "ok");
            assert.strictEqual(result.description, null);
            assert.strictEqual(result.groups.length, 1);
            assert.strictEqual(result.groups[0]?.name, "Gemini Models");
            assert.strictEqual(result.groups[0]?.buckets[0]?.remainingPercent, 85);
          }
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "logs redacted structured warning diagnostics on failure without leaking secrets or raw output and terminates the child tree on timeout or early auth abort",
    () =>
      Effect.gen(function* () {
        const loggedWarnings: Array<unknown> = [];
        const captureLogger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") {
            loggedWarnings.push(message);
          }
        });
        const killCalls: Array<unknown> = [];
        const timeoutSpawned = yield* Deferred.make<void>();
        const timeoutGate = yield* Deferred.make<void>();
        const authGate = yield* Deferred.make<void>();

        let spawnIndex = 0;
        const layer = AntigravityQuotaServiceLayer.pipe(
          Layer.provideMerge(AntigravityCooldown.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AntigravityUsage.AntigravityUsage, {
                scan: () => Effect.succeed([]),
              }),
              Layer.succeed(AntigravityInstallation.AntigravityInstallation, {
                resolve: () =>
                  Effect.succeed({
                    executablePath: "/opt/bin/agy",
                    source: "managed",
                    version: "1.5.14",
                    managedVersionDirectory: null,
                  }),
              } as unknown as AntigravityInstallation.AntigravityInstallation["Service"]),
              Layer.succeed(ServerSettings.ServerSettingsService, {
                getSettings: Effect.succeed(ALLOWED_ANTIGRAVITY_SERVER_SETTINGS),
              } as unknown as ServerSettings.ServerSettingsService["Service"]),
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make((command) => {
                  const current = spawnIndex;
                  spawnIndex += 1;
                  if (current === 0) {
                    return Effect.fail(
                      PlatformError.systemError({
                        _tag: "PermissionDenied",
                        module: "ChildProcessSpawner",
                        method: "spawn",
                        pathOrDescriptor: "Bearer TOP_SECRET_TOKEN_12345",
                        description: "ya29.SECRET_OAUTH_TOKEN_XYZ",
                      }),
                    );
                  }
                  if (current === 1) {
                    return Effect.succeed(
                      makeFakeHandle({
                        stdout: "RAW_SECRET_STDOUT_SHOULD_NOT_LOG Bearer SECRET_TOKEN_ABC",
                        stderr: "RAW_SECRET_STDERR_SHOULD_NOT_LOG",
                        exitCode: 7,
                      }),
                    );
                  }
                  if (current === 2) {
                    assert.isTrue(ChildProcess.isStandardCommand(command));
                    if (ChildProcess.isStandardCommand(command)) {
                      assert.isDefined(command.options.forceKillAfter);
                    }
                    return Deferred.succeed(timeoutSpawned, undefined).pipe(
                      Effect.as(
                        makeFakeHandle({
                          gate: timeoutGate,
                          onKill: (options) => {
                            killCalls.push(options);
                          },
                        }),
                      ),
                    );
                  }
                  return Effect.succeed(
                    ChildProcessSpawner.makeHandle({
                      pid: ChildProcessSpawner.ProcessId(4242),
                      exitCode: Deferred.await(authGate).pipe(
                        Effect.as(ChildProcessSpawner.ExitCode(1)),
                      ),
                      isRunning: Effect.succeed(true),
                      kill: (options) =>
                        Effect.sync(() => {
                          killCalls.push(options);
                        }),
                      unref: Effect.succeed(Effect.void),
                      stdin: Sink.drain,
                      stdout: Stream.make(
                        new TextEncoder().encode(
                          "Authentication required. Please visit the URL to log in.\n",
                        ),
                      ),
                      stderr: Stream.empty,
                      all: Stream.empty,
                      getInputFd: () => Sink.drain,
                      getOutputFd: () => Stream.empty,
                    }),
                  );
                }),
              ),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* AntigravityQuotaService;

          // 1. Spawn failure emits redacted cli_execution_error warning without secrets.
          const spawnFail = yield* service.checkOfficialQuota({});
          assert.strictEqual(spawnFail.status, "failed");

          // 2. Non-zero exit emits redacted nonzero_exit warning with exitCode=7, zero raw stdout/stderr.
          const nonzero = yield* service.checkOfficialQuota({});
          assert.strictEqual(nonzero.status, "failed");

          // 3. Timeout kills the child handle with forceKillAfter and emits timeout warning.
          const timeoutFiber = yield* Effect.forkChild(service.checkOfficialQuota({}));
          yield* Deferred.await(timeoutSpawned);
          yield* Effect.yieldNow;
          yield* TestClock.adjust("18 seconds");
          const timedOut = yield* Fiber.join(timeoutFiber);
          assert.strictEqual(timedOut.status, "failed");

          // 4. Streaming auth_required kills the child handle immediately.
          const authNeeded = yield* service.checkOfficialQuota({});
          assert.strictEqual(authNeeded.status, "auth_required");

          assert.strictEqual(killCalls.length, 2);
          const serializedLogs = JSON.stringify(loggedWarnings);
          assert.isTrue(serializedLogs.includes("cli_execution_error"));
          assert.isTrue(serializedLogs.includes("PermissionDenied"));
          assert.isTrue(serializedLogs.includes("nonzero_exit"));
          assert.isTrue(serializedLogs.includes("timeout"));
          assert.isTrue(serializedLogs.includes("win32"));
          assert.isFalse(serializedLogs.includes("TOP_SECRET_TOKEN_12345"));
          assert.isFalse(serializedLogs.includes("SECRET_OAUTH_TOKEN_XYZ"));
          assert.isFalse(serializedLogs.includes("RAW_SECRET_STDOUT_SHOULD_NOT_LOG"));
          assert.isFalse(serializedLogs.includes("RAW_SECRET_STDERR_SHOULD_NOT_LOG"));
          assert.isFalse(serializedLogs.includes("SECRET_TOKEN_ABC"));
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              layer,
              Logger.layer([captureLogger], { mergeWithExisting: false }),
              Layer.succeed(HostProcess.Platform, "win32"),
            ),
          ),
        );
      }),
  );

  it.effect(
    "gates local history scanning, manual official quota checks, and cached quota on usageAccess",
    () =>
      Effect.gen(function* () {
        const nowMs = Date.parse("2026-11-30T10:00:00.000Z");
        yield* TestClock.setTime(nowMs);
        let scanCalls = 0;
        let spawnCalls = 0;
        const oauthId = ProviderInstanceId.make("antigravity-gated");
        let usageAccess: "allowed" | "denied" | undefined = undefined;
        const currentSettings = (): ServerSettingsValue => ({
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [oauthId]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              ...(usageAccess === undefined ? {} : { usageAccess }),
              config: { authMethod: "oauth-personal" },
              environment: [],
            },
          },
        });

        const layer = AntigravityQuotaServiceLayer.pipe(
          Layer.provideMerge(AntigravityCooldown.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AntigravityUsage.AntigravityUsage, {
                scan: () => {
                  scanCalls += 1;
                  return Effect.succeed([
                    {
                      dir: "/mock/conversations",
                      status: "ok",
                      files: [
                        {
                          root: "/mock/conversations",
                          path: "/mock/conversations/s1.db",
                          records: [
                            makeRecord({
                              timestampMs: nowMs - 10 * 60 * 1000,
                              dedupeKey: "gated-1",
                            }),
                          ],
                        },
                      ],
                    },
                  ]);
                },
              }),
              Layer.succeed(AntigravityInstallation.AntigravityInstallation, {
                resolve: () =>
                  Effect.succeed({
                    executablePath: "/opt/bin/agy",
                    source: "managed",
                    version: "1.5.22",
                    managedVersionDirectory: null,
                  }),
              } as unknown as AntigravityInstallation.AntigravityInstallation["Service"]),
              Layer.succeed(ServerSettings.ServerSettingsService, {
                getSettings: Effect.sync(currentSettings),
              } as unknown as ServerSettings.ServerSettingsService["Service"]),
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() => {
                  spawnCalls += 1;
                  return Effect.succeed(
                    makeFakeHandle({ stdout: OFFICIAL_JSON_FIXTURE, exitCode: 0 }),
                  );
                }),
              ),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* AntigravityQuotaService;

          // Unasked instance: 0 scans, 0 spawns, manualCheck unavailable.
          const unaskedStatus = yield* service.getStatus({ instanceId: oauthId });
          assert.strictEqual(scanCalls, 0);
          assert.strictEqual(unaskedStatus.rolling5h.calls, 0);
          assert.strictEqual(unaskedStatus.manualCheck.available, false);
          assert.isNull(unaskedStatus.lastManualQuota);

          const unaskedCheck = yield* service.checkOfficialQuota({ instanceId: oauthId });
          assert.strictEqual(unaskedCheck.status, "unavailable");
          assert.strictEqual(spawnCalls, 0);

          // Allowed instance: scans history and spawns official check once.
          usageAccess = "allowed";
          const allowedCheck = yield* service.checkOfficialQuota({ instanceId: oauthId });
          assert.strictEqual(allowedCheck.status, "ok");
          assert.strictEqual(spawnCalls, 1);

          const allowedStatus = yield* service.getStatus({ instanceId: oauthId });
          assert.strictEqual(scanCalls, 1);
          assert.strictEqual(allowedStatus.rolling5h.calls, 1);
          assert.strictEqual(allowedStatus.manualCheck.available, true);
          assert.strictEqual(allowedStatus.lastManualQuota?.status, "ok");

          // Revoked instance: immediately stops scanning, hides cached manual quota, and refuses CLI spawn.
          usageAccess = "denied";
          const deniedStatus = yield* service.getStatus({ instanceId: oauthId });
          assert.strictEqual(scanCalls, 1);
          assert.strictEqual(deniedStatus.rolling5h.calls, 0);
          assert.strictEqual(deniedStatus.manualCheck.available, false);
          assert.isNull(deniedStatus.lastManualQuota);

          const deniedCheck = yield* service.checkOfficialQuota({ instanceId: oauthId });
          assert.strictEqual(deniedCheck.status, "unavailable");
          assert.strictEqual(spawnCalls, 1);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "cancels an in-flight official quota check on revocation and blocks stale writeback across revoke and re-grant",
    () =>
      Effect.gen(function* () {
        const oauthId = ProviderInstanceId.make("antigravity");
        const check1Started = yield* Deferred.make<void>();
        const check1Release = yield* Deferred.make<void>();
        const check1Interrupted = yield* Deferred.make<void>();
        let spawnCalls = 0;

        const oldFixture = JSON.stringify({
          conversation_id: "",
          status: "SUCCESS",
          response: "Gemini Models\tFive Hour Limit Remaining\t11%\t2026-11-30T05:14:47Z\n",
        });
        const newFixture = JSON.stringify({
          conversation_id: "",
          status: "SUCCESS",
          response: "Gemini Models\tFive Hour Limit Remaining\t92%\t2026-11-30T05:14:47Z\n",
        });

        const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
          providerInstances: {
            [oauthId]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              usageAccess: "allowed",
              config: { authMethod: "oauth-personal" },
              environment: [],
            },
          },
        }).pipe(Layer.provide(NodeServices.layer));

        const quotaLayer = AntigravityQuotaServiceLayer.pipe(
          Layer.provideMerge(AntigravityCooldown.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AntigravityUsage.AntigravityUsage, {
                scan: () => Effect.succeed([]),
              }),
              Layer.succeed(AntigravityInstallation.AntigravityInstallation, {
                resolve: () =>
                  Effect.succeed({
                    executablePath: "/opt/bin/agy",
                    source: "managed",
                    version: "1.5.22",
                    managedVersionDirectory: null,
                  }),
              } as unknown as AntigravityInstallation.AntigravityInstallation["Service"]),
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() => {
                  spawnCalls += 1;
                  const call = spawnCalls;
                  if (call === 1) {
                    return Effect.gen(function* () {
                      yield* Deferred.succeed(check1Started, undefined);
                      yield* Deferred.await(check1Release).pipe(
                        Effect.onInterrupt(() =>
                          Deferred.succeed(check1Interrupted, undefined).pipe(Effect.asVoid),
                        ),
                      );
                      return makeFakeHandle({ stdout: oldFixture, exitCode: 0 });
                    });
                  }
                  return Effect.succeed(makeFakeHandle({ stdout: newFixture, exitCode: 0 }));
                }),
              ),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );

        const fullLayer = Layer.provideMerge(quotaLayer, settingsLayer);

        yield* Effect.gen(function* () {
          const service = yield* AntigravityQuotaService;
          const settingsService = yield* ServerSettings.ServerSettingsService;

          // Start check #1 while allowed; pause inside spawner.
          const check1Fiber = yield* service
            .checkOfficialQuota({ instanceId: oauthId })
            .pipe(Effect.forkChild);
          yield* Deferred.await(check1Started);

          // Revoke usageAccess while check #1 is in flight -> waiter immediately gets unavailable, fiber cancels, 0 cache write.
          yield* settingsService.updateSettings({
            providerInstances: {
              [oauthId]: {
                driver: ProviderDriverKind.make("antigravity"),
                enabled: true,
                usageAccess: "denied",
                config: { authMethod: "oauth-personal" },
                environment: [],
              },
            },
          });

          const check1Result = yield* Fiber.join(check1Fiber);
          assert.strictEqual(check1Result.status, "unavailable");
          yield* Deferred.await(check1Interrupted);
          yield* Deferred.succeed(check1Release, undefined);

          const statusWhileDenied = yield* service.getStatus({ instanceId: oauthId });
          assert.isNull(statusWhileDenied.lastManualQuota);
          assert.strictEqual(statusWhileDenied.manualCheck.available, false);

          // Immediately re-grant usageAccess: stale check #1 must not pollute lastManualQuota; check #2 writes fresh 92%.
          yield* settingsService.updateSettings({
            providerInstances: {
              [oauthId]: {
                driver: ProviderDriverKind.make("antigravity"),
                enabled: true,
                usageAccess: "allowed",
                config: { authMethod: "oauth-personal" },
                environment: [],
              },
            },
          });
          const statusBeforeCheck2 = yield* service.getStatus({ instanceId: oauthId });
          assert.isNull(statusBeforeCheck2.lastManualQuota);

          const check2Result = yield* service.checkOfficialQuota({ instanceId: oauthId });
          assert.strictEqual(check2Result.status, "ok");
          assert.strictEqual(check2Result.groups[0]?.buckets[0]?.remainingPercent, 92);
          assert.strictEqual(spawnCalls, 2);
        }).pipe(Effect.provide(fullLayer));
      }),
  );

  it.effect(
    "drops mid-scan local history in getStatus when usageAccess is revoked before scan completes",
    () =>
      Effect.gen(function* () {
        const oauthId = ProviderInstanceId.make("antigravity");
        const nowMs = Date.parse("2026-11-30T10:00:00.000Z");
        yield* TestClock.setTime(nowMs);
        const scanStarted = yield* Deferred.make<void>();
        const scanRelease = yield* Deferred.make<void>();

        const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
          providerInstances: {
            [oauthId]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              usageAccess: "allowed",
              config: { authMethod: "oauth-personal" },
              environment: [],
            },
          },
        }).pipe(Layer.provide(NodeServices.layer));

        const quotaLayer = AntigravityQuotaServiceLayer.pipe(
          Layer.provideMerge(AntigravityCooldown.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AntigravityUsage.AntigravityUsage, {
                scan: () =>
                  Effect.gen(function* () {
                    yield* Deferred.succeed(scanStarted, undefined);
                    yield* Deferred.await(scanRelease);
                    return [
                      {
                        dir: "/mock/conversations",
                        status: "ok",
                        files: [
                          {
                            root: "/mock/conversations",
                            path: "/mock/conversations/s1.db",
                            records: [
                              makeRecord({
                                timestampMs: nowMs - 10 * 60 * 1000,
                                dedupeKey: "mid-scan-1",
                              }),
                            ],
                          },
                        ],
                      },
                    ];
                  }),
              }),
              Layer.succeed(AntigravityInstallation.AntigravityInstallation, {
                resolve: () =>
                  Effect.succeed({
                    executablePath: "/opt/bin/agy",
                    source: "managed",
                    version: "1.5.22",
                    managedVersionDirectory: null,
                  }),
              } as unknown as AntigravityInstallation.AntigravityInstallation["Service"]),
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() =>
                  Effect.succeed(makeFakeHandle({ stdout: OFFICIAL_JSON_FIXTURE, exitCode: 0 })),
                ),
              ),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );

        const fullLayer = Layer.provideMerge(quotaLayer, settingsLayer);

        yield* Effect.gen(function* () {
          const service = yield* AntigravityQuotaService;
          const settingsService = yield* ServerSettings.ServerSettingsService;

          const statusFiber = yield* service
            .getStatus({ instanceId: oauthId })
            .pipe(Effect.forkChild);
          yield* Deferred.await(scanStarted);

          yield* settingsService.updateSettings({
            providerInstances: {
              [oauthId]: {
                driver: ProviderDriverKind.make("antigravity"),
                enabled: true,
                usageAccess: "denied",
                config: { authMethod: "oauth-personal" },
                environment: [],
              },
            },
          });
          yield* Deferred.succeed(scanRelease, undefined);

          const status = yield* Fiber.join(statusFiber);
          assert.strictEqual(status.rolling5h.calls, 0);
          assert.strictEqual(status.rolling5h.totalTokens, 0);
          assert.isNull(status.lastManualQuota);
          assert.strictEqual(status.manualCheck.available, false);
        }).pipe(Effect.provide(fullLayer));
      }),
  );

  it.effect(
    "re-validates after installation capability checks, drops old rolling windows and manual quota, and skips shared DB cache commits on revoke or revoke-then-regrant",
    () =>
      Effect.gen(function* () {
        const oauthId = ProviderInstanceId.make("antigravity");
        const nowMs = Date.parse("2026-11-30T10:00:00.000Z");
        yield* TestClock.setTime(nowMs);

        const resolveGate1Started = yield* Deferred.make<void>();
        const resolveGate1Release = yield* Deferred.make<void>();
        const resolveGate2Started = yield* Deferred.make<void>();
        const resolveGate2Release = yield* Deferred.make<void>();
        let gateStage: "none" | "revoke" | "regrant" = "none";
        let scanCount = 0;
        let committedScanIds: Array<number> = [];

        const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
          providerInstances: {
            [oauthId]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              usageAccess: "allowed",
              config: { authMethod: "oauth-personal" },
              environment: [],
            },
          },
        }).pipe(Layer.provide(NodeServices.layer));

        const quotaLayer = AntigravityQuotaServiceLayer.pipe(
          Layer.provideMerge(AntigravityCooldown.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AntigravityUsage.AntigravityUsage, {
                scan: ({ deferCacheCommit }) => {
                  assert.isTrue(deferCacheCommit);
                  scanCount += 1;
                  const currentScanId = scanCount;
                  return Effect.succeed([
                    {
                      dir: "/mock/conversations",
                      status: "ok",
                      commitCache: () => {
                        committedScanIds.push(currentScanId);
                      },
                      files: [
                        {
                          root: "/mock/conversations",
                          path: `/mock/conversations/s-${currentScanId}.db`,
                          records: [
                            makeRecord({
                              timestampMs: nowMs - 10 * 60 * 1000,
                              dedupeKey: `post-async-${currentScanId}`,
                              totals: {
                                uncachedInputTokens: currentScanId * 100,
                                cachedInputTokens: 0,
                                cacheCreationTokens: 0,
                                outputTokens: currentScanId * 10,
                                reasoningTokens: 0,
                              },
                            }),
                          ],
                        },
                      ],
                    },
                  ]);
                },
              }),
              Layer.succeed(AntigravityInstallation.AntigravityInstallation, {
                resolve: () =>
                  Effect.gen(function* () {
                    if (gateStage === "revoke") {
                      gateStage = "none";
                      yield* Deferred.succeed(resolveGate1Started, undefined);
                      yield* Deferred.await(resolveGate1Release);
                    } else if (gateStage === "regrant") {
                      gateStage = "none";
                      yield* Deferred.succeed(resolveGate2Started, undefined);
                      yield* Deferred.await(resolveGate2Release);
                    }
                    return {
                      executablePath: "/opt/bin/agy",
                      source: "managed",
                      version: "1.5.22",
                      managedVersionDirectory: null,
                    };
                  }),
              } as unknown as AntigravityInstallation.AntigravityInstallation["Service"]),
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() =>
                  Effect.succeed(makeFakeHandle({ stdout: OFFICIAL_JSON_FIXTURE, exitCode: 0 })),
                ),
              ),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );

        const fullLayer = Layer.provideMerge(quotaLayer, settingsLayer);

        yield* Effect.gen(function* () {
          const service = yield* AntigravityQuotaService;
          const settingsService = yield* ServerSettings.ServerSettingsService;

          // Seed lastManualQuota while allowed.
          const seeded = yield* service.checkOfficialQuota({ instanceId: oauthId });
          assert.strictEqual(seeded.status, "ok");

          // Case 1: Scan finishes (scan #1), then revoke while getStatus is paused inside installation.resolve.
          gateStage = "revoke";
          const statusFiber1 = yield* service
            .getStatus({ instanceId: oauthId })
            .pipe(Effect.forkChild);
          yield* Deferred.await(resolveGate1Started);

          yield* settingsService.updateSettings({
            providerInstances: {
              [oauthId]: {
                driver: ProviderDriverKind.make("antigravity"),
                enabled: true,
                usageAccess: "denied",
                config: { authMethod: "oauth-personal" },
                environment: [],
              },
            },
          });
          yield* Deferred.succeed(resolveGate1Release, undefined);

          const deniedStatus = yield* Fiber.join(statusFiber1);
          assert.strictEqual(deniedStatus.rolling5h.calls, 0);
          assert.strictEqual(deniedStatus.rolling7d.calls, 0);
          assert.isNull(deniedStatus.lastManualQuota);
          assert.strictEqual(deniedStatus.manualCheck.available, false);
          assert.deepStrictEqual(committedScanIds, []);

          // Case 2: Re-grant, seed manual quota again, then back-to-back allowed -> denied -> allowed during resolve.
          yield* settingsService.updateSettings({
            providerInstances: {
              [oauthId]: {
                driver: ProviderDriverKind.make("antigravity"),
                enabled: true,
                usageAccess: "allowed",
                config: { authMethod: "oauth-personal" },
                environment: [],
              },
            },
          });
          const seeded2 = yield* service.checkOfficialQuota({ instanceId: oauthId });
          assert.strictEqual(seeded2.status, "ok");

          gateStage = "regrant";
          const statusFiber2 = yield* service
            .getStatus({ instanceId: oauthId })
            .pipe(Effect.forkChild);
          yield* Deferred.await(resolveGate2Started);

          // Back-to-back revoke -> re-grant before resolve resumes.
          yield* settingsService.updateSettings({
            providerInstances: {
              [oauthId]: {
                driver: ProviderDriverKind.make("antigravity"),
                enabled: true,
                usageAccess: "denied",
                config: { authMethod: "oauth-personal" },
                environment: [],
              },
            },
          });
          yield* settingsService.updateSettings({
            providerInstances: {
              [oauthId]: {
                driver: ProviderDriverKind.make("antigravity"),
                enabled: true,
                usageAccess: "allowed",
                config: { authMethod: "oauth-personal" },
                environment: [],
              },
            },
          });
          yield* Deferred.succeed(resolveGate2Release, undefined);

          const regrantedStatus = yield* Fiber.join(statusFiber2);
          // Pre-revocation scan #2 must NOT be committed or returned; post-re-grant scan #3 must win; old manual quota must be cleared.
          assert.strictEqual(scanCount, 3);
          assert.deepStrictEqual(committedScanIds, [3]);
          assert.strictEqual(regrantedStatus.rolling5h.totalTokens, 330);
          assert.isNull(regrantedStatus.lastManualQuota);
          assert.strictEqual(regrantedStatus.manualCheck.available, true);
        }).pipe(Effect.provide(fullLayer));
      }),
  );
});
