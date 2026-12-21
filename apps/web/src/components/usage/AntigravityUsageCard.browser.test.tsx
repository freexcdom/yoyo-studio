import { RegistryContext } from "@effect/atom-react";
import {
  antigravityUsageAuthKey,
  type AntigravityUsageStatusWithAuthKey,
} from "@t3tools/client-runtime/state/server";
import {
  AuthDiagnosticsReadScope,
  AuthSettingsWriteScope,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type AntigravityOfficialQuotaSnapshot,
  type AntigravityUsageStatus,
  type AuthEnvironmentScope,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { ComposerBannerStack } from "../chat/ComposerBannerStack";
import { antigravityUsageBannerItem } from "../chat/ComposerUsageLimits";
import { AntigravityUsageCard } from "./AntigravityUsageCard";
import { UsageLimitsSection } from "./UsageLimits";

const ENV_ID = EnvironmentId.make("env-local");
const NOW = Date.parse("2026-11-30T10:00:00.000Z");

const mocks = vi.hoisted(() => ({
  statusAtom: null as Atom.Writable<
    AsyncResult.AsyncResult<AntigravityUsageStatusWithAuthKey, unknown>
  > | null,
  statusAtomByInstance: new Map<
    ProviderInstanceId,
    Atom.Writable<AsyncResult.AsyncResult<AntigravityUsageStatusWithAuthKey, unknown>>
  >(),
  settingsAtom: null as Atom.Writable<ServerSettings | null> | null,
  revocationGenerationAtom: null as Atom.Writable<number> | null,
  presentationsAtom: null as Atom.Writable<Map<EnvironmentId, unknown>> | null,
  grantedScopes: new Set<string>(),
  statusQueryTargets: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly input: { readonly instanceId?: ProviderInstanceId };
  }>,
  checkOfficialQuota: vi.fn(),
  updateSettings: vi.fn(),
  refreshStatus: vi.fn(),
}));

vi.mock("../../state/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/session")>();
  return {
    ...actual,
    useEnvironmentScope: (_environmentId: EnvironmentId | null, scope: AuthEnvironmentScope) =>
      mocks.grantedScopes.has(scope),
    readEnvironmentScope: (_environmentId: EnvironmentId, scope: AuthEnvironmentScope) =>
      mocks.grantedScopes.has(scope),
  };
});

vi.mock("../../state/presentation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/presentation")>();
  const initialPresentations = Atom.make(new Map<EnvironmentId, unknown>());
  mocks.presentationsAtom = initialPresentations;
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsWithProvidersAtom: initialPresentations,
    },
  };
});

vi.mock("../../state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/server")>();
  const statusAtom = Atom.make<AsyncResult.AsyncResult<AntigravityUsageStatusWithAuthKey, unknown>>(
    AsyncResult.initial(),
  );
  const settingsAtom = Atom.make<ServerSettings | null>(null);
  const revocationGenerationAtom = Atom.make<number>(0);
  const authKeyAtoms = new Map<string, Atom.Atom<string>>();
  const fallbackStatusAtoms = new Map<
    string,
    Atom.Atom<AsyncResult.AsyncResult<AntigravityUsageStatusWithAuthKey, unknown>>
  >();
  mocks.statusAtom = statusAtom;
  mocks.settingsAtom = settingsAtom;
  mocks.revocationGenerationAtom = revocationGenerationAtom;
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      settingsValueAtom: () => settingsAtom,
      antigravityUsageAuthKeyAtom: (target: {
        readonly environmentId: EnvironmentId;
        readonly instanceId?: ProviderInstanceId | null | undefined;
      }) => {
        const key = `${target.environmentId}\0${target.instanceId ?? ""}`;
        let atom = authKeyAtoms.get(key);
        if (!atom) {
          atom = Atom.make((get) =>
            antigravityUsageAuthKey(
              get(settingsAtom),
              target.instanceId ?? null,
              get(revocationGenerationAtom),
            ),
          );
          authKeyAtoms.set(key, atom);
        }
        return atom;
      },
      antigravityUsageStatusWithAuthKey: (target: {
        readonly environmentId: EnvironmentId;
        readonly input: { readonly instanceId?: ProviderInstanceId };
      }) => {
        mocks.statusQueryTargets.push(target);
        const instanceId = target.input.instanceId;
        if (instanceId !== undefined) {
          const explicit = mocks.statusAtomByInstance.get(instanceId);
          if (explicit) return explicit;
          let fallback = fallbackStatusAtoms.get(instanceId);
          if (!fallback) {
            fallback = Atom.make((get) =>
              AsyncResult.map(get(statusAtom), (entry) => {
                const [, ...rest] = JSON.parse(entry.authKey) as [string | null, ...unknown[]];
                return {
                  ...entry,
                  authKey: JSON.stringify([instanceId, ...rest]),
                };
              }),
            );
            fallbackStatusAtoms.set(instanceId, fallback);
          }
          return fallback;
        }
        return statusAtom;
      },
      checkAntigravityOfficialQuota: { label: "mock:check-antigravity" },
      updateSettings: { label: "mock:update-settings" },
    },
  };
});

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { readonly label?: string }) => {
    if (command?.label === "mock:check-antigravity") {
      return mocks.checkOfficialQuota;
    }
    if (command?.label === "mock:update-settings") {
      return mocks.updateSettings;
    }
    return vi.fn(async () => ({ _tag: "Success" as const, value: undefined }));
  },
}));

function taggedStatus(
  status: AntigravityUsageStatus,
  settings: ServerSettings | null = null,
  instanceId: ProviderInstanceId | null = null,
  usageAccessRevocationGeneration: number | string = 0,
): AntigravityUsageStatusWithAuthKey {
  return {
    authKey: antigravityUsageAuthKey(settings, instanceId, usageAccessRevocationGeneration),
    status,
  };
}

function createHarness(options?: {
  readonly status?: AntigravityUsageStatus;
  readonly statusByInstance?: ReadonlyMap<
    ProviderInstanceId,
    AsyncResult.AsyncResult<AntigravityUsageStatus, unknown>
  >;
  readonly settings?: ServerSettings | null;
  readonly revocationGeneration?: number;
  readonly presentations?: Map<EnvironmentId, unknown>;
  readonly scopes?: readonly AuthEnvironmentScope[];
}) {
  mocks.grantedScopes.clear();
  for (const scope of options?.scopes ?? [AuthDiagnosticsReadScope, AuthSettingsWriteScope]) {
    mocks.grantedScopes.add(scope);
  }
  mocks.statusAtomByInstance.clear();
  mocks.statusQueryTargets.length = 0;
  mocks.checkOfficialQuota.mockReset();
  mocks.updateSettings.mockReset();
  mocks.refreshStatus.mockReset();

  const settings = options?.settings ?? null;
  const revocationGeneration = options?.revocationGeneration ?? 0;
  const registry = AtomRegistry.make();
  registry.set(mocks.settingsAtom!, settings);
  registry.set(mocks.revocationGenerationAtom!, revocationGeneration);
  if (options?.status) {
    registry.set(
      mocks.statusAtom!,
      AsyncResult.success(taggedStatus(options.status, settings, null, revocationGeneration)),
    );
  }
  if (options?.statusByInstance) {
    for (const [id, result] of options.statusByInstance) {
      const taggedResult = AsyncResult.map(result, (status) =>
        taggedStatus(status, settings, id, revocationGeneration),
      );
      const atom =
        Atom.make<AsyncResult.AsyncResult<AntigravityUsageStatusWithAuthKey, unknown>>(
          taggedResult,
        );
      mocks.statusAtomByInstance.set(id, atom);
      registry.set(atom, taggedResult);
    }
  }
  if (options?.presentations) {
    registry.set(mocks.presentationsAtom!, options.presentations);
  }
  return registry;
}

function makeStatus(overrides: Partial<AntigravityUsageStatus> = {}): AntigravityUsageStatus {
  return {
    source: "local-estimate",
    computedAt: "2026-11-30T10:00:00.000Z",
    rolling5h: {
      windowHours: 5,
      since: "2026-11-30T05:00:00.000Z",
      until: "2026-11-30T10:00:00.000Z",
      totals: {
        uncachedInputTokens: 2_000_000,
        cachedInputTokens: 6_500_000,
        cacheCreationTokens: 0,
        outputTokens: 500_000,
        reasoningTokens: 0,
      },
      totalTokens: 9_000_000,
      calls: 24,
      sessions: 4,
      models: [
        { model: "gemini-4-neon", totalTokens: 6_000_000, calls: 16 },
        { model: "claude-sonnet-4-6", totalTokens: 3_000_000, calls: 8 },
      ],
    },
    rolling7d: {
      windowHours: 168,
      since: "2026-11-23T10:00:00.000Z",
      until: "2026-11-30T10:00:00.000Z",
      totals: {
        uncachedInputTokens: 12_000_000,
        cachedInputTokens: 35_000_000,
        cacheCreationTokens: 0,
        outputTokens: 8_000_000,
        reasoningTokens: 0,
      },
      totalTokens: 55_000_000,
      calls: 140,
      sessions: 19,
      models: [{ model: "gemini-4-neon", totalTokens: 55_000_000, calls: 140 }],
    },
    cooldown: null,
    lastManualQuota: null,
    manualCheck: {
      available: true,
      mode: "cli-print-usage",
      executablePath: "/usr/local/bin/agy",
      version: "1.5.12",
      interactiveCommand: 'agy -p "/usage"',
      reason: null,
    },
    thresholds: {},
    ...overrides,
  };
}

function makeProvider(
  driver: "antigravity" | "codex",
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    displayName: driver === "antigravity" ? "Antigravity" : "Codex",
    enabled: true,
    installed: true,
    version: "1.5.12",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-30T10:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

describe("Antigravity safe quota and local usage UI", () => {
  it("shows Antigravity card in /usage Limits view without ever auto-calling official quota check", async () => {
    const registry = createHarness({
      status: makeStatus(),
      presentations: new Map([
        [
          ENV_ID,
          {
            entry: { target: { label: "Local" } },
            serverConfig: { providers: [makeProvider("antigravity")] },
          },
        ],
      ]),
    });

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection selectedEnvironmentIds={null} hiddenProviders={new Set()} now={NOW} />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByTestId("antigravity-usage-section")).toBeVisible();
    await expect.element(screen.getByTestId("antigravity-official-quota")).toBeVisible();
    await expect.element(screen.getByTestId("antigravity-local-usage")).toBeVisible();
    await expect
      .element(
        screen.getByText("No provider on the selected environments reports subscription limits."),
      )
      .not.toBeInTheDocument();
    expect(mocks.checkOfficialQuota).not.toHaveBeenCalled();
  });

  it("omits Antigravity card for pure Codex environments without Antigravity", async () => {
    const registry = createHarness({
      status: makeStatus(),
      presentations: new Map([
        [
          ENV_ID,
          {
            entry: { target: { label: "Local" } },
            serverConfig: { providers: [makeProvider("codex")] },
          },
        ],
      ]),
    });

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection selectedEnvironmentIds={null} hiddenProviders={new Set()} now={NOW} />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByTestId("antigravity-usage-section")).not.toBeInTheDocument();
    expect(mocks.checkOfficialQuota).not.toHaveBeenCalled();
  });

  it("triggers checkAntigravityOfficialQuota exactly once on click and renders ok, auth_required, and failed states", async () => {
    const registry = createHarness({ status: makeStatus() });
    const okSnapshot: AntigravityOfficialQuotaSnapshot = {
      status: "ok",
      checkedAt: "2026-11-30T10:00:00.000Z",
      mode: "cli-print-usage",
      executablePath: "/usr/local/bin/agy",
      version: "1.5.12",
      description: null,
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-5h",
              name: "5-hour window",
              window: "5h",
              remainingPercent: 78,
              resetTime: "2026-11-30T14:00:00.000Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-5h",
              name: "5-hour window",
              window: "5h",
              remainingPercent: 32,
              resetTime: "2026-11-30T13:00:00.000Z",
            },
          ],
        },
      ],
      rawOutput: null,
      errorMessage: null,
      interactiveCommand: 'agy -p "/usage"',
    };

    mocks.checkOfficialQuota.mockResolvedValueOnce({
      _tag: "Success",
      value: okSnapshot,
    });

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <AntigravityUsageCard environmentId={ENV_ID} now={NOW} />
      </RegistryContext.Provider>,
    );

    expect(mocks.checkOfficialQuota).not.toHaveBeenCalled();
    const checkBtn = screen.getByTestId("antigravity-check-official-btn");
    await userEvent.click(checkBtn);
    expect(mocks.checkOfficialQuota).toHaveBeenCalledTimes(1);

    await expect.element(screen.getByText("Gemini Models")).toBeVisible();
    await expect.element(screen.getByText("78% left")).toBeVisible();
    await expect.element(screen.getByText("Claude and GPT models")).toBeVisible();
    await expect.element(screen.getByText("32% left")).toBeVisible();

    const authSnapshot: AntigravityOfficialQuotaSnapshot = {
      ...okSnapshot,
      status: "auth_required",
      checkedAt: "2026-11-30T10:01:00.000Z",
      groups: [],
      errorMessage: "Standalone agy CLI is not signed in.",
    };
    mocks.checkOfficialQuota.mockResolvedValueOnce({
      _tag: "Success",
      value: authSnapshot,
    });
    await userEvent.click(checkBtn);
    expect(mocks.checkOfficialQuota).toHaveBeenCalledTimes(2);
    await expect
      .element(
        screen.getByText(
          "Sign in to the standalone agy CLI in your terminal first, then try again.",
        ),
      )
      .toBeVisible();
    await expect
      .element(screen.getByText("Standalone agy CLI is not signed in."))
      .not.toBeInTheDocument();
    await expect.element(screen.getByText('agy -p "/usage"')).toBeVisible();

    const failedSnapshot: AntigravityOfficialQuotaSnapshot = {
      ...okSnapshot,
      status: "failed",
      checkedAt: "2026-11-30T10:02:00.000Z",
      groups: [],
      errorMessage: "CLI exited with status 1.",
      rawOutput: "unexpected stderr output",
    };
    mocks.checkOfficialQuota.mockResolvedValueOnce({
      _tag: "Success",
      value: failedSnapshot,
    });
    await userEvent.click(checkBtn);
    expect(mocks.checkOfficialQuota).toHaveBeenCalledTimes(3);
    await expect.element(screen.getByText("CLI exited with status 1.")).toBeVisible();
  });

  it("renders local 5h/7d stats, threshold warnings, cooldown countdown, and saves custom thresholds via updateSettings", async () => {
    const registry = createHarness({
      status: makeStatus({
        thresholds: {
          rolling5hTokens: 10_000_000,
          rolling7dTokens: 50_000_000,
        },
        cooldown: {
          observedAt: "2026-11-30T09:50:00.000Z",
          resetAt: "2026-11-30T11:30:00.000Z",
          code: "429",
          message: "HTTP 429 quota exceeded for gemini-4-neon",
          model: "gemini-4-neon",
          instanceId: ProviderInstanceId.make("antigravity"),
        },
      }),
    });
    mocks.updateSettings.mockResolvedValueOnce({ _tag: "Success", value: undefined });

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <AntigravityUsageCard environmentId={ENV_ID} now={NOW} />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByTestId("antigravity-cooldown-alert")).toBeVisible();
    await expect
      .element(screen.getByText("Official rate limit active · estimated recovery in 1h 30m"))
      .toBeVisible();

    expect(
      screen.getByTestId("antigravity-local-5h").element().getAttribute("data-threshold-tone"),
    ).toBe("warning");
    expect(
      screen.getByTestId("antigravity-local-7d").element().getAttribute("data-threshold-tone"),
    ).toBe("exceeded");
    await expect.element(screen.getByText("Threshold reached")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Set thresholds" }));
    const fiveHourInput = screen.getByLabelText("Past 5 hours");
    await userEvent.clear(fiveHourInput);
    await userEvent.type(fiveHourInput, "20M");
    await userEvent.click(screen.getByRole("button", { name: "Save thresholds" }));

    expect(mocks.updateSettings).toHaveBeenCalledTimes(1);
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        patch: {
          antigravityLocalUsageThresholds: {
            rolling5hTokens: 20_000_000,
            rolling7dTokens: 50_000_000,
          },
        },
      },
    });
  });

  it("disables manual quota check when AuthDiagnosticsReadScope is missing", async () => {
    const registry = createHarness({
      status: makeStatus(),
      scopes: [AuthSettingsWriteScope],
    });

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <AntigravityUsageCard environmentId={ENV_ID} now={NOW} />
      </RegistryContext.Provider>,
    );

    const checkBtn = screen.getByTestId("antigravity-check-official-btn");
    await expect.element(checkBtn).toBeDisabled();
    await expect
      .element(
        screen.getByText(
          "Diagnostics read permission is required to view Antigravity usage and quota.",
        ),
      )
      .toBeVisible();
    expect(mocks.checkOfficialQuota).not.toHaveBeenCalled();
  });

  it("renders Antigravity composer usage banner with local 5h estimate, cooldown, and manual-only official check", async () => {
    const registry = createHarness({
      status: makeStatus({
        cooldown: {
          observedAt: "2026-11-30T09:55:00.000Z",
          resetAt: "2026-11-30T10:40:00.000Z",
          code: "429",
          message: "Rate limited",
          model: "gemini-4-neon",
          instanceId: ProviderInstanceId.make("antigravity"),
        },
      }),
    });
    const item = antigravityUsageBannerItem({
      id: "ag-composer-test",
      environmentId: ENV_ID,
      now: NOW,
      onDismiss: vi.fn(),
    });

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ComposerBannerStack items={[item]} detached />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByTestId("antigravity-composer-usage")).toBeVisible();
    await expect.element(screen.getByTestId("antigravity-composer-cooldown")).toBeVisible();
    expect(mocks.checkOfficialQuota).not.toHaveBeenCalled();

    mocks.checkOfficialQuota.mockResolvedValueOnce({
      _tag: "Success",
      value: {
        status: "ok",
        checkedAt: "2026-11-30T10:00:00.000Z",
        mode: "cli-print-usage",
        executablePath: "/usr/local/bin/agy",
        version: "1.5.12",
        description: null,
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-5h",
                name: "5h",
                window: "5h",
                remainingPercent: 64,
                resetTime: null,
              },
            ],
          },
        ],
        rawOutput: null,
        errorMessage: null,
        interactiveCommand: null,
      },
    });

    await userEvent.click(screen.getByTestId("antigravity-composer-check-btn"));
    expect(mocks.checkOfficialQuota).toHaveBeenCalledTimes(1);
    await expect.element(screen.getByText("64% left")).toBeVisible();
  });

  it("hides duplicate manual official quota panel when native Antigravity usageLimits are active, and restores fallback when unavailable or missing", async () => {
    // 1. Live native Antigravity usageLimits present -> UsageLimitsPooled renders native limits,
    //    AntigravityUsageCard omits duplicate manual official quota & button while keeping local stats & thresholds.
    {
      const registry = createHarness({
        status: makeStatus(),
        presentations: new Map([
          [
            ENV_ID,
            {
              entry: { target: { label: "Local" } },
              serverConfig: {
                providers: [
                  makeProvider("antigravity", {
                    version: "1.5.22",
                    usageLimits: {
                      checkedAt: "2026-11-30T10:00:00.000Z",
                      windows: [
                        {
                          id: "gemini-5h",
                          kind: "session",
                          label: "Gemini 5-hour",
                          usedPercent: 22,
                          resetsAt: "2026-11-30T14:00:00.000Z",
                        },
                      ],
                    },
                  }),
                ],
              },
            },
          ],
        ]),
      });

      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <UsageLimitsSection selectedEnvironmentIds={null} hiddenProviders={new Set()} now={NOW} />
        </RegistryContext.Provider>,
      );

      await expect.element(screen.getByTestId("antigravity-usage-section")).toBeVisible();
      await expect.element(screen.getByTestId("antigravity-local-usage")).toBeVisible();
      await expect.element(screen.getByTestId("antigravity-local-5h")).toBeVisible();
      await expect.element(screen.getByTestId("antigravity-local-7d")).toBeVisible();
      await expect.element(screen.getByRole("button", { name: "Set thresholds" })).toBeVisible();
      await expect.element(screen.getByText("Gemini 5-hour")).toBeVisible();
      await expect
        .element(screen.getByTestId("antigravity-official-quota"))
        .not.toBeInTheDocument();
      await expect
        .element(screen.getByTestId("antigravity-check-official-btn"))
        .not.toBeInTheDocument();
      expect(mocks.checkOfficialQuota).not.toHaveBeenCalled();
    }

    // 2. Native probeFailed -> manual fallback panel and check button remain visible.
    {
      const registry = createHarness({
        status: makeStatus(),
        presentations: new Map([
          [
            ENV_ID,
            {
              entry: { target: { label: "Local" } },
              serverConfig: {
                providers: [
                  makeProvider("antigravity", {
                    usageLimits: {
                      checkedAt: "2026-11-30T10:00:00.000Z",
                      windows: [
                        {
                          id: "gemini-5h",
                          kind: "session",
                          label: "Gemini 5-hour",
                          usedPercent: 22,
                        },
                      ],
                      unavailable: {
                        reason: "probeFailed",
                        message: "agy usage timed out",
                      },
                    },
                  }),
                ],
              },
            },
          ],
        ]),
      });

      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <UsageLimitsSection selectedEnvironmentIds={null} hiddenProviders={new Set()} now={NOW} />
        </RegistryContext.Provider>,
      );

      await expect.element(screen.getByTestId("antigravity-official-quota")).toBeVisible();
      await expect.element(screen.getByTestId("antigravity-check-official-btn")).toBeVisible();
      await expect.element(screen.getByTestId("antigravity-local-usage")).toBeVisible();
    }

    // 3. Missing usageLimits -> manual fallback panel and check button remain visible.
    const registry = createHarness({
      status: makeStatus(),
      presentations: new Map([
        [
          ENV_ID,
          {
            entry: { target: { label: "Local" } },
            serverConfig: {
              providers: [makeProvider("antigravity", { usageLimits: undefined })],
            },
          },
        ],
      ]),
    });

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection selectedEnvironmentIds={null} hiddenProviders={new Set()} now={NOW} />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByTestId("antigravity-official-quota")).toBeVisible();
    await expect.element(screen.getByTestId("antigravity-check-official-btn")).toBeVisible();
    await expect.element(screen.getByTestId("antigravity-local-usage")).toBeVisible();
  });

  it("deduplicates strictly by the target Antigravity instance when multiple Antigravity instances have mixed availability", async () => {
    // 1. Default instance `antigravity` has probeFailed while secondary `antigravity_backup` has live windows:
    //    UsageLimitsPooled shows the secondary instance's live window, AND default instance keeps its manual fallback.
    {
      const registry = createHarness({
        status: makeStatus(),
        presentations: new Map([
          [
            ENV_ID,
            {
              entry: { target: { label: "Local" } },
              serverConfig: {
                providers: [
                  makeProvider("antigravity", {
                    instanceId: ProviderInstanceId.make("antigravity_backup"),
                    displayName: "Antigravity Backup",
                    version: "1.5.22",
                    auth: { status: "authenticated", email: "backup@example.com" },
                    usageLimits: {
                      checkedAt: "2026-11-30T10:00:00.000Z",
                      windows: [
                        {
                          id: "gemini-5h",
                          kind: "session",
                          label: "Gemini 5-hour",
                          usedPercent: 18,
                          resetsAt: "2026-11-30T14:00:00.000Z",
                        },
                      ],
                    },
                  }),
                  makeProvider("antigravity", {
                    instanceId: ProviderInstanceId.make("antigravity"),
                    displayName: "Antigravity",
                    auth: { status: "authenticated", email: "primary@example.com" },
                    usageLimits: {
                      checkedAt: "2026-11-30T10:00:00.000Z",
                      windows: [],
                      unavailable: {
                        reason: "probeFailed",
                        message: "agy usage timed out",
                      },
                    },
                  }),
                ],
              },
            },
          ],
        ]),
      });

      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <UsageLimitsSection selectedEnvironmentIds={null} hiddenProviders={new Set()} now={NOW} />
        </RegistryContext.Provider>,
      );

      await expect.element(screen.getByText("Gemini 5-hour")).toBeVisible();
      await expect.element(screen.getByTestId("antigravity-official-quota")).toBeVisible();
      await expect.element(screen.getByTestId("antigravity-check-official-btn")).toBeVisible();
      await expect.element(screen.getByTestId("antigravity-local-usage")).toBeVisible();
    }

    // 2. Reverse: default instance `antigravity` itself has live windows while secondary `antigravity_backup` has probeFailed:
    //    default instance's duplicate manual check panel is hidden.
    const registry = createHarness({
      status: makeStatus(),
      presentations: new Map([
        [
          ENV_ID,
          {
            entry: { target: { label: "Local" } },
            serverConfig: {
              providers: [
                makeProvider("antigravity", {
                  instanceId: ProviderInstanceId.make("antigravity"),
                  displayName: "Antigravity",
                  version: "1.5.22",
                  auth: { status: "authenticated", email: "primary@example.com" },
                  usageLimits: {
                    checkedAt: "2026-11-30T10:00:00.000Z",
                    windows: [
                      {
                        id: "gemini-5h",
                        kind: "session",
                        label: "Gemini 5-hour",
                        usedPercent: 25,
                        resetsAt: "2026-11-30T14:00:00.000Z",
                      },
                    ],
                  },
                }),
                makeProvider("antigravity", {
                  instanceId: ProviderInstanceId.make("antigravity_backup"),
                  displayName: "Antigravity Backup",
                  auth: { status: "authenticated", email: "backup@example.com" },
                  usageLimits: {
                    checkedAt: "2026-11-30T10:00:00.000Z",
                    windows: [],
                    unavailable: {
                      reason: "probeFailed",
                      message: "agy usage timed out",
                    },
                  },
                }),
              ],
            },
          },
        ],
      ]),
    });

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection selectedEnvironmentIds={null} hiddenProviders={new Set()} now={NOW} />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByText("Gemini 5-hour")).toBeVisible();
    await expect.element(screen.getByTestId("antigravity-official-quota")).not.toBeInTheDocument();
    await expect
      .element(screen.getByTestId("antigravity-check-official-btn"))
      .not.toBeInTheDocument();
    await expect.element(screen.getByTestId("antigravity-local-usage")).toBeVisible();
  });

  it("binds deduplication and manual check RPC to the same explicit instanceId when no default antigravity ID exists", async () => {
    const agAlphaId = ProviderInstanceId.make("ag_alpha");
    const agZebraId = ProviderInstanceId.make("ag_zebra");

    // 1. Custom instances only (`ag_alpha` Display "Alpha" first, `ag_zebra` Display "Zebra" second):
    //    `ag_alpha` has probeFailed while `ag_zebra` has live windows -> manual fallback stays visible
    //    and clicking Check official quota sends explicit instanceId: "ag_alpha".
    {
      const registry = createHarness({
        status: makeStatus(),
        presentations: new Map([
          [
            ENV_ID,
            {
              entry: { target: { label: "Local" } },
              serverConfig: {
                providers: [
                  makeProvider("antigravity", {
                    instanceId: agAlphaId,
                    displayName: "Alpha",
                    auth: { status: "authenticated", email: "alpha@example.com" },
                    usageLimits: {
                      checkedAt: "2026-11-30T10:00:00.000Z",
                      windows: [],
                      unavailable: {
                        reason: "probeFailed",
                        message: "agy usage timed out",
                      },
                    },
                  }),
                  makeProvider("antigravity", {
                    instanceId: agZebraId,
                    displayName: "Zebra",
                    version: "1.5.22",
                    auth: { status: "authenticated", email: "zebra@example.com" },
                    usageLimits: {
                      checkedAt: "2026-11-30T10:00:00.000Z",
                      windows: [
                        {
                          id: "gemini-5h",
                          kind: "session",
                          label: "Gemini 5-hour",
                          usedPercent: 15,
                          resetsAt: "2026-11-30T14:00:00.000Z",
                        },
                      ],
                    },
                  }),
                ],
              },
            },
          ],
        ]),
      });

      mocks.checkOfficialQuota.mockResolvedValueOnce({
        _tag: "Success",
        value: {
          status: "ok",
          checkedAt: "2026-11-30T10:00:00.000Z",
          mode: "cli-print-usage",
          executablePath: "/usr/local/bin/agy",
          version: "1.5.22",
          description: null,
          groups: [],
          rawOutput: null,
          errorMessage: null,
          interactiveCommand: 'agy -p "/usage"',
        },
      });

      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <UsageLimitsSection selectedEnvironmentIds={null} hiddenProviders={new Set()} now={NOW} />
        </RegistryContext.Provider>,
      );

      await expect.element(screen.getByText("Gemini 5-hour")).toBeVisible();
      await expect.element(screen.getByTestId("antigravity-local-5h")).toBeVisible();
      await expect.element(screen.getByTestId("antigravity-local-7d")).toBeVisible();
      await expect.element(screen.getByRole("button", { name: "Set thresholds" })).toBeVisible();
      // Local 5h/7d status stays environment-wide (`input: {}`), decoupled from officialQuotaInstanceId.
      expect(mocks.statusQueryTargets).toContainEqual({
        environmentId: ENV_ID,
        input: {},
      });
      await expect.element(screen.getByTestId("antigravity-official-quota")).toBeVisible();
      const checkBtn = screen.getByTestId("antigravity-check-official-btn");
      await expect.element(checkBtn).toBeVisible();
      await userEvent.click(checkBtn);
      expect(mocks.checkOfficialQuota).toHaveBeenCalledTimes(1);
      expect(mocks.checkOfficialQuota).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { instanceId: agAlphaId },
      });
    }

    // 2. Reverse: target `ag_alpha` has live windows while `ag_zebra` has probeFailed ->
    //    deduplication hides the duplicate manual quota panel for `ag_alpha`, and local status
    //    remains environment-wide (`input: {}`) with no redundant per-instance status query.
    const registry = createHarness({
      status: makeStatus(),
      presentations: new Map([
        [
          ENV_ID,
          {
            entry: { target: { label: "Local" } },
            serverConfig: {
              providers: [
                makeProvider("antigravity", {
                  instanceId: agAlphaId,
                  displayName: "Alpha",
                  version: "1.5.22",
                  auth: { status: "authenticated", email: "alpha@example.com" },
                  usageLimits: {
                    checkedAt: "2026-11-30T10:00:00.000Z",
                    windows: [
                      {
                        id: "gemini-5h",
                        kind: "session",
                        label: "Gemini 5-hour",
                        usedPercent: 20,
                        resetsAt: "2026-11-30T14:00:00.000Z",
                      },
                    ],
                  },
                }),
                makeProvider("antigravity", {
                  instanceId: agZebraId,
                  displayName: "Zebra",
                  auth: { status: "authenticated", email: "zebra@example.com" },
                  usageLimits: {
                    checkedAt: "2026-11-30T10:00:00.000Z",
                    windows: [],
                    unavailable: {
                      reason: "probeFailed",
                      message: "agy usage timed out",
                    },
                  },
                }),
              ],
            },
          },
        ],
      ]),
    });

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection selectedEnvironmentIds={null} hiddenProviders={new Set()} now={NOW} />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByText("Gemini 5-hour")).toBeVisible();
    await expect.element(screen.getByTestId("antigravity-official-quota")).not.toBeInTheDocument();
    await expect
      .element(screen.getByTestId("antigravity-check-official-btn"))
      .not.toBeInTheDocument();
    await expect.element(screen.getByTestId("antigravity-local-usage")).toBeVisible();
    expect(mocks.statusQueryTargets).toContainEqual({
      environmentId: ENV_ID,
      input: {},
    });
    expect(mocks.statusQueryTargets.some((target) => target.input.instanceId !== undefined)).toBe(
      false,
    );
  });

  it("isolates scoped official status loading and read errors from environment-wide status and retries by target instanceId", async () => {
    const agAlphaId = ProviderInstanceId.make("ag_alpha");
    const agZebraId = ProviderInstanceId.make("ag_zebra");
    const mixedPresentations = new Map([
      [
        ENV_ID,
        {
          entry: { target: { label: "Local" } },
          serverConfig: {
            providers: [
              makeProvider("antigravity", {
                instanceId: agAlphaId,
                displayName: "Alpha",
                auth: { status: "authenticated", email: "alpha@example.com" },
                usageLimits: {
                  checkedAt: "2026-11-30T10:00:00.000Z",
                  windows: [],
                  unavailable: {
                    reason: "probeFailed",
                    message: "agy usage timed out",
                  },
                },
              }),
              makeProvider("antigravity", {
                instanceId: agZebraId,
                displayName: "Zebra",
                version: "1.5.22",
                auth: { status: "authenticated", email: "zebra@example.com" },
                usageLimits: {
                  checkedAt: "2026-11-30T10:00:00.000Z",
                  windows: [
                    {
                      id: "gemini-5h",
                      kind: "session",
                      label: "Gemini 5-hour",
                      usedPercent: 15,
                      resetsAt: "2026-11-30T14:00:00.000Z",
                    },
                  ],
                },
              }),
            ],
          },
        },
      ],
    ]);

    // Scenario A: Environment-wide query returns Zebra available (`manualCheck.available: true`),
    // while target `ag_alpha` query is still initial/loading -> local 5h/7d renders, button stays disabled.
    {
      const registry = createHarness({
        status: makeStatus({
          manualCheck: {
            available: true,
            mode: "cli-print-usage",
            executablePath: "/usr/local/bin/agy",
            version: "1.5.22",
            interactiveCommand: 'agy --profile zebra -p "/usage"',
            reason: null,
          },
        }),
        statusByInstance: new Map([[agAlphaId, AsyncResult.initial()]]),
        presentations: mixedPresentations,
      });

      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <UsageLimitsSection selectedEnvironmentIds={null} hiddenProviders={new Set()} now={NOW} />
        </RegistryContext.Provider>,
      );

      await expect.element(screen.getByTestId("antigravity-local-5h")).toBeVisible();
      await expect.element(screen.getByTestId("antigravity-local-7d")).toBeVisible();
      await expect.element(screen.getByTestId("antigravity-official-loading")).toBeInTheDocument();
      await expect.element(screen.getByTestId("antigravity-check-official-btn")).toBeDisabled();
      expect(mocks.checkOfficialQuota).not.toHaveBeenCalled();
    }

    // Scenario B: Environment-wide query returns Zebra unavailable with Zebra-only reason & fallback command,
    // while target `ag_alpha` query fails -> shows Alpha read error + Retry button, never Zebra's reason/command,
    // and clicking Retry refreshes strictly `{ instanceId: ag_alpha }`.
    const refreshSpy = vi.spyOn(appAtomRegistry, "refresh").mockImplementation(() => undefined);
    try {
      const registry = createHarness({
        status: makeStatus({
          manualCheck: {
            available: false,
            mode: "interactive-terminal",
            executablePath: null,
            version: null,
            interactiveCommand: 'agy --profile zebra-only -p "/usage"',
            reason: "Zebra-only CLI unavailable reason",
          },
        }),
        statusByInstance: new Map([
          [agAlphaId, AsyncResult.fail(new Error("Alpha status failed"))],
        ]),
        presentations: mixedPresentations,
      });
      const alphaAtom = mocks.statusAtomByInstance.get(agAlphaId);

      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <UsageLimitsSection selectedEnvironmentIds={null} hiddenProviders={new Set()} now={NOW} />
        </RegistryContext.Provider>,
      );

      await expect.element(screen.getByTestId("antigravity-local-5h")).toBeVisible();
      await expect.element(screen.getByTestId("antigravity-check-official-btn")).toBeDisabled();
      await expect.element(screen.getByTestId("antigravity-official-error")).toBeVisible();
      await expect.element(screen.getByText("Could not load Antigravity usage.")).toBeVisible();
      await expect
        .element(screen.getByText("Zebra-only CLI unavailable reason"))
        .not.toBeInTheDocument();
      await expect
        .element(screen.getByText('agy --profile zebra-only -p "/usage"'))
        .not.toBeInTheDocument();

      mocks.statusQueryTargets.length = 0;
      await userEvent.click(screen.getByTestId("antigravity-official-retry-btn"));
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(refreshSpy).toHaveBeenCalledWith(alphaAtom);
      expect(mocks.statusQueryTargets).toContainEqual({
        environmentId: ENV_ID,
        input: { instanceId: agAlphaId },
      });
      expect(mocks.statusQueryTargets.some((target) => target.input.instanceId === undefined)).toBe(
        false,
      );
    } finally {
      refreshSpy.mockRestore();
    }
  });

  it("renders native Antigravity usage windows grouped by model family (Gemini before Claude/GPT) in UsageLimitsSection", async () => {
    const registry = createHarness({
      status: makeStatus(),
      presentations: new Map([
        [
          ENV_ID,
          {
            entry: { target: { label: "Local" } },
            serverConfig: {
              providers: [
                makeProvider("antigravity", {
                  version: "1.5.22",
                  auth: { status: "authenticated", email: "user@example.com" },
                  usageLimits: {
                    checkedAt: "2026-11-30T10:00:00.000Z",
                    windows: [
                      {
                        id: "gemini-weekly",
                        kind: "weekly",
                        label: "Gemini Models · Weekly",
                        usedPercent: 35,
                        windowDurationMins: 10_080,
                        resetsAt: "2026-12-07T10:00:00.000Z",
                      },
                      {
                        id: "3p-5h",
                        kind: "session",
                        label: "Claude and GPT models · 5-hour",
                        usedPercent: 50,
                        windowDurationMins: 300,
                        resetsAt: "2026-11-30T14:00:00.000Z",
                      },
                      {
                        id: "gemini-5h",
                        kind: "session",
                        label: "Gemini Models · 5-hour",
                        usedPercent: 20,
                        windowDurationMins: 300,
                        resetsAt: "2026-11-30T14:00:00.000Z",
                      },
                      {
                        id: "3p-weekly",
                        kind: "weekly",
                        label: "Claude and GPT models · Weekly",
                        usedPercent: 75,
                        windowDurationMins: 10_080,
                        resetsAt: "2026-12-07T10:00:00.000Z",
                      },
                    ],
                  },
                }),
              ],
            },
          },
        ],
      ]),
    });

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection selectedEnvironmentIds={null} hiddenProviders={new Set()} now={NOW} />
      </RegistryContext.Provider>,
    );

    const labels = [
      "Gemini Models · 5-hour",
      "Gemini Models · Weekly",
      "Claude and GPT models · 5-hour",
      "Claude and GPT models · Weekly",
    ] as const;
    const elements = labels.map((label) => screen.getByText(label, { exact: true }).element());
    for (let index = 0; index < elements.length - 1; index += 1) {
      expect(
        elements[index]!.compareDocumentPosition(elements[index + 1]!) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).not.toBe(0);
    }
  });

  it("clears cached manual quota immediately when usageAccess is revoked or server returns lastManualQuota: null", async () => {
    const agId = ProviderInstanceId.make("antigravity");
    const makeSettings = (usageAccess: "allowed" | "denied"): ServerSettings =>
      ({
        providerInstances: {
          [agId]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            usageAccess,
          },
        },
      }) as unknown as ServerSettings;
    const okSnapshot: AntigravityOfficialQuotaSnapshot = {
      status: "ok",
      checkedAt: "2026-11-30T10:00:05.000Z",
      mode: "cli-print-usage",
      executablePath: "/usr/local/bin/agy",
      version: "1.5.22",
      description: "Live official quota",
      groups: [
        {
          name: "Gemini Pool",
          buckets: [
            {
              id: "gemini-5h",
              name: "Gemini 5h",
              window: "5h",
              remainingPercent: 82,
              resetTime: null,
            },
          ],
        },
      ],
      rawOutput: null,
      errorMessage: null,
      interactiveCommand: null,
    };

    const registry = createHarness({
      status: makeStatus({ lastManualQuota: null }),
      settings: makeSettings("allowed"),
    });
    mocks.checkOfficialQuota.mockResolvedValueOnce(AsyncResult.success(okSnapshot));

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <AntigravityUsageCard environmentId={ENV_ID} instanceId={agId} now={NOW} />
      </RegistryContext.Provider>,
    );

    await userEvent.click(screen.getByTestId("antigravity-check-official-btn"));
    await expect.element(screen.getByText("Gemini 5h")).toBeVisible();
    await expect.element(screen.getByText("82% left")).toBeVisible();

    // 1. Even while still allowed, a newer server status explicitly carrying lastManualQuota: null
    //    must clear the override rather than falling back to the cached manual snapshot.
    await act(async () => {
      registry.set(
        mocks.statusAtom!,
        AsyncResult.success(
          taggedStatus(makeStatus({ lastManualQuota: null }), makeSettings("allowed")),
        ),
      );
    });
    await expect.element(screen.getByText("Gemini 5h")).not.toBeInTheDocument();

    // Re-populate override via another manual check, then revoke usageAccess allowed -> denied.
    mocks.checkOfficialQuota.mockResolvedValueOnce(AsyncResult.success(okSnapshot));
    await userEvent.click(screen.getByTestId("antigravity-check-official-btn"));
    await expect.element(screen.getByText("Gemini 5h")).toBeVisible();

    await act(async () => {
      const deniedSettings = makeSettings("denied");
      registry.set(mocks.settingsAtom!, deniedSettings);
      registry.set(
        mocks.statusAtom!,
        AsyncResult.success(
          taggedStatus(
            makeStatus({
              lastManualQuota: null,
              manualCheck: {
                available: false,
                mode: "interactive-terminal",
                executablePath: null,
                version: null,
                interactiveCommand: null,
                reason: "Allow usage access for this Antigravity instance to check official quota.",
              },
            }),
            deniedSettings,
          ),
        ),
      );
    });

    await expect.element(screen.getByText("Gemini 5h")).not.toBeInTheDocument();
    await expect.element(screen.getByText("82% left")).not.toBeInTheDocument();
    await expect.element(screen.getByTestId("antigravity-check-official-btn")).toBeDisabled();
    await expect
      .element(
        screen.getByText(
          "Allow usage access for this Antigravity instance to check official quota.",
        ),
      )
      .toBeVisible();
  });

  it("discards an in-flight manual official quota response that resolves after usageAccess is revoked", async () => {
    const agId = ProviderInstanceId.make("antigravity");
    const makeSettings = (usageAccess: "allowed" | "denied"): ServerSettings =>
      ({
        providerInstances: {
          [agId]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            usageAccess,
          },
        },
      }) as unknown as ServerSettings;
    const staleSnapshot: AntigravityOfficialQuotaSnapshot = {
      status: "ok",
      checkedAt: "2026-11-30T10:00:10.000Z",
      mode: "cli-print-usage",
      executablePath: "/usr/local/bin/agy",
      version: "1.5.22",
      description: "Stale quota that must be dropped",
      groups: [
        {
          name: "Stale Pool",
          buckets: [
            {
              id: "stale-5h",
              name: "Stale 5h Bucket",
              window: "5h",
              remainingPercent: 91,
              resetTime: null,
            },
          ],
        },
      ],
      rawOutput: null,
      errorMessage: null,
      interactiveCommand: null,
    };

    let resolveInFlight!: (
      value: AsyncResult.AsyncResult<AntigravityOfficialQuotaSnapshot, unknown>,
    ) => void;
    const inFlightPromise = new Promise<
      AsyncResult.AsyncResult<AntigravityOfficialQuotaSnapshot, unknown>
    >((resolve) => {
      resolveInFlight = resolve;
    });

    const registry = createHarness({
      status: makeStatus({ lastManualQuota: null }),
      settings: makeSettings("allowed"),
    });
    mocks.checkOfficialQuota.mockReturnValueOnce(inFlightPromise);

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <AntigravityUsageCard environmentId={ENV_ID} instanceId={agId} now={NOW} />
      </RegistryContext.Provider>,
    );

    // Start manual check while allowed.
    await userEvent.click(screen.getByTestId("antigravity-check-official-btn"));
    expect(mocks.checkOfficialQuota).toHaveBeenCalledTimes(1);

    // Revoke usageAccess while the manual check is still in flight.
    await act(async () => {
      const deniedSettings = makeSettings("denied");
      registry.set(mocks.settingsAtom!, deniedSettings);
      registry.set(
        mocks.statusAtom!,
        AsyncResult.success(
          taggedStatus(
            makeStatus({
              lastManualQuota: null,
              manualCheck: {
                available: false,
                mode: "interactive-terminal",
                executablePath: null,
                version: null,
                interactiveCommand: null,
                reason: "Allow usage access for this Antigravity instance to check official quota.",
              },
            }),
            deniedSettings,
          ),
        ),
      );
    });

    // Now the pre-revocation in-flight check resolves with a successful snapshot.
    await act(async () => {
      resolveInFlight(AsyncResult.success(staleSnapshot));
      await inFlightPromise;
    });

    // Stale response must be dropped and never pollute the revoked card.
    await expect.element(screen.getByText("Stale 5h Bucket")).not.toBeInTheDocument();
    await expect.element(screen.getByText("91% left")).not.toBeInTheDocument();
    await expect.element(screen.getByTestId("antigravity-check-official-btn")).toBeDisabled();
  });

  it("drops cached local 5h/7d counts immediately when a single instance is revoked while refresh is pending", async () => {
    const agId = ProviderInstanceId.make("antigravity");
    const makeSettings = (usageAccess: "allowed" | "denied"): ServerSettings =>
      ({
        providerInstances: {
          [agId]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            usageAccess,
          },
        },
      }) as unknown as ServerSettings;
    const allowedStatus = makeStatus();
    const emptyRevokedStatus = makeStatus({
      rolling5h: {
        ...allowedStatus.rolling5h,
        totals: {
          uncachedInputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
        totalTokens: 0,
        calls: 0,
        sessions: 0,
        models: [],
      },
      rolling7d: {
        ...allowedStatus.rolling7d,
        totals: {
          uncachedInputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
        totalTokens: 0,
        calls: 0,
        sessions: 0,
        models: [],
      },
      lastManualQuota: null,
      manualCheck: {
        available: false,
        mode: "interactive-terminal",
        executablePath: null,
        version: null,
        interactiveCommand: null,
        reason: "Allow usage access for this Antigravity instance to check official quota.",
      },
    });

    const registry = createHarness({
      status: allowedStatus,
      settings: makeSettings("allowed"),
    });

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <AntigravityUsageCard environmentId={ENV_ID} instanceId={agId} now={NOW} />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByTestId("antigravity-local-5h")).toBeVisible();
    await expect.element(screen.getByText(formatTokens(9_000_000))).toBeVisible();
    await expect.element(screen.getByText("24 calls · 4 sessions")).toBeVisible();
    await expect.element(screen.getByText("140 calls · 19 sessions")).toBeVisible();

    // Revoke access while the read-only status refresh is still waiting with the stale value.
    const allowedSettings = makeSettings("allowed");
    const deniedSettings = makeSettings("denied");
    await act(async () => {
      registry.set(mocks.settingsAtom!, deniedSettings);
      registry.set(
        mocks.statusAtom!,
        AsyncResult.waiting(AsyncResult.success(taggedStatus(allowedStatus, allowedSettings))),
      );
    });

    await expect.element(screen.getByTestId("antigravity-local-5h")).not.toBeInTheDocument();
    await expect.element(screen.getByTestId("antigravity-local-7d")).not.toBeInTheDocument();
    await expect.element(screen.getByText(formatTokens(9_000_000))).not.toBeInTheDocument();
    await expect.element(screen.getByText("24 calls · 4 sessions")).not.toBeInTheDocument();
    await expect.element(screen.getByTestId("antigravity-check-official-btn")).toBeDisabled();

    // Once the revoked read-only status completes, render the clean zeroed state.
    await act(async () => {
      registry.set(
        mocks.statusAtom!,
        AsyncResult.success(taggedStatus(emptyRevokedStatus, deniedSettings)),
      );
    });

    await expect.element(screen.getByTestId("antigravity-local-5h")).toBeVisible();
    await expect.element(screen.getByText(formatTokens(9_000_000))).not.toBeInTheDocument();
    await expect.element(screen.getByText("24 calls · 4 sessions")).not.toBeInTheDocument();
    await expect
      .element(
        screen.getByText(
          "Allow usage access for this Antigravity instance to check official quota.",
        ),
      )
      .toBeVisible();
  });

  it("drops merged local 5h/7d counts immediately when one instance is revoked in a multi-instance environment until fresh A-only stats arrive", async () => {
    const agAlphaId = ProviderInstanceId.make("ag_alpha");
    const agBetaId = ProviderInstanceId.make("ag_beta");
    const makeMultiSettings = (betaAccess: "allowed" | "denied"): ServerSettings =>
      ({
        providerInstances: {
          [agAlphaId]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            usageAccess: "allowed",
          },
          [agBetaId]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            usageAccess: betaAccess,
          },
        },
      }) as unknown as ServerSettings;
    const base = makeStatus();
    const mergedABStatus = makeStatus({
      rolling5h: { ...base.rolling5h, totalTokens: 15_000_000, calls: 30, sessions: 5 },
      rolling7d: { ...base.rolling7d, totalTokens: 88_000_000, calls: 180, sessions: 22 },
    });
    const alphaOnlyStatus = makeStatus({
      rolling5h: { ...base.rolling5h, totalTokens: 4_000_000, calls: 10, sessions: 2 },
      rolling7d: { ...base.rolling7d, totalTokens: 19_000_000, calls: 50, sessions: 7 },
    });

    const registry = createHarness({
      status: mergedABStatus,
      statusByInstance: new Map([[agAlphaId, AsyncResult.success(alphaOnlyStatus)]]),
      settings: makeMultiSettings("allowed"),
      presentations: new Map([
        [
          ENV_ID,
          {
            entry: { target: { label: "Local" } },
            serverConfig: {
              providers: [
                makeProvider("antigravity", {
                  instanceId: agAlphaId,
                  displayName: "Alpha",
                }),
                makeProvider("antigravity", {
                  instanceId: agBetaId,
                  displayName: "Beta",
                }),
              ],
            },
          },
        ],
      ]),
    });

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <UsageLimitsSection selectedEnvironmentIds={null} hiddenProviders={new Set()} now={NOW} />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByTestId("antigravity-local-5h")).toBeVisible();
    await expect.element(screen.getByText(formatTokens(15_000_000))).toBeVisible();
    await expect.element(screen.getByText(formatTokens(88_000_000))).toBeVisible();
    await expect.element(screen.getByText("30 calls · 5 sessions")).toBeVisible();

    // Revoke Beta while Alpha remains allowed and the environment-wide refresh is in flight.
    const allowedMultiSettings = makeMultiSettings("allowed");
    const deniedBetaSettings = makeMultiSettings("denied");
    await act(async () => {
      registry.set(mocks.settingsAtom!, deniedBetaSettings);
      registry.set(
        mocks.statusAtom!,
        AsyncResult.waiting(
          AsyncResult.success(taggedStatus(mergedABStatus, allowedMultiSettings)),
        ),
      );
    });

    // Stale merged A+B counts must disappear immediately during the pending refresh.
    await expect.element(screen.getByTestId("antigravity-local-5h")).not.toBeInTheDocument();
    await expect.element(screen.getByTestId("antigravity-local-7d")).not.toBeInTheDocument();
    await expect.element(screen.getByText(formatTokens(15_000_000))).not.toBeInTheDocument();
    await expect.element(screen.getByText(formatTokens(88_000_000))).not.toBeInTheDocument();
    await expect.element(screen.getByText("30 calls · 5 sessions")).not.toBeInTheDocument();

    // Once the fresh A-only aggregate completes, only Alpha's counts appear.
    await act(async () => {
      registry.set(
        mocks.statusAtom!,
        AsyncResult.success(taggedStatus(alphaOnlyStatus, deniedBetaSettings)),
      );
    });

    await expect.element(screen.getByTestId("antigravity-local-5h")).toBeVisible();
    await expect.element(screen.getByTestId("antigravity-local-7d")).toBeVisible();
    await expect.element(screen.getByText(formatTokens(4_000_000))).toBeVisible();
    await expect.element(screen.getByText(formatTokens(19_000_000))).toBeVisible();
    await expect.element(screen.getByText("10 calls · 2 sessions")).toBeVisible();
    await expect.element(screen.getByText(formatTokens(15_000_000))).not.toBeInTheDocument();
    await expect.element(screen.getByText(formatTokens(88_000_000))).not.toBeInTheDocument();
  });

  it("hides stale local 5h/7d on first render after unmount -> revoke usageAccess -> remount while refresh is waiting", async () => {
    const agId = ProviderInstanceId.make("antigravity");
    const makeSettings = (usageAccess: "allowed" | "denied"): ServerSettings =>
      ({
        providerInstances: {
          [agId]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            usageAccess,
          },
        },
      }) as unknown as ServerSettings;
    const allowedSettings = makeSettings("allowed");
    const deniedSettings = makeSettings("denied");
    const allowedStatus = makeStatus();
    const emptyRevokedStatus = makeStatus({
      rolling5h: {
        ...allowedStatus.rolling5h,
        totals: {
          uncachedInputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
        totalTokens: 0,
        calls: 0,
        sessions: 0,
        models: [],
      },
      rolling7d: {
        ...allowedStatus.rolling7d,
        totals: {
          uncachedInputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
        totalTokens: 0,
        calls: 0,
        sessions: 0,
        models: [],
      },
      lastManualQuota: null,
      manualCheck: {
        available: false,
        mode: "interactive-terminal",
        executablePath: null,
        version: null,
        interactiveCommand: null,
        reason: "Allow usage access for this Antigravity instance to check official quota.",
      },
    });

    const registry = createHarness({
      status: allowedStatus,
      settings: allowedSettings,
    });

    // 1. Mount card under allowed settings and verify local 5h/7d renders.
    {
      await using firstMount = await render(
        <RegistryContext.Provider value={registry}>
          <AntigravityUsageCard environmentId={ENV_ID} instanceId={agId} now={NOW} />
        </RegistryContext.Provider>,
      );
      await expect.element(firstMount.getByTestId("antigravity-local-5h")).toBeVisible();
      await expect.element(firstMount.getByText(formatTokens(9_000_000))).toBeVisible();
      await expect.element(firstMount.getByText("24 calls · 4 sessions")).toBeVisible();
    }

    // 2. While card is unmounted (e.g. user went to Settings), revoke usageAccess;
    //    the atom retains the stale allowed-authKey snapshot in waiting state.
    registry.set(mocks.settingsAtom!, deniedSettings);
    registry.set(
      mocks.statusAtom!,
      AsyncResult.waiting(AsyncResult.success(taggedStatus(allowedStatus, allowedSettings))),
    );

    // 3. Remount card: first frame MUST NOT show stale 5h/7d counts because value.authKey !== currentAuthKey.
    await using remounted = await render(
      <RegistryContext.Provider value={registry}>
        <AntigravityUsageCard environmentId={ENV_ID} instanceId={agId} now={NOW} />
      </RegistryContext.Provider>,
    );

    await expect.element(remounted.getByTestId("antigravity-local-5h")).not.toBeInTheDocument();
    await expect.element(remounted.getByTestId("antigravity-local-7d")).not.toBeInTheDocument();
    await expect.element(remounted.getByText(formatTokens(9_000_000))).not.toBeInTheDocument();
    await expect.element(remounted.getByText("24 calls · 4 sessions")).not.toBeInTheDocument();
    await expect.element(remounted.getByTestId("antigravity-check-official-btn")).toBeDisabled();

    // 4. Once the refetch under deniedSettings completes with matching authKey, render clean state.
    await act(async () => {
      registry.set(
        mocks.statusAtom!,
        AsyncResult.success(taggedStatus(emptyRevokedStatus, deniedSettings)),
      );
    });

    await expect.element(remounted.getByTestId("antigravity-local-5h")).toBeVisible();
    await expect.element(remounted.getByText(formatTokens(9_000_000))).not.toBeInTheDocument();
    await expect.element(remounted.getByText("24 calls · 4 sessions")).not.toBeInTheDocument();
    await expect
      .element(
        remounted.getByText(
          "Allow usage access for this Antigravity instance to check official quota.",
        ),
      )
      .toBeVisible();
  });

  it("hides stale local 5h/7d on first render after unmount -> allowed -> denied -> allowed (revocation generation bump) -> remount while refresh is waiting", async () => {
    const agId = ProviderInstanceId.make("antigravity");
    const allowedSettings = {
      providerInstances: {
        [agId]: {
          driver: ProviderDriverKind.make("antigravity"),
          enabled: true,
          usageAccess: "allowed",
        },
      },
    } as unknown as ServerSettings;
    const base = makeStatus();
    const oldStatus = makeStatus({
      rolling5h: {
        ...base.rolling5h,
        totalTokens: 1_200,
        calls: 3,
        sessions: 2,
      },
      rolling7d: {
        ...base.rolling7d,
        totalTokens: 8_400,
        calls: 12,
        sessions: 4,
      },
    });
    const freshStatus = makeStatus({
      rolling5h: {
        ...base.rolling5h,
        totalTokens: 450,
        calls: 2,
        sessions: 2,
      },
      rolling7d: {
        ...base.rolling7d,
        totalTokens: 900,
        calls: 5,
        sessions: 3,
      },
    });

    const registry = createHarness({
      status: oldStatus,
      settings: allowedSettings,
      revocationGeneration: 0,
    });

    // 1. Mount card under allowed (gen = 0) and verify old local 5h/7d renders.
    {
      await using firstMount = await render(
        <RegistryContext.Provider value={registry}>
          <AntigravityUsageCard environmentId={ENV_ID} instanceId={agId} now={NOW} />
        </RegistryContext.Provider>,
      );
      await expect.element(firstMount.getByTestId("antigravity-local-5h")).toBeVisible();
      await expect.element(firstMount.getByTestId("antigravity-local-7d")).toBeVisible();
      await expect.element(firstMount.getByText(formatTokens(1_200))).toBeVisible();
      await expect.element(firstMount.getByText(formatTokens(8_400))).toBeVisible();
      await expect.element(firstMount.getByText("3 calls · 2 sessions")).toBeVisible();
      await expect.element(firstMount.getByText("12 calls · 4 sessions")).toBeVisible();
    }

    // 2. While card is unmounted, perform allowed -> denied -> allowed: final settings remain
    //    `allowed`, usageAccessRevocationGeneration increments 0 -> 1, and the query atom is
    //    waiting while retaining the gen=0 stale snapshot.
    registry.set(mocks.revocationGenerationAtom!, 1);
    registry.set(mocks.settingsAtom!, allowedSettings);
    registry.set(
      mocks.statusAtom!,
      AsyncResult.waiting(AsyncResult.success(taggedStatus(oldStatus, allowedSettings, null, 0))),
    );

    // 3. Remount card: first frame MUST NOT show stale gen=0 5h/7d counts (gen0 !== gen1).
    await using remounted = await render(
      <RegistryContext.Provider value={registry}>
        <AntigravityUsageCard environmentId={ENV_ID} instanceId={agId} now={NOW} />
      </RegistryContext.Provider>,
    );

    await expect.element(remounted.getByTestId("antigravity-local-5h")).not.toBeInTheDocument();
    await expect.element(remounted.getByTestId("antigravity-local-7d")).not.toBeInTheDocument();
    await expect.element(remounted.getByText(formatTokens(1_200))).not.toBeInTheDocument();
    await expect.element(remounted.getByText(formatTokens(8_400))).not.toBeInTheDocument();
    await expect.element(remounted.getByText("3 calls · 2 sessions")).not.toBeInTheDocument();
    await expect.element(remounted.getByText("12 calls · 4 sessions")).not.toBeInTheDocument();
    await expect.element(remounted.getByTestId("antigravity-check-official-btn")).toBeDisabled();

    // 4. Once the refetch completes tagged with gen=1, fresh local 5h/7d counts render cleanly.
    await act(async () => {
      registry.set(
        mocks.statusAtom!,
        AsyncResult.success(taggedStatus(freshStatus, allowedSettings, null, 1)),
      );
    });

    await expect.element(remounted.getByTestId("antigravity-local-5h")).toBeVisible();
    await expect.element(remounted.getByTestId("antigravity-local-7d")).toBeVisible();
    await expect.element(remounted.getByText(formatTokens(450))).toBeVisible();
    await expect.element(remounted.getByText(formatTokens(900))).toBeVisible();
    await expect.element(remounted.getByText("2 calls · 2 sessions")).toBeVisible();
    await expect.element(remounted.getByText("5 calls · 3 sessions")).toBeVisible();
    await expect.element(remounted.getByText(formatTokens(1_200))).not.toBeInTheDocument();
    await expect.element(remounted.getByText(formatTokens(8_400))).not.toBeInTheDocument();
    await expect.element(remounted.getByTestId("antigravity-check-official-btn")).toBeEnabled();
  });
});
