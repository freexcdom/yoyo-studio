import { ChatAttachment, ModelSelection, ScopedThreadRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";
import { m } from "~/i18n/messages";

import { MAX_RELAY_HOPS } from "./relay";
import type {
  SquadBudgetTier,
  SquadModelSpec,
  WorkflowEscalationPolicy,
  WorkflowNodeKind,
} from "./squadBlueprints";
import type {
  ChatRoom,
  RoomDeliveryRecord,
  RoomMemberAccent,
  RoomMessageAttachment,
  RoomRelayState,
  RoomRelayStep,
  RoomReplyReference,
  RoomTimelineMessage,
  RoomUserMessage,
} from "./types";
import type {
  RoomWorkflowDefinition,
  RoomWorkflowNode,
  RoomWorkflowRunState,
  RoomWorkflowRunStatus,
  WorkflowEscalationBrief,
  WorkflowPendingStepAdvance,
  WorkflowStepEvent,
} from "./workflowEngine";

export const ROOMS_STORAGE_KEY = "t3code:rooms:v1";
const ROOM_ITEM_KEY_PREFIX = "t3code:room:v1:";
const ROOM_DELETED_KEY_PREFIX = "t3code:room-deleted:v1:";
const ROOM_LAST_READ_KEY_PREFIX = "t3code:room-read:v1:";
const ROOMS_ACTIVE_KEY = "t3code:rooms-active:v1";
export const COMPLETED_ROOM_MESSAGE_LIMIT = 200;
const UNRECONCILED_CANCELLED_MESSAGE_LIMIT = 16;
const MAX_DURABLE_ROOM_MESSAGES = 400;

export function isRoomsStorageEventKey(key: string | null): boolean {
  return (
    key === null ||
    key === ROOMS_STORAGE_KEY ||
    key === ROOMS_ACTIVE_KEY ||
    key.startsWith(ROOM_ITEM_KEY_PREFIX) ||
    key.startsWith(ROOM_DELETED_KEY_PREFIX) ||
    key.startsWith(ROOM_LAST_READ_KEY_PREFIX)
  );
}

export interface StoredRoomsState {
  readonly rooms: readonly ChatRoom[];
  readonly messages: Readonly<Record<string, readonly RoomTimelineMessage[]>>;
  readonly activeRoomId: string | null;
  readonly lastReadAtByRoom?: Readonly<Record<string, string>>;
}

export type RoomsStorageResult = { ok: true } | { ok: false; error: string };

export const EMPTY_ROOMS_STATE: StoredRoomsState = {
  rooms: [],
  messages: {},
  activeRoomId: null,
};

type RoomsStorage = Pick<Storage, "getItem" | "setItem"> &
  Partial<Pick<Storage, "length" | "key" | "removeItem">>;

type EnumeratedRoomsStorage = Pick<
  Storage,
  "getItem" | "setItem" | "length" | "key" | "removeItem"
>;

function supportsEnumeratedRoomsStorage(
  storage: RoomsStorage | undefined,
): storage is EnumeratedRoomsStorage {
  return (
    storage !== undefined &&
    typeof storage.length === "number" &&
    typeof storage.key === "function" &&
    typeof storage.removeItem === "function"
  );
}

function roomItemKey(roomId: string): string {
  return `${ROOM_ITEM_KEY_PREFIX}${roomId}`;
}

function roomDeletedKey(roomId: string): string {
  return `${ROOM_DELETED_KEY_PREFIX}${roomId}`;
}

function roomLastReadPrefix(roomId: string): string {
  return `${ROOM_LAST_READ_KEY_PREFIX}${roomId}::`;
}

function roomLastReadKey(roomId: string, watermark?: string): string {
  return watermark !== undefined
    ? `${ROOM_LAST_READ_KEY_PREFIX}${roomId}::${watermark}`
    : `${ROOM_LAST_READ_KEY_PREFIX}${roomId}`;
}

function parseRoomIdFromLastReadKey(key: string): string {
  const rest = key.slice(ROOM_LAST_READ_KEY_PREFIX.length);
  const sepIndex = rest.indexOf("::");
  return sepIndex === -1 ? rest : rest.slice(0, sepIndex);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasStrings(record: Record<string, unknown>, fields: readonly string[]): boolean {
  return fields.every((field) => typeof record[field] === "string");
}

const isThreadRef = Schema.is(ScopedThreadRef);
const isModelSelection = Schema.is(ModelSelection);
const isChatAttachment = Schema.is(ChatAttachment);
const memberAccents = new Set<RoomMemberAccent>([
  "blue",
  "emerald",
  "violet",
  "amber",
  "rose",
  "cyan",
  "indigo",
  "orange",
]);

function isRoomMessageAttachment(value: unknown): value is RoomMessageAttachment {
  return (
    isRecord(value) &&
    hasStrings(value, ["id", "name", "mimeType"]) &&
    (value.type === "image" || value.type === "file") &&
    typeof value.sizeBytes === "number" &&
    Array.isArray(value.uploads) &&
    value.uploads.every(
      (upload: unknown) =>
        isRecord(upload) && hasStrings(upload, ["environmentId", "attachmentId"]),
    )
  );
}

function isRoomReplyReference(value: unknown): value is RoomReplyReference {
  return (
    isRecord(value) &&
    hasStrings(value, ["messageId", "excerpt"]) &&
    (value.kind === "user" || value.kind === "assistant") &&
    (value.alias === undefined || typeof value.alias === "string")
  );
}

function isRoomRelayStep(value: unknown): value is RoomRelayStep {
  return (
    isRecord(value) &&
    hasStrings(value, ["memberKey", "alias", "instruction"]) &&
    isThreadRef(value.ref) &&
    (value.status === "pending" ||
      value.status === "running" ||
      value.status === "completed" ||
      value.status === "failed" ||
      value.status === "cancelled") &&
    (value.deliveryCommandId === undefined || typeof value.deliveryCommandId === "string") &&
    (value.summary === undefined || typeof value.summary === "string")
  );
}

function isRoomRelayState(value: unknown): value is RoomRelayState {
  return (
    isRecord(value) &&
    (value.status === "running" ||
      value.status === "completed" ||
      value.status === "cancelled" ||
      value.status === "failed") &&
    Array.isArray(value.steps) &&
    value.steps.length >= 2 &&
    value.steps.length <= MAX_RELAY_HOPS &&
    value.steps.every(isRoomRelayStep) &&
    typeof value.currentStepIndex === "number" &&
    Number.isInteger(value.currentStepIndex) &&
    value.currentStepIndex >= 0 &&
    value.currentStepIndex < value.steps.length
  );
}

const VALID_BUDGET_TIERS = new Set<SquadBudgetTier>(["economy", "balanced", "flagship"]);
const VALID_ESCALATION_POLICIES = new Set<WorkflowEscalationPolicy>([
  "hybrid",
  "notify_only",
  "auto",
]);
const VALID_WORKFLOW_NODE_KINDS = new Set<WorkflowNodeKind>([
  "race",
  "handoff",
  "review",
  "human_gate",
]);
const VALID_WORKFLOW_RUN_STATUSES = new Set<RoomWorkflowRunStatus>([
  "running",
  "waiting_race_pick",
  "waiting_escalation",
  "waiting_human_gate",
  "waiting_step_confirm",
  "paused",
  "completed",
  "cancelled",
  "failed",
]);
const VALID_ESCALATION_ACTIONS = new Set([
  "opus_rescue",
  "flagship_race",
  "codex_max_retry",
  "manual_takeover",
]);
const VALID_WORKFLOW_EVENT_KINDS = new Set<WorkflowStepEvent["kind"]>([
  "handoff",
  "tier1_escalated",
  "rejected",
  "approved",
  "race_resolved",
  "human_gate",
  "step_confirm",
]);

function isSquadModelSpec(value: unknown): value is SquadModelSpec {
  return (
    isRecord(value) &&
    (value.driverKind === "codex" ||
      value.driverKind === "antigravity" ||
      value.driverKind === "claudeAgent") &&
    hasStrings(value, ["model", "displayName"]) &&
    (value.effort === undefined || typeof value.effort === "string") &&
    (value.serviceTier === undefined || typeof value.serviceTier === "string")
  );
}

function isRoomWorkflowNode(value: unknown): value is RoomWorkflowNode {
  return (
    isRecord(value) &&
    hasStrings(value, ["id", "label"]) &&
    VALID_WORKFLOW_NODE_KINDS.has(value.kind as WorkflowNodeKind) &&
    Array.isArray(value.memberKeys) &&
    value.memberKeys.every((key: unknown) => typeof key === "string") &&
    (value.rejectTargetMemberKey === undefined ||
      typeof value.rejectTargetMemberKey === "string") &&
    (value.maxRejectRounds === undefined ||
      (typeof value.maxRejectRounds === "number" && Number.isFinite(value.maxRejectRounds))) &&
    (value.raceModels === undefined ||
      (Array.isArray(value.raceModels) && value.raceModels.every(isSquadModelSpec)))
  );
}

function isRoomWorkflowDefinition(value: unknown): value is RoomWorkflowDefinition {
  return (
    isRecord(value) &&
    hasStrings(value, ["id", "name"]) &&
    VALID_BUDGET_TIERS.has(value.budgetTier as SquadBudgetTier) &&
    VALID_ESCALATION_POLICIES.has(value.escalationPolicy as WorkflowEscalationPolicy) &&
    (value.stepByStepDefault === undefined || typeof value.stepByStepDefault === "boolean") &&
    Array.isArray(value.nodes) &&
    value.nodes.every(isRoomWorkflowNode)
  );
}

function isWorkflowPendingStepAdvance(value: unknown): value is WorkflowPendingStepAdvance {
  return (
    isRecord(value) &&
    typeof value.nextNodeIndex === "number" &&
    Number.isInteger(value.nextNodeIndex) &&
    value.nextNodeIndex >= 0 &&
    hasStrings(value, ["nextNodeLabel", "dispatchPrompt"]) &&
    Array.isArray(value.dispatchTargetMemberKeys) &&
    value.dispatchTargetMemberKeys.every((key: unknown) => typeof key === "string") &&
    (value.tier1EscalatedModel === null || isSquadModelSpec(value.tier1EscalatedModel)) &&
    typeof value.isRejectRetry === "boolean" &&
    (value.tier1EscalationNodeId === undefined ||
      typeof value.tier1EscalationNodeId === "string") &&
    (value.tier1EscalationRound === undefined ||
      (typeof value.tier1EscalationRound === "number" &&
        Number.isInteger(value.tier1EscalationRound))) &&
    (value.tier1EscalationNote === undefined || typeof value.tier1EscalationNote === "string")
  );
}

function isWorkflowEscalationBrief(value: unknown): value is WorkflowEscalationBrief {
  return (
    isRecord(value) &&
    hasStrings(value, ["failedMemberKey", "reviewerMemberKey", "compressedBrief"]) &&
    typeof value.rejectRound === "number" &&
    typeof value.maxRejectRounds === "number" &&
    Array.isArray(value.suggestedActions) &&
    value.suggestedActions.every(
      (action: unknown) => typeof action === "string" && VALID_ESCALATION_ACTIONS.has(action),
    )
  );
}

function isWorkflowStepEvent(value: unknown): value is WorkflowStepEvent {
  return (
    isRecord(value) &&
    hasStrings(value, ["id", "detail", "at"]) &&
    VALID_WORKFLOW_EVENT_KINDS.has(value.kind as WorkflowStepEvent["kind"])
  );
}

function isRoomWorkflowRunState(value: unknown): value is RoomWorkflowRunState {
  return (
    isRecord(value) &&
    hasStrings(value, ["workflowId", "workflowName", "originalPrompt"]) &&
    VALID_ESCALATION_POLICIES.has(value.escalationPolicy as WorkflowEscalationPolicy) &&
    VALID_WORKFLOW_RUN_STATUSES.has(value.status as RoomWorkflowRunStatus) &&
    (value.pausedFromStatus === undefined ||
      value.pausedFromStatus === "running" ||
      value.pausedFromStatus === "waiting_race_pick" ||
      value.pausedFromStatus === "waiting_escalation" ||
      value.pausedFromStatus === "waiting_human_gate" ||
      value.pausedFromStatus === "waiting_step_confirm") &&
    (value.stepByStep === undefined || typeof value.stepByStep === "boolean") &&
    (value.pendingStepAdvance === undefined ||
      value.pendingStepAdvance === null ||
      isWorkflowPendingStepAdvance(value.pendingStepAdvance)) &&
    typeof value.currentNodeIndex === "number" &&
    Number.isInteger(value.currentNodeIndex) &&
    value.currentNodeIndex >= 0 &&
    Array.isArray(value.nodes) &&
    value.nodes.every(isRoomWorkflowNode) &&
    isRecord(value.rejectRoundsByNode) &&
    Object.values(value.rejectRoundsByNode).every((round: unknown) => typeof round === "number") &&
    Array.isArray(value.tier1EscalatedNodes) &&
    value.tier1EscalatedNodes.every((id: unknown) => typeof id === "string") &&
    isRecord(value.outputsByNodeId) &&
    Object.values(value.outputsByNodeId).every((out: unknown) => typeof out === "string") &&
    (value.escalationBrief === null || isWorkflowEscalationBrief(value.escalationBrief)) &&
    Array.isArray(value.events) &&
    value.events.every(isWorkflowStepEvent)
  );
}

function isRoom(value: unknown): value is ChatRoom {
  return (
    isRecord(value) &&
    hasStrings(value, ["id", "name", "description", "createdAt", "updatedAt"]) &&
    (value.defaultOwnerKey === null || typeof value.defaultOwnerKey === "string") &&
    (value.workflow === undefined || isRoomWorkflowDefinition(value.workflow)) &&
    Array.isArray(value.members) &&
    value.members.every(
      (member: unknown) =>
        isRecord(member) &&
        hasStrings(member, ["key", "alias", "fallbackTitle", "joinedAt"]) &&
        memberAccents.has(member.accent as RoomMemberAccent) &&
        (member.fallbackProjectTitle === undefined ||
          typeof member.fallbackProjectTitle === "string") &&
        (member.charter === undefined || typeof member.charter === "string") &&
        isThreadRef(member.ref),
    )
  );
}

function isTimelineMessage(value: unknown): value is RoomTimelineMessage {
  if (!isRecord(value) || !hasStrings(value, ["id", "text", "createdAt"])) return false;
  if (value.kind === "user") {
    return (
      Array.isArray(value.targetMemberKeys) &&
      value.targetMemberKeys.every((key: unknown) => typeof key === "string") &&
      typeof value.broadcastAll === "boolean" &&
      typeof value.routedToDefaultOwner === "boolean" &&
      (value.attachments === undefined ||
        (Array.isArray(value.attachments) && value.attachments.every(isRoomMessageAttachment))) &&
      (value.replyTo === undefined || isRoomReplyReference(value.replyTo)) &&
      (value.winnerMemberKey === undefined || typeof value.winnerMemberKey === "string") &&
      (value.winnerByRaceStepTag === undefined ||
        (isRecord(value.winnerByRaceStepTag) &&
          Object.values(value.winnerByRaceStepTag).every(
            (key: unknown) => typeof key === "string",
          ))) &&
      (value.relay === undefined || isRoomRelayState(value.relay)) &&
      (value.workflowRun === undefined || isRoomWorkflowRunState(value.workflowRun)) &&
      Array.isArray(value.deliveries) &&
      value.deliveries.every(
        (delivery: unknown) =>
          isRecord(delivery) &&
          hasStrings(delivery, ["memberKey", "alias", "commandId", "messageId", "updatedAt"]) &&
          (delivery.status === "queued" ||
            delivery.status === "running" ||
            delivery.status === "waiting" ||
            delivery.status === "completed" ||
            delivery.status === "failed" ||
            delivery.status === "cancelled") &&
          (delivery.runId === undefined || typeof delivery.runId === "string") &&
          (delivery.attempt === undefined ||
            (typeof delivery.attempt === "number" &&
              Number.isInteger(delivery.attempt) &&
              delivery.attempt >= 1)) &&
          (delivery.error === undefined || typeof delivery.error === "string") &&
          (delivery.prompt === undefined || typeof delivery.prompt === "string") &&
          (delivery.startedAt === undefined || typeof delivery.startedAt === "string") &&
          (delivery.completedAt === undefined || typeof delivery.completedAt === "string") &&
          (delivery.modelSelection === undefined || isModelSelection(delivery.modelSelection)) &&
          (delivery.freshContext === undefined || typeof delivery.freshContext === "boolean") &&
          (delivery.workflowStepTag === undefined ||
            typeof delivery.workflowStepTag === "string") &&
          (delivery.attachments === undefined ||
            (Array.isArray(delivery.attachments) &&
              delivery.attachments.every(isChatAttachment))) &&
          isThreadRef(delivery.ref),
      )
    );
  }
  return (
    value.kind === "assistant" &&
    hasStrings(value, ["memberKey", "alias", "runId", "sourceItemId"]) &&
    isThreadRef(value.ref) &&
    typeof value.fromStandaloneThread === "boolean" &&
    typeof value.streaming === "boolean" &&
    (value.triggerUserMessageId === undefined || typeof value.triggerUserMessageId === "string") &&
    (value.modelSelection == null || isModelSelection(value.modelSelection))
  );
}

export function isActiveWorkflowStatus(status: RoomWorkflowRunStatus | undefined): boolean {
  return (
    status === "running" ||
    status === "waiting_race_pick" ||
    status === "waiting_escalation" ||
    status === "waiting_human_gate" ||
    status === "waiting_step_confirm" ||
    status === "paused"
  );
}

export function isPendingRoomMessage(message: RoomTimelineMessage): boolean {
  return (
    message.kind === "user" &&
    (message.relay?.status === "running" ||
      isActiveWorkflowStatus(message.workflowRun?.status) ||
      message.deliveries.some(
        ({ status }) => status === "queued" || status === "running" || status === "waiting",
      ))
  );
}

function cancelUndispatchedDeliveries(
  deliveries: readonly RoomDeliveryRecord[],
  nowIso: string,
): readonly RoomDeliveryRecord[] {
  let changed = false;
  const next = deliveries.map((delivery) => {
    if (delivery.status === "queued" && delivery.runId === undefined) {
      changed = true;
      return { ...delivery, status: "cancelled" as const, updatedAt: nowIso };
    }
    return delivery;
  });
  return changed ? next : deliveries;
}

export function cancelRoomRelayMessage(
  user: RoomUserMessage,
  nowIso = new Date().toISOString(),
): RoomUserMessage {
  if (user.relay?.status !== "running") return user;
  const activeStep = user.relay.steps[user.relay.currentStepIndex];
  const commandId = activeStep?.status === "running" ? activeStep.deliveryCommandId : undefined;
  const activeDelivery = commandId
    ? user.deliveries.find((entry) => entry.commandId === commandId)
    : undefined;
  const cancelActiveStep =
    activeDelivery?.status === "queued" && activeDelivery.runId === undefined;
  return {
    ...user,
    deliveries: cancelUndispatchedDeliveries(user.deliveries, nowIso),
    relay: {
      ...user.relay,
      status: "cancelled",
      steps: user.relay.steps.map((step, index) =>
        step.status === "pending" || (cancelActiveStep && index === user.relay?.currentStepIndex)
          ? { ...step, status: "cancelled" }
          : step,
      ),
    },
  };
}

export function cancelRoomWorkflowMessage(
  user: RoomUserMessage,
  nowIso = new Date().toISOString(),
): RoomUserMessage {
  const status = user.workflowRun?.status;
  if (
    !user.workflowRun ||
    status === "cancelled" ||
    status === "completed" ||
    status === "failed"
  ) {
    return user;
  }
  const {
    pausedFromStatus: _ignored,
    pendingStepAdvance: _ignoredPending,
    ...runRest
  } = user.workflowRun;
  return {
    ...user,
    deliveries: cancelUndispatchedDeliveries(user.deliveries, nowIso),
    workflowRun: { ...runRest, status: "cancelled" },
  };
}

function hasUnreconciledCancelledDelivery(message: RoomTimelineMessage): boolean {
  return (
    message.kind === "user" &&
    message.deliveries.some((delivery) => delivery.status === "cancelled" && !delivery.runId)
  );
}

export function durableRoomTimeline(
  messages: readonly RoomTimelineMessage[],
): readonly RoomTimelineMessage[] {
  const nonStreaming = messages.filter(
    (message) => !(message.kind === "assistant" && message.streaming),
  );
  const activeUserMessageIds = new Set(
    nonStreaming
      .filter((message) => message.kind === "user" && isPendingRoomMessage(message))
      .map((message) => message.id),
  );

  let remaining = MAX_DURABLE_ROOM_MESSAGES;

  // Priority 1: Active pending user turns and their triggered assistant replies.
  const activeIndices: number[] = [];
  for (let index = 0; index < nonStreaming.length; index++) {
    const message = nonStreaming[index]!;
    if (
      activeUserMessageIds.has(message.id) ||
      (message.kind === "assistant" &&
        message.triggerUserMessageId !== undefined &&
        activeUserMessageIds.has(message.triggerUserMessageId))
    ) {
      activeIndices.push(index);
    }
  }
  const activeIndexSet = new Set(activeIndices);
  const keptActive = remaining > 0 ? activeIndices.slice(-remaining) : [];
  remaining = Math.max(0, remaining - keptActive.length);

  // Priority 2: Unreconciled cancelled deliveries (up to 16 newest, bounded by remaining budget).
  const unreconciledIndices: number[] = [];
  for (let index = 0; index < nonStreaming.length; index++) {
    if (!activeIndexSet.has(index) && hasUnreconciledCancelledDelivery(nonStreaming[index]!)) {
      unreconciledIndices.push(index);
    }
  }
  const unreconciledBudget = Math.min(UNRECONCILED_CANCELLED_MESSAGE_LIMIT, remaining);
  const keptUnreconciled =
    unreconciledBudget > 0 ? unreconciledIndices.slice(-unreconciledBudget) : [];
  const keptUnreconciledSet = new Set(keptUnreconciled);
  remaining = Math.max(0, remaining - keptUnreconciled.length);

  // Priority 3: Ordinary completed history (up to 200 newest, bounded by remaining budget).
  const completedIndices: number[] = [];
  for (let index = 0; index < nonStreaming.length; index++) {
    if (!activeIndexSet.has(index) && !keptUnreconciledSet.has(index)) {
      completedIndices.push(index);
    }
  }
  const completedBudget = Math.min(COMPLETED_ROOM_MESSAGE_LIMIT, remaining);
  const keptCompleted = completedBudget > 0 ? completedIndices.slice(-completedBudget) : [];

  const keepIndices = new Set([...keptActive, ...keptUnreconciled, ...keptCompleted]);
  return nonStreaming.filter((_, index) => keepIndices.has(index));
}

function parseLegacyRoomsPayload(raw: string | null): StoredRoomsState {
  if (raw === null) return EMPTY_ROOMS_STATE;
  try {
    const value: unknown = JSON.parse(raw);
    if (
      !isRecord(value) ||
      !Array.isArray(value.rooms) ||
      !value.rooms.every(isRoom) ||
      !isRecord(value.messages) ||
      (value.activeRoomId !== null && typeof value.activeRoomId !== "string")
    ) {
      return EMPTY_ROOMS_STATE;
    }

    const storedMessages = value.messages;
    const messages = Object.fromEntries(
      value.rooms.map(({ id }) => {
        const timeline = Object.hasOwn(storedMessages, id) ? storedMessages[id] : [];
        return [
          id,
          Array.isArray(timeline) && timeline.every(isTimelineMessage)
            ? durableRoomTimeline(timeline)
            : [],
        ];
      }),
    );
    const rawLastRead = isRecord(value.lastReadAtByRoom) ? value.lastReadAtByRoom : undefined;
    const lastReadEntries = rawLastRead
      ? value.rooms.flatMap((room) => {
          const storedTimestamp = Object.hasOwn(rawLastRead, room.id)
            ? rawLastRead[room.id]
            : undefined;
          return typeof storedTimestamp === "string" ? ([[room.id, storedTimestamp]] as const) : [];
        })
      : [];
    return {
      rooms: value.rooms,
      messages,
      activeRoomId: value.activeRoomId,
      ...(lastReadEntries.length > 0
        ? { lastReadAtByRoom: Object.fromEntries(lastReadEntries) }
        : {}),
    };
  } catch {
    return EMPTY_ROOMS_STATE;
  }
}

interface StoredRoomEntryPayload {
  readonly room: ChatRoom;
  readonly messages: readonly RoomTimelineMessage[];
  readonly lastReadAt?: string;
}

function parseSingleRoomEntry(raw: string | null): StoredRoomEntryPayload | null {
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value) || !isRoom(value.room)) return null;
    const timeline =
      Array.isArray(value.messages) && value.messages.every(isTimelineMessage)
        ? durableRoomTimeline(value.messages)
        : [];
    return {
      room: value.room,
      messages: timeline,
      ...(typeof value.lastReadAt === "string" ? { lastReadAt: value.lastReadAt } : {}),
    };
  } catch {
    return null;
  }
}

export type RoomsReadStrictResult =
  | { readonly ok: true; readonly state: StoredRoomsState }
  | { readonly ok: false; readonly error: string };

export function readRoomsStorageStrict(storage?: RoomsStorage): RoomsReadStrictResult {
  try {
    const target = storage ?? globalThis.localStorage;
    if (!target) return { ok: true, state: EMPTY_ROOMS_STATE };
    const legacy = parseLegacyRoomsPayload(target.getItem(ROOMS_STORAGE_KEY));
    if (!supportsEnumeratedRoomsStorage(target)) {
      return { ok: true, state: legacy };
    }

    const roomsById = new Map<string, ChatRoom>();
    const messagesById: Record<string, readonly RoomTimelineMessage[]> = {};
    const lastReadById: Record<string, string> = {};
    for (const room of legacy.rooms) {
      roomsById.set(room.id, room);
      messagesById[room.id] = legacy.messages[room.id] ?? [];
      const ts = legacy.lastReadAtByRoom?.[room.id];
      if (ts !== undefined) lastReadById[room.id] = ts;
    }

    const deletedIds = new Set<string>();
    const itemKeys: string[] = [];
    const lastReadKeys: string[] = [];
    for (let index = 0; index < target.length; index += 1) {
      const key = target.key(index);
      if (!key) continue;
      if (key.startsWith(ROOM_DELETED_KEY_PREFIX)) {
        const id = key.slice(ROOM_DELETED_KEY_PREFIX.length);
        if (id) deletedIds.add(id);
      } else if (key.startsWith(ROOM_ITEM_KEY_PREFIX)) {
        itemKeys.push(key);
      } else if (key.startsWith(ROOM_LAST_READ_KEY_PREFIX)) {
        lastReadKeys.push(key);
      }
    }
    for (const deletedId of deletedIds) {
      roomsById.delete(deletedId);
      delete messagesById[deletedId];
      delete lastReadById[deletedId];
    }
    for (const itemKey of itemKeys) {
      const entry = parseSingleRoomEntry(target.getItem(itemKey));
      if (!entry || deletedIds.has(entry.room.id)) continue;
      roomsById.set(entry.room.id, entry.room);
      messagesById[entry.room.id] = entry.messages;
      if (entry.lastReadAt !== undefined) {
        const prevTs = lastReadById[entry.room.id];
        if (prevTs === undefined || entry.lastReadAt > prevTs) {
          lastReadById[entry.room.id] = entry.lastReadAt;
        }
      }
    }
    for (const readKey of lastReadKeys) {
      const roomId = parseRoomIdFromLastReadKey(readKey);
      if (!roomId || !roomsById.has(roomId) || deletedIds.has(roomId)) continue;
      const ts = target.getItem(readKey);
      if (typeof ts === "string" && ts.length > 0) {
        const prevTs = lastReadById[roomId];
        if (prevTs === undefined || ts > prevTs) {
          lastReadById[roomId] = ts;
        }
      }
    }

    const rooms = [...roomsById.values()];
    const activeRaw = target.getItem(ROOMS_ACTIVE_KEY);
    let activeRoomId: string | null =
      activeRaw !== null && activeRaw.length > 0 ? activeRaw : legacy.activeRoomId;
    if (activeRoomId !== null && !roomsById.has(activeRoomId)) {
      activeRoomId = rooms[0]?.id ?? null;
    }
    return {
      ok: true,
      state: {
        rooms,
        messages: messagesById,
        activeRoomId,
        ...(Object.keys(lastReadById).length > 0 ? { lastReadAtByRoom: lastReadById } : {}),
      },
    };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error && error.message
          ? error.message
          : m(msg("Could not save group chat.")),
    };
  }
}

export function readRoomsStorage(storage?: RoomsStorage): StoredRoomsState {
  const result = readRoomsStorageStrict(storage);
  return result.ok ? result.state : EMPTY_ROOMS_STATE;
}

export function readRoomTombstones(storage?: RoomsStorage): readonly string[] {
  try {
    const target = storage ?? globalThis.localStorage;
    if (!supportsEnumeratedRoomsStorage(target)) return [];
    const deletedIds: string[] = [];
    for (let index = 0; index < target.length; index += 1) {
      const key = target.key(index);
      if (!key?.startsWith(ROOM_DELETED_KEY_PREFIX)) continue;
      const id = key.slice(ROOM_DELETED_KEY_PREFIX.length);
      if (id) deletedIds.push(id);
    }
    return deletedIds;
  } catch {
    return [];
  }
}

export function replaceSyncedRoomsStorage(
  state: StoredRoomsState,
  deletedRoomIds: readonly string[],
  storage?: RoomsStorage,
): RoomsStorageResult {
  try {
    const target = storage ?? globalThis.localStorage;
    if (!target) return { ok: true };
    if (!supportsEnumeratedRoomsStorage(target)) {
      return writeRoomsStorage(state, target);
    }
    const keptIds = new Set(state.rooms.map((room) => room.id));
    const deletedSet = new Set(deletedRoomIds);
    for (const room of state.rooms) {
      const lastReadAt = state.lastReadAtByRoom?.[room.id];
      target.setItem(
        roomItemKey(room.id),
        JSON.stringify({
          room,
          messages: durableRoomTimeline(state.messages[room.id] ?? []),
          ...(lastReadAt !== undefined ? { lastReadAt } : {}),
        }),
      );
    }
    for (const deletedId of deletedSet) {
      target.setItem(roomDeletedKey(deletedId), "1");
    }
    const keysToRemove: string[] = [];
    for (let index = 0; index < target.length; index += 1) {
      const key = target.key(index);
      if (!key) continue;
      if (key === ROOMS_STORAGE_KEY) {
        keysToRemove.push(key);
      } else if (key.startsWith(ROOM_ITEM_KEY_PREFIX)) {
        const id = key.slice(ROOM_ITEM_KEY_PREFIX.length);
        if (!id || !keptIds.has(id)) keysToRemove.push(key);
      } else if (key.startsWith(ROOM_DELETED_KEY_PREFIX)) {
        const id = key.slice(ROOM_DELETED_KEY_PREFIX.length);
        if (!id || !deletedSet.has(id)) keysToRemove.push(key);
      } else if (key.startsWith(ROOM_LAST_READ_KEY_PREFIX)) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      target.removeItem(key);
    }
    if (state.lastReadAtByRoom) {
      for (const room of state.rooms) {
        const watermark = state.lastReadAtByRoom[room.id];
        if (typeof watermark === "string" && watermark.length > 0) {
          target.setItem(roomLastReadKey(room.id, watermark), watermark);
        }
      }
    }
    if (state.activeRoomId) {
      target.setItem(ROOMS_ACTIVE_KEY, state.activeRoomId);
    } else {
      target.removeItem(ROOMS_ACTIVE_KEY);
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error && error.message
          ? error.message
          : m(msg("Could not save group chat.")),
    };
  }
}

export function writeRoomEntryStorage(
  entry: {
    readonly room: ChatRoom;
    readonly messages: readonly RoomTimelineMessage[];
    readonly lastReadAt?: string;
    readonly setActive?: boolean;
  },
  storage?: RoomsStorage,
): RoomsStorageResult {
  try {
    const target = storage ?? globalThis.localStorage;
    if (!target) return { ok: true };
    if (!supportsEnumeratedRoomsStorage(target)) {
      const current = readRoomsStorageStrict(target);
      if (!current.ok) return current;
      const exists = current.state.rooms.some((r) => r.id === entry.room.id);
      const nextRooms = exists
        ? current.state.rooms.map((r) => (r.id === entry.room.id ? entry.room : r))
        : [...current.state.rooms, entry.room];
      return writeRoomsStorage(
        {
          rooms: nextRooms,
          messages: { ...current.state.messages, [entry.room.id]: entry.messages },
          activeRoomId: entry.setActive ? entry.room.id : current.state.activeRoomId,
          ...(entry.lastReadAt !== undefined
            ? {
                lastReadAtByRoom: {
                  ...current.state.lastReadAtByRoom,
                  [entry.room.id]: entry.lastReadAt,
                },
              }
            : current.state.lastReadAtByRoom
              ? { lastReadAtByRoom: current.state.lastReadAtByRoom }
              : {}),
        },
        target,
      );
    }
    // Tombstones are immutable: never remove `roomDeletedKey` during room writes so a concurrent
    // delete from another tab can never be resurrected by an in-flight update or read-receipt.
    target.setItem(
      roomItemKey(entry.room.id),
      JSON.stringify({
        room: entry.room,
        messages: durableRoomTimeline(entry.messages),
        ...(entry.lastReadAt !== undefined ? { lastReadAt: entry.lastReadAt } : {}),
      }),
    );
    if (entry.setActive) {
      try {
        target.setItem(ROOMS_ACTIVE_KEY, entry.room.id);
      } catch {
        // Best-effort active room pointer update
      }
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error && error.message
          ? error.message
          : m(msg("Could not save group chat.")),
    };
  }
}

export function writeRoomLastReadStorage(
  roomId: string,
  watermark: string,
  storage?: RoomsStorage,
): RoomsStorageResult {
  try {
    const target = storage ?? globalThis.localStorage;
    if (!target) return { ok: true };
    if (supportsEnumeratedRoomsStorage(target)) {
      const legacyReadKey = roomLastReadKey(roomId);
      const versionedPrefix = roomLastReadPrefix(roomId);
      const olderKeysToPrune: string[] = [];
      let maxExisting = "";
      for (let index = 0; index < target.length; index += 1) {
        const key = target.key(index);
        if (!key) continue;
        if (key !== legacyReadKey && !key.startsWith(versionedPrefix)) continue;
        const val = target.getItem(key);
        if (typeof val === "string" && val.length > 0) {
          if (val > maxExisting) maxExisting = val;
          if (val < watermark) olderKeysToPrune.push(key);
        }
      }
      if (maxExisting >= watermark) {
        return { ok: true };
      }
      // Key by watermark (CRDT max-register) so even an interleaved concurrent older write can
      // never overwrite a newer watermark; only keys strictly older than `watermark` are pruned.
      target.setItem(roomLastReadKey(roomId, watermark), watermark);
      for (const oldKey of olderKeysToPrune) {
        try {
          target.removeItem(oldKey);
        } catch {
          // Best-effort pruning of strictly older watermarks
        }
      }
      return { ok: true };
    }
    const current = readRoomsStorageStrict(target);
    if (!current.ok) return current;
    if (!current.state.rooms.some((room) => room.id === roomId)) {
      return { ok: true };
    }
    const existingTs = current.state.lastReadAtByRoom?.[roomId];
    if (existingTs !== undefined && existingTs >= watermark) {
      return { ok: true };
    }
    return writeRoomsStorage(
      {
        ...current.state,
        lastReadAtByRoom: { ...current.state.lastReadAtByRoom, [roomId]: watermark },
      },
      target,
    );
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error && error.message
          ? error.message
          : m(msg("Could not save group chat.")),
    };
  }
}

export function deleteRoomEntryStorage(
  roomId: string,
  nextActiveRoomId: string | null,
  storage?: RoomsStorage,
): RoomsStorageResult {
  try {
    const target = storage ?? globalThis.localStorage;
    if (!target) return { ok: true };
    if (!supportsEnumeratedRoomsStorage(target)) {
      const current = readRoomsStorageStrict(target);
      if (!current.ok) return current;
      const rooms = current.state.rooms.filter((r) => r.id !== roomId);
      const messages = Object.fromEntries(
        Object.entries(current.state.messages).filter(([id]) => id !== roomId),
      );
      return writeRoomsStorage({ rooms, messages, activeRoomId: nextActiveRoomId }, target);
    }
    // Write an immutable deletion tombstone for EVERY deleted room (isolated or legacy) so no
    // concurrent tab with a stale snapshot can ever resurrect the room after deletion.
    target.setItem(roomDeletedKey(roomId), "1");
    target.removeItem(roomItemKey(roomId));
    try {
      const legacyReadKey = roomLastReadKey(roomId);
      const versionedPrefix = roomLastReadPrefix(roomId);
      const readKeysToRemove: string[] = [];
      for (let index = 0; index < target.length; index += 1) {
        const key = target.key(index);
        if (key === legacyReadKey || key?.startsWith(versionedPrefix)) {
          readKeysToRemove.push(key);
        }
      }
      for (const readKey of readKeysToRemove) {
        target.removeItem(readKey);
      }
    } catch {
      // Best-effort read-watermark cleanup
    }
    try {
      if (nextActiveRoomId) {
        target.setItem(ROOMS_ACTIVE_KEY, nextActiveRoomId);
      } else {
        target.removeItem(ROOMS_ACTIVE_KEY);
      }
    } catch {
      // Best-effort active room pointer update
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error && error.message
          ? error.message
          : m(msg("Could not save group chat.")),
    };
  }
}

export function writeActiveRoomIdStorage(
  activeRoomId: string | null,
  storage?: RoomsStorage,
): RoomsStorageResult {
  try {
    const target = storage ?? globalThis.localStorage;
    if (!target) return { ok: true };
    if (supportsEnumeratedRoomsStorage(target)) {
      if (activeRoomId) {
        target.setItem(ROOMS_ACTIVE_KEY, activeRoomId);
      } else {
        target.removeItem(ROOMS_ACTIVE_KEY);
      }
      return { ok: true };
    }
    const current = readRoomsStorageStrict(target);
    if (!current.ok) return current;
    return writeRoomsStorage({ ...current.state, activeRoomId }, target);
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error && error.message
          ? error.message
          : m(msg("Could not save group chat.")),
    };
  }
}

export function writeRoomsStorage(
  state: StoredRoomsState,
  storage?: RoomsStorage,
): RoomsStorageResult {
  try {
    const target = storage ?? globalThis.localStorage;
    if (!target) return { ok: true };
    if (supportsEnumeratedRoomsStorage(target)) {
      const keptIds = new Set(state.rooms.map((room) => room.id));
      for (const room of state.rooms) {
        target.setItem(
          roomItemKey(room.id),
          JSON.stringify({
            room,
            messages: durableRoomTimeline(state.messages[room.id] ?? []),
            ...(state.lastReadAtByRoom?.[room.id] !== undefined
              ? { lastReadAt: state.lastReadAtByRoom[room.id] }
              : {}),
          }),
        );
      }
      // Remove any isolated keys or tombstone legacy rooms that were omitted from `state.rooms`.
      const keysToRemove: string[] = [];
      for (let index = 0; index < target.length; index += 1) {
        const key = target.key(index);
        if (!key?.startsWith(ROOM_ITEM_KEY_PREFIX)) continue;
        const id = key.slice(ROOM_ITEM_KEY_PREFIX.length);
        if (id && !keptIds.has(id)) {
          keysToRemove.push(key);
        }
      }
      for (const key of keysToRemove) {
        target.removeItem(key);
      }
      const legacy = parseLegacyRoomsPayload(target.getItem(ROOMS_STORAGE_KEY));
      for (const legacyRoom of legacy.rooms) {
        if (!keptIds.has(legacyRoom.id)) {
          target.setItem(roomDeletedKey(legacyRoom.id), "1");
        }
      }
      try {
        if (state.activeRoomId) {
          target.setItem(ROOMS_ACTIVE_KEY, state.activeRoomId);
        } else {
          target.removeItem(ROOMS_ACTIVE_KEY);
        }
      } catch {
        // ignore
      }
      return { ok: true };
    }
    const messages = Object.fromEntries(
      state.rooms.map(({ id }) => [id, durableRoomTimeline(state.messages[id] ?? [])]),
    );
    const lastReadAtByRoom = state.lastReadAtByRoom
      ? Object.fromEntries(
          state.rooms.flatMap(({ id }) => {
            const ts = state.lastReadAtByRoom?.[id];
            return typeof ts === "string" ? [[id, ts] as const] : [];
          }),
        )
      : undefined;
    target.setItem(
      ROOMS_STORAGE_KEY,
      JSON.stringify({
        rooms: state.rooms,
        messages,
        activeRoomId: state.activeRoomId,
        ...(lastReadAtByRoom ? { lastReadAtByRoom } : {}),
      }),
    );
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error && error.message
          ? error.message
          : m(msg("Could not save group chat.")),
    };
  }
}
