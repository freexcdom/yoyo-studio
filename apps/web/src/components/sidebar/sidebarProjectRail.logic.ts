import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isDelegatedAppThread } from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import { isLatestRunSettled } from "../../session-logic";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import {
  isThreadOptimisticallyRead,
  type OptimisticCompletedRead,
} from "../island/agentIslandLogic";
import {
  hasUnseenCompletion,
  resolveSidebarRowStatus,
  resolveThreadLastVisitedAt,
} from "../Sidebar.logic";

export type ProjectRailDot = "attention" | "failed" | "unread" | "working" | null;

export interface ProjectRailStatusSummary {
  readonly dot: ProjectRailDot;
  readonly attentionCount: number;
  readonly failedCount: number;
  readonly unreadCount: number;
  readonly runningCount: number;
  readonly activeCount: number;
}

const EMPTY_STATUS: ProjectRailStatusSummary = {
  dot: null,
  attentionCount: 0,
  failedCount: 0,
  unreadCount: 0,
  runningCount: 0,
  activeCount: 0,
};

interface MutableCounts {
  attentionCount: number;
  failedCount: number;
  unreadCount: number;
  runningCount: number;
  activeCount: number;
}

function toSummary(counts: MutableCounts): ProjectRailStatusSummary {
  const dot: ProjectRailDot =
    counts.attentionCount > 0
      ? "attention"
      : counts.failedCount > 0
        ? "failed"
        : counts.unreadCount > 0
          ? "unread"
          : counts.runningCount > 0
            ? "working"
            : null;
  return {
    dot,
    attentionCount: counts.attentionCount,
    failedCount: counts.failedCount,
    unreadCount: counts.unreadCount,
    runningCount: counts.runningCount,
    activeCount: counts.activeCount,
  };
}

export function orderProjectRailGroups(scopeGroups: readonly SidebarProjectSnapshot[]): {
  readonly pinned: readonly SidebarProjectSnapshot[];
  readonly others: readonly SidebarProjectSnapshot[];
  readonly ordered: readonly SidebarProjectSnapshot[];
} {
  const pinned: SidebarProjectSnapshot[] = [];
  const others: SidebarProjectSnapshot[] = [];
  for (const group of scopeGroups) {
    if (group.pinned) pinned.push(group);
    else others.push(group);
  }
  return {
    pinned,
    others,
    ordered: [...pinned, ...others],
  };
}

function isCountedRailThread(
  thread: Pick<
    EnvironmentThreadShell,
    | "environmentId"
    | "id"
    | "lineage"
    | "delegatedFrom"
    | "deletedAt"
    | "archivedAt"
    | "settledOverride"
    | "settledAt"
  >,
  delegatedUnderParent: ReadonlySet<string>,
): boolean {
  if (thread.deletedAt !== null || thread.archivedAt !== null) return false;
  if (thread.settledOverride === "settled") return false;
  if (thread.settledOverride !== "active" && thread.settledAt !== null) return false;
  if (
    isDelegatedAppThread({
      lineage: thread.lineage,
      delegatedFrom: thread.delegatedFrom ?? undefined,
    })
  ) {
    return false;
  }
  const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  if (delegatedUnderParent.has(key)) return false;
  return true;
}

function isWaitingOnBackgroundWork(
  thread: Pick<
    EnvironmentThreadShell,
    | "runtime"
    | "blockedOnThreadWait"
    | "pendingBackgroundTasks"
    | "latestRun"
    | "interactionMode"
    | "hasActionableProposedPlan"
  >,
): boolean {
  if (thread.runtime?.status === "waiting") return true;
  if (thread.runtime?.status === "running" && thread.blockedOnThreadWait === true) return true;
  if (thread.latestRun?.status === "failed") return false;
  if (
    thread.interactionMode === "plan" &&
    thread.hasActionableProposedPlan &&
    isLatestRunSettled(thread.latestRun, thread.runtime)
  ) {
    return false;
  }
  return backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []);
}

export function deriveProjectRailStatuses(input: {
  readonly scopeGroups: readonly SidebarProjectSnapshot[];
  readonly threads: readonly EnvironmentThreadShell[];
  readonly localLastVisitedAtById: Readonly<Record<string, string>>;
  readonly optimisticReadByKey?: ReadonlyMap<string, OptimisticCompletedRead>;
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly muteAgentTriggeredCompletions?: boolean;
}): {
  readonly byScopeKey: ReadonlyMap<string, ProjectRailStatusSummary>;
  readonly all: ProjectRailStatusSummary;
} {
  const scopeKeyByPhysicalKey = new Map<string, string>();
  const countsByScopeKey = new Map<string, MutableCounts>();

  for (const group of input.scopeGroups) {
    countsByScopeKey.set(group.projectKey, {
      attentionCount: 0,
      failedCount: 0,
      unreadCount: 0,
      runningCount: 0,
      activeCount: 0,
    });
    for (const ref of group.memberProjectRefs) {
      scopeKeyByPhysicalKey.set(`${ref.environmentId}:${ref.projectId}`, group.projectKey);
    }
  }

  const allCounts: MutableCounts = {
    attentionCount: 0,
    failedCount: 0,
    unreadCount: 0,
    runningCount: 0,
    activeCount: 0,
  };

  for (const thread of input.threads) {
    if (!isCountedRailThread(thread, input.delegatedUnderParent)) continue;
    const scopeKey = scopeKeyByPhysicalKey.get(`${thread.environmentId}:${thread.projectId}`);
    const bucket = scopeKey ? countsByScopeKey.get(scopeKey) : undefined;
    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const statusInput = {
      ...thread,
      lastVisitedAt: resolveThreadLastVisitedAt(
        thread.lastVisitedAt,
        input.localLastVisitedAtById[threadKey],
      ),
    };
    const rowStatus = resolveSidebarRowStatus(statusInput);
    const optimisticallyRead = isThreadOptimisticallyRead(
      threadKey,
      thread,
      input.optimisticReadByKey,
    );
    const isAttention =
      rowStatus === "input" ||
      rowStatus === "approval" ||
      rowStatus === "request" ||
      rowStatus === "limited";
    const isFailed = rowStatus === "failed" && !optimisticallyRead;
    const isWorking =
      rowStatus === "working" ||
      rowStatus === "preparing" ||
      (!isAttention && !isFailed && isWaitingOnBackgroundWork(thread));
    const isUnread =
      !isWorking &&
      rowStatus === "ready" &&
      !optimisticallyRead &&
      hasUnseenCompletion(statusInput, {
        muteAgentTriggeredCompletions: input.muteAgentTriggeredCompletions ?? false,
      });

    allCounts.activeCount += 1;
    if (isAttention) allCounts.attentionCount += 1;
    if (isFailed) allCounts.failedCount += 1;
    if (isWorking) allCounts.runningCount += 1;
    if (isUnread) allCounts.unreadCount += 1;

    if (bucket) {
      bucket.activeCount += 1;
      if (isAttention) bucket.attentionCount += 1;
      if (isFailed) bucket.failedCount += 1;
      if (isWorking) bucket.runningCount += 1;
      if (isUnread) bucket.unreadCount += 1;
    }
  }

  const byScopeKey = new Map<string, ProjectRailStatusSummary>();
  for (const group of input.scopeGroups) {
    const counts = countsByScopeKey.get(group.projectKey);
    byScopeKey.set(group.projectKey, counts ? toSummary(counts) : EMPTY_STATUS);
  }

  return {
    byScopeKey,
    all: toSummary(allCounts),
  };
}

export type ProjectRailShortcutAction =
  | { readonly kind: "all" }
  | { readonly kind: "project"; readonly scopeKey: string };

export function resolveProjectRailShortcutAction(
  event: Pick<
    KeyboardEvent,
    | "altKey"
    | "ctrlKey"
    | "metaKey"
    | "shiftKey"
    | "code"
    | "key"
    | "defaultPrevented"
    | "isComposing"
  >,
  orderedScopeKeys: readonly string[],
  blocked: boolean,
): ProjectRailShortcutAction | null {
  if (blocked || event.defaultPrevented || event.isComposing) return null;
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null;

  if (event.code === "Digit0" || event.key === "0") {
    return { kind: "all" };
  }
  const digitMatch = /^Digit([1-9])$/.exec(event.code);
  const rawDigit = digitMatch?.[1] ?? (/^[1-9]$/.test(event.key) ? event.key : null);
  if (rawDigit !== null) {
    const index = Number(rawDigit) - 1;
    const scopeKey = orderedScopeKeys[index];
    if (scopeKey) {
      return { kind: "project", scopeKey };
    }
  }
  return null;
}
