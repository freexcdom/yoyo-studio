import "../../index.css";

import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  TimelineRowActivityCtx,
  TimelineRowCtx,
  type TimelineRowActivityState,
  type TimelineRowSharedState,
  type TimelineWorkEntry,
} from "./timelineRowContext";
import { SimpleWorkEntryRow } from "./TimelineWorkEntryRow";

const ENV_ID = EnvironmentId.make("env-humanized-test");
const THREAD_ID = ThreadId.make("thread-humanized-test");

const ROW_SHARED_STATE = {
  pendingApprovals: new Map(),
  respondingRequestIds: [],
  canOperateThread: true,
  onRespondToApproval: undefined,
  citationRequest: null,
  onReplyToResponse: undefined,
  listRef: { current: null },
  timestampFormat: "24-hour",
  routeThreadKey: "thread-humanized-test",
  threadRef: { environmentId: ENV_ID, threadId: THREAD_ID },
  markdownCwd: "/repo",
  resolvedTheme: "dark",
  workspaceRoot: "/repo",
  skills: [],
  runs: [],
  activeThreadEnvironmentId: ENV_ID,
  onRevertToTurnCount: () => {},
  onUseArtifactTemplate: () => {},
  onSendAppMessage: undefined,
  onAppFullscreenChange: () => {},
  onRunShellCommand: undefined,
  findActive: false,
  onImageExpand: () => {},
  onOpenToolDiff: undefined,
  onOpenTurnDiff: undefined,
  renderHtmlRender: undefined,
  turnItemSource: undefined,
  onOpenThread: () => {},
  workflowOpening: null,
  onForkFromRun: undefined,
  onToggleTurnFold: () => {},
  onToggleAttemptFold: () => {},
  onFileOpen: () => {},
  onFileDownload: () => {},
  openPullRequest: () => {},
  onToggleWorkGroup: () => {},
  onToggleWorkEntry: () => {},
  onCancelWorktreeSetup: null,
  retryableWorkspacePreparationRunIds: new Set(),
  onRetryWorkspacePreparation: null,
  onWorktreeSetupWorkLocally: null,
  onOpenWorktreeSetupTerminal: null,
  workGroupViewState: {
    scrollPositions: new Map(),
    expandedEntries: new Set(),
  },
} satisfies TimelineRowSharedState;

const ROW_ACTIVITY_STATE = {
  isWorking: false,
  isCompacting: false,
  isRevertingCheckpoint: false,
  awaitingUser: false,
  isPreparingWorktree: false,
  providerStartingLabel: null,
  providerStarting: null,
  latestRunId: null,
  backgroundWorktreeSetup: null,
  liveAnswerPreview: null,
} satisfies TimelineRowActivityState;

function makeToolEntry(overrides: Partial<TimelineWorkEntry> = {}): TimelineWorkEntry {
  return {
    id: "work-cmd-1",
    createdAt: "2026-11-28T10:00:00.000Z",
    label: "Ran command",
    tone: "tool",
    itemType: "command_execution",
    toolLifecycleStatus: "completed",
    command: "vp test run apps/web/src/lib/commandHumanizer.test.ts",
    detail: "PASS apps/web/src/lib/commandHumanizer.test.ts (18 tests)\nRAW_COMMAND_OUTPUT_MARKER",
    changedFiles: ["apps/web/src/lib/commandHumanizer.ts", "apps/web/src/lib/artifactWall.ts"],
    ...overrides,
  };
}

it("renders a humanized step row with folded raw output and expands raw details on click", async () => {
  await using screen = await render(
    <TimelineRowCtx value={ROW_SHARED_STATE}>
      <TimelineRowActivityCtx value={ROW_ACTIVITY_STATE}>
        <SimpleWorkEntryRow workEntry={makeToolEntry()} workspaceRoot="/repo" />
      </TimelineRowActivityCtx>
    </TimelineRowCtx>,
  );

  const card = screen.getByTestId("humanized-step-card");
  await expect.element(card).toBeVisible();
  expect(card.element().getAttribute("data-step-category")).toBe("test");
  expect(card.element().getAttribute("data-step-status")).toBe("completed");
  await expect.element(screen.getByTestId("humanized-step-title")).toHaveTextContent("Run tests");
  await expect
    .element(screen.getByTestId("humanized-step-output-count"))
    .toHaveTextContent("2 items");

  // Raw output stays folded by default.
  expect(screen.container.textContent).not.toContain("RAW_COMMAND_OUTPUT_MARKER");

  const toggle = screen.container.querySelector<HTMLElement>('[role="button"]');
  expect(toggle).not.toBeNull();
  expect(toggle?.getAttribute("aria-expanded")).toBe("false");
  await userEvent.click(toggle!);

  expect(toggle?.getAttribute("aria-expanded")).toBe("true");
  expect(screen.container.textContent).toContain("RAW_COMMAND_OUTPUT_MARKER");
});

it("renders failed state for failed tool commands and skips step card for reasoning traces", async () => {
  await using screen = await render(
    <TimelineRowCtx value={ROW_SHARED_STATE}>
      <TimelineRowActivityCtx value={ROW_ACTIVITY_STATE}>
        <SimpleWorkEntryRow
          workEntry={makeToolEntry({
            id: "work-cmd-failed",
            command: "vp run typecheck",
            toolLifecycleStatus: "failed",
            tone: "tool",
          })}
          workspaceRoot="/repo"
        />
        <SimpleWorkEntryRow
          workEntry={{
            id: "work-reasoning-1",
            createdAt: "2026-11-28T10:01:00.000Z",
            label: "Thought",
            tone: "thinking",
            itemType: "reasoning",
            toolLifecycleStatus: "completed",
            detail: "Analyzing the diff before running tests.",
          }}
          workspaceRoot="/repo"
        />
      </TimelineRowActivityCtx>
    </TimelineRowCtx>,
  );

  const cards = screen.container.querySelectorAll('[data-testid="humanized-step-card"]');
  expect(cards.length).toBe(1);
  expect(cards[0]?.getAttribute("data-step-category")).toBe("typecheck");
  expect(cards[0]?.getAttribute("data-step-status")).toBe("failed");
});
