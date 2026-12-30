import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isDelegatedAppThread, type ScopedThreadRef } from "@t3tools/contracts";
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
import {
  compareRecentCompletedThreads,
  resolveFinishedThreadInfo,
} from "./sidebarStatusFilter.logic";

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

export type ProjectRailOverviewFilter = "all" | "activity" | "running" | "unread" | "recent";

const MAX_PROJECT_OVERVIEW_RECENT_ITEMS = 24;

export interface RecentCompletedOverviewItem {
  readonly threadKey: string;
  readonly threadRef: ScopedThreadRef;
  readonly projectId: EnvironmentThreadShell["projectId"];
  readonly title: string;
  readonly branch: string | null;
  readonly completedAt: string;
  readonly completedAtMs: number;
  readonly status: "completed" | "failed";
  readonly isUnread: boolean;
  readonly project: SidebarProjectSnapshot;
}

export function deriveRecentCompletedOverviewItems(input: {
  readonly scopeGroups: readonly SidebarProjectSnapshot[];
  readonly threads: readonly EnvironmentThreadShell[];
  readonly localLastVisitedAtById: Readonly<Record<string, string>>;
  readonly optimisticReadByKey?: ReadonlyMap<string, OptimisticCompletedRead>;
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly muteAgentTriggeredCompletions?: boolean;
}): readonly RecentCompletedOverviewItem[] {
  const scopeGroupByPhysicalKey = new Map<string, SidebarProjectSnapshot>();
  for (const group of input.scopeGroups) {
    for (const ref of group.memberProjectRefs) {
      scopeGroupByPhysicalKey.set(`${ref.environmentId}:${ref.projectId}`, group);
    }
  }

  const matched: Array<{
    readonly thread: EnvironmentThreadShell;
    readonly item: RecentCompletedOverviewItem;
  }> = [];

  for (const thread of input.threads) {
    if (!isCountedRailThread(thread, input.delegatedUnderParent)) continue;
    const project = scopeGroupByPhysicalKey.get(`${thread.environmentId}:${thread.projectId}`);
    if (!project) continue;
    const finished = resolveFinishedThreadInfo(thread);
    if (!finished) continue;

    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    const threadKey = scopedThreadKey(threadRef);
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
    const isUnread =
      finished.status === "completed" &&
      rowStatus === "ready" &&
      !optimisticallyRead &&
      hasUnseenCompletion(statusInput, {
        muteAgentTriggeredCompletions: input.muteAgentTriggeredCompletions ?? false,
      });

    matched.push({
      thread,
      item: {
        threadKey,
        threadRef,
        projectId: thread.projectId,
        title: thread.title,
        branch: thread.branch ?? null,
        completedAt: finished.completedAt,
        completedAtMs: finished.completedAtMs,
        status: finished.status,
        isUnread,
        project,
      },
    });
  }

  matched.sort((left, right) => compareRecentCompletedThreads(left.thread, right.thread));
  return matched.map((entry) => entry.item);
}

export function filterRecentCompletedOverviewItems(
  items: readonly RecentCompletedOverviewItem[],
  query: string,
  limit = MAX_PROJECT_OVERVIEW_RECENT_ITEMS,
): readonly RecentCompletedOverviewItem[] {
  const normalizedQuery = query.trim().toLowerCase();
  const filtered =
    normalizedQuery.length === 0
      ? items
      : items.filter(
          (item) =>
            item.title.toLowerCase().includes(normalizedQuery) ||
            item.project.displayName.toLowerCase().includes(normalizedQuery) ||
            item.project.workspaceRoot.toLowerCase().includes(normalizedQuery) ||
            (item.branch?.toLowerCase().includes(normalizedQuery) ?? false),
        );
  return filtered.slice(0, Math.max(0, limit));
}

export function resolveProjectOverviewColumnCount(projectCount: number): 1 | 2 | 3 {
  if (projectCount <= 1) return 1;
  if (projectCount <= 6) return 2;
  return 3;
}

export function hasProjectRailActivity(status: ProjectRailStatusSummary | undefined): boolean {
  return Boolean(
    status &&
    (status.attentionCount > 0 ||
      status.failedCount > 0 ||
      status.unreadCount > 0 ||
      status.runningCount > 0),
  );
}

export interface ProjectOverviewFilteredGroups {
  readonly pinned: readonly SidebarProjectSnapshot[];
  readonly others: readonly SidebarProjectSnapshot[];
  readonly flatOrdered: readonly SidebarProjectSnapshot[];
  readonly totalCount: number;
  readonly activityCount: number;
  readonly runningCount: number;
  readonly unreadCount: number;
  readonly visibleCount: number;
}

export function filterProjectOverviewGroups(input: {
  readonly pinned: readonly SidebarProjectSnapshot[];
  readonly others: readonly SidebarProjectSnapshot[];
  readonly statusesByScopeKey: ReadonlyMap<string, ProjectRailStatusSummary>;
  readonly query: string;
  readonly filter: ProjectRailOverviewFilter;
}): ProjectOverviewFilteredGroups {
  const allGroups = [...input.pinned, ...input.others];
  let activityCount = 0;
  let runningCount = 0;
  let unreadCount = 0;

  for (const group of allGroups) {
    const status = input.statusesByScopeKey.get(group.projectKey);
    if (hasProjectRailActivity(status)) activityCount += 1;
    if ((status?.runningCount ?? 0) > 0) runningCount += 1;
    if ((status?.unreadCount ?? 0) > 0) unreadCount += 1;
  }

  const normalizedQuery = input.query.trim().toLowerCase();
  const matches = (group: SidebarProjectSnapshot): boolean => {
    const status = input.statusesByScopeKey.get(group.projectKey);
    if (input.filter === "activity" && !hasProjectRailActivity(status)) return false;
    if (input.filter === "running" && (status?.runningCount ?? 0) === 0) return false;
    if (input.filter === "unread" && (status?.unreadCount ?? 0) === 0) return false;
    if (normalizedQuery.length === 0) return true;
    return (
      group.displayName.toLowerCase().includes(normalizedQuery) ||
      group.workspaceRoot.toLowerCase().includes(normalizedQuery)
    );
  };

  const pinned = input.pinned.filter(matches);
  const others = input.others.filter(matches);
  const flatOrdered = [...pinned, ...others];

  return {
    pinned,
    others,
    flatOrdered,
    totalCount: allGroups.length,
    activityCount,
    runningCount,
    unreadCount,
    visibleCount: flatOrdered.length,
  };
}

export function resolveProjectOverviewGridKeyNav(
  key: string,
  currentIndex: number,
  sectionSizes: readonly number[],
  columns: number,
): number | null {
  const safeCols = Math.max(1, columns);
  const rows: Array<{ readonly start: number; readonly length: number }> = [];
  let offset = 0;
  for (const rawSize of sectionSizes) {
    const size = Math.max(0, rawSize);
    for (let i = 0; i < size; i += safeCols) {
      rows.push({ start: offset + i, length: Math.min(safeCols, size - i) });
    }
    offset += size;
  }
  const itemCount = offset;
  if (itemCount <= 0) return null;

  switch (key) {
    case "Home":
      return 0;
    case "End":
      return itemCount - 1;
    case "ArrowRight":
      return currentIndex < 0 ? 0 : Math.min(itemCount - 1, currentIndex + 1);
    case "ArrowLeft":
      return currentIndex < 0 ? itemCount - 1 : Math.max(0, currentIndex - 1);
    case "ArrowDown": {
      if (currentIndex < 0) return 0;
      const rowIndex = rows.findIndex(
        (row) => currentIndex >= row.start && currentIndex < row.start + row.length,
      );
      if (rowIndex < 0 || rowIndex >= rows.length - 1) return currentIndex;
      const col = currentIndex - rows[rowIndex]!.start;
      const nextRow = rows[rowIndex + 1]!;
      return nextRow.start + Math.min(col, nextRow.length - 1);
    }
    case "ArrowUp": {
      if (currentIndex < 0) return itemCount - 1;
      const rowIndex = rows.findIndex(
        (row) => currentIndex >= row.start && currentIndex < row.start + row.length,
      );
      if (rowIndex <= 0) return currentIndex;
      const col = currentIndex - rows[rowIndex]!.start;
      const prevRow = rows[rowIndex - 1]!;
      return prevRow.start + Math.min(col, prevRow.length - 1);
    }
    default:
      return null;
  }
}
