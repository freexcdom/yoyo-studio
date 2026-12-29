import "../../index.css";

import {
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ComputeMode,
  type ComputeModeProfiles,
  type ManagedPolicySummary,
  type ServerProvider,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { render } from "../../../test/render";
import { pendingScopedWritesAtom } from "../settings/scopedSettings";
import { TooltipProvider } from "../ui/tooltip";

const SAMPLE_PROVIDERS = [
  {
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
    displayName: "Antigravity",
    enabled: true,
    availability: "ready",
    models: [
      {
        slug: "gemini-4-neon",
        name: "Gemini 4 Neon",
        capabilities: {
          optionDescriptors: [
            {
              id: "thought_level",
              label: "Thought level",
              type: "select",
              role: "reasoning",
              options: [
                { id: "medium", label: "Medium" },
                { id: "high", label: "High", isDefault: true },
                { id: "xhigh", label: "Extra High" },
              ],
            },
          ],
        },
      },
      {
        slug: "gemini-helium",
        name: "Gemini Helium",
        capabilities: {
          optionDescriptors: [
            {
              id: "thought_level",
              label: "Thought level",
              type: "select",
              role: "reasoning",
              options: [
                { id: "low", label: "Low" },
                { id: "high", label: "High", isDefault: true },
                { id: "xhigh", label: "Extra High" },
              ],
            },
          ],
        },
      },
      {
        slug: "gemini-with-default",
        name: "Gemini With Default",
        capabilities: {
          optionDescriptors: [
            {
              id: "thought_level",
              label: "Thought level",
              type: "select",
              role: "reasoning",
              options: [
                { id: "default", label: "Default", isDefault: true },
                { id: "high", label: "High" },
              ],
            },
          ],
        },
      },
    ],
  },
] as unknown as ReadonlyArray<ServerProvider>;

const REMOTE_PROVIDERS = [
  {
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
    displayName: "Antigravity",
    enabled: true,
    availability: "ready",
    models: [
      {
        slug: "gemini-helium",
        name: "Gemini Helium",
        capabilities: {
          optionDescriptors: [
            {
              id: "thought_level",
              label: "Thought level",
              type: "select",
              role: "reasoning",
              options: [
                { id: "high", label: "High", isDefault: true },
                { id: "xhigh", label: "Extra High" },
              ],
            },
          ],
        },
      },
    ],
  },
] as unknown as ReadonlyArray<ServerProvider>;

const REMOTE_NO_EFFORT_PROVIDERS = [
  {
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
    displayName: "Antigravity",
    enabled: true,
    availability: "ready",
    models: [
      {
        slug: "gemini-helium",
        name: "Gemini Helium",
        capabilities: {
          optionDescriptors: [],
        },
      },
    ],
  },
] as unknown as ReadonlyArray<ServerProvider>;

const state = vi.hoisted(() => ({
  scopeKind: "environment" as "environment" | "project" | "all",
  computeMode: "google_only" as ComputeMode,
  computeModeProfiles: {} as ComputeModeProfiles,
  projectSettingsOverrides: {} as Record<string, Record<string, unknown>>,
  managedPolicy: undefined as ManagedPolicySummary | undefined,
  includeRemoteEnv: false,
  remoteMode: "declared" as "declared" | "empty_descriptors",
  updateSettings: vi.fn(),
  clearScopedSettings: vi.fn(),
}));

const ENV_ID = EnvironmentId.make("env-settings");
const REMOTE_ENV_ID = EnvironmentId.make("env-remote");
const REMOTE_NO_EFFORT_ENV_ID = EnvironmentId.make("env-remote-no-effort");
const PROJECT_ID = ProjectId.make("project-settings");

vi.mock(import("~/state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original()),
    providersByEnvironmentIgnoringCheckedAtAtom: Atom.make(
      (): ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>> =>
        new Map([
          [ENV_ID, SAMPLE_PROVIDERS],
          [REMOTE_ENV_ID, REMOTE_PROVIDERS],
          [REMOTE_NO_EFFORT_ENV_ID, REMOTE_NO_EFFORT_PROVIDERS],
        ]),
    ) as never,
  };
});

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set([ENV_ID, REMOTE_ENV_ID, REMOTE_NO_EFFORT_ENV_ID]),
}));

vi.mock(import("~/components/settings/SettingsScopeContext"), async (original) => {
  const actual = await original();
  const buildContext = () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      computeMode: state.computeMode,
      computeModeProfiles: state.computeModeProfiles,
      projectSettingsOverrides: state.projectSettingsOverrides,
    };
    const env = {
      environmentId: ENV_ID,
      label: "Local",
      displayUrl: null,
      connection: { phase: "connected" as const, error: null, traceId: null },
      serverConfig: {
        environment: {
          platform: { os: "windows" as const, arch: "x64" as const },
        },
        ...(state.managedPolicy ? { managedPolicy: state.managedPolicy } : {}),
        settings,
      },
    };
    const remoteEnv = {
      ...env,
      environmentId:
        state.remoteMode === "empty_descriptors" ? REMOTE_NO_EFFORT_ENV_ID : REMOTE_ENV_ID,
      label: "Remote",
    };
    const connected = state.includeRemoteEnv ? [env, remoteEnv] : [env];
    return {
      scope:
        state.scopeKind === "project"
          ? {
              kind: "project" as const,
              projectKey: "demo",
              label: "Demo",
              environmentIds: [ENV_ID],
              members: [
                {
                  environmentId: ENV_ID,
                  id: PROJECT_ID,
                  workspaceRoot: "/repo/demo",
                  physicalProjectKey: `${ENV_ID}:/repo/demo`,
                },
              ],
            }
          : state.scopeKind === "all"
            ? {
                kind: "all" as const,
                environmentIds: connected.map((item) => item.environmentId),
                label: "All environments",
                members: [],
              }
            : {
                kind: "environment" as const,
                environmentIds: [ENV_ID],
                label: "Local",
                members: [],
              },
      groups: [],
      search: {},
      environments: connected,
      connectedEnvironments: connected,
      environment: env,
      targets: connected.map((item) => ({
        environmentId: item.environmentId,
        label: item.label,
        projectId: state.scopeKind === "project" ? PROJECT_ID : null,
        settings,
        sources: {
          computeMode:
            state.scopeKind === "project" &&
            state.projectSettingsOverrides[PROJECT_ID]?.computeMode !== undefined
              ? ("project" as const)
              : ("environment" as const),
        },
      })),
      target: {
        environmentId: ENV_ID,
        label: "Local",
        projectId: state.scopeKind === "project" ? PROJECT_ID : null,
        settings,
        sources: {
          computeMode:
            state.scopeKind === "project" &&
            state.projectSettingsOverrides[PROJECT_ID]?.computeMode !== undefined
              ? ("project" as const)
              : ("environment" as const),
        },
      },
      singleEnvironment: false,
      deviceOnly: false,
      selectScope: vi.fn(),
    };
  };
  return {
    ...actual,
    useOptionalSettingsScope: (() => buildContext()) as never,
    useSettingsScope: (() => buildContext()) as never,
  };
});

vi.mock(import("~/components/settings/useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => ({
    ...DEFAULT_UNIFIED_SETTINGS,
    computeMode: state.computeMode,
    computeModeProfiles: state.computeModeProfiles,
  })) as never,
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => state.updateSettings,
  useClearScopedSettings: () => state.clearScopedSettings,
  useClearProjectOverrides: () => vi.fn(),
}));

import { ComputeModeSettingsRow } from "./ComputeModeControls";

it("allows customizing model and effort under both environment and project scopes", async () => {
  state.updateSettings.mockReset();
  state.clearScopedSettings.mockReset();
  state.computeMode = "google_only";
  state.computeModeProfiles = {};
  state.projectSettingsOverrides = {};
  state.scopeKind = "environment";

  await using screen = await render(
    <AppAtomRegistryProvider>
      <TooltipProvider>
        <ComputeModeSettingsRow />
      </TooltipProvider>
    </AppAtomRegistryProvider>,
    { router: false },
  );

  const resetButton = page.getByRole("button", { name: "Reset compute mode to default" });
  await expect.element(resetButton).toBeVisible();
  await resetButton.click();
  expect(state.updateSettings).toHaveBeenCalledWith({ computeMode: "mixed" });

  state.updateSettings.mockReset();
  await page.getByTestId("settings-compute-mode-profile-review-effort").click();
  await page.getByRole("option", { name: "Extra High" }).click();
  expect(state.updateSettings).toHaveBeenCalledWith(
    {
      computeModeProfiles: {
        google_only: expect.objectContaining({
          review: {
            providerInstanceId: "antigravity",
            model: "gemini-helium",
            effort: "xhigh",
          },
        }),
      },
    },
    expect.objectContaining({ onFailed: expect.any(Function) }),
  );

  state.updateSettings.mockReset();
  state.computeModeProfiles = {
    google_only: {
      primary: { providerInstanceId: "antigravity", model: "gemini-4-neon", effort: "xhigh" },
      engineering: null,
      review: { providerInstanceId: "antigravity", model: "gemini-helium", effort: "xhigh" },
    },
  };
  await screen.rerender(
    <AppAtomRegistryProvider>
      <TooltipProvider>
        <ComputeModeSettingsRow />
      </TooltipProvider>
    </AppAtomRegistryProvider>,
  );

  await expect.element(page.getByTestId("settings-compute-mode-profile-reset")).toBeVisible();
  await resetButton.click();
  expect(state.updateSettings).toHaveBeenCalledWith({
    computeMode: "mixed",
    computeModeProfiles: { google_only: null },
  });

  // Locking only `computeModeProfiles.mixed` keeps mode switching and `google_only` editing unlocked,
  // while locking only the `mixed` profile editor and excluding `mixed` from row reset.
  state.updateSettings.mockReset();
  state.managedPolicy = {
    organization: "Example Corp",
    lockedSettings: ["computeModeProfiles.mixed"],
    limits: {},
  };
  state.computeMode = "mixed";
  state.computeModeProfiles = {
    mixed: {
      primary: { providerInstanceId: "antigravity", model: "gemini-4-neon", effort: "high" },
      engineering: null,
      review: { providerInstanceId: "antigravity", model: "gemini-helium", effort: "high" },
    },
    google_only: {
      primary: { providerInstanceId: "antigravity", model: "gemini-4-neon", effort: "xhigh" },
      engineering: null,
      review: { providerInstanceId: "antigravity", model: "gemini-helium", effort: "xhigh" },
    },
  };
  await screen.rerender(
    <AppAtomRegistryProvider>
      <TooltipProvider>
        <ComputeModeSettingsRow />
      </TooltipProvider>
    </AppAtomRegistryProvider>,
  );

  await expect.element(page.getByTestId("settings-compute-mode-google_only")).toBeEnabled();
  await expect
    .element(page.getByTestId("settings-compute-mode-profile-managed-note"))
    .toBeVisible();
  await expect
    .element(page.getByTestId("settings-compute-mode-profile-review-model"))
    .toBeDisabled();
  await expect
    .element(page.getByTestId("settings-compute-mode-profile-reset"))
    .not.toBeInTheDocument();
  await resetButton.click();
  expect(state.updateSettings).toHaveBeenCalledWith({
    computeModeProfiles: { google_only: null },
  });

  // Switching to unlocked `google_only` re-enables the profile editor cleanly.
  state.updateSettings.mockReset();
  state.computeMode = "google_only";
  await screen.rerender(
    <AppAtomRegistryProvider>
      <TooltipProvider>
        <ComputeModeSettingsRow />
      </TooltipProvider>
    </AppAtomRegistryProvider>,
  );
  await expect
    .element(page.getByTestId("settings-compute-mode-profile-managed-note"))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByTestId("settings-compute-mode-profile-review-effort"))
    .toBeEnabled();

  state.updateSettings.mockReset();
  state.managedPolicy = undefined;
  state.scopeKind = "project";
  state.projectSettingsOverrides = {
    [PROJECT_ID]: {
      computeMode: "google_only",
      computeModeProfiles: {
        google_only: {
          review: { providerInstanceId: "antigravity", model: "gemini-helium", effort: "xhigh" },
        },
      },
    },
  };
  await screen.rerender(
    <AppAtomRegistryProvider>
      <TooltipProvider>
        <ComputeModeSettingsRow />
      </TooltipProvider>
    </AppAtomRegistryProvider>,
  );

  // Under project scope, both the mode selector and model editor remain interactive,
  // and resetting the project's model pairing displays "Reset to global".
  await expect.element(page.getByTestId("settings-compute-mode-codex_only")).toBeEnabled();
  await expect
    .element(page.getByTestId("settings-compute-mode-profile-review-effort"))
    .toBeEnabled();
  const projectProfileReset = page.getByTestId("settings-compute-mode-profile-reset");
  await expect.element(projectProfileReset).toBeVisible();
  await expect.element(projectProfileReset).toHaveTextContent("Reset to global");
  await projectProfileReset.click();
  expect(state.updateSettings).toHaveBeenCalledWith(
    { computeModeProfiles: { google_only: null } },
    expect.objectContaining({ onFailed: expect.any(Function) }),
  );

  // When a managed policy locks a profile mode (e.g. `computeModeProfiles.mixed`), resetting the
  // project compute mode row must only clear `computeMode` so stored profile data is preserved.
  state.clearScopedSettings.mockReset();
  state.managedPolicy = {
    organization: "Example Corp",
    lockedSettings: ["computeModeProfiles.mixed"],
    limits: {},
  };
  await screen.rerender(
    <AppAtomRegistryProvider>
      <TooltipProvider>
        <ComputeModeSettingsRow />
      </TooltipProvider>
    </AppAtomRegistryProvider>,
  );
  await page.getByRole("button", { name: "Reset Global compute mode to default" }).click();
  expect(state.clearScopedSettings).toHaveBeenCalledWith(["computeMode"]);
});

it("keeps pending slot edits as base across consecutive writes, rolls back on failure, and distinguishes omitted default effort from Low", async () => {
  state.updateSettings.mockReset();
  state.managedPolicy = undefined;
  state.scopeKind = "environment";
  state.computeMode = "google_only";
  // Primary starts at Neon + xhigh; first save stays unresolved while user immediately picks High.
  state.computeModeProfiles = {};

  await using screen = await render(
    <AppAtomRegistryProvider>
      <TooltipProvider>
        <ComputeModeSettingsRow />
      </TooltipProvider>
    </AppAtomRegistryProvider>,
    { router: false },
  );

  await page.getByTestId("settings-compute-mode-profile-primary-model").click();
  await page.getByRole("option", { name: "Gemini Helium (Antigravity)" }).click();
  expect(state.updateSettings).toHaveBeenNthCalledWith(
    1,
    {
      computeModeProfiles: {
        google_only: {
          primary: {
            providerInstanceId: "antigravity",
            model: "gemini-helium",
            effort: "xhigh",
          },
        },
      },
    },
    expect.objectContaining({ onFailed: expect.any(Function) }),
  );

  // Save #1 has not settled yet (state.computeModeProfiles is still {}), yet picking High must send
  // Helium + high instead of overwriting back to stale Neon + high.
  await page.getByTestId("settings-compute-mode-profile-primary-effort").click();
  await page.getByRole("option", { name: "High", exact: true }).click();
  expect(state.updateSettings).toHaveBeenNthCalledWith(
    2,
    {
      computeModeProfiles: {
        google_only: {
          primary: {
            providerInstanceId: "antigravity",
            model: "gemini-helium",
            effort: "high",
          },
        },
      },
    },
    expect.objectContaining({ onFailed: expect.any(Function) }),
  );

  // If the pending write fails, invoking onFailed rolls the optimistic overlay back to persisted Neon.
  const secondOptions = state.updateSettings.mock.calls[1]?.[1] as
    | { readonly onFailed?: () => void }
    | undefined;
  secondOptions?.onFailed?.();
  await expect
    .element(page.getByTestId("settings-compute-mode-profile-primary-model"))
    .toHaveTextContent("Gemini 4 Neon (Antigravity)");

  // Omitted `effort` on a model whose options start with Low (default High) must display "Default"
  // and allow explicitly selecting "Low" (and switching back to "Default").
  state.updateSettings.mockReset();
  state.computeModeProfiles = {
    google_only: {
      primary: { providerInstanceId: "antigravity", model: "gemini-helium" },
    },
  };
  await screen.rerender(
    <AppAtomRegistryProvider>
      <TooltipProvider>
        <ComputeModeSettingsRow />
      </TooltipProvider>
    </AppAtomRegistryProvider>,
  );

  const primaryEffortTrigger = page.getByTestId("settings-compute-mode-profile-primary-effort");
  await expect.element(primaryEffortTrigger).toHaveTextContent("Default");

  await primaryEffortTrigger.click();
  await page.getByRole("option", { name: "Low", exact: true }).click();
  expect(state.updateSettings).toHaveBeenNthCalledWith(
    1,
    {
      computeModeProfiles: {
        google_only: {
          primary: {
            providerInstanceId: "antigravity",
            model: "gemini-helium",
            effort: "low",
          },
        },
      },
    },
    expect.objectContaining({ onFailed: expect.any(Function) }),
  );

  await primaryEffortTrigger.click();
  await page.getByRole("option", { name: "Default", exact: true }).click();
  expect(state.updateSettings).toHaveBeenNthCalledWith(
    2,
    {
      computeModeProfiles: {
        google_only: {
          primary: {
            providerInstanceId: "antigravity",
            model: "gemini-helium",
          },
        },
      },
    },
    expect.objectContaining({ onFailed: expect.any(Function) }),
  );

  // While a per-mode reset is still in flight in pendingScopedWritesAtom, global row reset and
  // mode controls stay disabled so a concurrent global reset cannot omit google_only.
  state.updateSettings.mockReset();
  const pendingSave = {};
  appAtomRegistry.set(pendingScopedWritesAtom, [
    {
      save: pendingSave,
      environmentId: ENV_ID,
      patch: { computeModeProfiles: { google_only: null } },
    },
  ]);
  try {
    const globalReset = page.getByRole("button", { name: "Reset compute mode to default" });
    await expect.element(globalReset).toBeDisabled();
    await expect.element(page.getByTestId("settings-compute-mode-mixed")).toBeDisabled();
    await expect.element(primaryEffortTrigger).toBeDisabled();
  } finally {
    appAtomRegistry.set(pendingScopedWritesAtom, []);
  }
  const globalResetAfterSettle = page.getByRole("button", {
    name: "Reset compute mode to default",
  });
  await expect.element(globalResetAfterSettle).toBeEnabled();
  await globalResetAfterSettle.click();
  expect(state.updateSettings).toHaveBeenCalledWith({
    computeMode: "mixed",
    computeModeProfiles: { google_only: null },
  });
});

it("intersects models and efforts across connected environments in global scope and restores full catalog in single-environment scope", async () => {
  state.updateSettings.mockReset();
  state.managedPolicy = undefined;
  state.computeMode = "google_only";
  state.computeModeProfiles = {};
  state.scopeKind = "all";
  state.includeRemoteEnv = true;

  await using screen = await render(
    <AppAtomRegistryProvider>
      <TooltipProvider>
        <ComputeModeSettingsRow />
      </TooltipProvider>
    </AppAtomRegistryProvider>,
    { router: false },
  );

  // Local has Neon + Helium (low/high/xhigh), Remote has only Helium (high/xhigh).
  // Under global scope, review model only offers shared Helium (not Local-only Neon), and review
  // effort only offers shared High/Extra High (not Local-only Low).
  await page.getByTestId("settings-compute-mode-profile-review-model").click();
  await expect
    .element(page.getByRole("option", { name: "Gemini Helium (Antigravity)" }))
    .toBeVisible();
  await expect
    .element(page.getByRole("option", { name: "Gemini 4 Neon (Antigravity)" }))
    .not.toBeInTheDocument();
  await page.getByRole("option", { name: "Gemini Helium (Antigravity)" }).click();

  await page.getByTestId("settings-compute-mode-profile-review-effort").click();
  await expect.element(page.getByRole("option", { name: "High", exact: true })).toBeVisible();
  await expect.element(page.getByRole("option", { name: "Extra High", exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("option", { name: "Low", exact: true }))
    .not.toBeInTheDocument();
  await page.getByRole("option", { name: "Extra High", exact: true }).click();

  // Primary currently holds non-shared default Neon, so its effort picker is disabled in global scope.
  await expect
    .element(page.getByTestId("settings-compute-mode-profile-primary-effort"))
    .toBeDisabled();

  // Switching to single-environment Local scope restores Local-only Neon and Low effort.
  state.scopeKind = "environment";
  state.includeRemoteEnv = false;
  await screen.rerender(
    <AppAtomRegistryProvider>
      <TooltipProvider>
        <ComputeModeSettingsRow />
      </TooltipProvider>
    </AppAtomRegistryProvider>,
  );
  await expect
    .element(page.getByTestId("settings-compute-mode-profile-primary-effort"))
    .toBeEnabled();
  await page.getByTestId("settings-compute-mode-profile-review-effort").click();
  await expect.element(page.getByRole("option", { name: "Low", exact: true })).toBeVisible();
});

it("omits explicit effort in global scope when a target environment leaves optionDescriptors empty", async () => {
  state.updateSettings.mockReset();
  state.managedPolicy = undefined;
  state.computeMode = "google_only";
  state.computeModeProfiles = {};
  state.scopeKind = "all";
  state.includeRemoteEnv = true;
  state.remoteMode = "empty_descriptors";

  await using screen = await render(
    <AppAtomRegistryProvider>
      <TooltipProvider>
        <ComputeModeSettingsRow />
      </TooltipProvider>
    </AppAtomRegistryProvider>,
    { router: false },
  );

  // Switching primary to shared Helium saves with omitted (default) effort because Remote has
  // empty optionDescriptors (no shared explicitly-declared effort levels).
  await page.getByTestId("settings-compute-mode-profile-primary-model").click();
  await page.getByRole("option", { name: "Gemini Helium (Antigravity)" }).click();
  expect(state.updateSettings).toHaveBeenLastCalledWith(
    {
      computeModeProfiles: {
        google_only: {
          primary: {
            providerInstanceId: "antigravity",
            model: "gemini-helium",
          },
        },
      },
    },
    expect.objectContaining({ onFailed: expect.any(Function) }),
  );
  await expect
    .element(page.getByTestId("settings-compute-mode-profile-primary-effort"))
    .toBeDisabled();
  await expect
    .element(page.getByTestId("settings-compute-mode-profile-primary-effort"))
    .toHaveTextContent("Default");

  // On review (currently Helium + High), Low and Extra High are NOT offered, while switching to
  // Default clears the explicit effort cleanly.
  state.updateSettings.mockReset();
  await page.getByTestId("settings-compute-mode-profile-review-effort").click();
  await expect
    .element(page.getByRole("option", { name: "Low", exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByRole("option", { name: "Extra High", exact: true }))
    .not.toBeInTheDocument();
  await page.getByRole("option", { name: "Default", exact: true }).click();
  expect(state.updateSettings).toHaveBeenLastCalledWith(
    {
      computeModeProfiles: {
        google_only: {
          review: {
            providerInstanceId: "antigravity",
            model: "gemini-helium",
          },
        },
      },
    },
    expect.objectContaining({ onFailed: expect.any(Function) }),
  );

  // Even when a literal `"default"` effort was previously saved, global scope still exposes the
  // distinct omitted-effort "Default" option so clicking it sends a patch omitting `effort`.
  state.updateSettings.mockReset();
  state.computeModeProfiles = {
    google_only: {
      review: {
        providerInstanceId: "antigravity",
        model: "gemini-helium",
        effort: "default",
      },
    },
  };
  await screen.rerender(
    <AppAtomRegistryProvider>
      <TooltipProvider>
        <ComputeModeSettingsRow />
      </TooltipProvider>
    </AppAtomRegistryProvider>,
  );
  await page.getByTestId("settings-compute-mode-profile-review-effort").click();
  await page.getByRole("option", { name: "Default", exact: true }).click();
  expect(state.updateSettings).toHaveBeenLastCalledWith(
    {
      computeModeProfiles: {
        google_only: {
          review: {
            providerInstanceId: "antigravity",
            model: "gemini-helium",
          },
        },
      },
    },
    expect.objectContaining({ onFailed: expect.any(Function) }),
  );

  state.remoteMode = "declared";
  state.includeRemoteEnv = false;
  await screen.unmount();
});

it("keeps provider-declared Default distinct from omitted-effort Default so clearing effort works unambiguously", async () => {
  state.updateSettings.mockReset();
  state.managedPolicy = undefined;
  state.scopeKind = "environment";
  state.includeRemoteEnv = false;
  state.computeMode = "google_only";
  state.computeModeProfiles = {
    google_only: {
      review: {
        providerInstanceId: "antigravity",
        model: "gemini-with-default",
        effort: "default",
      },
    },
  };

  await using _screen = await render(
    <AppAtomRegistryProvider>
      <TooltipProvider>
        <ComputeModeSettingsRow />
      </TooltipProvider>
    </AppAtomRegistryProvider>,
    { router: false },
  );

  const reviewEffortTrigger = page.getByTestId("settings-compute-mode-profile-review-effort");
  await expect.element(reviewEffortTrigger).toHaveTextContent("Default (default)");
  await reviewEffortTrigger.click();
  await expect.element(page.getByRole("option", { name: "Default", exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("option", { name: "Default (default)", exact: true }))
    .toBeVisible();

  await page.getByRole("option", { name: "Default", exact: true }).click();
  expect(state.updateSettings).toHaveBeenLastCalledWith(
    {
      computeModeProfiles: {
        google_only: {
          review: {
            providerInstanceId: "antigravity",
            model: "gemini-with-default",
          },
        },
      },
    },
    expect.objectContaining({ onFailed: expect.any(Function) }),
  );
});
