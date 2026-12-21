import "../../index.css";

import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { AvailableProviderModelEntry } from "../../state/rooms/squadBlueprints";
import { DepartmentSquadWizardDialog } from "./DepartmentSquadWizardDialog";

const FULL_PROVIDERS: readonly AvailableProviderModelEntry[] = [
  {
    providerInstanceId: "codex-main",
    driverKind: "codex",
    enabled: true,
    models: [
      { id: "gpt-6.2-sol", label: "GPT-6.2-Sol" },
      { id: "gpt-6.2-astra", label: "GPT-6.2-Astra" },
    ],
  },
  {
    providerInstanceId: "ag-main",
    driverKind: "antigravity",
    enabled: true,
    models: [
      { id: "gemini-4-neon", label: "Gemini 4 Neon" },
      { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
      { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
    ],
  },
];

const PARTIAL_PROVIDERS: readonly AvailableProviderModelEntry[] = [
  {
    providerInstanceId: "codex-only",
    driverKind: "codex",
    enabled: true,
    models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol" }],
  },
];

it("switches presets, runs auto-suggest, toggles tiers & race node, edits roles, and submits draft", async () => {
  const onSubmit = vi.fn();
  const onOpenChange = vi.fn();

  await using screen = await render(
    <DepartmentSquadWizardDialog
      open
      onOpenChange={onOpenChange}
      projectName="Keyboard Hero"
      availableProviders={FULL_PROVIDERS}
      onSubmit={onSubmit}
    />,
  );

  await expect
    .element(screen.getByText(/Launch department & workflow in Keyboard Hero/))
    .toBeVisible();
  await expect.element(screen.getByTestId("wizard-department-name")).toHaveValue("Engineering");

  // Auto-suggest switches to Operations on a marketing prompt.
  const suggestInput = screen.getByTestId("wizard-suggest-input");
  await userEvent.fill(suggestInput, "launch marketing growth campaign");
  await screen.getByTestId("wizard-auto-suggest").click();
  await expect.element(screen.getByTestId("wizard-department-name")).toHaveValue("Operations");

  // Switch back to Engineering preset, Economy tier has Race disabled by default.
  await screen.getByRole("button", { name: "Engineering" }).click();
  await expect.element(screen.getByTestId("wizard-department-name")).toHaveValue("Engineering");
  expect(
    document
      .querySelector('[data-wizard-node-card="node-race"]')
      ?.getAttribute("data-node-enabled"),
  ).toBe("false");

  // Manually toggle Race ON even while in Economy tier.
  await screen.getByRole("switch", { name: /Toggle Key architecture dual race/ }).click();
  expect(
    document
      .querySelector('[data-wizard-node-card="node-race"]')
      ?.getAttribute("data-node-enabled"),
  ).toBe("true");

  // Switch tier to Balanced and escalation policy to Full Auto.
  await screen.getByRole("button", { name: "Balanced" }).click();
  await screen.getByRole("button", { name: "Full Auto" }).click();

  // Verify minimum-high effort defaults and editable effort dropdown (Balanced QA defaults to xhigh).
  const devEffort = document.querySelector<HTMLSelectElement>('[data-wizard-role-effort="dev"]');
  const qaEffort = document.querySelector<HTMLSelectElement>('[data-wizard-role-effort="qa"]');
  expect(devEffort?.value).toBe("high");
  expect(qaEffort?.value).toBe("xhigh");
  await userEvent.selectOptions(devEffort!, "xhigh");
  expect(devEffort?.value).toBe("xhigh");

  // Add a role (defaults to high effort) and verify removing roles enforces a minimum of 2.
  await screen.getByTestId("wizard-add-role").click();
  expect(document.querySelectorAll("[data-wizard-role-card]").length).toBe(5);
  const addedEffort = document.querySelector<HTMLSelectElement>(
    '[data-wizard-role-effort="custom-role-1"]',
  );
  expect(addedEffort?.value).toBe("high");

  const removeButtons = document.querySelectorAll<HTMLButtonElement>("[data-wizard-remove-role]");
  removeButtons[4]?.click();
  await expect.poll(() => document.querySelectorAll("[data-wizard-role-card]").length).toBe(4);

  // Rename department and launch.
  const deptNameInput = screen.getByTestId("wizard-department-name");
  await userEvent.fill(deptNameInput, "Core R&D");

  const submitButton = screen.getByTestId("wizard-submit");
  await expect.element(submitButton).toBeEnabled();
  await submitButton.click();

  expect(onSubmit).toHaveBeenCalledTimes(1);
  const payload = onSubmit.mock.calls[0]?.[0];
  expect(payload).toMatchObject({
    silentOnboarding: true,
    draft: {
      presetId: "engineering",
      departmentName: "Core R&D",
      budgetTier: "balanced",
      escalationPolicy: "auto",
    },
  });
  expect(payload?.draft.roles.find((role: { id: string }) => role.id === "dev")?.model.effort).toBe(
    "xhigh",
  );
  const codexRoles = payload?.draft.roles.filter(
    (role: { model: { driverKind: string } }) => role.model.driverKind === "codex",
  );
  expect(codexRoles.length).toBeGreaterThan(0);
  for (const role of codexRoles) {
    expect(["high", "xhigh", "max"]).toContain(role.model.effort);
    expect(role.model.serviceTier).toBe("default");
  }
});

it("shows fallback warning with one-click apply and disables launch when models are unavailable", async () => {
  await using screen = await render(
    <DepartmentSquadWizardDialog
      open
      onOpenChange={vi.fn()}
      projectName="Keyboard Hero"
      availableProviders={PARTIAL_PROVIDERS}
      onSubmit={vi.fn()}
    />,
  );

  // PM and UI use Antigravity models which are missing in PARTIAL_PROVIDERS -> fallback badges appear.
  const fallbackButton = document.querySelector<HTMLButtonElement>(
    '[data-wizard-apply-fallback="pm"]',
  );
  expect(fallbackButton).not.toBeNull();
  fallbackButton?.click();
  await expect.poll(() => document.querySelector('[data-wizard-apply-fallback="pm"]')).toBeNull();

  // Rerender with zero available providers -> unavailable badge appears and Launch is disabled.
  await screen.rerender(
    <DepartmentSquadWizardDialog
      open
      onOpenChange={vi.fn()}
      projectName="Keyboard Hero"
      availableProviders={[]}
      onSubmit={vi.fn()}
    />,
  );

  expect(
    document.querySelectorAll('[data-wizard-model-status="unavailable"]').length,
  ).toBeGreaterThan(0);
  await expect.element(screen.getByTestId("wizard-submit")).toBeDisabled();
});

it("switches to empty department creation carrying the current department name without launching a squad", async () => {
  const onSubmit = vi.fn();
  const onSwitchToEmptyDepartment = vi.fn();

  await using screen = await render(
    <DepartmentSquadWizardDialog
      open
      onOpenChange={vi.fn()}
      projectName="Keyboard Hero"
      availableProviders={FULL_PROVIDERS}
      onSwitchToEmptyDepartment={onSwitchToEmptyDepartment}
      onSubmit={onSubmit}
    />,
  );

  const nameInput = screen.getByTestId("wizard-department-name");
  await userEvent.fill(nameInput, "  Security Lab  ");

  const switchButton = screen.getByTestId("wizard-switch-empty-department");
  await expect.element(switchButton).toBeVisible();
  await switchButton.click();

  expect(onSwitchToEmptyDepartment).toHaveBeenCalledTimes(1);
  expect(onSwitchToEmptyDepartment).toHaveBeenCalledWith("Security Lab");
  expect(onSubmit).not.toHaveBeenCalled();
});

it("avoids 4x-cost gpt-6.3-astra at Codex models[0] when adding a custom role and previews upgraded Flagship Race", async () => {
  const onSubmit = vi.fn();
  const codex01773Providers: readonly AvailableProviderModelEntry[] = [
    {
      providerInstanceId: "codex-main",
      driverKind: "codex",
      enabled: true,
      models: [
        { id: "gpt-6.3-astra", label: "GPT-6.3-Astra" },
        { id: "gpt-6.2-sol", label: "GPT-6.2-Sol" },
      ],
    },
    {
      providerInstanceId: "ag-main",
      driverKind: "antigravity",
      enabled: true,
      models: [
        { id: "gemini-4-neon", label: "Gemini 4 Neon" },
        { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
        { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
      ],
    },
  ];

  await using screen = await render(
    <DepartmentSquadWizardDialog
      open
      onOpenChange={vi.fn()}
      projectName="Keyboard Hero"
      availableProviders={codex01773Providers}
      onSubmit={onSubmit}
    />,
  );

  // Switch to Flagship tier and verify Race node previews GPT-6.3-Astra (xhigh) vs Gemini 4 Neon (xhigh).
  await screen.getByRole("button", { name: "Flagship" }).click();
  await expect
    .element(screen.getByText("GPT-6.3-Astra (xhigh) vs Gemini 4 Neon (xhigh)"))
    .toBeVisible();

  // Add a custom role: must default to economical gpt-6.2-sol + serviceTier="default", NOT models[0] gpt-6.3-astra.
  await screen.getByTestId("wizard-add-role").click();
  const addedModelSelect = document.querySelector<HTMLSelectElement>(
    '[data-wizard-role-model="custom-role-1"]',
  );
  expect(addedModelSelect?.value).toBe("codex-main::gpt-6.2-sol");

  await screen.getByTestId("wizard-submit").click();
  expect(onSubmit).toHaveBeenCalledTimes(1);
  const submittedDraft = onSubmit.mock.calls[0]?.[0]?.draft;
  const customRole = submittedDraft?.roles.find(
    (role: { id: string }) => role.id === "custom-role-1",
  );
  expect(customRole?.model).toMatchObject({
    driverKind: "codex",
    model: "gpt-6.2-sol",
    effort: "high",
    serviceTier: "default",
  });
});

it("avoids openai.gpt-6.3-astra at models[0] and preserves openai.gpt-6.2-sol raw slug when adding a custom role", async () => {
  const onSubmit = vi.fn();
  const prefixedCodexProviders: readonly AvailableProviderModelEntry[] = [
    {
      providerInstanceId: "codex-main",
      driverKind: "codex",
      enabled: true,
      models: [
        { id: "openai.gpt-6.3-astra", label: "GPT-6.3-Astra" },
        { id: "openai.gpt-6.2-sol", label: "GPT-6.2-Sol" },
      ],
    },
    {
      providerInstanceId: "ag-main",
      driverKind: "antigravity",
      enabled: true,
      models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
    },
  ];

  await using screen = await render(
    <DepartmentSquadWizardDialog
      open
      onOpenChange={vi.fn()}
      projectName="Keyboard Hero"
      availableProviders={prefixedCodexProviders}
      onSubmit={onSubmit}
    />,
  );

  await screen.getByTestId("wizard-add-role").click();
  const addedModelSelect = document.querySelector<HTMLSelectElement>(
    '[data-wizard-role-model="custom-role-1"]',
  );
  expect(addedModelSelect?.value).toBe("codex-main::openai.gpt-6.2-sol");

  await screen.getByTestId("wizard-submit").click();
  expect(onSubmit).toHaveBeenCalledTimes(1);
  const submittedDraft = onSubmit.mock.calls[0]?.[0]?.draft;
  const customRole = submittedDraft?.roles.find(
    (role: { id: string }) => role.id === "custom-role-1",
  );
  expect(customRole?.model).toMatchObject({
    driverKind: "codex",
    model: "openai.gpt-6.2-sol",
    effort: "high",
    serviceTier: "default",
  });
});

it("does not silently assign or submit scarce claude-opus-5-5 when adding a role in an Opus-only catalog", async () => {
  const onSubmit = vi.fn();
  const opusOnlyProviders: readonly AvailableProviderModelEntry[] = [
    {
      providerInstanceId: "ag-main",
      driverKind: "antigravity",
      enabled: true,
      models: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }],
    },
  ];

  await using screen = await render(
    <DepartmentSquadWizardDialog
      open
      onOpenChange={vi.fn()}
      projectName="Keyboard Hero"
      availableProviders={opusOnlyProviders}
      onSubmit={onSubmit}
    />,
  );

  // Manually assign all 4 existing roles to claude-opus-5-5 so submit becomes enabled.
  for (const roleId of ["pm", "ui", "dev", "qa"]) {
    const select = document.querySelector<HTMLSelectElement>(
      `[data-wizard-role-model="${roleId}"]`,
    );
    expect(select).not.toBeNull();
    await userEvent.selectOptions(select!, "ag-main::claude-opus-5-5");
  }
  await expect.element(screen.getByTestId("wizard-submit")).toBeEnabled();

  // Adding a new custom role must NOT silently bind claude-opus-5-5; instead it stays unavailable
  // and blocks launch until the user explicitly chooses a model.
  await screen.getByTestId("wizard-add-role").click();
  const addedSelect = document.querySelector<HTMLSelectElement>(
    '[data-wizard-role-model="custom-role-1"]',
  );
  expect(addedSelect?.value).not.toBe("ag-main::claude-opus-5-5");
  expect(
    document
      .querySelector('[data-wizard-role-card="custom-role-1"]')
      ?.querySelector('[data-wizard-model-status="unavailable"]'),
  ).not.toBeNull();
  await expect.element(screen.getByTestId("wizard-submit")).toBeDisabled();
  expect(onSubmit).not.toHaveBeenCalled();
});

it("triggers onSwitchToSpecialistLibrary when clicking the single-specialist quick switch", async () => {
  const onSwitchToSpecialistLibrary = vi.fn();

  await using screen = await render(
    <DepartmentSquadWizardDialog
      open
      onOpenChange={vi.fn()}
      projectName="Keyboard Hero"
      availableProviders={FULL_PROVIDERS}
      onSwitchToSpecialistLibrary={onSwitchToSpecialistLibrary}
      onSubmit={vi.fn()}
    />,
  );

  const switchButton = screen.getByTestId("wizard-switch-specialist-library");
  await expect.element(switchButton).toBeVisible();
  await switchButton.click();
  expect(onSwitchToSpecialistLibrary).toHaveBeenCalledTimes(1);
});
