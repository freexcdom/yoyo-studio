import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { saveUsagePagePreferences } from "./usagePagePreferences";

const ENV_ID = EnvironmentId.make("usage-page-refresh-env");

const mocks = vi.hoisted(() => ({
  presentationsAtom: null as Atom.Writable<Map<EnvironmentId, unknown>> | null,
  refreshProviders: vi.fn(),
  refreshAntigravityStatus: vi.fn(),
}));

vi.mock("../../state/presentation", async (original) => {
  const actual = await original<typeof import("../../state/presentation")>();
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const presentationsAtom = EffectAtom.make(new Map<EnvironmentId, unknown>());
  mocks.presentationsAtom = presentationsAtom;
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsAtom,
      presentationsWithProvidersAtom: presentationsAtom,
    },
  };
});

vi.mock("../../state/server", async (original) => {
  const actual = await original<typeof import("../../state/server")>();
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const { DEFAULT_RESOLVED_KEYBINDINGS } = await import("@t3tools/shared/keybindings");
  return {
    ...actual,
    primaryServerKeybindingsAtom: EffectAtom.make(DEFAULT_RESOLVED_KEYBINDINGS),
    serverEnvironment: {
      ...actual.serverEnvironment,
      refreshProviders: { label: "mock:refresh-providers" },
    },
  };
});

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { readonly label?: string }) =>
    command?.label === "mock:refresh-providers"
      ? mocks.refreshProviders
      : vi.fn(async () => ({ _tag: "Success" as const, value: undefined })),
}));

vi.mock("../../state/antigravityUsage", () => ({
  refreshAntigravityUsageStatus: (...args: unknown[]) => mocks.refreshAntigravityStatus(...args),
}));

vi.mock("../../state/usage", async (original) => ({
  ...(await original<typeof import("../../state/usage")>()),
  useUsage: () => ({
    merged: {
      contractVersion: 1,
      providers: [],
      models: [],
      daily: [],
      hourly: [],
      totals: {
        uncachedInputTokens: 0,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        speedPremiumUsd: 0,
        calls: 0,
        sessions: 0,
      },
      duplicateSources: [],
      contractMismatches: [],
    },
    environments: [
      {
        environmentId: ENV_ID,
        label: "Local",
        status: "ready",
        canReadDiagnostics: true,
        accessRequests: [],
        connection: { phase: "connected" },
      },
    ],
    selectedEnvironments: [
      {
        environmentId: ENV_ID,
        label: "Local",
        status: "ready",
        canReadDiagnostics: true,
        accessRequests: [],
        connection: { phase: "connected" },
      },
    ],
    shown: null,
    isPartial: false,
    refresh: vi.fn(async () => undefined),
  }),
}));

vi.mock("../../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../../hooks/useSettings")>()),
  usePrimarySettings: (selector: (s: { readonly timestampFormat: "locale" }) => unknown) =>
    selector({ timestampFormat: "locale" }),
}));

vi.mock("../AppRouteModal", () => ({
  AppRouteModal: ({ children }: { readonly children: ReactNode }) => <div>{children}</div>,
  AppRouteModalClose: () => null,
}));

vi.mock("./UsageLimits", () => ({
  hasNativeOfficialLimitsForProvider: () => false,
  resolveAntigravityTargetInstance: () => undefined,
  UsageLimitsSection: () => <div data-testid="limits-section-stub">Limits stub</div>,
}));

import { UsagePage } from "./UsagePage";

describe("UsagePage limits refresh", () => {
  it("sends limitsOnly: true with fresh: false on automatic mount refresh and fresh: true on manual Refresh click", async () => {
    using cleanup = new DisposableStack();
    const prevStorage = globalThis.localStorage.getItem("t3code:usage-page-preferences:v1");
    cleanup.defer(() => {
      if (prevStorage === null) {
        globalThis.localStorage.removeItem("t3code:usage-page-preferences:v1");
      } else {
        globalThis.localStorage.setItem("t3code:usage-page-preferences:v1", prevStorage);
      }
    });

    saveUsagePagePreferences({
      metric: "limits",
      windowDays: 7,
      hiddenProviders: [],
    });

    mocks.refreshProviders.mockReset().mockResolvedValue(AsyncResult.success(undefined));
    mocks.refreshAntigravityStatus.mockReset();

    const registry = AtomRegistry.make();
    registry.set(
      mocks.presentationsAtom!,
      new Map([
        [
          ENV_ID,
          {
            connection: { phase: "connected" },
            entry: { target: { label: "Local" } },
            serverConfig: {
              providers: [
                {
                  instanceId: ProviderInstanceId.make("antigravity"),
                  driver: ProviderDriverKind.make("antigravity"),
                  displayName: "Antigravity",
                  enabled: true,
                  installed: true,
                  version: "1.5.22",
                  status: "ready",
                  auth: { status: "authenticated" },
                  checkedAt: "2026-12-07T10:00:00.000Z",
                  models: [],
                  slashCommands: [],
                  skills: [],
                },
              ],
            },
          },
        ],
      ]),
    );

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <UsagePage />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByTestId("limits-section-stub")).toBeVisible();
    await expect.poll(() => mocks.refreshProviders.mock.calls.length).toBe(1);
    expect(mocks.refreshProviders).toHaveBeenNthCalledWith(1, {
      environmentId: ENV_ID,
      input: { limitsOnly: true, fresh: false },
    });

    await userEvent.click(screen.getByRole("button", { name: "Refresh limits" }).first());
    await expect.poll(() => mocks.refreshProviders.mock.calls.length).toBe(2);
    expect(mocks.refreshProviders).toHaveBeenNthCalledWith(2, {
      environmentId: ENV_ID,
      input: { limitsOnly: true, fresh: true },
    });
  });
});
