import {
  CommandId,
  IDLE_COMPACTION_TEXT,
  MessageId,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  scheduledTaskThreadMode,
  type RunId,
  type ScheduledTask,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Stream from "effect/Stream";

import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { idleCompactionWindow } from "./IdleCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/**
 * Sends `/compact` to an idle Claude thread shortly before its prompt cache expires, or right
 * away when its scheduled task fires again after expiry (Codex's cache never expires). Timers
 * live in memory, so a restart skips compactions still waiting.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;

  const scheduledTaskNextRunMs = (
    task: ScheduledTask | null,
    threadId: ThreadId,
  ): number | null => {
    if (
      task === null ||
      !task.enabled ||
      task.threadId !== threadId ||
      scheduledTaskThreadMode(task) !== "continue" ||
      task.nextRunAt === null
    )
      return null;
    const nextRunMs = Date.parse(task.nextRunAt);
    return Number.isFinite(nextRunMs) ? nextRunMs : null;
  };

  /** When the scheduled task that sent this run fires again in the same session, or null. */
  const nextScheduledRun = Effect.fn("IdleCompactionService.nextScheduledRun")(function* (
    threadId: ThreadId,
    userMessageId: MessageId,
  ) {
    const message = (yield* projections.getMessagesById(threadId, [userMessageId])).get(
      userMessageId,
    );
    if (message?.scheduledTaskId === undefined) return null;
    const task = yield* scheduledTasks.findSettled(message.scheduledTaskId);
    const nextRunMs = scheduledTaskNextRunMs(task, threadId);
    return nextRunMs === null ? null : { taskId: message.scheduledTaskId, nextRunMs };
  });

  const compactWhenDue = Effect.fn("IdleCompactionService.compactWhenDue")(
    function* (
      threadId: ThreadId,
      completedRun: { readonly id: RunId; readonly userMessageId: MessageId },
    ) {
      let run = completedRun;
      // Loops after the wait or a retarget: the thread may have moved on.
      while (true) {
        const current = yield* settings.getSettings;
        const thread = yield* projections.getThread(threadId);
        const claudeInstance = Object.hasOwn(current.providerInstances, thread.providerInstanceId)
          ? current.providerInstances[thread.providerInstanceId]?.driver === "claudeAgent"
          : thread.providerInstanceId === "claudeAgent";
        const mode = resolveIdleCompaction(current, thread.providerInstanceId);
        if (
          !claudeInstance ||
          mode === "off" ||
          !resolveProjectProviderInstanceEnabled(
            current,
            thread.projectId,
            thread.providerInstanceId,
          )
        )
          return;
        const scheduledRun = yield* nextScheduledRun(threadId, run.userMessageId);
        const nextRunMs = scheduledRun?.nextRunMs ?? null;
        if (mode !== "beforeCacheExpires" && nextRunMs === null) return;
        const activeProviderThreadIds =
          thread.activeProviderThreadId === null ? [] : [thread.activeProviderThreadId];
        const records = yield* projections.getThreadRecords(
          threadId,
          [
            "runs",
            "messages",
            "providerThreads",
            "providerTurns",
            "runtimeRequests",
            "turnItems",
            "contextTransfers",
          ],
          {
            messageRunIds: [run.id],
            turnItemStatuses: ["pending", "running", "waiting"],
            // The latest run, active runs that hold background work, and rolled-back runs whose
            // items it ignores.
            runStatuses: ["preparing", "starting", "running", "rolled_back"],
            includeLatestRun: true,
            // Without an active provider thread there is no session to compact.
            providerThreadIds: activeProviderThreadIds,
            providerTurnThreadIds: activeProviderThreadIds,
            latestProviderTurnUsageOnly: true,
            runtimeRequestStatuses: ["pending"],
            contextTransferStatuses: ["pending"],
          },
        );
        const recordsMode = resolveIdleCompaction(current, records.thread.providerInstanceId);
        if (
          recordsMode === "off" ||
          (recordsMode !== "beforeCacheExpires" && nextRunMs === null) ||
          !resolveProjectProviderInstanceEnabled(
            current,
            records.thread.projectId,
            records.thread.providerInstanceId,
          )
        )
          return;
        const latestRun = records.runs
          .filter((candidate) => candidate.status !== "cancelled" || candidate.startedAt !== null)
          .reduce<(typeof records.runs)[number] | undefined>(
            (latest, candidate) =>
              latest === undefined || candidate.ordinal > latest.ordinal ? candidate : latest,
            undefined,
          );
        // A late update for an earlier run replaced the latest run's timer, so take it over.
        if (latestRun?.status === "completed" && latestRun.id !== run.id) {
          run = latestRun;
          continue;
        }
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const window = idleCompactionWindow(records, nowMs);
        if (window?.runId !== run.id) return;
        // The next scheduled run would miss the cache, so compact while it is warm.
        const compactNow = nextRunMs !== null && nextRunMs > window.endMs;
        if (!compactNow && recordsMode !== "beforeCacheExpires") return;
        // Dispatch treats the run as busy until its turn-end capture commits, and that commit
        // reports the run again, with its checkpoint, before the capture effect settles.
        if (compactNow) {
          if (
            !latestRun?.checkpointId &&
            (yield* orchestrator.hasUnsettledCheckpointCapture(threadId))
          ) {
            return;
          }
          // Re-verify task state, settings, and clock in a revision-checked snapshot loop so a
          // mutation while awaiting settings never slips past the final check.
          const readScheduledTaskRevision = (): number | undefined => {
            try {
              return scheduledTasks.getRevision?.();
            } catch {
              return undefined;
            }
          };
          const MAX_SNAPSHOT_ATTEMPTS = 3;
          let shouldSleepUntilStart: number | null = null;
          let verified = false;
          for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt += 1) {
            const revisionBefore = readScheduledTaskRevision();
            const latestTask = yield* scheduledTasks.find(scheduledRun!.taskId);
            const latestSettings = yield* settings.getSettings;
            const latestNowMs = DateTime.toEpochMillis(yield* DateTime.now);
            // Synchronous check (zero awaits): if tasks mutated while reading settings, retry.
            if (readScheduledTaskRevision() !== revisionBefore) {
              continue;
            }
            const latestMode = resolveIdleCompaction(
              latestSettings,
              records.thread.providerInstanceId,
            );
            if (
              latestMode === "off" ||
              !resolveProjectProviderInstanceEnabled(
                latestSettings,
                records.thread.projectId,
                records.thread.providerInstanceId,
              )
            ) {
              return;
            }
            if (latestNowMs >= window.endMs) return;
            const latestNextRunMs = scheduledTaskNextRunMs(latestTask, threadId);
            if (latestNextRunMs === null || latestNextRunMs <= window.endMs) {
              if (latestMode !== "beforeCacheExpires") return;
              if (latestNowMs < window.startMs) {
                shouldSleepUntilStart = window.startMs - latestNowMs;
              }
            }
            verified = true;
            break;
          }
          if (!verified) return;
          if (shouldSleepUntilStart !== null) {
            yield* Effect.sleep(Duration.millis(shouldSleepUntilStart));
            continue;
          }
        }
        if (!compactNow && nowMs < window.startMs) {
          yield* Effect.sleep(Duration.millis(window.startMs - nowMs));
          continue;
        }
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          // One compaction per completed run, even across duplicate events.
          commandId: CommandId.make(`server:idle-compact:${threadId}:${run.id}`),
          messageId: MessageId.make(`idle-compact:${threadId}:${run.id}`),
          threadId,
          text: IDLE_COMPACTION_TEXT,
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
          idleCompaction: "beforeCacheExpires",
          dispatchMode: { type: "start_immediately" },
        });
        return;
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) => Effect.logWarning("idle compaction skipped", { threadId, cause })),
      ),
  );

  const start = Effect.fn("IdleCompactionService.start")(function* () {
    // Keyed by thread: a newer completed run replaces the waiting timer.
    const timers = yield* FiberMap.make<ThreadId>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "completed"
          ? FiberMap.run(timers, event.threadId, compactWhenDue(event.threadId, event.payload))
          : Effect.void,
      ),
    );
  });
  return { start };
});
