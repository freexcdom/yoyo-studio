import {
  CommandId,
  type OrchestrationV2ThreadShell,
  type Project,
  ProjectId,
  type ThreadId,
  type ThreadWorkspaceDestination,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import {
  hasPendingCheckpointCapture,
  OrchestratorDispatchError,
  threadHasUnfinishedWork,
} from "../orchestration-v2/Orchestrator.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import * as ProjectService from "./ProjectService.ts";

export class ThreadWorkspaceError extends Schema.TaggedError<ThreadWorkspaceError>()(
  "ThreadWorkspaceError",
  {
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

// Project refusals and the orchestrator's own string rejections are written for users;
// wrapped lower-level failures are not.
const isProjectInvalid = Schema.is(ProjectService.ProjectInvalidError);
const isDispatchError = Schema.is(OrchestratorDispatchError);
const workspaceFailure = (fallback: string) => (cause: unknown) =>
  new ThreadWorkspaceError({
    reason: isProjectInvalid(cause)
      ? cause.detail
      : isDispatchError(cause) && typeof cause.cause === "string"
        ? (userFacingDispatchErrorMessage(cause.cause) ?? fallback)
        : fallback,
    cause,
  });

export class ThreadWorkspaceService extends Context.Service<
  ThreadWorkspaceService,
  {
    readonly moveWorkspace: (input: {
      readonly threadId: ThreadId;
      readonly target: ThreadWorkspaceDestination;
    }) => Effect.Effect<
      {
        readonly projectId: ProjectId;
        readonly cwd: string;
        readonly warning?: string;
      },
      ThreadWorkspaceError
    >;
    /**
     * Turns a No project thread's folder into a project, in place, and moves every
     * thread working in that folder into it. Running it again finishes a partial move.
     */
    readonly promote: (input: {
      readonly threadId: ThreadId;
    }) => Effect.Effect<{ readonly projectId: ProjectId }, ThreadWorkspaceError>;
  }
>()("t3/project/ThreadWorkspaceService") {}

const make = Effect.gen(function* () {
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
  const random = yield* SecureRandom.SecureRandom;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const realPath = (folder: string) =>
    fileSystem.realPath(folder).pipe(Effect.orElseSucceed(() => folder));
  const canonicalPathKey = Effect.fnUntraced(function* (folder: string) {
    const resolved = path.resolve(folder);
    const real = yield* fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
    const normalized = path.resolve(real);
    return (yield* HostProcess.isWindows) ? normalized.toLowerCase() : normalized;
  });

  const fail = (reason: string) => (cause: unknown) => new ThreadWorkspaceError({ reason, cause });

  const promote: ThreadWorkspaceService["Service"]["promote"] = Effect.fn(
    "ThreadWorkspaceService.promote",
  )(function* (input) {
    const thread = yield* threads.getThreadShell(input.threadId).pipe(
      Effect.mapError(fail("Could not read the thread.")),
      Effect.filterOrFail(
        (shell) => shell !== null,
        () => new ThreadWorkspaceError({ reason: "Thread not found." }),
      ),
    );
    const project = yield* projects
      .getById(thread.projectId)
      .pipe(Effect.mapError(fail("Could not read the thread's project.")));
    const folder = thread.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot;
    const scratchRoot = Option.getOrUndefined(yield* managedFolders.scratchRoot);
    const isScratch = yield* managedFolders.isScratchProject(thread.projectId);
    // A thread already rooted at its folder is a partial earlier promotion; finish it.
    const alreadyPromoted =
      Option.isSome(project) && project.value.workspaceRoot === folder && !isScratch;
    if (
      folder === undefined ||
      scratchRoot === undefined ||
      (yield* realPath(path.dirname(folder))) !== (yield* realPath(scratchRoot)) ||
      !(isScratch || alreadyPromoted)
    ) {
      return yield* new ThreadWorkspaceError({
        reason: "Only a No project thread with its own folder can become a project.",
      });
    }

    const snapshot = yield* Effect.flatten(
      threads.readShellSnapshot({ worktreePath: folder }),
    ).pipe(Effect.mapError(fail("Could not read the threads in this folder.")));
    const moveSet = new Map<ThreadId, OrchestrationV2ThreadShell>();
    if (isScratch) moveSet.set(thread.id, thread);
    for (const candidate of [...snapshot.threads, ...snapshot.archivedThreads]) {
      if (yield* managedFolders.isScratchProject(candidate.projectId)) {
        moveSet.set(candidate.id, candidate);
      }
    }

    for (const candidate of moveSet.values()) {
      const records = yield* threads
        .getThreadRecords(candidate.id, ["runs", "runtimeRequests"], { turnItemTypes: [] })
        .pipe(Effect.mapError(fail(`Could not read "${candidate.title}".`)));
      if (threadHasUnfinishedWork(records)) {
        return yield* new ThreadWorkspaceError({
          reason: `"${candidate.title}" is still working. Finish or stop it first.`,
        });
      }
    }

    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const projectId = yield* createProject(thread.title, folder);
        yield* scheduledTasks
          .moveThreadTasks({ threadIds: [...moveSet.keys()], projectId })
          .pipe(Effect.mapError(fail("Could not move the thread's scheduled tasks.")));
        for (const candidate of moveSet.values()) {
          const commandId = CommandId.make(`scratch-promotion:${yield* randomId}`);
          yield* threads
            .dispatch({
              type: "thread.project.adopt-folder",
              commandId,
              threadId: candidate.id,
              projectId,
            })
            .pipe(Effect.mapError(fail(`Could not move "${candidate.title}". Try again.`)));
        }
        return { projectId };
      }),
    );
  });

  const randomId = random.uuidV4();

  // bootstrap returns the project that already owns the folder, so retries reuse it.
  const createProject = Effect.fn("ThreadWorkspaceService.createProject")(function* (
    title: string,
    workspaceRoot: string,
  ) {
    const id = yield* randomId;
    return yield* projects
      .bootstrap({
        commandId: CommandId.make(`scratch-promotion-project:${id}`),
        projectId: ProjectId.make(id),
        title,
        workspaceRoot,
      })
      .pipe(
        Effect.map(({ project }) => project.id),
        // bootstrap reads before locking; racing creates return the winner in a conflict.
        Effect.catchTags({
          ProjectConflictError: (conflict) => Effect.succeed(conflict.conflictingProjectId),
        }),
        Effect.mapError(fail("Could not create the project.")),
      );
  });

  const projectRepairs = yield* KeyedLock.make<ProjectId>();

  const ensureThreadEligibleToMove = Effect.fnUntraced(function* (
    candidate: OrchestrationV2ThreadShell,
    options: { readonly isSelf: boolean },
  ) {
    if (candidate.deletedAt !== null || candidate.archivedAt !== null) {
      return yield* new ThreadWorkspaceError({ reason: "Thread is unavailable." });
    }
    if (candidate.lineage.relationshipToParent === "subagent") {
      return yield* new ThreadWorkspaceError({
        reason: "This thread cannot change workspace.",
      });
    }
    const records = yield* threads
      .getThreadRecords(candidate.id, ["runs", "runtimeRequests"], {
        turnItemTypes: [],
      })
      .pipe(
        Effect.mapError(
          fail(
            options.isSelf
              ? "Could not read the thread's activity."
              : `Could not read "${candidate.title}".`,
          ),
        ),
      );
    if (
      threadHasUnfinishedWork(records) ||
      (yield* hasPendingCheckpointCapture(records.runs, effectOutbox))
    ) {
      return yield* new ThreadWorkspaceError({
        reason: options.isSelf
          ? "Finish or stop the thread's current work before moving it."
          : `"${candidate.title}" is still working in this project. Finish or stop it first.`,
      });
    }
  });

  const matchRegisteredProjectByDirectory = Effect.fnUntraced(function* (resolvedDir: string) {
    const resolvedKey = yield* canonicalPathKey(resolvedDir);
    const snapshot = yield* projects.snapshot.pipe(
      Effect.mapError(fail("Could not read projects.")),
    );
    for (const candidate of snapshot.projects) {
      if (candidate.deletedAt !== null || candidate.archivedAt != null) continue;
      if (yield* managedFolders.isScratchProject(candidate.id)) continue;
      if ((yield* canonicalPathKey(candidate.workspaceRoot)) === resolvedKey) {
        return candidate;
      }
    }
    return undefined;
  });

  const moveWorkspace: ThreadWorkspaceService["Service"]["moveWorkspace"] = Effect.fn(
    "ThreadWorkspaceService.moveWorkspace",
  )(function* ({ threadId, target }) {
    if (target.type === "project-directory") {
      const targetPath = expandHomePath(target.path, yield* HostProcess.HomeDirectory);
      if (!path.isAbsolute(targetPath)) {
        return yield* new ThreadWorkspaceError({
          reason: "Enter an absolute path on the thread's machine.",
        });
      }
      const initialThread = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(fail("Could not read the thread.")));
      if (
        initialThread === null ||
        initialThread.deletedAt !== null ||
        initialThread.archivedAt !== null
      ) {
        return yield* new ThreadWorkspaceError({ reason: "Thread is unavailable." });
      }
      if (initialThread.lineage.relationshipToParent === "subagent") {
        return yield* new ThreadWorkspaceError({
          reason: "This thread cannot change workspace.",
        });
      }
      const projectId = initialThread.projectId;
      return yield* projectRepairs.withLock(
        projectId,
        Effect.gen(function* () {
          const readRootedThreads = () =>
            threads.getShellSnapshot({ projectId }).pipe(
              Effect.map((snapshot) =>
                snapshot.threads.filter(
                  (candidate) =>
                    candidate.worktreePath === null &&
                    candidate.lineage.relationshipToParent !== "subagent",
                ),
              ),
              Effect.mapError(fail("Could not read the project's threads.")),
            );
          const attemptRepair = Effect.fnUntraced(function* () {
            const initialRooted = yield* readRootedThreads();
            const lockIds = [threadId, ...initialRooted.map((candidate) => candidate.id)];
            const lockedIds = new Set(lockIds);
            return yield* threads
              .withLockedWorkspaceMove(
                lockIds,
                Effect.fnUntraced(function* (dispatchMove) {
                  const thread = yield* threads
                    .getThreadShell(threadId)
                    .pipe(Effect.mapError(fail("Could not read the thread.")));
                  if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) {
                    return yield* new ThreadWorkspaceError({ reason: "Thread is unavailable." });
                  }
                  if (thread.projectId !== projectId) {
                    return yield* new ThreadWorkspaceError({
                      reason: "The thread's workspace changed. Try again.",
                    });
                  }
                  const project = Option.getOrUndefined(
                    yield* projects
                      .getById(projectId)
                      .pipe(Effect.mapError(fail("Could not read the project."))),
                  );
                  if (project === undefined || project.archivedAt != null) {
                    return yield* new ThreadWorkspaceError({
                      reason: "The destination project is unavailable.",
                    });
                  }
                  const isScratch = yield* managedFolders.isScratchProject(projectId);
                  if (isScratch || thread.worktreePath !== null) {
                    return yield* new ThreadWorkspaceError({
                      reason: "This thread does not use the project directory.",
                    });
                  }
                  // Re-read rooted threads inside the real ThreadCommandExecutor locks; retry locking if a new rooted thread joined.
                  const rooted = yield* readRootedThreads();
                  if (rooted.some((candidate) => !lockedIds.has(candidate.id))) {
                    return null;
                  }
                  for (const candidate of rooted) {
                    yield* ensureThreadEligibleToMove(candidate, {
                      isSelf: candidate.id === threadId,
                    });
                  }
                  const repaired = yield* projects
                    .update({
                      commandId: CommandId.make(`repair-project-directory:${yield* randomId}`),
                      projectId,
                      workspaceRoot: targetPath,
                      expectedMissingWorkspaceRoot: project.workspaceRoot,
                    })
                    .pipe(
                      Effect.mapError(workspaceFailure("Could not change the project folder.")),
                    );
                  const failedDetachTitles: Array<string> = [];
                  for (const candidate of rooted) {
                    yield* dispatchMove({
                      type: "thread.workspace.move",
                      commandId: CommandId.make(
                        `repair-project-directory-session:${yield* randomId}`,
                      ),
                      threadId: candidate.id,
                      projectId,
                      worktreePath: null,
                      expectedProjectId: projectId,
                      expectedWorktreePath: null,
                    }).pipe(
                      Effect.catch((cause) => {
                        failedDetachTitles.push(candidate.title);
                        return Effect.logWarning("thread-workspace.repair-session-detach-failed", {
                          threadId: candidate.id,
                          cause,
                        });
                      }),
                    );
                  }
                  return {
                    projectId,
                    cwd: repaired.workspaceRoot,
                    ...(failedDetachTitles.length > 0
                      ? {
                          warning: `The project folder was updated, but live sessions could not be detached for: ${failedDetachTitles.join(", ")}.`,
                        }
                      : {}),
                  };
                }),
              )
              .pipe(
                Effect.catchTags({
                  OrchestratorProjectionError: (cause) =>
                    Effect.fail(
                      new ThreadWorkspaceError({
                        reason: "Could not read the project's threads.",
                        cause,
                      }),
                    ),
                }),
              );
          });
          for (let attempt = 0; attempt < 5; attempt++) {
            const result = yield* attemptRepair();
            if (result !== null) return result;
          }
          return yield* new ThreadWorkspaceError({
            reason: "The project's threads changed. Try again.",
          });
        }),
      );
    }

    return yield* threads
      .withLockedWorkspaceMove(
        [threadId],
        Effect.fnUntraced(function* (dispatchMove) {
          const thread = yield* threads
            .getThreadShell(threadId)
            .pipe(Effect.mapError(fail("Could not read the thread.")));
          if (thread === null) {
            return yield* new ThreadWorkspaceError({ reason: "Thread is unavailable." });
          }
          yield* ensureThreadEligibleToMove(thread, { isSelf: true });

          let projectId: ProjectId;
          let project: Project | undefined;
          let worktreePath: string | null;

          if (target.type === "directory") {
            const targetPath = expandHomePath(target.path, yield* HostProcess.HomeDirectory);
            if (!path.isAbsolute(targetPath)) {
              return yield* new ThreadWorkspaceError({
                reason: "Enter an absolute path on the thread's machine.",
              });
            }
            const resolvedDir = yield* fileSystem
              .realPath(targetPath)
              .pipe(
                Effect.mapError(fail(`The destination directory is unavailable: ${targetPath}`)),
              );
            const isDirectory = yield* fileSystem.stat(resolvedDir).pipe(
              Effect.map((stat) => stat.type === "Directory"),
              Effect.orElseSucceed(() => false),
            );
            if (!isDirectory) {
              return yield* new ThreadWorkspaceError({
                reason: `The destination directory is unavailable: ${targetPath}`,
              });
            }
            const matchedProject = yield* matchRegisteredProjectByDirectory(resolvedDir);
            if (matchedProject !== undefined) {
              projectId = matchedProject.id;
              project = matchedProject;
              worktreePath = null;
            } else {
              projectId = thread.projectId;
              project = Option.getOrUndefined(
                yield* projects
                  .getById(projectId)
                  .pipe(Effect.mapError(fail("Could not read the project."))),
              );
              if (project === undefined || project.archivedAt != null) {
                return yield* new ThreadWorkspaceError({
                  reason: "The destination project is unavailable.",
                });
              }
              worktreePath = resolvedDir;
            }
          } else {
            projectId =
              target.type === "scratch"
                ? (yield* managedFolders.ensureScratchProject.pipe(
                    Effect.mapError(fail("Could not open No project.")),
                  )).projectId
                : target.projectId;
            project = Option.getOrUndefined(
              yield* projects
                .getById(projectId)
                .pipe(Effect.mapError(fail("Could not read the project."))),
            );
            if (project === undefined || project.archivedAt != null) {
              return yield* new ThreadWorkspaceError({
                reason: "The destination project is unavailable.",
              });
            }
            const isScratch = yield* managedFolders.isScratchProject(projectId);
            worktreePath = yield* Effect.gen(function* () {
              if (!isScratch) return null;
              if (thread.projectId === projectId && thread.worktreePath !== null) {
                const existingWorktreePath = thread.worktreePath;
                const exists = yield* fileSystem.stat(existingWorktreePath).pipe(
                  Effect.map((stat) => stat.type === "Directory"),
                  Effect.catch((error) =>
                    error.reason._tag === "NotFound"
                      ? Effect.succeed(false)
                      : Effect.fail(
                          new ThreadWorkspaceError({
                            reason: `Could not check the thread's folder: ${existingWorktreePath}`,
                            cause: error,
                          }),
                        ),
                  ),
                );
                if (exists) return existingWorktreePath;
              }
              return yield* managedFolders
                .folderForThread({ threadId, projectId, text: thread.title })
                .pipe(
                  Effect.map(Option.getOrNull),
                  Effect.filterOrFail(
                    (folder) => folder !== null,
                    () =>
                      new ThreadWorkspaceError({ reason: "Could not create a No project folder." }),
                  ),
                  Effect.mapError(fail("Could not create a No project folder.")),
                );
            });
          }

          const commandId = CommandId.make(`thread-workspace-move:${yield* randomId}`);
          const warning = yield* Effect.uninterruptible(
            Effect.gen(function* () {
              yield* dispatchMove({
                type: "thread.workspace.move",
                commandId,
                threadId,
                projectId,
                worktreePath,
                expectedProjectId: thread.projectId,
                expectedWorktreePath: thread.worktreePath,
              }).pipe(
                Effect.mapError(workspaceFailure("Could not change the thread's workspace.")),
              );
              return yield* scheduledTasks
                .moveThreadTasks({ threadIds: [threadId], projectId })
                .pipe(
                  Effect.as(undefined as string | undefined),
                  Effect.catch((cause) =>
                    Effect.logWarning("thread-workspace.move-scheduled-tasks-failed", {
                      threadId,
                      projectId,
                      cause,
                    }).pipe(
                      Effect.as(
                        "The thread moved to the new workspace, but its scheduled tasks could not be updated. Check scheduled task settings or retry the move.",
                      ),
                    ),
                  ),
                );
            }),
          );
          return {
            projectId,
            cwd: worktreePath ?? project.workspaceRoot,
            ...(warning === undefined ? {} : { warning }),
          };
        }),
      )
      .pipe(
        Effect.catchTags({
          OrchestratorProjectionError: (cause) =>
            Effect.fail(new ThreadWorkspaceError({ reason: "Could not read the thread.", cause })),
        }),
      );
  });

  return ThreadWorkspaceService.of({ promote, moveWorkspace });
});

export const layer = Layer.effect(ThreadWorkspaceService, make);
