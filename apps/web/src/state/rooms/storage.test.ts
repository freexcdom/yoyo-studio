import { ChatAttachmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  COMPLETED_ROOM_MESSAGE_LIMIT,
  durableRoomTimeline,
  EMPTY_ROOMS_STATE,
  isPendingRoomMessage,
  readRoomsStorage,
  ROOMS_STORAGE_KEY,
  writeRoomsStorage,
} from "./storage";
import type { ChatRoom, RoomAssistantMessage, RoomUserMessage } from "./types";

const timestamp = "2026-01-01T00:00:00.000Z";
const room: ChatRoom = {
  id: "room",
  name: "项目群",
  description: "",
  members: [],
  defaultOwnerKey: null,
  createdAt: timestamp,
  updatedAt: timestamp,
};
const ref = { environmentId: "desktop", threadId: "thread" } as RoomAssistantMessage["ref"];
const userMessage: RoomUserMessage = {
  id: "request",
  kind: "user",
  text: "请复核",
  attachments: [
    {
      id: "draft-att-1",
      type: "image",
      name: "ui.png",
      mimeType: "image/png",
      sizeBytes: 1024,
      uploads: [{ environmentId: ref.environmentId, attachmentId: "thread-att-1" }],
    },
  ],
  replyTo: {
    messageId: "reply-prev",
    kind: "assistant",
    alias: "产品",
    excerpt: "原方案如下",
  },
  createdAt: timestamp,
  targetMemberKeys: ["member"],
  broadcastAll: false,
  routedToDefaultOwner: true,
  deliveries: [
    {
      memberKey: "member",
      ref,
      alias: "产品",
      commandId: "command",
      messageId: "message",
      prompt: "本轮请复核",
      attachments: [
        {
          type: "image",
          id: ChatAttachmentId.make("pending-att-1"),
          name: "ui.png",
          mimeType: "image/png",
          sizeBytes: 1024,
        },
      ],
      status: "queued",
      updatedAt: timestamp,
    },
  ],
};
const reply: RoomAssistantMessage = {
  id: "reply",
  kind: "assistant",
  memberKey: "member",
  ref,
  alias: "产品",
  runId: "run",
  sourceItemId: "item",
  triggerUserMessageId: "request",
  fromStandaloneThread: false,
  text: "已复核",
  streaming: false,
  createdAt: timestamp,
};
const relayMessage: RoomUserMessage = {
  ...userMessage,
  text: "@产品 写方案 → @审核 复核",
  targetMemberKeys: ["member", "review"],
  deliveries: [
    {
      ...userMessage.deliveries[0]!,
      status: "completed",
      runId: reply.runId,
      startedAt: timestamp,
      completedAt: reply.createdAt,
    },
  ],
  relay: {
    status: "running",
    currentStepIndex: 0,
    steps: [
      {
        ref,
        memberKey: "member",
        alias: "产品",
        instruction: "写方案",
        status: "running",
        deliveryCommandId: "command",
      },
      {
        ref,
        memberKey: "review",
        alias: "审核",
        instruction: "复核",
        status: "pending",
      },
    ],
  },
};

function storageWith(initialValue?: string) {
  const entries = new Map<string, string>();
  if (initialValue !== undefined) entries.set(ROOMS_STORAGE_KEY, initialValue);
  return {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => void entries.set(key, value),
  };
}

describe("rooms storage", () => {
  it("round-trips rooms, attachments, reply references, and delivery ids", () => {
    const storage = storageWith();
    const data = {
      rooms: [room],
      messages: { [room.id]: [userMessage, reply] },
      activeRoomId: room.id,
    };
    expect(writeRoomsStorage(data, storage)).toEqual({ ok: true });
    expect(storage.getItem(ROOMS_STORAGE_KEY)).not.toBeNull();
    expect(readRoomsStorage(storage)).toEqual(data);
  });

  it("round-trips relay progress and an explicitly selected race winner under the v1 key", () => {
    const race: RoomUserMessage = {
      ...userMessage,
      id: "race",
      winnerMemberKey: "review",
      targetMemberKeys: relayMessage.targetMemberKeys,
      deliveries: [
        relayMessage.deliveries[0]!,
        {
          ...relayMessage.deliveries[0]!,
          memberKey: "review",
          alias: "审核",
          commandId: "command-review",
          messageId: "message-review",
          runId: "run-review",
        },
      ],
    };
    const storage = storageWith();
    const state = {
      rooms: [room],
      messages: { [room.id]: [relayMessage, reply, race] },
      activeRoomId: room.id,
    };
    expect(writeRoomsStorage(state, storage)).toEqual({ ok: true });
    expect(readRoomsStorage(storage)).toEqual(state);

    const withLastRead = { ...state, lastReadAtByRoom: { [room.id]: "2026-01-01T00:05:00.000Z" } };
    expect(writeRoomsStorage(withLastRead, storage)).toEqual({ ok: true });
    expect(readRoomsStorage(storage)).toEqual(withLastRead);
  });

  it("stays backward compatible with stored messages without attachments or replyTo", () => {
    const legacyUserMessage: RoomUserMessage = {
      id: "legacy",
      kind: "user",
      text: "旧格式消息",
      createdAt: timestamp,
      targetMemberKeys: ["member"],
      broadcastAll: false,
      routedToDefaultOwner: false,
      deliveries: [
        {
          memberKey: "member",
          ref,
          alias: "产品",
          commandId: "cmd-legacy",
          messageId: "msg-legacy",
          status: "completed",
          updatedAt: timestamp,
        },
      ],
    };
    const storage = storageWith(
      JSON.stringify({
        rooms: [room],
        messages: { [room.id]: [legacyUserMessage] },
        activeRoomId: room.id,
      }),
    );
    expect(readRoomsStorage(storage)).toEqual({
      rooms: [room],
      messages: { [room.id]: [legacyUserMessage] },
      activeRoomId: room.id,
    });
  });

  it.each([undefined, "{bad json", "null", '{"rooms":[null],"messages":{},"activeRoomId":null}'])(
    "degrades invalid stored data to the empty state (%s)",
    (value) => expect(readRoomsStorage(storageWith(value))).toEqual(EMPTY_ROOMS_STATE),
  );

  it("drops invalid timelines without dropping other room data", () => {
    const storage = storageWith(
      JSON.stringify({
        rooms: [room],
        messages: { [room.id]: [{ kind: "user", deliveries: [null] }] },
        activeRoomId: room.id,
      }),
    );
    expect(readRoomsStorage(storage)).toEqual({
      rooms: [room],
      messages: { [room.id]: [] },
      activeRoomId: room.id,
    });
  });

  it("retains pending deliveries, limits completed messages, and omits streaming replies", () => {
    const storage = storageWith();
    const replies = Array.from({ length: COMPLETED_ROOM_MESSAGE_LIMIT + 3 }, (_, index) => ({
      ...reply,
      id: "reply-" + index,
      triggerUserMessageId: "completed-request-" + index,
    }));
    expect(
      writeRoomsStorage(
        {
          rooms: [room],
          messages: { [room.id]: [userMessage, ...replies, { ...reply, streaming: true }] },
          activeRoomId: room.id,
        },
        storage,
      ),
    ).toEqual({ ok: true });

    const saved = readRoomsStorage(storage);
    expect(saved.messages[room.id]).toEqual([userMessage, ...replies.slice(3)]);
  });

  it("keeps an active relay and its finished reply past the completed history limit", () => {
    const storage = storageWith();
    const laterReplies = Array.from({ length: COMPLETED_ROOM_MESSAGE_LIMIT + 1 }, (_, index) => ({
      ...reply,
      id: "later-" + index,
      runId: "later-run",
      triggerUserMessageId: "later-request-" + index,
    }));
    expect(
      writeRoomsStorage(
        {
          rooms: [room],
          messages: { [room.id]: [relayMessage, reply, ...laterReplies] },
          activeRoomId: room.id,
        },
        storage,
      ),
    ).toEqual({ ok: true });
    expect(readRoomsStorage(storage).messages[room.id]).toEqual([
      relayMessage,
      reply,
      ...laterReplies.slice(1),
    ]);
  });

  it("round-trips room workflow definitions, active workflow runs, and legacy rooms smoothly", () => {
    const workflowRoom: ChatRoom = {
      ...room,
      id: "wf-room",
      workflow: {
        id: "wf-1",
        name: "Engineering Pipeline",
        budgetTier: "economy",
        escalationPolicy: "hybrid",
        stepByStepDefault: true,
        nodes: [
          { id: "dev", kind: "handoff", label: "Implement", memberKeys: ["member"] },
          {
            id: "qa",
            kind: "review",
            label: "QA Review",
            memberKeys: ["review"],
            rejectTargetMemberKey: "member",
            maxRejectRounds: 3,
          },
        ],
      },
    };
    const workflowMessage: RoomUserMessage = {
      ...userMessage,
      id: "wf-msg",
      deliveries: [
        {
          ...userMessage.deliveries[0]!,
          workflowStepTag: "wf:0:1",
          freshContext: true,
        },
      ],
      workflowRun: {
        workflowId: "wf-1",
        workflowName: "Engineering Pipeline",
        escalationPolicy: "hybrid",
        status: "waiting_step_confirm",
        stepByStep: true,
        pendingStepAdvance: {
          nextNodeIndex: 1,
          nextNodeLabel: "QA Review",
          dispatchTargetMemberKeys: ["review"],
          dispatchPrompt: "[Auto-Review · QA Review]\nPlease review.",
          tier1EscalatedModel: {
            driverKind: "codex",
            model: "gpt-6.2-sol",
            effort: "xhigh",
            serviceTier: "default",
            displayName: "GPT-6.2-Sol (xhigh)",
          },
          isRejectRetry: false,
          tier1EscalationNodeId: "qa",
          tier1EscalationRound: 2,
          tier1EscalationNote: "Auto-escalated to GPT-6.2-Sol (xhigh)",
        },
        currentNodeIndex: 0,
        nodes: workflowRoom.workflow!.nodes,
        originalPrompt: "Build feature",
        rejectRoundsByNode: {},
        tier1EscalatedNodes: [],
        outputsByNodeId: {},
        escalationBrief: null,
        events: [
          {
            id: "evt-start-wf-1",
            kind: "handoff",
            detail: "Workflow started: Implement",
            at: timestamp,
          },
        ],
      },
    };
    const storage = storageWith();
    const data = {
      rooms: [room, workflowRoom],
      messages: { [room.id]: [userMessage], [workflowRoom.id]: [workflowMessage] },
      activeRoomId: workflowRoom.id,
    };
    expect(writeRoomsStorage(data, storage)).toEqual({ ok: true });
    expect(readRoomsStorage(storage)).toEqual(data);
  });

  it("persists cancelled delivery status and treats it as non-pending", () => {
    const storage = storageWith();
    const cancelledUser: RoomUserMessage = {
      ...userMessage,
      id: "cancelled-round",
      deliveries: [
        {
          memberKey: "member",
          ref,
          alias: "成员",
          commandId: "cmd-cancelled-1",
          messageId: "msg-cancelled-1",
          status: "cancelled",
          updatedAt: timestamp,
        },
      ],
    };
    const data = {
      rooms: [room],
      messages: { [room.id]: [cancelledUser] },
      activeRoomId: room.id,
    };
    expect(isPendingRoomMessage(cancelledUser)).toBe(false);
    expect(writeRoomsStorage(data, storage)).toEqual({ ok: true });
    expect(readRoomsStorage(storage)).toEqual(data);
  });

  it("retains up to 16 unreconciled cancelled rounds past 200 completed messages and ages them out once reconciled", () => {
    const makeCompletedReply = (index: number): RoomAssistantMessage => ({
      ...reply,
      id: `completed-${index}`,
      runId: `run-completed-${index}`,
      sourceItemId: `item-completed-${index}`,
      text: `Done ${index}`,
    });
    const makeUnreconciledCancelled = (id: string): RoomUserMessage => ({
      ...userMessage,
      id,
      deliveries: [
        {
          memberKey: "member",
          ref,
          alias: "成员",
          commandId: `cmd-${id}`,
          messageId: `msg-${id}`,
          status: "cancelled",
          updatedAt: timestamp,
        },
      ],
    });

    const oldUnreconciled = makeUnreconciledCancelled("u-old");
    const trailingCompleted = Array.from({ length: 205 }, (_, index) => makeCompletedReply(index));

    // 1. Unreconciled cancelled round survives past 205 newer completed messages while staying non-pending.
    expect(isPendingRoomMessage(oldUnreconciled)).toBe(false);
    const retainedWithUnreconciled = durableRoomTimeline([oldUnreconciled, ...trailingCompleted]);
    expect(retainedWithUnreconciled.some((entry) => entry.id === "u-old")).toBe(true);
    expect(retainedWithUnreconciled).toHaveLength(COMPLETED_ROOM_MESSAGE_LIMIT + 1);

    // 2. Once reconciled with a real runId + completed status, it ages out naturally past 200 completed messages.
    const reconciledOld: RoomUserMessage = {
      ...oldUnreconciled,
      deliveries: [
        {
          ...oldUnreconciled.deliveries[0]!,
          status: "completed",
          runId: "run-reconciled-old",
        },
      ],
    };
    const retainedAfterReconcile = durableRoomTimeline([reconciledOld, ...trailingCompleted]);
    expect(retainedAfterReconcile.some((entry) => entry.id === "u-old")).toBe(false);
    expect(retainedAfterReconcile).toHaveLength(COMPLETED_ROOM_MESSAGE_LIMIT);

    // 3. More than 16 unreconciled cancelled rounds retain only the latest 16 alongside 200 completed messages.
    const manyUnreconciled = Array.from({ length: 20 }, (_, index) =>
      makeUnreconciledCancelled(`u-cancelled-${index}`),
    );
    const retainedBounded = durableRoomTimeline([...manyUnreconciled, ...trailingCompleted]);
    const retainedCancelledIds = retainedBounded
      .filter((entry) => entry.id.startsWith("u-cancelled-"))
      .map((entry) => entry.id);
    expect(retainedCancelledIds).toEqual(
      Array.from({ length: 16 }, (_, index) => `u-cancelled-${index + 4}`),
    );
    expect(retainedBounded).toHaveLength(COMPLETED_ROOM_MESSAGE_LIMIT + 16);
  });

  it("allocates the 400-message cap strictly by priority (active -> unreconciled cancelled -> completed)", () => {
    const oldUnreconciled: RoomUserMessage = {
      ...userMessage,
      id: "u-old-unreconciled",
      deliveries: [
        {
          memberKey: "member",
          ref,
          alias: "成员",
          commandId: "cmd-old-unreconciled",
          messageId: "msg-old-unreconciled",
          status: "cancelled",
          updatedAt: timestamp,
        },
      ],
    };
    const activePending = Array.from({ length: 200 }, (_, index): RoomUserMessage => ({
      ...userMessage,
      id: `u-active-${index}`,
      deliveries: [
        {
          memberKey: "member",
          ref,
          alias: "成员",
          commandId: `cmd-active-${index}`,
          messageId: `msg-active-${index}`,
          status: "running",
          runId: `run-active-${index}`,
          updatedAt: timestamp,
        },
      ],
    }));
    const completed = Array.from({ length: 200 }, (_, index): RoomAssistantMessage => ({
      ...reply,
      id: `completed-${index}`,
      runId: `run-completed-${index}`,
      sourceItemId: `item-completed-${index}`,
      text: `Done ${index}`,
    }));

    const retained = durableRoomTimeline([oldUnreconciled, ...activePending, ...completed]);
    expect(retained).toHaveLength(400);
    expect(retained[0]?.id).toBe("u-old-unreconciled");
    expect(retained.filter((entry) => entry.id.startsWith("u-active-"))).toHaveLength(200);
    expect(retained.some((entry) => entry.id === "completed-0")).toBe(false);
    expect(retained.some((entry) => entry.id === "completed-1")).toBe(true);
    expect(retained.at(-1)?.id).toBe("completed-199");
  });

  it("retains finished replies of an active multi-member broadcast round past 200 completed messages", () => {
    const broadcastUser: RoomUserMessage = {
      ...userMessage,
      id: "u-broadcast-active",
      broadcastAll: true,
      targetMemberKeys: ["member", "review"],
      deliveries: [
        {
          memberKey: "member",
          ref,
          alias: "产品",
          commandId: "cmd-b1",
          messageId: "msg-b1",
          status: "completed",
          runId: "run-b1",
          updatedAt: timestamp,
        },
        {
          memberKey: "review",
          ref,
          alias: "审核",
          commandId: "cmd-b2",
          messageId: "msg-b2",
          status: "queued",
          updatedAt: timestamp,
        },
      ],
    };
    const broadcastReply: RoomAssistantMessage = {
      ...reply,
      id: "a-broadcast-1",
      runId: "run-b1",
      sourceItemId: "item-b1",
      triggerUserMessageId: broadcastUser.id,
      text: "产品已完成回复",
    };
    const trailingCompleted = Array.from({ length: 200 }, (_, index): RoomAssistantMessage => ({
      ...reply,
      id: `completed-after-broadcast-${index}`,
      runId: `run-after-${index}`,
      sourceItemId: `item-after-${index}`,
      text: `Done ${index}`,
    }));

    const retained = durableRoomTimeline([broadcastUser, broadcastReply, ...trailingCompleted]);
    expect(retained).toHaveLength(202);
    expect(retained[0]?.id).toBe(broadcastUser.id);
    expect(retained[1]?.id).toBe(broadcastReply.id);
  });

  it("reports storage write failures and tolerates denied reads", () => {
    const storage = {
      getItem: () => {
        throw new Error("Access denied");
      },
      setItem: () => {
        throw new Error("Quota exceeded");
      },
    };
    expect(readRoomsStorage(storage)).toEqual(EMPTY_ROOMS_STATE);
    expect(writeRoomsStorage(EMPTY_ROOMS_STATE, storage)).toEqual({
      ok: false,
      error: "Quota exceeded",
    });
  });
});
