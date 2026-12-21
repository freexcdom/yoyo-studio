import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveRoomBadgeSummary,
  detectRoomCompletionNotices,
  formatCompactBadgeCount,
  formatUnreadBadgeCount,
} from "./notifications";
import type { RoomAssistantMessage, RoomTimelineMessage, RoomUserMessage } from "./types";

const ENV_ID = EnvironmentId.make("desktop");
const REF = { environmentId: ENV_ID, threadId: ThreadId.make("t-1") };

function userMsg(overrides: Partial<RoomUserMessage> = {}): RoomUserMessage {
  return {
    id: "u-1",
    kind: "user",
    text: "@产品 评审一下",
    createdAt: "2026-11-24T01:00:00.000Z",
    targetMemberKeys: ["product"],
    broadcastAll: false,
    routedToDefaultOwner: false,
    deliveries: [
      {
        memberKey: "product",
        ref: REF,
        alias: "产品",
        commandId: "cmd-1",
        messageId: "msg-1",
        status: "running",
        updatedAt: "2026-11-24T01:00:05.000Z",
      },
    ],
    ...overrides,
  };
}

function assistantMsg(overrides: Partial<RoomAssistantMessage> = {}): RoomAssistantMessage {
  return {
    id: "a-1",
    kind: "assistant",
    memberKey: "product",
    ref: REF,
    alias: "产品",
    runId: "run-1",
    sourceItemId: "item-1",
    triggerUserMessageId: "u-1",
    fromStandaloneThread: false,
    text: "已经整理好三套方案，建议先上方案 A。",
    streaming: false,
    createdAt: "2026-11-24T01:01:00.000Z",
    ...overrides,
  };
}

describe("rooms notifications & unread badges", () => {
  it("counts completed replies and failed deliveries newer than lastReadAt, and zeros when actively viewing", () => {
    const timeline: readonly RoomTimelineMessage[] = [
      userMsg(),
      assistantMsg({ id: "old", createdAt: "2026-11-24T00:50:00.000Z", text: "旧消息" }),
      assistantMsg({ id: "streaming", createdAt: "2026-11-24T01:02:00.000Z", streaming: true }),
      assistantMsg({ id: "new-1", createdAt: "2026-11-24T01:01:00.000Z" }),
    ];

    const unread = deriveRoomBadgeSummary(timeline, "2026-11-24T01:00:00.000Z", false);
    expect(unread.unreadCount).toBe(1);
    expect(unread.runningCount).toBe(1);
    expect(unread.hasFailedUnread).toBe(false);
    expect(unread.latestPreview).toContain("@产品:");

    const viewing = deriveRoomBadgeSummary(timeline, "2026-11-24T01:00:00.000Z", true);
    expect(viewing.unreadCount).toBe(0);
    expect(viewing.runningCount).toBe(1);
  });

  it("counts failed deliveries after lastReadAt and marks hasFailedUnread", () => {
    const timeline: readonly RoomTimelineMessage[] = [
      userMsg({
        deliveries: [
          {
            memberKey: "product",
            ref: REF,
            alias: "产品",
            commandId: "cmd-1",
            messageId: "msg-1",
            status: "failed",
            error: "Connection dropped",
            updatedAt: "2026-11-24T01:02:00.000Z",
          },
        ],
      }),
    ];

    const summary = deriveRoomBadgeSummary(timeline, "2026-11-24T01:00:00.000Z", false);
    expect(summary.unreadCount).toBe(1);
    expect(summary.hasFailedUnread).toBe(true);
  });

  it("emits completion notices when replies finish streaming, relays complete, or deliveries fail", () => {
    const prev: readonly RoomTimelineMessage[] = [
      userMsg({
        relay: {
          status: "running",
          currentStepIndex: 1,
          steps: [
            {
              memberKey: "product",
              alias: "产品",
              ref: REF,
              instruction: "写方案",
              status: "completed",
            },
            {
              memberKey: "host",
              alias: "总控",
              ref: REF,
              instruction: "复核",
              deliveryCommandId: "cmd-2",
              status: "running",
            },
          ],
        },
      }),
      assistantMsg({ id: "a-stream", streaming: true, text: "正在写..." }),
    ];
    const next: readonly RoomTimelineMessage[] = [
      userMsg({
        deliveries: [
          {
            memberKey: "product",
            ref: REF,
            alias: "产品",
            commandId: "cmd-1",
            messageId: "msg-1",
            status: "failed",
            error: "Timeout",
            updatedAt: "2026-11-24T01:03:00.000Z",
          },
        ],
        relay: {
          status: "completed",
          currentStepIndex: 1,
          steps: [
            {
              memberKey: "product",
              alias: "产品",
              ref: REF,
              instruction: "写方案",
              status: "completed",
            },
            {
              memberKey: "host",
              alias: "总控",
              ref: REF,
              instruction: "复核",
              deliveryCommandId: "cmd-2",
              status: "completed",
            },
          ],
        },
      }),
      assistantMsg({ id: "a-stream", streaming: false, text: "评审完成！" }),
    ];

    const notices = detectRoomCompletionNotices({ id: "r-1", name: "Acme 核心群" }, prev, next);
    expect(notices.map((n) => [n.kind, n.senderAlias, n.roomName])).toEqual([
      ["relay_completed", undefined, "Acme 核心群"],
      ["failed", "产品", "Acme 核心群"],
      ["reply", "产品", "Acme 核心群"],
    ]);

    // No duplicate notices when timeline hasn't changed.
    expect(detectRoomCompletionNotices({ id: "r-1", name: "Acme 核心群" }, next, next)).toEqual([]);
  });

  it("treats cancelled deliveries as settled with zero running, zero unread, and no failure notices", () => {
    const cancelledUser = userMsg({
      deliveries: [
        {
          memberKey: "product",
          ref: REF,
          alias: "产品",
          commandId: "cmd-cancelled",
          messageId: "msg-cancelled",
          status: "cancelled",
          updatedAt: "2026-11-24T01:02:00.000Z",
        },
      ],
    });
    const summary = deriveRoomBadgeSummary([cancelledUser], "2026-11-24T01:00:00.000Z", false);
    expect(summary.runningCount).toBe(0);
    expect(summary.unreadCount).toBe(0);
    expect(summary.hasFailedUnread).toBe(false);

    const notices = detectRoomCompletionNotices(
      { id: "r-1", name: "Acme 核心群" },
      [userMsg()],
      [cancelledUser],
    );
    expect(notices).toEqual([]);
  });

  it("formats compact and full unread badge counts", () => {
    expect(formatCompactBadgeCount(0)).toBe("");
    expect(formatCompactBadgeCount(5)).toBe("5");
    expect(formatCompactBadgeCount(12)).toBe("9+");
    expect(formatUnreadBadgeCount(0)).toBe("");
    expect(formatUnreadBadgeCount(42)).toBe("42");
    expect(formatUnreadBadgeCount(120)).toBe("99+");
  });
});
