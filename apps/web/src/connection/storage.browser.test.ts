import { makeStoredThreadSnapshotEncoder, Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { vi } from "vite-plus/test";

import { projectFaviconCache } from "../assets/projectFaviconCache";
import { makeStreamingTimelineFixture, makeThreadProjectionFixture } from "../test-fixtures";
import * as ConnectionStorage from "./storage";

const openConnectionCacheDatabase = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("t3code:connection-runtime");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      }),
  ),
  (opened) => Effect.sync(() => opened.close()),
);

it.effect("loads the persisted shell while favicon hydration is pending", () =>
  Effect.gen(function* () {
    const cache = yield* Persistence.EnvironmentCacheStore;
    const environmentId = EnvironmentId.make("shell-before-favicons");
    const snapshot = {
      schemaVersion: 1,
      snapshotSequence: 21,
      projects: [],
      threads: [],
      archivedThreads: [],
    };
    yield* cache.saveShell(environmentId, snapshot);
    const started = Promise.withResolvers<void>();
    const hydration = Promise.withResolvers<void>();
    const hydrate = vi.spyOn(projectFaviconCache, "hydrate").mockImplementation(() => {
      started.resolve();
      return hydration.promise;
    });
    try {
      const read = yield* cache.loadShell(environmentId).pipe(Effect.forkScoped);
      yield* Effect.promise(() => started.promise);
      yield* TestClock.adjust("1 millis");
      expect(read.pollUnsafe()).toBeDefined();
      expect(yield* Fiber.join(read)).toEqual(Option.some(snapshot));
    } finally {
      hydration.resolve();
      hydrate.mockRestore();
    }
  }).pipe(Effect.provide(ConnectionStorage.layer)),
);

it.effect("discards a v3 shell cache even when the server version is unchanged", () =>
  Effect.gen(function* () {
    const cache = yield* Persistence.EnvironmentCacheStore;
    const environmentId = EnvironmentId.make("same-version-shell-upgrade");
    const thread = {
      ...makeThreadProjectionFixture().thread,
      latestRunId: null,
      activeRunId: null,
      status: "idle" as const,
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: null,
      hasActionableProposedPlan: false,
      itemCount: 2_000,
      visibleItemCount: 2_000,
    };
    const snapshot = {
      schemaVersion: 1,
      snapshotSequence: 21,
      projects: [],
      threads: [thread],
      archivedThreads: [],
    };
    const origin = {
      serverVersion: "0.1.11",
      databaseMigration: null,
      omitIdleSubagents: false,
      omitOlderSettled: false,
      snapshotAt: 1_800_000_000_000,
    };
    yield* cache.saveShell(environmentId, snapshot, origin);
    const database = yield* openConnectionCacheDatabase;
    const readRecord = Effect.promise(
      () =>
        new Promise<string | undefined>((resolve, reject) => {
          const request = database.transaction("shell").objectStore("shell").get(environmentId);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        }),
    );
    const staleRecord = { ...JSON.parse((yield* readRecord)!), schemaVersion: 3 };
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          const transaction = database.transaction("shell", "readwrite");
          transaction.oncomplete = () => resolve();
          transaction.onabort = () => reject(transaction.error);
          transaction.objectStore("shell").put(JSON.stringify(staleRecord), environmentId);
        }),
    );

    expect(yield* cache.loadShell(environmentId)).toEqual(Option.none());
    expect(yield* readRecord).toBeUndefined();

    const refreshed = { ...snapshot, threads: [{ ...thread, activeContextItemCount: 2 }] };
    yield* cache.saveShell(environmentId, refreshed, origin);
    expect(JSON.parse((yield* readRecord)!).schemaVersion).toBe(4);
    const loaded = Option.getOrThrow(yield* cache.loadShell(environmentId));
    expect(loaded.origin).toEqual(origin);
    expect(loaded.threads[0]?.activeContextItemCount).toBe(2);
    yield* cache.clear(environmentId);
  }).pipe(Effect.provide(ConnectionStorage.layer)),
);

it.effect.each([5, 6] as const)("restores an IndexedDB thread cache record at v%s", (version) =>
  Effect.gen(function* () {
    const cache = yield* Persistence.EnvironmentCacheStore;
    const environmentId = EnvironmentId.make(`thread-cache-v${version}`);
    const { threadId, visibleTurnItems } = makeStreamingTimelineFixture();
    const base = makeThreadProjectionFixture();
    const snapshot = {
      snapshotSequence: 7,
      projection: {
        ...base,
        thread: {
          ...base.thread,
          id: threadId,
          lineage: { ...base.thread.lineage, rootThreadId: threadId },
        },
        turnItems: visibleTurnItems.map(({ item }) => item),
        visibleTurnItems,
      },
      historyCursor: null,
      hasMoreHistory: false,
    };
    yield* cache.saveThread(environmentId, snapshot);
    const database = yield* openConnectionCacheDatabase;
    const key = `${environmentId}:${threadId}`;
    const readRecord = Effect.promise(
      () =>
        new Promise<unknown>((resolve, reject) => {
          const request = database.transaction("thread").objectStore("thread").get(key);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        }),
    );
    if (version === 5) {
      const encoded = yield* makeStoredThreadSnapshotEncoder({ format: "full" })({
        environmentId,
        threadId,
        snapshot,
      });
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            const transaction = database.transaction("thread", "readwrite");
            transaction.oncomplete = () => resolve();
            transaction.onabort = () => reject(transaction.error);
            transaction.objectStore("thread").put(Option.getOrThrow(encoded), key);
          }),
      );
    }
    const original = yield* readRecord;
    expect(original).toEqual(expect.stringContaining(`"schemaVersion":${version}`));
    const loaded = yield* cache.loadThread(environmentId, threadId);
    expect(yield* readRecord).toBe(original);
    const projection = Option.getOrThrow(loaded).projection;
    expect(projection.turnItems).toEqual(snapshot.projection.turnItems);
    expect(projection.visibleTurnItems).toEqual(visibleTurnItems);
    yield* cache.clear(environmentId);
  }).pipe(Effect.provide(ConnectionStorage.layer)),
);

describe("IndexedDB query cache", () => {
  it.effect("round trips per environment and clears with the environment", () =>
    Effect.gen(function* () {
      const store = (yield* EnvironmentQueryStore)!;
      const first = EnvironmentId.make("query-first");
      yield* store.save(first, "pr", "cached");
      expect(yield* store.load(first, "pr")).toEqual(Option.some("cached"));
      expect(yield* store.load(EnvironmentId.make("query-second"), "pr")).toEqual(Option.none());
      yield* (yield* Persistence.EnvironmentCacheStore).clear(first);
      expect(yield* store.load(first, "pr")).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );

  it.effect("two tabs' bursts of saves end within 256 rows and 32 MiB", () =>
    Effect.gen(function* () {
      const openTab = Layer.build(Layer.fresh(ConnectionStorage.layer)).pipe(
        Effect.map((context) => Context.get(context, EnvironmentQueryStore)!),
      );
      const tabs = [yield* openTab, yield* openTab];
      const environmentId = EnvironmentId.make("query-bounded");
      const saveAll = (keys: ReadonlyArray<string>, payload: (key: string) => string) =>
        Effect.forEach(keys, (key, index) =>
          tabs[index % 2]!.save(environmentId, key, payload(key)).pipe(
            Effect.andThen(TestClock.adjust("1 millis")),
          ),
        );
      const loadAll = (keys: ReadonlyArray<string>) =>
        Effect.forEach(keys, (key) => tabs[0]!.load(environmentId, key)).pipe(
          Effect.map((loaded) => loaded.filter(Option.isSome).map((stored) => stored.value)),
        );

      const rows = Array.from({ length: 300 }, (_, index) => `row-${index}`);
      yield* saveAll(rows, (key) => key);
      const keptRows = yield* loadAll(rows);
      expect(keptRows.length).toBeLessThanOrEqual(256);
      expect(keptRows).not.toContain("row-0");
      expect(keptRows).toContain("row-299");

      const answer = "x".repeat(4 * 1024 * 1024);
      const large = Array.from({ length: 9 }, (_, index) => `large-${index}`);
      yield* saveAll(large, () => answer);
      const keptBytes = (yield* loadAll([...rows, ...large])).reduce(
        (total, payload) => total + payload.length,
        0,
      );
      expect(keptBytes).toBeLessThanOrEqual(32 * 1024 * 1024);
      expect(yield* tabs[1]!.load(environmentId, "large-8")).toEqual(Option.some(answer));
    }),
  );

  it.effect("drops the older copy when an answer grows too large to keep", () =>
    Effect.gen(function* () {
      const store = (yield* EnvironmentQueryStore)!;
      const environmentId = EnvironmentId.make("query-oversize");
      yield* store.save(environmentId, "diff", "small");
      yield* store.save(environmentId, "diff", "x".repeat(4 * 1024 * 1024 + 1));
      expect(yield* store.load(environmentId, "diff")).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});
