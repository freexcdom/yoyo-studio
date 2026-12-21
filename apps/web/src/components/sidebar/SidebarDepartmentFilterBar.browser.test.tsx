import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import type { ProjectDepartment } from "~/state/departments/storage";
import { render } from "../../../test/render";
import { TooltipProvider } from "../ui/tooltip";
import { SidebarDepartmentFilterBar } from "./SidebarDepartmentFilterBar";
import {
  deriveSidebarDepartmentFilterModel,
  filterThreadsBySidebarDepartment,
  shouldFlattenDepartmentFolders,
  SIDEBAR_DEPARTMENT_FILTER_ALL,
  toggleSidebarDepartmentFilter,
  type SidebarDepartmentFilter,
} from "./sidebarDepartmentFilter.logic";
import { SidebarDepartmentHeader } from "./SidebarDepartmentHeader";

const ENV_ID = EnvironmentId.make("env-dept-filter");
const PROJECT_ID = ProjectId.make("proj-alpha");
const PROJECT_KEY = "env-dept-filter:proj-alpha";

function makeProjectGroup(
  projectKey = PROJECT_KEY,
  projectId = PROJECT_ID,
): SidebarProjectSnapshot {
  return {
    id: projectId,
    environmentId: ENV_ID,
    projectKey,
    title: "Alpha",
    workspaceRoot: "/workspace/alpha",
    pinned: false,
    archived: false,
    memberProjectRefs: [scopeProjectRef(ENV_ID, projectId)],
    memberProjects: [],
  } as unknown as SidebarProjectSnapshot;
}

function makeThread(
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    environmentId: ENV_ID,
    projectId: PROJECT_ID,
    title: `Thread ${id}`,
    createdAt: "2026-11-28T10:00:00.000Z",
    updatedAt: "2026-11-28T10:05:00.000Z",
    lastVisitedAt: "2026-11-28T10:00:00.000Z",
    deletedAt: null,
    archivedAt: null,
    settledAt: null,
    settledOverride: null,
    pinned: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    hasActionableProposedPlan: false,
    limitRecovery: null,
    workflowRun: null,
    lineage: {
      rootThreadId: threadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
    delegatedFrom: null,
    runtime: null,
    latestRun: null,
    ...overrides,
  } as unknown as EnvironmentThreadShell;
}

function makeDepartment(overrides: Partial<ProjectDepartment>): ProjectDepartment {
  return {
    id: "dept-eng",
    projectKey: PROJECT_KEY,
    name: "Engineering",
    icon: "code",
    color: "blue",
    collapsed: true,
    roomId: "room-eng",
    threadKeys: [],
    createdAt: "2026-11-28T09:00:00.000Z",
    updatedAt: "2026-11-28T09:00:00.000Z",
    ...overrides,
  };
}

describe("SidebarDepartmentFilterBar", () => {
  it("hides when scoped to all projects or a project without departments", async () => {
    const emptyModel = deriveSidebarDepartmentFilterModel({
      scopedProjectGroups: [],
      departments: [makeDepartment({})],
      threads: [makeThread("t1")],
      delegatedUnderParent: new Set(),
      localLastVisitedAtById: {},
      requestedFilter: SIDEBAR_DEPARTMENT_FILTER_ALL,
    });
    await using allProjectsScreen = await render(
      <TooltipProvider delay={0}>
        <SidebarDepartmentFilterBar
          model={emptyModel}
          onSelectFilter={vi.fn()}
          onOpenDepartmentRoom={vi.fn()}
          onNewThreadInDepartment={vi.fn()}
        />
      </TooltipProvider>,
      { router: false },
    );
    expect(
      allProjectsScreen.container.querySelector('[data-testid="sidebar-department-filter-bar"]'),
    ).toBeNull();

    const noDeptModel = deriveSidebarDepartmentFilterModel({
      scopedProjectGroups: [makeProjectGroup()],
      departments: [],
      threads: [makeThread("t1")],
      delegatedUnderParent: new Set(),
      localLastVisitedAtById: {},
      requestedFilter: SIDEBAR_DEPARTMENT_FILTER_ALL,
    });
    await using noDeptScreen = await render(
      <TooltipProvider delay={0}>
        <SidebarDepartmentFilterBar
          model={noDeptModel}
          onSelectFilter={vi.fn()}
          onOpenDepartmentRoom={vi.fn()}
          onNewThreadInDepartment={vi.fn()}
        />
      </TooltipProvider>,
      { router: false },
    );
    expect(
      noDeptScreen.container.querySelector('[data-testid="sidebar-department-filter-bar"]'),
    ).toBeNull();
  });

  it("flattens collapsed department threads on chip click, toggles reversibly, and wires quick actions & context menu", async () => {
    const t1 = makeThread("t1", {
      title: "Backend API",
      hasPendingApprovals: true,
    });
    const t2 = makeThread("t2", { title: "Launch Copy" });
    const t3 = makeThread("t3", { title: "Loose Note" });
    const t1Key = scopedThreadKey(scopeThreadRef(ENV_ID, t1.id));
    const t2Key = scopedThreadKey(scopeThreadRef(ENV_ID, t2.id));

    const deptEng = makeDepartment({
      id: "dept-eng",
      name: "Engineering",
      icon: "code",
      color: "blue",
      collapsed: true,
      roomId: "room-eng",
      threadKeys: [t1Key],
    });
    const deptMkt = makeDepartment({
      id: "dept-mkt",
      name: "Growth",
      icon: "megaphone",
      color: "amber",
      collapsed: true,
      roomId: "room-deleted",
      threadKeys: [t2Key],
    });
    const departments = [deptEng, deptMkt];
    const threads = [t1, t2, t3];
    const onOpenRoom = vi.fn();
    const onNewThread = vi.fn();
    const onContextMenu = vi.fn();

    function FilterHarness() {
      const [requested, setRequested] = useState<SidebarDepartmentFilter>(
        SIDEBAR_DEPARTMENT_FILTER_ALL,
      );
      const model = deriveSidebarDepartmentFilterModel({
        scopedProjectGroups: [makeProjectGroup()],
        departments,
        threads,
        delegatedUnderParent: new Set(),
        localLastVisitedAtById: {},
        requestedFilter: requested,
        existingRoomIds: new Set(["room-eng"]),
      });
      const filteredThreads = filterThreadsBySidebarDepartment({
        threads,
        projectKey: model.projectKey,
        filter: model.activeFilter,
        departments,
      });
      const flatten = shouldFlattenDepartmentFolders(model.activeFilter);

      return (
        <TooltipProvider delay={0}>
          <SidebarDepartmentFilterBar
            model={model}
            onSelectFilter={(target) =>
              setRequested(toggleSidebarDepartmentFilter(model.activeFilter, target))
            }
            onOpenDepartmentRoom={onOpenRoom}
            onNewThreadInDepartment={onNewThread}
            onDepartmentContextMenu={onContextMenu}
          />
          <ul data-testid="thread-list">
            {flatten ? (
              filteredThreads.map((thread) => (
                <li key={thread.id} data-testid="flat-thread-row">
                  {thread.title}
                </li>
              ))
            ) : (
              <>
                {departments.map((dept) => (
                  <SidebarDepartmentHeader
                    key={dept.id}
                    department={dept}
                    threadCount={1}
                    onToggle={vi.fn()}
                  />
                ))}
                <li data-testid="unassigned-thread-row">{t3.title}</li>
              </>
            )}
          </ul>
        </TooltipProvider>
      );
    }

    await using screen = await render(<FilterHarness />, { router: false });

    const bar = screen.container.querySelector('[data-testid="sidebar-department-filter-bar"]');
    expect(bar).not.toBeNull();
    expect(
      screen.container.querySelector('[data-testid="sidebar-department-chip-all"]')?.textContent,
    ).toContain("3");
    expect(
      screen.container.querySelector('[data-testid="sidebar-department-chip-unassigned"]'),
    ).not.toBeNull();

    // Engineering chip shows attention status dot.
    const engChip = screen.container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-department-chip"][data-department-id="dept-eng"]',
    )!;
    expect(
      engChip.querySelector<HTMLElement>('[data-testid="department-filter-status-dot"]')?.dataset
        .status,
    ).toBe("attention");

    // Right-clicking chip triggers department context menu.
    engChip.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, clientX: 42, clientY: 84 }),
    );
    expect(onContextMenu).toHaveBeenCalledWith(deptEng, { x: 42, y: 84 });

    // Before clicking Engineering, its collapsed header hides Backend API.
    expect(screen.container.querySelector('[data-testid="flat-thread-row"]')).toBeNull();
    expect(
      screen.container.querySelector('[data-testid="sidebar-department-quick-actions"]'),
    ).toBeNull();

    // Click Engineering chip: flattens collapsed folder and reveals quick actions including valid room.
    await userEvent.click(engChip);
    expect(engChip.getAttribute("aria-pressed")).toBe("true");
    const flatRows = Array.from(
      screen.container.querySelectorAll('[data-testid="flat-thread-row"]'),
      (el) => el.textContent,
    );
    expect(flatRows).toEqual(["Backend API"]);

    const openRoomBtn = screen.container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-department-open-room"]',
    );
    expect(openRoomBtn).not.toBeNull();
    await userEvent.click(openRoomBtn!);
    expect(onOpenRoom).toHaveBeenCalledWith("room-eng");

    const newThreadBtn = screen.container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-department-new-thread"]',
    )!;
    await userEvent.click(newThreadBtn);
    expect(onNewThread).toHaveBeenCalledWith("dept-eng");

    // Switch to Growth (stale/deleted roomId): open room button must be hidden, New thread remains.
    const mktChip = screen.container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-department-chip"][data-department-id="dept-mkt"]',
    )!;
    await userEvent.click(mktChip);
    expect(
      screen.container.querySelector('[data-testid="sidebar-department-open-room"]'),
    ).toBeNull();
    expect(
      screen.container.querySelector('[data-testid="sidebar-department-new-thread"]'),
    ).not.toBeNull();
    expect(
      Array.from(
        screen.container.querySelectorAll('[data-testid="flat-thread-row"]'),
        (el) => el.textContent,
      ),
    ).toEqual(["Launch Copy"]);

    // Clicking the active Growth chip again toggles cleanly back to All and restores collapsed folders.
    await userEvent.click(mktChip);
    expect(
      screen.container
        .querySelector('[data-testid="sidebar-department-chip-all"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      screen.container.querySelector('[data-testid="sidebar-department-quick-actions"]'),
    ).toBeNull();
    expect(
      screen.container.querySelectorAll('[data-testid="sidebar-department-header"]').length,
    ).toBe(2);
  });

  it("hides the unassigned chip when all threads belong to departments", async () => {
    const t1 = makeThread("t1");
    const t1Key = scopedThreadKey(scopeThreadRef(ENV_ID, t1.id));
    const model = deriveSidebarDepartmentFilterModel({
      scopedProjectGroups: [makeProjectGroup()],
      departments: [makeDepartment({ threadKeys: [t1Key] })],
      threads: [t1],
      delegatedUnderParent: new Set(),
      localLastVisitedAtById: {},
      requestedFilter: SIDEBAR_DEPARTMENT_FILTER_ALL,
    });

    await using screen = await render(
      <TooltipProvider delay={0}>
        <SidebarDepartmentFilterBar
          model={model}
          onSelectFilter={vi.fn()}
          onOpenDepartmentRoom={vi.fn()}
          onNewThreadInDepartment={vi.fn()}
        />
      </TooltipProvider>,
      { router: false },
    );

    expect(
      screen.container.querySelector('[data-testid="sidebar-department-chip-unassigned"]'),
    ).toBeNull();
    expect(
      screen.container.querySelector('[data-testid="sidebar-department-new-empty"]'),
    ).toBeNull();
  });

  it("renders the trailing + button when onNewEmptyDepartment is provided and invokes it on click", async () => {
    const t1 = makeThread("t1");
    const t1Key = scopedThreadKey(scopeThreadRef(ENV_ID, t1.id));
    const onNewEmptyDepartment = vi.fn();
    const model = deriveSidebarDepartmentFilterModel({
      scopedProjectGroups: [makeProjectGroup()],
      departments: [makeDepartment({ threadKeys: [t1Key] })],
      threads: [t1],
      delegatedUnderParent: new Set(),
      localLastVisitedAtById: {},
      requestedFilter: SIDEBAR_DEPARTMENT_FILTER_ALL,
    });

    await using screen = await render(
      <TooltipProvider delay={0}>
        <SidebarDepartmentFilterBar
          model={model}
          onSelectFilter={vi.fn()}
          onOpenDepartmentRoom={vi.fn()}
          onNewThreadInDepartment={vi.fn()}
          onNewEmptyDepartment={onNewEmptyDepartment}
        />
      </TooltipProvider>,
      { router: false },
    );

    const newEmptyBtn = screen.getByTestId("sidebar-department-new-empty");
    await expect.element(newEmptyBtn).toBeVisible();
    await userEvent.click(newEmptyBtn);
    expect(onNewEmptyDepartment).toHaveBeenCalledTimes(1);
  });
});
