import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type UsageLimitsReport,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ComposerBannerStack } from "./ComposerBannerStack";
import {
  accountSwitchBannerItem,
  usageLimitsBannerItem,
  type AccountSwitchTarget,
} from "./ComposerUsageLimits";

const ENV_ID = EnvironmentId.make("env-local");
const CODEX_A = ProviderInstanceId.make("codex-a");
const CODEX_B = ProviderInstanceId.make("codex-b");
const CLAUDE_ALT = ProviderInstanceId.make("claude-alt");

const FIXED_CREATED_AT = "2026-11-27T00:00:00.000Z";
const FIXED_RESETS_AT = "2026-11-27T03:00:00.000Z";

function makeTarget(overrides: Partial<AccountSwitchTarget> = {}): AccountSwitchTarget {
  return {
    instanceId: CODEX_B,
    driver: ProviderDriverKind.make("codex"),
    accountLabel: "Codex · Backup",
    accentColor: "#10b981",
    remainingPercent: 88,
    sameDriver: true,
    ...overrides,
  };
}

describe("ComposerUsageLimits account switching UI", () => {
  it("renders exhausted warning banner with target dot, remaining percent, and triggers switch/dismiss", async () => {
    const onSwitch = vi.fn();
    const onDismiss = vi.fn();
    const item = accountSwitchBannerItem({
      id: "switch-exhausted",
      currentAccountLabel: "Codex · Primary",
      currentRemainingPercent: 0,
      isExhausted: true,
      resetsAt: FIXED_RESETS_AT,
      timestampFormat: "24-hour",
      recommendedTarget: makeTarget(),
      onSwitch,
      onDismiss,
    });

    await using screen = await render(<ComposerBannerStack items={[item]} detached />);

    const surface = screen.container.querySelector("[data-composer-banner-surface]");
    expect(surface?.getAttribute("data-variant")).toBe("warning");
    await expect.element(screen.getByText("Codex · Primary is out of usage")).toBeVisible();

    const switchButton = screen.getByRole("button", {
      name: "Switch to Codex · Backup (88% left)",
    });
    await expect.element(switchButton).toBeVisible();
    await userEvent.click(switchButton);
    expect(onSwitch).toHaveBeenCalledTimes(1);

    const dismissButton = screen.getByRole("button", {
      name: "Dismiss account switch suggestion",
    });
    await userEvent.click(dismissButton);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("renders low-quota info banner with cross-driver model hint and respects disabled state while running", async () => {
    const onSwitch = vi.fn();
    const item = accountSwitchBannerItem({
      id: "switch-low",
      currentAccountLabel: "Codex · Primary",
      currentRemainingPercent: 12,
      isExhausted: false,
      resetsAt: null,
      timestampFormat: "24-hour",
      recommendedTarget: makeTarget({
        instanceId: CLAUDE_ALT,
        driver: ProviderDriverKind.make("claudeAgent"),
        accountLabel: "Claude · Work",
        remainingPercent: null,
        modelName: "Claude Sonnet",
        sameDriver: false,
      }),
      disabled: true,
      onSwitch,
      onDismiss: vi.fn(),
    });

    await using screen = await render(<ComposerBannerStack items={[item]} detached />);

    const surface = screen.container.querySelector("[data-composer-banner-surface]");
    expect(surface?.getAttribute("data-variant")).toBe("info");
    await expect
      .element(screen.getByText("Codex · Primary is running low (12% left)"))
      .toBeVisible();
    await expect.element(screen.getByText("Will use Claude Sonnet")).toBeVisible();

    const switchButton = screen.getByRole("button", { name: "Switch to Claude · Work" });
    await expect.element(switchButton).toBeDisabled();
    expect(onSwitch).not.toHaveBeenCalled();
  });

  it("shows Current badge and Switch buttons on multi-account usageLimitsBannerItem rows", async () => {
    const onSwitchAccount = vi.fn();
    const report: UsageLimitsReport = {
      createdAt: FIXED_CREATED_AT,
      notices: [],
      accounts: [
        {
          id: "acc-1",
          driver: ProviderDriverKind.make("codex"),
          instanceId: CODEX_A,
          label: "Codex · Primary",
          displayName: "Primary",
          limits: {
            checkedAt: FIXED_CREATED_AT,
            windows: [{ id: "5h", kind: "session", label: "5h", usedPercent: 95 }],
            credits: { hasCredits: true, unlimited: false, balance: "44281" },
          },
        },
        {
          id: "acc-2",
          driver: ProviderDriverKind.make("codex"),
          instanceId: CODEX_B,
          label: "Codex · Backup",
          displayName: "Backup",
          limits: {
            checkedAt: FIXED_CREATED_AT,
            windows: [{ id: "5h", kind: "session", label: "5h", usedPercent: 20 }],
          },
        },
      ],
    };

    const item = usageLimitsBannerItem("usage-multi", report, ENV_ID, vi.fn(), undefined, {
      activeInstanceId: CODEX_A,
      switchDisabled: false,
      onSwitchAccount,
    });

    await using screen = await render(<ComposerBannerStack items={[item]} detached />);

    await expect.element(screen.getByText("Remaining credits")).toBeVisible();
    await expect.element(screen.getByText("44,281 credits")).toBeVisible();
    const currentBadge = screen.container.querySelector(
      `[data-usage-account-current="${CODEX_A}"]`,
    );
    expect(currentBadge?.textContent).toBe("Current");

    const switchBtn = screen.container.querySelector<HTMLButtonElement>(
      `[data-usage-account-switch="${CODEX_B}"]`,
    );
    expect(switchBtn).not.toBeNull();
    await userEvent.click(switchBtn!);
    expect(onSwitchAccount).toHaveBeenCalledWith(CODEX_B);
  });
});
