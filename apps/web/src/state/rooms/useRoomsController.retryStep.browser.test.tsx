import {
  EnvironmentId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
  type ServerProvider,
} from "@t3tools/contracts";
import type {
  EnvironmentThread,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { createModelCapabilities } from "@t3tools/shared/model";
import type { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { makeThreadProjectionFixture } from "../../test-fixtures";

const ENV_ID = EnvironmentId.make("env-wf-retry");
const PM_THREAD_ID = ThreadId.make("t-pm-retry");
const DEV_THREAD_ID = ThreadId.make("t-dev-retry");
const QA_THREAD_ID = ThreadId.make("t-qa-retry");

interface MockStartTurnCall {
  readonly environmentId: EnvironmentId;
  readonly input: {
    readonly commandId: string;
    readonly threadId: ThreadId;
    readonly message: {
      readonly messageId: MessageId;
      readonly text: string;
    };
    readonly modelSelection?: ModelSelection;
  };
}

const hoisted = vi.hoisted(() => {
  const startTurnCalls: MockStartTurnCall[] = [];
  const shellsByThread = new Map<string, EnvironmentThreadShell>();
  const providersMap = new Map<EnvironmentId, readonly ServerProvider[]>();
  const threadProjections = new Map<string, EnvironmentThread | null>();
  return {
    envId: "env-wf-retry" as EnvironmentId,
    startTurnCalls,
    shellsByThread,
    providersMap,
    threadProjections,
    providersAtom: null as Atom.Writable<
      ReadonlyMap<EnvironmentId, readonly ServerProvider[]>
    > | null,
    threadAtomVersion: null as Atom.Writable<number> | null,
  };
});

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    runAtomCommand: vi.fn(
      async (_registry: unknown, _atom: unknown, payload: MockStartTurnCall) => {
        if (typeof payload?.input?.threadId === "string") {
          hoisted.startTurnCalls.push(payload);
        }
        return { _tag: "Success" as const, value: undefined };
      },
    ) as unknown as typeof actual.runAtomCommand,
  };
});

vi.mock(import("../entities"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    readThreadShell: (ref: { readonly threadId: ThreadId }) =>
      hoisted.shellsByThread.get(ref.threadId) ?? null,
    useQuietThreadShells: () => [...hoisted.shellsByThread.values()],
    useHiddenThreadKeys: () => new Set<string>(),
    useProjects: () => [],
  };
});

vi.mock(import("../environments"), async (original) => ({
  ...(await original()),
  useConnectedEnvironmentIds: () => [hoisted.envId],
}));

vi.mock(import("../presentation"), async (original) => {
  const actual = await original();
  const { Atom: AtomMod } = await import("effect/reactivity");
  const providersAtom = AtomMod.make<ReadonlyMap<EnvironmentId, readonly ServerProvider[]>>(
    hoisted.providersMap,
  );
  hoisted.providersAtom = providersAtom;
  const serverConfigsAtom = AtomMod.make<ReadonlyMap<EnvironmentId, { readonly settings: null }>>(
    new Map(),
  );
  const connectedEnvironmentIdsAtom = AtomMod.make<readonly EnvironmentId[]>([hoisted.envId]);
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      providersByEnvironmentAtom: providersAtom as never,
      serverConfigsAtom: serverConfigsAtom as never,
    },
    environmentSummaries: {
      ...actual.environmentSummaries,
      connectedEnvironmentIdsAtom: connectedEnvironmentIdsAtom as never,
    },
  };
});

vi.mock(import("../queries"), async (original) => ({
  ...(await original()),
  useThreadSearch: () => ({ matches: [], query: "", isPending: false, failed: false }),
}));

vi.mock(import("../session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set<EnvironmentId>([hoisted.envId]),
}));

vi.mock(import("../threads"), async (original) => {
  const { Atom: AtomMod } = await import("effect/reactivity");
  const versionAtom = AtomMod.make(0);
  hoisted.threadAtomVersion = versionAtom;
  const threadAtomFamily = AtomMod.family((threadId: ThreadId) =>
    AtomMod.make((get) => {
      get(versionAtom);
      return hoisted.threadProjections.get(threadId) ?? null;
    }),
  );
  const actual = await original();
  return {
    ...actual,
    environmentThreadDetails: {
      ...actual.environmentThreadDetails,
      threadAtom: ((ref: { readonly threadId: ThreadId }) =>
        threadAtomFamily(ref.threadId)) as never,
    },
  };
});

vi.mock(import("../../lib/archivedThreadsState"), async (original) => ({
  ...(await original()),
  useArchivedThreadSnapshots: () => ({
    snapshots: [],
    error: null,
    isLoading: false,
    refresh: () => undefined,
  }),
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: () => vi.fn(),
}));

import { readRoomsStorage } from "./storage";
import type { ChatRoom, RoomUserMessage } from "./types";
import { applySyncedRoomsSnapshot, useRoomsController } from "./useRoomsController";

function makeShell(
  threadId: ThreadId,
  title: string,
  modelSelection: ModelSelection,
): EnvironmentThreadShell {
  return {
    environmentId: ENV_ID,
    id: threadId,
    projectId: "proj-retry" as EnvironmentThreadShell["projectId"],
    title,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "feat/group-chat",
    worktreePath: null,
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:00.000Z",
    archivedAt: null,
    settledAt: null,
    settledOverride: null,
    snoozedUntil: null,
    lineage: {
      relationshipToParent: "none",
      parentThreadId: null,
      rootThreadId: threadId,
      depth: 0,
    },
    delegatedFrom: null,
    itemCount: 42,
    latestTurn: null,
    runtime: { status: "idle", activeRunId: null },
  } as unknown as EnvironmentThreadShell;
}

function seedProvidersAndThreads() {
  hoisted.startTurnCalls.length = 0;
  hoisted.shellsByThread.clear();
  hoisted.threadProjections.clear();
  hoisted.providersMap.set(ENV_ID, [
    {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-12-15T00:00:00.000Z",
      slashCommands: [],
      skills: [],
      models: [
        {
          slug: "gpt-6.2-sol",
          name: "GPT-6.2-Sol",
          isCustom: false,
          capabilities: createModelCapabilities({ optionDescriptors: [] }),
        },
      ],
    } as unknown as ServerProvider,
    {
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-12-15T00:00:00.000Z",
      slashCommands: [],
      skills: [],
      models: [
        {
          slug: "gemini-4-neon",
          name: "Gemini 4 Neon",
          isCustom: false,
          capabilities: createModelCapabilities({ optionDescriptors: [] }),
        },
      ],
    } as unknown as ServerProvider,
  ]);

  const codexSelection: ModelSelection = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-6.2-sol",
    options: [
      { id: "reasoningEffort", value: "high" },
      { id: "serviceTier", value: "default" },
    ],
  };
  const geminiSelection: ModelSelection = {
    instanceId: ProviderInstanceId.make("antigravity"),
    model: "gemini-4-neon",
    options: [{ id: "thought_level", value: "high" }],
  };

  hoisted.shellsByThread.set(PM_THREAD_ID, makeShell(PM_THREAD_ID, "PM", geminiSelection));
  hoisted.shellsByThread.set(DEV_THREAD_ID, makeShell(DEV_THREAD_ID, "Dev", codexSelection));
  hoisted.shellsByThread.set(QA_THREAD_ID, makeShell(QA_THREAD_ID, "QA", geminiSelection));

  for (const [threadId, title] of [
    [PM_THREAD_ID, "PM"],
    [DEV_THREAD_ID, "Dev"],
    [QA_THREAD_ID, "QA"],
  ] as const) {
    const base = makeThreadProjectionFixture();
    const fixture = {
      ...base,
      thread: {
        ...base.thread,
        id: threadId,
        title,
      },
    };
    hoisted.threadProjections.set(threadId, {
      environmentId: ENV_ID,
      projection: fixture,
    } as unknown as EnvironmentThread);
  }
}

function makeRoom(): ChatRoom {
  return {
    id: "room-retry-test",
    name: "Engineering",
    description: "Test room",
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:00.000Z",
    members: [
      {
        key: "pm",
        alias: "PM",
        ref: { environmentId: ENV_ID, threadId: PM_THREAD_ID },
        accent: "blue",
        fallbackTitle: "PM",
        joinedAt: "2026-12-15T00:00:00.000Z",
      },
      {
        key: "dev",
        alias: "Dev",
        ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
        accent: "emerald",
        fallbackTitle: "Dev",
        joinedAt: "2026-12-15T00:00:00.000Z",
      },
      {
        key: "qa",
        alias: "QA",
        ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
        accent: "amber",
        fallbackTitle: "QA",
        joinedAt: "2026-12-15T00:00:00.000Z",
      },
    ],
    defaultOwnerKey: "pm",
    workflow: {
      id: "wf-retry-test",
      name: "Engineering Delivery",
      budgetTier: "balanced",
      escalationPolicy: "hybrid",
      nodes: [
        { id: "pm-node", kind: "handoff", label: "Plan", memberKeys: ["pm"] },
        { id: "dev-node", kind: "handoff", label: "Implement", memberKeys: ["dev"] },
        {
          id: "qa-node",
          kind: "review",
          label: "QA Audit",
          memberKeys: ["qa"],
          rejectTargetMemberKey: "dev",
          maxRejectRounds: 3,
        },
      ],
    },
  };
}

function Harness({ roomId, messageId }: { readonly roomId: string; readonly messageId: string }) {
  const controller = useRoomsController(roomId);
  const currentUser = controller.timeline.find(
    (entry): entry is RoomUserMessage => entry.kind === "user" && entry.id === messageId,
  );
  return (
    <div>
      <span data-testid="wf-status">{currentUser?.workflowRun?.status ?? "none"}</span>
      <span data-testid="wf-node">{String(currentUser?.workflowRun?.currentNodeIndex ?? -1)}</span>
      <span data-testid="wf-policy">
        {controller.activeRoom?.workflow?.escalationPolicy ?? "none"}
      </span>
      <button
        type="button"
        data-testid="retry-step"
        onClick={() => {
          controller.retryCurrentWorkflowStep?.(roomId, messageId);
        }}
      >
        Retry
      </button>
      <button
        type="button"
        data-testid="set-policy-notify"
        onClick={() => {
          void controller.updateRoomWorkflowConfig?.(roomId, (wf) =>
            wf ? { ...wf, escalationPolicy: "notify_only" } : wf,
          );
        }}
      >
        NotifyOnly
      </button>
    </div>
  );
}

function acquireLocalStorageCleanup(): Disposable {
  window.localStorage.clear();
  return {
    [Symbol.dispose]() {
      window.localStorage.clear();
    },
  };
}

describe("useRoomsController retryCurrentWorkflowStep & updateRoomWorkflowConfig", () => {
  it("retries a failed workflow step without re-running completed earlier steps", async () => {
    using _cleanup = acquireLocalStorageCleanup();
    seedProvidersAndThreads();
    const room = makeRoom();
    const userMessage: RoomUserMessage = {
      id: "u-failed",
      kind: "user",
      text: "Ship Wave 45-1",
      createdAt: "2026-12-15T00:01:00.000Z",
      targetMemberKeys: ["pm"],
      broadcastAll: false,
      routedToDefaultOwner: false,
      deliveries: [
        {
          memberKey: "pm",
          ref: { environmentId: ENV_ID, threadId: PM_THREAD_ID },
          alias: "PM",
          commandId: "cmd-pm",
          messageId: "msg-pm",
          prompt: "Plan",
          workflowStepTag: "wf:handoff:0:1",
          status: "completed",
          updatedAt: "2026-12-15T00:02:00.000Z",
        },
        {
          memberKey: "dev",
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          commandId: "cmd-dev",
          messageId: "msg-dev",
          prompt: "Implement",
          workflowStepTag: "wf:handoff:1:2",
          status: "completed",
          updatedAt: "2026-12-15T00:03:00.000Z",
        },
        {
          memberKey: "qa",
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          commandId: "cmd-qa-old",
          messageId: "msg-qa-old",
          prompt: "Audit",
          workflowStepTag: "wf:review:2:3",
          status: "failed",
          error: "timeout",
          updatedAt: "2026-12-15T00:04:00.000Z",
        },
      ],
      workflowRun: {
        workflowId: room.workflow!.id,
        workflowName: room.workflow!.name,
        escalationPolicy: "hybrid",
        originalPrompt: "Ship Wave 45-1",
        status: "failed",
        currentNodeIndex: 2,
        nodes: room.workflow!.nodes,
        rejectRoundsByNode: {},
        tier1EscalatedNodes: [],
        outputsByNodeId: {
          "pm-node": "PM spec ready",
          "dev-node": "Dev PR diff ready",
        },
        escalationBrief: null,
        events: [
          { id: "e1", kind: "handoff", detail: "Started", at: "2026-12-15T00:01:00.000Z" },
          { id: "e2", kind: "handoff", detail: "To Dev", at: "2026-12-15T00:02:00.000Z" },
          { id: "e3", kind: "handoff", detail: "To QA", at: "2026-12-15T00:03:00.000Z" },
        ],
      },
    };
    applySyncedRoomsSnapshot({
      rooms: [room],
      messages: { [room.id]: [userMessage] },
      activeRoomId: room.id,
      lastReadAtByRoom: {},
      deletedRoomIds: [],
    });

    await using screen = await render(<Harness roomId={room.id} messageId={userMessage.id} />);
    await expect.element(screen.getByTestId("wf-status")).toHaveTextContent("failed");

    await userEvent.click(screen.getByTestId("retry-step"));
    await expect.element(screen.getByTestId("wf-status")).toHaveTextContent("running");
    await expect.element(screen.getByTestId("wf-node")).toHaveTextContent("2");

    // Only QA (step 2) should be dispatched; PM and Dev must NOT be re-dispatched.
    expect(hoisted.startTurnCalls).toHaveLength(1);
    expect(hoisted.startTurnCalls[0]?.input.threadId).toBe(QA_THREAD_ID);
    expect(hoisted.startTurnCalls[0]?.input.message.text).toContain("Dev PR diff ready");

    // Earlier outputs remain intact and a fresh handoff event was appended.
    const stored = readRoomsStorage().messages[room.id]?.find(
      (entry): entry is RoomUserMessage => entry.kind === "user" && entry.id === userMessage.id,
    );
    expect(stored?.workflowRun?.outputsByNodeId).toEqual({
      "pm-node": "PM spec ready",
      "dev-node": "Dev PR diff ready",
    });
    expect(stored?.workflowRun?.events.length).toBe(4);
    expect(stored?.workflowRun?.events.at(-1)?.kind).toBe("handoff");
  });

  it("retries a running workflow whose current step delivery failed (broken chain) and updates escalationPolicy", async () => {
    using _cleanup = acquireLocalStorageCleanup();
    seedProvidersAndThreads();
    const room = makeRoom();
    const userMessage: RoomUserMessage = {
      id: "u-broken",
      kind: "user",
      text: "Fix broken chain",
      createdAt: "2026-12-15T00:01:00.000Z",
      targetMemberKeys: ["pm"],
      broadcastAll: false,
      routedToDefaultOwner: false,
      deliveries: [
        {
          memberKey: "dev",
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          commandId: "cmd-dev-broken",
          messageId: "msg-dev-broken",
          prompt: "Implement",
          workflowStepTag: "wf:handoff:1:2",
          status: "failed",
          error: "connection reset",
          updatedAt: "2026-12-15T00:02:00.000Z",
        },
      ],
      workflowRun: {
        workflowId: room.workflow!.id,
        workflowName: room.workflow!.name,
        escalationPolicy: "hybrid",
        originalPrompt: "Fix broken chain",
        status: "running",
        currentNodeIndex: 1,
        nodes: room.workflow!.nodes,
        rejectRoundsByNode: {},
        tier1EscalatedNodes: [],
        outputsByNodeId: {
          "pm-node": "PM spec intact",
        },
        escalationBrief: null,
        events: [
          { id: "e1", kind: "handoff", detail: "Started", at: "2026-12-15T00:01:00.000Z" },
          { id: "e2", kind: "handoff", detail: "To Dev", at: "2026-12-15T00:02:00.000Z" },
        ],
      },
    };
    applySyncedRoomsSnapshot({
      rooms: [room],
      messages: { [room.id]: [userMessage] },
      activeRoomId: room.id,
      lastReadAtByRoom: {},
      deletedRoomIds: [],
    });

    await using screen = await render(<Harness roomId={room.id} messageId={userMessage.id} />);
    await userEvent.click(screen.getByTestId("retry-step"));

    expect(hoisted.startTurnCalls).toHaveLength(1);
    expect(hoisted.startTurnCalls[0]?.input.threadId).toBe(DEV_THREAD_ID);
    expect(hoisted.startTurnCalls[0]?.input.message.text).toContain("PM spec intact");

    await userEvent.click(screen.getByTestId("set-policy-notify"));
    await expect.element(screen.getByTestId("wf-policy")).toHaveTextContent("notify_only");
    const stored = readRoomsStorage().messages[room.id]?.find(
      (entry): entry is RoomUserMessage => entry.kind === "user" && entry.id === userMessage.id,
    );
    expect(stored?.workflowRun?.escalationPolicy).toBe("notify_only");
  });
});
