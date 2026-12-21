import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  createRoomCommitTracker,
  createRoomDispatchBookkeeping,
  isRoomExecutionSettled,
} from "./executionBookkeeping";
import { EMPTY_ROOMS_STATE } from "./storage";
import type { ChatRoom, RoomUserMessage } from "./types";

const timestamp = "2026-01-01T00:00:00.000Z";
const room: ChatRoom = {
  id: "room",
  name: "Room",
  description: "",
  members: [],
  defaultOwnerKey: null,
  createdAt: timestamp,
  updatedAt: timestamp,
};
const owner = { roomId: room.id, userMessageId: "message" };

function roomState(status: RoomUserMessage["deliveries"][number]["status"]) {
  const message: RoomUserMessage = {
    id: owner.userMessageId,
    kind: "user",
    text: "Review",
    createdAt: timestamp,
    targetMemberKeys: ["member"],
    routedToDefaultOwner: false,
    broadcastAll: false,
    deliveries: [
      {
        memberKey: "member",
        ref: { environmentId: EnvironmentId.make("local"), threadId: ThreadId.make("thread") },
        alias: "Member",
        commandId: "command",
        messageId: "delivery",
        status,
        updatedAt: timestamp,
      },
    ],
  };
  return { ...EMPTY_ROOMS_STATE, rooms: [room], messages: { [room.id]: [message] } };
}

describe("room execution bookkeeping", () => {
  it("bounds completed dispatch history while leaving active work protected", () => {
    let now = 0;
    const dispatches = createRoomDispatchBookkeeping(() => now, 2);
    dispatches.begin("active", owner);
    dispatches.settle(roomState("waiting"));
    for (const command of ["first", "second", "third"]) {
      dispatches.begin(command, owner);
      dispatches.retire(command);
    }
    expect(dispatches.has("first")).toBe(false);
    expect(dispatches.has("active")).toBe(true);
    expect(dispatches.has("third")).toBe(true);
    now += 5 * 60_000;
    expect(dispatches.has("third")).toBe(false);
    expect(dispatches.has("active")).toBe(true);
    dispatches.settle(roomState("completed"));
    expect(dispatches.has("active")).toBe(true);
    now += 5 * 60_000;
    expect(dispatches.has("active")).toBe(false);
  });

  it("requires a terminal or deleted room execution before releasing ownership", () => {
    expect(isRoomExecutionSettled(roomState("queued"), owner)).toBe(false);
    expect(isRoomExecutionSettled(roomState("waiting"), owner)).toBe(false);
    expect(isRoomExecutionSettled(roomState("completed"), owner)).toBe(true);
    expect(isRoomExecutionSettled(EMPTY_ROOMS_STATE, owner)).toBe(true);
  });

  it("protects overlapping commits from cancellation without retaining completed generations", () => {
    const commits = createRoomCommitTracker();
    const previous = commits.begin(owner.userMessageId);
    commits.cancel(owner.userMessageId);
    const retry = commits.begin(owner.userMessageId);
    expect(previous()).toBe(true);
    expect(retry()).toBe(false);
    const next = commits.begin(owner.userMessageId);
    commits.cancelAll();
    expect(next()).toBe(true);
    const fresh = commits.begin(owner.userMessageId);
    expect(fresh()).toBe(false);
  });
});
