// @effect-diagnostics nodeBuiltinImport:off -- synchronous lstat/realpath/O_NOFOLLOW/rename eliminates async TOCTOU windows between validation and disk write.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  isListedThreadLineage,
  resolveProjectProviderInstanceEnabled,
  type LightenThreadNowInput,
  type LightenThreadNowResult,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type ThreadId,
} from "@t3tools/contracts";
import { isSameOrInsideProjectPath, normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  activeContextItemCount,
  buildAutoLightenHandoffSummary,
  buildAutoLightenPrompt,
  collectAutoLightenLookupMessageIds,
  evaluateThreadAutoLightenCandidate,
  evaluateThreadManualLighten,
  isAutoLightenRun,
  isBusyAutoLightenRunStatus,
  isThreadSettled,
  makeAutoLightenCommandId,
  makeAutoLightenMessageId,
  makeManualLightenCommandId,
  makeManualLightenMessageId,
  selectRecentHandoffRunIds,
} from "./ThreadLighten.ts";

const AUTO_LIGHTEN_IDLE_SETTLE_DELAY = Duration.seconds(60);

const HANDOFF_SUBDIRECTORY = "thread-handoffs";
const HANDOFF_STAGE_PREFIX = ".t3-handoff-stage-";
const HANDOFF_STAGE_FILENAME = "handoff.tmp";

interface FsIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

export interface ThreadLightenFsHooks {
  readonly mkdtempSync?: typeof NodeFS.mkdtempSync;
  readonly openSync?: typeof NodeFS.openSync;
  readonly closeSync?: typeof NodeFS.closeSync;
}

/** Optional test-only hooks for deterministic staging/rotation race verification. */
export class ThreadLightenFsHooksRef extends Context.Reference<ThreadLightenFsHooks>(
  "t3/orchestration-v2/ThreadLightenService/FsHooks",
  { defaultValue: () => ({}) },
) {}

function bytesToHexPrefix(bytes: Uint8Array, length: number): string {
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
    if (hex.length >= length) break;
  }
  return hex.slice(0, length);
}

function pathsOverlap(left: string, right: string): boolean {
  return isSameOrInsideProjectPath(left, right) || isSameOrInsideProjectPath(right, left);
}

function isSymbolicLinkSync(targetPath: string): boolean {
  try {
    return NodeFS.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function matchesDirectoryIdentitySync(targetPath: string, expected: FsIdentity): boolean {
  try {
    const stat = NodeFS.lstatSync(targetPath, { bigint: true });
    return (
      !stat.isSymbolicLink() &&
      stat.isDirectory() &&
      stat.dev === expected.dev &&
      stat.ino === expected.ino
    );
  } catch {
    return false;
  }
}

function matchesRegularFileIdentitySync(targetPath: string, expected: FsIdentity): boolean {
  try {
    const stat = NodeFS.lstatSync(targetPath, { bigint: true });
    return (
      !stat.isSymbolicLink() &&
      stat.isFile() &&
      stat.dev === expected.dev &&
      stat.ino === expected.ino
    );
  } catch {
    return false;
  }
}

function resolveRealPathOrAncestorSync(targetPath: string): string | null {
  let current = NodePath.resolve(targetPath);
  const trailing: Array<string> = [];
  while (true) {
    try {
      const resolved = NodeFS.realpathSync(current);
      return trailing.length === 0 ? resolved : NodePath.join(resolved, ...trailing.toReversed());
    } catch {
      if (isSymbolicLinkSync(current)) {
        return null;
      }
      const parent = NodePath.dirname(current);
      if (parent === current) {
        return null;
      }
      trailing.push(NodePath.basename(current));
      current = parent;
    }
  }
}

function hasGitAncestorSync(directory: string): boolean {
  let current = directory;
  while (true) {
    const gitMarker = NodePath.join(current, ".git");
    try {
      NodeFS.lstatSync(gitMarker);
      return true;
    } catch {
      // No .git marker at this ancestor.
    }
    const parent = NodePath.dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
}

/**
 * Validates `stateDir` and `<stateDir>/thread-handoffs` and atomically publishes the handoff sheet
 * from an owned sibling staging directory in one synchronous step (zero async yields between
 * validation, `(dev, ino)` identity re-checks, `renameSync`, and ownership-verified cleanup).
 */
function writeValidatedHandoffSync(input: {
  readonly stateDir: string;
  readonly digestPrefix: string;
  readonly rawForbiddenRoots: ReadonlyArray<string>;
  readonly summary: string;
  readonly fsHooks?: ThreadLightenFsHooks;
}):
  | { readonly ok: true; readonly filePath: string }
  | { readonly ok: false; readonly reason: string } {
  const forbiddenRoots = input.rawForbiddenRoots.map(
    (root) => resolveRealPathOrAncestorSync(root) ?? NodePath.resolve(root),
  );

  const resolvedStateDir = NodePath.resolve(input.stateDir);
  let stateStat: NodeFS.BigIntStats;
  try {
    stateStat = NodeFS.lstatSync(resolvedStateDir, { bigint: true });
  } catch {
    return { ok: false, reason: "state_dir_missing" };
  }
  if (stateStat.isSymbolicLink() || !stateStat.isDirectory()) {
    return { ok: false, reason: "symlink_or_not_directory" };
  }
  const realStateDir = NodeFS.realpathSync(resolvedStateDir);
  const realStateStat = NodeFS.lstatSync(realStateDir, { bigint: true });
  if (realStateStat.isSymbolicLink() || !realStateStat.isDirectory()) {
    return { ok: false, reason: "symlink_or_not_directory" };
  }
  const stateDirIdentity: FsIdentity = { dev: realStateStat.dev, ino: realStateStat.ino };
  for (const forbidden of forbiddenRoots) {
    if (pathsOverlap(forbidden, realStateDir)) {
      return { ok: false, reason: "inside_workspace_or_worktree" };
    }
  }
  if (hasGitAncestorSync(realStateDir)) {
    return { ok: false, reason: "inside_git_repository" };
  }

  const handoffsDir = NodePath.join(realStateDir, HANDOFF_SUBDIRECTORY);
  let dirStat: NodeFS.BigIntStats;
  try {
    dirStat = NodeFS.lstatSync(handoffsDir, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
      return { ok: false, reason: "handoffs_dir_unreadable" };
    }
    NodeFS.mkdirSync(handoffsDir, { mode: 0o700 });
    dirStat = NodeFS.lstatSync(handoffsDir, { bigint: true });
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { ok: false, reason: "symlink_or_not_directory" };
  }
  const realHandoffsDir = NodeFS.realpathSync(handoffsDir);
  if (
    !isSameOrInsideProjectPath(realStateDir, realHandoffsDir) ||
    normalizeProjectPathForComparison(realHandoffsDir) ===
      normalizeProjectPathForComparison(realStateDir)
  ) {
    return { ok: false, reason: "escaped_state_dir" };
  }
  for (const forbidden of forbiddenRoots) {
    if (pathsOverlap(forbidden, realHandoffsDir)) {
      return { ok: false, reason: "inside_workspace_or_worktree" };
    }
  }
  if (hasGitAncestorSync(realHandoffsDir)) {
    return { ok: false, reason: "inside_git_repository" };
  }
  const dirIdentity: FsIdentity = { dev: dirStat.dev, ino: dirStat.ino };

  const finalPath = NodePath.join(realHandoffsDir, `${input.digestPrefix}.md`);
  if (
    !isSameOrInsideProjectPath(realHandoffsDir, finalPath) ||
    normalizeProjectPathForComparison(finalPath) ===
      normalizeProjectPathForComparison(realHandoffsDir)
  ) {
    return { ok: false, reason: "escaped_handoffs_dir" };
  }
  if (isSymbolicLinkSync(finalPath)) {
    return { ok: false, reason: "target_is_symlink" };
  }

  const openFlags =
    NodeFS.constants.O_WRONLY |
    NodeFS.constants.O_CREAT |
    NodeFS.constants.O_EXCL |
    (NodeFS.constants.O_NOFOLLOW ?? 0);

  const mkdtempSync = input.fsHooks?.mkdtempSync ?? NodeFS.mkdtempSync;
  const openSync = input.fsHooks?.openSync ?? NodeFS.openSync;
  const closeSync = input.fsHooks?.closeSync ?? NodeFS.closeSync;

  let stageDir: string | undefined;
  let stageDirCreated = false;
  let stageDirIdentity: FsIdentity | null = null;
  let stageFilePath: string | undefined;
  let fd: number | undefined;
  let tempCreated = false;
  let tempIdentity: FsIdentity | null = null;
  let renamed = false;

  try {
    stageDir = mkdtempSync(NodePath.join(realStateDir, HANDOFF_STAGE_PREFIX));
    stageDirCreated = true;
    try {
      NodeFS.chmodSync(stageDir, 0o700);
    } catch {
      // Best-effort on platforms without POSIX mode bits.
    }
    const stageStat = NodeFS.lstatSync(stageDir, { bigint: true });
    if (stageStat.isSymbolicLink() || !stageStat.isDirectory()) {
      return { ok: false, reason: "stage_dir_invalid" };
    }
    stageDirIdentity = { dev: stageStat.dev, ino: stageStat.ino };

    stageFilePath = NodePath.join(stageDir, HANDOFF_STAGE_FILENAME);
    fd = openSync(stageFilePath, openFlags, 0o600);
    tempCreated = true;
    const tempStat = NodeFS.fstatSync(fd, { bigint: true });
    tempIdentity = { dev: tempStat.dev, ino: tempStat.ino };

    NodeFS.writeFileSync(fd, input.summary, "utf8");
    NodeFS.fsyncSync(fd);
    closeSync(fd);
    fd = undefined;

    if (!matchesDirectoryIdentitySync(realStateDir, stateDirIdentity)) {
      return { ok: false, reason: "state_dir_swapped" };
    }
    if (!matchesDirectoryIdentitySync(handoffsDir, dirIdentity)) {
      return { ok: false, reason: "handoffs_dir_swapped" };
    }
    if (
      !matchesDirectoryIdentitySync(stageDir, stageDirIdentity) ||
      !matchesRegularFileIdentitySync(stageFilePath, tempIdentity)
    ) {
      return { ok: false, reason: "stage_file_swapped" };
    }
    if (isSymbolicLinkSync(finalPath)) {
      return { ok: false, reason: "target_is_symlink" };
    }

    NodeFS.renameSync(stageFilePath, finalPath);
    renamed = true;
    return { ok: true, filePath: finalPath };
  } catch {
    return { ok: false, reason: "write_error" };
  } finally {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // Ignore close failure on cleanup path.
      }
    }
    if (
      tempCreated &&
      !renamed &&
      stageDir !== undefined &&
      stageDirIdentity !== null &&
      stageFilePath !== undefined &&
      tempIdentity !== null &&
      matchesDirectoryIdentitySync(stageDir, stageDirIdentity) &&
      matchesRegularFileIdentitySync(stageFilePath, tempIdentity)
    ) {
      try {
        NodeFS.unlinkSync(stageFilePath);
      } catch {
        // Ignore unlink failure on cleanup path.
      }
    }
    if (
      stageDirCreated &&
      stageDir !== undefined &&
      stageDirIdentity !== null &&
      matchesDirectoryIdentitySync(stageDir, stageDirIdentity)
    ) {
      try {
        NodeFS.rmdirSync(stageDir);
      } catch {
        // Ignore rmdir failure on cleanup path (e.g., ENOTEMPTY if a foreign file existed).
      }
    }
  }
}

export class ThreadLightenService extends Context.Service<
  ThreadLightenService,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly lightenNow: (input: LightenThreadNowInput) => Effect.Effect<LightenThreadNowResult>;
  }
>()("t3/orchestration-v2/ThreadLightenService") {}

/**
 * Watches completed runs on long-running threads and, after an idle settle window, writes a
 * deterministic 1-page handoff sheet into `<stateDir>/thread-handoffs/` and dispatches a
 * `freshContext: true` reset. Never interrupts active work and never scans dormant threads on boot.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const digest = yield* Digest.Digest;
  const fsHooks = yield* ThreadLightenFsHooksRef;
  const manualLightenLocks = new Map<string, Semaphore.Semaphore>();
  const manualLightenLocksGuard = yield* Semaphore.make(1);
  let manualLightenAttemptSeq = 0;

  const withManualLightenLock = <A, E, R>(
    threadId: ThreadId,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    manualLightenLocksGuard
      .withPermits(1)(
        Effect.gen(function* () {
          const key = String(threadId);
          let lock = manualLightenLocks.get(key);
          if (lock === undefined) {
            lock = yield* Semaphore.make(1);
            manualLightenLocks.set(key, lock);
          }
          return lock;
        }),
      )
      .pipe(Effect.flatMap((lock) => lock.withPermits(1)(effect)));

  const persistHandoffSummary = Effect.fn("ThreadLightenService.persistHandoffSummary")(
    function* (
      thread: Pick<OrchestrationV2AppThread, "id" | "projectId" | "worktreePath">,
      summary: string,
    ) {
      const hashBytes = yield* digest.digest(Digest.sha256, new TextEncoder().encode(thread.id));
      const digestPrefix = bytesToHexPrefix(hashBytes, 16);

      // Finish all async workspace/project lookups before entering the synchronous FS boundary.
      const rawForbiddenRoots: Array<string> = [];
      if (thread.worktreePath !== null && thread.worktreePath.trim().length > 0) {
        rawForbiddenRoots.push(thread.worktreePath);
      }
      const project = yield* projects.get(thread.projectId);
      if (Option.isSome(project)) {
        if (project.value.workspaceRoot.trim().length > 0) {
          rawForbiddenRoots.push(project.value.workspaceRoot);
        }
        for (const folder of project.value.trackedFolders) {
          if (folder.path.trim().length > 0) {
            rawForbiddenRoots.push(NodePath.resolve(project.value.workspaceRoot, folder.path));
          }
        }
      }

      const result = yield* Effect.sync(() => {
        try {
          return writeValidatedHandoffSync({
            stateDir: config.stateDir,
            digestPrefix,
            rawForbiddenRoots,
            summary,
            fsHooks,
          });
        } catch {
          return { ok: false as const, reason: "write_error" };
        }
      });
      if (!result.ok) {
        yield* Effect.logWarning("auto-lighten handoff write skipped", {
          threadId: thread.id,
          reason: result.reason,
        });
        return null;
      }
      return result.filePath;
    },
    (effect, thread) =>
      effect.pipe(
        Effect.catch(() =>
          Effect.logWarning("auto-lighten handoff write skipped", {
            threadId: thread.id,
            reason: "write_error",
          }).pipe(Effect.as(null)),
        ),
      ),
  );

  const lightenWhenSettled = Effect.fn("ThreadLightenService.lightenWhenSettled")(
    function* (
      threadId: ThreadId,
      completedRun: Pick<OrchestrationV2Run, "id" | "userMessageId" | "freshContext">,
    ) {
      if (isAutoLightenRun(completedRun)) return;

      const initialSettings = yield* settings.getSettings;
      if (!initialSettings.autoLightenLongThreads) return;

      const initialNowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const initialShell = yield* projections.getThreadShell(threadId);
      if (
        initialShell === null ||
        initialShell.deletedAt !== null ||
        initialShell.archivedAt !== null ||
        isThreadSettled(initialShell) ||
        !isListedThreadLineage(initialShell.lineage) ||
        initialShell.hasActionableProposedPlan ||
        (initialShell.snoozedUntil != null &&
          DateTime.toEpochMillis(initialShell.snoozedUntil) > initialNowMs) ||
        !resolveProjectProviderInstanceEnabled(
          initialSettings,
          initialShell.projectId,
          initialShell.providerInstanceId,
        ) ||
        initialShell.itemCount < initialSettings.autoLightenItemThreshold
      ) {
        return;
      }

      // Pre-check exact post-boundary count via aggregated counts so reset threads exit before sleeping.
      const [{ runs: initialRuns }, initialCounts] = yield* Effect.all([
        projections.getThreadRecords(threadId, ["runs"]),
        projections.getThreadRunItemCounts(threadId),
      ]);
      const initialScheduledFreshIds = yield* projections.getScheduledFreshMessageIds(
        threadId,
        initialRuns,
      );
      if (
        completedRun.freshContext === true &&
        initialScheduledFreshIds.has(completedRun.userMessageId)
      ) {
        return;
      }
      const initialActiveCount = activeContextItemCount({
        runs: initialRuns,
        runItemCounts: initialCounts.runItemCounts,
        runlessItemCount: initialCounts.runlessItemCount,
        scheduledFreshMessageIds: initialScheduledFreshIds,
      });
      if (initialActiveCount < initialSettings.autoLightenItemThreshold) {
        return;
      }

      yield* Effect.sleep(AUTO_LIGHTEN_IDLE_SETTLE_DELAY);

      const latestSettings = yield* settings.getSettings;
      if (!latestSettings.autoLightenLongThreads) return;

      const shell = yield* projections.getThreadShell(threadId);
      if (
        shell === null ||
        shell.deletedAt !== null ||
        shell.archivedAt !== null ||
        isThreadSettled(shell)
      ) {
        return;
      }

      const [records, counts, hasUnsettledCheckpointCapture] = yield* Effect.all([
        projections.getThreadRecords(
          threadId,
          [
            "runs",
            "plans",
            "turnItems",
            "providerThreads",
            "runtimeRequests",
            "contextTransfers",
            "subagents",
          ],
          {
            turnItemStatuses: ["pending", "running", "waiting"],
            runtimeRequestStatuses: ["pending"],
            contextTransferStatuses: ["pending"],
            omitSettledSubagents: true,
          },
        ),
        projections.getThreadRunItemCounts(threadId),
        orchestrator.hasUnsettledCheckpointCapture(threadId),
      ]);
      const [lookupMessages, scheduledFreshMessageIds] = yield* Effect.all([
        projections.getMessagesById(threadId, collectAutoLightenLookupMessageIds(records.runs)),
        projections.getScheduledFreshMessageIds(threadId, records.runs),
      ]);
      const now = yield* DateTime.now;

      const candidate = evaluateThreadAutoLightenCandidate(
        {
          ...records,
          messages: [...lookupMessages.values()],
          hasActionableProposedPlan: shell.hasActionableProposedPlan,
          blockedOnThreadWait: shell.blockedOnThreadWait === true,
          hasUnsettledCheckpointCapture,
          runItemCounts: counts.runItemCounts,
          runlessItemCount: counts.runlessItemCount,
          scheduledFreshMessageIds,
        },
        latestSettings,
        DateTime.toEpochMillis(now),
      );
      if (candidate === null) return;

      const handoffRunIds = selectRecentHandoffRunIds(
        records.runs,
        candidate.boundaryOrdinal,
        scheduledFreshMessageIds,
      );
      const handoffMessages =
        handoffRunIds.length === 0
          ? []
          : (yield* projections.getThreadRecords(threadId, ["messages"], {
              messageRunIds: handoffRunIds,
              messageRoles: ["user", "assistant"],
            })).messages;

      const generatedAtIso = DateTime.formatIso(now);
      const handoffSummary = buildAutoLightenHandoffSummary(
        {
          thread: records.thread,
          runs: records.runs,
          messages: handoffMessages,
          scheduledFreshMessageIds,
        },
        {
          activeItemCount: candidate.activeContextItemCount,
          threshold: latestSettings.autoLightenItemThreshold,
          generatedAtIso,
        },
      );

      const savedPath = yield* persistHandoffSummary(records.thread, handoffSummary);
      const prompt = buildAutoLightenPrompt(
        handoffSummary,
        savedPath === null ? undefined : { handoffFilePath: savedPath },
      );

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: makeAutoLightenCommandId(threadId, candidate.runId),
        messageId: makeAutoLightenMessageId(threadId, candidate.runId),
        threadId,
        text: prompt,
        attachments: [],
        freshContext: true,
        createdBy: "agent",
        creationSource: "server",
        dispatchMode: { type: "start_immediately" },
      });
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) => Effect.logWarning("auto-lighten skipped", { threadId, cause })),
      ),
  );

  const start = Effect.fn("ThreadLightenService.start")(function* () {
    const timers = yield* FiberMap.make<ThreadId>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
        if (event.type === "run.updated" && event.payload.status === "completed") {
          if (isAutoLightenRun(event.payload)) return Effect.void;
          return FiberMap.run(
            timers,
            event.threadId,
            lightenWhenSettled(event.threadId, event.payload),
          );
        }
        if (
          ((event.type === "run.created" || event.type === "run.updated") &&
            isBusyAutoLightenRunStatus(event.payload.status)) ||
          event.type === "thread.archived" ||
          event.type === "thread.deleted" ||
          event.type === "thread.settled" ||
          event.type === "thread.snoozed" ||
          (event.type === "thread.metadata-updated" &&
            (event.payload.archivedAt !== null ||
              event.payload.deletedAt !== null ||
              isThreadSettled(event.payload))) ||
          (event.type === "plan.updated" &&
            event.payload.kind === "proposed_plan" &&
            event.payload.status === "active") ||
          (event.type === "runtime-request.updated" && event.payload.status === "pending") ||
          ((event.type === "context-transfer.created" ||
            event.type === "context-transfer.updated") &&
            event.payload.status === "pending")
        ) {
          return FiberMap.remove(timers, event.threadId);
        }
        return Effect.void;
      }),
    );
  });

  const lightenNow = Effect.fn("ThreadLightenService.lightenNow")(
    function* (input: LightenThreadNowInput) {
      const { threadId } = input;
      return yield* withManualLightenLock(
        threadId,
        Effect.gen(function* () {
          const shell = yield* projections.getThreadShell(threadId);
          if (shell === null) {
            return {
              threadId,
              lightened: false,
              activeContextItemCount: 0,
              handoffFilePath: null,
              reason: "not_found" as const,
              message: "Thread was not found.",
            };
          }

          const [latestSettings, records, counts, hasUnsettledCheckpointCapture] =
            yield* Effect.all([
              settings.getSettings,
              projections.getThreadRecords(
                threadId,
                [
                  "runs",
                  "plans",
                  "turnItems",
                  "providerThreads",
                  "runtimeRequests",
                  "contextTransfers",
                  "subagents",
                ],
                {
                  turnItemStatuses: ["pending", "running", "waiting"],
                  runtimeRequestStatuses: ["pending"],
                  contextTransferStatuses: ["pending"],
                  omitSettledSubagents: true,
                },
              ),
              projections.getThreadRunItemCounts(threadId),
              orchestrator.hasUnsettledCheckpointCapture(threadId),
            ]);

          const [lookupMessages, scheduledFreshMessageIds] = yield* Effect.all([
            projections.getMessagesById(threadId, collectAutoLightenLookupMessageIds(records.runs)),
            projections.getScheduledFreshMessageIds(threadId, records.runs),
          ]);
          const now = yield* DateTime.now;

          const evaluation = evaluateThreadManualLighten(
            {
              ...records,
              messages: [...lookupMessages.values()],
              hasActionableProposedPlan: shell.hasActionableProposedPlan,
              blockedOnThreadWait: shell.blockedOnThreadWait === true,
              hasUnsettledCheckpointCapture,
              runItemCounts: counts.runItemCounts,
              runlessItemCount: counts.runlessItemCount,
              scheduledFreshMessageIds,
            },
            latestSettings,
            DateTime.toEpochMillis(now),
          );
          if (!evaluation.ok) {
            return {
              threadId,
              lightened: false,
              activeContextItemCount: evaluation.activeContextItemCount,
              handoffFilePath: null,
              reason: evaluation.reason,
              message: evaluation.message,
            };
          }

          const { candidate } = evaluation;
          const handoffRunIds = selectRecentHandoffRunIds(
            records.runs,
            candidate.boundaryOrdinal,
            scheduledFreshMessageIds,
          );
          const handoffMessages =
            handoffRunIds.length === 0
              ? []
              : (yield* projections.getThreadRecords(threadId, ["messages"], {
                  messageRunIds: handoffRunIds,
                  messageRoles: ["user", "assistant"],
                })).messages;

          const generatedAtIso = DateTime.formatIso(now);
          const handoffSummary = buildAutoLightenHandoffSummary(
            {
              thread: records.thread,
              runs: records.runs,
              messages: handoffMessages,
              scheduledFreshMessageIds,
            },
            {
              activeItemCount: candidate.activeContextItemCount,
              threshold: latestSettings.autoLightenItemThreshold,
              generatedAtIso,
            },
          );

          const savedPath = yield* persistHandoffSummary(records.thread, handoffSummary);
          const prompt = buildAutoLightenPrompt(
            handoffSummary,
            savedPath === null ? undefined : { handoffFilePath: savedPath },
          );

          // Each manual attempt uses a fresh commandId under the per-thread lock so a
          // transient commit-time refusal (e.g. pending checkpoint) never poisons retries
          // on the same latestRunId once the blocker clears, while concurrent double-clicks
          // still serialize and yield strictly one lighten run.
          manualLightenAttemptSeq += 1;
          const attemptNonce = `${DateTime.toEpochMillis(now)}-${manualLightenAttemptSeq}`;

          const dispatchResult = yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: makeManualLightenCommandId(threadId, candidate.runId, attemptNonce),
            messageId: makeManualLightenMessageId(threadId, candidate.runId, attemptNonce),
            threadId,
            text: prompt,
            attachments: [],
            freshContext: true,
            createdBy: "agent",
            creationSource: "server",
            dispatchMode: { type: "start_immediately" },
          });

          const createdRun = dispatchResult.storedEvents.some(
            ({ event }) => event.type === "run.created",
          );
          if (!createdRun) {
            const checkpointStillPending =
              yield* orchestrator.hasUnsettledCheckpointCapture(threadId);
            return {
              threadId,
              lightened: false,
              activeContextItemCount: candidate.activeContextItemCount,
              handoffFilePath: null,
              reason: checkpointStillPending
                ? ("unsettled_checkpoint" as const)
                : ("busy_run" as const),
              message: checkpointStillPending
                ? "Cannot lighten while a checkpoint capture is still settling. Retry shortly."
                : "Thread state changed before lighten could commit. Wait until idle and retry.",
            };
          }

          return {
            threadId,
            lightened: true,
            activeContextItemCount: candidate.activeContextItemCount,
            handoffFilePath: savedPath,
            message: "Thread lightened with a fresh context handoff.",
          };
        }),
      );
    },
    (effect, input) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("manual lighten failed", { threadId: input.threadId, cause }).pipe(
            Effect.as({
              threadId: input.threadId,
              lightened: false,
              activeContextItemCount: 0,
              handoffFilePath: null,
              reason: "dispatch_failed" as const,
              message: "Could not lighten thread right now.",
            }),
          ),
        ),
      ),
  );

  return ThreadLightenService.of({ start, lightenNow });
});

export const layer = Layer.effect(ThreadLightenService, make);
