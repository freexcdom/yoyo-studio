import "../../index.css";

import {
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProjectId,
  type ComputeMode,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { TooltipProvider } from "../ui/tooltip";

const state = vi.hoisted(() => ({
  scopeKind: "environment" as "environment" | "project",
  computeMode: "google_only" as ComputeMode,
  updateSettings: vi.fn(),
}));

const ENV_ID = EnvironmentId.make("env-settings");
const PROJECT_ID = ProjectId.make("project-settings");

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set([ENV_ID]),
}));

vi.mock(import("~/components/settings/SettingsScopeContext"), async (original) => {
  const actual = await original();
  const buildContext = () => {
    const settings = { ...DEFAULT_SERVER_SETTINGS, computeMode: state.computeMode };
    const env = {
      environmentId: ENV_ID,
      label: "Local",
      displayUrl: null,
      connection: { phase: "connected" as const, error: null, traceId: null },
      serverConfig: {
        environment: {
          platform: { os: "windows" as const, arch: "x64" as const },
        },
        settings,
      },
    };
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
          : {
              kind: "environment" as const,
              environmentIds: [ENV_ID],
              label: "Local",
              members: [],
            },
      groups: [],
      search: {},
      environments: [env],
      connectedEnvironments: [env],
      environment: env,
      targets: [
        {
          environmentId: ENV_ID,
          label: "Local",
          projectId: state.scopeKind === "project" ? PROJECT_ID : null,
          settings,
          sources: {},
        },
      ],
      target: {
        environmentId: ENV_ID,
        label: "Local",
        projectId: state.scopeKind === "project" ? PROJECT_ID : null,
        settings,
        sources: {},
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
  })) as never,
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => state.updateSettings,
  useClearScopedSettings: () => vi.fn(),
  useClearProjectOverrides: () => vi.fn(),
}));

import { ComputeModeSettingsRow } from "./ComputeModeControls";

it("hides the reset button and marks the control inert for environment-wide computeMode under project scope", async () => {
  state.updateSettings.mockReset();
  state.computeMode = "google_only";
  state.scopeKind = "environment";

  await using screen = await render(
    <TooltipProvider>
      <ComputeModeSettingsRow />
    </TooltipProvider>,
    { router: false },
  );

  const resetButton = page.getByRole("button", { name: "Reset compute mode to default" });
  await expect.element(resetButton).toBeVisible();
  await resetButton.click();
  expect(state.updateSettings).toHaveBeenCalledWith({ computeMode: "mixed" });

  state.updateSettings.mockReset();
  state.scopeKind = "project";
  await screen.rerender(
    <TooltipProvider>
      <ComputeModeSettingsRow />
    </TooltipProvider>,
  );

  await expect.element(resetButton).not.toBeInTheDocument();
  expect(screen.container.querySelector("[inert]")).not.toBeNull();
});
