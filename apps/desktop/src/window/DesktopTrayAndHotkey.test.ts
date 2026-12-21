import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { beforeEach, vi } from "vite-plus/test";

const electronMock = vi.hoisted(() => ({
  register: vi.fn<(accelerator: string, callback: () => void) => boolean>(),
  unregister: vi.fn<(accelerator: string) => void>(),
}));

vi.mock("electron", () => ({
  globalShortcut: {
    register: electronMock.register,
    unregister: electronMock.unregister,
  },
  Menu: {
    buildFromTemplate: vi.fn(() => ({})),
  },
  nativeImage: {
    createFromPath: vi.fn(() => ({ isEmpty: () => true })),
  },
}));

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopTrayAndHotkey from "./DesktopTrayAndHotkey.ts";
import * as DesktopWindow from "./DesktopWindow.ts";

const environmentInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "win32",
  processArch: "x64",
  appVersion: "1.2.3",
  appPath: "/repo",
  isPackaged: false,
  resourcesPath: "/repo/resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

function makeTestLayer(
  clientSettingsGet: Effect.Effect<
    Option.Option<ClientSettings>,
    DesktopClientSettings.DesktopClientSettingsReadError
  >,
) {
  const sentMessages: Array<{ readonly channel: string; readonly payload: unknown }> = [];
  const layer = DesktopTrayAndHotkey.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(DesktopAssets.DesktopAssets, {
          iconPaths: Effect.succeed({
            icns: Option.none(),
            ico: Option.none(),
            png: Option.none(),
          }),
        }),
        Layer.mock(DesktopClientSettings.DesktopClientSettings, {
          get: clientSettingsGet,
          set: () => Effect.void,
        }),
        DesktopEnvironment.layer(environmentInput).pipe(Layer.provide(NodeServices.layer)),
        Layer.mock(DesktopWindow.DesktopWindow, {
          setCloseToTray: () => Effect.void,
          dispatchMenuAction: () => Effect.void,
        }),
        Layer.mock(ElectronApp.ElectronApp, {
          quit: Effect.void,
        }),
        Layer.mock(ElectronWindow.ElectronWindow, {
          main: Effect.succeedNone,
          sendAll: (channel: string, ...args: unknown[]) =>
            Effect.sync(() => {
              sentMessages.push({ channel, payload: args[0] });
            }),
        }),
      ),
    ),
  );
  return { layer, sentMessages };
}

beforeEach(() => {
  electronMock.register.mockReset();
  electronMock.unregister.mockReset();
});

describe("DesktopTrayAndHotkey", () => {
  it.effect(
    "does not re-register a stale shortcut when retry races with a newer disable configure",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          electronMock.register.mockReturnValueOnce(false).mockReturnValue(true);

          const readGate = yield* Deferred.make<Option.Option<ClientSettings>>();
          const readStarted = yield* Deferred.make<void>();
          let readCount = 0;

          const { layer } = makeTestLayer(
            Effect.gen(function* () {
              readCount += 1;
              if (readCount === 1) {
                return Option.some({
                  ...DEFAULT_CLIENT_SETTINGS,
                  globalSummonShortcut: "Alt+Z",
                });
              }
              yield* Deferred.succeed(readStarted, undefined);
              return yield* Deferred.await(readGate);
            }),
          );

          const service = yield* DesktopTrayAndHotkey.DesktopTrayAndHotkey.pipe(
            Effect.provide(layer),
          );

          yield* service.initialize;
          expect((yield* service.getShortcutState).status).toBe("conflict");
          expect(electronMock.register).toHaveBeenCalledTimes(1);

          // Start retry (blocks while reading stale "Alt+Z" from disk).
          const retryFiber = yield* Effect.forkChild(service.retryShortcut);
          yield* Deferred.await(readStarted);

          // User disables shortcut before the slow retry read resolves.
          yield* service.configure({
            ...DEFAULT_CLIENT_SETTINGS,
            globalSummonShortcut: "",
          });
          expect((yield* service.getShortcutState).status).toBe("disabled");

          // Complete the slow retry read with the stale "Alt+Z" setting.
          yield* Deferred.succeed(
            readGate,
            Option.some({
              ...DEFAULT_CLIENT_SETTINGS,
              globalSummonShortcut: "Alt+Z",
            }),
          );
          const retryResult = yield* Fiber.join(retryFiber);

          // Newer disable must win: stale "Alt+Z" must never be re-registered.
          expect(retryResult.status).toBe("disabled");
          expect((yield* service.getShortcutState).status).toBe("disabled");
          expect(electronMock.register).toHaveBeenCalledTimes(1);
        }),
      ),
  );

  it.effect(
    "preserves current shortcut state without falling back to default Alt+Z when settings read fails during retry",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          electronMock.register.mockReturnValue(true);

          const { layer } = makeTestLayer(
            Effect.fail(
              new DesktopClientSettings.DesktopClientSettingsReadError({
                operation: "read-file",
                path: "/fake/settings.json",
                cause: new Error("EACCES"),
              }),
            ),
          );

          const service = yield* DesktopTrayAndHotkey.DesktopTrayAndHotkey.pipe(
            Effect.provide(layer),
          );

          yield* service.configure({
            ...DEFAULT_CLIENT_SETTINGS,
            globalSummonShortcut: "Alt+Shift+Z",
          });
          expect(yield* service.getShortcutState).toEqual({
            status: "registered",
            configuredShortcut: "Alt+Shift+Z",
            accelerator: "Alt+Shift+Z",
            reason: null,
          });
          expect(electronMock.register).toHaveBeenCalledTimes(1);
          expect(electronMock.register).toHaveBeenLastCalledWith(
            "Alt+Shift+Z",
            expect.any(Function),
          );

          const retryResult = yield* service.retryShortcut;
          expect(retryResult).toEqual({
            status: "registered",
            configuredShortcut: "Alt+Shift+Z",
            accelerator: "Alt+Shift+Z",
            reason: null,
          });
          expect(electronMock.register).toHaveBeenCalledTimes(1);
          expect(electronMock.unregister).not.toHaveBeenCalled();
        }),
      ),
  );

  it.effect(
    "retries registration successfully when settings read succeeds and no newer configure occurred",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          electronMock.register.mockReturnValueOnce(false).mockReturnValueOnce(true);

          const { layer } = makeTestLayer(
            Effect.succeedSome({
              ...DEFAULT_CLIENT_SETTINGS,
              globalSummonShortcut: "Alt+Z",
            }),
          );

          const service = yield* DesktopTrayAndHotkey.DesktopTrayAndHotkey.pipe(
            Effect.provide(layer),
          );

          yield* service.initialize;
          expect((yield* service.getShortcutState).status).toBe("conflict");

          const retried = yield* service.retryShortcut;
          expect(retried).toEqual({
            status: "registered",
            configuredShortcut: "Alt+Z",
            accelerator: "Alt+Z",
            reason: null,
          });
          expect(electronMock.register).toHaveBeenCalledTimes(2);
        }),
      ),
  );
});
