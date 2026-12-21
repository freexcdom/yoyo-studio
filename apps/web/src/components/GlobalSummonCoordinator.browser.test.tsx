import type {
  DesktopBridge,
  DesktopGlobalSummonShortcutState,
  DesktopMainWindowRouteTarget,
} from "@t3tools/contracts";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import type { RoomCompletionNotice } from "../state/rooms/notifications";
import { makeThreadFixture } from "../test-fixtures";
import {
  clearOptimisticCompletedRead,
  recordOptimisticCompletedRead,
} from "./island/agentIslandLogic";

const toastAdd = vi.hoisted(() => vi.fn());
const mockShells = vi.hoisted(() => ({ current: [] as readonly EnvironmentThreadShell[] }));
const markRoomAsReadSpy = vi.hoisted(() => vi.fn());
const completionNoticeListeners = vi.hoisted(
  () => new Set<(notices: readonly RoomCompletionNotice[]) => void>(),
);
vi.mock(import("./ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: toastAdd } };
});
vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShells: () => mockShells.current,
}));
vi.mock(import("../state/rooms/useRoomsController"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    markRoomAsRead: (roomId: string) => {
      markRoomAsReadSpy(roomId);
      actual.markRoomAsRead(roomId);
    },
    readActiveRoomId: (requested?: string | null) =>
      requested ?? actual.readActiveRoomId(requested),
    subscribeRoomCompletionNotices: (
      listener: (notices: readonly RoomCompletionNotice[]) => void,
    ) => {
      completionNoticeListeners.add(listener);
      return () => {
        completionNoticeListeners.delete(listener);
      };
    },
  };
});

import { GlobalSummonCoordinator } from "./GlobalSummonCoordinator";
import { resetRoomsEntranceForTests } from "./rooms/roomsEntrance";
import { deriveRoomBadgeSummary } from "../state/rooms/notifications";
import { writeRoomsStorage } from "../state/rooms/storage";
import {
  applySyncedRoomsSnapshot,
  getCurrentRoomsSnapshot,
} from "../state/rooms/useRoomsController";

function installCoordinatorBridge(initialState: DesktopGlobalSummonShortcutState) {
  const originalDesktopBridge = window.desktopBridge;
  const stateListeners = new Set<(state: DesktopGlobalSummonShortcutState) => void>();
  const menuListeners = new Set<(action: string) => void>();
  const routeListeners = new Set<(target: DesktopMainWindowRouteTarget) => void>();
  const hideWindowToTray = vi.fn(async () => true);
  toastAdd.mockReset();

  window.desktopBridge = {
    onMenuAction: (listener: (action: string) => void) => {
      menuListeners.add(listener);
      return () => {
        menuListeners.delete(listener);
      };
    },
    onMainWindowNavigateRoute: (listener: (target: DesktopMainWindowRouteTarget) => void) => {
      routeListeners.add(listener);
      return () => {
        routeListeners.delete(listener);
      };
    },
    hideWindowToTray,
    getGlobalSummonShortcutState: async () => initialState,
    onGlobalSummonShortcutState: (listener: (state: DesktopGlobalSummonShortcutState) => void) => {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
  } as unknown as DesktopBridge;

  return {
    emitState: (state: DesktopGlobalSummonShortcutState) => {
      for (const listener of stateListeners) {
        listener(state);
      }
    },
    emitMenuAction: (action: string) => {
      for (const listener of menuListeners) {
        listener(action);
      }
    },
    emitRouteHandoff: (target: DesktopMainWindowRouteTarget) => {
      for (const listener of routeListeners) {
        listener(target);
      }
    },
    hideWindowToTray,
    [Symbol.dispose]: () => {
      if (originalDesktopBridge === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = originalDesktopBridge;
      }
      mockShells.current = [];
      toastAdd.mockReset();
    },
  };
}

describe("GlobalSummonCoordinator conflict notice", () => {
  it("shows a single warning toast on startup conflict and navigates to settings on action click", async () => {
    const conflictState: DesktopGlobalSummonShortcutState = {
      status: "conflict",
      configuredShortcut: "Alt+Z",
      accelerator: "Alt+Z",
      reason: "Shortcut is already in use by another app or system overlay.",
    };
    using harness = installCoordinatorBridge(conflictState);

    await using screen = await render(<GlobalSummonCoordinator />, { router: "/" });

    await vi.waitFor(() => {
      expect(toastAdd).toHaveBeenCalledOnce();
    });

    const firstCall = toastAdd.mock.calls[0]?.[0] as {
      type: string;
      title: string;
      description: string;
      actionProps?: { children: string; onClick: () => void };
    };
    expect(firstCall.type).toBe("warning");
    expect(firstCall.title).toContain("Alt + Z");
    expect(firstCall.description).toContain("NVIDIA Overlay");
    expect(firstCall.actionProps?.children).toBe("Change shortcut");

    // Repeated conflict updates for the same shortcut must not spam toasts.
    await act(async () => {
      harness.emitState(conflictState);
    });
    expect(toastAdd).toHaveBeenCalledOnce();

    // Clicking the toast action navigates directly to General Settings -> Global summon shortcut.
    await act(async () => {
      firstCall.actionProps?.onClick();
    });
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe("/settings/general");
      expect(screen.router?.state.location.hash).toBe("global-summon-shortcut");
    });
  });

  it("suppresses startup conflict toast when already viewing settings", async () => {
    using _harness = installCoordinatorBridge({
      status: "conflict",
      configuredShortcut: "Alt+Z",
      accelerator: "Alt+Z",
      reason: "Shortcut is already in use by another app or system overlay.",
    });

    await using _screen = await render(<GlobalSummonCoordinator />, {
      router: "/settings/general",
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(toastAdd).not.toHaveBeenCalled();
  });

  it("notifies again if a previously resolved shortcut later conflicts on another accelerator", async () => {
    using harness = installCoordinatorBridge({
      status: "conflict",
      configuredShortcut: "Alt+Z",
      accelerator: "Alt+Z",
      reason: "Taken",
    });

    await using _screen = await render(<GlobalSummonCoordinator />, { router: "/" });

    await vi.waitFor(() => {
      expect(toastAdd).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      harness.emitState({
        status: "registered",
        configuredShortcut: "Alt+Shift+Z",
        accelerator: "Alt+Shift+Z",
        reason: null,
      });
    });

    await act(async () => {
      harness.emitState({
        status: "conflict",
        configuredShortcut: "Control+Alt+Z",
        accelerator: "Control+Alt+Z",
        reason: "Taken",
      });
    });

    expect(toastAdd).toHaveBeenCalledTimes(2);
    const secondCall = toastAdd.mock.calls[1]?.[0] as { title: string };
    expect(secondCall.title).toContain("Ctrl + Alt + Z");
  });

  it("skips a completed thread after it is optimistically marked read from Active tasks", async () => {
    const env = EnvironmentId.make("env-summon");
    const threadId = ThreadId.make("done-summon");
    const key = `${env}:${threadId}`;
    const visitedBefore = "2026-11-24T00:00:00.000Z";
    const completedAt = "2026-11-24T00:05:00.000Z";

    mockShells.current = [
      makeThreadFixture({
        environmentId: env,
        projectId: ProjectId.make("proj-1"),
        id: threadId,
        title: "Finished thread",
        lastVisitedAt: visitedBefore,
        latestRun: {
          runId: RunId.make("run-1"),
          status: "completed",
          requestedAt: null,
          startedAt: null,
          completedAt,
          assistantMessageId: null,
        },
      }),
    ];

    using harness = installCoordinatorBridge({
      status: "registered",
      configuredShortcut: "Alt+Z",
      accelerator: "Alt+Z",
      reason: null,
    });
    recordOptimisticCompletedRead(key, {
      environmentId: env,
      baselineLastVisitedAt: visitedBefore,
      completedAt,
      acknowledgedSequence: null,
    });
    try {
      await using screen = await render(<GlobalSummonCoordinator />, { router: "/" });
      await act(async () => {
        harness.emitMenuAction("summon.focused-toggle");
      });
      expect(screen.router?.state.location.pathname).toBe("/");
      expect(harness.hideWindowToTray).toHaveBeenCalledOnce();
    } finally {
      clearOptimisticCompletedRead(key);
    }
  });

  it("marks active standalone room read when live completion notices arrive while focused and visible", async () => {
    using stack = new DisposableStack();
    resetRoomsEntranceForTests();
    markRoomAsReadSpy.mockReset();
    let focused = true;
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    stack.defer(() => {
      hasFocusSpy.mockRestore();
      resetRoomsEntranceForTests();
      markRoomAsReadSpy.mockReset();
    });

    await using _screen = await render(<GlobalSummonCoordinator standaloneRooms />, {
      router: "/rooms?standalone=1&room=room-live",
    });

    await vi.waitFor(() => {
      expect(markRoomAsReadSpy).toHaveBeenCalledWith("room-live");
    });
    markRoomAsReadSpy.mockClear();

    const emitNotices = (notices: readonly RoomCompletionNotice[]) => {
      for (const listener of completionNoticeListeners) {
        listener(notices);
      }
    };

    // Active room reply while focused -> marked read immediately.
    await act(async () => {
      emitNotices([
        {
          id: "notice-1",
          roomId: "room-live",
          roomName: "Live Room",
          kind: "reply",
          senderAlias: "总控",
          preview: "Done",
        },
      ]);
    });
    expect(markRoomAsReadSpy).toHaveBeenCalledTimes(1);
    expect(markRoomAsReadSpy).toHaveBeenCalledWith("room-live");

    // Different room reply -> NOT marked read.
    markRoomAsReadSpy.mockClear();
    await act(async () => {
      emitNotices([
        {
          id: "notice-2",
          roomId: "room-other",
          roomName: "Other Room",
          kind: "reply",
          senderAlias: "产品",
          preview: "Hi",
        },
      ]);
    });
    expect(markRoomAsReadSpy).not.toHaveBeenCalled();

    // Unfocused standalone window -> NOT marked read until focus returns.
    focused = false;
    await act(async () => {
      emitNotices([
        {
          id: "notice-3",
          roomId: "room-live",
          roomName: "Live Room",
          kind: "reply",
          senderAlias: "总控",
          preview: "While blurred",
        },
      ]);
    });
    expect(markRoomAsReadSpy).not.toHaveBeenCalled();
  });

  it("dynamically resolves active room after cold hydration in standalone mode and marks completion notices read", async () => {
    using stack = new DisposableStack();
    resetRoomsEntranceForTests();
    markRoomAsReadSpy.mockReset();
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const savedStorage = new Map<string, string>();
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (key?.startsWith("t3code:room")) {
        const value = window.localStorage.getItem(key);
        if (value !== null) savedStorage.set(key, value);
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
    applySyncedRoomsSnapshot({
      rooms: [],
      messages: {},
      activeRoomId: null,
      lastReadAtByRoom: {},
      deletedRoomIds: [],
    });
    stack.defer(() => {
      hasFocusSpy.mockRestore();
      resetRoomsEntranceForTests();
      markRoomAsReadSpy.mockReset();
      clearRoomStorageKeys();
      for (const [key, value] of savedStorage) {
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

    await using _screen = await render(<GlobalSummonCoordinator standaloneRooms />, {
      router: "/rooms?standalone=1",
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(markRoomAsReadSpy).not.toHaveBeenCalled();

    // Hydrate rooms after standalone window already mounted.
    await act(async () => {
      applySyncedRoomsSnapshot({
        rooms: [
          {
            id: "room-cold",
            name: "冷启动群",
            description: "",
            defaultOwnerKey: "host",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            members: [],
          },
        ],
        messages: { "room-cold": [] },
        activeRoomId: "room-cold",
        lastReadAtByRoom: {},
        deletedRoomIds: [],
      });
    });

    await vi.waitFor(() => {
      expect(markRoomAsReadSpy).toHaveBeenCalledWith("room-cold");
    });

    markRoomAsReadSpy.mockClear();
    const emitNotices = (notices: readonly RoomCompletionNotice[]) => {
      for (const listener of completionNoticeListeners) {
        listener(notices);
      }
    };

    await act(async () => {
      emitNotices([
        {
          id: "notice-cold-1",
          roomId: "room-cold",
          roomName: "冷启动群",
          kind: "reply",
          senderAlias: "总控",
          preview: "Hydrated reply",
        },
      ]);
    });
    expect(markRoomAsReadSpy).toHaveBeenCalledTimes(1);
    expect(markRoomAsReadSpy).toHaveBeenCalledWith("room-cold");

    markRoomAsReadSpy.mockClear();
    await act(async () => {
      emitNotices([
        {
          id: "notice-cold-other",
          roomId: "room-other",
          roomName: "Other Room",
          kind: "reply",
          senderAlias: "总控",
          preview: "Unrelated room",
        },
      ]);
    });
    expect(markRoomAsReadSpy).not.toHaveBeenCalled();
  });

  it("navigates main window on validated route handoff events from standalone rooms", async () => {
    using harness = installCoordinatorBridge({
      status: "registered",
      configuredShortcut: "Alt+Z",
      accelerator: "Alt+Z",
      reason: null,
    });
    await using screen = await render(<GlobalSummonCoordinator />, { router: "/" });

    await act(async () => {
      harness.emitRouteHandoff({
        kind: "thread",
        environmentId: EnvironmentId.make("env-handoff"),
        threadId: ThreadId.make("thread-99"),
      });
    });
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe("/env-handoff/thread-99");
    });

    await act(async () => {
      harness.emitRouteHandoff({
        kind: "settings",
        section: "threads",
      });
    });
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe("/settings/threads");
    });
  });

  it("marks active standalone room read on cross-window storage updates without completion notices while focused, and skips when blurred", async () => {
    using stack = new DisposableStack();
    resetRoomsEntranceForTests();
    markRoomAsReadSpy.mockReset();
    let focused = true;
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    const savedStorage = new Map<string, string>();
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (key?.startsWith("t3code:room")) {
        const value = window.localStorage.getItem(key);
        if (value !== null) savedStorage.set(key, value);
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

    const envId = EnvironmentId.make("env-dual-sync");
    const threadId = ThreadId.make("thread-dual-sync");
    const room = {
      id: "room-A",
      name: "双窗同步群",
      description: "",
      defaultOwnerKey: "host",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      members: [],
    };
    applySyncedRoomsSnapshot({
      rooms: [room],
      messages: { "room-A": [] },
      activeRoomId: "room-A",
      lastReadAtByRoom: { "room-A": "2026-01-01T00:00:00.000Z" },
      deletedRoomIds: [],
    });

    stack.defer(() => {
      hasFocusSpy.mockRestore();
      resetRoomsEntranceForTests();
      markRoomAsReadSpy.mockReset();
      clearRoomStorageKeys();
      for (const [key, value] of savedStorage) {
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

    await using _screen = await render(<GlobalSummonCoordinator standaloneRooms />, {
      router: "/rooms?standalone=1&room=room-A",
    });

    await vi.waitFor(() => {
      expect(markRoomAsReadSpy).toHaveBeenCalledWith("room-A");
    });
    markRoomAsReadSpy.mockClear();

    const readAfterMount = getCurrentRoomsSnapshot().lastReadAtByRoom?.["room-A"];
    expect(readAfterMount).toBeDefined();

    // Simulate mainWindow committing a newer assistant reply to localStorage + firing a storage event
    // (without firing completionNoticeListeners in roomsWindow).
    const focusedReplyAt = "2099-01-01T00:00:05.000Z";
    const focusedReply = {
      id: "msg-cross-window-1",
      kind: "assistant" as const,
      memberKey: "host",
      ref: { environmentId: envId, threadId },
      alias: "总控",
      runId: "run-cross-1",
      sourceItemId: "item-cross-1",
      fromStandaloneThread: false,
      text: "Committed by mainWindow first",
      streaming: false,
      createdAt: focusedReplyAt,
    };
    writeRoomsStorage({
      rooms: [{ ...room, updatedAt: focusedReplyAt }],
      messages: { "room-A": [focusedReply] },
      activeRoomId: "room-A",
      lastReadAtByRoom: { "room-A": readAfterMount! },
    });
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: "t3code:room:v1:room-A" }));
    });

    expect(markRoomAsReadSpy).toHaveBeenCalledTimes(1);
    expect(markRoomAsReadSpy).toHaveBeenCalledWith("room-A");
    const afterFocusedSync = getCurrentRoomsSnapshot();
    expect((afterFocusedSync.lastReadAtByRoom?.["room-A"] ?? "") >= focusedReplyAt).toBe(true);
    expect(
      deriveRoomBadgeSummary(
        afterFocusedSync.messages["room-A"] ?? [],
        afterFocusedSync.lastReadAtByRoom?.["room-A"],
        false,
      ).unreadCount,
    ).toBe(0);

    // Control: when roomsWindow is blurred, a newer cross-window storage update must NOT mark room-A read.
    focused = false;
    markRoomAsReadSpy.mockClear();
    const blurredReplyAt = "2099-01-01T00:00:10.000Z";
    const blurredReply = {
      ...focusedReply,
      id: "msg-cross-window-2",
      runId: "run-cross-2",
      sourceItemId: "item-cross-2",
      text: "Committed while roomsWindow blurred",
      createdAt: blurredReplyAt,
    };
    writeRoomsStorage({
      rooms: [{ ...room, updatedAt: blurredReplyAt }],
      messages: { "room-A": [focusedReply, blurredReply] },
      activeRoomId: "room-A",
      lastReadAtByRoom: { "room-A": afterFocusedSync.lastReadAtByRoom!["room-A"]! },
    });
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: "t3code:room:v1:room-A" }));
    });

    expect(markRoomAsReadSpy).not.toHaveBeenCalled();
    const afterBlurredSync = getCurrentRoomsSnapshot();
    expect(
      deriveRoomBadgeSummary(
        afterBlurredSync.messages["room-A"] ?? [],
        afterBlurredSync.lastReadAtByRoom?.["room-A"],
        false,
      ).unreadCount,
    ).toBe(1);
  });
});
