import { DEFAULT_CLIENT_SETTINGS, type UnifiedSettings } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

const mockState = vi.hoisted(() => ({
  notificationMode: "sound",
  muteAgentTriggeredCompletions: true,
  updateSettings: vi.fn(),
}));

vi.mock("./useScopedSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./useScopedSettings")>()),
  useScopedSettings: <T = UnifiedSettings,>(selector?: (settings: UnifiedSettings) => T) => {
    const merged = {
      ...DEFAULT_CLIENT_SETTINGS,
      notificationMode: mockState.notificationMode,
      muteAgentTriggeredCompletions: mockState.muteAgentTriggeredCompletions,
    } as unknown as UnifiedSettings;
    return selector ? selector(merged) : merged;
  },
  useUpdateScopedSettings: () => mockState.updateSettings,
}));

import { NotificationSettings } from "./NotificationSettings";

function setupNotificationSettings(initialMuted = true) {
  mockState.notificationMode = DEFAULT_CLIENT_SETTINGS.notificationMode;
  mockState.muteAgentTriggeredCompletions = initialMuted;
  mockState.updateSettings.mockReset();
  return {
    [Symbol.dispose]: () => {
      mockState.notificationMode = DEFAULT_CLIENT_SETTINGS.notificationMode;
      mockState.muteAgentTriggeredCompletions =
        DEFAULT_CLIENT_SETTINGS.muteAgentTriggeredCompletions;
      mockState.updateSettings.mockReset();
    },
  };
}

describe("NotificationSettings", () => {
  it("renders Mute agent-triggered completions checked by default and toggles the setting", async () => {
    using _env = setupNotificationSettings(true);
    await using screen = await render(<NotificationSettings />);

    const toggle = screen.getByRole("switch", { name: "Mute agent-triggered completions" });
    await expect.element(toggle).toBeInTheDocument();
    await expect.element(toggle).toHaveAttribute("aria-checked", "true");
    expect(screen.container.textContent).toContain(
      "Approvals, input requests, usage limits, and failures still notify.",
    );

    await act(async () => {
      (toggle.element() as HTMLElement).click();
    });
    expect(mockState.updateSettings).toHaveBeenCalledExactlyOnceWith({
      muteAgentTriggeredCompletions: false,
    });
  });
});
