import { act } from "react";
import { createRoot } from "react-dom/client";
import {
  IsoDateTime,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("../../state/queries", () => ({
  useComposerPathSearch: () => ({ entries: [], isPending: false }),
  useComposerPullRequestSearch: () => ({ entries: [], isPending: false, error: null }),
  useThreadSearch: () => undefined,
}));
vi.mock("../../state/use-composer-drafts", () => ({
  getComposerDraftSnapshot: vi.fn(),
  setComposerDraftContext: vi.fn(),
  useComposerDraftSelection: () => null,
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "context-id" }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    providersValueAtom: vi.fn(),
    refreshProviders: Symbol("refreshProviders"),
  },
}));

import { useComposerCommandMenu } from "./use-composer-command-menu";

it("/model clears only its trigger and opens the model picker", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const onChangeDraftMessage = vi.fn();
  const onOpenModelPicker = vi.fn();
  let menu: ReturnType<typeof useComposerCommandMenu> | undefined;
  function Probe() {
    menu = useComposerCommandMenu({
      draftMessage: "fix this /mod",
      ownerKey: "draft",
      environmentId: null,
      projectCwd: null,
      selectedProviderStatus: null,
      hasThread: true,
      hasCompactableConversation: false,
      onChangeDraftMessage,
      onOpenModelPicker,
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  const model = menu?.items.find((item) => item.id === "cmd:model");
  if (!model) throw new Error("Expected /model in the slash menu");
  await act(async () => menu?.onSelect(model));

  expect(onOpenModelPicker).toHaveBeenCalledOnce();
  expect(onChangeDraftMessage).toHaveBeenCalledWith("fix this ");
  act(() => root.unmount());
});

it("aligns Mobile $ and / skill menus with cross-provider disables and thread tool overrides", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const projectId = ProjectId.make("proj-mobile-menu");
  const serverSettings = {
    disabledGlobalSkillNames: [],
    disabledSkillsByProject: { [projectId]: ["report-v2"] },
  };
  const makeProvider = (
    id: string,
    driver: "claudeAgent" | "codex",
    skills: ServerProvider["skills"],
  ): ServerProvider => ({
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
    models: [],
    slashCommands: [],
    skills,
    workspaceSnapshots: [],
  });
  const claude = makeProvider("claudeAgent", "claudeAgent", [
    { name: "report", path: "/home/user/.claude/skills/report/SKILL.md", enabled: true },
  ]);
  const codex = makeProvider("codex", "codex", [
    {
      name: "report",
      path: "/home/user/.codex/skills/report-v2/SKILL.md",
      enabled: false,
      disabledByPolicy: true,
    },
    { name: "deploy", path: "/home/user/.codex/skills/report/SKILL.md", enabled: true },
    { name: "native-off", path: "/home/user/.codex/skills/native-off/SKILL.md", enabled: false },
    {
      name: "agent-only",
      path: "/home/user/.codex/skills/agent-only/SKILL.md",
      enabled: true,
      userInvocable: false,
    },
  ]);

  const probeSkillIds = async (input: {
    draftMessage: string;
    selectedProviderStatus: ServerProvider;
    threadToolOverrides?: ThreadToolOverrides | null;
  }) => {
    function Probe() {
      const menu = useComposerCommandMenu({
        draftMessage: input.draftMessage,
        ownerKey: "draft",
        environmentId: null,
        projectCwd: "/work/eng",
        projectId,
        serverSettings,
        threadToolOverrides: input.threadToolOverrides ?? null,
        selectedProviderStatus: input.selectedProviderStatus,
        modelProviders: [claude, codex],
        hasThread: true,
        hasCompactableConversation: false,
        onChangeDraftMessage: vi.fn(),
        onOpenModelPicker: vi.fn(),
      });
      const names = menu.items
        .filter((item) => item.type === "skill")
        .map((item) => item.skill.name);
      return <div data-skill-names={JSON.stringify(names)} />;
    }
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(<Probe />));
    const raw = container.firstElementChild?.getAttribute("data-skill-names") ?? "[]";
    act(() => root.unmount());
    return JSON.parse(raw) as string[];
  };

  // 1. No thread overrides: Claude hides report in both $rep and /rep because Codex has report/report-v2.
  expect(await probeSkillIds({ draftMessage: "$rep", selectedProviderStatus: claude })).toEqual([]);
  expect(await probeSkillIds({ draftMessage: "/rep", selectedProviderStatus: claude })).toEqual([]);

  // 2. Thread override { report: true, deploy: false }: Codex hides deploy and shows report in $ and /.
  const mixedOverrides: ThreadToolOverrides = {
    skills: { report: true, deploy: false, "native-off": true, "agent-only": true },
  };
  expect(
    await probeSkillIds({
      draftMessage: "$dep",
      selectedProviderStatus: codex,
      threadToolOverrides: mixedOverrides,
    }),
  ).toEqual([]);
  expect(
    await probeSkillIds({
      draftMessage: "/dep",
      selectedProviderStatus: codex,
      threadToolOverrides: mixedOverrides,
    }),
  ).toEqual([]);
  expect(
    await probeSkillIds({
      draftMessage: "$rep",
      selectedProviderStatus: codex,
      threadToolOverrides: mixedOverrides,
    }),
  ).toEqual(["report"]);
  expect(
    await probeSkillIds({
      draftMessage: "/rep",
      selectedProviderStatus: codex,
      threadToolOverrides: mixedOverrides,
    }),
  ).toEqual(["report"]);

  // 3. Thread override { report: true }: Codex shows report in both $rep and /rep while keeping native-off & agent-only hidden.
  const reEnableOverrides: ThreadToolOverrides = { skills: { report: true } };
  expect(
    await probeSkillIds({
      draftMessage: "$rep",
      selectedProviderStatus: codex,
      threadToolOverrides: reEnableOverrides,
    }),
  ).toEqual(["report"]);
  expect(
    await probeSkillIds({
      draftMessage: "/rep",
      selectedProviderStatus: codex,
      threadToolOverrides: reEnableOverrides,
    }),
  ).toEqual(["report"]);
  expect(
    await probeSkillIds({
      draftMessage: "$nat",
      selectedProviderStatus: codex,
      threadToolOverrides: mixedOverrides,
    }),
  ).toEqual([]);
  expect(
    await probeSkillIds({
      draftMessage: "$age",
      selectedProviderStatus: codex,
      threadToolOverrides: mixedOverrides,
    }),
  ).toEqual([]);

  // 4. Overlap round-trip: natively disabled Claude skill stays hidden across none -> project disable -> restore
  // even when thread override fixes report=true.
  const nativeOffClaude = makeProvider("claudeAgent", "claudeAgent", [
    { name: "report", path: "/work/eng/.claude/skills/report/SKILL.md", enabled: false },
  ]);
  for (const stepSettings of [
    { disabledGlobalSkillNames: [], disabledSkillsByProject: {} },
    { disabledGlobalSkillNames: [], disabledSkillsByProject: { [projectId]: ["report"] } },
    { disabledGlobalSkillNames: [], disabledSkillsByProject: {} },
  ]) {
    for (const draftMessage of ["$rep", "/rep"]) {
      function NativeOffProbe() {
        const menu = useComposerCommandMenu({
          draftMessage,
          ownerKey: "draft",
          environmentId: null,
          projectCwd: "/work/eng",
          projectId,
          serverSettings: stepSettings,
          threadToolOverrides: reEnableOverrides,
          selectedProviderStatus: nativeOffClaude,
          modelProviders: [nativeOffClaude],
          hasThread: true,
          hasCompactableConversation: false,
          onChangeDraftMessage: vi.fn(),
          onOpenModelPicker: vi.fn(),
        });
        const names = menu.items
          .filter((item) => item.type === "skill")
          .map((item) => item.skill.name);
        return <div data-skill-names={JSON.stringify(names)} />;
      }
      const container = document.createElement("div");
      const root = createRoot(container);
      await act(async () => root.render(<NativeOffProbe />));
      const raw = container.firstElementChild?.getAttribute("data-skill-names") ?? "[]";
      act(() => root.unmount());
      expect(JSON.parse(raw)).toEqual([]);
    }
  }
});
