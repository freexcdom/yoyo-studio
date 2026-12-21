import { DEFAULT_CLIENT_SETTINGS, type DesktopGlobalSummonShortcutState } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { AlertTriangleIcon, CheckCircle2Icon, RefreshCwIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { isElectron } from "../../env";
import {
  formatGlobalShortcutLabel,
  getSuggestedFallbackShortcuts,
  keyboardEventToGlobalShortcut,
} from "../globalSummonLogic";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function DesktopTrayHotkeySettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const closeToTray = useScopedSettings((settings) => settings.closeToTray);
  const globalSummonShortcut = useScopedSettings((settings) => settings.globalSummonShortcut);
  const updateSettings = useUpdateScopedSettings();
  const [recording, setRecording] = useState(false);
  const [shortcutState, setShortcutState] = useState<DesktopGlobalSummonShortcutState | null>(null);
  const [retrying, setRetrying] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Electron main process global shortcut registration status
  useEffect(() => {
    if (!isElectron) return;
    const bridge = window.desktopBridge;
    if (!bridge) return;
    let active = true;
    void bridge
      .getGlobalSummonShortcutState?.()
      .then((state) => {
        if (active) setShortcutState(state);
      })
      .catch(() => undefined);
    const unsubscribe = bridge.onGlobalSummonShortcutState?.((nextState) => {
      if (active) setShortcutState(nextState);
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- captures the next window keydown event while recording a global shortcut
  useEffect(() => {
    if (!recording) return;
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setRecording(false);
        return;
      }
      const next = keyboardEventToGlobalShortcut(event);
      if (next === null) return;
      updateSettings({ globalSummonShortcut: next });
      setRecording(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [recording, updateSettings]);

  if (!isElectron) return null;

  const platform = window.desktopBridge?.getClientPlatform();
  const isMac = platform === "darwin";
  const isWindows = platform === "win32";
  const formattedShortcut = formatGlobalShortcutLabel(globalSummonShortcut);
  const fallbackShortcuts = getSuggestedFallbackShortcuts(globalSummonShortcut, platform);
  const isShortcutStateCurrent =
    shortcutState !== null &&
    shortcutState.configuredShortcut.trim().toLowerCase() ===
      globalSummonShortcut.trim().toLowerCase();
  const activeShortcutState = isShortcutStateCurrent ? shortcutState : null;
  const statusShortcutLabel = formatGlobalShortcutLabel(
    activeShortcutState?.accelerator ??
      activeShortcutState?.configuredShortcut ??
      globalSummonShortcut,
  );
  const handleRetryRegistration = async () => {
    const retry = window.desktopBridge?.retryGlobalSummonShortcut;
    if (!retry || retrying) return;
    setRetrying(true);
    try {
      const nextState = await retry();
      setShortcutState(nextState);
    } catch {
      // Keep the latest known registration state if retry IPC fails.
    } finally {
      setRetrying(false);
    }
  };

  return (
    <>
      {!isMac ? (
        <SettingsRow
          {...searchableSetting("close-to-tray")}
          description={gt(
            "Minimize to the system tray instead of quitting when closing the window so running tasks continue in the background. Quit from the tray menu.",
          )}
          control={
            <Switch
              checked={closeToTray}
              onCheckedChange={(checked) => updateSettings({ closeToTray: checked })}
              aria-label={gt("Close to system tray")}
            />
          }
        />
      ) : null}

      <SettingsRow
        {...searchableSetting("global-summon-shortcut")}
        description={gt(
          "Bring up the window from anywhere and jump straight to the latest waiting, unread group, or finished task. Press again when idle to hide.",
        )}
        control={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <span className="rounded-md border border-border bg-muted/50 px-2.5 py-1 font-mono text-xs text-foreground">
              {recording
                ? gt("Press shortcut…")
                : formattedShortcut || gt("Disabled", { $context: "shortcut state" })}
            </span>
            <Button
              type="button"
              size="xs"
              variant={recording ? "default" : "outline"}
              data-testid="record-global-summon-shortcut"
              onClick={() => setRecording((current) => !current)}
            >
              {recording ? <T>Cancel</T> : <T>Record</T>}
            </Button>
            {globalSummonShortcut !== DEFAULT_CLIENT_SETTINGS.globalSummonShortcut ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => {
                  setRecording(false);
                  updateSettings({
                    globalSummonShortcut: DEFAULT_CLIENT_SETTINGS.globalSummonShortcut,
                  });
                }}
              >
                <T>Reset</T>
              </Button>
            ) : null}
            {globalSummonShortcut.length > 0 ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => {
                  setRecording(false);
                  updateSettings({ globalSummonShortcut: "" });
                }}
              >
                <T>Disable</T>
              </Button>
            ) : null}
          </div>
        }
      >
        {!recording && activeShortcutState?.status === "conflict" ? (
          <div
            role="alert"
            data-testid="global-summon-shortcut-conflict"
            className="mt-2.5 rounded-lg border border-warning/40 bg-warning-surface/50 px-3 py-2.5 text-xs text-foreground"
          >
            <div className="flex items-start gap-2">
              <AlertTriangleIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
              <div className="min-w-0 flex-1 space-y-1">
                <p className="font-medium text-foreground">
                  {gt("{shortcut} is already taken by another app", {
                    shortcut: statusShortcutLabel || formattedShortcut,
                  })}
                </p>
                <p className="text-2xs leading-relaxed text-muted-foreground">
                  {isWindows
                    ? gt(
                        "System overlays such as NVIDIA Overlay commonly reserve Alt+Z on Windows. Switch to a free shortcut below, or close the conflicting app and retry.",
                      )
                    : gt(
                        "Another app or system shortcut is already using it. Switch to a free shortcut below, or close the conflicting app and retry.",
                      )}
                </p>
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  {fallbackShortcuts.map((candidate) => {
                    const candidateLabel = formatGlobalShortcutLabel(candidate);
                    return (
                      <Button
                        key={candidate}
                        type="button"
                        size="xs"
                        variant="outline"
                        data-testid={`switch-global-summon-${candidate}`}
                        onClick={() => {
                          setRecording(false);
                          updateSettings({ globalSummonShortcut: candidate });
                        }}
                      >
                        {gt("Switch to {shortcut}", { shortcut: candidateLabel })}
                      </Button>
                    );
                  })}
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={retrying}
                    data-testid="retry-global-summon-shortcut"
                    onClick={() => void handleRetryRegistration()}
                  >
                    <RefreshCwIcon aria-hidden className="size-3" />
                    <span>{gt("Retry registration")}</span>
                  </Button>
                </div>
              </div>
            </div>
          </div>
        ) : !recording && activeShortcutState?.status === "invalid" ? (
          <div
            role="alert"
            data-testid="global-summon-shortcut-invalid"
            className="mt-2.5 rounded-lg border border-warning/40 bg-warning-surface/50 px-3 py-2.5 text-xs text-foreground"
          >
            <div className="flex items-start gap-2">
              <AlertTriangleIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
              <div className="min-w-0 flex-1 space-y-1">
                <p className="font-medium text-foreground">
                  {gt("This shortcut format is not supported")}
                </p>
                <p className="text-2xs leading-relaxed text-muted-foreground">
                  {gt(
                    "Include a modifier key (Alt, Ctrl, or Cmd) plus a main key, or switch to a recommended shortcut below.",
                  )}
                </p>
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  {fallbackShortcuts.map((candidate) => {
                    const candidateLabel = formatGlobalShortcutLabel(candidate);
                    return (
                      <Button
                        key={candidate}
                        type="button"
                        size="xs"
                        variant="outline"
                        data-testid={`switch-global-summon-${candidate}`}
                        onClick={() => {
                          setRecording(false);
                          updateSettings({ globalSummonShortcut: candidate });
                        }}
                      >
                        {gt("Switch to {shortcut}", { shortcut: candidateLabel })}
                      </Button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        ) : !recording && activeShortcutState?.status === "registered" && statusShortcutLabel ? (
          <p
            data-testid="global-summon-shortcut-registered"
            className="mt-1.5 flex items-center gap-1.5 text-2xs text-muted-foreground"
          >
            <CheckCircle2Icon aria-hidden className="size-3.5 shrink-0 text-success" />
            <span>{gt("Active system-wide ({shortcut})", { shortcut: statusShortcutLabel })}</span>
          </p>
        ) : null}
      </SettingsRow>
    </>
  );
}
