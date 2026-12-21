import { ChatAttachmentId } from "@t3tools/contracts";
import type { ReplyStyleMode } from "@t3tools/contracts/settings";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";
import { buildRoomPromptForMember, truncateText } from "./mentions";
import type {
  ChatRoom,
  RoomAssistantMessage,
  RoomDeliveryRecord,
  RoomMember,
  RoomMessageAttachment,
  RoomRaceRound,
  RoomRelayState,
  RoomRelayStep,
  RoomReplyReference,
  RoomTimelineMessage,
  RoomUserMessage,
} from "./types";

export const MAX_RELAY_HOPS = 4;
const MAX_RELAY_OUTPUT_CHARS = 1_200;
const RELAY_DELIMITER = /(?:→|->|=>)\s*(?=@)/u;
const RELAY_STEP = /^\s*@([\p{L}\p{N}\p{M}_-]+)\s*[:：]?\s*([\s\S]*)$/u;

export interface ParsedRoomRelayChain {
  readonly steps: readonly Pick<RoomRelayStep, "memberKey" | "alias" | "instruction">[];
  readonly unknownAliases: readonly string[];
  readonly tooLong: boolean;
  readonly hasDuplicateAdjacent: boolean;
}

export function parseRoomRelayChain(
  text: string,
  members: readonly Pick<RoomMember, "key" | "alias">[],
): ParsedRoomRelayChain | null {
  const segments = text.split(RELAY_DELIMITER);
  if (segments.length < 2) return null;

  const membersByAlias = new Map(members.map((member) => [member.alias.toLowerCase(), member]));
  const steps: ParsedRoomRelayChain["steps"][number][] = [];
  const unknownAliases = new Map<string, string>();
  let previousAlias: string | undefined;
  let hasDuplicateAdjacent = false;
  for (const segment of segments) {
    const match = RELAY_STEP.exec(segment);
    if (!match) return null;
    const alias = match[1]!;
    const normalized = alias.toLowerCase();
    hasDuplicateAdjacent ||= normalized === previousAlias;
    previousAlias = normalized;
    const member = membersByAlias.get(normalized);
    if (member) {
      steps.push({ memberKey: member.key, alias: member.alias, instruction: match[2]!.trim() });
    } else if (!unknownAliases.has(normalized)) {
      unknownAliases.set(normalized, alias);
    }
  }
  return {
    steps,
    unknownAliases: [...unknownAliases.values()],
    tooLong: segments.length > MAX_RELAY_HOPS,
    hasDuplicateAdjacent,
  };
}

export function buildRelayStepPrompt({
  room,
  step,
  stepIndex,
  totalSteps,
  originalText,
  previousOutputs,
  recentMessages,
  attachments,
  replyTo,
  replyStyleMode,
}: {
  readonly room: Pick<ChatRoom, "name">;
  readonly step: Pick<RoomRelayStep, "alias" | "instruction">;
  readonly stepIndex: number;
  readonly totalSteps: number;
  readonly originalText: string;
  readonly previousOutputs: readonly { readonly alias: string; readonly text: string }[];
  readonly recentMessages: readonly RoomTimelineMessage[];
  readonly attachments?: readonly Pick<RoomMessageAttachment, "type" | "name">[];
  readonly replyTo?: RoomReplyReference;
  readonly replyStyleMode?: ReplyStyleMode;
}): string {
  const outputs = previousOutputs
    .slice(1 - MAX_RELAY_HOPS)
    .filter(({ text }) => text.trim().length > 0)
    .map(({ alias, text }) =>
      ["@" + truncateText(alias, 80), truncateText(text.trim(), MAX_RELAY_OUTPUT_CHARS)].join("\n"),
    );
  return buildRoomPromptForMember({
    room: { name: truncateText(room.name, 160) },
    member: { alias: truncateText(step.alias, 80) },
    userText: [
      "你负责本次接力的第 " + (stepIndex + 1) + " 步，共 " + totalSteps + " 步。",
      "原始需求",
      truncateText(originalText.trim(), 3_200),
      ...(outputs.length ? ["前序成员的结果", ...outputs] : []),
      "当前任务",
      truncateText(step.instruction.trim(), 1_600) || "结合原始需求和前序结果继续处理。",
      "只处理当前步骤，回复结果以及下一位成员需要知道的信息。",
    ].join("\n"),
    recentMessages,
    maxContextChars: 960,
    ...(attachments ? { attachments } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(replyStyleMode ? { replyStyleMode } : {}),
  });
}

export function buildHandoffDraft(
  {
    fromAlias,
    excerpt,
    targetAlias,
  }: {
    readonly fromAlias: string;
    readonly excerpt: string;
    readonly targetAlias: string;
  },
  resolve: MessageResolver = m,
): string {
  const context = resolve(msg("Continue from {alias}'s reply.", { alias: fromAlias }));
  // Quoted mentions would otherwise become recipients or start another relay.
  const body = [context, truncateText(excerpt.trim(), MAX_RELAY_OUTPUT_CHARS)]
    .filter(Boolean)
    .join("\n\n")
    .replaceAll("@", "＠");
  return "@" + targetAlias + " " + body;
}

export function isPendingRoomAttachmentId(attachmentId: string): boolean {
  return attachmentId.startsWith("pending-");
}

export function queueRoomRelayStep({
  room,
  message,
  relay,
  stepIndex,
  recentMessages,
  queuedAt,
  replyStyleMode,
}: {
  readonly room: Pick<ChatRoom, "name">;
  readonly message: RoomUserMessage;
  readonly relay: RoomRelayState;
  readonly stepIndex: number;
  readonly recentMessages: readonly RoomTimelineMessage[];
  readonly queuedAt: string;
  readonly replyStyleMode?: ReplyStyleMode;
}): RoomUserMessage {
  const step = relay.steps[stepIndex]!;
  const attachments = (message.attachments ?? []).flatMap((attachment) => {
    const uploads = attachment.uploads.filter(
      ({ environmentId }) => environmentId === step.ref.environmentId,
    );
    // The upload can be claimed again for a different member's thread in this environment.
    const upload =
      uploads.find(({ attachmentId }) => isPendingRoomAttachmentId(attachmentId)) ?? uploads[0];
    return upload
      ? [
          {
            id: ChatAttachmentId.make(upload.attachmentId),
            type: attachment.type,
            name: attachment.name,
            mimeType: attachment.mimeType,
            sizeBytes: attachment.sizeBytes,
          },
        ]
      : [];
  });
  // Reconciliation and reloads use the same command id for this step's first attempt.
  const stepId = message.id + "-relay-" + stepIndex;
  const delivery: RoomDeliveryRecord = {
    memberKey: step.memberKey,
    alias: step.alias,
    ref: step.ref,
    commandId: stepId,
    messageId: stepId,
    prompt: buildRelayStepPrompt({
      room,
      step,
      stepIndex,
      totalSteps: relay.steps.length,
      originalText: message.text,
      previousOutputs: relay.steps
        .slice(0, stepIndex)
        .flatMap(({ alias, summary }) => (summary ? [{ alias, text: summary }] : [])),
      recentMessages: recentMessages.filter((entry) =>
        entry.kind === "user" ? entry.id !== message.id : entry.triggerUserMessageId !== message.id,
      ),
      attachments,
      ...(message.replyTo ? { replyTo: message.replyTo } : {}),
      ...(replyStyleMode ? { replyStyleMode } : {}),
    }),
    ...(attachments.length > 0 ? { attachments } : {}),
    status: "queued",
    updatedAt: queuedAt,
  };
  return {
    ...message,
    deliveries: [...message.deliveries, delivery],
    relay: {
      ...relay,
      currentStepIndex: stepIndex,
      steps: relay.steps.with(stepIndex, {
        ...step,
        status: "running",
        deliveryCommandId: delivery.commandId,
      }),
    },
  };
}

export function settleRoomRelayStep(
  message: RoomUserMessage,
  assistantMessages: readonly RoomAssistantMessage[],
  options?: { readonly allowEmptyReply?: boolean; readonly projectedOutput?: string },
): RoomRelayState | undefined {
  const { relay } = message;
  if (relay?.status !== "running" && relay?.status !== "cancelled") return;
  const { currentStepIndex, steps } = relay;
  const step = steps[currentStepIndex];
  if (step?.status !== "running") return;
  const delivery = message.deliveries.find(({ commandId }) => commandId === step.deliveryCommandId);
  if (delivery?.status === "failed") {
    return {
      ...relay,
      status: relay.status === "cancelled" ? "cancelled" : "failed",
      steps: steps.with(currentStepIndex, { ...step, status: "failed" }),
    };
  }
  if (delivery?.status !== "completed" || delivery.runId === undefined) return;
  if (options?.projectedOutput !== undefined) {
    const trimmed = options.projectedOutput.trim();
    if (!trimmed && !options.allowEmptyReply) return;
    const summary = truncateText(trimmed, MAX_RELAY_OUTPUT_CHARS);
    return {
      ...relay,
      status:
        relay.status === "running" && currentStepIndex === steps.length - 1
          ? "completed"
          : relay.status,
      steps: steps.with(currentStepIndex, {
        ...step,
        status: "completed",
        ...(summary ? { summary } : {}),
      }),
    };
  }
  const replies = assistantMessages.filter(
    (reply) =>
      reply.triggerUserMessageId === message.id &&
      reply.memberKey === step.memberKey &&
      reply.runId === delivery.runId &&
      !reply.fromStandaloneThread,
  );
  if (replies.some(({ streaming }) => streaming)) return;
  if (replies.length === 0 && !options?.allowEmptyReply) return;

  const summary = truncateText(
    replies.map(({ text }) => truncateText(text.trim(), MAX_RELAY_OUTPUT_CHARS)).join("\n\n"),
    MAX_RELAY_OUTPUT_CHARS,
  );
  return {
    ...relay,
    status:
      relay.status === "running" && currentStepIndex === steps.length - 1
        ? "completed"
        : relay.status,
    steps: steps.with(currentStepIndex, {
      ...step,
      status: "completed",
      ...(summary ? { summary } : {}),
    }),
  };
}

function isWorkflowRaceDelivery(message: RoomUserMessage, delivery: RoomDeliveryRecord): boolean {
  const tag = delivery.workflowStepTag;
  if (!tag) return false;
  if (tag.startsWith("wf:race:")) return true;
  const legacyMatch = /^wf:(\d+):\d+$/.exec(tag);
  if (legacyMatch) {
    const nodeIndex = Number(legacyMatch[1]);
    return message.workflowRun?.nodes[nodeIndex]?.kind === "race";
  }
  return false;
}

export interface WorkflowRaceDeliveryGroup {
  readonly stepTag: string;
  readonly deliveries: readonly RoomDeliveryRecord[];
}

export function workflowRaceDeliveryGroups(
  message: RoomUserMessage,
): readonly WorkflowRaceDeliveryGroup[] {
  const byTag = new Map<string, RoomDeliveryRecord[]>();
  const tagOrder: string[] = [];
  for (const delivery of message.deliveries) {
    if (!isWorkflowRaceDelivery(message, delivery) || !delivery.workflowStepTag) continue;
    let bucket = byTag.get(delivery.workflowStepTag);
    if (!bucket) {
      bucket = [];
      byTag.set(delivery.workflowStepTag, bucket);
      tagOrder.push(delivery.workflowStepTag);
    }
    bucket.push(delivery);
  }
  const groups: WorkflowRaceDeliveryGroup[] = [];
  for (const stepTag of tagOrder) {
    const deliveries = byTag.get(stepTag);
    if (deliveries && deliveries.length >= 2) {
      groups.push({ stepTag, deliveries });
    }
  }
  return groups;
}

export function isRoomRaceMessage(message: RoomTimelineMessage): message is RoomUserMessage {
  if (message.kind !== "user" || message.relay !== undefined) return false;
  if (message.workflowRun !== undefined) {
    return workflowRaceDeliveryGroups(message).length > 0;
  }
  return message.deliveries.length >= 2;
}

function parseTimestamp(value: string | undefined): number | null {
  const timestamp = value === undefined ? NaN : Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function buildRaceRound(
  round: RoomUserMessage,
  raceDeliveries: readonly RoomDeliveryRecord[],
  replies: readonly RoomAssistantMessage[],
  options: {
    readonly raceStepTag?: string;
    readonly winnerMemberKey: string | null;
  },
): RoomRaceRound {
  const completions = raceDeliveries
    .filter(({ status }) => status === "completed")
    .map((delivery) => ({
      commandId: delivery.commandId,
      endedAt: parseTimestamp(delivery.completedAt) ?? parseTimestamp(delivery.updatedAt),
    }))
    .sort((a, b) => (a.endedAt ?? Infinity) - (b.endedAt ?? Infinity));
  const completionByCommand = new Map(
    completions.map(({ commandId, endedAt }, index) => [commandId, { endedAt, rank: index + 1 }]),
  );
  const stepTag = options.raceStepTag;
  return {
    roundKey: stepTag ? `${round.id}::${stepTag}` : round.id,
    userMessageId: round.id,
    ...(stepTag ? { raceStepTag: stepTag } : {}),
    winnerMemberKey: options.winnerMemberKey,
    members: raceDeliveries.map((delivery) => {
      const completion = completionByCommand.get(delivery.commandId);
      const startedAt = parseTimestamp(delivery.startedAt) ?? parseTimestamp(round.createdAt);
      return {
        memberKey: delivery.memberKey,
        alias: delivery.alias,
        status: delivery.status,
        ...(delivery.runId !== undefined ? { runId: delivery.runId } : {}),
        rank: completion?.rank ?? null,
        durationMs:
          completion?.endedAt != null && startedAt !== null
            ? Math.max(0, completion.endedAt - startedAt)
            : null,
        assistantMessages: replies.filter(
          (reply) =>
            reply.memberKey === delivery.memberKey &&
            (delivery.runId === undefined
              ? delivery.status === "completed"
              : reply.runId === delivery.runId),
        ),
      };
    }),
  };
}

export function deriveRaceRounds(
  timeline: readonly RoomTimelineMessage[],
): readonly RoomRaceRound[] {
  const rounds = timeline.filter(isRoomRaceMessage);
  const repliesByRound = new Map(rounds.map(({ id }) => [id, [] as RoomAssistantMessage[]]));
  for (const message of timeline) {
    if (
      message.kind === "assistant" &&
      !message.fromStandaloneThread &&
      message.triggerUserMessageId !== undefined
    ) {
      repliesByRound.get(message.triggerUserMessageId)?.push(message);
    }
  }
  const derived: RoomRaceRound[] = [];
  for (const round of rounds) {
    const replies = repliesByRound.get(round.id) ?? [];
    if (round.workflowRun !== undefined) {
      const groups = workflowRaceDeliveryGroups(round);
      for (const group of groups) {
        const stepWinner =
          round.winnerByRaceStepTag?.[group.stepTag] ??
          (groups.length === 1 && round.winnerByRaceStepTag === undefined
            ? (round.winnerMemberKey ?? null)
            : null);
        derived.push(
          buildRaceRound(round, group.deliveries, replies, {
            raceStepTag: group.stepTag,
            winnerMemberKey: stepWinner,
          }),
        );
      }
      continue;
    }
    derived.push(
      buildRaceRound(round, round.deliveries, replies, {
        winnerMemberKey: round.winnerMemberKey ?? null,
      }),
    );
  }
  return derived;
}
