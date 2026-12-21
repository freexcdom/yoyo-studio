import { ClientSettingsSchema, DesktopGlobalSummonShortcutStateSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { applyLanguage } from "../../i18n/messages.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopClientSettings from "../../settings/DesktopClientSettings.ts";
import * as DesktopSnapShot from "../../snapShot/DesktopSnapShot.ts";
import * as DesktopTrayAndHotkey from "../../window/DesktopTrayAndHotkey.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const encodeClientSettings = Schema.encodeUnknownEffect(ClientSettingsSchema);

export const getClientSettings = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_CLIENT_SETTINGS_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(ClientSettingsSchema),
  handler: Effect.fn("desktop.ipc.clientSettings.get")(function* () {
    const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
    return Option.getOrNull(yield* clientSettings.get);
  }),
});

export const setClientSettings = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_CLIENT_SETTINGS_CHANNEL,
  payload: ClientSettingsSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.clientSettings.set")(function* (settings) {
    const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const snapShot = yield* DesktopSnapShot.DesktopSnapShot;
    const trayAndHotkey = yield* DesktopTrayAndHotkey.DesktopTrayAndHotkey;
    yield* clientSettings.set(settings);
    const encodedSettings = yield* encodeClientSettings(settings);
    const trustedWindows = yield* electronWindow.trustedAppWindows;
    for (const window of trustedWindows) {
      if (!window.isDestroyed()) {
        window.webContents.send(IpcChannels.CLIENT_SETTINGS_CHANGED_CHANNEL, encodedSettings);
      }
    }
    yield* snapShot.configure(settings);
    yield* trayAndHotkey.configure(settings);
    yield* applyLanguage(settings.language);
  }),
});

export const getGlobalSummonShortcutState = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_GLOBAL_SUMMON_SHORTCUT_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopGlobalSummonShortcutStateSchema,
  handler: Effect.fn("desktop.ipc.globalSummonShortcut.getState")(function* () {
    const trayAndHotkey = yield* DesktopTrayAndHotkey.DesktopTrayAndHotkey;
    return yield* trayAndHotkey.getShortcutState;
  }),
});

export const retryGlobalSummonShortcut = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RETRY_GLOBAL_SUMMON_SHORTCUT_CHANNEL,
  payload: Schema.Void,
  result: DesktopGlobalSummonShortcutStateSchema,
  handler: Effect.fn("desktop.ipc.globalSummonShortcut.retry")(function* () {
    const trayAndHotkey = yield* DesktopTrayAndHotkey.DesktopTrayAndHotkey;
    return yield* trayAndHotkey.retryShortcut;
  }),
});
