import "../../index.css";

import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ComputeMode,
  type ComputeModeProfile,
  type ComputeModeProfiles,
  type ManagedPolicySummary,
  type ProjectSettingsOverrides,
  type ServerConfig,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { useRightPanelStore } from "../../rightPanelStore";
import { TooltipProvider as BaseTooltipProvider } from "../ui/tooltip";

function TooltipProvider({ children }: { readonly children: React.ReactNode }) {
  return (
    <AppAtomRegistryProvider>
      <BaseTooltipProvider>{children}</BaseTooltipProvider>
    </AppAtomRegistryProvider>
  );
}

interface FilesystemAccessState {
  readonly canReadFiles: boolean;
  readonly isPending: boolean;
  readonly error: string | null;
}

const state = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    computeModeByEnv: {} as Record<string, ComputeMode>,
    computeModeProfilesByEnv: {} as Record<string, ComputeModeProfiles>,
    projectSettingsOverridesByEnv: {} as Record<string, Record<string, ProjectSettingsOverrides>>,
    settingsRevisionByEnv: {} as Record<string, number | undefined>,
    bootIdByEnv: {} as Record<string, string | undefined>,
    managedPolicyByEnv: {} as Record<string, ManagedPolicySummary | undefined>,
    providersByEnv: {} as Record<string, ReadonlyArray<ServerProvider>>,
    canWriteSettings: true,
    filesystemAccess: {
      canReadFiles: true,
      isPending: false,
      error: null,
    } as FilesystemAccessState,
    readFileCalls: [] as Array<{ cwd: string; relativePath: string; allowMissing?: boolean }>,
    fileResponses: new Map<
      string,
      AsyncResult.AsyncResult<{ contents: string; exists?: boolean }>
    >(),
    updateSettingsMock: vi.fn(),
    toastAdd: vi.fn(),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    notify: () => {
      state.syncConfigAtoms?.();
      for (const listener of listeners) listener();
    },
    syncConfigAtoms: null as (() => void) | null,
  };
});

vi.mock(import("@effect/atom-react"), async (original) => {
  const actual = await original();
  const { useSyncExternalStore } = await import("react");
  return {
    ...actual,
    useAtomValue: ((atom: unknown) => {
      const providers = useSyncExternalStore(state.subscribe, () => state.providersByEnv);
      if (atom && typeof atom === "object" && "__flowTestKind" in atom) {
        const tagged = atom as
          | { readonly __flowTestKind: "providers"; readonly environmentId: string }
          | { readonly __flowTestKind: "readFile"; readonly relativePath: string };
        if (tagged.__flowTestKind === "providers") {
          return providers[tagged.environmentId] ?? [];
        }
        return (
          state.fileResponses.get(tagged.relativePath) ??
          AsyncResult.success({ contents: "", exists: false })
        );
      }
      return actual.useAtomValue(atom as never);
    }) as never,
  };
});

vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const { appAtomRegistry: registry } = await import("../../rpc/atomRegistry");
  const configAtoms = new Map<string, Atom.Writable<ServerConfig | null>>();
  const buildConfig = (environmentId: string): ServerConfig =>
    ({
      ...(state.managedPolicyByEnv[environmentId]
        ? { managedPolicy: state.managedPolicyByEnv[environmentId] }
        : {}),
      ...(state.settingsRevisionByEnv[environmentId] !== undefined
        ? { settingsRevision: state.settingsRevisionByEnv[environmentId] }
        : {}),
      ...(state.bootIdByEnv[environmentId] !== undefined
        ? { usageAccessRevocationBootId: state.bootIdByEnv[environmentId] }
        : {}),
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        computeMode: state.computeModeByEnv[environmentId] ?? "mixed",
        computeModeProfiles: state.computeModeProfilesByEnv[environmentId] ?? {},
        projectSettingsOverrides: state.projectSettingsOverridesByEnv[environmentId] ?? {},
      },
    }) as unknown as ServerConfig;
  const getConfigAtom = (environmentId: string) => {
    let existing = configAtoms.get(environmentId);
    if (!existing) {
      existing = EffectAtom.make<ServerConfig | null>(buildConfig(environmentId));
      configAtoms.set(environmentId, existing);
    }
    return existing;
  };
  state.syncConfigAtoms = () => {
    for (const [envId, atom] of configAtoms.entries()) {
      registry.set(atom, buildConfig(envId));
    }
  };
  return {
    ...actual,
    providersIgnoringCheckedAtAtom: ((environmentId: string) => ({
      __flowTestKind: "providers",
      environmentId,
    })) as never,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: ((environmentId: string) => getConfigAtom(environmentId)) as never,
    },
  };
});

vi.mock(import("~/state/projects"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    projectEnvironment: {
      ...actual.projectEnvironment,
      readFile: (({
        input,
      }: {
        input: { cwd: string; relativePath: string; allowMissing?: boolean };
      }) => {
        state.readFileCalls.push(input);
        return { __flowTestKind: "readFile", relativePath: input.relativePath };
      }) as never,
    },
  };
});

vi.mock(import("~/state/filesystem"), async (original) => {
  const actual = await original();
  const { useSyncExternalStore } = await import("react");
  return {
    ...actual,
    useFilesystemReadAccess: (() =>
      useSyncExternalStore(state.subscribe, () => state.filesystemAccess)) as never,
  };
});

vi.mock(import("~/state/session"), async (original) => {
  const actual = await original();
  const { useSyncExternalStore } = await import("react");
  return {
    ...actual,
    useEnvironmentScope: ((_envId: unknown, scope: unknown) => {
      const canWrite = useSyncExternalStore(state.subscribe, () => state.canWriteSettings);
      return scope === AuthSettingsWriteScope ? canWrite : true;
    }) as never,
    readEnvironmentScope: ((_envId: unknown, scope: unknown) =>
      scope === AuthSettingsWriteScope ? state.canWriteSettings : true) as never,
  };
});

vi.mock(import("~/hooks/useSettings"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useUpdateEnvironmentSettings: ((environmentId: EnvironmentId | null) =>
      (
        patch: {
          computeMode?: ComputeMode;
          computeModeProfiles?: Partial<Record<ComputeMode, ComputeModeProfile | null>>;
        },
        options?: { onSaved?: (saved?: ServerSettings) => void; onFailed?: () => void },
      ) =>
        state.updateSettingsMock(environmentId, patch, options)) as never,
  };
});

vi.mock(import("~/components/ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: state.toastAdd,
    },
  };
});

import { ProjectFlowCardButton } from "./ProjectFlowCard";
import { useProjectComputeMode } from "./ComputeModeControls";

const ENV_ID = EnvironmentId.make("env-flow");
const ENV_B_ID = EnvironmentId.make("env-flow-b");
const THREAD_ID = ThreadId.make("thread-flow");
const THREAD_REF = scopeThreadRef(ENV_ID, THREAD_ID);
const THREAD_B_REF = scopeThreadRef(ENV_B_ID, THREAD_ID);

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
                { id: "low", label: "Low" },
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
                { id: "medium", label: "Medium" },
                { id: "high", label: "High", isDefault: true },
                { id: "xhigh", label: "Extra High" },
              ],
            },
          ],
        },
      },
    ],
  },
  {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    availability: "ready",
    models: [
      {
        slug: "gpt-6.2-sol",
        name: "GPT-6.2-Sol",
        capabilities: {
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "Reasoning",
              type: "select",
              role: "reasoning",
              options: [
                { id: "low", label: "Low" },
                { id: "medium", label: "Medium" },
                { id: "high", label: "High", isDefault: true },
                { id: "max", label: "Max" },
              ],
            },
          ],
        },
      },
      {
        slug: "gpt-6.3-astra",
        name: "GPT-6.3-Astra",
        capabilities: {
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "Reasoning",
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
    ],
  },
] as unknown as ReadonlyArray<ServerProvider>;

function setupFlowCard(options?: {
  readonly computeModeByEnv?: Record<string, ComputeMode>;
  readonly computeModeProfilesByEnv?: Record<string, ComputeModeProfiles>;
  readonly settingsRevisionByEnv?: Record<string, number | undefined>;
  readonly bootIdByEnv?: Record<string, string | undefined>;
  readonly managedPolicyByEnv?: Record<string, ManagedPolicySummary | undefined>;
  readonly providersByEnv?: Record<string, ReadonlyArray<ServerProvider>>;
  readonly canWriteSettings?: boolean;
  readonly filesystemAccess?: FilesystemAccessState;
}) {
  vi.clearAllMocks();
  state.computeModeByEnv = {
    [ENV_ID]: "mixed",
    [ENV_B_ID]: "mixed",
    ...options?.computeModeByEnv,
  };
  state.computeModeProfilesByEnv = {
    [ENV_ID]: {},
    [ENV_B_ID]: {},
    ...options?.computeModeProfilesByEnv,
  };
  state.settingsRevisionByEnv = {
    [ENV_ID]: undefined,
    [ENV_B_ID]: undefined,
    ...options?.settingsRevisionByEnv,
  };
  state.bootIdByEnv = {
    [ENV_ID]: undefined,
    [ENV_B_ID]: undefined,
    ...options?.bootIdByEnv,
  };
  state.managedPolicyByEnv = {
    [ENV_ID]: undefined,
    [ENV_B_ID]: undefined,
    ...options?.managedPolicyByEnv,
  };
  state.providersByEnv = {
    [ENV_ID]: SAMPLE_PROVIDERS,
    [ENV_B_ID]: SAMPLE_PROVIDERS,
    ...options?.providersByEnv,
  };
  state.syncConfigAtoms?.();
  state.canWriteSettings = options?.canWriteSettings ?? true;
  state.filesystemAccess = options?.filesystemAccess ?? {
    canReadFiles: true,
    isPending: false,
    error: null,
  };
  state.readFileCalls = [];
  state.fileResponses = new Map([
    [
      "AGENTS.md",
      AsyncResult.success({
        exists: true,
        contents:
          "# Yoyo Studio\n<!-- YOYO_THREE_LANE_START -->\n## 三车道分流\n单主控直接做完，禁止同模型瞎转包。\n",
      }),
    ],
    [
      "PROJECT_STATUS.md",
      AsyncResult.success({
        exists: true,
        contents:
          "# 项目状态\n更新时间：2026-12-21 02:00\n- **主开发分支**：`feat/group-chat`\n- **当前 HEAD**：`70ea896c0d`\n## 近期核心功能\n- 完成了群聊独立软件模式与双语 README。\n",
      }),
    ],
  ]);
  state.updateSettingsMock.mockImplementation(
    (
      environmentId: EnvironmentId | null,
      patch: {
        computeMode?: ComputeMode;
        computeModeProfiles?: Partial<Record<ComputeMode, ComputeModeProfile | null>>;
      },
      callbacks?: { onSaved?: (saved?: ServerSettings) => void; onFailed?: () => void },
    ) => {
      if (!environmentId) return;
      if (patch.computeMode) {
        state.computeModeByEnv = { ...state.computeModeByEnv, [environmentId]: patch.computeMode };
      }
      if (patch.computeModeProfiles) {
        const nextProfiles: Record<string, ComputeModeProfile> = {
          ...state.computeModeProfilesByEnv[environmentId],
        };
        for (const [modeKey, value] of Object.entries(patch.computeModeProfiles)) {
          if (value === null) {
            delete nextProfiles[modeKey];
          } else if (value !== undefined) {
            nextProfiles[modeKey] = {
              ...nextProfiles[modeKey],
              ...value,
            };
          }
        }
        state.computeModeProfilesByEnv = {
          ...state.computeModeProfilesByEnv,
          [environmentId]: nextProfiles as ComputeModeProfiles,
        };
      }
      state.notify();
      callbacks?.onSaved?.({
        ...DEFAULT_SERVER_SETTINGS,
        computeMode: state.computeModeByEnv[environmentId] ?? "mixed",
        computeModeProfiles: state.computeModeProfilesByEnv[environmentId] ?? {},
      });
    },
  );
  useRightPanelStore.getState().removeThread(THREAD_REF);
  useRightPanelStore.getState().removeThread(THREAD_B_REF);
  document.documentElement.classList.remove("dark");
  return {
    [Symbol.dispose]() {
      useRightPanelStore.getState().removeThread(THREAD_REF);
      useRightPanelStore.getState().removeThread(THREAD_B_REF);
      document.documentElement.classList.remove("dark");
    },
  };
}

it("does not read project docs while closed, lazily reads on open, switches compute mode, and opens files in the right panel", async () => {
  using _env = setupFlowCard();
  await using screen = await render(
    <TooltipProvider>
      <div className="flex justify-end p-6">
        <ProjectFlowCardButton
          environmentId={ENV_ID}
          threadRef={THREAD_REF}
          projectName="Yoyo Studio"
          workspaceRoot="/repo/yoyo-studio"
        />
      </div>
    </TooltipProvider>,
  );

  const trigger = screen.getByTestId("chat-header-flow-card-trigger");
  await expect.element(trigger).toBeVisible();
  await expect.element(trigger).toHaveAttribute("data-compute-mode", "mixed");
  expect(state.readFileCalls).toHaveLength(0);

  await trigger.click();

  const popover = page.getByTestId("project-flow-card-popover");
  await expect.element(popover).toBeVisible();
  expect(state.readFileCalls.map((call) => call.relativePath)).toEqual([
    "AGENTS.md",
    "PROJECT_STATUS.md",
  ]);
  expect(state.readFileCalls.every((call) => call.allowMissing === true)).toBe(true);

  await expect.element(page.getByTestId("flow-card-agents-three-lane-badge")).toBeVisible();
  await expect.element(page.getByTestId("flow-card-status-present-badge")).toBeVisible();
  await expect.element(page.getByText("feat/group-chat · 70ea896c0d")).toBeVisible();
  await expect.element(page.getByText("No same-model subcontracting")).toBeVisible();

  await page.getByTestId("flow-card-compute-mode-google_only").click();
  expect(state.updateSettingsMock).toHaveBeenCalledWith(
    ENV_ID,
    { computeMode: "google_only" },
    expect.objectContaining({ onSaved: expect.any(Function), onFailed: expect.any(Function) }),
  );
  await expect.element(trigger).toHaveAttribute("data-compute-mode", "google_only");

  await page.getByTestId("flow-card-open-agents").click();
  const panelState = useRightPanelStore.getState().byThreadKey[scopedThreadKey(THREAD_REF)];
  expect(panelState?.isOpen).toBe(true);
  expect(panelState?.activeSurfaceId).toBe("file:AGENTS.md");
  await expect.element(popover).not.toBeInTheDocument();
});

it("does not query project docs when filesystem access object reports canReadFiles: false or isPending: true", async () => {
  using _env = setupFlowCard({
    canWriteSettings: false,
    filesystemAccess: { canReadFiles: false, isPending: false, error: null },
  });

  await using screen = await render(
    <TooltipProvider>
      <div className="flex justify-end p-6">
        <ProjectFlowCardButton
          environmentId={ENV_ID}
          threadRef={THREAD_REF}
          projectName="Read-only Repo"
          workspaceRoot="/repo/readonly"
        />
      </div>
    </TooltipProvider>,
  );

  await screen.getByTestId("chat-header-flow-card-trigger").click();
  await expect.element(page.getByTestId("flow-card-compute-mode-permission-note")).toBeVisible();
  await expect.element(page.getByTestId("flow-card-compute-mode-codex_only")).toBeDisabled();
  await expect
    .element(page.getByText("File reading is disabled for this environment."))
    .toBeVisible();
  expect(state.readFileCalls).toHaveLength(0);

  // Pending filesystem permission resolution also suppresses file reads.
  await act(() => {
    state.filesystemAccess = { canReadFiles: false, isPending: true, error: null };
    state.notify();
  });
  await expect.element(page.getByText("Reading…")).toBeVisible();
  expect(state.readFileCalls).toHaveLength(0);

  await screen.rerender(
    <TooltipProvider>
      <div className="flex justify-end p-6">
        <ProjectFlowCardButton
          environmentId={ENV_ID}
          threadRef={THREAD_REF}
          projectName={null}
          workspaceRoot={null}
        />
      </div>
    </TooltipProvider>,
  );
  await expect
    .element(page.getByText("No workspace directory linked to this thread."))
    .toBeVisible();
});

it("preserves per-environment in-flight pending compute mode across environment switches (A -> B -> A)", async () => {
  using _env = setupFlowCard();
  const callbacksByEnv = new Map<
    string,
    { onSaved?: (saved?: ServerSettings) => void; onFailed?: () => void }
  >();
  state.updateSettingsMock.mockImplementation(
    (
      environmentId: EnvironmentId | null,
      _patch: { computeMode?: ComputeMode },
      callbacks?: { onSaved?: (saved?: ServerSettings) => void; onFailed?: () => void },
    ) => {
      if (environmentId && callbacks) {
        callbacksByEnv.set(environmentId, callbacks);
      }
    },
  );

  const renderForEnv = (envId: EnvironmentId, ref: typeof THREAD_REF) => (
    <TooltipProvider>
      <div className="flex justify-end p-6">
        <ProjectFlowCardButton
          environmentId={envId}
          threadRef={ref}
          projectName="Multi Env"
          workspaceRoot="/repo/multi"
        />
      </div>
    </TooltipProvider>
  );

  await using screen = await render(renderForEnv(ENV_ID, THREAD_REF));
  const trigger = screen.getByTestId("chat-header-flow-card-trigger");
  await trigger.click();

  // Start write on env A (remains in-flight).
  await page.getByTestId("flow-card-compute-mode-google_only").click();
  await expect.element(trigger).toHaveAttribute("data-compute-mode", "google_only");
  await expect.element(page.getByTestId("flow-card-compute-mode-codex_only")).toBeDisabled();

  // Switch to env B and start a separate write on env B.
  await screen.rerender(renderForEnv(ENV_B_ID, THREAD_B_REF));
  await expect.element(trigger).toHaveAttribute("data-compute-mode", "mixed");
  await expect.element(page.getByTestId("flow-card-compute-mode-codex_only")).toBeEnabled();
  await page.getByTestId("flow-card-compute-mode-codex_only").click();
  await expect.element(trigger).toHaveAttribute("data-compute-mode", "codex_only");

  // Switch back to env A before A settles: A must still keep its pending google_only and stay locked.
  await screen.rerender(renderForEnv(ENV_ID, THREAD_REF));
  await expect.element(trigger).toHaveAttribute("data-compute-mode", "google_only");
  await expect.element(page.getByTestId("flow-card-compute-mode-codex_only")).toBeDisabled();

  // Settling B does not clear A's pending state.
  await act(() => {
    state.computeModeByEnv = { ...state.computeModeByEnv, [ENV_B_ID]: "codex_only" };
    state.notify();
    callbacksByEnv.get(ENV_B_ID)?.onSaved?.({
      ...DEFAULT_SERVER_SETTINGS,
      computeMode: "codex_only",
    });
  });
  await expect.element(page.getByTestId("flow-card-compute-mode-codex_only")).toBeDisabled();

  // Settling A unlocks A and reflects the saved value.
  await act(() => {
    state.computeModeByEnv = { ...state.computeModeByEnv, [ENV_ID]: "google_only" };
    state.notify();
    callbacksByEnv.get(ENV_ID)?.onSaved?.({
      ...DEFAULT_SERVER_SETTINGS,
      computeMode: "google_only",
    });
  });
  await expect.element(page.getByTestId("flow-card-compute-mode-codex_only")).toBeEnabled();
});

it("warns without false confirmation when an older server drops computeMode", async () => {
  using _env = setupFlowCard();
  state.updateSettingsMock.mockImplementationOnce(
    (
      _environmentId: EnvironmentId | null,
      _patch: { computeMode?: ComputeMode },
      callbacks?: { onSaved?: (saved?: ServerSettings) => void },
    ) => {
      callbacks?.onSaved?.({
        ...DEFAULT_SERVER_SETTINGS,
        computeMode: "mixed",
      });
    },
  );

  await using screen = await render(
    <TooltipProvider>
      <div className="flex justify-end p-6">
        <ProjectFlowCardButton
          environmentId={ENV_ID}
          threadRef={THREAD_REF}
          projectName="Legacy Env"
          workspaceRoot="/repo/legacy"
        />
      </div>
    </TooltipProvider>,
  );

  await screen.getByTestId("chat-header-flow-card-trigger").click();
  await page.getByTestId("flow-card-compute-mode-codex_only").click();

  expect(state.toastAdd).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "warning",
      title: "Compute mode was not saved",
    }),
  );
  await expect
    .element(screen.getByTestId("chat-header-flow-card-trigger"))
    .toHaveAttribute("data-compute-mode", "mixed");
});

it.each(["light", "dark"] as const)(
  "renders cleanly without overflow in %s mode on desktop and narrow viewports",
  async (appearance) => {
    using _env = setupFlowCard();
    await page.viewport(1280, 800);
    await act(() => {
      document.documentElement.classList.toggle("dark", appearance === "dark");
    });

    await using screen = await render(
      <TooltipProvider>
        <div className="flex w-full justify-end p-4">
          <ProjectFlowCardButton
            environmentId={ENV_ID}
            threadRef={THREAD_REF}
            projectName="Yoyo Studio"
            workspaceRoot="/repo/yoyo-studio"
          />
        </div>
      </TooltipProvider>,
    );

    await screen.getByTestId("chat-header-flow-card-trigger").click();
    const popover = page.getByTestId("project-flow-card-popover");
    await expect.element(popover).toBeVisible();

    const desktopRect = popover.element().getBoundingClientRect();
    expect(desktopRect.left).toBeGreaterThanOrEqual(0);
    expect(desktopRect.right).toBeLessThanOrEqual(1280);
    expect(desktopRect.width).toBeGreaterThan(280);
    expect(popover.element().scrollWidth).toBeLessThanOrEqual(popover.element().clientWidth + 2);

    await page.viewport(520, 720);
    await expect
      .poll(() => popover.element().getBoundingClientRect().right)
      .toBeLessThanOrEqual(520);
    const narrowRect = popover.element().getBoundingClientRect();
    expect(narrowRect.left).toBeGreaterThanOrEqual(0);
    expect(popover.element().scrollWidth).toBeLessThanOrEqual(popover.element().clientWidth + 2);
  },
);

it("customizes per-mode model and intelligence level in the flow card, resets to default, and warns if an older server drops computeModeProfiles", async () => {
  using _env = setupFlowCard();
  await using screen = await render(
    <TooltipProvider>
      <div className="flex justify-end p-6">
        <ProjectFlowCardButton
          environmentId={ENV_ID}
          threadRef={THREAD_REF}
          projectName="Yoyo Studio"
          workspaceRoot="/repo/yoyo-studio"
        />
      </div>
    </TooltipProvider>,
  );

  await screen.getByTestId("chat-header-flow-card-trigger").click();
  await page.getByTestId("flow-card-toggle-model-editor").click();
  await expect.element(page.getByTestId("flow-card-compute-mode-profile-editor")).toBeVisible();

  await page.getByTestId("flow-card-compute-mode-profile-review-model").click();
  await page.getByRole("option", { name: "GPT-6.3-Astra (Codex)" }).click();

  expect(state.updateSettingsMock).toHaveBeenLastCalledWith(
    ENV_ID,
    {
      computeModeProfiles: {
        mixed: {
          review: {
            providerInstanceId: "codex",
            model: "gpt-6.3-astra",
            effort: "high",
          },
        },
      },
    },
    expect.objectContaining({ onSaved: expect.any(Function), onFailed: expect.any(Function) }),
  );

  await page.getByTestId("flow-card-compute-mode-profile-review-effort").click();
  await page.getByRole("option", { name: "Extra High" }).click();

  await expect.element(page.getByText(/GPT-6\.3-Astra · Extra High/)).toBeVisible();

  await page.getByTestId("flow-card-compute-mode-profile-reset").click();
  expect(state.updateSettingsMock).toHaveBeenLastCalledWith(
    ENV_ID,
    { computeModeProfiles: { mixed: null } },
    expect.objectContaining({ onSaved: expect.any(Function), onFailed: expect.any(Function) }),
  );

  // Older server silently strips computeModeProfiles -> show warning toast.
  state.updateSettingsMock.mockImplementationOnce(
    (
      _environmentId: EnvironmentId | null,
      _patch: unknown,
      callbacks?: { onSaved?: (saved?: ServerSettings) => void },
    ) => {
      callbacks?.onSaved?.({
        ...DEFAULT_SERVER_SETTINGS,
        computeMode: "mixed",
        computeModeProfiles: {},
      });
    },
  );
  await page.getByTestId("flow-card-compute-mode-profile-primary-effort").click();
  await page.getByRole("option", { name: "Low" }).click();
  expect(state.toastAdd).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "warning",
      title: "Compute model pairing was not saved",
    }),
  );

  // Failed save rolls back the editor's optimistic overlay so a subsequent effort edit uses the
  // persisted model (GPT-6.2-Sol), not the rejected model (GPT-6.3-Astra).
  let failReviewSave: (() => void) | undefined;
  state.updateSettingsMock.mockImplementationOnce(
    (
      _environmentId: EnvironmentId | null,
      _patch: unknown,
      callbacks?: { onFailed?: () => void },
    ) => {
      failReviewSave = callbacks?.onFailed;
    },
  );
  await page.getByTestId("flow-card-compute-mode-profile-review-model").click();
  await page.getByRole("option", { name: "GPT-6.3-Astra (Codex)" }).click();
  await expect
    .element(page.getByTestId("flow-card-compute-mode-profile-review-model"))
    .toBeDisabled();
  failReviewSave?.();
  await expect
    .element(page.getByTestId("flow-card-compute-mode-profile-review-model"))
    .toBeEnabled();
  await expect
    .element(page.getByTestId("flow-card-compute-mode-profile-review-model"))
    .toHaveTextContent("GPT-6.2-Sol (Codex)");

  await page.getByTestId("flow-card-compute-mode-profile-review-effort").click();
  await page.getByRole("option", { name: "Max" }).click();
  expect(state.updateSettingsMock).toHaveBeenLastCalledWith(
    ENV_ID,
    {
      computeModeProfiles: {
        mixed: {
          review: {
            providerInstanceId: "codex",
            model: "gpt-6.2-sol",
            effort: "max",
          },
        },
      },
    },
    expect.objectContaining({ onSaved: expect.any(Function), onFailed: expect.any(Function) }),
  );

  // When a model switch RPC returns onSaved(saved) while the WebSocket serverConfig push lags,
  // a follow-up effort edit must keep the RPC-confirmed model instead of overwriting with the old one;
  // once WS catches up through both echoes, a later external revert must NOT resurrect the old baseline.
  const highProfiles: ComputeModeProfiles = {
    mixed: {
      primary: {
        providerInstanceId: "codex",
        model: "gpt-6.2-sol",
        effort: "high",
      },
    },
  };
  const maxProfiles: ComputeModeProfiles = {
    mixed: {
      primary: {
        providerInstanceId: "codex",
        model: "gpt-6.2-sol",
        effort: "max",
      },
    },
  };
  state.updateSettingsMock.mockImplementationOnce(
    (
      _environmentId: EnvironmentId | null,
      _patch: unknown,
      callbacks?: { onSaved?: (saved?: ServerSettings) => void },
    ) => {
      callbacks?.onSaved?.({
        ...DEFAULT_SERVER_SETTINGS,
        computeMode: "mixed",
        computeModeProfiles: highProfiles,
      });
    },
  );
  state.updateSettingsMock.mockImplementationOnce(
    (
      _environmentId: EnvironmentId | null,
      _patch: unknown,
      callbacks?: { onSaved?: (saved?: ServerSettings) => void },
    ) => {
      callbacks?.onSaved?.({
        ...DEFAULT_SERVER_SETTINGS,
        computeMode: "mixed",
        computeModeProfiles: maxProfiles,
      });
    },
  );
  await page.getByTestId("flow-card-compute-mode-profile-primary-model").click();
  await page.getByRole("option", { name: "GPT-6.2-Sol (Codex)" }).click();
  await expect
    .element(page.getByTestId("flow-card-compute-mode-profile-primary-model"))
    .toHaveTextContent("GPT-6.2-Sol (Codex)");

  await page.getByTestId("flow-card-compute-mode-profile-primary-effort").click();
  await page.getByRole("option", { name: "Max", exact: true }).click();
  expect(state.updateSettingsMock).toHaveBeenLastCalledWith(
    ENV_ID,
    {
      computeModeProfiles: {
        mixed: {
          primary: {
            providerInstanceId: "codex",
            model: "gpt-6.2-sol",
            effort: "max",
          },
        },
      },
    },
    expect.objectContaining({ onSaved: expect.any(Function), onFailed: expect.any(Function) }),
  );
  await expect
    .element(page.getByTestId("flow-card-compute-mode-profile-primary-effort"))
    .toHaveTextContent("Max");

  // Push WS echo #1 (`high`) -> stays on `Max` while lagging.
  await act(() => {
    state.computeModeProfilesByEnv = { ...state.computeModeProfilesByEnv, [ENV_ID]: highProfiles };
    state.notify();
  });
  await expect
    .element(page.getByTestId("flow-card-compute-mode-profile-primary-effort"))
    .toHaveTextContent("Max");

  // Push WS echo #2 (`max`) -> catches up and evicts settled baseline.
  await act(() => {
    state.computeModeProfilesByEnv = { ...state.computeModeProfilesByEnv, [ENV_ID]: maxProfiles };
    state.notify();
  });
  await expect
    .element(page.getByTestId("flow-card-compute-mode-profile-primary-effort"))
    .toHaveTextContent("Max");

  // Another client reverts back to `high` -> must show `High`, NOT resurrect expired `Max`.
  await act(() => {
    state.computeModeProfilesByEnv = {
      ...state.computeModeProfilesByEnv,
      [ENV_ID]: {
        mixed: {
          primary: {
            providerInstanceId: "codex",
            model: "gpt-6.2-sol",
            effort: "high",
          },
        },
      },
    };
    state.notify();
  });
  await expect
    .element(page.getByTestId("flow-card-compute-mode-profile-primary-effort"))
    .toHaveTextContent("High");
});

it("evicts settled compute mode in the background across A -> B -> A switches when A receives confirmation and then reverts externally", async () => {
  using _env = setupFlowCard();
  // Keep RPC onSkipped/onSaved returning Google only WITHOUT pushing WS yet.
  state.updateSettingsMock.mockImplementationOnce(
    (
      _environmentId: EnvironmentId | null,
      _patch: unknown,
      callbacks?: { onSaved?: (saved?: ServerSettings) => void },
    ) => {
      callbacks?.onSaved?.({
        ...DEFAULT_SERVER_SETTINGS,
        computeMode: "google_only",
        computeModeProfiles: {},
      });
    },
  );

  await using screen = await render(
    <TooltipProvider>
      <div className="flex justify-end p-6">
        <ProjectFlowCardButton
          environmentId={ENV_ID}
          threadRef={THREAD_REF}
          projectName="Yoyo Studio"
          workspaceRoot="/repo/yoyo-studio"
        />
      </div>
    </TooltipProvider>,
  );

  await screen.getByTestId("chat-header-flow-card-trigger").click();
  await page.getByTestId("flow-card-compute-mode-google_only").click();
  await expect
    .element(screen.getByTestId("chat-header-flow-card-trigger"))
    .toHaveAttribute("data-compute-mode", "google_only");

  // Switch to environment B before env A's WS push arrives.
  await screen.rerender(
    <TooltipProvider>
      <div className="flex justify-end p-6">
        <ProjectFlowCardButton
          environmentId={ENV_B_ID}
          threadRef={THREAD_B_REF}
          projectName="Env B"
          workspaceRoot="/repo/env-b"
        />
      </div>
    </TooltipProvider>,
  );

  // While on B, env A receives its Google only confirmation, then another client reverts A to Mixed.
  await act(() => {
    state.computeModeByEnv = { ...state.computeModeByEnv, [ENV_ID]: "google_only" };
    state.notify();
  });
  await act(() => {
    state.computeModeByEnv = { ...state.computeModeByEnv, [ENV_ID]: "mixed" };
    state.notify();
  });

  // Returning to env A must show live Mixed, NOT resurrect the expired Google only settled value.
  await screen.rerender(
    <TooltipProvider>
      <div className="flex justify-end p-6">
        <ProjectFlowCardButton
          environmentId={ENV_ID}
          threadRef={THREAD_REF}
          projectName="Yoyo Studio"
          workspaceRoot="/repo/yoyo-studio"
        />
      </div>
    </TooltipProvider>,
  );
  await expect
    .element(screen.getByTestId("chat-header-flow-card-trigger"))
    .toHaveAttribute("data-compute-mode", "mixed");

  // Late RPC response order: start Mixed -> Google only on A, keep RPC in flight while switching
  // to B, let A receive WS confirmation (Google only) and then external revert (Mixed), release the
  // stale RPC response, and switch back to A -> Flow Card must stay on Mixed.
  let resolveLateRpc: ((saved: ServerSettings) => void) | undefined;
  state.updateSettingsMock.mockImplementationOnce(
    (
      _environmentId: EnvironmentId | null,
      _patch: unknown,
      callbacks?: { onSaved?: (saved?: ServerSettings) => void },
    ) => {
      resolveLateRpc = (saved) => callbacks?.onSaved?.(saved);
    },
  );
  await page.getByTestId("flow-card-compute-mode-google_only").click();
  await expect
    .element(screen.getByTestId("chat-header-flow-card-trigger"))
    .toHaveAttribute("data-compute-mode", "google_only");

  await screen.rerender(
    <TooltipProvider>
      <div className="flex justify-end p-6">
        <ProjectFlowCardButton
          environmentId={ENV_B_ID}
          threadRef={THREAD_B_REF}
          projectName="Env B"
          workspaceRoot="/repo/env-b"
        />
      </div>
    </TooltipProvider>,
  );

  await act(() => {
    state.computeModeByEnv = { ...state.computeModeByEnv, [ENV_ID]: "google_only" };
    state.notify();
  });
  await act(() => {
    state.computeModeByEnv = { ...state.computeModeByEnv, [ENV_ID]: "mixed" };
    state.notify();
  });

  await act(() => {
    resolveLateRpc?.({
      ...DEFAULT_SERVER_SETTINGS,
      computeMode: "google_only",
      computeModeProfiles: {},
    });
  });

  await screen.rerender(
    <TooltipProvider>
      <div className="flex justify-end p-6">
        <ProjectFlowCardButton
          environmentId={ENV_ID}
          threadRef={THREAD_REF}
          projectName="Yoyo Studio"
          workspaceRoot="/repo/yoyo-studio"
        />
      </div>
    </TooltipProvider>,
  );
  await expect
    .element(screen.getByTestId("chat-header-flow-card-trigger"))
    .toHaveAttribute("data-compute-mode", "mixed");

  // Chained toggle-back (Mixed -> Google only settled while WS lags -> Mixed late RPC):
  // If WS replays Google only -> Mixed -> external Google only before the second RPC resolves,
  // releasing the late Mixed RPC must NOT override live Google only back to Mixed.
  let resolveToggleBackRpc: ((saved: ServerSettings) => void) | undefined;
  state.updateSettingsMock.mockImplementationOnce(
    (
      _environmentId: EnvironmentId | null,
      _patch: unknown,
      callbacks?: { onSaved?: (saved?: ServerSettings) => void },
    ) => {
      callbacks?.onSaved?.({
        ...DEFAULT_SERVER_SETTINGS,
        computeMode: "google_only",
        computeModeProfiles: {},
      });
    },
  );
  state.updateSettingsMock.mockImplementationOnce(
    (
      _environmentId: EnvironmentId | null,
      _patch: unknown,
      callbacks?: { onSaved?: (saved?: ServerSettings) => void },
    ) => {
      resolveToggleBackRpc = (saved) => callbacks?.onSaved?.(saved);
    },
  );

  await page.getByTestId("flow-card-compute-mode-google_only").click();
  await expect
    .element(screen.getByTestId("chat-header-flow-card-trigger"))
    .toHaveAttribute("data-compute-mode", "google_only");

  await page.getByTestId("flow-card-compute-mode-mixed").click();
  await expect
    .element(screen.getByTestId("chat-header-flow-card-trigger"))
    .toHaveAttribute("data-compute-mode", "mixed");

  await act(() => {
    state.computeModeByEnv = { ...state.computeModeByEnv, [ENV_ID]: "google_only" };
    state.notify();
  });
  await act(() => {
    state.computeModeByEnv = { ...state.computeModeByEnv, [ENV_ID]: "mixed" };
    state.notify();
  });
  await act(() => {
    state.computeModeByEnv = { ...state.computeModeByEnv, [ENV_ID]: "google_only" };
    state.notify();
  });

  await act(() => {
    resolveToggleBackRpc?.({
      ...DEFAULT_SERVER_SETTINGS,
      computeMode: "mixed",
      computeModeProfiles: {},
    });
  });

  await expect
    .element(screen.getByTestId("chat-header-flow-card-trigger"))
    .toHaveAttribute("data-compute-mode", "google_only");
});

it("keeps an offline provider instance distinct from an online instance sharing the same slug, enforces managed locks, and deduplicates same-render resets", async () => {
  // 1) Offline instance with the same model slug stays visibly distinct and allows switching to the online instance.
  using _offlineEnv = setupFlowCard({
    computeModeProfilesByEnv: {
      [ENV_ID]: {
        mixed: {
          primary: { providerInstanceId: "antigravity", model: "gemini-4-neon", effort: "xhigh" },
          engineering: { providerInstanceId: "codex", model: "gpt-6.2-sol", effort: "high" },
          review: { providerInstanceId: "offline-codex", model: "gpt-6.2-sol", effort: "high" },
        },
      },
    },
  });
  await using screen = await render(
    <TooltipProvider>
      <div className="flex justify-end p-6">
        <ProjectFlowCardButton
          environmentId={ENV_ID}
          threadRef={THREAD_REF}
          projectName="Yoyo Studio"
          workspaceRoot="/repo/yoyo-studio"
        />
      </div>
    </TooltipProvider>,
  );

  await screen.getByTestId("chat-header-flow-card-trigger").click();
  await page.getByTestId("flow-card-toggle-model-editor").click();
  const reviewModelTrigger = page.getByTestId("flow-card-compute-mode-profile-review-model");
  await expect.element(reviewModelTrigger).toHaveTextContent("gpt-6.2-sol (offline-codex)");

  // Selecting the online Codex instance with the same slug is not swallowed and sends only the review slot.
  await reviewModelTrigger.click();
  await page.getByRole("option", { name: "GPT-6.2-Sol (Codex)" }).click();
  expect(state.updateSettingsMock).toHaveBeenLastCalledWith(
    ENV_ID,
    {
      computeModeProfiles: {
        mixed: {
          review: { providerInstanceId: "codex", model: "gpt-6.2-sol", effort: "high" },
        },
      },
    },
    expect.anything(),
  );

  // 2) Synchronous back-to-back reset clicks in one render tick emit only one RPC.
  await act(() => {
    state.computeModeProfilesByEnv = {
      [ENV_ID]: {
        mixed: {
          primary: { providerInstanceId: "antigravity", model: "gemini-4-neon", effort: "high" },
          engineering: { providerInstanceId: "codex", model: "gpt-6.2-sol", effort: "high" },
          review: { providerInstanceId: "codex", model: "gpt-6.3-astra", effort: "high" },
        },
      },
    };
    state.notify();
  });
  state.updateSettingsMock.mockClear();
  let pendingCallbacks: { onSaved?: (saved?: ServerSettings) => void } | undefined;
  state.updateSettingsMock.mockImplementationOnce((_env, _patch, callbacks) => {
    pendingCallbacks = callbacks;
  });
  const resetButton = page
    .getByTestId("flow-card-compute-mode-profile-reset")
    .element() as HTMLButtonElement;
  resetButton.click();
  resetButton.click();
  expect(state.updateSettingsMock).toHaveBeenCalledTimes(1);
  await act(() => {
    pendingCallbacks?.onSaved?.({ ...DEFAULT_SERVER_SETTINGS, computeModeProfiles: {} });
  });

  // 3) Managed policy locking `computeModeProfiles.mixed` disables profile editing & hides Reset.
  await act(() => {
    state.managedPolicyByEnv = {
      [ENV_ID]: {
        organization: "Example Corp",
        lockedSettings: ["computeModeProfiles.mixed"],
        limits: {},
      },
    };
    state.notify();
  });
  await expect.element(page.getByTestId("flow-card-compute-mode-managed-note")).toBeVisible();
  await expect.element(page.getByText("Managed by Example Corp.")).toBeVisible();
  await expect
    .element(page.getByTestId("flow-card-compute-mode-profile-review-model"))
    .toBeDisabled();
  await expect
    .element(page.getByTestId("flow-card-compute-mode-profile-reset"))
    .not.toBeInTheDocument();
  await expect.element(page.getByTestId("flow-card-compute-mode-google_only")).toBeEnabled();
});

it("detects coalesced higher-revision WS updates when intermediate echoes are skipped and keeps the 9th backlogged save without reverting", async () => {
  using _env = setupFlowCard({
    settingsRevisionByEnv: { [ENV_ID]: 1, [ENV_B_ID]: 1 },
    bootIdByEnv: { [ENV_ID]: "boot-a", [ENV_B_ID]: "boot-b" },
  });

  // 1) Coalesced skipped intermediate echo: Mixed (rev 1) -> Google only (RPC pending) ->
  // another client reverts to Mixed and WS delivers only Mixed (rev 3) -> late RPC resolves
  // Google only -> UI must remain Mixed.
  let resolveCoalescedRpc: ((saved: ServerSettings) => void) | undefined;
  state.updateSettingsMock.mockImplementationOnce(
    (
      _environmentId: EnvironmentId | null,
      _patch: unknown,
      callbacks?: { onSaved?: (saved?: ServerSettings) => void },
    ) => {
      resolveCoalescedRpc = (saved) => callbacks?.onSaved?.(saved);
    },
  );

  await using screen = await render(
    <TooltipProvider>
      <div className="flex justify-end p-6">
        <ProjectFlowCardButton
          environmentId={ENV_ID}
          threadRef={THREAD_REF}
          projectName="Yoyo Studio"
          workspaceRoot="/repo/yoyo-studio"
        />
      </div>
    </TooltipProvider>,
  );

  await screen.getByTestId("chat-header-flow-card-trigger").click();
  await page.getByTestId("flow-card-compute-mode-google_only").click();
  await expect
    .element(screen.getByTestId("chat-header-flow-card-trigger"))
    .toHaveAttribute("data-compute-mode", "google_only");

  // Config subscription skips intermediate Google only (rev 2) and jumps straight to Mixed (rev 3).
  await act(() => {
    state.computeModeByEnv = { ...state.computeModeByEnv, [ENV_ID]: "mixed" };
    state.settingsRevisionByEnv = { ...state.settingsRevisionByEnv, [ENV_ID]: 3 };
    state.notify();
  });

  // Releasing the stale Google only RPC must NOT resurrect Google only over Mixed (rev 3).
  await act(() => {
    resolveCoalescedRpc?.({
      ...DEFAULT_SERVER_SETTINGS,
      computeMode: "google_only",
      computeModeProfiles: {},
    });
  });
  await expect
    .element(screen.getByTestId("chat-header-flow-card-trigger"))
    .toHaveAttribute("data-compute-mode", "mixed");

  // 2) Nine consecutive saves while WS stays pinned at Mixed (rev 3):
  // Save #1: Google only, Saves #2..#8: 7 distinct profile edits, Save #9: Codex only.
  // The 9th save must stay on Codex only instead of evicting the still-live Mixed (rev 3) baseline.
  let simulatedSettings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    computeMode: "mixed",
    computeModeProfiles: {},
  };
  state.updateSettingsMock.mockImplementation(
    (
      _environmentId: EnvironmentId | null,
      patch: {
        computeMode?: ComputeMode;
        computeModeProfiles?: Partial<Record<ComputeMode, ComputeModeProfile | null>>;
      },
      callbacks?: { onSaved?: (saved?: ServerSettings) => void },
    ) => {
      if (patch.computeMode !== undefined) {
        simulatedSettings = { ...simulatedSettings, computeMode: patch.computeMode };
      }
      if (patch.computeModeProfiles !== undefined) {
        const nextProfiles: Record<string, ComputeModeProfile | undefined> = {
          ...simulatedSettings.computeModeProfiles,
        };
        for (const [modeKey, profilePatch] of Object.entries(patch.computeModeProfiles)) {
          if (profilePatch === null) {
            delete nextProfiles[modeKey];
          } else if (profilePatch !== undefined) {
            nextProfiles[modeKey] = {
              ...nextProfiles[modeKey],
              ...profilePatch,
            };
          }
        }
        simulatedSettings = {
          ...simulatedSettings,
          computeModeProfiles: nextProfiles as ComputeModeProfiles,
        };
      }
      callbacks?.onSaved?.(simulatedSettings);
    },
  );

  // Save #1: switch to Google only.
  await page.getByTestId("flow-card-compute-mode-google_only").click();
  await expect
    .element(screen.getByTestId("chat-header-flow-card-trigger"))
    .toHaveAttribute("data-compute-mode", "google_only");

  // Open model editor and perform 7 distinct profile edits (Saves #2..#8).
  await page.getByTestId("flow-card-toggle-model-editor").click();
  const profileEdits: ReadonlyArray<readonly [string, string]> = [
    ["flow-card-compute-mode-profile-primary-effort", "Low"],
    ["flow-card-compute-mode-profile-primary-effort", "Extra High"],
    ["flow-card-compute-mode-profile-primary-model", "Gemini Helium (Antigravity)"],
    ["flow-card-compute-mode-profile-primary-effort", "Medium"],
    ["flow-card-compute-mode-profile-review-model", "Gemini 4 Neon (Antigravity)"],
    ["flow-card-compute-mode-profile-review-effort", "Low"],
    ["flow-card-compute-mode-profile-review-effort", "Extra High"],
  ];
  for (const [triggerTestId, optionName] of profileEdits) {
    await page.getByTestId(triggerTestId).click();
    await page.getByRole("option", { name: optionName, exact: true }).click();
  }

  // Save #9: switch to Codex only while live WS is still Mixed (rev 3).
  await page.getByTestId("flow-card-compute-mode-codex_only").click();
  await expect
    .element(screen.getByTestId("chat-header-flow-card-trigger"))
    .toHaveAttribute("data-compute-mode", "codex_only");

  // Once WS finally catches up to Codex only (rev 12) and another client reverts to Mixed (rev 13),
  // Flow Card settles cleanly to Mixed.
  await act(() => {
    state.computeModeByEnv = { ...state.computeModeByEnv, [ENV_ID]: "codex_only" };
    state.computeModeProfilesByEnv = {
      ...state.computeModeProfilesByEnv,
      [ENV_ID]: simulatedSettings.computeModeProfiles,
    };
    state.settingsRevisionByEnv = { ...state.settingsRevisionByEnv, [ENV_ID]: 12 };
    state.notify();
  });
  await expect
    .element(screen.getByTestId("chat-header-flow-card-trigger"))
    .toHaveAttribute("data-compute-mode", "codex_only");

  await act(() => {
    state.computeModeByEnv = { ...state.computeModeByEnv, [ENV_ID]: "mixed" };
    state.settingsRevisionByEnv = { ...state.settingsRevisionByEnv, [ENV_ID]: 13 };
    state.notify();
  });
  await expect
    .element(screen.getByTestId("chat-header-flow-card-trigger"))
    .toHaveAttribute("data-compute-mode", "mixed");

  // 3) Coalesced revert back to an intermediate value after chained saves:
  // Mixed@13 -> save Google only (@14) -> save Codex only (@15) -> external client reverts to
  // Google only@16, and WS skips @14/@15 and delivers Google only@16 directly.
  // Case A: @16 arrives AFTER the second RPC resolves -> must NOT stay stuck on Codex only.
  state.updateSettingsMock.mockImplementationOnce(
    (
      _environmentId: EnvironmentId | null,
      _patch: unknown,
      callbacks?: { onSaved?: (saved?: ServerSettings) => void },
    ) => {
      callbacks?.onSaved?.({
        ...DEFAULT_SERVER_SETTINGS,
        computeMode: "google_only",
        computeModeProfiles: {},
      });
    },
  );
  state.updateSettingsMock.mockImplementationOnce(
    (
      _environmentId: EnvironmentId | null,
      _patch: unknown,
      callbacks?: { onSaved?: (saved?: ServerSettings) => void },
    ) => {
      callbacks?.onSaved?.({
        ...DEFAULT_SERVER_SETTINGS,
        computeMode: "codex_only",
        computeModeProfiles: {},
      });
    },
  );

  await page.getByTestId("flow-card-compute-mode-google_only").click();
  await page.getByTestId("flow-card-compute-mode-codex_only").click();
  await expect
    .element(screen.getByTestId("chat-header-flow-card-trigger"))
    .toHaveAttribute("data-compute-mode", "codex_only");

  await act(() => {
    state.computeModeByEnv = { ...state.computeModeByEnv, [ENV_ID]: "google_only" };
    state.computeModeProfilesByEnv = { ...state.computeModeProfilesByEnv, [ENV_ID]: {} };
    state.settingsRevisionByEnv = { ...state.settingsRevisionByEnv, [ENV_ID]: 16 };
    state.notify();
  });
  await expect
    .element(screen.getByTestId("chat-header-flow-card-trigger"))
    .toHaveAttribute("data-compute-mode", "google_only");

  // Case B: @19 arrives BEFORE the second RPC resolves -> releasing late Codex only RPC
  // must NOT override live Mixed@19.
  let resolveSecondChainedRpc: ((saved: ServerSettings) => void) | undefined;
  state.updateSettingsMock.mockImplementationOnce(
    (
      _environmentId: EnvironmentId | null,
      _patch: unknown,
      callbacks?: { onSaved?: (saved?: ServerSettings) => void },
    ) => {
      callbacks?.onSaved?.({
        ...DEFAULT_SERVER_SETTINGS,
        computeMode: "mixed",
        computeModeProfiles: {},
      });
    },
  );
  state.updateSettingsMock.mockImplementationOnce(
    (
      _environmentId: EnvironmentId | null,
      _patch: unknown,
      callbacks?: { onSaved?: (saved?: ServerSettings) => void },
    ) => {
      resolveSecondChainedRpc = (saved) => callbacks?.onSaved?.(saved);
    },
  );

  await page.getByTestId("flow-card-compute-mode-mixed").click();
  await page.getByTestId("flow-card-compute-mode-codex_only").click();
  await expect
    .element(screen.getByTestId("chat-header-flow-card-trigger"))
    .toHaveAttribute("data-compute-mode", "codex_only");

  await act(() => {
    state.computeModeByEnv = { ...state.computeModeByEnv, [ENV_ID]: "mixed" };
    state.settingsRevisionByEnv = { ...state.settingsRevisionByEnv, [ENV_ID]: 19 };
    state.notify();
  });
  await act(() => {
    resolveSecondChainedRpc?.({
      ...DEFAULT_SERVER_SETTINGS,
      computeMode: "codex_only",
      computeModeProfiles: {},
    });
  });
  await expect
    .element(screen.getByTestId("chat-header-flow-card-trigger"))
    .toHaveAttribute("data-compute-mode", "mixed");
});

it("supports per-project computeMode override, Follow global reset, and preserving sibling project overrides", async () => {
  const projectA = ProjectId.make("project-alpha");
  state.computeModeByEnv = { [ENV_ID]: "mixed" };
  state.computeModeProfilesByEnv = { [ENV_ID]: {} };
  state.projectSettingsOverridesByEnv = {
    [ENV_ID]: {
      [projectA]: { defaultAutoPull: true },
    },
  };
  state.settingsRevisionByEnv = { [ENV_ID]: 1 };
  state.bootIdByEnv = { [ENV_ID]: "boot-project-flow" };
  state.managedPolicyByEnv = {};
  state.canWriteSettings = true;
  state.updateSettingsMock.mockReset();
  state.toastAdd.mockReset();
  state.notify();

  const threadRef = scopeThreadRef(ENV_ID, ThreadId.make("thread-project-flow"));
  await using screen = await render(
    <TooltipProvider>
      <ProjectFlowCardButton
        environmentId={ENV_ID}
        projectId={projectA}
        threadRef={threadRef}
        projectName="Alpha Project"
        workspaceRoot="/repo/alpha"
      />
    </TooltipProvider>,
    { router: false },
  );

  const trigger = screen.getByTestId("chat-header-flow-card-trigger");
  await expect.element(trigger).toHaveAttribute("data-compute-mode", "mixed");
  await expect.element(trigger).toHaveAttribute("data-compute-mode-scope", "global");
  await trigger.click();

  await expect
    .element(page.getByTestId("flow-card-compute-mode-inherit"))
    .toHaveAttribute("aria-pressed", "true");
  await expect
    .element(page.getByTestId("flow-card-compute-mode-scope-badge"))
    .toHaveTextContent("Follows global");

  state.updateSettingsMock.mockImplementationOnce(
    (
      _environmentId: EnvironmentId | null,
      patch: { projectSettingsOverrides?: Record<string, ProjectSettingsOverrides | null> },
      callbacks?: { onSaved?: (saved?: ServerSettings) => void },
    ) => {
      const nextEntry = patch.projectSettingsOverrides?.[projectA];
      state.projectSettingsOverridesByEnv = {
        [ENV_ID]: nextEntry ? { [projectA]: nextEntry } : {},
      };
      state.settingsRevisionByEnv = { [ENV_ID]: 2 };
      const saved: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        computeMode: "mixed",
        projectSettingsOverrides: state.projectSettingsOverridesByEnv[ENV_ID] ?? {},
      };
      state.notify();
      callbacks?.onSaved?.(saved);
    },
  );

  await page.getByTestId("flow-card-compute-mode-google_only").click();
  expect(state.updateSettingsMock).toHaveBeenCalledWith(
    ENV_ID,
    {
      projectSettingsOverrides: {
        [projectA]: { defaultAutoPull: true, computeMode: "google_only" },
      },
    },
    expect.any(Object),
  );
  await expect.element(trigger).toHaveAttribute("data-compute-mode", "google_only");
  await expect.element(trigger).toHaveAttribute("data-compute-mode-scope", "project");
  await expect
    .element(page.getByTestId("flow-card-compute-mode-scope-badge"))
    .toHaveTextContent("Project");

  state.updateSettingsMock.mockImplementationOnce(
    (
      _environmentId: EnvironmentId | null,
      patch: { projectSettingsOverrides?: Record<string, ProjectSettingsOverrides | null> },
      callbacks?: { onSaved?: (saved?: ServerSettings) => void },
    ) => {
      const nextEntry = patch.projectSettingsOverrides?.[projectA];
      state.projectSettingsOverridesByEnv = {
        [ENV_ID]: nextEntry ? { [projectA]: nextEntry } : {},
      };
      state.settingsRevisionByEnv = { [ENV_ID]: 3 };
      const saved: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        computeMode: "mixed",
        projectSettingsOverrides: state.projectSettingsOverridesByEnv[ENV_ID] ?? {},
      };
      state.notify();
      callbacks?.onSaved?.(saved);
    },
  );

  await page.getByTestId("flow-card-compute-mode-inherit").click();
  expect(state.updateSettingsMock).toHaveBeenLastCalledWith(
    ENV_ID,
    {
      projectSettingsOverrides: {
        [projectA]: { defaultAutoPull: true },
      },
    },
    expect.any(Object),
  );
  await expect.element(trigger).toHaveAttribute("data-compute-mode", "mixed");
  await expect.element(trigger).toHaveAttribute("data-compute-mode-scope", "global");
});

it("coordinates concurrent and sequential project computeMode + profile writes across sibling mounted surfaces without clobbering", async () => {
  const projectA = ProjectId.make("project-shared-coord");
  state.computeModeByEnv = { [ENV_ID]: "mixed" };
  state.computeModeProfilesByEnv = { [ENV_ID]: {} };
  state.projectSettingsOverridesByEnv = { [ENV_ID]: {} };
  state.settingsRevisionByEnv = { [ENV_ID]: 1 };
  state.bootIdByEnv = { [ENV_ID]: "boot-shared-coord" };
  state.managedPolicyByEnv = {};
  state.canWriteSettings = true;
  state.updateSettingsMock.mockReset();
  state.toastAdd.mockReset();
  state.notify();

  function SiblingSurface() {
    const projectState = useProjectComputeMode(ENV_ID, projectA, { notifyOnSave: false });
    return (
      <div>
        <span data-testid="sibling-mode">{projectState.computeMode}</span>
        <span data-testid="sibling-pending">{projectState.pending ? "true" : "false"}</span>
        <button
          type="button"
          data-testid="sibling-set-google"
          onClick={() => void projectState.setProjectComputeMode("google_only")}
        >
          Set Google
        </button>
        <button
          type="button"
          data-testid="sibling-set-review"
          onClick={() =>
            void projectState.updateProjectComputeModeProfile("google_only", {
              review: {
                providerInstanceId: "antigravity",
                model: "gemini-helium",
                effort: "xhigh",
              },
            })
          }
        >
          Set Review
        </button>
      </div>
    );
  }

  let resolveFirstRpc: ((saved: ServerSettings) => void) | undefined;
  state.updateSettingsMock.mockImplementationOnce(
    (
      _environmentId: EnvironmentId | null,
      _patch: unknown,
      callbacks?: { onSaved?: (saved?: ServerSettings) => void },
    ) => {
      resolveFirstRpc = (saved) => callbacks?.onSaved?.(saved);
    },
  );
  state.updateSettingsMock.mockImplementationOnce(
    (
      _environmentId: EnvironmentId | null,
      patch: { projectSettingsOverrides?: Record<string, ProjectSettingsOverrides | null> },
      callbacks?: { onSaved?: (saved?: ServerSettings) => void },
    ) => {
      const nextEntry = patch.projectSettingsOverrides?.[projectA];
      callbacks?.onSaved?.({
        ...DEFAULT_SERVER_SETTINGS,
        computeMode: "mixed",
        projectSettingsOverrides: nextEntry ? { [projectA]: nextEntry } : {},
      });
    },
  );

  const threadRef = scopeThreadRef(ENV_ID, ThreadId.make("thread-shared-coord"));
  await using screen = await render(
    <TooltipProvider>
      <ProjectFlowCardButton
        environmentId={ENV_ID}
        projectId={projectA}
        threadRef={threadRef}
        projectName="Coord Project"
        workspaceRoot="/repo/coord"
      />
      <SiblingSurface />
    </TooltipProvider>,
    { router: false },
  );

  // Trigger mode switch from SiblingSurface (e.g. Agent Island) while RPC stays in flight.
  await screen.getByTestId("sibling-set-google").click();
  await expect.element(screen.getByTestId("sibling-pending")).toHaveTextContent("true");
  await expect
    .element(screen.getByTestId("chat-header-flow-card-trigger"))
    .toHaveAttribute("data-compute-mode", "google_only");

  // While the first RPC is in flight, a concurrent profile write on the same project is ignored.
  await screen.getByTestId("sibling-set-review").click();
  expect(state.updateSettingsMock).toHaveBeenCalledTimes(1);

  // Once the first RPC resolves (BEFORE WS pushes new revision), a subsequent profile write builds
  // on top of the settled `computeMode: "google_only"` instead of overwriting it.
  await act(() => {
    resolveFirstRpc?.({
      ...DEFAULT_SERVER_SETTINGS,
      computeMode: "mixed",
      projectSettingsOverrides: {
        [projectA]: { computeMode: "google_only" },
      },
    });
  });
  await expect.element(screen.getByTestId("sibling-pending")).toHaveTextContent("false");

  await screen.getByTestId("sibling-set-review").click();
  expect(state.updateSettingsMock).toHaveBeenCalledTimes(2);
  expect(state.updateSettingsMock).toHaveBeenLastCalledWith(
    ENV_ID,
    {
      projectSettingsOverrides: {
        [projectA]: {
          computeMode: "google_only",
          computeModeProfiles: {
            google_only: {
              review: {
                providerInstanceId: "antigravity",
                model: "gemini-helium",
                effort: "xhigh",
              },
            },
          },
        },
      },
    },
    expect.any(Object),
  );
});
