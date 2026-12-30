import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import {
  deriveProjectRailStatuses,
  deriveRecentCompletedOverviewItems,
  filterProjectOverviewGroups,
  filterRecentCompletedOverviewItems,
  hasProjectRailActivity,
  orderProjectRailGroups,
  resolveProjectOverviewColumnCount,
  resolveProjectOverviewGridKeyNav,
  resolveProjectRailShortcutAction,
} from "./sidebarProjectRail.logic";

const ENV = EnvironmentId.make("env-1");

function makeGroup(projectId: string, displayName: string, pinned = false): SidebarProjectSnapshot {
  const id = ProjectId.make(projectId);
  return {
    projectKey: `${ENV}:${id}`,
    environmentId: ENV,
    id,
    displayName,
    title: displayName,
    workspaceRoot: `/repo/${projectId}`,
    faviconPath: null,
    projectIcon: null,
    pinned,
    archived: false,
    memberProjectRefs: [{ environmentId: ENV, projectId: id }],
    memberProjects: [],
  } as unknown as SidebarProjectSnapshot;
}

function makeThread(
  id: string,
  projectId: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  return {
    environmentId: ENV,
    id: ThreadId.make(id),
    projectId: ProjectId.make(projectId),
    title: id,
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
    runtime: { status: "idle", activeRunId: null, activityStartedAt: null },
    latestRun: null,
    lastVisitedAt: null,
    ...overrides,
  } as unknown as EnvironmentThreadShell;
}

describe("sidebarProjectRail.logic", () => {
  it("orders pinned projects ahead of unpinned projects while preserving relative order", () => {
    const a = makeGroup("a", "Alpha", false);
    const b = makeGroup("b", "Beta", true);
    const c = makeGroup("c", "Gamma", false);
    const d = makeGroup("d", "Delta", true);
    const res = orderProjectRailGroups([a, b, c, d]);
    expect(res.pinned.map((g) => g.displayName)).toEqual(["Beta", "Delta"]);
    expect(res.others.map((g) => g.displayName)).toEqual(["Alpha", "Gamma"]);
    expect(res.ordered.map((g) => g.displayName)).toEqual(["Beta", "Delta", "Alpha", "Gamma"]);
  });

  it("aggregates attention > failed > unread > working per project and ignores settled/subagent threads", () => {
    const fang = makeGroup("fang", "Workspace Alpha", true);
    const yoyo = makeGroup("yoyo", "Yoyo Studio", true);
    const oa = makeGroup("oa", "Demo OA", false);

    const runningRuntime = {
      status: "running",
      activeRunId: null,
      activityStartedAt: null,
    } as unknown as EnvironmentThreadShell["runtime"];
    const threads: EnvironmentThreadShell[] = [
      makeThread("t-approval", "fang", { hasPendingApprovals: true }),
      makeThread("t-running", "fang", { runtime: runningRuntime }),
      makeThread("t-settled", "fang", {
        settledOverride: "settled",
        settledAt: "2026-11-24T00:00:00.000Z",
        hasPendingApprovals: true,
      }),
      makeThread("t-subagent", "oa", {
        lineage: {
          rootThreadId: ThreadId.make("t-running"),
          parentThreadId: ThreadId.make("t-running"),
          relationshipToParent: "subagent",
        },
        hasPendingApprovals: true,
      }),
      makeThread("t-yoyo-run", "yoyo", { runtime: runningRuntime }),
    ];

    const result = deriveProjectRailStatuses({
      scopeGroups: [fang, yoyo, oa],
      threads,
      localLastVisitedAtById: {},
      delegatedUnderParent: new Set(),
    });

    expect(result.byScopeKey.get(fang.projectKey)).toMatchObject({
      dot: "attention",
      attentionCount: 1,
      runningCount: 1,
      activeCount: 2,
    });
    expect(result.byScopeKey.get(yoyo.projectKey)).toMatchObject({
      dot: "working",
      runningCount: 1,
      activeCount: 1,
    });
    expect(result.byScopeKey.get(oa.projectKey)).toMatchObject({
      dot: null,
      activeCount: 0,
    });
    expect(result.all).toMatchObject({
      dot: "attention",
      attentionCount: 1,
      runningCount: 2,
      activeCount: 3,
    });
  });

  it("excludes non-failed agent-triggered completions from unread badges when muted while keeping failures and user completions", () => {
    const yoyo = makeGroup("yoyo", "Yoyo Studio", true);
    const fang = makeGroup("fang", "Workspace Alpha", false);

    const botCompleted = makeThread("t-bot-done", "yoyo", {
      runtime: {
        status: "completed",
        activeRunId: null,
        activityStartedAt: null,
      } as unknown as EnvironmentThreadShell["runtime"],
      latestRun: {
        runId: "run-1",
        status: "completed",
        requestedAt: null,
        startedAt: null,
        completedAt: "2026-11-25T10:05:00.000Z",
        assistantMessageId: null,
      } as unknown as EnvironmentThreadShell["latestRun"],
      lastVisitedAt: "2026-11-25T10:00:00.000Z",
      latestRunAgentTriggered: true,
    });
    const botFailed = makeThread("t-bot-failed", "fang", {
      runtime: {
        status: "failed",
        activeRunId: null,
        activityStartedAt: null,
      } as unknown as EnvironmentThreadShell["runtime"],
      latestRun: {
        runId: "run-2",
        status: "failed",
        requestedAt: null,
        startedAt: null,
        completedAt: "2026-11-25T10:05:00.000Z",
        assistantMessageId: null,
      } as unknown as EnvironmentThreadShell["latestRun"],
      lastVisitedAt: "2026-11-25T10:00:00.000Z",
      latestRunAgentTriggered: true,
    });

    const muted = deriveProjectRailStatuses({
      scopeGroups: [yoyo, fang],
      threads: [botCompleted, botFailed],
      localLastVisitedAtById: {},
      delegatedUnderParent: new Set(),
      muteAgentTriggeredCompletions: true,
    });
    expect(muted.byScopeKey.get(yoyo.projectKey)).toMatchObject({
      dot: null,
      unreadCount: 0,
      activeCount: 1,
    });
    expect(muted.byScopeKey.get(fang.projectKey)).toMatchObject({
      dot: "failed",
      failedCount: 1,
      unreadCount: 0,
    });
    expect(muted.all).toMatchObject({
      dot: "failed",
      failedCount: 1,
      unreadCount: 0,
    });

    const unmuted = deriveProjectRailStatuses({
      scopeGroups: [yoyo, fang],
      threads: [botCompleted, botFailed],
      localLastVisitedAtById: {},
      delegatedUnderParent: new Set(),
      muteAgentTriggeredCompletions: false,
    });
    expect(unmuted.byScopeKey.get(yoyo.projectKey)).toMatchObject({
      dot: "unread",
      unreadCount: 1,
    });
  });

  it("resolves Alt+0 and Alt+1..9 shortcuts only when unblocked with exact Alt modifier", () => {
    const keys = ["p1", "p2", "p3"];
    const base = {
      altKey: true,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      defaultPrevented: false,
      isComposing: false,
    };

    expect(
      resolveProjectRailShortcutAction({ ...base, code: "Digit0", key: "0" }, keys, false),
    ).toEqual({ kind: "all" });
    expect(
      resolveProjectRailShortcutAction({ ...base, code: "Digit2", key: "2" }, keys, false),
    ).toEqual({ kind: "project", scopeKey: "p2" });
    expect(
      resolveProjectRailShortcutAction({ ...base, code: "Digit9", key: "9" }, keys, false),
    ).toBeNull();
    // Alt+G is handled globally by GlobalSummonCoordinator so it works regardless of rail visibility or input focus.
    expect(
      resolveProjectRailShortcutAction({ ...base, code: "KeyG", key: "g" }, keys, false),
    ).toBeNull();
    // Blocked when editing input or when extra modifiers are held.
    expect(
      resolveProjectRailShortcutAction({ ...base, code: "Digit1", key: "1" }, keys, true),
    ).toBeNull();
    expect(
      resolveProjectRailShortcutAction(
        { ...base, ctrlKey: true, code: "Digit1", key: "1" },
        keys,
        false,
      ),
    ).toBeNull();
  });

  it("counts waiting subagent, background_task, awaited command, and blockedOnThreadWait threads as working while excluding daemon/idle/settled/failed/attention/plan-ready threads", () => {
    const media = makeGroup("media", "图文项目", true);
    const core = makeGroup("core", "核心项目", true);
    const daemon = makeGroup("daemon", "后台服务", false);
    const guard = makeGroup("guard", "边界项目", false);

    const idleRuntime = {
      status: "idle",
      activeRunId: null,
      activityStartedAt: null,
    } as unknown as EnvironmentThreadShell["runtime"];
    const runningRuntime = {
      status: "running",
      activeRunId: "run-active",
      activityStartedAt: "2026-12-12T10:00:00.000Z",
    } as unknown as EnvironmentThreadShell["runtime"];
    const completedRuntime = {
      status: "completed",
      activeRunId: null,
      activityStartedAt: null,
    } as unknown as EnvironmentThreadShell["runtime"];
    const failedRuntime = {
      status: "failed",
      activeRunId: null,
      activityStartedAt: null,
    } as unknown as EnvironmentThreadShell["runtime"];

    const subagentWaiting = makeThread("t-media-pm", "media", {
      runtime: idleRuntime,
      latestRun: {
        runId: "run-media",
        status: "completed",
        requestedAt: "2026-12-12T10:00:00.000Z",
        startedAt: "2026-12-12T10:00:01.000Z",
        completedAt: "2026-12-12T10:01:00.000Z",
        assistantMessageId: null,
      } as unknown as EnvironmentThreadShell["latestRun"],
      lastVisitedAt: "2026-12-12T10:00:30.000Z",
      pendingBackgroundTasks: [
        {
          kind: "subagent",
          taskId: "sub-1",
          label: "Child researcher",
          startedAt: "2026-12-12T10:00:10.000Z",
        },
      ] as unknown as EnvironmentThreadShell["pendingBackgroundTasks"],
    });

    const bgTaskWaiting = makeThread("t-core-bg", "core", {
      runtime: idleRuntime,
      pendingBackgroundTasks: [
        {
          kind: "background_task",
          taskId: "bg-1",
          label: "Async export",
          startedAt: "2026-12-12T10:00:10.000Z",
        },
      ] as unknown as EnvironmentThreadShell["pendingBackgroundTasks"],
    });

    const awaitedCmdWaiting = makeThread("t-core-cmd", "core", {
      runtime: completedRuntime,
      latestRun: {
        runId: "run-cmd",
        status: "completed",
        requestedAt: "2026-12-12T10:00:00.000Z",
        startedAt: "2026-12-12T10:00:01.000Z",
        completedAt: "2026-12-12T10:01:00.000Z",
        assistantMessageId: null,
      } as unknown as EnvironmentThreadShell["latestRun"],
      lastVisitedAt: "2026-12-12T10:00:30.000Z",
      pendingBackgroundTasks: [
        {
          kind: "command",
          taskId: "cmd-1",
          label: "Integration tests",
          awaited: true,
          startedAt: "2026-12-12T10:00:10.000Z",
        },
      ] as unknown as EnvironmentThreadShell["pendingBackgroundTasks"],
    });

    const threadWaitBlocked = makeThread("t-core-wait", "core", {
      runtime: runningRuntime,
      blockedOnThreadWait: true,
    });

    // Must NOT count as working: daemon-only command/monitor, plain idle, settled, failed, attention, plan-ready.
    const daemonOnly = makeThread("t-daemon-cmd", "daemon", {
      runtime: completedRuntime,
      pendingBackgroundTasks: [
        {
          kind: "command",
          taskId: "dev-server",
          label: "Dev server",
          awaited: false,
          startedAt: "2026-12-12T10:00:10.000Z",
        },
        {
          kind: "monitor",
          taskId: "mon-1",
          label: "Log watcher",
          awaited: false,
          startedAt: "2026-12-12T10:00:10.000Z",
        },
      ] as unknown as EnvironmentThreadShell["pendingBackgroundTasks"],
    });
    const plainIdle = makeThread("t-daemon-idle", "daemon", {
      runtime: idleRuntime,
    });
    const settledWithSubagent = makeThread("t-daemon-settled", "daemon", {
      settledAt: "2026-12-12T10:05:00.000Z",
      runtime: idleRuntime,
      pendingBackgroundTasks: [
        {
          kind: "subagent",
          taskId: "sub-settled",
          label: "Settled child",
          startedAt: "2026-12-12T10:00:10.000Z",
        },
      ] as unknown as EnvironmentThreadShell["pendingBackgroundTasks"],
    });
    const unseenFailedWithSubagent = makeThread("t-guard-failed", "guard", {
      runtime: failedRuntime,
      latestRun: {
        runId: "run-fail",
        status: "failed",
        requestedAt: "2026-12-12T10:00:00.000Z",
        startedAt: "2026-12-12T10:00:01.000Z",
        completedAt: "2026-12-12T10:01:00.000Z",
        assistantMessageId: null,
      } as unknown as EnvironmentThreadShell["latestRun"],
      lastVisitedAt: "2026-12-12T10:00:00.000Z",
      pendingBackgroundTasks: [
        {
          kind: "subagent",
          taskId: "sub-fail",
          label: "Child on failed",
          startedAt: "2026-12-12T10:00:10.000Z",
        },
      ] as unknown as EnvironmentThreadShell["pendingBackgroundTasks"],
    });
    const seenFailedWithSubagent = makeThread("t-guard-seen-fail", "guard", {
      runtime: idleRuntime,
      latestRun: {
        runId: "run-fail-2",
        status: "failed",
        requestedAt: "2026-12-12T10:00:00.000Z",
        startedAt: "2026-12-12T10:00:01.000Z",
        completedAt: "2026-12-12T10:01:00.000Z",
        assistantMessageId: null,
      } as unknown as EnvironmentThreadShell["latestRun"],
      lastVisitedAt: "2026-12-12T10:02:00.000Z",
      pendingBackgroundTasks: [
        {
          kind: "subagent",
          taskId: "sub-fail-2",
          label: "Child on seen failed",
          startedAt: "2026-12-12T10:00:10.000Z",
        },
      ] as unknown as EnvironmentThreadShell["pendingBackgroundTasks"],
    });
    const approvalWithSubagent = makeThread("t-guard-approval", "guard", {
      hasPendingApprovals: true,
      runtime: idleRuntime,
      pendingBackgroundTasks: [
        {
          kind: "subagent",
          taskId: "sub-approval",
          label: "Child on approval",
          startedAt: "2026-12-12T10:00:10.000Z",
        },
      ] as unknown as EnvironmentThreadShell["pendingBackgroundTasks"],
    });
    const planReadyWithSubagent = makeThread("t-daemon-plan", "daemon", {
      interactionMode: "plan",
      hasActionableProposedPlan: true,
      runtime: idleRuntime,
      latestRun: {
        runId: "run-plan",
        status: "completed",
        requestedAt: "2026-12-12T10:00:00.000Z",
        startedAt: "2026-12-12T10:00:01.000Z",
        completedAt: "2026-12-12T10:01:00.000Z",
        assistantMessageId: null,
      } as unknown as EnvironmentThreadShell["latestRun"],
      pendingBackgroundTasks: [
        {
          kind: "subagent",
          taskId: "sub-plan",
          label: "Child on plan ready",
          startedAt: "2026-12-12T10:00:10.000Z",
        },
      ] as unknown as EnvironmentThreadShell["pendingBackgroundTasks"],
    });

    const res = deriveProjectRailStatuses({
      scopeGroups: [media, core, daemon, guard],
      threads: [
        subagentWaiting,
        bgTaskWaiting,
        awaitedCmdWaiting,
        threadWaitBlocked,
        daemonOnly,
        plainIdle,
        settledWithSubagent,
        unseenFailedWithSubagent,
        seenFailedWithSubagent,
        approvalWithSubagent,
        planReadyWithSubagent,
      ],
      localLastVisitedAtById: {},
      delegatedUnderParent: new Set(),
    });

    expect(res.byScopeKey.get(media.projectKey)).toMatchObject({
      dot: "working",
      runningCount: 1,
      unreadCount: 0,
      activeCount: 1,
    });
    expect(res.byScopeKey.get(core.projectKey)).toMatchObject({
      dot: "working",
      runningCount: 3,
      unreadCount: 0,
      activeCount: 3,
    });
    expect(res.byScopeKey.get(daemon.projectKey)).toMatchObject({
      dot: null,
      runningCount: 0,
      activeCount: 3,
    });
    expect(res.byScopeKey.get(guard.projectKey)).toMatchObject({
      dot: "attention",
      attentionCount: 1,
      failedCount: 1,
      runningCount: 0,
      activeCount: 3,
    });
    expect(res.all).toMatchObject({
      dot: "attention",
      attentionCount: 1,
      failedCount: 1,
      runningCount: 4,
      unreadCount: 0,
      activeCount: 10,
    });

    // Reverse state: clearing pendingBackgroundTasks immediately clears the working dot & count.
    const clearedMedia = makeThread("t-media-pm", "media", {
      runtime: completedRuntime,
      latestRun: subagentWaiting.latestRun,
      lastVisitedAt: "2026-12-12T10:05:00.000Z",
      pendingBackgroundTasks: [],
    });
    const afterClear = deriveProjectRailStatuses({
      scopeGroups: [media],
      threads: [clearedMedia],
      localLastVisitedAtById: {},
      delegatedUnderParent: new Set(),
    });
    expect(afterClear.byScopeKey.get(media.projectKey)).toMatchObject({
      dot: null,
      runningCount: 0,
      unreadCount: 0,
      activeCount: 1,
    });
    expect(afterClear.all).toMatchObject({
      dot: null,
      runningCount: 0,
      unreadCount: 0,
      activeCount: 1,
    });
  });

  it("clears unread badge immediately when optimisticReadByKey marks a completed thread read", () => {
    const yoyo = makeGroup("yoyo", "Yoyo Studio", true);
    const unreadThread = makeThread("t-done", "yoyo", {
      runtime: {
        status: "completed",
        activeRunId: null,
        activityStartedAt: null,
      } as unknown as EnvironmentThreadShell["runtime"],
      latestRun: {
        runId: "run-1",
        status: "completed",
        requestedAt: null,
        startedAt: null,
        completedAt: "2026-12-23T10:05:00.000Z",
        assistantMessageId: null,
      } as unknown as EnvironmentThreadShell["latestRun"],
      lastVisitedAt: "2026-12-23T10:00:00.000Z",
    });

    const before = deriveProjectRailStatuses({
      scopeGroups: [yoyo],
      threads: [unreadThread],
      localLastVisitedAtById: {},
      delegatedUnderParent: new Set(),
    });
    expect(before.byScopeKey.get(yoyo.projectKey)).toMatchObject({
      dot: "unread",
      unreadCount: 1,
    });

    const after = deriveProjectRailStatuses({
      scopeGroups: [yoyo],
      threads: [unreadThread],
      localLastVisitedAtById: {},
      optimisticReadByKey: new Map([
        [
          `${ENV}:t-done`,
          {
            operationId: 1,
            environmentId: ENV,
            baselineLastVisitedAt: "2026-12-23T10:00:00.000Z",
            completedAt: "2026-12-23T10:05:00.000Z",
            acknowledgedSequence: null,
          },
        ],
      ]),
      delegatedUnderParent: new Set(),
    });
    expect(after.byScopeKey.get(yoyo.projectKey)).toMatchObject({
      dot: null,
      unreadCount: 0,
    });

    // Also clears failed indicators immediately when a failed run is optimistically marked read.
    const failedThread = makeThread("t-fail", "yoyo", {
      runtime: {
        status: "failed",
        activeRunId: null,
        activityStartedAt: null,
      } as unknown as EnvironmentThreadShell["runtime"],
      latestRun: {
        runId: "run-fail",
        status: "failed",
        requestedAt: null,
        startedAt: null,
        completedAt: "2026-12-23T10:06:00.000Z",
        assistantMessageId: null,
      } as unknown as EnvironmentThreadShell["latestRun"],
      lastVisitedAt: "2026-12-23T10:00:00.000Z",
    });

    const beforeFail = deriveProjectRailStatuses({
      scopeGroups: [yoyo],
      threads: [failedThread],
      localLastVisitedAtById: {},
      delegatedUnderParent: new Set(),
    });
    expect(beforeFail.byScopeKey.get(yoyo.projectKey)).toMatchObject({
      dot: "failed",
      failedCount: 1,
      unreadCount: 0,
    });

    const afterFail = deriveProjectRailStatuses({
      scopeGroups: [yoyo],
      threads: [failedThread],
      localLastVisitedAtById: {},
      optimisticReadByKey: new Map([
        [
          `${ENV}:t-fail`,
          {
            operationId: 2,
            environmentId: ENV,
            baselineLastVisitedAt: "2026-12-23T10:00:00.000Z",
            completedAt: "2026-12-23T10:06:00.000Z",
            acknowledgedSequence: null,
          },
        ],
      ]),
      delegatedUnderParent: new Set(),
    });
    expect(afterFail.byScopeKey.get(yoyo.projectKey)).toMatchObject({
      dot: null,
      failedCount: 0,
      unreadCount: 0,
    });
  });

  it("adapts overview grid column count to project volume (1 / 2 / 3 columns)", () => {
    expect(resolveProjectOverviewColumnCount(0)).toBe(1);
    expect(resolveProjectOverviewColumnCount(1)).toBe(1);
    expect(resolveProjectOverviewColumnCount(2)).toBe(2);
    expect(resolveProjectOverviewColumnCount(6)).toBe(2);
    expect(resolveProjectOverviewColumnCount(7)).toBe(3);
    expect(resolveProjectOverviewColumnCount(15)).toBe(3);
  });

  it("filters overview groups by status tab and search query while keeping total badge counts", () => {
    const pinnedRunning = makeGroup("stay", "Stay Ops", true);
    const pinnedIdle = makeGroup("home", "Home Page", true);
    const otherUnread = makeGroup("freight", "Freight Hub", false);
    const otherIdle = makeGroup("climb", "Climb App", false);

    const statusesByScopeKey = new Map([
      [
        pinnedRunning.projectKey,
        {
          dot: "working" as const,
          attentionCount: 0,
          failedCount: 0,
          unreadCount: 0,
          runningCount: 1,
          activeCount: 2,
        },
      ],
      [
        pinnedIdle.projectKey,
        {
          dot: null,
          attentionCount: 0,
          failedCount: 0,
          unreadCount: 0,
          runningCount: 0,
          activeCount: 1,
        },
      ],
      [
        otherUnread.projectKey,
        {
          dot: "unread" as const,
          attentionCount: 0,
          failedCount: 0,
          unreadCount: 2,
          runningCount: 0,
          activeCount: 3,
        },
      ],
      [
        otherIdle.projectKey,
        {
          dot: null,
          attentionCount: 0,
          failedCount: 0,
          unreadCount: 0,
          runningCount: 0,
          activeCount: 0,
        },
      ],
    ]);

    expect(hasProjectRailActivity(statusesByScopeKey.get(pinnedRunning.projectKey))).toBe(true);
    expect(hasProjectRailActivity(statusesByScopeKey.get(pinnedIdle.projectKey))).toBe(false);

    const activeOnly = filterProjectOverviewGroups({
      pinned: [pinnedRunning, pinnedIdle],
      others: [otherUnread, otherIdle],
      statusesByScopeKey,
      query: "",
      filter: "activity",
    });
    expect(activeOnly.totalCount).toBe(4);
    expect(activeOnly.activityCount).toBe(2);
    expect(activeOnly.runningCount).toBe(1);
    expect(activeOnly.unreadCount).toBe(1);
    expect(activeOnly.visibleCount).toBe(2);
    expect(activeOnly.flatOrdered.map((g) => g.id)).toEqual(["stay", "freight"]);

    const searchUnread = filterProjectOverviewGroups({
      pinned: [pinnedRunning, pinnedIdle],
      others: [otherUnread, otherIdle],
      statusesByScopeKey,
      query: "freight",
      filter: "unread",
    });
    expect(searchUnread.visibleCount).toBe(1);
    expect(searchUnread.others.map((g) => g.id)).toEqual(["freight"]);
    expect(searchUnread.runningCount).toBe(1);
  });

  it("navigates overview grid items across grouped rows and columns with arrow keys", () => {
    // Single section of 8 items in 3 columns: [0,1,2], [3,4,5], [6,7]
    expect(resolveProjectOverviewGridKeyNav("ArrowDown", -1, [8], 3)).toBe(0);
    expect(resolveProjectOverviewGridKeyNav("ArrowDown", 1, [8], 3)).toBe(4);
    expect(resolveProjectOverviewGridKeyNav("ArrowDown", 6, [8], 3)).toBe(6);
    expect(resolveProjectOverviewGridKeyNav("ArrowDown", 5, [8], 3)).toBe(7);
    expect(resolveProjectOverviewGridKeyNav("ArrowUp", 4, [8], 3)).toBe(1);
    expect(resolveProjectOverviewGridKeyNav("ArrowUp", 1, [8], 3)).toBe(1);
    expect(resolveProjectOverviewGridKeyNav("ArrowRight", 2, [8], 3)).toBe(3);
    expect(resolveProjectOverviewGridKeyNav("ArrowLeft", 0, [8], 3)).toBe(0);
    expect(resolveProjectOverviewGridKeyNav("End", 0, [8], 3)).toBe(7);
    expect(resolveProjectOverviewGridKeyNav("Home", 5, [8], 3)).toBe(0);
    expect(resolveProjectOverviewGridKeyNav("ArrowDown", 0, [0], 3)).toBeNull();

    // Grouped sections: 1 pinned [A(0)] + 6 unpinned [B(1), C(2), D(3)], [E(4), F(5), G(6)]
    expect(resolveProjectOverviewGridKeyNav("ArrowDown", 0, [1, 6], 3)).toBe(1);
    expect(resolveProjectOverviewGridKeyNav("ArrowDown", 1, [1, 6], 3)).toBe(4);
    expect(resolveProjectOverviewGridKeyNav("ArrowUp", 3, [1, 6], 3)).toBe(0);
    expect(resolveProjectOverviewGridKeyNav("ArrowUp", 6, [1, 6], 3)).toBe(3);
  });

  it("derives and filters cross-project recent completed items newest-first regardless of read state", () => {
    const ENV2 = EnvironmentId.make("env-2");
    const alpha = makeGroup("alpha", "Alpha App", true);
    const betaIdRemote = ProjectId.make("beta-remote");
    const beta = {
      ...makeGroup("beta", "Beta Tools", false),
      memberProjectRefs: [
        { environmentId: ENV, projectId: ProjectId.make("beta") },
        { environmentId: ENV2, projectId: betaIdRemote },
      ],
    } as SidebarProjectSnapshot;

    const completedRuntime = {
      status: "completed",
      activeRunId: null,
      activityStartedAt: null,
    } as unknown as EnvironmentThreadShell["runtime"];
    const remoteReadNewest = {
      ...makeThread("t-remote-read", "beta-remote", {
        title: "Schema audit",
        branch: "feat/audit-v2",
        runtime: completedRuntime,
        latestRun: {
          runId: "r-1",
          status: "completed",
          requestedAt: null,
          startedAt: null,
          completedAt: "2026-12-30T10:12:00.000Z",
          assistantMessageId: null,
        } as unknown as EnvironmentThreadShell["latestRun"],
        lastVisitedAt: "2026-12-30T10:13:00.000Z",
      }),
      environmentId: ENV2,
      projectId: betaIdRemote,
    };
    const alphaUnreadMid = makeThread("t-alpha-unread", "alpha", {
      title: "Release notes",
      runtime: completedRuntime,
      latestRun: {
        runId: "r-2",
        status: "completed",
        requestedAt: null,
        startedAt: null,
        completedAt: "2026-12-30T10:08:00.000Z",
        assistantMessageId: null,
      } as unknown as EnvironmentThreadShell["latestRun"],
      lastVisitedAt: "2026-12-30T09:00:00.000Z",
    });
    const alphaFailedOldest = makeThread("t-alpha-failed", "alpha", {
      title: "Nightly build",
      runtime: {
        status: "failed",
        activeRunId: null,
        activityStartedAt: null,
      } as unknown as EnvironmentThreadShell["runtime"],
      latestRun: {
        runId: "r-3",
        status: "failed",
        requestedAt: null,
        startedAt: null,
        completedAt: "2026-12-30T10:04:00.000Z",
        assistantMessageId: null,
      } as unknown as EnvironmentThreadShell["latestRun"],
      lastVisitedAt: "2026-12-30T10:05:00.000Z",
    });
    const alphaRunning = makeThread("t-alpha-running", "alpha", {
      runtime: {
        status: "running",
        activeRunId: null,
        activityStartedAt: "2026-12-30T10:15:00.000Z",
      } as unknown as EnvironmentThreadShell["runtime"],
      latestRun: {
        runId: "r-4",
        status: "completed",
        requestedAt: null,
        startedAt: null,
        completedAt: "2026-12-30T10:14:00.000Z",
        assistantMessageId: null,
      } as unknown as EnvironmentThreadShell["latestRun"],
    });
    const archivedProjectThread = makeThread("t-archived-proj", "gone-proj", {
      runtime: completedRuntime,
      latestRun: {
        runId: "r-5",
        status: "completed",
        requestedAt: null,
        startedAt: null,
        completedAt: "2026-12-30T10:20:00.000Z",
        assistantMessageId: null,
      } as unknown as EnvironmentThreadShell["latestRun"],
    });

    const items = deriveRecentCompletedOverviewItems({
      scopeGroups: [alpha, beta],
      threads: [
        alphaFailedOldest,
        alphaUnreadMid,
        remoteReadNewest,
        alphaRunning,
        archivedProjectThread,
      ],
      localLastVisitedAtById: {},
      delegatedUnderParent: new Set(),
    });

    expect(items.map((item) => item.threadRef.threadId)).toEqual([
      "t-remote-read",
      "t-alpha-unread",
      "t-alpha-failed",
    ]);
    // Preserves the physical projectId on env-2 for multi-environment grouped projects.
    expect(items[0]).toMatchObject({
      projectId: betaIdRemote,
      branch: "feat/audit-v2",
      status: "completed",
      isUnread: false,
    });
    expect(items[1]).toMatchObject({ status: "completed", isUnread: true });
    expect(items[2]).toMatchObject({ status: "failed", isUnread: false });

    expect(filterRecentCompletedOverviewItems(items, "audit-v2").map((i) => i.title)).toEqual([
      "Schema audit",
    ]);
    expect(filterRecentCompletedOverviewItems(items, "alpha app").map((i) => i.title)).toEqual([
      "Release notes",
      "Nightly build",
    ]);
    expect(filterRecentCompletedOverviewItems(items, "", 2)).toHaveLength(2);
  });
});
