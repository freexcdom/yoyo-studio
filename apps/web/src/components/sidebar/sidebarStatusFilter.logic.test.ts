import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  selectNextAttentionTarget,
  type AgentIslandAttentionItem,
  type AgentIslandCompletedItem,
  type OptimisticCompletedRead,
} from "../island/agentIslandLogic";
import {
  deriveSidebarStatusFilterModel,
  floatProjectUnreadThreads,
  resolveUnreadRowPreview,
} from "./sidebarStatusFilter.logic";

const ENV = EnvironmentId.make("env-1");

function makeThread(
  id: string,
  projectId: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  return {
    environmentId: ENV,
    id: ThreadId.make(id),
    projectId: ProjectId.make(projectId),
    title: `Thread ${id}`,
    lineage: {
      rootThreadId: ThreadId.make(id),
      parentThreadId: null,
      relationshipToParent: null,
    },
    delegatedFrom: null,
    workflowRun: null,
    deletedAt: null,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    hasActionableProposedPlan: false,
    limitRecovery: null,
    pendingBackgroundTasks: [],
    updatedAt: "2026-12-23T10:00:00.000Z",
    runtime: { status: "completed", activeRunId: null, activityStartedAt: null },
    latestRun: null,
    lastVisitedAt: "2026-12-23T09:00:00.000Z",
    source: { latestVisibleMessage: null },
    ...overrides,
  } as unknown as EnvironmentThreadShell;
}

const completedRun = (completedAt: string, status: "completed" | "failed" = "completed") =>
  ({
    runId: `run-${completedAt}`,
    status,
    requestedAt: null,
    startedAt: null,
    completedAt,
    assistantMessageId: null,
  }) as unknown as EnvironmentThreadShell["latestRun"];

describe("sidebarStatusFilter.logic", () => {
  it("sorts unread threads with the most recently dinged thread first and respects optimistic reads", () => {
    const olderUnread = makeThread("t-older", "proj-a", {
      latestRun: completedRun("2026-12-23T10:01:00.000Z"),
      updatedAt: "2026-12-23T10:01:00.000Z",
    });
    const newerUnread = makeThread("t-newer", "proj-a", {
      latestRun: completedRun("2026-12-23T10:05:00.000Z"),
      updatedAt: "2026-12-23T10:05:00.000Z",
    });
    const readThread = makeThread("t-read", "proj-a", {
      latestRun: completedRun("2026-12-23T08:30:00.000Z"),
      lastVisitedAt: "2026-12-23T09:00:00.000Z",
    });
    const runningThread = makeThread("t-run", "proj-a", {
      runtime: {
        status: "running",
        activeRunId: null,
        activityStartedAt: "2026-12-23T10:06:00.000Z",
      } as unknown as EnvironmentThreadShell["runtime"],
    });
    const approvalThread = makeThread("t-approve", "proj-a", {
      hasPendingApprovals: true,
    });

    const dingedAt = new Map<string, number>([
      [`${ENV}:t-older`, Date.parse("2026-12-23T10:10:00.000Z")],
    ]);

    const model = deriveSidebarStatusFilterModel({
      threads: [readThread, olderUnread, newerUnread, runningThread, approvalThread],
      scopedProjectKeys: null,
      delegatedUnderParent: new Set(),
      localLastVisitedAtById: {},
      dingedAtByThreadKey: dingedAt,
      lastDingedThreadKey: `${ENV}:t-older`,
      activeThreadKey: `${ENV}:t-read`,
    });

    expect(model.unreadThreads.map((t) => t.id)).toEqual(["t-older", "t-newer"]);
    expect(model.unreadCount).toBe(2);
    expect(model.runningThreads.map((t) => t.id)).toEqual(["t-approve", "t-run"]);
    expect(model.runningCount).toBe(2);
    expect(model.jumpTarget?.key).toBe(`${ENV}:t-older`);
    expect(model.jumpTarget?.isDinged).toBe(true);
    expect(model.jumpTarget?.kind).toBe("completed");

    // Marking t-older optimistically read immediately removes it from unread & advances jumpTarget.
    const optimistic = new Map<string, OptimisticCompletedRead>([
      [
        `${ENV}:t-older`,
        {
          operationId: 1,
          environmentId: ENV,
          baselineLastVisitedAt: "2026-12-23T09:00:00.000Z",
          completedAt: "2026-12-23T10:01:00.000Z",
          acknowledgedSequence: null,
        },
      ],
    ]);
    const afterMarkRead = deriveSidebarStatusFilterModel({
      threads: [readThread, olderUnread, newerUnread, runningThread, approvalThread],
      scopedProjectKeys: null,
      delegatedUnderParent: new Set(),
      localLastVisitedAtById: {},
      optimisticReadByKey: optimistic,
      dingedAtByThreadKey: dingedAt,
      lastDingedThreadKey: `${ENV}:t-older`,
      activeThreadKey: `${ENV}:t-read`,
    });
    expect(afterMarkRead.unreadThreads.map((t) => t.id)).toEqual(["t-newer"]);
    expect(afterMarkRead.jumpTarget?.key).toBe(`${ENV}:t-newer`);
  });

  it("scopes unread/running counts to the selected project while keeping cross-project ding jumpTarget", () => {
    const projAUnread = makeThread("t-a", "proj-a", {
      latestRun: completedRun("2026-12-23T10:02:00.000Z"),
    });
    const projBDinged = makeThread("t-b", "proj-b", {
      latestRun: completedRun("2026-12-23T10:08:00.000Z"),
    });

    const model = deriveSidebarStatusFilterModel({
      threads: [projAUnread, projBDinged],
      scopedProjectKeys: new Set([`${ENV}:proj-a`]),
      delegatedUnderParent: new Set(),
      localLastVisitedAtById: {},
      dingedAtByThreadKey: new Map([[`${ENV}:t-b`, Date.parse("2026-12-23T10:08:00.000Z")]]),
      lastDingedThreadKey: `${ENV}:t-b`,
      activeThreadKey: null,
    });

    expect(model.unreadThreads.map((t) => t.id)).toEqual(["t-a"]);
    expect(model.unreadCount).toBe(1);
    expect(model.jumpTarget?.key).toBe(`${ENV}:t-b`);
    expect(model.jumpTarget?.isDinged).toBe(true);

    // Even when a department filter strips t-b from `threads`, `allThreads` preserves cross-scope jumpTarget.
    const crossDeptModel = deriveSidebarStatusFilterModel({
      threads: [projAUnread],
      allThreads: [projAUnread, projBDinged],
      scopedProjectKeys: new Set([`${ENV}:proj-a`]),
      delegatedUnderParent: new Set(),
      localLastVisitedAtById: {},
      dingedAtByThreadKey: new Map([[`${ENV}:t-b`, Date.parse("2026-12-23T10:08:00.000Z")]]),
      lastDingedThreadKey: `${ENV}:t-b`,
      activeThreadKey: null,
    });
    expect(crossDeptModel.jumpTarget?.key).toBe(`${ENV}:t-b`);
  });

  it("aligns unreadCount with rail by keeping failed runs out of Unread while still jumpable when dinged", () => {
    const failedThread = makeThread("t-failed", "proj-a", {
      runtime: {
        status: "failed",
        activeRunId: null,
        activityStartedAt: null,
      } as unknown as EnvironmentThreadShell["runtime"],
      latestRun: completedRun("2026-12-23T10:09:00.000Z", "failed"),
    });
    const model = deriveSidebarStatusFilterModel({
      threads: [failedThread],
      scopedProjectKeys: null,
      delegatedUnderParent: new Set(),
      localLastVisitedAtById: {},
      dingedAtByThreadKey: new Map([[`${ENV}:t-failed`, Date.parse("2026-12-23T10:09:00.000Z")]]),
      lastDingedThreadKey: `${ENV}:t-failed`,
      activeThreadKey: null,
    });
    expect(model.unreadCount).toBe(0);
    expect(model.jumpTarget?.key).toBe(`${ENV}:t-failed`);
    expect(model.jumpTarget?.isDinged).toBe(true);
    expect(model.jumpTarget?.kind).toBe("failed");

    const approvalThread = makeThread("t-approval", "proj-a", {
      hasPendingApprovals: true,
    });
    const attentionModel = deriveSidebarStatusFilterModel({
      threads: [approvalThread],
      scopedProjectKeys: null,
      delegatedUnderParent: new Set(),
      localLastVisitedAtById: {},
      dingedAtByThreadKey: new Map([[`${ENV}:t-approval`, Date.parse("2026-12-23T10:10:00.000Z")]]),
      lastDingedThreadKey: `${ENV}:t-approval`,
      activeThreadKey: null,
    });
    expect(attentionModel.jumpTarget?.key).toBe(`${ENV}:t-approval`);
    expect(attentionModel.jumpTarget?.isDinged).toBe(true);
    expect(attentionModel.jumpTarget?.kind).toBe("attention");
  });

  it("floats unread threads above read threads in single-project mode and honors frozenKeys during drag", () => {
    const read1 = makeThread("r-1", "proj-a", {
      latestRun: completedRun("2026-12-23T08:00:00.000Z"),
    });
    const unread1 = makeThread("u-1", "proj-a", {
      latestRun: completedRun("2026-12-23T10:01:00.000Z"),
    });
    const read2 = makeThread("r-2", "proj-a", {
      latestRun: completedRun("2026-12-23T08:15:00.000Z"),
    });
    const unread2 = makeThread("u-2", "proj-a", {
      latestRun: completedRun("2026-12-23T10:05:00.000Z"),
    });

    const floated = floatProjectUnreadThreads([read1, unread1, read2, unread2], {
      enabled: true,
      localLastVisitedAtById: {},
    });
    expect(floated.threads.map((t) => t.id)).toEqual(["u-2", "u-1", "r-1", "r-2"]);
    expect(floated.floatedKeys).toEqual([`${ENV}:u-2`, `${ENV}:u-1`]);

    // Empty frozenKeys (drag started with 0 unreads) prevents a mid-drag completion from shifting rows.
    const frozenEmpty = floatProjectUnreadThreads([read1, unread1, read2, unread2], {
      enabled: true,
      frozenKeys: [],
      localLastVisitedAtById: {},
    });
    expect(frozenEmpty.threads.map((t) => t.id)).toEqual(["r-1", "u-1", "r-2", "u-2"]);
    expect(frozenEmpty.floatedKeys).toEqual([]);

    // Non-empty frozenKeys keeps only the drag-start floated slice at the top even if u-2 completes mid-drag.
    const frozenSlice = floatProjectUnreadThreads([read1, unread1, read2, unread2], {
      enabled: true,
      frozenKeys: [`${ENV}:u-1`],
      localLastVisitedAtById: {},
    });
    expect(frozenSlice.threads.map((t) => t.id)).toEqual(["u-1", "r-1", "r-2", "u-2"]);
    expect(frozenSlice.floatedKeys).toEqual([`${ENV}:u-1`]);

    // Disabled (All Projects view) leaves order untouched.
    const unchanged = floatProjectUnreadThreads([read1, unread1, read2, unread2], {
      enabled: false,
      localLastVisitedAtById: {},
    });
    expect(unchanged.threads.map((t) => t.id)).toEqual(["r-1", "u-1", "r-2", "u-2"]);
    expect(unchanged.floatedKeys).toEqual([]);
  });

  it("formats compact unread subtitle previews from project name and latest assistant reply", () => {
    const withAssistant = makeThread("t-1", "proj-a", {
      source: {
        latestVisibleMessage: {
          id: MessageId.make("m-1"),
          role: "assistant",
          text: "**Done!** Fixed the login redirect and updated 3 tests.",
          updatedAt: "2026-12-23T10:00:00.000Z",
        },
      } as unknown as EnvironmentThreadShell["source"],
    });
    expect(resolveUnreadRowPreview(withAssistant, "Yoyo Studio")).toBe(
      "Yoyo Studio · Done! Fixed the login redirect and updated 3 tests.",
    );

    const withUserOnly = makeThread("t-2", "proj-a", {
      source: {
        latestVisibleMessage: {
          id: MessageId.make("m-2"),
          role: "user",
          text: "Please check this",
          updatedAt: "2026-12-23T10:00:00.000Z",
        },
      } as unknown as EnvironmentThreadShell["source"],
    });
    expect(resolveUnreadRowPreview(withUserOnly, "Yoyo Studio")).toBe("Yoyo Studio");
  });

  it("prioritizes lastDingedThreadKey in selectNextAttentionTarget when unread and non-active", () => {
    const attention: AgentIslandAttentionItem[] = [
      {
        key: `${ENV}:att-1`,
        kind: "approval",
        threadRef: { environmentId: ENV, threadId: ThreadId.make("att-1") },
        projectId: ProjectId.make("proj-a"),
        title: "Approval 1",
        requestedAt: "2026-12-23T10:00:00.000Z",
      },
    ];
    const completed: AgentIslandCompletedItem[] = [
      {
        key: `${ENV}:done-1`,
        threadRef: { environmentId: ENV, threadId: ThreadId.make("done-1") },
        projectId: ProjectId.make("proj-a"),
        title: "Done 1",
        completedAt: "2026-12-23T10:01:00.000Z",
        failed: false,
      },
      {
        key: `${ENV}:done-2`,
        threadRef: { environmentId: ENV, threadId: ThreadId.make("done-2") },
        projectId: ProjectId.make("proj-a"),
        title: "Done 2",
        completedAt: "2026-12-23T10:02:00.000Z",
        failed: false,
      },
    ];

    const picked = selectNextAttentionTarget({
      attentionItems: attention,
      completedUnreadItems: completed,
      currentThreadKey: `${ENV}:other`,
      lastDingedThreadKey: `${ENV}:done-2`,
    });
    expect(picked?.kind).toBe("completed");
    expect(picked?.item.key).toBe(`${ENV}:done-2`);

    // Falls back cleanly when lastDingedThreadKey is already active or already read/deleted.
    const activeFallback = selectNextAttentionTarget({
      attentionItems: attention,
      completedUnreadItems: completed,
      currentThreadKey: `${ENV}:done-2`,
      lastDingedThreadKey: `${ENV}:done-2`,
    });
    expect(activeFallback?.kind).toBe("attention");
    expect(activeFallback?.item.key).toBe(`${ENV}:att-1`);

    const missingFallback = selectNextAttentionTarget({
      attentionItems: [],
      completedUnreadItems: completed,
      currentThreadKey: `${ENV}:other`,
      lastDingedThreadKey: `${ENV}:deleted-or-read`,
    });
    expect(missingFallback?.kind).toBe("completed");
    expect(missingFallback?.item.key).toBe(`${ENV}:done-1`);
  });

  it("derives recentCompletedThreads newest-first across read, unread, and failed threads while excluding running or interrupted", () => {
    const readNewest = makeThread("t-read-newest", "proj-a", {
      latestRun: completedRun("2026-12-23T10:15:00.000Z", "completed"),
      lastVisitedAt: "2026-12-23T10:16:00.000Z",
      updatedAt: "2026-12-23T10:15:00.000Z",
    });
    const failedMid = makeThread("t-failed-mid", "proj-a", {
      latestRun: completedRun("2026-12-23T10:10:00.000Z", "failed"),
      lastVisitedAt: "2026-12-23T10:11:00.000Z",
      updatedAt: "2026-12-23T10:10:00.000Z",
    });
    const unreadOldest = makeThread("t-unread-oldest", "proj-a", {
      latestRun: completedRun("2026-12-23T10:05:00.000Z", "completed"),
      lastVisitedAt: "2026-12-23T09:00:00.000Z",
      updatedAt: "2026-12-23T10:05:00.000Z",
    });
    const interrupted = makeThread("t-interrupted", "proj-a", {
      latestRun: {
        runId: "run-int",
        status: "interrupted",
        requestedAt: null,
        startedAt: null,
        completedAt: "2026-12-23T10:20:00.000Z",
        assistantMessageId: null,
      } as unknown as EnvironmentThreadShell["latestRun"],
    });
    const runningNow = makeThread("t-running", "proj-a", {
      latestRun: completedRun("2026-12-23T10:18:00.000Z", "completed"),
      runtime: {
        status: "running",
        activeRunId: null,
        activityStartedAt: "2026-12-23T10:19:00.000Z",
      } as unknown as EnvironmentThreadShell["runtime"],
    });
    const otherProject = makeThread("t-other-proj", "proj-b", {
      latestRun: completedRun("2026-12-23T10:19:00.000Z", "completed"),
      lastVisitedAt: "2026-12-23T10:20:00.000Z",
    });

    const optimistic = new Map<string, OptimisticCompletedRead>([
      [
        `${ENV}:t-unread-oldest`,
        {
          operationId: 1,
          environmentId: ENV,
          baselineLastVisitedAt: "2026-12-23T09:00:00.000Z",
          completedAt: "2026-12-23T10:05:00.000Z",
          acknowledgedSequence: null,
        },
      ],
    ]);

    const scoped = deriveSidebarStatusFilterModel({
      threads: [readNewest, failedMid, unreadOldest, interrupted, runningNow, otherProject],
      scopedProjectKeys: new Set([`${ENV}:proj-a`]),
      delegatedUnderParent: new Set(),
      localLastVisitedAtById: {},
      optimisticReadByKey: optimistic,
      activeThreadKey: `${ENV}:t-read-newest`,
    });

    // Marking t-unread-oldest read clears unreadThreads, yet all 3 finished threads remain in order.
    expect(scoped.unreadCount).toBe(0);
    expect(scoped.recentCompletedCount).toBe(3);
    expect(scoped.recentCompletedThreads.map((t) => t.id)).toEqual([
      "t-read-newest",
      "t-failed-mid",
      "t-unread-oldest",
    ]);
  });

  it("keeps plan threads with awaited background tasks in Running and out of Recent, while admitting plain idle completions", () => {
    const idleRuntime = {
      status: "idle",
      activeRunId: null,
      activityStartedAt: null,
    } as unknown as EnvironmentThreadShell["runtime"];

    const planWaitingMonitor = makeThread("t-plan-awaited", "proj-a", {
      interactionMode: "plan",
      hasActionableProposedPlan: true,
      runtime: idleRuntime,
      latestRun: completedRun("2026-12-23T10:15:00.000Z", "completed"),
      pendingBackgroundTasks: [
        {
          kind: "monitor",
          taskId: "mon-pr",
          label: "Watch CI checks",
          startedAt: "2026-12-23T10:14:00.000Z",
          awaited: true,
        },
      ] as unknown as EnvironmentThreadShell["pendingBackgroundTasks"],
    });
    const plainIdleCompleted = makeThread("t-idle-done", "proj-a", {
      runtime: idleRuntime,
      latestRun: completedRun("2026-12-23T10:12:00.000Z", "completed"),
      pendingBackgroundTasks: [],
    });

    const model = deriveSidebarStatusFilterModel({
      threads: [planWaitingMonitor, plainIdleCompleted],
      scopedProjectKeys: null,
      delegatedUnderParent: new Set(),
      localLastVisitedAtById: {},
      activeThreadKey: null,
    });

    expect(model.runningThreads.map((t) => t.id)).toEqual(["t-plan-awaited"]);
    expect(model.runningCount).toBe(1);
    expect(model.recentCompletedThreads.map((t) => t.id)).toEqual(["t-idle-done"]);
    expect(model.recentCompletedCount).toBe(1);
  });
});
