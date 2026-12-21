import {
  DEFAULT_CLIENT_SETTINGS,
  type ClientSettings,
  type DesktopGlobalSummonShortcutState,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Electron from "electron";
import { msg } from "gt-i18n";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m } from "../i18n/messages.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopWindow from "./DesktopWindow.ts";
import {
  evaluateGlobalSummonRegistration,
  normalizeGlobalSummonAccelerator,
} from "./globalSummonShortcut.ts";

export class DesktopTrayAndHotkey extends Context.Service<
  DesktopTrayAndHotkey,
  {
    readonly initialize: Effect.Effect<void>;
    readonly configure: (settings: ClientSettings) => Effect.Effect<void>;
    readonly getShortcutState: Effect.Effect<DesktopGlobalSummonShortcutState>;
    readonly retryShortcut: Effect.Effect<DesktopGlobalSummonShortcutState>;
  }
>()("@t3tools/desktop/window/DesktopTrayAndHotkey") {}

const { logInfo, logWarning } = makeComponentLogger("desktop-tray-hotkey");

type TrayHotkeyServices =
  | DesktopAssets.DesktopAssets
  | DesktopClientSettings.DesktopClientSettings
  | DesktopEnvironment.DesktopEnvironment
  | DesktopWindow.DesktopWindow
  | ElectronApp.ElectronApp
  | ElectronWindow.ElectronWindow;

const make = Effect.gen(function* () {
  const assets = yield* DesktopAssets.DesktopAssets;
  const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const context = yield* Effect.context<TrayHotkeyServices>();
  const runFork = Effect.runForkWith(context);

  let tray: Electron.Tray | null = null;
  let registeredAccelerator: string | null = null;
  let shortcutGeneration = 0;
  let currentShortcutState: DesktopGlobalSummonShortcutState = {
    status: "disabled",
    configuredShortcut: "",
    accelerator: null,
    reason: null,
  };
  let initialized = false;

  const sameShortcutState = (
    left: DesktopGlobalSummonShortcutState,
    right: DesktopGlobalSummonShortcutState,
  ): boolean =>
    left.status === right.status &&
    left.configuredShortcut === right.configuredShortcut &&
    left.accelerator === right.accelerator &&
    left.reason === right.reason;

  const publishShortcutState = Effect.fn("desktop.trayHotkey.publishShortcutState")(function* (
    nextState: DesktopGlobalSummonShortcutState,
    options?: { readonly forceBroadcast?: boolean; readonly expectedGeneration?: number },
  ) {
    if (
      options?.expectedGeneration !== undefined &&
      shortcutGeneration !== options.expectedGeneration
    ) {
      return currentShortcutState;
    }
    const changed = !sameShortcutState(currentShortcutState, nextState);
    currentShortcutState = nextState;
    if (changed || options?.forceBroadcast === true) {
      yield* electronWindow
        .sendAll(IpcChannels.GLOBAL_SUMMON_SHORTCUT_STATE_CHANNEL, nextState)
        .pipe(Effect.ignoreCause);
    }
    return nextState;
  });

  const triggerGlobalSummon = Effect.fn("desktop.trayHotkey.triggerGlobalSummon")(function* () {
    const main = yield* electronWindow.main;
    if (
      Option.isSome(main) &&
      !main.value.isDestroyed() &&
      main.value.isVisible() &&
      !main.value.isMinimized() &&
      main.value.isFocused()
    ) {
      yield* desktopWindow
        .dispatchMenuAction("summon.focused-toggle", { reveal: false })
        .pipe(Effect.ignoreCause);
      return;
    }
    yield* desktopWindow
      .dispatchMenuAction("summon.open-latest", { reveal: true })
      .pipe(Effect.ignoreCause);
  });

  const buildTrayMenu = (accelerator: string | null): Electron.Menu => {
    const openLatestLabel = accelerator
      ? `${m(msg("Open latest alert"))} (${accelerator})`
      : m(msg("Open latest alert"));
    return Electron.Menu.buildFromTemplate([
      {
        label: m(msg("Show Yoyo Studio")),
        click: () => {
          runFork(desktopWindow.revealOrCreateMain.pipe(Effect.ignoreCause));
        },
      },
      {
        label: openLatestLabel,
        click: () => {
          runFork(
            desktopWindow
              .dispatchMenuAction("summon.open-latest", { reveal: true })
              .pipe(Effect.ignoreCause),
          );
        },
      },
      { type: "separator" },
      {
        label: m(msg("Quit")),
        click: () => {
          runFork(electronApp.quit);
        },
      },
    ]);
  };

  const refreshTrayMenu = () => {
    if (tray === null || tray.isDestroyed()) return;
    try {
      tray.setContextMenu(buildTrayMenu(registeredAccelerator));
    } catch (error) {
      runFork(logWarning("failed to refresh system tray menu", { error }));
    }
  };

  const unregisterShortcut = Effect.sync(() => {
    if (registeredAccelerator === null) return;
    try {
      Electron.globalShortcut.unregister(registeredAccelerator);
    } catch {
      // Ignore unregister errors during shutdown or when OS already released the accelerator.
    }
    registeredAccelerator = null;
  });

  const registerShortcut = Effect.fn("desktop.trayHotkey.registerShortcut")(function* (
    raw: string,
    options?: { readonly force?: boolean; readonly expectedGeneration?: number },
  ) {
    if (
      options?.expectedGeneration !== undefined &&
      shortcutGeneration !== options.expectedGeneration
    ) {
      return currentShortcutState;
    }
    const trimmed = raw.trim();
    const accelerator = normalizeGlobalSummonAccelerator(trimmed);
    if (
      !options?.force &&
      accelerator !== null &&
      accelerator === registeredAccelerator &&
      currentShortcutState.status === "registered"
    ) {
      refreshTrayMenu();
      return yield* publishShortcutState(
        {
          status: "registered",
          configuredShortcut: trimmed,
          accelerator,
          reason: null,
        },
        options?.expectedGeneration === undefined
          ? undefined
          : { expectedGeneration: options.expectedGeneration },
      );
    }
    yield* unregisterShortcut;
    const nextState = yield* Effect.sync(() =>
      evaluateGlobalSummonRegistration(trimmed, (candidate) =>
        Electron.globalShortcut.register(candidate, () => {
          runFork(triggerGlobalSummon());
        }),
      ),
    );
    if (nextState.status === "registered" && nextState.accelerator !== null) {
      registeredAccelerator = nextState.accelerator;
    }
    refreshTrayMenu();
    const published = yield* publishShortcutState(nextState, {
      forceBroadcast: options?.force === true,
      ...(options?.expectedGeneration === undefined
        ? {}
        : { expectedGeneration: options.expectedGeneration }),
    });
    if (nextState.status === "registered" && nextState.accelerator !== null) {
      yield* logInfo("registered global summon shortcut", {
        accelerator: nextState.accelerator,
      });
    } else if (nextState.status === "conflict") {
      yield* logWarning("could not register global summon shortcut", {
        accelerator: nextState.accelerator,
        reason: nextState.reason,
      });
    } else if (nextState.status === "invalid") {
      yield* logWarning("ignored invalid global summon shortcut", {
        configuredShortcut: nextState.configuredShortcut,
      });
    }
    return published;
  });

  const ensureTray = Effect.fn("desktop.trayHotkey.ensureTray")(function* () {
    if (environment.platform === "darwin") return;
    if (tray !== null && !tray.isDestroyed()) return;
    const iconPaths = yield* assets.iconPaths;
    const iconPath =
      environment.platform === "win32"
        ? (Option.getOrUndefined(iconPaths.ico) ?? Option.getOrUndefined(iconPaths.png))
        : (Option.getOrUndefined(iconPaths.png) ?? Option.getOrUndefined(iconPaths.ico));
    if (!iconPath) {
      yield* logWarning("skipping system tray: no tray icon asset found");
      return;
    }
    yield* Effect.sync(() => {
      try {
        const icon = Electron.nativeImage.createFromPath(iconPath);
        if (icon.isEmpty()) return;
        const created = new Electron.Tray(icon);
        created.setToolTip(environment.displayName);
        created.setContextMenu(buildTrayMenu(registeredAccelerator));
        created.on("click", () => {
          runFork(desktopWindow.revealOrCreateMain.pipe(Effect.ignoreCause));
        });
        created.on("double-click", () => {
          runFork(desktopWindow.revealOrCreateMain.pipe(Effect.ignoreCause));
        });
        tray = created;
      } catch (error) {
        runFork(logWarning("failed to create system tray icon", { error }));
      }
    });
  });

  const applySettings = Effect.fn("desktop.trayHotkey.applySettings")(function* (
    settings: ClientSettings,
    expectedGeneration?: number,
  ) {
    if (desktopWindow.setCloseToTray) {
      yield* desktopWindow.setCloseToTray(settings.closeToTray);
    }
    yield* registerShortcut(
      settings.globalSummonShortcut,
      expectedGeneration === undefined ? undefined : { expectedGeneration },
    );
  });

  yield* Effect.addFinalizer(() =>
    unregisterShortcut.pipe(
      Effect.andThen(
        Effect.sync(() => {
          if (tray !== null && !tray.isDestroyed()) {
            try {
              tray.destroy();
            } catch {
              // Ignore teardown errors when Electron is already exiting.
            }
          }
          tray = null;
        }),
      ),
    ),
  );

  return DesktopTrayAndHotkey.of({
    initialize: Effect.gen(function* () {
      if (initialized) return;
      initialized = true;
      const generationBeforeLoad = shortcutGeneration;
      const saved = yield* clientSettings.get.pipe(
        Effect.map(Option.getOrElse(() => DEFAULT_CLIENT_SETTINGS)),
        Effect.orElseSucceed(() => DEFAULT_CLIENT_SETTINGS),
      );
      yield* ensureTray();
      if (shortcutGeneration !== generationBeforeLoad) {
        return;
      }
      yield* applySettings(saved, generationBeforeLoad);
    }).pipe(Effect.withSpan("desktop.trayHotkey.initialize")),
    configure: Effect.fn("desktop.trayHotkey.configure")(function* (settings) {
      shortcutGeneration += 1;
      const generation = shortcutGeneration;
      yield* ensureTray();
      if (shortcutGeneration !== generation) {
        return;
      }
      yield* applySettings(settings, generation);
    }),
    getShortcutState: Effect.sync(() => currentShortcutState),
    retryShortcut: Effect.gen(function* () {
      const generationBeforeLoad = shortcutGeneration;
      const loaded = yield* clientSettings.get.pipe(
        Effect.match({
          onSuccess: (settingsOption) => ({ ok: true as const, settingsOption }),
          onFailure: (error) => ({ ok: false as const, error }),
        }),
      );
      if (!loaded.ok) {
        yield* logWarning("could not read client settings while retrying global summon shortcut", {
          error: loaded.error,
        });
        return currentShortcutState;
      }
      if (shortcutGeneration !== generationBeforeLoad) {
        return currentShortcutState;
      }
      const targetShortcut = Option.match(loaded.settingsOption, {
        onNone: () => DEFAULT_CLIENT_SETTINGS.globalSummonShortcut,
        onSome: (settings) => settings.globalSummonShortcut,
      });
      return yield* registerShortcut(targetShortcut, {
        force: true,
        expectedGeneration: generationBeforeLoad,
      });
    }).pipe(Effect.withSpan("desktop.trayHotkey.retryShortcut")),
  });
});

export const layer = Layer.effect(DesktopTrayAndHotkey, make);
