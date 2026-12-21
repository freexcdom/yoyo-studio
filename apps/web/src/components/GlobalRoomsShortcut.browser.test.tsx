import {
  EnvironmentId,
  ThreadId,
  type DesktopBridge,
  type DesktopRoomsWindowTarget,
} from "@t3tools/contracts";
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { SidebarProvider } from "~/components/ui/sidebar";
import { parseRoomMentions } from "~/state/rooms/mentions";
import type { ChatRoom, RoomMemberLiveInfo, RoomsControllerState } from "~/state/rooms/types";
import { render } from "../../test/render";
import { GlobalSummonCoordinator } from "./GlobalSummonCoordinator";
import { RoomsPage, type RoomViewMode } from "./rooms/RoomsPage";
import { parseStandaloneSearchFlag, resetRoomsEntranceForTests } from "./rooms/roomsEntrance";

const ENV_ID = EnvironmentId.make("desktop-test");

function makeController(
  phases: readonly RoomMemberLiveInfo["phase"][] = ["idle", "idle"],
): RoomsControllerState {
  const room: ChatRoom = {
    id: "command-room",
    name: "指挥室",
    description: "",
    defaultOwnerKey: "host",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    members: [
      {
        key: "host",
        ref: { environmentId: ENV_ID, threadId: ThreadId.make("t-host") },
        alias: "总控",
        fallbackTitle: "总控线程",
        fallbackProjectTitle: "Yoyo Studio",
        accent: "blue",
        joinedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        key: "coder",
        ref: { environmentId: ENV_ID, threadId: ThreadId.make("t-coder") },
        alias: "研发",
        fallbackTitle: "核心研发",
        fallbackProjectTitle: "Yoyo Studio",
        accent: "emerald",
        joinedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  };

  const activeRoomMembers: readonly RoomMemberLiveInfo[] = room.members.map((member, index) => ({
    member,
    title: member.fallbackTitle,
    projectTitle: member.fallbackProjectTitle ?? "",
    phase: phases[index] ?? "idle",
    canOperate: true,
  }));

  return {
    rooms: [room],
    activeRoom: room,
    activeRoomMembers,
    candidateThreads: [],
    timeline: [],
    storageError: null,
    searchQuery: "",
    setSearchQuery: vi.fn(),
    selectRoom: vi.fn(),
    createRoom: vi.fn(async () => ({ ok: true as const, room })),
    updateRoom: vi.fn(async () => ({ ok: true as const, room })),
    deleteRoom: vi.fn(async () => true),
    sendRoomMessage: vi.fn(async () => ({ ok: true as const })),
    retryDelivery: vi.fn(async () => {}),
    openMemberThread: vi.fn(),
    parseDraftMentions: (text) => parseRoomMentions(text, room.members, room.defaultOwnerKey),
  };
}

function parseRoomView(value: unknown): RoomViewMode | undefined {
  return value === "timeline" || value === "compare" || value === "office" ? value : undefined;
}

function createTestRouter(
  initialPath: string,
  phases: readonly RoomMemberLiveInfo["phase"][] = ["idle", "idle"],
  options?: { readonly withSidebarWidthPx?: number },
) {
  const rootRoute = createRootRoute({
    component: () => (
      <SidebarProvider>
        <div className="flex h-dvh w-full">
          {options?.withSidebarWidthPx ? (
            <aside
              data-testid="stub-sidebar"
              style={{ width: `${options.withSidebarWidthPx}px`, flexShrink: 0 }}
            />
          ) : null}
          <div className="min-w-0 flex-1">
            <GlobalSummonCoordinator />
            <Outlet />
          </div>
        </div>
      </SidebarProvider>
    ),
  });

  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <div data-testid="index-route">Home</div>,
  });

  const threadRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/$environmentId/$threadId",
    component: function ThreadStub() {
      const terminalRef = useRef<HTMLDivElement>(null);
      const [showModal, setShowModal] = useState(false);

      useEffect(() => {
        const el = terminalRef.current;
        if (!el) return;
        const swallowBubble = (event: KeyboardEvent) => {
          event.stopPropagation();
        };
        el.addEventListener("keydown", swallowBubble);
        return () => el.removeEventListener("keydown", swallowBubble);
      }, []);

      return (
        <div data-testid="thread-route">
          <textarea data-testid="chat-composer" placeholder="Type message" />
          <div ref={terminalRef} data-testid="xterm-stub">
            <input data-testid="xterm-input" />
          </div>
          <button type="button" data-testid="open-alert-dialog" onClick={() => setShowModal(true)}>
            Open Modal
          </button>
          {showModal ? (
            <div role="alertdialog" aria-modal="true" data-testid="blocking-modal">
              Confirm
            </div>
          ) : null}
        </div>
      );
    },
  });

  const roomsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/rooms",
    validateSearch: (
      search: Record<string, unknown>,
    ): { room?: string; view?: RoomViewMode; standalone?: true } => {
      const room = typeof search.room === "string" && search.room ? search.room : undefined;
      const view = parseRoomView(search.view);
      const standalone = parseStandaloneSearchFlag(search.standalone);
      return {
        ...(room ? { room } : {}),
        ...(view && view !== "timeline" ? { view } : {}),
        ...(standalone ? { standalone: true } : {}),
      };
    },
    component: function RoomsStub() {
      const { view, standalone } = roomsRoute.useSearch();
      const navigate = roomsRoute.useNavigate();
      const [controller] = useState(() => makeController(phases));
      return (
        <RoomsPage
          controller={controller}
          viewMode={view ?? "timeline"}
          standalone={standalone === true}
          onChangeViewMode={(nextView) => {
            void navigate({
              search: (prev) => ({
                ...(prev.room ? { room: prev.room } : {}),
                ...(nextView !== "timeline" ? { view: nextView } : {}),
                ...(prev.standalone ? { standalone: true } : {}),
              }),
            });
          }}
        />
      );
    },
  });

  const routeTree = rootRoute.addChildren([indexRoute, threadRoute, roomsRoute]);
  return createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
}

function dispatchAltG(
  target: EventTarget,
  overrides: Partial<KeyboardEventInit> = {},
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key: "g",
    code: "KeyG",
    altKey: true,
    bubbles: true,
    cancelable: true,
    ...overrides,
  });
  target.dispatchEvent(event);
  return event;
}

function withResetRoomsEntrance(): Disposable {
  resetRoomsEntranceForTests();
  return {
    [Symbol.dispose]: () => {
      resetRoomsEntranceForTests();
    },
  };
}

describe("Global Alt+G toggle & Plan A command-room entrance", () => {
  it("toggles into /rooms from focused chat composer without Sidebar mounted, plays Plan A entrance, focuses room composer, and toggles back", async () => {
    using _cleanup = withResetRoomsEntrance();
    const router = createTestRouter("/desktop-test/thread-1");
    await using screen = await render(<RouterProvider router={router} />);

    const composer = screen.container.querySelector<HTMLTextAreaElement>(
      '[data-testid="chat-composer"]',
    )!;
    composer.focus();
    expect(document.activeElement).toBe(composer);

    // Alt+G while focused inside composer must navigate to /rooms
    dispatchAltG(composer);

    let stage: HTMLElement | null = null;
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/rooms");
      stage = screen.container.querySelector<HTMLElement>('[data-testid="rooms-command-stage"]');
      expect(stage).not.toBeNull();
    });

    expect(stage!.getAttribute("data-room-entrance")).toBe("active");
    expect(stage!.getAttribute("data-room-entrance-tone")).toBe("classic");
    expect(stage!.classList.contains("room-command-enter")).toBe(true);
    const perimeterFx = stage!.querySelector<HTMLElement>('[data-testid="room-ai-perimeter-fx"]');
    expect(perimeterFx).not.toBeNull();
    expect(perimeterFx?.parentElement).toBe(stage);
    expect(perimeterFx?.getAttribute("data-room-entrance-tone")).toBe("classic");
    expect(screen.container.querySelector('[data-testid="room-composer-ai-glow"]')).not.toBeNull();

    // Desk cards get staggered check-in animation + unclipped floating salute pills
    const desks = Array.from(
      screen.container.querySelectorAll<HTMLElement>('[data-desk-checkin="active"]'),
    );
    expect(desks.length).toBeGreaterThanOrEqual(2);
    expect(desks[0]?.style.getPropertyValue("--room-checkin-delay")).toBe("0ms");
    expect(desks[1]?.style.getPropertyValue("--room-checkin-delay")).toBe("45ms");
    const salutes = Array.from(
      screen.container.querySelectorAll<HTMLElement>('[data-desk-salute="active"]'),
    );
    expect(salutes.length).toBeGreaterThanOrEqual(2);
    const scrollRow = desks[0]!.parentElement!;
    expect(salutes[0]!.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      scrollRow.getBoundingClientRect().top - 1,
    );

    // Hotkey entry focuses room composer so user can type right away
    await vi.waitFor(() => {
      const roomTextarea = screen.container.querySelector("textarea");
      expect(roomTextarea).not.toBeNull();
      expect(document.activeElement).toBe(roomTextarea);
    });

    // Entrance clears back to idle automatically and unmounts all FX layers (zero lingering GPU layers)
    await vi.waitFor(
      () => {
        expect(stage?.getAttribute("data-room-entrance")).toBe("idle");
        expect(document.querySelector('[data-testid="room-ai-perimeter-fx"]')).toBeNull();
        expect(screen.container.querySelector('[data-testid="room-composer-ai-glow"]')).toBeNull();
      },
      { timeout: 2_200 },
    );

    // Pressing Alt+G again while focused inside the room composer toggles back to the previous thread
    const roomTextarea = screen.container.querySelector("textarea")!;
    dispatchAltG(roomTextarea);

    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/desktop-test/thread-1");
    });
  });

  it("beats bubble-phase stopPropagation (xterm simulation) and respects repeat / composing / alertdialog guards", async () => {
    using _cleanup = withResetRoomsEntrance();
    const router = createTestRouter("/desktop-test/thread-2");
    await using screen = await render(<RouterProvider router={router} />);

    const xtermInput = screen.container.querySelector<HTMLInputElement>(
      '[data-testid="xterm-input"]',
    )!;
    xtermInput.focus();

    // Repeat, active IME composing, and ambiguous IME Process/229 (no KeyG code) must not navigate
    dispatchAltG(xtermInput, { repeat: true });
    dispatchAltG(xtermInput, { isComposing: true });
    const ambiguousImeEvent = dispatchAltG(xtermInput, {
      key: "Process",
      code: "",
      keyCode: 229,
      isComposing: false,
    });
    expect(ambiguousImeEvent.defaultPrevented).toBe(false);
    expect(router.state.location.pathname).toBe("/desktop-test/thread-2");

    // Open alertdialog must block Alt+G
    screen.container.querySelector<HTMLButtonElement>('[data-testid="open-alert-dialog"]')!.click();
    await vi.waitFor(() => {
      expect(screen.container.querySelector('[data-testid="blocking-modal"]')).not.toBeNull();
    });
    dispatchAltG(xtermInput);
    expect(router.state.location.pathname).toBe("/desktop-test/thread-2");

    // Closed keepMounted modal sheet must NOT block Alt+G, and idle Windows CJK IME (Process/229 + KeyG) must work
    screen.container.querySelector('[data-testid="blocking-modal"]')!.remove();
    const closedKeepMountedSheet = document.createElement("div");
    closedKeepMountedSheet.setAttribute("role", "dialog");
    closedKeepMountedSheet.setAttribute("aria-modal", "true");
    closedKeepMountedSheet.setAttribute("data-closed", "");
    closedKeepMountedSheet.setAttribute("hidden", "");
    document.body.append(closedKeepMountedSheet);
    try {
      const windowsImeEvent = dispatchAltG(xtermInput, {
        key: "Process",
        code: "KeyG",
        keyCode: 229,
        isComposing: false,
      });
      expect(windowsImeEvent.defaultPrevented).toBe(true);
      await vi.waitFor(() => {
        expect(router.state.location.pathname).toBe("/rooms");
      });
    } finally {
      closedKeepMountedSheet.remove();
    }
  });

  it("preserves /rooms?room=...&view=office across Alt+G round-trip and plays staggered office-seat-checkin", async () => {
    using _cleanup = withResetRoomsEntrance();
    const router = createTestRouter("/desktop-test/thread-3");
    await using screen = await render(<RouterProvider router={router} />);

    // Enter real /rooms route with query params for room + office view (matching _chat.rooms.tsx)
    await router.navigate({ href: "/rooms?room=command-room&view=office" });
    await vi.waitFor(() => {
      expect(router.state.location.href).toBe("/rooms?room=command-room&view=office");
      expect(screen.container.querySelectorAll("[data-seat-index]").length).toBeGreaterThanOrEqual(
        2,
      );
    });

    // Toggle back to chat thread via Alt+G
    dispatchAltG(window);
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/desktop-test/thread-3");
    });

    // Toggle back into rooms via Alt+G: must restore ?room=command-room&view=office with office check-in animation
    dispatchAltG(window);
    await vi.waitFor(() => {
      expect(router.state.location.href).toBe("/rooms?room=command-room&view=office");
      const officeCheckins = screen.container.querySelectorAll('[data-seat-checkin="active"]');
      expect(officeCheckins.length).toBeGreaterThanOrEqual(2);
    });
  });

  it("adapts perimeter and composer glow tone to live approval / running states and bounds perimeter glow to the Rooms pane instead of covering the sidebar", async () => {
    using _cleanup = withResetRoomsEntrance();
    const router = createTestRouter("/desktop-test/thread-4", ["running", "approval"], {
      withSidebarWidthPx: 256,
    });
    await using screen = await render(<RouterProvider router={router} />);

    dispatchAltG(window);
    await vi.waitFor(() => {
      const stage = screen.container.querySelector<HTMLElement>(
        '[data-testid="rooms-command-stage"]',
      );
      const fx = stage?.querySelector<HTMLElement>('[data-testid="room-ai-perimeter-fx"]');
      expect(fx?.getAttribute("data-room-entrance-tone")).toBe("approval");
      const stageRect = stage!.getBoundingClientRect();
      const fxRect = fx!.getBoundingClientRect();
      expect(fxRect.left).toBeGreaterThanOrEqual(255);
      expect(Math.abs(fxRect.left - stageRect.left)).toBeLessThanOrEqual(2);
      expect(Math.abs(fxRect.top - stageRect.top)).toBeLessThanOrEqual(2);
      expect(Math.abs(fxRect.width - stageRect.width)).toBeLessThanOrEqual(2);
      expect(Math.abs(fxRect.height - stageRect.height)).toBeLessThanOrEqual(2);
      expect(Math.round(fxRect.width)).toBeLessThan(window.innerWidth);
      const composerGlow = screen.container.querySelector('[data-testid="room-composer-ai-glow"]');
      expect(composerGlow?.parentElement?.getAttribute("data-room-entrance-tone")).toBe("approval");
    });
  });

  it("still navigates on Alt+G even if AudioContext construction throws NotSupportedError", async () => {
    using _cleanup = withResetRoomsEntrance();
    const originalAudioContext = window.AudioContext;
    using _restoreAudio = {
      [Symbol.dispose]: () => {
        Object.defineProperty(window, "AudioContext", {
          configurable: true,
          writable: true,
          value: originalAudioContext,
        });
      },
    };
    Object.defineProperty(window, "AudioContext", {
      configurable: true,
      writable: true,
      value: function BrokenAudioContext() {
        throw new DOMException("Audio device unavailable", "NotSupportedError");
      },
    });

    const router = createTestRouter("/desktop-test/thread-5");
    await using _screen = await render(<RouterProvider router={router} />);

    dispatchAltG(window);
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/rooms");
    });
  });

  it("handles cross-window dock navigation in main window and in-place target updates without Alt+G escape in standalone mode", async () => {
    using _cleanup = withResetRoomsEntrance();
    const prevBridge = window.desktopBridge;
    let mainDockListener: ((target: DesktopRoomsWindowTarget) => void) | null = null;
    let roomsNavigateListener: ((target: DesktopRoomsWindowTarget) => void) | null = null;
    let menuActionListener: ((action: string) => void) | null = null;

    window.desktopBridge = {
      onMenuAction: (listener: (action: string) => void) => {
        menuActionListener = listener;
        return () => {
          menuActionListener = null;
        };
      },
      onMainWindowNavigateRooms: (listener: (target: DesktopRoomsWindowTarget) => void) => {
        mainDockListener = listener;
        return () => {
          mainDockListener = null;
        };
      },
      onRoomsWindowNavigate: (listener: (target: DesktopRoomsWindowTarget) => void) => {
        roomsNavigateListener = listener;
        return () => {
          roomsNavigateListener = null;
        };
      },
    } as unknown as DesktopBridge;
    using _restoreBridge = {
      [Symbol.dispose]: () => {
        if (prevBridge === undefined) {
          delete window.desktopBridge;
        } else {
          window.desktopBridge = prevBridge;
        }
      },
    };

    // Main window docks cleanly from thread route into /rooms?room=...&view=office and preserves Alt+G return.
    {
      const mainRouter = createTestRouter("/desktop-test/thread-9");
      await using _mainScreen = await render(<RouterProvider router={mainRouter} />, {
        router: false,
      });
      await vi.waitFor(() => expect(mainDockListener).not.toBeNull());
      mainDockListener!({ roomId: "command-room", view: "office" });
      await vi.waitFor(() => {
        expect(mainRouter.state.location.pathname).toBe("/rooms");
        expect(mainRouter.state.location.search).toMatchObject({
          room: "command-room",
          view: "office",
        });
      });
      dispatchAltG(window);
      await vi.waitFor(() => {
        expect(mainRouter.state.location.pathname).toBe("/desktop-test/thread-9");
      });
    }

    // Standalone window updates room/view in-place preserving standalone=true, ignores Alt+G and main summon actions.
    {
      const standaloneRouter = createTestRouter("/rooms?standalone=1&room=command-room");
      await using _standaloneScreen = await render(<RouterProvider router={standaloneRouter} />, {
        router: false,
      });
      await vi.waitFor(() => expect(roomsNavigateListener).not.toBeNull());
      expect(menuActionListener).toBeNull();

      roomsNavigateListener!({ roomId: "command-room", view: "office" });
      await vi.waitFor(() => {
        expect(standaloneRouter.state.location.pathname).toBe("/rooms");
        expect(standaloneRouter.state.location.search).toMatchObject({
          standalone: true,
          room: "command-room",
          view: "office",
        });
      });

      const altGEvent = dispatchAltG(window);
      expect(altGEvent.defaultPrevented).toBe(false);
      await standaloneRouter.load();
      expect(standaloneRouter.state.location.pathname).toBe("/rooms");
      expect(standaloneRouter.state.location.search).toMatchObject({ standalone: true });
    }
  });
});
