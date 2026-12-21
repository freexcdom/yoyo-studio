// @effect-diagnostics nodeBuiltinImport:off - randomUUID generates collision-free sibling trash directory names.
import { GitCommandError } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as NodeCrypto from "node:crypto";

import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { removeEmptyDirectory } from "./removeEmptyDirectory.ts";

const INDEX_LIST_MAX_BYTES = 64 * 1024 * 1024;
const STDERR_TAIL_CHARS = 2000;
export const WORKTREE_TRASH_PREFIX = ".t3-worktree-trash-";
const WORKTREE_TRASH_MANIFEST_FILE = "worktree-trash.json";
const DEFAULT_TRASH_DELETE_RETRY_DELAYS_MS = [100, 250, 500, 1_000, 2_000] as const;
const RETRYABLE_TRASH_ERROR_CODES = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);
const RETRYABLE_PLATFORM_ERROR_TAGS = new Set(["Busy", "PermissionDenied"]);

const stagingTrashPaths = new Set<string>();
const activeTrashPaths = new Set<string>();
const manifestLocks = new Map<string, Semaphore.Semaphore>();

const WorktreeTrashRecordSchema = Schema.Struct({
  trashPath: Schema.String,
  committedAt: Schema.String,
});

const WorktreeTrashManifestJson = Schema.fromJsonString(Schema.Array(WorktreeTrashRecordSchema));
const decodeWorktreeTrashManifest = Schema.decodeUnknownEffect(WorktreeTrashManifestJson);
const encodeWorktreeTrashManifest = Schema.encodeEffect(WorktreeTrashManifestJson);

type WorktreeTrashRecord = Schema.Schema.Type<typeof WorktreeTrashRecordSchema>;

export function isWorktreeTrashName(name: string): boolean {
  return name.startsWith(WORKTREE_TRASH_PREFIX);
}

function trashPathKey(target: string, isWindows: boolean): string {
  return isWindows ? target.toLowerCase() : target;
}

function manifestLockFor(stateDir: string, isWindows: boolean): Semaphore.Semaphore {
  const key = trashPathKey(stateDir, isWindows);
  let lock = manifestLocks.get(key);
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1);
    manifestLocks.set(key, lock);
  }
  return lock;
}

function worktreeTrashManifestPath(stateDir: string, path: Path.Path): string {
  return path.join(stateDir, WORKTREE_TRASH_MANIFEST_FILE);
}

export function isWorktreeTrashDeletionInFlight(target: string, isWindows: boolean): boolean {
  const key = trashPathKey(target, isWindows);
  return stagingTrashPaths.has(key) || activeTrashPaths.has(key);
}

const readCommittedWorktreeTrashUnlocked = Effect.fn(
  "WorktreeRemoval.readCommittedWorktreeTrashUnlocked",
)(function* (stateDir: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifestPath = worktreeTrashManifestPath(stateDir, path);
  return yield* fileSystem.readFileString(manifestPath).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("[]")),
    Effect.flatMap(decodeWorktreeTrashManifest),
  );
});

const writeCommittedWorktreeTrashUnlocked = Effect.fn(
  "WorktreeRemoval.writeCommittedWorktreeTrashUnlocked",
)(function* (stateDir: string, records: ReadonlyArray<WorktreeTrashRecord>) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifestPath = worktreeTrashManifestPath(stateDir, path);
  if (records.length === 0) {
    yield* fileSystem.remove(manifestPath, { force: true });
    return;
  }
  const encoded = yield* encodeWorktreeTrashManifest(records);
  yield* writeFileStringAtomically({
    filePath: manifestPath,
    contents: `${encoded}\n`,
  });
});

export const readCommittedWorktreeTrash = Effect.fn("WorktreeRemoval.readCommittedWorktreeTrash")(
  function* (stateDir: string) {
    const path = yield* Path.Path;
    const isWindows = yield* HostProcess.isWindows;
    const lock = manifestLockFor(path.resolve(stateDir), isWindows);
    return yield* lock.withPermits(1)(readCommittedWorktreeTrashUnlocked(stateDir));
  },
);

export const recordCommittedWorktreeTrash = Effect.fn(
  "WorktreeRemoval.recordCommittedWorktreeTrash",
)(function* (stateDir: string, trashPath: string) {
  const path = yield* Path.Path;
  const isWindows = yield* HostProcess.isWindows;
  const resolvedStateDir = path.resolve(stateDir);
  const resolvedTrashPath = path.resolve(trashPath);
  const targetKey = trashPathKey(resolvedTrashPath, isWindows);
  const lock = manifestLockFor(resolvedStateDir, isWindows);
  const committedAt = DateTime.formatIso(yield* DateTime.now);
  yield* lock.withPermits(1)(
    Effect.gen(function* () {
      const existing = yield* readCommittedWorktreeTrashUnlocked(resolvedStateDir);
      const filtered = existing.filter(
        (record) => trashPathKey(path.resolve(record.trashPath), isWindows) !== targetKey,
      );
      yield* writeCommittedWorktreeTrashUnlocked(resolvedStateDir, [
        ...filtered,
        { trashPath: resolvedTrashPath, committedAt },
      ]);
    }),
  );
});

export const removeCommittedWorktreeTrashRecord = Effect.fn(
  "WorktreeRemoval.removeCommittedWorktreeTrashRecord",
)(function* (stateDir: string, trashPath: string) {
  const path = yield* Path.Path;
  const isWindows = yield* HostProcess.isWindows;
  const resolvedStateDir = path.resolve(stateDir);
  const targetKey = trashPathKey(path.resolve(trashPath), isWindows);
  const lock = manifestLockFor(resolvedStateDir, isWindows);
  yield* lock.withPermits(1)(
    Effect.gen(function* () {
      const existing = yield* readCommittedWorktreeTrashUnlocked(resolvedStateDir);
      const remaining = existing.filter(
        (record) => trashPathKey(path.resolve(record.trashPath), isWindows) !== targetKey,
      );
      if (remaining.length !== existing.length) {
        yield* writeCommittedWorktreeTrashUnlocked(resolvedStateDir, remaining);
      }
    }),
  );
});

function isRetryableTrashRemoveError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if (
    "code" in error &&
    typeof error.code === "string" &&
    RETRYABLE_TRASH_ERROR_CODES.has(error.code)
  ) {
    return true;
  }
  if (
    "_tag" in error &&
    typeof error._tag === "string" &&
    RETRYABLE_PLATFORM_ERROR_TAGS.has(error._tag)
  ) {
    return true;
  }
  if ("reason" in error && isRetryableTrashRemoveError(error.reason)) return true;
  if ("cause" in error && isRetryableTrashRemoveError(error.cause)) return true;
  return false;
}

/**
 * Deletes a committed `.t3-worktree-trash-*` directory recursively with bounded
 * exponential backoff for transient file locks. Never follows symlinks.
 */
export const removeWorktreeTrashDirectory = Effect.fn(
  "WorktreeRemoval.removeWorktreeTrashDirectory",
)(function* (
  trashPath: string,
  options?: {
    readonly retryDelaysMs?: ReadonlyArray<number>;
    readonly stateDir?: string;
  },
): Effect.fn.Return<boolean, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!isWorktreeTrashName(path.basename(trashPath))) {
    yield* Effect.logWarning(
      "WorktreeRemoval.removeWorktreeTrashDirectory: refused non-trash path",
      { path: trashPath },
    );
    return false;
  }
  const isWindows = yield* HostProcess.isWindows;
  const resolved = path.resolve(trashPath);
  const resolvedKey = trashPathKey(resolved, isWindows);
  if (stagingTrashPaths.has(resolvedKey) || activeTrashPaths.has(resolvedKey)) return false;
  activeTrashPaths.add(resolvedKey);
  const trackedKeys = [resolvedKey];
  return yield* Effect.gen(function* () {
    // Never delete or follow a symlink disguised as a trash folder.
    if (Option.isSome(yield* fileSystem.readLink(trashPath).pipe(Effect.option))) {
      yield* Effect.logWarning(
        "WorktreeRemoval.removeWorktreeTrashDirectory: skipped symlinked trash path",
        { path: trashPath },
      );
      return false;
    }
    const realKey = trashPathKey(
      yield* fileSystem.realPath(trashPath).pipe(Effect.orElseSucceed(() => resolved)),
      isWindows,
    );
    if (realKey !== resolvedKey) {
      if (stagingTrashPaths.has(realKey) || activeTrashPaths.has(realKey)) return false;
      activeTrashPaths.add(realKey);
      trackedKeys.push(realKey);
    }
    const delays = options?.retryDelaysMs ?? DEFAULT_TRASH_DELETE_RETRY_DELAYS_MS;
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      const result = yield* fileSystem
        .remove(trashPath, { recursive: true, force: true })
        .pipe(Effect.result);
      if (result._tag === "Success") {
        if (options?.stateDir !== undefined) {
          yield* removeCommittedWorktreeTrashRecord(options.stateDir, resolved).pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                "WorktreeRemoval.removeWorktreeTrashDirectory: failed to clear committed trash record",
                { path: resolved, error },
              ),
            ),
          );
        }
        return true;
      }
      const delayMs = delays[attempt];
      if (delayMs !== undefined && isRetryableTrashRemoveError(result.failure)) {
        yield* Effect.sleep(`${delayMs} millis`);
        continue;
      }
      yield* Effect.logWarning(
        "WorktreeRemoval.removeWorktreeTrashDirectory: failed to remove trashed worktree",
        { path: trashPath, attempts: attempt + 1, error: result.failure },
      );
      return false;
    }
    return false;
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        for (const key of trackedKeys) {
          activeTrashPaths.delete(key);
        }
      }),
    ),
  );
});

/**
 * git-annex replaces a linked worktree's `.git` file with a symlink to its admin
 * directory, so its symlinks into `.git/annex` resolve. Git then refuses to remove it.
 */
const annexedAdminDir = Effect.fn("WorktreeRemoval.annexedAdminDir")(
  function* (worktreePath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const adminDir = path.resolve(
      worktreePath,
      yield* fileSystem.readLink(path.join(worktreePath, ".git")),
    );
    const pointsBackTo = path.dirname(
      path.resolve(
        adminDir,
        (yield* fileSystem.readFileString(path.join(adminDir, "gitdir"))).trim(),
      ),
    );
    return (yield* fileSystem.realPath(pointsBackTo)) === (yield* fileSystem.realPath(worktreePath))
      ? Option.some(adminDir)
      : Option.none();
  },
  Effect.orElseSucceed(() => Option.none<string>()),
);

export const isLinkedWorktree = Effect.fn("WorktreeRemoval.isLinkedWorktree")(function* (
  worktreePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return (
    (yield* fileSystem.stat(path.join(worktreePath, ".git"))).type === "File" ||
    Option.isSome(yield* annexedAdminDir(worktreePath))
  );
});

/**
 * Node's recursive `rm` queues every unlink on the libuv pool that all of the server's file I/O
 * shares, so a worktree with `node_modules` would stall unrelated reads for minutes. A child
 * process deletes it on its own pool instead, and returns why it failed, if it did.
 */
const removeContentsExceptGit = Effect.fn("WorktreeRemoval.removeContentsExceptGit")(function* (
  worktreePath: string,
) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // In a bundle import.meta.url is bin.mjs; development and tests use this source module.
  const entry = yield* path
    .fromFileUrl(
      new URL(import.meta.url.endsWith(".ts") ? "../bin.ts" : "./bin.mjs", import.meta.url),
    )
    .pipe(Effect.orDie);
  const child = yield* spawner.spawn(
    ChildProcess.make(
      yield* HostProcess.ExecutablePath,
      [
        ...((yield* HostProcess.IsExecutable) ? [] : [entry]),
        "__remove-worktree-contents",
        worktreePath,
      ],
      {
        env: { ...(yield* HostProcess.Environment), ELECTRON_RUN_AS_NODE: "1" },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
        windowsHide: true,
      },
    ),
  );
  const [stderr, exitCode] = yield* Effect.all(
    [child.stderr.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
    { concurrency: 2 },
  );
  return exitCode === 0
    ? undefined
    : stderr.trim().slice(-STDERR_TAIL_CHARS) || `exited with code ${exitCode}`;
}, Effect.scoped);

function worktreeListContainsAny(
  porcelainStdout: string,
  targets: ReadonlySet<string>,
  path: Path.Path,
  isWindows: boolean,
): boolean {
  for (const line of porcelainStdout.split(/\r?\n/)) {
    if (!line.startsWith("worktree ")) continue;
    const resolved = path.resolve(line.slice("worktree ".length));
    if (targets.has(trashPathKey(resolved, isWindows))) return true;
  }
  return false;
}

/**
 * Removes a verified linked worktree by mirroring Git's safety checks, atomically
 * renaming to a sibling trash folder, deregistering only that worktree's admin
 * directory, recording the committed trash path, and deleting in the background.
 */
export const removeLinkedWorktree = Effect.fn("WorktreeRemoval.removeLinkedWorktree")(function* <
  A,
  E,
  R,
>(input: {
  readonly operation: string;
  readonly cwd: string;
  readonly worktreePath: string;
  readonly force: boolean;
  readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
  readonly run: (args: ReadonlyArray<string>, cwd?: string) => Effect.Effect<A, E, R>;
  readonly asyncRemoval?: {
    readonly stateDir: string;
    readonly resultOnSuccess: A;
    readonly scheduleBackgroundDelete: (trashPath: string) => Effect.Effect<void>;
    readonly beforeCommit?: (trashPath: string) => Effect.Effect<void>;
  };
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isWindows = yield* HostProcess.isWindows;
  const worktreePath = input.worktreePath;
  const gitEntryName = isWindows
    ? ((yield* fileSystem.readDirectory(worktreePath).pipe(Effect.orElseSucceed(() => []))).find(
        (entry) => entry.toLowerCase() === ".git",
      ) ?? ".git")
    : ".git";
  const gitFile = path.join(worktreePath, gitEntryName);
  // Git refuses to remove a worktree with untracked files unless forced, but
  // its check honors `status.showUntrackedFiles=no` and would delete them.
  const statusConfig = ["-c", "status.showUntrackedFiles=normal"];
  // Git's own refusals, worded the way it prints them.
  const refuse = (message: string, cause?: unknown) =>
    new GitCommandError({
      operation: input.operation,
      command: "git worktree remove",
      cwd: input.cwd,
      detail: `fatal: ${message}`,
      ...(cause === undefined ? {} : { cause }),
    });
  const annexed = yield* annexedAdminDir(worktreePath);
  if (Option.isSome(annexed)) {
    const adminDir = annexed.value;
    const writeGitFile = fileSystem.writeFileString(gitFile, `gitdir: ${adminDir}\n`);
    // A kept worktree's annexed files resolve only through the symlink; a gitdir
    // file is the fallback when it cannot be recreated.
    yield* Effect.addFinalizer(() =>
      fileSystem.exists(worktreePath).pipe(
        Effect.flatMap((kept) =>
          kept
            ? fileSystem.remove(gitFile, { force: true }).pipe(
                Effect.andThen(fileSystem.symlink(adminDir, gitFile)),
                Effect.catch(() => writeGitFile),
              )
            : Effect.void,
        ),
        Effect.ignore,
      ),
    );
    yield* fileSystem.remove(gitFile).pipe(
      Effect.andThen(writeGitFile),
      Effect.mapError((cause) => refuse(`failed to replace '${gitFile}'`, cause)),
    );
  }
  const runSyncGitRemove = () =>
    input.run([
      ...statusConfig,
      "worktree",
      "remove",
      ...(input.force ? ["--force"] : []),
      "--",
      worktreePath,
    ]);

  const useManagedRemoval = isWindows || input.asyncRemoval !== undefined;
  const isSymlinkWorktree = Option.isSome(
    yield* fileSystem.readLink(worktreePath).pipe(Effect.option),
  );
  const linked =
    useManagedRemoval &&
    !isSymlinkWorktree &&
    (yield* fileSystem.stat(gitFile).pipe(
      Effect.map((info) => info.type === "File"),
      Effect.orElseSucceed(() => false),
    ));
  if (!linked) {
    return yield* runSyncGitRemove();
  }

  const gitOutput = (cwd: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
    input
      .execute({
        operation: input.operation,
        cwd,
        args,
        maxOutputBytes: INDEX_LIST_MAX_BYTES,
        ...(env === undefined ? {} : { env }),
      })
      .pipe(Effect.map((result) => result.stdout));
  const normalizePath = (value: string) => trashPathKey(value, isWindows);
  const samePath = (left: string, right: string) =>
    Effect.all([fileSystem.realPath(left), fileSystem.realPath(right)]).pipe(
      Effect.map(([a, b]) => normalizePath(a) === normalizePath(b)),
      Effect.orElseSucceed(() => false),
    );

  // A registered worktree of this repository: its `.git` file names an admin
  // directory under the common `worktrees/`, whose `gitdir` points back.
  const notAWorktree = refuse(`'${worktreePath}' is not a working tree`);
  const adminDir = path.resolve(
    worktreePath,
    (yield* gitOutput(worktreePath, ["rev-parse", "--absolute-git-dir"]).pipe(
      Effect.mapError(() => notAWorktree),
    )).trim(),
  );
  const commonDir = path.resolve(
    input.cwd,
    (yield* gitOutput(input.cwd, ["rev-parse", "--git-common-dir"])).trim(),
  );
  const pointsBack = yield* fileSystem.readFileString(path.join(adminDir, "gitdir")).pipe(
    Effect.flatMap((gitdir) => samePath(path.resolve(adminDir, gitdir.trim()), gitFile)),
    Effect.orElseSucceed(() => false),
  );
  if (!pointsBack || !(yield* samePath(path.dirname(adminDir), path.join(commonDir, "worktrees"))))
    return yield* notAWorktree;
  // Git counts the file's existence as a lock. T3 passes at most one
  // `--force`, which never removes a locked worktree. Anything but a
  // confirmed absence refuses.
  const lockFile = path.join(adminDir, "locked");
  const locked = yield* fileSystem.stat(lockFile).pipe(
    Effect.as(true),
    Effect.catch((error) =>
      error.reason._tag === "NotFound"
        ? Effect.succeed(false)
        : Effect.fail(refuse(`cannot inspect the lock of '${worktreePath}'`, error)),
    ),
  );
  if (locked) {
    const reason = (yield* fileSystem.readFileString(lockFile).pipe(Effect.option)).pipe(
      Option.map((text) => text.trim()),
      Option.getOrElse(() => ""),
    );
    return yield* refuse(
      reason === ""
        ? "cannot remove a locked working tree;\nuse 'remove -f -f' to override or unlock first"
        : `cannot remove a locked working tree, lock reason: ${reason}\nuse 'remove -f -f' to override or unlock first`,
    );
  }
  if (!input.force) {
    // Bound like Git's own check, so `core.worktree` can't point it elsewhere.
    const boundEnv = { GIT_DIR: gitFile, GIT_WORK_TREE: worktreePath };
    const submodules = refuse("working trees containing submodules cannot be moved or removed");
    // An unreadable path counts as present, so a doubt refuses.
    const present = (target: string) =>
      fileSystem.exists(target).pipe(Effect.orElseSucceed(() => true));
    if (yield* present(path.join(adminDir, "modules"))) return yield* submodules;
    const index = yield* gitOutput(worktreePath, ["ls-files", "--stage", "-z"], boundEnv);
    for (const entry of index.split("\0")) {
      if (!entry.startsWith("160000 ")) continue;
      const submodule = entry.slice(entry.indexOf("\t") + 1);
      if (yield* present(path.join(worktreePath, submodule, ".git"))) return yield* submodules;
    }
    const status = yield* gitOutput(
      worktreePath,
      [...statusConfig, "status", "--porcelain", "--ignore-submodules=none"],
      boundEnv,
    );
    if (status !== "")
      return yield* refuse(
        `'${worktreePath}' contains modified or untracked files, use --force to delete it`,
      );
  }

  const asyncRemoval = input.asyncRemoval;
  const parentDir = path.dirname(worktreePath);
  const realWorktreePath = yield* fileSystem
    .realPath(worktreePath)
    .pipe(Effect.orElseSucceed(() => path.resolve(worktreePath)));
  const cwdInsideWorktree = yield* fileSystem.realPath(input.cwd).pipe(
    Effect.map((realCwd) => {
      const a = normalizePath(realCwd);
      const b = normalizePath(realWorktreePath);
      return a === b || a.startsWith(`${b}${path.sep}`);
    }),
    Effect.orElseSucceed(() => true),
  );
  const adminIsRealDir = yield* Effect.gen(function* () {
    if (Option.isSome(yield* fileSystem.readLink(adminDir).pipe(Effect.option))) return false;
    return (yield* fileSystem.stat(adminDir)).type === "Directory";
  }).pipe(Effect.orElseSucceed(() => false));

  if (
    asyncRemoval !== undefined &&
    parentDir !== worktreePath &&
    !cwdInsideWorktree &&
    adminIsRealDir
  ) {
    const token = NodeCrypto.randomUUID();
    const trashPath = path.join(parentDir, `${WORKTREE_TRASH_PREFIX}${token}`);
    const adminBackupDir = path.join(commonDir, `${WORKTREE_TRASH_PREFIX}admin-${token}`);
    const resolvedTrash = path.resolve(trashPath);
    const worktreeTargets = new Set([
      normalizePath(path.resolve(worktreePath)),
      normalizePath(realWorktreePath),
    ]);
    const trackedStagingKeys = [normalizePath(resolvedTrash)];
    const releaseStaging = Effect.sync(() => {
      for (const key of trackedStagingKeys) {
        stagingTrashPaths.delete(key);
      }
    });

    let renamedWorktree = false;
    let movedAdminDir = false;
    let committed = false;

    const fastPathResult = yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        // Reserve in-flight staging state before renaming so concurrent scanners never race.
        for (const key of trackedStagingKeys) {
          stagingTrashPaths.add(key);
        }
        const renamed = yield* fileSystem.rename(worktreePath, trashPath).pipe(Effect.result);
        if (renamed._tag === "Failure") {
          yield* Effect.logDebug(
            "WorktreeRemoval.removeLinkedWorktree: atomic trash rename failed, falling back to synchronous removal",
            { path: worktreePath, error: renamed.failure },
          );
          return Option.none<A>();
        }
        renamedWorktree = true;

        const realTrashKey = normalizePath(
          yield* fileSystem.realPath(trashPath).pipe(Effect.orElseSucceed(() => resolvedTrash)),
        );
        if (!trackedStagingKeys.includes(realTrashKey)) {
          trackedStagingKeys.push(realTrashKey);
          stagingTrashPaths.add(realTrashKey);
        }

        // Deregister ONLY this worktree's verified admin directory while uninterruptible
        // so a pending native rename callback cannot strand the admin backup on interrupt.
        yield* fileSystem
          .rename(adminDir, adminBackupDir)
          .pipe(
            Effect.mapError((cause) =>
              refuse(`failed to deregister worktree metadata for '${worktreePath}'`, cause),
            ),
          );
        movedAdminDir = true;

        yield* restore(
          Effect.gen(function* () {
            if (yield* fileSystem.exists(adminDir).pipe(Effect.orElseSucceed(() => true))) {
              return yield* refuse(
                `worktree metadata '${adminDir}' still exists after deregistration`,
              );
            }
            const listed = yield* gitOutput(input.cwd, ["worktree", "list", "--porcelain"]);
            if (worktreeListContainsAny(listed, worktreeTargets, path, isWindows)) {
              return yield* refuse(
                `worktree '${worktreePath}' is still registered after metadata removal`,
              );
            }
            if (asyncRemoval.beforeCommit !== undefined) {
              yield* asyncRemoval.beforeCommit(trashPath);
            }
          }),
        );

        // Commit durably while uninterruptible so manifest state and rollback never diverge.
        yield* recordCommittedWorktreeTrash(asyncRemoval.stateDir, trashPath).pipe(
          Effect.mapError((cause) =>
            refuse(`failed to record committed worktree trash for '${worktreePath}'`, cause),
          ),
        );
        committed = true;

        yield* fileSystem
          .remove(adminBackupDir, { recursive: true, force: true })
          .pipe(Effect.ignore);
        yield* releaseStaging;
        yield* asyncRemoval.scheduleBackgroundDelete(trashPath);
        return Option.some(asyncRemoval.resultOnSuccess);
      }).pipe(
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            if (!committed) {
              const shouldRestoreAdmin =
                movedAdminDir ||
                ((yield* fileSystem
                  .exists(adminBackupDir)
                  .pipe(Effect.orElseSucceed(() => false))) &&
                  !(yield* fileSystem.exists(adminDir).pipe(Effect.orElseSucceed(() => true))));
              if (shouldRestoreAdmin) {
                yield* fileSystem
                  .rename(adminBackupDir, adminDir)
                  .pipe(
                    Effect.catch((error) =>
                      Effect.logWarning(
                        "WorktreeRemoval.removeLinkedWorktree: failed to roll back worktree admin directory",
                        { adminDir, adminBackupDir, exit: Exit.isFailure(exit), error },
                      ),
                    ),
                  );
              }
              const shouldRestoreWorktree =
                renamedWorktree ||
                ((yield* fileSystem.exists(trashPath).pipe(Effect.orElseSucceed(() => false))) &&
                  !(yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => true))));
              if (shouldRestoreWorktree) {
                yield* fileSystem
                  .rename(trashPath, worktreePath)
                  .pipe(
                    Effect.catch((error) =>
                      Effect.logWarning(
                        "WorktreeRemoval.removeLinkedWorktree: failed to roll back trashed worktree directory",
                        { worktreePath, trashPath, exit: Exit.isFailure(exit), error },
                      ),
                    ),
                  );
              }
            }
            yield* releaseStaging;
          }),
        ),
      ),
    );

    if (Option.isSome(fastPathResult)) {
      return fastPathResult.value;
    }
  }

  if (!isWindows) {
    return yield* runSyncGitRemove();
  }

  // A file held open can stop the delete partway. Putting `.git` back, when
  // that works, leaves a worktree that a retry can remove.
  const gitFileContents = yield* fileSystem
    .readFileString(gitFile)
    .pipe(Effect.mapError(() => notAWorktree));
  const failedToDelete = (cause: unknown) => refuse(`failed to delete '${worktreePath}'`, cause);
  const contentsFailure = yield* removeContentsExceptGit(worktreePath).pipe(
    Effect.mapError(failedToDelete),
    // Synchronous spawn throws (such as E2BIG) arrive as defects.
    Effect.catchDefect((cause) => Effect.fail(failedToDelete(cause))),
  );
  if (contentsFailure !== undefined) return yield* failedToDelete(contentsFailure);
  yield* fileSystem.remove(gitFile).pipe(Effect.mapError(failedToDelete));
  const restoreGitFile = fileSystem.writeFileString(gitFile, gitFileContents).pipe(Effect.ignore);
  // Files written since the child listed the folder stay, and a retry finds the worktree.
  const emptied = yield* removeEmptyDirectory(worktreePath).pipe(
    Effect.tapError(() => restoreGitFile),
    Effect.mapError(failedToDelete),
  );
  if (!emptied) {
    yield* restoreGitFile;
    return yield* failedToDelete("files were written into it while it was deleted");
  }
  // The folder is gone, so Git only drops the worktree's metadata. The caller's `cwd` may
  // have been inside it; the common Git directory survives, and is named explicitly
  // because `safe.bareRepository=explicit` refuses to discover it.
  return yield* input.run(
    ["--git-dir", commonDir, "worktree", "remove", "--force", "--force", "--", worktreePath],
    commonDir,
  );
}, Effect.scoped);
