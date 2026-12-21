import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
} from "@t3tools/contracts";
import { type LegendListRef } from "@legendapp/list/react";
import { createRef, type ComponentProps } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { deriveTurnTokenBadgesByRunId, type TurnTokenBadgeSummary } from "../../lib/turnTokenBadge";
import { render } from "../../../test/render";
import { TooltipProvider } from "../ui/tooltip";
import { MessagesTimeline } from "./MessagesTimeline";
import { TurnTokenBadge } from "./TurnTokenBadge";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const RUN_1 = RunId.make("run-turn-token-1");
const RUN_2 = RunId.make("run-turn-token-2");
const T0 = "2026-11-28T10:00:00.000Z";
const T1 = "2026-11-28T10:00:22.000Z";

type TimelineProps = ComponentProps<typeof MessagesTimeline>;
type Entry = TimelineProps["timelineEntries"][number];

function baseTimelineProps(): Omit<TimelineProps, "timelineEntries"> {
  return {
    isWorking: false,
    listRef: createRef<LegendListRef | null>(),
    latestRun: null,
    turnDiffSummaries: [],
    runs: [],
    routeThreadKey: `environment-local:thread-${Math.random().toString(36).slice(2)}`,
    onOpenTurnDiff: () => {},
    onOpenThread: () => {},
    onForkFromRun: async () => {},
    supportsConversationRollback: false,
    onRevertToTurnCount: () => {},
    isRevertingCheckpoint: false,
    onImageExpand: () => {},
    activeThreadEnvironmentId: ENVIRONMENT_ID,
    markdownCwd: "/workspace",
    resolvedTheme: "dark",
    timestampFormat: "24-hour",
    workspaceRoot: "/workspace",
    anchorMessageId: null,
    onAnchorReady: () => {},
    onAnchorSizeChanged: () => {},
    contentInsetEndAdjustment: 0,
    emptyPlaceholderInset: 0,
    liveFollowEnabled: true,
    onIsAtEndChange: () => {},
  };
}

function makeCompletedRunEntries(runId: RunId): Entry[] {
  return [
    {
      id: `user-${runId}`,
      kind: "message",
      createdAt: T0,
      message: {
        id: MessageId.make(`msg-user-${runId}`),
        role: "user",
        text: "Refactor the timeline badge",
        createdAt: T0,
        updatedAt: T0,
        streaming: false,
        runId,
      },
    },
    {
      id: `work-${runId}`,
      kind: "work",
      createdAt: "2026-11-28T10:00:05.000Z",
      entry: {
        id: `work-entry-${runId}`,
        createdAt: "2026-11-28T10:00:05.000Z",
        label: "Read TurnTokenBadge.tsx",
        tone: "tool",
        runId,
      },
    },
    {
      id: `assistant-${runId}`,
      kind: "message",
      createdAt: T1,
      message: {
        id: MessageId.make(`msg-assistant-${runId}`),
        role: "assistant",
        text: "Done! The token badge is wired.",
        createdAt: T1,
        updatedAt: T1,
        streaming: false,
        runId,
      },
    },
  ];
}

describe("TurnTokenBadge & MessagesTimeline integration", () => {
  it("renders compact token count next to Worked for, opens breakdown tooltip on hover/focus, and keeps disclosure toggle intact", async () => {
    const summaryMap = deriveTurnTokenBadgesByRunId({
      runs: [
        {
          id: RUN_1,
          status: "completed",
          rootNodeId: NodeId.make("node-1"),
          activeAttemptId: RunAttemptId.make("att-1"),
        },
      ],
      attempts: [
        {
          id: RunAttemptId.make("att-1"),
          runId: RUN_1,
          providerTurnId: ProviderTurnId.make("pt-1"),
        },
      ],
      providerTurns: [
        {
          id: ProviderTurnId.make("pt-1"),
          nodeId: NodeId.make("node-1"),
          runAttemptId: RunAttemptId.make("att-1"),
          status: "completed",
          turnTokenUsage: {
            usageScope: "main_agent",
            hasSubagents: false,
            inputTokens: 10_000,
            cachedInputTokens: 7_500,
            cacheCreationTokens: 500,
            outputTokens: 2_400,
            reasoningTokens: 900,
            usageStatus: "complete",
          },
        },
      ],
    });

    await using screen = await render(
      <TooltipProvider delay={0}>
        <div style={{ height: 500, width: 640 }} className="flex flex-col">
          <MessagesTimeline
            {...baseTimelineProps()}
            timelineEntries={makeCompletedRunEntries(RUN_1)}
            turnTokenUsageByRunId={summaryMap}
          />
        </div>
      </TooltipProvider>,
    );

    const foldButton = screen.getByRole("button", { name: /^Worked for/ });
    await expect.element(foldButton).toBeVisible();
    expect(foldButton.element().getAttribute("aria-expanded")).toBe("false");

    const badge = screen.getByTestId("turn-token-badge");
    await expect.element(badge).toBeVisible();
    expect(badge.element().textContent).toContain("12.4k tokens");
    // Badge must be an adjacent sibling of the disclosure button, never nested inside it.
    expect(foldButton.element().contains(badge.element())).toBe(false);

    // Hovering the badge reveals the exact per-turn breakdown tooltip (portaled to document.body).
    await userEvent.hover(badge);
    await expect.element(page.getByTestId("turn-token-tooltip")).toBeVisible();
    expect(page.getByTestId("turn-token-total").element().textContent).toBe(
      (12_400).toLocaleString(),
    );
    expect(page.getByTestId("turn-token-input").element().textContent).toBe(
      (10_000).toLocaleString(),
    );
    expect(page.getByTestId("turn-token-cache-read").element().textContent).toBe(
      (7_500).toLocaleString(),
    );
    expect(page.getByTestId("turn-token-cache-write").element().textContent).toBe(
      (500).toLocaleString(),
    );
    expect(page.getByTestId("turn-token-output").element().textContent).toBe(
      (2_400).toLocaleString(),
    );
    expect(page.getByTestId("turn-token-reasoning").element().textContent).toBe(
      (900).toLocaleString(),
    );
    expect(page.getByTestId("turn-token-cache-hit").element().textContent).toBe("75%");

    // Clicking the disclosure button still toggles expanded work history normally.
    await userEvent.click(foldButton);
    expect(foldButton.element().getAttribute("aria-expanded")).toBe("true");
    await expect.element(screen.getByText("Read TurnTokenBadge.tsx")).toBeVisible();
  });

  it("shows live tokens next to Working for, and never leaks a prior completed run's tokens on optimistic send", async () => {
    const completedRunMap = deriveTurnTokenBadgesByRunId({
      runs: [
        {
          id: RUN_1,
          status: "completed",
          rootNodeId: NodeId.make("node-1"),
          activeAttemptId: RunAttemptId.make("att-1"),
        },
        {
          id: RUN_2,
          status: "running",
          rootNodeId: NodeId.make("node-2"),
          activeAttemptId: RunAttemptId.make("att-2"),
        },
      ],
      attempts: [
        {
          id: RunAttemptId.make("att-1"),
          runId: RUN_1,
          providerTurnId: ProviderTurnId.make("pt-1"),
        },
        {
          id: RunAttemptId.make("att-2"),
          runId: RUN_2,
          providerTurnId: ProviderTurnId.make("pt-2"),
        },
      ],
      providerTurns: [
        {
          id: ProviderTurnId.make("pt-1"),
          nodeId: NodeId.make("node-1"),
          runAttemptId: RunAttemptId.make("att-1"),
          status: "completed",
          turnTokenUsage: {
            usageScope: "main_agent",
            hasSubagents: false,
            inputTokens: 9_000,
            outputTokens: 1_000,
            usageStatus: "complete",
          },
        },
        {
          id: ProviderTurnId.make("pt-2"),
          nodeId: NodeId.make("node-2"),
          runAttemptId: RunAttemptId.make("att-2"),
          status: "running",
          turnTokenUsage: {
            usageScope: "main_agent",
            hasSubagents: false,
            inputTokens: 1_500,
            outputTokens: 350,
            usageStatus: "partial",
          },
        },
      ],
    });

    // Case 1: Active running run shows its live token badge next to "Working for".
    await using liveScreen = await render(
      <TooltipProvider delay={0}>
        <div style={{ height: 500, width: 640 }} className="flex flex-col">
          <MessagesTimeline
            {...baseTimelineProps()}
            isWorking
            latestRun={{
              runId: RUN_2,
              status: "running",
              startedAt: T1,
              completedAt: null,
            }}
            timelineEntries={[
              {
                id: "u2",
                kind: "message",
                createdAt: T1,
                message: {
                  id: MessageId.make("msg-u2"),
                  role: "user",
                  text: "Continue working",
                  createdAt: T1,
                  updatedAt: T1,
                  streaming: false,
                  runId: RUN_2,
                },
              },
            ]}
            turnTokenUsageByRunId={completedRunMap}
          />
        </div>
      </TooltipProvider>,
    );

    const liveBadge = liveScreen.getByTestId("turn-token-badge");
    await expect.element(liveBadge).toBeVisible();
    expect(liveBadge.element().dataset.runId).toBe(RUN_2);
    expect(liveBadge.element().dataset.turnTokenLive).toBe("true");
    expect(liveBadge.element().textContent).toContain("1.9k tokens");

    // Case 2: Optimistic new send where latestRun is still the previous completed RUN_1.
    // The Working row must NOT display RUN_1's completed tokens.
    await using optimisticScreen = await render(
      <TooltipProvider delay={0}>
        <div style={{ height: 500, width: 640 }} className="flex flex-col">
          <MessagesTimeline
            {...baseTimelineProps()}
            isWorking
            latestRun={{
              runId: RUN_1,
              status: "completed",
              startedAt: T0,
              completedAt: T1,
            }}
            timelineEntries={[
              {
                id: "u-opt",
                kind: "message",
                createdAt: "2026-11-28T10:01:00.000Z",
                message: {
                  id: MessageId.make("msg-u-opt"),
                  role: "user",
                  text: "Optimistic next turn",
                  createdAt: "2026-11-28T10:01:00.000Z",
                  updatedAt: "2026-11-28T10:01:00.000Z",
                  streaming: false,
                  runId: null,
                },
              },
            ]}
            turnTokenUsageByRunId={completedRunMap}
          />
        </div>
      </TooltipProvider>,
    );

    await expect.element(optimisticScreen.getByText(/^Working/)).toBeVisible();
    await expect.element(optimisticScreen.getByTestId("turn-token-badge")).not.toBeInTheDocument();
  });

  it("renders nothing when no per-turn token usage exists, and omits cache/reasoning rows when unreported", async () => {
    {
      await using emptyScreen = await render(
        <TooltipProvider delay={0}>
          <div style={{ height: 500, width: 640 }} className="flex flex-col">
            <MessagesTimeline
              {...baseTimelineProps()}
              timelineEntries={makeCompletedRunEntries(RUN_1)}
            />
          </div>
        </TooltipProvider>,
      );

      await expect.element(emptyScreen.getByRole("button", { name: /^Worked for/ })).toBeVisible();
      await expect.element(emptyScreen.getByTestId("turn-token-badge")).not.toBeInTheDocument();
    }

    const minimalSummary: TurnTokenBadgeSummary = {
      runId: RUN_1,
      totalTokens: 856,
      totalInputTokens: 600,
      uncachedInputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      outputTokens: 256,
      reasoningTokens: null,
      cacheHitRate: null,
      durationMs: null,
      outputTokensPerSecond: null,
      serviceTier: null,
      usageStatus: "partial",
      isLive: false,
      turnCount: 1,
    };

    await using minimalScreen = await render(
      <TooltipProvider delay={0}>
        <TurnTokenBadge summary={minimalSummary} />
      </TooltipProvider>,
      { router: false },
    );

    const badge = minimalScreen.getByTestId("turn-token-badge");
    await expect.element(badge).toBeVisible();
    expect(badge.element().textContent).toContain("856 tokens");

    // Keyboard focus via Tab opens the breakdown tooltip as well.
    await userEvent.tab();
    await expect.element(badge).toHaveFocus();
    await expect.element(page.getByTestId("turn-token-tooltip")).toBeVisible();
    expect(
      minimalScreen.container.ownerDocument.querySelector('[data-testid="turn-token-cache-read"]'),
    ).toBeNull();
    expect(
      minimalScreen.container.ownerDocument.querySelector('[data-testid="turn-token-cache-write"]'),
    ).toBeNull();
    expect(
      minimalScreen.container.ownerDocument.querySelector('[data-testid="turn-token-reasoning"]'),
    ).toBeNull();
    expect(
      minimalScreen.container.ownerDocument.querySelector('[data-testid="turn-token-cache-hit"]'),
    ).toBeNull();
    expect(
      minimalScreen.container.ownerDocument.querySelector('[data-testid="turn-token-speed"]'),
    ).toBeNull();
    expect(
      minimalScreen.container.ownerDocument.querySelector(
        '[data-testid="turn-token-tooltip-speed"]',
      ),
    ).toBeNull();
  });

  it("shows effective output speed and speed tier for completed turns and hides speed while live", async () => {
    const completedSummary: TurnTokenBadgeSummary = {
      runId: RUN_1,
      totalTokens: 12_840,
      totalInputTokens: 12_000,
      uncachedInputTokens: 2_000,
      cacheReadTokens: 10_000,
      cacheWriteTokens: 0,
      outputTokens: 840,
      reasoningTokens: 200,
      cacheHitRate: 10_000 / 12_000,
      durationMs: 10_000,
      outputTokensPerSecond: 84,
      serviceTier: "ultrafast",
      usageStatus: "complete",
      isLive: false,
      turnCount: 1,
    };

    {
      await using completedScreen = await render(
        <TooltipProvider delay={0}>
          <TurnTokenBadge summary={completedSummary} />
        </TooltipProvider>,
        { router: false },
      );

      const badge = completedScreen.getByTestId("turn-token-badge");
      await expect.element(badge).toBeVisible();
      expect(badge.element().textContent).toContain("12.8k tokens");
      await expect
        .element(completedScreen.getByTestId("turn-token-speed"))
        .toHaveTextContent("84 tok/s");

      await userEvent.hover(badge);
      await expect.element(page.getByTestId("turn-token-tooltip")).toBeVisible();
      await expect
        .element(page.getByTestId("turn-token-tooltip-speed"))
        .toHaveTextContent("84 tok/s");
      await expect.element(page.getByTestId("turn-token-speed-note")).toBeVisible();
      await expect
        .element(page.getByTestId("turn-token-service-tier"))
        .toHaveTextContent("Ultrafast");
    }

    const liveSummary: TurnTokenBadgeSummary = {
      ...completedSummary,
      isLive: true,
      outputTokensPerSecond: 84,
    };

    await using liveScreen = await render(
      <TooltipProvider delay={0}>
        <TurnTokenBadge summary={liveSummary} />
      </TooltipProvider>,
      { router: false },
    );

    const liveBadge = liveScreen.getByTestId("turn-token-badge");
    await expect.element(liveBadge).toBeVisible();
    expect(
      liveScreen.container.ownerDocument.querySelector('[data-testid="turn-token-speed"]'),
    ).toBeNull();
    await userEvent.hover(liveBadge);
    await expect.element(page.getByTestId("turn-token-tooltip")).toBeVisible();
    expect(
      liveScreen.container.ownerDocument.querySelector('[data-testid="turn-token-tooltip-speed"]'),
    ).toBeNull();
  });

  it("keeps the row timestamp visible without overflow on narrow mobile widths", async () => {
    const originalViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(360, 640);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
    };

    const summaryMap = deriveTurnTokenBadgesByRunId({
      runs: [
        {
          id: RUN_1,
          status: "completed",
          rootNodeId: NodeId.make("node-1"),
          activeAttemptId: RunAttemptId.make("att-1"),
        },
      ],
      attempts: [
        {
          id: RunAttemptId.make("att-1"),
          runId: RUN_1,
          providerTurnId: ProviderTurnId.make("pt-1"),
        },
      ],
      providerTurns: [
        {
          id: ProviderTurnId.make("pt-1"),
          nodeId: NodeId.make("node-1"),
          runAttemptId: RunAttemptId.make("att-1"),
          status: "completed",
          turnTokenUsage: {
            usageScope: "main_agent",
            hasSubagents: false,
            inputTokens: 120_000,
            outputTokens: 5_000,
            usageStatus: "complete",
          },
        },
      ],
    });

    await using screen = await render(
      <TooltipProvider delay={0}>
        <div style={{ height: 500, width: 320 }} className="flex flex-col">
          <MessagesTimeline
            {...baseTimelineProps()}
            timelineEntries={makeCompletedRunEntries(RUN_1)}
            turnTokenUsageByRunId={summaryMap}
          />
        </div>
      </TooltipProvider>,
    );

    const badge = screen.getByTestId("turn-token-badge");
    await userEvent.hover(badge);
    const badgeEl = badge.element();
    const timeEl = badgeEl.nextElementSibling as HTMLElement | null;
    expect(timeEl).not.toBeNull();
    const badgeRect = badgeEl.getBoundingClientRect();
    const timeRect = timeEl!.getBoundingClientRect();
    expect(timeRect.width).toBeGreaterThan(0);
    expect(timeRect.right).toBeLessThanOrEqual(324);
    expect(badgeRect.right).toBeLessThanOrEqual(timeRect.left + 2);
  });

  it("distinguishes omitted fields from explicit zeros for partial output and multi-turn cache hit rate", async () => {
    const attempt1 = RunAttemptId.make("att-partial-1");
    const attempt2 = RunAttemptId.make("att-partial-2");
    const node1 = NodeId.make("node-partial-1");
    const node2 = NodeId.make("node-partial-2");

    // Case A1: partial payload reporting only inputTokens: 120 (outputTokens omitted).
    // Must NOT fabricate "Output 0".
    const partialOnlyInput = deriveTurnTokenBadgesByRunId({
      runs: [{ id: RUN_1, status: "completed", rootNodeId: node1, activeAttemptId: attempt1 }],
      attempts: [{ id: attempt1, runId: RUN_1, providerTurnId: ProviderTurnId.make("pt-p1") }],
      providerTurns: [
        {
          id: ProviderTurnId.make("pt-p1"),
          nodeId: node1,
          runAttemptId: attempt1,
          status: "completed",
          turnTokenUsage: {
            usageScope: "main_agent",
            hasSubagents: false,
            usageStatus: "partial",
            inputTokens: 120,
          },
        },
      ],
    }).get(RUN_1)!;

    {
      await using screen = await render(
        <TooltipProvider delay={0}>
          <TurnTokenBadge summary={partialOnlyInput} />
        </TooltipProvider>,
        { router: false },
      );
      await userEvent.hover(screen.getByTestId("turn-token-badge"));
      await expect.element(page.getByTestId("turn-token-tooltip")).toBeVisible();
      expect(page.getByTestId("turn-token-input").element().textContent).toBe("120");
      expect(document.querySelector('[data-testid="turn-token-output"]')).toBeNull();
    }

    // Case A2: explicit outputTokens: 0 MUST still display "Output 0".
    const explicitZeroOutput = deriveTurnTokenBadgesByRunId({
      runs: [{ id: RUN_1, status: "completed", rootNodeId: node1, activeAttemptId: attempt1 }],
      attempts: [{ id: attempt1, runId: RUN_1, providerTurnId: ProviderTurnId.make("pt-z1") }],
      providerTurns: [
        {
          id: ProviderTurnId.make("pt-z1"),
          nodeId: node1,
          runAttemptId: attempt1,
          status: "completed",
          turnTokenUsage: {
            usageScope: "main_agent",
            hasSubagents: false,
            usageStatus: "complete",
            inputTokens: 120,
            outputTokens: 0,
          },
        },
      ],
    }).get(RUN_1)!;

    {
      await using screen = await render(
        <TooltipProvider delay={0}>
          <TurnTokenBadge summary={explicitZeroOutput} />
        </TooltipProvider>,
        { router: false },
      );
      await userEvent.hover(screen.getByTestId("turn-token-badge"));
      await expect.element(page.getByTestId("turn-token-tooltip")).toBeVisible();
      expect(page.getByTestId("turn-token-input").element().textContent).toBe("120");
      expect(page.getByTestId("turn-token-output").element().textContent).toBe("0");
    }

    // Case B1: two turns with 100 input each; turn 1 reports cachedInputTokens=100, turn 2 omits cache telemetry.
    // Must NOT display a fabricated 50% cache hit rate or Cache read row.
    const mixedOmittedCache = deriveTurnTokenBadgesByRunId({
      runs: [{ id: RUN_2, status: "completed", rootNodeId: node1, activeAttemptId: attempt2 }],
      attempts: [
        { id: attempt1, runId: RUN_2, providerTurnId: ProviderTurnId.make("pt-c1") },
        { id: attempt2, runId: RUN_2, providerTurnId: ProviderTurnId.make("pt-c2") },
      ],
      providerTurns: [
        {
          id: ProviderTurnId.make("pt-c1"),
          nodeId: node1,
          runAttemptId: attempt1,
          status: "completed",
          turnTokenUsage: {
            usageScope: "main_agent",
            hasSubagents: false,
            usageStatus: "complete",
            inputTokens: 100,
            cachedInputTokens: 100,
            outputTokens: 10,
          },
        },
        {
          id: ProviderTurnId.make("pt-c2"),
          nodeId: node2,
          runAttemptId: attempt2,
          status: "completed",
          turnTokenUsage: {
            usageScope: "main_agent",
            hasSubagents: false,
            usageStatus: "complete",
            inputTokens: 100,
            outputTokens: 10,
          },
        },
      ],
    }).get(RUN_2)!;

    {
      await using screen = await render(
        <TooltipProvider delay={0}>
          <TurnTokenBadge summary={mixedOmittedCache} />
        </TooltipProvider>,
        { router: false },
      );
      await userEvent.hover(screen.getByTestId("turn-token-badge"));
      await expect.element(page.getByTestId("turn-token-tooltip")).toBeVisible();
      expect(page.getByTestId("turn-token-input").element().textContent).toBe("200");
      expect(document.querySelector('[data-testid="turn-token-cache-read"]')).toBeNull();
      expect(document.querySelector('[data-testid="turn-token-cache-hit"]')).toBeNull();
    }

    // Case B2: same two turns, but turn 2 explicitly reports cachedInputTokens=0.
    // Must accurately display Cache read 100 and Cache hit 50%.
    const mixedExplicitZeroCache = deriveTurnTokenBadgesByRunId({
      runs: [{ id: RUN_2, status: "completed", rootNodeId: node1, activeAttemptId: attempt2 }],
      attempts: [
        { id: attempt1, runId: RUN_2, providerTurnId: ProviderTurnId.make("pt-e1") },
        { id: attempt2, runId: RUN_2, providerTurnId: ProviderTurnId.make("pt-e2") },
      ],
      providerTurns: [
        {
          id: ProviderTurnId.make("pt-e1"),
          nodeId: node1,
          runAttemptId: attempt1,
          status: "completed",
          turnTokenUsage: {
            usageScope: "main_agent",
            hasSubagents: false,
            usageStatus: "complete",
            inputTokens: 100,
            cachedInputTokens: 100,
            outputTokens: 10,
          },
        },
        {
          id: ProviderTurnId.make("pt-e2"),
          nodeId: node2,
          runAttemptId: attempt2,
          status: "completed",
          turnTokenUsage: {
            usageScope: "main_agent",
            hasSubagents: false,
            usageStatus: "complete",
            inputTokens: 100,
            cachedInputTokens: 0,
            outputTokens: 10,
          },
        },
      ],
    }).get(RUN_2)!;

    {
      await using screen = await render(
        <TooltipProvider delay={0}>
          <TurnTokenBadge summary={mixedExplicitZeroCache} />
        </TooltipProvider>,
        { router: false },
      );
      await userEvent.hover(screen.getByTestId("turn-token-badge"));
      await expect.element(page.getByTestId("turn-token-tooltip")).toBeVisible();
      expect(page.getByTestId("turn-token-input").element().textContent).toBe("200");
      expect(page.getByTestId("turn-token-cache-read").element().textContent).toBe("100");
      expect(page.getByTestId("turn-token-cache-hit").element().textContent).toBe("50%");
    }
  });
});
