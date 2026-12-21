// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import type * as NodeWorkerThreads from "node:worker_threads";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { BUILD_MIGRATION_HEAD, migrationManifest, runMigrations } from "./Migrations.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const workerHooks = vi.hoisted(() => ({
  workerData: [] as Array<unknown>,
  onConstruct: undefined as ((data: unknown) => void) | undefined,
  onPostMessage: undefined as ((data: unknown, message: unknown) => void) | undefined,
}));
const workerData = workerHooks.workerData;

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  class RecordedWorker extends actual.Worker {
    readonly #recordedData: unknown;
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      const data = args[1]?.workerData;
      workerHooks.onConstruct?.(data);
      super(...args);
      this.#recordedData = data;
      workerHooks.workerData.push(data);
    }
    override postMessage(value: unknown, transferList?: ReadonlyArray<any>) {
      workerHooks.onPostMessage?.(this.#recordedData, value);
      return super.postMessage(value, transferList as never);
    }
  }
  return { ...actual, Worker: RecordedWorker };
});

const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

// Linux names an open, already-deleted file "<path> (deleted)" in /proc/self/fd.
// SQLite names its temp files "etilqs_*" and, without TMPDIR, puts them in
// /var/tmp while os.tmpdir() is /tmp, so match the name, not the directory.
const openDeletedTempFiles = () =>
  NodeFS.readdirSync("/proc/self/fd").flatMap((fd) => {
    try {
      const target = NodeFS.readlinkSync(`/proc/self/fd/${fd}`);
      return target.includes("/etilqs_") && target.endsWith(" (deleted)") ? [target] : [];
    } catch {
      return [];
    }
  });

it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "keeps a write transaction's statement journal off the temp directory",
  () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-temp-"));
    const persistence = SqlitePersistence.layerFromPath(
      NodePath.join(tempDir, "state.sqlite"),
    ).pipe(Layer.provide(NodeServices.layer));

    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE journal_probe(id INTEGER PRIMARY KEY, payload TEXT NOT NULL)`;
      for (let id = 0; id < 64; id++) {
        yield* sql`INSERT INTO journal_probe VALUES (${id}, ${"x".repeat(4096)})`;
      }
      const before = new Set(openDeletedTempFiles());
      const opened = yield* sql.withTransaction(
        Effect.gen(function* () {
          // A multi-row update can fail halfway, so SQLite journals every page
          // it changes, here well past the 64 KiB it holds in memory by default.
          yield* sql`UPDATE journal_probe SET payload = payload || 'y'`;
          return openDeletedTempFiles().filter((target) => !before.has(target));
        }),
      );
      assert.deepEqual(opened, []);
    }).pipe(
      Effect.provide(persistence),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
    );
  },
);

it.effect("drops planner statistics a database already has", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-stats-"));
  const dbPath = NodePath.join(tempDir, "state.sqlite");
  const persistence = () =>
    SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer));

  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE walk_probe(node_id TEXT PRIMARY KEY, parent_node_id TEXT)`;
      yield* sql`INSERT INTO walk_probe VALUES ('node-1', NULL), ('node-2', 'node-1')`;
      yield* sql`ANALYZE walk_probe`;
    }).pipe(Effect.provide(persistence()));

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const stats = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM sqlite_stat1
      `;
      assert.equal(stats[0]?.count, 0);
      // A connection still using the old stats scans the table at each step.
      const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        WITH RECURSIVE retained(node_id) AS (
          SELECT 'node-2'
          UNION
          SELECT parent.parent_node_id FROM walk_probe AS parent
          INNER JOIN retained ON parent.node_id = retained.node_id
        )
        SELECT node_id FROM retained
      `;
      assert.include(
        plan.map((row) => row.detail),
        "SEARCH parent USING INDEX sqlite_autoindex_walk_probe_1 (node_id=?)",
      );
    }).pipe(Effect.provide(persistence()));
  }).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});

it.effect("upgrades an existing database on a read-write worker connection", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-upgrade-"));
  const dbPath = NodePath.join(tempDir, "state.sqlite");

  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL;`;
      yield* runMigrations({ toMigrationInclusive: 81 });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
    const startedBefore = workerData.length;

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        rows.map((row) => [row.migration_id, row.name] as const),
        migrationManifest,
      );
    }).pipe(
      Effect.provide(
        SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer)),
      ),
    );
    assert.isTrue(
      workerData
        .slice(startedBefore)
        .some(
          (options) =>
            typeof options === "object" &&
            options !== null &&
            "filename" in options &&
            options.filename === dbPath &&
            "readOnly" in options &&
            options.readOnly === false &&
            "requireWal" in options &&
            options.requireWal === false,
        ),
    );
  }).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});

it.effect("names a database file that is not SQLite", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-notadb-"));
  const dbPath = NodePath.join(tempDir, "state.sqlite");
  NodeFS.writeFileSync(dbPath, "not a db\n");

  return Effect.gen(function* () {
    const opened = yield* Effect.void.pipe(
      Effect.provide(
        SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer)),
      ),
      Effect.result,
    );

    assert.equal(opened._tag, "Failure");
    if (opened._tag === "Failure") {
      assert.isTrue(SqlError.isSqlError(opened.failure));
      assert.include(opened.failure.message, dbPath);
    }
  }).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});

const ownT3Home = Effect.fn(function* () {
  const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
  // An empty home, so no boot service installed on this machine is read.
  const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  yield* ServerOwnership.acquireServerOwnership(serverRuntimeStatePath).pipe(
    Effect.provide(ProcessRunner.layer),
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(HostProcess.Environment, {}),
  );
});

const migrateTo = (toMigrationInclusive?: number) =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    yield* runMigrations({ toMigrationInclusive }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
    );
  });

const latestRecordedMigrationId = Effect.gen(function* () {
  const { dbPath } = yield* ServerConfig.ServerConfig;
  const rows = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly id: number }>`
      SELECT MAX(migration_id) AS id FROM effect_sql_migrations
    `;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
  return rows[0]?.id;
});

const layerT3Home = ServerConfig.layerTest(process.cwd(), { prefix: "t3-sqlite-cli-" });

it.layer(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer))("layerCliConfig", (it) => {
  it.effect("does not migrate a T3 home a running server owns", () =>
    Effect.gen(function* () {
      const recorded = BUILD_MIGRATION_HEAD - 1;
      yield* migrateTo(recorded);
      yield* ownT3Home();

      const opened = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.result,
      );

      assert.equal(yield* latestRecordedMigrationId, recorded);
      assert.equal(opened._tag, "Failure");
      if (opened._tag === "Failure") {
        assert.instanceOf(opened.failure, SqlitePersistence.ServerOwnsDatabaseError);
      }
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );

  it.effect("rejects a newer schema before changing the journal mode or clearing statistics", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* migrateTo();
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (${BUILD_MIGRATION_HEAD + 1}, 'FutureLayout')`;
        yield* sql`ANALYZE`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

      const before = yield* fs.readFile(dbPath);
      assert.isFalse(yield* fs.exists(`${dbPath}-wal`));
      const startedBefore = workerData.length;
      const failure = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.flip,
      );
      assert.include(failure.message, "FutureLayout");
      expect(workerData.slice(startedBefore)).toEqual([]);
      assert.deepEqual(yield* fs.readFile(dbPath), before);
    }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect.each([
    { name: "layerCliConfig", layer: () => SqlitePersistence.layerCliConfig },
    {
      name: "layerFromPath",
      layer: () =>
        Layer.unwrap(
          Effect.map(ServerConfig.ServerConfig, ({ dbPath }) =>
            SqlitePersistence.layerFromPath(dbPath),
          ),
        ),
    },
  ])(
    "refuses a TOCTOU WAL migration committed after precheck without checkpointing ($name)",
    ({ layer }) =>
      Effect.gen(function* () {
        const { dbPath } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        yield* migrateTo();
        // Start with a compatible WAL on disk before opening.
        const { main, wal } = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`CREATE TABLE IF NOT EXISTS toctou_probe (value TEXT)`;
          const main = yield* fs.readFile(dbPath);
          yield* sql`INSERT INTO toctou_probe VALUES ('before')`;
          return { main, wal: yield* fs.readFile(`${dbPath}-wal`) };
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        yield* fs.writeFile(dbPath, main);
        yield* fs.writeFile(`${dbPath}-wal`, wal);

        let injected = false;
        let mainBefore: Uint8Array | undefined;
        let walBefore: Uint8Array | undefined;
        workerHooks.onConstruct = (data) => {
          if (
            injected ||
            typeof data !== "object" ||
            data === null ||
            !("filename" in data) ||
            data.filename !== dbPath ||
            !("readOnly" in data) ||
            data.readOnly !== false
          ) {
            return;
          }
          injected = true;
          const pin = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
          try {
            pin.exec("PRAGMA busy_timeout = 5000; BEGIN; SELECT 1 FROM sqlite_master LIMIT 1;");
            const external = new NodeSqlite.DatabaseSync(dbPath);
            try {
              external.exec("PRAGMA busy_timeout = 5000;");
              external
                .prepare("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)")
                .run(BUILD_MIGRATION_HEAD + 1, "FutureToctou");
            } finally {
              external.close();
            }
          } finally {
            try {
              pin.exec("ROLLBACK");
            } catch {
              // Ignore if BEGIN did not succeed.
            }
            pin.close();
          }
          mainBefore = NodeFS.readFileSync(dbPath);
          walBefore = NodeFS.readFileSync(`${dbPath}-wal`);
        };

        const failure = yield* Effect.void.pipe(
          Effect.provide(layer()),
          Effect.ensuring(
            Effect.sync(() => {
              workerHooks.onConstruct = undefined;
            }),
          ),
          Effect.flip,
        );
        assert.isTrue(injected);
        assert.equal(failure._tag, "MigrationError");
        if (failure._tag === "MigrationError") assert.equal(failure.kind, "BadState");
        assert.include(failure.message, "FutureToctou");
        assert.isTrue(yield* fs.exists(`${dbPath}-wal`));
        const mainAfter = yield* fs.readFile(dbPath);
        const walAfter = yield* fs.readFile(`${dbPath}-wal`);
        assert.equal(sha256(mainAfter), sha256(mainBefore!));
        assert.deepEqual(mainAfter, mainBefore);
        assert.equal(sha256(walAfter), sha256(walBefore!));
        assert.deepEqual(walAfter, walBefore);
      }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect.each([
    { name: "layerCliConfig", layer: () => SqlitePersistence.layerCliConfig },
    {
      name: "layerFromPath",
      layer: () =>
        Layer.unwrap(
          Effect.map(ServerConfig.ServerConfig, ({ dbPath }) =>
            SqlitePersistence.layerFromPath(dbPath),
          ),
        ),
    },
  ])(
    "refuses a TOCTOU WAL migration committed after initial checkMigrations before sqlite_stat1 cleanup ($name)",
    ({ layer }) =>
      Effect.gen(function* () {
        const { dbPath } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        yield* migrateTo();
        const { main, wal } = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`CREATE TABLE IF NOT EXISTS stat_probe (id INTEGER PRIMARY KEY, value TEXT)`;
          yield* sql`INSERT INTO stat_probe VALUES (1, 'a'), (2, 'b')`;
          yield* sql`ANALYZE stat_probe`;
          yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
          const main = yield* fs.readFile(dbPath);
          yield* sql`INSERT INTO stat_probe VALUES (3, 'c')`;
          return { main, wal: yield* fs.readFile(`${dbPath}-wal`) };
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        yield* fs.writeFile(dbPath, main);
        yield* fs.writeFile(`${dbPath}-wal`, wal);

        let injected = false;
        let mainBefore: Uint8Array | undefined;
        let walBefore: Uint8Array | undefined;
        workerHooks.onPostMessage = (data, message) => {
          if (
            injected ||
            typeof data !== "object" ||
            data === null ||
            !("filename" in data) ||
            data.filename !== dbPath ||
            !("readOnly" in data) ||
            data.readOnly !== false ||
            typeof message !== "object" ||
            message === null ||
            !("sql" in message) ||
            typeof message.sql !== "string" ||
            !message.sql.includes("sqlite_stat1")
          ) {
            return;
          }
          injected = true;
          const pin = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
          try {
            pin.exec("PRAGMA busy_timeout = 5000; BEGIN; SELECT 1 FROM sqlite_master LIMIT 1;");
            const external = new NodeSqlite.DatabaseSync(dbPath);
            try {
              external.exec("PRAGMA busy_timeout = 5000;");
              external
                .prepare("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)")
                .run(BUILD_MIGRATION_HEAD + 1, "FutureBeforeStatCleanup");
            } finally {
              external.close();
            }
          } finally {
            try {
              pin.exec("ROLLBACK");
            } catch {
              // Ignore if BEGIN did not succeed.
            }
            pin.close();
          }
          mainBefore = NodeFS.readFileSync(dbPath);
          walBefore = NodeFS.readFileSync(`${dbPath}-wal`);
        };

        const failure = yield* Effect.void.pipe(
          Effect.provide(layer()),
          Effect.ensuring(
            Effect.sync(() => {
              workerHooks.onPostMessage = undefined;
            }),
          ),
          Effect.flip,
        );
        assert.isTrue(injected);
        assert.equal(failure._tag, "MigrationError");
        if (failure._tag === "MigrationError") assert.equal(failure.kind, "BadState");
        assert.include(failure.message, "FutureBeforeStatCleanup");
        assert.isTrue(yield* fs.exists(`${dbPath}-wal`));
        const mainAfter = yield* fs.readFile(dbPath);
        const walAfter = yield* fs.readFile(`${dbPath}-wal`);
        assert.equal(sha256(mainAfter), sha256(mainBefore!));
        assert.deepEqual(mainAfter, mainBefore);
        assert.equal(sha256(walAfter), sha256(walBefore!));
        assert.deepEqual(walAfter, walBefore);
        // Verify sqlite_stat1 was not cleared.
        const statCount = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM sqlite_stat1
          `;
          return rows[0]?.count ?? 0;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));
        assert.isAbove(statCount, 0);
      }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect.each([
    {
      name: "layerCliConfig without stat1",
      withStat1: false,
      layer: () => SqlitePersistence.layerCliConfig,
    },
    {
      name: "layerFromPath without stat1",
      withStat1: false,
      layer: () =>
        Layer.unwrap(
          Effect.map(ServerConfig.ServerConfig, ({ dbPath }) =>
            SqlitePersistence.layerFromPath(dbPath),
          ),
        ),
    },
    {
      name: "layerCliConfig with stat1",
      withStat1: true,
      layer: () => SqlitePersistence.layerCliConfig,
    },
  ])(
    "holds a write lock during final checkMigrations in makeLayerSetup ($name)",
    ({ withStat1, layer }) =>
      Effect.gen(function* () {
        const { dbPath } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        yield* migrateTo();
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`CREATE TABLE IF NOT EXISTS final_probe (id INTEGER PRIMARY KEY)`;
          yield* sql`INSERT INTO final_probe VALUES (1)`;
          if (withStat1) yield* sql`ANALYZE final_probe`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

        let migrationReads = 0;
        let concurrentWriteBlocked = false;
        let attemptedWrite = false;
        workerHooks.onPostMessage = (data, message) => {
          if (
            typeof data !== "object" ||
            data === null ||
            !("filename" in data) ||
            data.filename !== dbPath ||
            !("readOnly" in data) ||
            data.readOnly !== false ||
            typeof message !== "object" ||
            message === null ||
            !("sql" in message) ||
            typeof message.sql !== "string" ||
            !message.sql.includes("FROM effect_sql_migrations")
          ) {
            return;
          }
          migrationReads += 1;
          // The 2nd read in makeLayerSetup is the final check inside BEGIN IMMEDIATE.
          if (migrationReads !== 2 || attemptedWrite) return;
          attemptedWrite = true;
          const external = new NodeSqlite.DatabaseSync(dbPath);
          try {
            external.exec("PRAGMA busy_timeout = 0;");
            external
              .prepare("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)")
              .run(BUILD_MIGRATION_HEAD + 1, "FutureFinalRace");
          } catch (error) {
            if (error instanceof Error && error.message.includes("locked")) {
              concurrentWriteBlocked = true;
            }
          } finally {
            external.close();
          }
        };

        yield* Effect.void.pipe(
          Effect.provide(layer()),
          Effect.ensuring(
            Effect.sync(() => {
              workerHooks.onPostMessage = undefined;
            }),
          ),
        );
        assert.isTrue(attemptedWrite);
        assert.isTrue(concurrentWriteBlocked);
        assert.equal(migrationReads, 2);
        assert.isTrue(yield* fs.exists(dbPath));
      }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect.each([
    { name: "layerCliConfig", layer: () => SqlitePersistence.layerCliConfig },
    {
      name: "layerFromPath",
      layer: () =>
        Layer.unwrap(
          Effect.map(ServerConfig.ServerConfig, ({ dbPath }) =>
            SqlitePersistence.layerFromPath(dbPath),
          ),
        ),
    },
  ])(
    "refuses a TOCTOU migration on a DELETE-mode database before switching journal_mode to WAL ($name)",
    ({ layer }) =>
      Effect.gen(function* () {
        const { dbPath } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        yield* migrateTo();
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA journal_mode = DELETE`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        assert.isFalse(yield* fs.exists(`${dbPath}-wal`));

        let injected = false;
        let mainBefore: Uint8Array | undefined;
        workerHooks.onPostMessage = (data, message) => {
          if (
            injected ||
            typeof data !== "object" ||
            data === null ||
            !("filename" in data) ||
            data.filename !== dbPath ||
            !("readOnly" in data) ||
            data.readOnly !== false ||
            typeof message !== "object" ||
            message === null ||
            !("sql" in message) ||
            typeof message.sql !== "string" ||
            (!message.sql.includes("locking_mode = EXCLUSIVE") &&
              !message.sql.includes("journal_mode = WAL"))
          ) {
            return;
          }
          injected = true;
          const external = new NodeSqlite.DatabaseSync(dbPath);
          try {
            external.exec("PRAGMA busy_timeout = 5000;");
            external
              .prepare("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)")
              .run(BUILD_MIGRATION_HEAD + 1, "FutureDeleteMode");
          } finally {
            external.close();
          }
          mainBefore = NodeFS.readFileSync(dbPath);
        };

        const failure = yield* Effect.void.pipe(
          Effect.provide(layer()),
          Effect.ensuring(
            Effect.sync(() => {
              workerHooks.onPostMessage = undefined;
            }),
          ),
          Effect.flip,
        );
        assert.isTrue(injected);
        assert.equal(failure._tag, "MigrationError");
        if (failure._tag === "MigrationError") assert.equal(failure.kind, "BadState");
        assert.include(failure.message, "FutureDeleteMode");
        assert.isFalse(yield* fs.exists(`${dbPath}-wal`));
        const mainAfter = yield* fs.readFile(dbPath);
        assert.equal(sha256(mainAfter), sha256(mainBefore!));
        assert.deepEqual(mainAfter, mainBefore);
        const mode = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ readonly journal_mode: string }>`PRAGMA journal_mode`;
          return rows[0]?.journal_mode?.toLowerCase();
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));
        assert.equal(mode, "delete");
      }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect.each([
    {
      name: "new path / layerCliConfig",
      precreateEmpty: false,
      layer: () => SqlitePersistence.layerCliConfig,
    },
    {
      name: "new path / layerFromPath",
      precreateEmpty: false,
      layer: () =>
        Layer.unwrap(
          Effect.map(ServerConfig.ServerConfig, ({ dbPath }) =>
            SqlitePersistence.layerFromPath(dbPath),
          ),
        ),
    },
    {
      name: "existing empty DELETE DB / layerCliConfig",
      precreateEmpty: true,
      layer: () => SqlitePersistence.layerCliConfig,
    },
    {
      name: "existing empty DELETE DB / layerFromPath",
      precreateEmpty: true,
      layer: () =>
        Layer.unwrap(
          Effect.map(ServerConfig.ServerConfig, ({ dbPath }) =>
            SqlitePersistence.layerFromPath(dbPath),
          ),
        ),
    },
  ])(
    "refuses a TOCTOU 1-112 migration on an empty database before switching pragmas ($name)",
    ({ precreateEmpty, layer }) =>
      Effect.gen(function* () {
        const { dbPath } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(NodePath.dirname(dbPath), { recursive: true });
        if (precreateEmpty) {
          const seed = new NodeSqlite.DatabaseSync(dbPath);
          try {
            seed.exec("PRAGMA journal_mode = DELETE; VACUUM;");
          } finally {
            seed.close();
          }
        }
        assert.isFalse(yield* fs.exists(`${dbPath}-wal`));

        let injected = false;
        let mainBefore: Uint8Array | undefined;
        workerHooks.onPostMessage = (data, message) => {
          if (
            injected ||
            typeof data !== "object" ||
            data === null ||
            !("filename" in data) ||
            data.filename !== dbPath ||
            !("readOnly" in data) ||
            data.readOnly !== false ||
            typeof message !== "object" ||
            message === null ||
            !("sql" in message) ||
            typeof message.sql !== "string" ||
            (!message.sql.includes("locking_mode = EXCLUSIVE") &&
              !message.sql.includes("auto_vacuum = INCREMENTAL"))
          ) {
            return;
          }
          injected = true;
          const external = new NodeSqlite.DatabaseSync(dbPath);
          try {
            external.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = DELETE;");
            external.exec(
              `CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT);
               INSERT INTO effect_sql_migrations (migration_id, name) VALUES (1, 'Initial'), (${BUILD_MIGRATION_HEAD + 1}, 'FutureEmptyRace');`,
            );
          } finally {
            external.close();
          }
          mainBefore = NodeFS.readFileSync(dbPath);
        };

        const failure = yield* Effect.void.pipe(
          Effect.provide(layer()),
          Effect.ensuring(
            Effect.sync(() => {
              workerHooks.onPostMessage = undefined;
            }),
          ),
          Effect.flip,
        );
        assert.isTrue(injected);
        assert.equal(failure._tag, "MigrationError");
        if (failure._tag === "MigrationError") assert.equal(failure.kind, "BadState");
        assert.include(failure.message, "FutureEmptyRace");
        assert.isFalse(yield* fs.exists(`${dbPath}-wal`));
        const mainAfter = yield* fs.readFile(dbPath);
        assert.equal(sha256(mainAfter), sha256(mainBefore!));
        assert.deepEqual(mainAfter, mainBefore);
        const mode = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ readonly journal_mode: string }>`PRAGMA journal_mode`;
          return rows[0]?.journal_mode?.toLowerCase();
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));
        assert.equal(mode, "delete");
      }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect("refuses layerConfig when legacy state.sqlite is missing with a non-empty WAL", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const legacyPath = NodePath.join(NodePath.dirname(dbPath), "state.sqlite");
      yield* fs.makeDirectory(NodePath.dirname(dbPath), { recursive: true });
      const legacyWal = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* sql`CREATE TABLE legacy_probe (value TEXT)`;
        yield* sql`INSERT INTO legacy_probe VALUES ('committed-in-wal')`;
        return yield* fs.readFile(`${legacyPath}-wal`);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: legacyPath })));
      yield* fs.remove(legacyPath, { force: true });
      yield* fs.writeFile(`${legacyPath}-wal`, legacyWal);

      const failure = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerConfig),
        Effect.flip,
      );
      assert.equal(failure._tag, "MigrationError");
      if (failure._tag === "MigrationError") assert.equal(failure.kind, "Failed");
      assert.include(failure.message, "write-ahead log");
      assert.isFalse(yield* fs.exists(dbPath));
      assert.deepEqual(yield* fs.readFile(`${legacyPath}-wal`), legacyWal);
    }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect("refuses a migration committed only in the WAL without checkpointing it", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* migrateTo();
      // Save a crash snapshot before closing the last connection checkpoints the WAL.
      const { main, wal } = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL`;
        const main = yield* fs.readFile(dbPath);
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (${BUILD_MIGRATION_HEAD + 1}, 'FutureInWal')`;
        return { main, wal: yield* fs.readFile(`${dbPath}-wal`) };
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      yield* fs.writeFile(dbPath, main);
      yield* fs.writeFile(`${dbPath}-wal`, wal);

      const startedBefore = workerData.length;
      const failure = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.flip,
      );
      assert.include(failure.message, "FutureInWal");
      expect(workerData.slice(startedBefore)).not.toContainEqual(
        expect.objectContaining({ filename: dbPath, readOnly: false }),
      );
      assert.deepEqual(yield* fs.readFile(dbPath), main);
      assert.deepEqual(yield* fs.readFile(`${dbPath}-wal`), wal);
    }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect("refuses to create a new database when a non-empty WAL is left behind", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const orphanWal = new TextEncoder().encode("non-empty-orphan-wal");
      yield* fs.writeFile(`${dbPath}-wal`, orphanWal);

      const failure = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.flip,
      );
      assert.equal(failure._tag, "MigrationError");
      if (failure._tag === "MigrationError") assert.equal(failure.kind, "Failed");
      assert.include(failure.message, "write-ahead log");
      assert.isFalse(yield* fs.exists(dbPath));
      assert.deepEqual(yield* fs.readFile(`${dbPath}-wal`), orphanWal);
    }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect("refuses to create a new database over a dangling symlink", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const target = `${dbPath}.missing-target`;
      yield* fs.makeDirectory(NodePath.dirname(dbPath), { recursive: true });
      NodeFS.symlinkSync(
        target,
        dbPath,
        HostProcess.Platform.defaultValue() === "win32" ? "junction" : undefined,
      );

      const failure = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.flip,
      );
      assert.equal(failure._tag, "MigrationError");
      if (failure._tag === "MigrationError") assert.equal(failure.kind, "Failed");
      assert.include(failure.message, "points to a missing file");
      assert.isFalse(yield* fs.exists(target));
    }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect("opens a current T3 home while a running server owns it", () =>
    Effect.gen(function* () {
      yield* migrateTo();
      yield* ownT3Home();

      yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerCliConfig));
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );
});
