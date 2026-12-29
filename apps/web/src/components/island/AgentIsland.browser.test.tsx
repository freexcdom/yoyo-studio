import "../../index.css";

import { secondTick } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import {
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type CodexBoostModeSettings,
  type ResolvedKeybindingsConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import type { NotificationMode } from "@t3tools/contracts/settings";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";
import type { LimitPresentations } from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import { getThemeSnapshot, refreshTheme, setAppearanceMode, setTheme } from "../../hooks/useTheme";
import { subscribeSnapShotComposerFocus } from "../../lib/desktopSnapShot";
import { useRightPanelStore } from "../../rightPanelStore";
import { useTerminalUiStateStore } from "../../terminalUiStateStore";
import {
  getDefaultThemeColors,
  installCustomTheme,
  removeCustomTheme,
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  THEME_FOLLOW_SYSTEM_STORAGE_KEY,
  THEME_HALVES_STORAGE_KEY,
} from "../../themePalette";
import { TooltipProvider } from "../ui/tooltip";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  requestAgentIslandNextAttention,
  setActiveThreadAccountContext,
  subscribeActiveThreadAccountSwitch,
  type AgentIslandThread,
} from "./agentIslandLogic";

const state = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const presentationsAtomMarker = Symbol("presentationsWithProvidersAtom");
  const keybindingsAtomMarker = Symbol("primaryServerKeybindingsAtom");
  return {
    shells: [] as ReadonlyArray<unknown>,
    pending: {} as Record<string, unknown>,
    presentations: new Map() as LimitPresentations,
    presentationsAtomMarker,
    keybindingsAtomMarker,
    keybindings: [] as ResolvedKeybindingsConfig,
    pathname: "/",
    primaryEnvironmentId: null as EnvironmentId | null,
    canWriteSettings: true,
    canWriteSettingsByEnv: {} as Record<string, boolean>,
    unreadRoomsCount: 0,
    notificationMode: "notifications-and-sound" as NotificationMode,
    codexBoostAutoDisableAtReset: true,
    respond: vi.fn(),
    updateServerSettings: vi.fn(),
    toastAdd: vi.fn(),
    navigate: vi.fn(),
    sound: vi.fn(),
    updateSettings: vi.fn(),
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
      const presentations = useSyncExternalStore(state.subscribe, () => state.presentations);
      const keybindings = useSyncExternalStore(state.subscribe, () => state.keybindings);
      if (atom === state.presentationsAtomMarker) {
        return presentations;
      }
      if (atom === state.keybindingsAtomMarker) {
        return keybindings;
      }
      return actual.useAtomValue(atom as never);
    }) as never,
  };
});

vi.mock(import("@tanstack/react-router"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  return {
    ...(await original()),
    useNavigate: (() => state.navigate) as never,
    useLocation: ((opts?: {
      select?: (loc: { pathname: string; search: Record<string, unknown> }) => unknown;
    }) => {
      const pathname = useSyncExternalStore(state.subscribe, () => state.pathname);
      const loc = { pathname, search: {} };
      return opts?.select ? opts.select(loc) : loc;
    }) as never,
  };
});
vi.mock(import("../../state/entities"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  return {
    ...(await original()),
    useQuietThreadShells: (() =>
      useSyncExternalStore(state.subscribe, () => state.shells)) as never,
    useProject: ((ref: { environmentId: EnvironmentId; projectId: ProjectId } | null) =>
      ref
        ? {
            id: ref.projectId,
            environmentId: ref.environmentId,
            title: "Demo project",
            isScratch: false,
          }
        : null) as never,
  };
});
vi.mock(import("../../state/environments"), async (original) => {
  const actual = await original();
  const { useSyncExternalStore } = await import("react");
  return {
    ...actual,
    usePrimaryEnvironmentId: (() =>
      useSyncExternalStore(state.subscribe, () => state.primaryEnvironmentId)) as never,
    useEnvironments: (() => {
      const presentations = useSyncExternalStore(state.subscribe, () => state.presentations);
      return {
        isReady: true,
        networkStatus: "online",
        presentationById: presentations,
        environments: [...presentations.entries()].map(([envId, presentation]) => ({
          ...presentation,
          connection:
            "connection" in presentation && presentation.connection
              ? presentation.connection
              : { phase: "connected", error: null, traceId: null },
          environmentId: envId,
          label: presentation.entry.target.label,
          displayUrl: null,
          relayManaged: false,
        })),
      };
    }) as never,
  };
});
vi.mock(import("../../state/presentation"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsWithProvidersAtom: state.presentationsAtomMarker as never,
    },
  };
});
vi.mock(import("../../state/rooms/useRoomsController"), async (original) => ({
  ...(await original()),
  useRoomsBadgeSummary: (() => ({ totalUnread: state.unreadRoomsCount })) as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    primaryServerKeybindingsAtom: state.keybindingsAtomMarker as never,
  };
});
vi.mock(import("../../hooks/useSettings"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  return {
    ...(await original()),
    getClientSettings: (() => ({
      notificationMode: state.notificationMode,
      codexBoostAutoDisableAtReset: state.codexBoostAutoDisableAtReset,
    })) as never,
    useClientSettings: ((
      selector?: (s: {
        notificationMode: NotificationMode;
        codexBoostAutoDisableAtReset: boolean;
      }) => unknown,
    ) => {
      const mode = useSyncExternalStore(state.subscribe, () => state.notificationMode);
      const codexBoostAutoDisableAtReset = useSyncExternalStore(
        state.subscribe,
        () => state.codexBoostAutoDisableAtReset,
      );
      const snapshot = { notificationMode: mode, codexBoostAutoDisableAtReset };
      return selector ? selector(snapshot) : snapshot;
    }) as never,
    updateClientSettings: ((patch: {
      notificationMode?: NotificationMode;
      codexBoostAutoDisableAtReset?: boolean;
    }) => {
      state.updateSettings(patch);
      let changed = false;
      if (patch.notificationMode !== undefined) {
        state.notificationMode = patch.notificationMode;
        changed = true;
      }
      if (patch.codexBoostAutoDisableAtReset !== undefined) {
        state.codexBoostAutoDisableAtReset = patch.codexBoostAutoDisableAtReset;
        changed = true;
      }
      if (changed) {
        state.notify();
      }
      return Promise.resolve();
    }) as never,
  };
});
vi.mock(import("../../state/threads"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const pendingAtom = Atom.family((threadId: string) =>
    Atom.make(() => state.pending[threadId] ?? null),
  );
  const actual = await original();
  return {
    ...actual,
    environmentThreadDetails: {
      ...actual.environmentThreadDetails,
      pendingRequestsAtom: ((ref: { threadId: string }) => pendingAtom(ref.threadId)) as never,
    },
  };
});
vi.mock(import("../../state/session"), async (original) => {
  const actual = await original();
  const { useSyncExternalStore } = await import("react");
  const hasWriteScope = (environmentId: unknown) =>
    typeof environmentId === "string" && environmentId in state.canWriteSettingsByEnv
      ? state.canWriteSettingsByEnv[environmentId]
      : state.canWriteSettings;
  return {
    ...actual,
    useEnvironmentScope: ((environmentId: unknown, scope: unknown) => {
      const canWrite = useSyncExternalStore(state.subscribe, () => hasWriteScope(environmentId));
      return scope === AuthSettingsWriteScope ? canWrite : true;
    }) as never,
    readEnvironmentScope: ((environmentId: unknown, scope: unknown) =>
      scope === AuthSettingsWriteScope ? hasWriteScope(environmentId) : true) as never,
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((_command: unknown, options?: { readonly label?: string }) =>
    options?.label === "server settings update"
      ? state.updateServerSettings
      : state.respond) as never,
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
vi.mock(import("../../threadNotifications"), async (original) => ({
  ...(await original()),
  playUiFeedbackSound: state.sound,
}));

import { AgentIsland } from "./AgentIsland";

const environmentId = EnvironmentId.make("island-env");

function shell(id: string, overrides: Partial<AgentIslandThread> = {}): AgentIslandThread {
  return {
    environmentId,
    id: ThreadId.make(id),
    projectId: ProjectId.make("project"),
    title: `Thread ${id}`,
    lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
    archivedAt: null,
    deletedAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingUserInputAt: null,
    updatedAt: "2026-11-01T00:00:00.000Z",
    runtime: null,
    latestRun: null,
    lastVisitedAt: null,
    settledOverride: null,
    ...overrides,
  } as AgentIslandThread;
}

const running = shell("runner", {
  runtime: {
    status: "running",
    activeRunId: null,
    activityStartedAt: "2026-11-01T00:00:00.000Z",
    providerInstanceId: "codex",
    providerName: null,
    lastError: null,
    updatedAt: "2026-11-01T00:00:00.000Z",
  } as AgentIslandThread["runtime"],
});

function approvalRequests(requestId: string, detail: string): PendingThreadRequests {
  return {
    approvals: [
      {
        requestId: RuntimeRequestId.make(requestId),
        requestKind: "command",
        detail,
        createdAt: "2026-11-01T00:00:00.000Z",
        responseCapability: "live",
      },
    ],
    userInputs: [],
  };
}

function setup(
  shells: ReadonlyArray<AgentIslandThread>,
  pending: Record<string, unknown> = {},
  options: {
    presentations?: LimitPresentations;
    unreadRoomsCount?: number;
    pathname?: string;
    primaryEnvironmentId?: EnvironmentId | null;
    canWriteSettings?: boolean;
    canWriteSettingsByEnv?: Record<string, boolean>;
    codexBoostAutoDisableAtReset?: boolean;
    keybindings?: ResolvedKeybindingsConfig;
  } = {},
) {
  vi.clearAllMocks();
  setActiveThreadAccountContext(null);
  state.respond.mockResolvedValue(AsyncResult.success(undefined));
  state.updateServerSettings.mockResolvedValue(AsyncResult.success(undefined));
  state.shells = shells;
  state.pending = pending;
  state.presentations = options.presentations ?? new Map();
  state.unreadRoomsCount = options.unreadRoomsCount ?? 0;
  state.pathname = options.pathname ?? "/";
  state.primaryEnvironmentId = options.primaryEnvironmentId ?? null;
  state.canWriteSettings = options.canWriteSettings ?? true;
  state.canWriteSettingsByEnv = options.canWriteSettingsByEnv ?? {};
  state.notificationMode = "notifications-and-sound";
  state.codexBoostAutoDisableAtReset = options.codexBoostAutoDisableAtReset ?? true;
  state.keybindings = options.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS;
}

const setShells = (shells: ReadonlyArray<AgentIslandThread>) =>
  act(() => {
    state.shells = shells;
    state.notify();
  });

it("takes no space while no agent needs the user, is working, or has quota/unread", async () => {
  setup([shell("quiet")]);
  await using screen = await render(<AgentIsland />);
  expect(screen.container.childElementCount).toBe(0);
});

it("stays hidden behind an app modal even when a request is waiting", async () => {
  setup([shell("asking", { hasPendingApprovals: true })]);
  await using screen = await render(<AgentIsland hidden />);
  expect(screen.container.childElementCount).toBe(0);
});

it("approves a queue with Enter, advancing through requests and collapsing at the end", async () => {
  const first = shell("first", {
    hasPendingApprovals: true,
    updatedAt: "2026-11-01T00:02:00.000Z",
  });
  const second = shell("second", {
    hasPendingApprovals: true,
    updatedAt: "2026-11-01T00:01:00.000Z",
  });
  setup([first, second, running], {
    first: approvalRequests("request-first", "rm -rf build"),
    second: approvalRequests("request-second", "npm publish"),
  });
  await using screen = await render(<AgentIsland />);

  const pill = screen.getByRole("button", { name: "Agent Island: 2 need you, 1 running" });
  await expect.element(pill).toHaveAttribute("aria-expanded", "false");
  await pill.click();
  await expect.element(screen.getByText("rm -rf build")).toBeVisible();
  await expect.element(screen.getByText("1 / 2")).toBeVisible();
  await expect.element(screen.getByText("Demo project")).toBeVisible();

  await userEvent.keyboard("{Enter}");
  expect(state.respond).toHaveBeenCalledWith({
    environmentId,
    input: {
      threadId: ThreadId.make("first"),
      requestId: RuntimeRequestId.make("request-first"),
      decision: "accept",
    },
  });
  expect(state.sound).toHaveBeenCalledWith("click", expect.any(Function));
  await expect.element(pill).toHaveAttribute("aria-expanded", "true");

  await setShells([{ ...first, hasPendingApprovals: false }, second, running]);
  await expect.element(screen.getByText("npm publish")).toBeVisible();
  await expect.element(screen.getByText("1 / 1")).toBeVisible();

  await userEvent.keyboard("{Enter}");
  expect(state.respond).toHaveBeenLastCalledWith({
    environmentId,
    input: {
      threadId: ThreadId.make("second"),
      requestId: RuntimeRequestId.make("request-second"),
      decision: "accept",
    },
  });

  await setShells([
    { ...first, hasPendingApprovals: false },
    { ...second, hasPendingApprovals: false },
    running,
  ]);
  await expect.element(screen.getByText("npm publish")).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Agent Island: 0 need you, 1 running" }))
    .toHaveAttribute("aria-expanded", "false");
});

it("cycles with Tab, opens a question's thread with Enter and closes with Escape", async () => {
  const approval = shell("approval", { hasPendingApprovals: true });
  const question = shell("question", {
    hasPendingUserInput: true,
    pendingUserInputAt: "2026-11-01T00:05:00.000Z",
  });
  setup([approval, question], {
    approval: approvalRequests("request-approval", "git push --force"),
    question: {
      approvals: [],
      userInputs: [
        {
          requestId: RuntimeRequestId.make("request-question"),
          createdAt: "2026-11-01T00:05:00.000Z",
          questions: [
            {
              id: "db",
              header: "Database",
              question: "Which database?",
              options: [],
              multiSelect: false,
            },
          ],
          responseCapability: "live",
          dismissible: true,
        },
      ],
    } satisfies PendingThreadRequests,
  });
  await using screen = await render(<AgentIsland />);
  const pill = screen.getByRole("button", { name: /^Agent Island/ });

  await userEvent.keyboard("{Control>}{Alt>}.{/Alt}{/Control}");
  await expect.element(pill).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("git push --force")).toBeVisible();

  await userEvent.keyboard("{Tab}");
  await expect.element(screen.getByText("Which database?")).toBeVisible();
  await expect.element(screen.getByText("Input needed")).toBeVisible();
  await expect.element(screen.getByText("2 / 2")).toBeVisible();

  await userEvent.keyboard("{Enter}");
  expect(state.respond).not.toHaveBeenCalled();
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: buildThreadRouteParams({ environmentId, threadId: question.id }),
  });
  await expect.element(pill).toHaveAttribute("aria-expanded", "false");

  await pill.click();
  await expect.element(pill).toHaveAttribute("aria-expanded", "true");
  await userEvent.keyboard("{Escape}");
  await expect.element(pill).toHaveAttribute("aria-expanded", "false");

  await userEvent.keyboard("{Control>}{Alt>}.{/Alt}{/Control}");
  await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
  expect(state.navigate).toHaveBeenLastCalledWith({
    to: "/$environmentId/$threadId",
    params: buildThreadRouteParams({ environmentId, threadId: approval.id }),
  });
  expect(state.respond).not.toHaveBeenCalled();
});

it("lists working agents when nothing waits on the user", async () => {
  setup([running]);
  await using screen = await render(<AgentIsland />);
  await screen.getByRole("button", { name: "Agent Island: 0 need you, 1 running" }).click();
  await screen.getByRole("button", { name: /Thread runner/ }).click();
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: buildThreadRouteParams({ environmentId, threadId: running.id }),
  });
});

it("pauses visible working durations when the page is hidden", async () => {
  setup([running]);
  using _timers = fakeTimers({
    now: Date.parse("2026-11-01T00:00:12.000Z"),
  });
  using subscribe = vi.spyOn(secondTick, "subscribe");
  await using screen = await render(<AgentIsland />);
  await screen.getByRole("button", { name: "Agent Island: 0 need you, 1 running" }).click();
  const label = screen.getByRole("button", { name: /Thread runner/ }).getByText("12s");
  await expect.element(label).toBeVisible();
  const duration = label.element();
  await vi.waitFor(() => expect(subscribe).toHaveBeenCalled());

  using hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(3_000);
  });
  expect(duration.textContent).toBe("12s");
  await act(() => {
    hidden.mockReturnValue(false);
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(duration.textContent).toBe("15s");
});

it("shows standby quota pill, expands on hover with model quotas, and toggles sound", async () => {
  const codexProvider = {
    instanceId: "codex",
    driver: "codex",
    displayName: "Codex",
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated", email: "dev@example.com" },
    usageLimits: {
      checkedAt: "2026-11-01T11:59:00.000Z",
      windows: [
        { id: "primary", label: "5h", usedPercent: 18 },
        { id: "secondary", label: "Weekly", usedPercent: 25 },
      ],
    },
  } as unknown as ServerProvider;

  setup(
    [],
    {},
    {
      presentations: new Map([
        [
          environmentId,
          {
            entry: { target: { label: "Local" } },
            serverConfig: { providers: [codexProvider] },
          },
        ],
      ]),
    },
  );

  await using screen = await render(<AgentIsland />);
  const pill = screen.getByRole("button", { name: "Agent Island: 0 need you, 0 running" });
  await expect.element(pill).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByText("75%")).toBeVisible();

  await userEvent.hover(pill);
  await expect.element(pill).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("Model quotas")).toBeVisible();
  await expect.element(screen.getByText("Codex")).toBeVisible();
  await expect.element(screen.getByText("5h")).toBeVisible();
  await expect.element(screen.getByText("Weekly")).toBeVisible();

  await screen.getByRole("button", { name: "Sound" }).click();
  expect(state.updateSettings).toHaveBeenCalledWith({ notificationMode: "notifications" });

  await screen.getByRole("button", { name: "Usage" }).click();
  expect(state.navigate).toHaveBeenCalledWith({ to: "/usage" });
});

it("flashes a clickable completion micro-toast when a background thread finishes", async () => {
  setup([running]);
  await using screen = await render(<AgentIsland />);
  const finished = shell("runner", {
    title: "T3-1号",
    runtime: null,
    lastVisitedAt: "2026-11-01T00:01:00.000Z",
    latestRun: {
      runId: RunId.make("run-done"),
      status: "completed",
      requestedAt: null,
      startedAt: null,
      completedAt: "2026-11-01T00:05:00.000Z",
      assistantMessageId: null,
    },
  });

  await setShells([finished]);
  const toastButton = screen.getByRole("button", { name: /T3-1号/ });
  await expect.element(toastButton).toBeVisible();
  await toastButton.click();
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: buildThreadRouteParams({ environmentId, threadId: finished.id }),
  });
});

it("keeps hover preview passive so stray Enter never approves, and flips only the sound bit on unmute", async () => {
  const asking = shell("hover-approval", { hasPendingApprovals: true });
  setup([asking], {
    "hover-approval": approvalRequests("request-hover", "rm -rf /tmp/demo"),
  });
  state.notificationMode = "sound";
  await using screen = await render(<AgentIsland />);
  const pill = screen.getByRole("button", { name: "Agent Island: 1 need you, 0 running" });

  await userEvent.hover(pill);
  await expect.element(pill).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("rm -rf /tmp/demo")).toBeVisible();

  await userEvent.keyboard("{Enter}");
  expect(state.respond).not.toHaveBeenCalled();

  // Mute "sound" -> "off", close & reopen via click, then unmute back to "sound" (not desktop notifications).
  await screen.getByRole("button", { name: "Sound" }).click();
  expect(state.updateSettings).toHaveBeenLastCalledWith({ notificationMode: "off" });

  await pill.click();
  await pill.click();
  await expect.element(pill).toHaveAttribute("aria-expanded", "false");
  await pill.click();
  await expect.element(pill).toHaveAttribute("aria-expanded", "true");
  await screen.getByRole("button", { name: "Muted" }).click();
  expect(state.updateSettings).toHaveBeenLastCalledWith({ notificationMode: "sound" });

  // With a single pending approval, Tab traverses into the card controls instead of sticking on the pill.
  (pill.element() as HTMLButtonElement).focus();
  expect(document.activeElement).toBe(pill.element());
  await userEvent.keyboard("{Tab}");
  expect(document.activeElement).not.toBe(pill.element());
});

it("reserves narrow-viewport space below workspace headers and clamps expanded height to 400x360", async () => {
  await page.viewport(400, 360);
  try {
    const asking = shell("narrow-approval", { hasPendingApprovals: true });
    const antigravityProvider = {
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated", email: "dev@example.com" },
      usageLimits: {
        checkedAt: "2026-11-01T11:59:00.000Z",
        windows: [
          { id: "gemini", label: "Gemini", usedPercent: 10 },
          { id: "claude", label: "Claude & GPT (shared)", usedPercent: 54 },
        ],
      },
    } as unknown as ServerProvider;
    const codexProvider = {
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated", email: "dev@example.com" },
      usageLimits: {
        checkedAt: "2026-11-01T11:59:00.000Z",
        windows: [
          { id: "primary", label: "5h", usedPercent: 12 },
          { id: "secondary", label: "Weekly", usedPercent: 18 },
        ],
      },
    } as unknown as ServerProvider;

    setup(
      [asking, running],
      { "narrow-approval": approvalRequests("request-narrow", "git push --force") },
      {
        unreadRoomsCount: 2,
        presentations: new Map([
          [
            environmentId,
            {
              entry: { target: { label: "Local" } },
              serverConfig: { providers: [antigravityProvider, codexProvider] },
            },
          ],
        ]),
      },
    );

    const onUnreadJump = vi.fn();
    await using screen = await render(
      <div className="flex h-dvh flex-col overflow-hidden">
        <WorkspacePageHeader className="justify-between border-b border-border/50">
          <span>Rooms header</span>
        </WorkspacePageHeader>
        <div
          data-testid="narrow-summary"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-border/50 px-3 py-1.5"
        >
          <span>3 groups</span>
          <div className="flex items-center gap-1">
            <button type="button" onClick={onUnreadJump}>
              Unread Alpha
            </button>
            <button type="button">Unread Beta</button>
          </div>
        </div>
        <AgentIsland />
      </div>,
    );

    const pill = screen.getByRole("button", { name: "Agent Island: 1 need you, 1 running" });
    const collapsedShellRect = screen.container
      .querySelector('[data-agent-island-shell="true"]')!
      .getBoundingClientRect();
    const alphaButton = screen.getByRole("button", { name: "Unread Alpha" }).element();
    const alphaRect = alphaButton.getBoundingClientRect();
    expect(alphaRect.top).toBeGreaterThanOrEqual(collapsedShellRect.bottom);
    const hitAtCenter = document.elementFromPoint(
      alphaRect.left + alphaRect.width / 2,
      alphaRect.top + alphaRect.height / 2,
    );
    expect(alphaButton.contains(hitAtCenter)).toBe(true);

    await screen.getByRole("button", { name: "Unread Alpha" }).click();
    expect(onUnreadJump).toHaveBeenCalledTimes(1);

    await pill.click();
    await expect.element(pill).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByText("git push --force")).toBeVisible();

    const shellEl = screen.container.querySelector('[data-agent-island-shell="true"]');
    expect(shellEl).not.toBeNull();
    expect(shellEl!.getBoundingClientRect().bottom).toBeLessThanOrEqual(360);
  } finally {
    await page.viewport(1280, 720);
  }
});

it("keeps 768px topbar controls clickable when desktop sidebar and project rail are expanded", async () => {
  await page.viewport(768, 640);
  try {
    setup([shell("narrow-desktop", { hasPendingApprovals: true }), running], {
      "narrow-desktop": approvalRequests("request-768", "pnpm test"),
    });
    const onSwitchRoom = vi.fn();
    await using screen = await render(
      <div
        data-slot="sidebar-wrapper"
        className="flex h-dvh w-full"
        style={{ "--sidebar-width": "304px" } as React.CSSProperties}
      >
        <div
          data-slot="sidebar"
          data-state="expanded"
          className="h-full w-(--sidebar-width) shrink-0"
        />
        <div className="flex min-w-0 flex-1 flex-col">
          <WorkspacePageHeader className="justify-between border-b border-border/50">
            <button type="button" onClick={onSwitchRoom}>
              Switch group chat
            </button>
          </WorkspacePageHeader>
          <div className="px-3 py-1.5">Main body</div>
        </div>
        <AgentIsland />
      </div>,
    );

    const switcher = screen.getByRole("button", { name: "Switch group chat" }).element();
    const switcherRect = switcher.getBoundingClientRect();
    const hit = document.elementFromPoint(
      switcherRect.left + switcherRect.width / 2,
      switcherRect.top + switcherRect.height / 2,
    );
    expect(switcher.contains(hit)).toBe(true);

    await screen.getByRole("button", { name: "Switch group chat" }).click();
    expect(onSwitchRoom).toHaveBeenCalledTimes(1);
  } finally {
    await page.viewport(1280, 720);
  }
});

it("marks the active account and switches accounts from the quota board without triggering approvals on Enter", async () => {
  const codexMain = {
    instanceId: ProviderInstanceId.make("codex-main"),
    driver: "codex",
    displayName: "Main",
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated", email: "main@example.com" },
    usageLimits: {
      checkedAt: "2026-11-01T11:59:00.000Z",
      windows: [{ id: "primary", label: "5h", usedPercent: 98 }],
    },
  } as unknown as ServerProvider;
  const codexBackup = {
    instanceId: ProviderInstanceId.make("codex-backup"),
    driver: "codex",
    displayName: "Backup",
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated", email: "backup@example.com" },
    usageLimits: {
      checkedAt: "2026-11-01T11:59:00.000Z",
      windows: [{ id: "primary", label: "5h", usedPercent: 12 }],
    },
  } as unknown as ServerProvider;
  const antigravityPro = {
    instanceId: ProviderInstanceId.make("antigravity-pro"),
    driver: "antigravity",
    displayName: "Pro",
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated", email: "pro@example.com" },
    usageLimits: {
      checkedAt: "2026-11-01T11:59:00.000Z",
      windows: [{ id: "gemini-5h", label: "Gemini 5h", usedPercent: 20 }],
    },
  } as unknown as ServerProvider;

  const asking = shell("switch-approval", { hasPendingApprovals: true });
  setup(
    [asking],
    { "switch-approval": approvalRequests("request-switch", "pnpm deploy") },
    {
      presentations: new Map([
        [
          environmentId,
          {
            entry: { target: { label: "Local" } },
            serverConfig: { providers: [codexMain, codexBackup, antigravityPro] },
          },
        ],
      ]),
    },
  );

  const onSwitch = vi.fn();
  const unsubscribe = subscribeActiveThreadAccountSwitch(onSwitch);

  try {
    setActiveThreadAccountContext({
      environmentId,
      instanceId: ProviderInstanceId.make("codex-main"),
      switchDisabled: false,
    });

    await using screen = await render(<AgentIsland />);
    const pill = screen.getByRole("button", { name: "Agent Island: 1 need you, 0 running" });
    await pill.click();
    await expect.element(screen.getByText("Model quotas")).toBeVisible();

    const currentBadge = screen.container.querySelector('[data-agent-island-current="codex-main"]');
    expect(currentBadge?.textContent).toContain("Current");
    expect(screen.container.querySelector('[data-agent-island-switch="codex-main"]')).toBeNull();

    const backupSwitchButton = screen.getByRole("button", {
      name: "Switch to Codex · Backup",
    });
    await expect.element(backupSwitchButton).toBeVisible();
    await backupSwitchButton.click();
    expect(onSwitch).toHaveBeenCalledWith({
      environmentId,
      instanceId: ProviderInstanceId.make("codex-backup"),
      driver: "codex",
      accountLabel: "Codex · Backup",
    });
    expect(state.respond).not.toHaveBeenCalled();

    // Pressing Enter while focused on a Switch button activates switching and must NOT trigger approval.
    const agSwitchButton = screen.getByRole("button", {
      name: "Switch to Antigravity · Pro",
    });
    (agSwitchButton.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter}");
    expect(onSwitch).toHaveBeenLastCalledWith({
      environmentId,
      instanceId: ProviderInstanceId.make("antigravity-pro"),
      driver: "antigravity",
      accountLabel: "Antigravity · Pro",
    });
    expect(state.respond).not.toHaveBeenCalled();

    // Disabling switches via context disables the Switch buttons cleanly.
    await act(() => {
      setActiveThreadAccountContext({
        environmentId,
        instanceId: ProviderInstanceId.make("codex-main"),
        switchDisabled: true,
      });
    });
    await expect.element(backupSwitchButton).toBeDisabled();
  } finally {
    unsubscribe();
    setActiveThreadAccountContext(null);
  }
});

const FUTURE_RESET_ISO = "2099-12-01T18:00:00.000Z";
const LATER_FUTURE_RESET_ISO = "2099-12-02T00:00:00.000Z";

function makeCodexBoostProvider(options?: {
  enabled?: boolean;
  withUsageLimits?: boolean;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: options?.enabled ?? true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated", email: "dev@example.com" },
    ...(options?.withUsageLimits === false
      ? {}
      : {
          usageLimits: {
            status: "ok",
            checkedAt: "2026-11-01T11:59:00.000Z",
            windows: [
              {
                id: "secondary",
                label: "Weekly",
                usedPercent: 30,
                resetsAt: LATER_FUTURE_RESET_ISO,
              },
              {
                id: "primary",
                label: "5h",
                usedPercent: 20,
                resetsAt: FUTURE_RESET_ISO,
              },
            ],
          },
        }),
  } as unknown as ServerProvider;
}

function makeBoostPresentation(options: {
  label: string;
  primary?: boolean;
  providers: ReadonlyArray<ServerProvider>;
  codexBoostMode?: Omit<CodexBoostModeSettings, "tier"> & {
    readonly tier?: CodexBoostModeSettings["tier"];
  };
}) {
  return {
    entry: {
      target: {
        _tag: options.primary ? "PrimaryConnectionTarget" : "RemoteConnectionTarget",
        label: options.label,
      },
    },
    connection: { phase: "connected" },
    serverConfig: {
      providers: options.providers,
      settings: {
        codexBoostMode: options.codexBoostMode
          ? { tier: "ultrafast" as const, ...options.codexBoostMode }
          : { enabled: false, tier: "ultrafast" as const, autoDisableAt: null },
      },
    },
  };
}

const setPresentations = (presentations: LimitPresentations) =>
  act(() => {
    state.presentations = presentations;
    state.notify();
  });

it("toggles Codex Boost on and off directly from the collapsed pill without expanding the island or nesting buttons", async () => {
  const codexProvider = makeCodexBoostProvider();
  setup(
    [running],
    {},
    {
      primaryEnvironmentId: environmentId,
      presentations: new Map([
        [
          environmentId,
          makeBoostPresentation({
            label: "Local",
            primary: true,
            providers: [codexProvider],
          }),
        ],
      ]) as unknown as LimitPresentations,
    },
  );

  await using screen = await render(
    <TooltipProvider delay={0}>
      <AgentIsland />
    </TooltipProvider>,
  );

  const pill = screen.getByRole("button", { name: "Agent Island: 0 need you, 1 running" });
  const toggle = screen.getByTestId("agent-island-codex-boost-toggle");
  await expect.element(pill).toHaveAttribute("aria-expanded", "false");
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
  // Strict HTML invariant: the quick toggle must never be nested inside another <button>.
  expect(toggle.element().closest("button")).toBe(toggle.element());
  expect(toggle.element().parentElement?.closest("button")).toBeNull();

  // Defer the first write so a rapid second click verifies the pending guard.
  let resolveWrite!: (value: AsyncResult.Success<undefined>) => void;
  state.updateServerSettings.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveWrite = resolve;
      }),
  );

  await toggle.click();
  await expect.element(toggle).toBeDisabled();
  expect(state.updateServerSettings).toHaveBeenCalledTimes(1);
  expect(state.updateServerSettings).toHaveBeenCalledWith({
    environmentId,
    input: {
      patch: {
        codexBoostMode: {
          enabled: true,
          tier: "ultrafast",
          autoDisableAt: FUTURE_RESET_ISO,
        },
      },
    },
  });
  await expect.element(pill).toHaveAttribute("aria-expanded", "false");

  await act(async () => {
    resolveWrite(AsyncResult.success(undefined));
    await Promise.resolve();
  });
  expect(state.toastAdd).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "success",
      title: "Codex Ultrafast mode turned on",
    }),
  );

  // Reflect server push with Ultrafast active, then click once more to turn it off without expanding.
  await setPresentations(
    new Map([
      [
        environmentId,
        makeBoostPresentation({
          label: "Local",
          primary: true,
          providers: [codexProvider],
          codexBoostMode: { enabled: true, tier: "ultrafast", autoDisableAt: FUTURE_RESET_ISO },
        }),
      ],
    ]) as unknown as LimitPresentations,
  );
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
  await expect.element(toggle).toHaveTextContent("Ultrafast");
  await expect.element(pill).toHaveAttribute("aria-expanded", "false");

  await toggle.click();
  expect(state.updateServerSettings).toHaveBeenLastCalledWith({
    environmentId,
    input: {
      patch: {
        codexBoostMode: {
          enabled: false,
          autoDisableAt: null,
        },
      },
    },
  });
  await expect.element(pill).toHaveAttribute("aria-expanded", "false");
  expect(state.toastAdd).toHaveBeenLastCalledWith(
    expect.objectContaining({
      type: "info",
      title: "Codex Boost mode turned off",
    }),
  );

  // Reflect remembered Fast tier while off -> clicking collapsed toggle re-enables Fast and displays Fast pill label.
  await setPresentations(
    new Map([
      [
        environmentId,
        makeBoostPresentation({
          label: "Local",
          primary: true,
          providers: [codexProvider],
          codexBoostMode: { enabled: false, tier: "fast", autoDisableAt: null },
        }),
      ],
    ]) as unknown as LimitPresentations,
  );
  await toggle.click();
  expect(state.updateServerSettings).toHaveBeenLastCalledWith({
    environmentId,
    input: {
      patch: {
        codexBoostMode: {
          enabled: true,
          tier: "fast",
          autoDisableAt: FUTURE_RESET_ISO,
        },
      },
    },
  });

  await setPresentations(
    new Map([
      [
        environmentId,
        makeBoostPresentation({
          label: "Local",
          primary: true,
          providers: [codexProvider],
          codexBoostMode: { enabled: true, tier: "fast", autoDisableAt: FUTURE_RESET_ISO },
        }),
      ],
    ]) as unknown as LimitPresentations,
  );
  await expect.element(toggle).toHaveTextContent("Fast");
});

it("shows 3-tier Boost controls inside the expanded panel, preserves autoDisableAt across Fast <-> Ultrafast switches, and supports Off", async () => {
  const codexProvider = makeCodexBoostProvider();
  setup(
    [running],
    {},
    {
      primaryEnvironmentId: environmentId,
      presentations: new Map([
        [
          environmentId,
          makeBoostPresentation({
            label: "Local",
            primary: true,
            providers: [codexProvider],
            codexBoostMode: { enabled: false, autoDisableAt: null },
          }),
        ],
      ]) as unknown as LimitPresentations,
    },
  );

  await using screen = await render(<AgentIsland />);
  await screen.getByRole("button", { name: "Agent Island: 0 need you, 1 running" }).click();

  await expect.element(screen.getByTestId("agent-island-codex-boost-panel")).toBeVisible();
  await expect
    .element(screen.getByTestId("agent-island-codex-boost-status"))
    .toHaveTextContent("Off");

  // Uncheck auto-disable before selecting Fast from the expanded panel -> writes tier: fast, autoDisableAt: null.
  const autoDisableCheckbox = screen.getByTestId("agent-island-codex-boost-auto-disable");
  await expect.element(autoDisableCheckbox).toBeChecked();
  await userEvent.click(autoDisableCheckbox);
  await expect.element(autoDisableCheckbox).not.toBeChecked();
  await userEvent.click(screen.getByTestId("agent-island-codex-boost-tier-fast"));
  expect(state.updateServerSettings).toHaveBeenCalledWith({
    environmentId,
    input: {
      patch: {
        codexBoostMode: {
          enabled: true,
          tier: "fast",
          autoDisableAt: null,
        },
      },
    },
  });

  // Push active Fast state with scheduled auto-off timestamp -> direct switch to Ultrafast preserves autoDisableAt.
  await setPresentations(
    new Map([
      [
        environmentId,
        makeBoostPresentation({
          label: "Local",
          primary: true,
          providers: [codexProvider],
          codexBoostMode: { enabled: true, tier: "fast", autoDisableAt: FUTURE_RESET_ISO },
        }),
      ],
    ]) as unknown as LimitPresentations,
  );
  await expect
    .element(screen.getByTestId("agent-island-codex-boost-status"))
    .toHaveTextContent("Fast active");
  await expect.element(screen.getByText(/^Auto-turns off at /)).toBeVisible();

  await userEvent.click(screen.getByTestId("agent-island-codex-boost-tier-ultrafast"));
  expect(state.updateServerSettings).toHaveBeenLastCalledWith({
    environmentId,
    input: {
      patch: {
        codexBoostMode: {
          tier: "ultrafast",
        },
      },
    },
  });

  // Push active Ultrafast state -> clicking Off returns to Standard while remembering ultrafast tier.
  await setPresentations(
    new Map([
      [
        environmentId,
        makeBoostPresentation({
          label: "Local",
          primary: true,
          providers: [codexProvider],
          codexBoostMode: { enabled: true, tier: "ultrafast", autoDisableAt: FUTURE_RESET_ISO },
        }),
      ],
    ]) as unknown as LimitPresentations,
  );
  await expect
    .element(screen.getByTestId("agent-island-codex-boost-status"))
    .toHaveTextContent("Ultrafast active");
  await userEvent.click(screen.getByTestId("agent-island-codex-boost-tier-off"));
  expect(state.updateServerSettings).toHaveBeenLastCalledWith({
    environmentId,
    input: {
      patch: {
        codexBoostMode: {
          enabled: false,
          autoDisableAt: null,
        },
      },
    },
  });
});

it("keeps AgentIsland visible with no other tasks while Boost is on and allows turning off when Codex is disabled", async () => {
  const disabledCodex = makeCodexBoostProvider({ enabled: false, withUsageLimits: false });
  setup(
    [],
    {},
    {
      primaryEnvironmentId: environmentId,
      presentations: new Map([
        [
          environmentId,
          makeBoostPresentation({
            label: "Local",
            primary: true,
            providers: [disabledCodex],
            codexBoostMode: { enabled: true, tier: "ultrafast", autoDisableAt: null },
          }),
        ],
      ]) as unknown as LimitPresentations,
    },
  );

  await using screen = await render(<AgentIsland />);
  const toggle = screen.getByTestId("agent-island-codex-boost-toggle");
  await expect.element(toggle).toBeVisible();
  await expect.element(toggle).toHaveTextContent("Ultrafast");

  // Expand to confirm the offline Codex reverse-state note is displayed and switching to Off works.
  await screen.getByRole("button", { name: "Agent Island: 0 need you, 0 running" }).click();
  await expect.element(screen.getByTestId("agent-island-codex-boost-offline-note")).toBeVisible();
  await userEvent.click(screen.getByTestId("agent-island-codex-boost-tier-off"));
  expect(state.updateServerSettings).toHaveBeenCalledWith({
    environmentId,
    input: {
      patch: {
        codexBoostMode: {
          enabled: false,
          autoDisableAt: null,
        },
      },
    },
  });
});

it("disables Boost controls when AuthSettingsWriteScope is missing and explains why in tooltip and panel", async () => {
  const codexProvider = makeCodexBoostProvider();
  setup(
    [running],
    {},
    {
      primaryEnvironmentId: environmentId,
      canWriteSettings: false,
      presentations: new Map([
        [
          environmentId,
          makeBoostPresentation({
            label: "Local",
            primary: true,
            providers: [codexProvider],
          }),
        ],
      ]) as unknown as LimitPresentations,
    },
  );

  await using screen = await render(
    <TooltipProvider delay={0}>
      <AgentIsland />
    </TooltipProvider>,
  );

  const toggle = screen.getByTestId("agent-island-codex-boost-toggle");
  await expect.element(toggle).toBeDisabled();
  await userEvent.hover(toggle.element().parentElement!);
  await expect
    .element(page.getByText("Settings write permission is required to change Codex Boost mode."))
    .toBeVisible();

  await screen.getByRole("button", { name: "Agent Island: 0 need you, 1 running" }).click();
  await expect.element(screen.getByTestId("agent-island-codex-boost-tier-fast")).toBeDisabled();
  await expect
    .element(screen.getByTestId("agent-island-codex-boost-tier-ultrafast"))
    .toBeDisabled();
  await expect
    .element(screen.getByTestId("agent-island-codex-boost-permission-note"))
    .toBeVisible();
  expect(state.updateServerSettings).not.toHaveBeenCalled();
});

it("targets the resolved active environment in multi-environment mode and never reports success when saving fails", async () => {
  const envRemote = EnvironmentId.make("remote-gpu");
  const codexPrimary = makeCodexBoostProvider();
  const codexRemote = makeCodexBoostProvider();
  setup(
    [running],
    {},
    {
      pathname: `/${envRemote}/thread-remote-1`,
      primaryEnvironmentId: environmentId,
      presentations: new Map([
        [
          environmentId,
          makeBoostPresentation({
            label: "Local",
            primary: true,
            providers: [codexPrimary],
          }),
        ],
        [
          envRemote,
          makeBoostPresentation({
            label: "Remote GPU",
            providers: [codexRemote],
          }),
        ],
      ]) as unknown as LimitPresentations,
    },
  );

  state.updateServerSettings.mockResolvedValueOnce(AsyncResult.fail(new Error("Connection lost")));

  await using screen = await render(<AgentIsland />);

  const toggle = screen.getByTestId("agent-island-codex-boost-toggle");
  await toggle.click();
  expect(state.updateServerSettings).toHaveBeenCalledWith({
    environmentId: envRemote,
    input: {
      patch: {
        codexBoostMode: {
          enabled: true,
          tier: "ultrafast",
          autoDisableAt: FUTURE_RESET_ISO,
        },
      },
    },
  });

  // Write failed: error toast shown, NO success toast, and toggle recovers from pending so user can retry.
  await expect.element(toggle).toBeEnabled();
  expect(state.toastAdd).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "error",
      title: "Setting not saved",
    }),
  );
  expect(state.toastAdd).not.toHaveBeenCalledWith(
    expect.objectContaining({
      type: "success",
    }),
  );

  // Expanded panel labels the targeted remote environment in multi-environment mode.
  await screen.getByRole("button", { name: "Agent Island: 0 need you, 1 running" }).click();
  await expect
    .element(screen.getByTestId("agent-island-codex-boost-panel").getByText("Remote GPU"))
    .toBeVisible();
});

it("blocks silent indefinite Boost for both Fast and Ultrafast when the quota reset timestamp expires between render and click", async () => {
  using _timers = fakeTimers();
  vi.setSystemTime("2026-12-01T14:35:00.000Z");

  const expiringProvider = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated", email: "dev@example.com" },
    usageLimits: {
      status: "ok",
      checkedAt: "2026-12-01T14:34:00.000Z",
      windows: [
        {
          id: "primary",
          label: "5h",
          usedPercent: 25,
          resetsAt: "2026-12-01T14:35:15.000Z",
        },
      ],
    },
  } as unknown as ServerProvider;

  setup(
    [running],
    {},
    {
      primaryEnvironmentId: environmentId,
      presentations: new Map([
        [
          environmentId,
          makeBoostPresentation({
            label: "Local",
            primary: true,
            providers: [expiringProvider],
          }),
        ],
      ]) as unknown as LimitPresentations,
    },
  );

  await using screen = await render(<AgentIsland />);

  // Advance clock past 14:35:15 before clicking collapsed pill toggle (before the next minute tick).
  vi.setSystemTime("2026-12-01T14:35:20.000Z");
  const pillToggle = screen.getByTestId("agent-island-codex-boost-toggle");
  await pillToggle.click();

  expect(state.updateServerSettings).not.toHaveBeenCalled();
  await expect.element(pillToggle).toBeEnabled();
  expect(state.toastAdd).toHaveBeenCalledWith({
    type: "warning",
    title: "Codex quota reset time expired",
    description:
      "Refresh usage limits for a new reset time, or turn off auto-disable to enable Boost manually.",
  });

  // Open expanded panel while auto-disable is still checked -> BOTH Fast and Ultrafast are blocked (0 writes).
  state.toastAdd.mockClear();
  await screen.getByRole("button", { name: "Agent Island: 0 need you, 1 running" }).click();
  const autoDisableCheckbox = screen.getByTestId("agent-island-codex-boost-auto-disable");
  await expect.element(autoDisableCheckbox).toBeVisible();
  await userEvent.click(screen.getByTestId("agent-island-codex-boost-tier-fast"));
  expect(state.updateServerSettings).not.toHaveBeenCalled();
  expect(state.toastAdd).toHaveBeenCalledWith({
    type: "warning",
    title: "Codex quota reset time expired",
    description:
      "Refresh usage limits for a new reset time, or turn off auto-disable to enable Boost manually.",
  });

  state.toastAdd.mockClear();
  await userEvent.click(screen.getByTestId("agent-island-codex-boost-tier-ultrafast"));
  expect(state.updateServerSettings).not.toHaveBeenCalled();
  expect(state.toastAdd).toHaveBeenCalledWith({
    type: "warning",
    title: "Codex quota reset time expired",
    description:
      "Refresh usage limits for a new reset time, or turn off auto-disable to enable Boost manually.",
  });

  // Explicitly turning off auto-disable allows manual Fast activation with autoDisableAt: null.
  state.toastAdd.mockClear();
  await userEvent.click(autoDisableCheckbox);
  await expect.element(autoDisableCheckbox).not.toBeChecked();
  await userEvent.click(screen.getByTestId("agent-island-codex-boost-tier-fast"));

  expect(state.updateServerSettings).toHaveBeenCalledTimes(1);
  expect(state.updateServerSettings).toHaveBeenCalledWith({
    environmentId,
    input: {
      patch: {
        codexBoostMode: {
          enabled: true,
          tier: "fast",
          autoDisableAt: null,
        },
      },
    },
  });
  expect(state.toastAdd).toHaveBeenCalledWith({
    type: "success",
    title: "Codex Fast mode turned on",
    description: "Applies on the next turn until you turn it off manually.",
  });
});

it("blocks expired Boost reactivation in AgentIsland when earliestResetAt has refreshed to null while auto-disable preference is true, and allows manual Ultrafast after unchecking", async () => {
  const noResetProvider = makeCodexBoostProvider({ withUsageLimits: false });
  setup(
    [running],
    {},
    {
      primaryEnvironmentId: environmentId,
      codexBoostAutoDisableAtReset: true,
      presentations: new Map([
        [
          environmentId,
          makeBoostPresentation({
            label: "Local",
            primary: true,
            providers: [noResetProvider],
            codexBoostMode: {
              enabled: true,
              tier: "fast",
              autoDisableAt: "2020-01-01T00:00:00.000Z",
            },
          }),
        ],
      ]) as unknown as LimitPresentations,
    },
  );

  await using screen = await render(<AgentIsland />);
  await screen.getByRole("button", { name: "Agent Island: 0 need you, 1 running" }).click();

  await expect
    .element(screen.getByTestId("agent-island-codex-boost-status"))
    .toHaveTextContent("Resetting");
  const autoDisableCheckbox = screen.getByTestId("agent-island-codex-boost-auto-disable");
  await expect.element(autoDisableCheckbox).toBeVisible();
  await expect.element(autoDisableCheckbox).toBeChecked();

  // Clicking Ultrafast or Fast while auto-disable preference is true must block (0 writes) and warn.
  await userEvent.click(screen.getByTestId("agent-island-codex-boost-tier-ultrafast"));
  expect(state.updateServerSettings).not.toHaveBeenCalled();
  expect(state.toastAdd).toHaveBeenCalledWith({
    type: "warning",
    title: "Codex quota reset time expired",
    description:
      "Refresh usage limits for a new reset time, or turn off auto-disable to enable Boost manually.",
  });

  state.toastAdd.mockClear();
  await userEvent.click(screen.getByTestId("agent-island-codex-boost-tier-fast"));
  expect(state.updateServerSettings).not.toHaveBeenCalled();
  expect(state.toastAdd).toHaveBeenCalledWith({
    type: "warning",
    title: "Codex quota reset time expired",
    description:
      "Refresh usage limits for a new reset time, or turn off auto-disable to enable Boost manually.",
  });

  // Unchecking auto-disable updates preference only (0 server writes), then Ultrafast writes autoDisableAt: null.
  state.toastAdd.mockClear();
  await userEvent.click(autoDisableCheckbox);
  await expect.element(autoDisableCheckbox).not.toBeChecked();
  expect(state.updateServerSettings).not.toHaveBeenCalled();

  await userEvent.click(screen.getByTestId("agent-island-codex-boost-tier-ultrafast"));
  expect(state.updateServerSettings).toHaveBeenCalledTimes(1);
  expect(state.updateServerSettings).toHaveBeenLastCalledWith({
    environmentId,
    input: {
      patch: {
        codexBoostMode: {
          enabled: true,
          tier: "ultrafast",
          autoDisableAt: null,
        },
      },
    },
  });
});

it("sends tier-only patch on active Fast -> Ultrafast switch and avoids turned-on toast when server returns enabled: false", async () => {
  const codexProvider = makeCodexBoostProvider();
  setup(
    [running],
    {},
    {
      primaryEnvironmentId: environmentId,
      presentations: new Map([
        [
          environmentId,
          makeBoostPresentation({
            label: "Local",
            primary: true,
            providers: [codexProvider],
            codexBoostMode: { enabled: true, tier: "fast", autoDisableAt: FUTURE_RESET_ISO },
          }),
        ],
      ]) as unknown as LimitPresentations,
    },
  );
  state.updateServerSettings.mockResolvedValueOnce(
    AsyncResult.success({
      ...DEFAULT_SERVER_SETTINGS,
      codexBoostMode: { enabled: false, tier: "ultrafast", autoDisableAt: null },
    }),
  );

  await using screen = await render(<AgentIsland />);
  await screen.getByRole("button", { name: "Agent Island: 0 need you, 1 running" }).click();

  await userEvent.click(screen.getByTestId("agent-island-codex-boost-tier-ultrafast"));
  expect(state.updateServerSettings).toHaveBeenCalledTimes(1);
  expect(state.updateServerSettings).toHaveBeenCalledWith({
    environmentId,
    input: {
      patch: {
        codexBoostMode: {
          tier: "ultrafast",
        },
      },
    },
  });
  await vi.waitFor(() => {
    expect(state.toastAdd).toHaveBeenCalledWith({
      type: "info",
      title: "Codex Boost tier updated",
      description: "Boost is currently off. The new tier will apply next time you turn it on.",
    });
  });
  expect(state.toastAdd).not.toHaveBeenCalledWith(
    expect.objectContaining({ title: "Codex Ultrafast mode turned on" }),
  );
});

it("blocks Boost activation in AgentIsland when server already auto-disabled Boost but Codex usageLimits still contain only expired resetsAt windows, and allows manual Ultrafast after unchecking", async () => {
  const expiredWindowProvider = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated", email: "dev@example.com" },
    usageLimits: {
      status: "ok",
      checkedAt: "2020-01-01T00:00:00.000Z",
      windows: [
        {
          id: "primary",
          label: "5h",
          usedPercent: 100,
          resetsAt: "2020-01-01T00:00:00.000Z",
        },
      ],
    },
  } as unknown as ServerProvider;

  setup(
    [running],
    {},
    {
      primaryEnvironmentId: environmentId,
      codexBoostAutoDisableAtReset: true,
      presentations: new Map([
        [
          environmentId,
          makeBoostPresentation({
            label: "Local",
            primary: true,
            providers: [expiredWindowProvider],
            codexBoostMode: {
              enabled: false,
              tier: "fast",
              autoDisableAt: null,
            },
          }),
        ],
      ]) as unknown as LimitPresentations,
    },
  );

  await using screen = await render(<AgentIsland />);
  await screen.getByRole("button", { name: "Agent Island: 0 need you, 1 running" }).click();

  await expect
    .element(screen.getByTestId("agent-island-codex-boost-status"))
    .toHaveTextContent("Off");
  const autoDisableCheckbox = screen.getByTestId("agent-island-codex-boost-auto-disable");
  await expect.element(autoDisableCheckbox).toBeVisible();
  await expect.element(autoDisableCheckbox).toBeChecked();

  await userEvent.click(screen.getByTestId("agent-island-codex-boost-tier-ultrafast"));
  expect(state.updateServerSettings).not.toHaveBeenCalled();
  expect(state.toastAdd).toHaveBeenCalledWith({
    type: "warning",
    title: "Codex quota reset time expired",
    description:
      "Refresh usage limits for a new reset time, or turn off auto-disable to enable Boost manually.",
  });

  state.toastAdd.mockClear();
  await userEvent.click(autoDisableCheckbox);
  await expect.element(autoDisableCheckbox).not.toBeChecked();
  await userEvent.click(screen.getByTestId("agent-island-codex-boost-tier-ultrafast"));
  expect(state.updateServerSettings).toHaveBeenCalledTimes(1);
  expect(state.updateServerSettings).toHaveBeenLastCalledWith({
    environmentId,
    input: {
      patch: {
        codexBoostMode: {
          enabled: true,
          tier: "ultrafast",
          autoDisableAt: null,
        },
      },
    },
  });
});

it("keeps AgentIsland visible and allows turning off a remote Boost while the active local route is off with no other tasks", async () => {
  const envRemote = EnvironmentId.make("remote-gpu");
  const codexLocal = makeCodexBoostProvider({ withUsageLimits: false });
  const codexRemote = makeCodexBoostProvider({ withUsageLimits: false });

  setup(
    [],
    {},
    {
      pathname: `/${environmentId}/thread-local-1`,
      primaryEnvironmentId: environmentId,
      presentations: new Map([
        [
          environmentId,
          makeBoostPresentation({
            label: "Local",
            primary: true,
            providers: [codexLocal],
            codexBoostMode: { enabled: false, tier: "ultrafast", autoDisableAt: null },
          }),
        ],
        [
          envRemote,
          makeBoostPresentation({
            label: "Remote GPU",
            providers: [codexRemote],
            codexBoostMode: { enabled: true, tier: "fast", autoDisableAt: FUTURE_RESET_ISO },
          }),
        ],
      ]) as unknown as LimitPresentations,
    },
  );

  await using screen = await render(
    <TooltipProvider delay={0}>
      <AgentIsland />
    </TooltipProvider>,
  );

  // Island stays visible with zero running/attention/quota/unread tasks, showing the remote-active dot.
  const toggle = screen.getByTestId("agent-island-codex-boost-toggle");
  await expect.element(toggle).toBeVisible();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
  await expect.element(screen.getByTestId("agent-island-other-boost-dot")).toBeVisible();

  await userEvent.hover(toggle.element().parentElement!);
  await expect
    .element(page.getByText("Boost on in Remote GPU. Open Agent Island to turn off."))
    .toBeVisible();

  // Route-priority primary switch still targets the active Local environment.
  await toggle.click();
  expect(state.updateServerSettings).toHaveBeenCalledWith({
    environmentId,
    input: {
      patch: {
        codexBoostMode: {
          enabled: true,
          tier: "ultrafast",
          autoDisableAt: null,
        },
      },
    },
  });

  // Expanding the island surfaces the remote active Fast Boost and turns it off directly on envRemote.
  await screen.getByRole("button", { name: "Agent Island: 0 need you, 0 running" }).click();
  const remoteRow = screen.getByTestId(`agent-island-remote-codex-boost-${envRemote}`);
  await expect.element(remoteRow).toBeVisible();
  await expect.element(remoteRow.getByText("Remote GPU")).toBeVisible();
  await expect.element(remoteRow.getByText("Fast active")).toBeVisible();
  await expect.element(remoteRow.getByText(/^Auto-turns off at /)).toBeVisible();

  await screen.getByTestId(`agent-island-remote-codex-boost-off-${envRemote}`).click();
  expect(state.updateServerSettings).toHaveBeenLastCalledWith({
    environmentId: envRemote,
    input: {
      patch: {
        codexBoostMode: {
          enabled: false,
          autoDisableAt: null,
        },
      },
    },
  });

  // Per-environment AuthSettingsWriteScope disables only the remote turn-off control when revoked.
  await act(() => {
    state.canWriteSettingsByEnv = { [envRemote]: false };
    state.notify();
  });
  await expect
    .element(screen.getByTestId(`agent-island-remote-codex-boost-off-${envRemote}`))
    .toBeDisabled();
  await expect
    .element(screen.getByTestId(`agent-island-remote-codex-boost-permission-${envRemote}`))
    .toBeVisible();
});

it("persists unchecked auto-disable preference across remount and respects it from the collapsed lightning toggle", async () => {
  const codexProvider = makeCodexBoostProvider();
  setup(
    [running],
    {},
    {
      primaryEnvironmentId: environmentId,
      presentations: new Map([
        [
          environmentId,
          makeBoostPresentation({
            label: "Local",
            primary: true,
            providers: [codexProvider],
            codexBoostMode: { enabled: false, tier: "fast", autoDisableAt: null },
          }),
        ],
      ]) as unknown as LimitPresentations,
    },
  );

  {
    await using screen = await render(<AgentIsland />);
    const pill = screen.getByRole("button", { name: "Agent Island: 0 need you, 1 running" });
    await pill.click();

    const checkbox = screen.getByTestId("agent-island-codex-boost-auto-disable");
    await expect.element(checkbox).toBeChecked();
    await userEvent.click(checkbox);
    await expect.element(checkbox).not.toBeChecked();
    expect(state.updateSettings).toHaveBeenCalledWith({ codexBoostAutoDisableAtReset: false });

    // Collapse the island, then click the collapsed lightning pill toggle -> honors unchecked preference AND remembered Fast tier.
    await pill.click();
    await expect.element(pill).toHaveAttribute("aria-expanded", "false");
    await screen.getByTestId("agent-island-codex-boost-toggle").click();
    expect(state.updateServerSettings).toHaveBeenCalledWith({
      environmentId,
      input: {
        patch: {
          codexBoostMode: {
            enabled: true,
            tier: "fast",
            autoDisableAt: null,
          },
        },
      },
    });
  }

  // Remount AgentIsland -> persisted preference stays unchecked.
  await using remounted = await render(<AgentIsland />);
  await remounted.getByRole("button", { name: "Agent Island: 0 need you, 1 running" }).click();
  await expect
    .element(remounted.getByTestId("agent-island-codex-boost-auto-disable"))
    .not.toBeChecked();
});

it("uses configured keybindings for agentIsland.toggle, ignores legacy Ctrl+. and IME composition", async () => {
  setup([running]);
  await using screen = await render(<AgentIsland />);
  const pill = screen.getByRole("button", { name: "Agent Island: 0 need you, 1 running" });

  // Legacy Ctrl+. no longer toggles the island (avoids Microsoft Pinyin conflict).
  await userEvent.keyboard("{Control>}.{/Control}");
  await expect.element(pill).toHaveAttribute("aria-expanded", "false");

  // IME composition events must not trigger keybindings.
  window.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: ".",
      code: "Period",
      ctrlKey: true,
      altKey: true,
      isComposing: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  await expect.element(pill).toHaveAttribute("aria-expanded", "false");

  // Default mod+alt+. opens the island and shows the dynamic shortcut badge.
  await userEvent.keyboard("{Control>}{Alt>}.{/Alt}{/Control}");
  await expect.element(pill).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("Ctrl+Alt+.")).toBeVisible();

  // Rebind agentIsland.toggle to mod+shift+i -> old binding stops working, custom binding toggles and updates badge.
  await act(() => {
    state.keybindings = compileResolvedKeybindingsConfig([
      { command: "agentIsland.toggle", key: "mod+shift+i" },
      { command: "agentIsland.nextAttention", key: "mod+alt+]" },
    ]);
    state.notify();
  });
  await expect.element(screen.getByText("Ctrl+Shift+I")).toBeVisible();

  await userEvent.keyboard("{Control>}{Alt>}.{/Alt}{/Control}");
  await expect.element(pill).toHaveAttribute("aria-expanded", "true");

  await userEvent.keyboard("{Control>}{Shift>}i{/Shift}{/Control}");
  await expect.element(pill).toHaveAttribute("aria-expanded", "false");
});

it("jumps cyclically to the next thread needing attention, defers composer focus until target route is ready, and never focuses approvals", async () => {
  using _timers = fakeTimers();
  const focusSpy = vi.fn();
  const unsubscribeFocus = subscribeSnapShotComposerFocus(focusSpy);
  try {
    const approval = shell("approval-a", {
      hasPendingApprovals: true,
      updatedAt: "2026-11-01T00:05:00.000Z",
    });
    const question = shell("question-b", {
      hasPendingUserInput: true,
      pendingUserInputAt: "2026-11-01T00:04:00.000Z",
    });
    setup([approval, question]);

    await using _screen = await render(<AgentIsland />);

    // 1. Approval target: even after deferred navigation settles and route activates, composer focus is NEVER dispatched.
    let resolveApprovalNav!: () => void;
    state.navigate.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveApprovalNav = resolve;
        }),
    );
    await userEvent.keyboard("{Control>}{Alt>}]{/Alt}{/Control}");
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams({ environmentId, threadId: approval.id }),
    });
    await act(async () => {
      resolveApprovalNav();
      await Promise.resolve();
      state.pathname = `/${environmentId}/${approval.id}`;
      state.notify();
    });
    vi.advanceTimersByTime(100);
    expect(focusSpy).not.toHaveBeenCalled();

    // 2. Non-approval target with deferred navigation: must NOT focus while navigation is pending or still on old route.
    let resolveQuestionNav!: () => void;
    state.navigate.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveQuestionNav = resolve;
        }),
    );
    await userEvent.keyboard("{Control>}{Alt>}]{/Alt}{/Control}");
    expect(state.navigate).toHaveBeenLastCalledWith({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams({ environmentId, threadId: question.id }),
    });
    // Multiple frames pass while deferred navigation is still pending on old route -> 0 focus events.
    vi.advanceTimersByTime(100);
    expect(focusSpy).not.toHaveBeenCalled();

    // Navigation Promise resolves while route has not yet committed -> still 0 focus events.
    await act(async () => {
      resolveQuestionNav();
      await Promise.resolve();
    });
    vi.advanceTimersByTime(100);
    expect(focusSpy).not.toHaveBeenCalled();

    // Target route becomes active -> fires composer focus exactly once on the next frame.
    await act(() => {
      state.pathname = `/${environmentId}/${question.id}`;
      state.notify();
    });
    vi.advanceTimersByTime(50);
    expect(focusSpy).toHaveBeenCalledTimes(1);

    // 3. Same-thread refocus (length === 1) focuses immediately without waiting for a route change.
    await setShells([question]);
    await userEvent.keyboard("{Control>}{Alt>}]{/Alt}{/Control}");
    vi.advanceTimersByTime(50);
    expect(focusSpy).toHaveBeenCalledTimes(2);

    // 4. Clear attention items, provide unread completed thread -> Command Palette bus jumps to it and focuses once active.
    const completed = shell("done-c", {
      lastVisitedAt: "2026-11-01T00:01:00.000Z",
      latestRun: {
        runId: RunId.make("run-done-c"),
        status: "completed",
        requestedAt: null,
        startedAt: null,
        completedAt: "2026-11-01T00:08:00.000Z",
        assistantMessageId: null,
      },
    });
    await setShells([completed]);
    await act(async () => {
      requestAgentIslandNextAttention();
      await Promise.resolve();
    });
    expect(state.navigate).toHaveBeenLastCalledWith({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams({ environmentId, threadId: completed.id }),
    });
    vi.advanceTimersByTime(50);
    expect(focusSpy).toHaveBeenCalledTimes(2);

    await act(() => {
      state.pathname = `/${environmentId}/${completed.id}`;
      state.notify();
    });
    vi.advanceTimersByTime(50);
    expect(focusSpy).toHaveBeenCalledTimes(3);

    // 5. Empty queues -> shows info toast even when island pill is hidden.
    await setShells([]);
    state.toastAdd.mockClear();
    await userEvent.keyboard("{Control>}{Alt>}]{/Alt}{/Control}");
    expect(state.toastAdd).toHaveBeenCalledWith({
      type: "info",
      title: "No threads need attention",
    });
  } finally {
    unsubscribeFocus();
  }
});

it("evaluates real terminalOpen and previewOpen state in Agent Island keybinding when clauses", async () => {
  const threadRef = scopeThreadRef(environmentId, running.id);
  const keybindings = compileResolvedKeybindingsConfig([
    { command: "agentIsland.toggle", key: "mod+alt+1", when: "terminalOpen" },
    { command: "agentIsland.toggle", key: "mod+alt+2", when: "!terminalOpen" },
    { command: "agentIsland.toggle", key: "mod+alt+3", when: "previewOpen" },
    { command: "agentIsland.toggle", key: "mod+alt+4", when: "!previewOpen" },
  ]);
  setup([running], {}, { pathname: `/${environmentId}/${running.id}`, keybindings });

  useTerminalUiStateStore.getState().setTerminalOpen(threadRef, false);
  useRightPanelStore.getState().close(threadRef);
  using _resetPanels = {
    [Symbol.dispose]: () => {
      useTerminalUiStateStore.getState().setTerminalOpen(threadRef, false);
      useRightPanelStore.getState().close(threadRef);
    },
  };

  await using screen = await render(<AgentIsland />);
  const pill = screen.getByRole("button", { name: "Agent Island: 0 need you, 1 running" });

  // Terminal closed: when:terminalOpen does not fire; when:!terminalOpen toggles.
  await userEvent.keyboard("{Control>}{Alt>}1{/Alt}{/Control}");
  await expect.element(pill).toHaveAttribute("aria-expanded", "false");
  await userEvent.keyboard("{Control>}{Alt>}2{/Alt}{/Control}");
  await expect.element(pill).toHaveAttribute("aria-expanded", "true");
  await userEvent.keyboard("{Control>}{Alt>}2{/Alt}{/Control}");
  await expect.element(pill).toHaveAttribute("aria-expanded", "false");

  // Terminal open in real store: when:!terminalOpen does NOT misfire; when:terminalOpen fires.
  await act(() => {
    useTerminalUiStateStore.getState().setTerminalOpen(threadRef, true);
  });
  await userEvent.keyboard("{Control>}{Alt>}2{/Alt}{/Control}");
  await expect.element(pill).toHaveAttribute("aria-expanded", "false");
  await userEvent.keyboard("{Control>}{Alt>}1{/Alt}{/Control}");
  await expect.element(pill).toHaveAttribute("aria-expanded", "true");
  await userEvent.keyboard("{Control>}{Alt>}1{/Alt}{/Control}");
  await expect.element(pill).toHaveAttribute("aria-expanded", "false");

  // Preview closed: when:previewOpen does not fire; when:!previewOpen fires.
  await userEvent.keyboard("{Control>}{Alt>}3{/Alt}{/Control}");
  await expect.element(pill).toHaveAttribute("aria-expanded", "false");
  await userEvent.keyboard("{Control>}{Alt>}4{/Alt}{/Control}");
  await expect.element(pill).toHaveAttribute("aria-expanded", "true");
  await userEvent.keyboard("{Control>}{Alt>}4{/Alt}{/Control}");
  await expect.element(pill).toHaveAttribute("aria-expanded", "false");

  // Preview open in real store: when:!previewOpen does NOT misfire; when:previewOpen fires.
  await act(() => {
    useRightPanelStore.getState().openBrowser(threadRef, null);
  });
  await userEvent.keyboard("{Control>}{Alt>}4{/Alt}{/Control}");
  await expect.element(pill).toHaveAttribute("aria-expanded", "false");
  await userEvent.keyboard("{Control>}{Alt>}3{/Alt}{/Control}");
  await expect.element(pill).toHaveAttribute("aria-expanded", "true");
});

it("cancels scheduled RAF composer focus if the user switches to a third thread before the frame runs", async () => {
  using _timers = fakeTimers();
  const focusSpy = vi.fn();
  const unsubscribeFocus = subscribeSnapShotComposerFocus(focusSpy);
  try {
    const question = shell("question-target", {
      hasPendingUserInput: true,
      pendingUserInputAt: "2026-11-01T00:05:00.000Z",
    });
    setup([question], {}, { pathname: `/${environmentId}/origin-thread` });
    await using _screen = await render(<AgentIsland />);

    await act(async () => {
      requestAgentIslandNextAttention();
      await Promise.resolve();
    });
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams({ environmentId, threadId: question.id }),
    });

    // Target route becomes active (schedules RAF), then BEFORE the RAF fires, user manually switches to a third thread.
    await act(() => {
      state.pathname = `/${environmentId}/${question.id}`;
      state.notify();
    });
    await act(() => {
      state.pathname = `/${environmentId}/third-thread`;
      state.notify();
    });

    vi.advanceTimersByTime(100);
    expect(focusSpy).not.toHaveBeenCalled();
  } finally {
    unsubscribeFocus();
  }
});

it("keeps the <Kbd> shortcut hint synchronized with live terminalFocus when clauses", async () => {
  const keybindings = compileResolvedKeybindingsConfig([
    { command: "agentIsland.toggle", key: "mod+alt+.", when: "!terminalFocus" },
  ]);
  setup([running], {}, { pathname: `/${environmentId}/${running.id}`, keybindings });

  const terminalHost = document.createElement("div");
  terminalHost.dataset.terminalOwner = "drawer";
  const terminalInput = document.createElement("textarea");
  terminalHost.append(terminalInput);
  document.body.append(terminalHost);
  using _terminal = { [Symbol.dispose]: () => terminalHost.remove() };

  await using screen = await render(<AgentIsland />);
  const pill = screen.getByRole("button", { name: "Agent Island: 0 need you, 1 running" });

  // Outside terminal focus: hotkey opens island and <Kbd> hint is shown.
  await userEvent.keyboard("{Control>}{Alt>}.{/Alt}{/Control}");
  await expect.element(pill).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("Ctrl+Alt+.")).toBeVisible();

  // Focus enters terminal: <Kbd> hint hides and hotkey no longer toggles the island.
  await act(() => {
    terminalInput.focus();
  });
  await expect.element(screen.getByText("Ctrl+Alt+.")).not.toBeInTheDocument();
  await userEvent.keyboard("{Control>}{Alt>}.{/Alt}{/Control}");
  await expect.element(pill).toHaveAttribute("aria-expanded", "true");

  // Focus leaves terminal: <Kbd> hint reappears and hotkey toggles again.
  await act(async () => {
    terminalInput.blur();
    await Promise.resolve();
  });
  await expect.element(screen.getByText("Ctrl+Alt+.")).toBeVisible();
  await userEvent.keyboard("{Control>}{Alt>}.{/Alt}{/Control}");
  await expect.element(pill).toHaveAttribute("aria-expanded", "false");
});

it("sends limitsOnly: true and fresh: true when manually refreshing quotas from Agent Island", async () => {
  const checkedAt = "2026-12-07T10:00:00.000Z";
  const presentations: LimitPresentations = new Map([
    [
      environmentId,
      {
        entry: { target: { label: "Local" } },
        serverConfig: {
          providers: [
            {
              instanceId: ProviderInstanceId.make("antigravity"),
              driver: ProviderDriverKind.make("antigravity"),
              displayName: "Antigravity",
              enabled: true,
              installed: true,
              version: "1.5.22",
              status: "ready",
              auth: { status: "authenticated", email: "user@example.com" },
              checkedAt,
              models: [],
              slashCommands: [],
              skills: [],
              usageLimits: {
                checkedAt,
                windows: [
                  {
                    id: "gemini-5h",
                    kind: "session",
                    label: "Gemini Models · 5-hour",
                    usedPercent: 25,
                    resetsAt: "2026-12-07T14:00:00.000Z",
                  },
                ],
              },
            } as unknown as ServerProvider,
          ],
          usageLimitSources: [],
        },
      },
    ],
  ]);
  setup([running], {}, { presentations });

  await using screen = await render(<AgentIsland />);
  await userEvent.click(
    screen.getByRole("button", { name: "Agent Island: 0 need you, 1 running" }),
  );
  const refreshButton = screen.getByRole("button", { name: "Refresh" });
  await expect.element(refreshButton).toBeVisible();
  state.respond.mockClear();

  await userEvent.click(refreshButton);
  expect(state.respond).toHaveBeenCalledWith({
    environmentId,
    input: { limitsOnly: true, fresh: true },
  });
});

function snapshotThemeStorage() {
  const keys = [
    "t3code:theme",
    THEME_APPEARANCE_MODE_STORAGE_KEY,
    THEME_FOLLOW_SYSTEM_STORAGE_KEY,
    THEME_HALVES_STORAGE_KEY,
  ] as const;
  const saved = new Map<string, string | null>(
    keys.map((key) => [key, window.localStorage.getItem(key)]),
  );
  return {
    [Symbol.dispose]() {
      for (const [key, value] of saved) {
        if (value === null) window.localStorage.removeItem(key);
        else window.localStorage.setItem(key, value);
      }
      refreshTheme();
    },
  };
}

it("renders all 4 quick-dock actions on Web (without desktopBridge) and toggles Light/Dark from system without closing", async () => {
  using _restoreTheme = snapshotThemeStorage();
  const originalMatchMedia = window.matchMedia.bind(window);
  using _matchMedia = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => {
    if (query === "(prefers-color-scheme: dark)") {
      return {
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(() => false),
      } as unknown as MediaQueryList;
    }
    return originalMatchMedia(query);
  });

  window.localStorage.removeItem("t3code:theme");
  window.localStorage.removeItem(THEME_APPEARANCE_MODE_STORAGE_KEY);
  window.localStorage.removeItem(THEME_FOLLOW_SYSTEM_STORAGE_KEY);
  window.localStorage.removeItem(THEME_HALVES_STORAGE_KEY);
  refreshTheme();

  expect(window.desktopBridge).toBeUndefined();
  expect(getThemeSnapshot().theme).toBe("system");
  expect(getThemeSnapshot().resolvedTheme).toBe("light");
  expect(document.documentElement.classList.contains("dark")).toBe(false);

  setup([running]);
  await using screen = await render(<AgentIsland />);

  const pill = screen.getByRole("button", { name: "Agent Island: 0 need you, 1 running" });
  await pill.click();
  await expect.element(pill).toHaveAttribute("aria-expanded", "true");

  const dock = screen.container.querySelector('[data-agent-island-stagger="4"]');
  expect(dock).not.toBeNull();
  expect(dock!.querySelectorAll("button")).toHaveLength(4);
  await expect.element(screen.getByRole("button", { name: "To tray" })).not.toBeInTheDocument();

  const toDarkButton = screen.getByRole("button", { name: "Switch to dark mode" });
  await expect.element(toDarkButton).toBeVisible();
  await expect.element(toDarkButton).toHaveAttribute("aria-pressed", "false");
  expect(toDarkButton.element().textContent?.trim()).toBe("Dark");

  await toDarkButton.click();

  await expect.element(pill).toHaveAttribute("aria-expanded", "true");
  expect(document.documentElement.classList.contains("dark")).toBe(true);
  expect(getThemeSnapshot().resolvedTheme).toBe("dark");
  expect(getThemeSnapshot().theme).toBe("system");
  expect(getThemeSnapshot().appearanceMode).toBe("dark");

  const toLightButton = screen.getByRole("button", { name: "Switch to light mode" });
  await expect.element(toLightButton).toBeVisible();
  await expect.element(toLightButton).toHaveAttribute("aria-pressed", "true");
  expect(toLightButton.element().textContent?.trim()).toBe("Light");

  await toLightButton.click();

  await expect.element(pill).toHaveAttribute("aria-expanded", "true");
  expect(document.documentElement.classList.contains("dark")).toBe(false);
  expect(getThemeSnapshot().resolvedTheme).toBe("light");
  expect(getThemeSnapshot().appearanceMode).toBe("light");
  await expect.element(screen.getByRole("button", { name: "Switch to dark mode" })).toBeVisible();
});

it("preserves dual themes when toggling and falls back when a single-appearance custom theme lacks the opposite half", async () => {
  using _restoreTheme = snapshotThemeStorage();
  const customThemeId = "island-dark-only-test";
  installCustomTheme({
    id: customThemeId,
    label: "Island Dark Only",
    appearance: "dark",
    colors: getDefaultThemeColors("dark"),
  });
  using _cleanupCustomTheme = {
    [Symbol.dispose]() {
      removeCustomTheme(customThemeId);
    },
  };

  setTheme("t3-chat");
  setAppearanceMode("light");
  expect(getThemeSnapshot().theme).toBe("t3-chat");
  expect(getThemeSnapshot().resolvedTheme).toBe("light");

  setup([running]);
  await using screen = await render(<AgentIsland />);

  const pill = screen.getByRole("button", { name: "Agent Island: 0 need you, 1 running" });
  await pill.click();
  await expect.element(pill).toHaveAttribute("aria-expanded", "true");

  await screen.getByRole("button", { name: "Switch to dark mode" }).click();
  await expect.element(pill).toHaveAttribute("aria-expanded", "true");
  expect(getThemeSnapshot().theme).toBe("t3-chat");
  expect(getThemeSnapshot().resolvedTheme).toBe("dark");
  expect(document.documentElement.classList.contains("dark")).toBe(true);

  await act(() => {
    setTheme(customThemeId);
    setAppearanceMode("dark");
  });
  expect(getThemeSnapshot().theme).toBe(customThemeId);
  expect(getThemeSnapshot().resolvedTheme).toBe("dark");

  const toLightButton = screen.getByRole("button", { name: "Switch to light mode" });
  await expect.element(toLightButton).toBeVisible();
  await toLightButton.click();

  await expect.element(pill).toHaveAttribute("aria-expanded", "true");
  expect(document.documentElement.classList.contains("dark")).toBe(false);
  expect(getThemeSnapshot().resolvedTheme).toBe("light");
  expect(getThemeSnapshot().theme).toBe("light");
  expect(getThemeSnapshot().appearanceMode).toBe("light");
  await expect
    .element(screen.getByRole("button", { name: "Switch to dark mode" }))
    .toHaveAttribute("aria-pressed", "false");
});

it("switches global compute mode from Agent Island, shows non-default indicator on the collapsed pill, and enforces settings:write", async () => {
  const presentationForMode = (computeMode: "mixed" | "google_only" | "codex_only") =>
    new Map([
      [
        environmentId,
        {
          entry: { target: { label: "Local" } },
          connection: { phase: "connected" },
          serverConfig: {
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              computeMode,
            },
            providers: [],
          },
        },
      ],
    ]) as unknown as LimitPresentations;

  setup(
    [running],
    {},
    {
      primaryEnvironmentId: environmentId,
      presentations: presentationForMode("mixed"),
    },
  );
  state.updateServerSettings.mockImplementation(
    async (request: {
      input: { patch: { computeMode?: "mixed" | "google_only" | "codex_only" } };
    }) => {
      const next = request.input.patch.computeMode ?? "mixed";
      state.presentations = presentationForMode(next);
      state.notify();
      return AsyncResult.success({
        ...DEFAULT_SERVER_SETTINGS,
        computeMode: next,
      });
    },
  );

  await using screen = await render(
    <TooltipProvider>
      <AgentIsland />
    </TooltipProvider>,
  );

  await expect
    .element(screen.getByTestId("agent-island-compute-mode-pill"))
    .not.toBeInTheDocument();

  const pill = screen.getByRole("button", { name: "Agent Island: 0 need you, 1 running" });
  await pill.click();
  await expect.element(screen.getByTestId("agent-island-compute-mode-panel")).toBeVisible();
  await expect
    .element(screen.getByTestId("agent-island-compute-mode-panel"))
    .toHaveAttribute("data-compute-mode", "mixed");

  await screen.getByTestId("agent-island-compute-mode-google_only").click();
  expect(state.updateServerSettings).toHaveBeenCalledWith({
    environmentId,
    input: { patch: { computeMode: "google_only" } },
  });
  await expect
    .element(screen.getByTestId("agent-island-compute-mode-panel"))
    .toHaveAttribute("data-compute-mode", "google_only");

  // Collapse the island and verify the non-default compute mode indicator is visible on the pill.
  await pill.click();
  await expect.element(screen.getByTestId("agent-island-compute-mode-pill")).toBeVisible();
  await expect
    .element(screen.getByTestId("agent-island-compute-mode-pill"))
    .toHaveAttribute("data-compute-mode", "google_only");

  // Read-only connections disable the toggle and display a permission note.
  await act(() => {
    state.canWriteSettings = false;
    state.notify();
  });
  await pill.click();
  await expect
    .element(screen.getByTestId("agent-island-compute-mode-permission-note"))
    .toBeVisible();
  await expect.element(screen.getByTestId("agent-island-compute-mode-codex_only")).toBeDisabled();
});

it("switches the active project's compute mode from Agent Island independently from global default", async () => {
  let overrides: Record<string, { computeMode?: "mixed" | "google_only" | "codex_only" }> = {};
  const presentationForState = (
    globalMode: "mixed" | "google_only" | "codex_only",
    nextOverrides: typeof overrides,
  ) =>
    new Map([
      [
        environmentId,
        {
          entry: { target: { label: "Local" } },
          connection: { phase: "connected" },
          serverConfig: {
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              computeMode: globalMode,
              projectSettingsOverrides: nextOverrides,
            },
            providers: [],
          },
        },
      ],
    ]) as unknown as LimitPresentations;

  setup(
    [running],
    {},
    {
      pathname: `/${encodeURIComponent(environmentId)}/${encodeURIComponent(running.id)}`,
      primaryEnvironmentId: environmentId,
      presentations: presentationForState("mixed", overrides),
    },
  );
  state.updateServerSettings.mockImplementation(
    async (request: {
      input: {
        patch: {
          projectSettingsOverrides?: Record<
            string,
            { computeMode?: "mixed" | "google_only" | "codex_only" } | null
          >;
        };
      };
    }) => {
      const next = { ...overrides };
      for (const [pid, entry] of Object.entries(
        request.input.patch.projectSettingsOverrides ?? {},
      )) {
        if (entry === null) {
          delete next[pid];
        } else {
          next[pid] = entry;
        }
      }
      overrides = next;
      state.presentations = presentationForState("mixed", overrides);
      state.notify();
      return AsyncResult.success({
        ...DEFAULT_SERVER_SETTINGS,
        computeMode: "mixed",
        projectSettingsOverrides: overrides,
      });
    },
  );

  await using screen = await render(
    <TooltipProvider>
      <AgentIsland />
    </TooltipProvider>,
  );

  const pill = screen.getByRole("button", { name: "Agent Island: 0 need you, 1 running" });
  await pill.click();
  await expect
    .element(screen.getByTestId("agent-island-project-compute-mode-row"))
    .toHaveAttribute("data-project-compute-mode-overridden", "false");
  await expect
    .element(screen.getByTestId("agent-island-project-compute-mode-inherit"))
    .toHaveAttribute("aria-pressed", "true");

  // Pin this project to Google only while global stays Mixed.
  await screen.getByTestId("agent-island-project-compute-mode-google_only").click();
  expect(state.updateServerSettings).toHaveBeenCalledWith({
    environmentId,
    input: {
      patch: {
        projectSettingsOverrides: {
          [running.projectId]: { computeMode: "google_only" },
        },
      },
    },
  });
  await expect
    .element(screen.getByTestId("agent-island-project-compute-mode-row"))
    .toHaveAttribute("data-project-compute-mode-overridden", "true");
  await expect
    .element(screen.getByTestId("agent-island-compute-mode-panel"))
    .toHaveAttribute("data-compute-mode", "mixed");

  // Collapsed pill immediately reflects the active project's Google only override.
  await pill.click();
  await expect
    .element(screen.getByTestId("agent-island-compute-mode-pill"))
    .toHaveAttribute("data-compute-mode", "google_only");
  await expect
    .element(screen.getByTestId("agent-island-compute-mode-pill"))
    .toHaveAttribute("data-compute-mode-scope", "project");

  // Returning the project to Follow global clears the override and hides the non-default pill.
  await pill.click();
  await screen.getByTestId("agent-island-project-compute-mode-inherit").click();
  expect(state.updateServerSettings).toHaveBeenLastCalledWith({
    environmentId,
    input: {
      patch: {
        projectSettingsOverrides: {
          [running.projectId]: null,
        },
      },
    },
  });
  await pill.click();
  await expect
    .element(screen.getByTestId("agent-island-compute-mode-pill"))
    .not.toBeInTheDocument();
});

it("opens the inline model and effort picker inside Agent Island, stays open while choosing from Select popups, and saves custom profiles", async () => {
  const providers = [
    {
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Antigravity",
      enabled: true,
      availability: "ready",
      auth: { status: "authenticated", email: "dev@example.com" },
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
      auth: { status: "authenticated", email: "dev@example.com" },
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

  let currentProfiles: Record<string, unknown> = {};
  const buildPresentations = () =>
    new Map([
      [
        environmentId,
        {
          entry: { target: { label: "Local" } },
          connection: { phase: "connected" },
          serverConfig: {
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              computeMode: "mixed",
              computeModeProfiles: currentProfiles,
            },
            providers,
          },
        },
      ],
    ]) as unknown as LimitPresentations;

  setup(
    [running],
    {},
    {
      primaryEnvironmentId: environmentId,
      presentations: buildPresentations(),
    },
  );
  state.updateServerSettings.mockImplementation(
    async (request: { input: { patch: { computeModeProfiles?: Record<string, unknown> } } }) => {
      if (request.input.patch.computeModeProfiles) {
        const next = { ...currentProfiles };
        for (const [key, value] of Object.entries(request.input.patch.computeModeProfiles)) {
          if (value === null) {
            delete next[key];
          } else if (value !== undefined) {
            next[key] = {
              ...(typeof next[key] === "object" && next[key] !== null ? next[key] : {}),
              ...(typeof value === "object" ? value : {}),
            };
          }
        }
        currentProfiles = next;
        state.presentations = buildPresentations();
        state.notify();
      }
      return AsyncResult.success({
        ...DEFAULT_SERVER_SETTINGS,
        computeMode: "mixed",
        computeModeProfiles: currentProfiles,
      });
    },
  );

  await using screen = await render(
    <TooltipProvider>
      <AgentIsland />
    </TooltipProvider>,
  );

  const pill = screen.getByRole("button", { name: "Agent Island: 0 need you, 1 running" });
  await pill.click();
  await screen.getByTestId("agent-island-compute-mode-configure").click();
  await expect
    .element(screen.getByTestId("agent-island-compute-mode-profile-editor"))
    .toBeVisible();

  // Open a Select dropdown, press Escape -> dropdown closes while Agent Island remains open.
  await screen.getByTestId("agent-island-compute-mode-profile-review-model").click();
  await expect.element(page.getByRole("option", { name: "GPT-6.3-Astra (Codex)" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(pill).toHaveAttribute("aria-expanded", "true");

  // Reopen Select dropdown, choose GPT-6.3-Astra while save is pending and then fails ->
  // Custom badge disappears, editor reverts to persisted GPT-6.2-Sol, and next effort edit uses GPT-6.2-Sol.
  let resolveFailedSave: ((result: unknown) => void) | undefined;
  state.updateServerSettings.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveFailedSave = resolve;
      }),
  );
  await screen.getByTestId("agent-island-compute-mode-profile-review-model").click();
  await page.getByRole("option", { name: "GPT-6.3-Astra (Codex)" }).click();
  await expect
    .element(screen.getByTestId("agent-island-compute-mode-profile-review-model"))
    .toBeDisabled();
  await act(async () => {
    resolveFailedSave?.(AsyncResult.failure(Cause.fail(new Error("save rejected"))));
  });
  await expect
    .element(screen.getByTestId("agent-island-compute-mode-profile-review-model"))
    .toBeEnabled();
  await expect
    .element(screen.getByTestId("agent-island-compute-mode-profile-review-model"))
    .toHaveTextContent("GPT-6.2-Sol (Codex)");
  await expect
    .element(screen.getByTestId("agent-island-compute-mode-custom"))
    .not.toBeInTheDocument();

  await screen.getByTestId("agent-island-compute-mode-profile-review-effort").click();
  await page.getByRole("option", { name: "Max" }).click();
  expect(state.updateServerSettings).toHaveBeenLastCalledWith({
    environmentId,
    input: {
      patch: {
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
    },
  });

  // Now choose GPT-6.3-Astra where RPC succeeds while the WS presentation push is delayed ->
  // island keeps GPT-6.3-Astra as the settled baseline so a follow-up effort edit sends Astra, not Sol.
  state.updateServerSettings.mockImplementationOnce(async () =>
    AsyncResult.success({
      ...DEFAULT_SERVER_SETTINGS,
      computeMode: "mixed",
      computeModeProfiles: {
        mixed: {
          review: {
            providerInstanceId: "codex",
            model: "gpt-6.3-astra",
            effort: "xhigh",
          },
        },
      },
    }),
  );
  await screen.getByTestId("agent-island-compute-mode-profile-review-model").click();
  await page.getByRole("option", { name: "GPT-6.3-Astra (Codex)" }).click();
  await expect.element(pill).toHaveAttribute("aria-expanded", "true");
  await expect
    .element(screen.getByTestId("agent-island-compute-mode-profile-review-model"))
    .toHaveTextContent("GPT-6.3-Astra (Codex)");
  await expect.element(screen.getByText("Custom")).toBeVisible();

  await screen.getByTestId("agent-island-compute-mode-profile-review-effort").click();
  await page.getByRole("option", { name: "High", exact: true }).click();
  expect(state.updateServerSettings).toHaveBeenLastCalledWith({
    environmentId,
    input: {
      patch: {
        computeModeProfiles: {
          mixed: expect.objectContaining({
            review: {
              providerInstanceId: "codex",
              model: "gpt-6.3-astra",
              effort: "high",
            },
          }),
        },
      },
    },
  });

  // Push WS echo #1 (Astra/xhigh), echo #2 (Astra/high) so Agent Island catches up, then an
  // external client reverts to Astra/xhigh -> UI must reflect Extra High, not resurrect High.
  await act(() => {
    currentProfiles = {
      mixed: {
        review: { providerInstanceId: "codex", model: "gpt-6.3-astra", effort: "xhigh" },
      },
    };
    state.presentations = buildPresentations();
    state.notify();
  });
  await act(() => {
    currentProfiles = {
      mixed: {
        review: { providerInstanceId: "codex", model: "gpt-6.3-astra", effort: "high" },
      },
    };
    state.presentations = buildPresentations();
    state.notify();
  });
  await act(() => {
    currentProfiles = {
      mixed: {
        review: { providerInstanceId: "codex", model: "gpt-6.3-astra", effort: "xhigh" },
      },
    };
    state.presentations = buildPresentations();
    state.notify();
  });
  await expect
    .element(screen.getByTestId("agent-island-compute-mode-profile-review-effort"))
    .toHaveTextContent("Extra High");

  // Managed policy locking `computeModeProfiles.mixed` disables profile editing and hides Reset in Agent Island.
  await act(() => {
    state.presentations = new Map([
      [
        environmentId,
        {
          entry: { target: { label: "Local" } },
          connection: { phase: "connected" },
          serverConfig: {
            managedPolicy: {
              organization: "Example Corp",
              lockedSettings: ["computeModeProfiles.mixed"],
              limits: {},
            },
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              computeMode: "mixed",
              computeModeProfiles: currentProfiles,
            },
            providers,
          },
        },
      ],
    ]) as unknown as LimitPresentations;
    state.notify();
  });
  await expect.element(screen.getByTestId("agent-island-compute-mode-managed-note")).toBeVisible();
  await expect.element(screen.getByText("Managed by Example Corp.")).toBeVisible();
  await expect
    .element(screen.getByTestId("agent-island-compute-mode-profile-review-model"))
    .toBeDisabled();
  await expect
    .element(screen.getByTestId("agent-island-compute-mode-profile-reset"))
    .not.toBeInTheDocument();
  await expect.element(screen.getByTestId("agent-island-compute-mode-google_only")).toBeEnabled();
});

it("does not resurrect a reverted compute mode in Agent Island when a stale RPC finishes after background WS updates across A -> B -> A", async () => {
  const envB = EnvironmentId.make("env-remote-b");
  let modeA: "mixed" | "google_only" | "codex_only" = "mixed";
  let revisionA = 1;
  const makePresentations = (): LimitPresentations =>
    new Map([
      [
        environmentId,
        {
          entry: { target: { label: "Env A" } },
          connection: { phase: "connected" },
          serverConfig: {
            settingsRevision: revisionA,
            usageAccessRevocationBootId: "boot-a",
            settings: { ...DEFAULT_SERVER_SETTINGS, computeMode: modeA },
            providers: [],
          },
        },
      ],
      [
        envB,
        {
          entry: { target: { label: "Env B" } },
          connection: { phase: "connected" },
          serverConfig: {
            settingsRevision: 1,
            usageAccessRevocationBootId: "boot-b",
            settings: { ...DEFAULT_SERVER_SETTINGS, computeMode: "mixed" },
            providers: [],
          },
        },
      ],
    ]) as unknown as LimitPresentations;

  setup(
    [running],
    {},
    {
      pathname: `/${environmentId}/thread-1`,
      primaryEnvironmentId: environmentId,
      presentations: makePresentations(),
    },
  );

  let resolveLateRpc: ((result: unknown) => void) | undefined;
  state.updateServerSettings.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveLateRpc = resolve;
      }),
  );

  await using screen = await render(
    <TooltipProvider>
      <AgentIsland />
    </TooltipProvider>,
  );

  const pill = screen.getByRole("button", { name: "Agent Island: 0 need you, 1 running" });
  await pill.click();
  await screen.getByTestId("agent-island-compute-mode-google_only").click();
  await expect
    .element(screen.getByTestId("agent-island-compute-mode-panel"))
    .toHaveAttribute("data-compute-mode", "google_only");

  // Switch active route to env B while env A's RPC is still pending.
  await act(() => {
    state.pathname = `/${envB}/thread-b`;
    state.notify();
  });
  await expect
    .element(screen.getByTestId("agent-island-compute-mode-panel"))
    .toHaveAttribute("data-compute-mode", "mixed");

  // While on B, env A receives Google only confirmation and then another client reverts A to Mixed.
  await act(() => {
    modeA = "google_only";
    revisionA = 2;
    state.presentations = makePresentations();
    state.notify();
  });
  await act(() => {
    modeA = "mixed";
    revisionA = 3;
    state.presentations = makePresentations();
    state.notify();
  });

  // Late RPC response for env A arrives after the revert.
  await act(async () => {
    resolveLateRpc?.(
      AsyncResult.success({
        ...DEFAULT_SERVER_SETTINGS,
        computeMode: "google_only",
      }),
    );
  });

  // Returning to env A must show Mixed, NOT resurrect the stale Google only RPC response.
  await act(() => {
    state.pathname = `/${environmentId}/thread-1`;
    state.notify();
  });
  await expect
    .element(screen.getByTestId("agent-island-compute-mode-panel"))
    .toHaveAttribute("data-compute-mode", "mixed");

  // Coalesced higher-revision update skipping the intermediate Google only echo:
  // Mixed (rev 3) -> Google only pending RPC -> WS jumps directly to Mixed (rev 5) ->
  // releasing the late Google only RPC must still show Mixed.
  let resolveCoalescedRpc: ((result: unknown) => void) | undefined;
  state.updateServerSettings.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveCoalescedRpc = resolve;
      }),
  );

  await screen.getByTestId("agent-island-compute-mode-google_only").click();
  await expect
    .element(screen.getByTestId("agent-island-compute-mode-panel"))
    .toHaveAttribute("data-compute-mode", "google_only");

  await act(() => {
    modeA = "mixed";
    revisionA = 5;
    state.presentations = makePresentations();
    state.notify();
  });

  await act(async () => {
    resolveCoalescedRpc?.(
      AsyncResult.success({
        ...DEFAULT_SERVER_SETTINGS,
        computeMode: "google_only",
      }),
    );
  });

  await expect
    .element(screen.getByTestId("agent-island-compute-mode-panel"))
    .toHaveAttribute("data-compute-mode", "mixed");
});
