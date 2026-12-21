import { truncateText } from "./mentions";
import { isPendingRoomMessage } from "./storage";
import type { ChatRoom, RoomBadgeSummary, RoomTimelineMessage, RoomUserMessage } from "./types";

export interface RoomCompletionNotice {
  readonly id: string;
  readonly roomId: string;
  readonly roomName: string;
  readonly kind: "reply" | "relay_completed" | "failed";
  readonly senderAlias?: string;
  readonly preview: string;
}

export function formatUnreadBadgeCount(count: number): string {
  if (count <= 0) return "";
  return count > 99 ? "99+" : String(count);
}

export function formatCompactBadgeCount(count: number): string {
  if (count <= 0) return "";
  return count > 9 ? "9+" : String(count);
}

export function latestRoomTimestamp(
  room: Pick<ChatRoom, "updatedAt">,
  timeline: readonly RoomTimelineMessage[],
): string {
  let latest = room.updatedAt;
  for (const entry of timeline) {
    if (entry.kind === "assistant") {
      if (!entry.streaming && entry.createdAt > latest) latest = entry.createdAt;
      continue;
    }
    if (entry.createdAt > latest) latest = entry.createdAt;
    for (const delivery of entry.deliveries) {
      if (delivery.updatedAt > latest) latest = delivery.updatedAt;
    }
  }
  return latest;
}

function summarizeMessagePreview(message: RoomTimelineMessage): string {
  if (message.kind === "assistant") {
    const compact = message.text.replace(/\s+/gu, " ").trim();
    return compact ? `@${message.alias}: ${truncateText(compact, 72)}` : `@${message.alias}`;
  }
  const compact = message.text.replace(/\s+/gu, " ").trim();
  if (compact) return truncateText(compact, 72);
  const firstAttachment = message.attachments?.[0]?.name;
  return firstAttachment ? `[${truncateText(firstAttachment, 40)}]` : "";
}

function countRunningDeliveries(message: RoomUserMessage): number {
  let count = 0;
  for (const delivery of message.deliveries) {
    if (
      delivery.status === "queued" ||
      delivery.status === "running" ||
      delivery.status === "waiting"
    ) {
      count += 1;
    }
  }
  if (count === 0 && message.relay?.status === "running") {
    return 1;
  }
  return count;
}

/**
 * Computes WeChat-style unread count, running count, and latest message preview for one room.
 */
export function deriveRoomBadgeSummary(
  timeline: readonly RoomTimelineMessage[],
  lastReadAt: string | undefined,
  isActivelyViewing = false,
): RoomBadgeSummary {
  let unreadCount = 0;
  let runningCount = 0;
  let hasFailedUnread = false;

  for (const entry of timeline) {
    if (entry.kind === "assistant") {
      if (
        !isActivelyViewing &&
        !entry.streaming &&
        lastReadAt !== undefined &&
        entry.createdAt > lastReadAt
      ) {
        unreadCount += 1;
      }
      continue;
    }
    if (isPendingRoomMessage(entry)) {
      runningCount += countRunningDeliveries(entry);
    }
    if (!isActivelyViewing && lastReadAt !== undefined) {
      for (const delivery of entry.deliveries) {
        if (delivery.status === "failed" && delivery.updatedAt > lastReadAt) {
          unreadCount += 1;
          hasFailedUnread = true;
        }
      }
    }
  }

  let latestPreview: string | undefined;
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    const candidate = timeline[index]!;
    if (candidate.kind === "assistant" && candidate.streaming && !candidate.text.trim()) {
      continue;
    }
    const text = summarizeMessagePreview(candidate);
    if (text) {
      latestPreview = text;
      break;
    }
  }

  return {
    unreadCount,
    runningCount,
    hasFailedUnread,
    ...(latestPreview ? { latestPreview } : {}),
  };
}

/**
 * Diffs a room timeline before and after reconciliation to detect newly finished replies,
 * completed relay chains, or failed deliveries worthy of a WeChat-style toast alert.
 */
export function detectRoomCompletionNotices(
  room: Pick<ChatRoom, "id" | "name">,
  previousTimeline: readonly RoomTimelineMessage[],
  nextTimeline: readonly RoomTimelineMessage[],
): readonly RoomCompletionNotice[] {
  const prevAssistants = new Map<string, { readonly streaming: boolean }>();
  const prevUsers = new Map<string, RoomUserMessage>();
  for (const entry of previousTimeline) {
    if (entry.kind === "assistant") {
      prevAssistants.set(entry.id, { streaming: entry.streaming });
    } else {
      prevUsers.set(entry.id, entry);
    }
  }

  const notices: RoomCompletionNotice[] = [];
  for (const entry of nextTimeline) {
    if (entry.kind === "assistant") {
      if (entry.streaming || entry.fromStandaloneThread) continue;
      const prior = prevAssistants.get(entry.id);
      if (prior && !prior.streaming) continue;
      const compact = entry.text.replace(/\s+/gu, " ").trim();
      notices.push({
        id: `reply:${room.id}:${entry.id}`,
        roomId: room.id,
        roomName: room.name,
        kind: "reply",
        senderAlias: entry.alias,
        preview: truncateText(compact, 96),
      });
      continue;
    }

    const priorUser = prevUsers.get(entry.id);
    if (priorUser?.relay?.status === "running" && entry.relay?.status === "completed") {
      const chain = entry.relay.steps.map((step) => `@${step.alias}`).join(" → ");
      notices.push({
        id: `relay:${room.id}:${entry.id}`,
        roomId: room.id,
        roomName: room.name,
        kind: "relay_completed",
        preview: chain,
      });
    }

    if (priorUser) {
      const priorByCmd = new Map(
        priorUser.deliveries.map((delivery) => [delivery.commandId, delivery.status] as const),
      );
      for (const delivery of entry.deliveries) {
        if (delivery.status !== "failed") continue;
        if (priorByCmd.get(delivery.commandId) === "failed") continue;
        notices.push({
          id: `failed:${room.id}:${delivery.commandId}`,
          roomId: room.id,
          roomName: room.name,
          kind: "failed",
          senderAlias: delivery.alias,
          preview: truncateText(delivery.error ?? "", 96),
        });
      }
    }
  }

  return notices;
}
