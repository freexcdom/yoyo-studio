import * as NodeSqlite from "node:sqlite";
import type * as NodeWorkerThreads from "node:worker_threads";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as Tracer from "effect/Tracer";
import { vi } from "vite-plus/test";

import * as HostProcess from "./HostProcess.ts";
import * as SqliteClient from "./nodeSqliteClient.ts";

const startedWorkers = vi.hoisted((): Array<NodeWorkerThreads.Worker> => []);
const workerExits = vi.hoisted(() => new WeakMap<NodeWorkerThreads.Worker, Promise<void>>());
const silentWorkers = vi.hoisted(() => ({ on: false, readyOnTerminate: false }));
const failingWorkers = vi.hoisted(() => ({ message: undefined as string | undefined }));
const checkpointWorkers = vi.hoisted((): Array<NodeWorkerThreads.Worker> => []);
const workerFileAliases = vi.hoisted(() => new Map<string, string>());

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  class RecordedWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      const options = args[1];
      const filename = workerFileAliases.get(options?.workerData?.filename);
      if (filename !== undefined && options !== undefined) {
        args[1] = { ...options, workerData: { ...options.workerData, filename } };
      }
      super(
        ...((silentWorkers.on
          ? ["setInterval(() => {}, 1 << 30);", { eval: true }]
          : failingWorkers.message !== undefined
            ? [`throw new Error(${JSON.stringify(failingWorkers.message)});`, { eval: true }]
            : args) as ConstructorParameters<typeof actual.Worker>),
      );
      startedWorkers.push(this);
      workerExits.set(this, new Promise((resolve) => this.once("exit", () => resolve())));
      if (args[1]?.workerData?.frames !== undefined) checkpointWorkers.push(this);
    }
    override terminate() {
      // A "ready" already queued when termination starts reaches the parent before "exit".
      if (silentWorkers.readyOnTerminate) this.emit("message", { type: "ready" });
      return super.terminate();
    }
  }
  return { ...actual, Worker: RecordedWorker };
});

const withReaderClient = <A, E>(
  use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-reader-" });
    const filename = path.join(directory, "state.sqlite");
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
      yield* sql`INSERT INTO entries VALUES ('first')`;
      return yield* use(sql);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, readerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const countEntries = (sql: SqlClient.SqlClient) =>
  Effect.map(
    sql<{ count: number }>`SELECT COUNT(*) AS count FROM entries`,
    (rows) => rows[0]?.count,
  );

it.effect("batches bound queries on the pinned snapshot and keeps typed values and errors", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      yield* sql`CREATE TABLE related(count INTEGER)`;
      yield* sql`INSERT INTO related VALUES (1)`;
      const opened = yield* Deferred.make<void>();
      const written = yield* Deferred.make<void>();
      const snapshot = yield* SqliteClient.readOnly(
        sql.withTransaction(
          Effect.gen(function* () {
            assert.equal(yield* countEntries(sql), 1);
            const worker = startedWorkers.at(-1)!;
            using requests = vi.spyOn(worker, "postMessage");
            yield* Deferred.succeed(opened, undefined);
            yield* Deferred.await(written);
            const rows = yield* SqliteClient.readBatch(sql, [
              sql<{ name: string }>`SELECT name FROM entries WHERE name = ${"first"}`,
              sql<{ count: bigint }>`SELECT count FROM related`,
              undefined,
              sql<{
                value: bigint;
                data: Uint8Array;
              }>`SELECT ${9_007_199_254_740_993n} AS value, ${new Uint8Array([0, 5, 255])} AS data`,
            ]).pipe(Effect.provideService(SqlClient.SafeIntegers, true));
            assert.lengthOf(requests.mock.calls, 1);
            assert.deepEqual(rows, [
              [{ name: "first" }],
              [{ count: 1n }],
              [],
              [{ value: 9_007_199_254_740_993n, data: new Uint8Array([0, 5, 255]) }],
            ]);
          }),
        ),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(opened);
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`UPDATE entries SET name = 'second'`;
          yield* sql`UPDATE related SET count = 2`;
        }),
      );
      yield* Deferred.succeed(written, undefined);
      yield* Fiber.join(snapshot);

      const invalid = yield* SqliteClient.readBatch(sql, [
        sql`SELECT count FROM related`,
        sql`SELECT * FROM absent_table`,
      ]).pipe(Effect.flip);
      assert.isTrue(SqlError.isSqlError(invalid));
      assert.equal(invalid.reason.operation, "prepare");
      assert.include(String(invalid.reason.cause), "absent_table");
      assert.deepEqual(
        yield* SqliteClient.readBatch(sql, [
          sql`SELECT name FROM entries`,
          sql`SELECT count FROM related`,
        ]),
        [[{ name: "second" }], [{ count: 2 }]],
      );

      const [many, next] = yield* SqliteClient.readBatch(sql, [
        sql`WITH RECURSIVE numbers(n) AS (
          VALUES (1) UNION ALL SELECT n + 1 FROM numbers WHERE n < 17000
        ) SELECT n FROM numbers`,
        sql`SELECT count FROM related`,
      ]);
      assert.lengthOf(many, 17000);
      assert.deepEqual(many.at(-1), { n: 17000 });
      assert.deepEqual(next, [{ count: 2 }]);
    }),
  ),
);

it.effect("interrupts a pending reader batch and rolls back the same connection", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const read = SqliteClient.readBatch(sql, [sql`SELECT name FROM entries`, sql`SELECT 1 AS n`]);
      yield* read;
      const worker = startedWorkers.at(-1)!;
      const post = worker.postMessage.bind(worker);
      const waiting = yield* Deferred.make<void>();
      let queued: object | undefined;
      using _requests = vi.spyOn(worker, "postMessage").mockImplementation((input: object) => {
        if ("batch" in input) {
          queued = input;
          Deferred.doneUnsafe(waiting, Effect.void);
          return;
        }
        if ("sql" in input && input.sql === "ROLLBACK" && queued !== undefined) {
          post(queued);
          queued = undefined;
        }
        post(input);
      });
      const reader = yield* Effect.forkChild(read);
      yield* Deferred.await(waiting);
      const exit = yield* Fiber.interrupt(reader).pipe(Effect.andThen(Fiber.await(reader)));
      assert.isTrue(Exit.hasInterrupts(exit));
      assert.isUndefined(queued);
      assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 1);
    }),
  ),
);

it.effect("leaves mmap disabled on memory databases and UNC paths", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "sqlite-unc-test-" });
    const backingFile = path.join(directory, "test.sqlite");
    const unc = "\\\\.\\UNC\\localhost\\t3-sqlite-test-only\\test.sqlite";
    yield* Effect.acquireUseRelease(
      Effect.sync(() => workerFileAliases.set(unc, backingFile)),
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA journal_mode = WAL`;
          assert.deepEqual(yield* sql`PRAGMA mmap_size`, [{ mmap_size: 0 }]);
          assert.deepEqual(
            yield* SqliteClient.readBatch(sql, [
              sql`PRAGMA mmap_size`,
              sql`PRAGMA cache_size`,
              sql`PRAGMA temp_store`,
            ]),
            [[{ mmap_size: 0 }], [{ cache_size: -16384 }], [{ temp_store: 2 }]],
          );
        }).pipe(
          Effect.provide(
            SqliteClient.layer({
              filename: unc,
              memoryMap: true,
              writerWorker: true,
              readerWorker: true,
            }),
          ),
        ),
      () =>
        Effect.sync(() => {
          workerFileAliases.delete(unc);
        }),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.deepEqual(yield* SqliteClient.readBatch(sql, [sql`PRAGMA mmap_size`]), [[]]);
    }).pipe(
      Effect.provide(
        SqliteClient.layer({ filename: ":memory:", memoryMap: true, readerWorker: true }),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const layer = it.layer(SqliteClient.layer({ filename: ":memory:" }));

layer("NodeSqliteClient", (it) => {
  it.effect("records the writer connection owner on a waiting query", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* sql
        .withTransaction(
          sql`SELECT 1`.pipe(
            Effect.andThen(Deferred.succeed(held, undefined)),
            Effect.andThen(Deferred.await(release)),
          ),
        )
        .pipe(Effect.withSpan("test.writerHolder"), Effect.forkChild);
      yield* Deferred.await(held);

      const waitingSpan = yield* Deferred.make<Tracer.Span>();
      const observeWaiter: Statement.Transformer = (statement, _sql, _fiber, span) =>
        Deferred.succeed(waitingSpan, span).pipe(Effect.as(statement));
      const waiter = yield* sql`SELECT 1`.pipe(
        Effect.provideService(Statement.CurrentTransformer, observeWaiter),
        Effect.provideService(Statement.SpanPropagationEnabled, true),
        (effect) => Effect.forkChild(effect, { startImmediately: true }),
      );
      const span = yield* Deferred.await(waitingSpan);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      yield* Fiber.join(waiter);

      assert.equal(span.attributes.get("db.lock_owner_at_start.name"), "test.writerHolder");
      assert.typeOf(span.attributes.get("db.lock_owner_at_start.fiber_id"), "number");
      assert.typeOf(span.attributes.get("db.lock_owner_at_start.trace_id"), "string");
      assert.typeOf(span.attributes.get("db.lock_owner_at_start.span_id"), "string");
    }),
  );

  it.effect("retries preparing a query after the missing schema becomes available", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const select = sql<{ name: string }>`SELECT name FROM created_after_prepare_failure`;
      const error = yield* select.pipe(Effect.flip);
      assert.equal(error._tag, "SqlError");
      assert.equal(error.reason.operation, "prepare");

      yield* sql`CREATE TABLE created_after_prepare_failure(name TEXT NOT NULL)`;
      yield* sql`INSERT INTO created_after_prepare_failure VALUES ('recovered')`;
      assert.deepEqual(yield* select, [{ name: "recovered" }]);
      assert.deepEqual(yield* select.values, [["recovered"]]);
    }),
  );

  it.effect("classifies constraint failures by their SQLite result code", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE constrained(name TEXT NOT NULL UNIQUE)`;
      yield* sql`INSERT INTO constrained VALUES ('taken')`;

      const duplicate = yield* sql`INSERT INTO constrained VALUES ('taken')`.pipe(Effect.flip);
      assert(duplicate.reason._tag === "UniqueViolation");
      assert.equal(duplicate.reason.constraint, "constrained.name");

      const missing = yield* sql`INSERT INTO constrained VALUES (NULL)`.pipe(Effect.flip);
      assert.equal(missing.reason._tag, "ConstraintError");
    }),
  );
});

const largeText = "x".repeat(64 * 1024 + 1);

it.effect("a rowid above 2^53 does not leave a transaction open", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE big (id INTEGER PRIMARY KEY, name TEXT)`;
    yield* sql`INSERT INTO big (id, name) VALUES (246166233861328896, 'first')`;
    // BEGIN reports the connection's last insert rowid; a failure to convert it must not
    // read as a failed BEGIN, or the open transaction is never rolled back.
    yield* sql.withTransaction(sql`INSERT INTO big (name) VALUES ('second')`);
    yield* sql.withTransaction(sql`UPDATE big SET name = 'third' WHERE name = 'second'`);
    const rows = yield* sql<{ name: string }>`SELECT name FROM big ORDER BY id`;
    assert.deepStrictEqual(
      rows.map((row) => row.name),
      ["first", "third"],
    );
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("reads integers on the values path as the caller asked, cached or not", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const value of ["small", largeText]) {
      const values = sql`SELECT 1 AS id, length(${value}) AS size`.values;
      assert.deepEqual(yield* values.pipe(Effect.provideService(SqlClient.SafeIntegers, true)), [
        [1n, BigInt(value.length)],
      ]);
      assert.deepEqual(yield* values, [[1, value.length]]);
    }
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

const makeTempDatabase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-transaction-" });
  const filename = path.join(directory, "state.sqlite");
  const other = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(filename)),
    (database) => Effect.sync(() => database.close()),
  );
  yield* Effect.sync(() => {
    other.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE counters(id INTEGER PRIMARY KEY, value INTEGER NOT NULL);
      INSERT INTO counters VALUES (1, 0);
    `);
  });
  return { filename, other };
});

it.effect.each([false, true])("batches worker results without losing rows (reader=%s)", (reader) =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const route = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        reader ? effect.pipe(SqliteClient.readOnly) : effect;
      yield* route(sql`SELECT 1`);
      const worker = startedWorkers
        .filter((candidate) => !checkpointWorkers.includes(candidate))
        .at(-1)!;
      const batches: Array<ReadonlyArray<unknown>> = [];
      const record = (reply: { rows?: ReadonlyArray<unknown> }) => {
        if (Array.isArray(reply.rows) && reply.rows.length > 0) batches.push(reply.rows);
      };
      worker.prependListener("message", record);
      yield* Effect.gen(function* () {
        const text = "x".repeat(16 * 1024);
        const query = sql<{ n: number; text: string }>`
          WITH RECURSIVE sequence(n) AS (
            SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < 300
          ) SELECT n, ${text} AS text FROM sequence
        `;
        const rows = yield* reader ? route(query.values) : query;
        assert.equal(rows.length, 300);
        for (const [index, row] of rows.entries()) {
          assert.deepEqual(row, reader ? [index + 1, text] : { n: index + 1, text });
        }
        assert.isAbove(batches.length, 1);
        for (const batch of batches) {
          assert.isAtMost(batch.length, 16_384);
          assert.isAtMost(batch.length * text.length * 2, 8 * 1024 * 1024);
        }
        batches.length = 0;
        const narrow = sql<{ n: number }>`
          WITH RECURSIVE sequence(n) AS (
            SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < 10000
          ) SELECT n FROM sequence
        `;
        const narrowRows = yield* reader ? route(narrow.values) : narrow;
        assert.equal(narrowRows.length, 10_000);
        assert.deepEqual(narrowRows.at(-1), reader ? [10_000] : { n: 10_000 });
        assert.equal(batches.length, 1);
      }).pipe(Effect.ensuring(Effect.sync(() => worker.off("message", record))));
    }).pipe(
      Effect.provide(SqliteClient.layer({ filename, writerWorker: true, readerWorker: true })),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("coalesces savepoints with queries and preserves nested rollback", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const worker = startedWorkers.filter((entry) => !checkpointWorkers.includes(entry)).at(-1)!;
      using messages = vi.spyOn(worker, "postMessage");
      yield* sql.withTransaction(
        Effect.forEach(Array.from({ length: 53 }), () => sql.withTransaction(Effect.void)),
      );
      assert.equal(messages.mock.calls.length, 2);

      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`UPDATE counters SET value = 1 WHERE id = 1`;
          const failure = yield* sql
            .withTransaction(
              sql`UPDATE counters SET value = 2 WHERE id = 1`.pipe(
                Effect.andThen(Effect.fail("bad update")),
              ),
            )
            .pipe(Effect.flip);
          assert.equal(failure, "bad update");
          const sent = messages.mock.calls.length;
          assert.equal(
            yield* sql.withTransaction(Effect.fail("empty update")).pipe(Effect.flip),
            "empty update",
          );
          assert.equal(messages.mock.calls.length, sent);
          assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`, [{ value: 1 }]);
          assert.deepEqual(messages.mock.calls.at(-1)?.[0].savepoints, []);
          yield* sql.withTransaction(
            sql
              .withTransaction(
                sql`UPDATE counters SET value = 3 WHERE id = 1`.pipe(
                  Effect.andThen(Effect.fail("nested update")),
                ),
              )
              .pipe(Effect.flip),
          );
          assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`, [{ value: 1 }]);

          yield* sql.withTransaction(sql`UPDATE counters SET value = 4 WHERE id = 1`);
          yield* sql`UPDATE counters SET value = 5 WHERE id = 1`;
          const unsent = yield* sql
            .withTransaction(sql.unsafe("SELECT ?", [Symbol("uncloneable")]))
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(unsent));
        }),
      );
      assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`, [{ value: 5 }]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("reuses a worker query after an iterator constraint failure", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE unique_entries(name TEXT UNIQUE)`;
      const insert = (name: string) =>
        sql<{ name: string }>`INSERT INTO unique_entries VALUES (${name}) RETURNING name`;
      yield* insert("first");
      const error = yield* insert("first").pipe(Effect.flip);
      assert.equal(error.reason._tag, "UniqueViolation");
      assert.deepEqual(yield* insert("second"), [{ name: "second" }]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("commits on the worker writer after a returning write timed out on a lock", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA busy_timeout = 0`;
      yield* Effect.sync(() => other.exec("BEGIN IMMEDIATE"));
      const error = yield* sql`UPDATE counters SET value = 1 WHERE id = 1 RETURNING value`.pipe(
        Effect.flip,
      );
      assert.equal(error.reason._tag, "LockTimeoutError");
      yield* Effect.sync(() => other.exec("COMMIT"));

      yield* sql.withTransaction(sql`UPDATE counters SET value = 2 WHERE id = 1`);
      assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`.values, [[2]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps another connection from committing between a transaction's read and write", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const [row] = yield* sql<{ readonly value: number }>`
            SELECT value FROM counters WHERE id = 1
          `;
          // Deferred BEGIN permits a competing commit, causing SQLITE_BUSY_SNAPSHOT that no timeout can resolve.
          yield* Effect.sync(() =>
            assert.throws(
              () => other.exec("UPDATE counters SET value = value + 1 WHERE id = 1"),
              /database is locked/,
            ),
          );
          yield* sql`UPDATE counters SET value = ${(row?.value ?? 0) + 10} WHERE id = 1`;
        }),
      );
      yield* Effect.sync(() => other.exec("UPDATE counters SET value = value + 1 WHERE id = 1"));
      assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`.values, [[11]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename })));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("waits for another process's lock while the database opens", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-open-" });
    const filename = path.join(directory, "state.sqlite");
    const seed = new NodeSqlite.DatabaseSync(filename);
    seed.exec("PRAGMA journal_mode = WAL; CREATE TABLE entries(name TEXT NOT NULL)");
    seed.close();
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const holder = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [
        "-e",
        `const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
        db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE");
        console.log("held");
        setTimeout(() => db.close(), 300);`,
        filename,
      ]),
    );
    yield* Stream.runHead(holder.stdout);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.deepEqual(yield* sql`SELECT COUNT(*) FROM entries`.values, [[0]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("reports a transaction blocked by another writer as a lock timeout", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA busy_timeout = 0`;
      const read = sql.withTransaction(sql`SELECT value FROM counters WHERE id = 1`.values);

      yield* Effect.sync(() => other.exec("BEGIN IMMEDIATE"));
      const error = yield* read.pipe(Effect.flip);
      assert.equal(error.reason._tag, "LockTimeoutError");

      yield* Effect.sync(() => other.exec("COMMIT"));
      assert.deepEqual(yield* read, [[0]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename })));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("lets the event loop run while a write waits for another connection's lock", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA busy_timeout = 5000`;
      yield* Effect.sync(() => other.exec("BEGIN IMMEDIATE"));
      const write = yield* Effect.forkChild(
        sql`UPDATE counters SET value = value + 1 WHERE id = 1`,
        { startImmediately: true },
      );
      // A writer on the event loop sleeps in SQLite's busy handler here, so this commit
      // cannot run until that write has already timed out.
      yield* eventLoopTurn;
      yield* Effect.sync(() => other.exec("UPDATE counters SET value = 10 WHERE id = 1; COMMIT"));
      yield* Fiber.join(write);
      assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`.values, [[11]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("finishes a write already sent to the writer before its caller is interrupted", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA busy_timeout = 5000`;
      yield* Effect.sync(() => other.exec("BEGIN IMMEDIATE"));
      const write = yield* Effect.forkChild(
        sql`UPDATE counters SET value = value + 1 WHERE id = 1`,
        { startImmediately: true },
      );
      yield* eventLoopTurn;
      const interrupted = yield* Effect.forkChild(Fiber.interrupt(write), {
        startImmediately: true,
      });
      yield* eventLoopTurn;
      // The write is waiting in the worker for the lock, so the interrupt has to wait too.
      assert.isUndefined(interrupted.pollUnsafe());
      yield* Effect.sync(() => other.exec("COMMIT"));
      yield* Fiber.join(interrupted);
      assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`.values, [[1]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("lets the writer commit while a read-only transaction is open", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const snapshotTaken = yield* Deferred.make<void>();
      const writer = yield* Effect.forkChild(
        Deferred.await(snapshotTaken).pipe(
          Effect.andThen(sql`INSERT INTO entries VALUES ('second')`),
        ),
      );
      const counts = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const before = yield* countEntries(sql);
            yield* Deferred.succeed(snapshotTaken, undefined);
            // Holding the writer lock here would deadlock this join.
            yield* Fiber.join(writer);
            const after = yield* countEntries(sql);
            return { before, after };
          }),
        )
        .pipe(SqliteClient.readOnly);

      assert.deepEqual(counts, { before: 1, after: 1 });
      assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 2);
    }),
  ),
);

it.effect("serves another read while a read-only transaction is open", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const opened = yield* Deferred.make<void>();
      const other = yield* Effect.forkChild(
        Deferred.await(opened).pipe(Effect.andThen(countEntries(sql).pipe(SqliteClient.readOnly))),
      );
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* countEntries(sql);
            yield* Deferred.succeed(opened, undefined);
            // One shared reader would make this join wait on the transaction forever.
            assert.equal(yield* Fiber.join(other), 1);
          }),
        )
        .pipe(SqliteClient.readOnly);
    }),
  ),
);

it.effect("gives a queued read the first reader that frees up", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const holders = yield* Effect.forEach([0, 1, 2, 3], () =>
        Effect.gen(function* () {
          const held = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const fiber = yield* sql
            .withTransaction(
              countEntries(sql).pipe(
                Effect.andThen(Deferred.succeed(held, undefined)),
                Effect.andThen(Deferred.await(release)),
              ),
            )
            .pipe(SqliteClient.readOnly, Effect.forkChild);
          yield* Deferred.await(held);
          return { fiber, release };
        }),
      );
      const cancelled = yield* Effect.uninterruptibleMask((restore) =>
        SqliteClient.readOnly(restore(sql.withTransaction(countEntries(sql)))),
      ).pipe((effect) => Effect.forkChild(effect, { startImmediately: true }));
      yield* Fiber.interrupt(cancelled);
      const cancelledRead = yield* Effect.uninterruptibleMask((restore) =>
        SqliteClient.readOnly(restore(countEntries(sql))),
      ).pipe((effect) => Effect.forkChild(effect, { startImmediately: true }));
      yield* Fiber.interrupt(cancelledRead);
      const queuedSpan = yield* Deferred.make<Tracer.Span>();
      const observeQueued: Statement.Transformer = (statement, _sql, _fiber, span) =>
        Deferred.succeed(queuedSpan, span).pipe(Effect.as(statement));
      const queued = yield* countEntries(sql).pipe(
        Effect.provideService(Statement.CurrentTransformer, observeQueued),
        Effect.provideService(Statement.SpanPropagationEnabled, true),
        SqliteClient.readOnly,
        (effect) => Effect.forkChild(effect, { startImmediately: true }),
      );
      // Masked read-only work keeps its cancellation pending and still runs once a reader frees up.
      let maskedRan = 0;
      const maskedRuns = yield* Effect.forEach(
        [
          Effect.scoped(
            Effect.flatMap(sql.reserve, (connection) =>
              connection.executeUnprepared("SELECT 1", [], undefined),
            ),
          ).pipe(Effect.asVoid),
          sql.withTransaction(countEntries(sql)).pipe(Effect.asVoid),
        ],
        (effect) =>
          effect.pipe(
            Effect.andThen(Effect.sync(() => maskedRan++)),
            Effect.uninterruptible,
            SqliteClient.readOnly,
            (masked) => Effect.forkChild(masked, { startImmediately: true }),
          ),
      );
      const interrupting = yield* Effect.forEach(maskedRuns, (fiber) =>
        Effect.forkChild(Fiber.interrupt(fiber), { startImmediately: true }),
      );
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(holders[1]!.release, undefined);
      yield* Fiber.join(holders[1]!.fiber);
      // Pinned to the first reader it saw, this read would wait for that reader's transaction.
      assert.equal(yield* Fiber.join(queued), 1);
      assert.equal((yield* Deferred.await(queuedSpan)).attributes.get("db.lock_wait_ms"), 1000);
      for (const { fiber, release } of [holders[0]!, holders[2]!, holders[3]!]) {
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(fiber);
      }
      yield* Effect.forEach(interrupting, Fiber.join);
      assert.equal(maskedRan, 2);
    }),
  ),
);

// regression: #19226 read-only transactions run on the separate reader connection
it.effect("rejects a write in a read-only transaction", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const error = yield* sql
        .withTransaction(sql`INSERT INTO entries VALUES ('blocked')`)
        .pipe(SqliteClient.readOnly, Effect.flip);

      assert.equal(error._tag, "SqlError");
      assert.include(String(error.reason.cause), "readonly database");
      assert.equal(yield* countEntries(sql), 1);
    }),
  ),
);

it.effect("keeps the reader read-only even if a statement turns query_only off", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const error = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`PRAGMA query_only = OFF`;
            yield* sql`INSERT INTO entries VALUES ('blocked')`;
          }),
        )
        .pipe(SqliteClient.readOnly, Effect.flip);

      assert.equal(error._tag, "SqlError");
      assert.include(String(error.reason.cause), "readonly database");
      assert.equal(yield* countEntries(sql), 1);
    }),
  ),
);

it.effect("keeps read-only work inside a write transaction on the writer", () =>
  withReaderClient((sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`INSERT INTO entries VALUES ('uncommitted')`;
        const count = yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly);
        assert.equal(count, 2);
      }),
    ),
  ),
);

it.effect("fails a read-only transaction whose reader stops, then starts a new reader", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const startedBefore = startedWorkers.length;
      const error = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* countEntries(sql);
            yield* Effect.promise(() => startedWorkers.at(-1)!.terminate());
            return yield* countEntries(sql);
          }),
        )
        .pipe(SqliteClient.readOnly, Effect.flip);

      assert.equal(error._tag, "SqlError");
      assert.include(String(error.reason.cause), "Database reader exited");
      assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 1);
      assert.equal(startedWorkers.length, startedBefore + 2);
    }),
  ),
);

const withFileClient = <A, E>(
  setup: (
    sql: SqlClient.SqlClient,
    filename: string,
  ) => Effect.Effect<A, E, SqlClient.SqlClient | FileSystem.FileSystem>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-reader-off-" });
    const filename = path.join(directory, "state.sqlite");
    return yield* Effect.gen(function* () {
      return yield* setup(yield* SqlClient.SqlClient, filename);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, readerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("uses the writer when the reader cannot open the database", () =>
  withFileClient((sql, filename) =>
    Effect.gen(function* () {
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
      yield* sql`INSERT INTO entries VALUES ('kept')`;
      const startedBefore = startedWorkers.length;
      const firstRead = sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly);
      const fallback = yield* Effect.acquireUseRelease(
        Effect.sync(() => workerFileAliases.set(filename, filename + ".missing")),
        () => firstRead,
        () =>
          Effect.sync(() => {
            workerFileAliases.delete(filename);
          }),
      );
      assert.equal(fallback, 1);
      assert.equal(yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly), 1);

      // A read beside an open read transaction must not start a worker on the next slot.
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* sql
        .withTransaction(
          countEntries(sql).pipe(
            Effect.andThen(Deferred.succeed(held, undefined)),
            Effect.andThen(Deferred.await(release)),
          ),
        )
        .pipe(SqliteClient.readOnly, Effect.forkChild);
      yield* Deferred.await(held);
      const other = yield* countEntries(sql).pipe(SqliteClient.readOnly, (effect) =>
        Effect.forkChild(effect, { startImmediately: true }),
      );
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      assert.equal(yield* Fiber.join(other), 1);
      assert.equal(startedWorkers.length, startedBefore + 1);
    }),
  ),
);

const withLogLines = <A, E, R>(
  use: (lines: Queue.Queue<ReadonlyArray<unknown>>) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const lines = yield* Queue.unbounded<ReadonlyArray<unknown>>();
    const logger = Logger.make(({ logLevel, message }) => {
      Queue.offerUnsafe(lines, [logLevel, ...(message as ReadonlyArray<unknown>)]);
    });
    return yield* use(lines).pipe(
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    );
  });

const readConnection = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const spans: Array<Tracer.Span> = [];
    const observe: Statement.Transformer = (statement, _sql, _fiber, span) =>
      Effect.sync(() => {
        spans.push(span);
        return statement;
      });
    const count = yield* countEntries(sql).pipe(
      SqliteClient.readOnly,
      Effect.provideService(Statement.CurrentTransformer, observe),
      Effect.provideService(Statement.SpanPropagationEnabled, true),
    );
    return { count, connection: spans.map((span) => span.attributes.get("db.connection")) };
  });

const withWorkers = <A, E, R>(
  mode: { readonly failWith?: string; readonly silent?: boolean },
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      failingWorkers.message = mode.failWith;
      silentWorkers.on = mode.silent ?? false;
    }),
    () => effect,
    () =>
      Effect.sync(() => {
        failingWorkers.message = undefined;
        silentWorkers.on = false;
      }),
  );

const unavailableWarning = "SQLite reader worker unavailable; reads use the writer";

const notWal = "database uses journal_mode delete, not wal";

it.effect.each([
  {
    failure: "a crash",
    workers: { failWith: "reader start failed" },
    startup: Duration.zero,
    reason: "Database reader failed: reader start failed",
  },
  {
    failure: "a startup timeout",
    workers: { silent: true },
    startup: Duration.seconds(10),
    reason: "Database reader did not open the database within 10000 ms",
  },
])(
  "reads on the writer after $failure until a retry starts the reader again",
  ({ workers, startup, reason }) =>
    withLogLines((lines) =>
      withReaderClient((sql) =>
        Effect.gen(function* () {
          const failed = yield* withWorkers(
            workers,
            Effect.gen(function* () {
              const read = yield* Effect.forkChild(readConnection(sql), {
                startImmediately: true,
              });
              yield* TestClock.adjust(startup);
              return yield* Fiber.join(read);
            }),
          );
          assert.deepEqual(failed, { count: 1, connection: ["writer"] });
          const startedBefore = startedWorkers.length;
          assert.deepEqual(yield* readConnection(sql), { count: 1, connection: ["writer"] });
          assert.equal(startedWorkers.length, startedBefore);
          assert.deepEqual(yield* Queue.take(lines), ["Warn", unavailableWarning, { reason }]);

          yield* TestClock.adjust("1 second");
          assert.equal(startedWorkers.length, startedBefore + 1);
          assert.deepEqual(yield* Queue.take(lines), [
            "Info",
            "SQLite reader worker available again; reads use the reader workers",
          ]);
          assert.deepEqual(yield* readConnection(sql), { count: 1, connection: ["reader"] });
          assert.equal(Queue.sizeUnsafe(lines), 0);
        }),
      ),
    ),
);

it.effect("backs off a reader that never starts without logging each retry", () =>
  withLogLines((lines) =>
    withReaderClient((sql) =>
      withWorkers(
        { silent: true },
        Effect.gen(function* () {
          const read = yield* Effect.forkChild(readConnection(sql), { startImmediately: true });
          yield* TestClock.adjust("10 seconds");
          assert.deepEqual(yield* Fiber.join(read), { count: 1, connection: ["writer"] });

          const startedBefore = startedWorkers.length;
          // Each retry waits 10 s for startup; the gaps between them double from 1 s up to a minute.
          yield* TestClock.adjust("10 minutes");
          assert.equal(startedWorkers.length - startedBefore, 12);
          assert.equal(Queue.sizeUnsafe(lines), 1);
        }),
      ),
    ),
  ),
);

it.effect.each([
  { phase: "the retry waits", beforeClose: Duration.zero, retries: 0 },
  { phase: "a retried reader starts", beforeClose: Duration.seconds(1), retries: 1 },
])("stops retrying the reader when the client closes while $phase", ({ beforeClose, retries }) =>
  withWorkers(
    { silent: true },
    Effect.gen(function* () {
      const startedAtClose = yield* withReaderClient((sql) =>
        Effect.gen(function* () {
          const read = yield* Effect.forkChild(readConnection(sql), { startImmediately: true });
          yield* TestClock.adjust("10 seconds");
          assert.deepEqual(yield* Fiber.join(read), { count: 1, connection: ["writer"] });

          const startedBefore = startedWorkers.length;
          yield* TestClock.adjust(beforeClose);
          assert.equal(startedWorkers.length - startedBefore, retries);
          return startedWorkers.length;
        }),
      );
      yield* TestClock.adjust("10 minutes");
      assert.equal(startedWorkers.length, startedAtClose);
    }),
  ),
);

it.effect.each([
  {
    when: "the database is not in WAL mode",
    journalMode: "DELETE",
    workers: {},
    starts: 1,
    logged: [["Warn", unavailableWarning, { reason: notWal }]],
  },
  {
    when: "a retry finds the database out of WAL mode",
    journalMode: "WAL",
    workers: { failWith: "reader start failed" },
    starts: 2,
    logged: [
      ["Warn", unavailableWarning, { reason: "Database reader failed: reader start failed" }],
      [
        "Info",
        "SQLite reader worker retries stopped permanently; reads use the writer",
        { reason: notWal },
      ],
    ],
  },
])(
  "keeps readers off without further retries when $when",
  ({ journalMode, workers, starts, logged }) =>
    withLogLines((lines) =>
      withFileClient((sql) =>
        Effect.gen(function* () {
          yield* sql.unsafe(`PRAGMA journal_mode = ${journalMode}`);
          yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
          yield* sql`INSERT INTO entries VALUES ('kept')`;
          const startedBefore = startedWorkers.length;

          const failed = yield* withWorkers(workers, readConnection(sql));
          assert.deepEqual(failed, { count: 1, connection: ["writer"] });
          yield* sql`PRAGMA journal_mode = DELETE`;
          yield* TestClock.adjust("1 second");
          yield* Effect.promise(() => workerExits.get(startedWorkers.at(-1)!)!);
          yield* TestClock.adjust("1 hour");
          assert.deepEqual(yield* readConnection(sql), { count: 1, connection: ["writer"] });
          assert.equal(startedWorkers.length, startedBefore + starts);
          assert.deepEqual(yield* Queue.clear(lines), logged);
        }),
      ),
    ),
);

it.effect("fails with a typed SqlError when the database file is not SQLite", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-notadb-" });
    const filename = path.join(directory, "state.sqlite");
    yield* fs.writeFileString(filename, "not a db\n");

    const exit = yield* Layer.build(SqliteClient.layer({ filename, writerWorker: true })).pipe(
      Effect.exit,
    );

    assert.isTrue(Exit.isFailure(exit));
    if (Exit.isFailure(exit)) assert.isTrue(SqlError.isSqlError(Cause.squash(exit.cause)));
    if (Exit.isFailure(exit)) assert.isFalse(Cause.hasDies(exit.cause));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("finishes masked database cleanup after its caller is interrupted", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE cleanup_writes(value INTEGER PRIMARY KEY)`;
    const entered = yield* Deferred.make<void>();
    const work = yield* Effect.forkChild(
      Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() =>
          Effect.gen(function* () {
            yield* sql`INSERT INTO cleanup_writes VALUES (1)`;
            yield* sql.withTransaction(sql`INSERT INTO cleanup_writes VALUES (2)`);
          }),
        ),
      ),
      { startImmediately: true },
    );
    yield* Deferred.await(entered);
    yield* Fiber.interrupt(work);
    assert.deepEqual(yield* sql`SELECT value FROM cleanup_writes ORDER BY value`.values, [
      [1],
      [2],
    ]);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

// oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a zero-delay macrotask boundary that lets the worker's queued messages land, not a wait for time
const eventLoopTurn = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));

it.effect.each([
  { reservation: false, masked: false },
  { reservation: false, masked: true },
  { reservation: true, masked: false },
  { reservation: true, masked: true },
])(
  "preserves caller cancellation while waiting (reservation=$reservation, masked=$masked)",
  ({ reservation, masked }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE entries(value INTEGER)`;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* Effect.forkChild(
        sql.withTransaction(
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
        ),
        { startImmediately: true },
      );
      yield* Deferred.await(held);
      const entered = yield* Deferred.make<void>();
      const body = sql`INSERT INTO entries VALUES (1)`.pipe(
        Effect.andThen(Deferred.succeed(entered, undefined)),
      );
      const acquire = reservation
        ? Effect.scoped(
            Effect.gen(function* () {
              const connection = yield* sql.reserve;
              yield* connection.executeUnprepared("INSERT INTO entries VALUES (1)", [], undefined);
              yield* Deferred.succeed(entered, undefined);
            }),
          )
        : sql.withTransaction(body);
      const waiter = yield* Effect.forkChild(masked ? Effect.uninterruptible(acquire) : acquire, {
        startImmediately: true,
      });
      const cancelled = yield* Effect.forkChild(Fiber.interrupt(waiter), {
        startImmediately: true,
      });
      yield* Effect.gen(function* () {
        yield* eventLoopTurn;
        assert.equal(cancelled.pollUnsafe() !== undefined, !masked);
        assert.isFalse(yield* Deferred.isDone(entered));
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      yield* Fiber.join(holder);
      yield* Fiber.join(cancelled);
      assert.equal(yield* Deferred.isDone(entered), masked);
      yield* sql.withTransaction(sql`INSERT INTO entries VALUES (2)`);
      assert.deepEqual(
        yield* sql`SELECT value FROM entries ORDER BY value`.values,
        masked ? [[1], [2]] : [[2]],
      );
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("keeps writes moving while an outside reader pins the WAL, then trims the WAL", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-pinned-wal-" });
    const filename = path.join(directory, "state.sqlite");
    // Stands in for `sqlite3 statev2.sqlite` or a backup script reading the database.
    const outside = yield* Effect.acquireRelease(
      Effect.sync(() => new NodeSqlite.DatabaseSync(filename)),
      (db) =>
        Effect.sync(() => {
          if (db.isTransaction) db.exec("COMMIT");
          db.close();
        }),
    );
    outside.exec("PRAGMA journal_mode = WAL; CREATE TABLE blobs(data BLOB NOT NULL)");
    const walSize = fs.stat(`${filename}-wal`).pipe(
      Effect.map((info) => Number(info.size)),
      Effect.orDie,
    );
    const limit = 8 * 1024 * 1024;
    const payload = new Uint8Array(1024 * 1024).fill(7);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.unsafe(`PRAGMA journal_size_limit = ${limit}`);
      yield* sql`INSERT INTO blobs VALUES (${payload})`;
      outside.exec("BEGIN");
      outside.prepare("SELECT COUNT(*) FROM blobs").get();
      for (let write = 0; write < 24; write++) yield* sql`INSERT INTO blobs VALUES (${payload})`;
      assert.isAbove(yield* walSize, limit);
      outside.exec("COMMIT");
      const checkpointer = checkpointWorkers.at(-1)!;
      const caughtUp = Effect.callback<void>((resume) => {
        const onMessage = (message: { type?: unknown; log?: unknown; checkpointed?: unknown }) => {
          if (
            message?.type === "checked" &&
            typeof message.log === "number" &&
            message.log > 0 &&
            message.log === message.checkpointed
          ) {
            resume(Effect.void);
          }
        };
        checkpointer.on("message", onMessage);
        checkpointer.ref();
        return Effect.sync(() => {
          checkpointer.off("message", onMessage);
          checkpointer.unref();
        });
      });
      // The worker checkpoints the released frames; the next write restarts the WAL at the limit.
      yield* Effect.all([caughtUp, sql`DELETE FROM blobs WHERE rowid = 1`], { concurrency: 2 });
      yield* sql`DELETE FROM blobs WHERE rowid = 2`;
      assert.isAtMost(yield* walSize, limit);
      assert.deepEqual(yield* sql`SELECT COUNT(*) FROM blobs`.values, [[23]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([false, true])(
  "only drains small positive incremental_vacuum batches (writerWorker=%s)",
  (writerWorker) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-inc-vacuum-" });
      const filename = writerWorker ? path.join(directory, "state.sqlite") : ":memory:";
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA auto_vacuum = INCREMENTAL`;
        yield* sql`VACUUM`;
        yield* sql`CREATE TABLE discarded (value BLOB)`;
        yield* sql`INSERT INTO discarded VALUES (zeroblob(1048576))`;
        yield* sql`DROP TABLE discarded`;
        const freelist = sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`.pipe(
          Effect.map((rows) => rows[0]?.freelist_count ?? 0),
        );
        const before = yield* freelist;
        assert.isAbove(before, 16);

        assert.lengthOf(yield* sql`PRAGMA incremental_vacuum(4)`, 4);
        assert.equal(before - (yield* freelist), 4);

        const beforeZero = yield* freelist;
        assert.isEmpty(yield* sql`PRAGMA incremental_vacuum(0)`);
        assert.isAbove(yield* freelist, 0);
        assert.isAtMost(beforeZero - (yield* freelist), 1);

        const beforeOverflow = yield* freelist;
        assert.isEmpty(yield* sql`PRAGMA incremental_vacuum(10000)`);
        assert.isAbove(yield* freelist, 0);
        assert.isAtMost(beforeOverflow - (yield* freelist), 1);
      }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker })));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("allows concurrent reader workers and foreground writes during withoutMemoryMapping", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-mmap-lease-" });
    const filename = path.join(directory, "state.sqlite");
    const windows = yield* HostProcess.isWindows;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
      yield* sql`INSERT INTO entries VALUES ('initial')`;
      const mmapSize = sql<{ readonly mmap_size: number }>`PRAGMA mmap_size`;
      const writerMmap = yield* mmapSize;
      if (windows) {
        assert.deepEqual(writerMmap, [{ mmap_size: 268435456 }]);
      }
      // Pre-open reader slot 0 while keeping slot 1 lazy.
      assert.deepEqual(yield* SqliteClient.readOnly(mmapSize), writerMmap);

      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const lease = yield* SqliteClient.withoutMemoryMapping(
        sql,
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(entered);

      // Concurrent leases serialize on Windows without blocking readers or writes; pass-through elsewhere.
      const secondEntered = yield* Deferred.make<void>();
      const secondRelease = yield* Deferred.make<void>();
      const secondLease = yield* SqliteClient.withoutMemoryMapping(
        sql,
        Deferred.succeed(secondEntered, undefined).pipe(
          Effect.andThen(Deferred.await(secondRelease)),
        ),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Effect.yieldNow;
      assert.equal(yield* Deferred.isDone(secondEntered), !windows);

      const concurrentWork = Effect.gen(function* () {
        const slot0Held = yield* Deferred.make<void>();
        const slot0Release = yield* Deferred.make<void>();
        const slot0 = yield* SqliteClient.readOnly(
          sql.withTransaction(
            mmapSize.pipe(
              Effect.tap(() => Deferred.succeed(slot0Held, undefined)),
              Effect.tap(() => Deferred.await(slot0Release)),
            ),
          ),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(slot0Held);
        // Slot 0 is occupied, so slot 1 opens lazily while mappings are disabled.
        const [slot1Mmap] = yield* Effect.all(
          [
            SqliteClient.readOnly(mmapSize),
            sql.withTransaction(sql`INSERT INTO entries VALUES ('during-lease')`),
          ],
          { concurrency: 2 },
        );
        yield* Deferred.succeed(slot0Release, undefined);
        const slot0Mmap = yield* Fiber.join(slot0);
        return { slot0Mmap, slot1Mmap };
      }).pipe(
        Effect.timeoutOption("2 seconds"),
        Effect.onExit(() => Deferred.succeed(release, undefined)),
      );

      const result = yield* concurrentWork;
      yield* Fiber.join(lease);
      if (result._tag !== "Some") {
        assert.fail("reads and writes must not block on withoutMemoryMapping");
      }
      if (windows) {
        assert.deepEqual(result.value.slot0Mmap, [{ mmap_size: 0 }]);
        assert.deepEqual(result.value.slot1Mmap, [{ mmap_size: 0 }]);
      }

      // Second lease enters once the first completes; interrupting it still restores mappings.
      yield* Deferred.await(secondEntered);
      yield* Fiber.interrupt(secondLease);
      assert.deepEqual(yield* mmapSize, writerMmap);
      assert.deepEqual(yield* SqliteClient.readOnly(mmapSize), writerMmap);
      assert.deepEqual(yield* SqliteClient.readOnly(sql`SELECT name FROM entries ORDER BY rowid`), [
        { name: "initial" },
        { name: "during-lease" },
      ]);
    }).pipe(
      Effect.provide(
        SqliteClient.layer({
          filename,
          readerWorker: true,
          writerWorker: true,
          memoryMap: true,
        }),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.each([
  { label: "non-windows", platform: "linux" as const, memoryMap: true },
  { label: "unmapped", platform: "win32" as const, memoryMap: false },
])("passes through concurrent withoutMemoryMapping leases ($label)", ({ platform, memoryMap }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-mmap-passthrough-" });
    const filename = path.join(directory, "state.sqlite");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      const firstEntered = yield* Deferred.make<void>();
      const firstRelease = yield* Deferred.make<void>();
      const secondEntered = yield* Deferred.make<void>();
      const first = yield* SqliteClient.withoutMemoryMapping(
        sql,
        Deferred.succeed(firstEntered, undefined).pipe(
          Effect.andThen(Deferred.await(firstRelease)),
        ),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(firstEntered);
      const second = yield* SqliteClient.withoutMemoryMapping(
        sql,
        Deferred.succeed(secondEntered, undefined),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      const entered = yield* Deferred.await(secondEntered).pipe(Effect.timeoutOption("1 second"));
      yield* Deferred.succeed(firstRelease, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      assert.equal(entered._tag, "Some");
    }).pipe(
      Effect.provide(
        SqliteClient.layer({
          filename,
          readerWorker: true,
          writerWorker: true,
          memoryMap,
        }),
      ),
      Effect.provideService(HostProcess.Platform, platform),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.each([false, true])(
  "prevents overlapping short reads from starving mapping cleanup and step-1 cancellation (interrupt=%s)",
  (interrupt) =>
    Effect.gen(function* () {
      if (!(yield* HostProcess.isWindows)) return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-mmap-barrier-" });
      const filename = path.join(directory, "state.sqlite");
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
        yield* sql`INSERT INTO entries VALUES ('seed')`;
        const mmapSize = sql<{ readonly mmap_size: number }>`PRAGMA mmap_size`;
        const writerMmap = yield* mmapSize;
        assert.deepEqual(writerMmap, [{ mmap_size: 268435456 }]);
        assert.deepEqual(yield* SqliteClient.readOnly(mmapSize), writerMmap);

        const leaseEntered = yield* Deferred.make<void>();
        const leaseRelease = yield* Deferred.make<void>();
        const lease = yield* SqliteClient.withoutMemoryMapping(
          sql,
          Deferred.succeed(leaseEntered, undefined).pipe(
            Effect.andThen(Deferred.await(leaseRelease)),
          ),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(leaseEntered);

        const readerAHeld = yield* Deferred.make<void>();
        const readerARelease = yield* Deferred.make<void>();
        const readerA = yield* SqliteClient.readOnly(
          sql.withTransaction(
            Deferred.succeed(readerAHeld, undefined).pipe(
              Effect.andThen(Deferred.await(readerARelease)),
            ),
          ),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(readerAHeld);

        const nextLeaseEntered = yield* Deferred.make<void>();
        const nextLeaseRelease = yield* Deferred.make<void>();
        const nextLease = yield* SqliteClient.withoutMemoryMapping(
          sql,
          Deferred.succeed(nextLeaseEntered, undefined).pipe(
            Effect.andThen(Deferred.await(nextLeaseRelease)),
          ),
        ).pipe(Effect.forkChild({ startImmediately: true }));

        const stopLease = interrupt
          ? yield* Fiber.interrupt(lease).pipe(Effect.forkChild({ startImmediately: true }))
          : (yield* Deferred.succeed(leaseRelease, undefined),
            yield* Fiber.join(lease).pipe(Effect.forkChild({ startImmediately: true })));
        yield* eventLoopTurn;

        // A new read arriving after cleanup starts waiting must not jump ahead of take(4).
        const readerBHeld = yield* Deferred.make<void>();
        const readerBRelease = yield* Deferred.make<void>();
        const readerB = yield* SqliteClient.readOnly(
          sql.withTransaction(
            mmapSize.pipe(
              Effect.tap(() => Deferred.succeed(readerBHeld, undefined)),
              Effect.tap(() => Deferred.await(readerBRelease)),
            ),
          ),
        ).pipe(Effect.forkChild({ startImmediately: true }));
        yield* eventLoopTurn;
        const jumpedAhead = yield* Deferred.isDone(readerBHeld);

        // Releasing readerA alone must finish cleanup even while readerBRelease is still unresolved.
        yield* Deferred.succeed(readerARelease, undefined);
        const cleanupResult = yield* Fiber.join(stopLease).pipe(Effect.timeoutOption("2 seconds"));
        yield* Deferred.succeed(readerBRelease, undefined);
        const nextEnteredResult = yield* Deferred.await(nextLeaseEntered).pipe(
          Effect.timeoutOption("2 seconds"),
        );
        yield* Deferred.succeed(nextLeaseRelease, undefined);
        yield* Fiber.join(readerA);
        yield* Fiber.join(nextLease);
        const readerBMmap = yield* Fiber.join(readerB);

        assert.isFalse(jumpedAhead, "new reads must queue behind a waiting mapping switch");
        assert.equal(
          cleanupResult._tag,
          "Some",
          "mapping cleanup must not starve behind new reads",
        );
        assert.equal(nextEnteredResult._tag, "Some", "next lease must enter once cleanup finishes");
        assert.isTrue(readerBMmap[0]?.mmap_size === 0 || readerBMmap[0]?.mmap_size === 268435456);
        assert.deepEqual(yield* mmapSize, writerMmap);

        // Interrupting Step 1 while waiting for readerC must open the gate for queued readerD.
        const readerCHeld = yield* Deferred.make<void>();
        const readerCRelease = yield* Deferred.make<void>();
        const readerC = yield* SqliteClient.readOnly(
          sql.withTransaction(
            Deferred.succeed(readerCHeld, undefined).pipe(
              Effect.andThen(Deferred.await(readerCRelease)),
            ),
          ),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(readerCHeld);

        const cancelledLease = yield* SqliteClient.withoutMemoryMapping(sql, Effect.void).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* eventLoopTurn;

        const readerDHeld = yield* Deferred.make<void>();
        const readerD = yield* SqliteClient.readOnly(
          mmapSize.pipe(Effect.tap(() => Deferred.succeed(readerDHeld, undefined))),
        ).pipe(Effect.forkChild({ startImmediately: true }));
        yield* eventLoopTurn;
        const readerDJumpedAhead = yield* Deferred.isDone(readerDHeld);

        yield* Fiber.interrupt(cancelledLease);
        const readerDResult = yield* Fiber.join(readerD).pipe(Effect.timeoutOption("2 seconds"));
        yield* Deferred.succeed(readerCRelease, undefined);
        yield* Fiber.join(readerC);

        assert.isFalse(readerDJumpedAhead, "new reads must queue behind step-1 mapping switch");
        if (readerDResult._tag !== "Some") {
          assert.fail("interrupting step-1 mapping switch must reopen the gate for queued reads");
        }
        assert.deepEqual(readerDResult.value, writerMmap);
        assert.deepEqual(yield* mmapSize, writerMmap);
      }).pipe(
        Effect.provide(
          SqliteClient.layer({
            filename,
            readerWorker: true,
            writerWorker: true,
            memoryMap: true,
          }),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
