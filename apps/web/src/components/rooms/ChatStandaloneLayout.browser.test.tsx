import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  MessageId,
  ProjectId,
  SourceControlProviderKind,
  ThreadId,
  type DesktopBridge,
  type DesktopMainWindowRouteTarget,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../state/entities", { spy: true });
vi.mock("../../state/environments", { spy: true });
vi.mock("../../state/session", { spy: true });
vi.mock("../../state/roles/hireSpecialist", { spy: true });
vi.mock("../../state/rooms/squadModelSelection", { spy: true });
vi.mock("../../environments/primary", { spy: true });
vi.mock("../../observability/clientTracing", { spy: true });

vi.mock("../ThreadRouteView", () => ({
  ThreadRouteView: () => <div data-testid="mock-thread-view" />,
}));
vi.mock("../chat/GlobalVoiceInputIndicator", () => ({
  GlobalVoiceInputIndicator: () => null,
}));
vi.mock("../island/AgentIsland", () => ({
  AgentIsland: () => <div data-testid="mock-agent-island" />,
}));
vi.mock("./RoomNotificationCoordinator", () => ({
  RoomNotificationCoordinator: () => <div data-testid="mock-room-notifications" />,
}));
vi.mock("../promptLinks/ThreadLinkPrompt", () => ({
  ThreadLinkPrompt: () => null,
}));
vi.mock("../GlobalSummonCoordinator", () => ({
  GlobalSummonCoordinator: ({
    standaloneRooms = false,
  }: {
    readonly standaloneRooms?: boolean;
  }) => (
    <div data-testid="mock-global-summon" data-standalone={standaloneRooms ? "true" : "false"} />
  ),
}));

import "~/index.css";
import { act, render } from "../../../test/render";
import { resolveInitialServerAuthGateState } from "../../environments/primary";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../hooks/useSettings";
import { configureClientTracing } from "../../observability/clientTracing";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { Route as RootRoute } from "../../routes/__root";
import { Route as ChatRoute } from "../../routes/_chat";
import { Route as RoomsRoute } from "../../routes/_chat.rooms";
import { readProjects, useProjects, useServerConfigs, useThreadShell } from "../../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { environmentServerConfigsAtom } from "../../state/server";
import ChatMarkdown from "../ChatMarkdown";
import { runHireSpecialist } from "../../state/roles/hireSpecialist";
import { toAvailableProviderModelEntries } from "../../state/rooms/squadModelSelection";
import { writeRoomsStorage } from "../../state/rooms/storage";
import { applySyncedRoomsSnapshot, useRoomsController } from "../../state/rooms/useRoomsController";
import { useEnvironmentsWithScope } from "../../state/session";
import { RoleProfileDialogHost } from "../roles/RoleProfileDialog";
import {
  closeRoleProfileDialog,
  openRoleProfileDialog,
  roleProfileDialogAtom,
} from "../roles/roleProfileDialogState";
import { SpecialistTemplateLibraryDialogHost } from "../roles/SpecialistTemplateLibraryDialog";
import {
  closeSpecialistTemplateDialog,
  openSpecialistTemplateDialog,
  specialistTemplateDialogAtom,
} from "../roles/specialistTemplateDialogState";
import { SidebarProvider } from "../ui/sidebar";
import type { Project } from "../../types";
import { RoomsPage } from "./RoomsPage";
import {
  isStandaloneRoomsLocation,
  resetRoomsEntranceForTests,
  setStandaloneRoomsWindowForTests,
} from "./roomsEntrance";

const ChatRouteLayout = ChatRoute.options.component!;

describe("_chat standalone rooms layout", () => {
  it("hides duplicate AgentIsland and RoomNotificationCoordinator on /rooms?standalone=1 while preserving them in main window", async () => {
    const rootRoute = createRootRoute({
      component: ChatRouteLayout,
    });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => <div data-testid="home-outlet">Home</div>,
    });
    const roomsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/rooms",
      validateSearch: RoomsRoute.options.validateSearch,
      component: () => <div data-testid="rooms-outlet">Rooms</div>,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute, roomsRoute]),
      history: createMemoryHistory({ initialEntries: ["/rooms"] }),
    });

    await using screen = await render(<RouterProvider router={router} />, { router: false });

    await vi.waitFor(() => {
      expect(screen.container.querySelector('[data-testid="mock-agent-island"]')).not.toBeNull();
      expect(
        screen.container.querySelector('[data-testid="mock-room-notifications"]'),
      ).not.toBeNull();
      expect(
        screen.container
          .querySelector('[data-testid="mock-global-summon"]')
          ?.getAttribute("data-standalone"),
      ).toBe("false");
    });

    await router.navigate({
      to: "/rooms",
      search: { standalone: true, room: "r1", view: "office" },
    });
    await vi.waitFor(() => {
      expect(screen.container.querySelector('[data-testid="mock-agent-island"]')).toBeNull();
      expect(screen.container.querySelector('[data-testid="mock-room-notifications"]')).toBeNull();
      expect(
        screen.container
          .querySelector('[data-testid="mock-global-summon"]')
          ?.getAttribute("data-standalone"),
      ).toBe("true");
    });

    const validateSearch = RoomsRoute.options.validateSearch;
    if (typeof validateSearch !== "function") {
      throw new Error("Expected RoomsRoute.options.validateSearch to be a function");
    }
    expect(validateSearch({ standalone: "1", room: "r1", view: "office" })).toEqual({
      standalone: true,
      room: "r1",
      view: "office",
    });
    expect(validateSearch({ standalone: 1 })).toEqual({ standalone: true });
    expect(validateSearch({ standalone: "0", view: "timeline" })).toEqual({});
  });

  it("keeps latched standalone window on /rooms?standalone=1 with Dock preserved and 0 duplicate AgentIsland when opening member thread or settings", async () => {
    using stack = new DisposableStack();
    const originalViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
    };
    resetRoomsEntranceForTests();
    setStandaloneRoomsWindowForTests(true);
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    const prevBridge = window.desktopBridge;
    const savedRoomStorage = new Map<string, string>();
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (key?.startsWith("t3code:room")) {
        const value = window.localStorage.getItem(key);
        if (value !== null) savedRoomStorage.set(key, value);
      }
    }
    const clearRoomStorageKeys = () => {
      for (const key of Object.keys(window.localStorage)) {
        if (key.startsWith("t3code:room")) {
          window.localStorage.removeItem(key);
        }
      }
    };
    clearRoomStorageKeys();
    stack.defer(() => {
      resetRoomsEntranceForTests();
      __resetClientSettingsPersistenceForTests();
      if (prevBridge === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = prevBridge;
      }
      clearRoomStorageKeys();
      for (const [key, value] of savedRoomStorage) {
        window.localStorage.setItem(key, value);
      }
      applySyncedRoomsSnapshot(
        {
          rooms: [],
          messages: {},
          activeRoomId: null,
          lastReadAtByRoom: {},
          deletedRoomIds: [],
        },
        { persistLocalCache: false },
      );
    });

    const envId = EnvironmentId.make("env-standalone");
    const memberThreadId = ThreadId.make("thread-member-1");
    const openRouteInMainWindow = vi.fn(
      async (_target: DesktopMainWindowRouteTarget): Promise<void> => {},
    );
    window.desktopBridge = {
      openRoomsWindow: vi.fn(async () => ({ open: true, alwaysOnTop: false })),
      dockRoomsToMainWindow: vi.fn(async () => {}),
      setRoomsWindowAlwaysOnTop: vi.fn(async (alwaysOnTop: boolean) => ({
        open: true,
        alwaysOnTop,
      })),
      getRoomsWindowState: vi.fn(async () => ({ open: true, alwaysOnTop: false })),
      onRoomsWindowStateChange: () => () => {},
      openRouteInMainWindow,
      getClientSettings: async () => DEFAULT_CLIENT_SETTINGS,
      setClientSettings: async () => {},
      getLocalEnvironmentEnabled: () => false,
      getLocalEnvironmentBootstraps: () => [],
    } as unknown as DesktopBridge;

    writeRoomsStorage({
      activeRoomId: "room-sticky",
      rooms: [
        {
          id: "room-sticky",
          name: "独立防逃逸群",
          description: "",
          defaultOwnerKey: "host",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          members: [
            {
              key: "host",
              ref: { environmentId: envId, threadId: memberThreadId },
              alias: "总控",
              fallbackTitle: "总控线程",
              fallbackProjectTitle: "项目A",
              accent: "blue",
              joinedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        },
      ],
      messages: { "room-sticky": [] },
    });

    function StandaloneRoomsTestRoute() {
      const { room, view, standalone } = roomsRoute.useSearch();
      const controller = useRoomsController(room, view, standalone === true);
      return <RoomsPage controller={controller} viewMode={view ?? "timeline"} standalone />;
    }

    const rootRoute = createRootRoute({
      component: () => (
        <SidebarProvider>
          <ChatRouteLayout />
        </SidebarProvider>
      ),
    });
    const threadRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/$environmentId/$threadId",
      component: () => <div data-testid="escaped-thread">Escaped Thread</div>,
    });
    const settingsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/settings/threads",
      component: () => <div data-testid="escaped-settings">Escaped Settings</div>,
    });
    const roomsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/rooms",
      validateSearch: RoomsRoute.options.validateSearch,
      component: StandaloneRoomsTestRoute,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([threadRoute, settingsRoute, roomsRoute]),
      history: createMemoryHistory({
        initialEntries: ["/rooms?standalone=1&room=room-sticky"],
      }),
    });

    await using screen = await render(<RouterProvider router={router} />, { router: false });

    await vi.waitFor(() => {
      expect(screen.container.querySelector('[data-testid="room-dock-window"]')).not.toBeNull();
      expect(screen.container.querySelector('[data-testid="mock-agent-island"]')).toBeNull();
      expect(screen.container.querySelector('[data-testid="mock-room-notifications"]')).toBeNull();
    });

    // Open member roster and click the member row ("Open original thread") -> must hand off to mainWindow!
    await userEvent.click(screen.getByRole("button", { name: "Room members" }));
    await userEvent.click(
      page.getByRole("dialog", { name: "Room members" }).getByRole("button", { name: /^@总控/ }),
    );

    await vi.waitFor(() => {
      expect(openRouteInMainWindow).toHaveBeenCalledWith({
        kind: "thread",
        environmentId: envId,
        threadId: memberThreadId,
      });
    });

    // Standalone window stays on /rooms?standalone=1 with Dock button intact and 0 duplicate AgentIsland.
    expect(router.state.location.pathname).toBe("/rooms");
    expect(router.state.location.search).toMatchObject({ standalone: true, room: "room-sticky" });
    expect(screen.container.querySelector('[data-testid="room-dock-window"]')).not.toBeNull();
    expect(screen.container.querySelector('[data-testid="escaped-thread"]')).toBeNull();
    expect(screen.container.querySelector('[data-testid="mock-agent-island"]')).toBeNull();

    // Open workflow board and click Thread settings -> must hand off to mainWindow!
    await userEvent.click(screen.getByTestId("room-workflow-board-button"));
    await userEvent.click(page.getByTestId("board-open-thread-settings"));

    await vi.waitFor(() => {
      expect(openRouteInMainWindow).toHaveBeenCalledWith({
        kind: "settings",
        section: "threads",
      });
    });
    expect(router.state.location.pathname).toBe("/rooms");
    expect(router.state.location.search).toMatchObject({ standalone: true, room: "room-sticky" });
    expect(screen.container.querySelector('[data-testid="room-dock-window"]')).not.toBeNull();
    expect(screen.container.querySelector('[data-testid="escaped-settings"]')).toBeNull();
    expect(screen.container.querySelector('[data-testid="mock-agent-island"]')).toBeNull();

    // Sticky identity check: even if a route ever changed under a latched standalone window,
    // duplicate AgentIsland and RoomNotificationCoordinator must NEVER mount.
    await router.navigate({ to: "/settings/threads" });
    await vi.waitFor(() => {
      expect(screen.container.querySelector('[data-testid="mock-agent-island"]')).toBeNull();
      expect(screen.container.querySelector('[data-testid="mock-room-notifications"]')).toBeNull();
    });
  });

  it("hands off hired specialist thread from SpecialistTemplateLibraryDialogHost to mainWindow without escaping standalone mode", async () => {
    using stack = new DisposableStack();
    resetRoomsEntranceForTests();
    setStandaloneRoomsWindowForTests(false);
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    const prevBridge = window.desktopBridge;
    const envId = EnvironmentId.make("env-specialist-standalone");
    const projectId = ProjectId.make("proj-standalone");
    const hiredThreadId = ThreadId.make("thread-hired-1");
    const openRouteInMainWindow = vi.fn(
      async (_target: DesktopMainWindowRouteTarget): Promise<void> => {},
    );
    window.desktopBridge = {
      openRouteInMainWindow,
      getClientSettings: async () => DEFAULT_CLIENT_SETTINGS,
      setClientSettings: async () => {},
      getLocalEnvironmentEnabled: () => false,
      getLocalEnvironmentBootstraps: () => [],
    } as unknown as DesktopBridge;

    const project: Project = {
      environmentId: envId,
      id: projectId,
      title: "Alpha Standalone",
      workspaceRoot: "/repo/alpha",
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      scripts: [],
    };
    vi.mocked(useProjects).mockReturnValue([project]);
    vi.mocked(useServerConfigs).mockReturnValue(new Map());
    vi.mocked(useEnvironmentsWithScope).mockReturnValue(new Set([envId]));
    vi.mocked(toAvailableProviderModelEntries).mockReturnValue([
      {
        providerInstanceId: "codex-main",
        driverKind: "codex",
        enabled: true,
        models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol" }],
      },
      {
        providerInstanceId: "ag-main",
        driverKind: "antigravity",
        enabled: true,
        models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
      },
    ]);
    vi.mocked(runHireSpecialist).mockImplementation(async (input, handlers) => {
      input.navigateToThread?.({ environmentId: input.environmentId, threadId: hiredThreadId });
      handlers.onSuccess({
        ok: true,
        environmentId: input.environmentId,
        threadId: hiredThreadId,
        threadKey: `${input.environmentId}:${hiredThreadId}`,
        modelSelection: {
          provider: "codex",
          model: "gpt-6.2-sol",
        } as never,
        soulWritten: false,
        scheduleCreated: false,
        warnings: [],
      });
      handlers.onFinally();
    });

    stack.defer(() => {
      closeSpecialistTemplateDialog();
      resetRoomsEntranceForTests();
      __resetClientSettingsPersistenceForTests();
      vi.mocked(useProjects).mockRestore();
      vi.mocked(useServerConfigs).mockRestore();
      vi.mocked(useEnvironmentsWithScope).mockRestore();
      vi.mocked(toAvailableProviderModelEntries).mockRestore();
      vi.mocked(runHireSpecialist).mockRestore();
      if (prevBridge === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = prevBridge;
      }
    });

    const rootRoute = createRootRoute({
      component: () => (
        <RegistryContext.Provider value={appAtomRegistry}>
          <SpecialistTemplateLibraryDialogHost />
          <ChatRouteLayout />
        </RegistryContext.Provider>
      ),
    });
    const threadRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/$environmentId/$threadId",
      component: () => <div data-testid="escaped-specialist-thread">Escaped Thread</div>,
    });
    const roomsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/rooms",
      validateSearch: RoomsRoute.options.validateSearch,
      component: () => <div data-testid="standalone-rooms-surface">Standalone Rooms</div>,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([threadRoute, roomsRoute]),
      history: createMemoryHistory({
        initialEntries: ["/rooms?standalone=1"],
      }),
    });

    await using screen = await render(<RouterProvider router={router} />, { router: false });

    await act(async () => {
      openSpecialistTemplateDialog({ environmentId: envId, projectId });
    });

    const hireButton = page.getByTestId("specialist-hire-submit");
    await expect.element(hireButton).toBeVisible();
    await userEvent.click(hireButton);

    await vi.waitFor(() => {
      expect(openRouteInMainWindow).toHaveBeenCalledWith({
        kind: "thread",
        environmentId: envId,
        threadId: hiredThreadId,
      });
      expect(appAtomRegistry.get(specialistTemplateDialogAtom)).toBeNull();
    });
    expect(router.state.location.pathname).toBe("/rooms");
    expect(router.state.location.search).toMatchObject({ standalone: true });
    expect(screen.container.querySelector('[data-testid="escaped-specialist-thread"]')).toBeNull();
  });

  it("hands off Thread settings from RoleProfileDialogHost to mainWindow and omits button when bridge is absent in standalone mode", async () => {
    using stack = new DisposableStack();
    resetRoomsEntranceForTests();
    setStandaloneRoomsWindowForTests(false);
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    const prevBridge = window.desktopBridge;
    const envId = EnvironmentId.make("env-role-standalone");
    const threadId = ThreadId.make("thread-role-1");
    const openRouteInMainWindow = vi.fn(
      async (_target: DesktopMainWindowRouteTarget): Promise<void> => {},
    );
    window.desktopBridge = {
      openRouteInMainWindow,
      getClientSettings: async () => DEFAULT_CLIENT_SETTINGS,
      setClientSettings: async () => {},
      getLocalEnvironmentEnabled: () => false,
      getLocalEnvironmentBootstraps: () => [],
    } as unknown as DesktopBridge;

    stack.defer(() => {
      closeRoleProfileDialog();
      resetRoomsEntranceForTests();
      __resetClientSettingsPersistenceForTests();
      if (prevBridge === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = prevBridge;
      }
    });

    const rootRoute = createRootRoute({
      component: () => (
        <RegistryContext.Provider value={appAtomRegistry}>
          <RoleProfileDialogHost />
          <ChatRouteLayout />
        </RegistryContext.Provider>
      ),
    });
    const settingsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/settings/threads",
      component: () => <div data-testid="escaped-role-settings">Escaped Settings</div>,
    });
    const roomsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/rooms",
      validateSearch: RoomsRoute.options.validateSearch,
      component: () => <div data-testid="standalone-rooms-surface">Standalone Rooms</div>,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([settingsRoute, roomsRoute]),
      history: createMemoryHistory({
        initialEntries: ["/rooms?standalone=1"],
      }),
    });

    await using screen = await render(<RouterProvider router={router} />, { router: false });

    await act(async () => {
      openRoleProfileDialog({
        threadRef: scopeThreadRef(envId, threadId),
        threadTitle: "总控角色",
      });
    });

    const settingsButton = page.getByTestId("role-profile-open-thread-settings");
    await expect.element(settingsButton).toBeVisible();
    await userEvent.click(settingsButton);

    await vi.waitFor(() => {
      expect(openRouteInMainWindow).toHaveBeenCalledWith({
        kind: "settings",
        section: "threads",
      });
      expect(appAtomRegistry.get(roleProfileDialogAtom)).toBeNull();
    });
    expect(router.state.location.pathname).toBe("/rooms");
    expect(router.state.location.search).toMatchObject({ standalone: true });
    expect(screen.container.querySelector('[data-testid="escaped-role-settings"]')).toBeNull();

    // When desktopBridge.openRouteInMainWindow is unavailable in standalone mode, omit the button cleanly.
    delete window.desktopBridge;
    await act(async () => {
      openRoleProfileDialog({
        threadRef: scopeThreadRef(envId, threadId),
        threadTitle: "总控角色",
      });
    });
    await expect.element(page.getByTestId("role-profile-auto-distill-status")).toBeVisible();
    expect(document.querySelector('[data-testid="role-profile-open-thread-settings"]')).toBeNull();
  });

  it("skips Snap Shot startup resume redirect on standalone /rooms?standalone=1 while preserving it on main routes", async () => {
    using stack = new DisposableStack();
    resetRoomsEntranceForTests();
    setStandaloneRoomsWindowForTests(false);
    const prevBridge = window.desktopBridge;
    const prevResume = window.localStorage.getItem("t3code:snap-shot-setup-resume:v1");
    window.localStorage.setItem("t3code:snap-shot-setup-resume:v1", "enabled");
    window.desktopBridge = {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getClientSettings: async () => DEFAULT_CLIENT_SETTINGS,
      setClientSettings: async () => {},
    } as unknown as DesktopBridge;
    vi.mocked(resolveInitialServerAuthGateState).mockResolvedValue({
      status: "authenticated",
    } as never);
    vi.mocked(configureClientTracing).mockResolvedValue(undefined as never);

    stack.defer(() => {
      resetRoomsEntranceForTests();
      vi.mocked(resolveInitialServerAuthGateState).mockRestore();
      vi.mocked(configureClientTracing).mockRestore();
      if (prevBridge === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = prevBridge;
      }
      if (prevResume === null) {
        window.localStorage.removeItem("t3code:snap-shot-setup-resume:v1");
      } else {
        window.localStorage.setItem("t3code:snap-shot-setup-resume:v1", prevResume);
      }
    });

    const rootBeforeLoad = RootRoute.options.beforeLoad;
    if (!rootBeforeLoad) {
      throw new Error("Expected RootRoute.options.beforeLoad to be defined");
    }

    const buildRouter = (initialEntry: string) => {
      const rootRoute = createRootRoute({
        beforeLoad: rootBeforeLoad,
        component: ChatRouteLayout,
      });
      const indexRoute = createRoute({
        getParentRoute: () => rootRoute,
        path: "/",
        component: () => <div data-testid="main-home-outlet">Home</div>,
      });
      const snapShotRoute = createRoute({
        getParentRoute: () => rootRoute,
        path: "/settings/snap-shot",
        component: () => <div data-testid="snap-shot-settings-outlet">Snap Shot Settings</div>,
      });
      const roomsRoute = createRoute({
        getParentRoute: () => rootRoute,
        path: "/rooms",
        validateSearch: RoomsRoute.options.validateSearch,
        component: () => <div data-testid="standalone-rooms-outlet">Standalone Rooms</div>,
      });
      return createRouter({
        routeTree: rootRoute.addChildren([indexRoute, snapShotRoute, roomsRoute]),
        history: createMemoryHistory({ initialEntries: [initialEntry] }),
      });
    };

    const standaloneRouter = buildRouter("/rooms?standalone=1");
    await standaloneRouter.load();
    expect(standaloneRouter.state.location.pathname).toBe("/rooms");
    expect(
      isStandaloneRoomsLocation(
        standaloneRouter.state.location.pathname,
        standaloneRouter.state.location.search,
      ),
    ).toBe(true);
    expect(standaloneRouter.state.matches.at(-1)?.search).toMatchObject({ standalone: true });

    // Non-standalone boot still triggers the Snap Shot resume redirect, proving the flag was not consumed.
    const mainRouter = buildRouter("/");
    await mainRouter.load();
    expect(mainRouter.state.location.pathname).toBe("/settings/snap-shot");
  });

  it("hands off markdown t3-thread links and assistant citations to mainWindow and blocks PR navigation without threadRef in standalone mode", async () => {
    using stack = new DisposableStack();
    const originalViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
    };
    resetRoomsEntranceForTests();
    setStandaloneRoomsWindowForTests(false);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      pullRequestLinksOpenInApp: true,
      browserLinkTarget: "system",
    });
    const prevBridge = window.desktopBridge;
    const savedRoomStorage = new Map<string, string>();
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (key?.startsWith("t3code:room")) {
        const value = window.localStorage.getItem(key);
        if (value !== null) savedRoomStorage.set(key, value);
      }
    }
    const clearRoomStorageKeys = () => {
      for (const key of Object.keys(window.localStorage)) {
        if (key.startsWith("t3code:room")) {
          window.localStorage.removeItem(key);
        }
      }
    };
    clearRoomStorageKeys();
    const envId = EnvironmentId.make("env-md-standalone");
    const projectId = ProjectId.make("proj-md-standalone");
    const memberThreadId = ThreadId.make("thread-md-member");
    const linkedThreadId = ThreadId.make("thread-md-target");
    const citedThreadId = ThreadId.make("thread-md-cited");
    const prUrl = "https://github.com/Effect-TS/effect/pull/86";
    const openRouteInMainWindow = vi.fn(
      async (_target: DesktopMainWindowRouteTarget): Promise<void> => {},
    );
    window.desktopBridge = {
      openRoomsWindow: vi.fn(async () => ({ open: true, alwaysOnTop: false })),
      dockRoomsToMainWindow: vi.fn(async () => {}),
      setRoomsWindowAlwaysOnTop: vi.fn(async (alwaysOnTop: boolean) => ({
        open: true,
        alwaysOnTop,
      })),
      getRoomsWindowState: vi.fn(async () => ({ open: true, alwaysOnTop: false })),
      onRoomsWindowStateChange: () => () => {},
      openRouteInMainWindow,
      getClientSettings: async () => DEFAULT_CLIENT_SETTINGS,
      setClientSettings: async () => {},
      getLocalEnvironmentEnabled: () => false,
      getLocalEnvironmentBootstraps: () => [],
    } as unknown as DesktopBridge;

    const project: Project = {
      environmentId: envId,
      id: projectId,
      title: "Effect Repo",
      workspaceRoot: "/repo/effect",
      repositoryIdentity: {
        provider: SourceControlProviderKind.make("github"),
        canonicalKey: "github.com/effect-ts/effect",
        displayName: "Effect-TS/effect",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "https://github.com/Effect-TS/effect.git",
        },
      },
      defaultModelSelection: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      scripts: [],
    };
    const linkedShell = {
      environmentId: envId,
      id: linkedThreadId,
      title: "Standalone Thread Target",
      projectId,
      lineage: {
        rootThreadId: linkedThreadId,
        parentThreadId: null,
        relationshipToParent: null,
        sideChat: false,
      },
    };
    vi.mocked(useProjects).mockReturnValue([project]);
    vi.mocked(readProjects).mockReturnValue([project]);
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(envId);
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: envId, label: "Standalone Env" } as never,
    ]);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([envId]);
    vi.mocked(useThreadShell).mockImplementation((ref) =>
      ref?.environmentId === envId && ref.threadId === linkedThreadId
        ? (linkedShell as never)
        : null,
    );
    const originalRegistryGet = appAtomRegistry.get.bind(appAtomRegistry);
    const registryGetSpy = vi.spyOn(appAtomRegistry, "get").mockImplementation(((atom: unknown) => {
      if (atom === environmentServerConfigsAtom) {
        return new Map([[envId, {}]]);
      }
      return originalRegistryGet(atom as never);
    }) as typeof appAtomRegistry.get);

    stack.defer(() => {
      registryGetSpy.mockRestore();
      vi.mocked(useProjects).mockRestore();
      vi.mocked(readProjects).mockRestore();
      vi.mocked(usePrimaryEnvironmentId).mockRestore();
      vi.mocked(useEnvironmentIdentities).mockRestore();
      vi.mocked(useConnectedEnvironmentIds).mockRestore();
      vi.mocked(useThreadShell).mockRestore();
      resetRoomsEntranceForTests();
      __resetClientSettingsPersistenceForTests();
      if (prevBridge === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = prevBridge;
      }
      clearRoomStorageKeys();
      for (const [key, value] of savedRoomStorage) {
        window.localStorage.setItem(key, value);
      }
      applySyncedRoomsSnapshot(
        {
          rooms: [],
          messages: {},
          activeRoomId: null,
          lastReadAtByRoom: {},
          deletedRoomIds: [],
        },
        { persistLocalCache: false },
      );
    });

    const citationMarkdown = serializeAssistantCitation({
      version: 1,
      environmentId: envId,
      threadId: citedThreadId,
      messageId: MessageId.make("msg-cited-standalone"),
      text: "Quoted standalone finding",
      start: 0,
      end: 25,
      prefix: "",
      suffix: "",
    });
    const assistantMarkdown = [
      `See [Standalone Thread Target](t3-thread://v2/${envId}/${linkedThreadId}) for details.`,
      "",
      citationMarkdown,
    ].join("\n");

    applySyncedRoomsSnapshot({
      activeRoomId: "room-md-links",
      rooms: [
        {
          id: "room-md-links",
          name: "Markdown 防逃逸群",
          description: "",
          defaultOwnerKey: "host",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          members: [
            {
              key: "host",
              ref: { environmentId: envId, threadId: memberThreadId },
              alias: "总控",
              fallbackTitle: "总控线程",
              fallbackProjectTitle: "Effect Repo",
              accent: "blue",
              joinedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        },
      ],
      messages: {
        "room-md-links": [
          {
            id: "msg-md-1",
            kind: "assistant",
            memberKey: "host",
            ref: { environmentId: envId, threadId: memberThreadId },
            alias: "总控",
            runId: "run-md-1",
            sourceItemId: "item-md-1",
            fromStandaloneThread: false,
            text: assistantMarkdown,
            streaming: false,
            createdAt: "2026-01-01T00:01:00.000Z",
          },
        ],
      },
      lastReadAtByRoom: {},
      deletedRoomIds: [],
    });

    function StandaloneMarkdownRoomsRoute() {
      const { room, view, standalone } = roomsRoute.useSearch();
      const controller = useRoomsController(room, view, standalone === true);
      return (
        <>
          <RoomsPage controller={controller} viewMode={view ?? "timeline"} standalone />
          <div data-testid="standalone-role-preview-markdown">
            <ChatMarkdown
              text={`Review [Effect PR #86](${prUrl})`}
              cwd={undefined}
              environmentId={envId}
            />
          </div>
        </>
      );
    }

    const rootRoute = createRootRoute({
      component: () => (
        <RegistryContext.Provider value={appAtomRegistry}>
          <SidebarProvider>
            <ChatRouteLayout />
          </SidebarProvider>
        </RegistryContext.Provider>
      ),
    });
    const threadRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/$environmentId/$threadId",
      component: () => <div data-testid="escaped-md-thread">Escaped Thread</div>,
    });
    const pullRequestsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/pull-requests",
      component: () => <div data-testid="escaped-md-pull-requests">Escaped PRs</div>,
    });
    const roomsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/rooms",
      validateSearch: RoomsRoute.options.validateSearch,
      component: StandaloneMarkdownRoomsRoute,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([threadRoute, pullRequestsRoute, roomsRoute]),
      history: createMemoryHistory({
        initialEntries: ["/rooms?standalone=1&room=room-md-links"],
      }),
    });

    await using screen = await render(<RouterProvider router={router} />, { router: false });

    // 1. t3-thread:// chip must render as a button (never a TanStack <Link>) and hand off to mainWindow.
    const threadChipButton = screen.getByRole("button", {
      name: "Thread, Standalone Thread Target",
    });
    await expect.element(threadChipButton).toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: "Thread, Standalone Thread Target" }))
      .not.toBeInTheDocument();
    await userEvent.click(threadChipButton);
    await vi.waitFor(() => {
      expect(openRouteInMainWindow).toHaveBeenCalledWith({
        kind: "thread",
        environmentId: envId,
        threadId: linkedThreadId,
      });
    });
    expect(router.state.location.pathname).toBe("/rooms");
    expect(router.state.location.search).toMatchObject({ standalone: true, room: "room-md-links" });
    expect(screen.container.querySelector('[data-testid="escaped-md-thread"]')).toBeNull();

    // 2. Assistant citation embed must render as a button (never a navigating <Link>) and hand off to mainWindow.
    const citationButton = screen.getByRole("button", { name: /Quoted standalone finding/ });
    await expect.element(citationButton).toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: /Quoted standalone finding/ }))
      .not.toBeInTheDocument();
    await userEvent.click(citationButton);
    await vi.waitFor(() => {
      expect(openRouteInMainWindow).toHaveBeenCalledWith({
        kind: "thread",
        environmentId: envId,
        threadId: citedThreadId,
      });
    });
    expect(router.state.location.pathname).toBe("/rooms");
    expect(router.state.location.search).toMatchObject({ standalone: true, room: "room-md-links" });
    expect(screen.container.querySelector('[data-testid="escaped-md-thread"]')).toBeNull();

    // 3. Repo PR link without threadRef (e.g. RoleProfileDialog markdown preview) must NOT navigate to /pull-requests.
    const prContainer = screen.container.querySelector(
      '[data-testid="standalone-role-preview-markdown"]',
    );
    expect(prContainer).not.toBeNull();
    const prDefaultPrevented: boolean[] = [];
    prContainer!.addEventListener(
      "click",
      (nativeEvent) => {
        prDefaultPrevented.push(nativeEvent.defaultPrevented);
        // Prevent browser popup opening during test while observing whether ChatMarkdown/openPullRequestLink claimed it.
        nativeEvent.preventDefault();
      },
      { once: true },
    );
    const prAnchor = prContainer!.querySelector<HTMLAnchorElement>(`a[href="${prUrl}"]`);
    expect(prAnchor).not.toBeNull();
    await act(async () => {
      prAnchor!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(prDefaultPrevented).toEqual([false]);
    expect(router.state.location.pathname).toBe("/rooms");
    expect(router.state.location.search).toMatchObject({ standalone: true, room: "room-md-links" });
    expect(screen.container.querySelector('[data-testid="escaped-md-pull-requests"]')).toBeNull();

    // 4. With desktopBridge absent, clicking thread chip and citation stays cleanly non-navigating on /rooms?standalone=1.
    delete window.desktopBridge;
    await userEvent.click(threadChipButton);
    await userEvent.click(citationButton);
    expect(router.state.location.pathname).toBe("/rooms");
    expect(router.state.location.search).toMatchObject({ standalone: true, room: "room-md-links" });
    expect(screen.container.querySelector('[data-testid="escaped-md-thread"]')).toBeNull();
  });
});
