import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import * as DesktopAppActivation from "../app/DesktopAppActivation.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopWebLinks from "../app/DesktopWebLinks.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as BrowserImport from "../preview/BrowserImport/BrowserImport.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as IpcChannels from "./channels.ts";
import * as DesktopIpc from "./DesktopIpc.ts";
import * as AppActivationIpc from "./methods/appActivation.ts";
import { startFileDrag } from "./methods/fileDrag.ts";
import * as PreviewIpc from "./methods/preview.ts";
import * as WebLinksIpc from "./methods/webLinks.ts";
import {
  closeRoomsWindow,
  dockRoomsToMainWindow,
  getRoomsWindowState,
  hideWindowToTray,
  openRoomsWindow,
  openRouteInMainWindow,
  setRoomsWindowAlwaysOnTop,
} from "./methods/window.ts";

describe("DesktopIpc", () => {
  it.effect(
    "answers top frames of both main and standalone rooms windows while rejecting subframes and guests",
    () =>
      Effect.gen(function* () {
        const mainFrame = {};
        const roomsMainFrame = {};
        const invoke = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
        const sync = new Map<string, DesktopIpc.DesktopIpcSyncListener>();
        const mainWindow = {
          isDestroyed: () => false,
          webContents: { id: 1, mainFrame },
        } as unknown as Electron.BrowserWindow;
        const roomsWindow = {
          isDestroyed: () => false,
          webContents: { id: 3, mainFrame: roomsMainFrame },
        } as unknown as Electron.BrowserWindow;
        const ipc = yield* DesktopIpc.DesktopIpc.pipe(
          Effect.provide(
            DesktopIpc.layer({
              removeHandler: (channel) => void invoke.delete(channel),
              handle: (channel, listener) => void invoke.set(channel, listener),
              removeAllListeners: (channel) => void sync.delete(channel),
              on: (channel, listener) => void sync.set(channel, listener),
            }).pipe(
              Layer.provide(
                Layer.mock(ElectronWindow.ElectronWindow, {
                  main: Effect.succeedSome(mainWindow),
                  trustedAppWindows: Effect.succeed([mainWindow, roomsWindow]),
                }),
              ),
            ),
          ),
        );
        yield* ipc.handle(
          DesktopIpc.makeIpcMethod({
            channel: "token",
            payload: Schema.Void,
            result: Schema.String,
            handler: () => Effect.succeed("secret"),
          }),
        );
        yield* ipc.handleSync({ channel: "token-sync", handler: () => Effect.succeed("secret") });

        const senders = {
          mainApp: { sender: { id: 1 }, senderFrame: mainFrame },
          mainSubframe: { sender: { id: 1 }, senderFrame: {} },
          roomsApp: { sender: { id: 3 }, senderFrame: roomsMainFrame },
          roomsSubframe: { sender: { id: 3 }, senderFrame: {} },
          previewGuest: { sender: { id: 2 }, senderFrame: {} },
        };
        const results: Record<string, unknown> = {};
        for (const [name, sender] of Object.entries(senders)) {
          const event = { ...sender, returnValue: "unset" as unknown };
          sync.get("token-sync")!(event);
          results[name] = [
            yield* Effect.promise(() =>
              Promise.resolve(invoke.get("token")!(sender, undefined)).catch(() => "rejected"),
            ),
            event.returnValue,
          ];
        }
        assert.deepEqual(results, {
          mainApp: ["secret", "secret"],
          mainSubframe: ["rejected", undefined],
          roomsApp: ["secret", "secret"],
          roomsSubframe: ["rejected", undefined],
          previewGuest: ["rejected", undefined],
        });
      }),
  );

  it.effect(
    "wires rooms window IPC channels and rejects invalid view values or URL/path injection in roomId",
    () =>
      Effect.gen(function* () {
        const mainFrame = {};
        const roomsMainFrame = {};
        const invoke = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
        const calls: Array<{ readonly method: string; readonly payload?: unknown }> = [];
        const mainWindow = {
          isDestroyed: () => false,
          webContents: { id: 1, mainFrame },
        } as unknown as Electron.BrowserWindow;
        const roomsWindow = {
          isDestroyed: () => false,
          webContents: { id: 3, mainFrame: roomsMainFrame },
        } as unknown as Electron.BrowserWindow;

        const layer = Layer.mergeAll(
          DesktopIpc.layer({
            removeHandler: (channel) => void invoke.delete(channel),
            handle: (channel, listener) => void invoke.set(channel, listener),
            removeAllListeners: () => undefined,
            on: () => undefined,
          }).pipe(
            Layer.provide(
              Layer.mock(ElectronWindow.ElectronWindow, {
                main: Effect.succeedSome(mainWindow),
                trustedAppWindows: Effect.succeed([mainWindow, roomsWindow]),
              }),
            ),
          ),
          Layer.mock(DesktopWindow.DesktopWindow, {
            openRoomsWindow: (input) =>
              Effect.sync(() => {
                calls.push({ method: "openRoomsWindow", payload: input });
                return { open: true, alwaysOnTop: input?.alwaysOnTop ?? false };
              }),
            closeRoomsWindow: Effect.sync(() => {
              calls.push({ method: "closeRoomsWindow" });
            }),
            dockRoomsToMainWindow: (input) =>
              Effect.sync(() => {
                calls.push({ method: "dockRoomsToMainWindow", payload: input });
              }),
            openRouteInMainWindow: (target) =>
              Effect.sync(() => {
                calls.push({ method: "openRouteInMainWindow", payload: target });
              }),
            setRoomsWindowAlwaysOnTop: (alwaysOnTop) =>
              Effect.sync(() => {
                calls.push({ method: "setRoomsWindowAlwaysOnTop", payload: alwaysOnTop });
                return { open: true, alwaysOnTop };
              }),
            getRoomsWindowState: Effect.sync(() => {
              calls.push({ method: "getRoomsWindowState" });
              return { open: true, alwaysOnTop: true };
            }),
          }),
        );

        yield* Effect.gen(function* () {
          const ipc = yield* DesktopIpc.DesktopIpc;
          yield* ipc.handle(openRoomsWindow);
          yield* ipc.handle(closeRoomsWindow);
          yield* ipc.handle(dockRoomsToMainWindow);
          yield* ipc.handle(openRouteInMainWindow);
          yield* ipc.handle(setRoomsWindowAlwaysOnTop);
          yield* ipc.handle(getRoomsWindowState);

          const fromMain = { sender: { id: 1 }, senderFrame: mainFrame };
          const fromRooms = { sender: { id: 3 }, senderFrame: roomsMainFrame };

          const opened = yield* Effect.promise(() =>
            Promise.resolve(
              invoke.get(IpcChannels.OPEN_ROOMS_WINDOW_CHANNEL)!(fromMain, {
                roomId: "room-alpha_1",
                view: "office",
                alwaysOnTop: true,
              }),
            ),
          );
          assert.deepEqual(opened, { open: true, alwaysOnTop: true });

          const state = yield* Effect.promise(() =>
            Promise.resolve(
              invoke.get(IpcChannels.GET_ROOMS_WINDOW_STATE_CHANNEL)!(fromRooms, undefined),
            ),
          );
          assert.deepEqual(state, { open: true, alwaysOnTop: true });

          const pinned = yield* Effect.promise(() =>
            Promise.resolve(
              invoke.get(IpcChannels.SET_ROOMS_WINDOW_ALWAYS_ON_TOP_CHANNEL)!(fromRooms, false),
            ),
          );
          assert.deepEqual(pinned, { open: true, alwaysOnTop: false });

          yield* Effect.promise(() =>
            Promise.resolve(
              invoke.get(IpcChannels.DOCK_ROOMS_TO_MAIN_WINDOW_CHANNEL)!(fromRooms, {
                roomId: "room-alpha_1",
                view: "compare",
              }),
            ),
          );
          yield* Effect.promise(() =>
            Promise.resolve(
              invoke.get(IpcChannels.CLOSE_ROOMS_WINDOW_CHANNEL)!(fromMain, undefined),
            ),
          );

          const invalidPayloads = [
            { view: "javascript:alert(1)" },
            { view: "settings" },
            { roomId: "https://evil.example/phish" },
            { roomId: "../settings" },
            { roomId: "room/with/slash" },
            { roomId: "room?evil=1" },
            { alwaysOnTop: "yes" },
          ];
          for (const badPayload of invalidPayloads) {
            const outcome = yield* Effect.promise(() =>
              Promise.resolve(
                invoke.get(IpcChannels.OPEN_ROOMS_WINDOW_CHANNEL)!(fromMain, badPayload),
              ).then(
                () => "accepted",
                () => "rejected",
              ),
            );
            assert.strictEqual(outcome, "rejected");
          }

          const badDockOutcome = yield* Effect.promise(() =>
            Promise.resolve(
              invoke.get(IpcChannels.DOCK_ROOMS_TO_MAIN_WINDOW_CHANNEL)!(fromRooms, {
                roomId: "https://evil.example",
                view: "timeline",
              }),
            ).then(
              () => "accepted",
              () => "rejected",
            ),
          );
          assert.strictEqual(badDockOutcome, "rejected");

          yield* Effect.promise(() =>
            Promise.resolve(
              invoke.get(IpcChannels.OPEN_ROUTE_IN_MAIN_WINDOW_CHANNEL)!(fromRooms, {
                kind: "thread",
                environmentId: "wsl:Ubuntu",
                threadId: "mcp:launch:abc_1",
              }),
            ),
          );
          yield* Effect.promise(() =>
            Promise.resolve(
              invoke.get(IpcChannels.OPEN_ROUTE_IN_MAIN_WINDOW_CHANNEL)!(fromRooms, {
                kind: "settings",
                section: "threads",
              }),
            ),
          );

          const invalidRouteTargets = [
            { kind: "url", url: "https://evil.example" },
            { kind: "settings", section: "general" },
            { kind: "thread", environmentId: "../evil", threadId: "t1" },
            { kind: "thread", environmentId: "env-1", threadId: "a/b" },
            { kind: "thread", environmentId: "env-1", threadId: "t1?foo=bar" },
            { kind: "thread", environmentId: "env-1", threadId: "   " },
          ];
          for (const badRoute of invalidRouteTargets) {
            const outcome = yield* Effect.promise(() =>
              Promise.resolve(
                invoke.get(IpcChannels.OPEN_ROUTE_IN_MAIN_WINDOW_CHANNEL)!(fromRooms, badRoute),
              ).then(
                () => "accepted",
                () => "rejected",
              ),
            );
            assert.strictEqual(outcome, "rejected");
          }
        }).pipe(Effect.provide(layer));

        assert.deepEqual(calls, [
          {
            method: "openRoomsWindow",
            payload: { roomId: "room-alpha_1", view: "office", alwaysOnTop: true },
          },
          { method: "getRoomsWindowState" },
          { method: "setRoomsWindowAlwaysOnTop", payload: false },
          {
            method: "dockRoomsToMainWindow",
            payload: { roomId: "room-alpha_1", view: "compare" },
          },
          { method: "closeRoomsWindow" },
          {
            method: "openRouteInMainWindow",
            payload: { kind: "thread", environmentId: "wsl:Ubuntu", threadId: "mcp:launch:abc_1" },
          },
          {
            method: "openRouteInMainWindow",
            payload: { kind: "settings", section: "threads" },
          },
        ]);
      }),
  );

  it.effect(
    "locks appActivation, webLinks, preview, hideWindowToTray, and startFileDrag IPC handlers strictly to mainWindow and rejects roomsWindow",
    () =>
      Effect.gen(function* () {
        const mainFrame = {};
        const roomsMainFrame = {};
        const invoke = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
        const activationReadyCalls: boolean[] = [];
        const activationCompleteCalls: unknown[] = [];
        const webLinksReadyCalls: boolean[] = [];
        const previewShortcutCalls: unknown[] = [];
        const browserImportCalls: number[] = [];
        const mainHide = vi.fn();

        const mainWindow = {
          isDestroyed: () => false,
          hide: mainHide,
          minimize: vi.fn(),
          webContents: { id: 1, mainFrame },
        } as unknown as Electron.BrowserWindow;
        const roomsWindow = {
          isDestroyed: () => false,
          hide: vi.fn(),
          minimize: vi.fn(),
          webContents: { id: 3, mainFrame: roomsMainFrame },
        } as unknown as Electron.BrowserWindow;

        const electronWindowLayer = Layer.mock(ElectronWindow.ElectronWindow, {
          main: Effect.succeedSome(mainWindow),
          trustedAppWindows: Effect.succeed([mainWindow, roomsWindow]),
        });
        const layer = Layer.mergeAll(
          electronWindowLayer,
          DesktopIpc.layer({
            removeHandler: (channel) => void invoke.delete(channel),
            handle: (channel, listener) => void invoke.set(channel, listener),
            removeAllListeners: () => undefined,
            on: () => undefined,
          }).pipe(Layer.provide(electronWindowLayer)),
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            platform: "linux",
            stateDir: "/tmp/t3-ipc-test",
            path: {
              isAbsolute: () => true,
              join: (...parts: string[]) => parts.join("/"),
            },
          } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
          FileSystem.layerNoop({
            exists: () => Effect.succeed(false),
            readFileString: () => Effect.succeed("host"),
          }),
          Layer.mock(DesktopAppActivation.DesktopAppActivation, {
            setRendererReady: (ready) =>
              Effect.sync(() => {
                activationReadyCalls.push(ready);
              }),
            complete: (response) =>
              Effect.sync(() => {
                activationCompleteCalls.push(response);
              }),
          }),
          Layer.mock(DesktopWebLinks.DesktopWebLinks, {
            setRendererReady: (ready) =>
              Effect.sync(() => {
                webLinksReadyCalls.push(ready);
              }),
          }),
          Layer.mock(PreviewManager.PreviewManager, {
            isBrowserPartition: () => false,
            setForwardedShortcuts: (shortcuts) =>
              Effect.sync(() => {
                previewShortcutCalls.push(shortcuts);
              }),
          }),
          Layer.mock(BrowserImport.BrowserImport, {
            listSources: Effect.sync(() => {
              browserImportCalls.push(1);
              return [];
            }),
          }),
        );

        yield* Effect.gen(function* () {
          const ipc = yield* DesktopIpc.DesktopIpc;
          yield* ipc.handle(AppActivationIpc.setReady);
          yield* ipc.handle(AppActivationIpc.complete);
          yield* ipc.handle(WebLinksIpc.setReady);
          yield* ipc.handle(hideWindowToTray);
          yield* ipc.handle(startFileDrag);
          const setForwardedShortcutsMethod = PreviewIpc.methods.find(
            (method) => method.channel === IpcChannels.PREVIEW_SET_FORWARDED_SHORTCUTS_CHANNEL,
          )!;
          yield* ipc.handle(
            setForwardedShortcutsMethod as DesktopIpc.DesktopIpcMethod<
              never,
              PreviewManager.PreviewManager
            >,
          );
          yield* ipc.handle(PreviewIpc.listBrowserImportSources);

          const fromMain = { sender: { id: 1 }, senderFrame: mainFrame };
          const fromRooms = { sender: { id: 3 }, senderFrame: roomsMainFrame };

          const invokeStatus = (
            channel: string,
            sender: DesktopIpc.DesktopIpcInvokeEvent,
            payload: unknown,
          ) =>
            Effect.promise(() =>
              Promise.resolve(invoke.get(channel)!(sender, payload)).then(
                () => "accepted",
                () => "rejected",
              ),
            );

          const invokeError = (
            channel: string,
            sender: DesktopIpc.DesktopIpcInvokeEvent,
            payload: unknown,
          ) =>
            Effect.promise(() =>
              Promise.resolve(invoke.get(channel)!(sender, payload)).then(
                () => null,
                (error: unknown) => error,
              ),
            );

          const completionPayload = {
            version: 1 as const,
            requestId: "req-1",
            ok: true as const,
            projectId: "project-1",
            threadId: "thread-1",
          };
          const dragPayload = {
            environmentId: "host",
            path: "/tmp/example.txt",
          };

          // roomsWindow MUST be rejected on all main-window-only IPCs.
          assert.strictEqual(
            yield* invokeStatus(IpcChannels.DESKTOP_APP_ACTIVATION_READY_CHANNEL, fromRooms, false),
            "rejected",
          );
          assert.strictEqual(
            yield* invokeStatus(
              IpcChannels.DESKTOP_APP_ACTIVATION_COMPLETE_CHANNEL,
              fromRooms,
              completionPayload,
            ),
            "rejected",
          );
          assert.strictEqual(
            yield* invokeStatus(IpcChannels.WEB_LINK_READY_CHANNEL, fromRooms, false),
            "rejected",
          );
          assert.strictEqual(
            yield* invokeStatus(IpcChannels.PREVIEW_SET_FORWARDED_SHORTCUTS_CHANNEL, fromRooms, []),
            "rejected",
          );
          assert.strictEqual(
            yield* invokeStatus(IpcChannels.PREVIEW_IMPORT_SOURCES_CHANNEL, fromRooms, undefined),
            "rejected",
          );
          const hideRoomsError = yield* invokeError(
            IpcChannels.HIDE_WINDOW_TO_TRAY_CHANNEL,
            fromRooms,
            undefined,
          );
          assert.instanceOf(hideRoomsError, Error);
          assert.include(
            String(hideRoomsError),
            `Rejected ${IpcChannels.HIDE_WINDOW_TO_TRAY_CHANNEL}`,
          );
          const dragRoomsError = yield* invokeError(
            IpcChannels.START_FILE_DRAG_CHANNEL,
            fromRooms,
            dragPayload,
          );
          assert.instanceOf(dragRoomsError, Error);
          assert.include(String(dragRoomsError), `Rejected ${IpcChannels.START_FILE_DRAG_CHANNEL}`);
          assert.deepEqual(activationReadyCalls, []);
          assert.deepEqual(activationCompleteCalls, []);
          assert.deepEqual(webLinksReadyCalls, []);
          assert.deepEqual(previewShortcutCalls, []);
          assert.deepEqual(browserImportCalls, []);
          assert.strictEqual(mainHide.mock.calls.length, 0);

          // mainWindow MUST continue to succeed.
          assert.strictEqual(
            yield* invokeStatus(IpcChannels.DESKTOP_APP_ACTIVATION_READY_CHANNEL, fromMain, true),
            "accepted",
          );
          assert.strictEqual(
            yield* invokeStatus(
              IpcChannels.DESKTOP_APP_ACTIVATION_COMPLETE_CHANNEL,
              fromMain,
              completionPayload,
            ),
            "accepted",
          );
          assert.strictEqual(
            yield* invokeStatus(IpcChannels.WEB_LINK_READY_CHANNEL, fromMain, true),
            "accepted",
          );
          assert.strictEqual(
            yield* invokeStatus(IpcChannels.PREVIEW_SET_FORWARDED_SHORTCUTS_CHANNEL, fromMain, []),
            "accepted",
          );
          assert.strictEqual(
            yield* invokeStatus(IpcChannels.PREVIEW_IMPORT_SOURCES_CHANNEL, fromMain, undefined),
            "accepted",
          );
          assert.strictEqual(
            yield* invokeStatus(IpcChannels.HIDE_WINDOW_TO_TRAY_CHANNEL, fromMain, undefined),
            "accepted",
          );
          assert.strictEqual(
            yield* invokeStatus(IpcChannels.START_FILE_DRAG_CHANNEL, fromMain, dragPayload),
            "accepted",
          );
          assert.deepEqual(activationReadyCalls, [true]);
          assert.equal(activationCompleteCalls.length, 1);
          assert.deepEqual(webLinksReadyCalls, [true]);
          assert.deepEqual(previewShortcutCalls, [[]]);
          assert.deepEqual(browserImportCalls, [1]);
          assert.strictEqual(mainHide.mock.calls.length, 1);
        }).pipe(Effect.provide(layer));
      }),
  );
});
