import "../../index.css";

import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { ProjectDepartment } from "../../state/departments/storage";
import { SidebarDepartmentHeader } from "./SidebarDepartmentHeader";

const FIXED_TIMESTAMP = "2026-11-27T00:00:00.000Z";

function makeDepartment(overrides: Partial<ProjectDepartment> = {}): ProjectDepartment {
  return {
    id: "dept-eng",
    projectKey: "env:proj",
    name: "Engineering",
    icon: "code",
    color: "blue",
    roomId: "room-eng",
    threadKeys: ["env:t1", "env:t2"],
    collapsed: false,
    createdAt: FIXED_TIMESTAMP,
    updatedAt: FIXED_TIMESTAMP,
    ...overrides,
  };
}

it("toggles collapse, opens department room, creates a thread, and forwards context menu", async () => {
  const onToggle = vi.fn();
  const onOpenRoom = vi.fn();
  const onOpenWorkflowBoard = vi.fn();
  const onNewThread = vi.fn();
  const onContextMenu = vi.fn();
  const department = makeDepartment();

  await using screen = await render(
    <ul>
      <SidebarDepartmentHeader
        department={department}
        threadCount={2}
        statusDot="attention"
        onToggle={onToggle}
        onOpenRoom={onOpenRoom}
        onOpenWorkflowBoard={onOpenWorkflowBoard}
        onNewThread={onNewThread}
        onContextMenu={onContextMenu}
      />
    </ul>,
  );

  const toggle = screen.getByTestId("sidebar-department-toggle");
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("Engineering")).toBeVisible();
  await expect.element(screen.getByTestId("department-thread-count")).toHaveTextContent("2");
  // Status dot only shows while collapsed.
  expect(screen.container.querySelector('[data-testid="department-status-dot"]')).toBeNull();

  await toggle.click();
  expect(onToggle).toHaveBeenCalledWith("dept-eng");

  const workflowBoardButton = screen.getByTestId("dept-workflow-board");
  await workflowBoardButton.click();
  expect(onOpenWorkflowBoard).toHaveBeenCalledWith(department);
  expect(onToggle).toHaveBeenCalledTimes(1);

  const openRoomButton = screen.getByTestId("dept-open-room");
  await openRoomButton.click();
  expect(onOpenRoom).toHaveBeenCalledWith("room-eng");
  expect(onToggle).toHaveBeenCalledTimes(1);

  const newThreadButton = screen.getByTestId("dept-new-thread");
  await newThreadButton.click();
  expect(onNewThread).toHaveBeenCalledWith("dept-eng");

  toggle
    .element()
    .dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 48, clientY: 92 }),
    );
  expect(onContextMenu).toHaveBeenCalledWith(department, { x: 48, y: 92 });
});

it("shows collapsed status dot and hides room button when department has no roomId", async () => {
  const department = makeDepartment({
    id: "dept-ops",
    name: "Operations",
    icon: "megaphone",
    color: "rose",
    roomId: null,
    collapsed: true,
  });

  await using screen = await render(
    <ul>
      <SidebarDepartmentHeader
        department={department}
        threadCount={4}
        statusDot="working"
        onToggle={vi.fn()}
        onOpenRoom={vi.fn()}
      />
    </ul>,
  );

  await expect
    .element(screen.getByTestId("sidebar-department-toggle"))
    .toHaveAttribute("aria-expanded", "false");
  const dot = screen.getByTestId("department-status-dot");
  await expect.element(dot).toBeVisible();
  await expect.element(dot).toHaveAttribute("data-status", "working");
  expect(screen.container.querySelector('[data-testid="dept-open-room"]')).toBeNull();

  // Keyboard focus keeps the row accessible.
  (screen.getByTestId("sidebar-department-toggle").element() as HTMLButtonElement).focus();
  await userEvent.keyboard("{Enter}");
});
