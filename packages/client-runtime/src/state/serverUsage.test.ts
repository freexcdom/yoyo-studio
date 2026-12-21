import {
  type AntigravityUsageStatus,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
  ProviderDriverKind,
  ProviderInstanceEnvironmentVariableName,
  ProviderInstanceId,
  RunId,
  ThreadId,
  UsageDay,
  UsageReadError,
  USAGE_CONTRACT_VERSION,
  WS_METHODS,
  type ServerConfig,
  type ServerConfigStreamEvent,
  ServerSettings,
  type UsageSource,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  antigravityUsageAuthKey,
  type AntigravityUsageStatusWithAuthKey,
  createServerEnvironmentAtoms,
} from "./server.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("usage-environment"),
  label: "Usage environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const INPUT: UsageSummaryInput = {
  sinceDay: UsageDay.make("2026-09-01"),
  untilDay: UsageDay.make("2026-09-04"),
  timeZone: "UTC",
};

const CONFIG = {
  settings: DEFAULT_SERVER_SETTINGS,
  environment: { serverVersion: "0.0.1", capabilities: {} },
} as ServerConfig;

const PRICING = { status: "unavailable" as const, source: "test", fetchedAt: null, knownModels: 0 };

const cursorSource = (refreshing: boolean): UsageSource => ({
  fingerprint: {
    hostId: "cursor.com",
    provider: "cursor",
    resolvedHomePath: "cursor-account:abc",
    volumeId: "abc",
  },
  status: "ok",
  scannedFiles: 1,
  skippedFiles: 0,
  malformedRecords: 0,
  distinctSessions: 1,
  message: null,
  ...(refreshing ? { refreshing: true as const } : {}),
});

const sameServerSettings = Schema.toEquivalence(ServerSettings);

const makeHarness = Effect.fn("ServerUsageTest.makeHarness")(function* (
  beforeRead: (
    request: number,
    input: UsageSummaryInput,
  ) => Effect.Effect<void, UsageReadError> = () => Effect.void,
  sources: (input: UsageSummaryInput) => readonly UsageSource[] = () => [],
) {
  const events = yield* Queue.unbounded<ServerConfigStreamEvent>();
  let settings = DEFAULT_SERVER_SETTINGS;
  let requests = 0;
  const inputs: UsageSummaryInput[] = [];
  const client = {
    [WS_METHODS.serverRefreshUsageRates]: () => Effect.succeed(PRICING),
    [WS_METHODS.subscribeServerConfig]: () =>
      Stream.concat(
        Stream.make({ version: 1 as const, type: "snapshot" as const, config: CONFIG }),
        Stream.fromQueue(events),
      ),
    [WS_METHODS.serverGetUsageSummary]: (input: UsageSummaryInput) =>
      Effect.gen(function* () {
        requests += 1;
        inputs.push(input);
        const price = settings.usagePriceOverrides["custom-model"]?.inputCostPerMillionTokens ?? 0;
        yield* beforeRead(requests, input);
        return {
          contractVersion: USAGE_CONTRACT_VERSION,
          readAt: "2026-09-04T12:00:00Z",
          ...input,
          buckets: [
            {
              day: input.sinceDay,
              provider: "codex",
              model: "custom-model",
              totals: {
                uncachedInputTokens: 1_000_000,
                cachedInputTokens: 0,
                cacheCreationTokens: 0,
                outputTokens: 0,
                reasoningTokens: 0,
              },
              costUsd: price,
              cacheSavingsUsd: 0,
              costSource: price === 0 ? "unpriced" : "modelPriced",
              records: 1,
              unpricedRecords: price === 0 ? 1 : 0,
              sessions: 1,
            },
          ],
          sources: sources(input),
          pricing: PRICING,
          scanDurationMs: 0,
        } satisfies UsageSummary;
      }),
  } as unknown as WsRpcProtocolClient;
  const session: RpcSession = {
    client,
    initialConfig: Effect.succeed(CONFIG),
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    closed: Effect.never,
  };
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      phase: "connected",
    }),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const environments = EnvironmentRegistry.EnvironmentRegistry.of({
    run: (_environmentId, effect) =>
      Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    followStream: (_environmentId, stream) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
  } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const cache = Persistence.EnvironmentCacheStore.of({
    loadShell: () => Effect.succeedNone,
    saveShell: () => Effect.void,
    loadThread: () => Effect.succeedNone,
    saveThread: () => Effect.void,
    removeThread: () => Effect.void,
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: () => Effect.void,
    clear: () => Effect.void,
  });
  const runtime = Atom.runtime(
    Layer.merge(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
      Layer.succeed(Persistence.EnvironmentCacheStore, cache),
    ),
  );
  const initialConfigValueAtom = Atom.make(CONFIG);
  const atoms = createServerEnvironmentAtoms(runtime, {
    initialConfigValueAtom: () => initialConfigValueAtom,
  });
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  const updateSettings = Effect.fn("ServerUsageTest.updateSettings")(function* (
    next: ServerSettings,
  ) {
    settings = next;
    yield* Queue.offer(events, {
      version: 1,
      type: "settingsUpdated",
      payload: { settings },
    });
    // An equal settings document keeps the previous object, so match on content.
    yield* AtomRegistry.toStream(registry, atoms.settingsValueAtom(TARGET.environmentId)).pipe(
      Stream.filter((current) => current !== null && sameServerSettings(current, next)),
      Stream.runHead,
    );
  });
  return {
    registry,
    atoms,
    requests: () => requests,
    inputs: () => inputs,
    updateSettings,
    summary: (input = INPUT) => atoms.usageSummary({ environmentId: TARGET.environmentId, input }),
  };
});

function settledSummary<E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<UsageSummary, E>>,
) {
  return AtomRegistry.toStream(registry, atom).pipe(
    Stream.filterMap((result) =>
      AsyncResult.isSuccess(result) && !result.waiting
        ? Result.succeed(result.value)
        : Result.failVoid,
    ),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
}

const makeRefreshingHarness = Effect.fn("ServerUsageTest.makeRefreshingHarness")(function* (
  followUp: Effect.Effect<void, UsageReadError>,
) {
  const followUpStarted = yield* Deferred.make<void>();
  const harness = yield* makeHarness(
    (_request, input) =>
      input.awaitRefresh === true
        ? Deferred.succeed(followUpStarted, undefined).pipe(Effect.andThen(followUp))
        : Effect.void,
    // The saved answer differs from the plain one, so a test can tell which was kept.
    (input) => [
      {
        ...cursorSource(input.awaitRefresh !== true),
        ...(input.provisional === true ? { scannedFiles: 0 } : {}),
      },
    ],
  );
  return { ...harness, followUpStarted };
});

function waitForCost<E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<UsageSummary, E>>,
  cost: number,
) {
  return AtomRegistry.toStream(registry, atom).pipe(
    Stream.filter(
      (result) =>
        AsyncResult.isSuccess(result) &&
        !result.waiting &&
        result.value.buckets[0]?.costUsd === cost,
    ),
    Stream.runHead,
  );
}

it.effect("restarts a pending usage read after a price change", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const harness = yield* makeHarness((request) =>
      request === 1
        ? Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          )
        : Effect.void,
    );
    const summary = harness.summary();
    const unmount = harness.registry.mount(summary);
    yield* Deferred.await(started);
    yield* harness.updateSettings({
      ...DEFAULT_SERVER_SETTINGS,
      usagePriceOverrides: {
        "custom-model": { inputCostPerMillionTokens: 5, outputCostPerMillionTokens: 10 },
      },
    });
    yield* waitForCost(harness.registry, summary, 5);
    yield* Deferred.await(interrupted);
    expect(harness.requests()).toBe(2);
    unmount();
  }),
);

it.effect("keeps the cached usage summary when the awaited refresh fails", () =>
  Effect.gen(function* () {
    const harness = yield* makeRefreshingHarness(
      Effect.fail(new UsageReadError({ reason: "scanFailed", detail: "Cursor is down" })),
    );
    const summary = harness.summary();
    const unmount = harness.registry.mount(summary);
    expect((yield* settledSummary(harness.registry, summary)).sources).toEqual([
      cursorSource(true),
    ]);
    expect(AsyncResult.isSuccess(harness.registry.get(summary))).toBe(true);
    // The saved answer is followed by a plain read before the one that waits for Cursor.
    expect(
      harness.inputs().map(({ provisional, awaitRefresh }) => ({ provisional, awaitRefresh })),
    ).toEqual([
      { provisional: true, awaitRefresh: undefined },
      { provisional: undefined, awaitRefresh: undefined },
      { provisional: undefined, awaitRefresh: true },
    ]);
    // With figures on screen, a refresh reads them exactly instead of asking for saved ones.
    yield* harness.updateSettings({
      ...DEFAULT_SERVER_SETTINGS,
      usagePriceOverrides: {
        "custom-model": { inputCostPerMillionTokens: 5, outputCostPerMillionTokens: 10 },
      },
    });
    yield* waitForCost(harness.registry, summary, 5);
    expect(harness.inputs()[3]?.provisional).toBeUndefined();
    unmount();
  }),
);

it.effect("reads usage in full when the saved answer cannot be read", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness((_request, input) =>
      input.provisional === true
        ? Effect.fail(new UsageReadError({ reason: "scanFailed", detail: "saved scan unreadable" }))
        : Effect.void,
    );
    const summary = harness.summary();
    const unmount = harness.registry.mount(summary);
    yield* settledSummary(harness.registry, summary);
    expect(harness.inputs().map(({ provisional }) => provisional)).toEqual([true, undefined]);
    unmount();
  }),
);

it.effect(
  "refreshes mounted local antigravityUsageStatus on Antigravity turn failure and recovery without ever calling checkAntigravityOfficialQuota",
  () =>
    Effect.gen(function* () {
      const makeStatus = (
        totalTokens: number,
        cooldown: AntigravityUsageStatus["cooldown"],
      ): AntigravityUsageStatus => ({
        source: "local-estimate",
        computedAt: "2026-11-30T10:00:00.000Z",
        rolling5h: {
          windowHours: 5,
          since: "2026-11-30T05:00:00.000Z",
          until: "2026-11-30T10:00:00.000Z",
          totals: {
            uncachedInputTokens: totalTokens,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
          },
          totalTokens,
          calls: 1,
          sessions: 1,
          models: [{ model: "gemini-4-neon", totalTokens, calls: 1 }],
        },
        rolling7d: {
          windowHours: 168,
          since: "2026-11-23T10:00:00.000Z",
          until: "2026-11-30T10:00:00.000Z",
          totals: {
            uncachedInputTokens: totalTokens,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
          },
          totalTokens,
          calls: 1,
          sessions: 1,
          models: [{ model: "gemini-4-neon", totalTokens, calls: 1 }],
        },
        cooldown,
        lastManualQuota: null,
        manualCheck: {
          available: true,
          mode: "cli-print-usage",
          executablePath: "/opt/bin/agy",
          version: "1.5.14",
          interactiveCommand: 'agy -p "/usage"',
          reason: null,
        },
        thresholds: {},
      });

      let currentStatus = makeStatus(100, null);
      let statusReads = 0;
      let officialQuotaChecks = 0;
      const configEvents = yield* Queue.unbounded<ServerConfigStreamEvent>();

      const client = {
        [WS_METHODS.subscribeServerConfig]: () =>
          Stream.concat(
            Stream.make({ version: 1 as const, type: "snapshot" as const, config: CONFIG }),
            Stream.fromQueue(configEvents),
          ),
        [WS_METHODS.serverGetAntigravityUsageStatus]: () =>
          Effect.sync(() => {
            statusReads += 1;
            return currentStatus;
          }),
        [WS_METHODS.serverCheckAntigravityOfficialQuota]: () =>
          Effect.sync(() => {
            officialQuotaChecks += 1;
            throw new Error("checkAntigravityOfficialQuota must never be called automatically");
          }),
      } as unknown as WsRpcProtocolClient;

      const session: RpcSession = {
        client,
        initialConfig: Effect.succeed(CONFIG),
        subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
        ready: Effect.void,
        probe: Effect.void,
        inboundFrames: Effect.succeed(0),
        closed: Effect.never,
      };
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected",
        }),
        session: yield* SubscriptionRef.make(Option.some(session)),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const environments = EnvironmentRegistry.EnvironmentRegistry.of({
        run: (_environmentId, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        followStream: (_environmentId, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeedNone,
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeedNone,
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const runtime = Atom.runtime(
        Layer.merge(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
          Layer.succeed(Persistence.EnvironmentCacheStore, cache),
        ),
      );
      const makeThread = (
        overrides: Partial<OrchestrationV2ThreadShell>,
      ): OrchestrationV2ThreadShell =>
        ({
          id: ThreadId.make("thread-agy-1"),
          providerInstanceId: ProviderInstanceId.make("antigravity"),
          status: "idle",
          latestRunId: null,
          latestRunCompletedAt: null,
          lastErrorClass: null,
          lastErrorCode: null,
          usageLimitResetAt: null,
          ...overrides,
        }) as unknown as OrchestrationV2ThreadShell;

      const makeShell = (threads: ReadonlyArray<OrchestrationV2ThreadShell>) => ({
        snapshot: Option.some({
          schemaVersion: 1,
          snapshotSequence: 1,
          projects: [],
          threads,
          archivedThreads: [],
        } as unknown as OrchestrationV2ShellSnapshot),
      });

      const shellStateAtom = Atom.make(makeShell([makeThread({})]));
      const initialConfigValueAtom = Atom.make(CONFIG);
      const atoms = createServerEnvironmentAtoms(runtime, {
        initialConfigValueAtom: () => initialConfigValueAtom,
        shellState: () => shellStateAtom,
      });
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (reg) =>
        Effect.sync(() => reg.dispose()),
      );

      const statusAtom = atoms.antigravityUsageStatus({
        environmentId: TARGET.environmentId,
        input: {},
      });
      const waitForStatus = (predicate: (value: AntigravityUsageStatus) => boolean) =>
        AtomRegistry.toStream(registry, statusAtom).pipe(
          Stream.filterMap((result) =>
            AsyncResult.isSuccess(result) && !result.waiting && predicate(result.value)
              ? Result.succeed(result.value)
              : Result.failVoid,
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );

      const unmount = registry.mount(statusAtom);
      const initial = yield* waitForStatus((value) => value.rolling5h.totalTokens === 100);
      expect(initial.cooldown).toBeNull();
      expect(statusReads).toBe(1);
      expect(officialQuotaChecks).toBe(0);

      // Simulate Antigravity turn hitting 429 cooldown -> mounted status auto-refreshes.
      currentStatus = makeStatus(250, {
        observedAt: "2026-11-30T10:01:00.000Z",
        resetAt: "2026-11-30T10:30:00.000Z",
        code: "QUOTA_EXHAUSTED",
        message: "Quota exhausted.",
        model: "gemini-4-neon",
        instanceId: ProviderInstanceId.make("antigravity"),
      });
      registry.set(
        shellStateAtom,
        makeShell([
          makeThread({
            status: "failed",
            latestRunId: RunId.make("run-1"),
            latestRunCompletedAt: DateTime.makeUnsafe("2026-11-30T10:01:00.000Z"),
            lastErrorClass: "usage_limit",
            lastErrorCode: "QUOTA_EXHAUSTED",
            usageLimitResetAt: "2026-11-30T10:30:00.000Z",
          }),
        ]),
      );
      const withCooldown = yield* waitForStatus((value) => value.cooldown !== null);
      expect(withCooldown.cooldown?.code).toBe("QUOTA_EXHAUSTED");
      expect(withCooldown.rolling5h.totalTokens).toBe(250);
      expect(officialQuotaChecks).toBe(0);

      // Simulate subsequent Antigravity turn succeeding -> cooldown clears and tokens advance.
      currentStatus = makeStatus(500, null);
      registry.set(
        shellStateAtom,
        makeShell([
          makeThread({
            status: "completed",
            latestRunId: RunId.make("run-2"),
            latestRunCompletedAt: DateTime.makeUnsafe("2026-11-30T10:35:00.000Z"),
            lastErrorClass: null,
            lastErrorCode: null,
            usageLimitResetAt: null,
          }),
        ]),
      );
      const recovered = yield* waitForStatus(
        (value) => value.cooldown === null && value.rolling5h.totalTokens === 500,
      );
      expect(recovered.cooldown).toBeNull();
      expect(recovered.rolling5h.totalTokens).toBe(500);
      expect(officialQuotaChecks).toBe(0);

      // Changing only ANTIGRAVITY_DATA_DIR on the instance also invalidates and refreshes local status.
      currentStatus = makeStatus(750, null);
      yield* Queue.offer(configEvents, {
        version: 1,
        type: "settingsUpdated",
        payload: {
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [ProviderInstanceId.make("antigravity")]: {
                driver: ProviderDriverKind.make("antigravity"),
                enabled: true,
                config: { authMethod: "oauth-personal" },
                environment: [
                  {
                    name: ProviderInstanceEnvironmentVariableName.make("ANTIGRAVITY_DATA_DIR"),
                    value: "/custom/antigravity-data-b",
                    sensitive: false,
                  },
                ],
              },
            },
          },
        },
      });
      const afterDataDirChange = yield* waitForStatus(
        (value) => value.rolling5h.totalTokens === 750,
      );
      expect(afterDataDirChange.rolling5h.totalTokens).toBe(750);
      expect(officialQuotaChecks).toBe(0);

      // Now keep id/enabled/authMethod/binaryPath identical and change ONLY ANTIGRAVITY_DATA_DIR.
      currentStatus = makeStatus(900, null);
      yield* Queue.offer(configEvents, {
        version: 1,
        type: "settingsUpdated",
        payload: {
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [ProviderInstanceId.make("antigravity")]: {
                driver: ProviderDriverKind.make("antigravity"),
                enabled: true,
                config: { authMethod: "oauth-personal" },
                environment: [
                  {
                    name: ProviderInstanceEnvironmentVariableName.make("ANTIGRAVITY_DATA_DIR"),
                    value: "/custom/antigravity-data-c",
                    sensitive: false,
                  },
                ],
              },
            },
          },
        },
      });
      const afterSecondDataDirChange = yield* waitForStatus(
        (value) => value.rolling5h.totalTokens === 900,
      );
      expect(afterSecondDataDirChange.rolling5h.totalTokens).toBe(900);
      expect(officialQuotaChecks).toBe(0);

      // Toggling only usageAccess (undefined -> allowed -> denied -> allowed) must invalidate and re-fetch.
      const baseInstance = {
        driver: ProviderDriverKind.make("antigravity"),
        enabled: true,
        config: { authMethod: "oauth-personal" },
        environment: [
          {
            name: ProviderInstanceEnvironmentVariableName.make("ANTIGRAVITY_DATA_DIR"),
            value: "/custom/antigravity-data-c",
            sensitive: false,
          },
        ],
      };
      const emitUsageAccess = (usageAccess: "allowed" | "denied") =>
        Queue.offer(configEvents, {
          version: 1,
          type: "settingsUpdated",
          payload: {
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              providerInstances: {
                [ProviderInstanceId.make("antigravity")]: {
                  ...baseInstance,
                  usageAccess,
                },
              },
            },
          },
        });

      currentStatus = makeStatus(1100, null);
      yield* emitUsageAccess("allowed");
      const afterAllowed = yield* waitForStatus((value) => value.rolling5h.totalTokens === 1100);
      expect(afterAllowed.rolling5h.totalTokens).toBe(1100);

      currentStatus = makeStatus(0, null);
      yield* emitUsageAccess("denied");
      const afterDenied = yield* waitForStatus((value) => value.rolling5h.totalTokens === 0);
      expect(afterDenied.rolling5h.totalTokens).toBe(0);

      currentStatus = makeStatus(1250, null);
      yield* emitUsageAccess("allowed");
      const afterReAllowed = yield* waitForStatus((value) => value.rolling5h.totalTokens === 1250);
      expect(afterReAllowed.rolling5h.totalTokens).toBe(1250);
      expect(officialQuotaChecks).toBe(0);

      unmount();
    }),
);

it.effect(
  "tags antigravityUsageStatusWithAuthKey with the authorization key active when produced so remounted views reject stale cached results after revocation",
  () =>
    Effect.gen(function* () {
      const agyMain = ProviderInstanceId.make("antigravity");
      const agyWork = ProviderInstanceId.make("antigravity-work");
      const makeSettings = (
        mainAccess: "allowed" | "denied" | undefined,
        work?: { readonly enabled: boolean; readonly usageAccess?: "allowed" | "denied" },
      ): ServerSettings => ({
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [agyMain]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            ...(mainAccess === undefined ? {} : { usageAccess: mainAccess }),
            config: { authMethod: "oauth-personal" },
          },
          ...(work === undefined
            ? {}
            : {
                [agyWork]: {
                  driver: ProviderDriverKind.make("antigravity"),
                  enabled: work.enabled,
                  ...(work.usageAccess === undefined ? {} : { usageAccess: work.usageAccess }),
                  config: { authMethod: "oauth-personal" },
                },
              }),
        },
      });

      // Pure helper distinguishes null, undefined, allowed, denied, disabled, multi-instance,
      // and monotonic revocationGeneration increments (including allowed -> denied -> allowed).
      const keyNull = antigravityUsageAuthKey(null);
      const keyUndefined = antigravityUsageAuthKey(makeSettings(undefined));
      const keyAllowed = antigravityUsageAuthKey(makeSettings("allowed"));
      const keyAllowedGen1 = antigravityUsageAuthKey(makeSettings("allowed"), null, 1);
      const keyDenied = antigravityUsageAuthKey(makeSettings("denied"));
      const keyMultiAllowed = antigravityUsageAuthKey(
        makeSettings("allowed", { enabled: true, usageAccess: "allowed" }),
      );
      const keyMultiDisabled = antigravityUsageAuthKey(
        makeSettings("allowed", { enabled: false, usageAccess: "allowed" }),
      );
      expect(
        new Set([
          keyNull,
          keyUndefined,
          keyAllowed,
          keyAllowedGen1,
          keyDenied,
          keyMultiAllowed,
          keyMultiDisabled,
        ]).size,
      ).toBe(7);

      const makeStatus = (totalTokens: number): AntigravityUsageStatus => ({
        source: "local-estimate",
        computedAt: "2026-11-30T10:00:00.000Z",
        rolling5h: {
          windowHours: 5,
          since: "2026-11-30T05:00:00.000Z",
          until: "2026-11-30T10:00:00.000Z",
          totals: {
            uncachedInputTokens: totalTokens,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
          },
          totalTokens,
          calls: totalTokens > 0 ? 1 : 0,
          sessions: totalTokens > 0 ? 1 : 0,
          models: totalTokens > 0 ? [{ model: "gemini-4-neon", totalTokens, calls: 1 }] : [],
        },
        rolling7d: {
          windowHours: 168,
          since: "2026-11-23T10:00:00.000Z",
          until: "2026-11-30T10:00:00.000Z",
          totals: {
            uncachedInputTokens: totalTokens,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
          },
          totalTokens,
          calls: totalTokens > 0 ? 1 : 0,
          sessions: totalTokens > 0 ? 1 : 0,
          models: totalTokens > 0 ? [{ model: "gemini-4-neon", totalTokens, calls: 1 }] : [],
        },
        cooldown: null,
        lastManualQuota: null,
        manualCheck: {
          available: true,
          mode: "cli-print-usage",
          executablePath: "/opt/bin/agy",
          version: "1.5.14",
          interactiveCommand: 'agy -p "/usage"',
          reason: null,
        },
        thresholds: {},
      });

      const configEvents = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const initialSettings = makeSettings("allowed");
      const initialConfig: ServerConfig = {
        ...CONFIG,
        settings: initialSettings,
      };
      yield* Queue.offer(configEvents, {
        version: 1,
        type: "snapshot",
        config: initialConfig,
      });

      let currentStatus = makeStatus(1200);
      let holdNextRpc: Deferred.Deferred<void> | undefined;
      let nextRpcStarted: Deferred.Deferred<void> | undefined;

      const client = {
        [WS_METHODS.subscribeServerConfig]: () => Stream.fromQueue(configEvents),
        [WS_METHODS.serverGetAntigravityUsageStatus]: () =>
          Effect.gen(function* () {
            const gate = holdNextRpc;
            const started = nextRpcStarted;
            if (gate !== undefined) {
              holdNextRpc = undefined;
              nextRpcStarted = undefined;
              if (started !== undefined) {
                yield* Deferred.succeed(started, undefined);
              }
              yield* Deferred.await(gate);
            }
            return currentStatus;
          }),
      } as unknown as WsRpcProtocolClient;
      const session: RpcSession = {
        client,
        initialConfig: Effect.succeed(initialConfig),
        subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
        ready: Effect.void,
        probe: Effect.void,
        inboundFrames: Effect.succeed(0),
        closed: Effect.never,
      };
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected",
        }),
        session: yield* SubscriptionRef.make(Option.some(session)),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const environments = EnvironmentRegistry.EnvironmentRegistry.of({
        run: (_environmentId, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        followStream: (_environmentId, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeedNone,
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeedNone,
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const runtime = Atom.runtime(
        Layer.merge(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
          Layer.succeed(Persistence.EnvironmentCacheStore, cache),
        ),
      );

      const initialConfigValueAtom = Atom.make(initialConfig);
      const atoms = createServerEnvironmentAtoms(runtime, {
        initialConfigValueAtom: () => initialConfigValueAtom,
      });
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (reg) =>
        Effect.sync(() => reg.dispose()),
      );

      const authKeyAtom = atoms.antigravityUsageAuthKeyAtom({
        environmentId: TARGET.environmentId,
      });
      const statusAtom = atoms.antigravityUsageStatusWithAuthKey({
        environmentId: TARGET.environmentId,
        input: {},
      });
      const waitForTagged = (predicate: (value: AntigravityUsageStatusWithAuthKey) => boolean) =>
        AtomRegistry.toStream(registry, statusAtom).pipe(
          Stream.filterMap((result) =>
            AsyncResult.isSuccess(result) && !result.waiting && predicate(result.value)
              ? Result.succeed(result.value)
              : Result.failVoid,
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );

      // Keep config stream mounted (matching the app root) while mounting/unmounting the status view.
      const unmountAuthKey = registry.mount(authKeyAtom);
      const unmountFirst = registry.mount(statusAtom);
      const first = yield* waitForTagged((value) => value.status.rolling5h.totalTokens === 1200);
      const initialAuthKey = registry.get(authKeyAtom);
      expect(first.authKey).toBe(initialAuthKey);

      // Unmount the status view, revoke usageAccess while unmounted, and pause the next RPC.
      unmountFirst();
      currentStatus = makeStatus(0);
      const rpcRelease = yield* Deferred.make<void>();
      const rpcStarted = yield* Deferred.make<void>();
      holdNextRpc = rpcRelease;
      nextRpcStarted = rpcStarted;
      const deniedAuthObserved = yield* AtomRegistry.toStream(registry, authKeyAtom).pipe(
        Stream.filter((key) => key !== initialAuthKey),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* Queue.offer(configEvents, {
        version: 1,
        type: "settingsUpdated",
        payload: { settings: makeSettings("denied"), usageAccessRevocationGeneration: 1 },
      });
      yield* Fiber.join(deniedAuthObserved);
      const deniedAuthKey = registry.get(authKeyAtom);
      expect(deniedAuthKey).not.toBe(initialAuthKey);

      // Remount the status view while the refreshed RPC is still waiting:
      // the cached value still carries `initialAuthKey !== currentAuthKey (deniedAuthKey)`, so the UI
      // immediately identifies and discards stale 1200-token 5h/7d without component-local state.
      const unmountRemount = registry.mount(statusAtom);
      const cachedOnRemount = registry.get(statusAtom);
      expect(registry.get(authKeyAtom)).toBe(deniedAuthKey);
      expect(AsyncResult.isSuccess(cachedOnRemount)).toBe(true);
      if (AsyncResult.isSuccess(cachedOnRemount)) {
        expect(cachedOnRemount.value.authKey).toBe(initialAuthKey);
        expect(cachedOnRemount.value.authKey).not.toBe(registry.get(authKeyAtom));
      }

      // Wait until the remounted refetch starts (proving refreshOnSignalWhileRead triggered),
      // then release the paused RPC -> settles with the denied authKey and 0 tokens.
      yield* Deferred.await(rpcStarted);
      yield* Deferred.succeed(rpcRelease, undefined);
      const settledDenied = yield* waitForTagged((value) => value.authKey === deniedAuthKey);
      expect(settledDenied.authKey).toBe(deniedAuthKey);
      expect(settledDenied.status.rolling5h.totalTokens).toBe(0);

      // Now verify rapid allowed -> denied -> allowed where the client skips the intermediate
      // "denied" frame and only observes server usageAccessRevocationGeneration advancing (1 -> 2):
      // first re-allow at gen=1 and settle with 800 tokens.
      currentStatus = makeStatus(800);
      const allowedGen1Observed = yield* AtomRegistry.toStream(registry, authKeyAtom).pipe(
        Stream.filter((key) => key !== deniedAuthKey),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* Queue.offer(configEvents, {
        version: 1,
        type: "settingsUpdated",
        payload: { settings: makeSettings("allowed"), usageAccessRevocationGeneration: 1 },
      });
      yield* Fiber.join(allowedGen1Observed);
      const allowedGen1Key = registry.get(authKeyAtom);
      const settledAllowedGen1 = yield* waitForTagged((value) => value.authKey === allowedGen1Key);
      expect(settledAllowedGen1.status.rolling5h.totalTokens).toBe(800);

      // Unmount, skip intermediate "denied" frame, receive "allowed" at gen=2, and pause new RPC.
      unmountRemount();
      currentStatus = makeStatus(0);
      const rpc2Release = yield* Deferred.make<void>();
      const rpc2Started = yield* Deferred.make<void>();
      holdNextRpc = rpc2Release;
      nextRpcStarted = rpc2Started;
      const allowedGen2Observed = yield* AtomRegistry.toStream(registry, authKeyAtom).pipe(
        Stream.filter((key) => key !== allowedGen1Key),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* Queue.offer(configEvents, {
        version: 1,
        type: "settingsUpdated",
        payload: { settings: makeSettings("allowed"), usageAccessRevocationGeneration: 2 },
      });
      yield* Fiber.join(allowedGen2Observed);
      const allowedGen2Key = registry.get(authKeyAtom);
      expect(allowedGen2Key).not.toBe(allowedGen1Key);

      // Remount while gen=2 RPC is waiting: cached gen=1 result (800 tokens) has authKey !== allowedGen2Key!
      const unmountRemount2 = registry.mount(statusAtom);
      const cachedGen1OnRemount = registry.get(statusAtom);
      expect(AsyncResult.isSuccess(cachedGen1OnRemount)).toBe(true);
      if (AsyncResult.isSuccess(cachedGen1OnRemount)) {
        expect(cachedGen1OnRemount.value.authKey).toBe(allowedGen1Key);
        expect(cachedGen1OnRemount.value.authKey).not.toBe(allowedGen2Key);
      }

      // Because antigravityUsageRefreshKey also includes usageAccessRevocationGeneration,
      // remount automatically triggers the gen=2 RPC even though settings stayed "allowed".
      yield* Deferred.await(rpc2Started);
      yield* Deferred.succeed(rpc2Release, undefined);
      const settledGen2 = yield* waitForTagged((value) => value.authKey === allowedGen2Key);
      expect(settledGen2.authKey).toBe(allowedGen2Key);
      expect(settledGen2.status.rolling5h.totalTokens).toBe(0);

      unmountRemount2();
      unmountAuthKey();
    }),
);

it.effect(
  "resets high-water revocation tracking on server restart (usageAccessRevocationBootId change) so post-restart gen 0 -> 1 never collides with pre-restart gen 5",
  () =>
    Effect.gen(function* () {
      const makeSettings = (usageAccess: "allowed" | "denied"): ServerSettings => ({
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [ProviderInstanceId.make("antigravity")]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            usageAccess,
            config: { authMethod: "oauth-personal" },
          },
        },
      });
      const makeStatus = (totalTokens: number): AntigravityUsageStatus => ({
        source: "local-estimate",
        computedAt: "2026-11-30T10:00:00.000Z",
        rolling5h: {
          windowHours: 5,
          since: "2026-11-30T05:00:00.000Z",
          until: "2026-11-30T10:00:00.000Z",
          totals: {
            uncachedInputTokens: totalTokens,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
          },
          totalTokens,
          calls: totalTokens > 0 ? 1 : 0,
          sessions: totalTokens > 0 ? 1 : 0,
          models: totalTokens > 0 ? [{ model: "gemini-4-neon", totalTokens, calls: 1 }] : [],
        },
        rolling7d: {
          windowHours: 168,
          since: "2026-11-23T10:00:00.000Z",
          until: "2026-11-30T10:00:00.000Z",
          totals: {
            uncachedInputTokens: totalTokens,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
          },
          totalTokens,
          calls: totalTokens > 0 ? 1 : 0,
          sessions: totalTokens > 0 ? 1 : 0,
          models: totalTokens > 0 ? [{ model: "gemini-4-neon", totalTokens, calls: 1 }] : [],
        },
        cooldown: null,
        lastManualQuota: null,
        manualCheck: {
          available: true,
          mode: "cli-print-usage",
          executablePath: "/opt/bin/agy",
          version: "1.5.14",
          interactiveCommand: 'agy -p "/usage"',
          reason: null,
        },
        thresholds: {},
      });

      const boot1Config: ServerConfig = {
        ...CONFIG,
        settings: makeSettings("allowed"),
        usageAccessRevocationBootId: "boot-1",
        usageAccessRevocationGeneration: 5,
      };
      const boot2Config: ServerConfig = {
        ...CONFIG,
        settings: makeSettings("allowed"),
        usageAccessRevocationBootId: "boot-2",
        usageAccessRevocationGeneration: 0,
      };
      const configEvents = yield* Queue.unbounded<ServerConfigStreamEvent>();
      let currentStatus = makeStatus(500);
      let rpcCalls = 0;
      let holdNextRpc: Deferred.Deferred<void> | null = null;
      let nextRpcStarted: Deferred.Deferred<void> | null = null;

      const client = {
        [WS_METHODS.subscribeServerConfig]: () =>
          Stream.concat(
            Stream.make({ version: 1 as const, type: "snapshot" as const, config: boot1Config }),
            Stream.fromQueue(configEvents),
          ),
        [WS_METHODS.serverGetAntigravityUsageStatus]: () =>
          Effect.gen(function* () {
            rpcCalls += 1;
            const gate = holdNextRpc;
            const started = nextRpcStarted;
            holdNextRpc = null;
            nextRpcStarted = null;
            if (started) yield* Deferred.succeed(started, undefined);
            if (gate) yield* Deferred.await(gate);
            return currentStatus;
          }),
      } as unknown as WsRpcProtocolClient;

      const session: RpcSession = {
        client,
        initialConfig: Effect.succeed(boot1Config),
        subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
        ready: Effect.void,
        probe: Effect.void,
        inboundFrames: Effect.succeed(0),
        closed: Effect.never,
      };
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected",
        }),
        session: yield* SubscriptionRef.make(Option.some(session)),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const environments = EnvironmentRegistry.EnvironmentRegistry.of({
        run: (_environmentId, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        followStream: (_environmentId, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeedNone,
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeedNone,
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const runtime = Atom.runtime(
        Layer.merge(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
          Layer.succeed(Persistence.EnvironmentCacheStore, cache),
        ),
      );

      const initialConfigValueAtom = Atom.make(boot1Config);
      const atoms = createServerEnvironmentAtoms(runtime, {
        initialConfigValueAtom: () => initialConfigValueAtom,
      });
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (reg) =>
        Effect.sync(() => reg.dispose()),
      );

      const authKeyAtom = atoms.antigravityUsageAuthKeyAtom({
        environmentId: TARGET.environmentId,
      });
      const statusAtom = atoms.antigravityUsageStatusWithAuthKey({
        environmentId: TARGET.environmentId,
        input: {},
      });
      const waitForTagged = (predicate: (value: AntigravityUsageStatusWithAuthKey) => boolean) =>
        AtomRegistry.toStream(registry, statusAtom).pipe(
          Stream.filterMap((result) =>
            AsyncResult.isSuccess(result) && !result.waiting && predicate(result.value)
              ? Result.succeed(result.value)
              : Result.failVoid,
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );

      const unmountAuthKey = registry.mount(authKeyAtom);
      const unmountFirst = registry.mount(statusAtom);
      const settledBoot1 = yield* waitForTagged(
        (value) => value.status.rolling5h.totalTokens === 500,
      );
      const boot1Gen5AuthKey = registry.get(authKeyAtom);
      expect(settledBoot1.authKey).toBe(boot1Gen5AuthKey);

      // 1. Server restarts: boot-2 / gen=0 (allowed).
      currentStatus = makeStatus(300);
      const boot2Gen0Observed = yield* AtomRegistry.toStream(registry, authKeyAtom).pipe(
        Stream.filter((key) => key !== boot1Gen5AuthKey),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* Queue.offer(configEvents, {
        version: 1,
        type: "snapshot",
        config: boot2Config,
      });
      yield* Fiber.join(boot2Gen0Observed);
      const boot2Gen0AuthKey = registry.get(authKeyAtom);
      expect(boot2Gen0AuthKey).not.toBe(boot1Gen5AuthKey);
      const settledBoot2Gen0 = yield* waitForTagged(
        (value) => value.authKey === boot2Gen0AuthKey && value.status.rolling5h.totalTokens === 300,
      );
      expect(settledBoot2Gen0.status.rolling5h.totalTokens).toBe(300);

      // 2. Unmount status view, revoke + rapid re-grant on boot-2 (gen=0 -> gen=1), pause next RPC.
      unmountFirst();
      currentStatus = makeStatus(0);
      const rpcRelease = yield* Deferred.make<void>();
      const rpcStarted = yield* Deferred.make<void>();
      holdNextRpc = rpcRelease;
      nextRpcStarted = rpcStarted;
      const boot2Gen1Observed = yield* AtomRegistry.toStream(registry, authKeyAtom).pipe(
        Stream.filter((key) => key !== boot2Gen0AuthKey),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* Queue.offer(configEvents, {
        version: 1,
        type: "settingsUpdated",
        payload: {
          settings: makeSettings("allowed"),
          usageAccessRevocationBootId: "boot-2",
          usageAccessRevocationGeneration: 1,
        },
      });
      yield* Fiber.join(boot2Gen1Observed);
      const boot2Gen1AuthKey = registry.get(authKeyAtom);

      // All three authKeys must be pairwise strictly distinct (boot-1/5 vs boot-2/0 vs boot-2/1),
      // and prior transitions already triggered distinct refresh keys (rpcCalls === 2).
      expect(new Set([boot1Gen5AuthKey, boot2Gen0AuthKey, boot2Gen1AuthKey]).size).toBe(3);
      expect(rpcCalls).toBe(2);

      // 3. Remount while boot-2/gen=1 RPC is waiting: cached boot-2/gen=0 (300 tokens) has authKey !== boot2Gen1AuthKey.
      const unmountRemount = registry.mount(statusAtom);
      const cachedOnRemount = registry.get(statusAtom);
      expect(AsyncResult.isSuccess(cachedOnRemount)).toBe(true);
      if (AsyncResult.isSuccess(cachedOnRemount)) {
        expect(cachedOnRemount.value.authKey).toBe(boot2Gen0AuthKey);
        expect(cachedOnRemount.value.authKey).not.toBe(boot2Gen1AuthKey);
      }

      // Auto-refresh triggers on remount (proving boot-2/gen=1 produced a third distinct refreshKey) and settles with 0 tokens.
      yield* Deferred.await(rpcStarted);
      expect(rpcCalls).toBe(3);
      yield* Deferred.succeed(rpcRelease, undefined);
      const settledBoot2Gen1 = yield* waitForTagged((value) => value.authKey === boot2Gen1AuthKey);
      expect(settledBoot2Gen1.authKey).toBe(boot2Gen1AuthKey);
      expect(settledBoot2Gen1.status.rolling5h.totalTokens).toBe(0);

      unmountRemount();
      unmountAuthKey();
    }),
);
