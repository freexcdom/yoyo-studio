import {
  DEFAULT_CLIENT_SETTINGS,
  type DesktopBridge,
  type DesktopGlobalSummonShortcutState,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

const mockState = vi.hoisted(() => ({
  closeToTray: true,
  globalSummonShortcut: "Alt+Z",
  updateSettings: vi.fn(),
}));

vi.mock(import("../../env"), async (original) => ({
  ...(await original()),
  isElectron: true,
}));

vi.mock("./useScopedSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./useScopedSettings")>()),
  useScopedSettings: <T = UnifiedSettings,>(selector?: (settings: UnifiedSettings) => T) => {
    const merged = {
      ...DEFAULT_CLIENT_SETTINGS,
      closeToTray: mockState.closeToTray,
      globalSummonShortcut: mockState.globalSummonShortcut,
    } as unknown as UnifiedSettings;
    return selector ? selector(merged) : merged;
  },
  useUpdateScopedSettings: () => mockState.updateSettings,
}));

import { DesktopTrayHotkeySettings } from "./DesktopTrayHotkeySettings";

function installDesktopBridge(
  initialState: DesktopGlobalSummonShortcutState,
  platform: NodeJS.Platform = "win32",
) {
  const originalDesktopBridge = window.desktopBridge;
  const listeners = new Set<(state: DesktopGlobalSummonShortcutState) => void>();
  const getState = vi.fn(async () => initialState);
  const retry = vi.fn(async () => initialState);

  mockState.closeToTray = DEFAULT_CLIENT_SETTINGS.closeToTray;
  mockState.globalSummonShortcut = initialState.configuredShortcut;
  mockState.updateSettings.mockReset();

  window.desktopBridge = {
    getClientPlatform: () => platform,
    getGlobalSummonShortcutState: getState,
    retryGlobalSummonShortcut: retry,
    onGlobalSummonShortcutState: (listener: (state: DesktopGlobalSummonShortcutState) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  } as unknown as DesktopBridge;

  return {
    emitState: (state: DesktopGlobalSummonShortcutState) => {
      for (const listener of listeners) {
        listener(state);
      }
    },
    retry,
    getState,
    [Symbol.dispose]: () => {
      if (originalDesktopBridge === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = originalDesktopBridge;
      }
      mockState.closeToTray = DEFAULT_CLIENT_SETTINGS.closeToTray;
      mockState.globalSummonShortcut = DEFAULT_CLIENT_SETTINGS.globalSummonShortcut;
      mockState.updateSettings.mockReset();
    },
  };
}

describe("DesktopTrayHotkeySettings", () => {
  it("shows an explicit NVIDIA Overlay conflict alert on Windows and supports one-click rebind", async () => {
    using harness = installDesktopBridge(
      {
        status: "conflict",
        configuredShortcut: "Alt+Z",
        accelerator: "Alt+Z",
        reason: "Shortcut is already in use by another app or system overlay.",
      },
      "win32",
    );

    await using screen = await render(<DesktopTrayHotkeySettings />);

    const conflictBanner = screen.getByTestId("global-summon-shortcut-conflict");
    await expect.element(conflictBanner).toBeVisible();
    expect(conflictBanner.element().textContent).toContain("Alt + Z is already taken");
    expect(conflictBanner.element().textContent).toContain("NVIDIA Overlay");

    const switchAltShiftZ = screen.getByTestId("switch-global-summon-Alt+Shift+Z");
    const switchCtrlShiftSpace = screen.getByTestId("switch-global-summon-Control+Shift+Space");
    await expect.element(switchAltShiftZ).toBeVisible();
    await expect.element(switchCtrlShiftSpace).toBeVisible();

    await switchAltShiftZ.click();
    expect(mockState.updateSettings).toHaveBeenCalledExactlyOnceWith({
      globalSummonShortcut: "Alt+Shift+Z",
    });

    mockState.globalSummonShortcut = "Alt+Shift+Z";
    await screen.rerender(<DesktopTrayHotkeySettings />);
    await act(async () => {
      harness.emitState({
        status: "registered",
        configuredShortcut: "Alt+Shift+Z",
        accelerator: "Alt+Shift+Z",
        reason: null,
      });
    });

    await expect
      .element(screen.getByTestId("global-summon-shortcut-conflict"))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByTestId("global-summon-shortcut-registered"))
      .toHaveTextContent("Active system-wide (Alt + Shift + Z)");
  });

  it("retries global shortcut registration and clears the conflict once the OS releases the key", async () => {
    using harness = installDesktopBridge(
      {
        status: "conflict",
        configuredShortcut: "Alt+Z",
        accelerator: "Alt+Z",
        reason: "Shortcut is already in use by another app or system overlay.",
      },
      "win32",
    );
    harness.retry.mockResolvedValue({
      status: "registered",
      configuredShortcut: "Alt+Z",
      accelerator: "Alt+Z",
      reason: null,
    });

    await using screen = await render(<DesktopTrayHotkeySettings />);

    const retryButton = screen.getByTestId("retry-global-summon-shortcut");
    await expect.element(retryButton).toBeVisible();
    await retryButton.click();

    expect(harness.retry).toHaveBeenCalledOnce();
    await expect
      .element(screen.getByTestId("global-summon-shortcut-conflict"))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByTestId("global-summon-shortcut-registered"))
      .toHaveTextContent("Active system-wide (Alt + Z)");
  });

  it("renders an invalid-format alert with fallback switches when shortcut syntax is invalid", async () => {
    using _harness = installDesktopBridge(
      {
        status: "invalid",
        configuredShortcut: "Z",
        accelerator: null,
        reason: "Invalid shortcut format.",
      },
      "win32",
    );

    await using screen = await render(<DesktopTrayHotkeySettings />);

    const invalidBanner = screen.getByTestId("global-summon-shortcut-invalid");
    await expect.element(invalidBanner).toBeVisible();
    expect(invalidBanner.element().textContent).toContain("This shortcut format is not supported");

    await screen.getByTestId("switch-global-summon-Control+Shift+Space").click();
    expect(mockState.updateSettings).toHaveBeenCalledExactlyOnceWith({
      globalSummonShortcut: "Control+Shift+Space",
    });
  });

  it("hides stale conflict banner immediately when user disables the shortcut", async () => {
    using _harness = installDesktopBridge(
      {
        status: "conflict",
        configuredShortcut: "Alt+Z",
        accelerator: "Alt+Z",
        reason: "Shortcut is already in use by another app or system overlay.",
      },
      "win32",
    );

    await using screen = await render(<DesktopTrayHotkeySettings />);
    await expect.element(screen.getByTestId("global-summon-shortcut-conflict")).toBeVisible();

    mockState.globalSummonShortcut = "";
    await screen.rerender(<DesktopTrayHotkeySettings />);

    await expect
      .element(screen.getByTestId("global-summon-shortcut-conflict"))
      .not.toBeInTheDocument();
  });
});
