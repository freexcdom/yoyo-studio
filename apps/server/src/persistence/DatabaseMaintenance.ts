import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect has no free-space query.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodeURL from "node:url";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { checkMigrationHistory, checkMigrations, isDatabaseBusy } from "./Migrations.ts";
import {
  acquireReadOnlyMigrationGuard,
  acquireReadOnlyWalCreationGuard,
  acquireRemoveLock,
  missingDatabaseError,
  readFileIdentity,
  type FileIdentity,
  type ReadOnlyMigrationGuard,
  type ReadOnlyWalCreationGuard,
} from "./databaseMigrationHead.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import { rebuildMessageSearch } from "../orchestration-v2/messageSearchIndex.ts";

export class DatabaseMissingError extends Schema.TaggedError<DatabaseMissingError>()(
  "DatabaseMissingError",
  { path: Schema.String },
) {
  override get message() {
    return "No existing T3 Code database was found in this data directory.";
  }
}

export class DatabaseInUseError extends Schema.TaggedError<DatabaseInUseError>()(
  "DatabaseInUseError",
  {
    path: Schema.String,
    cause: Schema.Defect(),
    pid: Schema.optional(Schema.Int),
    serviceManaged: Schema.optional(Schema.Boolean),
  },
) {
  override get message() {
    if (this.pid !== undefined) {
      return `Stop T3 Code server process ${this.pid}${this.serviceManaged ? "" : ", which the background service did not start,"} before repairing the database.`;
    }
    return "Stop the T3 Code server and desktop app, including any version before 0.1.0, before repairing the database.";
  }
}

export class DatabaseInspectError extends Schema.TaggedError<DatabaseInspectError>()(
  "DatabaseInspectError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return "Could not read the database. Check that this user can open it.";
  }
}

export class DatabaseCompactError extends Schema.TaggedError<DatabaseCompactError>()(
  "DatabaseCompactError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return "Database compaction failed. Check that no other process has the database open and enough disk space is available.";
  }
}

export class LegacyDatabaseRemoveError extends Schema.TaggedError<LegacyDatabaseRemoveError>()(
  "LegacyDatabaseRemoveError",
  {
    path: Schema.String,
    cause: Schema.Defect(),
    recoveryPath: Schema.optional(Schema.String),
  },
) {
  override get message() {
    if (this.recoveryPath !== undefined) {
      const detail =
        this.cause instanceof Error && this.cause.message.length > 0
          ? ` (${this.cause.message})`
          : "";
      return `Could not restore the database from before 0.1.0 to ${this.path}${detail}. The preserved database remains at ${this.recoveryPath}.`;
    }
    return "Could not delete the database from before 0.1.0. Check that both databases are readable and the data directory is writable.";
  }
}

export class LegacyDatabaseHasUnmigratedRecordsError extends Schema.TaggedError<LegacyDatabaseHasUnmigratedRecordsError>()(
  "LegacyDatabaseHasUnmigratedRecordsError",
  { projects: Schema.Int, threads: Schema.Int },
) {
  override get message() {
    return `The current database is missing legacy records. Projects missing: ${this.projects}. Threads missing: ${this.threads}. Keep the old database for recovery.`;
  }
}

export class DiskSpaceCheckError extends Schema.TaggedError<DiskSpaceCheckError>()(
  "DiskSpaceCheckError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return "Could not check free disk space.";
  }
}

type LegacyOnlyRecords = { readonly projects: number; readonly threads: number };

export type LegacyDatabaseTarget =
  | { readonly kind: "legacy"; readonly identity: FileIdentity }
  | { readonly kind: "staged"; readonly identities: ReadonlyArray<FileIdentity> };

export type DatabaseCompactStep = "prune-events" | "vacuum" | "rebuild-search" | "checkpoint";

export class DatabaseMaintenance extends Context.Service<
  DatabaseMaintenance,
  {
    readonly inspect: (databasePath: string) => Effect.Effect<
      {
        readonly databaseBytes: number;
        readonly reclaimableBytes: number;
        readonly incrementalVacuumEnabled: boolean;
        /** Size of the database from before 0.1.0 still kept beside it, or null. */
        readonly legacyDatabaseBytes: number | null;
        readonly legacyOnlyRecords: LegacyOnlyRecords | null;
        readonly legacyDatabaseTarget?: LegacyDatabaseTarget | null | undefined;
      },
      DatabaseMissingError | DatabaseInspectError
    >;
    /**
     * Compacts history, then VACUUMs into incremental auto_vacuum. Refuses while a server has it open.
     * Calls `onStep` as each step starts; VACUUM time grows with the whole database size.
     */
    readonly compact: (
      databasePath: string,
      onStep?: (step: DatabaseCompactStep) => Effect.Effect<void>,
    ) => Effect.Effect<
      {
        readonly beforeBytes: number;
        readonly afterBytes: number;
        readonly deletedEventCount: number;
        readonly deletedReceiptCount: number;
      },
      DatabaseMissingError | DatabaseInUseError | DatabaseCompactError | Migrator.MigrationError
    >;
    /** Deletes only the pre-0.1.0 database; earlier versions still use it. */
    readonly removeLegacyDatabase: (
      databasePath: string,
      options?: { readonly expectedLegacyTarget?: LegacyDatabaseTarget | null | undefined },
    ) => Effect.Effect<
      void,
      | Migrator.MigrationError
      | DatabaseInUseError
      | LegacyDatabaseRemoveError
      | LegacyDatabaseHasUnmigratedRecordsError
    >;
  }
>()("t3/persistence/DatabaseMaintenance") {}

const isDomainError = Schema.is(Schema.Union([DatabaseMissingError, DatabaseInUseError]));

const readStorage = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const pages = yield* sql<{ readonly page_count: number }>`PRAGMA page_count`;
  const free = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
  const size = yield* sql<{ readonly page_size: number }>`PRAGMA page_size`;
  const mode = yield* sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`;
  const pageSize = size[0]?.page_size ?? 0;
  return {
    databaseBytes: (pages[0]?.page_count ?? 0) * pageSize,
    reclaimableBytes: (free[0]?.freelist_count ?? 0) * pageSize,
    incrementalVacuumEnabled: mode[0]?.auto_vacuum === 2,
  };
});

const STAGE_DIR_PREFIX = ".legacy-remove-";
const STAGE_MANIFEST_NAME = ".t3-legacy-stage.json";

const LegacyStageManifestJson = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("t3-legacy-remove"),
    legacyPath: Schema.String,
    fileName: Schema.NonEmptyString,
    stagedDev: Schema.NonEmptyString,
    stagedIno: Schema.NonEmptyString,
  }),
);

const decodeStageManifest = Schema.decodeUnknownEffect(LegacyStageManifestJson);
const encodeStageManifest = Schema.encodeSync(LegacyStageManifestJson);

const canonicalParentPath = Effect.fn("DatabaseMaintenance.canonicalParentPath")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  targetPath: string,
) {
  const parent = path.dirname(targetPath);
  const resolvedParent = yield* resolvePath(fs, parent);
  return path.join(resolvedParent ?? path.resolve(parent), path.basename(targetPath));
});

const canonicalDatabaseKey = Effect.fn("DatabaseMaintenance.canonicalDatabaseKey")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  targetPath: string,
  isWin32: boolean,
) {
  const canonical = yield* canonicalParentPath(fs, path, targetPath);
  return isWin32 ? canonical.toLowerCase() : canonical;
});

const identitiesMatch = (a: FileIdentity | undefined, b: FileIdentity): boolean =>
  a !== undefined && a.dev === b.dev && a.ino === b.ino;

const readOwnedStageDir = Effect.fn("DatabaseMaintenance.readOwnedStageDir")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  dirPath: string,
  expectedLegacyPath: string,
  isWin32: boolean,
) {
  const manifestPath = path.join(dirPath, STAGE_MANIFEST_NAME);
  const raw = yield* fs.readFileString(manifestPath).pipe(Effect.option);
  if (Option.isNone(raw)) return undefined;
  const parsed = yield* decodeStageManifest(raw.value).pipe(Effect.option);
  if (Option.isNone(parsed)) return undefined;
  const manifestKey = yield* canonicalDatabaseKey(fs, path, parsed.value.legacyPath, isWin32);
  const expectedKey = yield* canonicalDatabaseKey(fs, path, expectedLegacyPath, isWin32);
  if (manifestKey !== expectedKey) {
    return undefined;
  }
  const expectedIdentity: FileIdentity = {
    dev: parsed.value.stagedDev,
    ino: parsed.value.stagedIno,
  };
  const stagedLegacy = path.join(dirPath, parsed.value.fileName);
  const stagedIdentity = readFileIdentity(stagedLegacy);
  if (stagedIdentity !== undefined && !identitiesMatch(stagedIdentity, expectedIdentity)) {
    return undefined;
  }
  return {
    dirPath,
    manifestPath,
    stagedLegacy,
    expectedIdentity,
  };
});

const resolvePath = (fs: FileSystem.FileSystem, targetPath: string) =>
  fs.realPath(targetPath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
  );

const isFileInUseError = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) return false;
  const reason = "reason" in error ? error.reason : undefined;
  if (typeof reason === "object" && reason !== null && "_tag" in reason) {
    if (reason._tag === "Busy" || reason._tag === "PermissionDenied") return true;
    const cause = "cause" in reason ? reason.cause : undefined;
    if (typeof cause === "object" && cause !== null && "code" in cause) {
      return cause.code === "EBUSY" || cause.code === "EPERM" || cause.code === "EACCES";
    }
  }
  return false;
};

// node:sqlite prepare() compiles only the first statement in a string, so unlock in 4 calls.
const releaseExclusiveLock = (sql: SqlClient.SqlClient) =>
  sql`PRAGMA main.locking_mode = NORMAL`.pipe(
    Effect.andThen(sql`BEGIN`),
    Effect.andThen(sql`SELECT 1 FROM sqlite_master LIMIT 1`),
    Effect.andThen(sql`COMMIT`),
    Effect.ignore,
  );

const lockError =
  (path: string) =>
  <E>(cause: E) =>
    isDatabaseBusy(cause) ? new DatabaseInUseError({ path, cause }) : cause;

/**
 * Holds an exclusive lock on the connection's database. In WAL mode this is
 * refused while any other connection has the file open, even an idle one,
 * which is how a running server or desktop app is detected.
 */
const lockExclusively = Effect.fn("DatabaseMaintenance.lockExclusively")(function* (
  databasePath: string,
  guard: ReadOnlyMigrationGuard,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA busy_timeout = 0`;
  const [journalRow] = yield* sql<{ readonly journal_mode: string }>`PRAGMA journal_mode`;
  const isWal = journalRow?.journal_mode?.toLowerCase() === "wal";
  if (isWal) {
    // Check migrations under the WAL write lock while the outer read-only guard is still held
    // so a TOCTOU refusal rolls back and closes without checkpointing a newer build's WAL.
    yield* sql.unsafe("BEGIN IMMEDIATE").pipe(Effect.mapError(lockError(databasePath)));
    yield* checkMigrations().pipe(Effect.onError(() => sql.unsafe("ROLLBACK").pipe(Effect.ignore)));
    yield* guard.release;
    yield* sql.unsafe("COMMIT");
  } else {
    yield* checkMigrations();
    yield* guard.release;
  }
  yield* sql`PRAGMA main.locking_mode = EXCLUSIVE`;
  yield* sql`BEGIN EXCLUSIVE`.pipe(Effect.mapError(lockError(databasePath)));
  yield* sql`COMMIT`;
  yield* checkMigrations().pipe(
    Effect.tapError(() => releaseExclusiveLock(sql).pipe(Effect.andThen(guard.pinBeforeClose))),
  );
});

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const legacyPath = (databasePath: string) =>
    path.join(path.dirname(databasePath), "state.sqlite");

  const locate = Effect.fn("DatabaseMaintenance.locate")(function* (databasePath: string) {
    if (!(yield* fs.exists(databasePath))) {
      return yield* new DatabaseMissingError({ path: databasePath });
    }
  });

  const readLegacyOnlyRecords = Effect.fn("DatabaseMaintenance.readLegacyOnlyRecords")(function* (
    databasePath: string,
  ) {
    const sql = yield* SqlClient.SqlClient;
    const currentUri = `${NodeURL.pathToFileURL(databasePath).href}?mode=ro`;
    yield* sql`ATTACH DATABASE ${currentUri} AS current_v2`;
    // Keep V2 migration verification and legacy-only counts on one consistent read snapshot.
    yield* sql`BEGIN`;
    return yield* Effect.gen(function* () {
      const v2MigrationTable = yield* sql`
        SELECT 1 FROM current_v2.sqlite_master
        WHERE type = 'table' AND name = 'effect_sql_migrations'
      `;
      if (v2MigrationTable.length > 0) {
        const recorded = yield* sql<{ readonly id: number; readonly name: string }>`
          SELECT migration_id AS id, name
          FROM current_v2.effect_sql_migrations
          ORDER BY migration_id
        `;
        const result = checkMigrationHistory(recorded);
        if (result.reason !== undefined) {
          return yield* new Migrator.MigrationError({ kind: "BadState", message: result.reason });
        }
      }
      const [counts] = yield* sql<LegacyOnlyRecords>`
        SELECT
          (SELECT COUNT(*) FROM main.projection_projects legacy
            WHERE legacy.deleted_at IS NULL AND NOT EXISTS (
              SELECT 1 FROM current_v2.projection_projects current
              WHERE current.project_id = legacy.project_id
            )) AS projects,
          (SELECT COUNT(*) FROM main.projection_threads legacy
            WHERE legacy.deleted_at IS NULL AND NOT EXISTS (
              SELECT 1 FROM current_v2.orchestration_v2_projection_threads current
              WHERE current.thread_id = legacy.thread_id
            )) AS threads
      `;
      if (!counts) {
        return yield* Effect.die(new Error("Missing result from legacy database counts"));
      }
      yield* sql`COMMIT`;
      return counts;
    }).pipe(Effect.onError(() => sql`ROLLBACK`.pipe(Effect.ignore)));
  });

  const findOwnedStageDirs = Effect.fn("DatabaseMaintenance.findOwnedStageDirs")(function* (
    legacy: string,
    isWin32: boolean,
  ) {
    const legacyDir = path.dirname(legacy);
    const entries = yield* fs.readDirectory(legacyDir).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed([] as ReadonlyArray<string>),
      ),
    );
    const owned: Array<{
      readonly dirPath: string;
      readonly manifestPath: string;
      readonly stagedLegacy: string;
      readonly expectedIdentity: FileIdentity;
    }> = [];
    for (const entry of entries) {
      if (!entry.startsWith(STAGE_DIR_PREFIX)) continue;
      const dirPath = path.join(legacyDir, entry);
      const info = yield* fs.stat(dirPath).pipe(Effect.option);
      if (Option.isNone(info) || info.value.type !== "Directory") continue;
      const stage = yield* readOwnedStageDir(fs, path, dirPath, legacy, isWin32);
      if (stage !== undefined) owned.push(stage);
    }
    return owned;
  });

  const writeStageManifest = Effect.fn("DatabaseMaintenance.writeStageManifest")(function* (
    stageDir: string,
    legacyFilePath: string,
    fileName: string,
    identity: FileIdentity,
  ) {
    const canonicalLegacy = yield* canonicalParentPath(fs, path, legacyFilePath);
    yield* fs.writeFileString(
      path.join(stageDir, STAGE_MANIFEST_NAME),
      encodeStageManifest({
        version: 1,
        kind: "t3-legacy-remove",
        legacyPath: canonicalLegacy,
        fileName,
        stagedDev: identity.dev,
        stagedIno: identity.ino,
      }),
    );
  });

  // Never recursively delete staging directories so unrelated user files are always preserved.
  // Always delete stagedLegacy before the manifest so a busy-handle failure remains discoverable.
  const cleanupOwnedStageDir = Effect.fn("DatabaseMaintenance.cleanupOwnedStageDir")(function* (
    dirPath: string,
    stagedLegacy: string,
    options?: { readonly failIfStagedBusy?: boolean; readonly originalLegacy?: string },
  ) {
    const manifestPath = path.join(dirPath, STAGE_MANIFEST_NAME);
    const removeStaged = fs.remove(stagedLegacy, { force: true });
    if (options?.failIfStagedBusy) {
      yield* removeStaged.pipe(
        Effect.mapError(
          (cause) =>
            new LegacyDatabaseRemoveError({
              path: options.originalLegacy ?? stagedLegacy,
              cause,
              recoveryPath: stagedLegacy,
            }),
        ),
      );
    } else {
      const removed = yield* removeStaged.pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (!removed) return;
    }
    yield* fs.remove(`${stagedLegacy}-shm`, { force: true }).pipe(Effect.ignore);
    yield* fs.remove(manifestPath, { force: true }).pipe(Effect.ignore);
    yield* Effect.tryPromise({
      try: () => NodeFSP.rmdir(dirPath),
      catch: (cause) => new LegacyDatabaseRemoveError({ path: dirPath, cause }),
    }).pipe(Effect.ignore);
  });

  // Retires an old staging directory after its database was removed without ever unlinking retiredFilePath again.
  const cleanupRetiredStageDir = Effect.fn("DatabaseMaintenance.cleanupRetiredStageDir")(function* (
    dirPath: string,
    retiredFilePath: string,
  ) {
    const manifestPath = path.join(dirPath, STAGE_MANIFEST_NAME);
    // Invalidate the retired manifest immediately so a newly created file at retiredFilePath can never be misidentified.
    yield* fs.remove(manifestPath, { force: true }).pipe(Effect.ignore);
    if ((yield* fs.exists(retiredFilePath)) || (yield* fs.exists(`${retiredFilePath}-wal`))) {
      return yield* new DatabaseInUseError({
        path: retiredFilePath,
        cause: new Error("A new database appeared at the retired recovery path"),
      });
    }
    yield* fs.remove(`${retiredFilePath}-shm`, { force: true }).pipe(Effect.ignore);
    yield* Effect.tryPromise({
      try: () => NodeFSP.rmdir(dirPath),
      catch: (cause) => new LegacyDatabaseRemoveError({ path: dirPath, cause }),
    }).pipe(Effect.ignore);
  });

  const inspect = Effect.fn("DatabaseMaintenance.inspect")(
    function* (databasePath: string) {
      yield* locate(databasePath);
      const storage = yield* readStorage.pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: databasePath, readonly: true })),
      );
      const legacy = legacyPath(databasePath);
      const isWin32 = (yield* HostProcess.Platform) === "win32";
      const legacyFiles: Array<string> = [];
      let legacyDatabaseTarget: LegacyDatabaseTarget | null = null;
      if (yield* fs.exists(legacy)) {
        legacyFiles.push(legacy);
        const legacyIdentity = readFileIdentity(legacy);
        if (legacyIdentity !== undefined) {
          legacyDatabaseTarget = { kind: "legacy", identity: legacyIdentity };
        }
      } else {
        const ownedStages = yield* findOwnedStageDirs(legacy, isWin32);
        const stageIdentities: Array<FileIdentity> = [];
        for (const stage of ownedStages) {
          if (yield* fs.exists(stage.stagedLegacy)) {
            legacyFiles.push(stage.stagedLegacy);
            stageIdentities.push(stage.expectedIdentity);
          }
        }
        if (stageIdentities.length > 0) {
          legacyDatabaseTarget = { kind: "staged", identities: stageIdentities };
        }
      }
      let legacyDatabaseBytes: number | null = null;
      let legacyOnlyRecords: LegacyOnlyRecords | null = null;
      if (legacyFiles.length > 0) {
        let totalBytes = 0;
        let totalProjects = 0;
        let totalThreads = 0;
        let countsReadable = true;
        for (const filePath of legacyFiles) {
          totalBytes += Number((yield* fs.stat(filePath)).size);
          if (countsReadable) {
            const counts = yield* readLegacyOnlyRecords(databasePath).pipe(
              Effect.provide(NodeSqliteClient.layer({ filename: filePath, readonly: true })),
              Effect.orElseSucceed(() => null),
            );
            if (counts === null) {
              countsReadable = false;
            } else {
              totalProjects += counts.projects;
              totalThreads += counts.threads;
            }
          }
        }
        legacyDatabaseBytes = totalBytes;
        legacyOnlyRecords = countsReadable
          ? { projects: totalProjects, threads: totalThreads }
          : null;
      }
      return { ...storage, legacyDatabaseBytes, legacyOnlyRecords, legacyDatabaseTarget };
    },
    (effect, databasePath) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isDomainError(cause) ? cause : new DatabaseInspectError({ path: databasePath, cause }),
        ),
      ),
  );

  const compact = Effect.fn("DatabaseMaintenance.compact")(
    function* (
      databasePath: string,
      onStep: (step: DatabaseCompactStep) => Effect.Effect<void> = () => Effect.void,
    ) {
      if ((yield* resolvePath(fs, databasePath)) === undefined) {
        const missingError = missingDatabaseError(databasePath);
        if (missingError) return yield* missingError;
        return yield* new DatabaseMissingError({ path: databasePath });
      }
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const guard = yield* acquireReadOnlyMigrationGuard(databasePath, {
            busyTimeoutMs: 0,
          }).pipe(Effect.mapError(lockError(databasePath)));
          const beforeBytes = Number((yield* fs.stat(databasePath)).size);
          const result = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* lockExclusively(databasePath, guard);
            const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
            yield* onStep("prune-events");
            const summary = yield* maintenance.pruneEventStore();
            yield* onStep("vacuum");
            // VACUUM is required to enable incremental auto_vacuum on existing databases.
            yield* sql`PRAGMA auto_vacuum = INCREMENTAL`;
            yield* sql`VACUUM`;
            yield* onStep("rebuild-search");
            yield* rebuildMessageSearch(sql);
            yield* onStep("checkpoint");
            yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
            return summary;
          }).pipe(
            Effect.provide(
              ProjectionMaintenance.layer.pipe(
                Layer.provideMerge(NodeSqliteClient.layer({ filename: databasePath })),
              ),
            ),
          );
          const afterBytes = Number((yield* fs.stat(databasePath)).size);
          return {
            beforeBytes,
            afterBytes,
            deletedEventCount: result.deletedEventCount,
            deletedReceiptCount: result.deletedReceiptCount,
          };
        }),
      );
    },
    (effect, databasePath) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isDomainError(cause) || cause._tag === "MigrationError"
            ? cause
            : new DatabaseCompactError({ path: databasePath, cause }),
        ),
      ),
  );

  const countLegacyOnlyRecords = Effect.fn("DatabaseMaintenance.countLegacyOnlyRecords")(function* (
    legacySql: SqlClient.SqlClient,
    v2Sql: SqlClient.SqlClient,
  ) {
    yield* legacySql`BEGIN`;
    const { legacyProjects, legacyThreads } = yield* Effect.gen(function* () {
      const legacyProjects = yield* legacySql<{ readonly project_id: string }>`
        SELECT project_id FROM main.projection_projects WHERE deleted_at IS NULL
      `;
      const legacyThreads = yield* legacySql<{ readonly thread_id: string }>`
        SELECT thread_id FROM main.projection_threads WHERE deleted_at IS NULL
      `;
      yield* legacySql`COMMIT`;
      return { legacyProjects, legacyThreads };
    }).pipe(Effect.onError(() => legacySql`ROLLBACK`.pipe(Effect.ignore)));

    const currentProjects = new Set(
      (yield* v2Sql<{ readonly project_id: string }>`
          SELECT project_id FROM main.projection_projects
        `).map((row) => row.project_id),
    );
    const currentThreads = new Set(
      (yield* v2Sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM main.orchestration_v2_projection_threads
        `).map((row) => row.thread_id),
    );
    let projects = 0;
    for (const row of legacyProjects) {
      if (!currentProjects.has(row.project_id)) projects += 1;
    }
    let threads = 0;
    for (const row of legacyThreads) {
      if (!currentThreads.has(row.thread_id)) threads += 1;
    }
    return { projects, threads } satisfies LegacyOnlyRecords;
  });

  const removeVerifiedFileOnWindows = Effect.fn("DatabaseMaintenance.removeVerifiedFileOnWindows")(
    function* (options: {
      readonly targetFile: string;
      readonly manifestLegacyPath: string;
      readonly v2Sql: SqlClient.SqlClient;
      readonly retiredManifestPath?: string;
      readonly expectedIdentity?: FileIdentity;
    }) {
      const { targetFile, manifestLegacyPath, v2Sql, retiredManifestPath, expectedIdentity } =
        options;
      const stageParentDir = path.dirname(manifestLegacyPath);
      const fileName = path.basename(manifestLegacyPath);

      yield* Effect.scoped(
        Effect.gen(function* () {
          const preLockIdentity = readFileIdentity(targetFile);
          if (preLockIdentity === undefined) {
            const targetMissing = missingDatabaseError(targetFile);
            if (targetMissing) return yield* targetMissing;
          }
          if (
            expectedIdentity !== undefined &&
            !identitiesMatch(preLockIdentity, expectedIdentity)
          ) {
            return yield* new DatabaseInUseError({
              path: targetFile,
              cause: new Error("Legacy database file identity changed before locking"),
            });
          }
          const targetGuard = yield* acquireReadOnlyMigrationGuard(targetFile, {
            busyTimeoutMs: 0,
          }).pipe(Effect.mapError(lockError(targetFile)));
          const connection = NodeSqliteClient.layer({ filename: targetFile });
          let preparedStageDir: string | undefined;
          let preparedStagedLegacy: string | undefined;
          let walGuard: ReadOnlyWalCreationGuard | undefined;
          let verifiedIdentity: FileIdentity | undefined;

          const check = Effect.gen(function* () {
            const targetSql = yield* SqlClient.SqlClient;
            yield* lockExclusively(targetFile, targetGuard);
            const targetIdentity = readFileIdentity(targetFile);
            if (
              targetIdentity === undefined ||
              (expectedIdentity !== undefined && !identitiesMatch(targetIdentity, expectedIdentity))
            ) {
              yield* releaseExclusiveLock(targetSql).pipe(
                Effect.andThen(targetGuard.pinBeforeClose),
              );
              return yield* new DatabaseInUseError({
                path: targetFile,
                cause: new Error("Legacy database file identity changed before staging"),
              });
            }
            const counts = yield* countLegacyOnlyRecords(targetSql, v2Sql).pipe(
              Effect.tapError(() =>
                releaseExclusiveLock(targetSql).pipe(Effect.andThen(targetGuard.pinBeforeClose)),
              ),
            );
            if (counts.projects > 0 || counts.threads > 0) {
              yield* releaseExclusiveLock(targetSql).pipe(
                Effect.andThen(targetGuard.pinBeforeClose),
              );
              return yield* new LegacyDatabaseHasUnmigratedRecordsError(counts);
            }
            // Hold the shared removal lock while targetFile is exclusively locked so
            // Sqlite.layerFromPath cannot reopen it and switch it back to WAL before rename.
            yield* acquireRemoveLock(targetFile).pipe(Effect.mapError(lockError(targetFile)));
            preparedStageDir = yield* fs.makeTempDirectory({
              directory: stageParentDir,
              prefix: `${STAGE_DIR_PREFIX}${process.pid}-`,
            });
            preparedStagedLegacy = path.join(preparedStageDir, fileName);
            verifiedIdentity = targetIdentity;
            yield* writeStageManifest(
              preparedStageDir,
              manifestLegacyPath,
              fileName,
              targetIdentity,
            );
            yield* targetSql`PRAGMA journal_mode = DELETE`;
            // Place a 0-byte read-only -wal guard while still holding EXCLUSIVE lock so even
            // uncooperative older SQLite binaries cannot write to -wal between close and rename.
            walGuard = yield* acquireReadOnlyWalCreationGuard(targetFile).pipe(
              Effect.mapError(lockError(targetFile)),
            );
          });

          // Windows blocks unlink while any SQLite handle is open, including our own.
          // Stage only the main file into a fresh owned directory, never touch post-close WALs,
          // re-verify read-only against the exclusively locked V2 DB, and restore via fs.link.
          yield* check.pipe(
            Effect.provide(connection),
            Effect.onError(() =>
              preparedStageDir !== undefined && preparedStagedLegacy !== undefined
                ? cleanupOwnedStageDir(preparedStageDir, preparedStagedLegacy).pipe(Effect.ignore)
                : Effect.void,
            ),
          );

          const stageDir = preparedStageDir!;
          const stagedLegacy = preparedStagedLegacy!;
          const activeWalGuard = walGuard!;
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              if (yield* activeWalGuard.hasNonEmptyWal) {
                yield* cleanupOwnedStageDir(stageDir, stagedLegacy);
                return yield* new DatabaseInUseError({
                  path: targetFile,
                  cause: new Error("Legacy database WAL appeared after exclusive close"),
                });
              }
              const stagedMain = yield* fs.rename(targetFile, stagedLegacy).pipe(
                Effect.as(true),
                Effect.catchIf(
                  (error) => error.reason._tag === "NotFound",
                  () => Effect.succeed(false),
                ),
                Effect.catch((error) =>
                  cleanupOwnedStageDir(stageDir, stagedLegacy).pipe(
                    Effect.andThen(
                      Effect.fail(
                        isFileInUseError(error)
                          ? new DatabaseInUseError({ path: targetFile, cause: error })
                          : error,
                      ),
                    ),
                  ),
                ),
              );
              if (!stagedMain) {
                yield* cleanupOwnedStageDir(stageDir, stagedLegacy);
                return;
              }
              // Remove our 0-byte read-only guard immediately once rename succeeded; never delete non-empty WALs.
              if (!(yield* activeWalGuard.hasNonEmptyWal)) {
                yield* activeWalGuard.releaseIfEmpty;
              }

              let handled = false;
              const restoreStaged = <E>(cause: E) => {
                handled = true;
                return fs.link(stagedLegacy, targetFile).pipe(
                  Effect.matchEffect({
                    onSuccess: () =>
                      cleanupOwnedStageDir(stageDir, stagedLegacy).pipe(
                        Effect.andThen(Effect.fail(cause)),
                      ),
                    onFailure: () =>
                      Effect.fail(
                        new LegacyDatabaseRemoveError({
                          path: targetFile,
                          cause,
                          recoveryPath: stagedLegacy,
                        }),
                      ),
                  }),
                );
              };

              const originalPathChanged = Effect.gen(function* () {
                return (yield* fs.exists(targetFile)) || (yield* fs.exists(`${targetFile}-wal`));
              });

              yield* Effect.gen(function* () {
                const stagedIdentity = readFileIdentity(stagedLegacy);
                if (
                  verifiedIdentity === undefined ||
                  !identitiesMatch(stagedIdentity, verifiedIdentity)
                ) {
                  return yield* new DatabaseInUseError({
                    path: targetFile,
                    cause: new Error("Legacy database file identity changed during staging"),
                  });
                }
                if (yield* originalPathChanged) {
                  return yield* new DatabaseInUseError({
                    path: targetFile,
                    cause: new Error("Legacy database changed concurrently"),
                  });
                }
                yield* Effect.gen(function* () {
                  const stagedSql = yield* SqlClient.SqlClient;
                  yield* checkMigrations();
                  const counts = yield* countLegacyOnlyRecords(stagedSql, v2Sql);
                  if (counts.projects > 0 || counts.threads > 0) {
                    return yield* new LegacyDatabaseHasUnmigratedRecordsError(counts);
                  }
                }).pipe(
                  Effect.provide(
                    NodeSqliteClient.layer({ filename: stagedLegacy, readonly: true }),
                  ),
                );
                if (yield* originalPathChanged) {
                  return yield* new DatabaseInUseError({
                    path: targetFile,
                    cause: new Error("Legacy database changed concurrently"),
                  });
                }
              }).pipe(
                Effect.catch((error) => restoreStaged(error)),
                Effect.onError(() =>
                  handled
                    ? Effect.void
                    : fs
                        .link(stagedLegacy, targetFile)
                        .pipe(
                          Effect.andThen(cleanupOwnedStageDir(stageDir, stagedLegacy)),
                          Effect.ignore,
                        ),
                ),
              );

              yield* cleanupOwnedStageDir(stageDir, stagedLegacy, {
                failIfStagedBusy: true,
                originalLegacy: manifestLegacyPath,
              });
              // Invalidate the retired manifest before releasing .remove-lock so a newly created
              // file at the old recoveryPath can never be misidentified by a later inspect/doctor run.
              if (retiredManifestPath !== undefined) {
                yield* fs.remove(retiredManifestPath, { force: true }).pipe(Effect.ignore);
              }
              if (!(yield* originalPathChanged.pipe(Effect.orElseSucceed(() => true)))) {
                yield* fs.remove(`${targetFile}-shm`, { force: true }).pipe(Effect.ignore);
              }
            }),
          );
        }),
      );
    },
  );

  const removeVerifiedFileOnPosix = Effect.fn("DatabaseMaintenance.removeVerifiedFileOnPosix")(
    function* (targetFile: string, v2Sql: SqlClient.SqlClient, expectedIdentity?: FileIdentity) {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const preLockIdentity = readFileIdentity(targetFile);
          if (preLockIdentity === undefined) {
            const targetMissing = missingDatabaseError(targetFile);
            if (targetMissing) return yield* targetMissing;
          }
          if (
            expectedIdentity !== undefined &&
            !identitiesMatch(preLockIdentity, expectedIdentity)
          ) {
            return yield* new DatabaseInUseError({
              path: targetFile,
              cause: new Error("Legacy database file identity changed before locking"),
            });
          }
          const targetGuard = yield* acquireReadOnlyMigrationGuard(targetFile, {
            busyTimeoutMs: 0,
          }).pipe(Effect.mapError(lockError(targetFile)));
          // Delete the database before WAL to preserve commits if unlink fails.
          const removeFiles = Effect.forEach(
            ["", "-wal", "-shm"],
            (suffix) => fs.remove(targetFile + suffix, { force: true }),
            { discard: true },
          );
          const connection = NodeSqliteClient.layer({ filename: targetFile });
          yield* Effect.gen(function* () {
            const targetSql = yield* SqlClient.SqlClient;
            yield* lockExclusively(targetFile, targetGuard);
            if (expectedIdentity !== undefined) {
              const targetIdentity = readFileIdentity(targetFile);
              if (!identitiesMatch(targetIdentity, expectedIdentity)) {
                yield* releaseExclusiveLock(targetSql).pipe(
                  Effect.andThen(targetGuard.pinBeforeClose),
                );
                return yield* new DatabaseInUseError({
                  path: targetFile,
                  cause: new Error("Legacy database file identity changed before removal"),
                });
              }
            }
            const counts = yield* countLegacyOnlyRecords(targetSql, v2Sql).pipe(
              Effect.tapError(() =>
                releaseExclusiveLock(targetSql).pipe(Effect.andThen(targetGuard.pinBeforeClose)),
              ),
            );
            if (counts.projects > 0 || counts.threads > 0) {
              yield* releaseExclusiveLock(targetSql).pipe(
                Effect.andThen(targetGuard.pinBeforeClose),
              );
              return yield* new LegacyDatabaseHasUnmigratedRecordsError(counts);
            }
            yield* removeFiles;
          }).pipe(Effect.provide(connection));
        }),
      );
    },
  );

  const removeLegacyDatabase = Effect.fn("DatabaseMaintenance.removeLegacyDatabase")(
    function* (
      databasePath: string,
      options?: { readonly expectedLegacyTarget?: LegacyDatabaseTarget | null | undefined },
    ) {
      const legacy = legacyPath(databasePath);
      const isWin32 = (yield* HostProcess.Platform) === "win32";
      const expectedTarget = options?.expectedLegacyTarget;

      const acquireExclusiveV2 = Effect.gen(function* () {
        if ((yield* resolvePath(fs, databasePath)) === undefined) {
          const databaseMissingError = missingDatabaseError(databasePath);
          if (databaseMissingError) return yield* databaseMissingError;
          return yield* new DatabaseMissingError({ path: databasePath });
        }
        const v2Guard = yield* acquireReadOnlyMigrationGuard(databasePath, {
          busyTimeoutMs: 0,
        }).pipe(Effect.mapError(lockError(databasePath)));
        const v2Context = yield* Layer.build(NodeSqliteClient.layer({ filename: databasePath }));
        const v2Sql = Context.get(v2Context, SqlClient.SqlClient);
        yield* lockExclusively(databasePath, v2Guard).pipe(
          Effect.provideService(SqlClient.SqlClient, v2Sql),
        );
        return v2Sql;
      });

      if ((yield* resolvePath(fs, legacy)) === undefined) {
        const legacyMissingError = missingDatabaseError(legacy);
        if (legacyMissingError) return yield* legacyMissingError;
        if (expectedTarget?.kind === "legacy" || expectedTarget === null) {
          if ((yield* findOwnedStageDirs(legacy, isWin32)).length > 0) {
            return yield* new DatabaseInUseError({
              path: legacy,
              cause: new Error(
                "Legacy database state changed since inspection; re-run inspection before retrying",
              ),
            });
          }
          return;
        }
        if ((yield* findOwnedStageDirs(legacy, isWin32)).length === 0) return;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const v2Sql = yield* acquireExclusiveV2;
            // Re-scan owned stage dirs under the V2 EXCLUSIVE lock so a concurrent doctor
            // finishing cleanup cannot leave us acting on a stale manifest or recreated file.
            const ownedStageDirs = yield* findOwnedStageDirs(legacy, isWin32);
            for (const stage of ownedStageDirs) {
              if (
                expectedTarget?.kind === "staged" &&
                !expectedTarget.identities.some((expected) =>
                  identitiesMatch(stage.expectedIdentity, expected),
                )
              ) {
                return yield* new DatabaseInUseError({
                  path: stage.stagedLegacy,
                  cause: new Error("Staged legacy database changed since inspection"),
                });
              }
              if ((yield* resolvePath(fs, stage.stagedLegacy)) === undefined) {
                const stagedMissing = missingDatabaseError(stage.stagedLegacy);
                if (stagedMissing) return yield* stagedMissing;
                yield* cleanupRetiredStageDir(stage.dirPath, stage.stagedLegacy);
                continue;
              }
              if (isWin32) {
                yield* removeVerifiedFileOnWindows({
                  targetFile: stage.stagedLegacy,
                  manifestLegacyPath: legacy,
                  v2Sql,
                  retiredManifestPath: stage.manifestPath,
                  expectedIdentity: stage.expectedIdentity,
                });
              } else {
                yield* removeVerifiedFileOnPosix(stage.stagedLegacy, v2Sql, stage.expectedIdentity);
              }
              yield* cleanupRetiredStageDir(stage.dirPath, stage.stagedLegacy);
            }
            if (!(yield* fs.exists(legacy)) && !(yield* fs.exists(`${legacy}-wal`))) {
              yield* fs.remove(`${legacy}-shm`, { force: true }).pipe(Effect.ignore);
            }
          }),
        );
        return;
      }

      if (expectedTarget?.kind === "staged" || expectedTarget === null) {
        return yield* new DatabaseInUseError({
          path: legacy,
          cause: new Error("A new database appeared at the legacy path since inspection"),
        });
      }
      const expectedIdentity =
        expectedTarget?.kind === "legacy" ? expectedTarget.identity : readFileIdentity(legacy);
      if (expectedIdentity === undefined) {
        return yield* new DatabaseInUseError({
          path: legacy,
          cause: new Error("Legacy database file identity could not be read before locking"),
        });
      }

      yield* Effect.scoped(
        Effect.gen(function* () {
          // Hold an EXCLUSIVE lock on statev2.sqlite for the entire verification and removal flow
          // so concurrent upgrades or row deletions cannot race with legacy removal.
          const v2Sql = yield* acquireExclusiveV2;
          if (isWin32) {
            yield* removeVerifiedFileOnWindows({
              targetFile: legacy,
              manifestLegacyPath: legacy,
              v2Sql,
              expectedIdentity,
            });
          } else {
            yield* removeVerifiedFileOnPosix(legacy, v2Sql, expectedIdentity);
          }
        }),
      );
    },
    (effect, databasePath) =>
      effect.pipe(
        Effect.mapError((cause) =>
          cause._tag === "MigrationError" ||
          cause._tag === "DatabaseInUseError" ||
          cause._tag === "LegacyDatabaseRemoveError" ||
          cause._tag === "LegacyDatabaseHasUnmigratedRecordsError"
            ? cause
            : new LegacyDatabaseRemoveError({ path: legacyPath(databasePath), cause }),
        ),
      ),
  );

  return DatabaseMaintenance.of({ inspect, compact, removeLegacyDatabase });
});

export const layer = Layer.effect(DatabaseMaintenance, make);

/** Settings' Reclaim writes the request; the failure stays for Settings until the next request. */
export const reclaimFiles = (path: Path.Path, databasePath: string) => ({
  request: path.join(path.dirname(databasePath), "reclaim-requested"),
  failure: path.join(path.dirname(databasePath), "reclaim-failed"),
});

/** Runs a repair that Settings requested. The server calls this on exit, once its database is closed. */
export const runRequestedReclaim = Effect.fn("DatabaseMaintenance.runRequestedReclaim")(
  function* (databasePath: string) {
    const fs = yield* FileSystem.FileSystem;
    const files = reclaimFiles(yield* Path.Path, databasePath);
    if (!(yield* fs.exists(files.request))) return;
    // One attempt per request, so a repair killed midway (it rolls back) cannot delay later exits.
    yield* fs.remove(files.request, { force: true });
    yield* Effect.logInfo("Reclaiming database space before the restart. This can take minutes.");
    const maintenance = yield* DatabaseMaintenance;
    yield* maintenance.compact(databasePath).pipe(
      // Worker threads and agent processes can hold the file for a moment after the server stops.
      Effect.retry({
        times: 10,
        while: (error) => error._tag === "DatabaseInUseError",
        schedule: Schedule.spaced("1 second"),
      }),
      Effect.matchEffect({
        onSuccess: (result) =>
          fs
            .remove(files.failure, { force: true })
            .pipe(Effect.andThen(Effect.logInfo("Reclaimed database space", result))),
        onFailure: (error) =>
          fs
            .writeFileString(
              files.failure,
              error._tag === "DatabaseInUseError"
                ? "Another program kept the database open. Close other T3 Code apps and t3 commands on this machine, then try again."
                : error.message,
            )
            .pipe(
              Effect.andThen(Effect.logWarning("Database space reclamation failed", { error })),
            ),
      }),
    );
  },
  Effect.catchCause((cause) => Effect.logWarning("Database space reclamation failed", { cause })),
);

// SQLite's search order for its temporary files (unixTempFileDir in os_unix.c).
const sqliteTempDirectory = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) === "win32") return NodeOS.tmpdir();
  const fs = yield* FileSystem.FileSystem;
  const env = yield* HostProcess.Environment;
  for (const directory of [env.SQLITE_TMPDIR, env.TMPDIR, "/var/tmp", "/usr/tmp", "/tmp"]) {
    if (directory === undefined || directory === "") continue;
    const info = yield* fs.stat(directory).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "Directory") continue;
    // SQLite skips directories it cannot write to and search: osAccess(zDir, 03).
    const usable = yield* Effect.tryPromise({
      try: () => NodeFSP.access(directory, NodeFSP.constants.W_OK | NodeFSP.constants.X_OK),
      catch: (cause) => new DiskSpaceCheckError({ path: directory, cause }),
    }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (usable) return directory;
  }
  return ".";
});

const freeBytes = (directory: string) =>
  Effect.tryPromise({
    try: () => NodeFSP.statfs(directory),
    catch: (cause) => new DiskSpaceCheckError({ path: directory, cause }),
  }).pipe(Effect.map((stats) => stats.bavail * stats.bsize));

/**
 * VACUUM copies the live pages to a temporary file, then writes them again to the WAL.
 * Returns the free space the repair needs when either file system has less, else null.
 */
export const reclaimSpaceShortfall = Effect.fn("DatabaseMaintenance.reclaimSpaceShortfall")(
  function* (databasePath: string, liveBytes: number) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const databaseDirectory = path.dirname(databasePath);
    const tempDirectory = yield* sqliteTempDirectory;
    const copyBytes = Math.ceil(liveBytes * 1.1);
    const [databaseFree, tempFree, databaseDevice, tempDevice] = yield* Effect.all([
      freeBytes(databaseDirectory),
      freeBytes(tempDirectory),
      fs.stat(databaseDirectory).pipe(Effect.map((info) => info.dev)),
      fs.stat(tempDirectory).pipe(Effect.map((info) => info.dev)),
    ]);
    if (databaseDevice === tempDevice) {
      return databaseFree < 2 * copyBytes
        ? { neededBytes: 2 * copyBytes, freeBytes: databaseFree }
        : null;
    }
    if (databaseFree < copyBytes) return { neededBytes: copyBytes, freeBytes: databaseFree };
    return tempFree < copyBytes ? { neededBytes: copyBytes, freeBytes: tempFree } : null;
  },
);
