import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";

import { fakeTimers, render } from "../../../test/render";
import { I18nProvider } from "../../i18n/I18nProvider";
import { clearAllThreadDings, recordThreadDing } from "../../state/threadDingStore";
import type { SidebarThreadSummary } from "../../types";
import {
  clearOptimisticCompletedRead,
  recordOptimisticCompletedRead,
} from "../island/agentIslandLogic";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { TooltipProvider } from "../ui/tooltip";
import { SidebarStatusFilterBar } from "./SidebarStatusFilterBar";
import { SidebarThreadRow } from "./SidebarThreadRow";
import { DEFAULT_SIDEBAR_ROW_LAYOUT } from "./sidebarRowLayout";

const ENV = EnvironmentId.make("env-1");
const FIXED_NOW_MS = Date.parse("2026-12-23T10:00:30.000Z");

function makeRowThread(
  id: string,
  overrides: Partial<SidebarThreadSummary> = {},
): SidebarThreadSummary {
  return {
    environmentId: ENV,
    id: ThreadId.make(id),
    projectId: ProjectId.make("proj-1"),
    title: `Conversation ${id}`,
    modelSelection: {
      instanceId: "antigravity" as never,
      model: "gemini-4-neon",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt: "2026-12-23T09:00:00.000Z",
    updatedAt: "2026-12-23T10:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    settledOverride: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    snoozedAt: null,
    snoozedUntil: null,
    unsettledAt: null,
    lastVisitedAt: "2026-12-23T09:30:00.000Z",
    latestRun: {
      runId: "run-1" as never,
      status: "completed",
      requestedAt: "2026-12-23T09:58:00.000Z",
      startedAt: "2026-12-23T09:58:00.000Z",
      completedAt: "2026-12-23T10:00:00.000Z",
      assistantMessageId: null,
    },
    runtime: { status: "completed", activeRunId: null, activityStartedAt: null },
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    hasActionableProposedPlan: false,
    limitRecovery: null,
    pendingBackgroundTasks: [],
    pullRequests: [],
    linkedPullRequest: null,
    branchPullRequest: null,
    providerInstanceHistory: [],
    issues: [],
    lineage: {
      rootThreadId: ThreadId.make(id),
      parentThreadId: null,
      relationshipToParent: null,
    },
    delegatedFrom: null,
    workflowRun: null,
    ...overrides,
  } as unknown as SidebarThreadSummary;
}

describe("SidebarStatusFilterBar & SidebarThreadRow unread visual contract", () => {
  it("renders All/Unread/Running tabs, mark-all-read, and jump-to-latest bar", async () => {
    const onFilterChange = vi.fn();
    const onMarkAllRead = vi.fn();
    const onJumpToLatest = vi.fn();
    const target = {
      key: `${ENV}:t-ding`,
      threadRef: { environmentId: ENV, threadId: ThreadId.make("t-ding") },
      title: "Deploy verification",
      projectId: ProjectId.make("proj-1"),
      isDinged: true,
      kind: "completed" as const,
    };

    await using screen = await render(
      <I18nProvider>
        <TooltipProvider>
          <SidebarStatusFilterBar
            filter="unread"
            unreadCount={3}
            runningCount={1}
            jumpTarget={target}
            jumpProjectName="Yoyo Studio"
            onFilterChange={onFilterChange}
            onMarkAllRead={onMarkAllRead}
            onJumpToLatest={onJumpToLatest}
          />
        </TooltipProvider>
      </I18nProvider>,
    );

    expect(screen.getByTestId("sidebar-filter-unread-count").element().textContent).toBe("3");
    expect(screen.getByTestId("sidebar-filter-running-count").element().textContent).toBe("1");

    await screen.getByTestId("sidebar-mark-all-read").click();
    expect(onMarkAllRead).toHaveBeenCalledTimes(1);

    const jumpBtn = screen.getByTestId("sidebar-jump-latest-ding");
    expect(jumpBtn.element().textContent).toContain("Just finished");
    expect(jumpBtn.element().textContent).toContain("Yoyo Studio · Deploy verification");
    await jumpBtn.click();
    expect(onJumpToLatest).toHaveBeenCalledWith(target);

    await screen.getByTestId("sidebar-filter-running").click();
    expect(onFilterChange).toHaveBeenCalledWith("running");

    await screen.getByTestId("sidebar-filter-recent").click();
    expect(onFilterChange).toHaveBeenCalledWith("recent");
  });

  it("toggles Recent tab back to All when clicked while active", async () => {
    const onFilterChange = vi.fn();

    await using screen = await render(
      <I18nProvider>
        <TooltipProvider>
          <SidebarStatusFilterBar
            filter="recent"
            unreadCount={0}
            runningCount={0}
            jumpTarget={null}
            jumpProjectName={null}
            onFilterChange={onFilterChange}
            onMarkAllRead={vi.fn()}
            onJumpToLatest={vi.fn()}
          />
        </TooltipProvider>
      </I18nProvider>,
    );

    const recentTab = screen.getByTestId("sidebar-filter-recent");
    expect(recentTab.element().getAttribute("aria-selected")).toBe("true");
    await recentTab.click();
    expect(onFilterChange).toHaveBeenCalledWith("all");
  });

  it("renders semantic Failed and Needs attention labels on the jump banner instead of green Just finished", async () => {
    const failedTarget = {
      key: `${ENV}:t-fail-jump`,
      threadRef: { environmentId: ENV, threadId: ThreadId.make("t-fail-jump") },
      title: "Build pipeline",
      projectId: ProjectId.make("proj-1"),
      isDinged: true,
      kind: "failed" as const,
    };

    await using failedScreen = await render(
      <I18nProvider>
        <TooltipProvider>
          <SidebarStatusFilterBar
            filter="all"
            unreadCount={0}
            runningCount={0}
            jumpTarget={failedTarget}
            jumpProjectName="Yoyo Studio"
            onFilterChange={vi.fn()}
            onMarkAllRead={vi.fn()}
            onJumpToLatest={vi.fn()}
          />
        </TooltipProvider>
      </I18nProvider>,
    );

    const failedBtn = failedScreen.getByTestId("sidebar-jump-latest-ding").element();
    expect(failedBtn.getAttribute("data-jump-kind")).toBe("failed");
    expect(failedBtn.textContent).toContain("Failed");
    expect(failedBtn.textContent).not.toContain("Just finished");
    expect(failedBtn.className).toContain("bg-destructive/10");
    expect(failedBtn.className).not.toContain("bg-success");

    const attentionTarget = {
      key: `${ENV}:t-att-jump`,
      threadRef: { environmentId: ENV, threadId: ThreadId.make("t-att-jump") },
      title: "Approve migration",
      projectId: ProjectId.make("proj-1"),
      isDinged: true,
      kind: "attention" as const,
    };

    await using attentionScreen = await render(
      <I18nProvider>
        <TooltipProvider>
          <SidebarStatusFilterBar
            filter="all"
            unreadCount={0}
            runningCount={1}
            jumpTarget={attentionTarget}
            jumpProjectName="Yoyo Studio"
            onFilterChange={vi.fn()}
            onMarkAllRead={vi.fn()}
            onJumpToLatest={vi.fn()}
          />
        </TooltipProvider>
      </I18nProvider>,
    );

    const attentionBtn = attentionScreen.getByTestId("sidebar-jump-latest-ding").element();
    expect(attentionBtn.getAttribute("data-jump-kind")).toBe("attention");
    expect(attentionBtn.textContent).toContain("Needs attention");
    expect(attentionBtn.textContent).not.toContain("Just finished");
    expect(attentionBtn.className).toContain("bg-warning/10");
  });

  it("shows clear unread dot, ding badge, subtitle preview, and mark-read action across all 4 row variants", async () => {
    using _timers = fakeTimers({ now: FIXED_NOW_MS });
    using _dingCleanup = {
      [Symbol.dispose]() {
        clearAllThreadDings();
      },
    };
    const unreadThread = makeRowThread("t-unread");
    const readThread = makeRowThread("t-read", {
      lastVisitedAt: "2026-12-23T10:05:00.000Z",
    });
    recordThreadDing(`${ENV}:t-unread`, "completion", FIXED_NOW_MS);
    const onMarkRead = vi.fn();

    const commonProps = {
      layout: DEFAULT_SIDEBAR_ROW_LAYOUT,
      variantAction: "settle" as const,
      settlementSupported: true,
      snoozeSupported: false,
      pinningSupported: false,
      isPinned: false,
      dropVerb: null,
      dragOverPinned: false,
      sweepAction: null,
      snoozeWakeLabelText: null,
      wokeAt: null,
      isActive: false,
      isRouteThread: false,
      readOpensPullRequestsInRightPanel: () => false,
      jumpLabel: null,
      environmentLabel: null,
      environmentMachine: "server" as const,
      project: null,
      projectDisplayName: "Yoyo Studio",
      providerEntryByInstanceId: new Map(),
      timestampFormat: "24-hour" as const,
      onThreadClick: vi.fn(),
      onThreadActivate: vi.fn(),
      onStartRename: vi.fn(),
      onRenameTitleChange: vi.fn(),
      onCommitRename: vi.fn(),
      onCancelRename: vi.fn(),
      isRenaming: false,
      renamingTitle: "",
      onContextMenu: vi.fn(),
      onSettle: vi.fn(),
      onActionSweepStart: vi.fn(),
      onUnsettle: vi.fn(),
      onSnooze: vi.fn(),
      onUnsnooze: vi.fn(),
      onUnpin: vi.fn(),
      onAcknowledgeWoke: vi.fn(),
      onMarkRead,
      preview: true,
    };

    for (const variant of ["card", "slim", "folder", "folder-multiline"] as const) {
      await using screen = await render(
        <I18nProvider>
          <TooltipProvider>
            <SharedTooltipProvider>
              <ul>
                <SidebarThreadRow
                  {...commonProps}
                  variant={variant}
                  thread={unreadThread}
                  subtitlePreview={variant === "card" ? "Yoyo Studio · Finished tests" : undefined}
                />
                <SidebarThreadRow {...commonProps} variant={variant} thread={readThread} />
              </ul>
            </SharedTooltipProvider>
          </TooltipProvider>
        </I18nProvider>,
      );

      const unreadRow = screen.container.querySelector(`[data-sidebar-row="${ENV}:t-unread"]`);
      const readRow = screen.container.querySelector(`[data-sidebar-row="${ENV}:t-read"]`);
      expect(unreadRow?.getAttribute("data-thread-unread")).toBe("true");
      expect(unreadRow?.getAttribute("data-thread-just-dinged")).toBe("true");
      expect(unreadRow?.querySelector('[data-testid="sidebar-row-unread-dot"]')).not.toBeNull();
      expect(unreadRow?.textContent).toContain("Just finished");

      expect(readRow?.getAttribute("data-thread-unread")).toBe("false");
      expect(readRow?.getAttribute("data-thread-just-dinged")).toBe("false");
      expect(readRow?.querySelector('[data-testid="sidebar-row-unread-dot"]')).toBeNull();

      if (variant === "card") {
        expect(
          unreadRow?.querySelector('[data-testid="sidebar-row-subtitle-preview"]')?.textContent,
        ).toBe("Yoyo Studio · Finished tests");
      }

      const markReadBtn = unreadRow?.querySelector<HTMLButtonElement>(
        '[data-testid="sidebar-row-mark-read"]',
      );
      expect(markReadBtn).not.toBeNull();
      markReadBtn?.click();
      expect(onMarkRead).toHaveBeenLastCalledWith(
        { environmentId: ENV, threadId: ThreadId.make("t-unread") },
        "2026-12-23T10:00:00.000Z",
        "2026-12-23T09:30:00.000Z",
      );
    }
  });

  it("never renders green Just finished styling on recently dinged failed threads (including slim mode)", async () => {
    using _timers = fakeTimers({ now: FIXED_NOW_MS });
    using _dingCleanup = {
      [Symbol.dispose]() {
        clearAllThreadDings();
      },
    };
    const failedThread = makeRowThread("t-failed", {
      runtime: { status: "failed", activeRunId: null, activityStartedAt: null } as never,
      latestRun: {
        runId: "run-fail" as never,
        status: "failed",
        requestedAt: "2026-12-23T09:58:00.000Z",
        startedAt: "2026-12-23T09:58:00.000Z",
        completedAt: "2026-12-23T10:00:00.000Z",
        assistantMessageId: null,
      },
    });
    recordThreadDing(`${ENV}:t-failed`, "attention", FIXED_NOW_MS);

    for (const variant of ["card", "slim", "folder", "folder-multiline"] as const) {
      await using screen = await render(
        <I18nProvider>
          <TooltipProvider>
            <SharedTooltipProvider>
              <ul>
                <SidebarThreadRow
                  variant={variant}
                  layout={DEFAULT_SIDEBAR_ROW_LAYOUT}
                  variantAction="settle"
                  settlementSupported
                  snoozeSupported={false}
                  pinningSupported={false}
                  isPinned={false}
                  dropVerb={null}
                  dragOverPinned={false}
                  sweepAction={null}
                  snoozeWakeLabelText={null}
                  wokeAt={null}
                  isActive={false}
                  isRouteThread={false}
                  readOpensPullRequestsInRightPanel={() => false}
                  jumpLabel={null}
                  environmentLabel={null}
                  environmentMachine="server"
                  project={null}
                  projectDisplayName="Yoyo Studio"
                  providerEntryByInstanceId={new Map()}
                  timestampFormat="24-hour"
                  onThreadClick={vi.fn()}
                  onThreadActivate={vi.fn()}
                  onStartRename={vi.fn()}
                  onRenameTitleChange={vi.fn()}
                  onCommitRename={vi.fn()}
                  onCancelRename={vi.fn()}
                  isRenaming={false}
                  renamingTitle=""
                  onContextMenu={vi.fn()}
                  onSettle={vi.fn()}
                  onActionSweepStart={vi.fn()}
                  onUnsettle={vi.fn()}
                  onSnooze={vi.fn()}
                  onUnsnooze={vi.fn()}
                  onUnpin={vi.fn()}
                  onAcknowledgeWoke={vi.fn()}
                  thread={failedThread}
                  preview
                />
              </ul>
            </SharedTooltipProvider>
          </TooltipProvider>
        </I18nProvider>,
      );

      const failedRow = screen.container.querySelector(`[data-sidebar-row="${ENV}:t-failed"]`);
      expect(failedRow?.textContent).toContain("Failed");
      expect(failedRow?.textContent).not.toContain("Just finished");
      expect(failedRow?.className).not.toContain("bg-success");
      const dot = failedRow?.querySelector('[data-testid="sidebar-row-unread-dot"]');
      expect(dot?.className).toContain("bg-destructive");
    }

    // Optimistic mark-read settles a failed row to read, and rollback restores Failed styling.
    const failedKey = `${ENV}:t-failed`;
    using _optCleanup = {
      [Symbol.dispose]() {
        clearOptimisticCompletedRead(failedKey);
      },
    };
    const opId = recordOptimisticCompletedRead(failedKey, {
      environmentId: ENV,
      baselineLastVisitedAt: "2026-12-23T09:30:00.000Z",
      completedAt: "2026-12-23T10:00:00.000Z",
      acknowledgedSequence: null,
    });
    await using settledScreen = await render(
      <I18nProvider>
        <TooltipProvider>
          <SharedTooltipProvider>
            <ul>
              <SidebarThreadRow
                variant="card"
                layout={DEFAULT_SIDEBAR_ROW_LAYOUT}
                variantAction="settle"
                settlementSupported
                snoozeSupported={false}
                pinningSupported={false}
                isPinned={false}
                dropVerb={null}
                dragOverPinned={false}
                sweepAction={null}
                snoozeWakeLabelText={null}
                wokeAt={null}
                isActive={false}
                isRouteThread={false}
                readOpensPullRequestsInRightPanel={() => false}
                jumpLabel={null}
                environmentLabel={null}
                environmentMachine="server"
                project={null}
                projectDisplayName="Yoyo Studio"
                providerEntryByInstanceId={new Map()}
                timestampFormat="24-hour"
                onThreadClick={vi.fn()}
                onThreadActivate={vi.fn()}
                onStartRename={vi.fn()}
                onRenameTitleChange={vi.fn()}
                onCommitRename={vi.fn()}
                onCancelRename={vi.fn()}
                isRenaming={false}
                renamingTitle=""
                onContextMenu={vi.fn()}
                onSettle={vi.fn()}
                onActionSweepStart={vi.fn()}
                onUnsettle={vi.fn()}
                onSnooze={vi.fn()}
                onUnsnooze={vi.fn()}
                onUnpin={vi.fn()}
                onAcknowledgeWoke={vi.fn()}
                thread={failedThread}
                preview
              />
            </ul>
          </SharedTooltipProvider>
        </TooltipProvider>
      </I18nProvider>,
    );
    const settledRow = settledScreen.container.querySelector(`[data-sidebar-row="${failedKey}"]`);
    expect(settledRow?.getAttribute("data-thread-unread")).toBe("false");
    expect(settledRow?.textContent).not.toContain("Failed");

    clearOptimisticCompletedRead(failedKey, opId);
    await expect
      .poll(() =>
        settledScreen.container
          .querySelector(`[data-sidebar-row="${failedKey}"]`)
          ?.getAttribute("data-thread-unread"),
      )
      .toBe("true");
    expect(
      settledScreen.container.querySelector(`[data-sidebar-row="${failedKey}"]`)?.textContent,
    ).toContain("Failed");
  });

  it("renders static stalled warning indicator across all four SidebarThreadRow variants", async () => {
    const stalledAt = "2026-12-23T09:50:00.000Z";
    const stalledSelf = makeRowThread("t-stalled-self", {
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-stalled"),
        activityStartedAt: stalledAt,
        stalledSince: stalledAt,
      } as never,
    });
    const stalledSubagentParent = makeRowThread("t-stalled-parent", {
      runtime: {
        status: "idle",
        activeRunId: null,
        activityStartedAt: null,
      } as never,
      stalledSubagentSince: stalledAt,
    });
    const stalledReadyParent = makeRowThread("t-stalled-ready-parent", {
      runtime: null,
      settledOverride: null,
      stalledSubagentSince: stalledAt,
    });

    const baseProps = {
      layout: DEFAULT_SIDEBAR_ROW_LAYOUT,
      variantAction: "settle" as const,
      settlementSupported: true,
      snoozeSupported: true,
      pinningSupported: true,
      isPinned: false,
      dropVerb: null,
      dragOverPinned: false,
      sweepAction: null,
      snoozeWakeLabelText: null,
      wokeAt: null,
      isActive: false,
      isRouteThread: false,
      readOpensPullRequestsInRightPanel: () => false,
      jumpLabel: null,
      environmentLabel: null,
      environmentMachine: "desktop" as const,
      project: null,
      projectDisplayName: "Yoyo Studio",
      providerEntryByInstanceId: new Map(),
      timestampFormat: "24-hour" as const,
      onThreadClick: vi.fn(),
      onThreadActivate: vi.fn(),
      onStartRename: vi.fn(),
      onRenameTitleChange: vi.fn(),
      onCommitRename: vi.fn(),
      onCancelRename: vi.fn(),
      isRenaming: false,
      renamingTitle: "",
      onContextMenu: vi.fn(),
      onSettle: vi.fn(),
      onActionSweepStart: vi.fn(),
      onUnsettle: vi.fn(),
      onSnooze: vi.fn(),
      onUnsnooze: vi.fn(),
      onUnpin: vi.fn(),
      onAcknowledgeWoke: vi.fn(),
      preview: true,
    };

    for (const variant of ["card", "slim", "folder", "folder-multiline"] as const) {
      await using screen = await render(
        <I18nProvider>
          <TooltipProvider>
            <SharedTooltipProvider>
              <ul>
                <SidebarThreadRow {...baseProps} variant={variant} thread={stalledSelf} />
                <SidebarThreadRow {...baseProps} variant={variant} thread={stalledSubagentParent} />
                <SidebarThreadRow {...baseProps} variant={variant} thread={stalledReadyParent} />
              </ul>
            </SharedTooltipProvider>
          </TooltipProvider>
        </I18nProvider>,
      );

      const selfRow = screen.container.querySelector(`[data-sidebar-row="${ENV}:t-stalled-self"]`);
      const parentRow = screen.container.querySelector(
        `[data-sidebar-row="${ENV}:t-stalled-parent"]`,
      );
      const readyParentRow = screen.container.querySelector(
        `[data-sidebar-row="${ENV}:t-stalled-ready-parent"]`,
      );
      expect(selfRow?.getAttribute("data-thread-stalled")).toBe("true");
      expect(selfRow?.textContent).toContain("Stalled");
      expect(parentRow?.getAttribute("data-thread-stalled")).toBe("true");
      expect(parentRow?.textContent).toContain("Subagent stalled");
      expect(readyParentRow?.getAttribute("data-thread-stalled")).toBe("true");
      expect(readyParentRow?.textContent).toContain("Subagent stalled");
    }

    // Slim variant still surfaces Stalled even when active or when woken from snooze.
    await using slimEdgeScreen = await render(
      <I18nProvider>
        <TooltipProvider>
          <SharedTooltipProvider>
            <ul>
              <SidebarThreadRow
                {...baseProps}
                variant="slim"
                isActive
                wokeAt="2026-12-23T09:45:00.000Z"
                thread={stalledSelf}
              />
            </ul>
          </SharedTooltipProvider>
        </TooltipProvider>
      </I18nProvider>,
    );
    const activeSlimRow = slimEdgeScreen.container.querySelector(
      `[data-sidebar-row="${ENV}:t-stalled-self"]`,
    );
    expect(activeSlimRow?.getAttribute("data-thread-stalled")).toBe("true");
    expect(activeSlimRow?.textContent).toContain("Stalled");
    expect(activeSlimRow?.textContent).not.toContain("Woke");
  });
});
