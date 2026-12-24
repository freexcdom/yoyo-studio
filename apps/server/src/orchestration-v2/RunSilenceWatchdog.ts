import {
  CommandId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { reportLabel } from "@t3tools/provider-core/server/notification";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/** Default silence window before flagging an active run as suspected stuck (10 minutes). */
const DEFAULT_RUN_SILENCE_THRESHOLD_MS = 10 * 60_000;
/** Default background sweep cadence (30 seconds). */
const DEFAULT_RUN_SILENCE_SWEEP_INTERVAL_MS = 30_000;
/** Bound repeated parent-reminder retries per stall episode if dispatch persistently fails. */
const MAX_REMINDER_DISPATCH_ATTEMPTS_PER_EPISODE = 3;

const MONITORED_RUN_STATUSES = new Set<string>(["preparing", "starting", "running"]);
const ACTIVE_SUBAGENT_STATUSES = new Set<string>(["queued", "preparing", "starting", "running"]);
const TERMINAL_TASK_STATUSES = new Set<string>(["completed", "failed", "cancelled", "interrupted"]);
const RUNTIME_PROGRESS_EVENT_TYPES = new Set<OrchestrationV2DomainEvent["type"]>([
  "run-attempt.created",
  "run-attempt.updated",
  "node.updated",
  "subagent.updated",
  "provider-thread.updated",
  "provider-turn.updated",
  "runtime-request.updated",
  "message.updated",
  "turn-item.updated",
  "plan.updated",
  "checkpoint-scope.created",
  "checkpoint.captured",
  "run.output-submitted",
  "run.background-work-cancelled",
  "context-handoff.updated",
  "context-transfer.created",
  "context-transfer.updated",
]);

export interface RunSilenceWatchdogOptions {
  readonly thresholdMs?: number;
  readonly sweepIntervalMs?: number;
}

export interface RunSilenceWatchdogShape {
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  /** Timestamp since when `threadId` has been silent, or `null` when active/not stalled. */
  readonly stalledSince: (threadId: ThreadId) => Effect.Effect<DateTime.Utc | null>;
  /** Snapshot of all currently stalled threads (`threadId -> silentSince`). */
  readonly stalledSnapshot: () => Effect.Effect<ReadonlyMap<ThreadId, DateTime.Utc>>;
  /** Currently tracked active thread IDs, used to refresh ephemeral stall state on reconnect. */
  readonly trackedThreadIds: () => Effect.Effect<ReadonlyArray<ThreadId>>;
  /** Emits a `ThreadId` whenever its `stalledSince` flips (`null <-> DateTime`). */
  readonly subscribeChanges: Effect.Effect<PubSub.Subscription<ThreadId>, never, Scope.Scope>;
  /** Exposed for deterministic tests without sleeps. */
  readonly handleEvent: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  readonly sweepNow: () => Effect.Effect<void>;
}

export class RunSilenceWatchdog extends Context.Service<
  RunSilenceWatchdog,
  RunSilenceWatchdogShape
>()("t3/orchestration-v2/RunSilenceWatchdog") {}

export type RunStallEligibility =
  | { readonly eligible: true }
  | { readonly eligible: false; readonly untrack: boolean };

/**
 * Pure check deciding whether a thread is genuinely eligible to be flagged as silently stalled.
 * Excludes threads waiting on human input/approvals, usage-limit recovery, thread waits, or active subagents.
 */
export function evaluateRunStallEligibility(input: {
  readonly shell: OrchestrationV2ThreadShell | null;
  readonly trackedRunId: RunId;
  readonly hasActiveSubagent: boolean;
}): RunStallEligibility {
  const { shell, trackedRunId, hasActiveSubagent } = input;
  if (shell === null || shell.archivedAt !== null || shell.deletedAt !== null) {
    return { eligible: false, untrack: true };
  }
  const effectiveStatus = shell.activityRunStatus ?? shell.status;
  if (
    shell.activeRunId === null ||
    shell.activeRunId !== trackedRunId ||
    !MONITORED_RUN_STATUSES.has(effectiveStatus)
  ) {
    return { eligible: false, untrack: true };
  }
  if (
    shell.blockedOnThreadWait === true ||
    shell.pendingRuntimeRequest !== null ||
    shell.limitRecovery != null ||
    hasActiveSubagent ||
    backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? []) ||
    (shell.pendingBackgroundTasks ?? []).some((task) => task.kind === "subagent")
  ) {
    return { eligible: false, untrack: false };
  }
  return { eligible: true };
}

/** Attaches `stalledSince` only when present so non-stalled wire payloads stay zero-overhead. */
export function annotateThreadShellWithStall(
  shell: OrchestrationV2ThreadShell,
  stalledSince: DateTime.Utc | null,
): OrchestrationV2ThreadShell {
  if (stalledSince === null) {
    if (shell.stalledSince === undefined) return shell;
    const { stalledSince: _, ...rest } = shell;
    return rest;
  }
  if (
    shell.stalledSince != null &&
    DateTime.toEpochMillis(shell.stalledSince) === DateTime.toEpochMillis(stalledSince)
  ) {
    return shell;
  }
  return { ...shell, stalledSince };
}

export function annotateThreadShellsWithStall(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  stalledByThreadId: ReadonlyMap<ThreadId, DateTime.Utc>,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  if (stalledByThreadId.size === 0) return threads;
  let changed = false;
  const next = threads.map((shell) => {
    const annotated = annotateThreadShellWithStall(shell, stalledByThreadId.get(shell.id) ?? null);
    if (annotated !== shell) changed = true;
    return annotated;
  });
  return changed ? next : threads;
}

interface PendingReminder {
  readonly parentThreadId: ThreadId;
  readonly key: string;
  readonly messageId: MessageId;
}

interface TrackedRun {
  runId: RunId;
  lastActivityMs: number;
  episode: number;
  parentThreadId: ThreadId | null | undefined;
  reminderDispatchedForEpisode: number | null;
  reminderAttemptsForEpisode: { episode: number; count: number } | null;
  pendingReminder: PendingReminder | null;
}

const make = Effect.fn("RunSilenceWatchdog.make")(function* (options?: RunSilenceWatchdogOptions) {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const commandOutputHubOption = yield* Effect.serviceOption(CommandOutputHub.CommandOutputHub);
  const commandOutputHub = Option.getOrNull(commandOutputHubOption);

  const thresholdMs = Math.max(1, options?.thresholdMs ?? DEFAULT_RUN_SILENCE_THRESHOLD_MS);
  const sweepIntervalMs = Math.max(
    1,
    options?.sweepIntervalMs ?? DEFAULT_RUN_SILENCE_SWEEP_INTERVAL_MS,
  );

  const tracked = new Map<ThreadId, TrackedRun>();
  const stalledSinceByThreadId = new Map<ThreadId, DateTime.Utc>();
  const changesPubSub = yield* PubSub.sliding<ThreadId>(256);
  const asyncCancelQueue = yield* Queue.unbounded<PendingReminder>();
  const parentLocks = yield* KeyedLock.makeRunner<ThreadId>();

  const publishChange = (threadId: ThreadId) =>
    PubSub.publish(changesPubSub, threadId).pipe(Effect.asVoid);

  const setStalled = (threadId: ThreadId, since: DateTime.Utc): Effect.Effect<boolean> => {
    const existing = stalledSinceByThreadId.get(threadId);
    if (
      existing !== undefined &&
      DateTime.toEpochMillis(existing) === DateTime.toEpochMillis(since)
    ) {
      return Effect.succeed(false);
    }
    stalledSinceByThreadId.set(threadId, since);
    return publishChange(threadId).pipe(Effect.as(true));
  };

  const clearStalled = (threadId: ThreadId): Effect.Effect<boolean> => {
    if (!stalledSinceByThreadId.delete(threadId)) return Effect.succeed(false);
    return publishChange(threadId).pipe(Effect.as(true));
  };

  const cancelQueuedReminderLocked = Effect.fnUntraced(function* (reminder: PendingReminder) {
    const parent = yield* projections.getThreadRecords(reminder.parentThreadId, ["runs"]);
    const queued = parent.runs.find(
      (run) => run.status === "queued" && run.userMessageId === reminder.messageId,
    );
    if (queued === undefined) return;
    yield* engine.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make(`server:delegated-task-stalled-cancel:${reminder.key}`),
      threadId: reminder.parentThreadId,
      runId: queued.id,
    });
  });

  const cancelQueuedReminder = (reminder: PendingReminder) =>
    parentLocks.run(
      reminder.parentThreadId,
      cancelQueuedReminderLocked(reminder).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("cancelling a delegated task stall reminder failed", {
            threadId: reminder.parentThreadId,
            key: reminder.key,
            cause,
          }),
        ),
      ),
    );

  const resolveDelegatedParentTask = Effect.fnUntraced(function* (
    childThreadId: ThreadId,
    runId: RunId,
  ) {
    const child = yield* projections.getThread(childThreadId);
    const parentThreadId = child.lineage.parentThreadId;
    if (parentThreadId === null) return null;
    const parent = yield* projections.getThreadRecords(parentThreadId, ["subagents", "runs"]);
    if (parent.thread.archivedAt !== null || parent.thread.deletedAt !== null) return null;
    const { runs } = yield* projections.getThreadRecords(childThreadId, ["runs"]);
    const run =
      runs.find((candidate) => candidate.id === runId) ??
      runs.toSorted((left, right) => right.ordinal - left.ordinal)[0];
    const taskId =
      run?.delegatedTaskId ??
      (child.forkedFrom?.type === "node" ? child.forkedFrom.nodeId : undefined);
    const task = parent.subagents.find(
      (candidate) =>
        candidate.origin === "app_owned" &&
        candidate.id === taskId &&
        candidate.childThreadId === childThreadId,
    );
    if (
      task === undefined ||
      TERMINAL_TASK_STATUSES.has(task.status) ||
      task.completionDelivery?.state === "disposed"
    ) {
      return null;
    }
    // A blocking `mode: "wait"` delegation owns the parent's active run; wait until that run settles.
    if (
      task.completionWake === "settled_only" &&
      parent.runs.some(
        (candidate) => candidate.id === task.runId && MONITORED_RUN_STATUSES.has(candidate.status),
      )
    ) {
      return null;
    }
    return { parentThreadId, task };
  });

  const dispatchParentReminder = Effect.fnUntraced(function* (input: {
    readonly childThreadId: ThreadId;
    readonly runId: RunId;
    readonly episode: number;
    readonly silentMinutes: number;
    readonly task: OrchestrationV2Subagent;
  }) {
    const { childThreadId, runId, episode, silentMinutes, task } = input;
    const taskChildThreadId = task.childThreadId;
    if (taskChildThreadId === null) return;
    const key = `${task.threadId}:${task.id}:${runId}:${episode}`;
    const messageId = MessageId.make(`message:delegated-task-stalled:${key}`);
    const label = reportLabel(task.title?.trim() || task.prompt);
    const displayTarget =
      label === undefined
        ? `child thread ${taskChildThreadId}`
        : `"${label}", child thread ${taskChildThreadId}`;

    const reminder: PendingReminder = { parentThreadId: task.threadId, key, messageId };

    yield* parentLocks.run(
      task.threadId,
      Effect.gen(function* () {
        // Re-check inside the parent lock so recovery during lock wait never dispatches a stale reminder.
        const current = tracked.get(childThreadId);
        if (
          current === undefined ||
          current.runId !== runId ||
          current.episode !== episode ||
          current.reminderDispatchedForEpisode === episode ||
          !stalledSinceByThreadId.has(childThreadId)
        ) {
          return;
        }
        const attempts =
          current.reminderAttemptsForEpisode?.episode === episode
            ? current.reminderAttemptsForEpisode.count
            : 0;
        if (attempts >= MAX_REMINDER_DISPATCH_ATTEMPTS_PER_EPISODE) {
          current.reminderDispatchedForEpisode = episode;
          return;
        }
        current.reminderAttemptsForEpisode = { episode, count: attempts + 1 };

        yield* engine.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`server:delegated-task-stalled:${key}`),
          threadId: task.threadId,
          messageId,
          text: `Delegated task ${task.id} (${displayTarget}) has been running with no new activity or command output for ${silentMinutes} minutes and may be hung (for example, waiting on an interactive shell prompt). It has NOT been stopped automatically. Check its latest progress with task_status (taskId: ${task.id}) or t3_thread_read (threadId: ${taskChildThreadId}). If it is genuinely stuck, cancel it with task_cancel and retry cleanly; if it is legitimately working, leave it running and continue waiting.`,
          notification: {
            source: {
              kind: "delegated_task",
              taskIds: [task.id],
              childThreadId: taskChildThreadId,
            },
            outcome: "updated",
            summary: `Delegated task${label === undefined ? "" : ` "${label}"`} has been silent for ${silentMinutes}m`,
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });

        // Re-check after async dispatch: if the child recovered or finished while dispatch was in flight,
        // cancel the just-queued reminder immediately so it is never orphaned on the parent.
        const stillActive =
          tracked.get(childThreadId) === current &&
          current.runId === runId &&
          current.episode === episode &&
          stalledSinceByThreadId.has(childThreadId);
        if (!stillActive) {
          yield* cancelQueuedReminderLocked(reminder);
          return;
        }
        current.reminderDispatchedForEpisode = episode;
        current.pendingReminder = reminder;
      }).pipe(
        Effect.catchCause((cause) => {
          const current = tracked.get(childThreadId);
          if (
            current !== undefined &&
            current.runId === runId &&
            current.episode === episode &&
            current.reminderAttemptsForEpisode?.episode === episode &&
            current.reminderAttemptsForEpisode.count >= MAX_REMINDER_DISPATCH_ATTEMPTS_PER_EPISODE
          ) {
            current.reminderDispatchedForEpisode = episode;
          }
          return Effect.logWarning("waking the parent of a silent delegated task failed", {
            threadId: task.threadId,
            childThreadId,
            taskId: task.id,
            cause,
          });
        }),
      ),
    );
  });

  const maybeWakeDelegatedParent = Effect.fnUntraced(function* (
    childThreadId: ThreadId,
    entry: TrackedRun,
    nowMs: number,
  ) {
    if (entry.reminderDispatchedForEpisode === entry.episode) return;
    const resolved = yield* resolveDelegatedParentTask(childThreadId, entry.runId).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("resolving delegated parent for silent task failed", {
          threadId: childThreadId,
          cause,
        }).pipe(Effect.as(null)),
      ),
    );
    if (resolved === null) return;
    const silentMinutes = Math.max(1, Math.floor((nowMs - entry.lastActivityMs) / 60_000));
    yield* dispatchParentReminder({
      childThreadId,
      runId: entry.runId,
      episode: entry.episode,
      silentMinutes,
      task: resolved.task,
    });
  });

  const untrackThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    const existing = tracked.get(threadId);
    tracked.delete(threadId);
    yield* clearStalled(threadId);
    if (existing?.pendingReminder != null) {
      const reminder = existing.pendingReminder;
      existing.pendingReminder = null;
      yield* cancelQueuedReminder(reminder);
    }
  });

  const recordActivity = Effect.fnUntraced(function* (
    threadId: ThreadId,
    atMs: number,
    mode: "sync" | "async_cancel",
  ) {
    const entry = tracked.get(threadId);
    if (entry === undefined) return;
    if (atMs > entry.lastActivityMs) {
      entry.lastActivityMs = atMs;
    }
    const wasStalled = yield* clearStalled(threadId);
    if (!wasStalled) return;
    entry.episode += 1;
    const reminder = entry.pendingReminder;
    entry.pendingReminder = null;
    if (reminder !== null) {
      if (mode === "async_cancel") {
        yield* Queue.offer(asyncCancelQueue, reminder);
      } else {
        yield* cancelQueuedReminder(reminder);
      }
    }
  });

  const handleEvent: RunSilenceWatchdogShape["handleEvent"] = Effect.fnUntraced(function* (event) {
    const nowMs = yield* Clock.currentTimeMillis;

    if (event.type === "thread.archived" || event.type === "thread.deleted") {
      yield* untrackThread(event.threadId);
      return;
    }

    if (event.type === "run.created" || event.type === "run.updated") {
      const run = event.payload;
      if (MONITORED_RUN_STATUSES.has(run.status)) {
        const existing = tracked.get(event.threadId);
        if (existing !== undefined && existing.runId === run.id) {
          yield* recordActivity(event.threadId, nowMs, "sync");
        } else {
          if (existing?.pendingReminder != null) {
            const reminder = existing.pendingReminder;
            existing.pendingReminder = null;
            yield* cancelQueuedReminder(reminder);
          }
          yield* clearStalled(event.threadId);
          tracked.set(event.threadId, {
            runId: run.id,
            lastActivityMs: nowMs,
            episode: 1,
            parentThreadId: existing?.parentThreadId,
            reminderDispatchedForEpisode: null,
            reminderAttemptsForEpisode: null,
            pendingReminder: null,
          });
        }
        return;
      }

      const existing = tracked.get(event.threadId);
      if (existing !== undefined && existing.runId === run.id) {
        yield* untrackThread(event.threadId);
      }

      // Catch up any already-stalled blocking child when its parent's active run settles.
      if (
        event.type === "run.updated" &&
        (run.status === "completed" || run.status === "failed" || run.status === "waiting") &&
        stalledSinceByThreadId.size > 0
      ) {
        for (const [childThreadId, entry] of Array.from(tracked.entries())) {
          if (
            childThreadId !== event.threadId &&
            (entry.parentThreadId === undefined || entry.parentThreadId === event.threadId) &&
            stalledSinceByThreadId.has(childThreadId) &&
            entry.reminderDispatchedForEpisode !== entry.episode
          ) {
            yield* maybeWakeDelegatedParent(childThreadId, entry, nowMs);
          }
        }
      }
      return;
    }

    if (event.type === "subagent.updated") {
      yield* recordActivity(event.threadId, nowMs, "sync");
      const task = event.payload;
      if (
        task.origin === "app_owned" &&
        task.childThreadId !== null &&
        TERMINAL_TASK_STATUSES.has(task.status)
      ) {
        yield* untrackThread(task.childThreadId);
      }
      return;
    }

    if (RUNTIME_PROGRESS_EVENT_TYPES.has(event.type)) {
      yield* recordActivity(event.threadId, nowMs, "sync");
    }
  });

  const sweepNow: RunSilenceWatchdogShape["sweepNow"] = Effect.fn("RunSilenceWatchdog.sweepNow")(
    function* () {
      if (tracked.size === 0) return;
      const nowMs = yield* Clock.currentTimeMillis;

      for (const [threadId, entry] of Array.from(tracked.entries())) {
        if (tracked.get(threadId) !== entry) continue;

        const outputAtMs =
          commandOutputHub === null ? null : yield* commandOutputHub.lastOutputAt(threadId);
        if (outputAtMs !== null && outputAtMs > entry.lastActivityMs) {
          yield* recordActivity(threadId, outputAtMs, "sync");
        }
        if (nowMs - entry.lastActivityMs < thresholdMs) {
          continue;
        }

        const shell = yield* projections
          .getThreadShell(threadId)
          .pipe(Effect.catchCause(() => Effect.succeed(null)));
        if (shell !== null) {
          entry.parentThreadId = shell.lineage.parentThreadId;
        }
        const hasActiveSubagent =
          shell === null
            ? false
            : yield* projections.getThreadRecords(threadId, ["subagents"]).pipe(
                Effect.map(({ subagents }) =>
                  subagents.some(
                    (subagent) =>
                      subagent.origin === "app_owned" &&
                      ACTIVE_SUBAGENT_STATUSES.has(subagent.status),
                  ),
                ),
                Effect.catchCause(() => Effect.succeed(false)),
              );

        // Re-check after async projection reads so concurrent activity never trips a stale flag.
        if (tracked.get(threadId) !== entry) continue;
        const postReadNowMs = yield* Clock.currentTimeMillis;
        if (postReadNowMs - entry.lastActivityMs < thresholdMs) continue;

        const eligibility = evaluateRunStallEligibility({
          shell,
          trackedRunId: entry.runId,
          hasActiveSubagent,
        });
        if (!eligibility.eligible) {
          if (eligibility.untrack) {
            yield* untrackThread(threadId);
          } else {
            // Legitimate external wait (approval, user input, usage limit, active child): keep fresh runway.
            entry.lastActivityMs = Math.max(entry.lastActivityMs, postReadNowMs);
            const wasStalled = yield* clearStalled(threadId);
            if (wasStalled) entry.episode += 1;
            if (entry.pendingReminder !== null) {
              const reminder = entry.pendingReminder;
              entry.pendingReminder = null;
              yield* cancelQueuedReminder(reminder);
            }
          }
          continue;
        }

        const since = DateTime.makeUnsafe(entry.lastActivityMs);
        yield* setStalled(threadId, since);
        yield* maybeWakeDelegatedParent(threadId, entry, postReadNowMs);
      }
    },
  );

  const seedActiveRuns = Effect.fn("RunSilenceWatchdog.seedActiveRuns")(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const snapshot = yield* projections.getShellSnapshot({ location: "active" });
    for (const shell of snapshot.threads) {
      if (
        shell.archivedAt !== null ||
        shell.deletedAt !== null ||
        shell.activeRunId === null ||
        !MONITORED_RUN_STATUSES.has(shell.activityRunStatus ?? shell.status)
      ) {
        continue;
      }
      if (!tracked.has(shell.id)) {
        tracked.set(shell.id, {
          runId: shell.activeRunId,
          lastActivityMs: nowMs,
          episode: 1,
          parentThreadId: shell.lineage.parentThreadId,
          reminderDispatchedForEpisode: null,
          reminderAttemptsForEpisode: null,
          pendingReminder: null,
        });
      }
    }
  });

  const start: RunSilenceWatchdogShape["start"] = Effect.fn("RunSilenceWatchdog.start")(
    function* () {
      yield* seedActiveRuns().pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("seeding active runs for silence watchdog failed", { cause }),
        ),
      );

      if (commandOutputHub !== null) {
        const unsubscribe = yield* commandOutputHub.onActivity((threadId, atMs) =>
          recordActivity(threadId, atMs, "async_cancel"),
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      }

      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, (event) =>
          handleEvent(event).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("handling domain event in run silence watchdog failed", {
                threadId: event.threadId,
                type: event.type,
                cause,
              }),
            ),
          ),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("run silence watchdog event stream failed", { cause }),
          ),
        ),
      );

      yield* forkParked(
        Stream.fromQueue(asyncCancelQueue).pipe(
          Stream.runForEach((reminder) => cancelQueuedReminder(reminder)),
          Effect.catchCause((cause) =>
            Effect.logWarning("run silence watchdog cancel fiber failed", { cause }),
          ),
        ),
      );

      yield* forkParked(
        Effect.repeat(
          sweepNow().pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("run silence watchdog sweep failed", { cause }),
            ),
          ),
          Schedule.spaced(Duration.millis(sweepIntervalMs)),
        ).pipe(Effect.asVoid),
      );
    },
  );

  return {
    start,
    stalledSince: (threadId) => Effect.sync(() => stalledSinceByThreadId.get(threadId) ?? null),
    stalledSnapshot: () => Effect.sync(() => new Map(stalledSinceByThreadId)),
    trackedThreadIds: () => Effect.sync(() => [...tracked.keys()]),
    subscribeChanges: PubSub.subscribe(changesPubSub),
    handleEvent,
    sweepNow,
  } satisfies RunSilenceWatchdogShape;
});

export const layer = Layer.effect(RunSilenceWatchdog, make());

export const layerWithOptions = (options: RunSilenceWatchdogOptions) =>
  Layer.effect(RunSilenceWatchdog, make(options));
