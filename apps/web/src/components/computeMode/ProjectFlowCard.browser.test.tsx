import "../../index.css";

import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ThreadId,
  type ComputeMode,
  type ServerConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { useRightPanelStore } from "../../rightPanelStore";
import { TooltipProvider } from "../ui/tooltip";

interface FilesystemAccessState {
  readonly canReadFiles: boolean;
  readonly isPending: boolean;
  readonly error: string | null;
}

const state = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    computeModeByEnv: {} as Record<string, ComputeMode>,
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
      for (const listener of listeners) listener();
    },
  };
});

vi.mock(import("@effect/atom-react"), async (original) => {
  const actual = await original();
  const { useSyncExternalStore } = await import("react");
  return {
    ...actual,
    useAtomValue: ((atom: unknown) => {
      const modes = useSyncExternalStore(state.subscribe, () => state.computeModeByEnv);
      if (atom && typeof atom === "object" && "__flowTestKind" in atom) {
        const tagged = atom as
          | { readonly __flowTestKind: "serverConfig"; readonly environmentId: string }
          | { readonly __flowTestKind: "readFile"; readonly relativePath: string };
        if (tagged.__flowTestKind === "serverConfig") {
          return {
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              computeMode: modes[tagged.environmentId] ?? "mixed",
            },
          } as unknown as ServerConfig;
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
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: ((environmentId: string) => ({
        __flowTestKind: "serverConfig",
        environmentId,
      })) as never,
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
        patch: { computeMode?: ComputeMode },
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

const ENV_ID = EnvironmentId.make("env-flow");
const ENV_B_ID = EnvironmentId.make("env-flow-b");
const THREAD_ID = ThreadId.make("thread-flow");
const THREAD_REF = scopeThreadRef(ENV_ID, THREAD_ID);
const THREAD_B_REF = scopeThreadRef(ENV_B_ID, THREAD_ID);

function setupFlowCard(options?: {
  readonly computeModeByEnv?: Record<string, ComputeMode>;
  readonly canWriteSettings?: boolean;
  readonly filesystemAccess?: FilesystemAccessState;
}) {
  vi.clearAllMocks();
  state.computeModeByEnv = {
    [ENV_ID]: "mixed",
    [ENV_B_ID]: "mixed",
    ...options?.computeModeByEnv,
  };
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
      patch: { computeMode?: ComputeMode },
      callbacks?: { onSaved?: (saved?: ServerSettings) => void; onFailed?: () => void },
    ) => {
      if (environmentId && patch.computeMode) {
        state.computeModeByEnv = { ...state.computeModeByEnv, [environmentId]: patch.computeMode };
        state.notify();
        callbacks?.onSaved?.({
          ...DEFAULT_SERVER_SETTINGS,
          computeMode: patch.computeMode,
        });
      }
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
