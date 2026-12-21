import "../../index.css";

import { RegistryContext } from "@effect/atom-react";
import {
  AgentRuleError,
  AuthSettingsWriteScope,
  EnvironmentId,
  ProjectId,
  type AgentRuleTarget,
  type ListAgentRulesResult,
  type ReadAgentRuleResult,
  type SyncGlobalAgentRulesInput,
  type WriteAgentRuleInput,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render as baseRender, type RenderOptions } from "../../../test/render";
import type { ReactNode } from "react";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { SessionStatsPopover } from "../chat/SessionStatsPopover";
import { TooltipProvider } from "../ui/tooltip";
import { clearAgentRuleDrafts } from "./agentRulesDraftStore";
import { AgentRulesSettingsPanel } from "./AgentRulesSettingsPanel";

const ENV_ID = EnvironmentId.make("env-rules");
const ENV_B_ID = EnvironmentId.make("env-rules-b");
const PROJ_ALPHA = ProjectId.make("proj-alpha");
const PROJ_BETA = ProjectId.make("proj-beta");
const PROJ_ARCHIVED = ProjectId.make("proj-archived");

const state = vi.hoisted(() => ({
  canRead: true,
  canWriteFs: true,
  canWriteSettings: true,
  canSync: true,
  listRules: vi.fn(),
  readRule: vi.fn(),
  writeRule: vi.fn(),
  syncGlobalRules: vi.fn(),
  toastAdd: vi.fn(),
}));

const readPermAtom = Atom.make(true).pipe(Atom.keepAlive);
const writePermAtom = Atom.make(true).pipe(Atom.keepAlive);
const syncPermAtom = Atom.make(true).pipe(Atom.keepAlive);

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      listAgentRules: {
        ...actual.serverEnvironment.listAgentRules,
        permissionAtom: () => readPermAtom,
      },
      writeAgentRule: {
        ...actual.serverEnvironment.writeAgentRule,
        permissionAtom: () => writePermAtom,
      },
      syncGlobalAgentRules: {
        ...actual.serverEnvironment.syncGlobalAgentRules,
        permissionAtom: () => syncPermAtom,
      },
    },
  };
});

vi.mock(import("../../state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironmentScope: ((_envId: unknown, scope: unknown) =>
      scope === AuthSettingsWriteScope ? state.canWriteSettings : true) as never,
    readEnvironmentScope: ((_envId: unknown, scope: unknown) =>
      scope === AuthSettingsWriteScope ? state.canWriteSettings : true) as never,
  };
});

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((_command: unknown, options?: { readonly label?: string }) => {
    switch (options?.label) {
      case "list agent rules":
        return state.listRules;
      case "read agent rule":
        return state.readRule;
      case "write agent rule":
        return state.writeRule;
      case "sync global agent rules":
        return state.syncGlobalRules;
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

vi.mock(import("./settingsLayout"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    SettingsPageContainer: (({ children }: { children: ReactNode }) => (
      <div data-testid="rules-page-container">{children}</div>
    )) as never,
  };
});

function render(ui: ReactNode, options?: RenderOptions) {
  return baseRender(
    <RegistryContext.Provider value={appAtomRegistry}>
      <TooltipProvider delay={0}>{ui}</TooltipProvider>
    </RegistryContext.Provider>,
    options,
  );
}

function makeDefaultListResult(includeArchived = false): ListAgentRulesResult {
  const activeProjects: ListAgentRulesResult["projectRules"] = [
    {
      projectId: PROJ_ALPHA,
      projectTitle: "Alpha Studio",
      workspaceRoot: "/work/alpha-studio",
      archived: false,
      files: [
        {
          file: "AGENTS.md",
          exists: true,
          sizeBytes: 180,
          lineCount: 8,
          updatedAt: "2026-12-01T10:00:00.000Z",
          contentHash: "hash-alpha-agents",
          isAgentsPointer: false,
        },
        {
          file: "CLAUDE.md",
          exists: false,
          sizeBytes: 0,
          lineCount: 0,
          updatedAt: null,
          contentHash: null,
          isAgentsPointer: false,
        },
        {
          file: "GEMINI.md",
          exists: false,
          sizeBytes: 0,
          lineCount: 0,
          updatedAt: null,
          contentHash: null,
          isAgentsPointer: false,
        },
      ],
    },
    {
      projectId: PROJ_BETA,
      projectTitle: "Beta Runner",
      workspaceRoot: "/repos/beta-runner",
      archived: false,
      files: [
        {
          file: "AGENTS.md",
          exists: true,
          sizeBytes: 90,
          lineCount: 4,
          updatedAt: "2026-12-01T09:00:00.000Z",
          contentHash: "hash-beta-agents",
          isAgentsPointer: false,
        },
        {
          file: "CLAUDE.md",
          exists: true,
          sizeBytes: 11,
          lineCount: 1,
          updatedAt: "2026-12-01T09:05:00.000Z",
          contentHash: "hash-beta-claude",
          isAgentsPointer: true,
        },
        {
          file: "GEMINI.md",
          exists: false,
          sizeBytes: 0,
          lineCount: 0,
          updatedAt: null,
          contentHash: null,
          isAgentsPointer: false,
        },
      ],
    },
  ];
  const archivedProjects: ListAgentRulesResult["projectRules"] = includeArchived
    ? [
        {
          projectId: PROJ_ARCHIVED,
          projectTitle: "Legacy Archive",
          workspaceRoot: "/archive/legacy",
          archived: true,
          files: [
            {
              file: "AGENTS.md",
              exists: true,
              sizeBytes: 64,
              lineCount: 3,
              updatedAt: "2026-11-01T08:00:00.000Z",
              contentHash: "hash-arch",
              isAgentsPointer: false,
            },
            {
              file: "CLAUDE.md",
              exists: false,
              sizeBytes: 0,
              lineCount: 0,
              updatedAt: null,
              contentHash: null,
              isAgentsPointer: false,
            },
            {
              file: "GEMINI.md",
              exists: false,
              sizeBytes: 0,
              lineCount: 0,
              updatedAt: null,
              contentHash: null,
              isAgentsPointer: false,
            },
          ],
        },
      ]
    : [];

  return {
    globalRules: [
      {
        provider: "codex",
        file: "AGENTS.md",
        displayPath: "~/.codex/AGENTS.md",
        exists: true,
        sizeBytes: 240,
        lineCount: 10,
        updatedAt: "2026-12-01T11:00:00.000Z",
        contentHash: "hash-shared",
        hasOverride: true,
      },
      {
        provider: "antigravity",
        file: "AGENTS.md",
        displayPath: "~/.gemini/AGENTS.md",
        exists: true,
        sizeBytes: 240,
        lineCount: 10,
        updatedAt: "2026-12-01T11:00:00.000Z",
        contentHash: "hash-shared",
      },
      {
        provider: "antigravity",
        file: "GEMINI.md",
        displayPath: "~/.gemini/GEMINI.md",
        exists: false,
        sizeBytes: 0,
        lineCount: 0,
        updatedAt: null,
        contentHash: null,
      },
      {
        provider: "claudeAgent",
        file: "CLAUDE.md",
        displayPath: "~/.claude/CLAUDE.md",
        exists: true,
        sizeBytes: 150,
        lineCount: 5,
        updatedAt: "2026-12-01T10:30:00.000Z",
        contentHash: "hash-claude-custom",
      },
    ],
    projectRules: [...activeProjects, ...archivedProjects],
  };
}

function makeReadResult(
  target: AgentRuleTarget,
  content = "# Shared Rules\n\nKeep PRs small.\n",
): ReadAgentRuleResult {
  const displayPath =
    target.scope === "global"
      ? `~/.${target.provider}/${target.file}`
      : `/work/${target.projectId}/${target.file}`;
  const exists =
    !(
      target.scope === "global" &&
      target.provider === "antigravity" &&
      target.file === "GEMINI.md"
    ) &&
    !(target.scope === "project" && target.projectId === PROJ_ALPHA && target.file === "CLAUDE.md");
  return {
    target,
    displayPath,
    exists,
    content: exists ? content : "",
    sizeBytes: exists ? content.length : 0,
    lineCount: exists ? content.trim().split("\n").length : 0,
    updatedAt: exists ? "2026-12-01T11:00:00.000Z" : null,
    contentHash: exists ? "hash-shared" : null,
  };
}

function resetMocks(options?: {
  canRead?: boolean;
  canWriteFs?: boolean;
  canWriteSettings?: boolean;
  canSync?: boolean;
}) {
  vi.clearAllMocks();
  clearAgentRuleDrafts();
  state.canRead = options?.canRead ?? true;
  state.canWriteFs = options?.canWriteFs ?? true;
  state.canWriteSettings = options?.canWriteSettings ?? true;
  state.canSync = options?.canSync ?? true;
  appAtomRegistry.set(readPermAtom, state.canRead);
  appAtomRegistry.set(writePermAtom, state.canWriteFs);
  appAtomRegistry.set(syncPermAtom, state.canSync);
  state.listRules.mockImplementation(async ({ input }: { input: { includeArchived?: boolean } }) =>
    AsyncResult.success(makeDefaultListResult(input.includeArchived === true)),
  );
  state.readRule.mockImplementation(async ({ input }: { input: { target: AgentRuleTarget } }) =>
    AsyncResult.success(makeReadResult(input.target)),
  );
  state.writeRule.mockImplementation(async ({ input }: { input: WriteAgentRuleInput }) =>
    AsyncResult.success({
      target: input.target,
      displayPath:
        input.target.scope === "global"
          ? `~/.${input.target.provider}/${input.target.file}`
          : `/work/${input.target.projectId}/${input.target.file}`,
      exists: true as const,
      sizeBytes: input.content.length,
      lineCount: input.content.trim().split("\n").length,
      updatedAt: "2026-12-01T12:00:00.000Z",
      contentHash: "hash-updated",
    }),
  );
  state.syncGlobalRules.mockImplementation(
    async ({ input }: { input: SyncGlobalAgentRulesInput }) =>
      AsyncResult.success({
        source: makeDefaultListResult().globalRules[0]!,
        updatedTargets: input.targets.map((target) => ({
          provider: target.provider,
          file: target.file,
          displayPath: `~/.${target.provider}/${target.file}`,
          exists: true,
          sizeBytes: 240,
          lineCount: 10,
          updatedAt: "2026-12-01T12:00:00.000Z",
          contentHash: "hash-shared",
        })),
      }),
  );
}

describe("AgentRulesSettingsPanel", () => {
  it("shows 3 global rule cards with consistency badges, Codex override notice, Antigravity file switch, and safe sync overwrite confirmation", async () => {
    resetMocks();
    state.syncGlobalRules.mockImplementationOnce(async () =>
      AsyncResult.fail(
        new AgentRuleError({
          code: "sync-overwrite-blocked",
          conflictingTargets: ["claudeAgent/CLAUDE.md"],
        }),
      ),
    );

    await using screen = await render(<AgentRulesSettingsPanel environmentId={ENV_ID} />);

    // 3 global cards with consistency indicators & Codex override notice.
    await expect
      .element(screen.getByTestId("global-rule-consistency-codex"))
      .toHaveTextContent("Synced");
    await expect
      .element(screen.getByTestId("global-rule-consistency-antigravity"))
      .toHaveTextContent("Synced");
    await expect
      .element(screen.getByTestId("global-rule-consistency-claudeAgent"))
      .toHaveTextContent("Differs");
    await expect.element(screen.getByTestId("codex-override-notice")).toBeVisible();

    // Switching Antigravity card from AGENTS.md to GEMINI.md reads ~/.gemini/GEMINI.md.
    await screen.getByTestId("antigravity-file-GEMINI.md").click();
    expect(state.readRule).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        target: { scope: "global", provider: "antigravity", file: "GEMINI.md" },
      },
    });
    await expect.element(screen.getByTestId("agent-rules-empty-preview")).toBeVisible();

    // Safe sync flow: first attempts overwriteNonEmpty: false, shows conflict confirmation, then overwriteNonEmpty: true.
    await screen.getByTestId("agent-rules-sync-open").click();
    await expect.element(page.getByTestId("agent-rules-sync-dialog")).toBeVisible();
    await page.getByTestId("agent-rules-sync-submit").click();

    expect(state.syncGlobalRules).toHaveBeenCalledTimes(1);
    expect(state.syncGlobalRules).toHaveBeenNthCalledWith(1, {
      environmentId: ENV_ID,
      input: {
        sourceProvider: "codex",
        sourceFile: "AGENTS.md",
        targets: [
          { provider: "antigravity", file: "AGENTS.md" },
          { provider: "claudeAgent", file: "CLAUDE.md" },
        ],
        overwriteNonEmpty: false,
      },
    });

    await expect.element(page.getByTestId("agent-rules-sync-conflict-confirm")).toBeVisible();
    await expect
      .element(
        page.getByTestId("agent-rules-sync-conflict-confirm").getByText("Claude Code · CLAUDE.md"),
      )
      .toBeVisible();

    await page.getByTestId("agent-rules-sync-confirm-overwrite").click();
    expect(state.syncGlobalRules).toHaveBeenCalledTimes(2);
    expect(state.syncGlobalRules).toHaveBeenNthCalledWith(2, {
      environmentId: ENV_ID,
      input: {
        sourceProvider: "codex",
        sourceFile: "AGENTS.md",
        targets: [
          { provider: "antigravity", file: "AGENTS.md" },
          { provider: "claudeAgent", file: "CLAUDE.md" },
        ],
        overwriteNonEmpty: true,
      },
    });
  });

  it("filters projects, renders @AGENTS.md pointer badge, and creates a Claude pointer with one click", async () => {
    resetMocks();
    await using screen = await render(<AgentRulesSettingsPanel environmentId={ENV_ID} />);

    // Beta already has CLAUDE.md pointing to @AGENTS.md.
    await expect
      .element(screen.getByTestId(`project-rule-pointer-badge-${PROJ_BETA}`))
      .toBeVisible();

    // Filter projects by path/name.
    await userEvent.fill(screen.getByTestId("agent-rules-project-search"), "alpha");
    await expect.element(screen.getByTestId(`project-rule-group-${PROJ_ALPHA}`)).toBeVisible();
    expect(
      screen.container.querySelector(`[data-testid="project-rule-group-${PROJ_BETA}"]`),
    ).toBeNull();

    // Quick button "Add Claude pointer" writes @AGENTS.md\n with expectedContentHash: null.
    await screen.getByTestId(`project-add-claude-pointer-${PROJ_ALPHA}`).click();
    expect(state.writeRule).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        target: { scope: "project", projectId: PROJ_ALPHA, file: "CLAUDE.md" },
        content: "@AGENTS.md\n",
        expectedContentHash: null,
      },
    });

    // Clear search and toggle "Show archived projects" -> requests includeArchived: true.
    await userEvent.clear(screen.getByTestId("agent-rules-project-search"));
    await screen.getByTestId("agent-rules-include-archived").click();
    await expect.element(screen.getByTestId(`project-rule-group-${PROJ_ARCHIVED}`)).toBeVisible();
  });

  it("previews Markdown, saves edited content with optimistic lock, and handles conflict reload or force overwrite", async () => {
    resetMocks();
    state.writeRule.mockImplementationOnce(async () =>
      AsyncResult.fail(
        new AgentRuleError({
          code: "conflict",
          targetLabel: "codex/AGENTS.md",
        }),
      ),
    );

    await using screen = await render(<AgentRulesSettingsPanel environmentId={ENV_ID} />);

    // Preview mode renders the Markdown heading cleanly.
    await expect.element(screen.getByTestId("agent-rules-markdown-preview")).toBeVisible();
    await expect.element(screen.getByText("Shared Rules")).toBeVisible();

    // Switch to Edit mode, modify content, and hit Save -> first write gets optimistic lock conflict.
    await screen.getByTestId("agent-rules-mode-edit").click();
    const editor = screen.getByTestId("agent-rules-editor");
    await userEvent.fill(editor, "# Updated Rules\n\nAlways add tests.\n");
    await expect.element(screen.getByTestId("agent-rules-dirty-badge")).toBeVisible();

    await screen.getByTestId("agent-rules-save").click();
    expect(state.writeRule).toHaveBeenNthCalledWith(1, {
      environmentId: ENV_ID,
      input: {
        target: { scope: "global", provider: "codex", file: "AGENTS.md" },
        content: "# Updated Rules\n\nAlways add tests.\n",
        expectedContentHash: "hash-shared",
      },
    });

    // Conflict banner offers Reload from disk and Overwrite and save.
    await expect.element(screen.getByTestId("agent-rules-conflict-banner")).toBeVisible();
    await screen.getByTestId("agent-rules-conflict-overwrite").click();

    expect(state.writeRule).toHaveBeenNthCalledWith(2, {
      environmentId: ENV_ID,
      input: {
        target: { scope: "global", provider: "codex", file: "AGENTS.md" },
        content: "# Updated Rules\n\nAlways add tests.\n",
      },
    });
    await expect.element(screen.getByTestId("agent-rules-conflict-banner")).not.toBeInTheDocument();
  });

  it("gates read and write controls accurately by filesystem and settings permissions", async () => {
    // 1. No read permission -> displays permission notice and skips listAgentRules.
    resetMocks({ canRead: false });
    {
      await using noReadScreen = await render(<AgentRulesSettingsPanel environmentId={ENV_ID} />);
      await expect
        .element(noReadScreen.getByTestId("agent-rules-no-read-permission"))
        .toBeVisible();
      expect(state.listRules).not.toHaveBeenCalled();
    }

    // 2. Read allowed, write/sync denied -> read-only notice, Sync / Add pointer / Save disabled.
    resetMocks({ canRead: true, canWriteFs: false, canWriteSettings: false, canSync: false });
    await using readOnlyScreen = await render(<AgentRulesSettingsPanel environmentId={ENV_ID} />);
    await expect.element(readOnlyScreen.getByTestId("agent-rules-readonly-notice")).toBeVisible();
    await expect.element(readOnlyScreen.getByTestId("agent-rules-sync-open")).toBeDisabled();
    await expect
      .element(readOnlyScreen.getByTestId(`project-add-claude-pointer-${PROJ_ALPHA}`))
      .toBeDisabled();

    await readOnlyScreen.getByTestId("agent-rules-mode-edit").click();
    await expect.element(readOnlyScreen.getByTestId("agent-rules-save")).toBeDisabled();
  });

  it("auto-selects the project rule requested via route search params", async () => {
    resetMocks();
    await using screen = await render(
      <AgentRulesSettingsPanel
        environmentId={ENV_ID}
        initialProjectId={PROJ_ALPHA}
        initialFile="AGENTS.md"
      />,
    );

    await expect
      .element(screen.getByTestId(`project-rule-chip-${PROJ_ALPHA}-AGENTS.md`))
      .toHaveAttribute("data-selected", "true");
    expect(state.readRule).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        target: { scope: "project", projectId: PROJ_ALPHA, file: "AGENTS.md" },
      },
    });
  });

  it("preserves unsaved drafts across environment unmount/remount and surfaces external disk conflicts", async () => {
    resetMocks();
    let envADiskContent = "# Env A Original\n";
    let envADiskHash = "hash-env-a-v1";

    state.readRule.mockImplementation(
      async ({
        environmentId,
        input,
      }: {
        environmentId: EnvironmentId;
        input: { target: AgentRuleTarget };
      }) => {
        if (environmentId === ENV_B_ID) {
          return AsyncResult.success({
            ...makeReadResult(input.target, "# Env B Rules\n"),
            contentHash: "hash-env-b-v1",
          });
        }
        return AsyncResult.success({
          ...makeReadResult(input.target, envADiskContent),
          contentHash: envADiskHash,
        });
      },
    );

    await using screen = await render(
      <AgentRulesSettingsPanel key={ENV_ID} environmentId={ENV_ID} />,
    );

    // Edit Env A AGENTS.md without saving.
    await screen.getByTestId("agent-rules-mode-edit").click();
    await userEvent.fill(screen.getByTestId("agent-rules-editor"), "# Env A Unsaved Draft\n");
    await expect.element(screen.getByTestId("agent-rules-dirty-badge")).toBeVisible();
    await expect.element(screen.getByTestId("global-rule-draft-codex")).toBeVisible();

    // Simulate _chat.settings.tsx switching environment (key change unmounts Env A and mounts Env B).
    await screen.rerender(<AgentRulesSettingsPanel key={ENV_B_ID} environmentId={ENV_B_ID} />);
    await expect.element(screen.getByTestId("agent-rules-markdown-preview")).toBeVisible();
    await expect.element(screen.getByText("Env B Rules")).toBeVisible();
    expect(screen.container.querySelector('[data-testid="agent-rules-dirty-badge"]')).toBeNull();
    await expect
      .element(screen.getByTestId("global-rule-card-codex"))
      .toHaveAttribute("data-has-draft", "false");

    // Switch back to Env A -> restores unsaved draft, edit mode, and dirty badge cleanly.
    await screen.rerender(<AgentRulesSettingsPanel key={ENV_ID} environmentId={ENV_ID} />);
    await expect
      .element(screen.getByTestId("agent-rules-editor"))
      .toHaveValue("# Env A Unsaved Draft\n");
    await expect.element(screen.getByTestId("agent-rules-dirty-badge")).toBeVisible();
    await expect.element(screen.getByTestId("global-rule-draft-codex")).toBeVisible();

    // Save carries the original expectedContentHash from before the environment switch.
    await screen.getByTestId("agent-rules-save").click();
    expect(state.writeRule).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        target: { scope: "global", provider: "codex", file: "AGENTS.md" },
        content: "# Env A Unsaved Draft\n",
        expectedContentHash: "hash-env-a-v1",
      },
    });
    expect(screen.container.querySelector('[data-testid="agent-rules-dirty-badge"]')).toBeNull();

    // Edit again, switch away, mutate disk externally, and return -> draft is preserved + conflict banner shown.
    envADiskContent = "# Env A Unsaved Draft\n";
    envADiskHash = "hash-updated";
    await userEvent.fill(screen.getByTestId("agent-rules-editor"), "# Env A Second Draft\n");
    await expect.element(screen.getByTestId("agent-rules-dirty-badge")).toBeVisible();

    await screen.rerender(<AgentRulesSettingsPanel key={ENV_B_ID} environmentId={ENV_B_ID} />);
    await expect.element(screen.getByText("Env B Rules")).toBeVisible();

    envADiskContent = "# Env A Modified Externally\n";
    envADiskHash = "hash-env-a-external-v2";

    await screen.rerender(<AgentRulesSettingsPanel key={ENV_ID} environmentId={ENV_ID} />);
    await expect
      .element(screen.getByTestId("agent-rules-editor"))
      .toHaveValue("# Env A Second Draft\n");
    await expect.element(screen.getByTestId("agent-rules-conflict-banner")).toBeVisible();

    // Clicking Reload from disk clears the draft and loads the latest disk content.
    await screen.getByTestId("agent-rules-conflict-reload").click();
    await expect
      .element(screen.getByTestId("agent-rules-editor"))
      .toHaveValue("# Env A Modified Externally\n");
    expect(
      screen.container.querySelector('[data-testid="agent-rules-conflict-banner"]'),
    ).toBeNull();
    expect(screen.container.querySelector('[data-testid="agent-rules-dirty-badge"]')).toBeNull();
  });

  it("preserves unsaved project draft across deep-link switches and clears it on discard", async () => {
    resetMocks();
    state.readRule.mockImplementation(async ({ input }: { input: { target: AgentRuleTarget } }) => {
      if (input.target.scope === "project" && input.target.projectId === PROJ_ALPHA) {
        return AsyncResult.success({
          ...makeReadResult(input.target, "# Alpha Disk Rules\n"),
          contentHash: "hash-alpha-agents",
        });
      }
      if (input.target.scope === "project" && input.target.projectId === PROJ_BETA) {
        return AsyncResult.success({
          ...makeReadResult(input.target, "# Beta Disk Rules\n"),
          contentHash: "hash-beta-agents",
        });
      }
      return AsyncResult.success(makeReadResult(input.target));
    });

    await using screen = await render(
      <AgentRulesSettingsPanel
        environmentId={ENV_ID}
        initialProjectId={PROJ_ALPHA}
        initialFile="AGENTS.md"
      />,
    );

    // Edit Project Alpha AGENTS.md without saving.
    await screen.getByTestId("agent-rules-mode-edit").click();
    await userEvent.fill(screen.getByTestId("agent-rules-editor"), "# Alpha Draft In Progress\n");
    await expect.element(screen.getByTestId("agent-rules-dirty-badge")).toBeVisible();
    await expect
      .element(screen.getByTestId(`project-rule-draft-badge-${PROJ_ALPHA}-AGENTS.md`))
      .toBeVisible();

    // Navigate via deep-link props to Project Beta AGENTS.md.
    await screen.rerender(
      <AgentRulesSettingsPanel
        environmentId={ENV_ID}
        initialProjectId={PROJ_BETA}
        initialFile="AGENTS.md"
      />,
    );

    await expect
      .element(screen.getByTestId(`project-rule-chip-${PROJ_BETA}-AGENTS.md`))
      .toHaveAttribute("data-selected", "true");
    await expect.element(screen.getByText("Beta Disk Rules")).toBeVisible();
    expect(screen.container.querySelector('[data-testid="agent-rules-dirty-badge"]')).toBeNull();
    await expect
      .element(screen.getByTestId(`project-rule-chip-${PROJ_ALPHA}-AGENTS.md`))
      .toHaveAttribute("data-has-draft", "true");
    await expect
      .element(screen.getByTestId(`project-rule-draft-badge-${PROJ_ALPHA}-AGENTS.md`))
      .toBeVisible();

    // Switch back to Project Alpha -> draft and edit mode are restored intact.
    await screen.getByTestId(`project-rule-chip-${PROJ_ALPHA}-AGENTS.md`).click();
    await expect
      .element(screen.getByTestId("agent-rules-editor"))
      .toHaveValue("# Alpha Draft In Progress\n");
    await expect.element(screen.getByTestId("agent-rules-dirty-badge")).toBeVisible();

    // Discard changes removes the stored draft and clears chip & inspector indicators.
    await screen.getByTestId("agent-rules-discard").click();
    await expect
      .element(screen.getByTestId("agent-rules-editor"))
      .toHaveValue("# Alpha Disk Rules\n");
    expect(screen.container.querySelector('[data-testid="agent-rules-dirty-badge"]')).toBeNull();
    await expect
      .element(screen.getByTestId(`project-rule-chip-${PROJ_ALPHA}-AGENTS.md`))
      .toHaveAttribute("data-has-draft", "false");
    expect(
      screen.container.querySelector(
        `[data-testid="project-rule-draft-badge-${PROJ_ALPHA}-AGENTS.md"]`,
      ),
    ).toBeNull();
  });

  it("preserves edits typed while a save is in flight and advances baseContentHash for the next save", async () => {
    resetMocks();

    let resolveFirstSave!: (value: ReturnType<typeof AsyncResult.success>) => void;
    const firstSavePromise = new Promise<ReturnType<typeof AsyncResult.success>>((resolve) => {
      resolveFirstSave = resolve;
    });

    state.writeRule
      .mockImplementationOnce(async () => firstSavePromise)
      .mockImplementationOnce(async ({ input }: { input: WriteAgentRuleInput }) =>
        AsyncResult.success({
          target: input.target,
          displayPath: "~/.codex/AGENTS.md",
          exists: true as const,
          sizeBytes: input.content.length,
          lineCount: input.content.trim().split("\n").length,
          updatedAt: "2026-12-01T12:05:00.000Z",
          contentHash: "hash-y",
        }),
      );

    await using screen = await render(<AgentRulesSettingsPanel environmentId={ENV_ID} />);

    // Enter Edit mode, type draft X, and trigger Save (stays in flight).
    await screen.getByTestId("agent-rules-mode-edit").click();
    const editor = screen.getByTestId("agent-rules-editor");
    await userEvent.fill(editor, "# Draft X\n");
    await screen.getByTestId("agent-rules-save").click();

    expect(state.writeRule).toHaveBeenCalledTimes(1);
    expect(state.writeRule).toHaveBeenNthCalledWith(1, {
      environmentId: ENV_ID,
      input: {
        target: { scope: "global", provider: "codex", file: "AGENTS.md" },
        content: "# Draft X\n",
        expectedContentHash: "hash-shared",
      },
    });

    // Continue editing to draft Y before draft X's save resolves.
    await userEvent.fill(editor, "# Draft Y\n");

    // Resolve draft X's save with hash-x -> Y must stay intact in the editor with Unsaved badge.
    resolveFirstSave(
      AsyncResult.success({
        target: { scope: "global", provider: "codex", file: "AGENTS.md" },
        displayPath: "~/.codex/AGENTS.md",
        exists: true as const,
        sizeBytes: "# Draft X\n".length,
        lineCount: 1,
        updatedAt: "2026-12-01T12:01:00.000Z",
        contentHash: "hash-x",
      }),
    );

    await expect.element(screen.getByTestId("agent-rules-save")).toBeEnabled();
    await expect.element(editor).toHaveValue("# Draft Y\n");
    await expect.element(screen.getByTestId("agent-rules-dirty-badge")).toBeVisible();
    await expect.element(screen.getByTestId("global-rule-draft-codex")).toBeVisible();
    expect(
      screen.container.querySelector('[data-testid="agent-rules-conflict-banner"]'),
    ).toBeNull();

    // Save draft Y -> carries expectedContentHash: "hash-x" and clears the draft cleanly.
    await screen.getByTestId("agent-rules-save").click();
    expect(state.writeRule).toHaveBeenCalledTimes(2);
    expect(state.writeRule).toHaveBeenNthCalledWith(2, {
      environmentId: ENV_ID,
      input: {
        target: { scope: "global", provider: "codex", file: "AGENTS.md" },
        content: "# Draft Y\n",
        expectedContentHash: "hash-x",
      },
    });

    await expect.element(editor).toHaveValue("# Draft Y\n");
    expect(screen.container.querySelector('[data-testid="agent-rules-dirty-badge"]')).toBeNull();
    expect(screen.container.querySelector('[data-testid="global-rule-draft-codex"]')).toBeNull();
  });

  it("protects existing and in-flight custom CLAUDE.md drafts from the Add Claude pointer shortcut", async () => {
    // Sub-scenario A: existing custom draft on uncreated CLAUDE.md hides the pointer shortcut and keeps draft intact.
    resetMocks();
    {
      await using screen = await render(<AgentRulesSettingsPanel environmentId={ENV_ID} />);
      await expect
        .element(screen.getByTestId(`project-add-claude-pointer-${PROJ_ALPHA}`))
        .toBeVisible();

      // Select uncreated Alpha CLAUDE.md and write a custom draft.
      await screen.getByTestId(`project-rule-chip-${PROJ_ALPHA}-CLAUDE.md`).click();
      await screen.getByTestId("agent-rules-create-button").click();
      await userEvent.fill(
        screen.getByTestId("agent-rules-editor"),
        "# Custom Alpha Claude Draft\n",
      );

      // Add Claude pointer shortcut disappears once CLAUDE.md has an unsaved draft.
      expect(
        screen.container.querySelector(`[data-testid="project-add-claude-pointer-${PROJ_ALPHA}"]`),
      ).toBeNull();

      // Switch away and back -> custom draft is still intact and shortcut stays hidden.
      await screen.getByTestId(`project-rule-chip-${PROJ_ALPHA}-AGENTS.md`).click();
      expect(
        screen.container.querySelector(`[data-testid="project-add-claude-pointer-${PROJ_ALPHA}"]`),
      ).toBeNull();
      await screen.getByTestId(`project-rule-chip-${PROJ_ALPHA}-CLAUDE.md`).click();
      await expect
        .element(screen.getByTestId("agent-rules-editor"))
        .toHaveValue("# Custom Alpha Claude Draft\n");
    }

    // Sub-scenario B: custom draft typed while pointer creation is in flight is preserved and rebased to hash-ptr.
    resetMocks();
    let resolvePointerWrite!: (value: ReturnType<typeof AsyncResult.success>) => void;
    const pointerWritePromise = new Promise<ReturnType<typeof AsyncResult.success>>((resolve) => {
      resolvePointerWrite = resolve;
    });

    state.writeRule
      .mockImplementationOnce(async () => pointerWritePromise)
      .mockImplementationOnce(async ({ input }: { input: WriteAgentRuleInput }) =>
        AsyncResult.success({
          target: input.target,
          displayPath: `/work/${PROJ_ALPHA}/CLAUDE.md`,
          exists: true as const,
          sizeBytes: input.content.length,
          lineCount: input.content.trim().split("\n").length,
          updatedAt: "2026-12-01T12:10:00.000Z",
          contentHash: "hash-custom-saved",
        }),
      );

    await using screen = await render(<AgentRulesSettingsPanel environmentId={ENV_ID} />);
    await screen.getByTestId(`project-add-claude-pointer-${PROJ_ALPHA}`).click();
    expect(state.writeRule).toHaveBeenCalledTimes(1);
    expect(state.writeRule).toHaveBeenNthCalledWith(1, {
      environmentId: ENV_ID,
      input: {
        target: { scope: "project", projectId: PROJ_ALPHA, file: "CLAUDE.md" },
        content: "@AGENTS.md\n",
        expectedContentHash: null,
      },
    });

    // While pointer creation is pending, select Alpha CLAUDE.md and type custom draft Y.
    await screen.getByTestId(`project-rule-chip-${PROJ_ALPHA}-CLAUDE.md`).click();
    await screen.getByTestId("agent-rules-create-button").click();
    const editor = screen.getByTestId("agent-rules-editor");
    await userEvent.fill(editor, "# Custom Draft Y\n");

    // Resolve pointer write with hash-ptr -> Y stays intact with Unsaved badge and no conflict banner.
    resolvePointerWrite(
      AsyncResult.success({
        target: { scope: "project", projectId: PROJ_ALPHA, file: "CLAUDE.md" },
        displayPath: `/work/${PROJ_ALPHA}/CLAUDE.md`,
        exists: true as const,
        sizeBytes: "@AGENTS.md\n".length,
        lineCount: 1,
        updatedAt: "2026-12-01T12:08:00.000Z",
        contentHash: "hash-ptr",
      }),
    );

    await expect.element(screen.getByTestId("agent-rules-save")).toBeEnabled();
    await expect.element(editor).toHaveValue("# Custom Draft Y\n");
    await expect.element(screen.getByTestId("agent-rules-dirty-badge")).toBeVisible();
    await expect
      .element(screen.getByTestId(`project-rule-draft-badge-${PROJ_ALPHA}-CLAUDE.md`))
      .toBeVisible();
    expect(
      screen.container.querySelector('[data-testid="agent-rules-conflict-banner"]'),
    ).toBeNull();

    // Saving Y now carries expectedContentHash: "hash-ptr" and clears the draft cleanly.
    await screen.getByTestId("agent-rules-save").click();
    expect(state.writeRule).toHaveBeenCalledTimes(2);
    expect(state.writeRule).toHaveBeenNthCalledWith(2, {
      environmentId: ENV_ID,
      input: {
        target: { scope: "project", projectId: PROJ_ALPHA, file: "CLAUDE.md" },
        content: "# Custom Draft Y\n",
        expectedContentHash: "hash-ptr",
      },
    });
    expect(screen.container.querySelector('[data-testid="agent-rules-dirty-badge"]')).toBeNull();
  });

  it("shows synced and failed targets on partial sync failure and refreshes the rule list without clobbering drafts", async () => {
    resetMocks();
    state.syncGlobalRules.mockImplementationOnce(async () =>
      AsyncResult.fail(
        new AgentRuleError({
          code: "io-failed",
          targetLabel: "claudeAgent/CLAUDE.md",
          syncedTargets: [{ scope: "global", provider: "antigravity", file: "AGENTS.md" }],
          failedTargets: [{ scope: "global", provider: "claudeAgent", file: "CLAUDE.md" }],
        }),
      ),
    );

    await using screen = await render(<AgentRulesSettingsPanel environmentId={ENV_ID} />);
    await expect
      .element(screen.getByTestId("global-rule-consistency-codex"))
      .toHaveTextContent("Synced");

    // Keep an unsaved draft open on Codex AGENTS.md to verify partial-sync refresh preserves drafts.
    await screen.getByTestId("agent-rules-mode-edit").click();
    await userEvent.fill(screen.getByTestId("agent-rules-editor"), "# Local Unsaved Codex Draft\n");
    const listCallsBeforeSync = state.listRules.mock.calls.length;

    // Open "Sync to other models" dialog and trigger sync.
    await screen.getByTestId("agent-rules-sync-open").click();
    await expect.element(page.getByTestId("agent-rules-sync-dialog")).toBeVisible();
    await page.getByTestId("agent-rules-sync-submit").click();

    // Error alert clearly lists both synced and failed targets instead of a generic I/O error.
    await expect.element(page.getByTestId("agent-rules-sync-error")).toBeVisible();
    await expect
      .element(
        page.getByTestId("agent-rules-sync-error-synced").getByText("Antigravity (AGENTS.md)"),
      )
      .toBeVisible();
    await expect
      .element(
        page.getByTestId("agent-rules-sync-error-failed").getByText("Claude Code (CLAUDE.md)"),
      )
      .toBeVisible();

    // Partial sync triggers a list refresh to reflect disk truth while preserving the open draft.
    await expect.poll(() => state.listRules.mock.calls.length).toBeGreaterThan(listCallsBeforeSync);
    await expect
      .element(screen.getByTestId("agent-rules-editor"))
      .toHaveValue("# Local Unsaved Codex Draft\n");
  });

  it("refreshes the rule list and warns when sync is interrupted or partially blocked by overwrite conflict", async () => {
    // 1. Interrupted sync must not be silently swallowed: warns about unknown partial writes, refreshes list, preserves draft.
    resetMocks();
    state.syncGlobalRules.mockImplementationOnce(async () =>
      AsyncResult.failure(Cause.interrupt()),
    );
    {
      await using screen = await render(<AgentRulesSettingsPanel environmentId={ENV_ID} />);
      await screen.getByTestId("agent-rules-mode-edit").click();
      await userEvent.fill(screen.getByTestId("agent-rules-editor"), "# Draft Kept On Interrupt\n");
      const listCallsBeforeSync = state.listRules.mock.calls.length;

      await screen.getByTestId("agent-rules-sync-open").click();
      await expect.element(page.getByTestId("agent-rules-sync-dialog")).toBeVisible();
      await page.getByTestId("agent-rules-sync-submit").click();

      await expect.element(page.getByTestId("agent-rules-sync-error")).toBeVisible();
      await expect
        .element(
          page.getByTestId("agent-rules-sync-error").getByText(/interrupted before completing/i),
        )
        .toBeVisible();
      await expect
        .poll(() => state.listRules.mock.calls.length)
        .toBeGreaterThan(listCallsBeforeSync);
      await expect
        .element(screen.getByTestId("agent-rules-editor"))
        .toHaveValue("# Draft Kept On Interrupt\n");
    }

    // 2. sync-overwrite-blocked with syncedTargets shows both synced and conflicting targets and refreshes the list.
    resetMocks();
    state.syncGlobalRules.mockImplementationOnce(async () =>
      AsyncResult.fail(
        new AgentRuleError({
          code: "sync-overwrite-blocked",
          conflictingTargets: ["claudeAgent/CLAUDE.md"],
          syncedTargets: [{ scope: "global", provider: "antigravity", file: "AGENTS.md" }],
          failedTargets: [{ scope: "global", provider: "claudeAgent", file: "CLAUDE.md" }],
        }),
      ),
    );
    await using screen = await render(<AgentRulesSettingsPanel environmentId={ENV_ID} />);
    await expect
      .element(screen.getByTestId("global-rule-consistency-codex"))
      .toHaveTextContent("Synced");
    const listCallsBeforeSync = state.listRules.mock.calls.length;

    await screen.getByTestId("agent-rules-sync-open").click();
    await page.getByTestId("agent-rules-sync-submit").click();

    await expect.element(page.getByTestId("agent-rules-sync-conflict-confirm")).toBeVisible();
    await expect
      .element(
        page.getByTestId("agent-rules-sync-conflict-confirm").getByText("Claude Code · CLAUDE.md"),
      )
      .toBeVisible();
    await expect
      .element(
        page.getByTestId("agent-rules-sync-conflict-synced").getByText("Antigravity (AGENTS.md)"),
      )
      .toBeVisible();
    await expect.poll(() => state.listRules.mock.calls.length).toBeGreaterThan(listCallsBeforeSync);
  });

  it("renders SessionStatsPopover cleanly without any duplicate CodexBoostActivePill", async () => {
    await using screen = await render(
      <SessionStatsPopover
        stats={{
          turnCount: 2,
          settledDurationMs: 12_000,
          activeTurnStartedAtMs: null,
          isRunning: false,
          uncachedInputTokens: 7_000,
          cacheReadTokens: 1_000,
          cacheWriteTokens: 0,
          totalInputTokens: 8_000,
          outputTokens: 3_000,
          reasoningTokens: 0,
          totalTokens: 11_000,
          cacheHitRate: 0.125,
          averageOutputTokensPerSecond: 64,
          speedSampleTurns: 2,
          pricingStatus: "complete",
          estimatedCostUsd: 0.42,
          estimatedCacheSavingsUsd: 0.08,
          unpricedModels: [],
          models: [],
          hasUsageData: true,
        }}
      />,
    );

    await expect.element(screen.getByRole("button")).toBeVisible();
    expect(screen.container.querySelector('[data-testid="codex-boost-active-pill"]')).toBeNull();
  });
});
