import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { I18nProvider } from "../../i18n/I18nProvider";
import type { UsageBreakdownView } from "../../state/usage";
import { UsageProjectBreakdownTable } from "./UsageProjectBreakdown";

const ENV_ID = EnvironmentId.make("local");

const SAMPLE_BREAKDOWN: UsageBreakdownView = {
  totalTokens: 1_800_000,
  totalCostUsd: 3.515,
  isPending: false,
  errors: [],
  refresh: vi.fn().mockResolvedValue(undefined),
  projects: [
    {
      environmentId: ENV_ID,
      environmentLabel: "Local",
      projectId: ProjectId.make("proj-alpha"),
      projectTitle: "Yoyo Studio",
      workspaceRoot: "/work/yoyo",
      archived: false,
      threadCount: 2,
      turns: 5,
      totals: {
        uncachedInputTokens: 300_000,
        cachedInputTokens: 900_000,
        cacheCreationTokens: 0,
        outputTokens: 100_000,
        reasoningTokens: 20_000,
      },
      costUsd: 2.775,
      costSource: "modelPriced",
      slices: [
        {
          provider: "antigravity",
          model: "gemini-4-neon-s",
          effort: "xhigh",
          turns: 3,
          totals: {
            uncachedInputTokens: 200_000,
            cachedInputTokens: 600_000,
            cacheCreationTokens: 0,
            outputTokens: 60_000,
            reasoningTokens: 20_000,
          },
          costUsd: 2.22,
          costSource: "modelPriced",
        },
        {
          provider: "antigravity",
          model: "gemini-4-helium",
          effort: null,
          turns: 2,
          totals: {
            uncachedInputTokens: 100_000,
            cachedInputTokens: 300_000,
            cacheCreationTokens: 0,
            outputTokens: 40_000,
            reasoningTokens: 0,
          },
          costUsd: 0.555,
          costSource: "modelPriced",
        },
      ],
      threads: [
        {
          threadId: ThreadId.make("thread-pricing"),
          title: "Fix usage pricing & project breakdown",
          archived: false,
          lastActivityAt: "2026-12-25T10:00:00.000Z",
          turns: 5,
          totals: {
            uncachedInputTokens: 300_000,
            cachedInputTokens: 900_000,
            cacheCreationTokens: 0,
            outputTokens: 100_000,
            reasoningTokens: 20_000,
          },
          costUsd: 2.775,
          costSource: "modelPriced",
          slices: [
            {
              provider: "antigravity",
              model: "gemini-4-neon-s",
              effort: "xhigh",
              turns: 3,
              totals: {
                uncachedInputTokens: 200_000,
                cachedInputTokens: 600_000,
                cacheCreationTokens: 0,
                outputTokens: 60_000,
                reasoningTokens: 20_000,
              },
              costUsd: 2.22,
              costSource: "modelPriced",
            },
            {
              provider: "antigravity",
              model: "gemini-4-helium",
              effort: null,
              turns: 2,
              totals: {
                uncachedInputTokens: 100_000,
                cachedInputTokens: 300_000,
                cacheCreationTokens: 0,
                outputTokens: 40_000,
                reasoningTokens: 0,
              },
              costUsd: 0.555,
              costSource: "modelPriced",
            },
          ],
        },
      ],
      omittedThreadCount: 1,
    },
    {
      environmentId: ENV_ID,
      environmentLabel: "Local",
      projectId: ProjectId.make("proj-beta"),
      projectTitle: "Mini Game",
      workspaceRoot: "/work/game",
      archived: false,
      threadCount: 1,
      turns: 2,
      totals: {
        uncachedInputTokens: 100_000,
        cachedInputTokens: 350_000,
        cacheCreationTokens: 0,
        outputTokens: 50_000,
        reasoningTokens: 10_000,
      },
      costUsd: 0.74,
      costSource: "modelPriced",
      slices: [
        {
          provider: "codex",
          model: "gpt-6.2-sol",
          effort: "high",
          turns: 2,
          totals: {
            uncachedInputTokens: 100_000,
            cachedInputTokens: 350_000,
            cacheCreationTokens: 0,
            outputTokens: 50_000,
            reasoningTokens: 10_000,
          },
          costUsd: 0.74,
          costSource: "modelPriced",
        },
      ],
      threads: [
        {
          threadId: ThreadId.make("thread-game"),
          title: "3D Character Pipeline",
          archived: false,
          lastActivityAt: "2026-12-25T09:00:00.000Z",
          turns: 2,
          totals: {
            uncachedInputTokens: 100_000,
            cachedInputTokens: 350_000,
            cacheCreationTokens: 0,
            outputTokens: 50_000,
            reasoningTokens: 10_000,
          },
          costUsd: 0.74,
          costSource: "modelPriced",
          slices: [
            {
              provider: "codex",
              model: "gpt-6.2-sol",
              effort: "high",
              turns: 2,
              totals: {
                uncachedInputTokens: 100_000,
                cachedInputTokens: 350_000,
                cacheCreationTokens: 0,
                outputTokens: 50_000,
                reasoningTokens: 10_000,
              },
              costUsd: 0.74,
              costSource: "modelPriced",
            },
          ],
        },
      ],
      omittedThreadCount: 0,
    },
  ],
};

describe("UsageProjectBreakdownTable", () => {
  it("expands projects to reveal per-thread models and reasoning efforts, navigates on click, and collapses cleanly", async () => {
    await using screen = await render(
      <I18nProvider>
        <UsageProjectBreakdownTable
          breakdown={SAMPLE_BREAKDOWN}
          metric="tokens"
          showEnvironmentLabels={false}
          timeZone="UTC"
          hour12={false}
        />
      </I18nProvider>,
    );

    const alphaToggle = screen.getByTestId("usage-project-toggle-proj-alpha");
    await expect.element(alphaToggle).toBeVisible();
    expect(alphaToggle.element().getAttribute("aria-expanded")).toBe("false");
    expect(alphaToggle.element().textContent).toContain("Yoyo Studio");
    expect(alphaToggle.element().textContent).toContain("gemini-4-neon-s");
    expect(alphaToggle.element().textContent).toContain("xhigh");

    // Expand Yoyo Studio -> thread row & model+effort pills appear.
    await userEvent.click(alphaToggle);
    expect(alphaToggle.element().getAttribute("aria-expanded")).toBe("true");

    const threadRow = screen.getByTestId("usage-thread-row-thread-pricing");
    await expect.element(threadRow).toBeVisible();
    expect(threadRow.element().textContent).toContain("Fix usage pricing & project breakdown");
    expect(threadRow.element().textContent).toContain("gemini-4-neon-s");
    expect(threadRow.element().textContent).toContain("xhigh");
    expect(threadRow.element().textContent).toContain("gemini-4-helium");
    expect(threadRow.element().textContent).toContain("Default");
    expect(screen.container.textContent).toContain("+1 smaller thread not shown");

    // Clicking the thread navigates directly to its conversation route.
    await userEvent.click(
      screen.getByRole("button", { name: "Fix usage pricing & project breakdown" }),
    );
    await vi.waitFor(() => {
      expect(screen.router!.state.location.pathname).toBe("/local/thread-pricing");
    });

    // Collapsing hides the thread row again.
    await userEvent.click(alphaToggle);
    expect(alphaToggle.element().getAttribute("aria-expanded")).toBe("false");
    await expect
      .element(screen.getByTestId("usage-thread-row-thread-pricing"))
      .not.toBeInTheDocument();
  });

  it("renders empty state when there are no Yoyo Studio conversations in the window", async () => {
    await using screen = await render(
      <I18nProvider>
        <UsageProjectBreakdownTable
          breakdown={{
            projects: [],
            totalTokens: 0,
            totalCostUsd: 0,
            isPending: false,
            errors: [],
            refresh: vi.fn().mockResolvedValue(undefined),
          }}
          metric="cost"
          showEnvironmentLabels={false}
          timeZone="UTC"
          hour12={false}
        />
      </I18nProvider>,
    );

    await expect
      .element(screen.getByText("No Yoyo Studio conversations in this window."))
      .toBeVisible();
  });

  it("shows error banner without misleading empty-state text when all environments fail", async () => {
    await using screen = await render(
      <I18nProvider>
        <UsageProjectBreakdownTable
          breakdown={{
            projects: [],
            totalTokens: 0,
            totalCostUsd: 0,
            isPending: false,
            errors: [
              {
                environmentLabel: "Local",
                message: "Could not load project breakdown for this environment.",
              },
            ],
            refresh: vi.fn().mockResolvedValue(undefined),
          }}
          metric="cost"
          showEnvironmentLabels={false}
          timeZone="UTC"
          hour12={false}
        />
      </I18nProvider>,
    );

    await expect
      .element(screen.getByText("Could not load project breakdown for this environment."))
      .toBeVisible();
    await expect
      .element(screen.getByText("No Yoyo Studio conversations in this window."))
      .not.toBeInTheDocument();
  });
});
