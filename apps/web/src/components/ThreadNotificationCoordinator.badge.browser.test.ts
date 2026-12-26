import type { AnyRouter } from "@tanstack/react-router";
import { EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers, stubGlobal } from "../../test/render";
import { RELEASED_COMPLETION_GRACE_MS } from "./ThreadNotificationCoordinator.logic";

const state = vi.hoisted(() => ({
  mode: "notifications",
  inApp: false,
  muteAgentTriggeredCompletions: true,
  toast: vi.fn(),
  closeToast: vi.fn(),
  shells: null as unknown as { set: (id: string, value: unknown) => void },
  navigate: vi.fn(),
  sound: vi.fn(),
  unlock: vi.fn(),
  badge: vi.fn(),
  settingsListeners: new Set<() => void>(),
  hiddenKeysAtom: null as unknown as Atom.Writable<ReadonlySet<string>, ReadonlySet<string>>,
}));
vi.mock(import("./ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: state.toast as never,
      close: state.closeToast as never,
    },
  };
});
vi.mock(import("../state/shell"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentShell: {
      ...actual.environmentShell,
      stateValueAtom: ((id: string) => shellAtom(id)) as never,
    },
  };
});
vi.mock(import("../state/presentation"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSummaries: {
      ...actual.environmentSummaries,
      // Read lazily: the factory runs before this module's own bindings exist.
      get environmentIdsAtom() {
        return environmentIdsAtom as never;
      },
    },
  };
});
vi.mock(import("../state/threads"), async (original) => {
  const actual = await original();
  const { Atom: MockAtom } = await import("effect/reactivity");
  state.hiddenKeysAtom = MockAtom.make<ReadonlySet<string>>(new Set<string>());
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      pendingSubagentRequestsAtom: (() => noRequestsAtom) as never,
      get delegatedUnderParentAtom() {
        return noDelegatedAtom as never;
      },
      get hiddenThreadKeysAtom() {
        return state.hiddenKeysAtom as never;
      },
    },
  };
});
vi.mock(import("../hooks/useSettings"), async (original) => ({
  ...(await original()),
  subscribeClientSettings: ((listener: () => void) => {
    state.settingsListeners.add(listener);
    return () => state.settingsListeners.delete(listener);
  }) as never,
  getClientSettings: (() => ({
    notificationMode: state.mode,
    inAppNotificationsEnabled: state.inApp,
    muteAgentTriggeredCompletions: state.muteAgentTriggeredCompletions,
  })) as never,
}));
vi.mock(import("../threadNotifications"), async (original) => ({
  ...(await original()),
  playNotificationSound: state.sound,
  unlockNotificationAudio: state.unlock,
  setNotificationBadge: state.badge,
}));

import { startThreadNotifications } from "./ThreadNotificationCoordinator";
import {
  clearNotificationHistory,
  getNotificationHistorySnapshot,
} from "../state/notificationHistoryStore";
import { getThreadDingSnapshot } from "../state/threadDingStore";

let registry: AtomRegistry.AtomRegistry;
const shellAtom = Atom.family((_id: string) => Atom.make<unknown>(null));
const environmentIdsAtom = Atom.make<ReadonlyArray<string>>([]);
const noRequestsAtom = Atom.make(new Map());
const noDelegatedAtom = Atom.make<ReadonlySet<string>>(new Set<string>());
state.shells = { set: (id, value) => registry.set(shellAtom(id), value) };

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  close = vi.fn();
  get tag() {
    return this.options.tag ?? "";
  }
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    super();
    TestNotification.sent.push(this);
  }
}

const thread = {
  id: "thread",
  title: "Test thread",
  archivedAt: null as string | null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingRequestId: "request-1",
  session: null as { status: string; lastErrorClass?: string | null } | null,
  latestTurn: { turnId: "turn", state: "running", completedAt: null as string | null },
  latestUserMessageAt: null as string | null,
  latestUserAuthoredMessageAt: undefined as string | null | undefined,
  latestRunAgentTriggered: undefined as boolean | undefined,
  lastVisitedAt: null as string | null,
  pendingBackgroundTasks: [] as ReadonlyArray<{
    readonly taskId: string;
    readonly kind: "subagent" | "background_task" | "command" | "monitor";
    readonly description?: string;
    readonly awaited?: true;
  }>,
};
let focused = false;
let visibility = "visible";

const SHELL_NOW = DateTime.makeUnsafe("2026-09-13T07:00:00.000Z");

function toV2ThreadShell(input: typeof thread) {
  const latestTurn = input.latestTurn;
  return {
    id: input.id,
    projectId: "project",
    title: input.title,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: input.id,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: latestTurn.turnId,
    activeRunId: null,
    status:
      latestTurn.state === "completed"
        ? "completed"
        : latestTurn.state === "error" || input.session?.status === "error"
          ? "failed"
          : "running",
    pendingRuntimeRequest: input.hasPendingUserInput
      ? { id: input.pendingRequestId, kind: "user_input", createdAt: SHELL_NOW }
      : input.hasPendingApprovals
        ? { id: input.pendingRequestId, kind: "command", createdAt: SHELL_NOW }
        : null,
    latestVisibleMessage: null,
    latestUserMessageAt: input.latestUserMessageAt
      ? DateTime.makeUnsafe(input.latestUserMessageAt)
      : null,
    ...(input.latestUserAuthoredMessageAt === undefined
      ? {}
      : {
          latestUserAuthoredMessageAt: input.latestUserAuthoredMessageAt
            ? DateTime.makeUnsafe(input.latestUserAuthoredMessageAt)
            : null,
        }),
    ...(input.session?.lastErrorClass === undefined
      ? {}
      : { lastErrorClass: input.session.lastErrorClass }),
    ...(input.latestRunAgentTriggered === undefined
      ? {}
      : { latestRunAgentTriggered: input.latestRunAgentTriggered }),
    pendingBackgroundTasks: input.pendingBackgroundTasks,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: SHELL_NOW,
    updatedAt: SHELL_NOW,
    latestRunRequestedAt: SHELL_NOW,
    latestRunStartedAt: SHELL_NOW,
    latestRunCompletedAt: latestTurn.completedAt
      ? DateTime.makeUnsafe(latestTurn.completedAt)
      : undefined,
    archivedAt: input.archivedAt ? DateTime.makeUnsafe(input.archivedAt) : null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: input.lastVisitedAt ? DateTime.makeUnsafe(input.lastVisitedAt) : null,
    deletedAt: null,
  };
}

function shell(overrides: Partial<typeof thread> = {}, ...others: Partial<typeof thread>[]) {
  return {
    status: "live",
    snapshot: Option.some({
      projects: [{ id: "project", title: "Yoyo Studio" }],
      threads: [overrides, ...others].map((override) =>
        toV2ThreadShell({ ...thread, ...override }),
      ),
    }),
  };
}
// The mocked modules read `state` and the focus flags, so every test resets them before
// starting the service.
function setup() {
  vi.clearAllMocks();
  clearNotificationHistory();
  const stack = new AsyncDisposableStack();
  registry = AtomRegistry.make();
  const testRegistry = registry;
  stack.defer(() => testRegistry.dispose());
  state.mode = "notifications";
  state.inApp = false;
  state.muteAgentTriggeredCompletions = true;
  state.settingsListeners.clear();
  registry.set(environmentIdsAtom, ["one", "two"]);
  registry.set(state.hiddenKeysAtom, new Set());
  state.shells.set("one", shell());
  state.shells.set("two", shell());
  focused = false;
  visibility = "visible";
  TestNotification.permission = "granted";
  TestNotification.sent = [];
  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(vi.spyOn(window, "focus").mockImplementation(() => undefined));
  stack.use(vi.spyOn(document, "hasFocus").mockImplementation(() => focused));
  stack.use(
    vi
      .spyOn(document, "visibilityState", "get")
      .mockImplementation(() => visibility as DocumentVisibilityState),
  );
  const routeListeners = new Set<() => void>();
  const route = { params: {} as Record<string, string> };
  const router = {
    state: { matches: [route] },
    navigate: state.navigate,
    subscribe: (_event: string, listener: () => void) => {
      routeListeners.add(listener);
      return () => routeListeners.delete(listener);
    },
  } as unknown as AnyRouter;
  return {
    start: () => {
      stack.defer(startThreadNotifications(testRegistry, router));
    },
    setEnvironmentIds: (ids: ReadonlyArray<string>) => testRegistry.set(environmentIdsAtom, ids),
    openThread: (environmentId: string, threadId: string) => {
      route.params = { environmentId, threadId };
      for (const listener of routeListeners) listener();
    },
    changeSettings: () => {
      for (const listener of state.settingsListeners) listener();
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "badges %s and clears when notifications are disabled",
  async (flag) => {
    await using app = setup();
    app.start();
    state.shells.set("one", shell({ [flag]: true }));
    expect(state.badge).toHaveBeenLastCalledWith(1);
    const notification = TestNotification.sent[0]!;
    notification.dispatchEvent(new Event("click"));
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: EnvironmentId.make("one"), threadId: "thread" },
    });
    state.mode = "sound";
    app.changeSettings();
    expect(state.badge).toHaveBeenLastCalledWith(0);
    expect(notification.close).toHaveBeenCalled();
  },
);

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "notifies once per %s request, not again as queued runs start behind it",
  async (flag) => {
    await using app = setup();
    app.start();
    const waiting = (turnId: string, pendingRequestId: string) =>
      shell({
        [flag]: true,
        pendingRequestId,
        latestTurn: { turnId, state: "running", completedAt: null },
      });
    state.shells.set("one", waiting("turn-1", "request-1"));
    state.shells.set("one", waiting("turn-2", "request-1"));
    state.shells.set("one", waiting("turn-2", "request-2"));
    const title = flag === "hasPendingApprovals" ? "Approval needed" : "Input needed";
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([title, title]);
  },
);

it("presents completion notifications and sound as soon as the shell completes", async () => {
  await using app = setup();
  state.mode = "notifications-and-sound";
  app.start();
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" },
    }),
  );
  expect(TestNotification.sent.map((sent) => sent.title)).toEqual(["Thread completed"]);
  expect(state.sound).toHaveBeenCalledWith("completion", expect.any(Function));
});

it.each([
  { client: "desktop app", when: "at startup", bridge: {}, beforeGesture: 1 },
  { client: "browser", when: "on the first gesture", bridge: undefined, beforeGesture: 0 },
])("readies notification sound in the $client $when", async ({ bridge, beforeGesture }) => {
  await using app = setup();
  using _bridge = stubGlobal("desktopBridge", bridge);
  state.mode = "sound";
  app.start();
  expect(state.unlock).toHaveBeenCalledTimes(beforeGesture);
  document.dispatchEvent(new Event("pointerdown"));
  expect(state.unlock).toHaveBeenCalledTimes(beforeGesture + 1);
});

it.each([false, true])(
  "presents one completion when a monitor ends with a final wake (disconnected: %s)",
  async (disconnect) => {
    await using app = setup();
    using _timers = fakeTimers();
    state.mode = "notifications-and-sound";
    app.start();
    const watching = (
      turnId: string,
      turnState: string,
      completedAt: string | null,
      latestRunBackgroundWake: boolean,
      pendingBackgroundTasks: ReadonlyArray<{ taskId: string; kind: "monitor" }>,
    ) => ({
      status: "live",
      snapshot: Option.some({
        threads: [
          {
            ...toV2ThreadShell({
              ...thread,
              latestTurn: { turnId, state: turnState, completedAt },
            }),
            latestRunBackgroundWake,
            pendingBackgroundTasks,
          },
        ],
      }),
    });
    const monitor = [{ taskId: "watch", kind: "monitor" as const }];
    const titles = () => TestNotification.sent.map(({ title }) => title);
    state.shells.set(
      "one",
      watching("turn", "completed", "2026-09-13T07:00:01.000Z", false, monitor),
    );
    expect(titles()).toEqual(["Thread completed"]);

    state.shells.set("one", watching("wake", "running", null, true, monitor));
    state.shells.set(
      "one",
      watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, monitor),
    );
    expect(titles()).toEqual(["Thread completed"]);

    // The adapter drains the roster before the final wake starts.
    state.shells.set("one", watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, []));
    expect(titles()).toEqual(["Thread completed"]);
    if (disconnect) {
      state.shells.set("one", {
        ...watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, []),
        status: "cached",
      });
      vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
      expect(titles()).toEqual(["Thread completed"]);
    }

    state.shells.set("one", watching("final", "running", null, false, []));
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    state.shells.set("one", watching("final", "completed", "2026-09-13T07:00:11.000Z", false, []));
    expect(titles()).toEqual(["Thread completed", "Thread completed"]);
    expect(state.sound).toHaveBeenCalledTimes(2);
  },
);

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "notifies for offline completion and %s once across reconnects",
  async (flag) => {
    await using app = setup();
    const asking = { id: "asking", hasPendingApprovals: true };
    const offline = { id: "offline", [flag]: true };
    const done = {
      id: "done",
      latestTurn: {
        turnId: "done-turn",
        state: "completed",
        completedAt: "2026-09-13T07:00:00.000Z",
      },
    };
    state.shells.set("one", shell({ id: "working" }, { id: "asking" }, { id: "offline" }, done));
    app.start();
    state.shells.set("one", shell({ id: "working" }, asking, { id: "offline" }, done));
    state.shells.set("one", {
      ...shell({ id: "working" }, asking, { id: "offline" }, done),
      status: "cached",
    });

    const completed = {
      id: "working",
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:05:00.000Z" },
    };
    state.shells.set("one", {
      ...shell(completed, asking, offline, done),
      status: "synchronizing",
    });
    state.shells.set("one", shell(completed, asking, offline, done));

    expect(TestNotification.sent.map(({ title }) => title)).toEqual([
      "Approval needed",
      "Thread completed",
      flag === "hasPendingApprovals" ? "Approval needed" : "Input needed",
    ]);
    state.shells.set("one", { ...shell(completed, asking, offline, done), status: "cached" });
    state.shells.set("one", shell(completed, asking, offline, done));
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([
      "Approval needed",
      "Thread completed",
      flag === "hasPendingApprovals" ? "Approval needed" : "Input needed",
    ]);
  },
);

it.each([false, true])(
  "does not replay a notified completion after reconnect (continued: %s)",
  async (continued) => {
    await using app = setup();
    app.start();
    const completed = shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:05:00.000Z" },
    });
    state.shells.set("one", completed);
    state.shells.set("one", { ...completed, status: "cached" });
    expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Thread completed"]);
    state.shells.set("one", continued ? shell() : completed);
    expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Thread completed"]);
  },
);

it("opening a thread or removing its environment closes only its in-app toasts, and disabling notifications closes the rest", async () => {
  await using app = setup();
  state.inApp = true;
  focused = true;
  state.toast
    .mockReturnValueOnce("one-completed")
    .mockReturnValueOnce("one-approval")
    .mockReturnValueOnce("one-other")
    .mockReturnValueOnce("two-completed");
  state.shells.set("one", shell({}, { id: "other" }));
  app.start();
  const completed = {
    latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:01:00Z" },
  };
  state.shells.set("one", shell(completed, { id: "other" }));
  state.shells.set("one", shell({ ...completed, hasPendingApprovals: true }, { id: "other" }));
  state.shells.set(
    "one",
    shell({ ...completed, hasPendingApprovals: true }, { ...completed, id: "other" }),
  );
  state.shells.set("two", shell(completed));
  expect(state.toast).toHaveBeenCalledTimes(4);

  app.openThread("one", "thread");
  expect(state.closeToast.mock.calls).toEqual([["one-completed"], ["one-approval"]]);

  app.setEnvironmentIds(["one"]);
  expect(state.closeToast.mock.calls.slice(2)).toEqual([["two-completed"]]);

  state.mode = "off";
  state.inApp = false;
  app.changeSettings();
  expect(state.closeToast.mock.calls.slice(3)).toEqual([["one-other"]]);
});

it("mutes agent-triggered completions (toast, desktop, sound, badge) while still alerting approvals, inputs, limits, and failures", async () => {
  await using app = setup();
  state.mode = "notifications-and-sound";
  state.inApp = true;
  state.muteAgentTriggeredCompletions = true;
  focused = false;

  const agentBase = {
    latestUserMessageAt: "2026-09-13T07:04:00.000Z",
    latestUserAuthoredMessageAt: "2026-09-13T07:00:00.000Z",
    latestRunAgentTriggered: true,
  };
  state.shells.set("one", shell(agentBase));
  app.start();

  // Agent-triggered completion is completely muted (no desktop notification, no toast, no sound, no badge).
  state.shells.set(
    "one",
    shell({
      ...agentBase,
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:05:00.000Z" },
    }),
  );
  expect(TestNotification.sent).toHaveLength(0);
  expect(state.toast).not.toHaveBeenCalled();
  expect(state.sound).not.toHaveBeenCalled();
  expect(state.badge).not.toHaveBeenCalledWith(1);

  // A user-started run steered by a bot advances latestUserMessageAt past latestUserAuthoredMessageAt,
  // but latestRunAgentTriggered is false so the user still receives the completion alert.
  state.shells.set(
    "one",
    shell({
      ...agentBase,
      latestRunAgentTriggered: false,
      latestTurn: {
        turnId: "turn-steered",
        state: "completed",
        completedAt: "2026-09-13T07:05:30.000Z",
      },
    }),
  );
  expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Thread completed"]);

  // Approvals, user input, usage limits, and failures MUST still notify even for agent-triggered turns.
  state.shells.set("one", shell({ ...agentBase, hasPendingApprovals: true }));
  state.shells.set(
    "one",
    shell({ ...agentBase, hasPendingUserInput: true, pendingRequestId: "request-2" }),
  );
  state.shells.set(
    "one",
    shell({
      ...agentBase,
      session: { status: "error", lastErrorClass: "usage_limit" },
      latestTurn: { turnId: "turn-2", state: "error", completedAt: "2026-09-13T07:06:00.000Z" },
    }),
  );
  state.shells.set(
    "one",
    shell({
      ...agentBase,
      session: { status: "error", lastErrorClass: null },
      latestTurn: { turnId: "turn-3", state: "error", completedAt: "2026-09-13T07:07:00.000Z" },
    }),
  );
  expect(TestNotification.sent.map(({ title }) => title)).toEqual([
    "Thread completed",
    "Approval needed",
    "Input needed",
    "Usage limit reached",
    "Thread failed",
  ]);

  // Turning the setting off restores completion alerts for agent-triggered turns.
  state.muteAgentTriggeredCompletions = false;
  app.changeSettings();
  state.shells.set(
    "one",
    shell({
      ...agentBase,
      latestTurn: { turnId: "turn-4", state: "completed", completedAt: "2026-09-13T07:08:00.000Z" },
    }),
  );
  expect(TestNotification.sent.at(-1)?.title).toBe("Thread completed");
  expect(state.sound).toHaveBeenCalled();
});

it("clears stale dings when a thread is read remotely so lastDingedThreadKey falls back cleanly", async () => {
  using _timers = fakeTimers({ now: Date.parse("2026-09-13T07:01:00.000Z") });
  await using app = setup();
  const threadARunning = {
    id: "thread-a",
    lastVisitedAt: "2026-09-13T07:00:00.000Z",
    latestTurn: { turnId: "turn-a", state: "running", completedAt: null },
  };
  const threadADone = {
    id: "thread-a",
    lastVisitedAt: "2026-09-13T07:00:00.000Z",
    latestTurn: { turnId: "turn-a", state: "completed", completedAt: "2026-09-13T07:01:00.000Z" },
  };
  const threadBRunning = {
    id: "thread-b",
    lastVisitedAt: "2026-09-13T07:00:00.000Z",
    latestTurn: { turnId: "turn-b", state: "running", completedAt: null },
  };
  const threadBDone = {
    id: "thread-b",
    lastVisitedAt: "2026-09-13T07:00:00.000Z",
    latestTurn: { turnId: "turn-b", state: "completed", completedAt: "2026-09-13T07:02:00.000Z" },
  };

  state.shells.set("one", shell(threadARunning, threadBRunning));
  app.start();

  state.shells.set("one", shell(threadADone, threadBRunning));
  expect(getThreadDingSnapshot().lastDingedThreadKey).toBe("one:thread-a");

  vi.advanceTimersByTime(1000);
  state.shells.set("one", shell(threadADone, threadBDone));
  expect(getThreadDingSnapshot().lastDingedThreadKey).toBe("one:thread-b");

  // Remote client reads thread-b -> its ding clears and lastDingedThreadKey falls back to thread-a.
  state.shells.set(
    "one",
    shell(threadADone, { ...threadBDone, lastVisitedAt: "2026-09-13T07:03:00.000Z" }),
  );
  expect(getThreadDingSnapshot().lastDingedThreadKey).toBe("one:thread-a");
});

it("suppresses false completion alerts during delegated subagent handoff and records real ones in history", async () => {
  using _timers = fakeTimers({ now: Date.parse("2026-09-13T07:01:00.000Z") });
  await using app = setup();
  state.mode = "notifications-and-sound";

  const subagentTask = [{ taskId: "sub-1", kind: "subagent" as const, description: "Review" }];
  state.shells.set(
    "one",
    shell({
      id: "parent",
      title: "Parent manager",
      latestTurn: { turnId: "turn-1", state: "completed", completedAt: "2026-09-13T07:01:00.000Z" },
      pendingBackgroundTasks: subagentTask,
    }),
  );
  app.start();

  // Subagent completes and pendingBackgroundTasks clears 100ms before parent resumes.
  state.shells.set(
    "one",
    shell({
      id: "parent",
      title: "Parent manager",
      latestTurn: { turnId: "turn-1", state: "completed", completedAt: "2026-09-13T07:01:00.000Z" },
      pendingBackgroundTasks: [],
    }),
  );
  expect(state.sound).not.toHaveBeenCalled();
  expect(TestNotification.sent).toHaveLength(0);
  expect(getNotificationHistorySnapshot().entries).toHaveLength(0);

  // Parent continuation wakes 100ms later -> grace timer cancelled, zero false alerts.
  vi.advanceTimersByTime(100);
  state.shells.set(
    "one",
    shell({
      id: "parent",
      title: "Parent manager",
      latestTurn: { turnId: "turn-2", state: "running", completedAt: null },
      pendingBackgroundTasks: [],
    }),
  );
  vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
  expect(state.sound).not.toHaveBeenCalled();
  expect(TestNotification.sent).toHaveLength(0);

  // Parent finishes its final turn -> real alert fires immediately and lands in history with project name.
  state.shells.set(
    "one",
    shell({
      id: "parent",
      title: "Parent manager",
      latestTurn: { turnId: "turn-2", state: "completed", completedAt: "2026-09-13T07:02:00.000Z" },
      pendingBackgroundTasks: [],
    }),
  );
  expect(state.sound).toHaveBeenCalledTimes(1);
  expect(TestNotification.sent).toHaveLength(1);
  const history = getNotificationHistorySnapshot();
  expect(history.entries).toHaveLength(1);
  expect(history.entries[0]).toMatchObject({
    source: "thread",
    tone: "success",
    title: "Thread completed",
    description: "Parent manager",
    projectName: "Yoyo Studio",
    threadRef: { environmentId: "one", threadId: "parent" },
  });

  // Removing the environment prunes its entries from history.
  registry.set(environmentIdsAtom, ["two"]);
  expect(getNotificationHistorySnapshot().entries).toHaveLength(0);
});

it("avoids double-recording in-app toasts, skips silent active-thread completions, and prunes hidden threads from history", async () => {
  await using app = setup();
  focused = true;
  state.mode = "off";
  state.inApp = true;

  state.shells.set(
    "one",
    shell(
      {
        id: "active-t",
        title: "Active thread",
        latestTurn: { turnId: "t1", state: "running", completedAt: null },
      },
      {
        id: "bg-t",
        title: "Background thread",
        latestTurn: { turnId: "t2", state: "running", completedAt: null },
      },
    ),
  );
  app.openThread("one", "active-t");
  app.start();

  // Active focused thread with sound off -> no toast, no chime, no history noise.
  state.shells.set(
    "one",
    shell(
      {
        id: "active-t",
        title: "Active thread",
        latestTurn: { turnId: "t1", state: "completed", completedAt: "2026-09-13T07:01:00.000Z" },
      },
      {
        id: "bg-t",
        title: "Background thread",
        latestTurn: { turnId: "t2", state: "running", completedAt: null },
      },
    ),
  );
  expect(getNotificationHistorySnapshot().entries).toHaveLength(0);
  expect(getNotificationHistorySnapshot().unseenCount).toBe(0);

  // Active focused thread with sound on -> recorded as seen (unseenCount stays 0).
  state.mode = "sound";
  app.changeSettings();
  state.shells.set(
    "one",
    shell(
      {
        id: "active-t",
        title: "Active thread",
        latestTurn: { turnId: "t1b", state: "running", completedAt: null },
      },
      {
        id: "bg-t",
        title: "Background thread",
        latestTurn: { turnId: "t2", state: "running", completedAt: null },
      },
    ),
  );
  state.shells.set(
    "one",
    shell(
      {
        id: "active-t",
        title: "Active thread",
        latestTurn: { turnId: "t1b", state: "completed", completedAt: "2026-09-13T07:01:30.000Z" },
      },
      {
        id: "bg-t",
        title: "Background thread",
        latestTurn: { turnId: "t2", state: "running", completedAt: null },
      },
    ),
  );
  expect(getNotificationHistorySnapshot().entries).toHaveLength(1);
  expect(getNotificationHistorySnapshot().unseenCount).toBe(0);

  // Background thread with inApp toast -> passes skipHistory: true and records once with unseenCount = 1.
  state.shells.set(
    "one",
    shell(
      {
        id: "active-t",
        title: "Active thread",
        latestTurn: { turnId: "t1b", state: "completed", completedAt: "2026-09-13T07:01:30.000Z" },
      },
      {
        id: "bg-t",
        title: "Background thread",
        latestTurn: { turnId: "t2", state: "completed", completedAt: "2026-09-13T07:02:00.000Z" },
      },
    ),
  );
  expect(state.toast).toHaveBeenCalledTimes(1);
  expect(state.toast.mock.calls[0]?.[0]?.data?.skipHistory).toBe(true);
  expect(getNotificationHistorySnapshot().entries).toHaveLength(2);
  expect(getNotificationHistorySnapshot().unseenCount).toBe(1);

  // Hiding bg-t via hiddenThreadKeysAtom prunes its entry from notification history.
  registry.set(state.hiddenKeysAtom, new Set(["one\u0000bg-t"]));
  expect(
    getNotificationHistorySnapshot().entries.map((entry) => entry.threadRef?.threadId),
  ).toEqual(["active-t"]);
});
