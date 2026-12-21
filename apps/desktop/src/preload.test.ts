import type { DesktopBridge } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as IpcChannels from "./ipc/channels.ts";

describe("preload eager navigation buffering", () => {
  afterEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
  });

  it("buffers navigation targets received before renderer subscription and flushes latest valid target on subscribe", async () => {
    const channelListeners = new Map<string, Set<(...args: unknown[]) => void>>();
    let exposedBridge: DesktopBridge | undefined;

    vi.stubGlobal("window", {
      localStorage: {
        getItem: vi.fn(() => null),
        setItem: vi.fn(),
        removeItem: vi.fn(),
        clear: vi.fn(),
        length: 0,
        key: vi.fn(() => null),
      },
      addEventListener: vi.fn(),
    });
    vi.stubGlobal("document", {
      fullscreenElement: null,
      addEventListener: vi.fn(),
      documentElement: {
        style: {
          setProperty: vi.fn(),
        },
      },
    });

    vi.doMock("@clerk/electron/preload", () => ({
      exposeClerkBridge: vi.fn(),
    }));
    vi.doMock("electron", () => ({
      contextBridge: {
        exposeInMainWorld: vi.fn((key: string, value: unknown) => {
          if (key === "desktopBridge") {
            exposedBridge = value as DesktopBridge;
          }
        }),
      },
      ipcRenderer: {
        sendSync: vi.fn(() => null),
        invoke: vi.fn(async () => undefined),
        on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
          const set = channelListeners.get(channel) ?? new Set();
          set.add(listener);
          channelListeners.set(channel, set);
        }),
        removeListener: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
          channelListeners.get(channel)?.delete(listener);
        }),
        off: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
          channelListeners.get(channel)?.delete(listener);
        }),
      },
      webFrame: {
        getZoomFactor: vi.fn(() => 1),
      },
      webUtils: {
        getPathForFile: vi.fn(() => ""),
      },
    }));

    const emit = (channel: string, payload: unknown) => {
      for (const listener of channelListeners.get(channel) ?? []) {
        listener({}, payload);
      }
    };

    await import("./preload.ts");
    expect(exposedBridge).toBeDefined();

    // All three navigation channels must be registered eagerly at preload boot.
    expect(channelListeners.get(IpcChannels.ROOMS_WINDOW_NAVIGATE_CHANNEL)?.size).toBe(1);
    expect(channelListeners.get(IpcChannels.MAIN_WINDOW_NAVIGATE_ROOMS_CHANNEL)?.size).toBe(1);
    expect(channelListeners.get(IpcChannels.MAIN_WINDOW_NAVIGATE_ROUTE_CHANNEL)?.size).toBe(1);

    // Emit targets BEFORE any renderer subscriber mounts (including stale + invalid payloads).
    emit(IpcChannels.ROOMS_WINDOW_NAVIGATE_CHANNEL, { roomId: "room-stale", view: "timeline" });
    emit(IpcChannels.ROOMS_WINDOW_NAVIGATE_CHANNEL, { roomId: "room-latest", view: "office" });
    emit(IpcChannels.ROOMS_WINDOW_NAVIGATE_CHANNEL, { roomId: 12345, view: "invalid" });

    emit(IpcChannels.MAIN_WINDOW_NAVIGATE_ROOMS_CHANNEL, { roomId: "dock-1", view: "compare" });

    emit(IpcChannels.MAIN_WINDOW_NAVIGATE_ROUTE_CHANNEL, {
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-stale",
    });
    emit(IpcChannels.MAIN_WINDOW_NAVIGATE_ROUTE_CHANNEL, {
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-42",
    });
    emit(IpcChannels.MAIN_WINDOW_NAVIGATE_ROUTE_CHANNEL, {
      kind: "thread",
      environmentId: "../evil",
      threadId: "thread-bad",
    });

    const receivedRooms: unknown[] = [];
    const unsubRooms = exposedBridge!.onRoomsWindowNavigate!((target) => {
      receivedRooms.push(target);
    });
    expect(receivedRooms).toEqual([{ roomId: "room-latest", view: "office" }]);

    // Subsequent subscriber does not replay an already-flushed buffer; live events still flow.
    const receivedRoomsSecond: unknown[] = [];
    const unsubRoomsSecond = exposedBridge!.onRoomsWindowNavigate!((target) => {
      receivedRoomsSecond.push(target);
    });
    expect(receivedRoomsSecond).toEqual([]);
    emit(IpcChannels.ROOMS_WINDOW_NAVIGATE_CHANNEL, { roomId: "room-live", view: "compare" });
    expect(receivedRooms).toEqual([
      { roomId: "room-latest", view: "office" },
      { roomId: "room-live", view: "compare" },
    ]);
    expect(receivedRoomsSecond).toEqual([{ roomId: "room-live", view: "compare" }]);
    unsubRooms();
    unsubRoomsSecond();

    const receivedMainRooms: unknown[] = [];
    const unsubMainRooms = exposedBridge!.onMainWindowNavigateRooms!((target) => {
      receivedMainRooms.push(target);
    });
    expect(receivedMainRooms).toEqual([{ roomId: "dock-1", view: "compare" }]);
    unsubMainRooms();

    const receivedRoutes: unknown[] = [];
    const unsubRoutes = exposedBridge!.onMainWindowNavigateRoute!((target) => {
      receivedRoutes.push(target);
    });
    expect(receivedRoutes).toEqual([
      { kind: "thread", environmentId: "env-1", threadId: "thread-42" },
    ]);
    emit(IpcChannels.MAIN_WINDOW_NAVIGATE_ROUTE_CHANNEL, {
      kind: "settings",
      section: "threads",
    });
    expect(receivedRoutes).toEqual([
      { kind: "thread", environmentId: "env-1", threadId: "thread-42" },
      { kind: "settings", section: "threads" },
    ]);
    unsubRoutes();

    const receivedSettings: unknown[] = [];
    const unsubSettings = exposedBridge!.onClientSettingsChange!((settings) => {
      receivedSettings.push(settings);
    });
    expect(channelListeners.get(IpcChannels.CLIENT_SETTINGS_CHANGED_CHANNEL)?.size).toBe(1);
    emit(IpcChannels.CLIENT_SETTINGS_CHANGED_CHANNEL, null);
    emit(IpcChannels.CLIENT_SETTINGS_CHANGED_CHANNEL, "invalid");
    emit(IpcChannels.CLIENT_SETTINGS_CHANGED_CHANNEL, ["not-an-object"]);
    emit(IpcChannels.CLIENT_SETTINGS_CHANGED_CHANNEL, { broadcastMode: true });
    expect(receivedSettings).toEqual([{ broadcastMode: true }]);
    unsubSettings();
    expect(channelListeners.get(IpcChannels.CLIENT_SETTINGS_CHANGED_CHANNEL)?.size).toBe(0);
    emit(IpcChannels.CLIENT_SETTINGS_CHANGED_CHANNEL, { broadcastMode: false });
    expect(receivedSettings).toEqual([{ broadcastMode: true }]);
  });
});
