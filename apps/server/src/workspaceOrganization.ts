import {
  EMPTY_WORKSPACE_ORG_SNAPSHOT,
  WORKSPACE_ORG_COMPLETED_MESSAGE_LIMIT,
  WORKSPACE_ORG_MAX_DEPARTMENTS,
  WORKSPACE_ORG_MAX_MESSAGES_PER_ROOM,
  WORKSPACE_ORG_MAX_PAYLOAD_BYTES,
  WORKSPACE_ORG_MAX_ROOMS,
  WORKSPACE_ORG_MAX_TOMBSTONES,
  WorkspaceOrgError,
  WorkspaceOrgSnapshot,
  WorkspaceRoomWorkflowDefinition,
  type WorkspaceDepartment,
  type WorkspaceOrgChangeEvent,
  type WorkspaceOrgDeleteDepartmentInput,
  type WorkspaceOrgDeleteRoomInput,
  type WorkspaceOrgMergeImportInput,
  type WorkspaceOrgUpdateRoomMetaInput,
  type WorkspaceOrgUpsertDepartmentInput,
  type WorkspaceOrgUpsertDepartmentsInput,
  type WorkspaceOrgUpsertRoomInput,
  type WorkspaceRoom,
  type WorkspaceRoomDeliveryRecord,
  type WorkspaceRoomMessage,
  type WorkspaceRoomUserMessage,
  type WorkspaceWorkflowRunStatus,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "./config.ts";

export interface WorkspaceOrganizationShape {
  readonly getSnapshot: () => Effect.Effect<WorkspaceOrgSnapshot, WorkspaceOrgError>;
  readonly subscribe: () => Stream.Stream<WorkspaceOrgChangeEvent, WorkspaceOrgError>;
  readonly upsertRoom: (
    input: WorkspaceOrgUpsertRoomInput,
  ) => Effect.Effect<WorkspaceOrgSnapshot, WorkspaceOrgError>;
  readonly deleteRoom: (
    input: WorkspaceOrgDeleteRoomInput,
  ) => Effect.Effect<WorkspaceOrgSnapshot, WorkspaceOrgError>;
  readonly updateRoomMeta: (
    input: WorkspaceOrgUpdateRoomMetaInput,
  ) => Effect.Effect<WorkspaceOrgSnapshot, WorkspaceOrgError>;
  readonly upsertDepartment: (
    input: WorkspaceOrgUpsertDepartmentInput,
  ) => Effect.Effect<WorkspaceOrgSnapshot, WorkspaceOrgError>;
  readonly upsertDepartments: (
    input: WorkspaceOrgUpsertDepartmentsInput,
  ) => Effect.Effect<WorkspaceOrgSnapshot, WorkspaceOrgError>;
  readonly deleteDepartment: (
    input: WorkspaceOrgDeleteDepartmentInput,
  ) => Effect.Effect<WorkspaceOrgSnapshot, WorkspaceOrgError>;
  readonly mergeImport: (
    input: WorkspaceOrgMergeImportInput,
  ) => Effect.Effect<WorkspaceOrgSnapshot, WorkspaceOrgError>;
}

export class WorkspaceOrganizationService extends Context.Service<
  WorkspaceOrganizationService,
  WorkspaceOrganizationShape
>()("t3/workspaceOrganization/WorkspaceOrganizationService") {}

const WorkspaceOrgSnapshotJson = fromJsonStringPretty(WorkspaceOrgSnapshot);
const decodeWorkspaceOrgSnapshotJson = Schema.decodeUnknownEffect(WorkspaceOrgSnapshotJson);
const encodeWorkspaceOrgSnapshotJson = Schema.encodeEffect(WorkspaceOrgSnapshotJson);
const encodeWorkflowJson = Schema.encodeSync(
  Schema.fromJsonString(Schema.NullOr(WorkspaceRoomWorkflowDefinition)),
);

function compareTimestamp(a: string, b: string): number {
  if (a === b) return 0;
  const parsedA = Date.parse(a);
  const parsedB = Date.parse(b);
  if (Number.isFinite(parsedA) && Number.isFinite(parsedB) && parsedA !== parsedB) {
    return parsedA - parsedB;
  }
  return a < b ? -1 : 1;
}

function maxTimestamp(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return compareTimestamp(b, a) > 0 ? b : a;
}

function mergeUniqueTombstones(
  existing: ReadonlyArray<string>,
  incoming: ReadonlyArray<string>,
): ReadonlyArray<string> | null {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const id of existing) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    merged.push(id);
  }
  for (const id of incoming) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    merged.push(id);
  }
  return merged.length > WORKSPACE_ORG_MAX_TOMBSTONES ? null : merged;
}

function isActiveWorkflowStatus(status: WorkspaceWorkflowRunStatus | undefined): boolean {
  return (
    status === "running" ||
    status === "waiting_race_pick" ||
    status === "waiting_escalation" ||
    status === "waiting_human_gate" ||
    status === "waiting_step_confirm" ||
    status === "paused"
  );
}

function isPendingRoomMessage(message: WorkspaceRoomMessage): boolean {
  if (message.kind !== "user") return false;
  return (
    message.deliveries.some(
      (delivery) =>
        delivery.status === "queued" ||
        delivery.status === "running" ||
        delivery.status === "waiting",
    ) ||
    message.relay?.status === "running" ||
    isActiveWorkflowStatus(message.workflowRun?.status)
  );
}

const UNRECONCILED_CANCELLED_MESSAGE_LIMIT = 16;

function hasNonEmptyRunId(delivery: WorkspaceRoomDeliveryRecord): boolean {
  return typeof delivery.runId === "string" && delivery.runId.trim().length > 0;
}

function hasUnreconciledCancelledDelivery(message: WorkspaceRoomMessage): boolean {
  if (message.kind !== "user") return false;
  return message.deliveries.some(
    (delivery) => delivery.status === "cancelled" && !hasNonEmptyRunId(delivery),
  );
}

function durableWorkspaceRoomTimeline(
  messages: ReadonlyArray<WorkspaceRoomMessage>,
): ReadonlyArray<WorkspaceRoomMessage> {
  const nonStreaming = messages.filter(
    (message) => !(message.kind === "assistant" && message.streaming),
  );
  const activeUserIds = new Set(
    nonStreaming.filter(isPendingRoomMessage).map((message) => message.id),
  );
  const activeAssistantIds = new Set(
    nonStreaming
      .filter(
        (message) =>
          message.kind === "assistant" &&
          typeof message.triggerUserMessageId === "string" &&
          activeUserIds.has(message.triggerUserMessageId),
      )
      .map((message) => message.id),
  );
  let remaining = WORKSPACE_ORG_MAX_MESSAGES_PER_ROOM;

  // Priority 1: Active pending messages (active user turns + their triggered assistant replies).
  const activeMessages = nonStreaming.filter(
    (message) => activeUserIds.has(message.id) || activeAssistantIds.has(message.id),
  );
  const keptActiveIds =
    remaining > 0 ? activeMessages.slice(-remaining).map((message) => message.id) : [];
  remaining = Math.max(0, remaining - keptActiveIds.length);

  // Priority 2: Unreconciled cancelled deliveries (up to 16 newest, bounded by remaining budget).
  const unreconciledPool = nonStreaming.filter(
    (message) =>
      !activeUserIds.has(message.id) &&
      !activeAssistantIds.has(message.id) &&
      hasUnreconciledCancelledDelivery(message),
  );
  const unreconciledBudget = Math.min(UNRECONCILED_CANCELLED_MESSAGE_LIMIT, remaining);
  const keptUnreconciledIds =
    unreconciledBudget > 0
      ? unreconciledPool.slice(-unreconciledBudget).map((message) => message.id)
      : [];
  const keptUnreconciledIdSet = new Set(keptUnreconciledIds);
  remaining = Math.max(0, remaining - keptUnreconciledIds.length);

  // Priority 3: Ordinary completed messages (up to 200 newest, bounded by remaining budget).
  const completedPool = nonStreaming.filter(
    (message) =>
      !activeUserIds.has(message.id) &&
      !activeAssistantIds.has(message.id) &&
      !keptUnreconciledIdSet.has(message.id),
  );
  const completedBudget = Math.min(WORKSPACE_ORG_COMPLETED_MESSAGE_LIMIT, remaining);
  const keptCompletedIds =
    completedBudget > 0 ? completedPool.slice(-completedBudget).map((message) => message.id) : [];

  const keepIds = new Set([...keptActiveIds, ...keptUnreconciledIds, ...keptCompletedIds]);
  return nonStreaming.filter((message) => keepIds.has(message.id));
}

function isTerminalWorkflowStatus(status: WorkspaceWorkflowRunStatus | undefined): boolean {
  return status === "cancelled" || status === "completed" || status === "failed";
}

function isTerminalRelayStatus(
  status: "running" | "completed" | "cancelled" | "failed" | undefined,
): boolean {
  return status === "cancelled" || status === "completed" || status === "failed";
}

function latestUserMessageTimestamp(message: WorkspaceRoomUserMessage): string {
  let latest = message.createdAt;
  for (const delivery of message.deliveries) {
    if (compareTimestamp(delivery.updatedAt, latest) > 0) {
      latest = delivery.updatedAt;
    }
  }
  for (const event of message.workflowRun?.events ?? []) {
    if (compareTimestamp(event.at, latest) > 0) {
      latest = event.at;
    }
  }
  return latest;
}

function wouldRegressWorkflowRun(
  existing: WorkspaceRoomUserMessage,
  incoming: WorkspaceRoomUserMessage,
): boolean {
  const existingRun = existing.workflowRun;
  if (!existingRun) return false;
  const incomingRun = incoming.workflowRun;
  if (!incomingRun) return true;
  if (
    isTerminalWorkflowStatus(existingRun.status) &&
    !isTerminalWorkflowStatus(incomingRun.status)
  ) {
    return true;
  }
  if (
    existingRun.status === "paused" &&
    incomingRun.status !== "paused" &&
    !isTerminalWorkflowStatus(incomingRun.status)
  ) {
    return true;
  }
  if (incomingRun.events.length < existingRun.events.length) {
    return true;
  }
  if (
    incomingRun.events.length === existingRun.events.length &&
    incomingRun.currentNodeIndex < existingRun.currentNodeIndex
  ) {
    return true;
  }
  return false;
}

function wouldRegressRelay(
  existing: WorkspaceRoomUserMessage,
  incoming: WorkspaceRoomUserMessage,
): boolean {
  const existingRelay = existing.relay;
  if (!existingRelay) return false;
  const incomingRelay = incoming.relay;
  if (!incomingRelay) return true;
  if (isTerminalRelayStatus(existingRelay.status) && incomingRelay.status === "running") {
    return true;
  }
  if (incomingRelay.currentStepIndex < existingRelay.currentStepIndex) {
    return true;
  }
  return false;
}

function isReconciledProviderDelivery(delivery: WorkspaceRoomDeliveryRecord): boolean {
  return delivery.status !== "cancelled" && hasNonEmptyRunId(delivery);
}

function reconciledDeliveryRank(status: WorkspaceRoomDeliveryRecord["status"]): number {
  switch (status) {
    case "completed":
    case "failed":
      return 3;
    case "running":
    case "waiting":
      return 2;
    case "queued":
      return 1;
    case "cancelled":
      return 0;
  }
}

function reconciledDeliveryTieBreakRank(status: WorkspaceRoomDeliveryRecord["status"]): number {
  switch (status) {
    case "completed":
    case "waiting":
      return 1;
    case "failed":
    case "running":
    case "queued":
    case "cancelled":
      return 0;
  }
}

function pickBetterReconciledDelivery(
  preferred: WorkspaceRoomDeliveryRecord,
  candidate: WorkspaceRoomDeliveryRecord,
): WorkspaceRoomDeliveryRecord {
  const rankDiff =
    reconciledDeliveryRank(candidate.status) - reconciledDeliveryRank(preferred.status);
  if (rankDiff !== 0) {
    return rankDiff > 0 ? candidate : preferred;
  }
  const timeDiff = compareTimestamp(candidate.updatedAt, preferred.updatedAt);
  if (timeDiff !== 0) {
    return timeDiff > 0 ? candidate : preferred;
  }
  const tieBreakDiff =
    reconciledDeliveryTieBreakRank(candidate.status) -
    reconciledDeliveryTieBreakRank(preferred.status);
  return tieBreakDiff > 0 ? candidate : preferred;
}

function mergeSingleDelivery(
  existingDelivery: WorkspaceRoomDeliveryRecord,
  incomingDelivery: WorkspaceRoomDeliveryRecord,
): WorkspaceRoomDeliveryRecord {
  const existingAttempt = deliveryAttempt(existingDelivery);
  const incomingAttempt = deliveryAttempt(incomingDelivery);
  const existingHasRun = isReconciledProviderDelivery(existingDelivery);
  const incomingHasRun = isReconciledProviderDelivery(incomingDelivery);

  if (existingAttempt !== incomingAttempt) {
    const higher = existingAttempt > incomingAttempt ? existingDelivery : incomingDelivery;
    const lower = existingAttempt > incomingAttempt ? incomingDelivery : existingDelivery;
    const higherHasRun = existingAttempt > incomingAttempt ? existingHasRun : incomingHasRun;
    const lowerHasRun = existingAttempt > incomingAttempt ? incomingHasRun : existingHasRun;
    const higherAttemptField = higher.attempt !== undefined ? { attempt: higher.attempt } : {};

    // Same real provider runId advancing across mismatched client attempt labels:
    // advance by strict total order (rank, updatedAt, tieBreak) keeping winner's updatedAt & higher.attempt.
    if (higherHasRun && lowerHasRun && higher.runId === lower.runId) {
      return {
        ...pickBetterReconciledDelivery(higher, lower),
        ...higherAttemptField,
      };
    }

    // Never downgrade a higher retry attempt; adopt any reconciled real runId projection
    // for the same commandId while preserving higher.attempt and the real projection's updatedAt.
    if (!higherHasRun && lowerHasRun) {
      return {
        ...lower,
        ...higherAttemptField,
      };
    }
    return higher;
  }

  // Real provider runId evidence (including server-queued projections) always wins over
  // an unreconciled cancelled/queued placeholder without polluting the real projection's updatedAt.
  if (existingHasRun && !incomingHasRun) {
    return existingDelivery;
  }
  if (!existingHasRun && incomingHasRun) {
    return incomingDelivery;
  }

  if (existingHasRun && incomingHasRun) {
    return pickBetterReconciledDelivery(existingDelivery, incomingDelivery);
  }

  if (existingDelivery.status === "cancelled" && incomingDelivery.status === "queued") {
    return existingDelivery;
  }
  if (existingDelivery.status === "queued" && incomingDelivery.status === "cancelled") {
    return incomingDelivery;
  }
  return compareTimestamp(incomingDelivery.updatedAt, existingDelivery.updatedAt) > 0
    ? incomingDelivery
    : existingDelivery;
}

function deliveryAttempt(delivery: WorkspaceRoomDeliveryRecord): number {
  return delivery.attempt ?? 1;
}

function deliverySlotKey(delivery: WorkspaceRoomDeliveryRecord): string {
  return `${delivery.memberKey}\u0000${delivery.workflowStepTag ?? ""}`;
}

function maxAttemptBySlot(
  deliveries: ReadonlyArray<WorkspaceRoomDeliveryRecord>,
): Map<string, number> {
  const bySlot = new Map<string, number>();
  for (const delivery of deliveries) {
    const slot = deliverySlotKey(delivery);
    const attempt = deliveryAttempt(delivery);
    const prev = bySlot.get(slot);
    if (prev === undefined || attempt > prev) {
      bySlot.set(slot, attempt);
    }
  }
  return bySlot;
}

function compareDeliveryAttemptGenerations(
  existing: WorkspaceRoomUserMessage,
  incoming: WorkspaceRoomUserMessage,
): {
  readonly existingHasHigherSlot: boolean;
  readonly incomingHasHigherSlot: boolean;
} {
  const existingMax = maxAttemptBySlot(existing.deliveries);
  const incomingMax = maxAttemptBySlot(incoming.deliveries);
  let existingHasHigherSlot = false;
  let incomingHasHigherSlot = false;
  for (const [slot, existingAttempt] of existingMax) {
    const incomingAttempt = incomingMax.get(slot);
    if (incomingAttempt === undefined) continue;
    if (existingAttempt > incomingAttempt) existingHasHigherSlot = true;
    else if (incomingAttempt > existingAttempt) incomingHasHigherSlot = true;
  }
  return { existingHasHigherSlot, incomingHasHigherSlot };
}

function mergeUserMessageDeliveries(
  winner: WorkspaceRoomUserMessage,
  existing: WorkspaceRoomUserMessage,
  incoming: WorkspaceRoomUserMessage,
): WorkspaceRoomUserMessage {
  const existingByCommandId = new Map(
    existing.deliveries.map((delivery) => [delivery.commandId, delivery] as const),
  );
  const incomingByCommandId = new Map(
    incoming.deliveries.map((delivery) => [delivery.commandId, delivery] as const),
  );
  const other = winner === existing ? incoming : existing;
  const otherHighestBySlot = new Map<string, WorkspaceRoomDeliveryRecord>();
  for (const otherDelivery of other.deliveries) {
    const slot = deliverySlotKey(otherDelivery);
    const prev = otherHighestBySlot.get(slot);
    if (!prev || deliveryAttempt(otherDelivery) > deliveryAttempt(prev)) {
      otherHighestBySlot.set(slot, otherDelivery);
    }
  }

  let changed = false;
  const seenCommandIds = new Set<string>();
  const mergedMaxAttemptBySlot = new Map<string, number>();
  const merged: Array<WorkspaceRoomDeliveryRecord> = [];

  for (const winnerDelivery of winner.deliveries) {
    const slot = deliverySlotKey(winnerDelivery);
    const winnerAttempt = deliveryAttempt(winnerDelivery);
    const otherSlotCandidate = otherHighestBySlot.get(slot);

    // Causal generation dominance: a strictly higher attempt in the same (memberKey, workflowStepTag)
    // slot always supersedes any lower-attempt delivery regardless of client clock skew.
    // Same-commandId pairs fall through to mergeSingleDelivery so real runId evidence is preserved.
    if (
      otherSlotCandidate &&
      otherSlotCandidate.commandId !== winnerDelivery.commandId &&
      deliveryAttempt(otherSlotCandidate) > winnerAttempt
    ) {
      if (!seenCommandIds.has(otherSlotCandidate.commandId)) {
        seenCommandIds.add(otherSlotCandidate.commandId);
        merged.push(otherSlotCandidate);
        mergedMaxAttemptBySlot.set(slot, deliveryAttempt(otherSlotCandidate));
        changed = true;
      }
      continue;
    }

    const commandId = winnerDelivery.commandId;
    seenCommandIds.add(commandId);
    const existingDelivery = existingByCommandId.get(commandId);
    const incomingDelivery = incomingByCommandId.get(commandId);
    const nextDelivery =
      existingDelivery && incomingDelivery
        ? mergeSingleDelivery(existingDelivery, incomingDelivery)
        : winnerDelivery;
    if (nextDelivery !== winnerDelivery) {
      changed = true;
    }
    merged.push(nextDelivery);
    const prevSlotMax = mergedMaxAttemptBySlot.get(slot);
    const nextAttempt = deliveryAttempt(nextDelivery);
    if (prevSlotMax === undefined || nextAttempt > prevSlotMax) {
      mergedMaxAttemptBySlot.set(slot, nextAttempt);
    }
  }

  // Keep real provider runId evidence only for distinct member/step slots not already occupied
  // by a same-or-higher attempt in merged (never re-append superseded lower-attempt retries).
  for (const otherDelivery of other.deliveries) {
    if (seenCommandIds.has(otherDelivery.commandId)) continue;
    const slot = deliverySlotKey(otherDelivery);
    if (mergedMaxAttemptBySlot.has(slot)) continue;
    if (isReconciledProviderDelivery(otherDelivery)) {
      seenCommandIds.add(otherDelivery.commandId);
      merged.push(otherDelivery);
      mergedMaxAttemptBySlot.set(slot, deliveryAttempt(otherDelivery));
      changed = true;
    }
  }

  return changed ? { ...winner, deliveries: merged } : winner;
}

function wouldRegressCancelledDelivery(
  existing: WorkspaceRoomUserMessage,
  incoming: WorkspaceRoomUserMessage,
): boolean {
  const incomingByCommandId = new Map(
    incoming.deliveries.map((delivery) => [delivery.commandId, delivery] as const),
  );
  const incomingMaxBySlot = maxAttemptBySlot(incoming.deliveries);
  return existing.deliveries.some((existingDelivery) => {
    if (existingDelivery.status !== "cancelled") return false;
    const slot = deliverySlotKey(existingDelivery);
    const incomingSlotAttempt = incomingMaxBySlot.get(slot);
    if (
      incomingSlotAttempt !== undefined &&
      incomingSlotAttempt > deliveryAttempt(existingDelivery)
    ) {
      return false;
    }
    const candidate = incomingByCommandId.get(existingDelivery.commandId);
    return !candidate || (candidate.status === "queued" && !hasNonEmptyRunId(candidate));
  });
}

function pickPreferredMessage(
  existing: WorkspaceRoomMessage,
  incoming: WorkspaceRoomMessage,
): WorkspaceRoomMessage {
  if (existing.kind !== incoming.kind) {
    return existing;
  }
  if (existing.kind === "assistant" && incoming.kind === "assistant") {
    if (existing.streaming && !incoming.streaming) return incoming;
    if (!existing.streaming && incoming.streaming) return existing;
    if (incoming.text.length > existing.text.length) return incoming;
    return existing;
  }
  if (existing.kind === "user" && incoming.kind === "user") {
    const selectWinner = (): WorkspaceRoomUserMessage => {
      // One-way server guard before timestamp comparison: stale imports can never overwrite
      // persisted cancelled states or regress persisted paused/completed/failed states back to
      // running, while per-commandId delivery merge still preserves real runId evidence from both sides.
      if (
        (existing.workflowRun?.status === "cancelled" &&
          incoming.workflowRun?.status !== "cancelled") ||
        (existing.relay?.status === "cancelled" && incoming.relay?.status !== "cancelled") ||
        wouldRegressWorkflowRun(existing, incoming) ||
        wouldRegressRelay(existing, incoming) ||
        wouldRegressCancelledDelivery(existing, incoming)
      ) {
        return existing;
      }
      // Compare causal delivery retry generations before client timestamps so a stale lower-attempt
      // snapshot with a faster local clock can never overwrite an accepted higher-attempt retry.
      const generations = compareDeliveryAttemptGenerations(existing, incoming);
      if (generations.existingHasHigherSlot && !generations.incomingHasHigherSlot) {
        return existing;
      }
      if (generations.incomingHasHigherSlot && !generations.existingHasHigherSlot) {
        return incoming;
      }
      const timeDiff = compareTimestamp(
        latestUserMessageTimestamp(incoming),
        latestUserMessageTimestamp(existing),
      );
      if (timeDiff > 0) return incoming;
      if (timeDiff < 0) return existing;
      if (
        existing.workflowRun?.status !== incoming.workflowRun?.status ||
        existing.relay?.status !== incoming.relay?.status
      ) {
        return existing;
      }
      const incomingEvents = incoming.workflowRun?.events.length ?? 0;
      const existingEvents = existing.workflowRun?.events.length ?? 0;
      if (incomingEvents !== existingEvents) {
        return incomingEvents > existingEvents ? incoming : existing;
      }
      const incomingCompleted = incoming.deliveries.filter((d) => d.status === "completed").length;
      const existingCompleted = existing.deliveries.filter((d) => d.status === "completed").length;
      if (incomingCompleted !== existingCompleted) {
        return incomingCompleted > existingCompleted ? incoming : existing;
      }
      if (!existing.winnerMemberKey && incoming.winnerMemberKey) {
        return incoming;
      }
      return existing;
    };
    return mergeUserMessageDeliveries(selectWinner(), existing, incoming);
  }
  return existing;
}

function pickUpsertMessage(
  existing: WorkspaceRoomMessage,
  incoming: WorkspaceRoomMessage,
  isExplicitCasTarget: boolean,
): WorkspaceRoomMessage {
  if (existing.kind !== incoming.kind) {
    return existing;
  }
  if (existing.kind === "assistant" && incoming.kind === "assistant") {
    // Do not let a transient streaming draft overwrite an already-finalized assistant message.
    if (!existing.streaming && incoming.streaming) return existing;
    return incoming;
  }
  if (existing.kind === "user" && incoming.kind === "user") {
    // When the caller proved exact state via expectedMessageState, allow explicit transitions
    // (such as resuming a paused workflow or retrying a failed run).
    if (isExplicitCasTarget) {
      return incoming;
    }
    const selectWinner = (): WorkspaceRoomUserMessage => {
      if (
        (existing.workflowRun?.status === "cancelled" &&
          incoming.workflowRun?.status !== "cancelled") ||
        (existing.relay?.status === "cancelled" && incoming.relay?.status !== "cancelled") ||
        wouldRegressWorkflowRun(existing, incoming) ||
        wouldRegressRelay(existing, incoming) ||
        wouldRegressCancelledDelivery(existing, incoming)
      ) {
        return existing;
      }
      const generations = compareDeliveryAttemptGenerations(existing, incoming);
      if (generations.existingHasHigherSlot && !generations.incomingHasHigherSlot) {
        return existing;
      }
      if (generations.incomingHasHigherSlot && !generations.existingHasHigherSlot) {
        return incoming;
      }
      const timeDiff = compareTimestamp(
        latestUserMessageTimestamp(incoming),
        latestUserMessageTimestamp(existing),
      );
      return timeDiff < 0 ? existing : incoming;
    };
    return mergeUserMessageDeliveries(selectWinner(), existing, incoming);
  }
  return existing;
}

function mergeUpsertRoomMessages(
  existingMessages: ReadonlyArray<WorkspaceRoomMessage>,
  incomingMessages: ReadonlyArray<WorkspaceRoomMessage>,
  explicitCasMessageId?: string,
): ReadonlyArray<WorkspaceRoomMessage> {
  const byId = new Map<string, WorkspaceRoomMessage>();
  for (const message of existingMessages) {
    byId.set(message.id, message);
  }
  for (const message of incomingMessages) {
    const existing = byId.get(message.id);
    byId.set(
      message.id,
      existing
        ? pickUpsertMessage(existing, message, message.id === explicitCasMessageId)
        : message,
    );
  }
  const list = [...byId.values()];
  list.sort((left, right) => compareTimestamp(left.createdAt, right.createdAt));
  return list;
}

function dedupeAndSortMessages(
  messages: ReadonlyArray<WorkspaceRoomMessage>,
): ReadonlyArray<WorkspaceRoomMessage> {
  const byId = new Map<string, WorkspaceRoomMessage>();
  for (const message of messages) {
    const existing = byId.get(message.id);
    byId.set(message.id, existing ? pickPreferredMessage(existing, message) : message);
  }
  const list = [...byId.values()];
  list.sort((left, right) => compareTimestamp(left.createdAt, right.createdAt));
  return list;
}

function buildCanonicalSnapshot(input: {
  readonly revision: number;
  readonly rooms: ReadonlyArray<WorkspaceRoom>;
  readonly messages: Readonly<Record<string, ReadonlyArray<WorkspaceRoomMessage>>>;
  readonly activeRoomId: string | null;
  readonly lastReadAtByRoom: Readonly<Record<string, string>>;
  readonly deletedRoomIds: ReadonlyArray<string>;
  readonly departments: ReadonlyArray<WorkspaceDepartment>;
  readonly deletedDepartmentIds: ReadonlyArray<string>;
}): WorkspaceOrgSnapshot {
  const canonicalMessages: Record<string, ReadonlyArray<WorkspaceRoomMessage>> = {};
  const canonicalLastRead: Record<string, string> = {};
  const roomIds = new Set<string>();

  for (const room of input.rooms) {
    roomIds.add(room.id);
    const roomMessages = input.messages[room.id];
    if (roomMessages && roomMessages.length > 0) {
      const durable = durableWorkspaceRoomTimeline(roomMessages);
      if (durable.length > 0) {
        canonicalMessages[room.id] = durable;
      }
    }
    const lastReadAt = input.lastReadAtByRoom[room.id];
    if (typeof lastReadAt === "string" && lastReadAt.length > 0) {
      canonicalLastRead[room.id] = lastReadAt;
    }
  }

  const activeRoomId =
    input.activeRoomId === null
      ? null
      : roomIds.has(input.activeRoomId)
        ? input.activeRoomId
        : (input.rooms[0]?.id ?? null);

  return {
    revision: input.revision,
    rooms: [...input.rooms],
    messages: canonicalMessages,
    activeRoomId,
    lastReadAtByRoom: canonicalLastRead,
    deletedRoomIds: [...input.deletedRoomIds],
    departments: [...input.departments],
    deletedDepartmentIds: [...input.deletedDepartmentIds],
  };
}

function sameSnapshotContent(a: WorkspaceOrgSnapshot, b: WorkspaceOrgSnapshot): boolean {
  return JSON.stringify({ ...a, revision: 0 }) === JSON.stringify({ ...b, revision: 0 });
}

function sameStringArray(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeJsonValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

function matchesExpectedMessageJson(
  currentMessage: WorkspaceRoomMessage,
  expectedJson: string,
): boolean {
  if (JSON.stringify(currentMessage) === expectedJson) {
    return true;
  }
  try {
    const parsedExpected: unknown = JSON.parse(expectedJson);
    return (
      JSON.stringify(canonicalizeJsonValue(currentMessage)) ===
      JSON.stringify(canonicalizeJsonValue(parsedExpected))
    );
  } catch {
    return false;
  }
}

function normalizeLoadedSnapshot(raw: WorkspaceOrgSnapshot): WorkspaceOrgSnapshot {
  const deletedRoomIds = mergeUniqueTombstones([], raw.deletedRoomIds) ?? [];
  const deletedRoomSet = new Set(deletedRoomIds);
  const deletedDepartmentIds = mergeUniqueTombstones([], raw.deletedDepartmentIds) ?? [];
  const deletedDepartmentSet = new Set(deletedDepartmentIds);

  const roomMap = new Map<string, WorkspaceRoom>();
  for (const room of raw.rooms) {
    if (deletedRoomSet.has(room.id)) continue;
    const existing = roomMap.get(room.id);
    if (!existing || compareTimestamp(room.updatedAt, existing.updatedAt) > 0) {
      roomMap.set(room.id, room);
    }
  }
  const rooms = [...roomMap.values()].slice(0, WORKSPACE_ORG_MAX_ROOMS);

  const deptMap = new Map<string, WorkspaceDepartment>();
  for (const dept of raw.departments) {
    if (deletedDepartmentSet.has(dept.id)) continue;
    const existing = deptMap.get(dept.id);
    if (!existing || compareTimestamp(dept.updatedAt, existing.updatedAt) > 0) {
      deptMap.set(dept.id, dept);
    }
  }
  const departments = [...deptMap.values()].slice(0, WORKSPACE_ORG_MAX_DEPARTMENTS);

  const messages: Record<string, ReadonlyArray<WorkspaceRoomMessage>> = {};
  for (const room of rooms) {
    const timeline = raw.messages[room.id];
    if (timeline && timeline.length > 0) {
      messages[room.id] = durableWorkspaceRoomTimeline(dedupeAndSortMessages(timeline));
    }
  }

  return buildCanonicalSnapshot({
    revision: raw.revision,
    rooms,
    messages,
    activeRoomId: raw.activeRoomId,
    lastReadAtByRoom: raw.lastReadAtByRoom,
    deletedRoomIds,
    departments,
    deletedDepartmentIds,
  });
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;

  const filePath = config.workspaceOrganizationPath;
  const writeSemaphore = Semaphore.makeUnsafe(1);
  const revisionPubSub = yield* PubSub.sliding<WorkspaceOrgChangeEvent>(1);

  const loadInitialSnapshot = Effect.fn("WorkspaceOrganizationService.loadInitialSnapshot")(
    function* () {
      const rawText = yield* fs.readFileString(filePath).pipe(
        Effect.asSome,
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeedNone,
        ),
        Effect.mapError(
          (cause) =>
            new WorkspaceOrgError({
              code: "storage",
              message: "Failed to read workspace organization state.",
              cause,
            }),
        ),
      );
      if (Option.isNone(rawText)) {
        return EMPTY_WORKSPACE_ORG_SNAPSHOT;
      }
      return yield* decodeWorkspaceOrgSnapshotJson(rawText.value).pipe(
        Effect.map(normalizeLoadedSnapshot),
        Effect.mapError(
          (cause) =>
            new WorkspaceOrgError({
              code: "storage",
              message: "Invalid workspace organization state.",
              cause,
            }),
        ),
      );
    },
  );

  const initialized = yield* Effect.cachedWithTTL(
    Effect.flatMap(loadInitialSnapshot(), Ref.make<WorkspaceOrgSnapshot>),
    (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
  );
  // Let a disconnecting caller finish the shared initialization for concurrent RPCs.
  const stateRef = initialized.pipe(Effect.uninterruptible);
  const readSnapshot = Effect.flatMap(stateRef, Ref.get);

  const commitSnapshot = Effect.fn("WorkspaceOrganizationService.commitSnapshot")(function* (
    next: WorkspaceOrgSnapshot,
  ) {
    const encoded = yield* encodeWorkspaceOrgSnapshotJson(next).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceOrgError({
            code: "validation",
            message: "Failed to serialize workspace organization state.",
            cause,
          }),
      ),
    );
    const serialized = `${encoded}\n`;
    const sizeBytes = Buffer.byteLength(serialized, "utf8");
    if (sizeBytes > WORKSPACE_ORG_MAX_PAYLOAD_BYTES) {
      return yield* new WorkspaceOrgError({
        code: "limit_exceeded",
        message: `Workspace organization snapshot exceeds ${WORKSPACE_ORG_MAX_PAYLOAD_BYTES} bytes (${sizeBytes} bytes).`,
      });
    }

    // Once disk persistence starts, commit disk + memory Ref + subscriber notification uninterruptibly
    // so an RPC disconnect cannot split on-disk state from in-memory revision.
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* writeFileStringAtomically({ filePath, contents: serialized }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.provideService(HostProcess.Platform, platform),
          Effect.mapError(
            (cause) =>
              new WorkspaceOrgError({
                code: "storage",
                message: "Failed to persist workspace organization state.",
                cause,
              }),
          ),
        );

        yield* Ref.set(yield* stateRef, next);
        yield* PubSub.publish(revisionPubSub, { revision: next.revision });
        return next;
      }),
    );
  });

  const getSnapshot: WorkspaceOrganizationShape["getSnapshot"] = Effect.fn(
    "WorkspaceOrganizationService.getSnapshot",
  )(function* () {
    return yield* readSnapshot;
  });

  const subscribe: WorkspaceOrganizationShape["subscribe"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading stateRef so concurrent mutations cannot be missed.
        const subscription = yield* PubSub.subscribe(revisionPubSub);
        const initialRevision = (yield* readSnapshot).revision;
        return Stream.concat(
          Stream.make({ revision: initialRevision }),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((event) => event.revision > initialRevision),
          ),
        );
      }),
    );

  const upsertRoom: WorkspaceOrganizationShape["upsertRoom"] = Effect.fn(
    "WorkspaceOrganizationService.upsertRoom",
  )(function* (input: WorkspaceOrgUpsertRoomInput) {
    return yield* writeSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* readSnapshot;
        if (current.deletedRoomIds.includes(input.room.id)) {
          return yield* new WorkspaceOrgError({
            code: "conflict",
            message: `Room '${input.room.id}' was deleted and cannot be resurrected.`,
          });
        }
        if (input.expectedRevision !== undefined && input.expectedRevision !== current.revision) {
          return yield* new WorkspaceOrgError({
            code: "conflict",
            message: `Workspace organization revision conflict (expected ${input.expectedRevision}, actual ${current.revision}).`,
          });
        }

        const existingIndex = current.rooms.findIndex((room) => room.id === input.room.id);
        const existingRoom = existingIndex >= 0 ? current.rooms[existingIndex] : undefined;

        if (input.messagesOnly === true && !existingRoom) {
          return yield* new WorkspaceOrgError({
            code: "conflict",
            message: `Room '${input.room.id}' does not exist.`,
          });
        }

        if (input.expectedRoomUpdatedAt !== undefined) {
          const actualRoomUpdatedAt = existingRoom?.updatedAt ?? null;
          if (actualRoomUpdatedAt !== input.expectedRoomUpdatedAt) {
            return yield* new WorkspaceOrgError({
              code: "conflict",
              message: `Room '${input.room.id}' changed concurrently (expected updatedAt ${input.expectedRoomUpdatedAt ?? "null"}, actual ${actualRoomUpdatedAt ?? "null"}).`,
            });
          }
        }
        if (input.expectedWorkflowJson !== undefined) {
          const currentWorkflowJson = encodeWorkflowJson(existingRoom?.workflow ?? null);
          if (input.expectedWorkflowJson !== currentWorkflowJson) {
            return yield* new WorkspaceOrgError({
              code: "conflict",
              message: `Room '${input.room.id}' workflow changed concurrently.`,
            });
          }
        }
        if (input.expectedMemberRefs !== undefined) {
          const currentMemberKeys = (existingRoom?.members ?? []).map((member) => member.key);
          if (!sameStringArray(currentMemberKeys, input.expectedMemberRefs)) {
            return yield* new WorkspaceOrgError({
              code: "conflict",
              message: `Room '${input.room.id}' members changed concurrently.`,
            });
          }
        }
        if (input.expectedMessageState !== undefined) {
          const { messageId, expectedJson } = input.expectedMessageState;
          const existingTimeline = current.messages[input.room.id] ?? [];
          const currentMessage = existingTimeline.find((message) => message.id === messageId);
          if (expectedJson === null) {
            if (currentMessage !== undefined) {
              return yield* new WorkspaceOrgError({
                code: "conflict",
                message: `Message '${messageId}' in room '${input.room.id}' already exists.`,
              });
            }
          } else if (
            currentMessage === undefined ||
            !matchesExpectedMessageJson(currentMessage, expectedJson)
          ) {
            return yield* new WorkspaceOrgError({
              code: "conflict",
              message: `Message '${messageId}' in room '${input.room.id}' changed concurrently.`,
            });
          }
        }

        if (!existingRoom && current.rooms.length >= WORKSPACE_ORG_MAX_ROOMS) {
          return yield* new WorkspaceOrgError({
            code: "limit_exceeded",
            message: `Cannot exceed ${WORKSPACE_ORG_MAX_ROOMS} rooms.`,
          });
        }

        const nextRooms =
          input.messagesOnly === true
            ? current.rooms
            : existingIndex >= 0
              ? current.rooms.map((room, index) => (index === existingIndex ? input.room : room))
              : [...current.rooms, input.room];

        const nextMessages: Record<string, ReadonlyArray<WorkspaceRoomMessage>> = {
          ...current.messages,
        };
        if (input.messages !== undefined) {
          const explicitCasMessageId =
            input.expectedMessageState !== undefined &&
            input.expectedMessageState.expectedJson !== null
              ? input.expectedMessageState.messageId
              : undefined;
          nextMessages[input.room.id] = durableWorkspaceRoomTimeline(
            mergeUpsertRoomMessages(
              current.messages[input.room.id] ?? [],
              input.messages,
              explicitCasMessageId,
            ),
          );
        }

        const nextLastRead: Record<string, string> = { ...current.lastReadAtByRoom };
        if (input.lastReadAt !== undefined && input.lastReadAt.length > 0) {
          const mergedReadAt = maxTimestamp(nextLastRead[input.room.id], input.lastReadAt);
          if (mergedReadAt) {
            nextLastRead[input.room.id] = mergedReadAt;
          }
        }

        const nextActiveRoomId =
          input.messagesOnly !== true && input.setActive === true
            ? input.room.id
            : current.activeRoomId;

        const candidate = buildCanonicalSnapshot({
          revision: current.revision + 1,
          rooms: nextRooms,
          messages: nextMessages,
          activeRoomId: nextActiveRoomId,
          lastReadAtByRoom: nextLastRead,
          deletedRoomIds: current.deletedRoomIds,
          departments: current.departments,
          deletedDepartmentIds: current.deletedDepartmentIds,
        });

        if (sameSnapshotContent(current, candidate)) {
          return current;
        }
        return yield* commitSnapshot(candidate);
      }),
    );
  });

  const deleteRoom: WorkspaceOrganizationShape["deleteRoom"] = Effect.fn(
    "WorkspaceOrganizationService.deleteRoom",
  )(function* (input: WorkspaceOrgDeleteRoomInput) {
    return yield* writeSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* readSnapshot;
        const nextDeletedRoomIds = mergeUniqueTombstones(current.deletedRoomIds, [input.roomId]);
        if (nextDeletedRoomIds === null) {
          return yield* new WorkspaceOrgError({
            code: "limit_exceeded",
            message: `Deleted room tombstones cannot exceed ${WORKSPACE_ORG_MAX_TOMBSTONES}.`,
          });
        }
        const nextRooms = current.rooms.filter((room) => room.id !== input.roomId);

        const nextMessages: Record<string, ReadonlyArray<WorkspaceRoomMessage>> = {};
        for (const [roomId, timeline] of Object.entries(current.messages)) {
          if (roomId !== input.roomId) {
            nextMessages[roomId] = timeline;
          }
        }

        const nextLastRead: Record<string, string> = {};
        for (const [roomId, ts] of Object.entries(current.lastReadAtByRoom)) {
          if (roomId !== input.roomId) {
            nextLastRead[roomId] = ts;
          }
        }

        let nextActiveRoomId = current.activeRoomId;
        if (input.nextActiveRoomId !== undefined) {
          nextActiveRoomId = input.nextActiveRoomId;
        } else if (current.activeRoomId === input.roomId) {
          nextActiveRoomId = nextRooms[0]?.id ?? null;
        }

        const candidate = buildCanonicalSnapshot({
          revision: current.revision + 1,
          rooms: nextRooms,
          messages: nextMessages,
          activeRoomId: nextActiveRoomId,
          lastReadAtByRoom: nextLastRead,
          deletedRoomIds: nextDeletedRoomIds,
          departments: current.departments,
          deletedDepartmentIds: current.deletedDepartmentIds,
        });

        if (sameSnapshotContent(current, candidate)) {
          return current;
        }
        return yield* commitSnapshot(candidate);
      }),
    );
  });

  const updateRoomMeta: WorkspaceOrganizationShape["updateRoomMeta"] = Effect.fn(
    "WorkspaceOrganizationService.updateRoomMeta",
  )(function* (input: WorkspaceOrgUpdateRoomMetaInput) {
    return yield* writeSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* readSnapshot;
        const roomIds = new Set(current.rooms.map((room) => room.id));

        let nextActiveRoomId = current.activeRoomId;
        if (input.activeRoomId !== undefined) {
          if (input.activeRoomId === null) {
            nextActiveRoomId = null;
          } else if (roomIds.has(input.activeRoomId)) {
            nextActiveRoomId = input.activeRoomId;
          }
        }

        const nextLastRead: Record<string, string> = { ...current.lastReadAtByRoom };
        if (input.lastReadAtByRoom) {
          for (const [roomId, ts] of Object.entries(input.lastReadAtByRoom)) {
            if (!roomIds.has(roomId) || ts.length === 0) continue;
            const merged = maxTimestamp(nextLastRead[roomId], ts);
            if (merged) {
              nextLastRead[roomId] = merged;
            }
          }
        }

        const candidate = buildCanonicalSnapshot({
          revision: current.revision + 1,
          rooms: current.rooms,
          messages: current.messages,
          activeRoomId: nextActiveRoomId,
          lastReadAtByRoom: nextLastRead,
          deletedRoomIds: current.deletedRoomIds,
          departments: current.departments,
          deletedDepartmentIds: current.deletedDepartmentIds,
        });

        if (sameSnapshotContent(current, candidate)) {
          return current;
        }
        return yield* commitSnapshot(candidate);
      }),
    );
  });

  const commitDepartmentUpdates = Effect.fn("WorkspaceOrganizationService.commitDepartmentUpdates")(
    function* (
      updates: readonly Omit<WorkspaceOrgUpsertDepartmentInput, "expectedRevision">[],
      options: {
        readonly expectedRevision: number | undefined;
        readonly requireRevision?: true;
      },
    ) {
      return yield* writeSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* readSnapshot;
          const { expectedRevision, requireRevision } = options;
          if (
            (requireRevision || expectedRevision !== undefined) &&
            expectedRevision !== current.revision
          ) {
            return yield* new WorkspaceOrgError({
              code: "conflict",
              message: `Workspace organization revision conflict (expected ${expectedRevision}, actual ${current.revision}).`,
            });
          }

          const departments = new Map(
            current.departments.map((department) => [department.id, department]),
          );
          const deleted = new Set(current.deletedDepartmentIds);
          const updated = new Set<string>();
          const newMemberships = new Map<string, Map<string, string>>();
          for (const { department, expectedDepartmentUpdatedAt } of updates) {
            const { id } = department;
            if (updated.has(id)) {
              return yield* new WorkspaceOrgError({
                code: "validation",
                message: `Duplicate update for department '${id}'.`,
              });
            }
            if (deleted.has(id)) {
              return yield* new WorkspaceOrgError({
                code: "conflict",
                message: `Department '${id}' was deleted and cannot be resurrected.`,
              });
            }
            const previous = departments.get(id);
            const actualDepartmentUpdatedAt = previous?.updatedAt ?? null;
            if (
              expectedDepartmentUpdatedAt !== undefined &&
              actualDepartmentUpdatedAt !== expectedDepartmentUpdatedAt
            ) {
              return yield* new WorkspaceOrgError({
                code: "conflict",
                message: `Department '${id}' changed concurrently (expected updatedAt ${expectedDepartmentUpdatedAt ?? "null"}, actual ${actualDepartmentUpdatedAt ?? "null"}).`,
              });
            }
            if (
              expectedRevision === undefined &&
              (!sameStringArray(previous?.threadKeys ?? [], department.threadKeys) ||
                (department.threadKeys.length > 0 &&
                  previous?.projectKey !== department.projectKey))
            ) {
              return yield* new WorkspaceOrgError({
                code: "conflict",
                message: `Changing membership of department '${id}' requires expectedRevision.`,
              });
            }
            if (department.threadKeys.length > 0) {
              const priorThreadKeys = new Set(
                previous?.projectKey === department.projectKey ? previous.threadKeys : [],
              );
              for (const threadKey of department.threadKeys) {
                if (priorThreadKeys.has(threadKey)) continue;
                let project = newMemberships.get(department.projectKey);
                if (!project) {
                  project = new Map();
                  newMemberships.set(department.projectKey, project);
                }
                project.set(threadKey, id);
              }
            }
            updated.add(id);
            departments.set(id, department);
          }
          if (departments.size > WORKSPACE_ORG_MAX_DEPARTMENTS) {
            return yield* new WorkspaceOrgError({
              code: "limit_exceeded",
              message: `Cannot exceed ${WORKSPACE_ORG_MAX_DEPARTMENTS} departments.`,
            });
          }

          // Validate the full result so a move can release its source within the batch.
          if (newMemberships.size > 0) {
            for (const department of departments.values()) {
              const project = newMemberships.get(department.projectKey);
              if (!project) continue;
              for (const threadKey of department.threadKeys) {
                const newOwner = project.get(threadKey);
                if (newOwner !== undefined && newOwner !== department.id) {
                  return yield* new WorkspaceOrgError({
                    code: "conflict",
                    message: `Thread '${threadKey}' would belong to multiple departments in project '${department.projectKey}'.`,
                  });
                }
              }
            }
          }

          const candidate = buildCanonicalSnapshot({
            revision: current.revision + 1,
            rooms: current.rooms,
            messages: current.messages,
            activeRoomId: current.activeRoomId,
            lastReadAtByRoom: current.lastReadAtByRoom,
            deletedRoomIds: current.deletedRoomIds,
            departments: [...departments.values()],
            deletedDepartmentIds: current.deletedDepartmentIds,
          });

          if (sameSnapshotContent(current, candidate)) {
            return current;
          }
          return yield* commitSnapshot(candidate);
        }),
      );
    },
  );

  const upsertDepartment: WorkspaceOrganizationShape["upsertDepartment"] = Effect.fn(
    "WorkspaceOrganizationService.upsertDepartment",
  )(function* (input) {
    return yield* commitDepartmentUpdates([input], { expectedRevision: input.expectedRevision });
  });

  const upsertDepartments: WorkspaceOrganizationShape["upsertDepartments"] = Effect.fn(
    "WorkspaceOrganizationService.upsertDepartments",
  )(function* ({ updates, expectedRevision }) {
    return yield* commitDepartmentUpdates(updates, {
      expectedRevision,
      requireRevision: true,
    });
  });

  const deleteDepartment: WorkspaceOrganizationShape["deleteDepartment"] = Effect.fn(
    "WorkspaceOrganizationService.deleteDepartment",
  )(function* (input: WorkspaceOrgDeleteDepartmentInput) {
    return yield* writeSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* readSnapshot;
        const nextDeletedDepartmentIds = mergeUniqueTombstones(current.deletedDepartmentIds, [
          input.departmentId,
        ]);
        if (nextDeletedDepartmentIds === null) {
          return yield* new WorkspaceOrgError({
            code: "limit_exceeded",
            message: `Deleted department tombstones cannot exceed ${WORKSPACE_ORG_MAX_TOMBSTONES}.`,
          });
        }
        const nextDepartments = current.departments.filter(
          (department) => department.id !== input.departmentId,
        );

        const candidate = buildCanonicalSnapshot({
          revision: current.revision + 1,
          rooms: current.rooms,
          messages: current.messages,
          activeRoomId: current.activeRoomId,
          lastReadAtByRoom: current.lastReadAtByRoom,
          deletedRoomIds: current.deletedRoomIds,
          departments: nextDepartments,
          deletedDepartmentIds: nextDeletedDepartmentIds,
        });

        if (sameSnapshotContent(current, candidate)) {
          return current;
        }
        return yield* commitSnapshot(candidate);
      }),
    );
  });

  const mergeImport: WorkspaceOrganizationShape["mergeImport"] = Effect.fn(
    "WorkspaceOrganizationService.mergeImport",
  )(function* (input: WorkspaceOrgMergeImportInput) {
    return yield* writeSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* readSnapshot;

        const nextDeletedRoomIds = mergeUniqueTombstones(
          current.deletedRoomIds,
          input.deletedRoomIds ?? [],
        );
        if (nextDeletedRoomIds === null) {
          return yield* new WorkspaceOrgError({
            code: "limit_exceeded",
            message: `Merged deleted room tombstones exceed the maximum of ${WORKSPACE_ORG_MAX_TOMBSTONES}.`,
          });
        }
        const deletedRoomSet = new Set(nextDeletedRoomIds);

        const nextDeletedDepartmentIds = mergeUniqueTombstones(
          current.deletedDepartmentIds,
          input.deletedDepartmentIds ?? [],
        );
        if (nextDeletedDepartmentIds === null) {
          return yield* new WorkspaceOrgError({
            code: "limit_exceeded",
            message: `Merged deleted department tombstones exceed the maximum of ${WORKSPACE_ORG_MAX_TOMBSTONES}.`,
          });
        }
        const deletedDepartmentSet = new Set(nextDeletedDepartmentIds);

        const roomMap = new Map<string, WorkspaceRoom>();
        for (const room of current.rooms) {
          if (!deletedRoomSet.has(room.id)) {
            roomMap.set(room.id, room);
          }
        }
        for (const incomingRoom of input.rooms ?? []) {
          if (deletedRoomSet.has(incomingRoom.id)) continue;
          const existing = roomMap.get(incomingRoom.id);
          if (!existing || compareTimestamp(incomingRoom.updatedAt, existing.updatedAt) > 0) {
            roomMap.set(incomingRoom.id, incomingRoom);
          }
        }
        const mergedRooms = [...roomMap.values()];
        if (mergedRooms.length > WORKSPACE_ORG_MAX_ROOMS) {
          return yield* new WorkspaceOrgError({
            code: "limit_exceeded",
            message: `Merged rooms exceed the maximum of ${WORKSPACE_ORG_MAX_ROOMS}.`,
          });
        }

        const deptMap = new Map<string, WorkspaceDepartment>();
        for (const department of current.departments) {
          if (!deletedDepartmentSet.has(department.id)) {
            deptMap.set(department.id, department);
          }
        }
        for (const incomingDept of input.departments ?? []) {
          if (deletedDepartmentSet.has(incomingDept.id)) continue;
          const existing = deptMap.get(incomingDept.id);
          if (!existing || compareTimestamp(incomingDept.updatedAt, existing.updatedAt) > 0) {
            deptMap.set(incomingDept.id, incomingDept);
          }
        }
        const mergedDepartments = [...deptMap.values()];
        if (mergedDepartments.length > WORKSPACE_ORG_MAX_DEPARTMENTS) {
          return yield* new WorkspaceOrgError({
            code: "limit_exceeded",
            message: `Merged departments exceed the maximum of ${WORKSPACE_ORG_MAX_DEPARTMENTS}.`,
          });
        }

        const mergedMessages: Record<string, ReadonlyArray<WorkspaceRoomMessage>> = {};
        const mergedLastRead: Record<string, string> = {};
        for (const room of mergedRooms) {
          const existingTimeline = current.messages[room.id] ?? [];
          const incomingTimeline = input.messages?.[room.id] ?? [];
          if (existingTimeline.length > 0 || incomingTimeline.length > 0) {
            const combined = durableWorkspaceRoomTimeline(
              dedupeAndSortMessages([...existingTimeline, ...incomingTimeline]),
            );
            if (combined.length > 0) {
              mergedMessages[room.id] = combined;
            }
          }
          const lastRead = maxTimestamp(
            current.lastReadAtByRoom[room.id],
            input.lastReadAtByRoom?.[room.id],
          );
          if (lastRead) {
            mergedLastRead[room.id] = lastRead;
          }
        }

        const mergedRoomIds = new Set(mergedRooms.map((room) => room.id));
        let nextActiveRoomId: string | null =
          current.activeRoomId !== null && mergedRoomIds.has(current.activeRoomId)
            ? current.activeRoomId
            : null;
        if (
          nextActiveRoomId === null &&
          input.activeRoomId !== undefined &&
          input.activeRoomId !== null &&
          mergedRoomIds.has(input.activeRoomId)
        ) {
          nextActiveRoomId = input.activeRoomId;
        }

        const candidate = buildCanonicalSnapshot({
          revision: current.revision + 1,
          rooms: mergedRooms,
          messages: mergedMessages,
          activeRoomId: nextActiveRoomId,
          lastReadAtByRoom: mergedLastRead,
          deletedRoomIds: nextDeletedRoomIds,
          departments: mergedDepartments,
          deletedDepartmentIds: nextDeletedDepartmentIds,
        });

        if (sameSnapshotContent(current, candidate)) {
          return current;
        }
        return yield* commitSnapshot(candidate);
      }),
    );
  });

  return {
    getSnapshot,
    subscribe,
    upsertRoom,
    deleteRoom,
    updateRoomMeta,
    upsertDepartment,
    upsertDepartments,
    deleteDepartment,
    mergeImport,
  } satisfies WorkspaceOrganizationShape;
});

export const layer = Layer.effect(WorkspaceOrganizationService, make);
