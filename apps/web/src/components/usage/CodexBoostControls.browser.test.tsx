import "../../index.css";

import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type CodexBoostTier,
  type ServerConfig,
  type ServerProvider,
  type UsageLimitsReport,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render as baseRender, type RenderOptions } from "../../../test/render";
import type { ReactNode } from "react";
import { openCommandPalette } from "../../commandPaletteBus";
import { useCommandPaletteStore } from "../../commandPaletteStore";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { CommandPalette } from "../CommandPalette";
import { ComposerBannerStack } from "../chat/ComposerBannerStack";
import { ComposerPickerFooter } from "../chat/ComposerModelEffort";
import { usageLimitsBannerItem } from "../chat/ComposerUsageLimits";
import { toastManager } from "../ui/toast";
import { TooltipProvider } from "../ui/tooltip";
import {
  subscribeAgentIslandNextAttention,
  subscribeAgentIslandToggle,
} from "../island/agentIslandLogic";
import { CodexBoostCard, CodexBoostInlineToggle } from "./CodexBoostControls";

const ENV_ID = EnvironmentId.make("env-codex-boost");
const NOW_ISO = "2026-12-01T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const EARLIER_RESET_ISO = "2026-12-01T18:00:00.000Z";
const LATER_RESET_ISO = "2026-12-02T00:00:00.000Z";
const FUTURE_RESET_ISO = "2099-12-01T18:00:00.000Z";

const state = vi.hoisted(() => ({
  canWriteSettings: true,
  config: null as ServerConfig | null,
  updateSettings: vi.fn(),
}));

const configAtom = Atom.make<ServerConfig | null>(null).pipe(Atom.keepAlive);

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: () => configAtom,
    },
  };
});

vi.mock(import("../../state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironmentScope: () => state.canWriteSettings,
    readEnvironmentScope: () => state.canWriteSettings,
  };
});

vi.mock(import("../../state/environments"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    usePrimaryEnvironmentId: () => ENV_ID,
    useEnvironments: (() => ({
      environments: [
        {
          environmentId: ENV_ID,
          label: "Local",
          entry: {
            target: { _tag: "PrimaryConnectionTarget", label: "Local" },
          },
          connection: { phase: "connected", error: null, traceId: null },
          serverConfig: state.config,
        },
      ],
    })) as never,
  };
});

vi.mock(import("../../hooks/useSettings"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useUpdateEnvironmentSettings: (() => state.updateSettings) as never,
  };
});

function makeCodexProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    status: "ready",
    models: [],
    usageLimits: {
      status: "ok",
      checkedAt: NOW_ISO,
      windows: [
        {
          id: "weekly",
          label: "Weekly",
          usedPercent: 40,
          resetsAt: LATER_RESET_ISO,
        },
        {
          id: "session",
          label: "5-hour",
          usedPercent: 30,
          resetsAt: EARLIER_RESET_ISO,
        },
      ],
    },
    ...overrides,
  } as unknown as ServerProvider;
}

function setServerConfig(input: {
  readonly enabled?: boolean;
  readonly tier?: CodexBoostTier;
  readonly autoDisableAt?: string | null;
  readonly providers?: ReadonlyArray<ServerProvider>;
}) {
  const next = {
    environment: {
      environmentId: ENV_ID,
      platform: {
        machine: "laptop",
        os: "win32",
      },
      capabilities: {
        fastWorktreeCreation: false,
        agentFeedback: false,
        triage: false,
        projectOrganization: false,
      },
    },
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      codexBoostMode: {
        enabled: input.enabled ?? false,
        tier: input.tier ?? "ultrafast",
        autoDisableAt: input.autoDisableAt ?? null,
      },
    },
    providers: input.providers ?? [makeCodexProvider()],
  } as unknown as ServerConfig;
  state.config = next;
  appAtomRegistry.set(configAtom, next);
}

function render(ui: ReactNode, options?: RenderOptions) {
  return baseRender(
    <RegistryContext.Provider value={appAtomRegistry}>{ui}</RegistryContext.Provider>,
    options,
  );
}

describe("CodexBoostControls", () => {
  it("switches Standard / Fast / Ultrafast in CodexBoostCard, preserves autoDisableAt across tier switches, and handles manual fallback", async () => {
    using _timers = fakeTimers();
    vi.setSystemTime(NOW_ISO);
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    state.canWriteSettings = true;
    state.updateSettings.mockReset();
    setServerConfig({ enabled: false, tier: "ultrafast", autoDisableAt: null });

    {
      await using screen = await render(
        <TooltipProvider delay={0}>
          <CodexBoostCard environmentId={ENV_ID} now={NOW_MS} />
        </TooltipProvider>,
        { router: false },
      );

      await expect.element(screen.getByTestId("codex-boost-card")).toBeVisible();
      await expect.element(screen.getByTestId("codex-boost-status-badge")).toHaveTextContent("Off");
      await expect.element(screen.getByTestId("codex-boost-auto-disable")).toBeChecked();

      // Enable Fast with default auto-disable at earliest Codex reset window.
      await userEvent.click(screen.getByTestId("codex-boost-tier-fast"));
      expect(state.updateSettings).toHaveBeenLastCalledWith(
        {
          codexBoostMode: {
            enabled: true,
            tier: "fast",
            autoDisableAt: EARLIER_RESET_ISO,
          },
        },
        undefined,
      );

      // Reflect active Fast state -> direct switch to Ultrafast preserves autoDisableAt.
      await act(() => {
        setServerConfig({ enabled: true, tier: "fast", autoDisableAt: EARLIER_RESET_ISO });
      });
      await expect
        .element(screen.getByTestId("codex-boost-status-badge"))
        .toHaveTextContent("Fast active");
      await expect.element(screen.getByTestId("codex-boost-scheduled-time")).toBeVisible();

      await userEvent.click(screen.getByTestId("codex-boost-tier-ultrafast"));
      expect(state.updateSettings).toHaveBeenLastCalledWith(
        {
          codexBoostMode: {
            tier: "ultrafast",
          },
        },
        undefined,
      );

      // Reflect active Ultrafast state -> unchecking auto-disable clears autoDisableAt while keeping tier: ultrafast.
      await act(() => {
        setServerConfig({ enabled: true, tier: "ultrafast", autoDisableAt: EARLIER_RESET_ISO });
      });
      await expect
        .element(screen.getByTestId("codex-boost-status-badge"))
        .toHaveTextContent("Ultrafast active");

      await userEvent.click(screen.getByTestId("codex-boost-auto-disable"));
      expect(state.updateSettings).toHaveBeenLastCalledWith(
        {
          codexBoostMode: {
            enabled: true,
            tier: "ultrafast",
            autoDisableAt: null,
          },
        },
        undefined,
      );

      // Return to Standard cleanly while omitting tier so server preserves latest remembered tier.
      await userEvent.click(screen.getByTestId("codex-boost-tier-off"));
      expect(state.updateSettings).toHaveBeenLastCalledWith(
        {
          codexBoostMode: {
            enabled: false,
            autoDisableAt: null,
          },
        },
        undefined,
      );
    }

    // No upcoming reset time -> honest manual-off copy and null autoDisableAt.
    state.updateSettings.mockReset();
    setServerConfig({
      enabled: false,
      tier: "ultrafast",
      autoDisableAt: null,
      providers: [makeCodexProvider({ usageLimits: undefined })],
    });
    await using noResetScreen = await render(
      <TooltipProvider delay={0}>
        <CodexBoostCard environmentId={ENV_ID} now={NOW_MS} />
      </TooltipProvider>,
      { router: false },
    );
    await expect.element(noResetScreen.getByTestId("codex-boost-no-reset-note")).toBeVisible();
    await userEvent.click(noResetScreen.getByTestId("codex-boost-tier-ultrafast"));
    expect(state.updateSettings).toHaveBeenLastCalledWith(
      {
        codexBoostMode: {
          enabled: true,
          tier: "ultrafast",
          autoDisableAt: null,
        },
      },
      undefined,
    );
  });

  it("keeps CodexBoostCard visible to turn off when Codex is offline/disabled while Boost is enabled", async () => {
    state.canWriteSettings = true;
    state.updateSettings.mockReset();

    // Off + no enabled Codex -> hidden.
    setServerConfig({
      enabled: false,
      autoDisableAt: null,
      providers: [makeCodexProvider({ enabled: false })],
    });
    {
      await using hiddenScreen = await render(
        <TooltipProvider delay={0}>
          <CodexBoostCard environmentId={ENV_ID} now={NOW_MS} />
        </TooltipProvider>,
        { router: false },
      );
      expect(hiddenScreen.container.querySelector('[data-testid="codex-boost-card"]')).toBeNull();
    }

    // Enabled + Codex disabled -> still shown with offline note and switching to Standard turns it off!
    setServerConfig({
      enabled: true,
      tier: "fast",
      autoDisableAt: null,
      providers: [makeCodexProvider({ enabled: false })],
    });
    await using screen = await render(
      <TooltipProvider delay={0}>
        <CodexBoostCard environmentId={ENV_ID} now={NOW_MS} />
      </TooltipProvider>,
      { router: false },
    );
    await expect.element(screen.getByTestId("codex-boost-card")).toBeVisible();
    await expect.element(screen.getByTestId("codex-boost-offline-note")).toBeVisible();
    await userEvent.click(screen.getByTestId("codex-boost-tier-off"));
    expect(state.updateSettings).toHaveBeenCalledWith(
      { codexBoostMode: { enabled: false, autoDisableAt: null } },
      undefined,
    );
  });

  it("disables controls and displays permission notice when AuthSettingsWriteScope is absent", async () => {
    state.canWriteSettings = false;
    state.updateSettings.mockReset();
    setServerConfig({ enabled: true, autoDisableAt: FUTURE_RESET_ISO });

    await using screen = await render(
      <TooltipProvider delay={0}>
        <CodexBoostCard environmentId={ENV_ID} now={NOW_MS} />
      </TooltipProvider>,
      { router: false },
    );

    await expect.element(screen.getByTestId("codex-boost-permission-note")).toBeVisible();
    await expect.element(screen.getByTestId("codex-boost-tier-off")).toBeDisabled();
    await expect.element(screen.getByTestId("codex-boost-tier-fast")).toBeDisabled();
    await expect.element(screen.getByTestId("codex-boost-tier-ultrafast")).toBeDisabled();
    expect(state.updateSettings).not.toHaveBeenCalled();
  });

  it("wires 3-tier Codex Boost controls inside ComposerUsageLimits banner and accurate Fast/Ultrafast notes in ComposerPickerFooter", async () => {
    using _timers = fakeTimers();
    vi.setSystemTime(NOW_ISO);
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    state.canWriteSettings = true;
    state.updateSettings.mockReset();
    setServerConfig({ enabled: false, autoDisableAt: null });

    const report: UsageLimitsReport = {
      createdAt: NOW_ISO,
      accounts: [
        {
          id: "codex-a",
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          label: "Codex",
          limits: {
            checkedAt: NOW_ISO,
            windows: [
              {
                id: "session",
                kind: "session",
                label: "5-hour",
                usedPercent: 25,
                resetsAt: EARLIER_RESET_ISO,
              },
            ],
          },
        },
      ],
      notices: [],
    };
    const item = usageLimitsBannerItem("limits-codex", report, ENV_ID, () => {});

    {
      await using bannerScreen = await render(
        <TooltipProvider delay={0}>
          <ComposerBannerStack items={[item]} detached />
        </TooltipProvider>,
        { router: false },
      );

      await expect.element(bannerScreen.getByTestId("composer-usage-codex-boost")).toBeVisible();
      await userEvent.click(bannerScreen.getByTestId("composer-usage-codex-boost-tier-fast"));
      expect(state.updateSettings).toHaveBeenCalledWith(
        { codexBoostMode: { enabled: true, tier: "fast", autoDisableAt: EARLIER_RESET_ISO } },
        undefined,
      );

      await act(() => {
        setServerConfig({ enabled: true, tier: "fast", autoDisableAt: EARLIER_RESET_ISO });
      });
      await userEvent.click(bannerScreen.getByTestId("composer-usage-codex-boost-tier-ultrafast"));
      expect(state.updateSettings).toHaveBeenLastCalledWith(
        {
          codexBoostMode: { tier: "ultrafast" },
        },
        undefined,
      );
    }

    // ComposerPickerFooter shows honest tier-specific override notes for Codex Fast vs Ultrafast.
    const codexModel = {
      slug: "gpt-6.2-sol",
      name: "GPT-6.2 Sol",
      capabilities: {
        optionDescriptors: [
          {
            id: "serviceTier",
            label: "Speed",
            type: "select" as const,
            defaultValue: "default",
            options: [
              { id: "default", label: "Standard" },
              { id: "fast", label: "Fast" },
              { id: "ultrafast", label: "Ultrafast" },
            ],
          },
        ],
      },
    };
    {
      await using fastFooterScreen = await render(
        <TooltipProvider delay={0}>
          <ComposerPickerFooter
            traits={{
              provider: ProviderDriverKind.make("codex"),
              instanceId: ProviderInstanceId.make("codex"),
              models: [codexModel as never],
              model: "gpt-6.2-sol",
              modelOptions: [{ id: "serviceTier", value: "default" }],
              onModelOptionsChange: () => {},
            }}
            codexBoostTier="fast"
            runtimeMode="full-access"
            runtimeModeOptions={[]}
            onRuntimeModeChange={() => {}}
          />
        </TooltipProvider>,
        { router: false },
      );

      await expect
        .element(fastFooterScreen.getByTestId("codex-boost-speed-override-note"))
        .toHaveTextContent("Global Codex Fast override active (per-thread speed preserved)");
    }

    await using ultrafastFooterScreen = await render(
      <TooltipProvider delay={0}>
        <ComposerPickerFooter
          traits={{
            provider: ProviderDriverKind.make("codex"),
            instanceId: ProviderInstanceId.make("codex"),
            models: [codexModel as never],
            model: "gpt-6.2-sol",
            modelOptions: [{ id: "serviceTier", value: "default" }],
            onModelOptionsChange: () => {},
          }}
          codexBoostTier="ultrafast"
          runtimeMode="full-access"
          runtimeModeOptions={[]}
          onRuntimeModeChange={() => {}}
        />
      </TooltipProvider>,
      { router: false },
    );

    await expect
      .element(ultrafastFooterScreen.getByTestId("codex-boost-speed-override-note"))
      .toHaveTextContent("Global Codex Ultrafast override active (per-thread speed preserved)");
  });

  it("exposes Fast, Ultrafast, and Turn off Codex Boost commands in CommandPalette", async () => {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    state.canWriteSettings = true;
    state.updateSettings.mockReset();
    useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
    setServerConfig({
      enabled: false,
      tier: "ultrafast",
      autoDisableAt: null,
      providers: [
        makeCodexProvider({
          usageLimits: {
            checkedAt: NOW_ISO,
            windows: [
              {
                id: "session",
                kind: "session",
                label: "5-hour",
                usedPercent: 20,
                resetsAt: FUTURE_RESET_ISO,
              },
            ],
          },
        }),
      ],
    });

    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    // 1. Enable Fast directly from CommandPalette.
    await act(() => openCommandPalette({}));
    const searchInput = page.getByPlaceholder("Search commands, projects, and threads...");
    await expect.element(searchInput).toBeVisible();
    await userEvent.fill(searchInput, "Codex Boost");
    const fastRow = page.getByRole("option", { name: /Codex Boost: Fast \(all Codex threads\)/ });
    await expect.element(fastRow).toBeVisible();
    await userEvent.click(fastRow);

    expect(state.updateSettings).toHaveBeenCalledTimes(1);
    expect(state.updateSettings.mock.calls[0]?.[0]).toEqual({
      codexBoostMode: { enabled: true, tier: "fast", autoDisableAt: FUTURE_RESET_ISO },
    });

    // 2. While Fast is active, switch directly to Ultrafast (preserving autoDisableAt).
    await act(() => {
      setServerConfig({ enabled: true, tier: "fast", autoDisableAt: FUTURE_RESET_ISO });
    });
    await act(() => openCommandPalette({}));
    const searchInput2 = page.getByPlaceholder("Search commands, projects, and threads...");
    await expect.element(searchInput2).toBeVisible();
    await userEvent.fill(searchInput2, "Codex Boost");
    const ultrafastRow = page.getByRole("option", {
      name: /Codex Boost: Ultrafast \(all Codex threads\)/,
    });
    await expect.element(ultrafastRow).toBeVisible();
    await userEvent.click(ultrafastRow);

    expect(state.updateSettings).toHaveBeenCalledTimes(2);
    expect(state.updateSettings.mock.calls[1]?.[0]).toEqual({
      codexBoostMode: { tier: "ultrafast" },
    });

    // 3. Turn off Boost from CommandPalette.
    await act(() => {
      setServerConfig({ enabled: true, tier: "ultrafast", autoDisableAt: FUTURE_RESET_ISO });
    });
    await act(() => openCommandPalette({}));
    const searchInput3 = page.getByPlaceholder("Search commands, projects, and threads...");
    await expect.element(searchInput3).toBeVisible();
    await userEvent.fill(searchInput3, "Codex Boost");
    const disableRow = page.getByRole("option", {
      name: /Codex Boost: Turn off \(return to Standard\)/,
    });
    await expect.element(disableRow).toBeVisible();
    await userEvent.click(disableRow);

    expect(state.updateSettings).toHaveBeenCalledTimes(3);
    expect(state.updateSettings.mock.calls[2]?.[0]).toEqual({
      codexBoostMode: { enabled: false, autoDisableAt: null },
    });

    // 4. When persisted codexBoostAutoDisableAtReset is false, enabling from CommandPalette writes autoDisableAt: null.
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      codexBoostAutoDisableAtReset: false,
    });
    await act(() => {
      setServerConfig({
        enabled: false,
        tier: "ultrafast",
        autoDisableAt: null,
        providers: [
          makeCodexProvider({
            usageLimits: {
              checkedAt: NOW_ISO,
              windows: [
                {
                  id: "session",
                  kind: "session",
                  label: "5-hour",
                  usedPercent: 20,
                  resetsAt: FUTURE_RESET_ISO,
                },
              ],
            },
          }),
        ],
      });
    });
    await act(() => openCommandPalette({}));
    const searchInput4 = page.getByPlaceholder("Search commands, projects, and threads...");
    await expect.element(searchInput4).toBeVisible();
    await userEvent.fill(searchInput4, "Codex Boost");
    await userEvent.click(
      page.getByRole("option", { name: /Codex Boost: Fast \(all Codex threads\)/ }),
    );

    expect(state.updateSettings).toHaveBeenCalledTimes(4);
    expect(state.updateSettings.mock.calls[3]?.[0]).toEqual({
      codexBoostMode: { enabled: true, tier: "fast", autoDisableAt: null },
    });
  });

  it("exposes Toggle Agent Island and Jump to next thread needing attention in CommandPalette with dynamic shortcuts", async () => {
    const toggleSpy = vi.fn();
    const nextAttentionSpy = vi.fn();
    const unsubscribeToggle = subscribeAgentIslandToggle(toggleSpy);
    const unsubscribeNextAttention = subscribeAgentIslandNextAttention(nextAttentionSpy);
    try {
      useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
      setServerConfig({ enabled: false, autoDisableAt: null });

      await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

      await act(() => openCommandPalette({}));
      const searchInput = page.getByPlaceholder("Search commands, projects, and threads...");
      await expect.element(searchInput).toBeVisible();
      await userEvent.fill(searchInput, "Toggle Agent Island");
      const toggleRow = page.getByRole("option", { name: /Toggle Agent Island/ });
      await expect.element(toggleRow).toBeVisible();
      await userEvent.click(toggleRow);
      expect(toggleSpy).toHaveBeenCalledOnce();

      await act(() => openCommandPalette({}));
      const searchInput2 = page.getByPlaceholder("Search commands, projects, and threads...");
      await expect.element(searchInput2).toBeVisible();
      await userEvent.fill(searchInput2, "next thread needing attention");
      const nextRow = page.getByRole("option", {
        name: /Jump to next thread needing attention/,
      });
      await expect.element(nextRow).toBeVisible();
      await userEvent.click(nextRow);
      expect(nextAttentionSpy).toHaveBeenCalledOnce();
    } finally {
      unsubscribeToggle();
      unsubscribeNextAttention();
    }
  });

  it("blocks expired auto-disable submissions for both Fast and Ultrafast in CodexBoostCard and CodexBoostInlineToggle", async () => {
    using _timers = fakeTimers();
    const displayNowIso = "2026-12-01T14:35:00.000Z";
    const displayNowMs = Date.parse(displayNowIso);
    const expiringResetIso = "2026-12-01T14:35:15.000Z";
    vi.setSystemTime(displayNowIso);

    const toastSpy = vi.spyOn(toastManager, "add");
    try {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
      state.canWriteSettings = true;
      state.updateSettings.mockReset();
      setServerConfig({
        enabled: false,
        autoDisableAt: null,
        providers: [
          makeCodexProvider({
            usageLimits: {
              checkedAt: "2026-12-01T14:34:00.000Z",
              windows: [
                {
                  id: "session",
                  kind: "session",
                  label: "5-hour",
                  usedPercent: 30,
                  resetsAt: expiringResetIso,
                },
              ],
            },
          }),
        ],
      });

      await using screen = await render(
        <TooltipProvider delay={0}>
          <CodexBoostCard environmentId={ENV_ID} now={displayNowMs} />
          <CodexBoostInlineToggle environmentId={ENV_ID} now={displayNowMs} reportHasCodex />
        </TooltipProvider>,
        { router: false },
      );

      await expect.element(screen.getByTestId("codex-boost-auto-disable")).toBeChecked();
      await expect
        .element(screen.getByTestId("composer-usage-codex-boost-auto-disable"))
        .toBeChecked();

      // Advance real clock past 14:35:15 while both components keep the frozen display now (14:35:00).
      vi.setSystemTime("2026-12-01T14:35:20.000Z");

      // 1. CodexBoostCard blocks BOTH Fast and Ultrafast expired submissions (0 writes) and warns; unchecking allows manual enable.
      await userEvent.click(screen.getByTestId("codex-boost-tier-fast"));
      expect(state.updateSettings).not.toHaveBeenCalled();
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "warning",
          title: "Codex quota reset time expired",
        }),
      );

      toastSpy.mockClear();
      await userEvent.click(screen.getByTestId("codex-boost-tier-ultrafast"));
      expect(state.updateSettings).not.toHaveBeenCalled();
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "warning",
          title: "Codex quota reset time expired",
        }),
      );

      toastSpy.mockClear();
      await userEvent.click(screen.getByTestId("codex-boost-auto-disable"));
      await expect.element(screen.getByTestId("codex-boost-auto-disable")).not.toBeChecked();
      // Shared client preference synchronizes both CodexBoostCard and CodexBoostInlineToggle.
      await expect
        .element(screen.getByTestId("composer-usage-codex-boost-auto-disable"))
        .not.toBeChecked();
      await userEvent.click(screen.getByTestId("codex-boost-tier-fast"));
      expect(state.updateSettings).toHaveBeenCalledTimes(1);
      expect(state.updateSettings).toHaveBeenLastCalledWith(
        { codexBoostMode: { enabled: true, tier: "fast", autoDisableAt: null } },
        undefined,
      );

      // 2. Re-enable shared auto-disable preference -> CodexBoostInlineToggle also blocks expired submissions for both tiers; unchecking allows manual enable.
      await userEvent.click(screen.getByTestId("composer-usage-codex-boost-auto-disable"));
      await expect
        .element(screen.getByTestId("composer-usage-codex-boost-auto-disable"))
        .toBeChecked();
      state.updateSettings.mockReset();
      toastSpy.mockClear();
      await userEvent.click(screen.getByTestId("composer-usage-codex-boost-tier-fast"));
      expect(state.updateSettings).not.toHaveBeenCalled();
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "warning",
          title: "Codex quota reset time expired",
        }),
      );

      toastSpy.mockClear();
      await userEvent.click(screen.getByTestId("composer-usage-codex-boost-tier-ultrafast"));
      expect(state.updateSettings).not.toHaveBeenCalled();
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "warning",
          title: "Codex quota reset time expired",
        }),
      );

      await userEvent.click(screen.getByTestId("composer-usage-codex-boost-auto-disable"));
      await expect
        .element(screen.getByTestId("composer-usage-codex-boost-auto-disable"))
        .not.toBeChecked();
      await userEvent.click(screen.getByTestId("composer-usage-codex-boost-tier-ultrafast"));
      expect(state.updateSettings).toHaveBeenCalledTimes(1);
      expect(state.updateSettings).toHaveBeenLastCalledWith(
        { codexBoostMode: { enabled: true, tier: "ultrafast", autoDisableAt: null } },
        undefined,
      );
    } finally {
      toastSpy.mockRestore();
    }
  });

  it("blocks expired Boost reactivation when earliestResetAt has refreshed to null while auto-disable preference is true, and allows manual Ultrafast after unchecking", async () => {
    using _timers = fakeTimers();
    vi.setSystemTime(NOW_ISO);
    const toastSpy = vi.spyOn(toastManager, "add");
    try {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
      state.canWriteSettings = true;
      state.updateSettings.mockReset();
      setServerConfig({
        enabled: true,
        tier: "fast",
        autoDisableAt: "2026-12-01T11:00:00.000Z",
        providers: [makeCodexProvider({ usageLimits: undefined })],
      });

      {
        await using screen = await render(
          <TooltipProvider delay={0}>
            <CodexBoostCard environmentId={ENV_ID} now={NOW_MS} />
            <CodexBoostInlineToggle environmentId={ENV_ID} now={NOW_MS} reportHasCodex />
          </TooltipProvider>,
          { router: false },
        );

        await expect
          .element(screen.getByTestId("codex-boost-status-badge"))
          .toHaveTextContent("Resetting");
        await expect.element(screen.getByTestId("codex-boost-auto-disable")).toBeChecked();
        await expect
          .element(screen.getByTestId("composer-usage-codex-boost-auto-disable"))
          .toBeChecked();

        // Both Ultrafast and Fast must be blocked (0 writes) in CodexBoostCard and CodexBoostInlineToggle.
        await userEvent.click(screen.getByTestId("codex-boost-tier-ultrafast"));
        expect(state.updateSettings).not.toHaveBeenCalled();
        expect(toastSpy).toHaveBeenCalledWith(
          expect.objectContaining({ type: "warning", title: "Codex quota reset time expired" }),
        );

        toastSpy.mockClear();
        await userEvent.click(screen.getByTestId("codex-boost-tier-fast"));
        expect(state.updateSettings).not.toHaveBeenCalled();
        expect(toastSpy).toHaveBeenCalledWith(
          expect.objectContaining({ type: "warning", title: "Codex quota reset time expired" }),
        );

        toastSpy.mockClear();
        await userEvent.click(screen.getByTestId("composer-usage-codex-boost-tier-ultrafast"));
        expect(state.updateSettings).not.toHaveBeenCalled();
        expect(toastSpy).toHaveBeenCalledWith(
          expect.objectContaining({ type: "warning", title: "Codex quota reset time expired" }),
        );

        toastSpy.mockClear();
        await userEvent.click(screen.getByTestId("composer-usage-codex-boost-tier-fast"));
        expect(state.updateSettings).not.toHaveBeenCalled();
        expect(toastSpy).toHaveBeenCalledWith(
          expect.objectContaining({ type: "warning", title: "Codex quota reset time expired" }),
        );

        // Unchecking auto-disable updates preference only (0 server writes), then Ultrafast activates manually.
        await userEvent.click(screen.getByTestId("codex-boost-auto-disable"));
        await expect.element(screen.getByTestId("codex-boost-auto-disable")).not.toBeChecked();
        expect(state.updateSettings).not.toHaveBeenCalled();

        await userEvent.click(screen.getByTestId("codex-boost-tier-ultrafast"));
        expect(state.updateSettings).toHaveBeenCalledTimes(1);
        expect(state.updateSettings).toHaveBeenLastCalledWith(
          { codexBoostMode: { enabled: true, tier: "ultrafast", autoDisableAt: null } },
          undefined,
        );
      }

      // CommandPalette also blocks expired Boost when earliestResetAt is null and codexBoostAutoDisableAtReset is true.
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
      state.updateSettings.mockReset();
      toastSpy.mockClear();
      useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);

      await using _paletteScreen = await render(<CommandPalette>{null}</CommandPalette>);
      await act(() => openCommandPalette({}));
      const searchInput = page.getByPlaceholder("Search commands, projects, and threads...");
      await expect.element(searchInput).toBeVisible();
      await userEvent.fill(searchInput, "Codex Boost");
      await userEvent.click(
        page.getByRole("option", { name: /Codex Boost: Ultrafast \(all Codex threads\)/ }),
      );
      expect(state.updateSettings).not.toHaveBeenCalled();
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ type: "warning", title: "Codex quota reset time expired" }),
      );
    } finally {
      toastSpy.mockRestore();
    }
  });

  it("avoids misreporting turned-on toast in CommandPalette when server returns enabled: false after concurrent disable", async () => {
    const toastSpy = vi.spyOn(toastManager, "add");
    try {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
      state.canWriteSettings = true;
      state.updateSettings.mockReset();
      state.updateSettings.mockImplementationOnce(
        (
          _patch: unknown,
          options?: { readonly onSaved?: (saved?: typeof DEFAULT_SERVER_SETTINGS) => void },
        ) => {
          options?.onSaved?.({
            ...DEFAULT_SERVER_SETTINGS,
            codexBoostMode: { enabled: false, tier: "ultrafast", autoDisableAt: null },
          });
        },
      );
      useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
      setServerConfig({
        enabled: true,
        tier: "fast",
        autoDisableAt: FUTURE_RESET_ISO,
      });

      await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
      await act(() => openCommandPalette({}));
      const searchInput = page.getByPlaceholder("Search commands, projects, and threads...");
      await expect.element(searchInput).toBeVisible();
      await userEvent.fill(searchInput, "Codex Boost");
      await userEvent.click(
        page.getByRole("option", { name: /Codex Boost: Ultrafast \(all Codex threads\)/ }),
      );

      expect(state.updateSettings).toHaveBeenCalledTimes(1);
      expect(state.updateSettings.mock.calls[0]?.[0]).toEqual({
        codexBoostMode: { tier: "ultrafast" },
      });
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "info",
          title: "Codex Boost tier updated",
        }),
      );
      expect(toastSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Codex Ultrafast mode turned on",
        }),
      );
    } finally {
      toastSpy.mockRestore();
    }
  });

  it("blocks Boost activation when server already auto-disabled Boost but Codex usageLimits still contain only expired resetsAt windows, and allows manual Ultrafast after unchecking", async () => {
    using _timers = fakeTimers();
    vi.setSystemTime(NOW_ISO);
    const toastSpy = vi.spyOn(toastManager, "add");
    try {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
      state.canWriteSettings = true;
      state.updateSettings.mockReset();
      setServerConfig({
        enabled: false,
        tier: "fast",
        autoDisableAt: null,
        providers: [
          makeCodexProvider({
            usageLimits: {
              checkedAt: "2026-12-01T10:30:00.000Z",
              windows: [
                {
                  id: "session",
                  kind: "session",
                  label: "5-hour",
                  usedPercent: 100,
                  resetsAt: "2026-12-01T11:00:00.000Z",
                },
              ],
            },
          }),
        ],
      });

      {
        await using screen = await render(
          <TooltipProvider delay={0}>
            <CodexBoostCard environmentId={ENV_ID} now={NOW_MS} />
            <CodexBoostInlineToggle environmentId={ENV_ID} now={NOW_MS} reportHasCodex />
          </TooltipProvider>,
          { router: false },
        );

        await expect
          .element(screen.getByTestId("codex-boost-status-badge"))
          .toHaveTextContent("Off");
        await expect.element(screen.getByTestId("codex-boost-auto-disable")).toBeVisible();
        await expect.element(screen.getByTestId("codex-boost-auto-disable")).toBeChecked();
        await expect
          .element(screen.getByTestId("composer-usage-codex-boost-auto-disable"))
          .toBeVisible();
        await expect
          .element(screen.getByTestId("composer-usage-codex-boost-auto-disable"))
          .toBeChecked();

        // Both CodexBoostCard and CodexBoostInlineToggle must block Ultrafast (0 writes) and warn.
        await userEvent.click(screen.getByTestId("codex-boost-tier-ultrafast"));
        expect(state.updateSettings).not.toHaveBeenCalled();
        expect(toastSpy).toHaveBeenCalledWith(
          expect.objectContaining({ type: "warning", title: "Codex quota reset time expired" }),
        );

        toastSpy.mockClear();
        await userEvent.click(screen.getByTestId("composer-usage-codex-boost-tier-ultrafast"));
        expect(state.updateSettings).not.toHaveBeenCalled();
        expect(toastSpy).toHaveBeenCalledWith(
          expect.objectContaining({ type: "warning", title: "Codex quota reset time expired" }),
        );

        // Unchecking auto-disable allows manual Ultrafast activation with autoDisableAt: null.
        await userEvent.click(screen.getByTestId("codex-boost-auto-disable"));
        await expect.element(screen.getByTestId("codex-boost-auto-disable")).not.toBeChecked();
        await userEvent.click(screen.getByTestId("codex-boost-tier-ultrafast"));
        expect(state.updateSettings).toHaveBeenCalledTimes(1);
        expect(state.updateSettings).toHaveBeenLastCalledWith(
          { codexBoostMode: { enabled: true, tier: "ultrafast", autoDisableAt: null } },
          undefined,
        );
      }

      // CommandPalette also blocks Ultrafast when auto-disable preference is true and only expired reset windows exist.
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
      state.updateSettings.mockReset();
      toastSpy.mockClear();
      useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);

      await using _paletteScreen = await render(<CommandPalette>{null}</CommandPalette>);
      await act(() => openCommandPalette({}));
      const searchInput = page.getByPlaceholder("Search commands, projects, and threads...");
      await expect.element(searchInput).toBeVisible();
      await userEvent.fill(searchInput, "Codex Boost");
      await userEvent.click(
        page.getByRole("option", { name: /Codex Boost: Ultrafast \(all Codex threads\)/ }),
      );
      expect(state.updateSettings).not.toHaveBeenCalled();
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ type: "warning", title: "Codex quota reset time expired" }),
      );
    } finally {
      toastSpy.mockRestore();
    }
  });
});
