import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const FIXED_NOW_MINUTE = "2026-05-28T12:00";
const FIXED_FETCHED_AT = "2026-05-28T11:55:00.000Z";

vi.mock(import("~/hooks/useNowMinute"), () => ({
  useNowMinute: () => FIXED_NOW_MINUTE,
}));

import { render } from "../../../test/render";
import { ThreadDetailsContext, ThreadDetailsUsage } from "./ThreadDetailsUsage";

function makeContext(overrides: Partial<ContextWindowSnapshot> = {}): ContextWindowSnapshot {
  return {
    usedTokens: 50_000,
    maxTokens: 100_000,
    usedPercentage: 50,
    autoCompactThreshold: 80_000,
    ...overrides,
  } as ContextWindowSnapshot;
}

describe("ThreadDetailsUsage visual tiers", () => {
  it("keeps the Usage link live for Codex and for a Gemini thread without its own limits", async () => {
    const codex: ServerProvider = {
      driver: ProviderDriverKind.make("codex"),
      instanceId: ProviderInstanceId.make("codex"),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      checkedAt: FIXED_FETCHED_AT,
      auth: { status: "authenticated", email: "tester@example.com", workspaceId: "personal" },
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: FIXED_FETCHED_AT,
        windows: [{ id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 100 }],
        credits: {
          hasCredits: true,
          unlimited: false,
          balance: "44281",
          checkedAt: FIXED_FETCHED_AT,
        },
      },
    };
    const { usageLimits, ...providerBase } = codex;
    const gemini: ServerProvider = {
      ...providerBase,
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
    };
    const spent: ServerProvider = {
      ...codex,
      instanceId: ProviderInstanceId.make("codex-alias"),
      usageLimits: {
        windows: usageLimits!.windows,
        checkedAt: "2026-05-28T11:59:00.000Z",
        credits: { hasCredits: true, unlimited: false, balance: "44280.5" },
      },
    };
    const sidebar = (
      providerInstanceId: ProviderInstanceId,
      providers: readonly ServerProvider[],
    ) => (
      <ThreadDetailsUsage
        environmentId={EnvironmentId.make("primary")}
        providerInstanceId={providerInstanceId}
        model={providerInstanceId === gemini.instanceId ? "gemini-4-neon" : null}
        providers={providers}
        sources={[]}
      />
    );
    await using screen = await render(sidebar(codex.instanceId, [codex, gemini]));
    await expect.element(screen.getByRole("link", { name: "Weekly: 0% left" })).toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: "Remaining credits: 44,281 credits" }))
      .toHaveAttribute("href", "/usage");

    const geminiWithLimits = {
      ...gemini,
      usageLimits: {
        checkedAt: FIXED_FETCHED_AT,
        windows: [{ id: "gemini", kind: "other" as const, label: "Gemini quota", usedPercent: 25 }],
      },
    };
    await screen.rerender(sidebar(gemini.instanceId, [codex, geminiWithLimits, spent]));
    await expect
      .element(screen.getByRole("link", { name: "Gemini quota: 75% left" }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: "ChatGPT credits: 44,280.5 credits" }))
      .toBeVisible();

    await screen.rerender(sidebar(gemini.instanceId, [codex, gemini, spent]));
    await expect
      .element(screen.getByRole("link", { name: "Gemini quota: 75% left" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("link", { name: "ChatGPT credits: 44,280.5 credits" }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: /^ChatGPT credits:/ }))
      .toHaveAttribute("href", "/usage");
    expect(screen.getByRole("link", { name: /^ChatGPT credits:/ }).all()).toHaveLength(1);

    const windowOnly = {
      ...codex,
      usageLimits: { ...usageLimits!, checkedAt: "2026-05-28T12:00:00.000Z" },
    };
    const fresh = {
      ...spent,
      usageLimits: {
        ...spent.usageLimits!,
        credits: { hasCredits: true, unlimited: false, balance: "123" },
      },
    };
    await screen.rerender(sidebar(gemini.instanceId, [windowOnly, gemini, fresh]));
    await expect
      .element(screen.getByRole("link", { name: "ChatGPT credits: 123 credits" }))
      .toBeVisible();

    for (const reading of [
      { credits: { hasCredits: false, unlimited: false, balance: "0" } },
      { credits: { hasCredits: false, unlimited: false, balance: null } },
      { needsUsageAccess: true as const },
      { unavailable: { reason: "probeFailed" as const } },
      { windows: usageLimits!.windows, creditsUnavailableAt: fresh.usageLimits.checkedAt },
    ]) {
      const blocked = {
        ...fresh,
        usageLimits: { checkedAt: fresh.usageLimits.checkedAt, windows: [], ...reading },
      };
      await screen.rerender(sidebar(gemini.instanceId, [windowOnly, gemini, blocked]));
      await expect
        .element(screen.getByRole("link", { name: /^ChatGPT credits:/ }))
        .not.toBeInTheDocument();
      await screen.rerender(sidebar(codex.instanceId, [windowOnly, gemini, blocked]));
      await expect
        .element(screen.getByRole("link", { name: /^Remaining credits:/ }))
        .not.toBeInTheDocument();
    }

    await screen.rerender(sidebar(gemini.instanceId, [gemini]));
    await expect
      .element(screen.getByRole("link", { name: /^ChatGPT credits:/ }))
      .not.toBeInTheDocument();
  });

  it("renders normal, warning (>=80%), and error (>=90%) context tiers with auto-compaction tick", async () => {
    await using screen = await render(
      <div>
        <ThreadDetailsContext usage={makeContext({ usedTokens: 42_000, usedPercentage: 42 })} />
        <ThreadDetailsContext usage={makeContext({ usedTokens: 84_000, usedPercentage: 84 })} />
        <ThreadDetailsContext usage={makeContext({ usedTokens: 93_000, usedPercentage: 93 })} />
      </div>,
    );

    const bars = [...screen.container.querySelectorAll<HTMLElement>("[data-usage-bar]")];
    expect(bars.map((bar) => bar.getAttribute("data-usage-tone"))).toEqual([
      "normal",
      "warning",
      "error",
    ]);
    const ticks = screen.container.querySelectorAll("[data-usage-tick]");
    expect(ticks).toHaveLength(3);
    await expect.element(page.getByLabelText("Context: 42% used")).toBeVisible();
    await expect.element(page.getByLabelText("Context: 84% used")).toBeVisible();
    await expect.element(page.getByLabelText("Context: 93% used")).toBeVisible();
  });

  it("renders quota limit rows with warning (<=20% left) and error (<=10% left) semantic tones", async () => {
    const instanceId = ProviderInstanceId.make("codex-default");
    const providers = [
      {
        driver: "codex",
        provider: "codex",
        instanceId,
        displayName: "Codex",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated", label: "Pro" },
        models: [],
        usageLimits: {
          checkedAt: FIXED_FETCHED_AT,
          windows: [
            {
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 40,
              resetsAt: "2026-05-29T12:00:00.000Z",
            },
            {
              id: "5h",
              kind: "session",
              label: "5h window",
              usedPercent: 85,
              resetsAt: "2026-05-28T14:00:00.000Z",
            },
            {
              id: "burst",
              kind: "other",
              label: "Burst",
              usedPercent: 95,
              resetsAt: "2026-05-28T12:30:00.000Z",
            },
          ],
        },
      } as unknown as ServerProvider,
    ];

    await using screen = await render(
      <ThreadDetailsUsage
        environmentId={EnvironmentId.make("primary")}
        providerInstanceId={instanceId}
        model={null}
        providers={providers}
        sources={[]}
      />,
    );

    const bars = [...screen.container.querySelectorAll<HTMLElement>("[data-usage-bar]")];
    expect(bars.map((bar) => bar.getAttribute("data-usage-tone"))).toEqual([
      "normal",
      "warning",
      "error",
    ]);
    await expect.element(page.getByRole("link", { name: "Weekly: 60% left" })).toBeVisible();
    await expect.element(page.getByRole("link", { name: "5h window: 15% left" })).toBeVisible();
    await expect.element(page.getByRole("link", { name: "Burst: 5% left" })).toBeVisible();
  });

  it("renders Antigravity usage windows grouped by model family (Gemini before Claude/GPT)", async () => {
    const primaryId = ProviderInstanceId.make("antigravity-primary");
    const duplicateId = ProviderInstanceId.make("antigravity-secondary");
    const interleavedWindows = [
      {
        id: "gemini-weekly",
        kind: "weekly",
        label: "Gemini Models · Weekly",
        usedPercent: 35,
        resetsAt: "2026-06-04T12:00:00.000Z",
      },
      {
        id: "3p-5h",
        kind: "session",
        label: "Claude and GPT models · 5-hour",
        usedPercent: 50,
        resetsAt: "2026-05-28T15:00:00.000Z",
      },
      {
        id: "gemini-5h",
        kind: "session",
        label: "Gemini Models · 5-hour",
        usedPercent: 20,
        resetsAt: "2026-05-28T14:00:00.000Z",
      },
      {
        id: "3p-weekly",
        kind: "weekly",
        label: "Claude and GPT models · Weekly",
        usedPercent: 75,
        resetsAt: "2026-06-04T12:00:00.000Z",
      },
    ];
    const makeAgy = (id: ProviderInstanceId) =>
      ({
        driver: "antigravity",
        provider: "antigravity",
        instanceId: id,
        displayName: "Antigravity",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated", email: "same@example.com" },
        models: [],
        usageLimits: {
          checkedAt: FIXED_FETCHED_AT,
          windows: interleavedWindows,
        },
      }) as unknown as ServerProvider;

    await using screen = await render(
      <ThreadDetailsUsage
        environmentId={EnvironmentId.make("primary")}
        providerInstanceId={duplicateId}
        model={null}
        providers={[makeAgy(primaryId), makeAgy(duplicateId)]}
        sources={[]}
      />,
    );

    const links = [...screen.container.querySelectorAll<HTMLAnchorElement>("a")];
    expect(links.map((link) => link.getAttribute("aria-label"))).toEqual([
      "Gemini Models · 5-hour: 80% left",
      "Gemini Models · Weekly: 65% left",
      "Claude and GPT models · 5-hour: 50% left",
      "Claude and GPT models · Weekly: 25% left",
    ]);
  });
});
