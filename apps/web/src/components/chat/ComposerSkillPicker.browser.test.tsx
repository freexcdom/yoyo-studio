import "../../index.css";

import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  ProviderDriverKind,
  ThreadId,
  type ListAgentSkillsResult,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render as baseRender, type RenderOptions } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { TooltipProvider } from "../ui/tooltip";
import { ComposerSkillPicker } from "./ComposerSkillPicker";

const ENV_ID = EnvironmentId.make("env-composer-skills");
const PROJ_ID = ProjectId.make("proj-writing");
const THREAD_ID = ThreadId.make("thread-writing-1");

const mocks = vi.hoisted(() => ({
  listSkills: vi.fn(),
  setToolOverrides: vi.fn(),
  navigate: vi.fn(),
  toastAdd: vi.fn(),
}));

vi.mock(import("../ui/toast"), async (original) => ({
  ...(await original()),
  toastManager: {
    add: (...args: unknown[]) => mocks.toastAdd(...args),
  } as never,
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => mocks.navigate) as never,
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() =>
    new Map([
      [
        ENV_ID,
        {
          environment: { capabilities: { agentSkillsPanel: true } },
          settings: DEFAULT_SERVER_SETTINGS,
        },
      ],
    ])) as never,
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => true) as never,
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((_command: unknown, options?: { readonly label?: string }) => {
    if (options?.label === "composer skill picker list") return mocks.listSkills;
    if (options?.label === "composer toggle skill for thread") return mocks.setToolOverrides;
    return vi.fn();
  }) as never,
}));

function render(ui: ReactNode, options?: RenderOptions) {
  return baseRender(
    <RegistryContext.Provider value={appAtomRegistry}>
      <TooltipProvider>{ui}</TooltipProvider>
    </RegistryContext.Provider>,
    options,
  );
}

const catalogResult: ListAgentSkillsResult = {
  skills: [
    {
      id: "global:antigravity:human-writing",
      slug: "human-writing",
      name: "human-writing",
      displayName: "Human Writing",
      description: "Editorial Chinese writing guide.",
      scope: "global",
      location: "codex",
      visibleProviders: ["codex"],
      displayPath: "~/.codex/skills/human-writing/SKILL.md",
      writable: true,
      enabled: false,
      globalMode: "standby",
      disabledProjectIds: [],
      standbyProjectIds: [],
      autoProjectIds: [],
      estimatedCatalogTokens: 320,
      sizeBytes: 400,
      lineCount: 20,
      updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
      contentHash: "hash-1",
      catalogMeta: {
        title: "活人感中文写作",
        summary: "把文章改成自然有温度的中文表达。",
        category: "writing",
        starred: true,
      },
    },
    {
      id: "global:codex:writer-pro",
      slug: "writer-pro",
      name: "Writer Pro",
      displayName: "Writer Pro",
      description: "Pro editorial skill whose YAML name has spaces.",
      scope: "global",
      location: "codex",
      visibleProviders: ["codex"],
      displayPath: "~/.codex/skills/writer-pro/SKILL.md",
      writable: true,
      enabled: false,
      globalMode: "standby",
      disabledProjectIds: [],
      standbyProjectIds: [],
      autoProjectIds: [],
      estimatedCatalogTokens: 300,
      sizeBytes: 380,
      lineCount: 18,
      updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
      contentHash: "hash-wp",
    },
    {
      id: "global:antigravity:video-shotcraft",
      slug: "video-shotcraft",
      name: "video-shotcraft",
      displayName: "Video Shotcraft",
      description: "Make cinematic product promo videos.",
      scope: "global",
      location: "antigravity",
      visibleProviders: ["antigravity"],
      displayPath: "~/.gemini/config/skills/video-shotcraft/SKILL.md",
      writable: true,
      enabled: true,
      globalMode: "auto",
      disabledProjectIds: [],
      standbyProjectIds: [],
      autoProjectIds: [],
      estimatedCatalogTokens: 450,
      sizeBytes: 500,
      lineCount: 24,
      updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
      contentHash: "hash-2",
      catalogMeta: {
        title: "产品宣传片制作",
        summary: "把网页做成带音效的宣传片。",
        category: "media",
      },
    },
    {
      id: "global:antigravity:blocked-skill",
      slug: "blocked-skill",
      name: "blocked-skill",
      displayName: "Blocked Skill",
      description: "Disabled skill should not appear.",
      scope: "global",
      location: "antigravity",
      visibleProviders: ["antigravity"],
      displayPath: "~/.gemini/config/skills/blocked-skill/SKILL.md",
      writable: true,
      enabled: false,
      globalMode: "disabled",
      disabledProjectIds: [],
      standbyProjectIds: [],
      autoProjectIds: [],
      estimatedCatalogTokens: 100,
      sizeBytes: 120,
      lineCount: 8,
      updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
      contentHash: "hash-3",
    },
  ],
  projects: [
    {
      projectId: PROJ_ID,
      projectTitle: "Writing Studio",
      workspaceRoot: "/repos/writing",
      archived: false,
    },
  ],
  totalCatalogTokens: 870,
  enabledCatalogTokens: 450,
  standbyCount: 1,
};

const codexProviderSkills: ReadonlyArray<ServerProviderSkill> = [
  {
    name: "human-writing",
    path: "~/.codex/skills/human-writing/SKILL.md",
    enabled: false,
    disabledByPolicy: true,
    standbyByPolicy: true,
  },
  {
    name: "Writer Pro",
    path: "~/.codex/skills/writer-pro/SKILL.md",
    enabled: false,
    disabledByPolicy: true,
    standbyByPolicy: true,
  },
];

describe("ComposerSkillPicker", () => {
  it("searches by Chinese card title, hides disabled skills, disables pin for skills missing from active engine, inserts slug for spaced names, and serializes concurrent pins", async () => {
    mocks.listSkills.mockReset();
    mocks.listSkills.mockResolvedValue(AsyncResult.success(catalogResult));
    mocks.setToolOverrides.mockReset();
    mocks.navigate.mockReset();
    mocks.toastAdd.mockReset();
    const onInsertSkill = vi.fn();

    let resolveFirstPin!: (value: unknown) => void;
    mocks.setToolOverrides
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstPin = resolve;
          }),
      )
      .mockResolvedValueOnce(AsyncResult.success(undefined));

    await using screen = await render(
      <ComposerSkillPicker
        environmentId={ENV_ID}
        projectId={PROJ_ID}
        threadId={THREAD_ID}
        threadToolOverrides={undefined}
        providerSkills={codexProviderSkills}
        activeProviderDriver={ProviderDriverKind.make("codex")}
        onInsertSkill={onInsertSkill}
      />,
    );

    // Does not fetch catalog before opening
    expect(mocks.listSkills).not.toHaveBeenCalled();

    // Open popover
    await userEvent.click(screen.getByTestId("composer-skill-picker-trigger"));
    await expect.element(page.getByTestId("composer-skill-picker-popover")).toBeVisible();
    await expect.element(page.getByTestId("composer-skill-item-human-writing")).toBeVisible();
    await expect.element(page.getByTestId("composer-skill-item-video-shotcraft")).toBeVisible();
    // Hard-disabled skill stays hidden
    await expect
      .element(page.getByTestId("composer-skill-item-blocked-skill"))
      .not.toBeInTheDocument();

    // video-shotcraft is only in Antigravity, not Codex providerSkills -> pin is disabled while Use once stays enabled
    await expect
      .element(page.getByTestId("composer-skill-thread-pin-video-shotcraft"))
      .toBeDisabled();
    await expect
      .element(page.getByTestId("composer-skill-insert-btn-video-shotcraft"))
      .toBeEnabled();

    // Rapid sequential pins on two Codex skills serialize without losing the first override
    await userEvent.click(page.getByTestId("composer-skill-thread-pin-human-writing"));
    await userEvent.click(page.getByTestId("composer-skill-thread-pin-writer-pro"));
    expect(mocks.setToolOverrides).toHaveBeenCalledTimes(1);
    expect(mocks.setToolOverrides).toHaveBeenNthCalledWith(1, {
      environmentId: ENV_ID,
      input: {
        threadId: THREAD_ID,
        toolOverrides: { skills: { "human-writing": true } },
      },
    });
    resolveFirstPin(AsyncResult.success(undefined));
    await vi.waitFor(() => {
      expect(mocks.setToolOverrides).toHaveBeenCalledTimes(2);
    });
    expect(mocks.setToolOverrides).toHaveBeenNthCalledWith(2, {
      environmentId: ENV_ID,
      input: {
        threadId: THREAD_ID,
        toolOverrides: { skills: { "human-writing": true, "Writer Pro": true } },
      },
    });

    // Clicking a skill whose YAML name has spaces inserts its stable slug (`writer-pro`)
    await userEvent.click(page.getByTestId("composer-skill-use-once-writer-pro"));
    expect(onInsertSkill).toHaveBeenCalledWith("writer-pro");
    await expect.element(page.getByTestId("composer-skill-picker-popover")).not.toBeInTheDocument();

    // Reopen and search by Chinese card title
    await userEvent.click(screen.getByTestId("composer-skill-picker-trigger"));
    await userEvent.fill(page.getByTestId("composer-skill-picker-search"), "活人感");
    await expect.element(page.getByTestId("composer-skill-item-human-writing")).toBeVisible();
    await expect
      .element(page.getByTestId("composer-skill-item-video-shotcraft"))
      .not.toBeInTheDocument();
  });

  it("retains committed pin across a second click even after RPC 1 settles before server props echo", async () => {
    mocks.listSkills.mockReset();
    mocks.listSkills.mockResolvedValue(AsyncResult.success(catalogResult));
    mocks.setToolOverrides.mockReset();
    mocks.setToolOverrides.mockResolvedValue(AsyncResult.success(undefined));
    mocks.toastAdd.mockReset();

    await using screen = await render(
      <ComposerSkillPicker
        environmentId={ENV_ID}
        projectId={PROJ_ID}
        threadId={ThreadId.make("thread-stale-prop-echo")}
        threadToolOverrides={undefined}
        providerSkills={codexProviderSkills}
        activeProviderDriver={ProviderDriverKind.make("codex")}
        onInsertSkill={vi.fn()}
      />,
    );

    await userEvent.click(screen.getByTestId("composer-skill-picker-trigger"));
    await expect.element(page.getByTestId("composer-skill-item-human-writing")).toBeVisible();

    // First click resolves immediately while `threadToolOverrides` prop stays `undefined` (pre-WS echo).
    await userEvent.click(page.getByTestId("composer-skill-thread-pin-human-writing"));
    await vi.waitFor(() => {
      expect(mocks.setToolOverrides).toHaveBeenCalledTimes(1);
    });
    // Locally committed state stays visible even after queue drains.
    await expect
      .element(page.getByTestId("composer-skill-item-human-writing").getByText("On in thread"))
      .toBeVisible();

    // Second click before props refresh must still include the first committed pin.
    await userEvent.click(page.getByTestId("composer-skill-thread-pin-writer-pro"));
    await vi.waitFor(() => {
      expect(mocks.setToolOverrides).toHaveBeenCalledTimes(2);
    });
    expect(mocks.setToolOverrides).toHaveBeenNthCalledWith(2, {
      environmentId: ENV_ID,
      input: {
        threadId: ThreadId.make("thread-stale-prop-echo"),
        toolOverrides: { skills: { "human-writing": true, "Writer Pro": true } },
      },
    });
  });
});
