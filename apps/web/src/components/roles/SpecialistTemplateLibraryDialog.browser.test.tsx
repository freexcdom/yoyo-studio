import "../../index.css";

import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { resetCustomSpecialistTemplatesForTests } from "../../state/roles/specialistTemplates";
import type { AvailableProviderModelEntry } from "../../state/rooms/squadBlueprints";
import {
  SpecialistTemplateLibraryDialog,
  type SpecialistTargetProjectOption,
} from "./SpecialistTemplateLibraryDialog";

const ENV_ID = EnvironmentId.make("env-specialist-ui");
const PROJECT_A_ID = ProjectId.make("proj-alpha");
const PROJECT_B_ID = ProjectId.make("proj-beta");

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
    models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
  },
];

function makeProject(
  overrides?: Partial<SpecialistTargetProjectOption>,
): SpecialistTargetProjectOption {
  return {
    key: `${ENV_ID}:${PROJECT_A_ID}`,
    environmentId: ENV_ID,
    projectId: PROJECT_A_ID,
    projectKey: `${ENV_ID}:${PROJECT_A_ID}`,
    title: "Alpha App",
    canOperate: true,
    supportsRoleProfiles: true,
    supportsScheduledTaskThreadModes: true,
    availableProviders: FULL_PROVIDERS,
    departments: [{ id: "dept-core", name: "Core Engineering" }],
    ...overrides,
  };
}

function useCleanCustomTemplates(): Disposable {
  resetCustomSpecialistTemplatesForTests();
  return {
    [Symbol.dispose]() {
      resetCustomSpecialistTemplatesForTests();
    },
  };
}

describe("SpecialistTemplateLibraryDialog", () => {
  it("renders all 7 templates, filters by category and search, keeps schedule OFF by default, and submits with opt-in toggle", async () => {
    using _cleanup = useCleanCustomTemplates();
    const onHire = vi.fn();
    const onOpenChange = vi.fn();

    await using screen = await render(
      <SpecialistTemplateLibraryDialog
        open
        onOpenChange={onOpenChange}
        projects={[
          makeProject(),
          makeProject({
            key: `${ENV_ID}:${PROJECT_B_ID}`,
            projectId: PROJECT_B_ID,
            projectKey: `${ENV_ID}:${PROJECT_B_ID}`,
            title: "Beta Service",
            departments: [],
          }),
        ]}
        onHire={onHire}
      />,
    );

    await expect.element(screen.getByText("Specialist Role Template Library")).toBeVisible();
    expect(document.querySelectorAll("[data-specialist-card]").length).toBe(7);

    // Default schedule toggle is strictly OFF.
    const scheduleSwitch = screen.getByTestId("specialist-schedule-toggle");
    await expect.element(scheduleSwitch).toHaveAttribute("aria-checked", "false");

    // Category filter works.
    await document
      .querySelector<HTMLButtonElement>('[data-specialist-category="design-docs"]')!
      .click();
    await expect.poll(() => document.querySelectorAll("[data-specialist-card]").length).toBe(2);

    // Search filters within All.
    await document.querySelector<HTMLButtonElement>('[data-specialist-category="all"]')!.click();
    await userEvent.fill(screen.getByTestId("specialist-search-input"), "PR Reviewer");
    await expect.poll(() => document.querySelectorAll("[data-specialist-card]").length).toBe(1);

    // Select PR Reviewer and verify schedule switch remains OFF.
    await document
      .querySelector<HTMLButtonElement>('[data-specialist-card="pr-reviewer"]')!
      .click();
    await expect
      .element(screen.getByTestId("specialist-name-input"))
      .toHaveValue("PR Reviewer & Regression Guard");
    await expect.element(scheduleSwitch).toHaveAttribute("aria-checked", "false");
    await expect
      .element(screen.getByTestId("specialist-schedule-cadence"))
      .toHaveTextContent("Every 4 hours");

    // Submit with default OFF schedule.
    await screen.getByTestId("specialist-hire-submit").click();
    expect(onHire).toHaveBeenCalledTimes(1);
    expect(onHire.mock.calls[0]?.[0]).toMatchObject({
      specialistName: "PR Reviewer & Regression Guard",
      enableSchedule: false,
      modelSpec: {
        driverKind: "codex",
        model: "gpt-6.2-sol",
        effort: "xhigh",
      },
    });

    // Explicitly toggle schedule ON and verify prompt preview appears and submission carries enableSchedule: true.
    await scheduleSwitch.click();
    await expect.element(scheduleSwitch).toHaveAttribute("aria-checked", "true");
    await expect.element(screen.getByTestId("specialist-schedule-prompt-preview")).toBeVisible();

    await screen.getByTestId("specialist-hire-submit").click();
    expect(onHire).toHaveBeenCalledTimes(2);
    expect(onHire.mock.calls[1]?.[0]).toMatchObject({
      enableSchedule: true,
      suggestedSchedule: {
        schedule: { type: "interval", everyMs: 4 * 60 * 60 * 1000 },
      },
    });
  });

  it("saves edited role as a custom template, shows it under Custom tab, and allows deleting only custom templates", async () => {
    using _cleanup = useCleanCustomTemplates();
    await using screen = await render(
      <SpecialistTemplateLibraryDialog
        open
        onOpenChange={vi.fn()}
        projects={[makeProject()]}
        onHire={vi.fn()}
      />,
    );

    // Built-in template does NOT show delete button.
    expect(document.querySelector('[data-testid="specialist-delete-custom"]')).toBeNull();

    // Edit name & SOUL.md and save as custom template.
    await userEvent.fill(screen.getByTestId("specialist-name-input"), "Nightly Security Scout");
    await userEvent.fill(
      screen.getByTestId("specialist-soul-editor"),
      "# SOUL: Nightly Security Scout\n\nAudit auth paths.",
    );
    await screen.getByTestId("specialist-save-custom").click();

    // Switch to Custom category and verify it appears and exposes delete.
    await document.querySelector<HTMLButtonElement>('[data-specialist-category="custom"]')!.click();
    await expect.poll(() => document.querySelectorAll("[data-specialist-card]").length).toBe(1);
    await expect.element(screen.getByTestId("specialist-delete-custom")).toBeVisible();

    // Delete custom template.
    await screen.getByTestId("specialist-delete-custom").click();
    await expect.poll(() => document.querySelectorAll("[data-specialist-card]").length).toBe(0);
  });

  it("disables hiring and shows clear notices when read-only or when provider models are unavailable or degraded", async () => {
    using _cleanup = useCleanCustomTemplates();
    await using screen = await render(
      <SpecialistTemplateLibraryDialog
        open
        onOpenChange={vi.fn()}
        projects={[
          makeProject({
            canOperate: false,
            supportsRoleProfiles: false,
            availableProviders: [FULL_PROVIDERS[0]!], // Codex only
          }),
        ]}
        initialTemplateId="daily-intel"
        onHire={vi.fn()}
      />,
    );

    // Daily Intel defaults to Gemini 4 Neon, so Codex-only triggers fallback warning.
    await expect.element(screen.getByTestId("specialist-model-fallback")).toBeVisible();
    await expect.element(screen.getByTestId("specialist-role-profiles-unsupported")).toBeVisible();
    await expect.element(screen.getByTestId("specialist-permission-denied")).toBeVisible();
    await expect.element(screen.getByTestId("specialist-hire-submit")).toBeDisabled();
    await expect.element(screen.getByTestId("specialist-schedule-toggle")).toBeDisabled();
  });

  it("keeps schedule toggle disabled for on-demand templates with no suggested schedule", async () => {
    using _cleanup = useCleanCustomTemplates();
    const onHire = vi.fn();
    await using screen = await render(
      <SpecialistTemplateLibraryDialog
        open
        onOpenChange={vi.fn()}
        projects={[makeProject()]}
        initialTemplateId="ui-polisher"
        onHire={onHire}
      />,
    );

    await expect
      .element(screen.getByTestId("specialist-schedule-cadence"))
      .toHaveTextContent("On demand (no default schedule)");
    await expect.element(screen.getByTestId("specialist-schedule-toggle")).toBeDisabled();
    await screen.getByTestId("specialist-hire-submit").click();
    expect(onHire).toHaveBeenCalledTimes(1);
    expect(onHire.mock.calls[0]?.[0]).toMatchObject({
      enableSchedule: false,
      suggestedSchedule: null,
    });
  });

  it("blocks hiring and revokes schedule consent if the selected target project disappears or changes", async () => {
    using _cleanup = useCleanCustomTemplates();
    const onHire = vi.fn();
    const projectA = makeProject({
      key: "env-A:proj-alpha",
      environmentId: "env-A" as SpecialistTargetProjectOption["environmentId"],
      environmentLabel: "MacBook A",
      projectId: "proj-alpha" as SpecialistTargetProjectOption["projectId"],
      projectKey: "proj-alpha",
      title: "Shared Repo",
    });
    const projectB = makeProject({
      key: "env-B:proj-beta",
      environmentId: "env-B" as SpecialistTargetProjectOption["environmentId"],
      environmentLabel: "Linux B",
      projectId: "proj-beta" as SpecialistTargetProjectOption["projectId"],
      projectKey: "proj-beta",
      title: "Shared Repo",
    });

    await using screen = await render(
      <SpecialistTemplateLibraryDialog
        open
        onOpenChange={vi.fn()}
        projects={[projectA, projectB]}
        initialProjectKey={projectA.key}
        onHire={onHire}
      />,
    );

    // Same-named projects show environment label in trigger, and enabling schedule binds consent to projectA.
    await expect
      .element(screen.getByTestId("specialist-project-select"))
      .toHaveTextContent("Shared Repo (MacBook A)");
    await screen.getByTestId("specialist-schedule-toggle").click();
    await expect.element(screen.getByTestId("specialist-schedule-toggle")).toBeChecked();

    // Refresh project list removing projectA so only same-named projectB remains:
    // MUST NOT silently fall back to projectB or retain schedule consent!
    await screen.rerender(
      <SpecialistTemplateLibraryDialog
        open
        onOpenChange={vi.fn()}
        projects={[projectB]}
        initialProjectKey={projectA.key}
        onHire={onHire}
      />,
    );

    await expect.element(screen.getByTestId("specialist-project-missing")).toBeVisible();
    await expect.element(screen.getByTestId("specialist-hire-submit")).toBeDisabled();
    await expect.element(screen.getByTestId("specialist-schedule-toggle")).not.toBeChecked();
    expect(onHire).not.toHaveBeenCalled();

    // Restore [projectB, projectA] without re-checking the schedule switch:
    // schedule consent MUST remain cleared (never silently resurrect auto-scheduling).
    await screen.rerender(
      <SpecialistTemplateLibraryDialog
        open
        onOpenChange={vi.fn()}
        projects={[projectB, projectA]}
        initialProjectKey={projectA.key}
        onHire={onHire}
      />,
    );
    await expect.element(screen.getByTestId("specialist-schedule-toggle")).not.toBeChecked();
    await expect.element(screen.getByTestId("specialist-hire-submit")).toBeEnabled();
    await screen.getByTestId("specialist-hire-submit").click();
    expect(onHire).toHaveBeenCalledTimes(1);
    expect(onHire.mock.calls[0]?.[0]).toMatchObject({
      project: expect.objectContaining({ key: projectA.key }),
      enableSchedule: false,
    });
  });

  it("preserves explicit providerInstanceId across multi-instance same-model choices and merges cross-tab custom templates on reopen", async () => {
    using _cleanup = useCleanCustomTemplates();
    const onHire = vi.fn();
    const codexA = {
      providerInstanceId: "codex-A",
      driverKind: "codex",
      enabled: true,
      models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol" }],
    };
    const codexB = {
      providerInstanceId: "codex-B",
      driverKind: "codex",
      enabled: true,
      models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol" }],
    };
    const multiProject = makeProject({ availableProviders: [codexA, codexB] });

    // 1. Mount dialog, unmount/dispose it, simulate another tab writing a custom template to localStorage, then reopen & save.
    {
      await using _first = await render(
        <SpecialistTemplateLibraryDialog
          open
          onOpenChange={vi.fn()}
          projects={[multiProject]}
          onHire={onHire}
        />,
      );
    }

    window.localStorage.setItem(
      "t3code:specialist-custom-templates:v1",
      JSON.stringify({
        version: 1,
        templates: [
          {
            id: "custom-other-tab",
            name: "Saved in other tab",
            summary: "From another window",
            category: "engineering",
            characterId: "guru-capybara",
            accent: "blue",
            model: { driverKind: "codex", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" },
            soulTemplate: "# Other tab",
          },
        ],
      }),
    );

    await using screen = await render(
      <SpecialistTemplateLibraryDialog
        open
        onOpenChange={vi.fn()}
        projects={[multiProject]}
        onHire={onHire}
      />,
    );

    await userEvent.fill(page.getByTestId("specialist-name-input"), "Saved here");
    await page.getByTestId("specialist-save-custom").click();

    const storedRaw = window.localStorage.getItem("t3code:specialist-custom-templates:v1");
    expect(storedRaw).toContain("Saved in other tab");
    expect(storedRaw).toContain("Saved here");

    // 2. Choose codex-B explicitly and verify both displayed label and submitted providerInstanceId.
    await page.getByTestId("specialist-model-select").click();
    await page.getByRole("option", { name: "GPT-6.2-Sol (codex-B)" }).click();
    await expect
      .element(page.getByTestId("specialist-model-select"))
      .toHaveTextContent("GPT-6.2-Sol (codex-B)");

    await page.getByTestId("specialist-hire-submit").click();
    expect(onHire).toHaveBeenCalledTimes(1);
    expect(onHire.mock.calls[0]?.[0]).toMatchObject({
      providerInstanceId: "codex-B",
      modelSpec: expect.objectContaining({ model: "gpt-6.2-sol" }),
    });

    // 3. Selecting an incompatible model (review-lite with only medium effort) on codex-B MUST
    // block hiring with the same capability check instead of silently swapping to gpt-6.2-sol.
    const codexBWithLite = {
      providerInstanceId: "codex-B",
      driverKind: "codex",
      enabled: true,
      models: [
        { id: "review-lite", label: "Review Lite" },
        { id: "gpt-6.2-sol", label: "GPT-6.2-Sol" },
      ],
    };
    const codexBServerProvider = {
      instanceId: "codex-B",
      driver: "codex",
      enabled: true,
      installed: true,
      availability: "available",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-04-16T00:00:00.000Z",
      models: [
        {
          slug: "review-lite",
          name: "Review Lite",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning effort",
                role: "reasoning",
                type: "select",
                defaultValue: "medium",
                options: [{ id: "medium", label: "Medium" }],
              },
            ],
          },
        },
        {
          slug: "gpt-6.2-sol",
          name: "GPT-6.2-Sol",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning effort",
                role: "reasoning",
                type: "select",
                defaultValue: "high",
                options: [{ id: "high", label: "High" }],
              },
            ],
          },
        },
      ],
    } as unknown as NonNullable<SpecialistTargetProjectOption["serverProviders"]>[number];

    await screen.rerender(
      <SpecialistTemplateLibraryDialog
        open
        onOpenChange={vi.fn()}
        projects={[
          makeProject({
            availableProviders: [codexA, codexBWithLite],
            serverProviders: [codexBServerProvider],
          }),
        ]}
        onHire={onHire}
      />,
    );
    await page.getByTestId("specialist-model-select").click();
    await page.getByRole("option", { name: "Review Lite" }).click();
    await expect.element(page.getByTestId("specialist-instance-unavailable")).toBeVisible();
    await expect.element(page.getByTestId("specialist-hire-submit")).toBeDisabled();

    // 4. Switch back to codex-B gpt-6.2-sol, then remove codex-B while keeping codex-A -> must
    // prompt re-selection and disable hiring.
    await page.getByTestId("specialist-model-select").click();
    await page.getByRole("option", { name: "GPT-6.2-Sol (codex-B)" }).click();
    await expect.element(page.getByTestId("specialist-hire-submit")).toBeEnabled();

    await screen.rerender(
      <SpecialistTemplateLibraryDialog
        open
        onOpenChange={vi.fn()}
        projects={[makeProject({ availableProviders: [codexA] })]}
        onHire={onHire}
      />,
    );
    await expect.element(page.getByTestId("specialist-instance-unavailable")).toBeVisible();
    await expect.element(page.getByTestId("specialist-hire-submit")).toBeDisabled();
  });
});
