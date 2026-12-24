import { secondTick } from "@t3tools/client-runtime/clock";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import appCss from "../../index.css?inline";
import { makeThreadFixture } from "../../test-fixtures";
import { buildThreadRouteParams } from "../../threadRoutes";
import { SidebarProvider, useSidebar } from "../ui/sidebar";
import { SidebarAttentionSection } from "./SidebarAttentionSection";

const state = vi.hoisted(() => ({
  shells: [] as readonly EnvironmentThreadShell[],
  projects: [] as readonly EnvironmentProject[],
  unreadByRoom: new Map<string, number>(),
  visibleTurnItemsByThreadId: new Map<
    string,
    ReadonlyArray<{
      readonly item: {
        readonly type: string;
        readonly runId?: RunId | null;
        readonly text?: string | null;
      };
    }>
  >(),
  checkpointsByThreadId: new Map<
    string,
    ReadonlyArray<{
      readonly runId: RunId;
      readonly files: ReadonlyArray<{
        readonly path: string;
        readonly kind: string;
        readonly additions: number;
        readonly deletions: number;
      }>;
    }>
  >(),
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShells: () => state.shells,
  useProjects: () => state.projects,
  useThreadVisibleTurnItems: (ref) =>
    ref ? ((state.visibleTurnItemsByThreadId.get(ref.threadId) ?? []) as never) : [],
  useThreadCheckpointSummaries: (ref) =>
    ref ? ((state.checkpointsByThreadId.get(ref.threadId) ?? []) as never) : [],
}));

vi.mock(import("../../state/rooms/useRoomsController"), () => ({
  readActiveRoomId: (requested?: string | null) => requested ?? null,
  useRoomsBadgeSummary: (activeRoomId?: string | null) => ({
    totalUnread: [...state.unreadByRoom].reduce(
      (total, [id, unread]) => total + (id === activeRoomId ? 0 : unread),
      0,
    ),
    totalRunning: 1,
    byRoomId: new Map(),
  }),
}));

const environmentId = EnvironmentId.make("env-tasks");
const projectId = ProjectId.make("product");
const otherProjectId = ProjectId.make("infra");
const start = "2026-11-24T00:00:00.000Z";
const end = "2026-11-24T00:05:00.000Z";

function setup({
  shells = [],
  projects = [],
  unread = [],
  visibleTurnItems = [],
  checkpoints = [],
}: {
  shells?: readonly EnvironmentThreadShell[];
  projects?: readonly EnvironmentProject[];
  unread?: readonly (readonly [string, number])[];
  visibleTurnItems?: readonly (readonly [
    string,
    ReadonlyArray<{
      readonly item: {
        readonly type: string;
        readonly runId?: RunId | null;
        readonly text?: string | null;
      };
    }>,
  ])[];
  checkpoints?: readonly (readonly [
    string,
    ReadonlyArray<{
      readonly runId: RunId;
      readonly files: ReadonlyArray<{
        readonly path: string;
        readonly kind: string;
        readonly additions: number;
        readonly deletions: number;
      }>;
    }>,
  ])[];
} = {}) {
  state.shells = shells;
  state.projects = projects;
  state.unreadByRoom = new Map(unread);
  state.visibleTurnItemsByThreadId = new Map(visibleTurnItems);
  state.checkpointsByThreadId = new Map(checkpoints);
}

function project(id: ProjectId, title: string): EnvironmentProject {
  return {
    environmentId,
    id,
    title,
    workspaceRoot: `/projects/${id}`,
    defaultModelSelection: null,
    scripts: [],
    createdAt: start,
    updatedAt: start,
  };
}

function MobileSidebarControl() {
  const { openMobile, setOpenMobile } = useSidebar();
  return (
    <button type="button" aria-expanded={openMobile} onClick={() => setOpenMobile(true)}>
      Open mobile sidebar
    </button>
  );
}

function hudRouter(pathname = "/", mobileControl = false) {
  const root = createRootRoute({
    component: () => (
      <SidebarProvider>
        <style>{appCss}</style>
        {mobileControl ? <MobileSidebarControl /> : null}
        <SidebarAttentionSection />
      </SidebarProvider>
    ),
  });
  return createRouter({
    history: createMemoryHistory({ initialEntries: [pathname] }),
    disableGlobalCatchBoundary: true,
    routeTree: root.addChildren([
      createRoute({ path: "/", getParentRoute: () => root }),
      createRoute({ path: "/rooms", getParentRoute: () => root }),
      createRoute({ path: "/$environmentId/$threadId", getParentRoute: () => root }),
    ]),
  });
}

it("hides the HUD when every thread is idle and no group messages are unread", async () => {
  setup({ shells: [makeThreadFixture({ title: "Idle task" })] });
  await using screen = await render(
    <SidebarProvider>
      <SidebarAttentionSection />
    </SidebarProvider>,
  );
  await expect.element(screen.getByTestId("sidebar-attention-toggle")).not.toBeInTheDocument();
});

it("shows only group chat when it has unread messages and stays hidden for the room being viewed", async () => {
  setup({ unread: [["review", 7]] });
  const router = hudRouter();
  // Use the matching rooms route so the HUD stays mounted across navigation.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect
    .element(screen.getByTestId("sidebar-attention-toggle"))
    .toHaveAccessibleName("Active tasks Group chat (7 unread)");

  await router.navigate({ href: "/rooms?room=review" });
  await expect.element(screen.getByTestId("sidebar-attention-toggle")).not.toBeInTheDocument();
});

it("orders collapsed counts, pins approvals above input and rooms, and links grouped tasks", async () => {
  const completed = makeThreadFixture({
    id: ThreadId.make("done-1"),
    projectId,
    environmentId,
    title: "Review rollout",
    lastVisitedAt: start,
    latestRun: {
      runId: RunId.make("done-run"),
      status: "completed",
      requestedAt: null,
      startedAt: null,
      completedAt: end,
      assistantMessageId: null,
    },
  });
  setup({
    shells: [
      makeThreadFixture({
        title: "Choose deployment window",
        id: ThreadId.make("input-1"),
        environmentId,
        projectId: otherProjectId,
        hasPendingUserInput: true,
        pendingUserInputAt: end,
      }),
      completed,
      makeThreadFixture({
        title: "Approve data export",
        id: ThreadId.make("approval-1"),
        environmentId,
        projectId,
        updatedAt: start,
        hasPendingApprovals: true,
      }),
      makeThreadFixture({
        title: "Migrate workspace indexing",
        id: ThreadId.make("run-1"),
        environmentId,
        projectId,
        runtime: {
          status: "running",
          activeRunId: RunId.make("active-run"),
          activityStartedAt: start,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: null,
          lastError: null,
          updatedAt: start,
        },
      }),
      makeThreadFixture({
        ...completed,
        id: ThreadId.make("failed-1"),
        title: "Publish build report",
        projectId: otherProjectId,
        latestRun: { ...completed.latestRun!, status: "failed" },
      }),
    ],
    projects: [project(projectId, "Product"), project(otherProjectId, "Infrastructure")],
    unread: [
      ["review", 2],
      ["planning", 1],
    ],
  });
  const unsubscribe = vi.fn();
  using subscribe = vi.spyOn(secondTick, "subscribe").mockReturnValue(unsubscribe);
  const router = hudRouter();
  // Exercise real route transitions for both attention and project rows.
  await using screen = await render(<RouterProvider router={router} />, { router: false });

  const toggle = screen.getByTestId("sidebar-attention-toggle");
  await expect
    .element(toggle)
    .toHaveAccessibleName(
      "Active tasks 1 pending approval 1 waiting for input 1 running Group chat (3 unread) 2 done",
    );
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  expect(subscribe).not.toHaveBeenCalled();

  await userEvent.click(toggle);
  const approval = screen.getByRole("button", { name: "Approve data export Product Approve" });
  const input = screen.getByRole("button", {
    name: "Choose deployment window Infrastructure Input",
  });
  const rooms = screen.getByRole("button", { name: "Group chat (3 unread)", exact: true });
  const product = screen.getByRole("list", { name: "Product" });
  const infrastructure = screen.getByRole("list", { name: "Infrastructure" });
  const follows = (first: Element, second: Element) =>
    Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
  await expect
    .element(infrastructure.getByRole("button", { name: "Publish build report Failed" }))
    .toBeVisible();
  expect(follows(approval.element(), input.element())).toBe(true);
  expect(follows(input.element(), rooms.element())).toBe(true);
  expect(follows(rooms.element(), product.element())).toBe(true);
  const running = product.getByRole("button", { name: /Migrate workspace indexing/ });
  const done = product.getByRole("button", { name: "Review rollout Done" });
  expect(follows(running.element(), done.element())).toBe(true);
  await vi.waitFor(() => expect(subscribe).toHaveBeenCalledOnce());

  await userEvent.click(approval);
  const approvalParams = buildThreadRouteParams({
    environmentId,
    threadId: ThreadId.make("approval-1"),
  });
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(
      `/${approvalParams.environmentId}/${approvalParams.threadId}`,
    ),
  );
  await userEvent.click(done);
  const doneParams = buildThreadRouteParams({ environmentId, threadId: completed.id });
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(
      `/${doneParams.environmentId}/${doneParams.threadId}`,
    ),
  );

  await userEvent.click(toggle);
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it("opens the rooms route and closes the mobile sidebar", async () => {
  setup({ unread: [["review", 4]] });
  const { innerWidth, innerHeight } = window;
  await page.viewport(390, 844);
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
  const router = hudRouter("/", true);
  // Use the test routes with a real SidebarProvider and mobile viewport.
  await using screen = await render(<RouterProvider router={router} />, { router: false });

  const mobile = screen.getByRole("button", { name: "Open mobile sidebar" });
  await userEvent.click(mobile);
  await expect.element(mobile).toHaveAttribute("aria-expanded", "true");
  await userEvent.click(screen.getByTestId("sidebar-attention-toggle"));
  await userEvent.click(screen.getByRole("button", { name: "Group chat (4 unread)", exact: true }));
  await vi.waitFor(() => expect(router.state.location.pathname).toBe("/rooms"));
  await expect.element(mobile).toHaveAttribute("aria-expanded", "false");
});

it("highlights high-priority completed tasks with previews from visibleTurnItems even when shell assistantMessageId is null", async () => {
  const planRunId = RunId.make("run-plan");
  const codeRunId = RunId.make("run-code");
  const questionRunId = RunId.make("run-question");
  const quickRunId = RunId.make("run-quick");

  setup({
    shells: [
      makeThreadFixture({
        id: ThreadId.make("done-quick"),
        projectId,
        environmentId,
        title: "Quick status check",
        lastVisitedAt: start,
        latestRun: {
          runId: quickRunId,
          status: "completed",
          requestedAt: null,
          startedAt: null,
          completedAt: end,
          assistantMessageId: null,
        },
      }),
      makeThreadFixture({
        id: ThreadId.make("done-plan"),
        projectId,
        environmentId,
        title: "Architecture proposal",
        hasActionableProposedPlan: true,
        lastVisitedAt: start,
        latestRun: {
          runId: planRunId,
          status: "completed",
          requestedAt: null,
          startedAt: null,
          completedAt: end,
          assistantMessageId: null,
        },
      }),
      makeThreadFixture({
        id: ThreadId.make("done-code"),
        projectId,
        environmentId,
        title: "Refactor auth guard",
        lastVisitedAt: start,
        latestRun: {
          runId: codeRunId,
          status: "completed",
          requestedAt: null,
          startedAt: null,
          completedAt: end,
          assistantMessageId: null,
        },
      }),
      makeThreadFixture({
        id: ThreadId.make("done-question"),
        projectId,
        environmentId,
        title: "Confirm release date",
        lastVisitedAt: start,
        latestRun: {
          runId: questionRunId,
          status: "completed",
          requestedAt: null,
          startedAt: null,
          completedAt: end,
          assistantMessageId: null,
        },
      }),
    ],
    projects: [project(projectId, "Product")],
    visibleTurnItems: [
      [
        "done-plan",
        [
          {
            item: {
              type: "assistant_message",
              runId: planRunId,
              text: "## Proposal ready\nPlease confirm option A or B",
            },
          },
        ],
      ],
      [
        "done-code",
        [
          {
            item: {
              type: "assistant_message",
              runId: codeRunId,
              text: "Updated middleware and added regression coverage.",
            },
          },
        ],
      ],
      [
        "done-question",
        [
          {
            item: {
              type: "assistant_message",
              runId: questionRunId,
              text: "Should we ship this before Friday?",
            },
          },
        ],
      ],
    ],
    checkpoints: [
      [
        "done-code",
        [
          {
            runId: codeRunId,
            files: [
              { path: "a.ts", kind: "modified", additions: 10, deletions: 2 },
              { path: "b.ts", kind: "modified", additions: 5, deletions: 1 },
            ],
          },
        ],
      ],
    ],
  });

  const router = hudRouter("/");
  await using screen = await render(<RouterProvider router={router} />, { router: false });

  await userEvent.click(screen.getByTestId("sidebar-attention-toggle"));
  const product = screen.getByRole("list", { name: "Product" });

  await expect.element(product.getByText("Proposal ready")).toBeVisible();
  await expect.element(product.getByText("Plan")).toBeVisible();
  await expect.element(product.getByText("2 files")).toBeVisible();
  await expect
    .element(product.getByText("Updated middleware and added regression coverage."))
    .toBeVisible();
  await expect.element(product.getByText("Reply")).toBeVisible();
  await expect.element(product.getByText("Should we ship this before Friday?")).toBeVisible();

  // Dismissing a single completed item removes it without navigating away from "/".
  await userEvent.click(screen.getByRole("button", { name: "Mark Quick status check as read" }));
  await expect.element(product.getByText("Quick status check")).not.toBeInTheDocument();
  expect(router.state.location.pathname).toBe("/");

  // Mark all read clears the remaining completed items.
  await userEvent.click(screen.getByRole("button", { name: "Mark all read" }));
  await expect.element(screen.getByTestId("sidebar-attention-toggle")).not.toBeInTheDocument();
  expect(router.state.location.pathname).toBe("/");
});

it("includes waiting threads alongside running threads in Active tasks", async () => {
  setup({
    shells: [
      makeThreadFixture({
        id: ThreadId.make("wait-1"),
        projectId,
        environmentId,
        title: "Coordinator waiting on subagents",
        runtime: {
          status: "waiting",
          activeRunId: null,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: null,
          lastError: null,
          updatedAt: start,
        },
      }),
    ],
    projects: [project(projectId, "Product")],
  });

  const router = hudRouter("/");
  await using screen = await render(<RouterProvider router={router} />, { router: false });

  await userEvent.click(screen.getByTestId("sidebar-attention-toggle"));
  const product = screen.getByRole("list", { name: "Product" });
  await expect
    .element(product.getByRole("button", { name: "Coordinator waiting on subagents Waiting" }))
    .toBeVisible();
});

it("highlights stalled running tasks and stalled-subagent parents in Active tasks", async () => {
  const stalledAt = start;
  setup({
    shells: [
      makeThreadFixture({
        id: ThreadId.make("stalled-self"),
        projectId,
        environmentId,
        title: "Build script hung",
        runtime: {
          status: "running",
          activeRunId: RunId.make("run-stalled-1"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: null,
          lastError: null,
          stalledSince: stalledAt,
          updatedAt: stalledAt,
        },
      }),
      makeThreadFixture({
        id: ThreadId.make("stalled-parent"),
        projectId,
        environmentId,
        title: "Review coordinator",
        runtime: {
          status: "waiting",
          activeRunId: null,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: null,
          lastError: null,
          updatedAt: stalledAt,
        },
        stalledSubagentSince: stalledAt,
      }),
    ],
    projects: [project(projectId, "Product")],
  });

  const router = hudRouter("/");
  await using screen = await render(<RouterProvider router={router} />, { router: false });

  await expect
    .element(screen.getByTestId("sidebar-attention-toggle").getByText("2 suspected stuck"))
    .toBeInTheDocument();

  await userEvent.click(screen.getByTestId("sidebar-attention-toggle"));
  const product = screen.getByRole("list", { name: "Product" });
  await expect.element(product.getByText("Build script hung")).toBeVisible();
  await expect.element(product.getByText("Stalled", { exact: true })).toBeVisible();
  await expect.element(product.getByText("Review coordinator")).toBeVisible();
  await expect.element(product.getByText("Subagent stalled", { exact: true })).toBeVisible();
});
