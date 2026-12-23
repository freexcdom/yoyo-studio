import type { ScopedThreadRef } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";

import {
  acknowledgeOptimisticCompletedRead,
  attachOptimisticCompletedReadCleanup,
  clearOptimisticCompletedRead,
  recordOptimisticCompletedRead,
  startBoundedAuthoritativeReadCheck,
} from "../components/island/agentIslandLogic";
import { nextVisitedTimestampForCompletion } from "../components/sidebar/SidebarAttentionSection.logic";
import {
  readEnvironmentServerConfigLoaded,
  readEnvironmentShellSequence,
  refreshEnvironmentShell,
  watchEnvironmentShellSequenceAtLeast,
} from "../state/entities";
import { orchestrationEnvironment } from "../state/orchestration";
import { clearThreadDing } from "../state/threadDingStore";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";
import { useUiStateStore } from "../uiStateStore";

export interface MarkThreadReadTarget {
  readonly key: string;
  readonly threadRef: ScopedThreadRef;
  readonly completedAt: string;
  readonly serverLastVisitedAt: string | null | undefined;
}

/**
 * Marks a completed thread as read with immediate optimistic state, ding highlight clearing,
 * and authoritative server reconciliation. Shared by SidebarAttentionSection, SidebarThreadRow,
 * and the sidebar Unread filter bar.
 */
export function useMarkThreadRead() {
  const markThreadVisited = useUiStateStore((state) => state.markThreadVisited);
  const visitThreadMutation = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  const loadThreadFamily = useAtomQueryRunner(orchestrationEnvironment.threadFamily, {
    reportFailure: false,
    refresh: true,
  });

  const markThreadRead = (target: MarkThreadReadTarget) => {
    clearThreadDing(target.key);
    const visitedAt = nextVisitedTimestampForCompletion(target.completedAt);
    const operationId = recordOptimisticCompletedRead(target.key, {
      environmentId: target.threadRef.environmentId,
      baselineLastVisitedAt: target.serverLastVisitedAt,
      completedAt: target.completedAt,
      acknowledgedSequence: null,
    });
    if (
      target.serverLastVisitedAt !== undefined &&
      readEnvironmentServerConfigLoaded(target.threadRef.environmentId)
    ) {
      void visitThreadMutation({
        environmentId: target.threadRef.environmentId,
        input: { threadId: target.threadRef.threadId, visitedAt },
      }).then((result) => {
        if (result._tag === "Failure") {
          clearOptimisticCompletedRead(target.key, operationId);
          return;
        }
        const envId = target.threadRef.environmentId;
        const stillWaiting = acknowledgeOptimisticCompletedRead(
          target.key,
          operationId,
          result.value.sequence,
          readEnvironmentShellSequence(envId),
        );
        if (stillWaiting) {
          const ackSequence = result.value.sequence;
          const cancelWatch = watchEnvironmentShellSequenceAtLeast(envId, ackSequence, {
            onReached: () => {
              clearOptimisticCompletedRead(target.key, operationId);
            },
            onTimeout: () => {
              const cancelRetry = startBoundedAuthoritativeReadCheck({
                key: target.key,
                operationId,
                acknowledgedSequence: ackSequence,
                completedAt: target.completedAt,
                fetchAuthoritative: async (signal) => {
                  const familyResult = await loadThreadFamily(
                    {
                      environmentId: envId,
                      input: { threadId: target.threadRef.threadId },
                    },
                    { signal },
                  );
                  if (!AsyncResult.isSuccess(familyResult)) return null;
                  const authoritative = familyResult.value.threads.find(
                    (candidate) => candidate.id === target.threadRef.threadId,
                  );
                  const authoritativeLastVisitedAt =
                    authoritative?.lastVisitedAt === undefined
                      ? undefined
                      : authoritative.lastVisitedAt === null
                        ? null
                        : DateTime.formatIso(authoritative.lastVisitedAt);
                  return {
                    snapshotSequence: familyResult.value.snapshotSequence,
                    authoritativeLastVisitedAt,
                  };
                },
                onExhausted: () => {
                  const currentSequence = readEnvironmentShellSequence(envId);
                  if (currentSequence !== undefined && currentSequence >= ackSequence) {
                    clearOptimisticCompletedRead(target.key, operationId);
                    return;
                  }
                  refreshEnvironmentShell(envId);
                  const cancelResyncWatch = watchEnvironmentShellSequenceAtLeast(
                    envId,
                    ackSequence,
                    {
                      onReached: () => {
                        clearOptimisticCompletedRead(target.key, operationId);
                      },
                    },
                  );
                  attachOptimisticCompletedReadCleanup(target.key, operationId, cancelResyncWatch);
                },
              });
              attachOptimisticCompletedReadCleanup(target.key, operationId, cancelRetry);
            },
          });
          attachOptimisticCompletedReadCleanup(target.key, operationId, cancelWatch);
        }
      });
      return;
    }
    if (target.serverLastVisitedAt === undefined) {
      markThreadVisited(target.key, visitedAt);
    }
  };

  const markThreadsRead = (targets: ReadonlyArray<MarkThreadReadTarget>) => {
    for (const target of targets) {
      markThreadRead(target);
    }
  };

  return { markThreadRead, markThreadsRead };
}
