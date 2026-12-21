import * as NodeSqlite from "node:sqlite";
import type * as NodeWorkerThreads from "node:worker_threads";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as Fiber from "effect/Fiber";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as DatabaseMaintenance from "./DatabaseMaintenance.ts";
import * as DatabaseStorage from "./DatabaseStorage.ts";
import * as Sqlite from "./Sqlite.ts";

const checkpointWorkers = vi.hoisted((): Array<NodeWorkerThreads.Worker> => []);
const readerWorkers = vi.hoisted((): Array<NodeWorkerThreads.Worker> => []);

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  class ObservedWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(...args);
      if (args[1]?.workerData?.frames !== undefined) checkpointWorkers.push(this);
      if (args[1]?.workerData?.requireWal === true) readerWorkers.push(this);
    }
  }
  return { ...actual, Worker: ObservedWorker };
});

const freePages = Effect.map(
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`,
  ),
  (rows) => rows[0]?.freelist_count ?? 0,
);

const testConfig = ServerConfig.layerTest(process.cwd(), { prefix: "database-storage-" });

const storageLayer = (file: boolean) =>
  DatabaseStorage.layer.pipe(
    Layer.provide(ProjectionMaintenance.layer),
    Layer.provideMerge(file ? Sqlite.layerConfig : Sqlite.layerMemory),
    Layer.provideMerge(testConfig),
    Layer.provide(NodeServices.layer),
  );

it.effect.each([false, true])("returns freed pages online without losing data (file=%s)", (file) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const storage = yield* DatabaseStorage.DatabaseStorage;
    assert.deepEqual(yield* sql`PRAGMA auto_vacuum`, [{ auto_vacuum: 2 }]);
    yield* sql`CREATE TABLE retained (value TEXT)`;
    yield* sql`INSERT INTO retained VALUES ('keep')`;
    yield* sql`CREATE TABLE discarded (value BLOB)`;
    yield* sql`INSERT INTO discarded VALUES (zeroblob(6291456))`;
    yield* sql`DROP TABLE discarded`;
    const initial = yield* freePages;
    assert.lengthOf(yield* sql`PRAGMA incremental_vacuum(8)`, 8);
    const before = yield* freePages;
    assert.equal(initial - before, 8);
    assert.isAbove(before, 1024);
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const sleeps: Array<Duration.Duration> = [];
    const clock = yield* Clock.Clock;
    const reclaim = storage.reclaim.pipe(
      Effect.provideService(Clock.Clock, {
        ...clock,
        sleep: (duration) =>
          Effect.sync(() => {
            sleeps.push(duration);
          }).pipe(Effect.andThen(Effect.yieldNow)),
      }),
      Effect.withTracer(tracer),
      Effect.withTracerEnabled(true),
    );
    yield* reclaim;
    assert.equal(before - (yield* freePages), 1024);
    assert.equal(sleeps.length, 255);
    assert.isTrue(sleeps.every((duration) => Duration.toMillis(duration) === 2));
    assert.deepEqual(
      spans.map((span) => span.name),
      ["DatabaseStorage.reclaim"],
    );
    assert.equal(spans[0]?.attributes.get("db.reclaimed_pages"), 1024);
    yield* reclaim;
    assert.equal(yield* freePages, 0);
    assert.equal(spans[1]?.attributes.get("db.reclaimed_pages"), before - 1024);
    assert.deepEqual(yield* sql`SELECT value FROM retained`, [{ value: "keep" }]);
  }).pipe(Effect.provide(storageLayer(file))),
);

it.effect("checkpoints, reclaims physical pages and closes a mapped WAL database", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const db = Sqlite.layerFromPath(config.dbPath);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const storage = yield* DatabaseStorage.DatabaseStorage;
      const reclaim = storage.reclaim.pipe(
        Effect.provideService(Clock.Clock, {
          ...(yield* Clock.Clock),
          sleep: () => Effect.yieldNow,
        }),
      );
      yield* sql`CREATE TABLE retained (value TEXT)`;
      yield* sql`INSERT INTO retained VALUES ('keep')`;
      yield* sql`CREATE TABLE discarded (value BLOB)`;
      yield* sql`INSERT INTO discarded VALUES (randomblob(1048576))`;
      const checkpoint = NodeSqliteClient.withoutMemoryMapping(
        sql,
        sql<{ busy: number }>`PRAGMA wal_checkpoint(TRUNCATE)`,
      );
      assert.equal((yield* checkpoint)[0]?.busy, 0);
      const before = (yield* fs.stat(config.dbPath)).size;
      const mmapSize = sql<{ readonly mmap_size: number }>`PRAGMA mmap_size`;
      const writerMmap = yield* mmapSize;
      const windows = yield* HostProcess.isWindows;
      if (windows) {
        assert.deepEqual(writerMmap, [{ mmap_size: 268435456 }]);
      }
      assert.deepEqual(yield* sql`PRAGMA cache_size`, [{ cache_size: -32768 }]);

      const read = NodeSqliteClient.readBatch(sql, [
        mmapSize,
        sql`PRAGMA cache_size`,
        sql`PRAGMA temp_store`,
        sql<{
          readonly bytes: number;
        }>`SELECT length(value) AS bytes, hex(substr(value, -1)) AS tail FROM discarded`,
      ]);
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const firstReader = yield* NodeSqliteClient.readOnly(
        sql.withTransaction(
          read.pipe(
            Effect.tap(() => Deferred.succeed(held, undefined)),
            Effect.andThen(Deferred.await(release)),
          ),
        ),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(held);
      const [mmap, cache, tempStore, blob] = yield* read;
      assert.deepEqual(mmap, writerMmap);
      assert.deepEqual(cache, [{ cache_size: -16384 }]);
      assert.deepEqual(tempStore, [{ temp_store: 2 }]);
      assert.equal(blob[0]?.bytes, 1048576);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(firstReader);

      yield* sql`DROP TABLE discarded`;
      yield* reclaim;
      assert.equal(yield* freePages, 0);
      assert.equal((yield* checkpoint)[0]?.busy, 0);
      assert.isBelow(Number((yield* fs.stat(config.dbPath)).size), Number(before));
      assert.deepEqual(yield* NodeSqliteClient.readOnly(mmapSize), writerMmap);

      if (windows) {
        yield* sql`CREATE TABLE pinned_pages (value BLOB)`;
        yield* sql`INSERT INTO pinned_pages VALUES (randomblob(1048576))`;
        assert.equal((yield* checkpoint)[0]?.busy, 0);
        const pinnedBytes = (yield* fs.stat(config.dbPath)).size;
        const withOutsideReader = <A, E, R>(
          use: (reader: NodeSqlite.DatabaseSync) => Effect.Effect<A, E, R>,
        ) =>
          Effect.acquireUseRelease(
            Effect.sync(() => new NodeSqlite.DatabaseSync(config.dbPath, { readOnly: true })),
            use,
            (outside) => Effect.sync(() => outside.close()),
          );
        yield* withOutsideReader((outside) =>
          Effect.gen(function* () {
            outside.exec("BEGIN");
            assert.deepEqual(
              outside.prepare("SELECT length(value) AS bytes FROM pinned_pages").get(),
              {
                bytes: 1048576,
              },
            );

            yield* sql`DROP TABLE pinned_pages`;
            yield* reclaim;
            assert.deepEqual(yield* mmapSize, [{ mmap_size: 0 }]);
            assert.deepEqual(yield* NodeSqliteClient.readOnly(mmapSize), [{ mmap_size: 0 }]);
            assert.equal(yield* freePages, 0);
            outside.exec("COMMIT");
          }),
        );
        const readersBeforeRecovery = readerWorkers.length;
        const checkpointer = checkpointWorkers.at(-1)!;
        const caughtUp = Effect.callback<void>((resume) => {
          const onMessage = (message: {
            type?: unknown;
            log?: unknown;
            checkpointed?: unknown;
          }) => {
            if (
              message.type === "checked" &&
              typeof message.log === "number" &&
              message.log > 0 &&
              message.checkpointed === message.log
            ) {
              teardown();
              resume(Effect.void);
            }
          };
          const teardown = () => {
            checkpointer.off("message", onMessage);
            checkpointer.unref();
          };
          checkpointer.ref();
          checkpointer.on("message", onMessage);
          return Effect.sync(teardown);
        });
        yield* Effect.all([caughtUp, sql`INSERT INTO retained VALUES ('after checkpoint')`], {
          concurrency: 2,
        });
        assert.isBelow(Number((yield* fs.stat(config.dbPath)).size), Number(pinnedBytes));
        yield* Effect.gen(function* () {
          const finish = yield* Deferred.make<void>();
          const readers = [];
          // Hold each transaction so the next one reaches a distinct pool slot.
          for (let slot = 0; slot < 4; slot++) {
            const ready = yield* Deferred.make<typeof writerMmap>();
            readers.push(
              yield* NodeSqliteClient.readOnly(
                sql.withTransaction(
                  mmapSize.pipe(
                    Effect.tap((rows) => Deferred.succeed(ready, rows)),
                    Effect.andThen(Deferred.await(finish)),
                  ),
                ),
              ).pipe(Effect.forkScoped),
            );
            assert.deepEqual(yield* Deferred.await(ready), writerMmap);
          }
          yield* Deferred.succeed(finish, undefined);
          yield* Effect.forEach(readers, Fiber.join, { discard: true });
        }).pipe(Effect.scoped);
        assert.equal(readerWorkers.length, readersBeforeRecovery + 2);
        assert.deepEqual(yield* mmapSize, writerMmap);

        yield* sql`CREATE TABLE mapping_lease (value INTEGER)`;
        yield* sql`INSERT INTO mapping_lease VALUES (1)`;
        const writeFrame = sql`UPDATE mapping_lease SET value = value + 1`;
        yield* withOutsideReader((outside) =>
          Effect.gen(function* () {
            const pinWal = () => {
              outside.exec("BEGIN");
              outside.prepare("SELECT value FROM mapping_lease").get();
            };
            pinWal();
            yield* NodeSqliteClient.withoutMemoryMapping(sql, writeFrame);
            const held = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            // Reserve a pool slot without reading a page, so the checkpoint can finish behind it.
            const reader = yield* NodeSqliteClient.readOnly(
              sql.withTransaction(
                Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
              ),
            ).pipe(Effect.forkChild);
            yield* Deferred.await(held);
            const newerLease = yield* NodeSqliteClient.withoutMemoryMapping(
              sql,
              Effect.gen(function* () {
                pinWal();
                yield* writeFrame;
              }),
            ).pipe(Effect.forkChild({ startImmediately: true }));

            outside.exec("COMMIT");
            yield* Effect.all([caughtUp, writeFrame], { concurrency: 2 });
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(reader);
            yield* Fiber.join(newerLease);
            assert.deepEqual(yield* NodeSqliteClient.readOnly(mmapSize), [{ mmap_size: 0 }]);
            assert.deepEqual(yield* mmapSize, [{ mmap_size: 0 }]);

            outside.exec("COMMIT");
            yield* Effect.all([caughtUp, writeFrame], { concurrency: 2 });
            assert.deepEqual(yield* NodeSqliteClient.readOnly(mmapSize), writerMmap);
            assert.deepEqual(yield* mmapSize, writerMmap);
          }),
        );
        assert.deepEqual(yield* sql`PRAGMA integrity_check`, [{ integrity_check: "ok" }]);
      }
    }).pipe(
      Effect.provide(
        DatabaseStorage.layer.pipe(
          Layer.provide(ProjectionMaintenance.layer),
          Layer.provideMerge(db),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`VACUUM`;
      assert.deepEqual(yield* sql`PRAGMA integrity_check`, [{ integrity_check: "ok" }]);
      const expectedValues = (yield* HostProcess.isWindows)
        ? ["after checkpoint", "keep"]
        : ["keep"];
      const rows = yield* sql<{
        readonly value: string;
      }>`SELECT value FROM retained ORDER BY value`;
      assert.deepEqual(
        rows.map(({ value }) => value),
        expectedValues,
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: config.dbPath })));
    yield* fs.remove(config.dbPath);
    assert.isFalse(yield* fs.exists(config.dbPath + "-wal"));
    assert.isFalse(yield* fs.exists(config.dbPath + "-shm"));
  }).pipe(Effect.provide(testConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);

const compactionLayer = (
  pruneEventStore: ProjectionMaintenance.ProjectionMaintenanceV2["Service"]["pruneEventStore"],
) =>
  DatabaseStorage.layer.pipe(
    Layer.provide(
      Layer.succeed(ProjectionMaintenance.ProjectionMaintenanceV2, {
        pruneEventStore,
      }),
    ),
    Layer.provide(Sqlite.layerMemory),
  );

const minute = 60_000;
const startupTime = Date.UTC(2026, 9, 19);
const emptyCompaction = { deletedEventCount: 0, deletedReceiptCount: 0, reclaimableBytes: 0 };

it.effect("remembers completion only after the paced pass finishes", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(startupTime);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const timestampPath = path.join(path.dirname(config.dbPath), "compacted-at");
    const betweenPagesReached = yield* Deferred.make<void>();
    const completed = yield* Deferred.make<void>();
    const timestampWritten = yield* Deferred.make<void>();
    const compact = (betweenPages: Effect.Effect<void> = Effect.void) =>
      Effect.gen(function* () {
        yield* Effect.sleep(30);
        yield* Deferred.succeed(betweenPagesReached, undefined);
        yield* betweenPages;
        yield* Deferred.succeed(completed, undefined);
        return emptyCompaction;
      });
    yield* Effect.gen(function* () {
      yield* TestClock.adjust(minute);
      yield* TestClock.adjust(30);
      yield* Deferred.await(betweenPagesReached);
      assert.isFalse(yield* Deferred.isDone(completed));
      assert.isFalse(yield* fs.exists(timestampPath));
      yield* TestClock.adjust(269);
      assert.isFalse(yield* Deferred.isDone(completed));
      assert.isFalse(yield* fs.exists(timestampPath));
      yield* TestClock.adjust(1);
      yield* Deferred.await(timestampWritten);
      assert.isTrue(yield* Deferred.isDone(completed));
      assert.equal(Number(yield* fs.readFileString(timestampPath)), startupTime + minute + 300);
    }).pipe(
      Effect.provide(compactionLayer(compact)),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        writeFileString: (file, content, options) =>
          fs
            .writeFileString(file, content, options)
            .pipe(Effect.ensuring(Deferred.succeed(timestampWritten, undefined))),
      }),
    );
  }).pipe(Effect.provide(testConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);

// NONE is a database from before automatic shrinking, which the repair converts.
const reclaimLayer = (
  restart: Effect.Effect<void> | null,
  autoVacuum: "NONE" | "FULL" | "INCREMENTAL" = "NONE",
) =>
  DatabaseStorage.layer.pipe(
    Layer.provide(ProjectionMaintenance.layer),
    Layer.provide(Layer.succeed(DatabaseStorage.ServerRestart, restart)),
    Layer.provide(
      Layer.effectDiscard(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql.unsafe(`PRAGMA auto_vacuum = ${autoVacuum}`);
          yield* sql`VACUUM`;
        }),
      ).pipe(Layer.provideMerge(Sqlite.layerMemory)),
    ),
  );

it.effect(
  "a reclaim from Settings saves its request, then restarts the server after replying",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const files = DatabaseMaintenance.reclaimFiles(path, config.dbPath);
      const request = Effect.flatMap(
        DatabaseStorage.DatabaseStorage,
        (storage) => storage.requestReclaim,
      );
      const restarted = yield* Deferred.make<void>();
      const restart = Deferred.succeed(restarted, undefined).pipe(Effect.asVoid);

      // Nothing starts a server run by hand again, so it keeps pointing at the command.
      const unsupervised = yield* request.pipe(Effect.flip, Effect.provide(reclaimLayer(null)));
      assert.equal(unsupervised._tag, "DatabaseReclaimError");
      // A database that already shrinks on its own (or a stale dialog after another client's
      // repair) has nothing to reclaim, so it must not restart.
      for (const autoVacuum of ["FULL", "INCREMENTAL"] as const) {
        const refused = yield* request.pipe(
          Effect.flip,
          Effect.provide(reclaimLayer(restart, autoVacuum)),
        );
        assert.equal(refused._tag, "DatabaseReclaimError", autoVacuum);
      }
      assert.isFalse(yield* fs.exists(files.request));

      yield* fs.writeFileString(files.failure, "an earlier failure");
      yield* Effect.gen(function* () {
        const storage = yield* DatabaseStorage.DatabaseStorage;
        const shownFailure = storage.status.pipe(
          Stream.filter((status) => status !== null),
          Stream.runHead,
          Effect.map((status) => Option.getOrThrow(status)?.reclaimFailure),
        );
        assert.equal(yield* shownFailure, "an earlier failure");
        yield* storage.requestReclaim;
        // The retry clears it at once, so Settings shows the restart, not the old failure.
        assert.isUndefined(yield* shownFailure);
      }).pipe(Effect.provide(reclaimLayer(restart)));
      assert.isTrue(yield* fs.exists(files.request));
      assert.isFalse(yield* fs.exists(files.failure));
      assert.isFalse(yield* Deferred.isDone(restarted), "the reply must go out before the restart");
      yield* TestClock.adjust(500);
      yield* Deferred.await(restarted);
    }).pipe(Effect.provide(testConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.live("serves concurrent projection reads and foreground writes between reclaim batches", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const storage = yield* DatabaseStorage.DatabaseStorage;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const windows = yield* HostProcess.isWindows;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:reclaim-concurrent-reads");
    const projectId = ProjectId.make("project:reclaim-concurrent-reads");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const modelSelection = {
      instanceId: providerInstanceId,
      model: "gpt-5.4",
    } satisfies ModelSelection;

    yield* projectionStore.apply({
      id: EventId.make("event:reclaim-concurrent-reads:thread-created"),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId,
        title: "Concurrent reclaim read",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: threadId,
        },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
    yield* sql`CREATE TABLE retained (value TEXT)`;
    yield* sql`INSERT INTO retained VALUES ('keep')`;
    yield* sql`CREATE TABLE discarded (value BLOB)`;
    yield* sql`INSERT INTO discarded VALUES (randomblob(6291456))`;
    const checkpoint = NodeSqliteClient.withoutMemoryMapping(
      sql,
      sql<{ readonly busy: number }>`PRAGMA wal_checkpoint(TRUNCATE)`,
    );
    assert.equal((yield* checkpoint)[0]?.busy, 0);
    const beforeBytes = Number((yield* fs.stat(config.dbPath)).size);
    yield* sql`DROP TABLE discarded`;
    const beforeFree = yield* freePages;
    assert.isAbove(beforeFree, 1024);

    const mmapSize = sql<{ readonly mmap_size: number }>`PRAGMA mmap_size`;
    const writerMmap = yield* mmapSize;
    if (windows) {
      assert.deepEqual(writerMmap, [{ mmap_size: 268435456 }]);
    }
    // Pre-open reader slot 0 before reclaim begins.
    const initialShell = yield* projectionStore.getShellSnapshot();
    assert.isTrue(initialShell.threads.some((thread) => thread.id === threadId));

    const withSleep = (clock: Clock.Clock, sleep: Clock.Clock["sleep"]): Clock.Clock => ({
      currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
      currentTimeMillis: clock.currentTimeMillis,
      currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
      currentTimeNanos: clock.currentTimeNanos,
      monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: clock.monotonicTimeNanos,
      sleep,
    });

    const pauseFirstBatch = Effect.gen(function* () {
      const betweenBatches = yield* Deferred.make<void>();
      const releaseNextBatch = yield* Deferred.make<void>();
      const clock = yield* Clock.Clock;
      let paused = false;
      const reclaim = storage.reclaim.pipe(
        Effect.provideService(
          Clock.Clock,
          withSleep(clock, () =>
            Effect.suspend(() => {
              if (paused) return Effect.yieldNow;
              paused = true;
              return Deferred.succeed(betweenBatches, undefined).pipe(
                Effect.andThen(Deferred.await(releaseNextBatch)),
              );
            }),
          ),
        ),
      );
      return { betweenBatches, releaseNextBatch, reclaim };
    });

    const first = yield* pauseFirstBatch;
    const reclaimFiber = yield* Effect.forkChild(first.reclaim);
    yield* Deferred.await(first.betweenBatches);

    const concurrent = Effect.gen(function* () {
      const slot0Held = yield* Deferred.make<void>();
      const slot0Release = yield* Deferred.make<void>();
      const slot0 = yield* NodeSqliteClient.readOnly(
        sql.withTransaction(
          mmapSize.pipe(
            Effect.tap(() => Deferred.succeed(slot0Held, undefined)),
            Effect.tap(() => Deferred.await(slot0Release)),
          ),
        ),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(slot0Held);
      const [shell, records, slot1Mmap] = yield* Effect.all(
        [
          projectionStore.getShellSnapshot(),
          projectionStore.getThreadRecords(threadId, ["runs"]),
          NodeSqliteClient.readOnly(mmapSize),
          sql.withTransaction(sql`INSERT INTO retained VALUES ('between-batches')`),
        ],
        { concurrency: "unbounded" },
      );
      yield* Deferred.succeed(slot0Release, undefined);
      const slot0Mmap = yield* Fiber.join(slot0);
      return { shell, records, slot0Mmap, slot1Mmap };
    }).pipe(
      Effect.timeoutOption("2 seconds"),
      Effect.onExit(() => Deferred.succeed(first.releaseNextBatch, undefined)),
    );

    const result = yield* concurrent;
    yield* Fiber.join(reclaimFiber);
    if (result._tag !== "Some") {
      assert.fail("projection reads and foreground writes must complete between reclaim batches");
    }
    assert.isTrue(result.value.shell.threads.some((thread) => thread.id === threadId));
    assert.equal(result.value.records.thread.id, threadId);
    if (windows) {
      assert.deepEqual(result.value.slot0Mmap, [{ mmap_size: 0 }]);
      assert.deepEqual(result.value.slot1Mmap, [{ mmap_size: 0 }]);
      assert.deepEqual(yield* mmapSize, writerMmap);
      assert.deepEqual(yield* NodeSqliteClient.readOnly(mmapSize), writerMmap);
    }
    assert.equal(beforeFree - (yield* freePages), 1024);

    // Interrupting a reclaim pass mid-way still restores mappings and leaves remaining pages reclaimable.
    const second = yield* pauseFirstBatch;
    const interruptedFiber = yield* Effect.forkChild(second.reclaim);
    yield* Deferred.await(second.betweenBatches);
    yield* Fiber.interrupt(interruptedFiber);
    if (windows) {
      assert.deepEqual(yield* mmapSize, writerMmap);
      assert.deepEqual(yield* NodeSqliteClient.readOnly(mmapSize), writerMmap);
    }

    const clock = yield* Clock.Clock;
    yield* storage.reclaim.pipe(
      Effect.provideService(
        Clock.Clock,
        withSleep(clock, () => Effect.yieldNow),
      ),
    );
    assert.equal(yield* freePages, 0);
    assert.equal((yield* checkpoint)[0]?.busy, 0);
    assert.isBelow(Number((yield* fs.stat(config.dbPath)).size), beforeBytes);
    assert.deepEqual(yield* sql`SELECT value FROM retained ORDER BY rowid`, [
      { value: "keep" },
      { value: "between-batches" },
    ]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        DatabaseStorage.layer.pipe(Layer.provide(ProjectionMaintenance.layer)),
        ProjectionStore.layer,
      ).pipe(
        Layer.provideMerge(Sqlite.layerConfig),
        Layer.provideMerge(testConfig),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.live.each([false, true])(
  "reclaim cleanup is not starved by overlapping relay projection reads (interrupt=%s)",
  (interrupt) =>
    Effect.gen(function* () {
      if (!(yield* HostProcess.isWindows)) return;
      const sql = yield* SqlClient.SqlClient;
      const storage = yield* DatabaseStorage.DatabaseStorage;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:reclaim-relay-reads");
      const projectId = ProjectId.make("project:reclaim-relay-reads");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const modelSelection = {
        instanceId: providerInstanceId,
        model: "gpt-5.4",
      } satisfies ModelSelection;

      yield* projectionStore.apply({
        id: EventId.make("event:reclaim-relay-reads:thread-created"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId,
          title: "Relay reclaim read",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: threadId,
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* sql`CREATE TABLE discarded (value BLOB)`;
      yield* sql`INSERT INTO discarded VALUES (randomblob(2097152))`;
      yield* sql`DROP TABLE discarded`;
      const mmapSize = sql<{ readonly mmap_size: number }>`PRAGMA mmap_size`;
      const writerMmap = yield* mmapSize;
      assert.deepEqual(writerMmap, [{ mmap_size: 268435456 }]);
      yield* projectionStore.getShellSnapshot();

      const withSleep = (clock: Clock.Clock, sleep: Clock.Clock["sleep"]): Clock.Clock => ({
        currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
        currentTimeMillis: clock.currentTimeMillis,
        currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
        currentTimeNanos: clock.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: clock.monotonicTimeNanos,
        sleep,
      });

      const betweenBatches = yield* Deferred.make<void>();
      const releaseNextBatch = yield* Deferred.make<void>();
      const clock = yield* Clock.Clock;
      let paused = false;
      const reclaim = storage.reclaim.pipe(
        Effect.provideService(
          Clock.Clock,
          withSleep(clock, () =>
            Effect.suspend(() => {
              if (paused) return Effect.yieldNow;
              paused = true;
              return Deferred.succeed(betweenBatches, undefined).pipe(
                Effect.andThen(Deferred.await(releaseNextBatch)),
              );
            }),
          ),
        ),
      );

      const reclaimFiber = yield* Effect.forkChild(reclaim);
      yield* Deferred.await(betweenBatches);

      // Keep continuous overlapping short projection reads running across multiple slots.
      let keepReading = true;
      let completedReads = 0;
      const relayReady = yield* Deferred.make<void>();
      const relay = yield* Effect.forEach([0, 1, 2], (slot) =>
        Effect.whileLoop({
          while: () => keepReading,
          body: () =>
            (slot % 2 === 0
              ? Effect.asVoid(projectionStore.getShellSnapshot())
              : Effect.asVoid(projectionStore.getThreadRecords(threadId, ["runs"]))
            ).pipe(
              Effect.tap(() =>
                Effect.suspend(() => {
                  completedReads += 1;
                  return completedReads >= 3
                    ? Deferred.succeed(relayReady, undefined)
                    : Effect.void;
                }),
              ),
            ),
          step: () => {},
        }).pipe(Effect.forkChild),
      );
      yield* Deferred.await(relayReady);
      const readsBeforeCleanup = completedReads;
      assert.isAbove(readsBeforeCleanup, 0);

      const finished = yield* (
        interrupt
          ? Fiber.interrupt(reclaimFiber)
          : Deferred.succeed(releaseNextBatch, undefined).pipe(
              Effect.andThen(Fiber.join(reclaimFiber)),
            )
      ).pipe(
        Effect.timeoutOption("2 seconds"),
        Effect.ensuring(
          Effect.sync(() => {
            keepReading = false;
          }),
        ),
      );
      yield* Effect.forEach(relay, Fiber.join, { discard: true });

      assert.equal(
        finished._tag,
        "Some",
        "reclaim cleanup must finish promptly under continuous relay projection reads",
      );
      assert.deepEqual(yield* mmapSize, writerMmap);
      assert.deepEqual(yield* NodeSqliteClient.readOnly(mmapSize), writerMmap);
      assert.isAbove(completedReads, readsBeforeCleanup);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          DatabaseStorage.layer.pipe(Layer.provide(ProjectionMaintenance.layer)),
          ProjectionStore.layer,
        ).pipe(
          Layer.provideMerge(Sqlite.layerConfig),
          Layer.provideMerge(testConfig),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);
