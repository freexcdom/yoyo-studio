import { describe, it, assert } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerSettingsError,
  type ServerProvider,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Cache from "effect/Cache";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderHost from "./ProviderHost.ts";
import { tagSnapshotUsageAccountKey } from "./driver.ts";
import { makeManagedServerProvider } from "./managedProvider.ts";

const emptyCapabilities = createModelCapabilities({ optionDescriptors: [] });
const fastModeCapabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: "fastMode",
      label: "Fast Mode",
      type: "boolean",
    },
  ],
});

interface TestSettings {
  readonly enabled: boolean;
}

const maintenanceCapabilities = {
  provider: ProviderDriverKind.make("codex"),
  packageName: "@openai/codex",
  update: {
    command: "npm install -g @openai/codex@latest",

    executable: "npm",

    args: ["install", "-g", "@openai/codex@latest"],

    lockKey: "npm-global",
  },
} as const;

const initialSnapshot: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "warning",
  auth: { status: "unknown" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  message: "Checking provider availability...",
  models: [],
  slashCommands: [],
  skills: [],
};

const refreshedSnapshot: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:01.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

const enrichedSnapshot: ServerProvider = {
  ...refreshedSnapshot,
  checkedAt: "2026-04-10T00:00:02.000Z",
  models: [
    {
      slug: "composer-2",
      name: "Composer 2",
      isCustom: false,
      capabilities: fastModeCapabilities,
    },
  ],
};

const refreshedSnapshotSecond: ServerProvider = {
  ...refreshedSnapshot,
  checkedAt: "2026-04-10T00:00:03.000Z",
  message: "Refreshed provider availability again.",
};

function layerProviderHost(input: {
  readonly runBackgroundWork: boolean;
  readonly settings?: Pick<ProviderHost.ProviderHost["Service"], "settings">["settings"];
  readonly awaitServerReady?: Effect.Effect<void>;
  readonly startupProbeSlots?: Semaphore.Semaphore;
}) {
  return Layer.succeed(
    ProviderHost.ProviderHost,
    ProviderHost.ProviderHost.of({
      compatibility: () => Effect.undefined,
      paths: {
        cwd: process.cwd(),
        baseDir: "/t3",
        stateDir: "/t3/userdata",
        providerStatusCacheDir: "/t3/caches",
        attachmentsDir: "/t3/userdata/attachments",
      },
      settings: input.settings ?? {
        get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
        changes: Stream.empty,
        subscribe: Effect.succeed(Stream.empty),
      },
      shouldRunBackgroundWork: () => Effect.succeed(input.runBackgroundWork),
      ...(input.awaitServerReady ? { awaitServerReady: input.awaitServerReady } : {}),
      ...(input.startupProbeSlots ? { startupProbeSlots: input.startupProbeSlots } : {}),
      resolveAttachmentPath: () => null,
      credentials: () => Effect.die("unused"),
    }),
  );
}

const layerAlwaysRunTest = layerProviderHost({ runBackgroundWork: true });

const enrichedSnapshotSecond: ServerProvider = {
  ...refreshedSnapshotSecond,
  checkedAt: "2026-04-10T00:00:04.000Z",
  models: [
    {
      slug: "gpt-5.4",
      name: "GPT-5.4",
      isCustom: false,
      capabilities: emptyCapabilities,
    },
  ],
};

describe("makeManagedServerProvider", () => {
  it.effect("invalidates cached usage and queues one refresh behind an in-flight refresh", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const calls = yield* Ref.make(0);
        const probeStarted = yield* Deferred.make<void>();
        const releaseProbe = yield* Deferred.make<void>();
        const cache = yield* Cache.makeWith(
          () =>
            Effect.gen(function* () {
              const count = yield* Ref.updateAndGet(calls, (count) => count + 1);
              if (count === 2) {
                yield* Deferred.succeed(probeStarted, undefined);
                yield* Deferred.await(releaseProbe);
              }
              return {
                ...refreshedSnapshot,
                usageLimits: {
                  checkedAt: refreshedSnapshot.checkedAt,
                  windows: [
                    {
                      id: "five_hour",
                      kind: "session",
                      label: "Session",
                      usedPercent: count === 1 ? 20 : 100,
                    },
                  ],
                },
              } satisfies ServerProvider;
            }),
          { capacity: 1, timeToLive: () => "5 minutes" },
        );
        const warmed = yield* Cache.get(cache, "claude");
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.die("usage refresh must not resolve maintenance"),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: () => false,
          initialSnapshot: () => Effect.succeed(warmed),
          checkProvider: Cache.get(cache, "claude"),
          invalidateUsageCache: Cache.invalidateAll(cache),
          refreshOnInterval: false,
        });
        yield* provider.streamChanges.pipe(Stream.take(1), Stream.runDrain);
        assert.strictEqual(yield* Ref.get(calls), 1);
        const refresh = yield* provider.refreshUsage!().pipe(Effect.forkChild);
        yield* Deferred.await(probeStarted);
        const queued = yield* provider.refreshUsage!().pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* provider.refreshUsage!();
        assert.strictEqual(yield* Ref.get(calls), 2);
        assert.strictEqual((yield* provider.getSnapshot).usageLimits?.windows[0]?.usedPercent, 20);
        yield* Deferred.succeed(releaseProbe, undefined);
        yield* Fiber.join(refresh);
        yield* Fiber.join(queued);
        assert.strictEqual(yield* Ref.get(calls), 3);
        assert.strictEqual((yield* provider.getSnapshot).usageLimits?.windows[0]?.usedPercent, 100);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );
  it.effect("keeps the waiting usage refresh's claim when the running one is interrupted", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const calls = yield* Ref.make(0);
        const usageProbeStarted = yield* Deferred.make<void>();
        const statusProbeStarted = yield* Deferred.make<void>();
        const releaseStatusProbe = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: () => false,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Effect.gen(function* () {
            const count = yield* Ref.updateAndGet(calls, (count) => count + 1);
            if (count === 2) {
              yield* Deferred.succeed(usageProbeStarted, undefined);
              return yield* Effect.never;
            }
            if (count === 3) {
              yield* Deferred.succeed(statusProbeStarted, undefined);
              yield* Deferred.await(releaseStatusProbe);
            }
            return {
              ...refreshedSnapshot,
              usageLimits: { checkedAt: refreshedSnapshot.checkedAt, windows: [] },
            } satisfies ServerProvider;
          }),
          refreshOnInterval: false,
        });
        yield* provider.streamChanges.pipe(Stream.take(1), Stream.runDrain);
        const running = yield* provider.refreshUsage!().pipe(Effect.forkChild);
        yield* Deferred.await(usageProbeStarted);
        const status = yield* provider.refresh.pipe(Effect.forkChild({ startImmediately: true }));
        const waiting = yield* provider.refreshUsage!().pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Fiber.interrupt(running);
        yield* Deferred.await(statusProbeStarted);
        const extra = yield* provider.refreshUsage!().pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.succeed(releaseStatusProbe, undefined);
        yield* Fiber.join(status);
        yield* Fiber.join(waiting);
        yield* Fiber.join(extra);
        assert.strictEqual(yield* Ref.get(calls), 4);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );
  it.effect(
    "runs the initial provider check in the background and streams the refreshed snapshot",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const checkCalls = yield* Ref.make(0);
          const releaseCheck = yield* Deferred.make<void>();
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Ref.update(checkCalls, (count) => count + 1).pipe(
              Effect.flatMap(() => Deferred.await(releaseCheck)),
              Effect.as(refreshedSnapshot),
            ),
            refreshInterval: "1 hour",
          });

          const initial = yield* provider.getSnapshot;
          assert.deepStrictEqual(initial, initialSnapshot);
          assert.strictEqual(yield* provider.isAwaitingFirstCheck!, true);

          const updatesFiber = yield* Stream.take(provider.streamChanges, 1).pipe(
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Ref.get(checkCalls), 1);

          yield* Deferred.succeed(releaseCheck, undefined);

          const updates = Array.from(yield* Fiber.join(updatesFiber));
          const latest = yield* provider.getSnapshot;

          assert.deepStrictEqual(updates, [refreshedSnapshot]);
          assert.deepStrictEqual(latest, refreshedSnapshot);
          assert.strictEqual(yield* provider.isAwaitingFirstCheck!, false);
          assert.strictEqual(yield* Ref.get(checkCalls), 1);
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("holds the first provider check until server startup finishes", () =>
    Effect.gen(function* () {
      const serverReady = yield* Deferred.make<void>();
      const checkStarted = yield* Deferred.make<void>();
      const checkCalls = yield* Ref.make(0);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Ref.update(checkCalls, (count) => count + 1).pipe(
              Effect.andThen(Deferred.succeed(checkStarted, undefined)),
              Effect.as(refreshedSnapshot),
            ),
            refreshInterval: "1 hour",
          });

          yield* TestClock.adjust("10 seconds");
          assert.strictEqual(yield* Ref.get(checkCalls), 0);
          assert.deepStrictEqual(yield* provider.getSnapshot, initialSnapshot);
          assert.isTrue(yield* provider.isAwaitingFirstCheck!);

          yield* Deferred.succeed(serverReady, undefined);
          yield* Deferred.await(checkStarted);
          assert.strictEqual(yield* Ref.get(checkCalls), 1);
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerProviderHost({
              runBackgroundWork: false,
              awaitServerReady: Deferred.await(serverReady),
            }),
            TestClock.layer(),
          ),
        ),
      );
    }),
  );

  it.effect("prioritizes the default provider and limits concurrent startup probes", () =>
    Effect.gen(function* () {
      const serverReady = yield* Deferred.make<void>();
      const releaseProbes = yield* Deferred.make<void>();
      const startupProbeSlots = yield* Semaphore.make(2);
      const started = yield* Ref.make<readonly string[]>([]);
      const defaultId = ProviderInstanceId.make("default-provider");
      const settings = {
        ...DEFAULT_SERVER_SETTINGS,
        defaultModelSelection: { instanceId: defaultId, model: "preferred" },
      };
      yield* Effect.gen(function* () {
        for (const [id, driver] of [
          ["other-first", "other"],
          ["other-second", "other"],
          ["codex", "codex"],
          [defaultId, "other"],
        ] as const) {
          const snapshot = {
            ...initialSnapshot,
            instanceId: ProviderInstanceId.make(id),
            driver: ProviderDriverKind.make(driver),
          };
          yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(snapshot),
            checkProvider: Ref.update(started, (ids) => [...ids, id]).pipe(
              Effect.andThen(Deferred.await(releaseProbes)),
              Effect.as(snapshot),
            ),
            refreshInterval: "1 hour",
          });
        }
        yield* TestClock.adjust("2 seconds");
        assert.deepStrictEqual(yield* Ref.get(started), []);
        yield* Deferred.succeed(serverReady, undefined);
        yield* TestClock.adjust("349 millis");
        assert.deepStrictEqual(yield* Ref.get(started), [defaultId]);
        yield* TestClock.adjust("1 millis");
        assert.deepStrictEqual(yield* Ref.get(started), [defaultId, "codex"]);
        yield* TestClock.adjust("2 seconds");
        assert.deepStrictEqual(yield* Ref.get(started), [defaultId, "codex"]);
        yield* Deferred.succeed(releaseProbes, undefined);
        yield* TestClock.adjust("1 millis");
        assert.sameMembers(Array.from(yield* Ref.get(started)), [
          defaultId,
          "codex",
          "other-first",
          "other-second",
        ]);
      }).pipe(
        Effect.provide(
          layerProviderHost({
            runBackgroundWork: false,
            awaitServerReady: Deferred.await(serverReady),
            startupProbeSlots,
            settings: {
              get: Effect.succeed(settings),
              withSnapshot: (use) => use(settings),
              changes: Stream.empty,
              subscribe: Effect.succeed(Stream.empty),
            },
          }),
        ),
      );
    }),
  );

  it.effect("skips periodic provider refreshes without foreground provider-status demand", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const checkCalls = yield* Ref.make(0);
        const initialCheckDone = yield* Deferred.make<void>();
        yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          refreshOnInterval: () => true,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 1
                ? Deferred.succeed(initialCheckDone, undefined).pipe(Effect.ignore)
                : Effect.void,
            ),
            Effect.as(refreshedSnapshot),
          ),
          refreshInterval: "1 second",
        });

        yield* Deferred.await(initialCheckDone);
        yield* TestClock.adjust("1 second");
        yield* Effect.yieldNow;

        assert.strictEqual(yield* Ref.get(checkCalls), 1);
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(layerProviderHost({ runBackgroundWork: false }), TestClock.layer()),
      ),
    ),
  );

  it.effect("stops periodic recovery checks once the snapshot is ready", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const checkCalls = yield* Ref.make(0);
        const releaseInitialCheck = yield* Deferred.make<void>();
        const failedSnapshot = { ...refreshedSnapshot, status: "error" as const };
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          refreshOnInterval: (snapshot) => snapshot.status === "error",
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Deferred.await(releaseInitialCheck).pipe(
            Effect.andThen(Ref.updateAndGet(checkCalls, (count) => count + 1)),
            Effect.map((count) => (count === 1 ? failedSnapshot : refreshedSnapshot)),
          ),
          refreshInterval: "1 second",
        });
        const updates = yield* provider.streamChanges.pipe(
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseInitialCheck, undefined);
        yield* TestClock.adjust("1 second");

        assert.deepStrictEqual(Array.from(yield* Fiber.join(updates)), [
          failedSnapshot,
          refreshedSnapshot,
        ]);
        yield* TestClock.adjust("3 seconds");
        assert.strictEqual(yield* Ref.get(checkCalls), 2);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerAlwaysRunTest, TestClock.layer()))),
  );

  it.effect("rechecks a ready provider after one failed periodic check before publishing it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const checkCalls = yield* Ref.make(0);
        const initialCheckDone = yield* Deferred.make<void>();
        const failedSnapshot: ServerProvider = {
          ...refreshedSnapshot,
          status: "error",
          auth: { status: "unknown" },
          message: "Codex app-server provider probe failed: workspace routing discovery timed out.",
        };
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 1
                ? Deferred.succeed(initialCheckDone, undefined).pipe(Effect.ignore)
                : Effect.void,
            ),
            Effect.map((count) => (count === 2 ? failedSnapshot : refreshedSnapshot)),
          ),
          refreshInterval: "5 minutes",
        });
        yield* Deferred.await(initialCheckDone);
        const published = yield* Ref.make<ReadonlyArray<ServerProvider>>([]);
        yield* provider.streamChanges.pipe(
          Stream.runForEach((snapshot) => Ref.update(published, (all) => [...all, snapshot])),
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* TestClock.adjust("5 minutes");
        yield* TestClock.adjust("1 minute");

        assert.strictEqual((yield* provider.getSnapshot).status, "ready");
        assert.deepStrictEqual(
          (yield* Ref.get(published)).filter((snapshot) => snapshot.status === "error"),
          [],
        );
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerAlwaysRunTest, TestClock.layer()))),
  );

  it.effect("reruns the provider check when streamed settings change", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const settingsRef = yield* Ref.make<TestSettings>({ enabled: true });
        const settingsChanges = yield* PubSub.unbounded<TestSettings>();
        const checkCalls = yield* Ref.make(0);
        const releaseInitialCheck = yield* Deferred.make<void>();
        const releaseSettingsCheck = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Ref.get(settingsRef),
          streamSettings: Stream.fromPubSub(settingsChanges),
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Deferred.await(releaseInitialCheck).pipe(Effect.as(refreshedSnapshot))
                : Deferred.await(releaseSettingsCheck).pipe(Effect.as(refreshedSnapshotSecond)),
            ),
          ),
          refreshInterval: "1 hour",
        });

        const updatesFiber = yield* Stream.take(provider.streamChanges, 2).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* Deferred.succeed(releaseInitialCheck, undefined);
        yield* Ref.set(settingsRef, { enabled: false });
        yield* PubSub.publish(settingsChanges, { enabled: false });
        yield* Deferred.succeed(releaseSettingsCheck, undefined);

        const updates = Array.from(yield* Fiber.join(updatesFiber));
        const latest = yield* provider.getSnapshot;

        assert.deepStrictEqual(updates, [refreshedSnapshot, refreshedSnapshotSecond]);
        assert.deepStrictEqual(latest, refreshedSnapshotSecond);
        assert.strictEqual(yield* Ref.get(checkCalls), 2);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("keeps consuming settings changes after a provider check fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const settingsChanges = yield* PubSub.unbounded<TestSettings>();
        const checkCalls = yield* Ref.make(0);
        const releaseInitialCheck = yield* Deferred.make<void>();
        const thirdCheckStarted = yield* Deferred.make<void>();
        const releaseRecoveredCheck = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.fromPubSub(settingsChanges),
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Deferred.await(releaseInitialCheck).pipe(Effect.as(refreshedSnapshot))
                : count === 2
                  ? Effect.fail(
                      new ServerSettingsError({
                        settingsPath: "/t3/userdata/settings.json",
                        operation: "read-file",
                      }),
                    )
                  : Deferred.succeed(thirdCheckStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseRecoveredCheck)),
                      Effect.as(refreshedSnapshotSecond),
                    ),
            ),
          ),
          refreshInterval: "1 hour",
        });

        const updatesFiber = yield* Stream.take(provider.streamChanges, 2).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseInitialCheck, undefined);

        // The first change fails its provider check; the failed application never
        // advances the stored settings, so the same change still differs next time.
        yield* PubSub.publish(settingsChanges, { enabled: false });
        yield* Effect.yieldNow;
        assert.strictEqual(yield* Ref.get(checkCalls), 2);

        // The subscription must survive that failure and retry on the next change;
        // on main the dead consumer never starts the third check and this times out.
        yield* PubSub.publish(settingsChanges, { enabled: false });
        yield* Deferred.await(thirdCheckStarted);
        assert.strictEqual(yield* Ref.get(checkCalls), 3);
        yield* Deferred.succeed(releaseRecoveredCheck, undefined);

        const updates = Array.from(yield* Fiber.join(updatesFiber));
        assert.deepStrictEqual(updates, [refreshedSnapshot, refreshedSnapshotSecond]);
        assert.deepStrictEqual(yield* provider.getSnapshot, refreshedSnapshotSecond);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect(
    "rechecks an auth failure when settings are applied, even if this provider's did not change",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const settingsChanges = yield* PubSub.unbounded<
            TestSettings & { readonly revision: number }
          >();
          const checkCalls = yield* Ref.make(0);
          const seenRevisions: Array<number> = [];
          const releaseInitialCheck = yield* Deferred.make<void>();
          const markerApplied = yield* Deferred.make<void>();
          const unauthenticatedSnapshot: ServerProvider = {
            ...refreshedSnapshot,
            status: "error",
            auth: { status: "unauthenticated" },
            message: "Codex CLI is not authenticated. Run `codex login` and try again.",
          };
          const provider = yield* makeManagedServerProvider<
            TestSettings & { readonly revision: number }
          >({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true, revision: 0 }),
            streamSettings: Stream.fromPubSub(settingsChanges),
            haveSettingsChanged: (previous, next) => {
              seenRevisions.push(next.revision);
              if (next.revision === 2) Deferred.doneUnsafe(markerApplied, Effect.void);
              return previous.enabled !== next.enabled;
            },
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            // The credential is fixed (e.g. `codex login`) after the first, failed probe.
            checkProvider: Deferred.await(releaseInitialCheck).pipe(
              Effect.andThen(Ref.updateAndGet(checkCalls, (count) => count + 1)),
              Effect.map((count) => (count === 1 ? unauthenticatedSnapshot : refreshedSnapshot)),
            ),
            refreshInterval: "1 hour",
          });
          const initialProbe = yield* provider.streamChanges.pipe(
            Stream.take(1),
            Stream.runDrain,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          yield* Deferred.succeed(releaseInitialCheck, undefined);
          yield* Fiber.join(initialProbe);
          assert.deepStrictEqual(yield* provider.getSnapshot, unauthenticatedSnapshot);

          // A settings apply that does not touch this provider's settings, then a marker:
          // the consumer is sequential, so the first apply has finished once the marker is seen.
          yield* PubSub.publish(settingsChanges, { enabled: true, revision: 1 });
          yield* PubSub.publish(settingsChanges, { enabled: true, revision: 2 });
          yield* Deferred.await(markerApplied);

          assert.deepStrictEqual(seenRevisions, [1, 2]);
          assert.isAtLeast(yield* Ref.get(checkCalls), 2);
          assert.deepStrictEqual((yield* provider.getSnapshot).auth, refreshedSnapshot.auth);
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("streams supplemental snapshot updates after the base provider check completes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const releaseEnrichment = yield* Deferred.make<void>();
        const releaseCheck = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Deferred.await(releaseCheck).pipe(Effect.as(refreshedSnapshot)),
          enrichSnapshot: ({ publishSnapshot }) =>
            Deferred.await(releaseEnrichment).pipe(
              Effect.flatMap(() => publishSnapshot(enrichedSnapshot)),
            ),
          refreshInterval: "1 hour",
        });

        const updatesFiber = yield* Stream.take(provider.streamChanges, 2).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* Deferred.succeed(releaseCheck, undefined);

        yield* Deferred.succeed(releaseEnrichment, undefined);

        const updates = Array.from(yield* Fiber.join(updatesFiber));
        const latest = yield* provider.getSnapshot;

        assert.deepStrictEqual(updates, [refreshedSnapshot, enrichedSnapshot]);
        assert.deepStrictEqual(latest, enrichedSnapshot);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("ignores stale enrichment callbacks after a newer refresh advances generation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const publishCallbacks: Array<(snapshot: ServerProvider) => Effect.Effect<void>> = [];
        const refreshCount = yield* Ref.make(0);
        const firstCallbackReady = yield* Deferred.make<void>();
        const secondCallbackReady = yield* Deferred.make<void>();
        const allowFirstRefresh = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(refreshCount, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Deferred.await(allowFirstRefresh).pipe(Effect.as(refreshedSnapshot))
                : Effect.succeed(refreshedSnapshotSecond),
            ),
          ),
          enrichSnapshot: ({ publishSnapshot }) =>
            Effect.gen(function* () {
              publishCallbacks.push(publishSnapshot);
              if (publishCallbacks.length === 1) {
                yield* Deferred.succeed(firstCallbackReady, undefined).pipe(Effect.ignore);
              } else if (publishCallbacks.length === 2) {
                yield* Deferred.succeed(secondCallbackReady, undefined).pipe(Effect.ignore);
              }
            }),
          refreshInterval: "1 hour",
        });

        const updatesFiber = yield* Stream.take(provider.streamChanges, 3).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* Deferred.succeed(allowFirstRefresh, undefined);
        yield* Deferred.await(firstCallbackReady);

        yield* provider.refresh;
        yield* Deferred.await(secondCallbackReady);

        yield* publishCallbacks[0]!(enrichedSnapshot);
        yield* publishCallbacks[1]!(enrichedSnapshotSecond);

        const updates = Array.from(yield* Fiber.join(updatesFiber));
        const latest = yield* provider.getSnapshot;

        assert.deepStrictEqual(updates, [
          refreshedSnapshot,
          refreshedSnapshotSecond,
          enrichedSnapshotSecond,
        ]);
        assert.deepStrictEqual(latest, enrichedSnapshotSecond);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("applies runtime usage updates onto the published snapshot", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Effect.succeed({
            ...refreshedSnapshot,
            usageLimits: {
              checkedAt: "2026-04-10T00:00:01.000Z",
              windows: [
                { id: "five_hour", kind: "session", label: "Session", usedPercent: 10 },
                {
                  id: "seven_day",
                  kind: "weekly",
                  label: "Weekly",
                  usedPercent: 20,
                  resetsAt: "2026-04-17T00:00:00.000Z",
                },
              ],
            },
          } satisfies ServerProvider),
          refreshInterval: "1 hour",
        });
        yield* Stream.take(provider.streamChanges, 1).pipe(Stream.runDrain);

        const updatesFiber = yield* Stream.take(provider.streamChanges, 1).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* provider.applyUsageLimits({
          checkedAt: "2026-04-10T00:05:00.000Z",
          windows: [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 25 }],
          authLabel: "tier-1",
        });
        yield* provider.applyUsageLimits({
          checkedAt: "2026-04-10T00:06:00.000Z",
          windows: [],
          authLabel: "tier-2",
        });

        const [update] = Array.from(yield* Fiber.join(updatesFiber));
        assert.strictEqual(update?.auth.label, "tier-1");
        assert.deepStrictEqual(update?.usageLimits, {
          checkedAt: "2026-04-10T00:05:00.000Z",
          windows: [
            { id: "five_hour", kind: "session", label: "Session", usedPercent: 10 },
            {
              id: "seven_day",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 25,
              resetsAt: "2026-04-17T00:00:00.000Z",
            },
          ],
        });
        assert.deepStrictEqual(yield* provider.getSnapshot, update);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect.each([
    { name: "a live plan", clearPlan: false },
    { name: "a cleared plan", clearPlan: true },
  ])("keeps $name and usage across a failed probe and stale enrichment", ({ clearPlan }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const releaseEnrichment = yield* Deferred.make<void>();
        const refreshCount = yield* Ref.make(0);
        const probedLimits = {
          checkedAt: "2026-04-10T00:00:01.000Z",
          windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 10 }],
        } as const;
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(refreshCount, (count) => count + 1).pipe(
            Effect.map((count) =>
              count === 1
                ? {
                    ...refreshedSnapshot,
                    auth: { ...refreshedSnapshot.auth, workspaceId: "ws-a", label: "tier-1" },
                    usageLimits: probedLimits,
                  }
                : {
                    ...refreshedSnapshotSecond,
                    ...(count === 3
                      ? { auth: { ...refreshedSnapshotSecond.auth, workspaceId: "ws-b" } }
                      : {}),
                    usageLimits: {
                      checkedAt: "2026-04-10T00:00:03.000Z",
                      windows: [],
                      unavailable: { reason: "probeFailed" },
                    },
                  },
            ),
          ),
          enrichSnapshot: ({ snapshot, publishSnapshot }) =>
            Deferred.await(releaseEnrichment).pipe(
              Effect.flatMap(() =>
                publishSnapshot({
                  ...enrichedSnapshot,
                  ...snapshot,
                  models: enrichedSnapshot.models,
                }),
              ),
            ),
          refreshInterval: "1 hour",
        });
        yield* Stream.take(provider.streamChanges, 1).pipe(Stream.runDrain);

        const liveWindow = {
          id: "primary",
          kind: "session",
          label: "Session",
          usedPercent: 60,
        } as const;
        yield* provider.applyUsageLimits({
          checkedAt: "2026-04-10T00:00:02.000Z",
          authLabel: "tier-2",
          windows: [liveWindow],
        });

        if (clearPlan) {
          yield* provider.applyUsageLimits({
            checkedAt: "2026-04-10T00:00:02.000Z",
            complete: true,
            windows: [liveWindow],
          });
        }

        yield* Deferred.succeed(releaseEnrichment, undefined);
        const enriched = yield* Stream.take(provider.streamChanges, 1).pipe(
          Stream.runCollect,
          Effect.map((chunk) => Array.from(chunk)[0]!),
        );
        assert.deepStrictEqual(enriched.models, enrichedSnapshot.models);
        assert.deepStrictEqual(enriched.usageLimits?.windows, [liveWindow]);
        assert.strictEqual(enriched.auth.label, clearPlan ? undefined : "tier-2");

        const refreshed = yield* provider.refresh;
        assert.strictEqual(refreshed.message, refreshedSnapshotSecond.message);
        assert.deepStrictEqual(refreshed.usageLimits?.windows, [liveWindow]);
        assert.strictEqual(refreshed.auth.workspaceId, "ws-a");
        assert.strictEqual(refreshed.auth.label, clearPlan ? undefined : "tier-2");

        const switched = yield* provider.refresh;
        assert.strictEqual(switched.auth.workspaceId, "ws-b");
        assert.strictEqual(switched.usageLimits?.unavailable?.reason, "probeFailed");
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect.each([
    { name: "an empty reading", hasUsage: true, clearPlan: false },
    { name: "no reading", hasUsage: false, clearPlan: false },
    { name: "an empty reading after clearing the plan", hasUsage: true, clearPlan: true },
    { name: "no reading after clearing the plan", hasUsage: false, clearPlan: true },
  ])("keeps the live plan and limits after $name", ({ hasUsage, clearPlan }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const count = yield* Ref.make(0);
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Effect.gen(function* () {
            if ((yield* Ref.updateAndGet(count, (n) => n + 1)) > 1) {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
            }
            return {
              ...refreshedSnapshot,
              auth: { status: "authenticated", label: "tier-1" },
              ...(hasUsage
                ? { usageLimits: { checkedAt: refreshedSnapshot.checkedAt, windows: [] } }
                : {}),
            } satisfies ServerProvider;
          }),
        });
        yield* Stream.take(provider.streamChanges, 1).pipe(Stream.runDrain);
        const refresh = yield* provider.refresh.pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* provider.applyUsageLimits({
          checkedAt: "2026-04-10T00:00:04.000Z",
          authLabel: "tier-2",
          complete: true,
          windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 70 }],
        });
        if (clearPlan) {
          yield* provider.applyUsageLimits({
            checkedAt: "2026-04-10T00:00:04.000Z",
            complete: true,
            windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 70 }],
          });
        }
        yield* Deferred.succeed(release, undefined);
        const refreshed = yield* Fiber.join(refresh);
        assert.strictEqual(refreshed.auth.label, clearPlan ? undefined : "tier-2");
        assert.strictEqual(refreshed.usageLimits?.windows[0]?.usedPercent, 70);
        assert.strictEqual(refreshed.usageLimits?.unavailable, undefined);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("drops an earlier plan override after a complete reading without a label", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const usageLimits = {
          checkedAt: "2026-04-10T00:00:04.000Z",
          windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 70 }],
        } as const;
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Effect.succeed({ ...refreshedSnapshot, usageLimits }),
          refreshOnInterval: false,
        });
        yield* Stream.take(provider.streamChanges, 1).pipe(Stream.runDrain);
        yield* provider.applyUsageLimits({ ...usageLimits, complete: true, authLabel: "tier-2" });
        assert.strictEqual((yield* provider.refresh).auth.label, "tier-2");

        yield* provider.applyUsageLimits({ ...usageLimits, complete: true });
        assert.strictEqual((yield* provider.getSnapshot).auth.label, undefined);
        const refreshed = yield* provider.refresh;
        assert.strictEqual(refreshed.auth.label, undefined);
        assert.deepStrictEqual(refreshed.usageLimits, usageLimits);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("keeps sparse usage unavailable after probe failure until a full probe recovers", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const failedLimits = {
          checkedAt: "2026-04-10T00:00:01.000Z",
          windows: [],
          unavailable: { reason: "probeFailed", message: "Usage probe timed out." },
        } as const;
        const probeSnapshot = yield* Ref.make<ServerProvider>({
          ...refreshedSnapshot,
          usageLimits: failedLimits,
        });
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.get(probeSnapshot),
          refreshOnInterval: false,
        });
        yield* Stream.take(provider.streamChanges, 1).pipe(Stream.runDrain);

        const weekly = {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 20,
        } as const;
        yield* provider.applyUsageLimits({
          checkedAt: "2026-04-10T00:00:02.000Z",
          windows: [weekly],
        });
        const partial = yield* provider.getSnapshot;
        assert.deepStrictEqual(partial.usageLimits, {
          checkedAt: "2026-04-10T00:00:02.000Z",
          windows: [weekly],
          unavailable: failedLimits.unavailable,
        });
        yield* provider.applyUsageLimits({
          checkedAt: "2026-04-10T00:00:03.000Z",
          windows: [{ ...weekly }],
        });
        assert.strictEqual(yield* provider.getSnapshot, partial);
        assert.deepStrictEqual((yield* provider.refresh).usageLimits, failedLimits);

        const completeLimits = {
          checkedAt: "2026-04-10T00:00:04.000Z",
          windows: [
            { id: "five_hour", kind: "session", label: "Session", usedPercent: 10 },
            { ...weekly, usedPercent: 25 },
          ],
        } as const;
        yield* Ref.set(probeSnapshot, { ...refreshedSnapshot, usageLimits: completeLimits });
        assert.deepStrictEqual((yield* provider.refresh).usageLimits, completeLimits);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect(
    "publishes authoritative probed limits across unsupported, missing, failed, and valid states",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const unsupported = {
            checkedAt: "2026-04-10T00:00:01.000Z",
            windows: [],
            unavailable: { reason: "unsupported" as const, message: "Sign in to view limits." },
          };
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: () => false,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Effect.succeed({ ...refreshedSnapshot, usageLimits: unsupported }),
            refreshOnInterval: false,
          });
          yield* Stream.take(provider.streamChanges, 1).pipe(Stream.runDrain);
          assert.deepStrictEqual((yield* provider.getSnapshot).usageLimits, unsupported);

          // Driver-ordered windows (e.g. Antigravity family grouping) are preserved verbatim.
          const orderedLimits = {
            checkedAt: "2026-04-10T00:00:02.000Z",
            windows: [
              {
                id: "gemini-5h",
                kind: "session" as const,
                label: "Gemini Models · 5-hour",
                usedPercent: 40,
              },
              {
                id: "gemini-weekly",
                kind: "weekly" as const,
                label: "Gemini Models · Weekly",
                usedPercent: 25,
              },
              {
                id: "3p-5h",
                kind: "session" as const,
                label: "Claude and GPT models · 5-hour",
                usedPercent: 10,
              },
            ],
          };
          yield* provider.applyUsageLimits({
            checkedAt: orderedLimits.checkedAt,
            windows: orderedLimits.windows,
            probed: orderedLimits,
          });
          const afterValid = yield* provider.getSnapshot;
          assert.deepStrictEqual(afterValid.usageLimits, orderedLimits);

          // A probeFailed reading preserves the windows and records credit invalidation separately.
          const probeFailed = {
            checkedAt: "2026-04-10T00:00:03.000Z",
            windows: [],
            unavailable: { reason: "probeFailed" as const },
          };
          yield* provider.applyUsageLimits({
            checkedAt: probeFailed.checkedAt,
            windows: probeFailed.windows,
            probed: probeFailed,
          });
          assert.deepStrictEqual((yield* provider.getSnapshot).usageLimits, {
            ...orderedLimits,
            creditsUnavailableAt: probeFailed.checkedAt,
          });

          // An explicit unsupported reading replaces valid limits.
          const revoked = {
            checkedAt: "2026-04-10T00:00:04.000Z",
            windows: [],
            unavailable: { reason: "unsupported" as const },
          };
          yield* provider.applyUsageLimits({
            checkedAt: revoked.checkedAt,
            windows: revoked.windows,
            probed: revoked,
          });
          assert.deepStrictEqual((yield* provider.getSnapshot).usageLimits, revoked);

          // Revoking usage access clears limits and deduplicates repeated needsUsageAccess reports.
          yield* provider.applyUsageLimits({
            checkedAt: orderedLimits.checkedAt,
            windows: orderedLimits.windows,
            probed: orderedLimits,
          });
          yield* provider.applyUsageLimits({
            checkedAt: "2026-04-10T00:00:05.000Z",
            windows: [],
            needsUsageAccess: true,
          });
          const afterDenied = yield* provider.getSnapshot;
          assert.deepStrictEqual(afterDenied.usageLimits, {
            checkedAt: "2026-04-10T00:00:05.000Z",
            windows: [],
            needsUsageAccess: true,
          });
          yield* provider.applyUsageLimits({
            checkedAt: "2026-04-10T00:00:06.000Z",
            windows: [],
            needsUsageAccess: true,
          });
          assert.strictEqual(yield* provider.getSnapshot, afterDenied);
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect(
    "acknowledges account-scoped credits only when the verified snapshot accepts them",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const checkedAt = refreshedSnapshot.checkedAt;
          const usageLimits = {
            checkedAt,
            windows: [],
            credits: { hasCredits: true, unlimited: false, balance: "75" },
          };
          const next = yield* Ref.make(
            tagSnapshotUsageAccountKey({ ...refreshedSnapshot, usageLimits }, "workspace-a"),
          );
          const provider = yield* makeManagedServerProvider({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: () => false,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Ref.get(next),
            refreshOnInterval: false,
          });
          const report = provider.usageLimitsReporterForAccount("workspace-b");
          const credits = {
            checkedAt: refreshedSnapshotSecond.checkedAt,
            windows: [],
            credits: { hasCredits: true, unlimited: false, balance: "74" },
          };
          assert.isFalse(yield* report(credits));
          yield* provider.refresh;
          assert.isFalse(yield* report(credits));
          assert.strictEqual((yield* provider.getSnapshot).usageLimits?.credits?.balance, "75");

          yield* Ref.set(next, { ...refreshedSnapshot, usageLimits });
          yield* provider.refresh;
          assert.isFalse(yield* report(credits));

          yield* Ref.set(
            next,
            tagSnapshotUsageAccountKey({ ...refreshedSnapshot, usageLimits }, "workspace-b"),
          );
          yield* provider.refresh;
          assert.isTrue(yield* report(credits));
          assert.strictEqual((yield* provider.getSnapshot).usageLimits?.credits?.balance, "74");
          assert.isFalse(yield* report({ ...credits, checkedAt }));
        }),
      ).pipe(Effect.provide(layerProviderHost({ runBackgroundWork: false }))),
  );

  it.effect(
    "clears usage immediately on revocation and drops stale in-flight probes across revoke and re-grant",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let allowed = true;
          let generation = 0;
          const probe0Release = yield* Deferred.make<void>();
          const probe1Started = yield* Deferred.make<void>();
          const probe1Release = yield* Deferred.make<void>();
          const probe2Started = yield* Deferred.make<void>();
          const probe2Release = yield* Deferred.make<void>();
          let probeCalls = 0;

          const makeLimitsSnapshot = (checkedAt: string, usedPercent: number): ServerProvider => ({
            ...refreshedSnapshot,
            checkedAt,
            usageLimits: {
              checkedAt,
              windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent }],
            },
          });

          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            usageAccess: Effect.sync(() => allowed),
            usageAccessGeneration: Effect.sync(() => generation),
            usageAccessPolicy: "needsUsageAccess",
            checkProvider: Effect.gen(function* () {
              probeCalls += 1;
              if (probeCalls === 1) {
                yield* Deferred.await(probe0Release);
                return makeLimitsSnapshot("2026-04-10T00:00:01.000Z", 25);
              }
              if (probeCalls === 2) {
                yield* Deferred.succeed(probe1Started, undefined);
                yield* Deferred.await(probe1Release);
                return makeLimitsSnapshot("2026-04-10T00:00:02.000Z", 88);
              }
              if (probeCalls === 3) {
                yield* Deferred.succeed(probe2Started, undefined);
                yield* Deferred.await(probe2Release);
                return makeLimitsSnapshot("2026-04-10T00:00:03.000Z", 99);
              }
              return makeLimitsSnapshot("2026-04-10T00:00:04.000Z", 15);
            }),
            refreshInterval: "1 hour",
          });

          // Initial probe populates valid limits.
          const firstPublish = yield* Stream.take(provider.streamChanges, 1).pipe(
            Stream.runHead,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          yield* Deferred.succeed(probe0Release, undefined);
          yield* Fiber.join(firstPublish);
          assert.strictEqual(
            (yield* provider.getSnapshot).usageLimits?.windows[0]?.usedPercent,
            25,
          );

          // Case 1: Revoke while probe #2 is hanging -> needsUsageAccess publishes immediately and probe #2 is dropped.
          const hangingRefresh = yield* provider.refresh.pipe(Effect.forkChild);
          yield* Deferred.await(probe1Started);

          allowed = false;
          generation += 1;
          yield* provider.onUsageAccessChanged!(false);
          const immediateDenied = yield* provider.getSnapshot;
          assert.strictEqual(immediateDenied.usageLimits?.needsUsageAccess, true);
          assert.deepStrictEqual(immediateDenied.usageLimits?.windows, []);

          // Stale runtime tick while revoked must be ignored.
          yield* provider.applyUsageLimits({
            checkedAt: "2026-04-10T00:00:02.500Z",
            windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 77 }],
          });
          assert.strictEqual((yield* provider.getSnapshot).usageLimits?.needsUsageAccess, true);

          yield* Deferred.succeed(probe1Release, undefined);
          yield* Fiber.join(hangingRefresh);
          const afterStaleProbe = yield* provider.getSnapshot;
          assert.strictEqual(afterStaleProbe.usageLimits?.needsUsageAccess, true);
          assert.deepStrictEqual(afterStaleProbe.usageLimits?.windows, []);

          // Case 2: Re-grant, start probe #3, then revoke -> immediately re-grant while probe #3 is in flight.
          allowed = true;
          generation += 1;
          const regrantFiber = yield* provider.onUsageAccessChanged!(true).pipe(Effect.forkChild);
          yield* Deferred.await(probe2Started);

          // Revoke then immediately re-grant before probe #3 finishes.
          allowed = false;
          generation += 1;
          yield* provider.onUsageAccessChanged!(false);
          assert.strictEqual((yield* provider.getSnapshot).usageLimits?.needsUsageAccess, true);

          allowed = true;
          generation += 1;
          const freshFiber = yield* provider.onUsageAccessChanged!(true).pipe(Effect.forkChild);

          // Release probe #3 (pre-revocation usedPercent=99): must NEVER be committed; probe #4 (15) must win.
          const publishedDuringRegrant = yield* Stream.take(provider.streamChanges, 2).pipe(
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          yield* Deferred.succeed(probe2Release, undefined);
          yield* Fiber.join(regrantFiber);
          yield* Fiber.join(freshFiber);

          const publishedSnapshots = Array.from(yield* Fiber.join(publishedDuringRegrant));
          assert.isFalse(
            publishedSnapshots.some((snap) => snap.usageLimits?.windows[0]?.usedPercent === 99),
          );
          assert.strictEqual(
            (yield* provider.getSnapshot).usageLimits?.windows[0]?.usedPercent,
            15,
          );
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect(
    "strips restricted workspaceId, reset credits and balances immediately on revocation and blocks stale writeback",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let allowed = true;
          let generation = 0;
          const probe0Release = yield* Deferred.make<void>();
          const probeStarted = yield* Deferred.make<void>();
          const probeRelease = yield* Deferred.make<void>();
          let probeCalls = 0;

          const restrictedSnapshot: ServerProvider = {
            ...refreshedSnapshot,
            auth: { status: "authenticated", workspaceId: "org-secret" },
            usageLimits: {
              checkedAt: "2026-04-10T00:00:01.000Z",
              windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 30 }],
              resetCredits: {
                availableCount: 1,
                nextCreditId: "credit-1",
              },
              credits: { hasCredits: true, unlimited: false, balance: "44281" },
            },
          };

          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            usageAccess: Effect.sync(() => allowed),
            usageAccessGeneration: Effect.sync(() => generation),
            usageAccessPolicy: "stripRestrictedFields",
            checkProvider: Effect.gen(function* () {
              probeCalls += 1;
              if (probeCalls === 1) {
                yield* Deferred.await(probe0Release);
                return restrictedSnapshot;
              }
              yield* Deferred.succeed(probeStarted, undefined);
              yield* Deferred.await(probeRelease);
              return {
                ...restrictedSnapshot,
                checkedAt: "2026-04-10T00:00:02.000Z",
              };
            }),
            refreshInterval: "1 hour",
          });

          const first = yield* Stream.take(provider.streamChanges, 1).pipe(
            Stream.runHead,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          yield* Deferred.succeed(probe0Release, undefined);
          yield* Fiber.join(first);
          assert.strictEqual((yield* provider.getSnapshot).auth.workspaceId, "org-secret");
          assert.strictEqual(
            (yield* provider.getSnapshot).usageLimits?.resetCredits?.nextCreditId,
            "credit-1",
          );
          assert.strictEqual((yield* provider.getSnapshot).usageLimits?.credits?.balance, "44281");
          const stale = yield* provider.getSnapshot;
          const signedOut = yield* provider.sanitizeSnapshot!({
            ...stale,
            auth: { status: "unauthenticated" },
          });
          assert.isUndefined(signedOut.usageLimits?.credits);

          const hanging = yield* provider.refresh.pipe(Effect.forkChild);
          yield* Deferred.await(probeStarted);

          allowed = false;
          generation += 1;
          yield* provider.onUsageAccessChanged!(false);
          const stripped = yield* provider.getSnapshot;
          assert.isUndefined(stripped.auth.workspaceId);
          assert.isUndefined(stripped.usageLimits?.resetCredits);
          assert.isUndefined(stripped.usageLimits?.credits);
          assert.strictEqual(stripped.usageLimits?.windows[0]?.usedPercent, 30);

          yield* Deferred.succeed(probeRelease, undefined);
          yield* Fiber.join(hanging);
          const afterHanging = yield* provider.getSnapshot;
          assert.isUndefined(afterHanging.auth.workspaceId);
          assert.isUndefined(afterHanging.usageLimits?.resetCredits);
          assert.isUndefined(afterHanging.usageLimits?.credits);
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect(
    "clears restricted auth.email on revocation when clearAuthEmailOnUsageRevoke is enabled and blocks stale probe writeback",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let allowed = true;
          let generation = 0;
          const probe0Release = yield* Deferred.make<void>();
          const probe1Started = yield* Deferred.make<void>();
          const probe1Release = yield* Deferred.make<void>();
          let probeCalls = 0;

          const grokSnapshot: ServerProvider = {
            ...refreshedSnapshot,
            auth: {
              status: "authenticated",
              type: "cached_token",
              label: "Grok account",
              email: "secret@x.ai",
            },
            usageLimits: {
              checkedAt: "2026-04-10T00:00:01.000Z",
              windows: [{ id: "subscription", kind: "weekly", label: "Weekly", usedPercent: 40 }],
            },
          };

          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            usageAccess: Effect.sync(() => allowed),
            usageAccessGeneration: Effect.sync(() => generation),
            usageAccessPolicy: "needsUsageAccess",
            clearAuthEmailOnUsageRevoke: true,
            checkProvider: Effect.gen(function* () {
              probeCalls += 1;
              if (probeCalls === 1) {
                yield* Deferred.await(probe0Release);
                return grokSnapshot;
              }
              yield* Deferred.succeed(probe1Started, undefined);
              yield* Deferred.await(probe1Release);
              return {
                ...grokSnapshot,
                checkedAt: "2026-04-10T00:00:02.000Z",
                auth: { ...grokSnapshot.auth, email: "leaked@x.ai" },
              };
            }),
            refreshInterval: "1 hour",
          });

          const first = yield* Stream.take(provider.streamChanges, 1).pipe(
            Stream.runHead,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          yield* Deferred.succeed(probe0Release, undefined);
          yield* Fiber.join(first);
          assert.strictEqual((yield* provider.getSnapshot).auth.email, "secret@x.ai");

          const hanging = yield* provider.refresh.pipe(Effect.forkChild);
          yield* Deferred.await(probe1Started);

          allowed = false;
          generation += 1;
          yield* provider.onUsageAccessChanged!(false);
          const immediate = yield* provider.getSnapshot;
          assert.isUndefined(immediate.auth.email);
          assert.strictEqual(immediate.auth.status, "authenticated");
          assert.strictEqual(immediate.auth.type, "cached_token");
          assert.strictEqual(immediate.usageLimits?.needsUsageAccess, true);
          assert.deepStrictEqual(immediate.usageLimits?.windows, []);

          yield* Deferred.succeed(probe1Release, undefined);
          yield* Fiber.join(hanging);
          const afterStale = yield* provider.getSnapshot;
          assert.isUndefined(afterStale.auth.email);
          assert.strictEqual(afterStale.auth.status, "authenticated");
          assert.strictEqual(afterStale.usageLimits?.needsUsageAccess, true);
          assert.deepStrictEqual(afterStale.usageLimits?.windows, []);
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect(
    "invalidates hung pre-revocation enrichment across revoke -> rapid re-grant so stale auth.email has 0 writebacks",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let allowed = true;
          let generation = 0;
          const probe0Release = yield* Deferred.make<void>();
          const probe1Started = yield* Deferred.make<void>();
          const probe1Release = yield* Deferred.make<void>();
          const enrichmentStarted = yield* Deferred.make<void>();
          const enrichmentRelease = yield* Deferred.make<void>();
          const enrichmentDone = yield* Deferred.make<void>();
          let probeCalls = 0;
          let capturedPublish: ((snapshot: ServerProvider) => Effect.Effect<void>) | undefined;

          const grokSnapshot: ServerProvider = {
            ...refreshedSnapshot,
            auth: {
              status: "authenticated",
              type: "cached_token",
              label: "Grok account",
              email: "old-secret@x.ai",
            },
            usageLimits: {
              checkedAt: "2026-04-10T00:00:01.000Z",
              windows: [{ id: "subscription", kind: "weekly", label: "Weekly", usedPercent: 40 }],
            },
          };

          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            usageAccess: Effect.sync(() => allowed),
            usageAccessGeneration: Effect.sync(() => generation),
            usageAccessPolicy: "needsUsageAccess",
            clearAuthEmailOnUsageRevoke: true,
            checkProvider: Effect.gen(function* () {
              probeCalls += 1;
              if (probeCalls === 1) {
                yield* Deferred.await(probe0Release);
                return grokSnapshot;
              }
              yield* Deferred.succeed(probe1Started, undefined);
              yield* Deferred.await(probe1Release);
              return {
                ...grokSnapshot,
                checkedAt: "2026-04-10T00:00:03.000Z",
                auth: { ...grokSnapshot.auth, email: "fresh-user@x.ai" },
                usageLimits: {
                  checkedAt: "2026-04-10T00:00:03.000Z",
                  windows: [
                    { id: "subscription", kind: "weekly", label: "Weekly", usedPercent: 10 },
                  ],
                },
              };
            }),
            enrichSnapshot: ({ snapshot, publishSnapshot }) =>
              Effect.gen(function* () {
                if (capturedPublish === undefined) {
                  capturedPublish = publishSnapshot;
                  yield* Effect.uninterruptible(
                    Deferred.succeed(enrichmentStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(enrichmentRelease)),
                      Effect.andThen(
                        publishSnapshot({
                          ...snapshot,
                          models: enrichedSnapshot.models,
                        }),
                      ),
                      Effect.andThen(Deferred.succeed(enrichmentDone, undefined)),
                    ),
                  );
                }
              }),
            refreshInterval: "1 hour",
          });

          const first = yield* Stream.take(provider.streamChanges, 1).pipe(
            Stream.runHead,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          yield* Deferred.succeed(probe0Release, undefined);
          yield* Fiber.join(first);
          yield* Deferred.await(enrichmentStarted);
          assert.strictEqual((yield* provider.getSnapshot).auth.email, "old-secret@x.ai");

          const observedAfterRevoke: Array<ServerProvider> = [];
          const collector = yield* provider.streamChanges.pipe(
            Stream.runForEach((snap) =>
              Effect.sync(() => {
                observedAfterRevoke.push(snap);
              }),
            ),
            Effect.forkChild,
          );
          yield* Effect.yieldNow;

          // Revoke clears auth.email and bumps enrichmentGeneration immediately.
          allowed = false;
          generation += 1;
          yield* provider.onUsageAccessChanged!(false);
          const afterRevoke = yield* provider.getSnapshot;
          assert.isUndefined(afterRevoke.auth.email);
          assert.strictEqual(afterRevoke.usageLimits?.needsUsageAccess, true);

          // Rapid re-grant starts probe #2, which has NOT completed yet.
          allowed = true;
          generation += 1;
          const regrantFiber = yield* provider.onUsageAccessChanged!(true).pipe(Effect.forkChild);
          yield* Deferred.await(probe1Started);

          // Hung pre-revocation enrichment resolves FIRST (and direct stale callback is invoked):
          // neither may write back old-secret@x.ai!
          yield* Deferred.succeed(enrichmentRelease, undefined);
          yield* Deferred.await(enrichmentDone);
          yield* capturedPublish!({
            ...grokSnapshot,
            models: enrichedSnapshot.models,
          });
          const beforeProbe2 = yield* provider.getSnapshot;
          assert.isUndefined(beforeProbe2.auth.email);
          assert.strictEqual(
            observedAfterRevoke.some((snap) => snap.auth.email === "old-secret@x.ai"),
            false,
          );

          // Probe #2 completes with the fresh post-re-grant account.
          yield* Deferred.succeed(probe1Release, undefined);
          yield* Fiber.join(regrantFiber);
          yield* Fiber.interrupt(collector);
          assert.strictEqual((yield* provider.getSnapshot).auth.email, "fresh-user@x.ai");
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect(
    "live-sanitizes published snapshots on getSnapshot and sanitizeSnapshot when usageAccess is revoked without calling refresh or onUsageAccessChanged",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let allowed = true;
          let generation = 0;

          const grokSnapshot: ServerProvider = {
            ...refreshedSnapshot,
            auth: {
              status: "authenticated",
              type: "cached_token",
              label: "Grok account",
              email: "grok-live@x.ai",
            },
            usageLimits: {
              checkedAt: "2026-04-10T00:00:01.000Z",
              windows: [{ id: "subscription", kind: "weekly", label: "Weekly", usedPercent: 55 }],
            },
          };
          const claudeSnapshot: ServerProvider = {
            ...refreshedSnapshot,
            auth: {
              status: "authenticated",
              type: "oauth",
              label: "Claude Max",
              workspaceId: "org-live",
            },
            usageLimits: {
              checkedAt: "2026-04-10T00:00:01.000Z",
              windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 30 }],
              resetCredits: { availableCount: 1, nextCreditId: "grant_a" },
            },
          };

          const grok = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            usageAccess: Effect.sync(() => allowed),
            usageAccessGeneration: Effect.sync(() => generation),
            usageAccessPolicy: "needsUsageAccess",
            clearAuthEmailOnUsageRevoke: true,
            checkProvider: Effect.succeed(grokSnapshot),
            refreshInterval: "1 hour",
          });
          const claude = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            usageAccess: Effect.sync(() => allowed),
            usageAccessGeneration: Effect.sync(() => generation),
            usageAccessPolicy: "stripRestrictedFields",
            checkProvider: Effect.succeed(claudeSnapshot),
            refreshInterval: "1 hour",
          });

          const cachedGrok = yield* grok.refresh;
          const cachedClaude = yield* claude.refresh;
          assert.strictEqual(cachedGrok.auth.email, "grok-live@x.ai");
          assert.strictEqual(cachedGrok.usageLimits?.windows[0]?.usedPercent, 55);
          assert.strictEqual(cachedClaude.auth.workspaceId, "org-live");
          assert.strictEqual(cachedClaude.usageLimits?.resetCredits?.nextCreditId, "grant_a");

          // Revoke without calling refresh() or onUsageAccessChanged().
          allowed = false;
          generation += 1;

          const liveGrok = yield* grok.getSnapshot;
          assert.isUndefined(liveGrok.auth.email);
          assert.strictEqual(liveGrok.usageLimits?.needsUsageAccess, true);
          assert.deepStrictEqual(liveGrok.usageLimits?.windows, []);
          const sanitizedCachedGrok = yield* grok.sanitizeSnapshot!(cachedGrok);
          assert.isUndefined(sanitizedCachedGrok.auth.email);
          assert.strictEqual(sanitizedCachedGrok.usageLimits?.needsUsageAccess, true);
          assert.deepStrictEqual(sanitizedCachedGrok.usageLimits?.windows, []);

          const liveClaude = yield* claude.getSnapshot;
          assert.isUndefined(liveClaude.auth.workspaceId);
          assert.isUndefined(liveClaude.usageLimits?.resetCredits);
          assert.strictEqual(liveClaude.usageLimits?.windows[0]?.usedPercent, 30);
          const sanitizedCachedClaude = yield* claude.sanitizeSnapshot!(cachedClaude);
          assert.isUndefined(sanitizedCachedClaude.auth.workspaceId);
          assert.isUndefined(sanitizedCachedClaude.usageLimits?.resetCredits);

          // Even after rapid re-grant (allowed = true, generation still 1 > snapshot gen 0),
          // stale pre-revocation snapshots must remain sanitized until a post-re-grant probe lands.
          allowed = true;
          const regrantedGrok = yield* grok.getSnapshot;
          assert.isUndefined(regrantedGrok.auth.email);
          assert.strictEqual(regrantedGrok.usageLimits?.needsUsageAccess, true);
          const regrantedClaude = yield* claude.getSnapshot;
          assert.isUndefined(regrantedClaude.auth.workspaceId);
          assert.isUndefined(regrantedClaude.usageLimits?.resetCredits);
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect(
    "does not retain or re-stamp pre-revocation usageLimits, auth.email, workspaceId, or resetCredits on probeFailed after blocked reconcile and rapid re-grant",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let allowed = true;
          let generation = 0;
          const grokProbe = yield* Ref.make<ServerProvider>({
            ...refreshedSnapshot,
            auth: {
              status: "authenticated",
              type: "cached_token",
              label: "Grok Pro",
              email: "old-grok@x.ai",
            },
            usageLimits: {
              checkedAt: "2026-04-10T00:00:01.000Z",
              windows: [{ id: "subscription", kind: "weekly", label: "Weekly", usedPercent: 77 }],
            },
          });
          const claudeProbe = yield* Ref.make<ServerProvider>({
            ...refreshedSnapshot,
            auth: {
              status: "authenticated",
              type: "oauth",
              label: "Claude Max",
              workspaceId: "org-old",
            },
            usageLimits: {
              checkedAt: "2026-04-10T00:00:01.000Z",
              windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 44 }],
              resetCredits: { availableCount: 1, nextCreditId: "grant_old" },
            },
          });

          const grok = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            usageAccess: Effect.sync(() => allowed),
            usageAccessGeneration: Effect.sync(() => generation),
            usageAccessPolicy: "needsUsageAccess",
            clearAuthEmailOnUsageRevoke: true,
            checkProvider: Ref.get(grokProbe),
            refreshInterval: "1 hour",
          });
          const claude = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            usageAccess: Effect.sync(() => allowed),
            usageAccessGeneration: Effect.sync(() => generation),
            usageAccessPolicy: "stripRestrictedFields",
            checkProvider: Ref.get(claudeProbe),
            refreshInterval: "1 hour",
          });

          const initialGrok = yield* grok.refresh;
          const initialClaude = yield* claude.refresh;
          assert.strictEqual(initialGrok.auth.email, "old-grok@x.ai");
          assert.strictEqual(initialGrok.usageLimits?.windows[0]?.usedPercent, 77);
          assert.strictEqual(initialClaude.auth.workspaceId, "org-old");
          assert.strictEqual(initialClaude.usageLimits?.resetCredits?.nextCreditId, "grant_old");

          // Simulate blocked reconcile: never call onUsageAccessChanged(false).
          // Revoke + rapid re-grant bumps generation to 1 with allowed === true again,
          // and the first post-re-grant probe returns probeFailed without email/workspaceId/resetCredits.
          generation = 1;
          allowed = true;
          const probeFailedLimits = {
            checkedAt: "2026-04-10T00:05:00.000Z",
            windows: [],
            unavailable: { reason: "probeFailed" as const },
          };
          yield* Ref.set(grokProbe, {
            ...refreshedSnapshot,
            checkedAt: "2026-04-10T00:05:00.000Z",
            auth: { status: "authenticated", type: "cached_token" },
            usageLimits: probeFailedLimits,
          });
          yield* Ref.set(claudeProbe, {
            ...refreshedSnapshot,
            checkedAt: "2026-04-10T00:05:00.000Z",
            auth: { status: "authenticated", type: "oauth" },
            usageLimits: probeFailedLimits,
          });

          const nextGrok = yield* grok.refresh;
          assert.deepStrictEqual(nextGrok.usageLimits, probeFailedLimits);
          assert.isUndefined(nextGrok.auth.email);
          assert.isUndefined(nextGrok.auth.label);
          assert.deepStrictEqual((yield* grok.getSnapshot).usageLimits, probeFailedLimits);
          assert.isUndefined((yield* grok.getSnapshot).auth.email);

          const nextClaude = yield* claude.refresh;
          assert.deepStrictEqual(nextClaude.usageLimits, probeFailedLimits);
          assert.isUndefined(nextClaude.auth.workspaceId);
          assert.isUndefined(nextClaude.usageLimits?.resetCredits);
          assert.deepStrictEqual((yield* claude.getSnapshot).usageLimits, probeFailedLimits);
          assert.isUndefined((yield* claude.getSnapshot).auth.workspaceId);
          assert.isUndefined((yield* claude.getSnapshot).usageLimits?.resetCredits);
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
  );
});
