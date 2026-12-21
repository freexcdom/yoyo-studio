import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import type { ThreadSessionStats } from "~/lib/sessionStats";
import { fakeTimers, render } from "../../../test/render";
import { visibleSecondTick } from "../../lib/visibleSecondTick";
import { TooltipProvider } from "../ui/tooltip";
import { SessionStatsPopover } from "./SessionStatsPopover";

function makeStats(overrides: Partial<ThreadSessionStats> = {}): ThreadSessionStats {
  return {
    turnCount: 3,
    settledDurationMs: 65_000,
    activeTurnStartedAtMs: null,
    isRunning: false,
    uncachedInputTokens: 20_000,
    cacheReadTokens: 80_000,
    cacheWriteTokens: 5_000,
    totalInputTokens: 105_000,
    outputTokens: 12_000,
    reasoningTokens: 3_000,
    totalTokens: 117_000,
    cacheHitRate: 80_000 / 105_000,
    averageOutputTokensPerSecond: null,
    speedSampleTurns: 0,
    pricingStatus: "complete",
    estimatedCostUsd: 0.42,
    estimatedCacheSavingsUsd: 0.18,
    unpricedModels: [],
    models: [
      {
        model: "gpt-6.2-sol",
        turnCount: 3,
        uncachedInputTokens: 20_000,
        cacheReadTokens: 80_000,
        cacheWriteTokens: 5_000,
        outputTokens: 12_000,
        reasoningTokens: 3_000,
        totalInputTokens: 105_000,
        totalTokens: 117_000,
        cacheHitRate: 80_000 / 105_000,
        priced: true,
        estimatedCostUsd: 0.42,
        estimatedCacheSavingsUsd: 0.18,
      },
    ],
    hasUsageData: true,
    ...overrides,
  };
}

describe("SessionStatsPopover", () => {
  it("renders nothing when hasUsageData is false", async () => {
    const empty = makeStats({
      turnCount: 0,
      settledDurationMs: 0,
      totalTokens: 0,
      hasUsageData: false,
    });
    await using screen = await render(
      <TooltipProvider delay={0}>
        <SessionStatsPopover stats={empty} />
      </TooltipProvider>,
    );
    expect(screen.container.querySelector("[data-session-stats-trigger]")).toBeNull();
  });

  it("opens popover with cache hit rate, savings, token breakdown, and navigates to /usage", async () => {
    const onOpenUsage = vi.fn();
    await using screen = await render(
      <TooltipProvider delay={0}>
        <SessionStatsPopover stats={makeStats()} onOpenUsage={onOpenUsage} />
      </TooltipProvider>,
    );

    const trigger = screen.container.querySelector<HTMLElement>("[data-session-stats-trigger]");
    expect(trigger).not.toBeNull();
    expect(trigger?.textContent).toContain("1m 05s");
    expect(trigger?.textContent).toContain("Saved $0.18");

    await userEvent.click(trigger!);
    await vi.waitFor(() => {
      const popover = document.querySelector("[data-session-stats-popover]");
      expect(popover).not.toBeNull();
      expect(popover?.textContent).toContain("3 turns");
      expect(popover?.textContent).toContain("76%");
      expect(popover?.textContent).toContain("$0.18");
      expect(popover?.textContent).toContain("$0.42");
      expect(popover?.textContent).toContain("gpt-6.2-sol");
      expect(popover?.textContent).toContain("117K");
    });

    await userEvent.click(page.getByRole("button", { name: "Open Usage Dashboard" }));
    expect(onOpenUsage).toHaveBeenCalledTimes(1);
  });

  it("never fabricates $0.00 when pricing is unavailable and shows unpriced model note", async () => {
    const unpricedStats = makeStats({
      cacheHitRate: 0.8,
      pricingStatus: "unavailable",
      estimatedCostUsd: null,
      estimatedCacheSavingsUsd: null,
      unpricedModels: ["custom-local-llm"],
      models: [
        {
          model: "custom-local-llm",
          turnCount: 1,
          uncachedInputTokens: 10_000,
          cacheReadTokens: 40_000,
          cacheWriteTokens: 0,
          outputTokens: 2_000,
          reasoningTokens: 0,
          totalInputTokens: 50_000,
          totalTokens: 52_000,
          cacheHitRate: 0.8,
          priced: false,
          estimatedCostUsd: null,
          estimatedCacheSavingsUsd: null,
        },
      ],
    });

    await using screen = await render(
      <TooltipProvider delay={0}>
        <SessionStatsPopover stats={unpricedStats} />
      </TooltipProvider>,
    );

    const trigger = screen.container.querySelector<HTMLElement>("[data-session-stats-trigger]");
    expect(trigger?.textContent).not.toContain("$0.00");
    expect(trigger?.textContent).toContain("80% cache");

    await userEvent.click(trigger!);
    await vi.waitFor(() => {
      const popover = document.querySelector("[data-session-stats-popover]");
      expect(popover).not.toBeNull();
      expect(popover?.textContent).not.toContain("$0.00");
      expect(popover?.querySelector("[data-session-stats-savings-value]")?.textContent).toBe(
        "Unavailable",
      );
      expect(popover?.querySelector("[data-session-stats-cost-value]")?.textContent).toBe(
        "Unavailable",
      );
      expect(popover?.querySelector("[data-session-stats-unpriced-note]")?.textContent).toContain(
        "custom-local-llm",
      );
    });
  });

  it("ticks running elapsed duration via DOM without React re-renders", async () => {
    using _timers = fakeTimers();
    using subscribed = vi.spyOn(visibleSecondTick, "subscribe");
    vi.setSystemTime(new Date("2026-11-28T12:00:10.000Z"));
    const startMs = Date.parse("2026-11-28T12:00:00.000Z");
    const runningStats = makeStats({
      settledDurationMs: 0,
      activeTurnStartedAtMs: startMs,
      isRunning: true,
    });
    const onRender = vi.fn();

    function CountingWrapper(props: { readonly onRender: () => void }) {
      props.onRender();
      return (
        <TooltipProvider delay={0}>
          <SessionStatsPopover stats={runningStats} />
        </TooltipProvider>
      );
    }

    await using screen = await render(<CountingWrapper onRender={onRender} />);
    const durationNode = screen.container.querySelector<HTMLElement>(
      "[data-session-stats-duration]",
    );
    expect(durationNode).not.toBeNull();
    expect(durationNode!.textContent).toBe("10s");
    await vi.waitFor(() => expect(subscribed).toHaveBeenCalled());
    const initialRenderCount = onRender.mock.calls.length;

    await vi.advanceTimersByTimeAsync(2_100);

    expect(durationNode!.textContent).toBe("12s");
    expect(onRender).toHaveBeenCalledTimes(initialRenderCount);
  });

  it("renders average output speed with sample turn note and hides the row when no valid samples exist", async () => {
    {
      await using noSpeedScreen = await render(
        <TooltipProvider delay={0}>
          <SessionStatsPopover
            stats={makeStats({ averageOutputTokensPerSecond: null, speedSampleTurns: 0 })}
          />
        </TooltipProvider>,
      );

      await userEvent.click(
        noSpeedScreen.container.querySelector<HTMLElement>("[data-session-stats-trigger]")!,
      );
      await vi.waitFor(() => {
        const popover = document.querySelector("[data-session-stats-popover]");
        expect(popover).not.toBeNull();
        expect(popover?.querySelector("[data-session-stats-speed-row]")).toBeNull();
      });
    }

    await using speedScreen = await render(
      <TooltipProvider delay={0}>
        <SessionStatsPopover
          stats={makeStats({ averageOutputTokensPerSecond: 92.4, speedSampleTurns: 2 })}
        />
      </TooltipProvider>,
    );

    await userEvent.click(
      speedScreen.container.querySelector<HTMLElement>("[data-session-stats-trigger]")!,
    );
    await vi.waitFor(() => {
      const popover = document.querySelector("[data-session-stats-popover]");
      expect(popover).not.toBeNull();
      expect(popover?.querySelector("[data-session-stats-speed-value]")?.textContent).toBe(
        "92 tok/s",
      );
      expect(popover?.querySelector("[data-session-stats-speed-note]")?.textContent).toContain(
        "2 completed turns",
      );
    });
  });
});
