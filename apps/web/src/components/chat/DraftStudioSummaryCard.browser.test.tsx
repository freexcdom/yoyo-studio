import { EnvironmentId, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const FIXED_NOW_MINUTE = "2026-05-28T12:00";
const FIXED_TODAY_ISO = "2026-05-28T11:30:00.000Z";
const FIXED_RESETS_AT = "2026-05-28T14:00:00.000Z";

type MockPresentation = {
  readonly entry: { readonly target: { readonly label: string } };
  readonly serverConfig: {
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly usageLimitSources?: ReadonlyArray<unknown>;
  };
};

const mockState = vi.hoisted(() => ({
  threads: [] as Array<{
    updatedAt: string;
    createdAt?: string;
    deletedAt: string | null;
    latestRun?: { completedAt?: string | null } | null;
  }>,
  presentationsAtom: null as Atom.Writable<Map<EnvironmentId, MockPresentation>> | null,
}));

vi.mock(import("~/hooks/useNowMinute"), () => ({
  useNowMinute: () => FIXED_NOW_MINUTE,
}));

vi.mock(import("~/state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useQuietThreadShells: (() => mockState.threads) as never,
}));

vi.mock(import("~/state/presentation"), async (importOriginal) => {
  const [actual, { Atom: AtomModule }] = await Promise.all([
    importOriginal(),
    import("effect/reactivity"),
  ]);
  const presentationsAtom = AtomModule.keepAlive(
    AtomModule.make(new Map<EnvironmentId, MockPresentation>()),
  );
  mockState.presentationsAtom = presentationsAtom;
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsWithProvidersAtom: presentationsAtom as never,
    },
  };
});

import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { render } from "../../../test/render";
import { TooltipProvider } from "../ui/tooltip";
import { DraftStudioSummaryCard } from "./DraftStudioSummaryCard";
import { DRAFT_SUMMARY_COLLAPSED_STORAGE_KEY } from "./draftStudioSummary.logic";

function renderSummaryCard() {
  return render(
    <TooltipProvider>
      <AppAtomRegistryProvider>
        <DraftStudioSummaryCard />
      </AppAtomRegistryProvider>
    </TooltipProvider>,
  );
}

/**
 * Mirrors ChatView's draft hero positioning (`items-center` above 34rem, `items-end` at or below,
 * with DraftHeroHeadline inside `absolute inset-x-0 bottom-full` above the centered composer).
 */
function renderDraftLayoutHarness(onProjectClick: () => void) {
  return render(
    <TooltipProvider>
      <AppAtomRegistryProvider>
        <div className="relative h-screen w-screen overflow-hidden">
          <div className="pointer-events-none absolute inset-0 z-20 flex items-center [@media(max-height:34rem)]:items-end">
            <div className="w-full px-3">
              <div className="pointer-events-auto relative z-10 mx-auto w-full max-w-3xl">
                <div className="absolute inset-x-0 bottom-full">
                  <div className="pb-4">
                    <div className="mx-auto flex w-full max-w-5xl flex-col items-center">
                      <h1 className="w-full text-center font-normal text-2xl tracking-tight">
                        <button
                          type="button"
                          data-draft-project-trigger="true"
                          onClick={onProjectClick}
                          className="pointer-events-auto"
                        >
                          Project Alpha
                        </button>
                      </h1>
                      <p className="mt-2 flex h-6 w-full items-center justify-center text-sm">
                        <span>or start without a project</span>
                      </p>
                      <DraftStudioSummaryCard />
                    </div>
                  </div>
                </div>
                <div className="h-40 rounded-2xl border border-border bg-card" />
              </div>
            </div>
          </div>
        </div>
      </AppAtomRegistryProvider>
    </TooltipProvider>,
  );
}

function setup(input?: {
  readonly threads?: typeof mockState.threads;
  readonly presentations?: Map<EnvironmentId, MockPresentation>;
}) {
  window.localStorage.removeItem(DRAFT_SUMMARY_COLLAPSED_STORAGE_KEY);
  mockState.threads = input?.threads ?? [];
  if (mockState.presentationsAtom) {
    appAtomRegistry.set(mockState.presentationsAtom, input?.presentations ?? new Map());
  }
  return {
    [Symbol.dispose]: () => {
      window.localStorage.removeItem(DRAFT_SUMMARY_COLLAPSED_STORAGE_KEY);
      mockState.threads = [];
      if (mockState.presentationsAtom) {
        appAtomRegistry.set(mockState.presentationsAtom, new Map());
      }
    },
  };
}

describe("DraftStudioSummaryCard", () => {
  it("renders a keyboard-accessible 28-day heatmap, persists collapse toggle, and shows quick links when no quota is reported", async () => {
    using _fixture = setup({
      threads: [
        { updatedAt: FIXED_TODAY_ISO, deletedAt: null },
        { updatedAt: FIXED_TODAY_ISO, deletedAt: null },
      ],
    });
    await page.viewport(1024, 768);

    await using screen = await renderSummaryCard();
    await expect.element(page.getByText("Activity & Quota")).toBeVisible();
    await expect.element(page.getByText("2 active (28d)")).toBeVisible();

    const grid = document.querySelector("[data-draft-activity-grid='true']");
    expect(grid?.children.length).toBe(28);
    const todayCell = page.getByRole("button", { name: "2026-05-28: 2 active" });
    await expect.element(todayCell).toBeVisible();
    todayCell.element().focus();
    expect(document.activeElement).toBe(todayCell.element());

    await expect.element(page.getByText("No active quota limits reported")).toBeVisible();
    await expect.element(page.getByRole("link", { name: "Group chat" })).toBeVisible();
    await expect.element(page.getByRole("link", { name: "Settings" })).toBeVisible();

    const toggle = page.getByRole("button", { name: "Collapse summary" });
    await userEvent.click(toggle);

    expect(window.localStorage.getItem(DRAFT_SUMMARY_COLLAPSED_STORAGE_KEY)).toBe("1");
    expect(document.querySelector("[data-draft-summary-body='true']")).toBeNull();
    await expect.element(page.getByRole("button", { name: "Expand summary" })).toBeVisible();

    // Unmount and re-render to verify persisted collapsed state.
    await screen.unmount();
    await using _second = await renderSummaryCard();
    expect(document.querySelector("[data-draft-summary-body='true']")).toBeNull();
    await expect.element(page.getByRole("button", { name: "Expand summary" })).toBeVisible();
  });

  it("renders model quota progress rows linking to /usage when provider usage limits exist", async () => {
    const envId = EnvironmentId.make("env-local");
    const instanceId = ProviderInstanceId.make("codex-default");
    using _fixture = setup({
      presentations: new Map([
        [
          envId,
          {
            entry: { target: { label: "Local" } },
            serverConfig: {
              providers: [
                {
                  driver: "codex",
                  provider: "codex",
                  instanceId,
                  displayName: "Codex",
                  enabled: true,
                  installed: true,
                  status: "ready",
                  auth: { status: "authenticated", label: "Pro" },
                  models: [],
                  usageLimits: {
                    checkedAt: FIXED_TODAY_ISO,
                    windows: [
                      {
                        id: "5h",
                        kind: "session",
                        label: "5h window",
                        usedPercent: 86,
                        resetsAt: FIXED_RESETS_AT,
                      },
                    ],
                  },
                } as unknown as ServerProvider,
              ],
            },
          },
        ],
      ]),
    });
    await page.viewport(1024, 768);

    await using _screen = await renderSummaryCard();
    await expect.element(page.getByText("Model quota")).toBeVisible();
    await expect.element(page.getByText("14%")).toBeVisible();
    await expect.element(page.getByRole("link", { name: "View usage" })).toBeVisible();
    expect(document.querySelector("[data-draft-quota-fallback='true']")).toBeNull();
  });

  it.each([
    [400, 577],
    [400, 360],
  ] as const)(
    "keeps the draft project selector visible and clickable in %ix%i both collapsed and when expanded via popover",
    async (width, height) => {
      using _fixture = setup({
        threads: [{ updatedAt: FIXED_TODAY_ISO, deletedAt: null }],
      });
      await page.viewport(width, height);
      const onProjectClick = vi.fn();
      await using _screen = await renderDraftLayoutHarness(onProjectClick);

      const card = document.querySelector<HTMLElement>("[data-draft-studio-summary='true']");
      expect(card).not.toBeNull();
      expect(card?.getAttribute("data-compact-viewport")).toBe("true");
      expect(card?.getAttribute("data-collapsed")).toBe("true");

      const trigger = page.getByRole("button", { name: "Project Alpha" });
      await expect.element(trigger).toBeVisible();
      expect(trigger.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
      await userEvent.click(trigger);
      expect(onProjectClick).toHaveBeenCalledTimes(1);

      // Expanding in tight viewports opens a floating popover without pushing the project selector off-screen.
      await userEvent.click(page.getByRole("button", { name: "Expand summary" }));
      await expect.element(page.getByText("28-day activity")).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "2026-05-28: 1 active" }))
        .toBeVisible();
      expect(trigger.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(0);

      // Dismiss popover and verify the project trigger remains clickable.
      await userEvent.keyboard("{Escape}");
      await expect.element(page.getByText("28-day activity")).not.toBeInTheDocument();
      await userEvent.click(trigger);
      expect(onProjectClick).toHaveBeenCalledTimes(2);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    },
  );
});
