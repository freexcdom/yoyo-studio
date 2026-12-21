import { RegistryContext } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { useCommandPaletteMount, useCommandPaletteStore } from "../../commandPaletteStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  createProjectDepartment,
  getProjectDepartmentsSnapshot,
  resetProjectDepartmentsForTests,
} from "../../state/departments/storage";
import { openThreadWorkspaceDialog, threadWorkspaceDialogAtom } from "../../state/threadWorkspace";
import { toastManager } from "../ui/toast";
import { MissingWorkspaceWarning, ThreadWorkspaceDialogHost } from "./ThreadWorkspaceDialog";

const ENV_ID = EnvironmentId.make("env-1");
const PROJECT_A = ProjectId.make("proj-a");
const PROJECT_B = ProjectId.make("proj-b");
const PROJECT_SCRATCH = ProjectId.make("proj-scratch");
const THREAD_ID = ThreadId.make("thread-1");
const THREAD_REF = scopeThreadRef(ENV_ID, THREAD_ID);

type MockProject = {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly archivedAt?: string | null;
  readonly isScratch?: boolean;
};

type MockThread = {
  readonly id: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
};

const mockState: {
  projects: MockProject[];
  thread: MockThread;
  moveCommand: ReturnType<typeof vi.fn>;
} = {
  projects: [],
  thread: {
    id: THREAD_ID,
    environmentId: ENV_ID,
    projectId: PROJECT_A,
    worktreePath: null,
  },
  moveCommand: vi.fn(),
};

vi.mock("../../state/entities", () => ({
  useProjects: () => mockState.projects,
  useProject: (ref: { environmentId: EnvironmentId; projectId: ProjectId } | null) =>
    ref
      ? (mockState.projects.find(
          (project) => project.environmentId === ref.environmentId && project.id === ref.projectId,
        ) ?? null)
      : null,
  useThreadShell: () => mockState.thread,
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => mockState.moveCommand,
}));

function MountedCommandPaletteHarness() {
  useCommandPaletteMount();
  return null;
}

function resetMockState() {
  mockState.projects = [
    {
      id: PROJECT_A,
      environmentId: ENV_ID,
      title: "Alpha App",
      workspaceRoot: "/repo/alpha",
      archivedAt: null,
      isScratch: false,
    },
    {
      id: PROJECT_B,
      environmentId: ENV_ID,
      title: "Beta App",
      workspaceRoot: "/repo/beta",
      archivedAt: null,
      isScratch: false,
    },
    {
      id: PROJECT_SCRATCH,
      environmentId: ENV_ID,
      title: "Scratch",
      workspaceRoot: "/tmp/scratch",
      archivedAt: null,
      isScratch: true,
    },
  ];
  mockState.thread = {
    id: THREAD_ID,
    environmentId: ENV_ID,
    projectId: PROJECT_A,
    worktreePath: null,
  };
  mockState.moveCommand = vi.fn(
    async (arg: { input: { target: { type: string; projectId?: ProjectId } } }) =>
      AsyncResult.success({
        projectId:
          arg.input.target.type === "project" && arg.input.target.projectId
            ? arg.input.target.projectId
            : PROJECT_SCRATCH,
        cwd: "/repo/beta",
      }),
  );
}

function setupWorkspaceTest(): DisposableStack {
  const stack = new DisposableStack();
  resetMockState();
  stack.defer(() => {
    appAtomRegistry.set(threadWorkspaceDialogAtom, null);
    resetProjectDepartmentsForTests();
    vi.clearAllMocks();
  });
  return stack;
}

describe("ThreadWorkspaceDialogHost & MissingWorkspaceWarning", () => {
  it("moves a thread to another project and unbinds it from its old project department", async () => {
    using _cleanup = setupWorkspaceTest();
    const threadKey = scopedThreadKey(THREAD_REF);
    const created = await createProjectDepartment({
      projectKey: `${ENV_ID}:${PROJECT_A}`,
      name: "研发部",
      threadKeys: [threadKey, `${ENV_ID}:other-thread`],
    });
    expect(created.ok).toBe(true);

    openThreadWorkspaceDialog(THREAD_REF, "project");
    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <ThreadWorkspaceDialogHost />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByText("Move thread to project")).toBeVisible();
    await expect.element(screen.getByText("/repo/alpha")).toBeVisible();
    await expect.element(screen.getByText("Beta App")).toBeVisible();
    await expect.element(screen.getByText("No project")).toBeVisible();

    await userEvent.click(screen.getByText("Beta App"));
    await userEvent.click(screen.getByRole("button", { name: "Move thread" }));

    expect(mockState.moveCommand).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        threadId: THREAD_ID,
        target: { type: "project", projectId: PROJECT_B },
      },
    });
    expect(getProjectDepartmentsSnapshot()[0]?.threadKeys).toEqual([`${ENV_ID}:other-thread`]);
    expect(appAtomRegistry.get(threadWorkspaceDialogAtom)).toBeNull();
  });

  it("closes dialog, unbinds old department, and shows a warning toast when moveThreadWorkspace succeeds with a warning", async () => {
    using _cleanup = setupWorkspaceTest();
    using toastSpy = vi.spyOn(toastManager, "add");
    const warningMessage =
      "The thread moved to the new workspace, but its scheduled tasks could not be updated.";
    mockState.moveCommand = vi.fn(async () =>
      AsyncResult.success({
        projectId: PROJECT_B,
        cwd: "/repo/beta",
        warning: warningMessage,
      }),
    );

    const threadKey = scopedThreadKey(THREAD_REF);
    const created = await createProjectDepartment({
      projectKey: `${ENV_ID}:${PROJECT_A}`,
      name: "研发部",
      threadKeys: [threadKey, `${ENV_ID}:other-thread`],
    });
    expect(created.ok).toBe(true);

    openThreadWorkspaceDialog(THREAD_REF, "project");
    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <ThreadWorkspaceDialogHost />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByText("Beta App")).toBeVisible();
    await userEvent.click(screen.getByText("Beta App"));
    await userEvent.click(screen.getByRole("button", { name: "Move thread" }));

    expect(mockState.moveCommand).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        threadId: THREAD_ID,
        target: { type: "project", projectId: PROJECT_B },
      },
    });
    expect(getProjectDepartmentsSnapshot()[0]?.threadKeys).toEqual([`${ENV_ID}:other-thread`]);
    expect(appAtomRegistry.get(threadWorkspaceDialogAtom)).toBeNull();
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "warning",
        title: "Thread moved with a warning",
        description: warningMessage,
      }),
    );
  });

  it("keeps department binding when moving a worktree thread back to the same project", async () => {
    using _cleanup = setupWorkspaceTest();
    mockState.thread = {
      id: THREAD_ID,
      environmentId: ENV_ID,
      projectId: PROJECT_A,
      worktreePath: "/repo/alpha-wt",
    };
    const threadKey = scopedThreadKey(THREAD_REF);
    await createProjectDepartment({
      projectKey: `${ENV_ID}:${PROJECT_A}`,
      name: "研发部",
      threadKeys: [threadKey],
    });

    openThreadWorkspaceDialog(THREAD_REF, "project");
    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <ThreadWorkspaceDialogHost />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByText("/repo/alpha-wt")).toBeVisible();
    await expect.element(screen.getByText("Alpha App")).toBeVisible();
    await userEvent.click(screen.getByText("Alpha App"));
    await userEvent.click(screen.getByRole("button", { name: "Move thread" }));

    expect(mockState.moveCommand).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        threadId: THREAD_ID,
        target: { type: "project", projectId: PROJECT_A },
      },
    });
    expect(getProjectDepartmentsSnapshot()[0]?.threadKeys).toEqual([threadKey]);
  });

  it("continues without project (scratch) and unbinds the thread from old departments", async () => {
    using _cleanup = setupWorkspaceTest();
    const threadKey = scopedThreadKey(THREAD_REF);
    await createProjectDepartment({
      projectKey: `${ENV_ID}:${PROJECT_A}`,
      name: "研发部",
      threadKeys: [threadKey],
    });

    openThreadWorkspaceDialog(THREAD_REF, "scratch");
    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <ThreadWorkspaceDialogHost />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByText("Continue without project")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));

    expect(mockState.moveCommand).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        threadId: THREAD_ID,
        target: { type: "scratch" },
      },
    });
    expect(getProjectDepartmentsSnapshot()[0]?.threadKeys).toEqual([]);
  });

  it("wires MissingWorkspaceWarning folder recovery, scratch recovery, and re-check actions", async () => {
    using _cleanup = setupWorkspaceTest();
    const onCheck = vi.fn();
    await using screen = await render(
      <>
        <MountedCommandPaletteHarness />
        <MissingWorkspaceWarning
          thread={THREAD_REF}
          path="/repo/deleted"
          changeProject
          canMove
          checking={false}
          onCheck={onCheck}
        />
      </>,
    );

    await expect.element(screen.getByText("Workspace folder missing")).toBeVisible();
    await expect.element(screen.getByText("/repo/deleted")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Change project folder" }));
    expect(useCommandPaletteStore.getState().openIntent).toEqual({
      kind: "change-workspace-folder",
      target: { thread: THREAD_REF, mode: "project-directory" },
    });

    await userEvent.click(screen.getByRole("button", { name: "Continue without project" }));
    expect(appAtomRegistry.get(threadWorkspaceDialogAtom)).toEqual({
      thread: THREAD_REF,
      mode: "scratch",
    });

    await userEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(onCheck).toHaveBeenCalledTimes(1);

    await screen.rerender(
      <>
        <MountedCommandPaletteHarness />
        <MissingWorkspaceWarning
          thread={THREAD_REF}
          path="/repo/deleted-wt"
          changeProject={false}
          canMove={false}
          checking
          onCheck={onCheck}
        />
      </>,
    );

    await expect
      .element(screen.getByRole("button", { name: "Choose folder" }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Checking…" })).toBeDisabled();
  });
});
