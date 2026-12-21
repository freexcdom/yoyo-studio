// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import * as DatabaseMaintenance from "./DatabaseMaintenance.ts";
import { BUILD_MIGRATION_HEAD } from "./Migrations.ts";
import * as Sqlite from "./Sqlite.ts";

const clientHooks = vi.hoisted(() => ({
  onLayer: undefined as ((config: NodeSqliteClient.SqliteClientConfig) => void) | undefined,
}));

vi.mock("@t3tools/shared/nodeSqliteClient", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeSqliteClient>();
  return {
    ...actual,
    layer: (config: NodeSqliteClient.SqliteClientConfig) => {
      clientHooks.onLayer?.(config);
      return actual.layer(config);
    },
  };
});

const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

it.layer(DatabaseMaintenance.layer.pipe(Layer.provideMerge(NodeServices.layer)))(
  "DatabaseMaintenance",
  (it) => {
    it.effect("reports an unreadable database as an inspection failure", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const dbPath = path.join(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-inspect-" }),
          "statev2.sqlite",
        );
        yield* fs.writeFileString(dbPath, "not a database");
        const failure = yield* Effect.flip(maintenance.inspect(dbPath));
        assert.equal(failure._tag, "DatabaseInspectError");
      }),
    );

    it.effect("reports and deletes only the database from before 0.1.0", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const userdata = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-" });
        const dbPath = path.join(userdata, "statev2.sqlite");
        const legacy = path.join(userdata, "state.sqlite");
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY)`;
          yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY)`;
          yield* sql`CREATE TABLE retained_data (value TEXT)`;
          yield* sql`INSERT INTO retained_data VALUES ('keep')`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        assert.isNull((yield* maintenance.inspect(dbPath)).legacyDatabaseBytes);

        const openLegacy = NodeSqliteClient.layer({ filename: legacy });
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`CREATE TABLE v1_data (value TEXT)`;
          yield* sql`INSERT INTO v1_data VALUES ('rollback')`;
          yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, deleted_at TEXT)`;
          yield* sql`CREATE TABLE projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
          yield* sql`INSERT INTO projection_projects VALUES ('legacy-project', NULL)`;
          yield* sql`INSERT INTO projection_threads VALUES ('legacy-thread', NULL), ('deleted-thread', '2026-10-01')`;
        }).pipe(Effect.provide(openLegacy));
        assert.isAbove((yield* maintenance.inspect(dbPath)).legacyDatabaseBytes ?? 0, 0);

        assert.deepEqual((yield* maintenance.inspect(dbPath)).legacyOnlyRecords, {
          projects: 1,
          threads: 1,
        });
        const missing = yield* Effect.flip(maintenance.removeLegacyDatabase(dbPath));
        assert.equal(missing._tag, "LegacyDatabaseHasUnmigratedRecordsError");
        assert.isTrue(yield* fs.exists(legacy));

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO projection_projects VALUES ('legacy-project')`;
          yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('legacy-thread')`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        assert.deepEqual((yield* maintenance.inspect(dbPath)).legacyOnlyRecords, {
          projects: 0,
          threads: 0,
        });

        const refused = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`SELECT value FROM v1_data`;
          const failure = yield* Effect.flip(maintenance.removeLegacyDatabase(dbPath));
          assert.deepEqual(yield* sql`SELECT value FROM v1_data`, [{ value: "rollback" }]);
          return failure;
        }).pipe(Effect.provide(openLegacy));
        assert.equal(refused._tag, "DatabaseInUseError");
        assert.isTrue(yield* fs.exists(legacy));

        yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (service) =>
          service.removeLegacyDatabase(dbPath),
        ).pipe(
          Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            rename: (from, to) =>
              Effect.gen(function* () {
                if (from === legacy) {
                  yield* Effect.gen(function* () {
                    const sql = yield* SqlClient.SqlClient;
                    yield* sql`PRAGMA busy_timeout = 0`;
                    yield* sql`BEGIN EXCLUSIVE`;
                    yield* sql`COMMIT`;
                  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: legacy })));
                  // Create residual SHM after the probe closes so only Doctor can remove it.
                  yield* fs.writeFileString(`${legacy}-shm`, "leftover SHM");
                }
                yield* fs.rename(from, to);
              }),
          }),
        );
        assert.isFalse(yield* fs.exists(legacy));
        assert.isFalse(yield* fs.exists(`${legacy}-wal`));
        assert.isFalse(yield* fs.exists(`${legacy}-shm`));
        assert.isTrue(yield* fs.exists(dbPath));
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(yield* sql`SELECT value FROM retained_data`, [{ value: "keep" }]);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));
        assert.isNull((yield* maintenance.inspect(dbPath)).legacyDatabaseBytes);
      }),
    );

    it.effect("runs a repair requested from Settings once and keeps its failure for Settings", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-requested-reclaim-" });
        const dbPath = path.join(baseDir, "userdata", "statev2.sqlite");
        const files = DatabaseMaintenance.reclaimFiles(path, dbPath);
        yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
        const autoVacuum = Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`,
        ).pipe(
          Effect.map((rows) => rows[0]?.auto_vacuum),
          Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })),
        );
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA auto_vacuum = NONE`;
          yield* sql`VACUUM`;
          yield* sql`CREATE TABLE retained_data (value TEXT)`;
          yield* sql`INSERT INTO retained_data VALUES ('keep')`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

        // Every server exit runs this; without a request it must leave the database alone.
        yield* DatabaseMaintenance.runRequestedReclaim(dbPath);
        assert.equal(yield* autoVacuum, 0);

        yield* fs.writeFileString(files.request, "");
        yield* fs.writeFileString(files.failure, "an earlier failure");
        yield* DatabaseMaintenance.runRequestedReclaim(dbPath);
        assert.isFalse(yield* fs.exists(files.request));
        assert.isFalse(yield* fs.exists(files.failure));
        assert.equal(yield* autoVacuum, 2);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(yield* sql`SELECT value FROM retained_data`, [{ value: "keep" }]);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));

        // A failed startup also runs this finalizer, even when it refused the database.
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
            VALUES (${BUILD_MIGRATION_HEAD + 1}, 'FutureLayout')`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        const before = yield* fs.readFile(dbPath);
        yield* fs.writeFileString(files.request, "");
        yield* DatabaseMaintenance.runRequestedReclaim(dbPath);
        assert.include(yield* fs.readFileString(files.failure), "FutureLayout");
        assert.deepEqual(yield* fs.readFile(dbPath), before);

        const brokenPath = path.join(baseDir, "broken", "statev2.sqlite");
        const broken = DatabaseMaintenance.reclaimFiles(path, brokenPath);
        yield* fs.makeDirectory(path.dirname(brokenPath));
        yield* fs.writeFileString(brokenPath, "not a database");
        yield* fs.writeFileString(broken.request, "");
        yield* DatabaseMaintenance.runRequestedReclaim(brokenPath);
        assert.isFalse(
          yield* fs.exists(broken.request),
          "a failed repair must not rerun on every exit",
        );
        assert.equal(
          yield* fs.readFileString(broken.failure),
          new DatabaseMaintenance.DatabaseCompactError({ path: brokenPath, cause: null }).message,
        );
      }),
    );

    it.effect(
      "refuses compact and removeLegacyDatabase when main database is missing with a non-empty WAL",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
          const userdata = yield* fs.makeTempDirectoryScoped({ prefix: "t3-orphan-wal-maint-" });
          const dbPath = path.join(userdata, "statev2.sqlite");
          const legacyPath = path.join(userdata, "state.sqlite");
          const v2Wal = new TextEncoder().encode("orphan-v2-wal");
          const legacyWal = new TextEncoder().encode("orphan-legacy-wal");

          yield* fs.writeFile(`${dbPath}-wal`, v2Wal);
          const compactFailure = yield* Effect.flip(maintenance.compact(dbPath));
          assert.equal(compactFailure._tag, "MigrationError");
          if (compactFailure._tag === "MigrationError") assert.equal(compactFailure.kind, "Failed");
          assert.include(compactFailure.message, "write-ahead log");
          assert.deepEqual(yield* fs.readFile(`${dbPath}-wal`), v2Wal);

          yield* fs.writeFile(`${legacyPath}-wal`, legacyWal);
          const removeFailure = yield* Effect.flip(maintenance.removeLegacyDatabase(dbPath));
          assert.equal(removeFailure._tag, "MigrationError");
          if (removeFailure._tag === "MigrationError") assert.equal(removeFailure.kind, "Failed");
          assert.include(removeFailure.message, "write-ahead log");
          assert.deepEqual(yield* fs.readFile(`${legacyPath}-wal`), legacyWal);
        }),
    );

    it.effect(
      "refuses TOCTOU WAL migration between precheck and exclusive lock in compact and removeLegacyDatabase without checkpointing",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
          const userdata = yield* fs.makeTempDirectoryScoped({ prefix: "t3-maint-toctou-" });
          const dbPath = path.join(userdata, "statev2.sqlite");

          const seedWalWithCompatibleData = (targetPath: string) =>
            Effect.gen(function* () {
              yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(targetPath)));
              const { main, wal } = yield* Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                yield* sql`PRAGMA journal_mode = WAL`;
                yield* sql`CREATE TABLE IF NOT EXISTS probe (value TEXT)`;
                yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
                const main = yield* fs.readFile(targetPath);
                yield* sql`INSERT INTO probe VALUES ('compatible')`;
                return { main, wal: yield* fs.readFile(`${targetPath}-wal`) };
              }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: targetPath })));
              yield* fs.writeFile(targetPath, main);
              yield* fs.writeFile(`${targetPath}-wal`, wal);
            });

          const injectFutureWalMigration = (targetPath: string, name: string) => {
            const pin = new NodeSqlite.DatabaseSync(targetPath, { readOnly: true });
            try {
              pin.exec("PRAGMA busy_timeout = 5000; BEGIN; SELECT 1 FROM sqlite_master LIMIT 1;");
              const external = new NodeSqlite.DatabaseSync(targetPath);
              try {
                external.exec("PRAGMA busy_timeout = 5000;");
                external
                  .prepare("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)")
                  .run(BUILD_MIGRATION_HEAD + 1, name);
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
            return {
              mainBefore: NodeFS.readFileSync(targetPath),
              walBefore: NodeFS.readFileSync(`${targetPath}-wal`),
            };
          };

          // 1. compact TOCTOU
          yield* seedWalWithCompatibleData(dbPath);
          let compactInjected = false;
          let compactBefore: { mainBefore: Uint8Array; walBefore: Uint8Array } | undefined;
          clientHooks.onLayer = (config) => {
            if (compactInjected || config.filename !== dbPath || config.readonly === true) return;
            compactInjected = true;
            compactBefore = injectFutureWalMigration(dbPath, "FutureCompactToctou");
          };
          const compactFailure = yield* maintenance.compact(dbPath).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                clientHooks.onLayer = undefined;
              }),
            ),
            Effect.flip,
          );
          assert.isTrue(compactInjected);
          assert.equal(compactFailure._tag, "MigrationError");
          if (compactFailure._tag === "MigrationError") {
            assert.equal(compactFailure.kind, "BadState");
          }
          assert.include(compactFailure.message, "FutureCompactToctou");
          assert.isTrue(yield* fs.exists(`${dbPath}-wal`));
          const compactMainAfter = yield* fs.readFile(dbPath);
          const compactWalAfter = yield* fs.readFile(`${dbPath}-wal`);
          assert.equal(sha256(compactMainAfter), sha256(compactBefore!.mainBefore));
          assert.deepEqual(compactMainAfter, compactBefore!.mainBefore);
          assert.equal(sha256(compactWalAfter), sha256(compactBefore!.walBefore));
          assert.deepEqual(compactWalAfter, compactBefore!.walBefore);

          // 2. removeLegacyDatabase TOCTOU
          const db2Path = path.join(userdata, "clean-v2", "statev2.sqlite");
          const legacy2Path = path.join(userdata, "clean-v2", "state.sqlite");
          yield* seedWalWithCompatibleData(db2Path);
          yield* seedWalWithCompatibleData(legacy2Path);
          let legacyInjected = false;
          let legacyBefore: { mainBefore: Uint8Array; walBefore: Uint8Array } | undefined;
          clientHooks.onLayer = (config) => {
            if (legacyInjected || config.filename !== legacy2Path || config.readonly === true) {
              return;
            }
            legacyInjected = true;
            legacyBefore = injectFutureWalMigration(legacy2Path, "FutureLegacyToctou");
          };
          const removeFailure = yield* maintenance.removeLegacyDatabase(db2Path).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                clientHooks.onLayer = undefined;
              }),
            ),
            Effect.flip,
          );
          assert.isTrue(legacyInjected);
          assert.equal(removeFailure._tag, "MigrationError");
          if (removeFailure._tag === "MigrationError") {
            assert.equal(removeFailure.kind, "BadState");
          }
          assert.include(removeFailure.message, "FutureLegacyToctou");
          assert.isTrue(yield* fs.exists(legacy2Path));
          assert.isTrue(yield* fs.exists(`${legacy2Path}-wal`));
          const legacyMainAfter = yield* fs.readFile(legacy2Path);
          const legacyWalAfter = yield* fs.readFile(`${legacy2Path}-wal`);
          assert.equal(sha256(legacyMainAfter), sha256(legacyBefore!.mainBefore));
          assert.deepEqual(legacyMainAfter, legacyBefore!.mainBefore);
          assert.equal(sha256(legacyWalAfter), sha256(legacyBefore!.walBefore));
          assert.deepEqual(legacyWalAfter, legacyBefore!.walBefore);
        }),
    );

    it.effect(
      "refuses TOCTOU WAL migration between first COMMIT and BEGIN EXCLUSIVE without checkpointing",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
          const userdata = yield* fs.makeTempDirectoryScoped({ prefix: "t3-maint-excl-toctou-" });

          const seedWal = (targetPath: string) =>
            Effect.gen(function* () {
              yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(targetPath)));
              const { main, wal } = yield* Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                yield* sql`PRAGMA journal_mode = WAL`;
                yield* sql`CREATE TABLE IF NOT EXISTS probe (value TEXT)`;
                yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
                const main = yield* fs.readFile(targetPath);
                yield* sql`INSERT INTO probe VALUES ('compatible')`;
                return { main, wal: yield* fs.readFile(`${targetPath}-wal`) };
              }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: targetPath })));
              yield* fs.writeFile(targetPath, main);
              yield* fs.writeFile(`${targetPath}-wal`, wal);
            });

          const injectFutureWal = (targetPath: string, name: string) => {
            const pin = new NodeSqlite.DatabaseSync(targetPath, { readOnly: true });
            try {
              pin.exec("PRAGMA busy_timeout = 5000; BEGIN; SELECT 1 FROM sqlite_master LIMIT 1;");
              const external = new NodeSqlite.DatabaseSync(targetPath);
              try {
                external.exec("PRAGMA busy_timeout = 5000;");
                external
                  .prepare("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)")
                  .run(BUILD_MIGRATION_HEAD + 1, name);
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
            return {
              mainBefore: NodeFS.readFileSync(targetPath),
              walBefore: NodeFS.readFileSync(`${targetPath}-wal`),
            };
          };

          const runCase = <A, E, R>(
            targetPath: string,
            migrationName: string,
            op: () => Effect.Effect<A, E, R>,
            targetOccurrence = 1,
          ) =>
            Effect.gen(function* () {
              let seen = 0;
              let injected = false;
              let snapshot: { mainBefore: Uint8Array; walBefore: Uint8Array } | undefined;
              const originalPrepare = NodeSqlite.DatabaseSync.prototype.prepare;
              const spy = vi
                .spyOn(NodeSqlite.DatabaseSync.prototype, "prepare")
                .mockImplementation(function (this: NodeSqlite.DatabaseSync, sqlText: string) {
                  if (!injected && sqlText === "BEGIN EXCLUSIVE") {
                    seen += 1;
                    if (seen === targetOccurrence) {
                      injected = true;
                      spy.mockRestore();
                      snapshot = injectFutureWal(targetPath, migrationName);
                    }
                  }
                  return originalPrepare.call(this, sqlText);
                });
              const result = yield* op().pipe(
                Effect.ensuring(Effect.sync(() => spy.mockRestore())),
                Effect.result,
              );
              assert.isTrue(injected);
              assert.isTrue(yield* fs.exists(`${targetPath}-wal`));
              const mainAfter = yield* fs.readFile(targetPath);
              const walAfter = yield* fs.readFile(`${targetPath}-wal`);
              assert.equal(sha256(mainAfter), sha256(snapshot!.mainBefore));
              assert.deepEqual(mainAfter, snapshot!.mainBefore);
              assert.equal(sha256(walAfter), sha256(snapshot!.walBefore));
              assert.deepEqual(walAfter, snapshot!.walBefore);
              return result;
            });

          // 1. compact
          const db1 = path.join(userdata, "c1", "statev2.sqlite");
          yield* seedWal(db1);
          const r1 = yield* runCase(db1, "FutureCompactExcl", () => maintenance.compact(db1));
          assert.equal(r1._tag, "Failure");
          if (r1._tag === "Failure") {
            assert.equal((r1.failure as { _tag?: string })._tag, "MigrationError");
            assert.include((r1.failure as { message?: string }).message ?? "", "FutureCompactExcl");
          }

          // 2. removeLegacyDatabase (targetOccurrence=2 hits legacy2's BEGIN EXCLUSIVE after db2 locks)
          const db2 = path.join(userdata, "c2", "statev2.sqlite");
          const legacy2 = path.join(userdata, "c2", "state.sqlite");
          yield* seedWal(db2);
          yield* seedWal(legacy2);
          const r2 = yield* runCase(
            legacy2,
            "FutureLegacyExcl",
            () => maintenance.removeLegacyDatabase(db2),
            2,
          );
          assert.equal(r2._tag, "Failure");
          if (r2._tag === "Failure") {
            assert.equal((r2.failure as { _tag?: string })._tag, "MigrationError");
            assert.include((r2.failure as { message?: string }).message ?? "", "FutureLegacyExcl");
          }

          // 3. runRequestedReclaim
          const db3 = path.join(userdata, "c3", "statev2.sqlite");
          yield* seedWal(db3);
          const files3 = DatabaseMaintenance.reclaimFiles(path, db3);
          yield* fs.writeFileString(files3.request, "");
          yield* runCase(db3, "FutureReclaimExcl", () =>
            DatabaseMaintenance.runRequestedReclaim(db3),
          );
          assert.include(yield* fs.readFileString(files3.failure), "FutureReclaimExcl");
        }),
    );

    it.effect(
      "removeLegacyDatabase rejects concurrent writes on Windows and V2 migration upgrades after precheck",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const userdata = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-win-race-" });

          const seedPair = (dirName: string) =>
            Effect.gen(function* () {
              const dir = path.join(userdata, dirName);
              const dbPath = path.join(dir, "statev2.sqlite");
              const legacyPath = path.join(dir, "state.sqlite");
              yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
              yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(legacyPath)));
              yield* Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
                  VALUES ('p1', 'P1', '/tmp/p1', '[]', '2026-01-01', '2026-01-01')`;
              }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: legacyPath })));
              yield* Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
                  VALUES ('p1', 'P1', '/tmp/p1', '[]', '2026-01-01', '2026-01-01')`;
              }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
              return { dbPath, legacyPath };
            });

          // 1. Windows concurrent write of a new unmigrated project after connection close (111 state)
          const pair1 = yield* seedPair("win-new-project");
          let injected1 = false;
          const injectConcurrentProject = () => {
            if (injected1) return;
            injected1 = true;
            const ext = new NodeSqlite.DatabaseSync(pair1.legacyPath);
            try {
              ext.exec(
                "INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES ('concurrent-p2', 'P2', '/tmp/p2', '[]', '2026-01-02', '2026-01-02')",
              );
            } finally {
              ext.close();
            }
          };
          const fail1 = yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(pair1.dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              rename: (from, to) =>
                Effect.gen(function* () {
                  if (from === pair1.legacyPath) injectConcurrentProject();
                  yield* fs.rename(from, to);
                }),
              remove: (target, options) =>
                Effect.gen(function* () {
                  if (target === pair1.legacyPath) injectConcurrentProject();
                  yield* fs.remove(target, options);
                }),
            }),
            Effect.flip,
          );
          assert.isTrue(injected1);
          assert.equal(fail1._tag, "LegacyDatabaseHasUnmigratedRecordsError");
          assert.isTrue(yield* fs.exists(pair1.legacyPath));
          const projects1 = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql<{ readonly project_id: string }>`
              SELECT project_id FROM projection_projects ORDER BY project_id
            `;
          }).pipe(
            Effect.provide(NodeSqliteClient.layer({ filename: pair1.legacyPath, readonly: true })),
          );
          assert.deepEqual(
            projects1.map((row) => row.project_id),
            ["concurrent-p2", "p1"],
          );

          // 2. Windows concurrent upgrade to 112 after connection close
          const pair2 = yield* seedPair("win-upgrade-112");
          let injected2 = false;
          const injectFutureLegacy = () => {
            if (injected2) return;
            injected2 = true;
            const ext = new NodeSqlite.DatabaseSync(pair2.legacyPath);
            try {
              ext
                .prepare("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)")
                .run(BUILD_MIGRATION_HEAD + 1, "FutureWinAfterClose");
            } finally {
              ext.close();
            }
          };
          const fail2 = yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(pair2.dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              rename: (from, to) =>
                Effect.gen(function* () {
                  if (from === pair2.legacyPath) injectFutureLegacy();
                  yield* fs.rename(from, to);
                }),
              remove: (target, options) =>
                Effect.gen(function* () {
                  if (target === pair2.legacyPath) injectFutureLegacy();
                  yield* fs.remove(target, options);
                }),
            }),
            Effect.flip,
          );
          assert.isTrue(injected2);
          assert.equal(fail2._tag, "MigrationError");
          assert.include(fail2.message, "FutureWinAfterClose");
          assert.isTrue(yield* fs.exists(pair2.legacyPath));

          // 3. statev2.sqlite upgraded to 112 after initial precheck
          const pair3 = yield* seedPair("v2-upgrade-112");
          let injected3 = false;
          clientHooks.onLayer = (config) => {
            if (config.filename === pair3.dbPath && config.readonly !== true && !injected3) {
              injected3 = true;
              const ext = new NodeSqlite.DatabaseSync(pair3.dbPath);
              try {
                ext
                  .prepare("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)")
                  .run(BUILD_MIGRATION_HEAD + 1, "FutureV2AfterPrecheck");
              } finally {
                ext.close();
              }
            }
          };
          const fail3 = yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(pair3.dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.ensuring(
              Effect.sync(() => {
                clientHooks.onLayer = undefined;
              }),
            ),
            Effect.flip,
          );
          assert.isTrue(injected3);
          assert.equal(fail3._tag, "MigrationError");
          assert.include(fail3.message, "FutureV2AfterPrecheck");
          assert.isTrue(yield* fs.exists(pair3.legacyPath));
        }),
    );

    it.effect(
      "Windows removeLegacyDatabase never steals a concurrently recreated database's WAL and reports recovery path",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const userdata = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-win-recreate-" });
          const dir = path.join(userdata, "case1");
          const dbPath = path.join(dir, "statev2.sqlite");
          const legacyPath = path.join(dir, "state.sqlite");
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(legacyPath)));

          let recreated = false;
          let stagedPath: string | undefined;
          let recreatedMainBefore: Uint8Array | undefined;
          let recreatedWalBefore: Uint8Array | undefined;
          let walPin: NodeSqlite.DatabaseSync | undefined;

          const failure = yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              rename: (from, to) =>
                Effect.gen(function* () {
                  yield* fs.rename(from, to);
                  if (from === legacyPath && stagedPath === undefined) {
                    stagedPath = to;
                  }
                }),
              exists: (target) =>
                Effect.gen(function* () {
                  if (stagedPath !== undefined && target === legacyPath && !recreated) {
                    recreated = true;
                    const ext = new NodeSqlite.DatabaseSync(legacyPath);
                    try {
                      ext.exec(
                        "PRAGMA journal_mode = WAL; CREATE TABLE recreated_data (val TEXT); INSERT INTO recreated_data VALUES ('new-main');",
                      );
                      // Hold a read-only snapshot so subsequent WAL commit stays uncheckpointed on disk.
                      walPin = new NodeSqlite.DatabaseSync(legacyPath, { readOnly: true });
                      walPin.exec("BEGIN; SELECT 1 FROM recreated_data;");
                      ext.exec("INSERT INTO recreated_data VALUES ('new-in-wal');");
                    } finally {
                      ext.close();
                    }
                    recreatedMainBefore = NodeFS.readFileSync(legacyPath);
                    recreatedWalBefore = NodeFS.readFileSync(`${legacyPath}-wal`);
                  }
                  return yield* fs.exists(target);
                }),
            }),
            Effect.ensuring(
              Effect.sync(() => {
                try {
                  walPin?.exec("ROLLBACK");
                } catch {
                  // ignore
                }
                try {
                  walPin?.close();
                } catch {
                  // ignore
                }
              }),
            ),
            Effect.flip,
          );

          assert.isTrue(recreated);
          assert.isDefined(stagedPath);
          assert.include(failure.message, stagedPath!);
          assert.isTrue(yield* fs.exists(stagedPath!));
          assert.isTrue(yield* fs.exists(legacyPath));
          assert.isTrue(yield* fs.exists(`${legacyPath}-wal`));
          assert.deepEqual(yield* fs.readFile(legacyPath), recreatedMainBefore);
          assert.deepEqual(yield* fs.readFile(`${legacyPath}-wal`), recreatedWalBefore);

          const rows = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql<{ readonly val: string }>`
              SELECT val FROM recreated_data ORDER BY val
            `;
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: legacyPath, readonly: true })));
          assert.deepEqual(
            rows.map((r) => r.val),
            ["new-in-wal", "new-main"],
          );
        }),
    );

    it.effect(
      "Windows removeLegacyDatabase uses non-overwriting rollback and reports recovery path when restore is blocked",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const userdata = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-win-rollback-" });

          const seedPair = (name: string) =>
            Effect.gen(function* () {
              const dir = path.join(userdata, name);
              const dbPath = path.join(dir, "statev2.sqlite");
              const legacyPath = path.join(dir, "state.sqlite");
              yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
              yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(legacyPath)));
              return { dbPath, legacyPath };
            });

          // 1. Re-verification fails AND original path was recreated right before rollback restore.
          const pair1 = yield* seedPair("non-overwrite");
          let stagedPath1: string | undefined;
          let injectedBeforeRename1 = false;
          let recreatedBeforeRestore1 = false;
          const recreateAtOriginal1 = () => {
            if (recreatedBeforeRestore1) return;
            recreatedBeforeRestore1 = true;
            const ext = new NodeSqlite.DatabaseSync(pair1.legacyPath);
            try {
              ext.exec(
                "CREATE TABLE only_recreated (val TEXT); INSERT INTO only_recreated VALUES ('onlyRecreated');",
              );
            } finally {
              ext.close();
            }
          };
          const fail1 = yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(pair1.dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              rename: (from, to) =>
                Effect.gen(function* () {
                  if (from === pair1.legacyPath && !injectedBeforeRename1) {
                    injectedBeforeRename1 = true;
                    stagedPath1 = to;
                    const ext = new NodeSqlite.DatabaseSync(pair1.legacyPath);
                    try {
                      ext.exec(
                        "INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES ('unmigrated-p', 'P', '/tmp/p', '[]', '2026-01-02', '2026-01-02')",
                      );
                    } finally {
                      ext.close();
                    }
                  }
                  if (to === pair1.legacyPath) recreateAtOriginal1();
                  yield* fs.rename(from, to);
                }),
              link: (from, to) =>
                Effect.gen(function* () {
                  if (to === pair1.legacyPath) recreateAtOriginal1();
                  yield* fs.link(from, to);
                }),
            }),
            Effect.flip,
          );
          assert.isTrue(recreatedBeforeRestore1);
          assert.isDefined(stagedPath1);
          assert.include(fail1.message, stagedPath1!);
          assert.isTrue(yield* fs.exists(stagedPath1!));
          const recreatedRows = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql<{ readonly val: string }>`SELECT val FROM only_recreated`;
          }).pipe(
            Effect.provide(NodeSqliteClient.layer({ filename: pair1.legacyPath, readonly: true })),
          );
          assert.deepEqual(recreatedRows, [{ val: "onlyRecreated" }]);

          // 2. Rollback restore fails due to link error -> preserves stagedLegacy and reports recovery path.
          const pair2 = yield* seedPair("restore-blocked");
          let stagedPath2: string | undefined;
          let injectedBeforeRename2 = false;
          let blockedRestore2 = false;
          const missingSource = path.join(userdata, "missing-link-source");
          const fail2 = yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(pair2.dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              rename: (from, to) =>
                Effect.gen(function* () {
                  if (from === pair2.legacyPath && !injectedBeforeRename2) {
                    injectedBeforeRename2 = true;
                    stagedPath2 = to;
                    const ext = new NodeSqlite.DatabaseSync(pair2.legacyPath);
                    try {
                      ext.exec(
                        "INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES ('unmigrated-p2', 'P2', '/tmp/p2', '[]', '2026-01-02', '2026-01-02')",
                      );
                    } finally {
                      ext.close();
                    }
                  }
                  if (to === pair2.legacyPath) {
                    blockedRestore2 = true;
                    yield* fs.link(missingSource, to);
                  }
                  yield* fs.rename(from, to);
                }),
              link: (from, to) =>
                Effect.gen(function* () {
                  if (to === pair2.legacyPath) {
                    blockedRestore2 = true;
                    yield* fs.link(missingSource, to);
                  }
                  yield* fs.link(from, to);
                }),
            }),
            Effect.flip,
          );
          assert.isTrue(blockedRestore2);
          assert.isDefined(stagedPath2);
          assert.include(fail2.message, stagedPath2!);
          assert.isTrue(yield* fs.exists(stagedPath2!));
        }),
    );

    it.effect.each(["linux", "win32"] as const)(
      "removeLegacyDatabase refuses when V2 upgrades to 112 between precheck and exclusive lock (%s)",
      (platform) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const userdata = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-v2-mid-" });
          const dbPath = path.join(userdata, "statev2.sqlite");
          const legacyPath = path.join(userdata, "state.sqlite");
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(legacyPath)));

          let upgradedV2 = false;
          const origPrepare = NodeSqlite.DatabaseSync.prototype.prepare;
          const spy = vi
            .spyOn(NodeSqlite.DatabaseSync.prototype, "prepare")
            .mockImplementation(function (this: NodeSqlite.DatabaseSync, sqlText: string) {
              if (!upgradedV2 && sqlText === "BEGIN EXCLUSIVE") {
                upgradedV2 = true;
                spy.mockRestore();
                const ext = new NodeSqlite.DatabaseSync(dbPath);
                try {
                  ext
                    .prepare("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)")
                    .run(BUILD_MIGRATION_HEAD + 1, "FutureV2MidSnapshot");
                } finally {
                  ext.close();
                }
              }
              return origPrepare.call(this, sqlText);
            });

          const failure = yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, platform),
            Effect.ensuring(Effect.sync(() => spy.mockRestore())),
            Effect.flip,
          );
          assert.isTrue(upgradedV2);
          assert.equal(failure._tag, "MigrationError");
          if (failure._tag === "MigrationError") assert.equal(failure.kind, "BadState");
          assert.include(failure.message, "FutureV2MidSnapshot");
          assert.isTrue(yield* fs.exists(legacyPath));
        }),
    );

    it.effect(
      "Windows switches legacy to DELETE mode before close so post-close writes stay in main file even if original path is recreated",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const userdata = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-win-delete-" });
          const dbPath = path.join(userdata, "statev2.sqlite");
          const legacyPath = path.join(userdata, "state.sqlite");
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(legacyPath)));
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
              VALUES ('shared', 'Shared', '/tmp/shared', '[]', '2026-01-01', '2026-01-01')`;
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`PRAGMA journal_mode = WAL`;
            yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
              VALUES ('shared', 'Shared', '/tmp/shared', '[]', '2026-01-01', '2026-01-01')`;
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: legacyPath })));

          let procAMode: string | undefined;
          let walCreatedByProcA = false;
          let stagedPath: string | undefined;

          const failure = yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              rename: (from, to) =>
                Effect.gen(function* () {
                  if (from === legacyPath && stagedPath === undefined) {
                    stagedPath = to;
                    // Process A writes onlyLegacy after close and before rename.
                    const procA = new NodeSqlite.DatabaseSync(legacyPath);
                    try {
                      const row = procA.prepare("PRAGMA journal_mode").get() as
                        | { journal_mode?: string }
                        | undefined;
                      procAMode = row?.journal_mode?.toLowerCase();
                      procA.exec(
                        "INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES ('onlyLegacy', 'Only Legacy', '/tmp/only', '[]', '2026-01-02', '2026-01-02')",
                      );
                      walCreatedByProcA =
                        (NodeFS.statSync(`${legacyPath}-wal`, { throwIfNoEntry: false })?.size ??
                          0) > 0;
                    } finally {
                      procA.close();
                    }
                  }
                  yield* fs.rename(from, to);
                  if (from === legacyPath) {
                    // Process B recreates state.sqlite at the original path right after rename.
                    const procB = new NodeSqlite.DatabaseSync(legacyPath);
                    try {
                      procB.exec(
                        "CREATE TABLE proc_b (val TEXT); INSERT INTO proc_b VALUES ('keep-b');",
                      );
                    } finally {
                      procB.close();
                    }
                  }
                }),
            }),
            Effect.flip,
          );

          assert.equal(procAMode, "delete");
          assert.isFalse(walCreatedByProcA);
          assert.isDefined(stagedPath);
          assert.equal(failure._tag, "LegacyDatabaseRemoveError");
          assert.include(failure.message, stagedPath!);
          assert.isTrue(yield* fs.exists(stagedPath!));

          // Process B's recreated file is untouched.
          const bRows = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql<{ readonly val: string }>`SELECT val FROM proc_b`;
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: legacyPath, readonly: true })));
          assert.deepEqual(bRows, [{ val: "keep-b" }]);

          // Preserved recovery file contains both shared and onlyLegacy with no WAL loss.
          const recoveredProjects = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql<{ readonly project_id: string }>`
              SELECT project_id FROM projection_projects ORDER BY project_id
            `;
          }).pipe(
            Effect.provide(NodeSqliteClient.layer({ filename: stagedPath!, readonly: true })),
          );
          assert.deepEqual(
            recoveredProjects.map((r) => r.project_id),
            ["onlyLegacy", "shared"],
          );
        }),
    );

    it.effect.each(["linux", "win32"] as const)(
      "removeLegacyDatabase holds an EXCLUSIVE lock on statev2.sqlite throughout verification and deletion (%s)",
      (platform) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const userdata = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-v2-excl-" });
          const dbPath = path.join(userdata, "statev2.sqlite");
          const legacyPath = path.join(userdata, "state.sqlite");
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(legacyPath)));
          for (const target of [dbPath, legacyPath]) {
            yield* Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
                VALUES ('shared', 'Shared', '/tmp/shared', '[]', '2026-01-01', '2026-01-01')`;
            }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: target })));
          }

          let probedDuringCount = false;
          let countUpgradeBlocked = false;
          let countDeleteBlocked = false;
          let probedBeforeDelete = false;
          let deleteUpgradeBlocked = false;
          let deleteRowBlocked = false;

          const probeV2Blocked = () => {
            let upgradeBlocked = false;
            let rowDeleteBlocked = false;
            const ext = new NodeSqlite.DatabaseSync(dbPath);
            try {
              ext.exec("PRAGMA busy_timeout = 0;");
              try {
                ext
                  .prepare("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)")
                  .run(BUILD_MIGRATION_HEAD + 1, "BlockedV2Upgrade");
              } catch (err) {
                if (err instanceof Error && err.message.includes("locked")) upgradeBlocked = true;
              }
              try {
                ext.exec("DELETE FROM projection_projects WHERE project_id = 'shared';");
              } catch (err) {
                if (err instanceof Error && err.message.includes("locked")) rowDeleteBlocked = true;
              }
            } finally {
              ext.close();
            }
            return { upgradeBlocked, rowDeleteBlocked };
          };

          const origPrepare = NodeSqlite.DatabaseSync.prototype.prepare;
          const spy = vi
            .spyOn(NodeSqlite.DatabaseSync.prototype, "prepare")
            .mockImplementation(function (this: NodeSqlite.DatabaseSync, sqlText: string) {
              if (!probedDuringCount && sqlText.includes("FROM main.projection_projects")) {
                probedDuringCount = true;
                const res = probeV2Blocked();
                countUpgradeBlocked = res.upgradeBlocked;
                countDeleteBlocked = res.rowDeleteBlocked;
              }
              return origPrepare.call(this, sqlText);
            });

          yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, platform),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              remove: (target, options) =>
                Effect.gen(function* () {
                  if (
                    !probedBeforeDelete &&
                    (target === legacyPath || target.includes(".legacy-remove-"))
                  ) {
                    probedBeforeDelete = true;
                    const res = probeV2Blocked();
                    deleteUpgradeBlocked = res.upgradeBlocked;
                    deleteRowBlocked = res.rowDeleteBlocked;
                  }
                  if (
                    platform === "linux" &&
                    HostProcess.Platform.defaultValue() === "win32" &&
                    target.startsWith(legacyPath)
                  ) {
                    return;
                  }
                  yield* fs.remove(target, options);
                }),
            }),
            Effect.ensuring(Effect.sync(() => spy.mockRestore())),
          );

          assert.isTrue(probedDuringCount);
          assert.isTrue(countUpgradeBlocked);
          assert.isTrue(countDeleteBlocked);
          assert.isTrue(probedBeforeDelete);
          assert.isTrue(deleteUpgradeBlocked);
          assert.isTrue(deleteRowBlocked);

          const v2Projects = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql<{ readonly project_id: string }>`
              SELECT project_id FROM projection_projects
            `;
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));
          assert.deepEqual(v2Projects, [{ project_id: "shared" }]);
        }),
    );

    it.effect(
      "Windows removeLegacyDatabase reports recoveryPath on stageDir cleanup failure, cleans leftovers on retry, and restores on probe error",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const userdata = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-win-p2-" });

          // 1. Read-only handle holds stagedLegacy during final stageDir removal -> reports recoveryPath;
          //    after closing handle, retry cleans leftover .legacy-remove-* dir completely.
          const dir1 = path.join(userdata, "cleanup-retry");
          const db1 = path.join(dir1, "statev2.sqlite");
          const legacy1 = path.join(dir1, "state.sqlite");
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(db1)));
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(legacy1)));

          let stagedPath1: string | undefined;
          let stageDir1: string | undefined;
          let pinnedReader: NodeSqlite.DatabaseSync | undefined;

          const cleanupFail = yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(db1),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              rename: (from, to) =>
                Effect.gen(function* () {
                  if (from === legacy1) {
                    stagedPath1 = to;
                    stageDir1 = path.dirname(to);
                  }
                  yield* fs.rename(from, to);
                }),
              remove: (target, options) =>
                Effect.gen(function* () {
                  if (
                    stageDir1 !== undefined &&
                    stagedPath1 !== undefined &&
                    (target === stagedPath1 || target === stageDir1) &&
                    pinnedReader === undefined
                  ) {
                    pinnedReader = new NodeSqlite.DatabaseSync(stagedPath1, { readOnly: true });
                    pinnedReader.exec("SELECT 1 FROM sqlite_master LIMIT 1;");
                  }
                  yield* fs.remove(target, options);
                }),
            }),
            Effect.ensuring(
              Effect.sync(() => {
                // Keep handle open until we assert failure below.
              }),
            ),
            Effect.flip,
          );

          try {
            assert.isDefined(stagedPath1);
            assert.isDefined(stageDir1);
            assert.equal(cleanupFail._tag, "LegacyDatabaseRemoveError");
            assert.include(cleanupFail.message, stagedPath1!);
            assert.isTrue(yield* fs.exists(stageDir1!));
            assert.isTrue(yield* fs.exists(stagedPath1!));
          } finally {
            pinnedReader?.close();
          }

          // Retry after handle release must clean up leftover .legacy-remove-* directory.
          yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(db1),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
          assert.isFalse(yield* fs.exists(stageDir1!));
          assert.isFalse(yield* fs.exists(legacy1));

          // 2. Error injected on first originalPathChanged probe after rename -> restores legacy via restoreStaged.
          const dir2 = path.join(userdata, "probe-error");
          const db2 = path.join(dir2, "statev2.sqlite");
          const legacy2 = path.join(dir2, "state.sqlite");
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(db2)));
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(legacy2)));

          let renamed2 = false;
          let injectedProbeError = false;
          const missingFile = path.join(userdata, "missing-probe-error");
          const probeFail = yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(db2),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              rename: (from, to) =>
                Effect.gen(function* () {
                  yield* fs.rename(from, to);
                  if (from === legacy2) renamed2 = true;
                }),
              exists: (target) =>
                Effect.gen(function* () {
                  if (renamed2 && !injectedProbeError && target === legacy2) {
                    injectedProbeError = true;
                    return yield* fs.stat(missingFile).pipe(Effect.as(false));
                  }
                  return yield* fs.exists(target);
                }),
            }),
            Effect.flip,
          );
          assert.isTrue(injectedProbeError);
          assert.equal(probeFail._tag, "LegacyDatabaseRemoveError");
          assert.isTrue(yield* fs.exists(legacy2));
          const entries2 = yield* fs.readDirectory(dir2);
          assert.isEmpty(entries2.filter((entry) => entry.startsWith(".legacy-remove-")));
        }),
    );

    it.effect(
      "Windows remove-lock blocks Sqlite.layerFromPath from reopening legacy and switching it back to WAL before rename",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const userdata = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-removelock-" });
          const dbPath = path.join(userdata, "statev2.sqlite");
          const legacyPath = path.join(userdata, "state.sqlite");
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(legacyPath)));

          let triedReopen = false;
          let reopenBlocked = false;
          let walCreatedByReopen = false;

          yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              rename: (from, to) =>
                Effect.gen(function* () {
                  if (from === legacyPath && !triedReopen) {
                    triedReopen = true;
                    const reopenResult = yield* Effect.void.pipe(
                      Effect.provide(Sqlite.layerFromPath(legacyPath)),
                      Effect.result,
                    );
                    reopenBlocked = reopenResult._tag === "Failure";
                    walCreatedByReopen =
                      (NodeFS.statSync(`${legacyPath}-wal`, { throwIfNoEntry: false })?.size ?? 0) >
                      0;
                  }
                  yield* fs.rename(from, to);
                }),
            }),
          );

          assert.isTrue(triedReopen);
          assert.isTrue(reopenBlocked, "Sqlite.layerFromPath must be blocked by .remove-lock");
          assert.isFalse(walCreatedByReopen, "blocked opener must not write any WAL bytes");
          assert.isFalse(yield* fs.exists(legacyPath));
          assert.isFalse(yield* fs.exists(`${legacyPath}-wal`));
          assert.isFalse(yield* fs.exists(`${legacyPath}.remove-lock`));
        }),
    );

    it.effect(
      "Windows removeLegacyDatabase ignores unowned .legacy-remove-* directories and preserves unrelated user files",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const userdata = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-owned-only-" });
          const dbPath = path.join(userdata, "statev2.sqlite");
          const legacyPath = path.join(userdata, "state.sqlite");
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(legacyPath)));

          // Unowned sibling directory with matching prefix must never be touched.
          const unownedDir = path.join(userdata, ".legacy-remove-notes");
          const unownedFile = path.join(unownedDir, "saved-copy.txt");
          yield* fs.makeDirectory(unownedDir, { recursive: true });
          yield* fs.writeFileString(unownedFile, "keep-my-notes");

          let stagedPath: string | undefined;
          let stageDir: string | undefined;
          let pinnedReader: NodeSqlite.DatabaseSync | undefined;
          const pinOnRemove = yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              rename: (from, to) =>
                Effect.gen(function* () {
                  if (from === legacyPath) {
                    stagedPath = to;
                    stageDir = path.dirname(to);
                  }
                  yield* fs.rename(from, to);
                }),
              remove: (target, options) =>
                Effect.gen(function* () {
                  if (
                    pinnedReader === undefined &&
                    stagedPath !== undefined &&
                    (target === stagedPath || target === stageDir)
                  ) {
                    pinnedReader = new NodeSqlite.DatabaseSync(stagedPath, { readOnly: true });
                    pinnedReader.exec("SELECT 1 FROM sqlite_master LIMIT 1;");
                  }
                  yield* fs.remove(target, options);
                }),
            }),
            Effect.flip,
          );
          try {
            assert.equal(pinOnRemove._tag, "LegacyDatabaseRemoveError");
            assert.isDefined(stagedPath);
            assert.isDefined(stageDir);
            assert.include(pinOnRemove.message, stagedPath!);
          } finally {
            pinnedReader?.close();
          }

          // Place an unrelated user file inside the real owned staging directory before retry.
          const userKeepFile = path.join(stageDir!, "keep.txt");
          yield* fs.writeFileString(userKeepFile, "user-keep-file");

          yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
          );

          assert.isFalse(yield* fs.exists(stagedPath!));
          assert.isTrue(yield* fs.exists(unownedFile));
          assert.equal(yield* fs.readFileString(unownedFile), "keep-my-notes");
          assert.isTrue(yield* fs.exists(userKeepFile));
          assert.equal(yield* fs.readFileString(userKeepFile), "user-keep-file");
        }),
    );

    it.effect(
      "Windows removeLegacyDatabase retry applies full lock/re-stage protection against concurrent writes to recoveryPath",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const userdata = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-retry-prot-" });

          const produceLeftover = (name: string) =>
            Effect.gen(function* () {
              const dir = path.join(userdata, name);
              const dbPath = path.join(dir, "statev2.sqlite");
              const legacyPath = path.join(dir, "state.sqlite");
              yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
              yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(legacyPath)));
              let stagedPath: string | undefined;
              let stageDir: string | undefined;
              let pinnedReader: NodeSqlite.DatabaseSync | undefined;
              const fail = yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
                s.removeLegacyDatabase(dbPath),
              ).pipe(
                Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
                Effect.provideService(HostProcess.Platform, "win32"),
                Effect.provideService(FileSystem.FileSystem, {
                  ...fs,
                  rename: (from, to) =>
                    Effect.gen(function* () {
                      if (from === legacyPath) {
                        stagedPath = to;
                        stageDir = path.dirname(to);
                      }
                      yield* fs.rename(from, to);
                    }),
                  remove: (target, options) =>
                    Effect.gen(function* () {
                      if (
                        pinnedReader === undefined &&
                        stagedPath !== undefined &&
                        (target === stagedPath || target === stageDir)
                      ) {
                        pinnedReader = new NodeSqlite.DatabaseSync(stagedPath, { readOnly: true });
                        pinnedReader.exec("SELECT 1 FROM sqlite_master LIMIT 1;");
                      }
                      yield* fs.remove(target, options);
                    }),
                }),
                Effect.flip,
              );
              pinnedReader?.close();
              assert.equal(fail._tag, "LegacyDatabaseRemoveError");
              return { dbPath, recoveryPath: stagedPath! };
            });

          // 1. Concurrent write of unmigrated project (111) to recoveryPath right before retry delete/rename.
          const case1 = yield* produceLeftover("retry-only-legacy");
          let injected1 = false;
          const writeOnlyLegacy = () => {
            if (injected1) return;
            injected1 = true;
            const ext = new NodeSqlite.DatabaseSync(case1.recoveryPath);
            try {
              ext.exec(
                "INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES ('onlyLegacy', 'Only Legacy', '/tmp/only', '[]', '2026-01-02', '2026-01-02')",
              );
            } finally {
              ext.close();
            }
          };
          const retryFail1 = yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(case1.dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              rename: (from, to) =>
                Effect.gen(function* () {
                  if (from === case1.recoveryPath) writeOnlyLegacy();
                  yield* fs.rename(from, to);
                }),
              remove: (target, options) =>
                Effect.gen(function* () {
                  if (
                    target === case1.recoveryPath ||
                    target === path.dirname(case1.recoveryPath)
                  ) {
                    writeOnlyLegacy();
                  }
                  yield* fs.remove(target, options);
                }),
            }),
            Effect.flip,
          );
          assert.isTrue(injected1);
          assert.equal(retryFail1._tag, "LegacyDatabaseHasUnmigratedRecordsError");
          assert.isTrue(yield* fs.exists(case1.recoveryPath));
          const projects1 = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql<{ readonly project_id: string }>`
              SELECT project_id FROM projection_projects
            `;
          }).pipe(
            Effect.provide(
              NodeSqliteClient.layer({ filename: case1.recoveryPath, readonly: true }),
            ),
          );
          assert.deepEqual(projects1, [{ project_id: "onlyLegacy" }]);

          // 2. Concurrent upgrade to 112 on recoveryPath right before retry delete/rename.
          const case2 = yield* produceLeftover("retry-112");
          let injected2 = false;
          const writeFuture112 = () => {
            if (injected2) return;
            injected2 = true;
            const ext = new NodeSqlite.DatabaseSync(case2.recoveryPath);
            try {
              ext
                .prepare("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)")
                .run(BUILD_MIGRATION_HEAD + 1, "FutureRetryRace");
            } finally {
              ext.close();
            }
          };
          const retryFail2 = yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(case2.dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              rename: (from, to) =>
                Effect.gen(function* () {
                  if (from === case2.recoveryPath) writeFuture112();
                  yield* fs.rename(from, to);
                }),
              remove: (target, options) =>
                Effect.gen(function* () {
                  if (
                    target === case2.recoveryPath ||
                    target === path.dirname(case2.recoveryPath)
                  ) {
                    writeFuture112();
                  }
                  yield* fs.remove(target, options);
                }),
            }),
            Effect.flip,
          );
          assert.isTrue(injected2);
          assert.equal(retryFail2._tag, "MigrationError");
          assert.include(retryFail2.message, "FutureRetryRace");
          assert.isTrue(yield* fs.exists(case2.recoveryPath));
        }),
    );

    it.effect(
      "Windows removeLegacyDatabase retry never unlinks a database newly created at retired recoveryPath",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const userdata = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-retire-race-" });
          const dbPath = path.join(userdata, "statev2.sqlite");
          const legacyPath = path.join(userdata, "state.sqlite");
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(legacyPath)));

          // 1. Produce a real leftover owned staging directory via read-only handle pin.
          let recoveryPath: string | undefined;
          let oldStageDir: string | undefined;
          let pinnedReader: NodeSqlite.DatabaseSync | undefined;
          const pinFail = yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              rename: (from, to) =>
                Effect.gen(function* () {
                  if (from === legacyPath) {
                    recoveryPath = to;
                    oldStageDir = path.dirname(to);
                  }
                  yield* fs.rename(from, to);
                }),
              remove: (target, options) =>
                Effect.gen(function* () {
                  if (
                    pinnedReader === undefined &&
                    recoveryPath !== undefined &&
                    (target === recoveryPath || target === oldStageDir)
                  ) {
                    pinnedReader = new NodeSqlite.DatabaseSync(recoveryPath, { readOnly: true });
                    pinnedReader.exec("SELECT 1 FROM sqlite_master LIMIT 1;");
                  }
                  yield* fs.remove(target, options);
                }),
            }),
            Effect.flip,
          );
          pinnedReader?.close();
          assert.equal(pinFail._tag, "LegacyDatabaseRemoveError");
          assert.isDefined(recoveryPath);

          // 2. Retry cleanup: after removeVerifiedFileOnWindows finishes removing the new staged copy
          //    and before retiring oldStageDir, recreate a brand-new DB at recoveryPath with qa-recreated.
          let reStagedPath: string | undefined;
          let recreatedAtRetired = false;
          const recreateAtRetired = () =>
            Effect.gen(function* () {
              if (recreatedAtRetired) return;
              recreatedAtRetired = true;
              yield* Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                yield* sql`CREATE TABLE qa_marker (val TEXT)`;
                yield* sql`INSERT INTO qa_marker VALUES ('qa-recreated')`;
              }).pipe(Effect.provide(Sqlite.layerFromPath(recoveryPath!)));
            });

          const retryResult = yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              rename: (from, to) =>
                Effect.gen(function* () {
                  if (from === recoveryPath) reStagedPath = to;
                  yield* fs.rename(from, to);
                }),
              remove: (target, options) =>
                Effect.gen(function* () {
                  if (
                    reStagedPath !== undefined &&
                    target === recoveryPath &&
                    !recreatedAtRetired
                  ) {
                    yield* recreateAtRetired();
                  }
                  yield* fs.remove(target, options);
                }),
              exists: (target) =>
                Effect.gen(function* () {
                  if (
                    reStagedPath !== undefined &&
                    !(yield* fs.exists(`${recoveryPath!}.remove-lock`)) &&
                    target === recoveryPath &&
                    !recreatedAtRetired
                  ) {
                    yield* recreateAtRetired();
                  }
                  return yield* fs.exists(target);
                }),
            }),
            Effect.result,
          );

          assert.isTrue(recreatedAtRetired);
          assert.equal(retryResult._tag, "Failure");
          assert.isTrue(
            yield* fs.exists(recoveryPath!),
            "recreated DB at retired recoveryPath must never be unlinked",
          );
          const markerRows = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql<{ readonly val: string }>`SELECT val FROM qa_marker`;
          }).pipe(
            Effect.provide(NodeSqliteClient.layer({ filename: recoveryPath!, readonly: true })),
          );
          assert.deepEqual(markerRows, [{ val: "qa-recreated" }]);
        }),
    );

    it.effect(
      "Windows 0-byte read-only WAL guard blocks uncooperative WAL writers while preserving DELETE-mode writes",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const userdata = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-wal-guard-" });

          // Subcase A: uncooperative older binary tries PRAGMA journal_mode = WAL + INSERT between close and rename.
          const dirA = path.join(userdata, "uncoop-wal");
          const dbA = path.join(dirA, "statev2.sqlite");
          const legacyA = path.join(dirA, "state.sqlite");
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbA)));
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(legacyA)));

          let attemptedWalWrite = false;
          let walWriteBlockedReadOnly = false;
          let walSizeDuringAttempt = -1;
          const runUncooperativeWalAttempt = () => {
            const uncoop = new NodeSqlite.DatabaseSync(legacyA);
            try {
              uncoop.exec("PRAGMA journal_mode = WAL;");
              try {
                uncoop.exec(
                  "INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES ('onlyLegacy', 'Only', '/tmp/only', '[]', '2026-01-02', '2026-01-02')",
                );
              } catch (err) {
                if (err instanceof Error && err.message.toLowerCase().includes("readonly")) {
                  walWriteBlockedReadOnly = true;
                }
              }
            } finally {
              uncoop.close();
            }
            const stat = NodeFS.statSync(`${legacyA}-wal`, { throwIfNoEntry: false });
            walSizeDuringAttempt = stat?.size ?? -1;
          };

          yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(dbA),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              rename: (from, to) =>
                Effect.gen(function* () {
                  if (from === legacyA && !attemptedWalWrite) {
                    attemptedWalWrite = true;
                    runUncooperativeWalAttempt();
                  }
                  yield* fs.rename(from, to);
                }),
            }),
          );

          assert.isTrue(attemptedWalWrite);
          assert.isTrue(
            walWriteBlockedReadOnly,
            "0-byte read-only WAL guard must block uncooperative WAL INSERT with readonly error",
          );
          assert.equal(walSizeDuringAttempt, 0);
          assert.isFalse(yield* fs.exists(legacyA));
          assert.isFalse(yield* fs.exists(`${legacyA}-wal`));

          // Subcase B: stale 0-byte read-only WAL guard left after a crash is cleared on Sqlite.layerFromPath startup.
          const dirB = path.join(userdata, "stale-guard");
          const dbB = path.join(dirB, "statev2.sqlite");
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbB)));
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`PRAGMA journal_mode = DELETE`;
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbB })));
          NodeFS.writeFileSync(`${dbB}-wal`, "");
          NodeFS.chmodSync(`${dbB}-wal`, 0o444);
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`CREATE TABLE after_crash (val TEXT)`;
            yield* sql`INSERT INTO after_crash VALUES ('ok')`;
          }).pipe(Effect.provide(Sqlite.layerFromPath(dbB)));
          const afterCrashRows = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql<{ readonly val: string }>`SELECT val FROM after_crash`;
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbB, readonly: true })));
          assert.deepEqual(afterCrashRows, [{ val: "ok" }]);
        }),
    );

    it.effect(
      "inspect recognizes owned leftover staged legacy DB via uppercase path and directory junction on Windows",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const userdata = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-alias-" });
          const realDir = path.join(userdata, "RealDataDir");
          const dbPath = path.join(realDir, "statev2.sqlite");
          const legacyPath = path.join(realDir, "state.sqlite");
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(legacyPath)));

          let stagedPath: string | undefined;
          let stageDir: string | undefined;
          let pinnedReader: NodeSqlite.DatabaseSync | undefined;
          const pinFail = yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              rename: (from, to) =>
                Effect.gen(function* () {
                  if (from === legacyPath) {
                    stagedPath = to;
                    stageDir = path.dirname(to);
                  }
                  yield* fs.rename(from, to);
                }),
              remove: (target, options) =>
                Effect.gen(function* () {
                  if (
                    pinnedReader === undefined &&
                    stagedPath !== undefined &&
                    (target === stagedPath || target === stageDir)
                  ) {
                    pinnedReader = new NodeSqlite.DatabaseSync(stagedPath, { readOnly: true });
                    pinnedReader.exec("SELECT 1 FROM sqlite_master LIMIT 1;");
                  }
                  yield* fs.remove(target, options);
                }),
            }),
            Effect.flip,
          );
          pinnedReader?.close();
          assert.equal(pinFail._tag, "LegacyDatabaseRemoveError");

          const junctionDir = path.join(userdata, "JunctionAlias");
          NodeFS.symlinkSync(
            realDir,
            junctionDir,
            HostProcess.Platform.defaultValue() === "win32" ? "junction" : "dir",
          );
          const inspectWith = (candidateDbPath: string) =>
            Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
              s.inspect(candidateDbPath),
            ).pipe(
              Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
              Effect.provideService(HostProcess.Platform, "win32"),
            );

          const byOriginal = yield* inspectWith(dbPath);
          const byUppercase = yield* inspectWith(dbPath.toUpperCase());
          const byJunction = yield* inspectWith(path.join(junctionDir, "statev2.sqlite"));

          for (const result of [byOriginal, byUppercase, byJunction]) {
            assert.isNotNull(result.legacyDatabaseBytes);
            assert.isAbove(result.legacyDatabaseBytes ?? 0, 0);
            assert.deepEqual(result.legacyOnlyRecords, { projects: 0, threads: 0 });
          }
        }),
    );

    it.effect(
      "Sqlite.layerFromPath cannot clear an active removal's 0-byte read-only WAL guard",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const userdata = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-legacy-walguard-race-",
          });
          const dbPath = path.join(userdata, "statev2.sqlite");
          const legacyPath = path.join(userdata, "state.sqlite");
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(legacyPath)));

          const pausedAtRealPath = yield* Deferred.make<void>();
          const resumeRealPath = yield* Deferred.make<void>();
          let guardIntactAfterRace = false;
          let uncoopStillBlockedReadOnly = false;

          const probeUncoopAfterRace = () => {
            const stat = NodeFS.statSync(`${legacyPath}-wal`, { throwIfNoEntry: false });
            guardIntactAfterRace =
              stat !== undefined && stat.size === 0 && (stat.mode & 0o222) === 0;
            const uncoop = new NodeSqlite.DatabaseSync(legacyPath);
            try {
              uncoop.exec("PRAGMA journal_mode = WAL;");
              try {
                uncoop.exec(
                  "INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES ('onlyLegacy', 'Only', '/tmp/only', '[]', '2026-01-02', '2026-01-02')",
                );
              } catch (err) {
                if (err instanceof Error && err.message.toLowerCase().includes("readonly")) {
                  uncoopStillBlockedReadOnly = true;
                }
              }
            } finally {
              uncoop.close();
            }
          };

          // 1. Fork Sqlite.layerFromPath(legacyPath) and pause it right after it passes
          //    the initial assertNoActiveRemoveLock check (inside fs.realPath).
          const openFiber = yield* Effect.void.pipe(
            Effect.provide(Sqlite.layerFromPath(legacyPath)),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              realPath: (target) =>
                Effect.gen(function* () {
                  const resolved = yield* fs.realPath(target);
                  if (target === legacyPath) {
                    yield* Deferred.succeed(pausedAtRealPath, undefined);
                    yield* Deferred.await(resumeRealPath);
                  }
                  return resolved;
                }),
            }),
            Effect.result,
            Effect.forkChild,
          );
          yield* Deferred.await(pausedAtRealPath);

          // 2. Run removeLegacyDatabase until right before rename (holding .remove-lock + 0-byte read-only WAL guard),
          //    then resume the paused Sqlite.layerFromPath fiber and wait for it to settle.
          let openOutcome:
            | { readonly tag: string; readonly reasonTag: string | undefined }
            | undefined;
          yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              rename: (from, to) =>
                Effect.gen(function* () {
                  if (from === legacyPath && openOutcome === undefined) {
                    yield* Deferred.succeed(resumeRealPath, undefined);
                    const raced = yield* Fiber.join(openFiber);
                    openOutcome = {
                      tag: raced._tag,
                      reasonTag:
                        raced._tag === "Failure" &&
                        typeof raced.failure === "object" &&
                        raced.failure !== null &&
                        "reason" in raced.failure &&
                        typeof raced.failure.reason === "object" &&
                        raced.failure.reason !== null &&
                        "_tag" in raced.failure.reason
                          ? String(raced.failure.reason._tag)
                          : undefined,
                    };
                    probeUncoopAfterRace();
                  }
                  yield* fs.rename(from, to);
                }),
            }),
          );

          assert.equal(openOutcome?.tag, "Failure");
          assert.equal(openOutcome?.reasonTag, "LockTimeoutError");
          assert.isTrue(
            guardIntactAfterRace,
            "0-byte read-only WAL guard must stay intact while .remove-lock is active",
          );
          assert.isTrue(
            uncoopStillBlockedReadOnly,
            "uncooperative WAL writer must remain blocked with readonly after raced open attempt",
          );
          assert.isFalse(yield* fs.exists(legacyPath));
          assert.isFalse(yield* fs.exists(`${legacyPath}-wal`));
          assert.isFalse(yield* fs.exists(`${legacyPath}.remove-lock`));
        }),
    );

    it.effect(
      "second inspect and removeLegacyDatabase never misidentify a newly created DB at a retired recoveryPath",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const userdata = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-no-misid-" });
          const dbPath = path.join(userdata, "statev2.sqlite");
          const legacyPath = path.join(userdata, "state.sqlite");
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(legacyPath)));
          for (const target of [dbPath, legacyPath]) {
            yield* Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
                VALUES ('shared', 'Original', '/tmp/shared', '[]', '2026-01-01', '2026-01-01')`;
            }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: target })));
          }

          // 1. Produce a real leftover owned staging directory via read-only handle pin.
          let recoveryPath: string | undefined;
          let oldStageDir: string | undefined;
          let pinnedReader: NodeSqlite.DatabaseSync | undefined;
          const pinFail = yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              rename: (from, to) =>
                Effect.gen(function* () {
                  if (from === legacyPath) {
                    recoveryPath = to;
                    oldStageDir = path.dirname(to);
                  }
                  yield* fs.rename(from, to);
                }),
              remove: (target, options) =>
                Effect.gen(function* () {
                  if (
                    pinnedReader === undefined &&
                    recoveryPath !== undefined &&
                    (target === recoveryPath || target === oldStageDir)
                  ) {
                    pinnedReader = new NodeSqlite.DatabaseSync(recoveryPath, { readOnly: true });
                    pinnedReader.exec("SELECT 1 FROM sqlite_master LIMIT 1;");
                  }
                  yield* fs.remove(target, options);
                }),
            }),
            Effect.flip,
          );
          pinnedReader?.close();
          assert.equal(pinFail._tag, "LegacyDatabaseRemoveError");
          assert.isDefined(recoveryPath);
          assert.isDefined(oldStageDir);
          const originalManifest = yield* fs.readFileString(
            path.join(oldStageDir!, ".t3-legacy-stage.json"),
          );

          // 2. Retry cleanup: once removeVerifiedFileOnWindows releases .remove-lock, recreate a new DB
          //    at recoveryPath with no legacy-only project IDs (same 'shared' ID with title 'new-workspace' + brand_new_data).
          let reStagedPath: string | undefined;
          let recreated = false;
          let recreatedBytes: Uint8Array | undefined;
          const recreateSameIdNewDb = () =>
            Effect.gen(function* () {
              if (recreated) return;
              recreated = true;
              yield* Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
                  VALUES ('shared', 'new-workspace', '/tmp/new', '[]', '2026-02-01', '2026-02-01')`;
                yield* sql`CREATE TABLE brand_new_data (val TEXT)`;
                yield* sql`INSERT INTO brand_new_data VALUES ('precious')`;
              }).pipe(Effect.provide(Sqlite.layerFromPath(recoveryPath!)));
              recreatedBytes = yield* fs.readFile(recoveryPath!);
            });

          const firstRetry = yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              rename: (from, to) =>
                Effect.gen(function* () {
                  if (from === recoveryPath) reStagedPath = to;
                  yield* fs.rename(from, to);
                }),
              exists: (target) =>
                Effect.gen(function* () {
                  if (
                    reStagedPath !== undefined &&
                    !(yield* fs.exists(`${recoveryPath!}.remove-lock`)) &&
                    target === recoveryPath &&
                    !recreated
                  ) {
                    yield* recreateSameIdNewDb();
                  }
                  return yield* fs.exists(target);
                }),
            }),
            Effect.flip,
          );
          assert.isTrue(recreated);
          assert.equal(firstRetry._tag, "DatabaseInUseError");
          assert.deepEqual(yield* fs.readFile(recoveryPath!), recreatedBytes);
          assert.isFalse(yield* fs.exists(path.join(oldStageDir!, ".t3-legacy-stage.json")));

          // 3. Second inspect() and removeLegacyDatabase() must NOT recognize or delete the recreated DB.
          const secondInspect = yield* Effect.flatMap(
            DatabaseMaintenance.DatabaseMaintenance,
            (s) => s.inspect(dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
          assert.isNull(secondInspect.legacyDatabaseBytes);
          assert.isNull(secondInspect.legacyOnlyRecords);

          yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
          assert.deepEqual(yield* fs.readFile(recoveryPath!), recreatedBytes);

          // 4. Even if the old manifest were rewritten beside the recreated DB, (stagedDev, stagedIno) mismatch rejects it.
          yield* fs.writeFileString(
            path.join(oldStageDir!, ".t3-legacy-stage.json"),
            originalManifest,
          );
          const staleManifestInspect = yield* Effect.flatMap(
            DatabaseMaintenance.DatabaseMaintenance,
            (s) => s.inspect(dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
          assert.isNull(staleManifestInspect.legacyDatabaseBytes);
          assert.isNull(staleManifestInspect.legacyOnlyRecords);
          const verifyRows = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const projects = yield* sql<{ readonly title: string }>`
              SELECT title FROM projection_projects WHERE project_id = 'shared'
            `;
            const extra = yield* sql<{ readonly val: string }>`SELECT val FROM brand_new_data`;
            return { projects, extra };
          }).pipe(
            Effect.provide(NodeSqliteClient.layer({ filename: recoveryPath!, readonly: true })),
          );
          assert.deepEqual(verifyRows, {
            projects: [{ title: "new-workspace" }],
            extra: [{ val: "precious" }],
          });
        }),
    );

    it.effect(
      "concurrent doctor A re-scans owned stage dirs inside V2 EXCLUSIVE lock and never deletes a DB recreated after doctor B",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const userdata = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dual-doctor-" });
          const dbPath = path.join(userdata, "statev2.sqlite");
          const legacyPath = path.join(userdata, "state.sqlite");
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(legacyPath)));
          for (const target of [dbPath, legacyPath]) {
            yield* Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
                VALUES ('shared', 'Original', '/tmp/shared', '[]', '2026-01-01', '2026-01-01')`;
            }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: target })));
          }

          // 1. Produce a real leftover owned staging directory via read-only handle pin.
          let recoveryPath: string | undefined;
          let oldStageDir: string | undefined;
          let pinnedReader: NodeSqlite.DatabaseSync | undefined;
          const pinFail = yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              rename: (from, to) =>
                Effect.gen(function* () {
                  if (from === legacyPath) {
                    recoveryPath = to;
                    oldStageDir = path.dirname(to);
                  }
                  yield* fs.rename(from, to);
                }),
              remove: (target, options) =>
                Effect.gen(function* () {
                  if (
                    pinnedReader === undefined &&
                    recoveryPath !== undefined &&
                    (target === recoveryPath || target === oldStageDir)
                  ) {
                    pinnedReader = new NodeSqlite.DatabaseSync(recoveryPath, { readOnly: true });
                    pinnedReader.exec("SELECT 1 FROM sqlite_master LIMIT 1;");
                  }
                  yield* fs.remove(target, options);
                }),
            }),
            Effect.flip,
          );
          pinnedReader?.close();
          assert.equal(pinFail._tag, "LegacyDatabaseRemoveError");
          assert.isDefined(recoveryPath);

          // 2. Fork doctor A and pause it right after pre-lock findOwnedStageDirs, right before acquireExclusiveV2.
          const doctorAPaused = yield* Deferred.make<void>();
          const resumeDoctorA = yield* Deferred.make<void>();
          let pausedOnce = false;
          const doctorAFiber = yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              realPath: (target) =>
                Effect.gen(function* () {
                  if (target === dbPath && !pausedOnce) {
                    pausedOnce = true;
                    yield* Deferred.succeed(doctorAPaused, undefined);
                    yield* Deferred.await(resumeDoctorA);
                  }
                  return yield* fs.realPath(target);
                }),
            }),
            Effect.result,
            Effect.forkChild,
          );
          yield* Deferred.await(doctorAPaused);

          // 3. Independent doctor B finishes cleaning the leftover stage dir and removes its manifest.
          yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
          assert.isFalse(yield* fs.exists(recoveryPath!));

          // 4. Process C creates a brand-new DB at recoveryPath (different NTFS inode) with same V2 ID ('shared' -> 'new-workspace') + extra_data.
          yield* fs.makeDirectory(path.dirname(recoveryPath!), { recursive: true });
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
              VALUES ('shared', 'new-workspace', '/tmp/new', '[]', '2026-02-01', '2026-02-01')`;
            yield* sql`CREATE TABLE extra_data (val TEXT)`;
            yield* sql`INSERT INTO extra_data VALUES ('keep-extra')`;
          }).pipe(Effect.provide(Sqlite.layerFromPath(recoveryPath!)));
          const statBefore = NodeFS.statSync(recoveryPath!, { bigint: true });
          const bytesBefore = yield* fs.readFile(recoveryPath!);

          // 5. Release doctor A; it must re-scan under V2 EXCLUSIVE lock and never touch Process C's new DB.
          yield* Deferred.succeed(resumeDoctorA, undefined);
          yield* Fiber.join(doctorAFiber);

          assert.isTrue(
            yield* fs.exists(recoveryPath!),
            "doctor A must not delete Process C's newly created database at recoveryPath",
          );
          const statAfter = NodeFS.statSync(recoveryPath!, { bigint: true });
          assert.equal(statAfter.dev, statBefore.dev);
          assert.equal(statAfter.ino, statBefore.ino);
          assert.deepEqual(yield* fs.readFile(recoveryPath!), bytesBefore);
          const rows = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const projects = yield* sql<{ readonly title: string }>`
              SELECT title FROM projection_projects WHERE project_id = 'shared'
            `;
            const extra = yield* sql<{ readonly val: string }>`SELECT val FROM extra_data`;
            return { projects, extra };
          }).pipe(
            Effect.provide(NodeSqliteClient.layer({ filename: recoveryPath!, readonly: true })),
          );
          assert.deepEqual(rows, {
            projects: [{ title: "new-workspace" }],
            extra: [{ val: "keep-extra" }],
          });
        }),
    );

    it.effect.each(["win32", "linux"] as const)(
      "removeLegacyDatabase refuses to delete a brand-new state.sqlite recreated before V2 EXCLUSIVE lock (%s)",
      (platform) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const userdata = yield* fs.makeTempDirectoryScoped({
            prefix: `t3-maint-orig-race-${platform}-`,
          });
          const dbPath = path.join(userdata, "statev2.sqlite");
          const legacyPath = path.join(userdata, "state.sqlite");

          for (const file of [dbPath, legacyPath]) {
            yield* Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
                VALUES ('shared', 'old-workspace', '/tmp/old', '[]', '2026-01-01', '2026-01-01')`;
            }).pipe(Effect.provide(Sqlite.layerFromPath(file)));
          }

          // Pause removeLegacyDatabase after confirming original state.sqlite exists, right before acquiring V2 lock.
          const pausedBeforeV2Lock = yield* Deferred.make<void>();
          const resumeRemoval = yield* Deferred.make<void>();
          let pausedOnce = false;
          const removalFiber = yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (s) =>
            s.removeLegacyDatabase(dbPath),
          ).pipe(
            Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
            Effect.provideService(HostProcess.Platform, platform),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              realPath: (target) =>
                Effect.gen(function* () {
                  if (target === dbPath && !pausedOnce) {
                    pausedOnce = true;
                    yield* Deferred.succeed(pausedBeforeV2Lock, undefined);
                    yield* Deferred.await(resumeRemoval);
                  }
                  return yield* fs.realPath(target);
                }),
            }),
            Effect.result,
            Effect.forkChild,
          );
          yield* Deferred.await(pausedBeforeV2Lock);

          // Another process removes original state.sqlite and Process C creates a brand-new 111 DB at the same path.
          for (const suffix of ["", "-wal", "-shm"]) {
            yield* fs.remove(legacyPath + suffix, { force: true });
          }
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
              VALUES ('shared', 'new-workspace', '/tmp/new', '[]', '2026-02-01', '2026-02-01')`;
            yield* sql`CREATE TABLE extra_data (val TEXT)`;
            yield* sql`INSERT INTO extra_data VALUES ('keep-extra')`;
          }).pipe(Effect.provide(Sqlite.layerFromPath(legacyPath)));
          const statBefore = NodeFS.statSync(legacyPath, { bigint: true });
          const bytesBefore = yield* fs.readFile(legacyPath);

          yield* Deferred.succeed(resumeRemoval, undefined);
          const result = yield* Fiber.join(removalFiber);
          assert.equal(result._tag, "Failure");
          if (result._tag === "Failure") {
            assert.equal(result.failure._tag, "DatabaseInUseError");
          }
          assert.isTrue(
            yield* fs.exists(legacyPath),
            "removeLegacyDatabase must not delete a newly recreated state.sqlite",
          );
          const statAfter = NodeFS.statSync(legacyPath, { bigint: true });
          assert.equal(statAfter.dev, statBefore.dev);
          assert.equal(statAfter.ino, statBefore.ino);
          assert.deepEqual(yield* fs.readFile(legacyPath), bytesBefore);
          const rows = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const projects = yield* sql<{ readonly title: string }>`
              SELECT title FROM projection_projects WHERE project_id = 'shared'
            `;
            const extra = yield* sql<{ readonly val: string }>`SELECT val FROM extra_data`;
            return { projects, extra };
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: legacyPath, readonly: true })));
          assert.deepEqual(rows, {
            projects: [{ title: "new-workspace" }],
            extra: [{ val: "keep-extra" }],
          });
        }),
    );

    it.effect(
      "refuses dangling symlinks/junctions in compact and removeLegacyDatabase with MigrationError",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
          const userdata = yield* fs.makeTempDirectoryScoped({ prefix: "t3-maint-dangling-" });
          const linkType = HostProcess.Platform.defaultValue() === "win32" ? "junction" : undefined;

          const dbPath = path.join(userdata, "statev2.sqlite");
          NodeFS.symlinkSync(path.join(userdata, "missing-v2"), dbPath, linkType);
          const compactFailure = yield* Effect.flip(maintenance.compact(dbPath));
          assert.equal(compactFailure._tag, "MigrationError");
          if (compactFailure._tag === "MigrationError") assert.equal(compactFailure.kind, "Failed");
          assert.include(compactFailure.message, "points to a missing file");

          const legacyPath = path.join(userdata, "state.sqlite");
          NodeFS.symlinkSync(path.join(userdata, "missing-legacy"), legacyPath, linkType);
          const removeFailure = yield* Effect.flip(maintenance.removeLegacyDatabase(dbPath));
          assert.equal(removeFailure._tag, "MigrationError");
          if (removeFailure._tag === "MigrationError") assert.equal(removeFailure.kind, "Failed");
          assert.include(removeFailure.message, "points to a missing file");

          // Valid legacy database beside a dangling statev2 junction
          const dir2 = path.join(userdata, "v2-dangling");
          yield* fs.makeDirectory(dir2, { recursive: true });
          const validLegacy = path.join(dir2, "state.sqlite");
          const danglingV2 = path.join(dir2, "statev2.sqlite");
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(validLegacy)));
          NodeFS.symlinkSync(path.join(dir2, "missing-v2"), danglingV2, linkType);
          const removeV2Dangling = yield* Effect.flip(maintenance.removeLegacyDatabase(danglingV2));
          assert.equal(removeV2Dangling._tag, "MigrationError");
          if (removeV2Dangling._tag === "MigrationError") {
            assert.equal(removeV2Dangling.kind, "Failed");
          }
          assert.include(removeV2Dangling.message, "points to a missing file");
        }),
    );

    it.effect("refuses a repair whose copies would not fit on disk", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dbPath = path.join(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-reclaim-space-" }),
          "statev2.sqlite",
        );
        assert.isNull(yield* DatabaseMaintenance.reclaimSpaceShortfall(dbPath, 1024));
        const huge = 2 ** 60;
        const shortfall = yield* DatabaseMaintenance.reclaimSpaceShortfall(dbPath, huge);
        assert.isAtLeast(shortfall?.neededBytes ?? 0, huge);
        assert.isBelow(shortfall?.freeBytes ?? Infinity, huge);
      }),
    );

    it.effect("compacts an existing database offline only once its server has stopped", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-compact-" });
        const dbPath = path.join(baseDir, "userdata", "statev2.sqlite");
        // Opening the database migrates it.
        yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA auto_vacuum = NONE`;
          yield* sql`VACUUM`;
          yield* sql`CREATE TABLE retained_data (value TEXT)`;
          yield* sql`INSERT INTO retained_data VALUES ('keep')`;
          yield* sql`CREATE TABLE discarded_data (value BLOB)`;
          yield* sql`INSERT INTO discarded_data VALUES (zeroblob(4194304))`;
          yield* sql`DROP TABLE discarded_data`;
          yield* sql`
            INSERT INTO orchestration_v2_projection_messages (
              message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
            )
            VALUES (
              'message-1', 'thread-1', NULL, NULL, 'user', 0,
              '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', '{"text":"needle"}'
            )
          `;
          // An index that drifted from its rows, as a renumbering VACUUM would leave it.
          yield* sql`
            INSERT INTO orchestration_v2_message_search (orchestration_v2_message_search)
            VALUES ('delete-all')
          `;
          yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
          yield* sql`INSERT INTO orchestration_v2_legacy_imports (
            thread_id, source_updated_at, shell_imported_at, transcript_imported_at, imported_message_count
          ) VALUES ('imported', '2026-10-17', '2026-10-17', '2026-10-17', 0)`;
          yield* sql`WITH RECURSIVE history(n) AS (
            SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < 51
          ) INSERT INTO orchestration_command_receipts (
            command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type
          ) SELECT 'legacy-' || n, 'thread', 'imported', '2026-10-17', 0, 'accepted', 'legacy' FROM history`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

        const sizeBefore = (yield* fs.stat(dbPath)).size;
        const refused = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`SELECT value FROM retained_data`;
          return yield* maintenance.compact(dbPath).pipe(Effect.flip);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        assert.equal(refused._tag, "DatabaseInUseError");
        assert.equal((yield* fs.stat(dbPath)).size, sizeBefore);

        const clock = yield* Clock.Clock;
        const pauses: number[] = [];
        let activeNanos = 0n;
        const steps: string[] = [];
        const result = yield* maintenance
          .compact(dbPath, (step) => Effect.sync(() => steps.push(step)))
          .pipe(
            Effect.provideService(Clock.Clock, {
              ...clock,
              // Exceed the background budget whenever the compactor checks elapsed time.
              monotonicTimeNanos: Effect.sync(() => (activeNanos += 30_000_000n)),
              sleep: (duration) =>
                Effect.sync(() => {
                  pauses.push(Duration.toMillis(duration));
                }),
            }),
          );
        assert.deepEqual(pauses, [], "offline doctor must not throttle compaction");
        assert.deepEqual(steps, ["prune-events", "vacuum", "rebuild-search", "checkpoint"]);
        assert.equal(result.deletedReceiptCount, 51);
        assert.isBelow(result.afterBytes, result.beforeBytes - 3 * 1024 * 1024);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(yield* sql`PRAGMA auto_vacuum`, [{ auto_vacuum: 2 }]);
          assert.deepEqual(yield* sql`SELECT value FROM retained_data`, [{ value: "keep" }]);
          assert.deepEqual(
            yield* sql`
              SELECT messages.message_id AS "messageId"
              FROM orchestration_v2_message_search AS search
              INNER JOIN orchestration_v2_projection_messages AS messages
                ON messages.rowid = search.rowid
              WHERE orchestration_v2_message_search MATCH '"needle"'
            `,
            [{ messageId: "message-1" }],
          );
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));
      }),
    );
  },
);
