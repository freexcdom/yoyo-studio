import * as Schema from "effect/Schema";
import { assert, describe, it } from "vite-plus/test";
import {
  AuthOrchestrationOperateScope,
  CLIENT_GUARDED_RPC_SCOPES,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  WORKSPACE_ORG_MAX_DEPARTMENTS,
  WORKSPACE_ORG_MAX_MESSAGES_PER_ROOM,
  WORKSPACE_ORG_MAX_ROOMS,
  WORKSPACE_ORG_MAX_TOMBSTONES,
  WorkspaceDepartment,
  WorkspaceOrgChangeEvent,
  WorkspaceOrgSnapshot,
  WorkspaceOrgUpsertDepartmentInput,
  WorkspaceOrgUpsertDepartmentsInput,
  WorkspaceOrgUpsertRoomInput,
  WorkspaceRoom,
  WorkspaceRoomDeliveryRecord,
  WorkspaceRoomDeliveryStatus,
  WorkspaceRoomMessage,
  WorkspaceRoomRelayState,
  WS_METHODS,
} from "./index.ts";

const envId = EnvironmentId.make("env-local");
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");

const snapshotJsonCodec = Schema.fromJsonString(WorkspaceOrgSnapshot);
const encodeSnapshotJson = Schema.encodeSync(snapshotJsonCodec);
const decodeSnapshotJson = Schema.decodeSync(snapshotJsonCodec);
const decodeRelay = Schema.decodeUnknownSync(WorkspaceRoomRelayState);
const decodeSnapshot = Schema.decodeUnknownSync(WorkspaceOrgSnapshot);
const decodeRoom = Schema.decodeSync(WorkspaceRoom);
const decodeDepartment = Schema.decodeSync(WorkspaceDepartment);
const decodeChangeEvent = Schema.decodeSync(WorkspaceOrgChangeEvent);
const decodeUpsertRoomInput = Schema.decodeSync(WorkspaceOrgUpsertRoomInput);
const decodeUpsertDepartmentInput = Schema.decodeSync(WorkspaceOrgUpsertDepartmentInput);
const decodeDeliveryStatus = Schema.decodeSync(WorkspaceRoomDeliveryStatus);
const decodeDeliveryRecord = Schema.decodeUnknownSync(WorkspaceRoomDeliveryRecord);

const sampleDepartment = (id: string): WorkspaceDepartment => ({
  id,
  projectKey: "env-local:proj-1",
  name: "Core Platform",
  icon: "code",
  color: "blue",
  roomId: "room-1",
  threadKeys: ["env-local:thread-a", "env-local:thread-b"],
  collapsed: false,
  createdAt: "2026-04-01T00:00:00.000Z",
  updatedAt: "2026-04-01T01:00:00.000Z",
});

const sampleRoom = (id: string): WorkspaceRoom => ({
  id,
  name: "Architecture Squad",
  description: "Reviews core backend changes",
  members: [
    {
      key: "env-local:thread-a",
      ref: { environmentId: envId, threadId: threadA },
      alias: "codex-impl",
      fallbackTitle: "Codex Worker",
      fallbackProjectTitle: "t3code",
      accent: "blue",
      charter: "Owns server persistence and contracts",
      joinedAt: "2026-04-01T00:00:00.000Z",
    },
    {
      key: "env-local:thread-b",
      ref: { environmentId: envId, threadId: threadB },
      alias: "qa-auditor",
      fallbackTitle: "QA Auditor",
      accent: "rose",
      joinedAt: "2026-04-01T00:01:00.000Z",
    },
  ],
  defaultOwnerKey: "env-local:thread-a",
  departmentId: "dept-1",
  workflow: {
    id: "wf-1",
    name: "Implement -> QA",
    budgetTier: "balanced",
    escalationPolicy: "hybrid",
    stepByStepDefault: true,
    nodes: [
      {
        id: "node-race",
        kind: "race",
        label: "Draft implementation",
        memberKeys: ["env-local:thread-a"],
        raceModels: [
          {
            driverKind: "codex",
            model: "gpt-6.2-sol",
            displayName: "Codex Sol",
            effort: "high",
            serviceTier: "default",
          },
        ],
      },
      {
        id: "node-review",
        kind: "review",
        label: "QA Audit",
        memberKeys: ["env-local:thread-b"],
        rejectTargetMemberKey: "env-local:thread-a",
        maxRejectRounds: 2,
      },
    ],
  },
  createdAt: "2026-04-01T00:00:00.000Z",
  updatedAt: "2026-04-01T02:00:00.000Z",
});

const sampleUserMessage = (id: string): WorkspaceRoomMessage => ({
  id,
  kind: "user",
  text: "Ship Wave 33B Stage 1",
  attachments: [
    {
      id: "att-1",
      type: "file",
      name: "spec.md",
      mimeType: "text/markdown",
      sizeBytes: 1234,
      uploads: [{ environmentId: envId, attachmentId: "upload-1" }],
    },
  ],
  replyTo: {
    messageId: "msg-0",
    kind: "assistant",
    alias: "qa-auditor",
    excerpt: "Ready for Stage 1",
  },
  createdAt: "2026-04-01T02:05:00.000Z",
  targetMemberKeys: ["env-local:thread-a"],
  broadcastAll: false,
  routedToDefaultOwner: true,
  deliveries: [
    {
      memberKey: "env-local:thread-a",
      ref: { environmentId: envId, threadId: threadA },
      alias: "codex-impl",
      commandId: "cmd-1",
      messageId: "provider-msg-1",
      attempt: 2,
      prompt: "Ship Wave 33B Stage 1",
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6.2-sol",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
      freshContext: true,
      workflowStepTag: "wf:node-race",
      status: "completed",
      runId: "run-1",
      startedAt: "2026-04-01T02:05:01.000Z",
      completedAt: "2026-04-01T02:06:00.000Z",
      updatedAt: "2026-04-01T02:06:00.000Z",
    },
  ],
  winnerMemberKey: "env-local:thread-a",
  winnerByRaceStepTag: { "wf:node-race": "env-local:thread-a" },
  relay: {
    status: "completed",
    currentStepIndex: 1,
    steps: [
      {
        memberKey: "env-local:thread-a",
        alias: "codex-impl",
        ref: { environmentId: envId, threadId: threadA },
        instruction: "Implement",
        deliveryCommandId: "cmd-1",
        status: "completed",
        summary: "Implemented service",
      },
      {
        memberKey: "env-local:thread-b",
        alias: "qa-auditor",
        ref: { environmentId: envId, threadId: threadB },
        instruction: "Review",
        status: "completed",
        summary: "Approved",
      },
    ],
  },
  workflowRun: {
    workflowId: "wf-1",
    workflowName: "Implement -> QA",
    escalationPolicy: "hybrid",
    status: "waiting_step_confirm",
    pausedFromStatus: "running",
    stepByStep: true,
    pendingStepAdvance: {
      nextNodeIndex: 1,
      nextNodeLabel: "QA Audit",
      dispatchTargetMemberKeys: ["env-local:thread-b"],
      dispatchPrompt: "Audit Stage 1",
      tier1EscalatedModel: {
        driverKind: "codex",
        model: "gpt-6.2-sol",
        displayName: "Codex Max",
        effort: "max",
      },
      isRejectRetry: false,
      tier1EscalationNodeId: "node-review",
      tier1EscalationRound: 1,
      tier1EscalationNote: "Upgraded effort",
    },
    currentNodeIndex: 0,
    nodes: sampleRoom("room-1").workflow!.nodes,
    originalPrompt: "Ship Wave 33B Stage 1",
    rejectRoundsByNode: { "node-review": 1 },
    tier1EscalatedNodes: ["node-review"],
    outputsByNodeId: { "node-race": "Done" },
    escalationBrief: {
      failedMemberKey: "env-local:thread-a",
      reviewerMemberKey: "env-local:thread-b",
      rejectRound: 1,
      maxRejectRounds: 2,
      compressedBrief: "Check tombstone immutability",
      suggestedActions: ["codex_max_retry", "manual_takeover"],
    },
    events: [
      {
        id: "ev-1",
        kind: "handoff",
        detail: "Handed off to QA",
        at: "2026-04-01T02:06:00.000Z",
      },
    ],
  },
});

const sampleAssistantMessage = (id: string): WorkspaceRoomMessage => ({
  id,
  kind: "assistant",
  memberKey: "env-local:thread-a",
  ref: { environmentId: envId, threadId: threadA },
  alias: "codex-impl",
  runId: "run-1",
  sourceItemId: "item-1",
  triggerUserMessageId: "msg-1",
  fromStandaloneThread: false,
  text: "Stage 1 implemented.",
  streaming: false,
  createdAt: "2026-04-01T02:06:01.000Z",
  modelSelection: {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-6.2-sol",
  },
});

describe("WorkspaceOrganization contracts", () => {
  it("round-trips a full WorkspaceOrgSnapshot without losing room, workflow, relay, or department fields", () => {
    const snapshot: WorkspaceOrgSnapshot = {
      revision: 7,
      rooms: [sampleRoom("room-1")],
      messages: {
        "room-1": [sampleUserMessage("msg-1"), sampleAssistantMessage("msg-2")],
      },
      activeRoomId: "room-1",
      lastReadAtByRoom: { "room-1": "2026-04-01T02:06:05.000Z" },
      deletedRoomIds: ["room-deleted-1"],
      departments: [sampleDepartment("dept-1")],
      deletedDepartmentIds: ["dept-deleted-1"],
    };

    const encoded = encodeSnapshotJson(snapshot);
    const decoded = decodeSnapshotJson(encoded);

    assert.deepEqual(decoded, snapshot);
  });

  it("rejects invalid relay hop bounds and out-of-range currentStepIndex", () => {
    const baseStep = {
      memberKey: "env-local:thread-a",
      alias: "a",
      ref: { environmentId: envId, threadId: threadA },
      instruction: "step",
      status: "pending" as const,
    };

    assert.throws(() =>
      decodeRelay({
        status: "running",
        currentStepIndex: 0,
        steps: [baseStep],
      }),
    );

    assert.throws(() =>
      decodeRelay({
        status: "running",
        currentStepIndex: 0,
        steps: [baseStep, baseStep, baseStep, baseStep, baseStep],
      }),
    );

    assert.throws(() =>
      decodeRelay({
        status: "running",
        currentStepIndex: 2,
        steps: [baseStep, baseStep],
      }),
    );
  });

  it("enforces collection size caps on rooms, departments, messages, and tombstones", () => {
    assert.throws(() =>
      decodeSnapshot({
        revision: 0,
        rooms: Array.from({ length: WORKSPACE_ORG_MAX_ROOMS + 1 }, (_, i) =>
          sampleRoom(`room-${i}`),
        ),
        messages: {},
        activeRoomId: null,
        lastReadAtByRoom: {},
        deletedRoomIds: [],
        departments: [],
        deletedDepartmentIds: [],
      }),
    );

    assert.throws(() =>
      decodeSnapshot({
        revision: 0,
        rooms: [],
        messages: {},
        activeRoomId: null,
        lastReadAtByRoom: {},
        deletedRoomIds: [],
        departments: Array.from({ length: WORKSPACE_ORG_MAX_DEPARTMENTS + 1 }, (_, i) =>
          sampleDepartment(`dept-${i}`),
        ),
        deletedDepartmentIds: [],
      }),
    );

    assert.throws(() =>
      decodeSnapshot({
        revision: 0,
        rooms: [sampleRoom("room-1")],
        messages: {
          "room-1": Array.from({ length: WORKSPACE_ORG_MAX_MESSAGES_PER_ROOM + 1 }, (_, i) =>
            sampleAssistantMessage(`m-${i}`),
          ),
        },
        activeRoomId: "room-1",
        lastReadAtByRoom: {},
        deletedRoomIds: [],
        departments: [],
        deletedDepartmentIds: [],
      }),
    );

    assert.throws(() =>
      decodeSnapshot({
        revision: 0,
        rooms: [],
        messages: {},
        activeRoomId: null,
        lastReadAtByRoom: {},
        deletedRoomIds: Array.from(
          { length: WORKSPACE_ORG_MAX_TOMBSTONES + 1 },
          (_, i) => `r-${i}`,
        ),
        departments: [],
        deletedDepartmentIds: [],
      }),
    );

    assert.throws(() => decodeRoom({ ...sampleRoom("room-1"), id: "   " }));
    assert.throws(() => decodeDepartment({ ...sampleDepartment("dept-1"), id: "" }));
  });

  it("registers all write workspaceOrg RPCs in CLIENT_GUARDED_RPC_SCOPES under orchestration:operate", () => {
    const writeMethods = [
      WS_METHODS.workspaceOrgUpsertRoom,
      WS_METHODS.workspaceOrgDeleteRoom,
      WS_METHODS.workspaceOrgUpdateRoomMeta,
      WS_METHODS.workspaceOrgUpsertDepartment,
      WS_METHODS.workspaceOrgUpsertDepartments,
      WS_METHODS.workspaceOrgDeleteDepartment,
      WS_METHODS.workspaceOrgMergeImport,
    ] as const;

    for (const method of writeMethods) {
      assert.equal(CLIENT_GUARDED_RPC_SCOPES[method], AuthOrchestrationOperateScope);
    }
    assert.equal(WS_METHODS.workspaceOrgGet, "workspaceOrg.get");
    assert.equal(WS_METHODS.workspaceOrgSubscribe, "workspaceOrg.subscribe");
  });

  it("requires the snapshot revision and a department version for every batch update", () => {
    const decode = Schema.decodeUnknownSync(WorkspaceOrgUpsertDepartmentsInput);
    const source = sampleDepartment("source");
    const updates = [
      { department: source, expectedDepartmentUpdatedAt: source.updatedAt },
      { department: sampleDepartment("target"), expectedDepartmentUpdatedAt: null },
    ];
    assert.deepEqual(decode({ expectedRevision: 3, updates }), { expectedRevision: 3, updates });
    assert.throws(() => decode({ updates }));
    assert.throws(() => decode({ expectedRevision: -1, updates }));
    assert.throws(() => decode({ expectedRevision: 3, updates: [] }));
    assert.throws(() => decode({ expectedRevision: 3, updates: [{ department: source }] }));
    assert.throws(() =>
      decode({
        expectedRevision: 3,
        updates: Array.from({ length: WORKSPACE_ORG_MAX_DEPARTMENTS + 1 }, () => updates[0]),
      }),
    );
  });

  it("decodes lightweight WorkspaceOrgChangeEvent and entity optimistic version fields", () => {
    assert.deepEqual(decodeChangeEvent({ revision: 42 }), { revision: 42 });

    const createRoom = decodeUpsertRoomInput({
      room: sampleRoom("room-new"),
      expectedRoomUpdatedAt: null,
    });
    assert.equal(createRoom.expectedRoomUpdatedAt, null);

    const updateRoom = decodeUpsertRoomInput({
      room: sampleRoom("room-1"),
      messagesOnly: true,
      expectedRoomUpdatedAt: "2026-04-01T02:00:00.000Z",
      expectedMessageState: {
        messageId: "msg-1",
        expectedJson: '{"id":"msg-1"}',
      },
    });
    assert.equal(updateRoom.messagesOnly, true);
    assert.equal(updateRoom.expectedRoomUpdatedAt, "2026-04-01T02:00:00.000Z");
    assert.deepEqual(updateRoom.expectedMessageState, {
      messageId: "msg-1",
      expectedJson: '{"id":"msg-1"}',
    });

    const createMessageRoom = decodeUpsertRoomInput({
      room: sampleRoom("room-1"),
      messagesOnly: true,
      expectedMessageState: {
        messageId: "msg-new",
        expectedJson: null,
      },
    });
    assert.deepEqual(createMessageRoom.expectedMessageState, {
      messageId: "msg-new",
      expectedJson: null,
    });

    const createDept = decodeUpsertDepartmentInput({
      department: sampleDepartment("dept-new"),
      expectedDepartmentUpdatedAt: null,
    });
    assert.equal(createDept.expectedDepartmentUpdatedAt, null);

    const updateDept = decodeUpsertDepartmentInput({
      department: sampleDepartment("dept-1"),
      expectedDepartmentUpdatedAt: "2026-04-01T01:00:00.000Z",
    });
    assert.equal(updateDept.expectedDepartmentUpdatedAt, "2026-04-01T01:00:00.000Z");
    assert.equal(decodeDeliveryStatus("cancelled"), "cancelled");

    const baseDelivery = {
      memberKey: "env-local:thread-a",
      ref: { environmentId: envId, threadId: threadA },
      alias: "codex-impl",
      commandId: "cmd-attempt",
      messageId: "pmsg-attempt",
      status: "queued",
      updatedAt: "2026-04-01T02:00:00.000Z",
    };
    assert.equal(decodeDeliveryRecord(baseDelivery).attempt, undefined);
    assert.equal(decodeDeliveryRecord({ ...baseDelivery, attempt: 3 }).attempt, 3);
    assert.throws(() => decodeDeliveryRecord({ ...baseDelivery, attempt: 0 }));
    assert.throws(() => decodeDeliveryRecord({ ...baseDelivery, attempt: -1 }));
  });
});
