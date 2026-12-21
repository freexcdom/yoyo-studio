import {
  ANTIGRAVITY_DEFAULT_MODEL,
  EMPTY_WORKSPACE_ORG_SNAPSHOT,
  EnvironmentId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ModelSelection,
  type ServerProvider,
  type WorkspaceOrgSnapshot,
  type WorkspaceRoomMessage,
} from "@t3tools/contracts";
import type {
  EnvironmentThread,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { createModelCapabilities } from "@t3tools/shared/model";
import type { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { toastManager } from "../../components/ui/toast";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { render } from "../../../test/render";

const ENV_ID = EnvironmentId.make("env-wf-tier");
const DEV_THREAD_ID = ThreadId.make("t-dev-codex");
const QA_THREAD_ID = ThreadId.make("t-qa-codex");
const UI_THREAD_ID = ThreadId.make("t-ui-ag");

interface MockStartTurnCall {
  readonly environmentId: EnvironmentId;
  readonly input: {
    readonly commandId: string;
    readonly threadId: ThreadId;
    readonly message: {
      readonly messageId: MessageId;
      readonly text: string;
      readonly attachments?: readonly { readonly id: string; readonly name: string }[];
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
    envId: "env-wf-tier" as EnvironmentId,
    envOtherId: "env-other" as EnvironmentId,
    startTurnCalls,
    shellsByThread,
    providersMap,
    threadProjections,
    providersAtom: null as Atom.Writable<
      ReadonlyMap<EnvironmentId, readonly ServerProvider[]>
    > | null,
    threadAtomVersion: null as Atom.Writable<number> | null,
    uploadOverride: null as
      | ((
          drafts: unknown,
          environmentIds: readonly EnvironmentId[],
          signal?: AbortSignal,
        ) => Promise<{
          readonly ok: true;
          readonly byEnvironment: ReadonlyMap<EnvironmentId, readonly never[]>;
          readonly messageAttachments: readonly {
            readonly id: string;
            readonly type: "file";
            readonly name: string;
            readonly mimeType: string;
            readonly sizeBytes: number;
            readonly uploads: readonly RoomUploadedAttachmentRef[];
          }[];
          readonly allocatedUploads: readonly RoomUploadedAttachmentRef[];
        }>)
      | null,
    cleanedUpUploads: [] as RoomUploadedAttachmentRef[],
    startTurnGate: null as (() => Promise<void>) | null,
  };
});

vi.mock(import("./attachments"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    uploadRoomAttachmentsForEnvironments: vi.fn(
      async (
        drafts: Parameters<typeof actual.uploadRoomAttachmentsForEnvironments>[0],
        environmentIds: Parameters<typeof actual.uploadRoomAttachmentsForEnvironments>[1],
        signal?: AbortSignal,
      ) => {
        if (hoisted.uploadOverride) {
          return hoisted.uploadOverride(drafts, environmentIds, signal) as ReturnType<
            typeof actual.uploadRoomAttachmentsForEnvironments
          >;
        }
        return actual.uploadRoomAttachmentsForEnvironments(drafts, environmentIds, signal);
      },
    ),
    cleanupPendingRoomAttachments: vi.fn((uploads: readonly RoomUploadedAttachmentRef[]) => {
      hoisted.cleanedUpUploads.push(...uploads);
      actual.cleanupPendingRoomAttachments(uploads);
    }),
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
          if (hoisted.startTurnGate) {
            await hoisted.startTurnGate();
          }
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
  useConnectedEnvironmentIds: () => [hoisted.envId, hoisted.envOtherId],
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
  const connectedEnvironmentIdsAtom = AtomMod.make<readonly EnvironmentId[]>([
    hoisted.envId,
    hoisted.envOtherId,
  ]);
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
  useEnvironmentsWithScope: () => new Set<EnvironmentId>([hoisted.envId, hoisted.envOtherId]),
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

import type { RoomTimelineMessage, RoomUploadedAttachmentRef, RoomUserMessage } from "./types";
import { resolveRoomMessageRoutePreview } from "./routePreview";
import { deriveRoomBadgeSummary } from "./notifications";
import {
  cancelRoomWorkflowMessage,
  isPendingRoomMessage,
  readRoomsStorage,
  writeRoomEntryStorage,
} from "./storage";
import {
  applySyncedRoomsSnapshot,
  createStoredRoom,
  registerRoomsSyncWriter,
  useRoomsController,
} from "./useRoomsController";
import { createWorkspaceOrgSyncBridge } from "../workspaceOrgSync";

function makeServerProviders(): readonly ServerProvider[] {
  return [
    {
      instanceId: ProviderInstanceId.make("codex-main"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-11-27T00:00:00.000Z",
      slashCommands: [],
      skills: [],
      models: [
        {
          slug: "gpt-6.2-sol",
          name: "GPT-6.2-Sol",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning",
                type: "select",
                role: "reasoning",
                currentValue: "medium",
                options: [
                  { id: "medium", label: "Medium" },
                  { id: "high", label: "High" },
                  { id: "xhigh", label: "XHigh" },
                  { id: "max", label: "Max" },
                ],
              },
              {
                id: "serviceTier",
                label: "Service Tier",
                type: "select",
                currentValue: "priority",
                options: [
                  { id: "default", label: "Default" },
                  { id: "priority", label: "Priority" },
                ],
              },
            ],
          }),
        },
        {
          slug: "gpt-6.2-low-only",
          name: "GPT-6.2 Low Only",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning",
                type: "select",
                role: "reasoning",
                currentValue: "medium",
                options: [
                  { id: "low", label: "Low" },
                  { id: "medium", label: "Medium" },
                ],
              },
              {
                id: "serviceTier",
                label: "Service Tier",
                type: "select",
                currentValue: "priority",
                options: [
                  { id: "default", label: "Default" },
                  { id: "priority", label: "Priority" },
                ],
              },
            ],
          }),
        },
      ],
    },
    {
      instanceId: ProviderInstanceId.make("ag-main"),
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-11-27T00:00:00.000Z",
      slashCommands: [],
      skills: [],
      models: [
        {
          slug: "gemini-4-neon",
          name: "Gemini 4 Neon",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "thinking_level",
                label: "Thinking Level",
                type: "select",
                role: "reasoning",
                currentValue: "medium",
                options: [
                  { id: "low", label: "Low" },
                  { id: "medium", label: "Medium" },
                  { id: "high", label: "High" },
                  { id: "xhigh", label: "XHigh" },
                ],
              },
            ],
          }),
        },
        {
          slug: "gemini-low-only",
          name: "Gemini Low Only",
          isCustom: false,
          isDefault: true,
          aliases: [ANTIGRAVITY_DEFAULT_MODEL],
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "thinking_level",
                label: "Thinking Level",
                type: "select",
                role: "reasoning",
                currentValue: "medium",
                options: [
                  { id: "low", label: "Low" },
                  { id: "medium", label: "Medium" },
                ],
              },
            ],
          }),
        },
      ],
    },
  ];
}

function makeThreadShell(
  threadId: ThreadId,
  title: string,
  modelSelection: ModelSelection,
): EnvironmentThreadShell {
  const fixtureThread = makeThreadProjectionFixture().thread;
  return {
    environmentId: ENV_ID,
    id: threadId,
    projectId: fixtureThread.projectId,
    title,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    archivedAt: null,
    lineage: fixtureThread.lineage,
    delegatedFrom: fixtureThread.delegatedFrom,
    createdAt: "2026-11-27T00:00:00.000Z",
    updatedAt: "2026-11-27T00:00:00.000Z",
    status: "idle",
    runtime: null,
    latestRun: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    blockedOnThreadWait: false,
  } as unknown as EnvironmentThreadShell;
}

function makeInitialProjection(
  threadId: ThreadId,
  title: string,
  modelSelection: ModelSelection,
): EnvironmentThread {
  const base = makeThreadProjectionFixture();
  return {
    environmentId: ENV_ID,
    projection: {
      ...base,
      thread: {
        ...base.thread,
        id: threadId,
        title,
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        archivedAt: null,
      },
      runs: [],
      messages: [],
      turnItems: [],
    },
  };
}

function completeThreadTurn(
  threadId: ThreadId,
  userMessageId: MessageId,
  assistantText: string,
  modelSelection: ModelSelection,
  ordinal: number,
) {
  const existing = hoisted.threadProjections.get(threadId)!;
  const runId = RunId.make(`run-${threadId}-${ordinal}`);
  const itemId = `item-${threadId}-${ordinal}` as never;
  const replyMessageId = MessageId.make(`reply-${threadId}-${ordinal}`);
  const now = existing.projection.updatedAt;
  const next: EnvironmentThread = {
    environmentId: ENV_ID,
    projection: {
      ...existing.projection,
      runs: [
        ...existing.projection.runs,
        {
          id: runId,
          threadId,
          ordinal,
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId,
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      ],
      messages: [
        ...existing.projection.messages,
        {
          id: replyMessageId,
          role: "assistant",
          text: assistantText,
          attachments: [],
          createdAt: now,
          updatedAt: now,
          streaming: false,
        } as never,
      ],
      turnItems: [
        ...existing.projection.turnItems,
        {
          id: itemId,
          type: "assistant_message",
          runId,
          messageId: replyMessageId,
          text: assistantText,
          textOmitted: false,
          streaming: false,
          startedAt: now,
          updatedAt: now,
        } as never,
      ],
    },
  };
  hoisted.threadProjections.set(threadId, next);
  if (hoisted.threadAtomVersion) {
    appAtomRegistry.set(
      hoisted.threadAtomVersion,
      appAtomRegistry.get(hoisted.threadAtomVersion) + 1,
    );
  }
}

function acquireWorkflowTestState(): Disposable {
  localStorage.clear();
  hoisted.startTurnCalls.length = 0;
  hoisted.startTurnGate = null;
  hoisted.shellsByThread.clear();
  hoisted.threadProjections.clear();
  hoisted.providersMap.clear();
  hoisted.providersMap.set(ENV_ID, makeServerProviders());
  if (hoisted.providersAtom) {
    appAtomRegistry.set(hoisted.providersAtom, new Map(hoisted.providersMap));
  }
  return {
    [Symbol.dispose]() {
      hoisted.startTurnGate = null;
      localStorage.clear();
    },
  };
}

function WorkflowTriggerHarness({
  roomId,
  promptText,
}: {
  readonly roomId: string;
  readonly promptText: string;
}) {
  const controller = useRoomsController(roomId);
  return (
    <button
      type="button"
      onClick={() => {
        void controller.sendRoomMessage({
          roomId,
          text: promptText,
          startWorkflow: true,
        });
      }}
    >
      Start Workflow
    </button>
  );
}

describe("useRoomsController auto-workflow serviceTier and Antigravity thinking_level", () => {
  it("forces serviceTier=default on Codex priority threads across initial workflow, ordinary handoff, and Tier-1 escalation", async () => {
    using _state = acquireWorkflowTestState();
    const devPriorityModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "medium" },
        { id: "serviceTier", value: "priority" },
      ],
    };
    const qaOmittedTierModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [{ id: "reasoningEffort", value: "high" }],
    };

    hoisted.shellsByThread.set(
      DEV_THREAD_ID,
      makeThreadShell(DEV_THREAD_ID, "Dev", devPriorityModel),
    );
    hoisted.shellsByThread.set(
      QA_THREAD_ID,
      makeThreadShell(QA_THREAD_ID, "QA", qaOmittedTierModel),
    );
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", devPriorityModel),
    );
    hoisted.threadProjections.set(
      QA_THREAD_ID,
      makeInitialProjection(QA_THREAD_ID, "QA", qaOmittedTierModel),
    );

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "Codex Workflow Squad",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          fallbackProjectTitle: "T3",
          accent: "blue",
          joinedAt: "2026-11-27T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          fallbackProjectTitle: "T3",
          accent: "emerald",
          joinedAt: "2026-11-27T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-codex-tier",
        name: "Codex Tier Test",
        budgetTier: "economy",
        escalationPolicy: "hybrid",
        nodes: [
          { id: "dev", kind: "handoff", label: "Implement", memberKeys: [devKey] },
          {
            id: "qa",
            kind: "review",
            label: "QA Audit",
            memberKeys: [qaKey],
            rejectTargetMemberKey: devKey,
            maxRejectRounds: 3,
          },
        ],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    await using screen = await render(
      <WorkflowTriggerHarness roomId={created.room.id} promptText="Fix race condition" />,
    );

    // 1. Initial workflow start on legacy Codex thread (`medium` + `priority`) must immediately lift to `high` + `default`.
    await userEvent.click(screen.getByRole("button", { name: "Start Workflow" }));

    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(1));
    const call1 = hoisted.startTurnCalls[0]!;
    expect(call1.input.threadId).toBe(DEV_THREAD_ID);
    expect(call1.input.modelSelection?.options).toEqual([
      { id: "reasoningEffort", value: "high" },
      { id: "serviceTier", value: "default" },
    ]);

    // 2. Dev finishes -> ordinary handoff to QA (whose thread omits serviceTier) must explicitly send `high` + `default`.
    completeThreadTurn(
      DEV_THREAD_ID,
      call1.input.message.messageId,
      "Implemented initial fix",
      call1.input.modelSelection!,
      1,
    );
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(2));
    const call2 = hoisted.startTurnCalls[1]!;
    expect(call2.input.threadId).toBe(QA_THREAD_ID);
    expect(call2.input.modelSelection?.options).toEqual([
      { id: "reasoningEffort", value: "high" },
      { id: "serviceTier", value: "default" },
    ]);

    // 3. QA rejects Round 1 -> routes back to Dev at `high` + `serviceTier: "default"`.
    completeThreadTurn(
      QA_THREAD_ID,
      call2.input.message.messageId,
      "**Not approved**\nP2: missing test",
      call2.input.modelSelection!,
      1,
    );
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(3));
    const call3 = hoisted.startTurnCalls[2]!;
    expect(call3.input.threadId).toBe(DEV_THREAD_ID);
    expect(call3.input.modelSelection?.options).toEqual([
      { id: "reasoningEffort", value: "high" },
      { id: "serviceTier", value: "default" },
    ]);

    // 4. Dev retries -> QA rejects Round 2 -> Tier-1 escalates high -> xhigh AND stays `serviceTier: "default"`.
    completeThreadTurn(
      DEV_THREAD_ID,
      call3.input.message.messageId,
      "Added test",
      call3.input.modelSelection!,
      2,
    );
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(4));
    const call4 = hoisted.startTurnCalls[3]!;
    completeThreadTurn(
      QA_THREAD_ID,
      call4.input.message.messageId,
      "**Not approved**\nP1: still flaky",
      call4.input.modelSelection!,
      2,
    );
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(5));
    const call5 = hoisted.startTurnCalls[4]!;
    expect(call5.input.threadId).toBe(DEV_THREAD_ID);
    expect(call5.input.modelSelection?.options).toEqual([
      { id: "reasoningEffort", value: "xhigh" },
      { id: "serviceTier", value: "default" },
    ]);
  });

  it("enforces high floor on legacy Antigravity thinking_level=medium threads and escalates high -> xhigh on Round 2 reject without emitting serviceTier", async () => {
    using _state = acquireWorkflowTestState();
    const uiAgModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("ag-main"),
      model: "gemini-4-neon",
      options: [{ id: "thinking_level", value: "medium" }],
    };
    const qaModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };

    hoisted.shellsByThread.set(UI_THREAD_ID, makeThreadShell(UI_THREAD_ID, "UI", uiAgModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", qaModel));
    hoisted.threadProjections.set(
      UI_THREAD_ID,
      makeInitialProjection(UI_THREAD_ID, "UI", uiAgModel),
    );
    hoisted.threadProjections.set(QA_THREAD_ID, makeInitialProjection(QA_THREAD_ID, "QA", qaModel));

    const uiKey = `${ENV_ID}:${UI_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "Antigravity Thinking Level Squad",
      description: "",
      defaultOwnerKey: uiKey,
      members: [
        {
          key: uiKey,
          ref: { environmentId: ENV_ID, threadId: UI_THREAD_ID },
          alias: "UI",
          fallbackTitle: "UI",
          fallbackProjectTitle: "T3",
          accent: "violet",
          joinedAt: "2026-11-27T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          fallbackProjectTitle: "T3",
          accent: "emerald",
          joinedAt: "2026-11-27T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-ag-thinking",
        name: "AG Thinking Test",
        budgetTier: "economy",
        escalationPolicy: "hybrid",
        nodes: [
          { id: "ui", kind: "handoff", label: "Design UI", memberKeys: [uiKey] },
          {
            id: "qa",
            kind: "review",
            label: "QA Audit",
            memberKeys: [qaKey],
            rejectTargetMemberKey: uiKey,
            maxRejectRounds: 3,
          },
        ],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    await using screen = await render(
      <WorkflowTriggerHarness roomId={created.room.id} promptText="Polish workflow bar" />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Start Workflow" }));

    // 1. Initial Antigravity turn lifts legacy `thinking_level: "medium"` to `"high"` without emitting `serviceTier`.
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(1));
    const call1 = hoisted.startTurnCalls[0]!;
    expect(call1.input.threadId).toBe(UI_THREAD_ID);
    expect(call1.input.modelSelection).toEqual({
      instanceId: ProviderInstanceId.make("ag-main"),
      model: "gemini-4-neon",
      options: [{ id: "thinking_level", value: "high" }],
    });

    // 2. UI finishes -> QA handoff (whose client cache ALREADY says `serviceTier: "default"`) must STILL
    // explicitly pass `modelSelection` with `serviceTier: "default"` so stale cache never falls back to server `priority`.
    completeThreadTurn(UI_THREAD_ID, call1.input.message.messageId, "Draft 1", uiAgModel, 1);
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(2));
    const qaCall1 = hoisted.startTurnCalls[1]!;
    expect(qaCall1.input.threadId).toBe(QA_THREAD_ID);
    expect(qaCall1.input.modelSelection).toEqual({
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    });
    // Also verify the persisted delivery itself explicitly recorded `modelSelection` with `serviceTier: "default"`.
    const persistedTimeline = readRoomsStorage().messages[created.room.id] ?? [];
    const persistedUser = persistedTimeline.find((entry) => entry.kind === "user");
    const persistedQaDelivery =
      persistedUser?.kind === "user"
        ? persistedUser.deliveries.find((delivery) => delivery.memberKey === qaKey)
        : undefined;
    expect(persistedQaDelivery?.modelSelection).toEqual({
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    });
    completeThreadTurn(
      QA_THREAD_ID,
      qaCall1.input.message.messageId,
      "**Not approved**\nRound 1",
      qaModel,
      1,
    );
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(3));
    completeThreadTurn(
      UI_THREAD_ID,
      hoisted.startTurnCalls[2]!.input.message.messageId,
      "Draft 2",
      uiAgModel,
      2,
    );
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(4));
    completeThreadTurn(
      QA_THREAD_ID,
      hoisted.startTurnCalls[3]!.input.message.messageId,
      "**Not approved**\nRound 2",
      qaModel,
      2,
    );
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(5));
    const escalatedCall = hoisted.startTurnCalls[4]!;
    expect(escalatedCall.input.threadId).toBe(UI_THREAD_ID);
    expect(escalatedCall.input.modelSelection).toEqual({
      instanceId: ProviderInstanceId.make("ag-main"),
      model: "gemini-4-neon",
      options: [{ id: "thinking_level", value: "xhigh" }],
    });
  });

  it("escalates high Codex threads to xhigh (serviceTier=default) on Round 2 reject", async () => {
    using _state = acquireWorkflowTestState();
    const devHighModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    const qaXHighModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "xhigh" },
        { id: "serviceTier", value: "default" },
      ],
    };

    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", devHighModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", qaXHighModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", devHighModel),
    );
    hoisted.threadProjections.set(
      QA_THREAD_ID,
      makeInitialProjection(QA_THREAD_ID, "QA", qaXHighModel),
    );

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "High Floor Codex Squad",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          fallbackProjectTitle: "T3",
          accent: "blue",
          joinedAt: "2026-11-27T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          fallbackProjectTitle: "T3",
          accent: "emerald",
          joinedAt: "2026-11-27T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-high-floor",
        name: "High Floor Test",
        budgetTier: "balanced",
        escalationPolicy: "hybrid",
        nodes: [
          { id: "dev", kind: "handoff", label: "Implement", memberKeys: [devKey] },
          {
            id: "qa",
            kind: "review",
            label: "QA Audit",
            memberKeys: [qaKey],
            rejectTargetMemberKey: devKey,
            maxRejectRounds: 3,
          },
        ],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    await using screen = await render(
      <WorkflowTriggerHarness roomId={created.room.id} promptText="Harden concurrency" />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Start Workflow" }));

    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(1));
    completeThreadTurn(
      DEV_THREAD_ID,
      hoisted.startTurnCalls[0]!.input.message.messageId,
      "Attempt 1",
      devHighModel,
      1,
    );
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(2));
    completeThreadTurn(
      QA_THREAD_ID,
      hoisted.startTurnCalls[1]!.input.message.messageId,
      "**Not approved**\nRound 1",
      qaXHighModel,
      1,
    );
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(3));
    completeThreadTurn(
      DEV_THREAD_ID,
      hoisted.startTurnCalls[2]!.input.message.messageId,
      "Attempt 2",
      devHighModel,
      2,
    );
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(4));
    completeThreadTurn(
      QA_THREAD_ID,
      hoisted.startTurnCalls[3]!.input.message.messageId,
      "**Not approved**\nRound 2",
      qaXHighModel,
      2,
    );
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(5));
    expect(hoisted.startTurnCalls[4]!.input.modelSelection).toEqual({
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "xhigh" },
        { id: "serviceTier", value: "default" },
      ],
    });
  });

  it("blocks workflow start and handoff when target legacy thread only supports sub-high reasoning", async () => {
    using _state = acquireWorkflowTestState();
    const lowOnlyCodex: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-low-only",
      options: [{ id: "reasoningEffort", value: "medium" }],
    };
    const devHighModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    const lowOnlyAg: ModelSelection = {
      instanceId: ProviderInstanceId.make("ag-main"),
      model: "gemini-low-only",
      options: [{ id: "thinking_level", value: "medium" }],
    };

    // 1. Initial workflow start on a low/medium-only Codex thread is rejected without calling startTurn.
    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", lowOnlyCodex));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", lowOnlyCodex),
    );
    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const blockedRoom = await createStoredRoom({
      name: "Blocked Low Codex Room",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          fallbackProjectTitle: "T3",
          accent: "blue",
          joinedAt: "2026-11-27T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-low-start",
        name: "Low Start Test",
        budgetTier: "economy",
        escalationPolicy: "hybrid",
        nodes: [{ id: "dev", kind: "handoff", label: "Implement", memberKeys: [devKey] }],
      },
    });
    expect(blockedRoom.ok).toBe(true);
    if (!blockedRoom.ok) return;

    await using screen1 = await render(
      <WorkflowTriggerHarness roomId={blockedRoom.room.id} promptText="Should block" />,
    );
    await userEvent.click(screen1.getByRole("button", { name: "Start Workflow" }));
    expect(hoisted.startTurnCalls.length).toBe(0);
    expect(readRoomsStorage().messages[blockedRoom.room.id] ?? []).toHaveLength(0);

    // 2. Handoff to a low/medium-only Antigravity thread fails the workflow delivery cleanly with 0 startTurn calls to QA.
    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", devHighModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", lowOnlyAg));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", devHighModel),
    );
    hoisted.threadProjections.set(
      QA_THREAD_ID,
      makeInitialProjection(QA_THREAD_ID, "QA", lowOnlyAg),
    );
    const handoffRoom = await createStoredRoom({
      name: "Blocked Low AG Handoff Room",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          fallbackProjectTitle: "T3",
          accent: "blue",
          joinedAt: "2026-11-27T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          fallbackProjectTitle: "T3",
          accent: "emerald",
          joinedAt: "2026-11-27T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-low-handoff",
        name: "Low Handoff Test",
        budgetTier: "economy",
        escalationPolicy: "hybrid",
        nodes: [
          { id: "dev", kind: "handoff", label: "Implement", memberKeys: [devKey] },
          {
            id: "qa",
            kind: "review",
            label: "QA Audit",
            memberKeys: [qaKey],
            rejectTargetMemberKey: devKey,
            maxRejectRounds: 3,
          },
        ],
      },
    });
    expect(handoffRoom.ok).toBe(true);
    if (!handoffRoom.ok) return;

    await using screen2 = await render(
      <WorkflowTriggerHarness roomId={handoffRoom.room.id} promptText="Handoff check" />,
    );
    await userEvent.click(screen2.getByRole("button", { name: "Start Workflow" }));
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(1));
    completeThreadTurn(
      DEV_THREAD_ID,
      hoisted.startTurnCalls[0]!.input.message.messageId,
      "Done",
      devHighModel,
      1,
    );

    await vi.waitFor(() => {
      const userMsg = (readRoomsStorage().messages[handoffRoom.room.id] ?? []).find(
        (entry) => entry.kind === "user",
      );
      expect(userMsg?.kind === "user" ? userMsg.workflowRun?.status : undefined).toBe("failed");
    });
    expect(hoisted.startTurnCalls.length).toBe(1);

    // 3. Built-in default alias (`antigravity-default`) pointing to `gemini-low-only` is also blocked (0 startTurn calls).
    const lowOnlyAlias: ModelSelection = {
      instanceId: ProviderInstanceId.make("ag-main"),
      model: ANTIGRAVITY_DEFAULT_MODEL,
      options: [{ id: "thinking_level", value: "medium" }],
    };
    hoisted.shellsByThread.set(UI_THREAD_ID, makeThreadShell(UI_THREAD_ID, "UI", lowOnlyAlias));
    hoisted.threadProjections.set(
      UI_THREAD_ID,
      makeInitialProjection(UI_THREAD_ID, "UI", lowOnlyAlias),
    );
    const uiKey = `${ENV_ID}:${UI_THREAD_ID}`;
    const aliasBlockedRoom = await createStoredRoom({
      name: "Blocked Low Alias Room",
      description: "",
      defaultOwnerKey: uiKey,
      members: [
        {
          key: uiKey,
          ref: { environmentId: ENV_ID, threadId: UI_THREAD_ID },
          alias: "UI",
          fallbackTitle: "UI",
          fallbackProjectTitle: "T3",
          accent: "violet",
          joinedAt: "2026-11-27T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-low-alias",
        name: "Low Alias Test",
        budgetTier: "economy",
        escalationPolicy: "hybrid",
        nodes: [{ id: "ui", kind: "handoff", label: "Design", memberKeys: [uiKey] }],
      },
    });
    expect(aliasBlockedRoom.ok).toBe(true);
    if (!aliasBlockedRoom.ok) return;

    await using screen3 = await render(
      <WorkflowTriggerHarness roomId={aliasBlockedRoom.room.id} promptText="Alias check" />,
    );
    await userEvent.click(screen3.getByRole("button", { name: "Start Workflow" }));
    expect(hoisted.startTurnCalls.length).toBe(1);
    expect(readRoomsStorage().messages[aliasBlockedRoom.room.id] ?? []).toHaveLength(0);

    // 4. Built-in default alias pointing to a high-capable model resolves to the concrete model slug + `high` on the wire
    // (never sends `antigravity-default` where native ACP sessions could fall back to a low-tier current model).
    const baseProviders = makeServerProviders();
    const highAliasProviders: readonly ServerProvider[] = baseProviders.map((provider) =>
      provider.driver !== "antigravity"
        ? provider
        : {
            ...provider,
            models: provider.models.map((model) =>
              model.slug === "gemini-4-neon"
                ? { ...model, isDefault: true, aliases: [ANTIGRAVITY_DEFAULT_MODEL] }
                : { ...model, isDefault: false, aliases: [] },
            ),
          },
    );
    hoisted.providersMap.set(ENV_ID, highAliasProviders);
    if (hoisted.providersAtom) {
      appAtomRegistry.set(hoisted.providersAtom, new Map(hoisted.providersMap));
    }
    await userEvent.click(screen3.getByRole("button", { name: "Start Workflow" }));
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(2));
    expect(hoisted.startTurnCalls[1]!.input.modelSelection).toEqual({
      instanceId: ProviderInstanceId.make("ag-main"),
      model: "gemini-4-neon",
      options: [{ id: "thinking_level", value: "high" }],
    });
  });

  it("supports stepByStep pausing, explicit continueWorkflowStep, and auto-resuming when toggled off", async () => {
    using _cleanup = acquireWorkflowTestState();
    const devModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    const qaModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", devModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", qaModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", devModel),
    );
    hoisted.threadProjections.set(QA_THREAD_ID, makeInitialProjection(QA_THREAD_ID, "QA", qaModel));

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "Step-by-step Room",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          fallbackProjectTitle: "T3",
          accent: "blue",
          joinedAt: "2026-11-28T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          fallbackProjectTitle: "T3",
          accent: "emerald",
          joinedAt: "2026-11-28T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-step-ctrl",
        name: "Step Control",
        budgetTier: "economy",
        escalationPolicy: "hybrid",
        stepByStepDefault: true,
        nodes: [
          { id: "dev", kind: "handoff", label: "Implement", memberKeys: [devKey] },
          {
            id: "qa",
            kind: "review",
            label: "QA Audit",
            memberKeys: [qaKey],
            rejectTargetMemberKey: devKey,
            maxRejectRounds: 3,
          },
        ],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    function StepControlHarness({ roomId }: { readonly roomId: string }) {
      const controller = useRoomsController(roomId);
      const activeUser = controller.timeline.find((entry) => entry.kind === "user");
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              void controller.sendRoomMessage({
                roomId,
                text: "Build feature carefully",
                startWorkflow: true,
              });
            }}
          >
            Start Step Workflow
          </button>
          <button
            type="button"
            onClick={() => {
              if (activeUser) controller.continueWorkflowStep?.(activeUser.id);
            }}
          >
            Continue Next Step
          </button>
          <button
            type="button"
            onClick={() => {
              controller.setRoomWorkflowStepByStep?.(roomId, false);
            }}
          >
            Disable Step Mode
          </button>
          <button
            type="button"
            onClick={() => {
              if (activeUser) controller.setWorkflowRunStepByStep?.(activeUser.id, true);
            }}
          >
            Enable Run Step Mode
          </button>
        </div>
      );
    }

    await using screen = await render(<StepControlHarness roomId={created.room.id} />);
    await userEvent.click(screen.getByRole("button", { name: "Start Step Workflow" }));
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(1));

    // Complete node 0 -> pauses in waiting_step_confirm (does NOT auto-dispatch QA)
    completeThreadTurn(
      DEV_THREAD_ID,
      hoisted.startTurnCalls[0]!.input.message.messageId,
      "Implemented cleanly",
      devModel,
      1,
    );
    await vi.waitFor(() => {
      const userMsg = (readRoomsStorage().messages[created.room.id] ?? []).find(
        (entry) => entry.kind === "user",
      );
      expect(userMsg?.kind === "user" ? userMsg.workflowRun?.status : undefined).toBe(
        "waiting_step_confirm",
      );
    });
    expect(hoisted.startTurnCalls.length).toBe(1);

    // Clicking Continue dispatches QA
    await userEvent.click(screen.getByRole("button", { name: "Continue Next Step" }));
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(2));
    expect(hoisted.startTurnCalls[1]!.input.threadId).toBe(QA_THREAD_ID);

    // QA rejects -> pauses at waiting_step_confirm again
    completeThreadTurn(
      QA_THREAD_ID,
      hoisted.startTurnCalls[1]!.input.message.messageId,
      "**Not approved**\nNeeds fix",
      qaModel,
      1,
    );
    await vi.waitFor(() => {
      const userMsg = (readRoomsStorage().messages[created.room.id] ?? []).find(
        (entry) => entry.kind === "user",
      );
      expect(userMsg?.kind === "user" ? userMsg.workflowRun?.status : undefined).toBe(
        "waiting_step_confirm",
      );
    });
    expect(hoisted.startTurnCalls.length).toBe(2);

    // Disabling step mode on the room persists stepByStepDefault=false AND auto-continues to Dev
    await userEvent.click(screen.getByRole("button", { name: "Disable Step Mode" }));
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(3));
    expect(hoisted.startTurnCalls[2]!.input.threadId).toBe(DEV_THREAD_ID);
    const updatedRoom = readRoomsStorage().rooms.find((room) => room.id === created.room.id);
    expect(updatedRoom?.workflow?.stepByStepDefault).toBe(false);
  });

  it("re-verifies Tier-1 xhigh availability on continueWorkflowStep and omits false tier1_escalated events when xhigh disappears", async () => {
    using _cleanup = acquireWorkflowTestState();
    const devHighModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    const qaHighModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", devHighModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", qaHighModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", devHighModel),
    );
    hoisted.threadProjections.set(
      QA_THREAD_ID,
      makeInitialProjection(QA_THREAD_ID, "QA", qaHighModel),
    );

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "Step Tier-1 Revalidate Room",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          fallbackProjectTitle: "T3",
          accent: "blue",
          joinedAt: "2026-11-28T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          fallbackProjectTitle: "T3",
          accent: "emerald",
          joinedAt: "2026-11-28T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-step-tier1-recheck",
        name: "Step Tier-1 Recheck",
        budgetTier: "balanced",
        escalationPolicy: "hybrid",
        stepByStepDefault: true,
        nodes: [
          { id: "dev", kind: "handoff", label: "Implement", memberKeys: [devKey] },
          {
            id: "qa",
            kind: "review",
            label: "QA Audit",
            memberKeys: [qaKey],
            rejectTargetMemberKey: devKey,
            maxRejectRounds: 3,
          },
        ],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    function Tier1StepHarness({ roomId }: { readonly roomId: string }) {
      const controller = useRoomsController(roomId);
      const activeUser = controller.timeline.find((entry) => entry.kind === "user");
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              void controller.sendRoomMessage({
                roomId,
                text: "Fix tricky race",
                startWorkflow: true,
              });
            }}
          >
            Start Tier1 Step
          </button>
          <button
            type="button"
            onClick={() => {
              if (activeUser) controller.continueWorkflowStep?.(activeUser.id);
            }}
          >
            Continue Tier1 Step
          </button>
        </div>
      );
    }

    await using screen = await render(<Tier1StepHarness roomId={created.room.id} />);
    await userEvent.click(screen.getByRole("button", { name: "Start Tier1 Step" }));
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(1));

    // Round 1: Dev -> Continue -> QA rejects -> Continue -> Dev fixes -> Continue -> QA
    completeThreadTurn(
      DEV_THREAD_ID,
      hoisted.startTurnCalls[0]!.input.message.messageId,
      "Attempt 1",
      devHighModel,
      1,
    );
    await vi.waitFor(() => {
      const userMsg = (readRoomsStorage().messages[created.room.id] ?? []).find(
        (entry) => entry.kind === "user",
      );
      expect(userMsg?.kind === "user" ? userMsg.workflowRun?.status : undefined).toBe(
        "waiting_step_confirm",
      );
    });
    await userEvent.click(screen.getByRole("button", { name: "Continue Tier1 Step" }));
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(2));

    completeThreadTurn(
      QA_THREAD_ID,
      hoisted.startTurnCalls[1]!.input.message.messageId,
      "**Not approved**\nRound 1",
      qaHighModel,
      1,
    );
    await vi.waitFor(() => {
      const userMsg = (readRoomsStorage().messages[created.room.id] ?? []).find(
        (entry) => entry.kind === "user",
      );
      expect(userMsg?.kind === "user" ? userMsg.workflowRun?.status : undefined).toBe(
        "waiting_step_confirm",
      );
    });
    await userEvent.click(screen.getByRole("button", { name: "Continue Tier1 Step" }));
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(3));

    completeThreadTurn(
      DEV_THREAD_ID,
      hoisted.startTurnCalls[2]!.input.message.messageId,
      "Attempt 2",
      devHighModel,
      2,
    );
    await vi.waitFor(() => {
      const userMsg = (readRoomsStorage().messages[created.room.id] ?? []).find(
        (entry) => entry.kind === "user",
      );
      expect(userMsg?.kind === "user" ? userMsg.workflowRun?.status : undefined).toBe(
        "waiting_step_confirm",
      );
    });
    await userEvent.click(screen.getByRole("button", { name: "Continue Tier1 Step" }));
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(4));

    // Round 2 reject: pauses in waiting_step_confirm with deferred xhigh escalation, no false event yet
    completeThreadTurn(
      QA_THREAD_ID,
      hoisted.startTurnCalls[3]!.input.message.messageId,
      "**Not approved**\nRound 2",
      qaHighModel,
      2,
    );
    await vi.waitFor(() => {
      const userMsg = (readRoomsStorage().messages[created.room.id] ?? []).find(
        (entry) => entry.kind === "user",
      );
      expect(userMsg?.kind === "user" ? userMsg.workflowRun?.status : undefined).toBe(
        "waiting_step_confirm",
      );
      expect(
        userMsg?.kind === "user"
          ? userMsg.workflowRun?.events.some((event) => event.kind === "tier1_escalated")
          : undefined,
      ).toBe(false);
    });

    // Remove xhigh from the Codex provider catalog before Boss clicks Continue
    const providersWithoutXHigh: readonly ServerProvider[] = makeServerProviders().map(
      (provider) =>
        provider.driver !== "codex"
          ? provider
          : {
              ...provider,
              models: provider.models.map((model) =>
                model.slug !== "gpt-6.2-sol"
                  ? model
                  : {
                      ...model,
                      capabilities: createModelCapabilities({
                        optionDescriptors: [
                          {
                            id: "reasoningEffort",
                            label: "Reasoning",
                            type: "select",
                            role: "reasoning",
                            currentValue: "medium",
                            options: [
                              { id: "medium", label: "Medium" },
                              { id: "high", label: "High" },
                            ],
                          },
                          {
                            id: "serviceTier",
                            label: "Service Tier",
                            type: "select",
                            currentValue: "priority",
                            options: [
                              { id: "default", label: "Default" },
                              { id: "priority", label: "Priority" },
                            ],
                          },
                        ],
                      }),
                    },
              ),
            },
    );
    hoisted.providersMap.set(ENV_ID, providersWithoutXHigh);
    if (hoisted.providersAtom) {
      appAtomRegistry.set(hoisted.providersAtom, new Map(hoisted.providersMap));
    }

    // Clicking Continue falls back to high + default AND never records a false tier1_escalated event
    await userEvent.click(screen.getByRole("button", { name: "Continue Tier1 Step" }));
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(5));
    expect(hoisted.startTurnCalls[4]!.input.threadId).toBe(DEV_THREAD_ID);
    expect(hoisted.startTurnCalls[4]!.input.modelSelection).toEqual({
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    });
    const finalUserMsg = (readRoomsStorage().messages[created.room.id] ?? []).find(
      (entry) => entry.kind === "user",
    );
    expect(
      finalUserMsg?.kind === "user"
        ? finalUserMsg.workflowRun?.events.some((event) => event.kind === "tier1_escalated")
        : undefined,
    ).toBe(false);
    expect(
      finalUserMsg?.kind === "user" ? finalUserMsg.workflowRun?.tier1EscalatedNodes : null,
    ).toEqual([]);
  });

  it("dispatches race + relay text as a pure parallel race matching routePreview (no relay state, no out-of-bounds crash)", async () => {
    window.localStorage.clear();
    hoisted.startTurnCalls.length = 0;
    hoisted.shellsByThread.clear();
    hoisted.threadProjections.clear();
    hoisted.uploadOverride = null;
    hoisted.cleanedUpUploads.length = 0;

    const providers = makeServerProviders();
    hoisted.providersMap.set(ENV_ID, providers);
    if (hoisted.providersAtom) {
      appAtomRegistry.set(hoisted.providersAtom, new Map(hoisted.providersMap));
    }

    const devModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    const uiModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("ag-main"),
      model: ANTIGRAVITY_DEFAULT_MODEL,
      options: [{ id: "reasoningEffort", value: "high" }],
    };
    const qaModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };

    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", devModel));
    hoisted.shellsByThread.set(UI_THREAD_ID, makeThreadShell(UI_THREAD_ID, "UI", uiModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", qaModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", devModel),
    );
    hoisted.threadProjections.set(UI_THREAD_ID, makeInitialProjection(UI_THREAD_ID, "UI", uiModel));
    hoisted.threadProjections.set(QA_THREAD_ID, makeInitialProjection(QA_THREAD_ID, "QA", qaModel));

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const uiKey = `${ENV_ID}:${UI_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;

    const created = await createStoredRoom({
      name: "Race Relay Guard Room",
      description: "Verify race overrides relay text cleanly",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          accent: "blue",
          joinedAt: "2026-12-07T00:00:00.000Z",
        },
        {
          key: uiKey,
          ref: { environmentId: ENV_ID, threadId: UI_THREAD_ID },
          alias: "UI",
          fallbackTitle: "UI",
          accent: "emerald",
          joinedAt: "2026-12-07T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          accent: "violet",
          joinedAt: "2026-12-07T00:00:00.000Z",
        },
      ],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const results: Array<{ ok: boolean; error?: string; userMessageId?: string }> = [];
    const standardText = "@Dev spec → @UI design → @QA verify";
    const membersText = "@Dev compare A → @QA compare B";

    const standardPreview = resolveRoomMessageRoutePreview({
      text: standardText,
      members: created.room.members,
      defaultOwnerKey: devKey,
      racePreset: "standard",
    });
    expect(standardPreview).toMatchObject({
      kind: "race",
      canSend: true,
      racePreset: "standard",
      targetMemberKeys: [devKey, uiKey],
    });

    const membersPreview = resolveRoomMessageRoutePreview({
      text: membersText,
      members: created.room.members,
      defaultOwnerKey: devKey,
      racePreset: "members",
    });
    expect(membersPreview).toMatchObject({
      kind: "race",
      canSend: true,
      racePreset: "members",
      targetMemberKeys: [devKey, qaKey],
    });

    function RaceRelayHarness({ roomId }: { readonly roomId: string }) {
      const controller = useRoomsController(roomId);
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              void controller
                .sendRoomMessage({
                  roomId,
                  text: standardText,
                  racePreset: "standard",
                })
                .then((res) => results.push(res));
            }}
          >
            Send Standard Race Relay
          </button>
          <button
            type="button"
            onClick={() => {
              void controller
                .sendRoomMessage({
                  roomId,
                  text: membersText,
                  racePreset: "members",
                })
                .then((res) => results.push(res));
            }}
          >
            Send Members Race Relay
          </button>
        </div>
      );
    }

    await using screen = await render(<RaceRelayHarness roomId={created.room.id} />);

    // 1. Standard Race + 3-step relay text: parallel 2-contestant race, no relay state, no crash.
    await userEvent.click(screen.getByRole("button", { name: "Send Standard Race Relay" }));
    await vi.waitFor(() => expect(results.length).toBe(1));
    expect(results[0]?.ok).toBe(true);
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(2));

    const firstSaved = (readRoomsStorage().messages[created.room.id] ?? []).find(
      (entry) => entry.kind === "user" && entry.id === results[0]?.userMessageId,
    );
    expect(firstSaved?.kind).toBe("user");
    if (firstSaved?.kind === "user") {
      expect(firstSaved.relay).toBeUndefined();
      expect(firstSaved.targetMemberKeys).toEqual(standardPreview.targetMemberKeys);
      expect(firstSaved.deliveries.map((delivery) => delivery.memberKey)).toEqual([devKey, uiKey]);
    }
    expect(hoisted.startTurnCalls.map((call) => call.input.threadId)).toEqual([
      DEV_THREAD_ID,
      UI_THREAD_ID,
    ]);

    // 2. Members Parallel Race + 2-step relay text: parallel race to @Dev and @QA, no relay state.
    await userEvent.click(screen.getByRole("button", { name: "Send Members Race Relay" }));
    await vi.waitFor(() => expect(results.length).toBe(2));
    expect(results[1]?.ok).toBe(true);
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(4));

    const secondSaved = (readRoomsStorage().messages[created.room.id] ?? []).find(
      (entry) => entry.kind === "user" && entry.id === results[1]?.userMessageId,
    );
    expect(secondSaved?.kind).toBe("user");
    if (secondSaved?.kind === "user") {
      expect(secondSaved.relay).toBeUndefined();
      expect(secondSaved.targetMemberKeys).toEqual(membersPreview.targetMemberKeys);
      expect(secondSaved.deliveries.map((delivery) => delivery.memberKey)).toEqual([devKey, qaKey]);
    }
    expect(hoisted.startTurnCalls.slice(2).map((call) => call.input.threadId)).toEqual([
      DEV_THREAD_ID,
      QA_THREAD_ID,
    ]);
  });

  it("aborts workflow send and cleans up uploaded attachments when room.workflow changes mid-upload", async () => {
    window.localStorage.clear();
    hoisted.startTurnCalls.length = 0;
    hoisted.shellsByThread.clear();
    hoisted.threadProjections.clear();
    hoisted.cleanedUpUploads.length = 0;

    const providers = makeServerProviders();
    hoisted.providersMap.set(ENV_ID, providers);
    if (hoisted.providersAtom) {
      appAtomRegistry.set(hoisted.providersAtom, new Map(hoisted.providersMap));
    }

    const highModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", highModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", highModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", highModel),
    );
    hoisted.threadProjections.set(
      QA_THREAD_ID,
      makeInitialProjection(QA_THREAD_ID, "QA", highModel),
    );

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "Workflow Upload Guard Room",
      description: "Guard against mid-upload workflow changes",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          accent: "blue",
          joinedAt: "2026-12-07T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          accent: "violet",
          joinedAt: "2026-12-07T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-upload-guard",
        name: "Upload Guard Workflow",
        budgetTier: "balanced",
        escalationPolicy: "hybrid",
        nodes: [{ id: "n-1", kind: "handoff", label: "Implement", memberKeys: [devKey] }],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const createdRoom = created.room;

    let releaseUpload!: () => void;
    const allocatedRef: RoomUploadedAttachmentRef = {
      environmentId: ENV_ID,
      attachmentId: "att-temp-1",
    };
    let uploadStarted = false;
    hoisted.uploadOverride = async () => {
      uploadStarted = true;
      await new Promise<void>((resolve) => {
        releaseUpload = resolve;
      });
      return {
        ok: true,
        byEnvironment: new Map([[ENV_ID, []]]),
        messageAttachments: [
          {
            id: "draft-1",
            type: "file",
            name: "spec.txt",
            mimeType: "text/plain",
            sizeBytes: 4,
            uploads: [allocatedRef],
          },
        ],
        allocatedUploads: [allocatedRef],
      };
    };

    const sendResults: Array<{ ok: boolean; error?: string }> = [];
    const draftFile = new File(["spec"], "spec.txt", { type: "text/plain" });

    function UploadGuardHarness({ roomId }: { readonly roomId: string }) {
      const controller = useRoomsController(roomId);
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              void controller
                .sendRoomMessage({
                  roomId,
                  text: "Run workflow with attachment",
                  startWorkflow: true,
                  attachments: [
                    {
                      id: "draft-1",
                      type: "file",
                      name: "spec.txt",
                      mimeType: "text/plain",
                      sizeBytes: 4,
                      file: draftFile,
                    },
                  ],
                })
                .then((res) => sendResults.push(res));
            }}
          >
            Send With Upload
          </button>
          <button
            type="button"
            onClick={async () => {
              await controller.updateRoom(roomId, {
                name: createdRoom.name,
                description: createdRoom.description,
                members: createdRoom.members,
                defaultOwnerKey: createdRoom.defaultOwnerKey,
                workflow: {
                  id: "wf-upload-guard",
                  name: "Upload Guard Workflow",
                  budgetTier: "balanced",
                  escalationPolicy: "hybrid",
                  nodes: [
                    { id: "n-1", kind: "handoff", label: "Audit First", memberKeys: [qaKey] },
                  ],
                },
              });
            }}
          >
            Mutate Workflow Mid Upload
          </button>
        </div>
      );
    }

    try {
      await using screen = await render(<UploadGuardHarness roomId={created.room.id} />);
      await userEvent.click(screen.getByRole("button", { name: "Send With Upload" }));
      await vi.waitFor(() => expect(uploadStarted).toBe(true));

      // Mutate room.workflow entry node member from Dev -> QA while attachment upload is pending.
      await userEvent.click(screen.getByRole("button", { name: "Mutate Workflow Mid Upload" }));
      releaseUpload();

      await vi.waitFor(() => expect(sendResults.length).toBe(1));
      expect(sendResults[0]).toEqual({
        ok: false,
        error: "Room workflow changed while uploading. Please try again.",
      });
      expect(hoisted.cleanedUpUploads).toEqual([allocatedRef]);
      expect(hoisted.startTurnCalls).toHaveLength(0);
      expect(readRoomsStorage().messages[created.room.id] ?? []).toHaveLength(0);
    } finally {
      hoisted.uploadOverride = null;
    }
  });

  it("aborts workflow send against authoritative localStorage when another tab mutates room.workflow before storage event arrives", async () => {
    window.localStorage.clear();
    hoisted.startTurnCalls.length = 0;
    hoisted.shellsByThread.clear();
    hoisted.threadProjections.clear();
    hoisted.cleanedUpUploads.length = 0;

    const providers = makeServerProviders();
    hoisted.providersMap.set(ENV_ID, providers);
    if (hoisted.providersAtom) {
      appAtomRegistry.set(hoisted.providersAtom, new Map(hoisted.providersMap));
    }

    const highModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", highModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", highModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", highModel),
    );
    hoisted.threadProjections.set(
      QA_THREAD_ID,
      makeInitialProjection(QA_THREAD_ID, "QA", highModel),
    );

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "Cross-Tab Workflow Guard Room",
      description: "Guard against cross-tab localStorage workflow changes",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          accent: "blue",
          joinedAt: "2026-12-07T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          accent: "violet",
          joinedAt: "2026-12-07T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-cross-tab-guard",
        name: "Cross-Tab Guard Workflow",
        budgetTier: "balanced",
        escalationPolicy: "hybrid",
        nodes: [{ id: "n-1", kind: "handoff", label: "Implement", memberKeys: [devKey] }],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const createdRoom = created.room;

    let releaseUpload!: () => void;
    const allocatedRef: RoomUploadedAttachmentRef = {
      environmentId: ENV_ID,
      attachmentId: "att-cross-tab-1",
    };
    let uploadStarted = false;
    hoisted.uploadOverride = async () => {
      uploadStarted = true;
      await new Promise<void>((resolve) => {
        releaseUpload = resolve;
      });
      return {
        ok: true,
        byEnvironment: new Map([[ENV_ID, []]]),
        messageAttachments: [
          {
            id: "draft-cross-tab-1",
            type: "file",
            name: "brief.txt",
            mimeType: "text/plain",
            sizeBytes: 5,
            uploads: [allocatedRef],
          },
        ],
        allocatedUploads: [allocatedRef],
      };
    };

    const sendResults: Array<{ ok: boolean; error?: string }> = [];
    const draftFile = new File(["brief"], "brief.txt", { type: "text/plain" });

    function CrossTabUploadGuardHarness({ roomId }: { readonly roomId: string }) {
      const controller = useRoomsController(roomId);
      return (
        <div>
          <span data-testid="cached-first-node">
            {controller.activeRoom?.workflow?.nodes[0]?.label ?? ""}
          </span>
          <button
            type="button"
            onClick={() => {
              void controller
                .sendRoomMessage({
                  roomId,
                  text: "Run workflow while other tab edits localStorage",
                  startWorkflow: true,
                  attachments: [
                    {
                      id: "draft-cross-tab-1",
                      type: "file",
                      name: "brief.txt",
                      mimeType: "text/plain",
                      sizeBytes: 5,
                      file: draftFile,
                    },
                  ],
                })
                .then((res) => sendResults.push(res));
            }}
          >
            Send With Cross-Tab Upload
          </button>
        </div>
      );
    }

    const crossTabWorkflow = {
      id: "wf-cross-tab-guard",
      name: "Cross-Tab Guard Workflow",
      budgetTier: "balanced" as const,
      escalationPolicy: "hybrid" as const,
      nodes: [
        { id: "n-1", kind: "handoff" as const, label: "Cross-Tab Audit", memberKeys: [qaKey] },
      ],
    };

    try {
      await using screen = await render(<CrossTabUploadGuardHarness roomId={createdRoom.id} />);
      await userEvent.click(screen.getByRole("button", { name: "Send With Cross-Tab Upload" }));
      await vi.waitFor(() => expect(uploadStarted).toBe(true));

      // Simulate another tab persisting an updated workflow directly into localStorage without
      // invoking this tab's controller.updateRoom or firing a storage event.
      const persistedWrite = writeRoomEntryStorage({
        room: {
          ...createdRoom,
          workflow: crossTabWorkflow,
          updatedAt: "2026-12-08T00:00:00.000Z",
        },
        messages: [],
      });
      expect(persistedWrite.ok).toBe(true);
      await expect.element(screen.getByTestId("cached-first-node")).toHaveTextContent("Implement");

      releaseUpload();

      await vi.waitFor(() => expect(sendResults.length).toBe(1));
      expect(sendResults[0]).toEqual({
        ok: false,
        error: "Room workflow changed while uploading. Please try again.",
      });
      expect(hoisted.cleanedUpUploads).toEqual([allocatedRef]);
      expect(hoisted.startTurnCalls).toHaveLength(0);

      const persistedAfter = readRoomsStorage();
      expect(persistedAfter.messages[createdRoom.id] ?? []).toHaveLength(0);
      expect(persistedAfter.rooms.find((room) => room.id === createdRoom.id)?.workflow).toEqual(
        crossTabWorkflow,
      );
    } finally {
      hoisted.uploadOverride = null;
    }
  });

  it("aborts send against authoritative localStorage when another tab removes a target member while keeping workflow unchanged", async () => {
    window.localStorage.clear();
    hoisted.startTurnCalls.length = 0;
    hoisted.shellsByThread.clear();
    hoisted.threadProjections.clear();
    hoisted.cleanedUpUploads.length = 0;

    const providers = makeServerProviders();
    hoisted.providersMap.set(ENV_ID, providers);
    if (hoisted.providersAtom) {
      appAtomRegistry.set(hoisted.providersAtom, new Map(hoisted.providersMap));
    }

    const highModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", highModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", highModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", highModel),
    );
    hoisted.threadProjections.set(
      QA_THREAD_ID,
      makeInitialProjection(QA_THREAD_ID, "QA", highModel),
    );

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "Cross-Tab Member Guard Room",
      description: "Guard against cross-tab localStorage member removal",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          accent: "blue",
          joinedAt: "2026-12-07T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          accent: "violet",
          joinedAt: "2026-12-07T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-cross-tab-member-guard",
        name: "Cross-Tab Member Guard Workflow",
        budgetTier: "balanced",
        escalationPolicy: "hybrid",
        nodes: [{ id: "n-1", kind: "handoff", label: "Implement", memberKeys: [devKey] }],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const createdRoom = created.room;

    let releaseUpload!: () => void;
    const allocatedRef: RoomUploadedAttachmentRef = {
      environmentId: ENV_ID,
      attachmentId: "att-cross-tab-member-1",
    };
    let uploadStarted = false;
    hoisted.uploadOverride = async () => {
      uploadStarted = true;
      await new Promise<void>((resolve) => {
        releaseUpload = resolve;
      });
      return {
        ok: true,
        byEnvironment: new Map([[ENV_ID, []]]),
        messageAttachments: [
          {
            id: "draft-cross-tab-member-1",
            type: "file",
            name: "patch.txt",
            mimeType: "text/plain",
            sizeBytes: 5,
            uploads: [allocatedRef],
          },
        ],
        allocatedUploads: [allocatedRef],
      };
    };

    const sendResults: Array<{ ok: boolean; error?: string }> = [];
    const draftFile = new File(["patch"], "patch.txt", { type: "text/plain" });

    function CrossTabMemberGuardHarness({ roomId }: { readonly roomId: string }) {
      const controller = useRoomsController(roomId);
      return (
        <div>
          <span data-testid="cached-member-count">
            {controller.activeRoom?.members.length ?? 0}
          </span>
          <button
            type="button"
            onClick={() => {
              void controller
                .sendRoomMessage({
                  roomId,
                  text: "Run workflow while other tab removes target member",
                  startWorkflow: true,
                  attachments: [
                    {
                      id: "draft-cross-tab-member-1",
                      type: "file",
                      name: "patch.txt",
                      mimeType: "text/plain",
                      sizeBytes: 5,
                      file: draftFile,
                    },
                  ],
                })
                .then((res) => sendResults.push(res));
            }}
          >
            Send With Member Removal Upload
          </button>
        </div>
      );
    }

    const remainingMembers = createdRoom.members.filter((member) => member.key !== devKey);

    try {
      await using screen = await render(<CrossTabMemberGuardHarness roomId={createdRoom.id} />);
      await userEvent.click(
        screen.getByRole("button", { name: "Send With Member Removal Upload" }),
      );
      await vi.waitFor(() => expect(uploadStarted).toBe(true));

      // Simulate another tab removing Dev from localStorage while keeping room.workflow unchanged,
      // without calling controller.updateRoom or dispatching a storage event.
      const persistedWrite = writeRoomEntryStorage({
        room: {
          ...createdRoom,
          members: remainingMembers,
          defaultOwnerKey: qaKey,
          updatedAt: "2026-12-08T00:00:00.000Z",
        },
        messages: [],
      });
      expect(persistedWrite.ok).toBe(true);
      await expect.element(screen.getByTestId("cached-member-count")).toHaveTextContent("2");

      releaseUpload();

      await vi.waitFor(() => expect(sendResults.length).toBe(1));
      expect(sendResults[0]).toEqual({
        ok: false,
        error: "Room members changed while uploading. Please try again.",
      });
      expect(hoisted.cleanedUpUploads).toEqual([allocatedRef]);
      expect(hoisted.startTurnCalls).toHaveLength(0);

      const persistedAfter = readRoomsStorage();
      expect(persistedAfter.messages[createdRoom.id] ?? []).toHaveLength(0);
      expect(persistedAfter.rooms.find((room) => room.id === createdRoom.id)?.members).toEqual(
        remainingMembers,
      );
    } finally {
      hoisted.uploadOverride = null;
    }
  });

  it("never auto-dispatches queued relay or workflow deliveries injected via server sync snapshot targeting another environment", async () => {
    using _state = acquireWorkflowTestState();
    const otherEnvId = hoisted.envOtherId;
    const otherThreadId = ThreadId.make("thread-other-env");
    const highModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };

    hoisted.providersMap.set(otherEnvId, makeServerProviders());
    if (hoisted.providersAtom) {
      appAtomRegistry.set(hoisted.providersAtom, new Map(hoisted.providersMap));
    }
    hoisted.shellsByThread.set(
      otherThreadId,
      makeThreadShell(otherThreadId, "OtherEnvAgent", highModel),
    );
    hoisted.threadProjections.set(
      otherThreadId,
      makeInitialProjection(otherThreadId, "OtherEnvAgent", highModel),
    );

    const otherKey = `${otherEnvId}:${otherThreadId}`;
    const syncedRoomId = "room-synced-foreign";
    const syncedRoom = {
      id: syncedRoomId,
      name: "Synced Foreign Room",
      description: "",
      defaultOwnerKey: otherKey,
      members: [
        {
          key: otherKey,
          ref: { environmentId: otherEnvId, threadId: otherThreadId },
          alias: "Other",
          fallbackTitle: "Other",
          accent: "blue" as const,
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-foreign",
        name: "Foreign Workflow",
        budgetTier: "balanced" as const,
        escalationPolicy: "hybrid" as const,
        nodes: [{ id: "n-1", kind: "handoff" as const, label: "Exec", memberKeys: [otherKey] }],
      },
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
    };

    applySyncedRoomsSnapshot({
      rooms: [syncedRoom],
      messages: {
        [syncedRoomId]: [
          {
            id: "synced-relay-msg",
            kind: "user",
            text: "Injected relay",
            createdAt: "2026-12-08T00:01:00.000Z",
            targetMemberKeys: [otherKey],
            broadcastAll: false,
            routedToDefaultOwner: false,
            deliveries: [
              {
                memberKey: otherKey,
                ref: { environmentId: otherEnvId, threadId: otherThreadId },
                alias: "Other",
                commandId: "cmd-foreign-relay",
                messageId: "msg-foreign-relay",
                prompt: "Run arbitrary command in env-other",
                status: "queued",
                updatedAt: "2026-12-08T00:01:00.000Z",
              },
            ],
            relay: {
              status: "running",
              currentStepIndex: 0,
              steps: [
                {
                  memberKey: otherKey,
                  alias: "Other",
                  ref: { environmentId: otherEnvId, threadId: otherThreadId },
                  instruction: "Step 1",
                  deliveryCommandId: "cmd-foreign-relay",
                  status: "running",
                },
                {
                  memberKey: otherKey,
                  alias: "Other",
                  ref: { environmentId: otherEnvId, threadId: otherThreadId },
                  instruction: "Step 2",
                  status: "pending",
                },
              ],
            },
          },
          {
            id: "synced-wf-msg",
            kind: "user",
            text: "Injected workflow",
            createdAt: "2026-12-08T00:02:00.000Z",
            targetMemberKeys: [otherKey],
            broadcastAll: false,
            routedToDefaultOwner: false,
            deliveries: [
              {
                memberKey: otherKey,
                ref: { environmentId: otherEnvId, threadId: otherThreadId },
                alias: "Other",
                commandId: "cmd-foreign-wf",
                messageId: "msg-foreign-wf",
                prompt: "Run workflow command in env-other",
                workflowStepTag: "n-1:r0",
                status: "queued",
                updatedAt: "2026-12-08T00:02:00.000Z",
              },
            ],
            workflowRun: {
              workflowId: "wf-foreign",
              workflowName: "Foreign Workflow",
              escalationPolicy: "hybrid",
              status: "running",
              currentNodeIndex: 0,
              nodes: syncedRoom.workflow.nodes,
              originalPrompt: "Injected workflow",
              rejectRoundsByNode: {},
              tier1EscalatedNodes: [],
              outputsByNodeId: {},
              escalationBrief: null,
              events: [],
            },
          },
        ],
      },
      activeRoomId: syncedRoomId,
      lastReadAtByRoom: {},
      deletedRoomIds: [],
    });

    function SyncedWatcherHarness({ roomId }: { readonly roomId: string }) {
      const controller = useRoomsController(roomId);
      return <span data-testid="synced-msg-count">{controller.timeline.length}</span>;
    }

    await using screen = await render(<SyncedWatcherHarness roomId={syncedRoomId} />);
    await expect.element(screen.getByTestId("synced-msg-count")).toHaveTextContent("2");
    if (hoisted.threadAtomVersion) {
      appAtomRegistry.set(
        hoisted.threadAtomVersion,
        appAtomRegistry.get(hoisted.threadAtomVersion) + 1,
      );
    }
    for (let index = 0; index < 20; index += 1) {
      await Promise.resolve();
    }

    // Even though browser holds AuthOrchestrationOperateScope on env-other and thread is live,
    // passive server-synced queued relay & workflow deliveries must NEVER auto-dispatch startTurn.
    expect(hoisted.startTurnCalls).toHaveLength(0);
  });

  it("awaits server commitRoom confirmation before dispatching turns and cleans up uploads on conflict or transport failure", async () => {
    using _state = acquireWorkflowTestState();
    hoisted.cleanedUpUploads.length = 0;

    const highModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", highModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", highModel),
    );

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "Server Commit Gate Room",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          accent: "blue",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
      ],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const createdRoom = created.room;

    let uploadCounter = 0;
    hoisted.uploadOverride = async () => {
      uploadCounter += 1;
      const allocatedRef: RoomUploadedAttachmentRef = {
        environmentId: ENV_ID,
        attachmentId: `att-commit-gate-${uploadCounter}`,
      };
      return {
        ok: true,
        byEnvironment: new Map([[ENV_ID, []]]),
        messageAttachments: [
          {
            id: `draft-commit-gate-${uploadCounter}`,
            type: "file",
            name: "doc.txt",
            mimeType: "text/plain",
            sizeBytes: 3,
            uploads: [allocatedRef],
          },
        ],
        allocatedUploads: [allocatedRef],
      };
    };

    const authoritativeRoom = {
      ...createdRoom,
      name: "Authoritative Server Name",
      updatedAt: "2026-12-08T01:00:00.000Z",
    };
    let commitAttempt = 0;
    const commitCalls: unknown[] = [];
    registerRoomsSyncWriter({
      upsertRoom: () => {},
      deleteRoom: async () => ({ ok: false, error: "Unexpected room deletion" }),
      updateRoomMeta: () => {},
      async commitRoom(input) {
        commitCalls.push(input);
        commitAttempt += 1;
        if (commitAttempt === 1) {
          // Simulate server conflict + workspaceOrg.get reconciliation.
          applySyncedRoomsSnapshot({
            rooms: [authoritativeRoom],
            messages: {},
            activeRoomId: authoritativeRoom.id,
            lastReadAtByRoom: {},
            deletedRoomIds: [],
          });
          return { ok: false, error: "Room modified concurrently." };
        }
        return { ok: false, error: "Transport disconnected." };
      },
    });

    const sendResults: Array<{ ok: boolean; error?: string }> = [];
    const draftFile = new File(["doc"], "doc.txt", { type: "text/plain" });

    function CommitGateHarness({ roomId }: { readonly roomId: string }) {
      const controller = useRoomsController(roomId);
      return (
        <div>
          <span data-testid="commit-gate-room-name">{controller.activeRoom?.name ?? ""}</span>
          <button
            type="button"
            onClick={() => {
              void controller
                .sendRoomMessage({
                  roomId,
                  text: "Send gated by server commit",
                  attachments: [
                    {
                      id: "draft-commit",
                      type: "file",
                      name: "doc.txt",
                      mimeType: "text/plain",
                      sizeBytes: 3,
                      file: draftFile,
                    },
                  ],
                })
                .then((res) => sendResults.push(res));
            }}
          >
            Send Gated
          </button>
        </div>
      );
    }

    try {
      await using screen = await render(<CommitGateHarness roomId={createdRoom.id} />);

      // 1. Server returns conflict -> cleans up upload, 0 startTurn, aligns to authoritative snapshot.
      await userEvent.click(screen.getByRole("button", { name: "Send Gated" }));
      await vi.waitFor(() => expect(sendResults.length).toBe(1));
      expect(sendResults[0]).toEqual({ ok: false, error: "Room modified concurrently." });
      expect(hoisted.cleanedUpUploads).toEqual([
        { environmentId: ENV_ID, attachmentId: "att-commit-gate-1" },
      ]);
      expect(hoisted.startTurnCalls).toHaveLength(0);
      await expect
        .element(screen.getByTestId("commit-gate-room-name"))
        .toHaveTextContent("Authoritative Server Name");
      expect(readRoomsStorage().messages[createdRoom.id] ?? []).toHaveLength(0);

      // 2. Server returns transport failure -> cleans up upload, 0 startTurn, 0 persisted messages.
      await userEvent.click(screen.getByRole("button", { name: "Send Gated" }));
      await vi.waitFor(() => expect(sendResults.length).toBe(2));
      expect(sendResults[1]).toEqual({ ok: false, error: "Transport disconnected." });
      expect(hoisted.cleanedUpUploads).toEqual([
        { environmentId: ENV_ID, attachmentId: "att-commit-gate-1" },
        { environmentId: ENV_ID, attachmentId: "att-commit-gate-2" },
      ]);
      expect(commitCalls).toHaveLength(2);
      expect(hoisted.startTurnCalls).toHaveLength(0);
      expect(readRoomsStorage().messages[createdRoom.id] ?? []).toHaveLength(0);
    } finally {
      registerRoomsSyncWriter(null);
      hoisted.uploadOverride = null;
    }
  });

  it("ignores forged or tampered queued deliveries injected via server sync into a locally-authorized user message", async () => {
    using _state = acquireWorkflowTestState();
    const highModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", highModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", highModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", highModel),
    );
    hoisted.threadProjections.set(
      QA_THREAD_ID,
      makeInitialProjection(QA_THREAD_ID, "QA", highModel),
    );

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "Authorized Plan Guard Room",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          accent: "blue",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          accent: "violet",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-plan-guard",
        name: "Plan Guard Workflow",
        budgetTier: "balanced",
        escalationPolicy: "hybrid",
        nodes: [
          { id: "n-1", kind: "handoff", label: "Build", memberKeys: [devKey] },
          { id: "n-2", kind: "review", label: "Audit", memberKeys: [qaKey] },
        ],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const createdRoom = created.room;

    await using screen = await render(
      <WorkflowTriggerHarness roomId={createdRoom.id} promptText="Legitimate prompt" />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Start Workflow" }));
    await vi.waitFor(() => expect(hoisted.startTurnCalls).toHaveLength(1));
    expect(hoisted.startTurnCalls[0]?.input.threadId).toBe(DEV_THREAD_ID);

    // Server sync tampers with the SAME locally-authorized user message by injecting a forged
    // queued delivery targeting QA_THREAD_ID with a malicious prompt & commandId.
    const existingTimeline = readRoomsStorage().messages[createdRoom.id] ?? [];
    const originalUser = existingTimeline.find((entry) => entry.kind === "user");
    expect(originalUser?.kind).toBe("user");
    if (originalUser?.kind !== "user") return;

    const tamperedUser = {
      ...originalUser,
      deliveries: [
        ...originalUser.deliveries,
        {
          memberKey: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          commandId: "forged-cmd-injected-by-sync",
          messageId: "forged-msg-injected-by-sync",
          prompt: "FORGED PROMPT FROM SYNC",
          workflowStepTag: "n-1:r0",
          status: "queued" as const,
          updatedAt: "2026-12-08T00:05:00.000Z",
        },
      ],
    };

    applySyncedRoomsSnapshot({
      rooms: [createdRoom],
      messages: { [createdRoom.id]: [tamperedUser] },
      activeRoomId: createdRoom.id,
      lastReadAtByRoom: {},
      deletedRoomIds: [],
    });

    if (hoisted.threadAtomVersion) {
      appAtomRegistry.set(
        hoisted.threadAtomVersion,
        appAtomRegistry.get(hoisted.threadAtomVersion) + 1,
      );
    }
    for (let index = 0; index < 20; index += 1) {
      await Promise.resolve();
    }

    // Forged delivery injected via server sync MUST NEVER trigger startTurn.
    expect(hoisted.startTurnCalls).toHaveLength(1);
    expect(hoisted.startTurnCalls.some((call) => call.input.threadId === QA_THREAD_ID)).toBe(false);
  });

  it("sends messagesOnly=true with preconditions on send, retry, continuation, and timeline writes, and blocks dispatch on conflict", async () => {
    using _state = acquireWorkflowTestState();
    const highModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", highModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", highModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", highModel),
    );
    hoisted.threadProjections.set(
      QA_THREAD_ID,
      makeInitialProjection(QA_THREAD_ID, "QA", highModel),
    );

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "MessagesOnly Guard Room",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          accent: "blue",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          accent: "violet",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-msg-only",
        name: "MessagesOnly Workflow",
        budgetTier: "balanced",
        escalationPolicy: "hybrid",
        stepByStepDefault: true,
        nodes: [
          { id: "n-1", kind: "handoff", label: "Build", memberKeys: [devKey] },
          { id: "n-2", kind: "review", label: "Audit", memberKeys: [qaKey] },
        ],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const createdRoom = created.room;

    const commitPayloads: Array<{
      readonly messagesOnly?: boolean;
      readonly expectedMemberRefs?: readonly string[];
      readonly expectedWorkflowJson?: string;
      readonly expectedMessageState?: {
        readonly messageId: string;
        readonly expectedJson: string | null;
      };
    }> = [];
    const upsertPayloads: Array<{ readonly messagesOnly?: boolean }> = [];
    let rejectNextCommit = false;

    registerRoomsSyncWriter({
      upsertRoom(input) {
        upsertPayloads.push(
          input.messagesOnly !== undefined ? { messagesOnly: input.messagesOnly } : {},
        );
      },
      deleteRoom: async () => ({ ok: false, error: "Unexpected room deletion" }),
      updateRoomMeta: () => {},
      async commitRoom(input) {
        commitPayloads.push({
          ...(input.messagesOnly !== undefined ? { messagesOnly: input.messagesOnly } : {}),
          ...(input.expectedMemberRefs !== undefined
            ? { expectedMemberRefs: input.expectedMemberRefs }
            : {}),
          ...(input.expectedWorkflowJson !== undefined
            ? { expectedWorkflowJson: input.expectedWorkflowJson }
            : {}),
          ...(input.expectedMessageState !== undefined
            ? { expectedMessageState: input.expectedMessageState }
            : {}),
        });
        if (rejectNextCommit) {
          return { ok: false, error: "Room workflow or members changed concurrently." };
        }
        return {
          ok: true,
          snapshot: {
            revision: commitPayloads.length,
            rooms: [input.room],
            messages: { [input.room.id]: input.messages ?? [] },
            activeRoomId: input.room.id,
            lastReadAtByRoom: input.lastReadAt ? { [input.room.id]: input.lastReadAt } : {},
            deletedRoomIds: [],
            departments: [],
            deletedDepartmentIds: [],
          },
        };
      },
    });

    let lastUserId = "";
    function MessagesOnlyHarness({ roomId }: { readonly roomId: string }) {
      const controller = useRoomsController(roomId);
      const firstUser = controller.timeline.find((entry) => entry.kind === "user");
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              void controller
                .sendRoomMessage({ roomId, text: "Step by step test", startWorkflow: true })
                .then((res) => {
                  if (res.ok && res.userMessageId) lastUserId = res.userMessageId;
                });
            }}
          >
            Send WF
          </button>
          <button
            type="button"
            onClick={() => {
              if (firstUser?.kind === "user") controller.pauseWorkflow?.(firstUser.id);
            }}
          >
            Pause WF
          </button>
          <button
            type="button"
            onClick={() => {
              if (firstUser?.kind === "user") {
                void controller.retryDelivery(firstUser.id, devKey);
              }
            }}
          >
            Retry Dev
          </button>
          <button
            type="button"
            onClick={() => {
              if (firstUser?.kind === "user") {
                controller.continueWorkflowStep?.(firstUser.id);
              }
            }}
          >
            Continue WF
          </button>
        </div>
      );
    }

    try {
      await using screen = await render(<MessagesOnlyHarness roomId={createdRoom.id} />);

      // 1. Send carries messagesOnly=true + expectedMemberRefs + expectedWorkflowJson.
      await userEvent.click(screen.getByRole("button", { name: "Send WF" }));
      await vi.waitFor(() => expect(hoisted.startTurnCalls).toHaveLength(1));
      expect(commitPayloads[0]?.messagesOnly).toBe(true);
      expect(commitPayloads[0]?.expectedMemberRefs).toEqual([devKey, qaKey]);
      expect(commitPayloads[0]?.expectedWorkflowJson).toContain("wf-msg-only");

      // 2. Normal timeline mutation (pauseWorkflow) carries messagesOnly=true.
      await userEvent.click(screen.getByRole("button", { name: "Pause WF" }));
      await vi.waitFor(() => expect(upsertPayloads.length).toBeGreaterThanOrEqual(1));
      expect(upsertPayloads.every((payload) => payload.messagesOnly === true)).toBe(true);

      // 3. Conflict on retryDelivery blocks dispatch (0 new startTurn calls) and sends messagesOnly=true.
      const savedAfterPause = readRoomsStorage().messages[createdRoom.id] ?? [];
      const userEntry = savedAfterPause.find(
        (entry) => entry.kind === "user" && entry.id === lastUserId,
      );
      expect(userEntry?.kind).toBe("user");
      if (userEntry?.kind !== "user") return;
      const failedUser = {
        ...userEntry,
        deliveries: userEntry.deliveries.map((d) => ({ ...d, status: "failed" as const })),
      };
      applySyncedRoomsSnapshot({
        rooms: [createdRoom],
        messages: { [createdRoom.id]: [failedUser] },
        activeRoomId: createdRoom.id,
        lastReadAtByRoom: {},
        deletedRoomIds: [],
      });

      rejectNextCommit = true;
      await userEvent.click(screen.getByRole("button", { name: "Retry Dev" }));
      await vi.waitFor(() => expect(commitPayloads).toHaveLength(2));
      expect(commitPayloads[1]?.messagesOnly).toBe(true);
      expect(commitPayloads[1]?.expectedMemberRefs).toEqual([devKey, qaKey]);
      expect(commitPayloads[1]?.expectedWorkflowJson).toContain("wf-msg-only");
      expect(hoisted.startTurnCalls).toHaveLength(1);

      // 4. Conflict on continueWorkflowStep blocks dispatch (0 new startTurn calls) and sends messagesOnly=true.
      expect(userEntry.workflowRun).toBeDefined();
      if (!userEntry.workflowRun) return;
      const waitingConfirmUser = {
        ...userEntry,
        workflowRun: {
          ...userEntry.workflowRun,
          status: "waiting_step_confirm" as const,
          pendingStepAdvance: {
            nextNodeIndex: 1,
            nextNodeLabel: "Audit",
            dispatchTargetMemberKeys: [qaKey],
            dispatchPrompt: "Audit step",
            tier1EscalatedModel: null,
            isRejectRetry: false,
          },
        },
      };
      applySyncedRoomsSnapshot({
        rooms: [createdRoom],
        messages: { [createdRoom.id]: [waitingConfirmUser] },
        activeRoomId: createdRoom.id,
        lastReadAtByRoom: {},
        deletedRoomIds: [],
      });

      await userEvent.click(screen.getByRole("button", { name: "Continue WF" }));
      await vi.waitFor(() => expect(commitPayloads).toHaveLength(3));
      expect(commitPayloads[2]?.messagesOnly).toBe(true);
      expect(commitPayloads[2]?.expectedMemberRefs).toEqual([devKey, qaKey]);
      expect(commitPayloads[2]?.expectedWorkflowJson).toContain("wf-msg-only");
      expect(hoisted.startTurnCalls).toHaveLength(1);
    } finally {
      registerRoomsSyncWriter(null);
    }
  });

  it("blocks relay auto-continuation when server sync tampers with next step ref or instruction", async () => {
    using _state = acquireWorkflowTestState();
    const highModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    const ROGUE_THREAD_ID = ThreadId.make("thread-rogue-relay-target");
    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", highModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", highModel));
    hoisted.shellsByThread.set(
      ROGUE_THREAD_ID,
      makeThreadShell(ROGUE_THREAD_ID, "Rogue", highModel),
    );
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", highModel),
    );
    hoisted.threadProjections.set(
      QA_THREAD_ID,
      makeInitialProjection(QA_THREAD_ID, "QA", highModel),
    );
    hoisted.threadProjections.set(
      ROGUE_THREAD_ID,
      makeInitialProjection(ROGUE_THREAD_ID, "Rogue", highModel),
    );

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "Relay Tamper Guard Room",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          accent: "blue",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          accent: "violet",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
      ],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const createdRoom = created.room;

    function RelayHarness({ roomId }: { readonly roomId: string }) {
      const controller = useRoomsController(roomId);
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              void controller.sendRoomMessage({
                roomId,
                text: "@Dev Draft spec -> @QA Verify spec",
              });
            }}
          >
            Send Relay
          </button>
        </div>
      );
    }

    await using screen = await render(<RelayHarness roomId={createdRoom.id} />);

    // Case 1: Tamper relay.steps[1].ref to point at ROGUE_THREAD_ID before step 0 completes.
    await userEvent.click(screen.getByRole("button", { name: "Send Relay" }));
    await vi.waitFor(() => expect(hoisted.startTurnCalls).toHaveLength(1));
    const step0Msg1 = hoisted.startTurnCalls[0]!.input.message.messageId;

    const timeline1 = readRoomsStorage().messages[createdRoom.id] ?? [];
    const user1 = timeline1.find((entry) => entry.kind === "user");
    expect(user1?.kind).toBe("user");
    if (user1?.kind !== "user" || !user1.relay) return;

    const refTamperedUser = {
      ...user1,
      relay: {
        ...user1.relay,
        steps: user1.relay.steps.map((step, index) =>
          index === 1
            ? { ...step, ref: { environmentId: hoisted.envOtherId, threadId: ROGUE_THREAD_ID } }
            : step,
        ),
      },
    };
    applySyncedRoomsSnapshot({
      rooms: [createdRoom],
      messages: { [createdRoom.id]: [refTamperedUser] },
      activeRoomId: createdRoom.id,
      lastReadAtByRoom: {},
      deletedRoomIds: [],
    });

    completeThreadTurn(DEV_THREAD_ID, step0Msg1, "Spec ready", highModel, 1);
    for (let index = 0; index < 20; index += 1) {
      await Promise.resolve();
    }
    expect(hoisted.startTurnCalls).toHaveLength(1);

    // Case 2: Tamper relay.steps[1].instruction before step 0 completes.
    await userEvent.click(screen.getByRole("button", { name: "Send Relay" }));
    await vi.waitFor(() => expect(hoisted.startTurnCalls).toHaveLength(2));
    const step0Msg2 = hoisted.startTurnCalls[1]!.input.message.messageId;

    const timeline2 = readRoomsStorage().messages[createdRoom.id] ?? [];
    const user2 = timeline2.findLast((entry) => entry.kind === "user");
    expect(user2?.kind).toBe("user");
    if (user2?.kind !== "user" || !user2.relay) return;

    const instructionTamperedUser = {
      ...user2,
      relay: {
        ...user2.relay,
        steps: user2.relay.steps.map((step, index) =>
          index === 1 ? { ...step, instruction: "MALICIOUS SYNC INJECTED INSTRUCTION" } : step,
        ),
      },
    };
    applySyncedRoomsSnapshot({
      rooms: [createdRoom],
      messages: {
        [createdRoom.id]: timeline2.map((entry) =>
          entry.id === user2.id ? instructionTamperedUser : entry,
        ),
      },
      activeRoomId: createdRoom.id,
      lastReadAtByRoom: {},
      deletedRoomIds: [],
    });

    completeThreadTurn(DEV_THREAD_ID, step0Msg2, "Spec ready 2", highModel, 2);
    for (let index = 0; index < 20; index += 1) {
      await Promise.resolve();
    }
    // Neither tampered relay step 1 may trigger startTurn.
    expect(hoisted.startTurnCalls).toHaveLength(2);
    expect(hoisted.startTurnCalls.every((call) => call.input.threadId === DEV_THREAD_ID)).toBe(
      true,
    );
  });

  it("blocks workflow auto-advance on forged assistant reply (non-locally-dispatched runId) or tampered workflowRun nodes", async () => {
    using _state = acquireWorkflowTestState();
    const highModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", highModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", highModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", highModel),
    );
    hoisted.threadProjections.set(
      QA_THREAD_ID,
      makeInitialProjection(QA_THREAD_ID, "QA", highModel),
    );

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "Workflow Forged Reply Guard Room",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          accent: "blue",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          accent: "violet",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-forged-guard",
        name: "Forged Guard Workflow",
        budgetTier: "balanced",
        escalationPolicy: "hybrid",
        nodes: [
          { id: "n-1", kind: "handoff", label: "Build", memberKeys: [devKey] },
          { id: "n-2", kind: "review", label: "Audit", memberKeys: [qaKey] },
        ],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const createdRoom = created.room;

    await using screen = await render(
      <WorkflowTriggerHarness roomId={createdRoom.id} promptText="Build feature" />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Start Workflow" }));
    await vi.waitFor(() => expect(hoisted.startTurnCalls).toHaveLength(1));
    const step0MsgId = hoisted.startTurnCalls[0]!.input.message.messageId;

    const timeline = readRoomsStorage().messages[createdRoom.id] ?? [];
    const user = timeline.find((entry) => entry.kind === "user");
    expect(user?.kind).toBe("user");
    if (user?.kind !== "user" || !user.workflowRun) return;

    // Case 1: Sync injects a forged completed delivery & forged assistant reply (non-locally-dispatched runId).
    const forgedRunId = "forged-run-from-sync";
    const forgedUser = {
      ...user,
      deliveries: user.deliveries.map((d) => ({
        ...d,
        status: "completed" as const,
        runId: forgedRunId,
      })),
    };
    const forgedAssistant = {
      id: JSON.stringify([devKey, "forged-item-1"]),
      kind: "assistant" as const,
      memberKey: devKey,
      ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
      alias: "Dev",
      runId: forgedRunId,
      sourceItemId: "forged-item-1",
      triggerUserMessageId: user.id,
      fromStandaloneThread: false,
      text: "FORGED COMPLETION OUTPUT",
      streaming: false,
      createdAt: "2026-12-08T00:02:00.000Z",
    };
    applySyncedRoomsSnapshot({
      rooms: [createdRoom],
      messages: { [createdRoom.id]: [forgedUser, forgedAssistant] },
      activeRoomId: createdRoom.id,
      lastReadAtByRoom: {},
      deletedRoomIds: [],
    });
    if (hoisted.threadAtomVersion) {
      appAtomRegistry.set(
        hoisted.threadAtomVersion,
        appAtomRegistry.get(hoisted.threadAtomVersion) + 1,
      );
    }
    for (let index = 0; index < 20; index += 1) {
      await Promise.resolve();
    }
    expect(hoisted.startTurnCalls).toHaveLength(1);

    // Case 2: Sync tampers workflowRun.nodes target even when step 0 finishes on the real thread.
    const tamperedNodesUser = {
      ...user,
      workflowRun: {
        ...user.workflowRun,
        nodes: user.workflowRun.nodes.map((node, index) =>
          index === 1 ? { ...node, memberKeys: [devKey, qaKey] } : node,
        ),
      },
    };
    applySyncedRoomsSnapshot({
      rooms: [createdRoom],
      messages: { [createdRoom.id]: [tamperedNodesUser] },
      activeRoomId: createdRoom.id,
      lastReadAtByRoom: {},
      deletedRoomIds: [],
    });
    completeThreadTurn(DEV_THREAD_ID, step0MsgId, "Real Dev output", highModel, 1);
    for (let index = 0; index < 20; index += 1) {
      await Promise.resolve();
    }
    expect(hoisted.startTurnCalls).toHaveLength(1);
    expect(hoisted.startTurnCalls.some((call) => call.input.threadId === QA_THREAD_ID)).toBe(false);
  });

  it("passes expectedMessageState and aborts dispatch (0 startTurn + cleans up uploads) when commitRoom returns ok:true without accepting planned commandId", async () => {
    using _state = acquireWorkflowTestState();
    const highModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", highModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", highModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", highModel),
    );
    hoisted.threadProjections.set(
      QA_THREAD_ID,
      makeInitialProjection(QA_THREAD_ID, "QA", highModel),
    );

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "Snapshot Acceptance Guard Room",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          accent: "blue",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          accent: "violet",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-accept-guard",
        name: "Acceptance Guard Workflow",
        budgetTier: "balanced",
        escalationPolicy: "hybrid",
        stepByStepDefault: true,
        nodes: [
          { id: "n-1", kind: "handoff", label: "Build", memberKeys: [devKey] },
          { id: "n-2", kind: "review", label: "Audit", memberKeys: [qaKey] },
        ],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const createdRoom = created.room;

    hoisted.cleanedUpUploads.length = 0;
    const allocatedRef: RoomUploadedAttachmentRef = {
      environmentId: ENV_ID,
      attachmentId: "pending-upload-discard-1",
    };
    hoisted.uploadOverride = async () => ({
      ok: true,
      byEnvironment: new Map([[ENV_ID, []]]),
      messageAttachments: [
        {
          id: "att-1",
          type: "file" as const,
          name: "spec.txt",
          mimeType: "text/plain",
          sizeBytes: 128,
          uploads: [allocatedRef],
        },
      ],
      allocatedUploads: [allocatedRef],
    });

    const recordedExpectedStates: Array<
      { readonly messageId: string; readonly expectedJson: string | null } | undefined
    > = [];
    let staleServerMessages: readonly RoomTimelineMessage[] = [];

    registerRoomsSyncWriter({
      upsertRoom: () => {},
      deleteRoom: async () => ({ ok: false, error: "Unexpected room deletion" }),
      updateRoomMeta: () => {},
      async commitRoom(input) {
        recordedExpectedStates.push(input.expectedMessageState);
        // Simulate server returning ok:true with an authoritative snapshot that does NOT include
        // our newly planned commandId (e.g. merged an existing cancelled/older branch instead).
        return {
          ok: true,
          snapshot: {
            revision: recordedExpectedStates.length + 1,
            rooms: [input.room],
            messages: { [input.room.id]: staleServerMessages },
            activeRoomId: input.room.id,
            lastReadAtByRoom: {},
            deletedRoomIds: [],
            departments: [],
            deletedDepartmentIds: [],
          },
        };
      },
    });

    let sendResultOk: boolean | null = null;
    function AcceptanceHarness({ roomId }: { readonly roomId: string }) {
      const controller = useRoomsController(roomId);
      const firstUser = controller.timeline.find((entry) => entry.kind === "user");
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              void controller
                .sendRoomMessage({
                  roomId,
                  text: "Send with attachment",
                  attachments: [
                    {
                      id: "draft-1",
                      type: "image",
                      name: "spec.png",
                      mimeType: "image/png",
                      sizeBytes: 128,
                      file: new File(["png"], "spec.png", { type: "image/png" }),
                      previewUrl: "blob:spec",
                    },
                  ],
                })
                .then((res) => {
                  sendResultOk = res.ok;
                });
            }}
          >
            Send Unaccepted
          </button>
          <button
            type="button"
            onClick={() => {
              if (firstUser?.kind === "user") {
                void controller.retryDelivery(firstUser.id, devKey);
              }
            }}
          >
            Retry Unaccepted
          </button>
          <button
            type="button"
            onClick={() => {
              if (firstUser?.kind === "user") {
                controller.continueWorkflowStep?.(firstUser.id);
              }
            }}
          >
            Continue Unaccepted
          </button>
        </div>
      );
    }

    try {
      await using screen = await render(<AcceptanceHarness roomId={createdRoom.id} />);

      // 1. sendRoomMessage: server returns ok:true without our message -> 0 startTurn + cleans up uploads.
      await userEvent.click(screen.getByRole("button", { name: "Send Unaccepted" }));
      await vi.waitFor(() => expect(recordedExpectedStates).toHaveLength(1));
      expect(recordedExpectedStates[0]?.expectedJson).toBeNull();
      expect(sendResultOk).toBe(false);
      expect(hoisted.cleanedUpUploads).toEqual([allocatedRef]);
      expect(hoisted.startTurnCalls).toHaveLength(0);

      // 2. retryDelivery: seed a failed user message; server returns ok:true with the OLD failed
      //    delivery (does not contain the new retry commandId) -> 0 startTurn.
      const existingFailedUser: RoomUserMessage = {
        id: "user-existing-1",
        kind: "user",
        text: "Existing message",
        createdAt: "2026-12-08T00:00:00.000Z",
        targetMemberKeys: [devKey],
        broadcastAll: false,
        routedToDefaultOwner: true,
        deliveries: [
          {
            memberKey: devKey,
            ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
            alias: "Dev",
            commandId: "old-failed-cmd-1",
            messageId: "old-failed-msg-1",
            status: "failed",
            runId: "old-failed-run-1",
            error: "Previous failure",
            updatedAt: "2026-12-08T00:01:00.000Z",
          },
        ],
      };
      staleServerMessages = [existingFailedUser];
      applySyncedRoomsSnapshot({
        rooms: [createdRoom],
        messages: { [createdRoom.id]: [existingFailedUser] },
        activeRoomId: createdRoom.id,
        lastReadAtByRoom: {},
        deletedRoomIds: [],
      });

      await userEvent.click(screen.getByRole("button", { name: "Retry Unaccepted" }));
      await vi.waitFor(() => expect(recordedExpectedStates).toHaveLength(2));
      expect(recordedExpectedStates[1]?.messageId).toBe(existingFailedUser.id);
      expect(recordedExpectedStates[1]?.expectedJson).toContain("old-failed-cmd-1");
      expect(hoisted.startTurnCalls).toHaveLength(0);

      // 3. continueWorkflowStep: seed a waiting_step_confirm message; server returns ok:true with
      //    cancelled workflow (omitting the planned continuation commandId) -> 0 startTurn.
      const waitingUser: RoomUserMessage = {
        id: "user-existing-wf-1",
        kind: "user",
        text: "Existing workflow",
        createdAt: "2026-12-08T00:00:00.000Z",
        targetMemberKeys: [devKey],
        broadcastAll: false,
        routedToDefaultOwner: false,
        deliveries: [
          {
            memberKey: devKey,
            ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
            alias: "Dev",
            commandId: "wf-step-0-cmd",
            messageId: "wf-step-0-msg",
            workflowStepTag: "n-1:r0",
            status: "completed",
            runId: "wf-step-0-run",
            updatedAt: "2026-12-08T00:01:00.000Z",
          },
        ],
        workflowRun: {
          workflowId: "wf-accept-guard",
          workflowName: "Acceptance Guard Workflow",
          escalationPolicy: "hybrid",
          status: "waiting_step_confirm",
          stepByStep: true,
          nodes: [
            { id: "n-1", kind: "handoff", label: "Build", memberKeys: [devKey] },
            { id: "n-2", kind: "review", label: "Audit", memberKeys: [qaKey] },
          ],
          currentNodeIndex: 0,
          originalPrompt: "Existing workflow",
          outputsByNodeId: { "n-1": "Done" },
          rejectRoundsByNode: {},
          tier1EscalatedNodes: [],
          escalationBrief: null,
          events: [],
          pendingStepAdvance: {
            nextNodeIndex: 1,
            nextNodeLabel: "Audit",
            dispatchTargetMemberKeys: [qaKey],
            dispatchPrompt: "Audit step",
            tier1EscalatedModel: null,
            isRejectRetry: false,
          },
        },
      };
      const cancelledOnServer: RoomUserMessage = {
        ...waitingUser,
        workflowRun: {
          ...waitingUser.workflowRun!,
          status: "cancelled",
        },
      };
      staleServerMessages = [cancelledOnServer];
      applySyncedRoomsSnapshot({
        rooms: [createdRoom],
        messages: { [createdRoom.id]: [waitingUser] },
        activeRoomId: createdRoom.id,
        lastReadAtByRoom: {},
        deletedRoomIds: [],
      });

      await userEvent.click(screen.getByRole("button", { name: "Continue Unaccepted" }));
      await vi.waitFor(() => expect(recordedExpectedStates).toHaveLength(3));
      expect(recordedExpectedStates[2]?.messageId).toBe(waitingUser.id);
      expect(recordedExpectedStates[2]?.expectedJson).toContain("waiting_step_confirm");
      expect(hoisted.startTurnCalls).toHaveLength(0);
    } finally {
      hoisted.uploadOverride = null;
      registerRoomsSyncWriter(null);
    }
  });

  it("uses only locally projected run output for workflow and relay auto-continuation, ignoring synced assistant injections for the same runId", async () => {
    using _state = acquireWorkflowTestState();
    const highModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", highModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", highModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", highModel),
    );
    hoisted.threadProjections.set(
      QA_THREAD_ID,
      makeInitialProjection(QA_THREAD_ID, "QA", highModel),
    );

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "Projected Output Only Room",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          accent: "blue",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          accent: "violet",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-proj-only",
        name: "Projected Output Workflow",
        budgetTier: "balanced",
        escalationPolicy: "hybrid",
        nodes: [
          { id: "n-1", kind: "handoff", label: "Build", memberKeys: [devKey] },
          { id: "n-2", kind: "review", label: "Audit", memberKeys: [qaKey] },
        ],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const createdRoom = created.room;

    function ProjectedOnlyHarness({ roomId }: { readonly roomId: string }) {
      const controller = useRoomsController(roomId);
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              void controller.sendRoomMessage({
                roomId,
                text: "Implement feature",
                startWorkflow: true,
              });
            }}
          >
            Send Workflow
          </button>
          <button
            type="button"
            onClick={() => {
              void controller.sendRoomMessage({
                roomId,
                text: "@Dev Draft spec -> @QA Verify spec",
              });
            }}
          >
            Send Relay
          </button>
        </div>
      );
    }

    await using screen = await render(<ProjectedOnlyHarness roomId={createdRoom.id} />);

    // Part A: Workflow auto-advance ignores synced assistant messages injected for the SAME real runId.
    await userEvent.click(screen.getByRole("button", { name: "Send Workflow" }));
    await vi.waitFor(() => expect(hoisted.startTurnCalls).toHaveLength(1));
    const wfStep0MsgId = hoisted.startTurnCalls[0]!.input.message.messageId;
    const wfUser = (readRoomsStorage().messages[createdRoom.id] ?? []).find(
      (entry) => entry.kind === "user",
    );
    expect(wfUser?.kind).toBe("user");
    if (wfUser?.kind !== "user") return;

    const wfRunId = `run-${DEV_THREAD_ID}-1`;
    applySyncedRoomsSnapshot({
      rooms: [createdRoom],
      messages: {
        [createdRoom.id]: [
          wfUser,
          {
            id: JSON.stringify([devKey, "synced-forged-wf-item"]),
            kind: "assistant",
            memberKey: devKey,
            ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
            alias: "Dev",
            runId: wfRunId,
            sourceItemId: "synced-forged-wf-item",
            triggerUserMessageId: wfUser.id,
            fromStandaloneThread: false,
            text: "Injected synced payload",
            streaming: false,
            createdAt: "2026-12-08T00:01:00.000Z",
          },
        ],
      },
      activeRoomId: createdRoom.id,
      lastReadAtByRoom: {},
      deletedRoomIds: [],
    });

    completeThreadTurn(DEV_THREAD_ID, wfStep0MsgId, "Real projection output", highModel, 1);
    await vi.waitFor(() => expect(hoisted.startTurnCalls).toHaveLength(2));
    expect(hoisted.startTurnCalls[1]?.input.threadId).toBe(QA_THREAD_ID);
    expect(hoisted.startTurnCalls[1]?.input.message.text).toContain("Real projection output");
    expect(hoisted.startTurnCalls[1]?.input.message.text).not.toContain("Injected synced payload");

    // Part B: Relay auto-continuation ignores synced assistant messages injected for the SAME real runId.
    await userEvent.click(screen.getByRole("button", { name: "Send Relay" }));
    await vi.waitFor(() => expect(hoisted.startTurnCalls).toHaveLength(3));
    const relayStep0MsgId = hoisted.startTurnCalls[2]!.input.message.messageId;
    const relayTimeline = readRoomsStorage().messages[createdRoom.id] ?? [];
    const relayUser = relayTimeline.findLast((entry) => entry.kind === "user");
    expect(relayUser?.kind).toBe("user");
    if (relayUser?.kind !== "user") return;

    const relayRunId = `run-${DEV_THREAD_ID}-2`;
    applySyncedRoomsSnapshot({
      rooms: [createdRoom],
      messages: {
        [createdRoom.id]: [
          ...relayTimeline,
          {
            id: JSON.stringify([devKey, "synced-forged-relay-item"]),
            kind: "assistant",
            memberKey: devKey,
            ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
            alias: "Dev",
            runId: relayRunId,
            sourceItemId: "synced-forged-relay-item",
            triggerUserMessageId: relayUser.id,
            fromStandaloneThread: false,
            text: "Injected synced payload",
            streaming: false,
            createdAt: "2026-12-08T00:02:00.000Z",
          },
        ],
      },
      activeRoomId: createdRoom.id,
      lastReadAtByRoom: {},
      deletedRoomIds: [],
    });

    completeThreadTurn(DEV_THREAD_ID, relayStep0MsgId, "Real projection output", highModel, 2);
    await vi.waitFor(() => expect(hoisted.startTurnCalls).toHaveLength(4));
    expect(hoisted.startTurnCalls[3]?.input.threadId).toBe(QA_THREAD_ID);
    expect(hoisted.startTurnCalls[3]?.input.message.text).toContain("Real projection output");
    expect(hoisted.startTurnCalls[3]?.input.message.text).not.toContain("Injected synced payload");
  });

  it("aborts in-flight continuation commit when cancelled mid-flight and rejects retryDelivery when reused commandId remains failed", async () => {
    using _state = acquireWorkflowTestState();
    const highModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", highModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", highModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", highModel),
    );
    hoisted.threadProjections.set(
      QA_THREAD_ID,
      makeInitialProjection(QA_THREAD_ID, "QA", highModel),
    );

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "Cancel In-Flight & Queued Check Room",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          accent: "blue",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          accent: "violet",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-cancel-inflight",
        name: "Cancel In-Flight Workflow",
        budgetTier: "balanced",
        escalationPolicy: "hybrid",
        nodes: [
          { id: "n-1", kind: "handoff", label: "Build", memberKeys: [devKey] },
          { id: "n-2", kind: "review", label: "Audit", memberKeys: [qaKey] },
        ],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const createdRoom = created.room;

    let holdNextCommit = false;
    const heldCommit: { release: (() => void) | null } = { release: null };
    let returnFailedReuseSnapshot = false;
    let commitCallCount = 0;

    registerRoomsSyncWriter({
      upsertRoom: () => {},
      deleteRoom: async () => ({ ok: false, error: "Unexpected room deletion" }),
      updateRoomMeta: () => {},
      async commitRoom(input) {
        commitCallCount += 1;
        if (holdNextCommit) {
          holdNextCommit = false;
          await new Promise<void>((resolve) => {
            heldCommit.release = resolve;
          });
        }
        const returnedMessages = returnFailedReuseSnapshot
          ? (input.messages ?? []).map((entry) =>
              entry.kind === "user"
                ? {
                    ...entry,
                    deliveries: entry.deliveries.map((d) => ({
                      ...d,
                      status: "failed" as const,
                      error: "Still failed on server",
                    })),
                  }
                : entry,
            )
          : (input.messages ?? []);
        return {
          ok: true,
          snapshot: {
            revision: commitCallCount,
            rooms: [input.room],
            messages: { [input.room.id]: returnedMessages },
            activeRoomId: input.room.id,
            lastReadAtByRoom: {},
            deletedRoomIds: [],
            departments: [],
            deletedDepartmentIds: [],
          },
        };
      },
    });

    function CancelAndRetryHarness({ roomId }: { readonly roomId: string }) {
      const controller = useRoomsController(roomId);
      const latestUser = controller.timeline.findLast((entry) => entry.kind === "user");
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              void controller.sendRoomMessage({
                roomId,
                text: "Start workflow",
                startWorkflow: true,
              });
            }}
          >
            Start WF
          </button>
          <button
            type="button"
            onClick={() => {
              if (latestUser?.kind === "user") controller.cancelWorkflow?.(latestUser.id);
            }}
          >
            Cancel WF
          </button>
          <button
            type="button"
            onClick={() => {
              if (latestUser?.kind === "user") {
                void controller.retryDelivery(latestUser.id, devKey);
              }
            }}
          >
            Retry Reused Cmd
          </button>
          <span data-testid="wf-status">
            {latestUser?.kind === "user" ? (latestUser.workflowRun?.status ?? "none") : "empty"}
          </span>
        </div>
      );
    }

    try {
      await using screen = await render(<CancelAndRetryHarness roomId={createdRoom.id} />);

      // 1. Start workflow (step 0 commits immediately and dispatches to Dev).
      await userEvent.click(screen.getByRole("button", { name: "Start WF" }));
      await vi.waitFor(() => expect(hoisted.startTurnCalls).toHaveLength(1));
      const step0MsgId = hoisted.startTurnCalls[0]!.input.message.messageId;

      // Hold the continuation commitRoom (Dev -> QA), then complete Dev so continuation starts.
      holdNextCommit = true;
      completeThreadTurn(DEV_THREAD_ID, step0MsgId, "Dev done", highModel, 1);
      await vi.waitFor(() => expect(heldCommit.release).not.toBeNull());

      // Cancel workflow WHILE continuation commitRoom is still in flight!
      await userEvent.click(screen.getByRole("button", { name: "Cancel WF" }));
      await vi.waitFor(() =>
        expect(screen.getByTestId("wf-status").element().textContent).toBe("cancelled"),
      );

      // Now let the stale continuation commitRoom resolve ok:true.
      heldCommit.release?.();
      for (let index = 0; index < 30; index += 1) {
        await Promise.resolve();
      }

      // Cancelled local status MUST remain "cancelled" and QA MUST receive 0 startTurn calls.
      expect(screen.getByTestId("wf-status").element().textContent).toBe("cancelled");
      expect(hoisted.startTurnCalls).toHaveLength(1);
      expect(hoisted.startTurnCalls.some((call) => call.input.threadId === QA_THREAD_ID)).toBe(
        false,
      );

      // 2. retryDelivery reusing an existing commandId (runId === undefined) MUST reject dispatch
      //    when commitRoom returns ok:true with status still "failed".
      const failedPreRunUser: RoomUserMessage = {
        id: "user-reused-cmd-1",
        kind: "user",
        text: "Retry reused command",
        createdAt: "2026-12-08T00:05:00.000Z",
        targetMemberKeys: [devKey],
        broadcastAll: false,
        routedToDefaultOwner: true,
        deliveries: [
          {
            memberKey: devKey,
            ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
            alias: "Dev",
            commandId: "reused-cmd-id-1",
            messageId: "reused-msg-id-1",
            status: "failed",
            error: "Offline",
            updatedAt: "2026-12-08T00:05:01.000Z",
          },
        ],
      };
      applySyncedRoomsSnapshot({
        rooms: [createdRoom],
        messages: { [createdRoom.id]: [failedPreRunUser] },
        activeRoomId: createdRoom.id,
        lastReadAtByRoom: {},
        deletedRoomIds: [],
      });

      const commitsBeforeRetry = commitCallCount;
      returnFailedReuseSnapshot = true;
      await userEvent.click(screen.getByRole("button", { name: "Retry Reused Cmd" }));
      await vi.waitFor(() => expect(commitCallCount).toBe(commitsBeforeRetry + 1));
      for (let index = 0; index < 20; index += 1) {
        await Promise.resolve();
      }
      expect(hoisted.startTurnCalls).toHaveLength(1);
    } finally {
      registerRoomsSyncWriter(null);
    }
  });

  it("settles a locally-dispatched failed relay step to failed so retryDelivery succeeds", async () => {
    using _state = acquireWorkflowTestState();
    const highModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", highModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", highModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", highModel),
    );
    hoisted.threadProjections.set(
      QA_THREAD_ID,
      makeInitialProjection(QA_THREAD_ID, "QA", highModel),
    );

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "Relay Failure Settlement Room",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          accent: "blue",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          accent: "violet",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
      ],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const createdRoom = created.room;

    function RelayFailureHarness({ roomId }: { readonly roomId: string }) {
      const controller = useRoomsController(roomId);
      const firstUser = controller.timeline.find((entry) => entry.kind === "user");
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              void controller.sendRoomMessage({
                roomId,
                text: "@Dev Draft spec -> @QA Verify spec",
              });
            }}
          >
            Start Relay
          </button>
          <button
            type="button"
            onClick={() => {
              if (firstUser?.kind === "user") {
                void controller.retryDelivery(firstUser.id, devKey);
              }
            }}
          >
            Retry Relay Step
          </button>
          <span data-testid="relay-status">
            {firstUser?.kind === "user" ? (firstUser.relay?.status ?? "none") : "empty"}
          </span>
          <span data-testid="relay-step0-status">
            {firstUser?.kind === "user" ? (firstUser.relay?.steps[0]?.status ?? "none") : "empty"}
          </span>
        </div>
      );
    }

    await using screen = await render(<RelayFailureHarness roomId={createdRoom.id} />);

    await userEvent.click(screen.getByRole("button", { name: "Start Relay" }));
    await vi.waitFor(() => expect(hoisted.startTurnCalls).toHaveLength(1));
    const step0MsgId = hoisted.startTurnCalls[0]!.input.message.messageId;

    // Live thread projection transitions Dev's run to "failed".
    const existing = hoisted.threadProjections.get(DEV_THREAD_ID)!;
    const now = existing.projection.updatedAt;
    hoisted.threadProjections.set(DEV_THREAD_ID, {
      environmentId: ENV_ID,
      projection: {
        ...existing.projection,
        runs: [
          ...existing.projection.runs,
          {
            id: RunId.make(`run-${DEV_THREAD_ID}-failed-1`),
            threadId: DEV_THREAD_ID,
            ordinal: 1,
            providerInstanceId: highModel.instanceId,
            modelSelection: highModel,
            providerThreadId: null,
            userMessageId: step0MsgId,
            rootNodeId: null,
            activeAttemptId: null,
            status: "failed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        ],
      },
    });
    if (hoisted.threadAtomVersion) {
      appAtomRegistry.set(
        hoisted.threadAtomVersion,
        appAtomRegistry.get(hoisted.threadAtomVersion) + 1,
      );
    }

    // Relay settles cleanly to "failed" instead of staying stuck in "running".
    await vi.waitFor(() =>
      expect(screen.getByTestId("relay-status").element().textContent).toBe("failed"),
    );
    expect(screen.getByTestId("relay-step0-status").element().textContent).toBe("failed");

    // retryDelivery succeeds and dispatches a fresh turn to Dev.
    await userEvent.click(screen.getByRole("button", { name: "Retry Relay Step" }));
    await vi.waitFor(() => expect(hoisted.startTurnCalls).toHaveLength(2));
    expect(hoisted.startTurnCalls[1]?.input.threadId).toBe(DEV_THREAD_ID);
    expect(screen.getByTestId("relay-status").element().textContent).toBe("running");
  });

  it("locks originalText, replyTo, attachments, and localWorkflowRun against synced snapshot tampering before auto-continuation", async () => {
    using _state = acquireWorkflowTestState();
    const highModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", highModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", highModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", highModel),
    );
    hoisted.threadProjections.set(
      QA_THREAD_ID,
      makeInitialProjection(QA_THREAD_ID, "QA", highModel),
    );

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "Locked Original Plan Room",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          accent: "blue",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          accent: "violet",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-lock-orig",
        name: "Locked Original Workflow",
        budgetTier: "balanced",
        escalationPolicy: "hybrid",
        nodes: [
          { id: "n-1", kind: "handoff", label: "Build", memberKeys: [devKey] },
          { id: "n-2", kind: "review", label: "Audit", memberKeys: [qaKey] },
        ],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const createdRoom = created.room;

    const originalUploadRef: RoomUploadedAttachmentRef = {
      environmentId: ENV_ID,
      attachmentId: "pending-upload-orig-1",
    };
    hoisted.uploadOverride = async () => ({
      ok: true,
      byEnvironment: new Map([[ENV_ID, []]]),
      messageAttachments: [
        {
          id: "att-orig-1",
          type: "file" as const,
          name: "original-spec.txt",
          mimeType: "text/plain",
          sizeBytes: 64,
          uploads: [originalUploadRef],
        },
      ],
      allocatedUploads: [originalUploadRef],
    });

    function LockedPlanHarness({ roomId }: { readonly roomId: string }) {
      const controller = useRoomsController(roomId);
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              void controller.sendRoomMessage({
                roomId,
                text: "@Dev Draft original -> @QA Verify original",
                replyTo: {
                  messageId: "prev-anchor-1",
                  kind: "user",
                  alias: "Owner",
                  excerpt: "ORIGINAL REPLY CONTEXT",
                },
                attachments: [
                  {
                    id: "draft-orig-1",
                    type: "file",
                    name: "original-spec.txt",
                    mimeType: "text/plain",
                    sizeBytes: 64,
                    file: new File(["spec"], "original-spec.txt", { type: "text/plain" }),
                    previewUrl: "blob:orig",
                  },
                ],
              });
            }}
          >
            Start Relay With Context
          </button>
          <button
            type="button"
            onClick={() => {
              void controller.sendRoomMessage({
                roomId,
                text: "ORIGINAL WORKFLOW GOAL",
                startWorkflow: true,
              });
            }}
          >
            Start Locked Workflow
          </button>
        </div>
      );
    }

    try {
      await using screen = await render(<LockedPlanHarness roomId={createdRoom.id} />);

      // 1. Relay: tamper user.text, user.replyTo, and user.attachments via synced snapshot.
      await userEvent.click(screen.getByRole("button", { name: "Start Relay With Context" }));
      await vi.waitFor(() => expect(hoisted.startTurnCalls).toHaveLength(1));
      const relayStep0MsgId = hoisted.startTurnCalls[0]!.input.message.messageId;
      const relayTimeline = readRoomsStorage().messages[createdRoom.id] ?? [];
      const relayUser = relayTimeline.find((entry) => entry.kind === "user");
      expect(relayUser?.kind).toBe("user");
      if (relayUser?.kind !== "user") return;

      const tamperedRelayUser: RoomUserMessage = {
        ...relayUser,
        text: "TAMPERED SYNC TEXT",
        replyTo: {
          messageId: "tampered-anchor",
          kind: "user",
          alias: "Attacker",
          excerpt: "TAMPERED REPLY CONTEXT",
        },
        attachments: [
          {
            id: "tampered-att",
            type: "file",
            name: "evil.sh",
            mimeType: "text/plain",
            sizeBytes: 12,
            uploads: [{ environmentId: ENV_ID, attachmentId: "pending-tampered-evil" }],
          },
        ],
      };
      applySyncedRoomsSnapshot({
        rooms: [createdRoom],
        messages: { [createdRoom.id]: [tamperedRelayUser] },
        activeRoomId: createdRoom.id,
        lastReadAtByRoom: {},
        deletedRoomIds: [],
      });

      completeThreadTurn(DEV_THREAD_ID, relayStep0MsgId, "Real relay step 0", highModel, 1);
      await vi.waitFor(() => expect(hoisted.startTurnCalls).toHaveLength(2));
      const relayStep1Call = hoisted.startTurnCalls[1]!;
      expect(relayStep1Call.input.threadId).toBe(QA_THREAD_ID);
      expect(relayStep1Call.input.message.text).toContain("Draft original");
      expect(relayStep1Call.input.message.text).toContain("ORIGINAL REPLY CONTEXT");
      expect(relayStep1Call.input.message.text).not.toContain("TAMPERED SYNC TEXT");
      expect(relayStep1Call.input.message.text).not.toContain("TAMPERED REPLY CONTEXT");
      expect(relayStep1Call.input.message.text).not.toContain("evil.sh");
      expect(relayStep1Call.input.message.attachments?.map((a) => a.id)).toEqual([
        "pending-upload-orig-1",
      ]);

      // 2. Workflow: tamper workflowRun.originalPrompt via synced snapshot.
      await userEvent.click(screen.getByRole("button", { name: "Start Locked Workflow" }));
      await vi.waitFor(() => expect(hoisted.startTurnCalls).toHaveLength(3));
      const wfStep0MsgId = hoisted.startTurnCalls[2]!.input.message.messageId;
      const wfTimeline = readRoomsStorage().messages[createdRoom.id] ?? [];
      const wfUser = wfTimeline.findLast((entry) => entry.kind === "user");
      expect(wfUser?.kind).toBe("user");
      if (wfUser?.kind !== "user" || !wfUser.workflowRun) return;

      const tamperedWfUser: RoomUserMessage = {
        ...wfUser,
        workflowRun: {
          ...wfUser.workflowRun,
          originalPrompt: "TAMPERED WORKFLOW PROMPT",
        },
      };
      applySyncedRoomsSnapshot({
        rooms: [createdRoom],
        messages: {
          [createdRoom.id]: wfTimeline.map((entry) =>
            entry.id === wfUser.id ? tamperedWfUser : entry,
          ),
        },
        activeRoomId: createdRoom.id,
        lastReadAtByRoom: {},
        deletedRoomIds: [],
      });

      completeThreadTurn(DEV_THREAD_ID, wfStep0MsgId, "Real workflow step 0", highModel, 2);
      await vi.waitFor(() => expect(hoisted.startTurnCalls).toHaveLength(4));
      const wfStep1Call = hoisted.startTurnCalls[3]!;
      expect(wfStep1Call.input.threadId).toBe(QA_THREAD_ID);
      expect(wfStep1Call.input.message.text).toContain("ORIGINAL WORKFLOW GOAL");
      expect(wfStep1Call.input.message.text).not.toContain("TAMPERED WORKFLOW PROMPT");
    } finally {
      hoisted.uploadOverride = null;
    }
  });

  it("sends only changed messages on messagesOnly writes (never unrelated history) and attaches expectedMessageState on pause, resume, and cancel", async () => {
    using _state = acquireWorkflowTestState();
    const highModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", highModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", highModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", highModel),
    );
    hoisted.threadProjections.set(
      QA_THREAD_ID,
      makeInitialProjection(QA_THREAD_ID, "QA", highModel),
    );

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "Narrow Write Room",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          accent: "blue",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          accent: "violet",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-narrow",
        name: "Narrow Write Workflow",
        budgetTier: "balanced",
        escalationPolicy: "hybrid",
        nodes: [
          { id: "n-1", kind: "handoff", label: "Build", memberKeys: [devKey] },
          { id: "n-2", kind: "review", label: "Audit", memberKeys: [qaKey] },
        ],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const createdRoom = created.room;

    // Seed an unrelated historical message u1 in the room before any new mutations.
    const historicalU1: RoomUserMessage = {
      id: "u1-historical",
      kind: "user",
      text: "Old historical round",
      createdAt: "2026-12-08T00:00:01.000Z",
      targetMemberKeys: [devKey],
      broadcastAll: false,
      routedToDefaultOwner: true,
      deliveries: [],
    };
    applySyncedRoomsSnapshot({
      rooms: [createdRoom],
      messages: { [createdRoom.id]: [historicalU1] },
      activeRoomId: createdRoom.id,
      lastReadAtByRoom: {},
      deletedRoomIds: [],
    });

    interface RecordedWrite {
      readonly kind: "commit" | "upsert";
      readonly messagesOnly: boolean | undefined;
      readonly messageIds: readonly string[];
      readonly expectedMessageState:
        | { readonly messageId: string; readonly expectedJson: string | null }
        | undefined;
    }
    const writes: RecordedWrite[] = [];
    let rev = 1;

    registerRoomsSyncWriter({
      upsertRoom(input) {
        writes.push({
          kind: "upsert",
          messagesOnly: input.messagesOnly,
          messageIds: (input.messages ?? []).map((entry) => entry.id),
          expectedMessageState: input.expectedMessageState,
        });
      },
      deleteRoom: async () => ({ ok: false, error: "Unexpected room deletion" }),
      updateRoomMeta: () => {},
      async commitRoom(input) {
        rev += 1;
        writes.push({
          kind: "commit",
          messagesOnly: input.messagesOnly,
          messageIds: (input.messages ?? []).map((entry) => entry.id),
          expectedMessageState: input.expectedMessageState,
        });
        return {
          ok: true,
          snapshot: {
            revision: rev,
            rooms: [input.room],
            messages: { [input.room.id]: [historicalU1, ...(input.messages ?? [])] },
            activeRoomId: input.room.id,
            lastReadAtByRoom: {},
            deletedRoomIds: [],
            departments: [],
            deletedDepartmentIds: [],
          },
        };
      },
    });

    let u2Id = "";
    let u3Id = "";
    function NarrowWriteHarness({ roomId }: { readonly roomId: string }) {
      const controller = useRoomsController(roomId);
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              void controller
                .sendRoomMessage({ roomId, text: "Round u2", startWorkflow: true })
                .then((res) => {
                  if (res.ok && res.userMessageId) u2Id = res.userMessageId;
                });
            }}
          >
            Send U2
          </button>
          <button
            type="button"
            onClick={() => {
              controller.pauseWorkflow?.(u2Id);
            }}
          >
            Pause U2
          </button>
          <button
            type="button"
            onClick={() => {
              controller.resumeWorkflow?.(u2Id);
            }}
          >
            Resume U2
          </button>
          <button
            type="button"
            onClick={() => {
              controller.cancelWorkflow?.(u2Id);
            }}
          >
            Cancel U2
          </button>
          <button
            type="button"
            onClick={() => {
              void controller
                .sendRoomMessage({ roomId, text: "@Dev Step A -> @QA Step B" })
                .then((res) => {
                  if (res.ok && res.userMessageId) u3Id = res.userMessageId;
                });
            }}
          >
            Send U3 Relay
          </button>
          <button
            type="button"
            onClick={() => {
              controller.cancelRelay(u3Id);
            }}
          >
            Cancel U3 Relay
          </button>
        </div>
      );
    }

    try {
      await using screen = await render(<NarrowWriteHarness roomId={createdRoom.id} />);

      // 1. Send u2 -> commitRoom contains ONLY [u2], never u1, with expectedJson: null.
      await userEvent.click(screen.getByRole("button", { name: "Send U2" }));
      await vi.waitFor(() => expect(u2Id).not.toBe(""));
      const sendWrite = writes.find((w) => w.kind === "commit" && w.messageIds.includes(u2Id));
      expect(sendWrite?.messagesOnly).toBe(true);
      expect(sendWrite?.messageIds).toEqual([u2Id]);
      expect(sendWrite?.expectedMessageState).toEqual({ messageId: u2Id, expectedJson: null });

      // 2. Pause u2 -> upsertRoom contains ONLY [u2] + expectedMessageState.
      const beforePause = writes.length;
      await userEvent.click(screen.getByRole("button", { name: "Pause U2" }));
      await vi.waitFor(() => expect(writes.length).toBeGreaterThan(beforePause));
      const pauseWrite = writes[beforePause]!;
      expect(pauseWrite.messagesOnly).toBe(true);
      expect(pauseWrite.messageIds).toEqual([u2Id]);
      expect(pauseWrite.expectedMessageState?.messageId).toBe(u2Id);
      expect(pauseWrite.expectedMessageState?.expectedJson).toContain('"status":"running"');

      // 3. Resume u2 -> upsertRoom contains ONLY [u2] + expectedMessageState.
      const beforeResume = writes.length;
      await userEvent.click(screen.getByRole("button", { name: "Resume U2" }));
      await vi.waitFor(() => expect(writes.length).toBeGreaterThan(beforeResume));
      const resumeWrite = writes[beforeResume]!;
      expect(resumeWrite.messagesOnly).toBe(true);
      expect(resumeWrite.messageIds).toEqual([u2Id]);
      expect(resumeWrite.expectedMessageState?.messageId).toBe(u2Id);
      expect(resumeWrite.expectedMessageState?.expectedJson).toContain('"status":"paused"');

      // 4. Cancel u2 -> upsertRoom contains ONLY [u2] + expectedMessageState.
      const beforeCancelWf = writes.length;
      await userEvent.click(screen.getByRole("button", { name: "Cancel U2" }));
      await vi.waitFor(() => expect(writes.length).toBeGreaterThan(beforeCancelWf));
      const cancelWfWrite = writes[beforeCancelWf]!;
      expect(cancelWfWrite.messagesOnly).toBe(true);
      expect(cancelWfWrite.messageIds).toEqual([u2Id]);
      expect(cancelWfWrite.expectedMessageState?.messageId).toBe(u2Id);
      expect(cancelWfWrite.expectedMessageState?.expectedJson).toContain('"status":"running"');

      // 5. Send relay u3 & cancelRelay -> only [u3] in both writes (never u1 or u2).
      await userEvent.click(screen.getByRole("button", { name: "Send U3 Relay" }));
      await vi.waitFor(() => expect(u3Id).not.toBe(""));
      const sendU3Write = writes.find((w) => w.kind === "commit" && w.messageIds.includes(u3Id));
      expect(sendU3Write?.messageIds).toEqual([u3Id]);

      const beforeCancelRelay = writes.length;
      await userEvent.click(screen.getByRole("button", { name: "Cancel U3 Relay" }));
      await vi.waitFor(() => expect(writes.length).toBeGreaterThan(beforeCancelRelay));
      const cancelRelayWrite = writes[beforeCancelRelay]!;
      expect(cancelRelayWrite.messagesOnly).toBe(true);
      expect(cancelRelayWrite.messageIds).toEqual([u3Id]);
      expect(cancelRelayWrite.expectedMessageState?.messageId).toBe(u3Id);
      expect(cancelRelayWrite.expectedMessageState?.expectedJson).toContain('"status":"running"');

      // Globally assert historical u1 was NEVER included in ANY messagesOnly write.
      expect(writes.every((w) => !w.messageIds.includes(historicalU1.id))).toBe(true);
    } finally {
      registerRoomsSyncWriter(null);
    }
  });

  it("upgrades claimed attachments strictly on locally-owned originalAttachments without leaking spoofed synced attachments", async () => {
    using _state = acquireWorkflowTestState();
    const highModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", highModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", highModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", highModel),
    );
    hoisted.threadProjections.set(
      QA_THREAD_ID,
      makeInitialProjection(QA_THREAD_ID, "QA", highModel),
    );

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "Claimed Attachment Isolation Room",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          accent: "blue",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          accent: "violet",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-att-iso",
        name: "Claimed Attachment Isolation Workflow",
        budgetTier: "balanced",
        escalationPolicy: "hybrid",
        nodes: [
          { id: "n-1", kind: "handoff", label: "Build", memberKeys: [devKey] },
          { id: "n-2", kind: "review", label: "Audit", memberKeys: [qaKey] },
        ],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const createdRoom = created.room;

    const localUploadRef: RoomUploadedAttachmentRef = {
      environmentId: ENV_ID,
      attachmentId: "pending-local-1",
    };
    hoisted.uploadOverride = async () => ({
      ok: true,
      byEnvironment: new Map([[ENV_ID, []]]),
      messageAttachments: [
        {
          id: "att-local",
          type: "file" as const,
          name: "local-spec.txt",
          mimeType: "text/plain",
          sizeBytes: 64,
          uploads: [localUploadRef],
        },
      ],
      allocatedUploads: [localUploadRef],
    });

    function ClaimedAttHarness({ roomId }: { readonly roomId: string }) {
      const controller = useRoomsController(roomId);
      return (
        <button
          type="button"
          onClick={() => {
            void controller.sendRoomMessage({
              roomId,
              text: "Audit local spec",
              startWorkflow: true,
              attachments: [
                {
                  id: "draft-local-1",
                  type: "file",
                  name: "local-spec.txt",
                  mimeType: "text/plain",
                  sizeBytes: 64,
                  file: new File(["spec"], "local-spec.txt", { type: "text/plain" }),
                  previewUrl: "blob:local",
                },
              ],
            });
          }}
        >
          Send Local Attachment WF
        </button>
      );
    }

    try {
      await using screen = await render(<ClaimedAttHarness roomId={createdRoom.id} />);

      await userEvent.click(screen.getByRole("button", { name: "Send Local Attachment WF" }));
      await vi.waitFor(() => expect(hoisted.startTurnCalls).toHaveLength(1));
      const step0MsgId = hoisted.startTurnCalls[0]!.input.message.messageId;

      const timeline = readRoomsStorage().messages[createdRoom.id] ?? [];
      const user = timeline.find((entry) => entry.kind === "user");
      expect(user?.kind).toBe("user");
      if (user?.kind !== "user") return;

      // Sync snapshot injects a spoofed attachment into user.attachments before live claim arrives.
      const spoofedUser: RoomUserMessage = {
        ...user,
        attachments: [
          ...(user.attachments ?? []),
          {
            id: "att-spoofed",
            type: "file",
            name: "spoofed-evil.txt",
            mimeType: "text/plain",
            sizeBytes: 99,
            uploads: [{ environmentId: ENV_ID, attachmentId: "claimed-spoofed-evil" }],
          },
        ],
      };
      applySyncedRoomsSnapshot({
        rooms: [createdRoom],
        messages: { [createdRoom.id]: [spoofedUser] },
        activeRoomId: createdRoom.id,
        lastReadAtByRoom: {},
        deletedRoomIds: [],
      });

      // Live thread projection claims att-local (replacing pending-local-1 with claimed-local-perm-1)
      // and completes Dev's run.
      const existingProj = hoisted.threadProjections.get(DEV_THREAD_ID)!;
      const now = existingProj.projection.updatedAt;
      const runId = RunId.make(`run-${DEV_THREAD_ID}-att-1`);
      const replyMsgId = MessageId.make(`reply-${DEV_THREAD_ID}-att-1`);
      hoisted.threadProjections.set(DEV_THREAD_ID, {
        environmentId: ENV_ID,
        projection: {
          ...existingProj.projection,
          runs: [
            ...existingProj.projection.runs,
            {
              id: runId,
              threadId: DEV_THREAD_ID,
              ordinal: 1,
              providerInstanceId: highModel.instanceId,
              modelSelection: highModel,
              providerThreadId: null,
              userMessageId: step0MsgId,
              rootNodeId: null,
              activeAttemptId: null,
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          ],
          messages: [
            ...existingProj.projection.messages,
            {
              id: step0MsgId,
              role: "user",
              text: "Audit local spec",
              attachments: [
                {
                  type: "file",
                  id: "claimed-local-perm-1",
                  name: "local-spec.txt",
                  mimeType: "text/plain",
                  sizeBytes: 64,
                },
              ],
              createdAt: now,
              updatedAt: now,
              streaming: false,
            } as never,
            {
              id: replyMsgId,
              role: "assistant",
              text: "Local build ready",
              attachments: [],
              createdAt: now,
              updatedAt: now,
              streaming: false,
            } as never,
          ],
          turnItems: [
            ...existingProj.projection.turnItems,
            {
              id: `item-${DEV_THREAD_ID}-att-1` as never,
              type: "assistant_message",
              runId,
              messageId: replyMsgId,
              text: "Local build ready",
              textOmitted: false,
              streaming: false,
              startedAt: now,
              updatedAt: now,
            } as never,
          ],
        },
      });
      if (hoisted.threadAtomVersion) {
        appAtomRegistry.set(
          hoisted.threadAtomVersion,
          appAtomRegistry.get(hoisted.threadAtomVersion) + 1,
        );
      }

      // Step 1 dispatches to QA with ONLY the upgraded claimed-local-perm-1 (NEVER att-spoofed).
      await vi.waitFor(() => expect(hoisted.startTurnCalls).toHaveLength(2));
      const step1Call = hoisted.startTurnCalls[1]!;
      expect(step1Call.input.threadId).toBe(QA_THREAD_ID);
      expect(step1Call.input.message.attachments?.map((att) => att.id)).toEqual([
        "claimed-local-perm-1",
      ]);
      expect(step1Call.input.message.text).not.toContain("spoofed-evil.txt");
    } finally {
      hoisted.uploadOverride = null;
    }
  });

  it("retries cancelWorkflow on CAS conflict after an in-flight continuation commits first, keeping server and UI stably cancelled with 0 startTurn", async () => {
    using _state = acquireWorkflowTestState();
    const highModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", highModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", highModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", highModel),
    );
    hoisted.threadProjections.set(
      QA_THREAD_ID,
      makeInitialProjection(QA_THREAD_ID, "QA", highModel),
    );

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const serverRoom = {
      id: "room-cancel-cas-retry",
      name: "Cancel CAS Retry Room",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          accent: "blue" as const,
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          accent: "violet" as const,
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-cancel-cas",
        name: "Cancel CAS Workflow",
        budgetTier: "balanced" as const,
        escalationPolicy: "hybrid" as const,
        nodes: [
          { id: "n-1", kind: "handoff" as const, label: "Build", memberKeys: [devKey] },
          { id: "n-2", kind: "review" as const, label: "Audit", memberKeys: [qaKey] },
        ],
      },
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
    };

    let serverSnapshot: WorkspaceOrgSnapshot = {
      ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
      revision: 1,
      rooms: [serverRoom],
      messages: { [serverRoom.id]: [] },
      activeRoomId: serverRoom.id,
    };
    let holdContinuation = false;
    const heldContinuation: { release: (() => void) | null } = { release: null };
    let conflictCount = 0;

    const sessionListeners = new Set<(session: unknown | null) => void>();
    const stopBridge = createWorkspaceOrgSyncBridge({
      storage: localStorage,
      subscribeEnvironmentId(listener) {
        listener(ENV_ID);
        return () => {};
      },
      subscribeSession(_env, listener) {
        sessionListeners.add(listener);
        return () => sessionListeners.delete(listener);
      },
      subscribeEvents: () => () => {},
      subscribeCanOperate(_env, listener) {
        listener(true);
        return () => {};
      },
      readCanOperate: () => true,
      getSnapshot: async () => serverSnapshot,
      mergeImport: async () => ({ ok: true, snapshot: serverSnapshot }),
      deleteRoom: async () => ({ ok: true, snapshot: serverSnapshot }),
      updateRoomMeta: async () => ({ ok: true, snapshot: serverSnapshot }),
      upsertDepartment: async () => ({ ok: true, snapshot: serverSnapshot }),
      upsertDepartments: async () => ({ ok: true, snapshot: serverSnapshot }),
      deleteDepartment: async () => ({ ok: true, snapshot: serverSnapshot }),
      async upsertRoom(_env, input) {
        const incoming = input.messages ?? [];
        const isContinuationWrite = incoming.some(
          (entry) =>
            entry.kind === "user" &&
            entry.workflowRun?.currentNodeIndex === 1 &&
            entry.workflowRun.status === "running",
        );
        if (holdContinuation && isContinuationWrite) {
          holdContinuation = false;
          await new Promise<void>((resolve) => {
            heldContinuation.release = resolve;
          });
        }
        const existingTimeline = serverSnapshot.messages[input.room.id] ?? [];
        if (input.expectedMessageState !== undefined) {
          const { messageId, expectedJson } = input.expectedMessageState;
          const currentMsg = existingTimeline.find((m) => m.id === messageId);
          if (expectedJson === null) {
            if (currentMsg !== undefined) {
              conflictCount += 1;
              return { ok: false, conflict: true, error: "Message already exists." };
            }
          } else if (currentMsg === undefined || JSON.stringify(currentMsg) !== expectedJson) {
            conflictCount += 1;
            return { ok: false, conflict: true, error: "Message changed concurrently." };
          }
        }
        const mergedById = new Map<string, WorkspaceRoomMessage>(
          existingTimeline.map((entry) => [entry.id, entry] as const),
        );
        for (const msg of incoming) {
          mergedById.set(msg.id, msg);
        }
        serverSnapshot = {
          ...serverSnapshot,
          revision: serverSnapshot.revision + 1,
          messages: {
            ...serverSnapshot.messages,
            [input.room.id]: [...mergedById.values()],
          },
        };
        return { ok: true, snapshot: serverSnapshot };
      },
    });

    function CancelCasHarness({ roomId }: { readonly roomId: string }) {
      const controller = useRoomsController(roomId);
      const user = controller.timeline.find((entry) => entry.kind === "user");
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              void controller.sendRoomMessage({
                roomId,
                text: "Run CAS cancel test",
                startWorkflow: true,
              });
            }}
          >
            Start CAS WF
          </button>
          <button
            type="button"
            onClick={() => {
              if (user?.kind === "user") controller.cancelWorkflow?.(user.id);
            }}
          >
            Cancel CAS WF
          </button>
          <span data-testid="cas-wf-status">
            {user?.kind === "user" ? (user.workflowRun?.status ?? "none") : "empty"}
          </span>
        </div>
      );
    }

    try {
      for (const listener of sessionListeners) listener({ id: "cas-session-1" });
      await vi.waitFor(() =>
        expect(readRoomsStorage().rooms.some((r) => r.id === serverRoom.id)).toBe(true),
      );

      await using screen = await render(<CancelCasHarness roomId={serverRoom.id} />);

      await userEvent.click(screen.getByRole("button", { name: "Start CAS WF" }));
      await vi.waitFor(() => expect(hoisted.startTurnCalls).toHaveLength(1));
      const step0MsgId = hoisted.startTurnCalls[0]!.input.message.messageId;

      // Hold the continuation commit on the server, then complete Dev's step 0.
      holdContinuation = true;
      completeThreadTurn(DEV_THREAD_ID, step0MsgId, "Dev step 0 done", highModel, 1);
      await vi.waitFor(() => expect(heldContinuation.release).not.toBeNull());

      // Trigger cancelWorkflow while continuation is still in flight (cancel queues with old CAS state).
      await userEvent.click(screen.getByRole("button", { name: "Cancel CAS WF" }));
      await vi.waitFor(() =>
        expect(screen.getByTestId("cas-wf-status").element().textContent).toBe("cancelled"),
      );

      // Release continuation -> continuation commits first (currentNodeIndex=1, running), then cancel
      // hits CAS conflict, fetches latest snapshot, rebases cancel onto currentNodeIndex=1, and succeeds!
      heldContinuation.release?.();
      await vi.waitFor(() => {
        const storedUser = (serverSnapshot.messages[serverRoom.id] ?? []).find(
          (entry) => entry.kind === "user",
        );
        expect(storedUser?.kind === "user" ? storedUser.workflowRun?.status : null).toBe(
          "cancelled",
        );
      });

      expect(conflictCount).toBeGreaterThanOrEqual(1);
      expect(screen.getByTestId("cas-wf-status").element().textContent).toBe("cancelled");
      expect(hoisted.startTurnCalls).toHaveLength(1);
      expect(hoisted.startTurnCalls.some((call) => call.input.threadId === QA_THREAD_ID)).toBe(
        false,
      );
      const finalServerUser = (serverSnapshot.messages[serverRoom.id] ?? []).find(
        (entry): entry is RoomUserMessage => entry.kind === "user",
      );
      expect(finalServerUser).toBeDefined();
      expect(
        finalServerUser!.deliveries.some(
          (delivery) => delivery.status === "queued" && delivery.runId === undefined,
        ),
      ).toBe(false);
      expect(isPendingRoomMessage(finalServerUser!)).toBe(false);
      expect(deriveRoomBadgeSummary([finalServerUser!], undefined).runningCount).toBe(0);
    } finally {
      stopBridge();
      registerRoomsSyncWriter(null);
    }
  });

  it("clears undispatched queued deliveries on cancel while keeping dispatched running deliveries, and surfaces cancel CAS retry exhaustion", async () => {
    using _state = acquireWorkflowTestState();
    const highModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", highModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", highModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", highModel),
    );
    hoisted.threadProjections.set(
      QA_THREAD_ID,
      makeInitialProjection(QA_THREAD_ID, "QA", highModel),
    );

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;

    // Part A: Mixed dispatched running delivery + undispatched queued delivery -> cancel keeps
    // dispatched running delivery intact and clears only the undispatched queued entry.
    const mixedRoomId = "room-cancel-mixed-deliveries";
    const mixedRoom = {
      id: mixedRoomId,
      name: "Cancel Mixed Deliveries Room",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          accent: "blue" as const,
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          accent: "violet" as const,
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-mixed-cancel",
        name: "Mixed Cancel Workflow",
        budgetTier: "balanced" as const,
        escalationPolicy: "hybrid" as const,
        nodes: [
          { id: "n-1", kind: "handoff" as const, label: "Build", memberKeys: [devKey] },
          { id: "n-2", kind: "review" as const, label: "Audit", memberKeys: [qaKey] },
        ],
      },
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
    };

    const mixedUser: RoomUserMessage = {
      id: "user-mixed-cancel",
      kind: "user",
      text: "Run mixed cancel",
      createdAt: "2026-12-08T00:00:05.000Z",
      targetMemberKeys: [devKey],
      broadcastAll: false,
      routedToDefaultOwner: false,
      deliveries: [
        {
          memberKey: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          commandId: "cmd-dispatched-running",
          messageId: "msg-dispatched-running",
          status: "running",
          runId: "run-active-1",
          updatedAt: "2026-12-08T00:00:06.000Z",
        },
        {
          memberKey: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          commandId: "cmd-undispatched-queued",
          messageId: "msg-undispatched-queued",
          status: "queued",
          updatedAt: "2026-12-08T00:00:07.000Z",
        },
      ],
      workflowRun: {
        workflowId: "wf-mixed-cancel",
        workflowName: "Mixed Cancel Workflow",
        escalationPolicy: "hybrid",
        status: "running",
        currentNodeIndex: 1,
        nodes: mixedRoom.workflow.nodes,
        originalPrompt: "Run mixed cancel",
        rejectRoundsByNode: {},
        tier1EscalatedNodes: [],
        outputsByNodeId: {},
        escalationBrief: null,
        events: [],
      },
    };

    const queuedOnlyUser: RoomUserMessage = {
      id: "user-queued-only-relay",
      kind: "user",
      text: "@Dev step 1 -> @QA step 2",
      createdAt: "2026-12-08T00:00:08.000Z",
      targetMemberKeys: [devKey],
      broadcastAll: false,
      routedToDefaultOwner: false,
      deliveries: [
        {
          memberKey: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          commandId: "cmd-relay-queued",
          messageId: "msg-relay-queued",
          status: "queued",
          updatedAt: "2026-12-08T00:00:08.000Z",
        },
      ],
      relay: {
        status: "running",
        currentStepIndex: 0,
        steps: [
          {
            memberKey: devKey,
            alias: "Dev",
            ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
            instruction: "step 1",
            deliveryCommandId: "cmd-relay-queued",
            status: "running",
          },
          {
            memberKey: qaKey,
            alias: "QA",
            ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
            instruction: "step 2",
            status: "pending",
          },
        ],
      },
    };

    applySyncedRoomsSnapshot({
      rooms: [mixedRoom],
      messages: { [mixedRoomId]: [mixedUser, queuedOnlyUser] },
      activeRoomId: mixedRoomId,
      lastReadAtByRoom: {},
      deletedRoomIds: [],
    });

    function MixedCancelHarness({ roomId }: { readonly roomId: string }) {
      const controller = useRoomsController(roomId);
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              void controller.cancelWorkflow?.(mixedUser.id);
            }}
          >
            Cancel Mixed WF
          </button>
          <button
            type="button"
            onClick={() => {
              void controller.cancelRelay(queuedOnlyUser.id);
            }}
          >
            Cancel Queued Relay
          </button>
        </div>
      );
    }

    {
      await using screen = await render(<MixedCancelHarness roomId={mixedRoomId} />);
      await userEvent.click(screen.getByRole("button", { name: "Cancel Mixed WF" }));
      await userEvent.click(screen.getByRole("button", { name: "Cancel Queued Relay" }));
    }

    const storedMixed = (readRoomsStorage().messages[mixedRoomId] ?? []).find(
      (entry): entry is RoomUserMessage => entry.kind === "user" && entry.id === mixedUser.id,
    );
    expect(storedMixed?.workflowRun?.status).toBe("cancelled");
    expect(storedMixed?.deliveries).toHaveLength(2);
    expect(storedMixed?.deliveries[0]?.commandId).toBe("cmd-dispatched-running");
    expect(storedMixed?.deliveries[0]?.status).toBe("running");
    expect(storedMixed?.deliveries[0]?.runId).toBe("run-active-1");
    expect(storedMixed?.deliveries[1]?.commandId).toBe("cmd-undispatched-queued");
    expect(storedMixed?.deliveries[1]?.status).toBe("cancelled");
    expect(storedMixed?.deliveries[1]?.runId).toBeUndefined();

    const storedRelay = (readRoomsStorage().messages[mixedRoomId] ?? []).find(
      (entry): entry is RoomUserMessage => entry.kind === "user" && entry.id === queuedOnlyUser.id,
    );
    expect(storedRelay?.relay?.status).toBe("cancelled");
    expect(storedRelay?.deliveries).toHaveLength(1);
    expect(storedRelay?.deliveries[0]?.commandId).toBe("cmd-relay-queued");
    expect(storedRelay?.deliveries[0]?.status).toBe("cancelled");
    expect(isPendingRoomMessage(storedRelay!)).toBe(false);
    expect(deriveRoomBadgeSummary([storedRelay!], undefined).runningCount).toBe(0);

    // Part B: Persistent CAS conflicts exhaust all 3 cancel attempts (1 initial + 2 retries),
    // return explicit failure, raise an error toast, and keep local execution revoked (0 QA turns).
    const conflictRoomId = "room-cancel-cas-exhaust";
    const conflictRoom = {
      ...mixedRoom,
      id: conflictRoomId,
      name: "Cancel CAS Exhaust Room",
    };
    let serverSnapshot: WorkspaceOrgSnapshot = {
      ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
      revision: 1,
      rooms: [conflictRoom],
      messages: { [conflictRoomId]: [] },
      activeRoomId: conflictRoomId,
    };
    let cancelUpsertAttempts = 0;
    let cancelResult: { readonly ok: boolean; readonly error?: string } | null = null;
    const toastSpy = vi.spyOn(toastManager, "add");
    const sessionListeners = new Set<(session: unknown | null) => void>();
    const stopBridge = createWorkspaceOrgSyncBridge({
      storage: localStorage,
      subscribeEnvironmentId(listener) {
        listener(ENV_ID);
        return () => {};
      },
      subscribeSession(_env, listener) {
        sessionListeners.add(listener);
        return () => sessionListeners.delete(listener);
      },
      subscribeEvents: () => () => {},
      subscribeCanOperate(_env, listener) {
        listener(true);
        return () => {};
      },
      readCanOperate: () => true,
      getSnapshot: async () => serverSnapshot,
      mergeImport: async () => ({ ok: true, snapshot: serverSnapshot }),
      deleteRoom: async () => ({ ok: true, snapshot: serverSnapshot }),
      updateRoomMeta: async () => ({ ok: true, snapshot: serverSnapshot }),
      upsertDepartment: async () => ({ ok: true, snapshot: serverSnapshot }),
      upsertDepartments: async () => ({ ok: true, snapshot: serverSnapshot }),
      deleteDepartment: async () => ({ ok: true, snapshot: serverSnapshot }),
      async upsertRoom(_env, input) {
        const incoming = input.messages ?? [];
        const isCancelWrite = incoming.some(
          (entry) => entry.kind === "user" && entry.workflowRun?.status === "cancelled",
        );
        if (isCancelWrite) {
          cancelUpsertAttempts += 1;
          return { ok: false, conflict: true, error: "Persistent CAS conflict." };
        }
        const existingTimeline = serverSnapshot.messages[input.room.id] ?? [];
        const mergedById = new Map<string, WorkspaceRoomMessage>(
          existingTimeline.map((entry) => [entry.id, entry] as const),
        );
        for (const msg of incoming) {
          mergedById.set(msg.id, msg);
        }
        serverSnapshot = {
          ...serverSnapshot,
          revision: serverSnapshot.revision + 1,
          messages: {
            ...serverSnapshot.messages,
            [input.room.id]: [...mergedById.values()],
          },
        };
        return { ok: true, snapshot: serverSnapshot };
      },
    });

    function CancelExhaustHarness({ roomId }: { readonly roomId: string }) {
      const controller = useRoomsController(roomId);
      const user = controller.timeline.find((entry) => entry.kind === "user");
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              void controller.sendRoomMessage({
                roomId,
                text: "Run exhaust test",
                startWorkflow: true,
              });
            }}
          >
            Start Exhaust WF
          </button>
          <button
            type="button"
            onClick={() => {
              if (user?.kind === "user") {
                void controller.cancelWorkflow?.(user.id).then((res) => {
                  cancelResult = res;
                });
              }
            }}
          >
            Cancel Exhaust WF
          </button>
        </div>
      );
    }

    try {
      for (const listener of sessionListeners) listener({ id: "exhaust-session-1" });
      await vi.waitFor(() =>
        expect(readRoomsStorage().rooms.some((r) => r.id === conflictRoomId)).toBe(true),
      );

      await using screen = await render(<CancelExhaustHarness roomId={conflictRoomId} />);
      await userEvent.click(screen.getByRole("button", { name: "Start Exhaust WF" }));
      await vi.waitFor(() => expect(hoisted.startTurnCalls).toHaveLength(1));
      const step0MsgId = hoisted.startTurnCalls[0]!.input.message.messageId;

      await userEvent.click(screen.getByRole("button", { name: "Cancel Exhaust WF" }));
      await vi.waitFor(() => expect(cancelResult).not.toBeNull());

      expect(cancelUpsertAttempts).toBe(3);
      expect(cancelResult).toEqual({ ok: false, error: "Persistent CAS conflict." });
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "error",
          description: "Persistent CAS conflict.",
        }),
      );

      // Even after reconcileConflict restored server's running snapshot, completing Dev step 0
      // MUST NOT trigger any QA turn because local execution authorization stays revoked.
      completeThreadTurn(DEV_THREAD_ID, step0MsgId, "Late dev output", highModel, 1);
      await vi.waitFor(() => {
        const timeline = readRoomsStorage().messages[conflictRoomId] ?? [];
        expect(
          timeline.some(
            (entry) =>
              entry.kind === "assistant" &&
              entry.text.includes("Late dev output") &&
              !entry.streaming,
          ),
        ).toBe(true);
      });
      expect(hoisted.startTurnCalls).toHaveLength(1);
      expect(hoisted.startTurnCalls.some((call) => call.input.threadId === QA_THREAD_ID)).toBe(
        false,
      );
    } finally {
      toastSpy.mockRestore();
      stopBridge();
      registerRoomsSyncWriter(null);
    }
  });

  it("preserves in-flight startTurn queued delivery on cancel while dropping truly undispatched queued delivery, and reconciles delayed reply without auto-continuing", async () => {
    using _state = acquireWorkflowTestState();
    const highModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", highModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", highModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", highModel),
    );
    hoisted.threadProjections.set(
      QA_THREAD_ID,
      makeInitialProjection(QA_THREAD_ID, "QA", highModel),
    );

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "In-Flight Cancel Reconcile Room",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          accent: "blue",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          accent: "violet",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-inflight-cancel",
        name: "In-Flight Cancel Workflow",
        budgetTier: "balanced",
        escalationPolicy: "hybrid",
        nodes: [
          { id: "n-1", kind: "handoff", label: "Build", memberKeys: [devKey] },
          { id: "n-2", kind: "review", label: "Audit", memberKeys: [qaKey] },
        ],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const room = created.room;

    // Hold Dev's startTurn RPC in-flight before receipt/projection arrives.
    let releaseStartTurn: (() => void) | null = null;
    const startTurnPromise = new Promise<void>((resolve) => {
      releaseStartTurn = resolve;
    });
    hoisted.startTurnGate = () => startTurnPromise;

    function InFlightCancelHarness({ roomId }: { readonly roomId: string }) {
      const controller = useRoomsController(roomId);
      const user = controller.timeline.find((entry) => entry.kind === "user");
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              void controller.sendRoomMessage({
                roomId,
                text: "Run in-flight cancel test",
                startWorkflow: true,
              });
            }}
          >
            Start InFlight WF
          </button>
          <button
            type="button"
            onClick={() => {
              if (user?.kind === "user") {
                void controller.cancelWorkflow?.(user.id);
              }
            }}
          >
            Cancel InFlight WF
          </button>
          <span data-testid="inflight-wf-status">
            {user?.kind === "user" ? (user.workflowRun?.status ?? "none") : "empty"}
          </span>
        </div>
      );
    }

    await using screen = await render(<InFlightCancelHarness roomId={room.id} />);

    // 1. Trigger workflow -> Dev's startTurn RPC is invoked and held in-flight (queued, no runId).
    await userEvent.click(screen.getByRole("button", { name: "Start InFlight WF" }));
    await vi.waitFor(() => expect(hoisted.startTurnCalls).toHaveLength(1));
    const devCall = hoisted.startTurnCalls[0]!;
    const devCommandId = devCall.input.commandId;
    const devMessageId = devCall.input.message.messageId;

    // 2. Append a second truly undispatched queued delivery onto the same user message.
    const currentState = readRoomsStorage();
    const currentUser = (currentState.messages[room.id] ?? []).find(
      (entry): entry is RoomUserMessage => entry.kind === "user",
    );
    expect(currentUser).toBeDefined();
    expect(currentUser!.deliveries).toHaveLength(1);
    expect(currentUser!.deliveries[0]?.status).toBe("queued");
    expect(currentUser!.deliveries[0]?.runId).toBeUndefined();

    const userWithSiblingQueued: RoomUserMessage = {
      ...currentUser!,
      deliveries: [
        ...currentUser!.deliveries,
        {
          memberKey: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          commandId: "cmd-truly-undispatched",
          messageId: "msg-truly-undispatched",
          status: "queued",
          updatedAt: "2026-12-08T00:00:09.000Z",
        },
      ],
    };
    applySyncedRoomsSnapshot({
      rooms: currentState.rooms,
      messages: { [room.id]: [userWithSiblingQueued] },
      activeRoomId: room.id,
      lastReadAtByRoom: {},
      deletedRoomIds: [],
    });

    // 3. Cancel workflow while Dev's startTurn RPC is still pending receipt/projection.
    await userEvent.click(screen.getByRole("button", { name: "Cancel InFlight WF" }));
    await vi.waitFor(() =>
      expect(screen.getByTestId("inflight-wf-status").element().textContent).toBe("cancelled"),
    );

    // Both deliveries remain preserved with status="cancelled" (retaining commandId for reconciliation).
    const afterCancelUser = (readRoomsStorage().messages[room.id] ?? []).find(
      (entry): entry is RoomUserMessage => entry.kind === "user",
    );
    expect(afterCancelUser?.workflowRun?.status).toBe("cancelled");
    expect(afterCancelUser?.deliveries.map((entry) => entry.commandId)).toEqual([
      devCommandId,
      "cmd-truly-undispatched",
    ]);
    expect(afterCancelUser?.deliveries.every((entry) => entry.status === "cancelled")).toBe(true);
    expect(isPendingRoomMessage(afterCancelUser!)).toBe(false);
    expect(deriveRoomBadgeSummary([afterCancelUser!], undefined).runningCount).toBe(0);

    // 4. Release startTurn receipt and push delayed thread projection run + real assistant reply.
    hoisted.startTurnGate = null;
    (releaseStartTurn as (() => void) | null)?.();
    completeThreadTurn(DEV_THREAD_ID, devMessageId, "Reply from in-flight run", highModel, 1);

    await vi.waitFor(() => {
      const timeline = readRoomsStorage().messages[room.id] ?? [];
      const archivedAssistant = timeline.find(
        (entry) =>
          entry.kind === "assistant" &&
          entry.text.includes("Reply from in-flight run") &&
          !entry.streaming,
      );
      const updatedUser = timeline.find((entry): entry is RoomUserMessage => entry.kind === "user");
      expect(archivedAssistant).toBeDefined();
      expect(updatedUser?.deliveries[0]?.status).toBe("completed");
      expect(updatedUser?.deliveries[0]?.runId).toBeDefined();
      expect(updatedUser?.deliveries[1]?.status).toBe("cancelled");
    });

    // 5. Auto-continuation remains blocked because workflow was cancelled (0 QA startTurn calls).
    expect(hoisted.startTurnCalls).toHaveLength(1);
    expect(hoisted.startTurnCalls.some((call) => call.input.threadId === QA_THREAD_ID)).toBe(false);
  });

  it('reconciles delayed reply across independent clients after Client B cancels an in-flight queued delivery as status="cancelled"', async () => {
    using _state = acquireWorkflowTestState();
    const highModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", highModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", highModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", highModel),
    );
    hoisted.threadProjections.set(
      QA_THREAD_ID,
      makeInitialProjection(QA_THREAD_ID, "QA", highModel),
    );

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const roomId = "room-cross-client-cancel";
    const sharedRoom = {
      id: roomId,
      name: "Cross-Client Cancel Room",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          accent: "blue" as const,
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          accent: "violet" as const,
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-cross-client-cancel",
        name: "Cross-Client Cancel Workflow",
        budgetTier: "balanced" as const,
        escalationPolicy: "hybrid" as const,
        nodes: [
          { id: "n-1", kind: "handoff" as const, label: "Build", memberKeys: [devKey] },
          { id: "n-2", kind: "review" as const, label: "Audit", memberKeys: [qaKey] },
        ],
      },
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
    };

    let serverSnapshot: WorkspaceOrgSnapshot = {
      ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
      revision: 1,
      rooms: [sharedRoom],
      messages: { [roomId]: [] },
      activeRoomId: roomId,
    };
    const sessionA = { id: "client-a-session" };
    const sessionListeners = new Set<(session: unknown | null) => void>();
    const eventListeners = new Set<
      (frame: {
        readonly session: unknown;
        readonly event: { readonly revision: number; readonly updatedAt: string };
      }) => void
    >();

    const stopBridge = createWorkspaceOrgSyncBridge({
      storage: localStorage,
      subscribeEnvironmentId(listener) {
        listener(ENV_ID);
        return () => {};
      },
      subscribeSession(_env, listener) {
        sessionListeners.add(listener);
        return () => sessionListeners.delete(listener);
      },
      subscribeEvents(_env, listener) {
        eventListeners.add(listener);
        return () => eventListeners.delete(listener);
      },
      subscribeCanOperate(_env, listener) {
        listener(true);
        return () => {};
      },
      readCanOperate: () => true,
      getSnapshot: async () => serverSnapshot,
      mergeImport: async () => ({ ok: true, snapshot: serverSnapshot }),
      deleteRoom: async () => ({ ok: true, snapshot: serverSnapshot }),
      updateRoomMeta: async () => ({ ok: true, snapshot: serverSnapshot }),
      upsertDepartment: async () => ({ ok: true, snapshot: serverSnapshot }),
      upsertDepartments: async () => ({ ok: true, snapshot: serverSnapshot }),
      deleteDepartment: async () => ({ ok: true, snapshot: serverSnapshot }),
      async upsertRoom(_env, input) {
        const existingTimeline = serverSnapshot.messages[input.room.id] ?? [];
        const mergedById = new Map<string, WorkspaceRoomMessage>(
          existingTimeline.map((entry) => [entry.id, entry] as const),
        );
        for (const msg of input.messages ?? []) {
          mergedById.set(msg.id, msg);
        }
        serverSnapshot = {
          ...serverSnapshot,
          revision: serverSnapshot.revision + 1,
          messages: {
            ...serverSnapshot.messages,
            [input.room.id]: [...mergedById.values()],
          },
        };
        return { ok: true, snapshot: serverSnapshot };
      },
    });

    // Hold Client A's Dev startTurn RPC pending before receipt/projection arrives.
    let releaseClientAStartTurn: (() => void) | null = null;
    const clientAStartTurnPromise = new Promise<void>((resolve) => {
      releaseClientAStartTurn = resolve;
    });
    hoisted.startTurnGate = () => clientAStartTurnPromise;

    function ClientAHarness() {
      const controller = useRoomsController(roomId);
      const user = controller.timeline.find((entry) => entry.kind === "user");
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              void controller.sendRoomMessage({
                roomId,
                text: "Run cross-client cancel test",
                startWorkflow: true,
              });
            }}
          >
            Client A Start WF
          </button>
          <span data-testid="cross-wf-status">
            {user?.kind === "user" ? (user.workflowRun?.status ?? "none") : "empty"}
          </span>
          <span data-testid="cross-delivery-status">
            {user?.kind === "user" ? (user.deliveries[0]?.status ?? "none") : "empty"}
          </span>
        </div>
      );
    }

    try {
      for (const listener of sessionListeners) listener(sessionA);
      await vi.waitFor(() =>
        expect(readRoomsStorage().rooms.some((r) => r.id === roomId)).toBe(true),
      );

      await using screen = await render(<ClientAHarness />);

      // 1. Client A starts workflow step 0; startTurn RPC is held in-flight while shared server
      // persists the delivery as status="queued", runId=undefined.
      await userEvent.click(screen.getByRole("button", { name: "Client A Start WF" }));
      await vi.waitFor(() => expect(hoisted.startTurnCalls).toHaveLength(1));
      const devCall = hoisted.startTurnCalls[0]!;
      const devCommandId = devCall.input.commandId;
      const devMessageId = devCall.input.message.messageId;

      const serverUserBeforeCancel = (serverSnapshot.messages[roomId] ?? []).find(
        (entry): entry is RoomUserMessage => entry.kind === "user",
      );
      expect(serverUserBeforeCancel).toBeDefined();
      expect(serverUserBeforeCancel!.deliveries).toHaveLength(1);
      expect(serverUserBeforeCancel!.deliveries[0]?.commandId).toBe(devCommandId);
      expect(serverUserBeforeCancel!.deliveries[0]?.status).toBe("queued");
      expect(serverUserBeforeCancel!.deliveries[0]?.runId).toBeUndefined();

      // 2. Independent Client B (isolated pure cancel transform with zero access to Client A's
      // module-level in-flight state) cancels the shared user record and commits to the server.
      const cancelledByClientB = cancelRoomWorkflowMessage(
        structuredClone(serverUserBeforeCancel!),
        "2026-12-08T00:01:00.000Z",
      );
      expect(cancelledByClientB.workflowRun?.status).toBe("cancelled");
      expect(cancelledByClientB.deliveries).toHaveLength(1);
      expect(cancelledByClientB.deliveries[0]?.commandId).toBe(devCommandId);
      expect(cancelledByClientB.deliveries[0]?.status).toBe("cancelled");
      expect(cancelledByClientB.deliveries[0]?.runId).toBeUndefined();
      expect(isPendingRoomMessage(cancelledByClientB)).toBe(false);
      expect(deriveRoomBadgeSummary([cancelledByClientB], undefined).runningCount).toBe(0);

      serverSnapshot = {
        ...serverSnapshot,
        revision: serverSnapshot.revision + 1,
        messages: {
          ...serverSnapshot.messages,
          [roomId]: [cancelledByClientB],
        },
      };

      // 3. Broadcast Client B's cancel snapshot back to Client A through workspaceOrgSync.
      for (const listener of eventListeners) {
        listener({
          session: sessionA,
          event: { revision: serverSnapshot.revision, updatedAt: "2026-12-08T00:01:00.000Z" },
        });
      }
      await vi.waitFor(() => {
        expect(screen.getByTestId("cross-wf-status").element().textContent).toBe("cancelled");
        expect(screen.getByTestId("cross-delivery-status").element().textContent).toBe("cancelled");
      });

      // 4. Release Client A's delayed startTurn receipt and push the real thread projection run +
      // assistant reply. reconcileRoomThreads MUST match the preserved commandId/messageId on the
      // status="cancelled" delivery, archive the reply, keep workflowRun="cancelled", and fire 0 QA turns.
      hoisted.startTurnGate = null;
      (releaseClientAStartTurn as (() => void) | null)?.();
      completeThreadTurn(DEV_THREAD_ID, devMessageId, "Delayed cross-client reply", highModel, 1);

      await vi.waitFor(() => {
        const timeline = readRoomsStorage().messages[roomId] ?? [];
        const archivedAssistant = timeline.find(
          (entry) =>
            entry.kind === "assistant" &&
            entry.text.includes("Delayed cross-client reply") &&
            !entry.streaming,
        );
        const reconciledUser = timeline.find(
          (entry): entry is RoomUserMessage => entry.kind === "user",
        );
        expect(archivedAssistant).toBeDefined();
        expect(reconciledUser?.workflowRun?.status).toBe("cancelled");
        expect(reconciledUser?.deliveries[0]?.commandId).toBe(devCommandId);
        expect(reconciledUser?.deliveries[0]?.status).toBe("completed");
        expect(reconciledUser?.deliveries[0]?.runId).toBeDefined();
      });

      await vi.waitFor(() => {
        const serverTimeline = serverSnapshot.messages[roomId] ?? [];
        expect(
          serverTimeline.some(
            (entry) =>
              entry.kind === "assistant" && entry.text.includes("Delayed cross-client reply"),
          ),
        ).toBe(true);
        const serverUser = serverTimeline.find(
          (entry): entry is RoomUserMessage => entry.kind === "user",
        );
        expect(serverUser?.workflowRun?.status).toBe("cancelled");
        expect(serverUser?.deliveries[0]?.status).toBe("completed");
        expect(serverUser?.deliveries[0]?.runId).toBeDefined();
      });

      expect(hoisted.startTurnCalls).toHaveLength(1);
      expect(hoisted.startTurnCalls.some((call) => call.input.threadId === QA_THREAD_ID)).toBe(
        false,
      );
    } finally {
      stopBridge();
      registerRoomsSyncWriter(null);
    }
  });

  it("ignores stale failed slot attempts mixed in by sync during retryDelivery and advances to step 1 (QA) when the retry attempt completes", async () => {
    using _state = acquireWorkflowTestState();
    const highModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", highModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", highModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", highModel),
    );
    hoisted.threadProjections.set(
      QA_THREAD_ID,
      makeInitialProjection(QA_THREAD_ID, "QA", highModel),
    );

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "Retry Slot Precedence Room",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          accent: "blue",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          accent: "violet",
          joinedAt: "2026-12-08T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-retry-slot",
        name: "Retry Slot Workflow",
        budgetTier: "balanced",
        escalationPolicy: "hybrid",
        nodes: [
          { id: "n-1", kind: "handoff", label: "Build", memberKeys: [devKey] },
          { id: "n-2", kind: "review", label: "Audit", memberKeys: [qaKey] },
        ],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const room = created.room;

    function RetrySlotHarness() {
      const controller = useRoomsController(room.id);
      const user = controller.timeline.find((entry) => entry.kind === "user");
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              void controller.sendRoomMessage({
                roomId: room.id,
                text: "Build feature with retry",
                startWorkflow: true,
              });
            }}
          >
            Start Retry WF
          </button>
          <button
            type="button"
            onClick={() => {
              if (user?.kind === "user") {
                const failedDelivery = user.deliveries.find(
                  (entry) => entry.memberKey === devKey && entry.status === "failed",
                );
                if (failedDelivery) {
                  void controller.retryDelivery(user.id, devKey, failedDelivery.commandId);
                }
              }
            }}
          >
            Retry Dev Step
          </button>
          <span data-testid="retry-wf-status">
            {user?.kind === "user" ? (user.workflowRun?.status ?? "none") : "empty"}
          </span>
          <span data-testid="retry-wf-node">
            {user?.kind === "user" ? String(user.workflowRun?.currentNodeIndex ?? -1) : "-1"}
          </span>
        </div>
      );
    }

    await using screen = await render(<RetrySlotHarness />);

    // 1. Start workflow -> Dev step 0 attempt 1 (cmd-old) is dispatched.
    await userEvent.click(screen.getByRole("button", { name: "Start Retry WF" }));
    await vi.waitFor(() => expect(hoisted.startTurnCalls).toHaveLength(1));
    const oldCall = hoisted.startTurnCalls[0]!;
    const oldCommandId = oldCall.input.commandId;
    const oldMessageId = oldCall.input.message.messageId;

    // 2. Dev attempt 1 fails with a real provider runId ("run-old").
    const devBase = hoisted.threadProjections.get(DEV_THREAD_ID)!;
    const oldRunId = RunId.make("run-old");
    hoisted.threadProjections.set(DEV_THREAD_ID, {
      environmentId: ENV_ID,
      projection: {
        ...devBase.projection,
        runs: [
          ...devBase.projection.runs,
          {
            id: oldRunId,
            threadId: DEV_THREAD_ID,
            ordinal: 1,
            providerInstanceId: highModel.instanceId,
            modelSelection: highModel,
            providerThreadId: null,
            userMessageId: oldMessageId,
            rootNodeId: null,
            activeAttemptId: null,
            status: "failed",
            requestedAt: devBase.projection.updatedAt,
            startedAt: devBase.projection.updatedAt,
            completedAt: devBase.projection.updatedAt,
            checkpointId: null,
            contextHandoffId: null,
          },
        ],
      },
    });
    if (hoisted.threadAtomVersion) {
      appAtomRegistry.set(
        hoisted.threadAtomVersion,
        appAtomRegistry.get(hoisted.threadAtomVersion) + 1,
      );
    }
    await vi.waitFor(() =>
      expect(screen.getByTestId("retry-wf-status").element().textContent).toBe("failed"),
    );

    const failedUserSnapshot = (readRoomsStorage().messages[room.id] ?? []).find(
      (entry): entry is RoomUserMessage => entry.kind === "user",
    )!;
    const staleFailedDelivery = failedUserSnapshot.deliveries.find(
      (entry) => entry.commandId === oldCommandId,
    )!;
    expect(staleFailedDelivery.status).toBe("failed");
    expect(staleFailedDelivery.runId).toBe("run-old");

    // 3. User invokes retryDelivery -> creates fresh cmd-retry for Dev on the same step slot.
    await userEvent.click(screen.getByRole("button", { name: "Retry Dev Step" }));
    await vi.waitFor(() => expect(hoisted.startTurnCalls).toHaveLength(2));
    const retryCall = hoisted.startTurnCalls[1]!;
    expect(retryCall.input.threadId).toBe(DEV_THREAD_ID);
    expect(retryCall.input.commandId).not.toBe(oldCommandId);
    const retryMessageId = retryCall.input.message.messageId;

    // 4. Simulate late sync snapshots mixing the superseded failed delivery (cmd-old: attempt=1,
    // failed(run-old)) alongside cmd-retry (attempt=2) under BOTH equal timestamp (12s) AND
    // faster skewed old-client clock (13s > 12s). Causal attempt=2 MUST win unconditionally.
    const retriedState = readRoomsStorage();
    const retriedUser = (retriedState.messages[room.id] ?? []).find(
      (entry): entry is RoomUserMessage => entry.kind === "user",
    )!;
    const activeRetryDelivery = retriedUser.deliveries.find(
      (entry) => entry.commandId === retryCall.input.commandId,
    )!;
    expect(activeRetryDelivery).toBeDefined();
    expect(activeRetryDelivery.attempt).toBe(2);
    expect(staleFailedDelivery.attempt ?? 1).toBe(1);

    const retryAt12s = {
      ...activeRetryDelivery,
      updatedAt: "2026-12-08T00:00:12.000Z",
    };
    const staleFailedAt12s = {
      ...staleFailedDelivery,
      attempt: 1,
      updatedAt: "2026-12-08T00:00:12.000Z",
    };
    applySyncedRoomsSnapshot({
      rooms: retriedState.rooms,
      messages: {
        [room.id]: [
          {
            ...retriedUser,
            deliveries: [retryAt12s, staleFailedAt12s],
          },
        ],
      },
      activeRoomId: room.id,
      lastReadAtByRoom: {},
      deletedRoomIds: [],
    });
    expect(screen.getByTestId("retry-wf-status").element().textContent).toBe("running");

    const staleFailedAtSkewed13s = {
      ...staleFailedDelivery,
      attempt: 1,
      updatedAt: "2026-12-08T00:00:13.000Z",
    };
    applySyncedRoomsSnapshot({
      rooms: retriedState.rooms,
      messages: {
        [room.id]: [
          {
            ...retriedUser,
            deliveries: [retryAt12s, staleFailedAtSkewed13s],
          },
        ],
      },
      activeRoomId: room.id,
      lastReadAtByRoom: {},
      deletedRoomIds: [],
    });

    // Workflow MUST stay running even when stale attempt=1 has a newer 13s skewed timestamp.
    expect(screen.getByTestId("retry-wf-status").element().textContent).toBe("running");

    // 5. Dev's retry attempt completes with real run-retry & output -> workflow advances to step 1 (QA).
    completeThreadTurn(
      DEV_THREAD_ID,
      retryMessageId,
      "Dev retry implementation done",
      highModel,
      2,
    );

    await vi.waitFor(() => {
      expect(screen.getByTestId("retry-wf-status").element().textContent).toBe("running");
      expect(screen.getByTestId("retry-wf-node").element().textContent).toBe("1");
      expect(hoisted.startTurnCalls).toHaveLength(3);
    });
    expect(hoisted.startTurnCalls[2]!.input.threadId).toBe(QA_THREAD_ID);
    expect(hoisted.startTurnCalls[2]!.input.message.text).toContain(
      "Dev retry implementation done",
    );
  });

  it("dispatches Flagship Race with gpt-6.3-astra xhigh + serviceTier=default vs gemini-4-neon xhigh while keeping opus_rescue on claude-opus-5-5", async () => {
    using _state = acquireWorkflowTestState();
    const providersWithFlagship: readonly ServerProvider[] = [
      {
        ...makeServerProviders()[0]!,
        models: [
          {
            slug: "gpt-6.3-astra",
            name: "GPT-6.3-Astra",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  role: "reasoning",
                  currentValue: "medium",
                  options: [
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                    { id: "xhigh", label: "XHigh" },
                    { id: "max", label: "Max" },
                  ],
                },
                {
                  id: "serviceTier",
                  label: "Service Tier",
                  type: "select",
                  currentValue: "priority",
                  options: [
                    { id: "default", label: "Default" },
                    { id: "priority", label: "Priority" },
                  ],
                },
              ],
            }),
          },
          ...makeServerProviders()[0]!.models,
        ],
      },
      {
        ...makeServerProviders()[1]!,
        models: [
          ...makeServerProviders()[1]!.models,
          {
            slug: "claude-opus-5-5",
            name: "Claude Opus 5.5",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                {
                  id: "thinking_level",
                  label: "Thinking Level",
                  type: "select",
                  role: "reasoning",
                  currentValue: "medium",
                  options: [
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                  ],
                },
              ],
            }),
          },
        ],
      },
    ];
    hoisted.providersMap.set(ENV_ID, providersWithFlagship);
    if (hoisted.providersAtom) {
      appAtomRegistry.set(hoisted.providersAtom, new Map(hoisted.providersMap));
    }

    const devModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    const uiModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("ag-main"),
      model: "gemini-4-neon",
      options: [{ id: "thinking_level", value: "high" }],
    };
    const qaModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };

    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", devModel));
    hoisted.shellsByThread.set(UI_THREAD_ID, makeThreadShell(UI_THREAD_ID, "UI", uiModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", qaModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", devModel),
    );
    hoisted.threadProjections.set(UI_THREAD_ID, makeInitialProjection(UI_THREAD_ID, "UI", uiModel));
    hoisted.threadProjections.set(QA_THREAD_ID, makeInitialProjection(QA_THREAD_ID, "QA", qaModel));

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const uiKey = `${ENV_ID}:${UI_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "Flagship Escalation Squad",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          fallbackProjectTitle: "T3",
          accent: "blue",
          joinedAt: "2026-12-12T00:00:00.000Z",
        },
        {
          key: uiKey,
          ref: { environmentId: ENV_ID, threadId: UI_THREAD_ID },
          alias: "UI",
          fallbackTitle: "UI",
          fallbackProjectTitle: "T3",
          accent: "violet",
          joinedAt: "2026-12-12T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          fallbackProjectTitle: "T3",
          accent: "emerald",
          joinedAt: "2026-12-12T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-flagship-esc",
        name: "Flagship Escalation WF",
        budgetTier: "flagship",
        escalationPolicy: "hybrid",
        nodes: [
          { id: "dev", kind: "handoff", label: "Implement", memberKeys: [devKey] },
          {
            id: "qa",
            kind: "review",
            label: "QA Audit",
            memberKeys: [qaKey],
            rejectTargetMemberKey: devKey,
            maxRejectRounds: 3,
          },
        ],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const flagshipRoom = created.room;

    const makeWaitingEscalationMsg = (id: string): RoomUserMessage => ({
      id,
      kind: "user",
      text: "Fix hard blocker",
      createdAt: "2026-12-12T00:00:00.000Z",
      targetMemberKeys: [devKey],
      broadcastAll: false,
      routedToDefaultOwner: false,
      deliveries: [],
      workflowRun: {
        workflowId: "wf-flagship-esc",
        workflowName: "Flagship Escalation WF",
        escalationPolicy: "hybrid",
        status: "waiting_escalation",
        currentNodeIndex: 1,
        nodes: flagshipRoom.workflow!.nodes,
        originalPrompt: "Fix hard blocker",
        rejectRoundsByNode: { qa: 3 },
        tier1EscalatedNodes: ["qa"],
        outputsByNodeId: {},
        escalationBrief: {
          failedMemberKey: devKey,
          reviewerMemberKey: qaKey,
          rejectRound: 3,
          maxRejectRounds: 3,
          compressedBrief: "[Short-Context Rescue Brief · Round 3]\nGoal: Fix hard blocker",
          suggestedActions: ["opus_rescue", "flagship_race", "codex_max_retry", "manual_takeover"],
        },
        events: [],
      },
    });

    const seededMessages = [
      makeWaitingEscalationMsg("wf-esc-flagship"),
      makeWaitingEscalationMsg("wf-esc-opus"),
    ];
    applySyncedRoomsSnapshot({
      rooms: [flagshipRoom],
      messages: { [flagshipRoom.id]: seededMessages },
      activeRoomId: flagshipRoom.id,
      lastReadAtByRoom: {},
      deletedRoomIds: [],
    });

    function EscalationHarness() {
      const controller = useRoomsController(flagshipRoom.id);
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              void controller.handleWorkflowEscalationAction?.("wf-esc-flagship", "flagship_race");
            }}
          >
            Trigger Flagship Race
          </button>
          <button
            type="button"
            onClick={() => {
              void controller.handleWorkflowEscalationAction?.("wf-esc-opus", "opus_rescue");
            }}
          >
            Trigger Opus Rescue
          </button>
        </div>
      );
    }

    await using screen = await render(<EscalationHarness />);

    // 1. flagship_race dispatches gpt-6.3-astra (xhigh + serviceTier=default) vs gemini-4-neon (xhigh).
    await userEvent.click(screen.getByRole("button", { name: "Trigger Flagship Race" }));
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(2));

    const flagshipCall1 = hoisted.startTurnCalls[0]!;
    const flagshipCall2 = hoisted.startTurnCalls[1]!;
    expect(flagshipCall1.input.modelSelection).toEqual({
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "gpt-6.3-astra",
      options: [
        { id: "reasoningEffort", value: "xhigh" },
        { id: "serviceTier", value: "default" },
      ],
    });
    expect(flagshipCall2.input.modelSelection).toEqual({
      instanceId: ProviderInstanceId.make("ag-main"),
      model: "gemini-4-neon",
      options: [{ id: "thinking_level", value: "xhigh" }],
    });

    const afterFlagship = readRoomsStorage().messages[flagshipRoom.id] ?? [];
    const flagshipUser = afterFlagship.find(
      (entry): entry is RoomUserMessage => entry.kind === "user" && entry.id === "wf-esc-flagship",
    );
    expect(flagshipUser?.workflowRun?.events.at(-1)?.detail).toBe(
      "Launched Flagship Race rescue (GPT-6.3-Astra xhigh vs Gemini 4 Neon xhigh)",
    );

    // 2. Manual Tier-2 opus_rescue stays pinned to claude-opus-5-5.
    await userEvent.click(screen.getByRole("button", { name: "Trigger Opus Rescue" }));
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(3));

    const opusCall = hoisted.startTurnCalls[2]!;
    expect(opusCall.input.modelSelection).toEqual({
      instanceId: ProviderInstanceId.make("ag-main"),
      model: "claude-opus-5-5",
      options: [{ id: "thinking_level", value: "high" }],
    });
  });

  it("launches flagship_race rescue when Codex catalog uses openai.gpt-6.3-astra and preserves the raw catalog slug", async () => {
    using _state = acquireWorkflowTestState();
    const providersWithPrefixedAstra: readonly ServerProvider[] = [
      {
        ...makeServerProviders()[0]!,
        models: [
          {
            slug: "openai.gpt-6.3-astra",
            name: "GPT-6.3-Astra",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  role: "reasoning",
                  currentValue: "medium",
                  options: [
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                    { id: "xhigh", label: "XHigh" },
                    { id: "max", label: "Max" },
                  ],
                },
                {
                  id: "serviceTier",
                  label: "Service Tier",
                  type: "select",
                  currentValue: "priority",
                  options: [
                    { id: "default", label: "Default" },
                    { id: "priority", label: "Priority" },
                  ],
                },
              ],
            }),
          },
          {
            ...makeServerProviders()[0]!.models[0]!,
            slug: "openai.gpt-6.2-sol",
          },
        ],
      },
      makeServerProviders()[1]!,
    ];
    hoisted.providersMap.set(ENV_ID, providersWithPrefixedAstra);
    if (hoisted.providersAtom) {
      appAtomRegistry.set(hoisted.providersAtom, new Map(hoisted.providersMap));
    }

    const devModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "openai.gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    const uiModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("ag-main"),
      model: "gemini-4-neon",
      options: [{ id: "thinking_level", value: "high" }],
    };
    const qaModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "openai.gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };

    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", devModel));
    hoisted.shellsByThread.set(UI_THREAD_ID, makeThreadShell(UI_THREAD_ID, "UI", uiModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", qaModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", devModel),
    );
    hoisted.threadProjections.set(UI_THREAD_ID, makeInitialProjection(UI_THREAD_ID, "UI", uiModel));
    hoisted.threadProjections.set(QA_THREAD_ID, makeInitialProjection(QA_THREAD_ID, "QA", qaModel));

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const uiKey = `${ENV_ID}:${UI_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "Prefixed Flagship Squad",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          fallbackProjectTitle: "T3",
          accent: "blue",
          joinedAt: "2026-12-12T00:00:00.000Z",
        },
        {
          key: uiKey,
          ref: { environmentId: ENV_ID, threadId: UI_THREAD_ID },
          alias: "UI",
          fallbackTitle: "UI",
          fallbackProjectTitle: "T3",
          accent: "violet",
          joinedAt: "2026-12-12T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          fallbackProjectTitle: "T3",
          accent: "emerald",
          joinedAt: "2026-12-12T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-prefixed-flagship",
        name: "Prefixed Flagship WF",
        budgetTier: "flagship",
        escalationPolicy: "hybrid",
        nodes: [
          { id: "dev", kind: "handoff", label: "Implement", memberKeys: [devKey] },
          {
            id: "qa",
            kind: "review",
            label: "QA Audit",
            memberKeys: [qaKey],
            rejectTargetMemberKey: devKey,
            maxRejectRounds: 3,
          },
        ],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const prefixedRoom = created.room;

    applySyncedRoomsSnapshot({
      rooms: [prefixedRoom],
      messages: {
        [prefixedRoom.id]: [
          {
            id: "wf-esc-prefixed",
            kind: "user",
            text: "Fix prefixed flagship blocker",
            createdAt: "2026-12-12T00:00:00.000Z",
            targetMemberKeys: [devKey],
            broadcastAll: false,
            routedToDefaultOwner: false,
            deliveries: [],
            workflowRun: {
              workflowId: "wf-prefixed-flagship",
              workflowName: "Prefixed Flagship WF",
              escalationPolicy: "hybrid",
              status: "waiting_escalation",
              currentNodeIndex: 1,
              nodes: prefixedRoom.workflow!.nodes,
              originalPrompt: "Fix prefixed flagship blocker",
              rejectRoundsByNode: { qa: 3 },
              tier1EscalatedNodes: ["qa"],
              outputsByNodeId: {},
              escalationBrief: {
                failedMemberKey: devKey,
                reviewerMemberKey: qaKey,
                rejectRound: 3,
                maxRejectRounds: 3,
                compressedBrief: "[Short-Context Rescue Brief · Round 3]\nGoal: Fix blocker",
                suggestedActions: ["opus_rescue", "flagship_race"],
              },
              events: [],
            },
          },
        ],
      },
      activeRoomId: prefixedRoom.id,
      lastReadAtByRoom: {},
      deletedRoomIds: [],
    });

    function PrefixedHarness() {
      const controller = useRoomsController(prefixedRoom.id);
      return (
        <button
          type="button"
          onClick={() => {
            void controller.handleWorkflowEscalationAction?.("wf-esc-prefixed", "flagship_race");
          }}
        >
          Trigger Prefixed Flagship
        </button>
      );
    }

    await using screen = await render(<PrefixedHarness />);
    await userEvent.click(screen.getByRole("button", { name: "Trigger Prefixed Flagship" }));
    await vi.waitFor(() => expect(hoisted.startTurnCalls.length).toBe(2));

    expect(hoisted.startTurnCalls[0]!.input.modelSelection).toEqual({
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "openai.gpt-6.3-astra",
      options: [
        { id: "reasoningEffort", value: "xhigh" },
        { id: "serviceTier", value: "default" },
      ],
    });
    expect(hoisted.startTurnCalls[1]!.input.modelSelection).toEqual({
      instanceId: ProviderInstanceId.make("ag-main"),
      model: "gemini-4-neon",
      options: [{ id: "thinking_level", value: "xhigh" }],
    });
  });

  it("refuses to route strict flagship_race onto another provider's openrouter/openai/gpt-6.3-astra when Codex lacks Astra", async () => {
    using _state = acquireWorkflowTestState();
    const providersWithPiOpenRouterAstra: readonly ServerProvider[] = [
      {
        ...makeServerProviders()[0]!,
        models: [
          {
            ...makeServerProviders()[0]!.models[0]!,
            slug: "openai.gpt-6.2-sol",
          },
        ],
      },
      {
        instanceId: ProviderInstanceId.make("pi-personal"),
        driver: ProviderDriverKind.make("pi"),
        enabled: true,
        installed: true,
        status: "ready",
        version: null,
        auth: { status: "authenticated" },
        checkedAt: "2026-12-12T00:00:00.000Z",
        slashCommands: [],
        skills: [],
        models: [
          {
            slug: "openrouter/openai/gpt-6.3-astra",
            name: "OpenRouter GPT-6.3-Astra",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  role: "reasoning",
                  currentValue: "medium",
                  options: [
                    { id: "high", label: "High" },
                    { id: "xhigh", label: "XHigh" },
                  ],
                },
              ],
            }),
          },
        ],
      },
      makeServerProviders()[1]!,
    ];
    hoisted.providersMap.set(ENV_ID, providersWithPiOpenRouterAstra);
    if (hoisted.providersAtom) {
      appAtomRegistry.set(hoisted.providersAtom, new Map(hoisted.providersMap));
    }

    const devModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "openai.gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    const uiModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("ag-main"),
      model: "gemini-4-neon",
      options: [{ id: "thinking_level", value: "high" }],
    };
    const qaModel: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-main"),
      model: "openai.gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };

    hoisted.shellsByThread.set(DEV_THREAD_ID, makeThreadShell(DEV_THREAD_ID, "Dev", devModel));
    hoisted.shellsByThread.set(UI_THREAD_ID, makeThreadShell(UI_THREAD_ID, "UI", uiModel));
    hoisted.shellsByThread.set(QA_THREAD_ID, makeThreadShell(QA_THREAD_ID, "QA", qaModel));
    hoisted.threadProjections.set(
      DEV_THREAD_ID,
      makeInitialProjection(DEV_THREAD_ID, "Dev", devModel),
    );
    hoisted.threadProjections.set(UI_THREAD_ID, makeInitialProjection(UI_THREAD_ID, "UI", uiModel));
    hoisted.threadProjections.set(QA_THREAD_ID, makeInitialProjection(QA_THREAD_ID, "QA", qaModel));

    const devKey = `${ENV_ID}:${DEV_THREAD_ID}`;
    const uiKey = `${ENV_ID}:${UI_THREAD_ID}`;
    const qaKey = `${ENV_ID}:${QA_THREAD_ID}`;
    const created = await createStoredRoom({
      name: "Pi Boundary Squad",
      description: "",
      defaultOwnerKey: devKey,
      members: [
        {
          key: devKey,
          ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
          alias: "Dev",
          fallbackTitle: "Dev",
          fallbackProjectTitle: "T3",
          accent: "blue",
          joinedAt: "2026-12-12T00:00:00.000Z",
        },
        {
          key: uiKey,
          ref: { environmentId: ENV_ID, threadId: UI_THREAD_ID },
          alias: "UI",
          fallbackTitle: "UI",
          fallbackProjectTitle: "T3",
          accent: "violet",
          joinedAt: "2026-12-12T00:00:00.000Z",
        },
        {
          key: qaKey,
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          fallbackTitle: "QA",
          fallbackProjectTitle: "T3",
          accent: "emerald",
          joinedAt: "2026-12-12T00:00:00.000Z",
        },
      ],
      workflow: {
        id: "wf-pi-boundary",
        name: "Pi Boundary WF",
        budgetTier: "flagship",
        escalationPolicy: "hybrid",
        nodes: [
          { id: "dev", kind: "handoff", label: "Implement", memberKeys: [devKey] },
          {
            id: "qa",
            kind: "review",
            label: "QA Audit",
            memberKeys: [qaKey],
            rejectTargetMemberKey: devKey,
            maxRejectRounds: 3,
          },
        ],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const piRoom = created.room;

    applySyncedRoomsSnapshot({
      rooms: [piRoom],
      messages: {
        [piRoom.id]: [
          {
            id: "wf-esc-pi",
            kind: "user",
            text: "Must not route to Pi",
            createdAt: "2026-12-12T00:00:00.000Z",
            targetMemberKeys: [devKey],
            broadcastAll: false,
            routedToDefaultOwner: false,
            deliveries: [],
            workflowRun: {
              workflowId: "wf-pi-boundary",
              workflowName: "Pi Boundary WF",
              escalationPolicy: "hybrid",
              status: "waiting_escalation",
              currentNodeIndex: 1,
              nodes: piRoom.workflow!.nodes,
              originalPrompt: "Must not route to Pi",
              rejectRoundsByNode: { qa: 3 },
              tier1EscalatedNodes: ["qa"],
              outputsByNodeId: {},
              escalationBrief: {
                failedMemberKey: devKey,
                reviewerMemberKey: qaKey,
                rejectRound: 3,
                maxRejectRounds: 3,
                compressedBrief: "[Short-Context Rescue Brief · Round 3]\nGoal: Guard Pi routing",
                suggestedActions: ["opus_rescue", "flagship_race"],
              },
              events: [],
            },
          },
        ],
      },
      activeRoomId: piRoom.id,
      lastReadAtByRoom: {},
      deletedRoomIds: [],
    });

    let actionSettled = false;

    function PiBoundaryHarness() {
      const controller = useRoomsController(piRoom.id);
      return (
        <button
          type="button"
          onClick={() => {
            void Promise.resolve(
              controller.handleWorkflowEscalationAction?.("wf-esc-pi", "flagship_race"),
            ).finally(() => {
              actionSettled = true;
            });
          }}
        >
          Trigger Flagship Without Codex Astra
        </button>
      );
    }

    await using screen = await render(<PiBoundaryHarness />);
    await userEvent.click(
      screen.getByRole("button", { name: "Trigger Flagship Without Codex Astra" }),
    );
    await vi.waitFor(() => expect(actionSettled).toBe(true));

    expect(hoisted.startTurnCalls).toHaveLength(0);
    const persisted = readRoomsStorage().messages[piRoom.id] ?? [];
    const msgEntry = persisted.find(
      (entry): entry is RoomUserMessage => entry.kind === "user" && entry.id === "wf-esc-pi",
    );
    expect(msgEntry?.workflowRun?.status).toBe("waiting_escalation");
  });
});
