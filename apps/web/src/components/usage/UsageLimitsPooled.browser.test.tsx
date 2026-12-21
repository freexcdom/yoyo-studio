import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const checkedAt = "2026-10-25T16:00:00.000Z";

function managedChatGpt(instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
    },
  };
}

describe("UsageLimitsPooled ChatGPT usage card", () => {
  it("shows current native Codex balances per account, including accounts without allowance windows", async () => {
    const provider = (
      id: string,
      credits: NonNullable<ServerProvider["usageLimits"]>["credits"],
    ): ServerProvider => ({
      ...managedChatGpt(id, id),
      usageLimits: { checkedAt, windows: [], credits },
    });
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              provider("Personal", { hasCredits: true, unlimited: false, balance: "44281.5" }),
              provider("Work", { hasCredits: true, unlimited: true }),
              provider("Special", { hasCredits: true, unlimited: false, balance: "  1,234  " }),
              provider("Empty", { hasCredits: true, unlimited: false, balance: "0" }),
              provider("Unavailable", { hasCredits: false, unlimited: false, balance: "100" }),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );
    expect(screen.getByText("Remaining credits", { exact: true }).all()).toHaveLength(4);
    await expect.element(screen.getByText("44,281.5 credits")).toBeVisible();
    await expect.element(screen.getByText("Unlimited", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("1,234", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("0 credits", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("100 credits", { exact: true })).not.toBeInTheDocument();
  });

  it("names the managed connections it covers", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedChatGpt("chatgpt_work", "ChatGPT Work"),
              managedChatGpt("chatgpt_personal", "ChatGPT Personal"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByText("ChatGPT Work on Desk, ChatGPT Personal on Desk"))
      .toBeVisible();
    await expect
      .element(screen.getByText("View usage in ChatGPT with your connected account."))
      .toBeVisible();
  });

  it("silently omits Antigravity when it does not report usageLimits without warning banners", async () => {
    const antigravity: ServerProvider = {
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Antigravity",
      enabled: true,
      installed: true,
      version: "1.5.12",
      status: "ready",
      auth: { status: "authenticated", type: "oauth-personal", label: "Google account" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
    };
    const codex: ServerProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex",
      enabled: true,
      installed: true,
      version: "0.164.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "5-hour",
            usedPercent: 20,
          },
        ],
      },
    };
    const mixedPresentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [antigravity, codex],
          },
        },
      ],
    ]);
    await using mixed = await render(
      <UsageLimitsPooled presentations={mixedPresentations} now={Date.parse(checkedAt)} />,
    );
    await expect.element(mixed.getByRole("heading", { name: "Codex" })).toBeVisible();
    await expect.element(mixed.getByText("Antigravity")).not.toBeInTheDocument();
    expect(mixed.container.querySelector('[role="alert"]')).toBeNull();

    const antigravityOnly = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [antigravity],
          },
        },
      ],
    ]);
    await using onlyAg = await render(
      <UsageLimitsPooled presentations={antigravityOnly} now={Date.parse(checkedAt)} />,
    );
    await expect
      .element(
        onlyAg.getByText("No provider on the selected environments reports subscription limits."),
      )
      .toBeVisible();
    await expect.element(onlyAg.getByText("Antigravity")).not.toBeInTheDocument();
    expect(onlyAg.container.querySelector('[role="alert"]')).toBeNull();
  });
});
