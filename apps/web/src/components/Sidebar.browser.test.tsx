import appCss from "../index.css?inline";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import * as shelfHooks from "../state/olderSettledShelf";
import { createWorkspaceFocusController, workspaceAreaProps } from "../lib/workspaceFocus";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  IssueTrackerKind,
  type LocalApi,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { resolveSidebarRowLayout } from "./sidebar/sidebarRowLayout";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { createStore, useStore } from "zustand";

import { act, fakeTimers, render, stubGlobal } from "../../test/render";
import { planAdvanceToNextThread } from "../advanceToNextThread";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useNowMinute } from "../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { I18nProvider } from "../i18n/I18nProvider";
import {
  readEnvironmentServerConfigLoaded,
  readThreadShell,
  useProjects,
  useServerConfigs,
  useQuietThreadShells,
} from "../state/entities";
import { readEnvironment, useEnvironmentIdentities } from "../state/environments";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentsWithScope,
} from "../state/session";
import { useThreadRunningTerminalIds } from "../state/terminalSessions";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { useUiStateStore } from "../uiStateStore";
import { readLocalApi } from "../localApi";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "./Sidebar.logic";
import { setProjectRailEnabled } from "./sidebar/projectRailPreference";
import { sidebarDepartmentFilterStore } from "./sidebar/sidebarDepartmentFilter.logic";
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import {
  createProjectDepartment,
  getProjectDepartmentsSnapshot,
  resetProjectDepartmentsForTests,
  toggleProjectDepartmentCollapsed,
} from "../state/departments/storage";
import { SortableThreadRow } from "./sidebar/SidebarThreadRow";
import { SidebarProvider } from "./ui/sidebar";
import { toastManager } from "./ui/toast";
import { appendPendingKeys, clearPendingKeysWhere, usePendingKeys } from "./chat/pendingKeys";
import { clearAllThreadDings, recordThreadDing } from "../state/threadDingStore";

vi.mock(import("../state/olderSettledShelf"), async (original) => {
  const actual = await original();
  return { ...actual, useOlderSettledShelf: vi.fn(actual.useOlderSettledShelf) };
});
vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("./sidebar/SidebarThreadRow", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/terminalSessions", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  // The desktop defaults: holding Mod alone already matches a thread jump.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+shift+[", command: "thread.previous" },
  ]);
  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("sidebar header new thread", () => {
  it.each([
    { mode: "normal", count: 2, shift: false, picker: true },
    { mode: "boring", count: 2, shift: false, picker: true },
    { mode: "boring", count: 2, shift: true, picker: false },
    { mode: "boring", count: 1, shift: false, picker: false },
  ] as const)("$mode sidebar, $count projects, shift=$shift: picker=$picker", async (scenario) => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: scenario.mode === "boring",
    });
    const projects = [project("active"), project("idle")].slice(0, scenario.count);
    const currentProjectRef = {
      environmentId: projects[0]!.environmentId,
      projectId: projects[0]!.id,
    };
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: currentProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "New thread", exact: true }), {
      modifiers: scenario.shift ? ["Shift"] : [],
    });

    if (scenario.picker) {
      expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "new-thread-in" });
      expect(startThread).not.toHaveBeenCalled();
    } else {
      expect(openCommandPalette).not.toHaveBeenCalled();
      expect(startThread).toHaveBeenCalledExactlyOnceWith(currentProjectRef);
    }
  });
});

function isolateDrafts() {
  const previous = useComposerDraftStore.getState();
  useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
  return { [Symbol.dispose]: () => useComposerDraftStore.setState(previous, true) };
}

function PendingKeyButtons({ draftId }: { draftId: DraftId }) {
  const [, updatePendingKeys] = usePendingKeys(draftId, draftId);
  return (
    <>
      <button
        onClick={() =>
          updatePendingKeys((keys) =>
            appendPendingKeys(keys, [{ name: "TEST_API_KEY", value: "fixture", text: "fixture" }]),
          )
        }
      >
        Add pending key
      </button>
      <button onClick={() => updatePendingKeys(() => [])}>Clear pending key</button>
    </>
  );
}

it("counts a draft with only a pending API key in the empty sidebar", async () => {
  using _drafts = isolateDrafts();
  using stack = new DisposableStack();
  const previousSettings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previousSettings));
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
  const ui = useUiStateStore.getState();
  stack.defer(() => ui.setSidebarProjectScopeKeys(ui.sidebarProjectScopeKeys));
  ui.setSidebarProjectScopeKeys([]);
  const web = project("empty-project");
  using _projects = vi
    .spyOn(await import("../state/entities"), "useProjects")
    .mockReturnValue([web]);
  using _threads = vi
    .spyOn(await import("../state/entities"), "useQuietThreadShells")
    .mockReturnValue([]);
  const draftId = DraftId.make("pending-key-draft");
  stack.defer(() => clearPendingKeysWhere((draft) => draft === draftId));
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(web.environmentId, web.id), draftId);

  await using screen = await render(
    <SidebarProvider>
      <PendingKeyButtons draftId={draftId} />
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );
  const emptyState = screen.getByText("No threads yet", { exact: true });
  const draft = screen.getByTestId("sidebar-draft-row");
  await expect.element(emptyState).toBeVisible();

  await screen.getByRole("button", { name: "Add pending key" }).click();
  await expect.element(draft.getByText("API key", { exact: true })).toBeVisible();
  await expect.element(emptyState).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Clear pending key" }).click();
  await expect.element(draft).not.toBeInTheDocument();
  await expect.element(emptyState).toBeVisible();
});

// regression: #38623 unsent drafts are listed above threads but mod+1..9 skipped them
describe("sidebar numbered jumps", () => {
  it("numbers the unsent draft at the top before the threads below it", async () => {
    using _drafts = isolateDrafts();
    const initial = useComposerDraftStore.getState();
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const web = project("web");
    vi.mocked(useProjects).mockReturnValue([web]);
    const thread = threadShell(web.id, 0);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn(),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    const draftId = DraftId.make("unsent-draft");
    initial.setProjectDraftThreadId(scopeProjectRef(web.environmentId, web.id), draftId, {
      threadId: ThreadId.make("unsent-draft-thread"),
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    initial.setPrompt(draftId, "Unsent prompt");

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const draftRow = screen.getByTestId("sidebar-draft-row");
    await expect.element(draftRow).toBeInTheDocument();
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
    await userEvent.keyboard("{Control>}");
    try {
      await expect.element(screen.getByText("Ctrl+1")).toBeVisible();
      await expect.element(draftRow.getByText("Ctrl+1")).toBeVisible();
      await expect.element(screen.getByText("Ctrl+2")).toBeVisible();
    } finally {
      await userEvent.keyboard("{/Control}");
    }

    // Previous thread from the open thread steps up to the draft above it.
    await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}2{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).not.toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}1{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
  });

  it("navigates via numbered jump shortcuts inside Running filter even when the Working shelf is collapsed", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarWorkingShelfEnabled: true,
    });
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const web = project("web");
    const idleThread = makeThreadFixture({
      environmentId: web.environmentId,
      id: ThreadId.make("thread-idle"),
      projectId: web.id,
      title: "Idle active thread",
    });
    const runningThread = makeThreadFixture({
      environmentId: web.environmentId,
      id: ThreadId.make("thread-running"),
      projectId: web.id,
      title: "Running shelf thread",
      runtime: {
        status: "running",
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: null,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    });
    const idleRef = scopeThreadRef(idleThread.environmentId, idleThread.id);
    vi.mocked(useProjects).mockReturnValue([web]);
    vi.mocked(useQuietThreadShells).mockReturnValue([idleThread, runningThread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: idleRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn(),
      routeDraftId: null,
      routeThreadRef: idleRef,
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-idle" },
    );

    await userEvent.click(screen.getByTestId("sidebar-filter-running"));
    await expect.element(screen.getByText("Running shelf thread").first()).toBeVisible();

    await userEvent.keyboard("{Control>}1{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe("/local/thread-running"),
    );
  });
});

function threadShell(projectId: ProjectId, index: number): EnvironmentThreadShell {
  return makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make(`thread-${index}`),
    projectId,
    title: `Thread ${index}`,
  });
}

it("windows 330 threads and reveals offscreen rows through the keyboard and route", async () => {
  using _drafts = isolateDrafts();
  using stack = new DisposableStack();
  const settings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(settings));
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });
  const ui = useUiStateStore.getState();
  stack.defer(() => ui.setSidebarProjectScopeKeys(ui.sidebarProjectScopeKeys));
  ui.setSidebarProjectScopeKeys([]);
  const selection = useThreadSelectionStore.getState();
  selection.clearSelection();
  stack.defer(() => selection.clearSelection());
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());

  const mainProject = project("large-backlog");
  const smallProject = project("small-backlog");
  const threads = Array.from({ length: 330 }, (_, index) => ({
    ...threadShell(index < 325 ? mainProject.id : smallProject.id, index),
    activeOrderKey: `${index}`.padStart(4, "0"),
  }));
  const target = (index: number) =>
    scopeThreadRef(threads[index]!.environmentId, threads[index]!.id);
  const routing = createStore(() => target(0));
  using _projects = vi
    .spyOn(await import("../state/entities"), "useProjects")
    .mockReturnValue([mainProject, smallProject]);
  using _shells = vi
    .spyOn(await import("../state/entities"), "useQuietThreadShells")
    .mockReturnValue(threads);
  using _route = vi
    .spyOn(await import("../hooks/useThreadRouteTarget"), "useThreadRouteTarget")
    .mockImplementation(function useTestRoute() {
      return { kind: "server", threadRef: useStore(routing) };
    });
  using _server = vi
    .spyOn(await import("../state/entities"), "useServerConfigs")
    .mockReturnValue(
      new Map([
        [
          mainProject.environmentId,
          { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
  using _access = vi
    .spyOn(await import("../state/session"), "useEnvironmentScope")
    .mockReturnValue(true);

  await using screen = await render(
    <SidebarProvider style={{ height: 520, minHeight: 520 }}>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
    { router: "/local/thread-0" },
  );
  const host = screen.container;
  const list = host.querySelector<HTMLElement>("[data-sidebar-windowed]")!;
  const row = (index: number) =>
    host.querySelector<HTMLElement>(
      `[data-sidebar-row="${CSS.escape(scopedThreadKey(target(index)))}"]`,
    );
  await vi.waitFor(() => {
    expect(list).not.toBeNull();
    expect(list.querySelectorAll("[data-sidebar-row]").length).toBeLessThanOrEqual(60);
    expect(list.querySelectorAll("[data-sidebar-virtual-row]").length).toBeGreaterThan(270);
    expect(row(0)).not.toBeNull();
  });
  expect(
    document.querySelector('[data-slot="tooltip-popup"], [data-slot="menu-popup"]'),
  ).toBeNull();
  const first = row(0)!;
  await act(() =>
    first.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })),
  );
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(
      "Thread 0",
    ),
  );
  const snooze = first.querySelector<HTMLButtonElement>('[aria-label="Snooze thread"]');
  expect(snooze, "eligible rows keep their snooze trigger in the tab order").not.toBeNull();
  await act(() => snooze!.focus());
  for (const key of ["{Enter}", " "]) {
    await userEvent.keyboard(key);
    await vi.waitFor(() => {
      const popup = document.querySelector('[data-slot="menu-popup"]');
      expect(popup?.textContent).toContain("Custom");
      expect(popup?.getAttribute("aria-labelledby")).toBeTruthy();
      expect(popup?.getAttribute("aria-labelledby")).toBe(snooze!.id);
      expect(document.activeElement).toBe(popup?.querySelector('[role="menuitem"]'));
    });
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(document.activeElement).toBe(snooze));
  }

  expect(row(30), "the target starts outside the mounted window").toBeNull();
  await act(() => {
    row(0)!.focus();
    const press = (key: string) =>
      document.activeElement!.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    for (let step = 0; step < 30; step++) press("ArrowDown");
    press("Enter");
  });
  await vi.waitFor(() => expect(screen.router!.state.location.pathname).toBe("/local/thread-30"));

  await act(() => row(0)!.focus());
  await userEvent.keyboard("{End}{ArrowUp}");
  await vi.waitFor(() => expect(document.activeElement).toBe(row(329)));
  await userEvent.keyboard("{ArrowUp}");
  await vi.waitFor(() => expect(document.activeElement).toBe(row(328)));
  await userEvent.keyboard("{Home}");
  await vi.waitFor(() => expect(document.activeElement).toBe(row(0)));
  selection.setAnchor(scopedThreadKey(target(0)));
  await act(() => routing.setState(target(329), true));
  await vi.waitFor(() => {
    expect(row(329)).toHaveAttribute("aria-current", "page");
    const bounds = row(329)!.getBoundingClientRect();
    const viewport = list.closest('[data-slot="scroll-area-viewport"]')!.getBoundingClientRect();
    expect(bounds.top).toBeGreaterThanOrEqual(viewport.top - 1);
    expect(bounds.bottom).toBeLessThanOrEqual(viewport.bottom + 1);
  });
  await act(() =>
    row(329)!.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })),
  );
  expect(useThreadSelectionStore.getState().selectedThreadKeys.size).toBe(330);

  const filter = row(329)!.querySelector<HTMLButtonElement>(
    '[aria-label="Filter to small-backlog"]',
  );
  expect(filter).not.toBeNull();
  await act(() => filter!.click());
  await vi.waitFor(() => {
    expect(list).not.toHaveAttribute("data-sidebar-windowed");
    expect(list.querySelectorAll("[data-thread-item]")).toHaveLength(5);
    expect(useThreadSelectionStore.getState().selectedThreadKeys.size).toBe(0);
  });
});

describe("sidebar render isolation", () => {
  // regression: #33100 Cmd+J re-rendered every sidebar row, which took hundreds of ms with many threads
  it("does not re-render thread rows when a quick Mod shortcut opens and focuses the terminal", async () => {
    using _drafts = isolateDrafts();
    using stack = new DisposableStack();
    const activeProject = project("active");
    const threads = Array.from({ length: 5 }, (_, index) => threadShell(activeProject.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    threads.unshift(threadShell(activeProject.id, 100));
    // A real wall-clock minute tick mid-test re-renders every row and reads as a leak.
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    const terminal = document.createElement("div");
    terminal.dataset.terminalOwner = "drawer";
    const terminalInput = document.createElement("textarea");
    terminal.append(terminalInput);
    document.body.append(terminal);
    stack.defer(() => terminal.remove());
    stack.defer(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, false));
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 4").first()).toBeInTheDocument();
    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;

    using _timers = fakeTimers();
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const beforeShortcut = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, true));
    await act(() => terminalInput.focus());
    await userEvent.keyboard(`{/${modifier}}`);
    await act(() => terminalInput.blur());
    expect(
      rowRenders() - beforeShortcut,
      "thread rows re-rendered while opening the terminal with a quick Mod shortcut",
    ).toBe(0);

    const jumpLabelsSince = (start: number) =>
      vi
        .mocked(SortableThreadRow)
        .mock.calls.slice(start)
        .map(([props]) => props.jumpLabel)
        .filter((label) => label !== null);
    const beforeHold = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
    expect(jumpLabelsSince(beforeHold), "holding Mod showed no jump hints").toHaveLength(2);
    const beforeRelease = rowRenders();
    await userEvent.keyboard(`{/${modifier}}`);
    expect(rowRenders()).toBeGreaterThan(beforeRelease);
    expect(jumpLabelsSince(beforeRelease)).toEqual([]);
  });

  it("only re-renders affected thread rows when switching threads", async () => {
    // Keep visibility subscriptions fixed while counting route-driven renders.
    using _observer = stubGlobal("IntersectionObserver", undefined);
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });

    const activeProject = project("active");
    const threads = ["aa", "ba", "ca", "da"].map((activeOrderKey, index) => ({
      ...threadShell(activeProject.id, index),
      activeOrderKey,
    }));
    const keys = threads.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    );
    const settledThread = threads[1]!;
    const selection = useThreadSelectionStore.getState();
    selection.clearSelection();
    stack.defer(() => selection.clearSelection());
    stack.defer(() => ThreadUndo.invalidate("settle", keys[1]!));

    const settle = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    const shellStore = createStore(() => threads);
    vi.mocked(useQuietThreadShells).mockImplementation(function useTestThreadShells() {
      return useStore(shellStore);
    });
    vi.mocked(useThreadRouteTarget).mockReset();
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    vi.mocked(useOrchestrationCommand).mockReturnValue(settle);
    vi.mocked(readThreadShell).mockImplementation((ref) =>
      ref.threadId === settledThread.id && settle.mock.calls.length > 0
        ? { ...settledThread, settledOverride: "settled", settledAt: settledThread.createdAt }
        : null,
    );
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
      vi.mocked(readThreadShell).mockReset();
    });

    const root = createRootRoute({
      component: () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      ),
    });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/" }),
        createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/local/thread-0"] }),
      disableGlobalCatchBoundary: true,
    });
    vi.mocked(useThreadRunningTerminalIds).mockClear();
    await using screen = await render(
      <I18nProvider>
        <RouterProvider router={router} />
      </I18nProvider>,
      {
        // The sidebar needs real route params for each navigation.
        router: false,
      },
    );
    const row = (index: number) =>
      page.elementLocator(screen.container.querySelector(`[data-sidebar-row="${keys[index]}"]`)!);
    const unaffectedRowRenders = () =>
      vi.mocked(useThreadRunningTerminalIds).mock.calls.filter(([ref]) => {
        return ref.threadId === threads[2]!.id || ref.threadId === threads[3]!.id;
      }).length;
    await expect.element(row(0)).toHaveAttribute("aria-current", "page");
    const beforeSwitch = unaffectedRowRenders();
    expect(beforeSwitch).toBeGreaterThan(0);
    const previousVisits = useUiStateStore.getState().threadLastVisitedAtById;
    stack.defer(() => useUiStateStore.setState({ threadLastVisitedAtById: previousVisits }));
    await act(() =>
      useUiStateStore.getState().markThreadVisited(keys[0]!, "2026-01-01T00:00:00.000Z"),
    );
    expect(unaffectedRowRenders(), "a local visit re-rendered unrelated rows").toBe(beforeSwitch);

    await userEvent.click(screen.getByText("Thread 1", { exact: true }));
    await expect.element(row(1)).toHaveAttribute("aria-current", "page");
    expect(unaffectedRowRenders() - beforeSwitch, "unaffected row renders").toBe(0);

    const beforeTitleUpdate = unaffectedRowRenders();
    await act(() =>
      shellStore.setState(
        [{ ...threads[0]!, title: "Thread 0 updated" }, ...threads.slice(1)],
        true,
      ),
    );
    await expect.element(screen.getByText("Thread 0 updated", { exact: true })).toBeVisible();
    expect(unaffectedRowRenders(), "new character hints invalidated unrelated rows").toBe(
      beforeTitleUpdate,
    );

    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    await userEvent.click(screen.getByText("Thread 3", { exact: true }), { modifiers: [modifier] });
    expect(useThreadSelectionStore.getState().selectedThreadKeys).toEqual(new Set([keys[3]]));
    expect(router.state.location.pathname).toBe("/local/thread-1");

    await act(() => selection.clearSelection());
    await userEvent.click(row(1).getByRole("button", { name: "Settle thread", exact: true }));
    expect(settle).toHaveBeenCalledExactlyOnceWith({
      environmentId: settledThread.environmentId,
      input: { threadId: settledThread.id },
    });
    await expect.element(row(2)).toHaveAttribute("aria-current", "page");
  });
});

describe("sidebar thread rename", () => {
  // regression: #35151 an untouched rename wrote back the title it opened with over a newer one
  it.each(["{Enter}", "{Tab}"])(
    "ending an untouched rename with %s keeps a title that arrived while it was open",
    async (finish) => {
      const activeProject = project("active");
      const routeThreadRef: ScopedThreadRef = {
        environmentId: activeProject.environmentId,
        threadId: ThreadId.make("thread-0"),
      };
      const shellTitled = (title: string) => ({ ...threadShell(activeProject.id, 0), title });
      const updateMetadata = vi.fn().mockResolvedValue({ _tag: "Success" });
      vi.mocked(useOrchestrationCommand).mockReturnValue(updateMetadata);
      vi.mocked(readEnvironmentScope).mockReturnValue(true);
      vi.mocked(useEnvironmentScope).mockReturnValue(true);
      vi.mocked(useProjects).mockReturnValue([activeProject]);
      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Fix the login redirect")]);
      vi.mocked(useThreadRouteTarget).mockReturnValue({
        kind: "server",
        threadRef: routeThreadRef,
      });
      vi.mocked(useHandleNewThread).mockReturnValue({
        activeDraftThread: null,
        activeThread: null,
        defaultProjectRef: {
          environmentId: activeProject.environmentId,
          projectId: activeProject.id,
        },
        defaultProjectFallbackReady: true,
        handleNewThread: vi.fn().mockResolvedValue(null),
        routeDraftId: null,
        routeThreadRef,
      });
      const tree = () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      );
      await using screen = await render(tree());
      await userEvent.dblClick(screen.getByText("Fix the login redirect").first());
      const input = screen.getByRole("textbox", { name: "Thread title" });
      await expect.element(input).toHaveValue("Fix the login redirect");

      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Generated title")]);
      await screen.rerender(tree());
      await userEvent.keyboard(finish);

      await expect.element(input).not.toBeInTheDocument();
      expect(updateMetadata).not.toHaveBeenCalled();
    },
  );
});

describe("sidebar thread click", () => {
  // regression: #40715 macOS counts quick clicks on different rows, so the next row got detail 2 and was ignored
  it("opens another thread when the click arrives with a double-click count", async () => {
    const activeProject = project("active");
    const threads = [threadShell(activeProject.id, 0), threadShell(activeProject.id, 1)];
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-0" },
    );
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

    const openRow = screen.getByText("Thread 0").first().element();
    await act(() => {
      openRow.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }),
      );
    });
    expect(navigate).not.toHaveBeenCalled();

    const row = screen.getByText("Thread 1").first().element();
    await act(() => {
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
    });

    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ threadId: "thread-1" }) }),
    );
  });
});

describe("sidebar thread menu", () => {
  it("tells the menu whether the keyboard opened it", async () => {
    const activeProject = project("active");
    const thread = threadShell(activeProject.id, 0);
    const threadRef = { environmentId: activeProject.environmentId, threadId: thread.id };
    const show = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const row = screen.getByText("Thread 0").first();
    await expect.element(row).toBeInTheDocument();
    row.element().closest<HTMLElement>("[data-sidebar-row]")!.focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    expect(show.mock.lastCall?.[2]).toBe("keyboard");
    await userEvent.click(row, { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    expect(show.mock.lastCall?.[2]).toBe("mouse");
  });
});

describe("sidebar settled pagination", () => {
  it("keeps the viewport in place when showing more settled threads", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const focusController = createWorkspaceFocusController(document);
    stack.defer(() => focusController.dispose());
    let loading = false;
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      loading,
      retry: () => {
        loading = true;
      },
    }));
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${index}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    threads.unshift(threadShell(activeProject.id, 100));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: false,
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    await using screen = await render(
      <SidebarProvider
        {...workspaceAreaProps("sidebar", 0, "Threads")}
        style={{ height: 400, minHeight: 400 }}
      >
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const more = screen.getByRole("button", { name: "Show 25 more", exact: true });
    await expect.element(more).toBeInTheDocument();
    const moreButton = more.element() as HTMLButtonElement;
    const viewport = moreButton.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    viewport.style.height = "300px";
    viewport.style.maxHeight = "300px";
    moreButton.scrollIntoView({ block: "nearest" });
    const before = viewport.scrollTop;
    expect(before).toBeGreaterThan(0);
    moreButton.focus({ preventScroll: true });
    await act(() => moreButton.click());
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toHaveFocus();
    expect(viewport.scrollTop).toBe(before);
    const loadedRows = screen.container.querySelectorAll("[data-thread-item]").length;
    await act(() => moreButton.click());
    expect(screen.container.querySelectorAll("[data-thread-item]")).toHaveLength(loadedRows);
  });
});

describe("sidebar project quick archive", () => {
  it("archives a project from the project picker row without closing the menu and supports Undo", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const activeProject = project("active");
    const idleProject = project("idle");
    const serverConfig = {
      scratchWorkspaceRoot: null,
      shellThreadFamilies: false,
      environment: {
        capabilities: { projectOrganization: true },
      },
    } as unknown as EnvironmentServerConfig;
    const updateProject = vi.fn().mockResolvedValue({ _tag: "Success", value: undefined });
    const toastAdd = vi.spyOn(toastManager, "add").mockReturnValue("archive-toast");
    const toastClose = vi.spyOn(toastManager, "close").mockImplementation(() => {});
    stack.defer(() => {
      toastAdd.mockRestore();
      toastClose.mockRestore();
    });
    vi.mocked(useOrchestrationCommand).mockReturnValue(updateProject);
    vi.mocked(readEnvironmentScope).mockReturnValue(true);
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    vi.mocked(useEnvironmentsWithScope).mockReturnValue(new Set([activeProject.environmentId]));
    vi.mocked(readEnvironment).mockReturnValue({
      connection: { phase: "connected" },
      serverConfig,
    } as unknown as ReturnType<typeof readEnvironment>);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[activeProject.environmentId, serverConfig]]),
    );
    vi.mocked(useProjects).mockReturnValue([activeProject, idleProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([]);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByLabelText("Projects", { exact: true }));
    const searchInput = page.getByPlaceholder("Search projects...");
    await expect.element(searchInput).toBeVisible();

    const idleOption = page.getByRole("option", { name: "idle", exact: true });
    await userEvent.hover(idleOption);

    const archiveButton = document.querySelector<HTMLButtonElement>('button[title="Archive idle"]');
    expect(archiveButton).not.toBeNull();
    await userEvent.click(archiveButton!);

    await vi.waitFor(() =>
      expect(updateProject).toHaveBeenCalledWith({
        environmentId: idleProject.environmentId,
        input: { projectId: idleProject.id, archived: true },
      }),
    );
    await expect.element(searchInput).toBeVisible();

    await vi.waitFor(() =>
      expect(toastAdd).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "success",
          title: "Archived idle",
          actionProps: expect.objectContaining({ children: "Undo" }),
        }),
      ),
    );
    const toastArg = toastAdd.mock.lastCall?.[0] as {
      actionProps?: { onClick?: () => void };
    };
    toastArg.actionProps?.onClick?.();

    expect(toastClose).toHaveBeenCalledWith("archive-toast");
    await vi.waitFor(() =>
      expect(updateProject).toHaveBeenCalledWith({
        environmentId: idleProject.environmentId,
        input: { projectId: idleProject.id, archived: false },
      }),
    );
  });
});

describe("sidebar thread card project filter shortcut", () => {
  it("filters the sidebar to the thread's project from the card footer and toggles back to all projects", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const activeProject = project("active");
    const idleProject = project("idle");
    const activeThread = threadShell(activeProject.id, 0);
    const idleThread = threadShell(idleProject.id, 1);
    const serverConfig = {
      scratchWorkspaceRoot: null,
      shellThreadFamilies: false,
      environment: {
        capabilities: { projectOrganization: true },
      },
    } as unknown as EnvironmentServerConfig;
    const prevEnvImpl = vi.mocked(useEnvironmentIdentities).getMockImplementation();
    stack.defer(() => {
      if (prevEnvImpl) vi.mocked(useEnvironmentIdentities).mockImplementation(prevEnvImpl);
      else vi.mocked(useEnvironmentIdentities).mockReset();
    });
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      {
        environmentId: activeProject.environmentId,
        label: "yoyo",
      },
    ] as unknown as ReturnType<typeof useEnvironmentIdentities>);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[activeProject.environmentId, serverConfig]]),
    );
    vi.mocked(useProjects).mockReturnValue([activeProject, idleProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([activeThread, idleThread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(activeProject.environmentId, activeThread.id),
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: scopeThreadRef(activeProject.environmentId, activeThread.id),
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-0" },
    );

    await expect.element(screen.getByText("Thread 0").first()).toBeVisible();
    await expect.element(screen.getByText("Thread 1").first()).toBeVisible();

    const idleCard = screen.getByText("Thread 1").first();
    await userEvent.hover(idleCard);
    const enterButton = screen.getByRole("button", { name: "Filter to idle", exact: true });
    await expect.element(enterButton).toBeVisible();
    await userEvent.click(enterButton);

    await expect.element(screen.getByText("Thread 1").first()).toBeVisible();
    await expect.element(screen.getByText("Thread 0")).not.toBeInTheDocument();
    expect(screen.router!.state.location.pathname).toBe("/local/thread-0");

    await userEvent.hover(screen.getByText("Thread 1").first());
    const clearButton = screen.getByRole("button", { name: "Show all projects", exact: true });
    await expect.element(clearButton).toBeVisible();
    await userEvent.click(clearButton);

    await expect.element(screen.getByText("Thread 0").first()).toBeVisible();
    await expect.element(screen.getByText("Thread 1").first()).toBeVisible();
  });

  it("filters projects via the leftmost project rail, toggles back to All, and supports Alt+1/Alt+0", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    setProjectRailEnabled(true);
    stack.defer(() => setProjectRailEnabled(true));

    const activeProject = project("active");
    const idleProject = project("idle");
    const activeThread = threadShell(activeProject.id, 0);
    const idleThread = threadShell(idleProject.id, 1);
    const serverConfig = {
      scratchWorkspaceRoot: null,
      shellThreadFamilies: false,
      environment: {
        capabilities: { projectOrganization: true },
      },
    } as unknown as EnvironmentServerConfig;
    const prevEnvImpl = vi.mocked(useEnvironmentIdentities).getMockImplementation();
    stack.defer(() => {
      if (prevEnvImpl) vi.mocked(useEnvironmentIdentities).mockImplementation(prevEnvImpl);
      else vi.mocked(useEnvironmentIdentities).mockReset();
    });

    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      {
        environmentId: activeProject.environmentId,
        label: "yoyo",
      },
    ] as unknown as ReturnType<typeof useEnvironmentIdentities>);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[activeProject.environmentId, serverConfig]]),
    );
    vi.mocked(useProjects).mockReturnValue([activeProject, idleProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([activeThread, idleThread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(activeProject.environmentId, activeThread.id),
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: scopeThreadRef(activeProject.environmentId, activeThread.id),
    });

    const originalViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
    };

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-0" },
    );

    const rail = screen.getByTestId("sidebar-project-rail");
    await expect.element(rail).toBeVisible();
    await expect.element(screen.getByText("Thread 0").first()).toBeVisible();
    await expect.element(screen.getByText("Thread 1").first()).toBeVisible();

    // 1-click project icon in rail filters immediately to that project.
    const idleRailBtn = screen.getByTestId(`project-rail-item-${idleProject.id}`);
    await userEvent.click(idleRailBtn);
    await expect.element(screen.getByText("Thread 1").first()).toBeVisible();
    await expect.element(screen.getByText("Thread 0")).not.toBeInTheDocument();

    // Clicking the sole-selected project icon again returns to All projects.
    await userEvent.click(idleRailBtn);
    await expect.element(screen.getByText("Thread 0").first()).toBeVisible();
    await expect.element(screen.getByText("Thread 1").first()).toBeVisible();

    // Alt+1 selects the first project in the rail, Alt+0 returns to All projects.
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "1", code: "Digit1", altKey: true, bubbles: true }),
    );
    await expect.element(screen.getByText("Thread 0").first()).toBeVisible();
    await expect.element(screen.getByText("Thread 1")).not.toBeInTheDocument();

    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "0", code: "Digit0", altKey: true, bubbles: true }),
    );
    await expect.element(screen.getByText("Thread 0").first()).toBeVisible();
    await expect.element(screen.getByText("Thread 1").first()).toBeVisible();

    // Shift+F10 on a focused project rail icon triggers the keyboard context menu (macOS compatibility).
    const contextMenuSpy = vi.fn();
    const idleRailEl = idleRailBtn.element() as HTMLButtonElement;
    idleRailEl.addEventListener("contextmenu", contextMenuSpy);
    idleRailEl.focus();
    idleRailEl.dispatchEvent(
      new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }),
    );
    expect(contextMenuSpy).toHaveBeenCalledTimes(1);
    idleRailEl.removeEventListener("contextmenu", contextMenuSpy);

    // Short desktop windows (1280x360 and 1280x300) keep project items and Settings clickable without clipping.
    await page.viewport(1280, 300);
    const activeRailEl = screen.getByTestId(`project-rail-item-${activeProject.id}`).element();
    const settingsRailEl = screen.getByTestId("project-rail-settings").element();
    const { activeRailRect, settingsRailRect } = await vi.waitFor(() => {
      const activeRailRect = activeRailEl.getBoundingClientRect();
      const settingsRailRect = settingsRailEl.getBoundingClientRect();
      expect(activeRailRect.height).toBeGreaterThanOrEqual(30);
      expect(settingsRailRect.bottom).toBeLessThanOrEqual(300);
      return { activeRailRect, settingsRailRect };
    });
    expect(
      activeRailEl.contains(
        document.elementFromPoint(
          activeRailRect.left + activeRailRect.width / 2,
          activeRailRect.top + activeRailRect.height / 2,
        ),
      ),
    ).toBe(true);
    expect(
      settingsRailEl.contains(
        document.elementFromPoint(
          settingsRailRect.left + settingsRailRect.width / 2,
          settingsRailRect.top + settingsRailRect.height / 2,
        ),
      ),
    ).toBe(true);
    await page.viewport(1280, 800);

    // Turning the setting off hides the rail cleanly.
    setProjectRailEnabled(false);
    await expect.element(screen.getByTestId("sidebar-project-rail")).not.toBeInTheDocument();
  });

  it("renders blue running badges on the project rail for waiting subagent/thread-wait threads and clears them when background work finishes", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    setProjectRailEnabled(true);
    stack.defer(() => setProjectRailEnabled(true));

    const activeProject = project("active");
    const mediaProject = project("media");
    const daemonProject = project("daemon");
    const serverConfig = {
      scratchWorkspaceRoot: null,
      shellThreadFamilies: false,
      environment: {
        capabilities: { projectOrganization: true },
      },
    } as unknown as EnvironmentServerConfig;
    const prevEnvImpl = vi.mocked(useEnvironmentIdentities).getMockImplementation();
    stack.defer(() => {
      if (prevEnvImpl) vi.mocked(useEnvironmentIdentities).mockImplementation(prevEnvImpl);
      else vi.mocked(useEnvironmentIdentities).mockReset();
    });

    const activeRunningThread = {
      ...threadShell(activeProject.id, 0),
      runtime: {
        status: "running",
        activeRunId: "run-0",
        activityStartedAt: "2026-12-12T10:00:00.000Z",
      },
    } as unknown as EnvironmentThreadShell;
    const activeBlockedThread = {
      ...threadShell(activeProject.id, 1),
      runtime: {
        status: "running",
        activeRunId: "run-1",
        activityStartedAt: "2026-12-12T10:00:00.000Z",
      },
      blockedOnThreadWait: true,
    } as unknown as EnvironmentThreadShell;
    const mediaWaitingThread = {
      ...threadShell(mediaProject.id, 2),
      runtime: {
        status: "idle",
        activeRunId: null,
        activityStartedAt: null,
      },
      pendingBackgroundTasks: [
        {
          kind: "subagent",
          taskId: "sub-media-1",
          label: "Child researcher",
          startedAt: "2026-12-12T10:00:10.000Z",
        },
      ],
    } as unknown as EnvironmentThreadShell;
    const daemonOnlyThread = {
      ...threadShell(daemonProject.id, 3),
      runtime: {
        status: "completed",
        activeRunId: null,
        activityStartedAt: null,
      },
      pendingBackgroundTasks: [
        {
          kind: "command",
          taskId: "dev-server",
          label: "Dev server",
          awaited: false,
          startedAt: "2026-12-12T10:00:10.000Z",
        },
      ],
    } as unknown as EnvironmentThreadShell;

    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      {
        environmentId: activeProject.environmentId,
        label: "yoyo",
      },
    ] as unknown as ReturnType<typeof useEnvironmentIdentities>);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[activeProject.environmentId, serverConfig]]),
    );
    vi.mocked(useProjects).mockReturnValue([activeProject, mediaProject, daemonProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      activeRunningThread,
      activeBlockedThread,
      mediaWaitingThread,
      daemonOnlyThread,
    ]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(activeProject.environmentId, activeRunningThread.id),
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: scopeThreadRef(activeProject.environmentId, activeRunningThread.id),
    });

    const originalViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
    };

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-0" },
    );

    const allBtn = screen.getByTestId("project-rail-all");
    const mediaBtn = screen.getByTestId(`project-rail-item-${mediaProject.id}`);
    const activeBtn = screen.getByTestId(`project-rail-item-${activeProject.id}`);
    const daemonBtn = screen.getByTestId(`project-rail-item-${daemonProject.id}`);

    await expect.element(mediaBtn).toHaveAttribute("aria-label", "media (1 running)");
    expect(mediaBtn.element().querySelector(".bg-info")?.textContent).toBe("1");

    await expect.element(activeBtn).toHaveAttribute("aria-label", "active (2 running)");
    expect(activeBtn.element().querySelector(".bg-info")?.textContent).toBe("2");

    await expect.element(allBtn).toHaveAttribute("aria-label", "All projects (3 running)");
    expect(allBtn.element().querySelector(".bg-info")?.textContent).toBe("3");

    expect(daemonBtn.element().getAttribute("aria-label")).not.toContain("running");
    expect(daemonBtn.element().querySelector(".bg-info")).toBeNull();

    // Reverse state: once the subagent finishes and pendingBackgroundTasks clears, the badge disappears immediately.
    const mediaFinishedThread = {
      ...mediaWaitingThread,
      runtime: {
        status: "completed",
        activeRunId: null,
        activityStartedAt: null,
      },
      pendingBackgroundTasks: [],
    } as unknown as EnvironmentThreadShell;
    vi.mocked(useQuietThreadShells).mockReturnValue([
      activeRunningThread,
      activeBlockedThread,
      mediaFinishedThread,
      daemonOnlyThread,
    ]);
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    expect(mediaBtn.element().getAttribute("aria-label")).not.toContain("running");
    expect(mediaBtn.element().querySelector(".bg-info")).toBeNull();
    await expect.element(allBtn).toHaveAttribute("aria-label", "All projects (2 running)");
    expect(allBtn.element().querySelector(".bg-info")?.textContent).toBe("2");
  });

  it("opens an adaptive 3-column project overview card on hover of All projects with search, status filters, single-click, and Shift multi-select", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: true,
    });
    setProjectRailEnabled(true);
    stack.defer(() => setProjectRailEnabled(true));

    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const prevEnvImpl = vi.mocked(useEnvironmentIdentities).getMockImplementation();
    stack.defer(() => {
      if (prevEnvImpl) vi.mocked(useEnvironmentIdentities).mockImplementation(prevEnvImpl);
      else vi.mocked(useEnvironmentIdentities).mockReset();
    });
    const testServerConfig = {
      scratchWorkspaceRoot: null,
      shellThreadFamilies: false,
      environment: {
        capabilities: { projectOrganization: true },
      },
    } as unknown as EnvironmentServerConfig;

    const eightProjects = [
      project("alpha"),
      project("beta"),
      project("gamma"),
      project("delta"),
      project("epsilon"),
      project("zeta"),
      project("eta"),
      project("theta"),
    ];
    const runningThread = {
      ...threadShell(eightProjects[0]!.id, 0),
      runtime: {
        status: "running",
        activeRunId: null,
        activityStartedAt: "2026-12-12T10:00:00.000Z",
      },
    } as unknown as EnvironmentThreadShell;
    const idleThread = threadShell(eightProjects[1]!.id, 1);

    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: eightProjects[0]!.environmentId, label: "yoyo" },
    ] as unknown as ReturnType<typeof useEnvironmentIdentities>);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[eightProjects[0]!.environmentId, testServerConfig]]),
    );
    vi.mocked(useProjects).mockReturnValue(eightProjects);
    vi.mocked(useQuietThreadShells).mockReturnValue([runningThread, idleThread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(eightProjects[0]!.environmentId, runningThread.id),
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: eightProjects[0]!.environmentId,
        projectId: eightProjects[0]!.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: scopeThreadRef(eightProjects[0]!.environmentId, runningThread.id),
    });

    const originalViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
    };

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-0" },
    );

    const allBtn = screen.getByTestId("project-rail-all");
    await userEvent.hover(allBtn);

    const overview = page.getByTestId("project-rail-overview-popover");
    await expect.element(overview).toBeVisible();
    await expect.element(overview).toHaveAttribute("data-columns", "3");
    await expect
      .element(page.getByTestId(`project-overview-card-${eightProjects[0]!.id}`))
      .toBeVisible();
    await expect
      .element(page.getByTestId(`project-overview-card-${eightProjects[7]!.id}`))
      .toBeVisible();

    // Filter by Running keeps only the project with an active running thread.
    await userEvent.click(page.getByTestId("project-overview-filter-running"));
    await expect
      .element(page.getByTestId(`project-overview-card-${eightProjects[0]!.id}`))
      .toBeVisible();
    expect(
      document.querySelector(`[data-testid="project-overview-card-${eightProjects[1]!.id}"]`),
    ).toBeNull();

    // Reset via search mismatch + reset button.
    await userEvent.fill(page.getByTestId("project-overview-search"), "no-such-project");
    await expect.element(page.getByTestId("project-overview-reset-filters")).toBeVisible();
    await userEvent.click(page.getByTestId("project-overview-reset-filters"));
    await expect
      .element(page.getByTestId(`project-overview-card-${eightProjects[1]!.id}`))
      .toBeVisible();

    // Shift+click keeps the overview open for multi-select; plain click enters one project and closes it.
    await userEvent.keyboard("{Shift>}");
    await userEvent.click(page.getByTestId(`project-overview-card-${eightProjects[0]!.id}`));
    await userEvent.click(page.getByTestId(`project-overview-card-${eightProjects[1]!.id}`));
    await userEvent.keyboard("{/Shift}");
    await expect.element(overview).toBeVisible();
    await expect
      .element(page.getByTestId(`project-overview-card-${eightProjects[0]!.id}`))
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .element(page.getByTestId(`project-overview-card-${eightProjects[1]!.id}`))
      .toHaveAttribute("aria-pressed", "true");

    await userEvent.click(page.getByTestId(`project-overview-card-${eightProjects[2]!.id}`));
    await expect.element(overview).not.toBeInTheDocument();
    await expect.element(allBtn).toHaveAttribute("aria-pressed", "false");

    // Clicking All projects while scoped to a single project resets back to All projects.
    await userEvent.click(allBtn);
    await expect.element(allBtn).toHaveAttribute("aria-pressed", "true");
  });

  it("adapts project overview grid to 2 columns for small workspaces and toggles via Alt+0", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: true,
    });
    setProjectRailEnabled(true);
    stack.defer(() => setProjectRailEnabled(true));

    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const prevEnvImpl = vi.mocked(useEnvironmentIdentities).getMockImplementation();
    stack.defer(() => {
      if (prevEnvImpl) vi.mocked(useEnvironmentIdentities).mockImplementation(prevEnvImpl);
      else vi.mocked(useEnvironmentIdentities).mockReset();
    });
    const testServerConfig = {
      scratchWorkspaceRoot: null,
      shellThreadFamilies: false,
      environment: {
        capabilities: { projectOrganization: true },
      },
    } as unknown as EnvironmentServerConfig;

    const fourProjects = [project("one"), project("two"), project("three"), project("four")];
    const t0 = threadShell(fourProjects[0]!.id, 0);

    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: fourProjects[0]!.environmentId, label: "yoyo" },
    ] as unknown as ReturnType<typeof useEnvironmentIdentities>);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[fourProjects[0]!.environmentId, testServerConfig]]),
    );
    vi.mocked(useProjects).mockReturnValue(fourProjects);
    vi.mocked(useQuietThreadShells).mockReturnValue([t0]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(fourProjects[0]!.environmentId, t0.id),
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: fourProjects[0]!.environmentId,
        projectId: fourProjects[0]!.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: scopeThreadRef(fourProjects[0]!.environmentId, t0.id),
    });

    const originalViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
    };

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-0" },
    );

    const allBtn = screen.getByTestId("project-rail-all");
    await expect.element(allBtn).toHaveAttribute("aria-pressed", "true");

    // Alt+0 while already on All projects toggles the overview card open and adapts to 2 columns.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "0", code: "Digit0", altKey: true }));
    const overview = page.getByTestId("project-rail-overview-popover");
    await expect.element(overview).toBeVisible();
    await expect.element(overview).toHaveAttribute("data-columns", "2");

    // Alt+0 again closes it cleanly.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "0", code: "Digit0", altKey: true }));
    await expect.element(overview).not.toBeInTheDocument();
  });

  it("protects project overview against quick-click hover reopen, IME Enter, grouped nav drift, and live-reorder highlight drift", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: true,
    });
    setProjectRailEnabled(true);
    stack.defer(() => setProjectRailEnabled(true));
    const prevEnvImpl = vi.mocked(useEnvironmentIdentities).getMockImplementation();
    stack.defer(() => {
      if (prevEnvImpl) vi.mocked(useEnvironmentIdentities).mockImplementation(prevEnvImpl);
      else vi.mocked(useEnvironmentIdentities).mockReset();
    });
    const testServerConfig = {
      scratchWorkspaceRoot: null,
      shellThreadFamilies: false,
      environment: {
        capabilities: { projectOrganization: true },
      },
    } as unknown as EnvironmentServerConfig;

    const sevenProjects = [
      { ...project("alpha"), pinnedAt: "2026-12-01T00:00:00.000Z" },
      project("beta"),
      project("charlie"),
      project("delta"),
      project("echo"),
      project("foxtrot"),
      project("golf"),
    ];

    const makeRunning = (projectId: ProjectId, idx: number) =>
      ({
        ...threadShell(projectId, idx),
        runtime: {
          status: "running",
          activeRunId: `run-${idx}`,
          activityStartedAt: "2026-12-12T10:00:00.000Z",
        },
      }) as unknown as EnvironmentThreadShell;

    const betaRunning = makeRunning(sevenProjects[1]!.id, 1);
    const echoRunning = makeRunning(sevenProjects[4]!.id, 4);
    const alphaIdle = threadShell(sevenProjects[0]!.id, 0);

    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: sevenProjects[0]!.environmentId, label: "yoyo" },
    ] as unknown as ReturnType<typeof useEnvironmentIdentities>);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[sevenProjects[0]!.environmentId, testServerConfig]]),
    );
    vi.mocked(useProjects).mockReturnValue(sevenProjects);
    vi.mocked(useQuietThreadShells).mockReturnValue([alphaIdle, betaRunning, echoRunning]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(sevenProjects[0]!.environmentId, alphaIdle.id),
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: sevenProjects[0]!.environmentId,
        projectId: sevenProjects[0]!.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: scopeThreadRef(sevenProjects[0]!.environmentId, alphaIdle.id),
    });

    const originalViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
    };

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-0" },
    );

    const allBtn = screen.getByTestId("project-rail-all");
    const betaRailBtn = screen.getByTestId(`project-rail-item-${sevenProjects[1]!.id}`);

    // 1. Quick click on All projects while scoped resets to All and stays closed past the 180ms hover delay.
    await userEvent.click(betaRailBtn);
    await expect.element(allBtn).toHaveAttribute("aria-pressed", "false");
    {
      using _timers = fakeTimers();
      await userEvent.hover(allBtn);
      await vi.advanceTimersByTimeAsync(45);
      await userEvent.click(allBtn);
      await vi.advanceTimersByTimeAsync(250);
      expect(allBtn.element().getAttribute("aria-pressed")).toBe("true");
      expect(document.querySelector('[data-testid="project-rail-overview-popover"]')).toBeNull();
    }

    // Moving pointer away clears hover suppression so the next hover opens normally.
    await userEvent.hover(betaRailBtn);
    await userEvent.hover(allBtn);
    const overview = page.getByTestId("project-rail-overview-popover");
    await expect.element(overview).toBeVisible();
    await expect.element(page.getByText("Pinned (1)")).toBeVisible();

    // 2. IME composition Enter (isComposing=true / keyCode=229) in search must not select a project.
    const searchEl = page.getByTestId("project-overview-search").element() as HTMLInputElement;
    await userEvent.fill(page.getByTestId("project-overview-search"), "alpha");
    searchEl.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    const ime229 = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    Object.defineProperty(ime229, "keyCode", { value: 229 });
    searchEl.dispatchEvent(ime229);
    await expect.element(overview).toBeVisible();
    await expect.element(allBtn).toHaveAttribute("aria-pressed", "true");

    // Clear search to test grouped grid navigation & status-tab keyboard isolation.
    await userEvent.fill(page.getByTestId("project-overview-search"), "");

    // 3. Grouped nav: alpha is sole pinned card on row 0; ArrowDown lands on beta (row 1 col 0), not delta.
    const alphaCard = page
      .getByTestId(`project-overview-card-${sevenProjects[0]!.id}`)
      .element() as HTMLButtonElement;
    const betaCard = page
      .getByTestId(`project-overview-card-${sevenProjects[1]!.id}`)
      .element() as HTMLButtonElement;
    const foxtrotCard = page
      .getByTestId(`project-overview-card-${sevenProjects[5]!.id}`)
      .element() as HTMLButtonElement;
    const golfCard = page
      .getByTestId(`project-overview-card-${sevenProjects[6]!.id}`)
      .element() as HTMLButtonElement;
    alphaCard.focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(betaCard);

    // Tab-focused foxtrot pressing ArrowRight moves to golf rather than jumping back to alpha.
    foxtrotCard.focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(golfCard);

    // Status filter tab pressing ArrowRight must not hijack focus onto project cards.
    const runningTab = page
      .getByTestId("project-overview-filter-running")
      .element() as HTMLButtonElement;
    runningTab.focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(runningTab);

    // 4. Live reorder inside the SAME section under Running preserves highlighted projectKey (echo) even with a stationary pointer.
    await userEvent.click(page.getByTestId("project-overview-filter-running"));
    await userEvent.hover(page.getByTestId(`project-overview-card-${sevenProjects[4]!.id}`));

    // charlie (same unpinned section, ahead of echo) starts running while pointer stays stationary over echo's old slot.
    const charlieRunning = makeRunning(sevenProjects[2]!.id, 2);
    const alphaRunning = makeRunning(sevenProjects[0]!.id, 0);
    vi.mocked(useQuietThreadShells).mockReturnValue([betaRunning, charlieRunning, echoRunning]);
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    searchEl.focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(overview).not.toBeInTheDocument();
    await expect
      .element(screen.getByTestId(`project-rail-item-${sevenProjects[4]!.id}`))
      .toHaveAttribute("aria-pressed", "true");

    // 4b. Moving pointer off the card and back to the exact same coordinates after reorder updates highlight to the new card there.
    await userEvent.click(allBtn);
    await expect.element(allBtn).toHaveAttribute("aria-pressed", "true");
    vi.mocked(useQuietThreadShells).mockReturnValue([betaRunning, echoRunning]);
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "0", code: "Digit0", altKey: true }));
    await expect.element(overview).toBeVisible();
    await userEvent.click(page.getByTestId("project-overview-filter-running"));
    const echoSlotCard = page
      .getByTestId(`project-overview-card-${sevenProjects[4]!.id}`)
      .element() as HTMLButtonElement;
    const echoSlotRect = echoSlotCard.getBoundingClientRect();
    const slotX = Math.round(echoSlotRect.left + echoSlotRect.width / 2);
    const slotY = Math.round(echoSlotRect.top + echoSlotRect.height / 2);
    echoSlotCard.dispatchEvent(
      new PointerEvent("pointermove", { clientX: slotX, clientY: slotY, bubbles: true }),
    );
    const overviewEl = overview.element() as HTMLElement;
    overviewEl.dispatchEvent(
      new PointerEvent("pointermove", { clientX: slotX, clientY: slotY - 24, bubbles: true }),
    );
    vi.mocked(useQuietThreadShells).mockReturnValue([betaRunning, charlieRunning, echoRunning]);
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const charlieInOldSlot = page
      .getByTestId(`project-overview-card-${sevenProjects[2]!.id}`)
      .element() as HTMLButtonElement;
    charlieInOldSlot.dispatchEvent(
      new PointerEvent("pointermove", { clientX: slotX, clientY: slotY, bubbles: true }),
    );
    const searchReturn = page.getByTestId("project-overview-search").element() as HTMLInputElement;
    searchReturn.focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(overview).not.toBeInTheDocument();
    await expect
      .element(screen.getByTestId(`project-rail-item-${sevenProjects[2]!.id}`))
      .toHaveAttribute("aria-pressed", "true");

    // Reopen under Running, highlight echo, then stop echo so it vanishes; Enter must not silently select alpha/beta.
    await userEvent.click(allBtn);
    await expect.element(allBtn).toHaveAttribute("aria-pressed", "true");
    vi.mocked(useQuietThreadShells).mockReturnValue([alphaRunning, betaRunning, echoRunning]);
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "0", code: "Digit0", altKey: true }));
    await expect.element(overview).toBeVisible();
    await userEvent.click(page.getByTestId("project-overview-filter-running"));
    await userEvent.hover(page.getByTestId(`project-overview-card-${sevenProjects[4]!.id}`));
    vi.mocked(useQuietThreadShells).mockReturnValue([alphaRunning, betaRunning]);
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const searchElAfter = page.getByTestId("project-overview-search").element() as HTMLInputElement;
    searchElAfter.focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(overview).toBeVisible();
    await expect.element(allBtn).toHaveAttribute("aria-pressed", "true");

    // 5. Narrow viewport (690px): 7 projects render in 2 columns (sm:grid-cols-2), so ArrowDown in Others steps by 2.
    await userEvent.click(page.getByTestId("project-overview-filter-all"));
    await page.viewport(690, 800);
    const betaNarrowCard = page
      .getByTestId(`project-overview-card-${sevenProjects[1]!.id}`)
      .element() as HTMLButtonElement;
    const deltaNarrowCard = page
      .getByTestId(`project-overview-card-${sevenProjects[3]!.id}`)
      .element() as HTMLButtonElement;
    betaNarrowCard.focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(deltaNarrowCard);
    await page.viewport(1280, 800);

    // 6. Long project list (36 projects): ArrowUp from search scrolls the last card into view while keeping search focused.
    const manyProjects = Array.from({ length: 36 }, (_, idx) =>
      project(`p-${String(idx + 1).padStart(2, "0")}`),
    );
    vi.mocked(useProjects).mockReturnValue(manyProjects);
    vi.mocked(useQuietThreadShells).mockReturnValue([threadShell(manyProjects[0]!.id, 0)]);
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const searchMany = page.getByTestId("project-overview-search").element() as HTMLInputElement;
    searchMany.focus();
    await userEvent.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(searchMany);
    const lastCard = page
      .getByTestId(`project-overview-card-${manyProjects[35]!.id}`)
      .element() as HTMLButtonElement;
    const scrollBox = lastCard.closest<HTMLElement>(".overflow-y-auto");
    expect(scrollBox).not.toBeNull();
    expect(scrollBox!.scrollTop).toBeGreaterThan(0);
    expect(lastCard.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      scrollBox!.getBoundingClientRect().bottom + 2,
    );
  });

  it("lists recently completed conversations in both the project overview popover and sidebar filter without vanishing after click", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: true,
    });
    setProjectRailEnabled(true);
    stack.defer(() => setProjectRailEnabled(true));

    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const prevEnvImpl = vi.mocked(useEnvironmentIdentities).getMockImplementation();
    stack.defer(() => {
      if (prevEnvImpl) vi.mocked(useEnvironmentIdentities).mockImplementation(prevEnvImpl);
      else vi.mocked(useEnvironmentIdentities).mockReset();
    });
    const testServerConfig = {
      scratchWorkspaceRoot: null,
      shellThreadFamilies: false,
      environment: {
        capabilities: { projectOrganization: true },
      },
    } as unknown as EnvironmentServerConfig;

    const alphaProject = project("alpha");
    const betaProject = project("beta");
    const newestRead = {
      ...threadShell(betaProject.id, 0),
      title: "Beta Build Summary",
      lastVisitedAt: "2026-12-30T10:12:00.000Z",
      latestRun: {
        runId: RunId.make("run-recent-1"),
        status: "completed",
        requestedAt: "2026-12-30T10:09:00.000Z",
        startedAt: "2026-12-30T10:09:00.000Z",
        completedAt: "2026-12-30T10:10:00.000Z",
        assistantMessageId: null,
      },
    } as unknown as EnvironmentThreadShell;
    const midUnread = {
      ...threadShell(alphaProject.id, 1),
      title: "Alpha Release Draft",
      lastVisitedAt: "2026-12-30T09:00:00.000Z",
      latestRun: {
        runId: RunId.make("run-recent-2"),
        status: "completed",
        requestedAt: "2026-12-30T10:04:00.000Z",
        startedAt: "2026-12-30T10:04:00.000Z",
        completedAt: "2026-12-30T10:06:00.000Z",
        assistantMessageId: null,
      },
    } as unknown as EnvironmentThreadShell;
    const runningNow = {
      ...threadShell(alphaProject.id, 2),
      title: "Alpha Live Sync",
      runtime: {
        status: "running",
        activeRunId: null,
        activityStartedAt: "2026-12-30T10:14:00.000Z",
      },
      latestRun: {
        runId: RunId.make("run-recent-3"),
        status: "completed",
        requestedAt: "2026-12-30T10:00:00.000Z",
        startedAt: "2026-12-30T10:00:00.000Z",
        completedAt: "2026-12-30T10:01:00.000Z",
        assistantMessageId: null,
      },
    } as unknown as EnvironmentThreadShell;

    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: alphaProject.environmentId, label: "local-dev" },
    ] as unknown as ReturnType<typeof useEnvironmentIdentities>);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[alphaProject.environmentId, testServerConfig]]),
    );
    vi.mocked(useProjects).mockReturnValue([alphaProject, betaProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([midUnread, runningNow, newestRead]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(alphaProject.environmentId, midUnread.id),
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: alphaProject.environmentId,
        projectId: alphaProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: scopeThreadRef(alphaProject.environmentId, midUnread.id),
    });

    const originalViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
    };

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: `/local/${midUnread.id}` },
    );

    // 1. Sidebar filter bar Recent tab lists both read & unread completions newest-first, excluding running.
    await userEvent.click(screen.getByTestId("sidebar-filter-recent"));
    const recentRows = Array.from(
      document.querySelectorAll<HTMLElement>("li[data-thread-item]"),
    ).map((el) => el.dataset.threadItem);
    expect(recentRows).toEqual([
      `${betaProject.environmentId}:${newestRead.id}`,
      `${alphaProject.environmentId}:${midUnread.id}`,
    ]);

    // 2. Focus alpha project on the rail, then open ProjectRailOverviewPopover -> Recent tab.
    await userEvent.click(screen.getByTestId(`project-rail-item-${alphaProject.id}`));
    await expect
      .element(screen.getByTestId(`project-rail-item-${alphaProject.id}`))
      .toHaveAttribute("aria-pressed", "true");

    await userEvent.hover(screen.getByTestId("project-rail-all"));
    const overview = page.getByTestId("project-rail-overview-popover");
    await expect.element(overview).toBeVisible();

    await userEvent.click(page.getByTestId("project-overview-filter-recent"));
    const recentCards = Array.from(
      overview.element().querySelectorAll<HTMLElement>("[data-project-overview-key]"),
    ).map((el) => el.getAttribute("data-project-overview-key"));
    expect(recentCards).toEqual([
      `${betaProject.environmentId}:${newestRead.id}`,
      `${alphaProject.environmentId}:${midUnread.id}`,
    ]);
    expect(
      overview
        .element()
        .querySelector(`[data-testid="project-overview-recent-card-${runningNow.id}"]`),
    ).toBeNull();
    // Active thread is clearly marked Current on its card.
    await expect
      .element(page.getByTestId(`project-overview-recent-card-${midUnread.id}`))
      .toHaveAttribute("aria-current", "page");

    // 3. Search filters recent completions by thread title; clicking jumps directly to that thread & project.
    await userEvent.fill(page.getByTestId("project-overview-search"), "Summary");
    expect(
      overview
        .element()
        .querySelector(`[data-testid="project-overview-recent-card-${midUnread.id}"]`),
    ).toBeNull();
    await userEvent.click(page.getByTestId(`project-overview-recent-card-${newestRead.id}`));
    await expect.element(overview).not.toBeInTheDocument();
    expect(screen.router?.state.location.pathname).toContain(`/${newestRead.id}`);
    // Cross-project jump switched rail focus directly to betaProject rather than dumping to All.
    await expect
      .element(screen.getByTestId(`project-rail-item-${betaProject.id}`))
      .toHaveAttribute("aria-pressed", "true");
  });

  it("shows the department quick filter bar in single-project scope, flattens collapsed departments, and routes + to the active department", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: true,
    });
    setProjectRailEnabled(true);
    stack.defer(() => setProjectRailEnabled(true));
    const activeProject = project("active");
    const idleProject = project("idle");
    const activeThread = threadShell(activeProject.id, 0);
    const looseThread = threadShell(activeProject.id, 2);
    const idleThread = threadShell(idleProject.id, 1);

    const activeProjectGroup = buildSidebarProjectSnapshots({
      projects: [activeProject, idleProject],
      settings: {
        sidebarProjectGroupingMode: DEFAULT_CLIENT_SETTINGS.sidebarProjectGroupingMode,
        sidebarProjectGroupingOverrides: DEFAULT_CLIENT_SETTINGS.sidebarProjectGroupingOverrides,
      },
      primaryEnvironmentId: activeProject.environmentId,
      resolveEnvironmentLabel: () => null,
    }).find((group) => group.id === activeProject.id)!;

    resetProjectDepartmentsForTests();
    sidebarDepartmentFilterStore.getState().clearProjectFilter(activeProjectGroup.projectKey);
    stack.defer(() => {
      resetProjectDepartmentsForTests();
      sidebarDepartmentFilterStore.getState().clearProjectFilter(activeProjectGroup.projectKey);
    });
    const activeThreadKey = scopedThreadKey(
      scopeThreadRef(activeThread.environmentId, activeThread.id),
    );
    const createdDept = await createProjectDepartment({
      id: "dept-eng-live",
      projectKey: activeProjectGroup.projectKey,
      name: "Engineering",
      icon: "code",
      color: "blue",
      threadKeys: [activeThreadKey],
    });
    expect(createdDept.ok).toBe(true);
    // Collapse Engineering so Thread 0 is hidden under its department folder in All view.
    await toggleProjectDepartmentCollapsed("dept-eng-live");

    const serverConfig = {
      scratchWorkspaceRoot: null,
      shellThreadFamilies: false,
      environment: {
        capabilities: { projectOrganization: true },
      },
    } as unknown as EnvironmentServerConfig;
    const prevEnvImpl = vi.mocked(useEnvironmentIdentities).getMockImplementation();
    stack.defer(() => {
      if (prevEnvImpl) vi.mocked(useEnvironmentIdentities).mockImplementation(prevEnvImpl);
      else vi.mocked(useEnvironmentIdentities).mockReset();
    });

    const handleNewThread = vi.fn().mockResolvedValue({
      threadId: ThreadId.make("created-in-eng"),
    });
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      {
        environmentId: activeProject.environmentId,
        label: "yoyo",
      },
    ] as unknown as ReturnType<typeof useEnvironmentIdentities>);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[activeProject.environmentId, serverConfig]]),
    );
    vi.mocked(useProjects).mockReturnValue([activeProject, idleProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([activeThread, looseThread, idleThread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(activeProject.environmentId, looseThread.id),
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread,
      routeDraftId: null,
      routeThreadRef: scopeThreadRef(activeProject.environmentId, looseThread.id),
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-2" },
    );

    // Hidden in All-projects scope.
    await expect
      .element(screen.getByTestId("sidebar-department-filter-bar"))
      .not.toBeInTheDocument();

    // Scope to activeProject via project rail -> bar appears, Engineering folder stays collapsed.
    await userEvent.click(screen.getByTestId(`project-rail-item-${activeProject.id}`));
    await expect.element(screen.getByTestId("sidebar-department-filter-bar")).toBeVisible();
    await expect.element(screen.getByText("Thread 2").first()).toBeVisible();
    await expect.element(screen.getByText("Thread 0")).not.toBeInTheDocument();

    // Click Engineering chip -> flattens collapsed folder immediately, reveals Thread 0 & quick actions.
    const engChip = screen.container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-department-chip"][data-department-id="dept-eng-live"]',
    )!;
    const originalOffset = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "offsetTop",
    )!.get!;
    const measuredRows = vi.fn();
    await act(async () => {
      using _offsets = vi
        .spyOn(HTMLElement.prototype, "offsetTop", "get")
        .mockImplementation(function (this: HTMLElement) {
          if (this.hasAttribute("data-sidebar-row")) measuredRows(this);
          return originalOffset.call(this);
        });
      engChip.click();
    });
    expect(measuredRows).not.toHaveBeenCalled();
    await expect.element(screen.getByText("Thread 0").first()).toBeVisible();
    await expect.element(screen.getByText("Thread 2")).not.toBeInTheDocument();
    await expect.element(screen.getByTestId("sidebar-department-quick-actions")).toBeVisible();

    // Persisted collapsed state must NOT have been mutated.
    expect(
      getProjectDepartmentsSnapshot().find((dept) => dept.id === "dept-eng-live")?.collapsed,
    ).toBe(true);

    // Top + button creates inside Engineering and assigns the new thread to Engineering.
    await userEvent.click(screen.getByRole("button", { name: "New thread", exact: true }).first());
    const expectedCreatedKey = scopedThreadKey(
      scopeThreadRef(activeProject.environmentId, ThreadId.make("created-in-eng")),
    );
    await vi.waitFor(() => {
      const eng = getProjectDepartmentsSnapshot().find((dept) => dept.id === "dept-eng-live");
      expect(eng?.threadKeys).toContain(expectedCreatedKey);
    });

    // Clicking Engineering again toggles back to All and restores the collapsed folder.
    await userEvent.click(engChip);
    await expect.element(screen.getByText("Thread 2").first()).toBeVisible();
    await expect.element(screen.getByText("Thread 0")).not.toBeInTheDocument();
    await expect
      .element(screen.getByTestId("sidebar-department-quick-actions"))
      .not.toBeInTheDocument();

    // Return to All-projects scope so subsequent tests start cleanly.
    await userEvent.click(screen.getByTestId(`project-rail-item-${activeProject.id}`));
    await expect
      .element(screen.getByTestId("sidebar-department-filter-bar"))
      .not.toBeInTheDocument();
  });

  it("hides out-of-department drafts and unloaded project settled counts when filtering an empty department", async () => {
    const initialDrafts = useComposerDraftStore.getState();
    using stack = new DisposableStack();
    stack.defer(() => useComposerDraftStore.setState(initialDrafts, true));
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: false,
    });
    setProjectRailEnabled(true);
    stack.defer(() => setProjectRailEnabled(true));

    const activeProject = project("active");
    const idleProject = project("idle");
    const looseThread = threadShell(activeProject.id, 2);
    const idleThread = threadShell(idleProject.id, 1);

    const activeProjectGroup = buildSidebarProjectSnapshots({
      projects: [activeProject, idleProject],
      settings: {
        sidebarProjectGroupingMode: DEFAULT_CLIENT_SETTINGS.sidebarProjectGroupingMode,
        sidebarProjectGroupingOverrides: DEFAULT_CLIENT_SETTINGS.sidebarProjectGroupingOverrides,
      },
      primaryEnvironmentId: activeProject.environmentId,
      resolveEnvironmentLabel: () => null,
    }).find((group) => group.id === activeProject.id)!;

    resetProjectDepartmentsForTests();
    sidebarDepartmentFilterStore.getState().clearProjectFilter(activeProjectGroup.projectKey);
    stack.defer(() => {
      resetProjectDepartmentsForTests();
      sidebarDepartmentFilterStore.getState().clearProjectFilter(activeProjectGroup.projectKey);
    });

    const createdDept = await createProjectDepartment({
      id: "dept-empty-eng",
      projectKey: activeProjectGroup.projectKey,
      name: "Engineering",
      icon: "code",
      color: "blue",
      threadKeys: [],
    });
    expect(createdDept.ok).toBe(true);

    // Add an unassigned unsent draft in the same project.
    const looseDraftId = DraftId.make("loose-project-draft");
    initialDrafts.setProjectDraftThreadId(
      scopeProjectRef(activeProject.environmentId, activeProject.id),
      looseDraftId,
      {
        threadId: ThreadId.make("loose-draft-thread"),
        createdAt: "2026-11-28T10:00:00.000Z",
      },
    );
    initialDrafts.setPrompt(looseDraftId, "Unassigned project draft");

    // Simulate 5 unloaded older settled threads on the server for the project scope.
    const seenShelfCalls: Array<{
      readonly scopesLength: number;
      readonly expanded: boolean;
      readonly visibleCount: number;
    }> = [];
    const prevOlderShelfImpl = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation();
    stack.defer(() => {
      if (prevOlderShelfImpl) {
        vi.mocked(shelfHooks.useOlderSettledShelf).mockImplementation(prevOlderShelfImpl);
      } else {
        vi.mocked(shelfHooks.useOlderSettledShelf).mockRestore();
      }
    });
    vi.mocked(shelfHooks.useOlderSettledShelf).mockImplementation(
      ({ scopes, expanded, visibleCount }) => {
        seenShelfCalls.push({ scopesLength: scopes.length, expanded, visibleCount });
        return {
          environments: new Map(),
          visibleCount,
          pages: new Map(),
          grow: vi.fn(),
          isListed: () => true,
          unloadedCount: () => (scopes.length > 0 ? 5 : 0),
          loading: false,
          failed: false,
          retry: vi.fn(),
        };
      },
    );

    const serverConfig = {
      scratchWorkspaceRoot: null,
      shellThreadFamilies: false,
      environment: {
        capabilities: { projectOrganization: true },
      },
    } as unknown as EnvironmentServerConfig;
    const prevEnvImpl = vi.mocked(useEnvironmentIdentities).getMockImplementation();
    stack.defer(() => {
      if (prevEnvImpl) vi.mocked(useEnvironmentIdentities).mockImplementation(prevEnvImpl);
      else vi.mocked(useEnvironmentIdentities).mockReset();
    });

    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      {
        environmentId: activeProject.environmentId,
        label: "yoyo",
      },
    ] as unknown as ReturnType<typeof useEnvironmentIdentities>);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[activeProject.environmentId, serverConfig]]),
    );
    vi.mocked(useProjects).mockReturnValue([activeProject, idleProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([looseThread, idleThread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(activeProject.environmentId, looseThread.id),
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: scopeThreadRef(activeProject.environmentId, looseThread.id),
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-2" },
    );

    // Scope to activeProject -> unassigned draft and unloaded project settled count (5) both show.
    await userEvent.click(screen.getByTestId(`project-rail-item-${activeProject.id}`));
    await expect.element(screen.getByTestId("sidebar-department-filter-bar")).toBeVisible();
    await expect.element(screen.getByText("Unassigned project draft")).toBeVisible();
    await expect.element(screen.getByText("Settled")).toBeVisible();

    // Select the empty Engineering department:
    // 1) Out-of-department draft must be hidden.
    // 2) Unloaded project settled count must NOT leak into Engineering (no Settled shelf, exact empty copy).
    // 3) Empty state and "Show all" reset button must appear and restore the All view on click.
    const engChip = screen.container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-department-chip"][data-department-id="dept-empty-eng"]',
    )!;
    await userEvent.click(engChip);

    await expect.element(screen.getByText("Unassigned project draft")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Settled")).not.toBeInTheDocument();
    await expect.element(screen.getByText("No threads in Engineering yet")).toBeVisible();
    // Shelf keeps its project scope mounted (no page release) while pausing extra fetches (visibleCount=0).
    const filteredShelfCall = seenShelfCalls.at(-1);
    expect(filteredShelfCall?.scopesLength).toBeGreaterThan(0);
    expect(filteredShelfCall?.visibleCount).toBe(0);

    const showAllButton = screen.getByRole("button", { name: "Show all", exact: true });
    await expect.element(showAllButton).toBeVisible();
    await userEvent.click(showAllButton);

    await expect.element(screen.getByText("Unassigned project draft")).toBeVisible();
    await expect.element(screen.getByText("Settled")).toBeVisible();

    // Return to All-projects scope cleanly.
    await userEvent.click(screen.getByTestId(`project-rail-item-${activeProject.id}`));
    await expect
      .element(screen.getByTestId("sidebar-department-filter-bar"))
      .not.toBeInTheDocument();
  });

  it("keeps already-mounted older settled threads of a department intact when switching to that department", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: false,
    });
    setProjectRailEnabled(true);
    stack.defer(() => setProjectRailEnabled(true));

    const activeProject = project("active");
    const idleProject = project("idle");
    const looseActiveThread = threadShell(activeProject.id, 2);
    const engOlderSettledThread = makeThreadFixture({
      environmentId: activeProject.environmentId,
      id: ThreadId.make("eng-older-settled"),
      projectId: activeProject.id,
      title: "Older settled eng thread",
      settledOverride: "settled",
      settledAt: "2026-01-01T00:00:00.000Z",
    });
    const idleThread = threadShell(idleProject.id, 1);

    const activeProjectGroup = buildSidebarProjectSnapshots({
      projects: [activeProject, idleProject],
      settings: {
        sidebarProjectGroupingMode: DEFAULT_CLIENT_SETTINGS.sidebarProjectGroupingMode,
        sidebarProjectGroupingOverrides: DEFAULT_CLIENT_SETTINGS.sidebarProjectGroupingOverrides,
      },
      primaryEnvironmentId: activeProject.environmentId,
      resolveEnvironmentLabel: () => null,
    }).find((group) => group.id === activeProject.id)!;

    resetProjectDepartmentsForTests();
    sidebarDepartmentFilterStore.getState().clearProjectFilter(activeProjectGroup.projectKey);
    stack.defer(() => {
      resetProjectDepartmentsForTests();
      sidebarDepartmentFilterStore.getState().clearProjectFilter(activeProjectGroup.projectKey);
    });

    const engSettledKey = scopedThreadKey(
      scopeThreadRef(engOlderSettledThread.environmentId, engOlderSettledThread.id),
    );
    const createdDept = await createProjectDepartment({
      id: "dept-settled-eng",
      projectKey: activeProjectGroup.projectKey,
      name: "Engineering",
      icon: "code",
      color: "blue",
      threadKeys: [engSettledKey],
    });
    expect(createdDept.ok).toBe(true);

    // Track whether the shelf ever drops scopes or expanded state (which would unmount loaded rows).
    let droppedMount = false;
    let sawExpandedInAll = false;
    const prevOlderShelfImpl = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation();
    stack.defer(() => {
      if (prevOlderShelfImpl) {
        vi.mocked(shelfHooks.useOlderSettledShelf).mockImplementation(prevOlderShelfImpl);
      } else {
        vi.mocked(shelfHooks.useOlderSettledShelf).mockRestore();
      }
    });
    vi.mocked(shelfHooks.useOlderSettledShelf).mockImplementation(
      ({ scopes, expanded, visibleCount }) => {
        if (expanded && scopes.length > 0) sawExpandedInAll = true;
        if (sawExpandedInAll && (!expanded || scopes.length === 0)) droppedMount = true;
        return {
          environments: new Map(),
          visibleCount,
          pages: new Map(),
          grow: vi.fn(),
          isListed: () => true,
          unloadedCount: () => (scopes.length > 0 ? 4 : 0),
          loading: false,
          failed: false,
          retry: vi.fn(),
        };
      },
    );

    const serverConfig = {
      scratchWorkspaceRoot: null,
      shellThreadFamilies: false,
      environment: {
        capabilities: { projectOrganization: true },
      },
    } as unknown as EnvironmentServerConfig;
    const prevEnvImpl = vi.mocked(useEnvironmentIdentities).getMockImplementation();
    stack.defer(() => {
      if (prevEnvImpl) vi.mocked(useEnvironmentIdentities).mockImplementation(prevEnvImpl);
      else vi.mocked(useEnvironmentIdentities).mockReset();
    });

    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      {
        environmentId: activeProject.environmentId,
        label: "yoyo",
      },
    ] as unknown as ReturnType<typeof useEnvironmentIdentities>);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[activeProject.environmentId, serverConfig]]),
    );
    vi.mocked(useProjects).mockReturnValue([activeProject, idleProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      looseActiveThread,
      engOlderSettledThread,
      idleThread,
    ]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(activeProject.environmentId, looseActiveThread.id),
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: scopeThreadRef(activeProject.environmentId, looseActiveThread.id),
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-2" },
    );

    // Scope to activeProject and expand Settled shelf while in All view.
    await userEvent.click(screen.getByTestId(`project-rail-item-${activeProject.id}`));
    await expect.element(screen.getByTestId("sidebar-department-filter-bar")).toBeVisible();
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") {
      await act(() => shelf.click());
    }
    await expect.element(screen.getByText("Older settled eng thread").first()).toBeVisible();

    // Switch to Engineering: mounted shelf pages must NOT be released, Engineering's settled row stays
    // visible with count 1 (not 1 + 4 unloaded from other departments), and empty copy reflects settled history.
    const engChip = screen.container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-department-chip"][data-department-id="dept-settled-eng"]',
    )!;
    await userEvent.click(engChip);

    expect(droppedMount).toBe(false);
    await expect.element(screen.getByText("Older settled eng thread").first()).toBeVisible();
    await expect.element(screen.getByText("No active threads in Engineering")).toBeVisible();
    const settledRow = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    );
    expect(settledRow?.textContent).toContain("1");
    expect(settledRow?.textContent).not.toContain("5");

    // Return to All-projects scope cleanly.
    await userEvent.click(screen.getByTestId(`project-rail-item-${activeProject.id}`));
    await expect
      .element(screen.getByTestId("sidebar-department-filter-bar"))
      .not.toBeInTheDocument();
  });

  it("creates empty departments from project context menu & filter bar, expands collapsed folders, supports moving threads, and offers New thread here in empty state", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: true,
    });
    setProjectRailEnabled(true);
    stack.defer(() => setProjectRailEnabled(true));

    const alphaProject = project("alpha");
    const betaProject = project("beta");
    const alphaThread = threadShell(alphaProject.id, 1);
    const betaThread = threadShell(betaProject.id, 2);

    const alphaGroup = buildSidebarProjectSnapshots({
      projects: [alphaProject, betaProject],
      settings: {
        sidebarProjectGroupingMode: DEFAULT_CLIENT_SETTINGS.sidebarProjectGroupingMode,
        sidebarProjectGroupingOverrides: DEFAULT_CLIENT_SETTINGS.sidebarProjectGroupingOverrides,
      },
      primaryEnvironmentId: alphaProject.environmentId,
      resolveEnvironmentLabel: () => null,
    }).find((group) => group.id === alphaProject.id)!;

    resetProjectDepartmentsForTests();
    sidebarDepartmentFilterStore.getState().clearProjectFilter(alphaGroup.projectKey);
    stack.defer(() => {
      resetProjectDepartmentsForTests();
      sidebarDepartmentFilterStore.getState().clearProjectFilter(alphaGroup.projectKey);
    });

    const showContextMenu = vi.fn();
    const prevLocalApiImpl = vi.mocked(readLocalApi).getMockImplementation();
    stack.defer(() => {
      if (prevLocalApiImpl) vi.mocked(readLocalApi).mockImplementation(prevLocalApiImpl);
      else vi.mocked(readLocalApi).mockReturnValue(undefined);
    });
    vi.mocked(readLocalApi).mockReturnValue({
      contextMenu: { show: showContextMenu },
    } as unknown as LocalApi);

    const serverConfig = {
      scratchWorkspaceRoot: null,
      shellThreadFamilies: false,
      environment: {
        capabilities: { projectOrganization: true },
      },
    } as unknown as EnvironmentServerConfig;
    const prevEnvImpl = vi.mocked(useEnvironmentIdentities).getMockImplementation();
    stack.defer(() => {
      if (prevEnvImpl) vi.mocked(useEnvironmentIdentities).mockImplementation(prevEnvImpl);
      else vi.mocked(useEnvironmentIdentities).mockReset();
    });
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: alphaProject.environmentId, label: "yoyo" },
    ] as unknown as ReturnType<typeof useEnvironmentIdentities>);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[alphaProject.environmentId, serverConfig]]),
    );
    vi.mocked(useProjects).mockReturnValue([alphaProject, betaProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([alphaThread, betaThread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(betaProject.environmentId, betaThread.id),
    });
    const handleNewThreadSpy = vi.fn().mockResolvedValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: alphaProject.environmentId,
        projectId: alphaProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: handleNewThreadSpy,
      routeDraftId: null,
      routeThreadRef: scopeThreadRef(betaProject.environmentId, betaThread.id),
    });

    const originalViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
    };

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-2" },
    );

    // Collapse alpha project folder first so we verify creation auto-expands it.
    const alphaFolderButton = screen.container.querySelector<HTMLButtonElement>(
      `[data-sidebar-row="folder:${alphaGroup.projectKey}"]`,
    )!;
    expect(alphaFolderButton).not.toBeNull();
    if (alphaFolderButton.getAttribute("aria-expanded") === "true") {
      await userEvent.click(alphaFolderButton);
    }
    expect(alphaFolderButton.getAttribute("aria-expanded")).toBe("false");

    // Right-click alpha folder -> choose "new-empty-department".
    showContextMenu.mockResolvedValueOnce("new-empty-department");
    alphaFolderButton.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
    );
    await expect.poll(() => showContextMenu.mock.calls.length).toBe(1);
    const folderMenuItems = showContextMenu.mock.calls[0]?.[0] as ReadonlyArray<{
      readonly id: string;
    }>;
    expect(folderMenuItems.map((item) => item.id)).toContain("new-empty-department");

    await expect.element(page.getByTestId("empty-department-name-input")).toBeVisible();
    await userEvent.fill(page.getByTestId("empty-department-name-input"), "Design Ops");
    await userEvent.click(page.getByTestId("empty-department-submit"));

    // Folder auto-expanded and the new empty department header appears with 0 threads.
    await expect.poll(() => alphaFolderButton.getAttribute("aria-expanded")).toBe("true");
    await expect.element(screen.getByText("Design Ops").first()).toBeVisible();
    expect(handleNewThreadSpy).not.toHaveBeenCalled();

    // Right-click alphaThread -> move-to-department menu contains Design Ops, and moving assigns it.
    const createdDept = getProjectDepartmentsSnapshot().find((dept) => dept.name === "Design Ops")!;
    expect(createdDept).toBeDefined();
    expect(createdDept.threadKeys).toEqual([]);
    expect(createdDept.roomId).toBeNull();

    showContextMenu.mockResolvedValueOnce(`move-to-department:${createdDept.id}`);
    const threadRow = screen
      .getByText(alphaThread.title)
      .first()
      .element()
      .closest<HTMLElement>("[data-sidebar-row]")!;
    threadRow.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 30, clientY: 30 }),
    );
    await expect.poll(() => showContextMenu.mock.calls.length).toBe(2);
    const threadMenuItems = showContextMenu.mock.calls[1]?.[0] as ReadonlyArray<{
      readonly id: string;
      readonly children?: ReadonlyArray<{ readonly id: string; readonly label: string }>;
    }>;
    const moveMenu = threadMenuItems.find((item) => item.id === "move-to-department");
    expect(
      moveMenu?.children?.some((child) => child.id === `move-to-department:${createdDept.id}`),
    ).toBe(true);
    await expect
      .poll(
        () =>
          getProjectDepartmentsSnapshot().find((dept) => dept.id === createdDept.id)?.threadKeys
            .length,
      )
      .toBe(1);

    // Scope to alpha project -> click + in SidebarDepartmentFilterBar -> create a second 0-thread department.
    await userEvent.click(screen.getByTestId(`project-rail-item-${alphaProject.id}`));
    await expect.element(screen.getByTestId("sidebar-department-new-empty")).toBeVisible();
    await userEvent.click(screen.getByTestId("sidebar-department-new-empty"));
    await expect.element(page.getByTestId("empty-department-name-input")).toBeVisible();
    await userEvent.fill(page.getByTestId("empty-department-name-input"), "Research");
    await userEvent.click(page.getByTestId("empty-department-submit"));

    // Select the 0-thread Research chip -> empty state shows "New thread here" and "Show all".
    const researchDept = getProjectDepartmentsSnapshot().find((dept) => dept.name === "Research")!;
    expect(researchDept).toBeDefined();
    const researchChip = screen.container.querySelector<HTMLButtonElement>(
      `[data-testid="sidebar-department-chip"][data-department-id="${researchDept.id}"]`,
    )!;
    await userEvent.click(researchChip);
    await expect.element(screen.getByText("No threads in Research yet")).toBeVisible();
    await expect.element(screen.getByTestId("sidebar-department-empty-new-thread")).toBeVisible();
    await userEvent.click(screen.getByTestId("sidebar-department-empty-new-thread"));
    expect(handleNewThreadSpy).toHaveBeenCalledTimes(1);
  });

  it("advances send-and-next strictly in visible department order and skips collapsed department threads", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: true,
    });
    stack.defer(() => {
      __setClientSettingsForTests(previousSettings);
    });

    const alphaProject = { ...project("project-send-next"), pinned: true };
    const threadA = makeThreadFixture({
      id: ThreadId.make("thread-a"),
      environmentId: alphaProject.environmentId,
      projectId: alphaProject.id,
      title: "Thread A",
      createdAt: "2026-04-01T10:00:00.000Z",
      updatedAt: "2026-04-01T10:03:00.000Z",
    });
    const threadB = makeThreadFixture({
      id: ThreadId.make("thread-b"),
      environmentId: alphaProject.environmentId,
      projectId: alphaProject.id,
      title: "Thread B",
      createdAt: "2026-04-01T10:00:00.000Z",
      updatedAt: "2026-04-01T10:02:00.000Z",
    });
    const threadC = makeThreadFixture({
      id: ThreadId.make("thread-c"),
      environmentId: alphaProject.environmentId,
      projectId: alphaProject.id,
      title: "Thread C",
      createdAt: "2026-04-01T10:00:00.000Z",
      updatedAt: "2026-04-01T10:01:00.000Z",
    });

    const projectGroup = buildSidebarProjectSnapshots({
      projects: [alphaProject],
      settings: {
        sidebarProjectGroupingMode: DEFAULT_CLIENT_SETTINGS.sidebarProjectGroupingMode,
        sidebarProjectGroupingOverrides: DEFAULT_CLIENT_SETTINGS.sidebarProjectGroupingOverrides,
      },
      primaryEnvironmentId: alphaProject.environmentId,
      resolveEnvironmentLabel: () => null,
    }).find((group) => group.id === alphaProject.id)!;
    resetProjectDepartmentsForTests();
    sidebarDepartmentFilterStore.getState().clearProjectFilter(projectGroup.projectKey);
    stack.defer(() => {
      resetProjectDepartmentsForTests();
      sidebarDepartmentFilterStore.getState().clearProjectFilter(projectGroup.projectKey);
    });

    const keyB = scopedThreadKey(scopeThreadRef(alphaProject.environmentId, threadB.id));
    expect(
      (
        await createProjectDepartment({
          id: "dept-hidden",
          projectKey: projectGroup.projectKey,
          name: "Collapsed Squad",
          threadKeys: [keyB],
        })
      ).ok,
    ).toBe(true);
    await toggleProjectDepartmentCollapsed("dept-hidden");

    const serverConfig = {
      scratchWorkspaceRoot: null,
      shellThreadFamilies: false,
      environment: {
        capabilities: { projectOrganization: true },
      },
    } as unknown as EnvironmentServerConfig;
    const prevEnvImpl = vi.mocked(useEnvironmentIdentities).getMockImplementation();
    stack.defer(() => {
      if (prevEnvImpl) vi.mocked(useEnvironmentIdentities).mockImplementation(prevEnvImpl);
      else vi.mocked(useEnvironmentIdentities).mockReset();
    });
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: alphaProject.environmentId, label: "local" },
    ] as unknown as ReturnType<typeof useEnvironmentIdentities>);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([[alphaProject.environmentId, serverConfig]]),
    );
    vi.mocked(useProjects).mockReturnValue([alphaProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([threadA, threadB, threadC]);

    const refA = scopeThreadRef(alphaProject.environmentId, threadA.id);
    const refB = scopeThreadRef(alphaProject.environmentId, threadB.id);
    const refC = scopeThreadRef(alphaProject.environmentId, threadC.id);
    vi.mocked(useThreadRouteTarget).mockReset();
    const handleNewThreadSpy = vi.fn().mockResolvedValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: scopeProjectRef(alphaProject.environmentId, alphaProject.id),
      defaultProjectFallbackReady: true,
      handleNewThread: handleNewThreadSpy,
      routeDraftId: null,
      routeThreadRef: refA,
    });

    const originalViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
    };

    const root = createRootRoute({
      component: () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      ),
    });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/" }),
        createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/local/thread-a"] }),
      disableGlobalCatchBoundary: true,
    });

    await using screen = await render(
      <I18nProvider>
        <RouterProvider router={router} />
      </I18nProvider>,
      {
        // Real route params are required for readRouteThreadKey inside planForwardNavigation.
        router: false,
      },
    );

    const folderButton = screen.container.querySelector<HTMLButtonElement>(
      `[data-sidebar-row="folder:${projectGroup.projectKey}"]`,
    )!;
    if (folderButton.getAttribute("aria-expanded") !== "true") {
      await userEvent.click(folderButton);
    }

    await expect.element(screen.getByText("Thread A")).toBeVisible();
    await expect.element(screen.getByText("Thread C")).toBeVisible();
    await expect.element(screen.getByText("Thread B")).not.toBeInTheDocument();

    // Collapsed department hides Thread B -> visible rows are [A, C], so advancing from A skips B and lands on C.
    const advanceFromCollapsed = planAdvanceToNextThread(refA);
    expect(advanceFromCollapsed).not.toBeNull();
    await act(async () => {
      advanceFromCollapsed?.();
    });
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/local/thread-c");
    });

    // At the last visible thread (Thread C), advancing opens a new thread instead of wrapping.
    const advanceFromLast = planAdvanceToNextThread(refC);
    expect(advanceFromLast).not.toBeNull();
    await act(async () => {
      advanceFromLast?.();
    });
    expect(handleNewThreadSpy).toHaveBeenCalledTimes(1);

    // Expanding the department renders [B (department), A (unassigned), C (unassigned)] -> advancing follows rendered order B -> A -> C.
    await act(async () => {
      await toggleProjectDepartmentCollapsed("dept-hidden");
    });
    await expect.element(screen.getByText("Thread B")).toBeVisible();
    const visibleRowKeys = [...screen.container.querySelectorAll("[data-sidebar-row]")]
      .map((el) => el.getAttribute("data-sidebar-row"))
      .filter((key) => key !== null && key.startsWith(`${alphaProject.environmentId}:`));
    expect(visibleRowKeys).toEqual([
      scopedThreadKey(refB),
      scopedThreadKey(refA),
      scopedThreadKey(refC),
    ]);

    await act(async () => {
      await router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: "local", threadId: "thread-b" },
      });
    });
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/local/thread-b");
    });

    const advanceFromB = planAdvanceToNextThread(refB);
    expect(advanceFromB).not.toBeNull();
    await act(async () => {
      advanceFromB?.();
    });
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/local/thread-a");
    });

    const advanceFromA = planAdvanceToNextThread(refA);
    expect(advanceFromA).not.toBeNull();
    await act(async () => {
      advanceFromA?.();
    });
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/local/thread-c");
    });
  });
});

async function useDesktopViewport() {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  return { [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height) };
}

/** Elements that poke out of the card, which would paint over the card next to it. */
function overflowingParts(card: HTMLElement) {
  const box = card.getBoundingClientRect();
  return [...card.querySelectorAll<HTMLElement>("*")].flatMap((node) => {
    const rect = node.getBoundingClientRect();
    const past = Math.max(
      rect.right - box.right,
      box.left - rect.left,
      rect.bottom - box.bottom,
      box.top - rect.top,
    );
    return rect.width > 0 && rect.height > 0 && past > 0.5
      ? [`${Math.round(past)}px ${node.outerHTML.slice(0, 60)}`]
      : [];
  });
}

describe("sidebar thread card layout", () => {
  const states = ["plain", "long", "linked", "working", "pinned"] as const;
  const RUNNING_TERMINALS = ["term-1"];
  // Heights per thread state, in the order above, including the li's py-0.5.
  it.each([
    { name: "default", layout: {}, heights: [82, 82, 82, 82, 82] },
    {
      name: "title beside the project icon",
      layout: {
        top: ["projectIcon", "title", "spacer", "time"],
        middle: ["projectName"],
        bottom: ["branch", "spacer", "terminals", "pullRequest", "issues", "agents"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      name: "everything on one line",
      layout: {
        top: [
          "projectIcon",
          "projectName",
          "title",
          "branch",
          "terminals",
          "pullRequest",
          "issues",
          "agents",
          "spacer",
          "time",
        ],
        middle: [],
        bottom: [],
        hidden: ["environment"],
      },
      heights: [40, 40, 40, 40, 40],
    },
    {
      name: "fixed height",
      layout: {
        top: ["projectIcon", "projectName", "spacer"],
        middle: ["title"],
        bottom: ["branch", "spacer", "agents"],
        // An older layout that kept only one line still means a fixed height.
        keep: ["bottom"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // A kept line with nothing on it still folds.
      name: "fixed height, title on top, empty middle",
      layout: {
        top: ["projectIcon", "title", "time"],
        middle: [],
        bottom: ["branch", "spacer", "pullRequest", "agents"],
        hidden: ["projectName", "terminals", "issues"],
        keep: ["middle", "bottom"],
      },
      heights: [58, 58, 58, 58, 58],
    },
    {
      name: "fixed height with only the title",
      layout: {
        top: [],
        middle: ["title"],
        bottom: [],
        hidden: [
          "projectIcon",
          "projectName",
          "branch",
          "agents",
          "environment",
          "terminals",
          "subagents",
          "pullRequest",
          "issues",
        ],
        keep: ["middle", "bottom"],
      },
      heights: [64, 64, 64, 64, 64],
    },
    {
      name: "fixed height with only agents under the title",
      layout: {
        top: ["projectIcon", "projectName"],
        middle: ["title"],
        bottom: ["spacer", "agents"],
        hidden: ["branch", "terminals", "pullRequest", "issues", "time"],
        keep: ["middle", "bottom"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // The time keeps a sparse card's last line, so that line never folds.
      name: "time on the bottom line",
      layout: {
        top: ["projectIcon", "projectName"],
        middle: ["title"],
        bottom: ["branch", "spacer", "time"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // Under Fit, only the long title takes a second line; the hint stays at one line.
      name: "title wrapping onto two lines",
      layout: { middle: ["title:wrap"] },
      heights: [82, 102, 82, 82, 82],
      reserved: [82, 82, 82, 82, 82],
    },
    {
      // Same height reserves the second line on every card.
      name: "title wrapping, same height",
      layout: { middle: ["title:wrap"], keep: ["middle", "bottom"] },
      heights: [102, 102, 102, 102, 102],
    },
    {
      // On the top line hover controls narrow the title, so it reserves both lines to not jump.
      name: "title wrapping on the top line",
      layout: {
        top: ["projectIcon", "title:wrap", "time"],
        middle: [],
        bottom: ["environment:wide", "spacer", "pullRequest", "agents"],
        hidden: ["projectName"],
      },
      heights: [78, 78, 78, 78, 78],
    },
    {
      // With the time hidden, a status still shows, at the end of the top line.
      name: "time hidden",
      layout: {
        top: ["projectIcon", "projectName", "spacer"],
        middle: ["title"],
        bottom: ["branch", "spacer", "terminals", "pullRequest", "issues", "agents"],
        hidden: ["time"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // A time that ends the top line sits in the status slot, even after agents fold into it.
      name: "title on top, agents folding into its line",
      layout: {
        top: ["projectIcon", "title", "time"],
        middle: [],
        bottom: ["branch", "agents"],
        hidden: ["projectName", "terminals", "pullRequest", "issues", "environment"],
      },
      heights: [40, 58, 58, 58, 58],
    },
    {
      name: "compact forms",
      layout: {
        top: ["projectIcon", "projectName", "branch:compact", "spacer", "time"],
        middle: ["title", "environment:compact"],
        bottom: ["terminals", "pullRequest", "issues", "spacer", "agents"],
      },
      heights: [64, 64, 82, 64, 64],
    },
    {
      name: "spacers in odd places",
      layout: {
        top: ["spacer", "spacer", "projectIcon", "time", "spacer"],
        middle: ["spacer", "title", "spacer", "agents"],
        bottom: ["spacer", "projectName", "spacer", "branch", "spacer"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      name: "empty middle, title on the bottom line",
      layout: {
        top: ["projectIcon", "projectName", "spacer", "time"],
        middle: [],
        bottom: ["title", "branch", "pullRequest", "issues", "agents"],
      },
      heights: [62, 62, 62, 62, 62],
    },
    // Threads on two machines show the environment; the long thread lives on the second one.
    {
      name: "two environments, default layout",
      layout: {},
      heights: [82, 82, 82, 82, 82],
      environments: 2,
    },
    {
      name: "two environments, wide environment on the bottom line",
      layout: {
        top: ["projectIcon", "projectName", "spacer", "time"],
        middle: ["title"],
        bottom: ["environment:wide", "branch", "spacer", "pullRequest", "issues", "agents"],
      },
      heights: [82, 82, 82, 82, 82],
      environments: 2,
    },
    {
      name: "two environments, wide environment crowding the title's line",
      layout: {
        top: ["projectIcon", "title", "environment:wide", "spacer", "time"],
        middle: [],
        bottom: ["branch", "spacer", "pullRequest", "agents"],
      },
      heights: [40, 58, 58, 58, 58],
      environments: 2,
    },
  ])("$name: every card fits the height it reserves", async (row) => {
    const { layout, heights } = row;
    const environments = "environments" in row ? row.environments : 1;
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarWorkingShelfEnabled: true,
      sidebarRowLayout: layout,
    });
    setProjectRailEnabled(false);
    stack.defer(() => setProjectRailEnabled(true));
    const shortProject = project("web");
    const longName = "a-project-name-long-enough-to-crowd-any-line-it-is-placed-on";
    const remoteId = EnvironmentId.make("remote");
    const remoteLabel = "Studio Mac mini in the back office";
    const longProject = {
      ...project("long"),
      title: longName,
      ...(environments === 2 && { environmentId: remoteId }),
    };
    const environmentId = shortProject.environmentId;
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId, label: "This Mac" },
      ...(environments === 2 ? [{ environmentId: remoteId, label: remoteLabel }] : []),
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    const thread = (state: (typeof states)[number]) =>
      makeThreadFixture({
        environmentId: state === "long" ? longProject.environmentId : environmentId,
        id: ThreadId.make(`thread-${state}`),
        projectId: state === "long" ? longProject.id : shortProject.id,
        title:
          state === "long"
            ? "A thread title long enough that it can never fit on one sidebar line at all"
            : `Thread ${state}`,
        branch:
          state === "long"
            ? "feature/a-branch-name-long-enough-to-crowd-the-line-it-sits-on-too"
            : state === "plain"
              ? null
              : "fix/login",
        pinnedAt: state === "pinned" ? "2026-01-01T00:00:00.000Z" : null,
        ...(state === "working" && {
          runtime: {
            status: "running" as const,
            activeRunId: null,
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerName: "Codex",
            lastError: null,
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        }),
        ...(state === "linked" && {
          pullRequests: [
            {
              host: "github.com",
              repository: "pingdotgg/t3code",
              number: 4242,
              url: "https://github.com/pingdotgg/t3code/pull/4242",
              source: "manual" as const,
              linkedAt: "2026-01-01T00:00:00.000Z",
              snapshot: null,
              stack: null,
            },
          ],
          issues: [
            {
              tracker: IssueTrackerKind.make("github"),
              host: "github.com",
              scope: "pingdotgg/t3code",
              key: "123",
              projectId: shortProject.id,
              url: "https://github.com/pingdotgg/t3code/issues/123",
              source: "manual" as const,
              linkedAt: "2026-01-01T00:00:00.000Z",
              displayKey: "#123",
              title: "Login redirect loops",
            },
          ],
        }),
      });
    vi.mocked(useThreadRunningTerminalIds).mockImplementation(({ threadId }) =>
      threadId === ThreadId.make("thread-linked") ? RUNNING_TERMINALS : [],
    );
    stack.defer(() => vi.mocked(useThreadRunningTerminalIds).mockRestore());
    // A server config is what lets rows show linked pull requests and issues.
    const serverConfig = {
      environment: { capabilities: {} },
    } as unknown as EnvironmentServerConfig;
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [environmentId, serverConfig],
        [remoteId, serverConfig],
      ]),
    );
    vi.mocked(useProjects).mockReturnValue([shortProject, longProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(states.map(thread));
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId, projectId: shortProject.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    await using screen = await render(
      <SidebarProvider>
        {/* The app sidebar's width, so crowded lines have to fit it. */}
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );
    const working = screen.getByRole("button", { name: "Working 1" });
    if (working.element().getAttribute("aria-expanded") !== "true") await userEvent.click(working);
    for (const state of states) {
      await expect.element(screen.getByText(thread(state).title).first()).toBeVisible();
    }
    if (!("hidden" in layout && layout.hidden.includes("pullRequest"))) {
      await expect.element(screen.getByRole("link", { name: /PR #4242/ })).toBeInTheDocument();
    }
    for (const [index, state] of states.entries()) {
      const item = screen.container.querySelector<HTMLElement>(
        `[data-thread-item$="thread-${state}"]`,
      )!;
      const card = item.querySelector<HTMLElement>("[data-testid=sidebar-row-card] > div")!;
      const linesRoot = card.querySelector<HTMLElement>("[data-sidebar-card-lines]")!;
      const reserved = Number.parseFloat(item.style.containIntrinsicSize.replace("auto ", ""));
      expect(Math.round(item.getBoundingClientRect().height), state).toBe(heights[index]);
      expect(reserved + 4, `${state} reserved`).toBe(
        ("reserved" in row ? row.reserved : heights)[index],
      );
      expect(overflowingParts(card), state).toEqual([]);
      if ("top" in layout && layout.top.at(-1) === "time") {
        const inlineTime = linesRoot.querySelector(":scope > div:first-child > .tabular-nums");
        expect(inlineTime, `${state}: time outside the status slot`).toBeNull();
      }
      if (state === "working") {
        // The status takes the time's place: on its line, or the top line when the time is hidden.
        const timeLine =
          (["middle", "bottom"] as const).find(
            (line) =>
              line in layout && (layout as Record<string, string[]>)[line]!.includes("time"),
          ) ?? "top";
        const walker = document.createTreeWalker(linesRoot, NodeFilter.SHOW_TEXT);
        let workingNode: Node | null = null;
        while (workingNode === null && walker.nextNode()) {
          if (walker.currentNode.textContent === "Working") workingNode = walker.currentNode;
        }
        const lines = [...linesRoot.children];
        const statusLine = lines.findIndex((line) => line.contains(workingNode));
        expect(statusLine, "working: line holding the status").toBe(
          timeLine === "top" ? 0 : timeLine === "bottom" ? lines.length - 1 : 1,
        );
      }
      // The environment shows wherever the layout places it, as on main, even with one machine.
      const resolved = resolveSidebarRowLayout(layout);
      const placesEnvironment = (["top", "middle", "bottom"] as const).some((line) =>
        resolved[line].some((token) => token.id === "environment"),
      );
      const environmentLabel = state === "long" && environments === 2 ? remoteLabel : "This Mac";
      const showsEnvironment =
        card.querySelector(`[aria-label="${environmentLabel}"]`) !== null ||
        card.textContent?.includes(environmentLabel) === true;
      expect(showsEnvironment, `${state}: environment shown`).toBe(placesEnvironment);
      const title = screen.getByText(thread(state).title, { exact: true }).first().element();
      expect(title.getBoundingClientRect().width, state).toBeGreaterThan(0);
    }
  });

  it.each([
    { name: "single-line folder rows", multiline: false },
    { name: "multiline folder rows", multiline: true },
  ])(
    "hides idle relative time while preserving running status in Boring Sidebar $name when time is hidden",
    async ({ multiline }) => {
      await using _viewport = await useDesktopViewport();
      using stack = new DisposableStack();
      const previousSettings = getClientSettings();
      stack.defer(() => __setClientSettingsForTests(previousSettings));
      __setClientSettingsForTests({
        ...DEFAULT_CLIENT_SETTINGS,
        boringSidebarEnabled: true,
        boringSidebarMultilineRows: multiline,
        sidebarRowLayout: {
          top: ["projectIcon", "projectName", "spacer"],
          middle: ["title"],
          bottom: ["branch", "spacer", "agents"],
          hidden: ["time"],
        },
      });
      setProjectRailEnabled(false);
      stack.defer(() => setProjectRailEnabled(true));

      const folderProject = project("folder-time");
      const environmentId = folderProject.environmentId;
      const idleThread = makeThreadFixture({
        environmentId,
        id: ThreadId.make("thread-folder-idle"),
        projectId: folderProject.id,
        title: "Idle folder thread",
        branch: "feat/folder-idle",
      });
      const workingThread = makeThreadFixture({
        environmentId,
        id: ThreadId.make("thread-folder-working"),
        projectId: folderProject.id,
        title: "Working folder thread",
        branch: "feat/folder-working",
        runtime: {
          status: "running",
          activeRunId: null,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: "Codex",
          lastError: null,
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      });
      const serverConfig = {
        environment: { capabilities: {} },
      } as unknown as EnvironmentServerConfig;
      vi.mocked(useEnvironmentIdentities).mockReturnValue([
        { environmentId, label: "This Mac" },
      ] as unknown as ReturnType<typeof useEnvironmentIdentities>);
      stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
      vi.mocked(useServerConfigs).mockReturnValue(new Map([[environmentId, serverConfig]]));
      vi.mocked(useProjects).mockReturnValue([folderProject]);
      vi.mocked(useQuietThreadShells).mockReturnValue([idleThread, workingThread]);
      vi.mocked(useThreadRouteTarget).mockReturnValue(null);
      vi.mocked(useHandleNewThread).mockReturnValue({
        activeDraftThread: null,
        activeThread: null,
        defaultProjectRef: { environmentId, projectId: folderProject.id },
        defaultProjectFallbackReady: true,
        handleNewThread: vi.fn().mockResolvedValue(null),
        routeDraftId: null,
        routeThreadRef: null,
      });

      await using screen = await render(
        <SidebarProvider>
          <div className="flex w-64 min-w-0 flex-col overflow-hidden">
            <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
          </div>
        </SidebarProvider>,
      );

      const folderButton = screen.container.querySelector<HTMLButtonElement>(
        '[data-sidebar-row^="folder:"]',
      )!;
      expect(folderButton).not.toBeNull();
      if (folderButton.getAttribute("aria-expanded") !== "true") {
        await userEvent.click(folderButton);
      }

      await expect.element(screen.getByText("Idle folder thread")).toBeVisible();
      await expect.element(screen.getByText("Working folder thread")).toBeVisible();

      const idleRow = screen.container.querySelector<HTMLElement>(
        '[data-thread-item$="thread-folder-idle"] [data-testid="sidebar-row-folder"]',
      )!;
      const workingRow = screen.container.querySelector<HTMLElement>(
        '[data-thread-item$="thread-folder-working"] [data-testid="sidebar-row-folder"]',
      )!;
      expect(idleRow).not.toBeNull();
      expect(workingRow).not.toBeNull();

      // Idle folder row hides RelativeTimeLabel when time is in hidden.
      const idleTimeSlot = idleRow.querySelector<HTMLElement>(".tabular-nums");
      expect(idleTimeSlot?.textContent?.trim() ?? "").toBe("");

      // Running folder row keeps its status indicator in the shared slot.
      const workingStatusSlot = workingRow.querySelector<HTMLElement>(".tabular-nums");
      expect(workingStatusSlot?.textContent).toContain("Working");

      // Re-enabling time restores RelativeTimeLabel on the idle folder row.
      __setClientSettingsForTests({
        ...DEFAULT_CLIENT_SETTINGS,
        boringSidebarEnabled: true,
        boringSidebarMultilineRows: multiline,
        sidebarRowLayout: {},
      });
      await using shownScreen = await render(
        <SidebarProvider>
          <div className="flex w-64 min-w-0 flex-col overflow-hidden">
            <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
          </div>
        </SidebarProvider>,
      );
      const shownFolderButton = shownScreen.container.querySelector<HTMLButtonElement>(
        '[data-sidebar-row^="folder:"]',
      )!;
      if (shownFolderButton.getAttribute("aria-expanded") !== "true") {
        await userEvent.click(shownFolderButton);
      }
      await expect.element(shownScreen.getByText("Idle folder thread")).toBeVisible();
      const shownIdleRow = shownScreen.container.querySelector<HTMLElement>(
        '[data-thread-item$="thread-folder-idle"] [data-testid="sidebar-row-folder"]',
      )!;
      expect(
        shownIdleRow.querySelector<HTMLElement>(".tabular-nums")?.textContent?.trim(),
      ).not.toBe("");
    },
  );
});

describe("cross-project ding jump scope preservation", () => {
  it("switches directly to the target project instead of All Projects when scoped to another project, and keeps All Projects when already unfiltered", async () => {
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: false,
    });
    const ui = useUiStateStore.getState();
    const previousScope = ui.sidebarProjectScopeKeys;
    stack.defer(() => ui.setSidebarProjectScopeKeys(previousScope));
    stack.defer(() => clearAllThreadDings());

    const alpha = project("alpha");
    const beta = project("beta");
    const groups = buildSidebarProjectSnapshots({
      projects: [alpha, beta],
      settings: {
        sidebarProjectGroupingMode: DEFAULT_CLIENT_SETTINGS.sidebarProjectGroupingMode,
        sidebarProjectGroupingOverrides: DEFAULT_CLIENT_SETTINGS.sidebarProjectGroupingOverrides,
      },
      primaryEnvironmentId: alpha.environmentId,
      resolveEnvironmentLabel: () => null,
    });
    const alphaScopeKey = groups.find((group) =>
      group.memberProjectRefs.some((ref) => ref.projectId === alpha.id),
    )!.projectKey;
    const betaScopeKey = groups.find((group) =>
      group.memberProjectRefs.some((ref) => ref.projectId === beta.id),
    )!.projectKey;

    const alphaThread = makeThreadFixture({
      environmentId: alpha.environmentId,
      projectId: alpha.id,
      id: ThreadId.make("thread-alpha"),
      title: "Alpha Main Thread",
      lastVisitedAt: "2026-12-25T10:00:00.000Z",
      runtime: null,
    });
    const betaDingedThread = makeThreadFixture({
      environmentId: beta.environmentId,
      projectId: beta.id,
      id: ThreadId.make("thread-beta-ding"),
      title: "Beta Finished Task",
      lastVisitedAt: "2026-12-25T09:00:00.000Z",
      runtime: null,
      latestRun: {
        runId: "run:beta-1" as never,
        status: "completed",
        requestedAt: "2026-12-25T09:50:00.000Z",
        startedAt: "2026-12-25T09:50:00.000Z",
        completedAt: "2026-12-25T10:05:00.000Z",
        assistantMessageId: null,
      },
    });
    const alphaRef = scopeThreadRef(alphaThread.environmentId, alphaThread.id);
    const serverConfig = {
      scratchWorkspaceRoot: null,
      shellThreadFamilies: false,
      environment: {
        capabilities: { projectOrganization: true },
      },
    } as unknown as EnvironmentServerConfig;

    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      {
        environmentId: alpha.environmentId,
        label: "yoyo",
      },
    ] as unknown as ReturnType<typeof useEnvironmentIdentities>);
    vi.mocked(useServerConfigs).mockReturnValue(new Map([[alpha.environmentId, serverConfig]]));
    vi.mocked(useProjects).mockReturnValue([alpha, beta]);
    vi.mocked(useQuietThreadShells).mockReturnValue([alphaThread, betaDingedThread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: alphaRef,
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: alpha.environmentId,
        projectId: alpha.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: alphaRef,
    });

    // Case 1: Scoped to Alpha -> clicking Beta's ding jump switches directly to Beta (not All Projects).
    ui.setSidebarProjectScopeKeys([alphaScopeKey]);
    recordThreadDing(
      scopedThreadKey(scopeThreadRef(betaDingedThread.environmentId, betaDingedThread.id)),
    );

    await using scopedScreen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-alpha" },
    );

    const jumpBtn = scopedScreen.getByTestId("sidebar-jump-latest-ding");
    await expect.element(jumpBtn).toBeVisible();
    await userEvent.click(jumpBtn);

    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([betaScopeKey]);

    // Case 2: Already in All Projects -> clicking Beta's ding jump stays in All Projects ([]).
    ui.setSidebarProjectScopeKeys([]);
    recordThreadDing(
      scopedThreadKey(scopeThreadRef(betaDingedThread.environmentId, betaDingedThread.id)),
    );

    await using allScreen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-alpha" },
    );

    const allJumpBtn = allScreen.getByTestId("sidebar-jump-latest-ding");
    await expect.element(allJumpBtn).toBeVisible();
    await userEvent.click(allJumpBtn);

    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([]);

    // Case 3: Unsuppressed route reveal while scoped to Alpha -> switches directly to Beta (not All Projects).
    const betaRef = scopeThreadRef(betaDingedThread.environmentId, betaDingedThread.id);
    ui.setSidebarProjectScopeKeys([alphaScopeKey]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: betaRef,
    });
    await using revealScreen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: scopedThreadKey(alphaRef), pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-beta-ding" },
    );
    await expect.element(revealScreen.getByText("Beta Finished Task")).toBeVisible();
    await vi.waitFor(() => {
      expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([betaScopeKey]);
    });
  });
});
