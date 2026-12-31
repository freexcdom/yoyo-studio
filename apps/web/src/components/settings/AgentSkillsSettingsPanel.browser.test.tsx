import "../../index.css";

import { RegistryContext } from "@effect/atom-react";
import {
  AgentSkillError,
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  type ListAgentSkillsResult,
  type ManagedAgentSkillSummary,
  type ReadAgentSkillResult,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render as baseRender, type RenderOptions } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { TooltipProvider } from "../ui/tooltip";
import { AgentSkillsSettingsPanel } from "./AgentSkillsSettingsPanel";

const ENV_ID = EnvironmentId.make("env-skills");
const PROJ_ENG = ProjectId.make("proj-eng");
const PROJ_WRITING = ProjectId.make("proj-writing");

const state = vi.hoisted(() => ({
  canWriteSettings: true,
  agentSkillsPanelCapability: true as boolean | undefined,
  agentSkillsStandbyCapability: true as boolean | undefined,
  disabledGlobalSkillNames: [] as string[],
  standbyGlobalSkillNames: [] as string[],
  disabledSkillsByProject: {} as Record<string, string[]>,
  standbySkillsByProject: {} as Record<string, string[]>,
  autoSkillsByProject: {} as Record<string, string[]>,
  listSkills: vi.fn(),
  readSkill: vi.fn(),
  writeSkill: vi.fn(),
  deleteSkill: vi.fn(),
  updateSettings: vi.fn(),
  updateCatalogMeta: vi.fn(),
  autoDescribeSkills: vi.fn(),
  importSkill: vi.fn(),
  syncGlobalSkill: vi.fn(),
  toastAdd: vi.fn(),
}));

vi.mock(import("../../state/entities"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useServerConfigs: (() =>
      new Map([
        [
          ENV_ID,
          {
            environment: {
              capabilities: {
                ...(state.agentSkillsPanelCapability === undefined
                  ? {}
                  : { agentSkillsPanel: state.agentSkillsPanelCapability }),
                ...(state.agentSkillsStandbyCapability === undefined
                  ? {}
                  : { agentSkillsStandby: state.agentSkillsStandbyCapability }),
              },
            },
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              disabledGlobalSkillNames: state.disabledGlobalSkillNames,
              standbyGlobalSkillNames: state.standbyGlobalSkillNames,
              disabledSkillsByProject: state.disabledSkillsByProject,
              standbySkillsByProject: state.standbySkillsByProject,
              autoSkillsByProject: state.autoSkillsByProject,
            },
          },
        ],
      ])) as never,
  };
});

vi.mock(import("../../state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironmentScope: ((_envId: unknown, scope: unknown) =>
      scope === AuthSettingsWriteScope ? state.canWriteSettings : true) as never,
  };
});

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((_command: unknown, options?: { readonly label?: string }) => {
    switch (options?.label) {
      case "list agent skills":
        return state.listSkills;
      case "read agent skill":
        return state.readSkill;
      case "write agent skill":
        return state.writeSkill;
      case "delete agent skill":
        return state.deleteSkill;
      case "update skill visibility settings":
        return state.updateSettings;
      case "update agent skill catalog meta":
        return state.updateCatalogMeta;
      case "auto describe agent skills":
        return state.autoDescribeSkills;
      case "import agent skill":
        return state.importSkill;
      case "sync global agent skill":
        return state.syncGlobalSkill;
      default:
        return vi.fn();
    }
  }) as never,
}));

vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: state.toastAdd,
    },
  };
});

vi.mock("./settingsLayout", () => ({
  SettingsPageContainer: (({ children }: { children: ReactNode }) => (
    <div data-testid="skills-page-container">{children}</div>
  )) as never,
}));

function render(ui: ReactNode, options?: RenderOptions) {
  return baseRender(
    <RegistryContext.Provider value={appAtomRegistry}>
      <TooltipProvider>{ui}</TooltipProvider>
    </RegistryContext.Provider>,
    options,
  );
}

const makeFixtureSkills = (): ReadonlyArray<ManagedAgentSkillSummary> => [
  {
    id: "global:antigravity:human-writing",
    slug: "human-writing",
    name: "human-writing",
    displayName: "Human Writing",
    description: "Editorial Chinese writing guide.",
    scope: "global",
    location: "antigravity",
    visibleProviders: ["antigravity"],
    displayPath: "~/.gemini/config/skills/human-writing/SKILL.md",
    writable: true,
    enabled: true,
    disabledProjectIds: [PROJ_ENG],
    estimatedCatalogTokens: 900,
    sizeBytes: 512,
    lineCount: 24,
    updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
    contentHash: "hash-writing-1",
  },
  {
    id: `project:${PROJ_ENG}:agents:test-t3-app`,
    slug: "test-t3-app",
    name: "test-t3-app",
    displayName: "Test T3 App",
    description: "Browser QA verification workflow.",
    scope: "project",
    location: "agents",
    visibleProviders: ["codex", "antigravity"],
    displayPath: "/repos/t3/.agents/skills/test-t3-app/SKILL.md",
    projectId: PROJ_ENG,
    projectTitle: "T3 Code",
    writable: true,
    enabled: true,
    disabledProjectIds: [],
    estimatedCatalogTokens: 700,
    sizeBytes: 420,
    lineCount: 18,
    updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
    contentHash: "hash-t3-1",
  },
  {
    id: "builtin:antigravity:run-workflow",
    slug: "run-workflow",
    name: "run-workflow",
    displayName: "Run Workflow",
    description: "Built-in dynamic workflow guide.",
    scope: "builtin",
    location: "antigravity",
    visibleProviders: ["antigravity"],
    displayPath: "builtin/skills/run-workflow/SKILL.md",
    writable: false,
    enabled: true,
    disabledProjectIds: [],
    estimatedCatalogTokens: 200,
    sizeBytes: 300,
    lineCount: 15,
    updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
    contentHash: "hash-builtin-1",
  },
];

const makeListResult = (skills = makeFixtureSkills()): ListAgentSkillsResult => ({
  skills,
  projects: [
    { projectId: PROJ_ENG, projectTitle: "T3 Code", workspaceRoot: "/repos/t3", archived: false },
    {
      projectId: PROJ_WRITING,
      projectTitle: "Blog Studio",
      workspaceRoot: "/repos/blog",
      archived: false,
    },
  ],
  totalCatalogTokens: skills.reduce((sum, s) => sum + s.estimatedCatalogTokens, 0),
  enabledCatalogTokens: skills
    .filter((s) => s.enabled)
    .reduce((sum, s) => sum + s.estimatedCatalogTokens, 0),
});

const resetMocks = (overrides?: {
  readonly canWriteSettings?: boolean;
  readonly agentSkillsPanelCapability?: boolean | undefined;
  readonly agentSkillsStandbyCapability?: boolean | undefined;
  readonly skills?: ReadonlyArray<ManagedAgentSkillSummary>;
  readonly disabledGlobalSkillNames?: string[];
  readonly standbyGlobalSkillNames?: string[];
  readonly disabledSkillsByProject?: Record<string, string[]>;
  readonly standbySkillsByProject?: Record<string, string[]>;
  readonly autoSkillsByProject?: Record<string, string[]>;
}) => {
  state.canWriteSettings = overrides?.canWriteSettings ?? true;
  state.agentSkillsPanelCapability =
    overrides && "agentSkillsPanelCapability" in overrides
      ? overrides.agentSkillsPanelCapability
      : true;
  state.agentSkillsStandbyCapability =
    overrides && "agentSkillsStandbyCapability" in overrides
      ? overrides.agentSkillsStandbyCapability
      : true;
  state.disabledGlobalSkillNames = overrides?.disabledGlobalSkillNames ?? [];
  state.standbyGlobalSkillNames = overrides?.standbyGlobalSkillNames ?? [];
  state.disabledSkillsByProject = overrides?.disabledSkillsByProject ?? {
    [PROJ_ENG]: ["human-writing"],
  };
  state.standbySkillsByProject = overrides?.standbySkillsByProject ?? {};
  state.autoSkillsByProject = overrides?.autoSkillsByProject ?? {};

  const listResult = makeListResult(overrides?.skills);
  const contentBySlug: Record<string, string> = {
    "human-writing": "---\nname: human-writing\n---\n# Human Writing\n",
    "test-t3-app": "---\nname: test-t3-app\n---\n# Test T3 App\n",
    "run-workflow": "---\nname: run-workflow\n---\n# Builtin Workflow\n",
  };

  state.listSkills.mockReset();
  state.listSkills.mockResolvedValue(AsyncResult.success(listResult));

  state.readSkill.mockReset();
  state.readSkill.mockImplementation(
    async ({ input }: { input: { target: { skillSlug: string } } }) => {
      const summary =
        listResult.skills.find((s) => s.slug === input.target.skillSlug) ?? listResult.skills[0]!;
      const payload: ReadAgentSkillResult = {
        target: input.target as ReadAgentSkillResult["target"],
        summary,
        content: contentBySlug[summary.slug] ?? "# Skill\n",
      };
      return AsyncResult.success(payload);
    },
  );

  state.writeSkill.mockReset();
  state.writeSkill.mockImplementation(
    async ({ input }: { input: { target: { skillSlug: string }; content: string } }) => {
      const existing = listResult.skills.find((s) => s.slug === input.target.skillSlug);
      const summary: ManagedAgentSkillSummary = existing
        ? { ...existing, contentHash: "hash-updated" }
        : {
            id: `global:antigravity:${input.target.skillSlug}`,
            slug: input.target.skillSlug,
            name: input.target.skillSlug,
            displayName: input.target.skillSlug,
            description: "Created skill",
            scope: "global",
            location: "antigravity",
            visibleProviders: ["antigravity"],
            displayPath: `~/.gemini/config/skills/${input.target.skillSlug}/SKILL.md`,
            writable: true,
            enabled: true,
            disabledProjectIds: [],
            estimatedCatalogTokens: 40,
            sizeBytes: input.content.length,
            lineCount: 10,
            updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
            contentHash: "hash-created",
          };
      return AsyncResult.success({
        target: input.target,
        summary,
      });
    },
  );

  state.deleteSkill.mockReset();
  state.deleteSkill.mockResolvedValue(
    AsyncResult.success({
      target: { scope: "global", location: "antigravity", skillSlug: "human-writing" },
      deleted: true as const,
    }),
  );

  state.updateSettings.mockReset();
  state.updateSettings.mockImplementation(
    async ({
      input,
    }: {
      input: {
        patch: {
          disabledGlobalSkillNames?: string[];
          standbyGlobalSkillNames?: string[];
          disabledSkillsByProject?: Record<string, string[]>;
          standbySkillsByProject?: Record<string, string[]>;
          autoSkillsByProject?: Record<string, string[]>;
        };
      };
    }) => {
      if (input.patch.disabledGlobalSkillNames !== undefined) {
        state.disabledGlobalSkillNames = [...input.patch.disabledGlobalSkillNames];
      }
      if (input.patch.standbyGlobalSkillNames !== undefined) {
        state.standbyGlobalSkillNames = [...input.patch.standbyGlobalSkillNames];
      }
      if (input.patch.disabledSkillsByProject !== undefined) {
        state.disabledSkillsByProject = { ...input.patch.disabledSkillsByProject };
      }
      if (input.patch.standbySkillsByProject !== undefined) {
        state.standbySkillsByProject = { ...input.patch.standbySkillsByProject };
      }
      if (input.patch.autoSkillsByProject !== undefined) {
        state.autoSkillsByProject = { ...input.patch.autoSkillsByProject };
      }
      return AsyncResult.success(undefined);
    },
  );

  state.updateCatalogMeta.mockReset();
  state.updateCatalogMeta.mockImplementation(
    async ({
      input,
    }: {
      input: { target: { skillSlug: string }; meta: Record<string, unknown> };
    }) =>
      AsyncResult.success({
        target: input.target,
        catalogKey: `global:${input.target.skillSlug}`,
        catalogMeta: input.meta,
      }),
  );

  state.autoDescribeSkills.mockReset();
  state.autoDescribeSkills.mockResolvedValue(
    AsyncResult.success({
      updated: [
        {
          skillId: "global:antigravity:human-writing",
          catalogKey: "global:human-writing",
          catalogMeta: {
            title: "Natural Writer",
            summary: "Polish drafts into natural prose.",
            category: "writing",
            autoGenerated: true,
          },
        },
      ],
      skippedCount: 0,
    }),
  );

  state.importSkill.mockReset();
  state.importSkill.mockResolvedValue(
    AsyncResult.success({
      slug: "pasted-helper",
      imported: [
        {
          ...listResult.skills[0]!,
          id: "global:antigravity:pasted-helper",
          slug: "pasted-helper",
          name: "pasted-helper",
          displayName: "Pasted Helper",
        },
      ],
      catalogMeta: {
        title: "Pasted Helper",
        summary: "Imported helper skill.",
        category: "productivity",
      },
      importedFileCount: 1,
    }),
  );

  state.syncGlobalSkill.mockReset();
  state.syncGlobalSkill.mockResolvedValue(
    AsyncResult.success({
      synced: [
        { ...listResult.skills[0]!, id: "global:codex:human-writing", location: "codex" },
        {
          ...listResult.skills[0]!,
          id: "global:claudeAgent:human-writing",
          location: "claudeAgent",
        },
      ],
      skippedLocations: [],
    }),
  );

  state.toastAdd.mockReset();
};

async function closeDrawer() {
  await userEvent.click(page.getByRole("button", { name: "Close" }));
  await expect.element(page.getByTestId("skill-detail-drawer")).not.toBeInTheDocument();
}

describe("AgentSkillsSettingsPanel", () => {
  it("renders compact status bar, auto-grouped list with collapsed built-ins, search auto-expand, and slide-over detail drawer", async () => {
    resetMocks();
    await using screen = await render(<AgentSkillsSettingsPanel environmentId={ENV_ID} />);

    // Compact 1-line status bar
    await expect.element(screen.getByTestId("skills-stat-enabled")).toHaveTextContent("Auto 3 / 3");
    await expect
      .element(screen.getByTestId("skills-stat-tokens"))
      .toHaveTextContent("Catalog ~1,800 tok");
    await expect.element(screen.getByTestId("skills-token-warning-badge")).toBeVisible();

    // Drawer is closed by default on page load
    await expect.element(page.getByTestId("skill-detail-drawer")).not.toBeInTheDocument();

    // Project and global groups are expanded; built-in group is collapsed by default
    await expect.element(screen.getByTestId("skill-row-test-t3-app")).toBeVisible();
    await expect.element(screen.getByTestId("skill-row-human-writing")).toBeVisible();
    await expect.element(screen.getByTestId("skills-group-trigger-builtin")).toBeVisible();
    await expect.element(screen.getByTestId("skill-row-run-workflow")).not.toBeInTheDocument();

    // Minimalist list row: no provider tags or ~tok pills, only custom-in-N-projects hint
    await expect
      .element(screen.getByTestId("skill-row-project-off-hint-human-writing"))
      .toHaveTextContent("Custom in 1 project");
    expect(screen.getByTestId("skill-row-human-writing").element().textContent).not.toContain(
      "tok",
    );
    expect(screen.getByTestId("skill-row-human-writing").element().textContent).not.toContain(
      "Antigravity",
    );

    // Searching a built-in skill automatically expands the built-in group
    await userEvent.fill(screen.getByTestId("skills-search-input"), "dynamic workflow");
    await expect.element(screen.getByTestId("skill-row-run-workflow")).toBeVisible();
    await expect.element(screen.getByTestId("skill-row-human-writing")).not.toBeInTheDocument();

    // Clearing search collapses built-in group again
    await userEvent.clear(screen.getByTestId("skills-search-input"));
    await expect.element(screen.getByTestId("skill-row-human-writing")).toBeVisible();
    await expect.element(screen.getByTestId("skill-row-run-workflow")).not.toBeInTheDocument();

    // Switching global mode to Off on a list row does NOT open the drawer
    await userEvent.click(screen.getByTestId("skill-global-mode-human-writing-disabled"));
    expect(state.updateSettings).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        patch: {
          disabledGlobalSkillNames: ["human-writing"],
          standbyGlobalSkillNames: [],
        },
      },
    });
    await expect.element(page.getByTestId("skill-detail-drawer")).not.toBeInTheDocument();

    // Clicking the row opens the slide-over detail drawer with technical details & project mode controls
    await userEvent.click(screen.getByTestId("skill-row-button-human-writing"));
    await expect.element(page.getByTestId("skill-detail-drawer")).toBeVisible();
    await expect
      .element(page.getByTestId("skill-technical-details").getByText("Antigravity"))
      .toBeVisible();
    await expect
      .element(page.getByTestId("skill-technical-details").getByText(/~900 tok/))
      .toBeVisible();

    // Switch per-project mode to Off for Blog Studio inside drawer
    await userEvent.click(page.getByTestId(`skill-project-mode-${PROJ_WRITING}-disabled`));
    expect(state.updateSettings).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        patch: {
          disabledSkillsByProject: {
            [PROJ_ENG]: ["human-writing"],
            [PROJ_WRITING]: ["human-writing"],
          },
          standbySkillsByProject: {},
          autoSkillsByProject: {},
        },
      },
    });
  });

  it("supports project view switches, globally-off protection, and bidirectional bulk global toggles", async () => {
    const skills: ReadonlyArray<ManagedAgentSkillSummary> = [
      ...makeFixtureSkills(),
      {
        id: "global:antigravity:pelican-writer",
        slug: "pelican-writer",
        name: "pelican-writer",
        displayName: "Pelican Writer",
        description: "Article drafting workflow.",
        scope: "global",
        location: "antigravity",
        visibleProviders: ["antigravity"],
        displayPath: "~/.gemini/config/skills/pelican-writer/SKILL.md",
        writable: true,
        enabled: true,
        disabledProjectIds: [],
        estimatedCatalogTokens: 300,
        sizeBytes: 300,
        lineCount: 12,
        updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
        contentHash: "hash-pelican-1",
      },
      {
        id: "global:antigravity:paused-global",
        slug: "paused-global",
        name: "paused-global",
        displayName: "Paused Global",
        description: "Disabled globally.",
        scope: "global",
        location: "antigravity",
        visibleProviders: ["antigravity"],
        displayPath: "~/.gemini/config/skills/paused-global/SKILL.md",
        writable: true,
        enabled: false,
        disabledProjectIds: [],
        estimatedCatalogTokens: 150,
        sizeBytes: 200,
        lineCount: 10,
        updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
        contentHash: "hash-paused-1",
      },
    ];
    resetMocks({
      skills,
      disabledGlobalSkillNames: ["paused-global"],
      disabledSkillsByProject: {
        [PROJ_ENG]: ["human-writing"],
        [PROJ_WRITING]: ["pelican-writer"],
      },
    });

    await using screen = await render(
      <AgentSkillsSettingsPanel environmentId={ENV_ID} initialProjectId={PROJ_ENG} />,
    );

    // Project view bulk bar is visible
    await expect.element(screen.getByTestId("skills-project-bulk-bar")).toBeVisible();

    // Globally disabled skill shows "Globally off" and its per-project mode buttons are disabled
    await expect
      .element(screen.getByTestId("skill-globally-off-label-paused-global"))
      .toBeVisible();
    await expect.element(screen.getByTestId("skill-row-mode-paused-global-auto")).toBeDisabled();

    // Active global skill (pelican-writer) is sorted above inactive ones (human-writing, paused-global)
    const globalRows = screen
      .getByTestId("skills-group-global")
      .element()
      .querySelectorAll<HTMLElement>("[data-testid^='skill-row-']");
    const rowIds = Array.from(globalRows)
      .filter(
        (el) =>
          !el.dataset.testid?.startsWith("skill-row-button-") &&
          !el.dataset.testid?.startsWith("skill-row-mode-") &&
          !el.dataset.testid?.startsWith("skill-row-project-off-hint-"),
      )
      .map((el) => el.dataset.testid);
    expect(rowIds[0]).toBe("skill-row-pelican-writer");

    // Project-scoped skill row mode sets disabledSkillsByProject[PROJ_ENG]
    await userEvent.click(screen.getByTestId("skill-row-mode-test-t3-app-disabled"));
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        patch: {
          disabledSkillsByProject: {
            [PROJ_WRITING]: ["pelican-writer"],
            [PROJ_ENG]: ["human-writing", "test-t3-app"],
          },
          standbySkillsByProject: {},
          autoSkillsByProject: {},
        },
      },
    });

    // Bulk disable all global skills in PROJ_ENG (adds pelican-writer, skips globally-off paused-global)
    await userEvent.click(screen.getByTestId("skills-project-disable-all-global"));
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        patch: {
          disabledSkillsByProject: {
            [PROJ_WRITING]: ["pelican-writer"],
            [PROJ_ENG]: ["test-t3-app", "human-writing", "pelican-writer"],
          },
          standbySkillsByProject: {},
          autoSkillsByProject: {},
        },
      },
    });

    // Bulk restore all global skills in PROJ_ENG (keeps non-global test-t3-app and other project's overrides)
    await userEvent.click(screen.getByTestId("skills-project-restore-all-global"));
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        patch: {
          disabledSkillsByProject: {
            [PROJ_WRITING]: ["pelican-writer"],
            [PROJ_ENG]: ["test-t3-app"],
          },
          standbySkillsByProject: {},
          autoSkillsByProject: {},
        },
      },
    });
  });

  it("supports edit/save with optimistic lock conflict banner, creation with collapsed advanced options, deletion auto-closing drawer, and builtin read-only state", async () => {
    resetMocks();
    await using screen = await render(<AgentSkillsSettingsPanel environmentId={ENV_ID} />);

    // Open human-writing drawer
    await userEvent.click(screen.getByTestId("skill-row-button-human-writing"));
    await expect.element(page.getByTestId("skill-preview-content")).toBeVisible();

    // Switch to Edit mode and edit markdown
    await userEvent.click(page.getByTestId("skill-mode-edit"));
    await userEvent.fill(page.getByTestId("skill-editor-textarea"), "# Updated Human Writing\n");

    // Simulate optimistic lock conflict first
    state.writeSkill.mockResolvedValueOnce(
      AsyncResult.fail(
        new AgentSkillError({ code: "conflict", targetLabel: "global:antigravity:human-writing" }),
      ),
    );
    await userEvent.click(page.getByTestId("skill-save-button"));
    await expect.element(page.getByTestId("skill-conflict-banner")).toBeVisible();

    // Save succeeds on retry
    await userEvent.click(page.getByTestId("skill-save-button"));
    expect(state.writeSkill).toHaveBeenLastCalledWith(
      expect.objectContaining({
        environmentId: ENV_ID,
        input: expect.objectContaining({
          expectedHash: "hash-writing-1",
          content: "# Updated Human Writing\n",
        }),
      }),
    );

    // Delete custom skill via confirmation dialog -> drawer auto-closes
    await userEvent.click(page.getByTestId("skill-delete-button"));
    await expect.element(page.getByTestId("delete-skill-dialog")).toBeVisible();
    await userEvent.click(page.getByTestId("delete-skill-confirm"));
    expect(state.deleteSkill).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        target: { scope: "global", location: "antigravity", skillSlug: "human-writing" },
        expectedHash: "hash-updated",
      },
    });
    await expect.element(page.getByTestId("skill-detail-drawer")).not.toBeInTheDocument();

    // Expand built-in group and inspect built-in skill (read-only: badge shown, edit disabled, delete hidden)
    await userEvent.click(screen.getByTestId("skills-group-trigger-builtin"));
    await userEvent.click(screen.getByTestId("skill-row-button-run-workflow"));
    await expect.element(page.getByTestId("skill-readonly-badge")).toBeVisible();
    await expect.element(page.getByTestId("skill-mode-edit")).toBeDisabled();
    await expect.element(page.getByTestId("skill-delete-button")).not.toBeInTheDocument();
    await closeDrawer();

    // Create a new skill via simplified modal dialog (Advanced options collapsed by default)
    await userEvent.click(screen.getByTestId("skills-new-button"));
    await expect.element(page.getByTestId("create-skill-dialog")).toBeVisible();
    await expect.element(page.getByTestId("create-skill-location-select")).not.toBeInTheDocument();
    await userEvent.fill(page.getByTestId("create-skill-name-input"), "Release Guard");
    await userEvent.fill(
      page.getByTestId("create-skill-description-input"),
      "Verify tags before release.",
    );

    // Expanding Advanced options reveals target directory and path preview
    await userEvent.click(page.getByTestId("create-skill-advanced-trigger"));
    await expect.element(page.getByTestId("create-skill-location-select")).toBeVisible();
    await expect
      .element(page.getByTestId("create-skill-path-preview"))
      .toHaveTextContent("~/.gemini/config/skills/release-guard/SKILL.md");

    await userEvent.click(page.getByTestId("create-skill-submit"));
    expect(state.writeSkill).toHaveBeenLastCalledWith(
      expect.objectContaining({
        environmentId: ENV_ID,
        input: expect.objectContaining({
          target: { scope: "global", location: "antigravity", skillSlug: "release-guard" },
          expectedHash: null,
          createIfMissing: true,
        }),
      }),
    );
  });

  it("enforces read-only UI when settings:write permission is absent", async () => {
    resetMocks({ canWriteSettings: false });
    await using screen = await render(
      <AgentSkillsSettingsPanel environmentId={ENV_ID} initialProjectId={PROJ_ENG} />,
    );

    await expect.element(screen.getByTestId("skills-readonly-permission-banner")).toBeVisible();
    await expect.element(screen.getByTestId("skills-new-button")).toBeDisabled();
    await expect.element(screen.getByTestId("skills-project-disable-all-global")).toBeDisabled();
    await expect.element(screen.getByTestId("skills-project-restore-all-global")).toBeDisabled();
    await expect.element(screen.getByTestId("skill-row-mode-human-writing-auto")).toBeDisabled();

    await userEvent.click(screen.getByTestId("skill-row-button-human-writing"));
    await expect.element(page.getByTestId("skill-mode-edit")).toBeDisabled();
    await expect.element(page.getByTestId("skill-delete-button")).toBeDisabled();
    await expect.element(page.getByTestId("skill-drawer-global-mode-disabled")).toBeDisabled();
  });

  it("shows unsupported notice and avoids RPC calls on legacy servers without agentSkillsPanel capability", async () => {
    resetMocks({ agentSkillsPanelCapability: undefined });
    await using screen = await render(<AgentSkillsSettingsPanel environmentId={ENV_ID} />);

    await expect.element(screen.getByTestId("skills-unsupported-server")).toBeVisible();
    expect(state.listSkills).not.toHaveBeenCalled();
  });

  it("preserves unsaved drafts across closing/reopening drawer, skill switches, and typing during save", async () => {
    resetMocks();
    let resolveSave!: (value: unknown) => void;
    state.writeSkill.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );

    await using screen = await render(<AgentSkillsSettingsPanel environmentId={ENV_ID} />);
    await userEvent.click(screen.getByTestId("skill-row-button-human-writing"));
    await expect.element(page.getByTestId("skill-preview-content")).toBeVisible();

    // Edit human-writing draft
    await userEvent.click(page.getByTestId("skill-mode-edit"));
    await userEvent.fill(page.getByTestId("skill-editor-textarea"), "# Draft V1\n");

    // Close drawer, switch another skill's mode, reopen human-writing: draft must survive!
    await closeDrawer();
    await userEvent.click(screen.getByTestId("skill-global-mode-test-t3-app-standby"));
    await userEvent.click(screen.getByTestId("skill-row-button-human-writing"));
    await expect.element(page.getByTestId("skill-editor-textarea")).toHaveValue("# Draft V1\n");

    // Switch to test-t3-app and back to human-writing: draft must still be intact!
    await closeDrawer();
    await userEvent.click(screen.getByTestId("skill-row-button-test-t3-app"));
    await expect
      .element(page.getByTestId("skill-editor-textarea"))
      .toHaveValue("---\nname: test-t3-app\n---\n# Test T3 App\n");
    await closeDrawer();
    await userEvent.click(screen.getByTestId("skill-row-button-human-writing"));
    await expect.element(page.getByTestId("skill-editor-textarea")).toHaveValue("# Draft V1\n");

    // Click Save, keep typing while save is in flight, then resolve save
    await userEvent.click(page.getByTestId("skill-save-button"));
    await userEvent.fill(page.getByTestId("skill-editor-textarea"), "# Draft V1 + in-flight\n");
    resolveSave(
      AsyncResult.success({
        target: { scope: "global", location: "antigravity", skillSlug: "human-writing" },
        summary: { ...makeFixtureSkills()[0]!, contentHash: "hash-v2" },
      }),
    );

    // Newer in-flight keystrokes remain in editor and Save button stays enabled
    await expect
      .element(page.getByTestId("skill-editor-textarea"))
      .toHaveValue("# Draft V1 + in-flight\n");
    await expect.element(page.getByTestId("skill-save-button")).toBeEnabled();
  });

  it("serializes concurrent per-project switches without overwriting earlier toggles and disables Delete while loading", async () => {
    resetMocks();
    let resolveRead!: (value: unknown) => void;
    state.readSkill.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
    );

    await using screen = await render(
      <AgentSkillsSettingsPanel environmentId={ENV_ID} initialProjectId={PROJ_ENG} />,
    );

    // In initialProjectId=PROJ_ENG view, human-writing is blocked -> active tokens = 700 + 200 = 900 (< 1500)
    await expect
      .element(screen.getByTestId("skills-stat-tokens"))
      .toHaveTextContent("Catalog ~900 tok");
    await expect.element(screen.getByTestId("skills-token-warning-badge")).not.toBeInTheDocument();

    // Open human-writing drawer while read is pending: Delete button must be disabled
    await userEvent.click(screen.getByTestId("skill-row-button-human-writing"));
    await expect.element(page.getByTestId("skill-delete-button")).toBeDisabled();

    resolveRead(
      AsyncResult.success({
        target: { scope: "global", location: "antigravity", skillSlug: "human-writing" },
        summary: makeFixtureSkills()[0]!,
        content: "# Human Writing\n",
      }),
    );
    await expect.element(page.getByTestId("skill-delete-button")).toBeEnabled();

    // Fire concurrent project toggles inside drawer: unblock PROJ_ENG and block PROJ_WRITING back-to-back
    let resolveFirstUpdate!: (value: unknown) => void;
    state.updateSettings.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirstUpdate = resolve;
        }),
    );
    state.updateSettings.mockResolvedValueOnce(AsyncResult.success(undefined));

    await userEvent.click(page.getByTestId(`skill-project-mode-${PROJ_ENG}-auto`));
    await userEvent.click(page.getByTestId(`skill-project-mode-${PROJ_WRITING}-disabled`));

    resolveFirstUpdate(AsyncResult.success(undefined));

    await vi.waitFor(() => {
      expect(state.updateSettings).toHaveBeenCalledTimes(2);
    });
    expect(state.updateSettings).toHaveBeenNthCalledWith(1, {
      environmentId: ENV_ID,
      input: {
        patch: {
          disabledSkillsByProject: {},
          standbySkillsByProject: {},
          autoSkillsByProject: {},
        },
      },
    });
    expect(state.updateSettings).toHaveBeenNthCalledWith(2, {
      environmentId: ENV_ID,
      input: {
        patch: {
          disabledSkillsByProject: { [PROJ_WRITING]: ["human-writing"] },
          standbySkillsByProject: {},
          autoSkillsByProject: {},
        },
      },
    });
  });

  it("locks draft baseHash across drawer close/reopen and flags drift instead of overwriting external rev-2 edits", async () => {
    resetMocks();
    const baseSkills = makeFixtureSkills();
    let skillARevision: "rev-1" | "rev-2" = "rev-1";
    const skillAContentByRev = {
      "rev-1": "---\nname: human-writing\n---\n# Original V1\n",
      "rev-2": "---\nname: human-writing\n---\n# External V2\n",
    } as const;
    const skillAHashByRev = {
      "rev-1": "hash-rev-1",
      "rev-2": "hash-rev-2",
    } as const;

    state.listSkills.mockImplementation(async () =>
      AsyncResult.success(
        makeListResult(
          baseSkills.map((skill) =>
            skill.slug === "human-writing"
              ? { ...skill, contentHash: skillAHashByRev[skillARevision] }
              : skill,
          ),
        ),
      ),
    );

    state.readSkill.mockImplementation(
      async ({ input }: { input: { target: { skillSlug: string } } }) => {
        const slug = input.target.skillSlug;
        if (slug === "human-writing") {
          return AsyncResult.success({
            target: input.target,
            summary: { ...baseSkills[0]!, contentHash: skillAHashByRev[skillARevision] },
            content: skillAContentByRev[skillARevision],
          });
        }
        return AsyncResult.success({
          target: input.target,
          summary: baseSkills[1]!,
          content: "# Skill B\n",
        });
      },
    );

    state.writeSkill.mockImplementation(
      async ({ input }: { input: { expectedHash: string | null } }) => {
        if (input.expectedHash !== skillAHashByRev[skillARevision]) {
          return AsyncResult.fail(
            new AgentSkillError({
              code: "conflict",
              targetLabel: "global:antigravity:human-writing",
            }),
          );
        }
        return AsyncResult.success({
          target: { scope: "global", location: "antigravity", skillSlug: "human-writing" },
          summary: { ...baseSkills[0]!, contentHash: "hash-rev-3" },
        });
      },
    );

    await using screen = await render(<AgentSkillsSettingsPanel environmentId={ENV_ID} />);
    await userEvent.click(screen.getByTestId("skill-row-button-human-writing"));
    await expect.element(page.getByTestId("skill-mode-edit")).toBeVisible();
    await userEvent.click(page.getByTestId("skill-mode-edit"));

    // Edit A based on rev-1, then revert text back to rev-1 original text.
    const editor = page.getByTestId("skill-editor-textarea");
    await expect.element(editor).toHaveValue(skillAContentByRev["rev-1"]);
    await userEvent.fill(editor, "# Draft Edit On Rev 1\n");
    await userEvent.fill(editor, skillAContentByRev["rev-1"]);

    // Close drawer, open B while external editor updates A to rev-2.
    await closeDrawer();
    await userEvent.click(screen.getByTestId("skill-row-button-test-t3-app"));
    await expect.element(page.getByTestId("skill-editor-textarea")).toHaveValue("# Skill B\n");
    skillARevision = "rev-2";

    // Reopen A: old rev-1 draft is preserved, drift conflict banner appears immediately,
    // and Save sends expectedHash = "hash-rev-1".
    await closeDrawer();
    await userEvent.click(screen.getByTestId("skill-row-button-human-writing"));
    await expect
      .element(page.getByTestId("skill-editor-textarea"))
      .toHaveValue(skillAContentByRev["rev-1"]);
    await expect.element(page.getByTestId("skill-conflict-banner")).toBeVisible();
    await expect.element(page.getByTestId("skill-save-button")).toBeEnabled();

    await userEvent.click(page.getByTestId("skill-save-button"));
    await vi.waitFor(() => {
      expect(state.writeSkill).toHaveBeenCalledTimes(1);
    });
    expect(state.writeSkill).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          expectedHash: "hash-rev-1",
        }),
      }),
    );

    // Reloading A clears A's drifted draft and loads external rev-2 cleanly.
    await userEvent.click(page.getByTestId("skill-conflict-reload-button"));
    await expect
      .element(page.getByTestId("skill-editor-textarea"))
      .toHaveValue(skillAContentByRev["rev-2"]);
    await expect.element(page.getByTestId("skill-conflict-banner")).not.toBeInTheDocument();
  });

  it("isolates async save conflicts and completions per skill without leaking banners or hijacking selection", async () => {
    resetMocks();
    const baseSkills = makeFixtureSkills();
    state.listSkills.mockResolvedValue(AsyncResult.success(makeListResult(baseSkills)));
    state.readSkill.mockImplementation(
      async ({ input }: { input: { target: { skillSlug: string } } }) => {
        const match = baseSkills.find((s) => s.slug === input.target.skillSlug) ?? baseSkills[0]!;
        return AsyncResult.success({
          target: input.target,
          summary: match,
          content: `# Initial ${match.slug}\n`,
        });
      },
    );

    await using screen = await render(<AgentSkillsSettingsPanel environmentId={ENV_ID} />);
    await userEvent.click(screen.getByTestId("skill-row-button-human-writing"));
    await expect.element(page.getByTestId("skill-mode-edit")).toBeVisible();
    await userEvent.click(page.getByTestId("skill-mode-edit"));

    // 1. Start saving A (pending), switch to B and edit B, then resolve A with conflict.
    let resolveSaveA!: (value: unknown) => void;
    state.writeSkill.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSaveA = resolve;
        }),
    );

    await userEvent.fill(page.getByTestId("skill-editor-textarea"), "# Unsaved A Conflict\n");
    await userEvent.click(page.getByTestId("skill-save-button"));

    await closeDrawer();
    await userEvent.click(screen.getByTestId("skill-row-button-test-t3-app"));
    await expect
      .element(page.getByTestId("skill-editor-textarea"))
      .toHaveValue("# Initial test-t3-app\n");
    await userEvent.fill(page.getByTestId("skill-editor-textarea"), "# Active Draft B\n");

    resolveSaveA(
      AsyncResult.fail(
        new AgentSkillError({ code: "conflict", targetLabel: "global:antigravity:human-writing" }),
      ),
    );

    await vi.waitFor(() => {
      expect(state.writeSkill).toHaveBeenCalledTimes(1);
    });
    await expect.element(page.getByTestId("skill-conflict-banner")).not.toBeInTheDocument();
    await expect
      .element(page.getByTestId("skill-editor-textarea"))
      .toHaveValue("# Active Draft B\n");

    // Reopen A: shows A's conflict banner, and Reload clears ONLY A (preserving B's draft).
    await closeDrawer();
    await userEvent.click(screen.getByTestId("skill-row-button-human-writing"));
    await expect.element(page.getByTestId("skill-conflict-banner")).toBeVisible();
    await userEvent.click(page.getByTestId("skill-conflict-reload-button"));
    await expect.element(page.getByTestId("skill-conflict-banner")).not.toBeInTheDocument();

    // 2. Start saving A (pending), switch back to B, then resolve A with success.
    await userEvent.fill(page.getByTestId("skill-editor-textarea"), "# Saved A Late\n");
    let resolveLateSuccessA!: (value: unknown) => void;
    state.writeSkill.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLateSuccessA = resolve;
        }),
    );
    await userEvent.click(page.getByTestId("skill-save-button"));

    await closeDrawer();
    await userEvent.click(screen.getByTestId("skill-row-button-test-t3-app"));
    await expect
      .element(page.getByTestId("skill-editor-textarea"))
      .toHaveValue("# Active Draft B\n");

    resolveLateSuccessA(
      AsyncResult.success({
        target: { scope: "global", location: "antigravity", skillSlug: "human-writing" },
        summary: { ...baseSkills[0]!, contentHash: "hash-a-saved" },
      }),
    );

    await vi.waitFor(() => {
      expect(state.listSkills.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
    await expect
      .element(page.getByTestId("skill-editor-textarea"))
      .toHaveValue("# Active Draft B\n");
    await expect
      .element(
        page.getByTestId("skill-detail-drawer").getByRole("heading", { name: "Test T3 App" }),
      )
      .toBeVisible();
  });

  it("ignores stale pre-save readSkill responses after a save succeeds without overwriting saved edits or falsely flagging drift", async () => {
    resetMocks();
    const baseSkills = makeFixtureSkills();
    state.listSkills.mockResolvedValue(AsyncResult.success(makeListResult(baseSkills)));

    let readACount = 0;
    let resolveStaleReadA!: (value: unknown) => void;
    state.readSkill.mockImplementation(
      async ({ input }: { input: { target: { skillSlug: string } } }) => {
        if (input.target.skillSlug === "human-writing") {
          readACount += 1;
          if (readACount === 1) {
            return AsyncResult.success({
              target: input.target,
              summary: { ...baseSkills[0]!, contentHash: "hash-v1" },
              content: "# Before\n",
            });
          }
          return new Promise((resolve) => {
            resolveStaleReadA = resolve;
          });
        }
        return AsyncResult.success({
          target: input.target,
          summary: baseSkills[1]!,
          content: "# Skill B\n",
        });
      },
    );

    let resolveSaveA!: (value: unknown) => void;
    state.writeSkill.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSaveA = resolve;
        }),
    );

    await using screen = await render(<AgentSkillsSettingsPanel environmentId={ENV_ID} />);
    await userEvent.click(screen.getByTestId("skill-row-button-human-writing"));
    await expect.element(page.getByTestId("skill-mode-edit")).toBeVisible();
    await userEvent.click(page.getByTestId("skill-mode-edit"));
    await expect.element(page.getByTestId("skill-editor-textarea")).toHaveValue("# Before\n");

    // 1. Edit A to "# Draft" and click Save (stays pending).
    await userEvent.fill(page.getByTestId("skill-editor-textarea"), "# Draft\n");
    await userEvent.click(page.getByTestId("skill-save-button"));

    // 2. Switch to B, then back to A -> starts a delayed stale readSkill(A) while Save is still in flight.
    await closeDrawer();
    await userEvent.click(screen.getByTestId("skill-row-button-test-t3-app"));
    await expect.element(page.getByTestId("skill-editor-textarea")).toHaveValue("# Skill B\n");
    await closeDrawer();
    await userEvent.click(screen.getByTestId("skill-row-button-human-writing"));
    await vi.waitFor(() => {
      expect(readACount).toBe(2);
    });

    // 3. Save resolves FIRST with hash-v2 -> readLoading settles immediately and editor shows "# Draft".
    resolveSaveA(
      AsyncResult.success({
        target: { scope: "global", location: "antigravity", skillSlug: "human-writing" },
        summary: { ...baseSkills[0]!, contentHash: "hash-v2" },
      }),
    );
    await expect.element(page.getByTestId("skill-editor-textarea")).toHaveValue("# Draft\n");
    await expect.element(page.getByTestId("skill-conflict-banner")).not.toBeInTheDocument();
    await expect.element(page.getByTestId("skill-delete-button")).toBeEnabled();

    // 4. Stale pre-save read (v1) finally resolves late: must NOT overwrite "# Draft" back to "# Before".
    resolveStaleReadA(
      AsyncResult.success({
        target: { scope: "global", location: "antigravity", skillSlug: "human-writing" },
        summary: { ...baseSkills[0]!, contentHash: "hash-v1" },
        content: "# Before\n",
      }),
    );

    await Promise.resolve();
    await Promise.resolve();
    await expect.element(page.getByTestId("skill-editor-textarea")).toHaveValue("# Draft\n");
    await expect.element(page.getByTestId("skill-conflict-banner")).not.toBeInTheDocument();

    // 5. Typing again on top of saved v2 works cleanly with baseHash=hash-v2 (no false drift banner).
    await userEvent.fill(page.getByTestId("skill-editor-textarea"), "# Draft + Followup\n");
    await expect
      .element(page.getByTestId("skill-editor-textarea"))
      .toHaveValue("# Draft + Followup\n");
    await expect.element(page.getByTestId("skill-conflict-banner")).not.toBeInTheDocument();
    await expect.element(page.getByTestId("skill-save-button")).toBeEnabled();
  });

  it("isolates read errors per skill so a late save completion on skill A never clears skill B's io_error", async () => {
    resetMocks();
    const baseSkills = makeFixtureSkills();
    state.listSkills.mockResolvedValue(AsyncResult.success(makeListResult(baseSkills)));
    state.readSkill.mockImplementation(
      async ({ input }: { input: { target: { skillSlug: string } } }) => {
        if (input.target.skillSlug === "test-t3-app") {
          return AsyncResult.fail(
            new AgentSkillError({
              code: "io_error",
              targetLabel: "project:proj-1:agents:test-t3-app",
              cause: new Error("Simulated disk read failure"),
            }),
          );
        }
        return AsyncResult.success({
          target: input.target,
          summary: baseSkills[0]!,
          content: "# Skill A\n",
        });
      },
    );

    let resolveSaveA!: (value: unknown) => void;
    state.writeSkill.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSaveA = resolve;
        }),
    );

    await using screen = await render(<AgentSkillsSettingsPanel environmentId={ENV_ID} />);
    await userEvent.click(screen.getByTestId("skill-row-button-human-writing"));
    await expect.element(page.getByTestId("skill-mode-edit")).toBeVisible();
    await userEvent.click(page.getByTestId("skill-mode-edit"));
    await userEvent.fill(page.getByTestId("skill-editor-textarea"), "# Skill A Edited\n");
    await userEvent.click(page.getByTestId("skill-save-button"));

    // Switch to B while A's save is still pending; B fails to read with io_error.
    await closeDrawer();
    await userEvent.click(screen.getByTestId("skill-row-button-test-t3-app"));
    await expect.element(page.getByTestId("skill-read-error")).toBeVisible();
    await expect.element(page.getByTestId("skill-editor-textarea")).not.toBeInTheDocument();
    await expect.element(page.getByTestId("skill-save-button")).toBeDisabled();
    await expect.element(page.getByTestId("skill-delete-button")).toBeDisabled();

    // Now let A's save succeed: B must STILL show its read error and must NOT render an empty textarea.
    resolveSaveA(
      AsyncResult.success({
        target: { scope: "global", location: "antigravity", skillSlug: "human-writing" },
        summary: { ...baseSkills[0]!, contentHash: "hash-a-v2" },
      }),
    );
    await vi.waitFor(() => {
      expect(state.listSkills.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
    await expect.element(page.getByTestId("skill-read-error")).toBeVisible();
    await expect.element(page.getByTestId("skill-editor-textarea")).not.toBeInTheDocument();
    await expect.element(page.getByTestId("skill-save-button")).toBeDisabled();
    await expect.element(page.getByTestId("skill-delete-button")).toBeDisabled();
  });

  it("locks bulk actions during refresh and uses latest queued disabledGlobalSkillNames so newly enabled global skills are not missed", async () => {
    const skills: ReadonlyArray<ManagedAgentSkillSummary> = [
      ...makeFixtureSkills(),
      {
        id: "global:antigravity:pelican-writer",
        slug: "pelican-writer",
        name: "pelican-writer",
        displayName: "Pelican Writer",
        description: "Article drafting workflow.",
        scope: "global",
        location: "antigravity",
        visibleProviders: ["antigravity"],
        displayPath: "~/.gemini/config/skills/pelican-writer/SKILL.md",
        writable: true,
        enabled: true,
        disabledProjectIds: [],
        estimatedCatalogTokens: 300,
        sizeBytes: 300,
        lineCount: 12,
        updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
        contentHash: "hash-pelican-1",
      },
      {
        id: "global:antigravity:paused-global",
        slug: "paused-global",
        name: "paused-global",
        displayName: "Paused Global",
        description: "Initially disabled globally.",
        scope: "global",
        location: "antigravity",
        visibleProviders: ["antigravity"],
        displayPath: "~/.gemini/config/skills/paused-global/SKILL.md",
        writable: true,
        enabled: false,
        disabledProjectIds: [],
        estimatedCatalogTokens: 150,
        sizeBytes: 200,
        lineCount: 10,
        updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
        contentHash: "hash-paused-1",
      },
    ];
    resetMocks({
      skills,
      disabledGlobalSkillNames: ["paused-global"],
      disabledSkillsByProject: {},
    });

    await using screen = await render(
      <AgentSkillsSettingsPanel environmentId={ENV_ID} initialProjectId={PROJ_ENG} />,
    );
    await expect.element(screen.getByTestId("skills-project-disable-all-global")).toBeEnabled();

    // Hold the next listSkills reload after enabling paused-global in the drawer.
    let resolveDelayedList!: (value: unknown) => void;
    state.listSkills.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDelayedList = resolve;
        }),
    );

    await userEvent.click(screen.getByTestId("skill-row-button-paused-global"));
    await userEvent.click(page.getByTestId("skill-drawer-global-mode-auto"));
    await closeDrawer();

    // While list reload is still in flight, bulk button must stay locked.
    await expect.element(screen.getByTestId("skills-project-disable-all-global")).toBeDisabled();

    // Even if the list payload still carries stale enabled: false for paused-global,
    // bulk disable must read latest disabledGlobalSkillNames ([]) and include paused-global.
    resolveDelayedList(AsyncResult.success(makeListResult(skills)));
    await expect.element(screen.getByTestId("skills-project-disable-all-global")).toBeEnabled();

    await userEvent.click(screen.getByTestId("skills-project-disable-all-global"));
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        patch: {
          disabledSkillsByProject: {
            [PROJ_ENG]: ["human-writing", "pelican-writer", "paused-global"],
          },
          standbySkillsByProject: {},
          autoSkillsByProject: {},
        },
      },
    });
  });

  it("skips global skills colliding with project-only skills during bulk disable/restore and notifies via toast", async () => {
    const collidingSkills: ReadonlyArray<ManagedAgentSkillSummary> = [
      {
        ...makeFixtureSkills()[0]!,
        id: "global:antigravity:human-writing",
        slug: "human-writing",
        name: "human-writing",
        displayName: "Human Writing",
        enabled: true,
        disabledProjectIds: [],
      },
      {
        ...makeFixtureSkills()[0]!,
        id: "global:antigravity:review",
        slug: "review",
        name: "review",
        displayName: "Global Review",
        enabled: true,
        disabledProjectIds: [],
      },
      {
        ...makeFixtureSkills()[1]!,
        id: `project:${PROJ_ENG}:agents:review`,
        slug: "review",
        name: "review",
        displayName: "Project Review",
        projectId: PROJ_ENG,
        projectTitle: "T3 Code",
        enabled: true,
        disabledProjectIds: [],
      },
    ];
    resetMocks({
      skills: collidingSkills,
      disabledSkillsByProject: {},
    });

    await using screen = await render(
      <AgentSkillsSettingsPanel environmentId={ENV_ID} initialProjectId={PROJ_ENG} />,
    );

    // Bulk disable skips colliding global "review" and notifies user via toast.
    await userEvent.click(screen.getByTestId("skills-project-disable-all-global"));
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        patch: {
          disabledSkillsByProject: {
            [PROJ_ENG]: ["human-writing"],
          },
          standbySkillsByProject: {},
          autoSkillsByProject: {},
        },
      },
    });
    expect(state.toastAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "info",
        title: "Skipped 1 global skill with the same name as a project skill",
      }),
    );

    // Simulate both "human-writing" and project-only "review" disabled in PROJ_ENG.
    state.toastAdd.mockClear();
    state.disabledSkillsByProject = { [PROJ_ENG]: ["human-writing", "review"] };
    state.listSkills.mockResolvedValue(
      AsyncResult.success(
        makeListResult(
          collidingSkills.map((skill) => ({
            ...skill,
            disabledProjectIds: [PROJ_ENG],
          })),
        ),
      ),
    );
    await userEvent.click(screen.getByTestId("skills-refresh-button"));
    await expect.element(screen.getByTestId("skills-project-restore-all-global")).toBeEnabled();

    // Bulk restore removes "human-writing" only, preserves project "review", and shows toast.
    await userEvent.click(screen.getByTestId("skills-project-restore-all-global"));
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        patch: {
          disabledSkillsByProject: {
            [PROJ_ENG]: ["review"],
          },
          standbySkillsByProject: {},
          autoSkillsByProject: {},
        },
      },
    });
    expect(state.toastAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "info",
        title: "Skipped 1 global skill with the same name as a project skill",
      }),
    );
  });

  it("falls back cleanly to All (Global) when initialProjectId does not exist and never writes to the stale project id", async () => {
    const removedProjectId = ProjectId.make("proj-removed");
    resetMocks({
      disabledSkillsByProject: {},
    });

    await using screen = await render(
      <AgentSkillsSettingsPanel environmentId={ENV_ID} initialProjectId={removedProjectId} />,
    );

    await expect
      .element(screen.getByTestId("skills-project-filter"))
      .toHaveTextContent("All (Global)");
    await expect.element(screen.getByTestId("skills-project-bulk-bar")).not.toBeInTheDocument();
    await expect.element(screen.getByTestId("skill-row-test-t3-app")).toBeVisible();

    // Row mode switch must operate as a global toggle, never writing to disabledSkillsByProject["proj-removed"].
    await userEvent.click(screen.getByTestId("skill-global-mode-human-writing-disabled"));
    expect(state.updateSettings).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        patch: {
          disabledGlobalSkillNames: ["human-writing"],
          standbyGlobalSkillNames: [],
        },
      },
    });
  });

  it("keeps drawer editor and actions reachable on a 390x844 mobile viewport even with a very long description", async () => {
    const longDescription =
      "这是一段用于验证窄屏下抽屉固定头部不会被超长简介撑爆的中文说明文本，包含多轮业务背景、触发条件与使用注意事项。".repeat(
        25,
      );
    const skills = makeFixtureSkills().map((skill) =>
      skill.slug === "human-writing" ? { ...skill, description: longDescription } : skill,
    );
    resetMocks({ skills });

    await page.viewport(390, 844);
    await using screen = await render(<AgentSkillsSettingsPanel environmentId={ENV_ID} />);

    await userEvent.click(screen.getByTestId("skill-row-button-human-writing"));
    await expect.element(page.getByTestId("skill-detail-drawer")).toBeVisible();
    await expect.element(page.getByTestId("skill-drawer-description")).toBeVisible();

    const scrollBody = page.getByTestId("skill-drawer-scroll-body").element() as HTMLElement;
    const header = page
      .getByTestId("skill-detail-drawer")
      .element()
      .querySelector<HTMLElement>('[data-slot="sheet-header"]');

    expect(header).not.toBeNull();
    expect(header!.getBoundingClientRect().height).toBeLessThan(220);
    expect(scrollBody.clientHeight).toBeGreaterThan(450);
    expect(scrollBody.scrollHeight).toBeGreaterThan(scrollBody.clientHeight);

    // Editor controls inside the scrollable body remain interactive on 390x844.
    await userEvent.click(page.getByTestId("skill-mode-edit"));
    await userEvent.fill(page.getByTestId("skill-editor-textarea"), "# Edited On Mobile\n");
    await userEvent.click(page.getByTestId("skill-save-button"));
    expect(state.writeSkill).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId: ENV_ID,
        input: expect.objectContaining({
          content: "# Edited On Mobile\n",
        }),
      }),
    );

    await page.viewport(1280, 720);
  });

  it("supports category filtering, star toggle, plain card editing on builtin skills, auto-organize, cross-model sync, and import dialog", async () => {
    const annotatedSkills: ReadonlyArray<ManagedAgentSkillSummary> = [
      {
        ...makeFixtureSkills()[0]!,
        catalogMeta: {
          title: "Natural Writer",
          summary: "Rewrite technical drafts into clear articles.",
          whenToUse: "When polishing long-form posts",
          category: "writing",
          tags: ["writing"],
          starred: true,
        },
      },
      {
        ...makeFixtureSkills()[1]!,
        catalogMeta: {
          title: "App QA Runner",
          summary: "Verify UI regressions in headless Chromium.",
          category: "coding",
        },
      },
      makeFixtureSkills()[2]!,
    ];
    resetMocks({ skills: annotatedSkills });

    await using screen = await render(
      <AgentSkillsSettingsPanel environmentId={ENV_ID} embeddedInHub />,
    );

    // Hub mode renders directly without SettingsPageContainer wrapper
    await expect.element(screen.getByTestId("skills-page-container")).not.toBeInTheDocument();

    // Category filter pills filter visible rows cleanly
    await expect.element(screen.getByTestId("skills-category-bar")).toBeVisible();
    await userEvent.click(screen.getByTestId("skills-category-pill-writing"));
    await expect.element(screen.getByTestId("skill-row-human-writing")).toBeVisible();
    await expect.element(screen.getByTestId("skill-row-test-t3-app")).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId("skills-category-pill-all"));
    await expect.element(screen.getByTestId("skill-row-test-t3-app")).toBeVisible();

    // Star button toggles favorite using field-level merge without opening the drawer
    await userEvent.click(screen.getByTestId("skill-star-button-human-writing"));
    expect(state.updateCatalogMeta).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId: ENV_ID,
        input: {
          target: { scope: "global", location: "antigravity", skillSlug: "human-writing" },
          meta: { starred: false },
          merge: true,
        },
      }),
    );
    await expect.element(page.getByTestId("skill-detail-drawer")).not.toBeInTheDocument();

    // Batch auto-organize sends only unorganized skill(s) (run-workflow)
    await userEvent.click(screen.getByTestId("skills-auto-describe-button"));
    expect(state.autoDescribeSkills).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId: ENV_ID,
        input: expect.objectContaining({
          targets: [{ scope: "builtin", location: "antigravity", skillSlug: "run-workflow" }],
          overwriteExisting: false,
        }),
      }),
    );

    // Open global skill drawer and click 1-click Sync to all models
    await userEvent.click(screen.getByTestId("skill-row-button-human-writing"));
    await expect.element(page.getByTestId("skill-global-sync-section")).toBeVisible();
    await userEvent.click(page.getByTestId("skill-sync-all-button"));
    expect(state.syncGlobalSkill).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        skillSlug: "human-writing",
        sourceLocation: "antigravity",
        targetLocations: ["codex", "claudeAgent"],
        overwriteExisting: false,
      },
    });

    // Edit plain-language card inside drawer and save
    await userEvent.click(page.getByTestId("skill-card-edit-toggle"));
    await userEvent.fill(page.getByTestId("skill-card-title-input"), "Editorial Assistant");
    await userEvent.fill(page.getByTestId("skill-card-summary-input"), "Clean prose editor.");
    await userEvent.click(page.getByTestId("skill-card-save-button"));
    expect(state.updateCatalogMeta).toHaveBeenLastCalledWith(
      expect.objectContaining({
        environmentId: ENV_ID,
        input: expect.objectContaining({
          meta: expect.objectContaining({
            title: "Editorial Assistant",
            summary: "Clean prose editor.",
            autoGenerated: false,
          }),
        }),
      }),
    );
    await closeDrawer();

    // Open Import Skill Dialog -> Paste tab -> submit across all 3 models
    await userEvent.click(screen.getByTestId("skills-import-button"));
    await expect.element(page.getByTestId("import-skill-dialog")).toBeVisible();
    await userEvent.click(page.getByTestId("import-skill-tab-paste"));
    await userEvent.fill(
      page.getByTestId("import-skill-paste-textarea"),
      "# Pasted Helper\n\nHelps organize daily tasks.\n",
    );
    await userEvent.fill(page.getByTestId("import-skill-human-title-input"), "Daily Helper");
    await userEvent.click(page.getByTestId("import-skill-submit"));
    expect(state.importSkill).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId: ENV_ID,
        input: expect.objectContaining({
          source: {
            kind: "paste",
            content: "# Pasted Helper\n\nHelps organize daily tasks.\n",
          },
          scope: "global",
          globalLocations: ["antigravity", "codex", "claudeAgent"],
          initialMode: "standby",
          catalogMeta: { title: "Daily Helper" },
        }),
      }),
    );

    // P2 #9: Canceling the import dialog resets overwrite toggle & textarea on reopen.
    await userEvent.click(screen.getByTestId("skills-import-button"));
    await userEvent.click(page.getByTestId("import-skill-tab-paste"));
    await userEvent.fill(page.getByTestId("import-skill-paste-textarea"), "# Abandoned Draft\n");
    await userEvent.click(page.getByTestId("import-skill-overwrite-switch"));
    await userEvent.click(page.getByRole("button", { name: "Cancel" }));
    await expect.element(page.getByTestId("import-skill-dialog")).not.toBeInTheDocument();

    await userEvent.click(screen.getByTestId("skills-import-button"));
    await expect.element(page.getByTestId("import-skill-overwrite-switch")).not.toBeChecked();
    await userEvent.click(page.getByTestId("import-skill-tab-paste"));
    await expect.element(page.getByTestId("import-skill-paste-textarea")).toHaveValue("");
  });

  it("supports 3-state Standby mode and Global x Project overview matrix with cell overrides and column bulk actions", async () => {
    const skills: ReadonlyArray<ManagedAgentSkillSummary> = [
      {
        ...makeFixtureSkills()[0]!,
        enabled: false,
        globalMode: "standby",
        disabledProjectIds: [],
        standbyProjectIds: [],
        autoProjectIds: [PROJ_WRITING],
      },
      makeFixtureSkills()[1]!,
      makeFixtureSkills()[2]!,
    ];
    resetMocks({
      skills,
      standbyGlobalSkillNames: ["human-writing"],
      disabledSkillsByProject: {},
      autoSkillsByProject: { [PROJ_WRITING]: ["human-writing"] },
    });

    await using screen = await render(
      <AgentSkillsSettingsPanel environmentId={ENV_ID} embeddedInHub />,
    );

    // Stats bar reflects standby count and token savings
    await expect
      .element(screen.getByTestId("skills-stat-standby"))
      .toHaveTextContent("Standby 1 (saves ~900 tok)");

    // Switch to Project Matrix view
    await userEvent.click(screen.getByTestId("skills-view-tab-matrix"));
    await expect.element(screen.getByTestId("skills-project-matrix")).toBeVisible();
    await expect
      .element(screen.getByTestId(`skills-matrix-cell-human-writing-${PROJ_WRITING}`))
      .toHaveAttribute("data-mode", "auto");
    await expect
      .element(screen.getByTestId(`skills-matrix-cell-human-writing-${PROJ_WRITING}`))
      .toHaveAttribute("data-overridden", "true");
    await expect
      .element(screen.getByTestId(`skills-matrix-cell-human-writing-${PROJ_ENG}`))
      .toHaveAttribute("data-mode", "standby");

    // Promote human-writing to Auto in PROJ_ENG via matrix cell menu
    await userEvent.click(screen.getByTestId(`skills-matrix-cell-human-writing-${PROJ_ENG}`));
    await userEvent.click(
      page.getByTestId(`skills-matrix-cell-option-human-writing-${PROJ_ENG}-auto`),
    );
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        patch: {
          disabledSkillsByProject: {},
          standbySkillsByProject: {},
          autoSkillsByProject: {
            [PROJ_WRITING]: ["human-writing"],
            [PROJ_ENG]: ["human-writing"],
          },
        },
      },
    });

    // Reset PROJ_WRITING cell to follow global default (standby)
    await userEvent.click(screen.getByTestId(`skills-matrix-cell-human-writing-${PROJ_WRITING}`));
    await userEvent.click(
      page.getByTestId(`skills-matrix-cell-inherit-human-writing-${PROJ_WRITING}`),
    );
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        patch: {
          disabledSkillsByProject: {},
          standbySkillsByProject: {},
          autoSkillsByProject: {
            [PROJ_ENG]: ["human-writing"],
          },
        },
      },
    });
  });

  it("degrades to 2-state controls and omits standby/auto patch fields on legacy servers without agentSkillsStandby", async () => {
    const disabledSkill: ManagedAgentSkillSummary = {
      ...makeFixtureSkills()[0]!,
      enabled: false,
      globalMode: "disabled",
    };
    resetMocks({
      agentSkillsPanelCapability: true,
      agentSkillsStandbyCapability: undefined,
      skills: [disabledSkill, makeFixtureSkills()[1]!],
      disabledGlobalSkillNames: ["human-writing"],
      disabledSkillsByProject: {},
    });

    await using screen = await render(<AgentSkillsSettingsPanel environmentId={ENV_ID} />);

    await expect.element(screen.getByTestId("skills-stat-standby")).not.toBeInTheDocument();
    await expect
      .element(screen.getByTestId("skill-global-mode-human-writing-standby"))
      .not.toBeInTheDocument();
    await expect.element(screen.getByTestId("skill-global-mode-human-writing-auto")).toBeVisible();

    // Enabling a disabled skill on a legacy server only sends disabledGlobalSkillNames.
    await userEvent.click(screen.getByTestId("skill-global-mode-human-writing-auto"));
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        patch: {
          disabledGlobalSkillNames: [],
        },
      },
    });

    // Import dialog hides initial mode toggle and omits initialMode on legacy servers.
    await userEvent.click(screen.getByTestId("skills-import-button"));
    await expect.element(page.getByTestId("import-skill-mode-standby")).not.toBeInTheDocument();
    await userEvent.click(page.getByTestId("import-skill-tab-paste"));
    await userEvent.fill(
      page.getByTestId("import-skill-paste-textarea"),
      "---\nname: legacy-import\ndescription: Works on older server\n---\nBody\n",
    );
    await userEvent.click(page.getByTestId("import-skill-submit"));
    const importCall = state.importSkill.mock.calls.at(-1)?.[0] as {
      readonly input: Record<string, unknown>;
    };
    expect(importCall?.input).not.toHaveProperty("initialMode");
  });
});
