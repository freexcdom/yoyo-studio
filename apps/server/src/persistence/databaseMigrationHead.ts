// @effect-diagnostics nodeBuiltinImport:off - read synchronously by the preflight subprocess and at startup.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type * as Scope from "effect/Scope";
import * as Migrator from "effect/sql/Migrator";
import * as SqlError from "effect/sql/SqlError";

import { BUILD_MIGRATION_HEAD, checkMigrationHistory } from "./Migrations.ts";

// Creating a new database can discard committed pages in a previous database's WAL.
export function missingDatabaseError(databasePath: string) {
  try {
    // SQLite keeps the WAL beside the link target, which realpath can no longer resolve.
    if (NodeFS.lstatSync(databasePath, { throwIfNoEntry: false })?.isSymbolicLink()) {
      return new Migrator.MigrationError({
        kind: "Failed",
        message: `The database link at ${databasePath} points to a missing file. Quit T3 Code and preserve the -wal and -shm files beside the target. Restore the matching database or repair the link before restarting.`,
      });
    }
    const wal = NodeFS.statSync(`${databasePath}-wal`, { throwIfNoEntry: false });
    if (!wal || wal.size === 0) return;
  } catch {
    // If the WAL cannot be inspected, do not assume it is empty.
  }
  return new Migrator.MigrationError({
    // Desktop treats BadState as a version mismatch. Only restoring the file can help here.
    kind: "Failed",
    message: `The database at ${databasePath} is missing. Its write-ahead log may contain committed changes. Quit T3 Code and preserve the -wal and -shm files. Restore the matching database file or a complete backup before restarting.`,
  });
}

/** Read the history startup will see. An unreadable history is unknown. */
export function recordedMigrations(
  databasePath: string,
): ReadonlyArray<{ readonly id: number; readonly name: string }> | Migrator.MigrationError | null {
  let db: NodeSqlite.DatabaseSync;
  try {
    db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  } catch {
    if (NodeFS.existsSync(databasePath)) return null;
    const error = missingDatabaseError(databasePath);
    if (error) return error;
    // The first V2 start imports this file before running migrations.
    return NodePath.basename(databasePath) === "statev2.sqlite"
      ? recordedMigrations(NodePath.join(NodePath.dirname(databasePath), "state.sqlite"))
      : [];
  }
  try {
    const hasTable = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'",
      )
      .get();
    if (hasTable === undefined) return [];
    return db
      .prepare("SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id")
      .all()
      .map((row) => ({ id: Number(row.migration_id), name: String(row.name) }));
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {
      // A read-only handle has nothing to flush; the result above already stands.
    }
  }
}

export interface ReadOnlyMigrationGuard {
  readonly release: Effect.Effect<void>;
  /** Re-acquires a read-only WAL pin in the outer scope so inner writer close cannot checkpoint. */
  readonly pinBeforeClose: Effect.Effect<void>;
}

export const noopMigrationGuard: ReadOnlyMigrationGuard = {
  release: Effect.void,
  pinBeforeClose: Effect.void,
};

const openReadOnlyPin = (databasePath: string, busyTimeoutMs: number) => {
  const db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      db.exec("ROLLBACK");
    } catch {
      // No active transaction when setup failed before BEGIN.
    }
    try {
      db.close();
    } catch {
      // A read-only handle has nothing to flush.
    }
  };
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}; BEGIN; SELECT 1 FROM sqlite_master LIMIT 1;`);
    return { db, release };
  } catch (cause) {
    release();
    throw cause;
  }
};

/**
 * Registers an outer-scope read-only WAL pin handle without opening the file yet (for new DB paths).
 */
export const makeReadOnlyWalPinGuard = Effect.fn("makeReadOnlyWalPinGuard")(function* (
  databasePath: string,
): Effect.fn.Return<ReadOnlyMigrationGuard, never, Scope.Scope> {
  let currentRelease: (() => void) | undefined;
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      const release = currentRelease;
      currentRelease = undefined;
      release?.();
    }),
  );
  return {
    release: Effect.sync(() => {
      const release = currentRelease;
      currentRelease = undefined;
      release?.();
    }),
    pinBeforeClose: Effect.sync(() => {
      if (currentRelease !== undefined) return;
      try {
        currentRelease = openReadOnlyPin(databasePath, 100).release;
      } catch {
        // Best-effort pin if the file cannot be opened read-only.
      }
    }),
  };
});

/**
 * Validates an existing database read-only and keeps a read snapshot open until released.
 * Holding a read mark prevents a rejected writer open/close from checkpointing a newer WAL.
 */
export const acquireReadOnlyMigrationGuard = Effect.fn("acquireReadOnlyMigrationGuard")(function* (
  databasePath: string,
  options?: { readonly busyTimeoutMs?: number },
): Effect.fn.Return<
  ReadOnlyMigrationGuard,
  Migrator.MigrationError | SqlError.SqlError,
  Scope.Scope
> {
  const busyTimeoutMs = options?.busyTimeoutMs ?? 5000;
  const guard = yield* Effect.try({
    try: () => {
      const pin = openReadOnlyPin(databasePath, busyTimeoutMs);
      try {
        const hasTable = pin.db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'",
          )
          .get();
        if (hasTable !== undefined) {
          const recorded = pin.db
            .prepare(
              "SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id",
            )
            .all()
            .map((row) => ({ id: Number(row.id), name: String(row.name) }));
          const result = checkMigrationHistory(recorded);
          if (result.reason !== undefined) {
            pin.release();
            return {
              _tag: "incompatible" as const,
              error: new Migrator.MigrationError({ kind: "BadState", message: result.reason }),
            };
          }
        }
        return { _tag: "acquired" as const, release: pin.release };
      } catch (cause) {
        pin.release();
        throw cause;
      }
    },
    catch: (cause) => {
      if (
        Predicate.hasProperty(cause, "errcode") &&
        typeof cause.errcode === "number" &&
        !Predicate.hasProperty(cause, "errno")
      ) {
        Object.assign(cause, { errno: cause.errcode });
      }
      return new SqlError.SqlError({
        reason: SqlError.classifySqliteError(cause, {
          message: "Failed to open database",
          operation: "open",
        }),
      });
    },
  });
  if (guard._tag === "incompatible") return yield* guard.error;
  let currentRelease: (() => void) | undefined = guard.release;
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      const release = currentRelease;
      currentRelease = undefined;
      release?.();
    }),
  );
  return {
    release: Effect.sync(() => {
      const release = currentRelease;
      currentRelease = undefined;
      release?.();
    }),
    pinBeforeClose: Effect.sync(() => {
      if (currentRelease !== undefined) return;
      try {
        currentRelease = openReadOnlyPin(databasePath, 100).release;
      } catch {
        // Best-effort pin if the file cannot be opened read-only.
      }
    }),
  };
});

/** Highest migration the database holds once this build's startup migrations have run. A newer
 * build may have recorded more than this build knows. Undefined when the database is unreadable. */
export function databaseMigrationHead(databasePath: string): number | undefined {
  const recorded = recordedMigrations(databasePath);
  return recorded === null || "message" in recorded
    ? undefined
    : Math.max(BUILD_MIGRATION_HEAD, ...recorded.map(({ id }) => id));
}

const isProcessAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

const removeLockPath = (databasePath: string) => `${databasePath}.remove-lock`;

const isRemoveLockActive = (lockPath: string): boolean => {
  try {
    const raw = NodeFS.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as { readonly pid?: unknown };
    if (typeof parsed.pid === "number" && !isProcessAlive(parsed.pid)) {
      return false;
    }
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return false;
    }
    // Unreadable or partially written lock file: treat as active rather than racing.
    return true;
  }
};

const removeLockBusyError = (databasePath: string) =>
  new SqlError.SqlError({
    reason: SqlError.classifySqliteError(
      Object.assign(
        new Error(`Database ${databasePath} is locked for removal by another T3 Code process`),
        { code: "ERR_SQLITE_ERROR", errcode: 5, errno: 5 },
      ),
      {
        message: `Database ${databasePath} is locked for removal by another T3 Code process`,
        operation: "open",
      },
    ),
  });

export const assertNoActiveRemoveLock = Effect.fn("assertNoActiveRemoveLock")(function* (
  databasePath: string,
) {
  if (isRemoveLockActive(removeLockPath(databasePath))) {
    return yield* removeLockBusyError(databasePath);
  }
});

/**
 * Coordinates Windows legacy database removal with Sqlite.layerFromPath so a concurrent opener
 * cannot reopen a database and switch it back to WAL between exclusive close and staging rename.
 */
export const acquireRemoveLock = Effect.fn("acquireRemoveLock")(function* (
  databasePath: string,
): Effect.fn.Return<void, SqlError.SqlError, Scope.Scope> {
  const lockPath = removeLockPath(databasePath);
  const payload = `{"pid":${process.pid}}`;
  const tryCreate = (): boolean => {
    const fd = NodeFS.openSync(lockPath, "wx");
    try {
      NodeFS.writeFileSync(fd, payload, "utf8");
    } finally {
      NodeFS.closeSync(fd);
    }
    return true;
  };
  const acquired = yield* Effect.try({
    try: () => {
      try {
        return tryCreate();
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
          throw error;
        }
        if (isRemoveLockActive(lockPath)) {
          return false;
        }
        try {
          NodeFS.unlinkSync(lockPath);
        } catch (unlinkError) {
          if (
            !(
              unlinkError instanceof Error &&
              "code" in unlinkError &&
              unlinkError.code === "ENOENT"
            )
          ) {
            throw unlinkError;
          }
        }
        try {
          return tryCreate();
        } catch (retryError) {
          if (retryError instanceof Error && "code" in retryError && retryError.code === "EEXIST") {
            return false;
          }
          throw retryError;
        }
      }
    },
    catch: (cause) =>
      new SqlError.SqlError({
        reason: SqlError.classifySqliteError(cause, {
          message: "Failed to acquire database removal lock",
          operation: "open",
        }),
      }),
  });
  if (!acquired) {
    return yield* removeLockBusyError(databasePath);
  }
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      try {
        NodeFS.unlinkSync(lockPath);
      } catch {
        // Lock already removed.
      }
    }),
  );
});

export interface FileIdentity {
  readonly dev: string;
  readonly ino: string;
}

/** Reads 64-bit (dev, ino) file identity, which is preserved across same-volume rename on NTFS and POSIX. */
export const readFileIdentity = (filePath: string): FileIdentity | undefined => {
  try {
    const stat = NodeFS.statSync(filePath, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined || !stat.isFile()) return undefined;
    return { dev: String(stat.dev), ino: String(stat.ino) };
  } catch {
    return undefined;
  }
};

const isReadOnlyEmptyWal = (walPath: string): boolean => {
  try {
    const stat = NodeFS.statSync(walPath, { throwIfNoEntry: false });
    return stat !== undefined && stat.isFile() && stat.size === 0 && (stat.mode & 0o222) === 0;
  } catch {
    return false;
  }
};

/** Removes a stale 0-byte read-only WAL guard left behind by a hard-killed removal. */
export const clearStaleReadOnlyWalGuard = Effect.fn("clearStaleReadOnlyWalGuard")(function* (
  databasePath: string,
) {
  const walPath = `${databasePath}-wal`;
  if (!isReadOnlyEmptyWal(walPath)) return;
  // Acquire the shared removal lock before touching the guard so an active removal's guard is never cleared.
  yield* Effect.scoped(
    Effect.gen(function* () {
      yield* acquireRemoveLock(databasePath);
      yield* Effect.sync(() => {
        if (!isReadOnlyEmptyWal(walPath)) return;
        try {
          NodeFS.chmodSync(walPath, 0o666);
          NodeFS.unlinkSync(walPath);
        } catch {
          // Best-effort cleanup; if held open, startup surfaces the underlying error.
        }
      });
    }),
  );
});

export interface ReadOnlyWalCreationGuard {
  readonly hasNonEmptyWal: Effect.Effect<boolean>;
  readonly releaseIfEmpty: Effect.Effect<void>;
}

/**
 * Places a 0-byte read-only -wal file (Windows FILE_ATTRIBUTE_READONLY) while holding EXCLUSIVE
 * lock in DELETE mode, so even uncooperative older SQLite binaries cannot write to -wal between
 * close and staging rename, while normal DELETE-mode writes still land in the main file.
 */
export const acquireReadOnlyWalCreationGuard = Effect.fn("acquireReadOnlyWalCreationGuard")(
  function* (
    databasePath: string,
  ): Effect.fn.Return<ReadOnlyWalCreationGuard, SqlError.SqlError, Scope.Scope> {
    const walPath = `${databasePath}-wal`;
    let released = false;
    const releaseSync = () => {
      if (released) return;
      try {
        const stat = NodeFS.statSync(walPath, { throwIfNoEntry: false });
        if (stat === undefined) {
          released = true;
          return;
        }
        // Never unlink a WAL that gained bytes.
        if (stat.size > 0) return;
        NodeFS.chmodSync(walPath, 0o666);
        NodeFS.unlinkSync(walPath);
        released = true;
      } catch {
        // Best-effort cleanup.
      }
    };

    const acquired = yield* Effect.try({
      try: () => {
        try {
          const fd = NodeFS.openSync(walPath, "wx");
          NodeFS.closeSync(fd);
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
            throw error;
          }
          const stat = NodeFS.statSync(walPath, { throwIfNoEntry: false });
          if (stat !== undefined && stat.size > 0) {
            return false;
          }
        }
        NodeFS.chmodSync(walPath, 0o444);
        return true;
      },
      catch: (cause) =>
        new SqlError.SqlError({
          reason: SqlError.classifySqliteError(cause, {
            message: "Failed to place read-only WAL creation guard",
            operation: "open",
          }),
        }),
    });
    if (!acquired) {
      return yield* removeLockBusyError(databasePath);
    }
    yield* Effect.addFinalizer(() => Effect.sync(releaseSync));
    return {
      hasNonEmptyWal: Effect.sync(() => {
        try {
          const stat = NodeFS.statSync(walPath, { throwIfNoEntry: false });
          return stat !== undefined && stat.size > 0;
        } catch {
          return true;
        }
      }),
      releaseIfEmpty: Effect.sync(releaseSync),
    };
  },
);
