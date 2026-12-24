import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import type { LimitPresentations } from "@t3tools/shared/usageLimits";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  acknowledgeOptimisticCompletedRead,
  clearOptimisticCompletedRead,
  collectAgentIslandEnabledBoostEnvironments,
  completionToastEventKey,
  cycleAgentIslandIndex,
  deriveAgentIslandQuota,
  deriveAgentIslandSummary,
  detectNewIslandCompletionToast,
  getActiveThreadAccountContextSnapshot,
  getOptimisticCompletedReadsSnapshot,
  reconcileOptimisticCompletedReads,
  recordOptimisticCompletedRead,
  requestActiveThreadAccountSwitch,
  requestAgentIslandNextAttention,
  requestAgentIslandToggle,
  resolveAgentIslandActiveThreadAccountContext,
  resolveAgentIslandCodexBoostEnvironment,
  resolveAgentIslandKeyAction,
  resolveAgentIslandSelectedIndex,
  selectNextAttentionTarget,
  setActiveThreadAccountContext,
  shouldShowAgentIsland,
  subscribeActiveThreadAccountContext,
  subscribeActiveThreadAccountSwitch,
  subscribeAgentIslandNextAttention,
  subscribeAgentIslandToggle,
  type AgentIslandCodexBoostPresentation,
  type AgentIslandThread,
} from "./agentIslandLogic";
import { resolveCodexBoostAutoDisable } from "../usage/CodexBoostControls";

const environmentId = EnvironmentId.make("env");

function runtime(
  status: NonNullable<AgentIslandThread["runtime"]>["status"],
  startedAt?: string,
  stalledSince?: string | null,
) {
  return {
    status,
    activeRunId: RunId.make("run"),
    activityStartedAt: startedAt ?? null,
    providerInstanceId: "codex",
    providerName: null,
    lastError: null,
    ...(stalledSince !== undefined ? { stalledSince } : {}),
    updatedAt: "2026-11-01T00:00:00.000Z",
  } as AgentIslandThread["runtime"];
}

function thread(id: string, overrides: Partial<AgentIslandThread> = {}): AgentIslandThread {
  return {
    environmentId,
    id: ThreadId.make(id),
    projectId: ProjectId.make("project"),
    title: id,
    lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
    archivedAt: null,
    deletedAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingUserInputAt: null,
    updatedAt: "2026-11-01T00:00:00.000Z",
    runtime: null,
    latestRun: null,
    lastVisitedAt: null,
    settledOverride: null,
    ...overrides,
  } as AgentIslandThread;
}

const keyEvent = (
  key: string,
  modifiers: Partial<Record<"shift" | "ctrl" | "meta", boolean>> = {},
) => ({
  key,
  shiftKey: modifiers.shift ?? false,
  ctrlKey: modifiers.ctrl ?? false,
  metaKey: modifiers.meta ?? false,
  altKey: false,
});

describe("deriveAgentIslandSummary", () => {
  it("lists approvals before questions, newest first, and skips archived or deleted threads", () => {
    const summary = deriveAgentIslandSummary([
      thread("old-question", {
        hasPendingUserInput: true,
        pendingUserInputAt: "2026-11-01T00:05:00.000Z",
      }),
      thread("old-approval", { hasPendingApprovals: true, updatedAt: "2026-11-01T00:01:00.000Z" }),
      thread("new-approval", { hasPendingApprovals: true, updatedAt: "2026-11-01T00:03:00.000Z" }),
      thread("new-question", {
        hasPendingUserInput: true,
        pendingUserInputAt: "2026-11-01T00:09:00.000Z",
      }),
      thread("archived", { hasPendingApprovals: true, archivedAt: "2026-11-01T00:00:00.000Z" }),
      thread("deleted", { hasPendingUserInput: true, deletedAt: "2026-11-01T00:00:00.000Z" }),
    ]);

    expect(summary.attentionItems.map((item) => [item.title, item.kind])).toEqual([
      ["new-approval", "approval"],
      ["old-approval", "approval"],
      ["new-question", "input"],
      ["old-question", "input"],
    ]);
    expect(summary.attentionItems[0]?.threadRef).toEqual({
      environmentId,
      threadId: ThreadId.make("new-approval"),
    });
    expect(summary.shouldShowIsland).toBe(true);
  });

  it("counts working threads once, leaving out asking threads and subagents", () => {
    const summary = deriveAgentIslandSummary([
      thread("early", { runtime: runtime("running", "2026-11-01T00:01:00.000Z") }),
      thread("late", { runtime: runtime("starting", "2026-11-01T00:04:00.000Z") }),
      thread("asking", { runtime: runtime("running"), hasPendingApprovals: true }),
      thread("idle", { runtime: runtime("idle") }),
      thread("subagent", {
        runtime: runtime("running"),
        lineage: {
          rootThreadId: ThreadId.make("early"),
          parentThreadId: ThreadId.make("early"),
          relationshipToParent: "subagent",
        } as AgentIslandThread["lineage"],
      }),
    ]);

    expect(summary.runningCount).toBe(2);
    expect(summary.runningItems.map((item) => [item.title, item.startedAt])).toEqual([
      ["late", "2026-11-01T00:04:00.000Z"],
      ["early", "2026-11-01T00:01:00.000Z"],
    ]);
    expect(summary.attentionItems.map((item) => item.title)).toEqual(["asking"]);
  });

  it("counts finished runs the user has not opened since, but stays hidden for them alone", () => {
    const finished = (completedAt: string, status: "completed" | "interrupted" = "completed") => ({
      runId: RunId.make("run"),
      status,
      requestedAt: null,
      startedAt: null,
      completedAt,
      assistantMessageId: null,
    });
    const summary = deriveAgentIslandSummary([
      thread("unread", {
        latestRun: finished("2026-11-01T00:05:00.000Z"),
        lastVisitedAt: "2026-11-01T00:01:00.000Z",
      }),
      thread("read", {
        latestRun: finished("2026-11-01T00:05:00.000Z"),
        lastVisitedAt: "2026-11-01T00:06:00.000Z",
      }),
      thread("stopped", {
        latestRun: finished("2026-11-01T00:05:00.000Z", "interrupted"),
        lastVisitedAt: "2026-11-01T00:01:00.000Z",
      }),
      thread("settled", {
        latestRun: finished("2026-11-01T00:05:00.000Z"),
        lastVisitedAt: "2026-11-01T00:01:00.000Z",
        settledOverride: "settled",
      }),
    ] as AgentIslandThread[]);

    expect(summary.completedUnreadCount).toBe(1);
    expect(summary.completedUnreadItems.map((item) => [item.title, item.failed])).toEqual([
      ["unread", false],
    ]);
    expect(summary.shouldShowIsland).toBe(false);
  });

  it("mutes non-failed agent-triggered completions when enabled while keeping failures, approvals, running, and user turns", () => {
    const finished = (completedAt: string, status: "completed" | "failed" = "completed") => ({
      runId: RunId.make("run"),
      status,
      requestedAt: null,
      startedAt: null,
      completedAt,
      assistantMessageId: null,
    });
    const threads: AgentIslandThread[] = [
      thread("bot-done", {
        latestRun: finished("2026-11-01T00:05:00.000Z"),
        lastVisitedAt: "2026-11-01T00:01:00.000Z",
        latestRunAgentTriggered: true,
      }),
      thread("bot-failed", {
        latestRun: finished("2026-11-01T00:05:00.000Z", "failed"),
        lastVisitedAt: "2026-11-01T00:01:00.000Z",
        latestRunAgentTriggered: true,
      }),
      thread("user-done", {
        latestRun: finished("2026-11-01T00:05:00.000Z"),
        lastVisitedAt: "2026-11-01T00:01:00.000Z",
        latestRunAgentTriggered: false,
      }),
      thread("legacy-done", {
        latestRun: finished("2026-11-01T00:05:00.000Z"),
        lastVisitedAt: "2026-11-01T00:01:00.000Z",
      }),
      thread("bot-running", {
        runtime: runtime("running", "2026-11-01T00:04:00.000Z"),
        latestRunAgentTriggered: true,
      }),
      thread("bot-approval", {
        hasPendingApprovals: true,
        latestRunAgentTriggered: true,
      }),
    ];

    const muted = deriveAgentIslandSummary(threads, { muteAgentTriggeredCompletions: true });
    expect(muted.completedUnreadItems.map((item) => [item.title, item.failed])).toEqual([
      ["bot-failed", true],
      ["legacy-done", false],
      ["user-done", false],
    ]);
    expect(muted.completedUnreadCount).toBe(3);
    expect(muted.runningItems.map((item) => item.title)).toEqual(["bot-running"]);
    expect(muted.attentionItems.map((item) => item.title)).toEqual(["bot-approval"]);

    const unmuted = deriveAgentIslandSummary(threads, { muteAgentTriggeredCompletions: false });
    expect(unmuted.completedUnreadItems.map((item) => item.title)).toContain("bot-done");
    expect(unmuted.completedUnreadCount).toBe(4);
  });

  it("is hidden with no threads", () => {
    expect(deriveAgentIslandSummary([])).toMatchObject({
      attentionItems: [],
      runningCount: 0,
      stalledCount: 0,
      shouldShowIsland: false,
    });
  });

  it("sorts stalled runs and stalled-subagent parents first and reports stalledCount", () => {
    const stalledAt = "2026-11-01T00:01:00.000Z";
    const subagentStalledAt = "2026-11-01T00:02:00.000Z";
    const summary = deriveAgentIslandSummary([
      thread("healthy-running", {
        runtime: runtime("running", "2026-11-01T00:10:00.000Z"),
      }),
      thread("stalled-running", {
        runtime: runtime("running", "2026-11-01T00:00:00.000Z", stalledAt),
      }),
      thread("waiting-with-stalled-child", {
        runtime: runtime("idle", "2026-11-01T00:00:00.000Z"),
        stalledSubagentSince: subagentStalledAt,
      }),
    ]);

    expect(summary.runningCount).toBe(3);
    expect(summary.stalledCount).toBe(2);
    expect(
      summary.runningItems.map((item) => [item.title, item.stalledSince, item.subagentStalled]),
    ).toEqual([
      ["stalled-running", stalledAt, undefined],
      ["waiting-with-stalled-child", subagentStalledAt, true],
      ["healthy-running", undefined, undefined],
    ]);
  });
});

describe("resolveAgentIslandSelectedIndex", () => {
  const items = [{ key: "a" }, { key: "b" }, { key: "c" }];

  it("follows the chosen item when newer requests arrive ahead of it", () => {
    expect(
      resolveAgentIslandSelectedIndex([{ key: "new" }, ...items], { key: "b", index: 1 }),
    ).toBe(2);
  });

  it("advances to the item that took an answered request's place", () => {
    expect(
      resolveAgentIslandSelectedIndex([{ key: "a" }, { key: "c" }], { key: "b", index: 1 }),
    ).toBe(1);
    expect(resolveAgentIslandSelectedIndex([{ key: "a" }], { key: "c", index: 2 })).toBe(0);
    expect(resolveAgentIslandSelectedIndex(items, { key: null, index: 0 })).toBe(0);
    expect(resolveAgentIslandSelectedIndex([], { key: "a", index: 0 })).toBe(-1);
  });
});

describe("cycleAgentIslandIndex", () => {
  it("wraps in both directions", () => {
    expect(cycleAgentIslandIndex(2, 3, 1)).toBe(0);
    expect(cycleAgentIslandIndex(0, 3, -1)).toBe(2);
    expect(cycleAgentIslandIndex(0, 0, 1)).toBe(-1);
  });
});

describe("resolveAgentIslandKeyAction", () => {
  it.each([
    [keyEvent("Enter"), "approve"],
    [keyEvent("Enter", { shift: true }), "jump"],
    [keyEvent("Escape"), "close"],
    [keyEvent("Tab"), "next"],
    [keyEvent("Tab", { shift: true }), "previous"],
    [keyEvent("ArrowDown"), "next"],
    [keyEvent("ArrowUp"), "previous"],
    [keyEvent("Enter", { ctrl: true }), null],
    [keyEvent("a"), null],
  ] as const)("maps %o to %s", (event, action) => {
    expect(
      resolveAgentIslandKeyAction(event, {
        tagName: "BUTTON",
        closest: (selector) => (selector.includes("data-agent-island-pill") ? {} : null),
      }),
    ).toBe(action);
  });

  it("does not hijack Enter on focused action buttons or held-down key repeats", () => {
    expect(resolveAgentIslandKeyAction(keyEvent("Enter"), { tagName: "BUTTON" })).toBeNull();
    expect(resolveAgentIslandKeyAction(keyEvent("Enter"), { tagName: "A" })).toBeNull();
    expect(
      resolveAgentIslandKeyAction({ ...keyEvent("Enter"), repeat: true }, { tagName: "BODY" }),
    ).toBeNull();
    expect(
      resolveAgentIslandKeyAction(keyEvent("Enter"), {
        tagName: "SPAN",
        closest: (selector) => (selector.includes("checkbox") ? {} : null),
      }),
    ).toBeNull();
    expect(resolveAgentIslandKeyAction(keyEvent("Enter"), { tagName: "BODY" })).toBe("approve");
  });

  it("leaves text fields, editors and open popups their own keys", () => {
    expect(resolveAgentIslandKeyAction(keyEvent("Enter"), { tagName: "TEXTAREA" })).toBeNull();
    expect(resolveAgentIslandKeyAction(keyEvent("Enter"), { tagName: "input" })).toBeNull();
    expect(
      resolveAgentIslandKeyAction(keyEvent("Enter"), { tagName: "DIV", isContentEditable: true }),
    ).toBeNull();
    expect(
      resolveAgentIslandKeyAction(keyEvent("Escape"), {
        tagName: "DIV",
        closest: (selector) => (selector.includes("menu") ? {} : null),
      }),
    ).toBeNull();
    expect(
      resolveAgentIslandKeyAction({ ...keyEvent("Enter"), isComposing: true }, null),
    ).toBeNull();
  });
});

describe("selectNextAttentionTarget", () => {
  it("prioritizes attentionItems, cycles from currentThreadKey, and refocuses when length is 1", () => {
    const summary = deriveAgentIslandSummary([
      thread("approval-1", {
        hasPendingApprovals: true,
        updatedAt: "2026-11-01T00:05:00.000Z",
      }),
      thread("input-1", {
        hasPendingUserInput: true,
        pendingUserInputAt: "2026-11-01T00:06:00.000Z",
      }),
      thread("done-1", {
        lastVisitedAt: "2026-11-01T00:01:00.000Z",
        latestRun: {
          runId: RunId.make("run-done-1"),
          status: "completed",
          requestedAt: null,
          startedAt: null,
          completedAt: "2026-11-01T00:08:00.000Z",
          assistantMessageId: null,
        },
      }),
    ]);

    expect(
      selectNextAttentionTarget({
        attentionItems: summary.attentionItems,
        completedUnreadItems: summary.completedUnreadItems,
        currentThreadKey: null,
      }),
    ).toEqual({ kind: "attention", item: summary.attentionItems[0] });

    expect(
      selectNextAttentionTarget({
        attentionItems: summary.attentionItems,
        completedUnreadItems: summary.completedUnreadItems,
        currentThreadKey: `${environmentId}:other`,
      }),
    ).toEqual({ kind: "attention", item: summary.attentionItems[0] });

    expect(
      selectNextAttentionTarget({
        attentionItems: summary.attentionItems,
        completedUnreadItems: summary.completedUnreadItems,
        currentThreadKey: summary.attentionItems[0]!.key,
      }),
    ).toEqual({ kind: "attention", item: summary.attentionItems[1] });

    expect(
      selectNextAttentionTarget({
        attentionItems: summary.attentionItems,
        completedUnreadItems: summary.completedUnreadItems,
        currentThreadKey: summary.attentionItems[1]!.key,
      }),
    ).toEqual({ kind: "attention", item: summary.attentionItems[0] });

    const singleAttention = summary.attentionItems.slice(0, 1);
    expect(
      selectNextAttentionTarget({
        attentionItems: singleAttention,
        completedUnreadItems: summary.completedUnreadItems,
        currentThreadKey: singleAttention[0]!.key,
      }),
    ).toEqual({ kind: "attention", item: singleAttention[0] });
  });

  it("falls back cyclically to completedUnreadItems and returns null when both queues are empty", () => {
    const summary = deriveAgentIslandSummary([
      thread("done-new", {
        lastVisitedAt: "2026-11-01T00:01:00.000Z",
        latestRun: {
          runId: RunId.make("run-new"),
          status: "completed",
          requestedAt: null,
          startedAt: null,
          completedAt: "2026-11-01T00:09:00.000Z",
          assistantMessageId: null,
        },
      }),
      thread("done-old", {
        lastVisitedAt: "2026-11-01T00:01:00.000Z",
        latestRun: {
          runId: RunId.make("run-old"),
          status: "failed",
          requestedAt: null,
          startedAt: null,
          completedAt: "2026-11-01T00:07:00.000Z",
          assistantMessageId: null,
        },
      }),
    ]);

    expect(
      selectNextAttentionTarget({
        attentionItems: [],
        completedUnreadItems: summary.completedUnreadItems,
        currentThreadKey: null,
      }),
    ).toEqual({ kind: "completed", item: summary.completedUnreadItems[0] });

    expect(
      selectNextAttentionTarget({
        attentionItems: [],
        completedUnreadItems: summary.completedUnreadItems,
        currentThreadKey: summary.completedUnreadItems[0]!.key,
      }),
    ).toEqual({ kind: "completed", item: summary.completedUnreadItems[1] });

    expect(
      selectNextAttentionTarget({
        attentionItems: [],
        completedUnreadItems: summary.completedUnreadItems,
        currentThreadKey: summary.completedUnreadItems[1]!.key,
      }),
    ).toEqual({ kind: "completed", item: summary.completedUnreadItems[0] });

    expect(
      selectNextAttentionTarget({
        attentionItems: [],
        completedUnreadItems: [],
        currentThreadKey: null,
      }),
    ).toBeNull();
  });
});

describe("resolveCodexBoostAutoDisable", () => {
  it("enables auto-disable only when both preference and earliestResetAt are present", () => {
    expect(resolveCodexBoostAutoDisable(true, "2099-12-01T18:00:00.000Z")).toBe(true);
    expect(resolveCodexBoostAutoDisable(false, "2099-12-01T18:00:00.000Z")).toBe(false);
    expect(resolveCodexBoostAutoDisable(true, null)).toBe(false);
    expect(resolveCodexBoostAutoDisable(false, null)).toBe(false);
  });
});

describe("agent island command buses", () => {
  it("notifies toggle and next-attention subscribers until they unsubscribe", () => {
    const toggleListener = vi.fn();
    const unsubscribeToggle = subscribeAgentIslandToggle(toggleListener);
    requestAgentIslandToggle();
    unsubscribeToggle();
    requestAgentIslandToggle();
    expect(toggleListener).toHaveBeenCalledOnce();

    const nextAttentionListener = vi.fn();
    const unsubscribeNextAttention = subscribeAgentIslandNextAttention(nextAttentionListener);
    requestAgentIslandNextAttention();
    unsubscribeNextAttention();
    requestAgentIslandNextAttention();
    expect(nextAttentionListener).toHaveBeenCalledOnce();
  });
});

describe("deriveAgentIslandQuota", () => {
  it("keeps every display window grouped by account, sorts lowest remaining first, and flags low quota", () => {
    const now = Date.parse("2026-11-01T12:00:00.000Z");
    const codexProvider = {
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated", email: "dev@example.com" },
      usageLimits: {
        checkedAt: "2026-11-01T11:59:00.000Z",
        windows: [
          { id: "primary", label: "5h", usedPercent: 16, resetsAt: "2026-11-01T15:00:00.000Z" },
          { id: "secondary", label: "Weekly", usedPercent: 30 },
        ],
      },
    } as unknown as ServerProvider;
    const antigravityProvider = {
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated", email: "ag@example.com" },
      usageLimits: {
        checkedAt: "2026-11-01T11:59:00.000Z",
        windows: [
          {
            id: "claude-weekly",
            label: "Claude & GPT (shared) · Weekly",
            usedPercent: 82,
            resetsAt: "2026-11-01T13:00:00.000Z",
          },
          { id: "gemini-weekly", label: "Gemini · Weekly", usedPercent: 10 },
        ],
      },
    } as unknown as ServerProvider;

    const presentations: LimitPresentations = new Map([
      [
        environmentId,
        {
          entry: { target: { label: "Local" } },
          serverConfig: { providers: [codexProvider, antigravityProvider] },
        },
      ],
    ]);

    const quota = deriveAgentIslandQuota(presentations, now);
    expect(
      quota.groups.map((group) => [
        group.accountLabel,
        group.lowestRemaining,
        group.windows.map((row) => [row.windowLabel, row.remaining, row.isLow]),
      ]),
    ).toEqual([
      [
        "Antigravity",
        18,
        [
          ["Gemini · Weekly", 90, false],
          ["Claude & GPT (shared) · Weekly", 18, true],
        ],
      ],
      [
        "Codex",
        70,
        [
          ["5h", 84, false],
          ["Weekly", 70, false],
        ],
      ],
    ]);
    expect(quota.lowestRemaining).toBe(18);
    expect(quota.hasLowQuota).toBe(true);
    expect(quota.environmentIds).toEqual([environmentId]);
  });
});

describe("detectNewIslandCompletionToast", () => {
  it("detects unseen completions including a newer run on the same thread", () => {
    const first = {
      key: "env:t1",
      threadRef: { environmentId, threadId: ThreadId.make("t1") },
      projectId: ProjectId.make("p"),
      title: "T3-1号",
      completedAt: "2026-11-01T00:05:00.000Z",
      failed: false,
    };
    const seen = new Set<string>([completionToastEventKey(first)]);
    expect(detectNewIslandCompletionToast(seen, [first])).toBeNull();

    const newerTurn = { ...first, completedAt: "2026-11-01T00:10:00.000Z" };
    expect(detectNewIslandCompletionToast(seen, [newerTurn])).toEqual({
      eventKey: "env:t1:2026-11-01T00:10:00.000Z",
      threadRef: first.threadRef,
      title: "T3-1号",
      failed: false,
    });
  });
});

describe("shouldShowAgentIsland", () => {
  it("stays visible for standby quota or unread rooms and hides behind modals", () => {
    const emptySummary = deriveAgentIslandSummary([]);
    expect(
      shouldShowAgentIsland({
        hidden: false,
        summary: emptySummary,
        hasQuota: false,
        hasUnreadRooms: false,
        hasToast: false,
      }),
    ).toBe(false);
    expect(
      shouldShowAgentIsland({
        hidden: false,
        summary: emptySummary,
        hasQuota: true,
        hasUnreadRooms: false,
        hasToast: false,
      }),
    ).toBe(true);
    expect(
      shouldShowAgentIsland({
        hidden: true,
        summary: emptySummary,
        hasQuota: true,
        hasUnreadRooms: true,
        hasToast: true,
        hasActiveCodexBoost: true,
      }),
    ).toBe(false);
    expect(
      shouldShowAgentIsland({
        hidden: false,
        summary: emptySummary,
        hasQuota: false,
        hasUnreadRooms: false,
        hasToast: false,
        hasActiveCodexBoost: true,
      }),
    ).toBe(true);
  });

  it("includes waiting, thread-wait-blocked, and background-task-holding threads in active tasks", () => {
    const summary = deriveAgentIslandSummary([
      thread("running-1", {
        runtime: runtime("running", "2026-11-01T00:05:00.000Z"),
      }),
      thread("waiting-status", {
        runtime: runtime("waiting"),
      }),
      thread("waiting-thread", {
        runtime: runtime("running", "2026-11-01T00:02:00.000Z"),
        blockedOnThreadWait: true,
      }),
      thread("waiting-bg", {
        runtime: runtime("idle"),
        pendingBackgroundTasks: [
          {
            kind: "subagent",
            taskId: "sub-1",
            label: "Child worker",
            startedAt: "2026-11-01T00:01:00.000Z",
          } as never,
        ],
      }),
      thread("settled-waiting", {
        runtime: runtime("waiting"),
        settledOverride: "settled",
      }),
    ]);

    expect(
      summary.runningItems.map((item) => ({ title: item.title, waiting: Boolean(item.waiting) })),
    ).toEqual([
      { title: "running-1", waiting: false },
      { title: "waiting-bg", waiting: true },
      { title: "waiting-status", waiting: true },
      { title: "waiting-thread", waiting: true },
    ]);
    expect(summary.runningCount).toBe(4);
  });

  it("respects server mark-unread rewinds over stale local visits while honoring in-flight optimistic reads", () => {
    const completedAt = "2026-11-01T00:05:00.000Z";
    const visitedBefore = "2026-11-01T00:01:00.000Z";
    const rewoundByRemoteClient = "2026-11-01T00:04:59.000Z";
    const staleLocalVisit = "2026-11-01T00:06:00.000Z";
    const key = `${environmentId}:t-sync`;

    const doneThread = thread("t-sync", {
      lastVisitedAt: visitedBefore,
      latestRun: {
        runId: RunId.make("run-sync"),
        status: "completed",
        requestedAt: null,
        startedAt: null,
        completedAt,
        assistantMessageId: null,
      },
    });

    // Server watermark is authoritative: a stale newer local visit must NOT mask a server-tracked unread thread.
    expect(
      deriveAgentIslandSummary([doneThread], {
        localLastVisitedAtById: { [key]: staleLocalVisit },
      }).completedUnreadItems.map((item) => item.key),
    ).toEqual([key]);

    // Recording an in-flight optimistic read hides the item immediately while baseline matches.
    recordOptimisticCompletedRead(key, {
      environmentId,
      baselineLastVisitedAt: visitedBefore,
      completedAt,
      acknowledgedSequence: null,
    });
    expect(
      deriveAgentIslandSummary([doneThread], {
        optimisticReadByKey: getOptimisticCompletedReadsSnapshot(),
      }).completedUnreadItems,
    ).toEqual([]);

    // If another client rewinds lastVisitedAt (mark-unread), baseline no longer matches and the item reappears.
    const rewoundThread = { ...doneThread, lastVisitedAt: rewoundByRemoteClient };
    expect(
      deriveAgentIslandSummary([rewoundThread], {
        localLastVisitedAtById: { [key]: staleLocalVisit },
        optimisticReadByKey: getOptimisticCompletedReadsSnapshot(),
      }).completedUnreadItems.map((item) => item.key),
    ).toEqual([key]);

    // Legacy servers (lastVisitedAt === undefined) still fall back to localLastVisitedAtById.
    const { lastVisitedAt: _omitted, ...legacyThread } = doneThread;
    expect(
      deriveAgentIslandSummary([legacyThread], {
        localLastVisitedAtById: { [key]: staleLocalVisit },
      }).completedUnreadItems,
    ).toEqual([]);

    clearOptimisticCompletedRead(key);
  });

  it("re-surfaces a completed run when marked unread a second time with the exact same completedAt - 1ms watermark (1 -> 0 -> 0 -> 1)", () => {
    const completedAt = "2026-11-01T00:05:00.000Z";
    const markUnreadWatermark = "2026-11-01T00:04:59.999Z";
    const key = `${environmentId}:t-repeat-unread`;
    const baseThread = thread("t-repeat-unread", {
      lastVisitedAt: markUnreadWatermark,
      latestRun: {
        runId: RunId.make("run-repeat"),
        status: "completed",
        requestedAt: null,
        startedAt: null,
        completedAt,
        assistantMessageId: null,
      },
    });

    // 1. Remote client marked the completed thread unread -> 1
    expect(
      deriveAgentIslandSummary([baseThread], {
        optimisticReadByKey: getOptimisticCompletedReadsSnapshot(),
      }).completedUnreadCount,
    ).toBe(1);

    // 2. Local client clicks check mark -> optimistic read hides it immediately -> 0
    recordOptimisticCompletedRead(key, {
      environmentId,
      baselineLastVisitedAt: markUnreadWatermark,
      completedAt,
      acknowledgedSequence: null,
    });
    expect(
      deriveAgentIslandSummary([baseThread], {
        optimisticReadByKey: getOptimisticCompletedReadsSnapshot(),
      }).completedUnreadCount,
    ).toBe(0);

    // 3. Server confirms the visit at completedAt -> authoritative watermark takes over and prunes optimistic record -> 0
    const serverConfirmed = { ...baseThread, lastVisitedAt: completedAt };
    expect(
      deriveAgentIslandSummary([serverConfirmed], {
        optimisticReadByKey: getOptimisticCompletedReadsSnapshot(),
      }).completedUnreadCount,
    ).toBe(0);

    // 4. Remote client marks the SAME run unread again with the exact same completedAt - 1ms -> must return to 1!
    expect(
      deriveAgentIslandSummary([baseThread], {
        optimisticReadByKey: getOptimisticCompletedReadsSnapshot(),
      }).completedUnreadCount,
    ).toBe(1);

    // 5. A newer server run completing at 00:08 after visiting at 00:05 remains unread -> 1
    const newerRunThread = {
      ...serverConfirmed,
      latestRun: {
        ...serverConfirmed.latestRun!,
        runId: RunId.make("run-newer"),
        completedAt: "2026-11-01T00:08:00.000Z",
      },
    };
    expect(
      deriveAgentIslandSummary([newerRunThread], {
        optimisticReadByKey: getOptimisticCompletedReadsSnapshot(),
      }).completedUnreadCount,
    ).toBe(1);
  });

  it("clears optimistic read when visit + remote mark-unread arrive coalesced with identical completedAt - 1ms watermark", () => {
    const completedAt = "2026-11-01T00:05:00.000Z";
    const markUnreadWatermark = "2026-11-01T00:04:59.999Z";
    const key = `${environmentId}:t-coalesced`;
    const rewoundThread = thread("t-coalesced", {
      lastVisitedAt: markUnreadWatermark,
      latestRun: {
        runId: RunId.make("run-coalesced"),
        status: "completed",
        requestedAt: null,
        startedAt: null,
        completedAt,
        assistantMessageId: null,
      },
    });

    // Order A: RPC ack (sequence 11) arrives while shell is still at sequence 10, then coalesced batch at sequence 12 arrives with same watermark.
    const opA = recordOptimisticCompletedRead(key, {
      environmentId,
      baselineLastVisitedAt: markUnreadWatermark,
      completedAt,
      acknowledgedSequence: null,
    });
    expect(acknowledgeOptimisticCompletedRead(key, opA, 11, 10)).toBe(true);
    expect(
      deriveAgentIslandSummary([rewoundThread], {
        optimisticReadByKey: getOptimisticCompletedReadsSnapshot(),
        environmentSequenceById: new Map([[environmentId, 10]]),
      }).completedUnreadCount,
    ).toBe(0);

    reconcileOptimisticCompletedReads([rewoundThread], new Map([[environmentId, 12]]));
    expect(
      deriveAgentIslandSummary([rewoundThread], {
        optimisticReadByKey: getOptimisticCompletedReadsSnapshot(),
        environmentSequenceById: new Map([[environmentId, 12]]),
      }).completedUnreadCount,
    ).toBe(1);

    // Order B: Coalesced batch at sequence 12 arrives BEFORE the RPC ack (sequence 11).
    const opB = recordOptimisticCompletedRead(key, {
      environmentId,
      baselineLastVisitedAt: markUnreadWatermark,
      completedAt,
      acknowledgedSequence: null,
    });
    expect(acknowledgeOptimisticCompletedRead(key, opB, 11, 12)).toBe(false);
    expect(
      deriveAgentIslandSummary([rewoundThread], {
        optimisticReadByKey: getOptimisticCompletedReadsSnapshot(),
        environmentSequenceById: new Map([[environmentId, 12]]),
      }).completedUnreadCount,
    ).toBe(1);
  });

  it("ignores a late ACK or failure from an earlier mark-read after the user clicks mark-read a second time", () => {
    const completedAt = "2026-11-01T00:05:00.000Z";
    const initialVisited = "2026-11-01T00:01:00.000Z";
    const markUnreadWatermark = "2026-11-01T00:04:59.999Z";
    const key = `${environmentId}:t-late-ack`;
    const initialThread = thread("t-late-ack", {
      lastVisitedAt: initialVisited,
      latestRun: {
        runId: RunId.make("run-late-ack"),
        status: "completed",
        requestedAt: null,
        startedAt: null,
        completedAt,
        assistantMessageId: null,
      },
    });
    const rewoundThread = { ...initialThread, lastVisitedAt: markUnreadWatermark };

    // 1. First click starts operation 1.
    const op1 = recordOptimisticCompletedRead(key, {
      environmentId,
      baselineLastVisitedAt: initialVisited,
      completedAt,
      acknowledgedSequence: null,
    });
    expect(
      deriveAgentIslandSummary([initialThread], {
        optimisticReadByKey: getOptimisticCompletedReadsSnapshot(),
      }).completedUnreadCount,
    ).toBe(0);

    // 2. Before op1 ACK arrives, remote mark-unread batch (sequence 12) arrives -> item reappears.
    reconcileOptimisticCompletedReads([rewoundThread], new Map([[environmentId, 12]]));
    expect(
      deriveAgentIslandSummary([rewoundThread], {
        optimisticReadByKey: getOptimisticCompletedReadsSnapshot(),
      }).completedUnreadCount,
    ).toBe(1);

    // 3. User clicks check mark again -> operation 2 hides item.
    const op2 = recordOptimisticCompletedRead(key, {
      environmentId,
      baselineLastVisitedAt: markUnreadWatermark,
      completedAt,
      acknowledgedSequence: null,
    });
    expect(op2).not.toBe(op1);
    expect(
      deriveAgentIslandSummary([rewoundThread], {
        optimisticReadByKey: getOptimisticCompletedReadsSnapshot(),
      }).completedUnreadCount,
    ).toBe(0);

    // 4. Late ACK (seq 11) and late failure from op1 must NOT cancel op2!
    expect(acknowledgeOptimisticCompletedRead(key, op1, 11, 12)).toBe(false);
    clearOptimisticCompletedRead(key, op1);
    expect(
      deriveAgentIslandSummary([rewoundThread], {
        optimisticReadByKey: getOptimisticCompletedReadsSnapshot(),
        environmentSequenceById: new Map([[environmentId, 12]]),
      }).completedUnreadCount,
    ).toBe(0);

    // 5. Only op2's own completion/clear resolves op2.
    clearOptimisticCompletedRead(key, op2);
    expect(
      deriveAgentIslandSummary([rewoundThread], {
        optimisticReadByKey: getOptimisticCompletedReadsSnapshot(),
      }).completedUnreadCount,
    ).toBe(1);
  });
});

describe("AgentIsland account switching contracts", () => {
  it("attaches environmentId and instanceId to derived quota groups across multiple accounts", () => {
    const now = Date.parse("2026-11-01T12:00:00.000Z");
    const codexMain = {
      instanceId: ProviderInstanceId.make("codex-main"),
      driver: "codex",
      displayName: "Main",
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated", email: "main@example.com" },
      usageLimits: {
        checkedAt: "2026-11-01T11:59:00.000Z",
        windows: [{ id: "primary", label: "5h", usedPercent: 95 }],
      },
    } as unknown as ServerProvider;
    const codexBackup = {
      instanceId: ProviderInstanceId.make("codex-backup"),
      driver: "codex",
      displayName: "Backup",
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated", email: "backup@example.com" },
      usageLimits: {
        checkedAt: "2026-11-01T11:59:00.000Z",
        windows: [{ id: "primary", label: "5h", usedPercent: 10 }],
      },
    } as unknown as ServerProvider;

    const presentations: LimitPresentations = new Map([
      [
        environmentId,
        {
          entry: { target: { label: "Local" } },
          serverConfig: { providers: [codexMain, codexBackup] },
        },
      ],
    ]);

    const summary = deriveAgentIslandQuota(presentations, now);
    expect(summary.groups).toHaveLength(2);
    expect(summary.groups[0]).toMatchObject({
      environmentId,
      instanceId: ProviderInstanceId.make("codex-main"),
      accountLabel: "Codex · Main",
      lowestRemaining: 5,
    });
    expect(summary.groups[1]).toMatchObject({
      environmentId,
      instanceId: ProviderInstanceId.make("codex-backup"),
      accountLabel: "Codex · Backup",
      lowestRemaining: 90,
    });
  });

  it("publishes active-thread account context and switch requests cleanly", () => {
    const onSwitch = vi.fn();
    const onContextChange = vi.fn();
    const unsubSwitch = subscribeActiveThreadAccountSwitch(onSwitch);
    const unsubContext = subscribeActiveThreadAccountContext(onContextChange);

    try {
      const ctx = {
        environmentId,
        instanceId: ProviderInstanceId.make("codex-main"),
        switchDisabled: false,
      };
      setActiveThreadAccountContext(ctx);
      expect(getActiveThreadAccountContextSnapshot()).toEqual(ctx);
      expect(onContextChange).toHaveBeenCalledTimes(1);

      // Identical update is a no-op so subscribers are not churned.
      setActiveThreadAccountContext({ ...ctx });
      expect(onContextChange).toHaveBeenCalledTimes(1);

      const request = {
        environmentId,
        instanceId: ProviderInstanceId.make("codex-backup"),
        driver: ProviderDriverKind.make("codex"),
        accountLabel: "Codex · Backup",
      };
      requestActiveThreadAccountSwitch(request);
      expect(onSwitch).toHaveBeenCalledWith(request);

      const active = thread("t-active", { runtime: runtime("running") });
      expect(
        resolveAgentIslandActiveThreadAccountContext(null, `${environmentId}:t-active`, [active]),
      ).toEqual({
        environmentId,
        instanceId: "codex",
      });
      expect(
        resolveAgentIslandActiveThreadAccountContext(ctx, `${environmentId}:t-active`, [active]),
      ).toEqual(ctx);
    } finally {
      unsubSwitch();
      unsubContext();
      setActiveThreadAccountContext(null);
    }
  });
});

describe("resolveAgentIslandCodexBoostEnvironment", () => {
  const NOW = Date.parse("2026-11-01T12:00:00.000Z");
  const FUTURE_RESET = "2026-11-01T16:00:00.000Z";
  const PAST_RESET = "2026-11-01T11:00:00.000Z";
  const envPrimary = EnvironmentId.make("env-primary");
  const envRemote = EnvironmentId.make("env-remote");
  const envOffline = EnvironmentId.make("env-offline");

  const presentation = (options: {
    label: string;
    primary?: boolean;
    phase?: string;
    hasCodex?: boolean;
    codexEnabled?: boolean;
    boostEnabled?: boolean;
    autoDisableAt?: string | null;
  }): AgentIslandCodexBoostPresentation => ({
    entry: {
      target: {
        _tag: options.primary ? "PrimaryConnectionTarget" : "RemoteConnectionTarget",
        label: options.label,
      },
    },
    connection: { phase: options.phase ?? "connected" },
    serverConfig: {
      providers:
        options.hasCodex === false
          ? [{ driver: ProviderDriverKind.make("claudeAgent"), enabled: true }]
          : [{ driver: ProviderDriverKind.make("codex"), enabled: options.codexEnabled ?? true }],
      settings: {
        codexBoostMode: {
          enabled: options.boostEnabled ?? false,
          tier: "ultrafast",
          autoDisableAt: options.autoDisableAt ?? null,
        },
      },
    },
  });

  it("prioritizes the active route environment when it supports Codex Boost", () => {
    const presentations = new Map<EnvironmentId, AgentIslandCodexBoostPresentation>([
      [
        envPrimary,
        presentation({
          label: "Local",
          primary: true,
          boostEnabled: true,
          autoDisableAt: FUTURE_RESET,
        }),
      ],
      [envRemote, presentation({ label: "Remote GPU", hasCodex: true, boostEnabled: false })],
    ]);

    expect(
      resolveAgentIslandCodexBoostEnvironment({
        presentations,
        activeEnvironmentId: envRemote,
        primaryEnvironmentId: envPrimary,
        now: NOW,
      }),
    ).toEqual({
      environmentId: envRemote,
      environmentLabel: "Remote GPU",
      multipleEnvironments: true,
    });
  });

  it("prefers a connected environment with active Boost over primary or an ineligible active route", () => {
    const presentations = new Map<EnvironmentId, AgentIslandCodexBoostPresentation>([
      [envPrimary, presentation({ label: "Local", primary: true, hasCodex: false })],
      [
        envRemote,
        presentation({
          label: "Remote GPU",
          hasCodex: true,
          boostEnabled: true,
          autoDisableAt: FUTURE_RESET,
        }),
      ],
    ]);

    expect(
      resolveAgentIslandCodexBoostEnvironment({
        presentations,
        activeEnvironmentId: envPrimary,
        primaryEnvironmentId: envPrimary,
        now: NOW,
      }),
    ).toEqual({
      environmentId: envRemote,
      environmentLabel: "Remote GPU",
      multipleEnvironments: true,
    });
  });

  it("keeps Boost visible as a reverse-state target when Codex is disabled or Boost is expired", () => {
    const presentations = new Map<EnvironmentId, AgentIslandCodexBoostPresentation>([
      [
        envPrimary,
        presentation({
          label: "Local",
          primary: true,
          codexEnabled: false,
          boostEnabled: true,
          autoDisableAt: PAST_RESET,
        }),
      ],
    ]);

    expect(
      resolveAgentIslandCodexBoostEnvironment({
        presentations,
        primaryEnvironmentId: envPrimary,
        now: NOW,
      }),
    ).toEqual({
      environmentId: envPrimary,
      environmentLabel: "Local",
      multipleEnvironments: false,
    });
  });

  it("falls back to primary then any connected Codex environment, and returns null when none qualify", () => {
    const withPrimary = new Map<EnvironmentId, AgentIslandCodexBoostPresentation>([
      [envRemote, presentation({ label: "Remote", hasCodex: true })],
      [envPrimary, presentation({ label: "Local", primary: true, hasCodex: true })],
    ]);
    expect(
      resolveAgentIslandCodexBoostEnvironment({
        presentations: withPrimary,
        primaryEnvironmentId: envPrimary,
        now: NOW,
      }),
    ).toEqual({
      environmentId: envPrimary,
      environmentLabel: "Local",
      multipleEnvironments: true,
    });

    const withoutCodexOrConnected = new Map<EnvironmentId, AgentIslandCodexBoostPresentation>([
      [envPrimary, presentation({ label: "Local", primary: true, hasCodex: false })],
      [
        envOffline,
        presentation({
          label: "Offline",
          phase: "disconnected",
          hasCodex: true,
          boostEnabled: true,
        }),
      ],
    ]);
    expect(
      resolveAgentIslandCodexBoostEnvironment({
        presentations: withoutCodexOrConnected,
        primaryEnvironmentId: envPrimary,
        now: NOW,
      }),
    ).toBeNull();
  });

  it("collects all connected Boost-enabled environments independently of the active route write target", () => {
    const presentations = new Map<EnvironmentId, AgentIslandCodexBoostPresentation>([
      [
        envPrimary,
        presentation({ label: "Local", primary: true, hasCodex: true, boostEnabled: false }),
      ],
      [
        envRemote,
        presentation({
          label: "Remote GPU",
          hasCodex: true,
          boostEnabled: true,
          autoDisableAt: FUTURE_RESET,
        }),
      ],
      [
        envOffline,
        presentation({
          label: "Offline GPU",
          phase: "disconnected",
          hasCodex: true,
          boostEnabled: true,
          autoDisableAt: FUTURE_RESET,
        }),
      ],
    ]);

    // Route priority still targets Local for the primary write switch.
    expect(
      resolveAgentIslandCodexBoostEnvironment({
        presentations,
        activeEnvironmentId: envPrimary,
        primaryEnvironmentId: envPrimary,
        now: NOW,
      }),
    ).toEqual({
      environmentId: envPrimary,
      environmentLabel: "Local",
      multipleEnvironments: true,
    });

    // Connected Boost-enabled list still surfaces Remote GPU (ignoring disconnected Offline GPU) so the island stays visible.
    expect(collectAgentIslandEnabledBoostEnvironments({ presentations, now: NOW })).toEqual([
      {
        environmentId: envRemote,
        environmentLabel: "Remote GPU",
        tier: "ultrafast",
        active: true,
        expired: false,
        autoDisableAt: FUTURE_RESET,
      },
    ]);
  });
});
