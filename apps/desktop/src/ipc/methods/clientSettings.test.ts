import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";
import type * as Electron from "electron";

vi.mock("electron", () => ({}));

import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopClientSettings from "../../settings/DesktopClientSettings.ts";
import * as DesktopSnapShot from "../../snapShot/DesktopSnapShot.ts";
import * as DesktopTrayAndHotkey from "../../window/DesktopTrayAndHotkey.ts";
import * as IpcChannels from "../channels.ts";
import { setClientSettings } from "./clientSettings.ts";

describe("clientSettings IPC", () => {
  it.effect(
    "broadcasts persisted ClientSettings changes to both mainWindow and roomsWindow while skipping destroyed windows",
    () =>
      Effect.gen(function* () {
        const mainSend = vi.fn();
        const roomsSend = vi.fn();
        const destroyedSend = vi.fn();
        const snapShotConfigured: ClientSettings[] = [];
        const trayConfigured: ClientSettings[] = [];

        const mainWindow = {
          isDestroyed: () => false,
          webContents: { id: 1, send: mainSend },
        } as unknown as Electron.BrowserWindow;
        const roomsWindow = {
          isDestroyed: () => false,
          webContents: { id: 3, send: roomsSend },
        } as unknown as Electron.BrowserWindow;
        const destroyedWindow = {
          isDestroyed: () => true,
          webContents: { id: 4, send: destroyedSend },
        } as unknown as Electron.BrowserWindow;

        const nextSettings: ClientSettings = {
          ...DEFAULT_CLIENT_SETTINGS,
          broadcastMode: true,
          language: "en",
        };

        const layer = Layer.mergeAll(
          DesktopClientSettings.layerTest(Option.some(DEFAULT_CLIENT_SETTINGS)),
          Layer.mock(ElectronWindow.ElectronWindow, {
            trustedAppWindows: Effect.succeed([mainWindow, roomsWindow, destroyedWindow]),
          }),
          Layer.mock(DesktopSnapShot.DesktopSnapShot, {
            configure: (settings) =>
              Effect.sync(() => {
                snapShotConfigured.push(settings);
              }),
          }),
          Layer.mock(DesktopTrayAndHotkey.DesktopTrayAndHotkey, {
            configure: (settings) =>
              Effect.sync(() => {
                trayConfigured.push(settings);
              }),
          }),
          Layer.mock(ElectronApp.ElectronApp, {
            preferredSystemLanguages: Effect.succeed(["en-US"]),
          }),
        );

        yield* setClientSettings.handler(nextSettings).pipe(Effect.provide(layer));

        assert.strictEqual(mainSend.mock.calls.length, 1);
        assert.strictEqual(
          mainSend.mock.calls[0]?.[0],
          IpcChannels.CLIENT_SETTINGS_CHANGED_CHANNEL,
        );
        assert.deepEqual(mainSend.mock.calls[0]?.[1], nextSettings);

        assert.strictEqual(roomsSend.mock.calls.length, 1);
        assert.strictEqual(
          roomsSend.mock.calls[0]?.[0],
          IpcChannels.CLIENT_SETTINGS_CHANGED_CHANNEL,
        );
        assert.deepEqual(roomsSend.mock.calls[0]?.[1], nextSettings);

        assert.strictEqual(destroyedSend.mock.calls.length, 0);
        assert.deepEqual(snapShotConfigured, [nextSettings]);
        assert.deepEqual(trayConfigured, [nextSettings]);
      }),
  );

  it.effect("does not broadcast ClientSettings when persistence fails", () =>
    Effect.gen(function* () {
      const mainSend = vi.fn();
      const roomsSend = vi.fn();
      const mainWindow = {
        isDestroyed: () => false,
        webContents: { id: 1, send: mainSend },
      } as unknown as Electron.BrowserWindow;
      const roomsWindow = {
        isDestroyed: () => false,
        webContents: { id: 3, send: roomsSend },
      } as unknown as Electron.BrowserWindow;

      const writeError = new DesktopClientSettings.DesktopClientSettingsWriteError({
        operation: "replace-settings-file",
        path: "/tmp/client-settings.json",
        cause: new Error("disk full"),
      });

      const layer = Layer.mergeAll(
        Layer.mock(DesktopClientSettings.DesktopClientSettings, {
          set: () => Effect.fail(writeError),
        }),
        Layer.mock(ElectronWindow.ElectronWindow, {
          trustedAppWindows: Effect.succeed([mainWindow, roomsWindow]),
        }),
        Layer.mock(DesktopSnapShot.DesktopSnapShot, {
          configure: () => Effect.void,
        }),
        Layer.mock(DesktopTrayAndHotkey.DesktopTrayAndHotkey, {
          configure: () => Effect.void,
        }),
        Layer.mock(ElectronApp.ElectronApp, {
          preferredSystemLanguages: Effect.succeed(["en-US"]),
        }),
      );

      const exit = yield* Effect.exit(
        setClientSettings
          .handler({ ...DEFAULT_CLIENT_SETTINGS, broadcastMode: true })
          .pipe(Effect.provide(layer)),
      );

      assert.strictEqual(exit._tag, "Failure");
      assert.strictEqual(mainSend.mock.calls.length, 0);
      assert.strictEqual(roomsSend.mock.calls.length, 0);
    }),
  );
});
