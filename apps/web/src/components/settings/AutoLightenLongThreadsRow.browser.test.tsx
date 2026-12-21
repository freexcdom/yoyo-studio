import { render } from "../../../test/render";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import type { ScopedSettingsPatch } from "./scopedSettings";

const state = vi.hoisted(() => ({
  autoLightenLongThreads: true,
  autoLightenItemThreshold: 3_000,
  mixedKeys: new Set<string>(),
  updateSettings: vi.fn<(patch: ScopedSettingsPatch) => void>(),
}));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => ({
    ...DEFAULT_UNIFIED_SETTINGS,
    autoLightenLongThreads: state.autoLightenLongThreads,
    autoLightenItemThreshold: state.autoLightenItemThreshold,
  })) as never,
  useScopedSettingsMixed: (keys) => keys.some((key) => state.mixedKeys.has(key)),
  useUpdateScopedSettings: () => state.updateSettings,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsRow: ({ title, description, resetAction, control }) => (
    <div>
      <span>{title}</span>
      <span>{description}</span>
      {resetAction}
      {control}
    </div>
  ),
}));

import { AutoLightenLongThreadsRow } from "./SettingsPanels";

describe("AutoLightenLongThreadsRow", () => {
  it("toggles auto-lighten, changes threshold, and renders mixed state", async () => {
    state.autoLightenLongThreads = true;
    state.autoLightenItemThreshold = 3_000;
    state.mixedKeys.clear();
    state.updateSettings.mockReset();

    await using screen = await render(<AutoLightenLongThreadsRow />, { router: false });

    const toggle = page.getByRole("switch", { name: "Auto-lighten long threads" });
    await expect.element(toggle).toHaveAttribute("aria-checked", "true");
    const thresholdTrigger = page.getByRole("combobox", { name: "Auto-lighten threshold" });
    await expect.element(thresholdTrigger).toHaveTextContent("3,000 items");

    await userEvent.click(thresholdTrigger);
    await userEvent.click(page.getByRole("option", { name: "5,000 items" }));
    expect(state.updateSettings).toHaveBeenCalledWith({ autoLightenItemThreshold: 5_000 });

    state.autoLightenItemThreshold = 5_000;
    await screen.rerender(<AutoLightenLongThreadsRow />);
    await userEvent.click(
      page.getByRole("button", { name: "Reset auto-lighten threshold to default" }),
    );
    expect(state.updateSettings).toHaveBeenCalledWith({ autoLightenItemThreshold: 3_000 });

    await userEvent.click(toggle);
    expect(state.updateSettings).toHaveBeenCalledWith({ autoLightenLongThreads: false });

    state.autoLightenLongThreads = false;
    await screen.rerender(<AutoLightenLongThreadsRow />);
    await expect
      .element(page.getByRole("combobox", { name: "Auto-lighten threshold" }))
      .not.toBeInTheDocument();

    state.mixedKeys.add("autoLightenLongThreads");
    state.mixedKeys.add("autoLightenItemThreshold");
    await screen.rerender(<AutoLightenLongThreadsRow />);
    await expect
      .element(page.getByRole("combobox", { name: "Auto-lighten threshold" }))
      .toHaveTextContent("Mixed");
  });
});
