import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isDelegatedAppThread, type ScopedThreadRef } from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import {
  isThreadOptimisticallyRead,
  type OptimisticCompletedRead,
} from "../island/agentIslandLogic";
import {
  hasUnseenCompletion,
  resolveSidebarRowStatus,
  resolveThreadLastVisitedAt,
} from "../Sidebar.logic";
import { extractCompletedSummaryPreview } from "./SidebarAttentionSection.logic";

export type SidebarStatusFilter = "all" | "unread" | "running" | "recent";

export interface FinishedThreadInfo {
  readonly completedAt: string;
  readonly completedAtMs: number;
  readonly status: "completed" | "failed";
}

export interface SidebarUnreadCheckOptions {
  readonly localLastVisitedAtById: Readonly<Record<string, string>>;
  readonly optimisticReadByKey?: ReadonlyMap<string, OptimisticCompletedRead>;
  readonly muteAgentTriggeredCompletions?: boolean;
}

function parseMs(timestamp: string | null | undefined): number {
  if (!timestamp) return 0;
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function isListedCandidate(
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
  return !delegatedUnderParent.has(key);
}

function isWaitingOnBackgroundWork(
  thread: Pick<
    EnvironmentThreadShell,
    "runtime" | "blockedOnThreadWait" | "pendingBackgroundTasks" | "latestRun"
  >,
): boolean {
  if (thread.runtime?.status === "waiting") return true;
  if (thread.runtime?.status === "running" && thread.blockedOnThreadWait === true) return true;
  if (thread.latestRun?.status === "failed") return false;
  return backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []);
}

function isSidebarThreadRunningOrAttention(thread: EnvironmentThreadShell): {
  readonly isAttention: boolean;
  readonly isRunning: boolean;
} {
  const rowStatus = resolveSidebarRowStatus(thread);
  const isAttention =
    rowStatus === "input" ||
    rowStatus === "approval" ||
    rowStatus === "request" ||
    rowStatus === "limited";
  const isWorking =
    rowStatus === "preparing" ||
    rowStatus === "working" ||
    (!isAttention && rowStatus !== "failed" && isWaitingOnBackgroundWork(thread));
  return {
    isAttention,
    isRunning: isAttention || isWorking,
  };
}

export function resolveFinishedThreadInfo(
  thread: EnvironmentThreadShell,
): FinishedThreadInfo | null {
  if (isSidebarThreadRunningOrAttention(thread).isRunning) return null;
  const latestRun = thread.latestRun;
  if (!latestRun?.completedAt) return null;
  if (latestRun.status !== "completed" && latestRun.status !== "failed") return null;
  const completedAtMs = parseMs(latestRun.completedAt);
  if (completedAtMs <= 0) return null;
  const rowStatus = resolveSidebarRowStatus(thread);
  const status: "completed" | "failed" =
    latestRun.status === "failed" || rowStatus === "failed" ? "failed" : "completed";
  return {
    completedAt: latestRun.completedAt,
    completedAtMs,
    status,
  };
}

export function compareRecentCompletedThreads(
  left: Pick<EnvironmentThreadShell, "environmentId" | "id" | "latestRun" | "updatedAt">,
  right: Pick<EnvironmentThreadShell, "environmentId" | "id" | "latestRun" | "updatedAt">,
): number {
  const rightCompletedMs = parseMs(right.latestRun?.completedAt);
  const leftCompletedMs = parseMs(left.latestRun?.completedAt);
  if (rightCompletedMs !== leftCompletedMs) return rightCompletedMs - leftCompletedMs;
  const rightUpdatedMs = parseMs(right.updatedAt);
  const leftUpdatedMs = parseMs(left.updatedAt);
  if (rightUpdatedMs !== leftUpdatedMs) return rightUpdatedMs - leftUpdatedMs;
  return scopedThreadKey(scopeThreadRef(left.environmentId, left.id)).localeCompare(
    scopedThreadKey(scopeThreadRef(right.environmentId, right.id)),
  );
}

function isSidebarThreadUnread(
  thread: EnvironmentThreadShell,
  options: SidebarUnreadCheckOptions,
): boolean {
  if (thread.deletedAt !== null || thread.archivedAt !== null) return false;
  if (thread.settledOverride === "settled") return false;
  if (thread.settledOverride !== "active" && thread.settledAt !== null) return false;
  const { isRunning } = isSidebarThreadRunningOrAttention(thread);
  if (isRunning) return false;
  const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  if (isThreadOptimisticallyRead(key, thread, options.optimisticReadByKey)) return false;
  const effectiveLastVisitedAt = resolveThreadLastVisitedAt(
    thread.lastVisitedAt,
    options.localLastVisitedAtById[key],
  );
  const statusInput = { ...thread, lastVisitedAt: effectiveLastVisitedAt };
  // Matches SidebarProjectRail unread counts: failed runs surface under failed status, not Unread.
  if (resolveSidebarRowStatus(statusInput) !== "ready") return false;
  return hasUnseenCompletion(statusInput, {
    muteAgentTriggeredCompletions: options.muteAgentTriggeredCompletions ?? false,
  });
}

function isSidebarThreadUnseenFailed(
  thread: EnvironmentThreadShell,
  options: SidebarUnreadCheckOptions,
): boolean {
  if (thread.deletedAt !== null || thread.archivedAt !== null) return false;
  if (thread.settledOverride === "settled") return false;
  if (thread.settledOverride !== "active" && thread.settledAt !== null) return false;
  const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  if (isThreadOptimisticallyRead(key, thread, options.optimisticReadByKey)) return false;
  const effectiveLastVisitedAt = resolveThreadLastVisitedAt(
    thread.lastVisitedAt,
    options.localLastVisitedAtById[key],
  );
  return resolveSidebarRowStatus({ ...thread, lastVisitedAt: effectiveLastVisitedAt }) === "failed";
}

/** Sort key for unread lists so the most recently dinged / finished conversation is always #1. */
function unreadFreshnessMs(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "latestRun" | "updatedAt">,
  dingedAtByThreadKey?: ReadonlyMap<string, number>,
): number {
  const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  const dingedAt = dingedAtByThreadKey?.get(key) ?? 0;
  const completedAt = parseMs(thread.latestRun?.completedAt);
  const updatedAt = parseMs(thread.updatedAt);
  return Math.max(dingedAt, completedAt, updatedAt);
}

/** Compact identity line for the Unread filter view: `Project · latest assistant summary`. */
export function resolveUnreadRowPreview(
  thread: { readonly source?: EnvironmentThreadShell["source"] | undefined },
  projectDisplayName: string | null,
): string | null {
  const latestMessage = thread.source?.latestVisibleMessage ?? null;
  const summary =
    latestMessage && latestMessage.role === "assistant"
      ? extractCompletedSummaryPreview(latestMessage.text, 64)
      : null;
  if (projectDisplayName && summary) return `${projectDisplayName} · ${summary}`;
  return summary ?? projectDisplayName ?? null;
}

export interface SidebarJumpTarget {
  readonly key: string;
  readonly threadRef: ScopedThreadRef;
  readonly title: string;
  readonly projectId: EnvironmentThreadShell["projectId"];
  readonly isDinged: boolean;
  readonly kind: "completed" | "failed" | "attention";
}

export interface SidebarStatusFilterModel {
  readonly unreadThreads: readonly EnvironmentThreadShell[];
  readonly runningThreads: readonly EnvironmentThreadShell[];
  readonly recentCompletedThreads: readonly EnvironmentThreadShell[];
  readonly unreadCount: number;
  readonly runningCount: number;
  readonly recentCompletedCount: number;
  readonly jumpTarget: SidebarJumpTarget | null;
}

export function deriveSidebarStatusFilterModel(input: {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly allThreads?: readonly EnvironmentThreadShell[];
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly localLastVisitedAtById: Readonly<Record<string, string>>;
  readonly optimisticReadByKey?: ReadonlyMap<string, OptimisticCompletedRead>;
  readonly dingedAtByThreadKey?: ReadonlyMap<string, number>;
  readonly lastDingedThreadKey?: string | null;
  readonly activeThreadKey: string | null;
  readonly muteAgentTriggeredCompletions?: boolean;
}): SidebarStatusFilterModel {
  const unreadThreads: EnvironmentThreadShell[] = [];
  const runningThreads: EnvironmentThreadShell[] = [];
  const recentCompletedThreads: EnvironmentThreadShell[] = [];
  const attentionRankByKey = new Map<string, number>();
  const globalJumpCandidates = new Map<
    string,
    {
      readonly thread: EnvironmentThreadShell;
      readonly kind: SidebarJumpTarget["kind"];
    }
  >();

  for (const thread of input.allThreads ?? input.threads) {
    if (!isListedCandidate(thread, input.delegatedUnderParent)) continue;
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const { isAttention, isRunning } = isSidebarThreadRunningOrAttention(thread);
    const isUnread = !isRunning && isSidebarThreadUnread(thread, input);
    const isFailed = !isRunning && !isUnread && isSidebarThreadUnseenFailed(thread, input);
    if (isAttention) {
      globalJumpCandidates.set(key, { thread, kind: "attention" });
    } else if (isUnread) {
      globalJumpCandidates.set(key, { thread, kind: "completed" });
    } else if (isFailed) {
      globalJumpCandidates.set(key, { thread, kind: "failed" });
    }
  }

  for (const thread of input.threads) {
    if (!isListedCandidate(thread, input.delegatedUnderParent)) continue;
    if (
      input.scopedProjectKeys !== null &&
      !input.scopedProjectKeys.has(`${thread.environmentId}:${thread.projectId}`)
    ) {
      continue;
    }
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const { isAttention, isRunning } = isSidebarThreadRunningOrAttention(thread);
    const isUnread = !isRunning && isSidebarThreadUnread(thread, input);

    if (isRunning) {
      runningThreads.push(thread);
      attentionRankByKey.set(key, isAttention ? 0 : 1);
    } else {
      if (isUnread) {
        unreadThreads.push(thread);
      }
      if (resolveFinishedThreadInfo(thread) !== null) {
        recentCompletedThreads.push(thread);
      }
    }
  }

  unreadThreads.sort((left, right) => {
    const rightMs = unreadFreshnessMs(right, input.dingedAtByThreadKey);
    const leftMs = unreadFreshnessMs(left, input.dingedAtByThreadKey);
    if (rightMs !== leftMs) return rightMs - leftMs;
    return scopedThreadKey(scopeThreadRef(left.environmentId, left.id)).localeCompare(
      scopedThreadKey(scopeThreadRef(right.environmentId, right.id)),
    );
  });

  recentCompletedThreads.sort(compareRecentCompletedThreads);

  runningThreads.sort((left, right) => {
    const leftKey = scopedThreadKey(scopeThreadRef(left.environmentId, left.id));
    const rightKey = scopedThreadKey(scopeThreadRef(right.environmentId, right.id));
    const rankDiff =
      (attentionRankByKey.get(leftKey) ?? 1) - (attentionRankByKey.get(rightKey) ?? 1);
    if (rankDiff !== 0) return rankDiff;
    const rightMs = parseMs(right.updatedAt);
    const leftMs = parseMs(left.updatedAt);
    if (rightMs !== leftMs) return rightMs - leftMs;
    return leftKey.localeCompare(rightKey);
  });

  // One-click jump target: prefer the global just-dinged thread (even across projects so a
  // chime from another project is always 1 click away), then fall back to the newest scoped unread.
  let jumpTarget: SidebarJumpTarget | null = null;
  if (input.lastDingedThreadKey && input.lastDingedThreadKey !== input.activeThreadKey) {
    const dinged = globalJumpCandidates.get(input.lastDingedThreadKey);
    if (dinged) {
      jumpTarget = {
        key: input.lastDingedThreadKey,
        threadRef: scopeThreadRef(dinged.thread.environmentId, dinged.thread.id),
        title: dinged.thread.title,
        projectId: dinged.thread.projectId,
        isDinged: true,
        kind: dinged.kind,
      };
    }
  }
  if (jumpTarget === null) {
    const newestUnread = unreadThreads.find(
      (thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) !== input.activeThreadKey,
    );
    if (newestUnread) {
      const key = scopedThreadKey(scopeThreadRef(newestUnread.environmentId, newestUnread.id));
      jumpTarget = {
        key,
        threadRef: scopeThreadRef(newestUnread.environmentId, newestUnread.id),
        title: newestUnread.title,
        projectId: newestUnread.projectId,
        isDinged: (input.dingedAtByThreadKey?.get(key) ?? null) !== null,
        kind: "completed",
      };
    }
  }

  return {
    unreadThreads,
    runningThreads,
    recentCompletedThreads,
    unreadCount: unreadThreads.length,
    runningCount: runningThreads.length,
    recentCompletedCount: recentCompletedThreads.length,
    jumpTarget,
  };
}

const EMPTY_FLOATED_KEYS: readonly string[] = [];

/**
 * When viewing a single project from the left Project Rail, floats that project's unread threads
 * above its read threads (newest ding/completion first) while keeping read threads in their
 * original order. When `frozenKeys` is provided during a drag, preserves that exact floated slice
 * so mid-drag completions never shift row indices.
 */
export function floatProjectUnreadThreads(
  activeThreads: readonly EnvironmentThreadShell[],
  input: SidebarUnreadCheckOptions & {
    readonly enabled: boolean;
    readonly dingedAtByThreadKey?: ReadonlyMap<string, number>;
    readonly frozenKeys?: readonly string[] | null;
  },
): {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly floatedKeys: readonly string[];
} {
  if (!input.enabled || activeThreads.length <= 1) {
    return { threads: activeThreads, floatedKeys: EMPTY_FLOATED_KEYS };
  }
  if (input.frozenKeys != null) {
    if (input.frozenKeys.length === 0) {
      return { threads: activeThreads, floatedKeys: EMPTY_FLOATED_KEYS };
    }
    const rankByKey = new Map(input.frozenKeys.map((key, index) => [key, index] as const));
    const floated: EnvironmentThreadShell[] = [];
    const rest: EnvironmentThreadShell[] = [];
    for (const thread of activeThreads) {
      const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      if (rankByKey.has(key)) floated.push(thread);
      else rest.push(thread);
    }
    if (floated.length === 0) {
      return { threads: activeThreads, floatedKeys: EMPTY_FLOATED_KEYS };
    }
    floated.sort((left, right) => {
      const leftRank =
        rankByKey.get(scopedThreadKey(scopeThreadRef(left.environmentId, left.id))) ?? 0;
      const rightRank =
        rankByKey.get(scopedThreadKey(scopeThreadRef(right.environmentId, right.id))) ?? 0;
      return leftRank - rightRank;
    });
    return {
      threads: [...floated, ...rest],
      floatedKeys: floated.map((thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      ),
    };
  }
  const unread: EnvironmentThreadShell[] = [];
  const rest: EnvironmentThreadShell[] = [];
  for (const thread of activeThreads) {
    if (isSidebarThreadUnread(thread, input)) unread.push(thread);
    else rest.push(thread);
  }
  if (unread.length === 0) {
    return { threads: activeThreads, floatedKeys: EMPTY_FLOATED_KEYS };
  }
  unread.sort((left, right) => {
    const rightMs = unreadFreshnessMs(right, input.dingedAtByThreadKey);
    const leftMs = unreadFreshnessMs(left, input.dingedAtByThreadKey);
    if (rightMs !== leftMs) return rightMs - leftMs;
    return scopedThreadKey(scopeThreadRef(left.environmentId, left.id)).localeCompare(
      scopedThreadKey(scopeThreadRef(right.environmentId, right.id)),
    );
  });
  return {
    threads: [...unread, ...rest],
    floatedKeys: unread.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    ),
  };
}
