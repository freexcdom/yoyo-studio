import {
  scopeProjectRef,
  scopedProjectKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { isAssetAttachmentNotFoundFailure } from "@t3tools/client-runtime/state/attachments";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentThread,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  ChatAttachmentId,
  CommandId,
  MessageId,
  WorkspaceRoomUserMessage,
  WorkspaceRoomWorkflowDefinition,
  type ChatAttachment,
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationV2RunStatus,
  type ScopedThreadRef,
  type ThreadId,
  type WorkspaceOrgSnapshot,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { msg, useGT } from "gt-react";
import { useEffect, useState, useSyncExternalStore } from "react";

import { isLatchedStandaloneRoomsWindow } from "../../components/rooms/roomsEntrance";
import { toastManager } from "../../components/ui/toast";
import { getClientSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { m } from "../../i18n/messages";
import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { newMessageId, randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  readThreadShell,
  useHiddenThreadKeys,
  useProjects,
  useQuietThreadShells,
} from "../entities";
import {
  createRoomCommitTracker,
  createRoomDispatchBookkeeping,
  isRoomExecutionSettled,
} from "./executionBookkeeping";
import { useConnectedEnvironmentIds } from "../environments";
import { environmentPresentations, environmentSummaries } from "../presentation";
import { clearDeletedRoomFromDepartments } from "../departments/storage";
import { useThreadSearch } from "../queries";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../session";
import { environmentThreadDetails, threadEnvironment } from "../threads";
import {
  canWriteWorkspaceOrg,
  withWorkspaceOrgWriter,
  writableWorkspaceOrgWriter,
  type WorkspaceOrgWriteAvailability,
} from "../workspaceOrgSyncStartup";
import {
  cleanupPendingRoomAttachments,
  reuploadClaimedRoomAttachments,
  uploadRoomAttachmentsForEnvironments,
} from "./attachments";
import { buildRoomPromptForMember, isRoomMemberAlias, parseRoomMentions } from "./mentions";
import {
  deriveRoomBadgeSummary,
  detectRoomCompletionNotices,
  latestRoomTimestamp,
  type RoomCompletionNotice,
} from "./notifications";
import {
  deriveRaceRounds,
  isPendingRoomAttachmentId,
  isRoomRaceMessage,
  parseRoomRelayChain,
  queueRoomRelayStep,
  settleRoomRelayStep,
  workflowRaceDeliveryGroups,
} from "./relay";
import { formatRoomRouteBlockedReason, resolveRoomMessageRoutePreview } from "./routePreview";
import { SQUAD_RACE_PRESETS, type SquadModelSpec } from "./squadBlueprints";
import {
  inferSquadModelSpecFromSelection,
  isWorkflowModelBelowHighFloor,
  resolveSquadModelSelection,
  resolveWorkflowTurnModelOverride,
  toAvailableProviderModelEntries,
  type ResolveSquadModelSelectionOptions,
} from "./squadModelSelection";
import { isSelectableRoomCandidateThread } from "./suggestions";
import {
  cancelRoomRelayMessage,
  cancelRoomWorkflowMessage,
  deleteRoomEntryStorage,
  durableRoomTimeline,
  EMPTY_ROOMS_STATE,
  isActiveWorkflowStatus,
  isPendingRoomMessage,
  isRoomsStorageEventKey,
  readRoomsStorage,
  readRoomsStorageStrict,
  replaceSyncedRoomsStorage,
  writeActiveRoomIdStorage,
  writeRoomEntryStorage,
  writeRoomLastReadStorage,
  type RoomsStorageResult,
  type StoredRoomsState,
} from "./storage";
import type {
  ChatRoom,
  DeliveryStatus,
  RoomActionResult,
  RoomAssistantMessage,
  RoomBadgeSummary,
  RoomCandidateThread,
  RoomDeliveryRecord,
  RoomDraftInput,
  RoomMember,
  RoomMemberLiveInfo,
  RoomMessageAttachment,
  RoomReplyReference,
  RoomRoundActions,
  RoomsControllerState,
  RoomSendInput,
  RoomTimelineMessage,
  RoomUploadedAttachmentRef,
  RoomUserMessage,
  RoomWorkflowEscalationAction,
} from "./types";
import {
  advanceRoomWorkflowOnNodeOutput,
  approveWorkflowHumanGate,
  buildRaceSynthesisPrompt,
  continueWorkflowAfterStepConfirm,
  resolveWorkflowRaceDecision,
  retryCurrentWorkflowStepState,
  startRoomWorkflowRun,
  type RoomWorkflowDefinition,
  type RoomWorkflowRunState,
  type RoomWorkflowRunStatus,
} from "./workflowEngine";

const EMPTY_TIMELINE: readonly RoomTimelineMessage[] = [];
const threadProjectionsAtom = Atom.family((keys: string) => {
  const refs = (JSON.parse(keys) as string[]).map(parseThreadKey);
  // These are the same retained detail subscriptions used by useThreadProjection.
  return Atom.make((get) => refs.map((ref) => get(environmentThreadDetails.threadAtom(ref)))).pipe(
    Atom.setIdleTTL(0),
    Atom.withLabel("web:room-member-projections"),
  );
});
const relayThreadKeysAtom = Atom.make("[]");
const relayProjectionsAtom = Atom.make((get) => {
  const rooms = JSON.parse(get(relayThreadKeysAtom)) as readonly [string, string[]][];
  if (rooms.length === 0) return [];
  const connected = new Set(get(environmentSummaries.connectedEnvironmentIdsAtom));
  return rooms.map(([roomId, keys]) => {
    const threads = get(threadProjectionsAtom(JSON.stringify(keys))).filter(
      (thread) => thread !== null,
    );
    const liveThreadKeys = new Set<string>();
    for (const thread of threads) {
      if (connected.has(thread.environmentId)) {
        liveThreadKeys.add(
          threadKey(scopeThreadRef(thread.environmentId, thread.projection.thread.id)),
        );
      }
    }
    return { roomId, threads, liveThreadKeys };
  });
}).pipe(Atom.withLabel("web:room-relay-projections"));

interface RoomsSnapshot {
  readonly data: StoredRoomsState;
  readonly storageError: string | null;
}

const serverSnapshot: RoomsSnapshot = { data: EMPTY_ROOMS_STATE, storageError: null };
let snapshot: RoomsSnapshot | undefined;
const listeners = new Set<() => void>();
const rosterListeners = new Set<() => void>();
const completionListeners = new Set<(notices: readonly RoomCompletionNotice[]) => void>();
const roomDispatches = createRoomDispatchBookkeeping();
let watchingStorage = false;
let watchingRelays = false;
let relayRefreshScheduled = false;

function workflowStepTagFor(
  run: Pick<RoomWorkflowRunState, "currentNodeIndex" | "events" | "nodes">,
): string {
  const kind = run.nodes[run.currentNodeIndex]?.kind ?? "handoff";
  return `wf:${kind}:${run.currentNodeIndex}:${run.events.length}`;
}

function legacyWorkflowStepTagFor(
  run: Pick<RoomWorkflowRunState, "currentNodeIndex" | "events">,
): string {
  return `wf:${run.currentNodeIndex}:${run.events.length}`;
}

function matchesWorkflowStepTag(
  tag: string | undefined,
  run: Pick<RoomWorkflowRunState, "currentNodeIndex" | "events" | "nodes">,
): boolean {
  if (!tag) return false;
  return tag === workflowStepTagFor(run) || tag === legacyWorkflowStepTagFor(run);
}

function resolveModelSelectionForEnvironment(
  environmentId: EnvironmentId,
  spec: SquadModelSpec,
  options?: ResolveSquadModelSelectionOptions,
): ModelSelection | null {
  const providers =
    appAtomRegistry.get(environmentPresentations.providersByEnvironmentAtom).get(environmentId) ??
    [];
  const config = appAtomRegistry.get(environmentPresentations.serverConfigsAtom).get(environmentId);
  const available = toAvailableProviderModelEntries(providers, config?.settings ?? null, null);
  return resolveSquadModelSelection(spec, available, providers, options);
}

function readLiveThreadModelSelection(ref: ScopedThreadRef): ModelSelection | undefined {
  return (
    readThreadShell(ref)?.modelSelection ??
    appAtomRegistry.get(environmentThreadDetails.threadAtom(ref))?.projection.thread.modelSelection
  );
}

function isWorkflowModelBelowHighFloorForEnvironment(
  environmentId: EnvironmentId,
  selection: ModelSelection | null | undefined,
): boolean {
  if (!selection) return false;
  const providers =
    appAtomRegistry.get(environmentPresentations.providersByEnvironmentAtom).get(environmentId) ??
    [];
  return isWorkflowModelBelowHighFloor(selection, providers);
}

function resolveWorkflowTurnModelOverrideForEnvironment(
  environmentId: EnvironmentId,
  selection: ModelSelection | null | undefined,
): ModelSelection | null {
  if (!selection) return null;
  const providers =
    appAtomRegistry.get(environmentPresentations.providersByEnvironmentAtom).get(environmentId) ??
    [];
  return resolveWorkflowTurnModelOverride(selection, providers);
}

function resolveWorkflowModelSelectionForMember(
  member: Pick<RoomMember, "ref">,
  explicitModel: ModelSelection | null,
): ModelSelection | null {
  if (explicitModel) {
    return (
      resolveWorkflowTurnModelOverrideForEnvironment(member.ref.environmentId, explicitModel) ??
      explicitModel
    );
  }
  const threadModel = readLiveThreadModelSelection(member.ref);
  return resolveWorkflowTurnModelOverrideForEnvironment(member.ref.environmentId, threadModel);
}

function resolveAttachmentsForEnvironment(
  attachments: readonly RoomMessageAttachment[] | undefined,
  environmentId: EnvironmentId,
): readonly ChatAttachment[] {
  if (!attachments || attachments.length === 0) return [];
  return attachments.flatMap((attachment) => {
    const uploads = attachment.uploads.filter((upload) => upload.environmentId === environmentId);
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
}

function buildWorkflowDeliveries(input: {
  readonly room: ChatRoom;
  readonly user: Pick<RoomUserMessage, "id" | "attachments" | "replyTo">;
  readonly workflowRun: RoomWorkflowRunState;
  readonly targetMemberKeys: readonly string[];
  readonly promptText: string;
  readonly recentMessages: readonly RoomTimelineMessage[];
  readonly queuedAt: string;
  readonly modelOverride?: SquadModelSpec | null;
  readonly modelOverrideOptions?: ResolveSquadModelSelectionOptions;
  readonly perTargetModelSpecs?: readonly (SquadModelSpec | undefined)[];
  readonly perTargetModelOptions?: ResolveSquadModelSelectionOptions;
  readonly freshContext?: boolean;
}): readonly RoomDeliveryRecord[] {
  const stepTag = workflowStepTagFor(input.workflowRun);
  const memberByKey = new Map(input.room.members.map((member) => [member.key, member]));
  const deliveries: RoomDeliveryRecord[] = [];
  for (let index = 0; index < input.targetMemberKeys.length; index += 1) {
    const memberKey = input.targetMemberKeys[index]!;
    const member = memberByKey.get(memberKey);
    if (!member) continue;
    const spec = input.modelOverride ?? input.perTargetModelSpecs?.[index];
    const explicitModel = spec
      ? resolveModelSelectionForEnvironment(
          member.ref.environmentId,
          spec,
          input.modelOverride ? input.modelOverrideOptions : input.perTargetModelOptions,
        )
      : null;
    const resolvedModel = resolveWorkflowModelSelectionForMember(member, explicitModel);
    const attachments = resolveAttachmentsForEnvironment(
      input.user.attachments,
      member.ref.environmentId,
    );
    const stepId = `${input.user.id}-${stepTag}-${index}`;
    deliveries.push({
      memberKey: member.key,
      ref: member.ref,
      alias: member.alias,
      commandId: stepId,
      messageId: stepId,
      prompt: buildRoomPromptForMember({
        room: input.room,
        member,
        userText: input.promptText,
        ...(input.user.attachments ? { attachments: input.user.attachments } : {}),
        ...(input.user.replyTo ? { replyTo: input.user.replyTo } : {}),
        recentMessages: input.recentMessages.filter((entry) =>
          entry.kind === "user"
            ? entry.id !== input.user.id
            : entry.triggerUserMessageId !== input.user.id,
        ),
        maxContextChars: input.freshContext ? 0 : 960,
        replyStyleMode: getClientSettings().replyStyleMode,
      }),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(resolvedModel ? { modelSelection: resolvedModel } : {}),
      ...(input.freshContext ? { freshContext: true } : {}),
      workflowStepTag: stepTag,
      status: "queued",
      updatedAt: input.queuedAt,
    });
  }
  return deliveries;
}

function preserveInMemoryStreamingMessages(
  persisted: StoredRoomsState,
  current: StoredRoomsState,
): StoredRoomsState {
  let changed = false;
  const nextMessages: Record<string, readonly RoomTimelineMessage[]> = { ...persisted.messages };
  for (const room of persisted.rooms) {
    const currentTimeline = current.messages[room.id];
    if (!currentTimeline || currentTimeline.length === 0) continue;
    const streamingReplies = currentTimeline.filter(
      (entry): entry is RoomAssistantMessage => entry.kind === "assistant" && entry.streaming,
    );
    if (streamingReplies.length === 0) continue;
    const baseTimeline = persisted.messages[room.id] ?? EMPTY_TIMELINE;
    const existingIds = new Set(baseTimeline.map((entry) => entry.id));
    const settledSourceKeys = new Set(
      baseTimeline
        .filter((entry): entry is RoomAssistantMessage => entry.kind === "assistant")
        .map((entry) => `${entry.runId}:${entry.sourceItemId}`),
    );
    const missingStreaming = streamingReplies.filter(
      (entry) =>
        !existingIds.has(entry.id) &&
        !settledSourceKeys.has(`${entry.runId}:${entry.sourceItemId}`),
    );
    if (missingStreaming.length > 0) {
      nextMessages[room.id] = [...baseTimeline, ...missingStreaming];
      changed = true;
    }
  }
  return changed ? { ...persisted, messages: nextMessages } : persisted;
}

export function persistRoomDraft(
  input: RoomDraftInput,
  roomId?: string,
): Promise<{ ok: true; room: ChatRoom } | { ok: false; error: string; commitUncertain?: true }> {
  return withWorkspaceOrgWriter(
    () => roomsSyncWriter,
    async (writer) => {
      if (writer === undefined) return { ok: false, error: m(msg("Could not save group chat.")) };
      const useLocalStorage = writer === null && canUseLocalRoomsStorage();
      const latest = useLocalStorage
        ? readRoomsStorageStrict()
        : ({ ok: true, state: getSnapshot().data } as const);
      if (!latest.ok) {
        return latest;
      }
      const state = latest.state;
      const previous =
        roomId === undefined ? undefined : state.rooms.find(({ id }) => id === roomId);
      if (roomId !== undefined && previous === undefined) {
        return { ok: false, error: m(msg("This room no longer exists.")) } as const;
      }
      const name = input.name.trim();
      if (!name) return { ok: false, error: m(msg("Enter a room name.")) } as const;

      const members = input.members.map((member) => ({
        ...member,
        key: scopedThreadKey(member.ref),
        alias: member.alias.trim(),
      }));
      const memberKeys = new Set(members.map(({ key }) => key));
      if (memberKeys.size !== members.length) {
        return { ok: false, error: m(msg("A thread can only be added once per room.")) } as const;
      }
      const aliases = new Set(members.map(({ alias }) => alias.toLowerCase()));
      if (
        aliases.size !== members.length ||
        members.some(({ alias }) => !isRoomMemberAlias(alias))
      ) {
        return { ok: false, error: m(msg("Each member needs a unique and valid alias.")) } as const;
      }
      const now = new Date().toISOString();
      const resolvedWorkflow = input.workflow !== undefined ? input.workflow : previous?.workflow;
      const room: ChatRoom = {
        id: previous?.id ?? input.createWithId ?? randomUUID(),
        name,
        description: input.description.trim(),
        members,
        defaultOwnerKey:
          input.defaultOwnerKey && memberKeys.has(input.defaultOwnerKey)
            ? input.defaultOwnerKey
            : null,
        ...(resolvedWorkflow ? { workflow: resolvedWorkflow } : {}),
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
      };
      const nextLastReadAt = previous ? state.lastReadAtByRoom?.[room.id] : now;
      if (writer !== null) {
        const commit = await writer.commitRoom({
          room,
          ...(nextLastReadAt !== undefined ? { lastReadAt: nextLastReadAt } : {}),
          setActive: !previous,
          expectedRoomUpdatedAt: previous ? previous.updatedAt : null,
        });
        if (!commit.ok) return { ...commit, commitUncertain: true };
        const saved = commit.snapshot.rooms.find(({ id }) => id === room.id);
        return saved
          ? { ok: true, room: saved }
          : { ok: false, error: m(msg("Could not save group chat.")) };
      }
      const previousSnapshot = getSnapshot();
      const writeResult = useLocalStorage
        ? writeRoomEntryStorage({
            room,
            messages: state.messages[room.id] ?? EMPTY_TIMELINE,
            ...(nextLastReadAt !== undefined ? { lastReadAt: nextLastReadAt } : {}),
            setActive: !previous,
          })
        : ({ ok: true } as const);
      if (!writeResult.ok) {
        snapshot = { data: previousSnapshot.data, storageError: writeResult.error };
        for (const listener of listeners) listener();
        return writeResult;
      }
      const fallbackNext: StoredRoomsState = {
        ...state,
        rooms: previous
          ? state.rooms.map((entry) => (entry.id === room.id ? room : entry))
          : [...state.rooms, room],
        messages: previous ? state.messages : { ...state.messages, [room.id]: EMPTY_TIMELINE },
        activeRoomId: previous ? state.activeRoomId : room.id,
        ...(nextLastReadAt !== undefined
          ? { lastReadAtByRoom: { ...state.lastReadAtByRoom, [room.id]: nextLastReadAt } }
          : {}),
      };
      const refreshed = useLocalStorage ? readRoomsStorageStrict() : null;
      snapshot = {
        data: preserveInMemoryStreamingMessages(
          refreshed?.ok ? refreshed.state : fallbackNext,
          previousSnapshot.data,
        ),
        storageError: null,
      };
      scheduleRelayWatchRefresh();
      for (const listener of listeners) listener();
      if (roomsRosterChanged(previousSnapshot.data.rooms, snapshot.data.rooms)) {
        notifyRosterListeners();
      }
      return { ok: true, room } as const;
    },
  );
}

const encodeExpectedWorkflowJson = Schema.encodeSync(
  Schema.fromJsonString(Schema.NullOr(WorkspaceRoomWorkflowDefinition)),
);
const decodeWorkspaceRoomUserMessage = Schema.decodeUnknownOption(WorkspaceRoomUserMessage);

function encodeExpectedMessageJson(user: RoomUserMessage): string {
  const decoded = decodeWorkspaceRoomUserMessage(user);
  return JSON.stringify(Option.isSome(decoded) ? decoded.value : user);
}

export interface RoomsSyncExpectedMessageState {
  readonly messageId: string;
  readonly expectedJson: string | null;
}

export interface RoomsSyncPreconditions {
  readonly expectedRoomUpdatedAt?: string | null;
  readonly expectedWorkflowJson?: string;
  readonly expectedMemberRefs?: readonly string[];
  readonly expectedMessageState?: RoomsSyncExpectedMessageState;
}

export interface RoomsSyncUpsertInput extends RoomsSyncPreconditions {
  readonly room: ChatRoom;
  readonly messages?: readonly RoomTimelineMessage[];
  readonly lastReadAt?: string;
  readonly setActive?: boolean;
  readonly messagesOnly?: boolean;
  readonly retryOnConflict?: (latestSnapshot: WorkspaceOrgSnapshot) => RoomsSyncUpsertInput | null;
}

export type RoomsSyncCommitResult =
  | { readonly ok: true; readonly snapshot: WorkspaceOrgSnapshot }
  | { readonly ok: false; readonly error: string };

export interface RoomsSyncWriter extends WorkspaceOrgWriteAvailability {
  readonly upsertRoom: (input: RoomsSyncUpsertInput) => void;
  readonly commitRoom: (input: RoomsSyncUpsertInput) => Promise<RoomsSyncCommitResult>;
  readonly deleteRoom: (
    roomId: string,
    nextActiveRoomId: string | null,
  ) => Promise<RoomsSyncCommitResult>;
  readonly updateRoomMeta: (input: {
    readonly activeRoomId?: string | null;
    readonly lastReadAtByRoom?: Readonly<Record<string, string>>;
  }) => void;
  readonly canMirrorLocalStorage?: () => boolean;
}

interface AuthorizedDeliveryPlan {
  readonly roomId: string;
  readonly userMessageId: string;
  readonly commandId: string;
  readonly messageId: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly prompt: string;
  readonly attachments?: readonly ChatAttachment[];
  readonly modelSelection?: ModelSelection;
  readonly freshContext?: boolean;
  readonly workflowStepTag?: string;
}

interface LocallyOwnedRelayStep {
  readonly memberKey: string;
  readonly ref: ScopedThreadRef;
  readonly instruction: string;
}

interface LocallyOwnedExecution {
  readonly executionToken: string;
  cancelled: boolean;
  readonly roomId: string;
  readonly originalText: string;
  readonly originalReplyTo: RoomReplyReference | undefined;
  originalAttachments: readonly RoomMessageAttachment[] | undefined;
  readonly allowedMemberRefs: ReadonlyMap<string, ScopedThreadRef>;
  readonly relaySteps?: readonly LocallyOwnedRelayStep[];
  readonly relayStepOutputs: Map<number, string>;
  readonly workflowSnapshotJson?: string;
  readonly workflowNodesJson?: string;
  localWorkflowRun?: RoomWorkflowRunState;
  readonly locallyDispatchedMessageTargets: Map<string, ScopedThreadRef>;
  readonly locallyDispatchedRunIds: Set<string>;
  readonly locallyCompletedRunIds: Set<string>;
  readonly locallyProjectedOutputsByRunId: Map<string, string>;
  readonly locallyStreamingRunIds: Set<string>;
}

let roomsSyncWriter: RoomsSyncWriter | null = null;
const locallyAuthorizedDeliveries = new Map<string, AuthorizedDeliveryPlan>();
const locallyOwnedExecutions = new Map<string, LocallyOwnedExecution>();
const roomCommits = createRoomCommitTracker();
const committingSyncedSteps = new Set<string>();

async function commitTrackedRoom(
  writer: RoomsSyncWriter,
  userMessageId: string,
  input: RoomsSyncUpsertInput,
) {
  const checkCancellation = roomCommits.begin(userMessageId);
  try {
    return { committed: await writer.commitRoom(input), checkCancellation };
  } catch (error) {
    checkCancellation();
    throw error;
  }
}

function canUseLocalRoomsStorage(): boolean {
  return (
    typeof window !== "undefined" &&
    (roomsSyncWriter === null || (roomsSyncWriter.canMirrorLocalStorage?.() ?? true))
  );
}

function sameScopedRef(left: ScopedThreadRef, right: ScopedThreadRef): boolean {
  return left.environmentId === right.environmentId && left.threadId === right.threadId;
}

function collectAuthorizedMemberRefs(
  room: ChatRoom,
  user: RoomUserMessage,
  deliveries: readonly RoomDeliveryRecord[],
): Map<string, ScopedThreadRef> {
  const memberByKey = new Map(room.members.map((member) => [member.key, member.ref] as const));
  const allowed = new Map<string, ScopedThreadRef>();
  const allowMemberKey = (memberKey: string) => {
    const ref = memberByKey.get(memberKey);
    if (ref) {
      allowed.set(memberKey, { environmentId: ref.environmentId, threadId: ref.threadId });
    }
  };
  for (const delivery of deliveries) {
    const ref = memberByKey.get(delivery.memberKey);
    if (ref && sameScopedRef(ref, delivery.ref)) {
      allowed.set(delivery.memberKey, { environmentId: ref.environmentId, threadId: ref.threadId });
    }
  }
  for (const delivery of user.deliveries) {
    const ref = memberByKey.get(delivery.memberKey);
    if (ref && sameScopedRef(ref, delivery.ref)) {
      allowed.set(delivery.memberKey, { environmentId: ref.environmentId, threadId: ref.threadId });
    }
  }
  if (user.relay) {
    for (const step of user.relay.steps) {
      const ref = memberByKey.get(step.memberKey);
      if (ref && sameScopedRef(ref, step.ref)) {
        allowed.set(step.memberKey, { environmentId: ref.environmentId, threadId: ref.threadId });
      }
    }
  }
  if (user.workflowRun) {
    for (const node of user.workflowRun.nodes) {
      for (const memberKey of node.memberKeys) {
        allowMemberKey(memberKey);
      }
      if (node.rejectTargetMemberKey) {
        allowMemberKey(node.rejectTargetMemberKey);
      }
    }
  }
  return allowed;
}

function authorizeDeliveryPlans(
  room: ChatRoom,
  user: RoomUserMessage,
  deliveries: readonly RoomDeliveryRecord[],
  options?: { readonly registerRun?: boolean; readonly expectedExecutionToken?: string },
): void {
  if (options?.registerRun !== false) {
    const existing = locallyOwnedExecutions.get(user.id);
    const sameRoomExisting =
      existing && !existing.cancelled && existing.roomId === room.id ? existing : undefined;
    const nextRefs = collectAuthorizedMemberRefs(room, user, deliveries);
    const allowedMemberRefs = new Map<string, ScopedThreadRef>(
      sameRoomExisting ? sameRoomExisting.allowedMemberRefs : [],
    );
    for (const [key, ref] of nextRefs) {
      allowedMemberRefs.set(key, ref);
    }
    const relaySteps: readonly LocallyOwnedRelayStep[] | undefined = user.relay
      ? user.relay.steps.map((step) => ({
          memberKey: step.memberKey,
          ref: { environmentId: step.ref.environmentId, threadId: step.ref.threadId },
          instruction: step.instruction,
        }))
      : sameRoomExisting?.relaySteps;
    const workflowSnapshotJson =
      user.workflowRun && room.workflow
        ? encodeExpectedWorkflowJson(room.workflow)
        : sameRoomExisting?.workflowSnapshotJson;
    const workflowNodesJson = user.workflowRun
      ? JSON.stringify(user.workflowRun.nodes)
      : sameRoomExisting?.workflowNodesJson;
    const localWorkflowRun = user.workflowRun
      ? structuredClone(user.workflowRun)
      : sameRoomExisting?.localWorkflowRun;
    const originalAttachments =
      user.attachments !== undefined
        ? structuredClone(user.attachments)
        : sameRoomExisting?.originalAttachments;
    locallyOwnedExecutions.set(user.id, {
      executionToken: sameRoomExisting?.executionToken ?? randomUUID(),
      cancelled: false,
      roomId: room.id,
      originalText: sameRoomExisting?.originalText ?? user.text,
      originalReplyTo:
        sameRoomExisting !== undefined
          ? sameRoomExisting.originalReplyTo
          : user.replyTo
            ? structuredClone(user.replyTo)
            : undefined,
      originalAttachments,
      allowedMemberRefs,
      ...(relaySteps !== undefined ? { relaySteps } : {}),
      relayStepOutputs: sameRoomExisting?.relayStepOutputs ?? new Map<number, string>(),
      ...(workflowSnapshotJson !== undefined ? { workflowSnapshotJson } : {}),
      ...(workflowNodesJson !== undefined ? { workflowNodesJson } : {}),
      ...(localWorkflowRun !== undefined ? { localWorkflowRun } : {}),
      locallyDispatchedMessageTargets:
        sameRoomExisting?.locallyDispatchedMessageTargets ?? new Map<string, ScopedThreadRef>(),
      locallyDispatchedRunIds: sameRoomExisting?.locallyDispatchedRunIds ?? new Set<string>(),
      locallyCompletedRunIds: sameRoomExisting?.locallyCompletedRunIds ?? new Set<string>(),
      locallyProjectedOutputsByRunId:
        sameRoomExisting?.locallyProjectedOutputsByRunId ?? new Map<string, string>(),
      locallyStreamingRunIds: sameRoomExisting?.locallyStreamingRunIds ?? new Set<string>(),
    });
  } else {
    const activeOwned = locallyOwnedExecutions.get(user.id);
    if (
      !activeOwned ||
      activeOwned.cancelled ||
      activeOwned.roomId !== room.id ||
      (options?.expectedExecutionToken !== undefined &&
        activeOwned.executionToken !== options.expectedExecutionToken)
    ) {
      return;
    }
    if (user.workflowRun) {
      activeOwned.localWorkflowRun = structuredClone(user.workflowRun);
    }
  }
  for (const delivery of deliveries) {
    const prompt =
      delivery.prompt ??
      buildRoomPromptForMember({
        room,
        member: delivery,
        userText: user.text,
        ...(user.attachments ? { attachments: user.attachments } : {}),
        ...(user.replyTo ? { replyTo: user.replyTo } : {}),
        recentMessages: [],
      });
    locallyAuthorizedDeliveries.set(delivery.commandId, {
      roomId: room.id,
      userMessageId: user.id,
      commandId: delivery.commandId,
      messageId: delivery.messageId,
      environmentId: delivery.ref.environmentId,
      threadId: delivery.ref.threadId,
      prompt,
      ...(delivery.attachments ? { attachments: [...delivery.attachments] } : {}),
      ...(delivery.modelSelection ? { modelSelection: delivery.modelSelection } : {}),
      ...(delivery.freshContext ? { freshContext: delivery.freshContext } : {}),
      ...(delivery.workflowStepTag ? { workflowStepTag: delivery.workflowStepTag } : {}),
    });
  }
}

function releaseRoomExecution(userMessageId: string): void {
  const existing = locallyOwnedExecutions.get(userMessageId);
  if (existing) {
    existing.cancelled = true;
  }
  locallyOwnedExecutions.delete(userMessageId);
  for (const [commandId, plan] of locallyAuthorizedDeliveries) {
    if (plan.userMessageId === userMessageId) {
      locallyAuthorizedDeliveries.delete(commandId);
    }
  }
}

function revokeAuthorizedDeliveriesForUser(userMessageId: string): void {
  roomCommits.cancel(userMessageId);
  roomDispatches.cancel(userMessageId);
  releaseRoomExecution(userMessageId);
}

function settleRoomExecutions(state: StoredRoomsState): void {
  roomDispatches.settle(state);
  for (const [userMessageId, execution] of locallyOwnedExecutions) {
    if (isRoomExecutionSettled(state, { roomId: execution.roomId, userMessageId })) {
      releaseRoomExecution(userMessageId);
    }
  }
}

function revokeAllLocallyOwnedExecutions(): void {
  for (const execution of locallyOwnedExecutions.values()) {
    execution.cancelled = true;
  }
  roomCommits.cancelAll();
  roomDispatches.retireAll();
  locallyOwnedExecutions.clear();
  locallyAuthorizedDeliveries.clear();
}

function getAuthorizedDeliveryPlan(
  roomId: string,
  userMessageId: string,
  delivery: RoomDeliveryRecord,
): AuthorizedDeliveryPlan | null {
  const plan = locallyAuthorizedDeliveries.get(delivery.commandId);
  if (
    !plan ||
    plan.roomId !== roomId ||
    plan.userMessageId !== userMessageId ||
    plan.environmentId !== delivery.ref.environmentId ||
    plan.threadId !== delivery.ref.threadId
  ) {
    return null;
  }
  return plan;
}

function hasAuthorizedDeliveryPlan(
  roomId: string,
  userMessageId: string,
  delivery: RoomDeliveryRecord,
): boolean {
  const plan = getAuthorizedDeliveryPlan(roomId, userMessageId, delivery);
  return plan !== null && readEnvironmentScope(plan.environmentId, AuthOrchestrationOperateScope);
}

function isLocallyOwnedMemberTargetAuthorized(
  owned: LocallyOwnedExecution,
  memberKey: string,
  ref: ScopedThreadRef,
): boolean {
  const expectedRef = owned.allowedMemberRefs.get(memberKey);
  return (
    expectedRef !== undefined &&
    sameScopedRef(expectedRef, ref) &&
    readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope)
  );
}

function verifyCommittedDeliveriesAccepted(
  committedSnapshot: WorkspaceOrgSnapshot,
  roomId: string,
  userMessageId: string,
  plannedDeliveries: readonly RoomDeliveryRecord[],
): RoomUserMessage | null {
  const timeline = committedSnapshot.messages[roomId];
  if (!timeline) return null;
  const accepted = timeline.find(
    (entry): entry is RoomUserMessage => entry.kind === "user" && entry.id === userMessageId,
  );
  if (!accepted) return null;
  for (const planned of plannedDeliveries) {
    const match = accepted.deliveries.find((entry) => entry.commandId === planned.commandId);
    if (
      !match ||
      match.memberKey !== planned.memberKey ||
      !sameScopedRef(match.ref, planned.ref) ||
      match.status !== "queued" ||
      match.runId !== undefined ||
      match.error !== undefined
    ) {
      return null;
    }
  }
  return accepted;
}

function buildDispatchSyncPreconditions(
  room: ChatRoom,
  user: RoomUserMessage,
  expectedMessageState?: RoomsSyncExpectedMessageState,
): RoomsSyncPreconditions {
  return {
    expectedMemberRefs: room.members.map((member) => member.key),
    ...(user.workflowRun && room.workflow
      ? { expectedWorkflowJson: encodeExpectedWorkflowJson(room.workflow) }
      : {}),
    ...(expectedMessageState !== undefined ? { expectedMessageState } : {}),
  };
}

export function registerRoomsSyncWriter(writer: RoomsSyncWriter | null): void {
  if (roomsSyncWriter !== null && writer !== roomsSyncWriter) {
    revokeAllLocallyOwnedExecutions();
  }
  roomsSyncWriter = writer;
}

export function getCurrentRoomsSnapshot(): StoredRoomsState {
  if (roomsSyncWriter !== null) {
    return getSnapshot().data;
  }
  return readRoomsStorage();
}

export function applySyncedRoomsSnapshot(
  input: {
    readonly rooms: readonly ChatRoom[];
    readonly messages: Readonly<Record<string, readonly RoomTimelineMessage[]>>;
    readonly activeRoomId: string | null;
    readonly lastReadAtByRoom: Readonly<Record<string, string>>;
    readonly deletedRoomIds: readonly string[];
  },
  options?: { readonly persistLocalCache?: boolean },
): void {
  const previousSnapshot = getSnapshot();
  const nextState: StoredRoomsState = {
    rooms: input.rooms,
    messages: input.messages,
    activeRoomId: input.activeRoomId,
    lastReadAtByRoom: input.lastReadAtByRoom,
  };
  if (typeof window !== "undefined" && options?.persistLocalCache !== false) {
    replaceSyncedRoomsStorage(nextState, input.deletedRoomIds);
  }
  snapshot = {
    data: preserveInMemoryStreamingMessages(nextState, previousSnapshot.data),
    storageError: null,
  };
  for (const timeline of Object.values(nextState.messages)) {
    for (const message of timeline) {
      if (
        message.kind === "user" &&
        (message.workflowRun?.status === "cancelled" || message.relay?.status === "cancelled")
      ) {
        revokeAuthorizedDeliveriesForUser(message.id);
      }
    }
  }
  settleRoomExecutions(nextState);
  scheduleRelayWatchRefresh();
  for (const listener of listeners) listener();
  if (roomsRosterChanged(previousSnapshot.data.rooms, snapshot.data.rooms)) {
    notifyRosterListeners();
  }
}

export function createStoredRoom(input: RoomDraftInput) {
  return persistRoomDraft(input);
}

export function deleteStoredRoom(roomId: string): Promise<boolean> {
  return withWorkspaceOrgWriter(
    () => roomsSyncWriter,
    async (writer) => {
      if (writer === undefined) return false;
      const useLocalStorage = writer === null && canUseLocalRoomsStorage();
      const latest = useLocalStorage
        ? readRoomsStorageStrict()
        : ({ ok: true, state: getSnapshot().data } as const);
      if (!latest.ok) return false;
      const state = latest.state;
      const rooms = state.rooms.filter(({ id }) => id !== roomId);
      if (writer === null && rooms.length === state.rooms.length) {
        snapshot = { data: state, storageError: snapshot?.storageError ?? null };
        return false;
      }
      const selectedRoomId =
        state.activeRoomId === roomId ? (rooms[0]?.id ?? null) : state.activeRoomId;
      if (writer !== null) {
        const deletion = await writer.deleteRoom(roomId, selectedRoomId);
        if (!deletion.ok) return false;
        if (roomsSyncWriter === writer) {
          await clearDeletedRoomFromDepartments(roomId);
          for (const message of state.messages[roomId] ?? EMPTY_TIMELINE) {
            if (message.kind === "user") revokeAuthorizedDeliveriesForUser(message.id);
          }
        }
        return true;
      }
      const messages = Object.fromEntries(
        Object.entries(state.messages).filter(([id]) => id !== roomId),
      );
      const previousSnapshot = getSnapshot();
      const deleteResult = useLocalStorage
        ? deleteRoomEntryStorage(roomId, selectedRoomId)
        : ({ ok: true } as const);
      if (!deleteResult.ok) {
        snapshot = { data: previousSnapshot.data, storageError: deleteResult.error };
        for (const listener of listeners) listener();
        return false;
      }
      const refreshed = useLocalStorage ? readRoomsStorageStrict() : null;
      snapshot = {
        data: preserveInMemoryStreamingMessages(
          refreshed?.ok ? refreshed.state : { rooms, messages, activeRoomId: selectedRoomId },
          previousSnapshot.data,
        ),
        storageError: null,
      };
      scheduleRelayWatchRefresh();
      for (const listener of listeners) listener();
      if (roomsRosterChanged(previousSnapshot.data.rooms, snapshot.data.rooms)) {
        notifyRosterListeners();
      }
      await clearDeletedRoomFromDepartments(roomId);
      for (const message of state.messages[roomId] ?? EMPTY_TIMELINE) {
        if (message.kind !== "user") continue;
        revokeAuthorizedDeliveriesForUser(message.id);
      }
      return true;
    },
  );
}

function getSnapshot(): RoomsSnapshot {
  if (snapshot !== undefined) return snapshot;
  if (!canUseLocalRoomsStorage()) {
    return (snapshot = { data: EMPTY_ROOMS_STATE, storageError: null });
  }
  return (snapshot = { data: readRoomsStorage(), storageError: null });
}

function getRoomsRosterSnapshot(): readonly ChatRoom[] {
  return getSnapshot().data.rooms;
}

function roomsRosterChanged(prev: readonly ChatRoom[], next: readonly ChatRoom[]): boolean {
  if (prev === next) return false;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    const left = prev[i]!;
    const right = next[i]!;
    if (
      left.id !== right.id ||
      left.defaultOwnerKey !== right.defaultOwnerKey ||
      left.members.length !== right.members.length
    ) {
      return true;
    }
    for (let j = 0; j < left.members.length; j += 1) {
      const lm = left.members[j]!;
      const rm = right.members[j]!;
      if (
        lm.key !== rm.key ||
        lm.alias !== rm.alias ||
        lm.accent !== rm.accent ||
        lm.fallbackTitle !== rm.fallbackTitle
      ) {
        return true;
      }
    }
  }
  return false;
}

function notifyRosterListeners(): void {
  for (const listener of rosterListeners) listener();
}

function syncSnapshotFromStorage(): StoredRoomsState {
  if (!canUseLocalRoomsStorage()) {
    return getSnapshot().data;
  }
  const previous = snapshot?.data;
  const persisted = readRoomsStorage();
  const next = previous ? preserveInMemoryStreamingMessages(persisted, previous) : persisted;
  snapshot = { data: next, storageError: null };
  scheduleRelayWatchRefresh();
  for (const listener of listeners) listener();
  if (!previous || roomsRosterChanged(previous.rooms, next.rooms)) {
    notifyRosterListeners();
  }
  return next;
}

function getPersistedUserMessage(roomId: string, userMessageId: string): RoomUserMessage | null {
  if (!canUseLocalRoomsStorage()) return null;
  const persisted = readRoomsStorage();
  const entry = persisted.messages[roomId]?.find(({ id }) => id === userMessageId);
  return entry?.kind === "user" ? entry : null;
}

function ensureRoomsStorageSync(): void {
  if (watchingStorage || typeof window === "undefined") return;
  watchingStorage = true;
  window.addEventListener("storage", (event) => {
    if (isRoomsStorageEventKey(event.key)) {
      syncSnapshotFromStorage();
    }
  });
}

function subscribe(listener: () => void): () => void {
  ensureRoomsStorageSync();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function subscribeRoomsSnapshot(listener: () => void): () => void {
  return subscribe(listener);
}

function subscribeRoster(listener: () => void): () => void {
  ensureRoomsStorageSync();
  rosterListeners.add(listener);
  return () => rosterListeners.delete(listener);
}

/**
 * Lightweight subscription to room rosters only — ignores timeline messages and
 * streaming deltas so Sidebar rows never re-render while bots stream replies.
 */
export function useRoomsRosterSnapshot(): readonly ChatRoom[] {
  return useSyncExternalStore(
    subscribeRoster,
    getRoomsRosterSnapshot,
    () => EMPTY_ROOMS_STATE.rooms,
  );
}

function mergePersistedRelayStates(
  next: StoredRoomsState,
  persisted: StoredRoomsState,
  touchedRoomId?: string,
): StoredRoomsState {
  if (persisted.rooms.length === 0 && Object.keys(persisted.messages).length === 0) {
    return next;
  }
  const existingRoomIds = new Set(next.rooms.map(({ id }) => id));
  let messagesChanged = false;
  const mergedMessages: Record<string, readonly RoomTimelineMessage[]> = { ...next.messages };

  for (const [roomId, persistedTimeline] of Object.entries(persisted.messages)) {
    if (!existingRoomIds.has(roomId)) continue;
    // Any room whose timeline wasn't edited by this call keeps whatever another tab persisted.
    if (touchedRoomId === undefined || roomId !== touchedRoomId) {
      if (mergedMessages[roomId] !== persistedTimeline) {
        mergedMessages[roomId] = persistedTimeline;
        messagesChanged = true;
      }
      continue;
    }
    const nextTimeline = mergedMessages[roomId];
    if (!nextTimeline) continue;
    const persistedUsers = new Map(
      persistedTimeline
        .filter(
          (entry): entry is RoomUserMessage => entry.kind === "user" && entry.relay !== undefined,
        )
        .map((entry) => [entry.id, entry] as const),
    );
    if (persistedUsers.size === 0) continue;
    let roomChanged = false;
    const mergedTimeline = nextTimeline.map((entry) => {
      if (entry.kind !== "user" || entry.relay?.status !== "running") return entry;
      const stored = persistedUsers.get(entry.id);
      if (!stored?.relay) return entry;
      if (
        stored.relay.status === "cancelled" ||
        stored.relay.status === "completed" ||
        stored.relay.currentStepIndex > entry.relay.currentStepIndex
      ) {
        roomChanged = true;
        return stored;
      }
      return entry;
    });
    if (roomChanged) {
      mergedMessages[roomId] = mergedTimeline;
      messagesChanged = true;
    }
  }

  let lastReadChanged = false;
  const mergedLastRead: Record<string, string> = { ...next.lastReadAtByRoom };
  if (persisted.lastReadAtByRoom) {
    for (const [roomId, storedTs] of Object.entries(persisted.lastReadAtByRoom)) {
      if (!existingRoomIds.has(roomId)) continue;
      const localTs = mergedLastRead[roomId];
      if (localTs === undefined || storedTs > localTs) {
        mergedLastRead[roomId] = storedTs;
        lastReadChanged = true;
      }
    }
  }

  if (!messagesChanged && !lastReadChanged) return next;
  return {
    ...next,
    ...(messagesChanged ? { messages: mergedMessages } : {}),
    ...(lastReadChanged ? { lastReadAtByRoom: mergedLastRead } : {}),
  };
}

function diffDurableChangedMessages(
  previousTimeline: readonly RoomTimelineMessage[],
  nextTimeline: readonly RoomTimelineMessage[],
): readonly RoomTimelineMessage[] {
  const prevDurable = durableRoomTimeline(previousTimeline);
  const nextDurable = durableRoomTimeline(nextTimeline);
  const prevById = new Map(prevDurable.map((entry) => [entry.id, entry] as const));
  const changed: RoomTimelineMessage[] = [];
  for (const entry of nextDurable) {
    const prev = prevById.get(entry.id);
    if (prev === undefined || (prev !== entry && JSON.stringify(prev) !== JSON.stringify(entry))) {
      changed.push(entry);
    }
  }
  return changed;
}

function setRoomsData(
  data: StoredRoomsState,
  policy: "required" | "best-effort" | "memory-only",
  touchedRoomId?: string,
  validateAuthoritativeRoom?: (room: ChatRoom) => string | null,
  syncPreconditions?: RoomsSyncPreconditions,
  options?: {
    readonly skipSyncWrite?: boolean;
  },
): RoomsStorageResult {
  const previous = getSnapshot();
  if (data === previous.data) return { ok: true };
  if (policy !== "memory-only" && !canWriteWorkspaceOrg(roomsSyncWriter)) {
    return { ok: false, error: m(msg("Could not save group chat.")) };
  }
  const useLocalStorage = canUseLocalRoomsStorage();
  let resolved = data;
  let persistedState: StoredRoomsState | null = null;
  if (policy !== "memory-only") {
    if (useLocalStorage) {
      const persisted = readRoomsStorageStrict();
      if (!persisted.ok) {
        snapshot = { data: previous.data, storageError: persisted.error };
        for (const listener of listeners) listener();
        return persisted;
      }
      persistedState = persisted.state;
      if (touchedRoomId !== undefined) {
        // Sync room list from persisted storage so another tab's deletion is never resurrected.
        const authoritativeRoom = persisted.state.rooms.find((r) => r.id === touchedRoomId);
        if (!authoritativeRoom) {
          snapshot = { data: persisted.state, storageError: null };
          scheduleRelayWatchRefresh();
          for (const listener of listeners) listener();
          if (roomsRosterChanged(previous.data.rooms, persisted.state.rooms)) {
            notifyRosterListeners();
          }
          return { ok: false, error: m(msg("This room no longer exists.")) };
        }
        const validationError = validateAuthoritativeRoom?.(authoritativeRoom) ?? null;
        if (validationError !== null) {
          snapshot = { data: persisted.state, storageError: null };
          scheduleRelayWatchRefresh();
          for (const listener of listeners) listener();
          if (roomsRosterChanged(previous.data.rooms, persisted.state.rooms)) {
            notifyRosterListeners();
          }
          return { ok: false, error: validationError };
        }
        const mergedTarget = mergePersistedRelayStates(data, persisted.state, touchedRoomId);
        const touchedLastRead = mergedTarget.lastReadAtByRoom?.[touchedRoomId];
        resolved = {
          ...persisted.state,
          activeRoomId:
            data.activeRoomId !== previous.data.activeRoomId
              ? data.activeRoomId
              : persisted.state.activeRoomId,
          messages: {
            ...persisted.state.messages,
            [touchedRoomId]: mergedTarget.messages[touchedRoomId] ?? EMPTY_TIMELINE,
          },
          ...(touchedLastRead !== undefined
            ? {
                lastReadAtByRoom: {
                  ...persisted.state.lastReadAtByRoom,
                  [touchedRoomId]: touchedLastRead,
                },
              }
            : {}),
        };
      } else {
        resolved = {
          ...persisted.state,
          activeRoomId:
            data.activeRoomId !== null &&
            persisted.state.rooms.some((r) => r.id === data.activeRoomId)
              ? data.activeRoomId
              : persisted.state.activeRoomId,
        };
      }
    } else if (touchedRoomId !== undefined) {
      const authoritativeRoom = previous.data.rooms.find((r) => r.id === touchedRoomId);
      if (!authoritativeRoom) {
        return { ok: false, error: m(msg("This room no longer exists.")) };
      }
      const validationError = validateAuthoritativeRoom?.(authoritativeRoom) ?? null;
      if (validationError !== null) {
        return { ok: false, error: validationError };
      }
    }
  }
  let result: RoomsStorageResult = { ok: true };
  let syncedTouchedRoom: ChatRoom | undefined;
  let syncedLastReadAt: string | undefined;
  if (policy !== "memory-only") {
    const touchedRoom =
      touchedRoomId !== undefined
        ? resolved.rooms.find((entry) => entry.id === touchedRoomId)
        : undefined;
    if (touchedRoom) {
      syncedTouchedRoom = touchedRoom;
      syncedLastReadAt = resolved.lastReadAtByRoom?.[touchedRoom.id];
      if (useLocalStorage) {
        result = writeRoomEntryStorage({
          room: touchedRoom,
          messages: resolved.messages[touchedRoom.id] ?? EMPTY_TIMELINE,
          ...(syncedLastReadAt !== undefined ? { lastReadAt: syncedLastReadAt } : {}),
          setActive: data.activeRoomId === touchedRoom.id,
        });
      }
    } else if (useLocalStorage) {
      result = writeActiveRoomIdStorage(resolved.activeRoomId);
    }
  }
  snapshot = {
    data: !result.ok && policy === "required" ? (persistedState ?? previous.data) : resolved,
    storageError:
      policy === "memory-only" ? previous.storageError : result.ok ? null : result.error,
  };
  if (policy !== "memory-only" && snapshot.data !== previous.data) scheduleRelayWatchRefresh();
  for (const listener of listeners) listener();
  if (roomsRosterChanged(previous.data.rooms, snapshot.data.rooms)) {
    notifyRosterListeners();
  }
  if (policy !== "memory-only" && result.ok && roomsSyncWriter && !options?.skipSyncWrite) {
    if (syncedTouchedRoom) {
      const changedMessages = diffDurableChangedMessages(
        previous.data.messages[syncedTouchedRoom.id] ?? EMPTY_TIMELINE,
        resolved.messages[syncedTouchedRoom.id] ?? EMPTY_TIMELINE,
      );
      if (changedMessages.length > 0) {
        roomsSyncWriter.upsertRoom({
          room: syncedTouchedRoom,
          messages: changedMessages,
          messagesOnly: true,
          ...(syncedLastReadAt !== undefined ? { lastReadAt: syncedLastReadAt } : {}),
          ...(data.activeRoomId === syncedTouchedRoom.id ? { setActive: true } : {}),
          ...syncPreconditions,
        });
      }
    } else {
      roomsSyncWriter.updateRoomMeta({ activeRoomId: resolved.activeRoomId });
    }
  }
  return result;
}

function updateTimeline(
  roomId: string,
  update: (timeline: readonly RoomTimelineMessage[]) => {
    readonly timeline: readonly RoomTimelineMessage[];
    readonly durable: boolean;
  },
  requireWrite = false,
  validateAuthoritativeRoom?: (room: ChatRoom) => string | null,
  syncPreconditions?: RoomsSyncPreconditions,
  options?: {
    readonly skipSyncWrite?: boolean;
  },
): RoomsStorageResult {
  const state = getSnapshot().data;
  const room = state.rooms.find((entry) => entry.id === roomId);
  if (!room) {
    return { ok: false, error: m(msg("This room no longer exists.")) };
  }
  const previous = state.messages[roomId] ?? EMPTY_TIMELINE;
  const { timeline, durable } = update(previous);
  if (previous === timeline) return { ok: true };
  const result = setRoomsData(
    { ...state, messages: { ...state.messages, [roomId]: timeline } },
    requireWrite ? "required" : durable ? "best-effort" : "memory-only",
    roomId,
    validateAuthoritativeRoom,
    syncPreconditions,
    options,
  );
  if (result.ok && completionListeners.size > 0) {
    const notices = detectRoomCompletionNotices(room, previous, timeline);
    if (notices.length > 0) {
      for (const listener of completionListeners) listener(notices);
    }
  }
  return result;
}

function updateUserMessage(
  roomId: string,
  userMessageId: string,
  update: (message: RoomUserMessage) => RoomUserMessage,
  requireWrite = false,
  options?: {
    readonly skipSyncWrite?: boolean;
  },
): RoomsStorageResult {
  const existingTimeline = getSnapshot().data.messages[roomId] ?? EMPTY_TIMELINE;
  const existingEntry = existingTimeline.find((message) => message.id === userMessageId);
  const syncPreconditions: RoomsSyncPreconditions | undefined =
    !options?.skipSyncWrite && existingEntry?.kind === "user"
      ? {
          expectedMessageState: {
            messageId: existingEntry.id,
            expectedJson: encodeExpectedMessageJson(existingEntry),
          },
        }
      : undefined;
  return updateTimeline(
    roomId,
    (timeline) => {
      const index = timeline.findIndex((message) => message.id === userMessageId);
      const message = timeline[index];
      if (message?.kind !== "user") return { timeline, durable: false };
      const next = update(message);
      if (next === message) return { timeline, durable: false };
      return { timeline: timeline.with(index, next), durable: true };
    },
    requireWrite,
    undefined,
    syncPreconditions,
    options,
  );
}

async function commitAndDispatchSyncedUserUpdate(
  room: ChatRoom,
  userMessageId: string,
  prevUser: RoomUserMessage,
  nextUser: RoomUserMessage,
  deliveriesToDispatch: readonly RoomDeliveryRecord[],
  options?: {
    readonly authorize?: boolean;
    readonly stepKey?: string;
    readonly archivedByMemberKey?: ReadonlyMap<string, boolean>;
  },
): Promise<boolean> {
  const writer = roomsSyncWriter;
  if (!writer) return false;
  const expectedOwned =
    options?.authorize === true ? undefined : locallyOwnedExecutions.get(userMessageId);
  if (
    options?.authorize !== true &&
    (!expectedOwned || expectedOwned.cancelled || expectedOwned.roomId !== room.id)
  ) {
    return false;
  }
  const dedupeKey = options?.stepKey;
  if (dedupeKey) {
    if (committingSyncedSteps.has(dedupeKey)) return false;
    committingSyncedSteps.add(dedupeKey);
  }
  try {
    const timeline = getSnapshot().data.messages[room.id] ?? EMPTY_TIMELINE;
    const index = timeline.findIndex((entry) => entry.id === userMessageId);
    if (index < 0) return false;
    const { committed, checkCancellation } = await commitTrackedRoom(writer, userMessageId, {
      room,
      messages: durableRoomTimeline([nextUser]),
      messagesOnly: true,
      ...buildDispatchSyncPreconditions(room, nextUser, {
        messageId: prevUser.id,
        expectedJson: encodeExpectedMessageJson(prevUser),
      }),
    });
    const cancelled = checkCancellation();
    if (!committed.ok) return false;
    // Re-verify execution token, cancellation state, and active session after awaiting the RPC
    // so an in-flight cancel/delete/reconnect can never be overwritten or re-authorized.
    if (roomsSyncWriter !== writer || cancelled) {
      return false;
    }
    const latestState = getSnapshot().data;
    if (!latestState.rooms.some((entry) => entry.id === room.id)) {
      return false;
    }
    const latestUser = latestState.messages[room.id]?.find(
      (entry): entry is RoomUserMessage => entry.kind === "user" && entry.id === userMessageId,
    );
    if (
      !latestUser ||
      latestUser.relay?.status === "cancelled" ||
      latestUser.workflowRun?.status === "cancelled"
    ) {
      return false;
    }
    if (expectedOwned !== undefined) {
      const currentOwned = locallyOwnedExecutions.get(userMessageId);
      if (
        currentOwned !== expectedOwned ||
        expectedOwned.cancelled ||
        currentOwned.executionToken !== expectedOwned.executionToken
      ) {
        return false;
      }
    }
    const accepted = verifyCommittedDeliveriesAccepted(
      committed.snapshot,
      room.id,
      userMessageId,
      deliveriesToDispatch,
    );
    if (!accepted) {
      applySyncedRoomsSnapshot(committed.snapshot, {
        persistLocalCache: canUseLocalRoomsStorage(),
      });
      return false;
    }
    updateUserMessage(room.id, userMessageId, () => nextUser, true, { skipSyncWrite: true });
    authorizeDeliveryPlans(room, nextUser, deliveriesToDispatch, {
      registerRun: options?.authorize === true,
      ...(expectedOwned !== undefined
        ? { expectedExecutionToken: expectedOwned.executionToken }
        : {}),
    });
    for (const delivery of deliveriesToDispatch) {
      if (!hasAuthorizedDeliveryPlan(room.id, userMessageId, delivery)) continue;
      void dispatchDelivery(
        room,
        nextUser,
        delivery,
        options?.archivedByMemberKey?.get(delivery.memberKey),
      );
    }
    return true;
  } finally {
    if (dedupeKey) committingSyncedSteps.delete(dedupeKey);
  }
}

function failRoomDelivery(roomId: string, userMessageId: string, commandId: string, error: string) {
  updateUserMessage(roomId, userMessageId, (message) => {
    const deliveryIndex = message.deliveries.findIndex(
      (delivery) => delivery.commandId === commandId,
    );
    const previous = message.deliveries[deliveryIndex];
    if (previous?.status !== "queued" || previous.runId !== undefined) return message;
    const delivery = transitionDelivery(previous, "failed", undefined, error);
    const next = { ...message, deliveries: message.deliveries.with(deliveryIndex, delivery) };
    const relay = settleRoomRelayStep(next, []);
    const workflowFailed =
      next.workflowRun?.status === "running" &&
      matchesWorkflowStepTag(delivery.workflowStepTag, next.workflowRun);
    return {
      ...next,
      ...(relay ? { relay } : {}),
      ...(workflowFailed && next.workflowRun
        ? { workflowRun: { ...next.workflowRun, status: "failed" as const } }
        : {}),
    };
  });
  roomDispatches.retire(commandId);
}

function transitionDelivery(
  previous: RoomDeliveryRecord,
  status: DeliveryStatus,
  runId: string | undefined,
  error: string | undefined,
  timing: Pick<RoomDeliveryRecord, "startedAt" | "completedAt"> = {},
): RoomDeliveryRecord {
  if (
    previous.status === status &&
    previous.runId === runId &&
    previous.error === error &&
    previous.startedAt === timing.startedAt &&
    previous.completedAt === timing.completedAt
  ) {
    return previous;
  }
  const {
    runId: _runId,
    error: _error,
    startedAt: _startedAt,
    completedAt: _completedAt,
    ...delivery
  } = previous;
  return {
    ...delivery,
    ...timing,
    status,
    ...(runId === undefined ? {} : { runId }),
    ...(error === undefined ? {} : { error }),
    updatedAt: new Date().toISOString(),
  };
}

function deliveryStatus(status: OrchestrationV2RunStatus): DeliveryStatus {
  switch (status) {
    case "queued":
      return "queued";
    case "preparing":
    case "starting":
    case "running":
      return "running";
    case "waiting":
      return "waiting";
    case "completed":
      return "completed";
    default:
      return "failed";
  }
}

function claimedAttachmentMatchesRoomItem(
  item: Pick<RoomMessageAttachment, "type" | "name" | "sizeBytes">,
  claimed: ChatAttachment,
): boolean {
  if (claimed.type !== item.type) return false;
  if (claimed.sizeBytes !== item.sizeBytes) return false;
  if (claimed.name === item.name) return true;
  // Server appends ".svg" when claiming extensionless SVG files (AttachmentClaims.ts).
  if (item.type === "file" && claimed.name === `${item.name}.svg`) return true;
  return false;
}

/**
 * Upgrades pending upload refs to permanent thread-claimed attachment IDs without mutating
 * already-claimed refs or thrashing array ordering across multi-member projections.
 */
export function mergeClaimedAttachments(
  existing: readonly RoomMessageAttachment[],
  environmentId: EnvironmentId,
  claimed: readonly ChatAttachment[],
  keepPending = false,
): readonly RoomMessageAttachment[] {
  if (claimed.length === 0 || existing.length === 0) return existing;
  const usedIndices = new Set<number>();
  let changed = false;
  const next = existing.map((item) => {
    const existingPermanent = item.uploads.find(
      (upload) =>
        upload.environmentId === environmentId && !isPendingRoomAttachmentId(upload.attachmentId),
    );
    if (existingPermanent) return item;

    const claimedIndex = claimed.findIndex(
      (candidate, index) =>
        !usedIndices.has(index) &&
        !isPendingRoomAttachmentId(candidate.id) &&
        claimedAttachmentMatchesRoomItem(item, candidate),
    );
    if (claimedIndex < 0) return item;
    usedIndices.add(claimedIndex);
    const matched = claimed[claimedIndex]!;

    changed = true;
    const nextUploads: RoomUploadedAttachmentRef[] = [];
    let replaced = false;
    for (const upload of item.uploads) {
      if (upload.environmentId === environmentId) {
        if (keepPending) nextUploads.push(upload);
        if (!replaced) {
          nextUploads.push({ environmentId, attachmentId: matched.id });
          replaced = true;
        }
      } else {
        nextUploads.push(upload);
      }
    }
    if (!replaced) {
      nextUploads.push({ environmentId, attachmentId: matched.id });
    }
    return {
      ...item,
      uploads: nextUploads,
    };
  });
  return changed ? next : existing;
}

function reconcileRoomThreads(
  roomId: string,
  threads: readonly EnvironmentThread[],
  liveThreadKeys?: ReadonlySet<string>,
): void {
  if (threads.length === 0) return;
  // Cross-tab guard: before writing projection updates, pull any relay cancellation/advance saved
  // by another tab whose `storage` event has not been delivered yet.
  const currentTimeline = getSnapshot().data.messages[roomId] ?? EMPTY_TIMELINE;
  const hasRunningLocalRelay = currentTimeline.some(
    (entry) => entry.kind === "user" && entry.relay?.status === "running",
  );
  if (hasRunningLocalRelay && canUseLocalRoomsStorage()) {
    const persistedTimeline = readRoomsStorage().messages[roomId] ?? EMPTY_TIMELINE;
    const persistedById = new Map(
      persistedTimeline
        .filter((entry): entry is RoomUserMessage => entry.kind === "user")
        .map((entry) => [entry.id, entry] as const),
    );
    const diverged = currentTimeline.some((entry) => {
      if (entry.kind !== "user" || entry.relay?.status !== "running") return false;
      const persisted = persistedById.get(entry.id);
      if (!persisted?.relay) return false;
      return (
        persisted.relay.status !== entry.relay.status ||
        persisted.relay.currentStepIndex !== entry.relay.currentStepIndex ||
        runningRelayStep(persisted)?.deliveryCommandId !==
          runningRelayStep(entry)?.deliveryCommandId
      );
    });
    if (diverged) {
      syncSnapshotFromStorage();
    }
  }
  const completedEmptyRunKeys = new Set<string>();
  for (const { environmentId, projection } of threads) {
    const assistantRunIds = new Set<string>();
    const streamingRunIds = new Set<string>();
    const textByMessage = new Map(projection.messages.map((msg) => [msg.id, msg.text]));
    for (const item of projection.turnItems) {
      if (item.type !== "assistant_message" || item.runId === null) continue;
      if (item.streaming) {
        streamingRunIds.add(item.runId);
      }
      const text = item.textOmitted ? (textByMessage.get(item.messageId) ?? "") : item.text;
      if (text.trim().length > 0) {
        assistantRunIds.add(item.runId);
      }
    }
    for (const run of projection.runs) {
      if (
        run.status === "completed" &&
        !streamingRunIds.has(run.id) &&
        !assistantRunIds.has(run.id)
      ) {
        completedEmptyRunKeys.add(`${environmentId}:${projection.thread.id}:${run.id}`);
      }
    }
  }
  updateTimeline(roomId, (timeline) => {
    type MatchedDelivery = { user: RoomUserMessage; delivery: RoomDeliveryRecord };
    type Run = EnvironmentThread["projection"]["runs"][number];
    const deliveries = new Map<string, MatchedDelivery>();
    const assistants = new Map<string, RoomAssistantMessage>();
    for (const message of timeline) {
      if (message.kind === "user") {
        for (const delivery of message.deliveries) {
          deliveries.set(delivery.messageId, { user: message, delivery });
        }
      } else {
        assistants.set(message.id, message);
      }
    }

    let durable = false;
    const updatedDeliveries = new Map<string, RoomDeliveryRecord>();
    const updatedUserAttachments = new Map<string, readonly RoomMessageAttachment[]>();
    const updatedAssistants = new Map<string, RoomAssistantMessage>();
    for (const { environmentId, projection } of threads) {
      const ref = scopeThreadRef(environmentId, projection.thread.id);
      const matches = new Map<string, MatchedDelivery & { run: Run }>();
      const latestRunByMessage = new Map<string, Run>();
      for (const run of projection.runs) {
        const match = deliveries.get(run.userMessageId);
        if (
          !match ||
          match.delivery.ref.environmentId !== ref.environmentId ||
          match.delivery.ref.threadId !== ref.threadId
        )
          continue;
        matches.set(run.id, { ...match, run });
        const previous = latestRunByMessage.get(run.userMessageId);
        if (!previous || run.ordinal > previous.ordinal)
          latestRunByMessage.set(run.userMessageId, run);
      }
      for (const [messageId, run] of latestRunByMessage) {
        const match = deliveries.get(messageId)!;
        const { delivery } = match;
        const owned = locallyOwnedExecutions.get(match.user.id);
        const dispatchedRef = owned?.locallyDispatchedMessageTargets.get(messageId);
        if (
          owned &&
          owned.roomId === roomId &&
          dispatchedRef &&
          sameScopedRef(dispatchedRef, ref)
        ) {
          owned.locallyDispatchedRunIds.add(run.id);
          if (run.status === "completed") {
            owned.locallyCompletedRunIds.add(run.id);
          }
        }
        roomDispatches.retire(delivery.commandId);
        const status = deliveryStatus(run.status);
        const error =
          status === "failed"
            ? m(msg("The thread run ended with status {status}.", { status: run.status }))
            : undefined;
        const next = transitionDelivery(delivery, status, run.id, error, {
          ...(run.startedAt === null ? {} : { startedAt: DateTime.formatIso(run.startedAt) }),
          ...(run.completedAt === null ? {} : { completedAt: DateTime.formatIso(run.completedAt) }),
        });
        if (next !== delivery) updatedDeliveries.set(delivery.commandId, next);
      }

      // Upgrade pending upload IDs to permanent thread-claimed IDs on both the user row and the
      // delivery record so previews and retries survive past the 24h pending sweep even if the
      // member is later removed from the room and its projection is no longer subscribed.
      for (const projectedMessage of projection.messages) {
        if (projectedMessage.role !== "user" || projectedMessage.attachments.length === 0) continue;
        const match = deliveries.get(projectedMessage.id);
        if (
          !match ||
          match.delivery.ref.environmentId !== ref.environmentId ||
          match.delivery.ref.threadId !== ref.threadId
        ) {
          continue;
        }
        if (match.user.attachments?.length) {
          const base = updatedUserAttachments.get(match.user.id) ?? match.user.attachments;
          const merged = mergeClaimedAttachments(
            base,
            environmentId,
            projectedMessage.attachments,
            match.user.relay?.status === "running",
          );
          if (merged !== base) {
            updatedUserAttachments.set(match.user.id, merged);
            durable = true;
          }
        }
        // Upgrade this session's locked `owned.originalAttachments` strictly from its own local
        // baseline so synced attachment entries on `match.user.attachments` can never leak in.
        const owned = locallyOwnedExecutions.get(match.user.id);
        const dispatchedRef = owned?.locallyDispatchedMessageTargets.get(projectedMessage.id);
        if (
          owned &&
          !owned.cancelled &&
          owned.roomId === roomId &&
          dispatchedRef &&
          sameScopedRef(dispatchedRef, ref) &&
          owned.originalAttachments?.length
        ) {
          const mergedOwned = mergeClaimedAttachments(
            owned.originalAttachments,
            environmentId,
            projectedMessage.attachments,
            owned.relaySteps !== undefined,
          );
          if (mergedOwned !== owned.originalAttachments) {
            owned.originalAttachments = structuredClone(mergedOwned);
          }
        }
        const currentDelivery = updatedDeliveries.get(match.delivery.commandId) ?? match.delivery;
        const hasPendingDeliveryAttachment = currentDelivery.attachments?.some((att) =>
          isPendingRoomAttachmentId(att.id),
        );
        const permanentProjected = projectedMessage.attachments.filter(
          (att) => !isPendingRoomAttachmentId(att.id),
        );
        if (hasPendingDeliveryAttachment && permanentProjected.length > 0) {
          updatedDeliveries.set(currentDelivery.commandId, {
            ...currentDelivery,
            attachments: permanentProjected,
          });
          durable = true;
        }
      }

      if (matches.size === 0) continue;

      const textByMessage = new Map(
        projection.messages.map((message) => [message.id, message.text]),
      );
      const liveChunksByRunId = new Map<string, string[]>();
      const liveStreamingRunIds = new Set<string>();
      for (const item of projection.turnItems) {
        if (item.type !== "assistant_message" || item.runId === null) continue;
        const match = matches.get(item.runId);
        if (!match) continue;
        const { user, delivery, run } = match;
        const id = JSON.stringify([delivery.memberKey, item.id]);
        const previous = assistants.get(id);
        const liveText = item.textOmitted ? (textByMessage.get(item.messageId) ?? "") : item.text;
        if (item.streaming) {
          liveStreamingRunIds.add(item.runId);
        } else if (liveText.trim().length > 0) {
          let chunks = liveChunksByRunId.get(item.runId);
          if (!chunks) {
            chunks = [];
            liveChunksByRunId.set(item.runId, chunks);
          }
          chunks.push(liveText.trim());
        }
        const text = item.textOmitted
          ? (textByMessage.get(item.messageId) ?? previous?.text ?? "")
          : item.text;
        if (!text.trim()) continue;
        const streaming = item.streaming;
        if (previous?.text === text && previous.streaming === streaming) continue;
        const itemCreatedAt = DateTime.formatIso(item.startedAt ?? item.updatedAt);
        updatedAssistants.set(id, {
          id,
          kind: "assistant",
          memberKey: delivery.memberKey,
          ref: delivery.ref,
          alias: delivery.alias,
          runId: item.runId,
          sourceItemId: item.id,
          triggerUserMessageId: user.id,
          fromStandaloneThread: false,
          text,
          streaming,
          createdAt:
            previous?.createdAt ??
            (itemCreatedAt < user.createdAt ? user.createdAt : itemCreatedAt),
          modelSelection: run.modelSelection,
        });
        durable ||= !streaming || previous?.streaming === false;
      }

      // Record locally projected assistant output strictly from the live thread projection so
      // auto-continuation never consumes synced assistant messages injected for the same runId.
      for (const [runId, match] of matches) {
        const owned = locallyOwnedExecutions.get(match.user.id);
        const dispatchedRef = owned?.locallyDispatchedMessageTargets.get(match.delivery.messageId);
        if (
          !owned ||
          owned.cancelled ||
          owned.roomId !== roomId ||
          !dispatchedRef ||
          !sameScopedRef(dispatchedRef, ref)
        ) {
          continue;
        }
        if (liveStreamingRunIds.has(runId)) {
          owned.locallyStreamingRunIds.add(runId);
        } else {
          owned.locallyStreamingRunIds.delete(runId);
          const chunks = liveChunksByRunId.get(runId);
          if (chunks && chunks.length > 0) {
            owned.locallyProjectedOutputsByRunId.set(runId, chunks.join("\n\n"));
          } else if (match.run.status === "completed") {
            owned.locallyProjectedOutputsByRunId.set(runId, "");
          }
        }
      }
    }

    if (
      updatedDeliveries.size === 0 &&
      updatedAssistants.size === 0 &&
      updatedUserAttachments.size === 0
    ) {
      return { timeline, durable: false };
    }
    const nextTimeline = timeline.map((message) => {
      if (message.kind === "assistant") {
        const updated = updatedAssistants.get(message.id);
        updatedAssistants.delete(message.id);
        return updated ?? message;
      }
      const nextDeliveries = message.deliveries.map(
        (delivery) => updatedDeliveries.get(delivery.commandId) ?? delivery,
      );
      const deliveriesChanged = nextDeliveries.some(
        (delivery, index) => delivery !== message.deliveries[index],
      );
      const nextAttachments = updatedUserAttachments.get(message.id);
      if (!deliveriesChanged && nextAttachments === undefined) return message;
      return {
        ...message,
        ...(deliveriesChanged ? { deliveries: nextDeliveries } : {}),
        ...(nextAttachments !== undefined ? { attachments: nextAttachments } : {}),
      };
    });
    nextTimeline.push(...updatedAssistants.values());
    nextTimeline.sort((first, second) => first.createdAt.localeCompare(second.createdAt));
    return { timeline: nextTimeline, durable: durable || updatedDeliveries.size > 0 };
  });
  reconcileRoomRelays(roomId, liveThreadKeys, completedEmptyRunKeys);
  reconcileRoomWorkflows(roomId, liveThreadKeys, completedEmptyRunKeys);
}

function resolveRoomRouting(text: string, members: readonly RoomMember[], ownerKey: string | null) {
  const relay = parseRoomRelayChain(text, members);
  const mentions = relay
    ? {
        targetMemberKeys: [...new Set(relay.steps.map(({ memberKey }) => memberKey))],
        unknownAliases: relay.unknownAliases,
        broadcastAll: false,
        routedToDefaultOwner: false,
      }
    : parseRoomMentions(text, members, ownerKey);
  return { relay, mentions };
}

function runningRelayStep(message: RoomUserMessage) {
  const { relay } = message;
  if (relay?.status !== "running" && relay?.status !== "cancelled") return undefined;
  const step = relay.steps[relay.currentStepIndex];
  return step?.status === "running" ? step : undefined;
}

function reconcileRoomRelays(
  roomId: string,
  liveThreadKeys?: ReadonlySet<string>,
  completedEmptyRunKeys?: ReadonlySet<string>,
): void {
  const state = getSnapshot().data;
  const room = state.rooms.find(({ id }) => id === roomId);
  if (!room) return;
  const timeline = state.messages[roomId] ?? EMPTY_TIMELINE;
  for (const user of timeline) {
    if (user.kind !== "user") continue;
    const step = runningRelayStep(user);
    if (!step) continue;
    // Cross-tab guard: if another tab cancelled or advanced this relay, sync instead of overwriting.
    const persisted = getPersistedUserMessage(roomId, user.id);
    if (
      persisted?.relay &&
      (persisted.relay.status !== user.relay?.status ||
        persisted.relay.currentStepIndex !== user.relay?.currentStepIndex ||
        runningRelayStep(persisted)?.deliveryCommandId !== step.deliveryCommandId)
    ) {
      syncSnapshotFromStorage();
      return;
    }
    const stepDelivery = user.deliveries.find(
      ({ commandId }) => commandId === step.deliveryCommandId,
    );
    if (
      user.relay?.status === "running" &&
      stepDelivery?.status === "queued" &&
      stepDelivery.runId === undefined &&
      liveThreadKeys?.has(threadKey(stepDelivery.ref)) &&
      hasAuthorizedDeliveryPlan(room.id, user.id, stepDelivery)
    ) {
      void dispatchDelivery(room, user, stepDelivery);
      continue;
    }
    const owned = locallyOwnedExecutions.get(user.id);
    if (!owned || owned.cancelled || owned.roomId !== room.id || !owned.relaySteps) {
      continue;
    }

    // Decouple terminal failure settlement (no turn dispatched) from success continuation so a
    // failed locally-dispatched relay step settles cleanly to `failed` and can be retried.
    if (stepDelivery?.status === "failed") {
      if (
        stepDelivery.runId === undefined ||
        owned.locallyDispatchedRunIds.has(stepDelivery.runId)
      ) {
        const failedRelay = settleRoomRelayStep(user, []);
        if (failedRelay) {
          updateUserMessage(
            roomId,
            user.id,
            (current) => (current === user ? { ...user, relay: failedRelay } : current),
            true,
          );
        }
      }
      continue;
    }

    const runId = stepDelivery?.runId;
    const previousRunLocallyCompleted =
      stepDelivery?.status === "completed" &&
      runId !== undefined &&
      owned.locallyDispatchedRunIds.has(runId) &&
      owned.locallyCompletedRunIds.has(runId) &&
      !owned.locallyStreamingRunIds.has(runId) &&
      owned.locallyProjectedOutputsByRunId.has(runId);
    if (!previousRunLocallyCompleted) {
      continue;
    }
    const allowEmptyReply =
      completedEmptyRunKeys?.has(
        `${stepDelivery.ref.environmentId}:${stepDelivery.ref.threadId}:${runId}`,
      ) === true;
    const projectedOutput = owned.locallyProjectedOutputsByRunId.get(runId)!;
    const relay = settleRoomRelayStep(user, [], { allowEmptyReply, projectedOutput });
    if (!relay) {
      continue;
    }
    owned.relayStepOutputs.set(relay.currentStepIndex, projectedOutput);
    const nextIndex = relay.currentStepIndex + 1;
    const nextStep = relay.steps[nextIndex];
    const lockedNextStep = owned.relaySteps[nextIndex];
    const nextStepMatchesLocalPlan =
      relay.status === "running" &&
      nextStep?.status === "pending" &&
      lockedNextStep !== undefined &&
      nextStep.memberKey === lockedNextStep.memberKey &&
      sameScopedRef(nextStep.ref, lockedNextStep.ref) &&
      nextStep.instruction === lockedNextStep.instruction &&
      isLocallyOwnedMemberTargetAuthorized(owned, lockedNextStep.memberKey, lockedNextStep.ref);
    if (relay.status === "running" && nextStep?.status === "pending" && !nextStepMatchesLocalPlan) {
      continue;
    }
    const shouldContinue = nextStepMatchesLocalPlan;
    const verifiedRelay =
      shouldContinue && lockedNextStep && nextStep
        ? {
            ...relay,
            steps: relay.steps.map((entry, idx) => {
              if (idx < nextIndex) {
                const lockedSummary = owned.relayStepOutputs.get(idx);
                if (lockedSummary !== undefined) {
                  return { ...entry, summary: lockedSummary };
                }
              }
              if (idx === nextIndex) {
                return {
                  ...entry,
                  memberKey: lockedNextStep.memberKey,
                  ref: lockedNextStep.ref,
                  instruction: lockedNextStep.instruction,
                };
              }
              return entry;
            }),
          }
        : relay;
    const {
      replyTo: _ignoredSyncedReplyTo,
      attachments: _ignoredSyncedAttachments,
      ...userBase
    } = user;
    const trustedRelayMessage: RoomUserMessage = {
      ...userBase,
      text: owned.originalText,
      ...(owned.originalReplyTo !== undefined ? { replyTo: owned.originalReplyTo } : {}),
      ...(owned.originalAttachments !== undefined
        ? { attachments: owned.originalAttachments }
        : {}),
    };
    const nextUser = shouldContinue
      ? queueRoomRelayStep({
          room,
          message: trustedRelayMessage,
          relay: verifiedRelay,
          stepIndex: nextIndex,
          // Never pull synced timeline messages into automatic relay continuations; previous step
          // outputs are already locked in `verifiedRelay.steps` from live thread projections.
          recentMessages: [],
          queuedAt: new Date().toISOString(),
          replyStyleMode: getClientSettings().replyStyleMode,
        })
      : { ...user, relay };
    if (shouldContinue && roomsSyncWriter !== null) {
      const nextDelivery = nextUser.deliveries.at(-1);
      if (nextDelivery) {
        void commitAndDispatchSyncedUserUpdate(room, user.id, user, nextUser, [nextDelivery], {
          stepKey: `relay:${user.id}:${nextIndex}`,
        });
      }
      continue;
    }
    const saved = updateUserMessage(
      roomId,
      user.id,
      (current) => (current === user ? nextUser : current),
      shouldContinue,
    );
    if (saved.ok && shouldContinue) {
      const nextDelivery = nextUser.deliveries.at(-1);
      if (
        nextDelivery &&
        isLocallyOwnedMemberTargetAuthorized(owned, nextDelivery.memberKey, nextDelivery.ref)
      ) {
        authorizeDeliveryPlans(room, nextUser, [nextDelivery], {
          registerRun: false,
          expectedExecutionToken: owned.executionToken,
        });
        void dispatchDelivery(room, nextUser, nextDelivery);
      }
    }
  }
}

function selectLatestStepDeliveriesByMember(
  deliveries: readonly RoomDeliveryRecord[],
): readonly RoomDeliveryRecord[] {
  const byMember = new Map<string, RoomDeliveryRecord>();
  for (const delivery of deliveries) {
    const existing = byMember.get(delivery.memberKey);
    if (!existing) {
      byMember.set(delivery.memberKey, delivery);
      continue;
    }
    const attemptDiff = (delivery.attempt ?? 1) - (existing.attempt ?? 1);
    if (attemptDiff > 0) {
      byMember.set(delivery.memberKey, delivery);
      continue;
    }
    if (attemptDiff < 0) {
      continue;
    }
    const cmp = delivery.updatedAt.localeCompare(existing.updatedAt);
    if (cmp > 0 || (cmp === 0 && (existing.status === "failed" || delivery.status !== "failed"))) {
      byMember.set(delivery.memberKey, delivery);
    }
  }
  return [...byMember.values()];
}

function reconcileRoomWorkflows(
  roomId: string,
  liveThreadKeys?: ReadonlySet<string>,
  completedEmptyRunKeys?: ReadonlySet<string>,
): void {
  const state = getSnapshot().data;
  const room = state.rooms.find(({ id }) => id === roomId);
  if (!room) return;
  const timeline = state.messages[roomId] ?? EMPTY_TIMELINE;

  for (const user of timeline) {
    if (user.kind !== "user" || user.workflowRun?.status !== "running") continue;
    const workflowRun = user.workflowRun;
    const currentNode = workflowRun.nodes[workflowRun.currentNodeIndex];
    if (!currentNode) continue;

    const stepDeliveries = selectLatestStepDeliveriesByMember(
      user.deliveries.filter((delivery) =>
        matchesWorkflowStepTag(delivery.workflowStepTag, workflowRun),
      ),
    );
    if (stepDeliveries.length === 0) continue;

    // Dispatch any queued workflow step deliveries once their thread projection is live,
    // strictly gated to exact local delivery plans created by the user in this browser session.
    for (const delivery of stepDeliveries) {
      if (
        delivery.status === "queued" &&
        delivery.runId === undefined &&
        liveThreadKeys?.has(threadKey(delivery.ref)) &&
        hasAuthorizedDeliveryPlan(room.id, user.id, delivery)
      ) {
        void dispatchDelivery(room, user, delivery);
      }
    }

    const owned = locallyOwnedExecutions.get(user.id);
    if (!owned || owned.cancelled || owned.roomId !== room.id) {
      continue;
    }

    const localWorkflowRun = owned.localWorkflowRun;
    if (
      !localWorkflowRun ||
      localWorkflowRun.status !== "running" ||
      localWorkflowRun.workflowId !== workflowRun.workflowId ||
      localWorkflowRun.currentNodeIndex !== workflowRun.currentNodeIndex
    ) {
      continue;
    }
    const localCurrentNode = localWorkflowRun.nodes[localWorkflowRun.currentNodeIndex];
    if (!localCurrentNode) continue;

    const localStepDeliveries = selectLatestStepDeliveriesByMember(
      user.deliveries.filter((delivery) =>
        matchesWorkflowStepTag(delivery.workflowStepTag, localWorkflowRun),
      ),
    );
    if (localStepDeliveries.length === 0) continue;

    if (localStepDeliveries.some((delivery) => delivery.status === "failed")) {
      owned.localWorkflowRun = { ...localWorkflowRun, status: "failed" };
      updateUserMessage(
        roomId,
        user.id,
        (current) =>
          current === user && current.workflowRun?.status === "running"
            ? { ...current, workflowRun: { ...localWorkflowRun, status: "failed" } }
            : current,
        true,
      );
      continue;
    }

    if (
      !localStepDeliveries.every(
        (delivery) =>
          delivery.status === "completed" &&
          delivery.runId !== undefined &&
          owned.locallyDispatchedRunIds.has(delivery.runId) &&
          owned.locallyCompletedRunIds.has(delivery.runId) &&
          !owned.locallyStreamingRunIds.has(delivery.runId) &&
          owned.locallyProjectedOutputsByRunId.has(delivery.runId),
      )
    ) {
      continue;
    }

    if (
      owned.workflowSnapshotJson === undefined ||
      room.workflow === undefined ||
      encodeExpectedWorkflowJson(room.workflow) !== owned.workflowSnapshotJson ||
      owned.workflowNodesJson === undefined ||
      JSON.stringify(workflowRun.nodes) !== owned.workflowNodesJson
    ) {
      continue;
    }

    // Aggregate node output strictly from this session's live thread projection cache; never read
    // assistant rows from the synced timeline for auto-continuation prompts or review verdicts.
    const outputChunks: string[] = [];
    let ready = true;
    for (const delivery of localStepDeliveries) {
      const runId = delivery.runId;
      if (!runId || !owned.locallyProjectedOutputsByRunId.has(runId)) {
        ready = false;
        break;
      }
      const text = owned.locallyProjectedOutputsByRunId.get(runId)!.trim();
      const allowEmptyReply =
        completedEmptyRunKeys?.has(
          `${delivery.ref.environmentId}:${delivery.ref.threadId}:${runId}`,
        ) === true;
      if (text.length === 0 && !allowEmptyReply) {
        ready = false;
        break;
      }
      outputChunks.push(localStepDeliveries.length > 1 ? `### @${delivery.alias}\n${text}` : text);
    }
    if (!ready) continue;

    let targetModelSpec: SquadModelSpec | undefined;
    let rejectTargetEnvironmentId: EnvironmentId | undefined;
    if (localCurrentNode.kind === "review") {
      const rejectTargetKey =
        localCurrentNode.rejectTargetMemberKey ??
        localWorkflowRun.nodes[localWorkflowRun.currentNodeIndex - 1]?.memberKeys[0];
      if (rejectTargetKey) {
        const latestTargetDelivery = user.deliveries.findLast(
          (delivery) => delivery.memberKey === rejectTargetKey && delivery.modelSelection,
        );
        const targetMember = room.members.find((member) => member.key === rejectTargetKey);
        rejectTargetEnvironmentId = targetMember?.ref.environmentId;
        const liveSelection =
          latestTargetDelivery?.modelSelection ??
          (targetMember ? readLiveThreadModelSelection(targetMember.ref) : undefined);
        const targetProviders = targetMember
          ? appAtomRegistry
              .get(environmentPresentations.providersByEnvironmentAtom)
              .get(targetMember.ref.environmentId)
          : undefined;
        targetModelSpec = inferSquadModelSpecFromSelection(liveSelection, targetProviders);
      }
    }

    const nowIso = new Date().toISOString();
    // Advance strictly from this session's locked `localWorkflowRun` (never synced `user.workflowRun`).
    const action = advanceRoomWorkflowOnNodeOutput(localWorkflowRun, outputChunks.join("\n\n"), {
      ...(targetModelSpec ? { targetModelSpec } : {}),
      ...(rejectTargetEnvironmentId
        ? {
            canUseEscalatedModel: (candidate: SquadModelSpec) =>
              resolveModelSelectionForEnvironment(rejectTargetEnvironmentId, candidate, {
                allowFallback: false,
                allowScarceFallback: false,
                requireRequestedEffort: true,
              }) !== null,
          }
        : {}),
      nowIso,
      resolve: m,
    });

    const nextNode = action.state.nodes[action.state.currentNodeIndex];
    const trustedWorkflowUser = {
      id: user.id,
      ...(owned.originalAttachments !== undefined
        ? { attachments: owned.originalAttachments }
        : {}),
      ...(owned.originalReplyTo !== undefined ? { replyTo: owned.originalReplyTo } : {}),
    };
    const nextDeliveries =
      action.dispatchTargetMemberKeys.length > 0 && action.dispatchPrompt
        ? buildWorkflowDeliveries({
            room,
            user: trustedWorkflowUser,
            workflowRun: action.state,
            targetMemberKeys: action.dispatchTargetMemberKeys,
            promptText: action.dispatchPrompt,
            // Never pull synced timeline messages into automatic workflow continuations; the stage
            // prompt already embeds the original goal and live-projected outputs.
            recentMessages: [],
            queuedAt: nowIso,
            modelOverride: action.tier1EscalatedModel,
            ...(action.tier1EscalatedModel
              ? {
                  modelOverrideOptions: {
                    allowFallback: false,
                    allowScarceFallback: false,
                    requireRequestedEffort: true,
                  },
                }
              : {}),
            ...(nextNode?.kind === "race" && nextNode.raceModels
              ? { perTargetModelSpecs: nextNode.raceModels }
              : {}),
          })
        : [];

    const allNextDeliveriesAuthorized = nextDeliveries.every((delivery) =>
      isLocallyOwnedMemberTargetAuthorized(owned, delivery.memberKey, delivery.ref),
    );
    if (nextDeliveries.length > 0 && !allNextDeliveriesAuthorized) {
      continue;
    }
    const authorizedNextDeliveries = nextDeliveries;
    const nextUser: RoomUserMessage = {
      ...user,
      workflowRun: action.state,
      ...(authorizedNextDeliveries.length > 0
        ? { deliveries: [...user.deliveries, ...authorizedNextDeliveries] }
        : {}),
    };
    if (authorizedNextDeliveries.length > 0 && roomsSyncWriter !== null) {
      void commitAndDispatchSyncedUserUpdate(
        room,
        user.id,
        user,
        nextUser,
        authorizedNextDeliveries,
        {
          stepKey: `workflow:${user.id}:${action.state.currentNodeIndex}:${action.state.events.length}`,
        },
      );
      continue;
    }
    const saved = updateUserMessage(
      roomId,
      user.id,
      (current) => (current === user ? nextUser : current),
      true,
    );
    if (saved.ok) {
      owned.localWorkflowRun = structuredClone(action.state);
      if (authorizedNextDeliveries.length > 0) {
        authorizeDeliveryPlans(room, nextUser, authorizedNextDeliveries, {
          registerRun: false,
          expectedExecutionToken: owned.executionToken,
        });
        for (const delivery of authorizedNextDeliveries) {
          void dispatchDelivery(room, nextUser, delivery);
        }
      }
    }
  }
}

function scheduleRelayWatchRefresh(): void {
  if (!watchingRelays || relayRefreshScheduled) return;
  relayRefreshScheduled = true;
  queueMicrotask(() => {
    relayRefreshScheduled = false;
    const state = getSnapshot().data;
    if (roomsSyncWriter === null) settleRoomExecutions(state);
    const rooms: [string, string[]][] = [];
    for (const { id } of state.rooms) {
      const keys = new Set<string>();
      for (const message of state.messages[id] ?? EMPTY_TIMELINE) {
        if (message.kind !== "user") continue;
        if (message.relay?.status === "running") {
          const step = runningRelayStep(message);
          if (step) keys.add(threadKey(step.ref));
        }
        for (const delivery of message.deliveries) {
          if (
            delivery.status === "queued" ||
            delivery.status === "running" ||
            delivery.status === "waiting"
          ) {
            keys.add(threadKey(delivery.ref));
          }
        }
      }
      if (keys.size > 0) rooms.push([id, [...keys].sort()]);
    }
    const key = JSON.stringify(rooms);
    if (key !== appAtomRegistry.get(relayThreadKeysAtom)) {
      appAtomRegistry.set(relayThreadKeysAtom, key);
    }
  });
}

export function startRoomBackgroundWatch(): void {
  ensureRoomsStorageSync();
  if (watchingRelays) return;
  watchingRelays = true;
  // Retain only in-progress room threads when the user navigates away from Rooms.
  appAtomRegistry.subscribe(relayProjectionsAtom, (rooms) => {
    for (const { roomId, threads, liveThreadKeys } of rooms) {
      reconcileRoomThreads(roomId, threads, liveThreadKeys);
    }
  });
  scheduleRelayWatchRefresh();
}

export function subscribeRoomCompletionNotices(
  listener: (notices: readonly RoomCompletionNotice[]) => void,
): () => void {
  completionListeners.add(listener);
  return () => {
    completionListeners.delete(listener);
  };
}

export function markRoomAsRead(roomId: string): void {
  if (!canWriteWorkspaceOrg(roomsSyncWriter)) return;
  const previousSnapshot = getSnapshot();
  const useLocalStorage = canUseLocalRoomsStorage();
  const latest = useLocalStorage
    ? readRoomsStorageStrict()
    : ({ ok: true, state: previousSnapshot.data } as const);
  if (!latest.ok) return;
  const state = preserveInMemoryStreamingMessages(latest.state, previousSnapshot.data);
  const room = state.rooms.find(({ id }) => id === roomId);
  if (!room) {
    snapshot = { data: state, storageError: null };
    for (const listener of listeners) listener();
    if (roomsRosterChanged(previousSnapshot.data.rooms, state.rooms)) {
      notifyRosterListeners();
    }
    return;
  }
  const timeline = state.messages[roomId] ?? EMPTY_TIMELINE;
  const now = new Date().toISOString();
  const latestTs = latestRoomTimestamp(room, timeline);
  const watermark = latestTs > now ? latestTs : now;
  const previous = state.lastReadAtByRoom?.[roomId];
  if (previous !== undefined && previous >= watermark) return;
  // Write ONLY the isolated per-room read-watermark key: never rewrites room metadata or messages,
  // so concurrent messages from another tab cannot be overwritten and deleted rooms cannot resurrect.
  const writeResult = useLocalStorage
    ? writeRoomLastReadStorage(roomId, watermark)
    : ({ ok: true } as const);
  const refreshedRead = useLocalStorage ? readRoomsStorageStrict() : null;
  const effectiveWatermark =
    refreshedRead?.ok &&
    refreshedRead.state.lastReadAtByRoom?.[roomId] !== undefined &&
    refreshedRead.state.lastReadAtByRoom[roomId]! > watermark
      ? refreshedRead.state.lastReadAtByRoom[roomId]!
      : watermark;
  snapshot = {
    data: {
      ...state,
      lastReadAtByRoom: { ...state.lastReadAtByRoom, [roomId]: effectiveWatermark },
    },
    storageError: writeResult.ok ? null : writeResult.error,
  };
  for (const listener of listeners) listener();
  if (roomsRosterChanged(previousSnapshot.data.rooms, snapshot.data.rooms)) {
    notifyRosterListeners();
  }
  if (writeResult.ok) {
    roomsSyncWriter?.updateRoomMeta({ lastReadAtByRoom: { [roomId]: effectiveWatermark } });
  }
}

export function isRoomTriggeredRun(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  runId: string | undefined,
): boolean {
  if (!runId) return false;
  const state = getSnapshot().data;
  for (const timeline of Object.values(state.messages)) {
    for (const entry of timeline) {
      if (entry.kind !== "user") continue;
      for (const delivery of entry.deliveries) {
        if (
          delivery.runId === runId &&
          delivery.ref.environmentId === environmentId &&
          delivery.ref.threadId === threadId
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

export function readTotalUnreadRoomCount(activeViewingRoomId?: string | null): number {
  const state = getSnapshot().data;
  let total = 0;
  for (const room of state.rooms) {
    total += deriveRoomBadgeSummary(
      state.messages[room.id] ?? EMPTY_TIMELINE,
      state.lastReadAtByRoom?.[room.id],
      room.id === activeViewingRoomId,
    ).unreadCount;
  }
  return total;
}

export function readActiveRoomId(requestedRoomId?: string | null): string | null {
  const state = getSnapshot().data;
  if (requestedRoomId && state.rooms.some(({ id }) => id === requestedRoomId)) {
    return requestedRoomId;
  }
  if (state.activeRoomId && state.rooms.some(({ id }) => id === state.activeRoomId)) {
    return state.activeRoomId;
  }
  return state.rooms[0]?.id ?? null;
}

export function useRoomsBadgeSummary(activeViewingRoomId?: string | null): {
  readonly totalUnread: number;
  readonly totalRunning: number;
  readonly byRoomId: ReadonlyMap<string, RoomBadgeSummary>;
} {
  const { data } = useSyncExternalStore(subscribe, getSnapshot, () => serverSnapshot);
  const byRoomId = new Map<string, RoomBadgeSummary>();
  let totalUnread = 0;
  let totalRunning = 0;
  for (const room of data.rooms) {
    const timeline = data.messages[room.id] ?? EMPTY_TIMELINE;
    const summary = deriveRoomBadgeSummary(
      timeline,
      data.lastReadAtByRoom?.[room.id],
      room.id === activeViewingRoomId,
    );
    byRoomId.set(room.id, summary);
    totalUnread += summary.unreadCount;
    totalRunning += summary.runningCount;
  }
  return { totalUnread, totalRunning, byRoomId };
}

function memberPhase(
  status: OrchestrationV2RunStatus | "idle",
  archived: boolean,
  online: boolean,
  shell: EnvironmentThreadShell | undefined,
): RoomMemberLiveInfo["phase"] {
  if (archived) return "archived";
  if (!online) return "offline";
  const subagentRequest = shell?.pendingSubagentRequest?.replaceAll("-", "_");
  if (shell?.hasPendingApprovals || subagentRequest === "approval") return "approval";
  if (shell?.hasPendingUserInput || subagentRequest === "user_input") return "input";
  if (shell?.blockedOnThreadWait || status === "waiting") return "waiting";
  switch (status) {
    case "preparing":
    case "queued":
    case "starting":
    case "running":
      return "running";
    default:
      return "idle";
  }
}

function isExpiredAttachmentError(cause: unknown, formattedMessage: string | undefined): boolean {
  if (isAssetAttachmentNotFoundFailure(cause)) return true;
  if (formattedMessage && /attachment not found/i.test(formattedMessage)) return true;
  return false;
}

async function dispatchDelivery(
  room: ChatRoom,
  user: RoomUserMessage,
  delivery: RoomDeliveryRecord,
  knownArchived = false,
): Promise<void> {
  const plan = getAuthorizedDeliveryPlan(room.id, user.id, delivery);
  if (!plan) {
    return;
  }
  const ref: ScopedThreadRef = {
    environmentId: plan.environmentId,
    threadId: plan.threadId,
  };
  const commandId = plan.commandId;
  const fail = (error: string) => {
    locallyAuthorizedDeliveries.delete(commandId);
    failRoomDelivery(room.id, user.id, commandId, error);
  };
  if (user.relay) {
    const persisted = getPersistedUserMessage(room.id, user.id);
    if (
      persisted?.relay &&
      (persisted.relay.status !== "running" ||
        runningRelayStep(persisted)?.deliveryCommandId !== commandId)
    ) {
      syncSnapshotFromStorage();
      return;
    }
    const state = getSnapshot().data;
    const current = state.messages[room.id]?.find(({ id }) => id === user.id);
    if (
      current?.kind !== "user" ||
      current.relay?.status !== "running" ||
      runningRelayStep(current)?.deliveryCommandId !== commandId ||
      !current.deliveries.some(
        (entry) =>
          entry.commandId === commandId && entry.status === "queued" && entry.runId === undefined,
      ) ||
      roomDispatches.has(commandId)
    ) {
      return;
    }
    const currentRoom = state.rooms.find(({ id }) => id === room.id);
    if (!currentRoom?.members.some(({ key }) => key === delivery.memberKey)) {
      fail(m(msg("This member is no longer in the room.")));
      return;
    }
  }
  if (plan.workflowStepTag) {
    if (roomDispatches.has(commandId)) {
      return;
    }
    const current = getSnapshot().data.messages[room.id]?.find(({ id }) => id === user.id);
    if (
      current?.kind !== "user" ||
      current.workflowRun?.status !== "running" ||
      !current.deliveries.some(
        (entry) =>
          entry.commandId === commandId && entry.status === "queued" && entry.runId === undefined,
      )
    ) {
      return;
    }
  }
  const shell = readThreadShell(ref);
  const projection = appAtomRegistry.get(environmentThreadDetails.threadAtom(ref))?.projection;
  const settings = shell ?? projection?.thread;
  if (settings ? settings.archivedAt !== null : knownArchived) {
    fail(m(msg("This thread is archived.")));
    return;
  }
  const connected = appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom);
  if (!connected.includes(plan.environmentId) || !settings) {
    fail(m(msg("This thread is unavailable.")));
    return;
  }
  if (!readEnvironmentScope(plan.environmentId, AuthOrchestrationOperateScope)) {
    fail(m(msg("This connection cannot change threads or projects.")));
    return;
  }
  if (
    plan.workflowStepTag &&
    isWorkflowModelBelowHighFloorForEnvironment(
      plan.environmentId,
      plan.modelSelection ?? settings.modelSelection,
    )
  ) {
    fail(m(msg("No enabled provider model available for {role}.", { role: delivery.alias })));
    return;
  }
  const effectiveModelSelection = plan.workflowStepTag
    ? (resolveWorkflowTurnModelOverrideForEnvironment(
        plan.environmentId,
        plan.modelSelection ?? settings.modelSelection,
      ) ?? plan.modelSelection)
    : plan.modelSelection;
  if (user.relay || plan.workflowStepTag) {
    roomDispatches.begin(commandId, { roomId: room.id, userMessageId: user.id });
  }
  // Consume the locally confirmed delivery plan once right before RPC dispatch so it cannot replay.
  locallyAuthorizedDeliveries.delete(commandId);
  const ownedExecution = locallyOwnedExecutions.get(plan.userMessageId);
  const trackedOwned =
    ownedExecution && ownedExecution.roomId === plan.roomId ? ownedExecution : undefined;
  if (trackedOwned) {
    trackedOwned.locallyDispatchedMessageTargets.set(plan.messageId, ref);
  }
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.startTurn,
    {
      environmentId: plan.environmentId,
      input: {
        commandId: CommandId.make(commandId),
        threadId: plan.threadId,
        message: {
          messageId: MessageId.make(plan.messageId),
          role: "user",
          attachments: [...(plan.attachments ?? [])],
          text: plan.prompt,
        },
        createdAt: user.createdAt,
        ...(effectiveModelSelection ? { modelSelection: effectiveModelSelection } : {}),
        ...(plan.freshContext ? { freshContext: true } : {}),
        runtimeMode: settings.runtimeMode,
        interactionMode: settings.interactionMode,
        dispatchMode: "queue",
      },
    },
    { reportFailure: false },
  );
  if (result._tag === "Success" && trackedOwned) {
    const returnedRunId =
      typeof result.value === "object" &&
      result.value !== null &&
      "runId" in result.value &&
      typeof (result.value as { readonly runId?: unknown }).runId === "string"
        ? (result.value as { readonly runId: string }).runId
        : undefined;
    if (returnedRunId) {
      trackedOwned.locallyDispatchedRunIds.add(returnedRunId);
    }
  }
  const thread = appAtomRegistry.get(environmentThreadDetails.threadAtom(ref));
  if (thread) reconcileRoomThreads(room.id, [thread]);
  if (result._tag === "Failure") {
    trackedOwned?.locallyDispatchedMessageTargets.delete(plan.messageId);
    const failureCause = squashAtomCommandFailure(result);
    const message = thrownErrorMessage(failureCause, m) ?? undefined;
    fail(
      isExpiredAttachmentError(failureCause, message)
        ? m(msg("Attachments expired. Please re-attach the files and send again."))
        : (message ?? m(msg("Could not send to this thread."))),
    );
  }
}

export function useRoomsController(
  initialRoomId?: string,
  currentView?: "timeline" | "compare" | "office",
  standalone = false,
): RoomsControllerState & RoomRoundActions {
  const gt = useGT();
  const navigate = useNavigate();
  const { data, storageError } = useSyncExternalStore(subscribe, getSnapshot, () => serverSnapshot);
  const [searchQuery, setSearchQuery] = useState("");

  const activeRoom =
    data.rooms.find(({ id }) => id === initialRoomId) ??
    data.rooms.find(({ id }) => id === data.activeRoomId) ??
    data.rooms[0] ??
    null;
  const activeRoomId = activeRoom?.id;
  const timeline = activeRoomId ? (data.messages[activeRoomId] ?? EMPTY_TIMELINE) : EMPTY_TIMELINE;

  const connected = useConnectedEnvironmentIds();
  const threads = useQuietThreadShells(true);
  const hiddenThreadKeys = useHiddenThreadKeys();
  const projects = useProjects();
  const { matches, query: matchedQuery } = useThreadSearch(connected, searchQuery);
  const { snapshots } = useArchivedThreadSnapshots(connected);
  const permitted = useEnvironmentsWithScope(
    activeRoom?.members.map(({ ref }) => ref) ?? [],
    AuthOrchestrationOperateScope,
  );

  const subscribedKeys = new Set(activeRoom?.members.map(({ ref }) => threadKey(ref)));
  for (const message of timeline) {
    if (message.kind !== "user" || !isPendingRoomMessage(message)) continue;
    for (const delivery of message.deliveries) {
      if (
        delivery.status === "queued" ||
        delivery.status === "running" ||
        delivery.status === "waiting"
      ) {
        subscribedKeys.add(threadKey(delivery.ref));
      }
    }
  }
  const projections = useAtomValue(
    threadProjectionsAtom(JSON.stringify([...subscribedKeys].sort())),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores retained subscriptions for active room deliveries when rooms first opens
  useEffect(startRoomBackgroundWatch, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists arrivals from the independent thread subscriptions
  useEffect(() => {
    if (activeRoomId) {
      reconcileRoomThreads(
        activeRoomId,
        projections.filter((thread) => thread !== null),
      );
    }
  }, [activeRoomId, projections]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves the room opened from a direct link or browser history
  useEffect(() => {
    if (!initialRoomId) return;
    const state = getSnapshot().data;
    if (
      initialRoomId !== state.activeRoomId &&
      state.rooms.some(({ id }) => id === initialRoomId)
    ) {
      setRoomsData({ ...state, activeRoomId: initialRoomId }, "required");
    }
  }, [initialRoomId]);

  const connectedSet = new Set(connected);
  const projectTitles = new Map<string, string>();
  for (const { environmentId, snapshot: archive } of snapshots) {
    for (const project of archive.projects) {
      projectTitles.set(
        scopedProjectKey(scopeProjectRef(environmentId, project.id)),
        project.title,
      );
    }
  }
  for (const project of projects) {
    projectTitles.set(
      scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
      project.title,
    );
  }
  const shells = new Map(
    threads.map((thread) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      thread,
    ]),
  );
  const details = new Map(
    projections.flatMap((thread) =>
      thread
        ? [
            [
              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.projection.thread.id)),
              thread.projection,
            ] as const,
          ]
        : [],
    ),
  );
  const threadMetadata = new Map<string, RoomCandidateThread>();
  const selectableCandidates = new Map<string, RoomCandidateThread>();
  const liveThreadsByKey = new Map<
    string,
    { readonly key: string; readonly title: string; readonly projectKey: string | null }
  >();
  for (const { environmentId, snapshot: archive } of snapshots) {
    for (const thread of archive.threads) {
      const ref = scopeThreadRef(environmentId, thread.id);
      const key = scopedThreadKey(ref);
      liveThreadsByKey.set(key, {
        key,
        title: thread.title,
        projectKey: `${environmentId}:${thread.projectId}`,
      });
      threadMetadata.set(key, {
        key,
        ref,
        threadId: thread.id,
        environmentId,
        title: thread.title,
        projectTitle:
          projectTitles.get(scopedProjectKey(scopeProjectRef(environmentId, thread.projectId))) ??
          "",
        modelSelection: thread.modelSelection,
        status: "archived",
        archived: true,
        updatedAt: DateTime.formatIso(thread.updatedAt),
      });
    }
  }
  for (const [key, thread] of shells) {
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    const archived = thread.archivedAt !== null;
    liveThreadsByKey.set(key, {
      key,
      title: thread.title,
      projectKey: `${thread.environmentId}:${thread.projectId}`,
    });
    const entry: RoomCandidateThread = {
      key,
      ref,
      threadId: thread.id,
      environmentId: thread.environmentId,
      title: thread.title,
      projectTitle:
        projectTitles.get(
          scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)),
        ) ?? "",
      modelSelection: thread.modelSelection,
      status: archived
        ? "archived"
        : connectedSet.has(thread.environmentId)
          ? (thread.runtime?.status ?? "idle")
          : "offline",
      archived,
      updatedAt: thread.updatedAt,
    };
    threadMetadata.set(key, entry);
    if (!hiddenThreadKeys.has(threadKey(ref)) && isSelectableRoomCandidateThread(thread)) {
      selectableCandidates.set(key, entry);
    }
  }
  for (const projected of projections) {
    if (!projected) continue;
    const key = scopedThreadKey(
      scopeThreadRef(projected.environmentId, projected.projection.thread.id),
    );
    if (!liveThreadsByKey.has(key)) {
      liveThreadsByKey.set(key, {
        key,
        title: projected.projection.thread.title,
        projectKey: `${projected.environmentId}:${projected.projection.thread.projectId}`,
      });
    }
  }
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const matchedKeys = new Set(
    matchedQuery.trim().toLowerCase() === normalizedQuery
      ? matches.map((match) => scopedThreadKey(scopeThreadRef(match.environmentId, match.threadId)))
      : [],
  );
  const liveThreads = [...liveThreadsByKey.values()];
  const allCandidateThreads = [...selectableCandidates.values()].sort((first, second) =>
    second.updatedAt.localeCompare(first.updatedAt),
  );
  const candidateThreads =
    normalizedQuery.length === 0
      ? allCandidateThreads
      : allCandidateThreads.filter(
          (thread) =>
            thread.title.toLowerCase().includes(normalizedQuery) ||
            thread.projectTitle.toLowerCase().includes(normalizedQuery) ||
            matchedKeys.has(thread.key),
        );

  const activeRoomMembers = (activeRoom?.members ?? []).map((member): RoomMemberLiveInfo => {
    const shell = shells.get(member.key);
    const detail = details.get(member.key);
    const candidate = threadMetadata.get(member.key);
    const activeRunId = shell?.runtime?.activeRunId;
    const activeRun = activeRunId
      ? detail?.runs.find(({ id }) => id === activeRunId)
      : detail?.runs.findLast(
          ({ status }) =>
            status === "preparing" ||
            status === "starting" ||
            status === "running" ||
            status === "waiting",
        );
    const status =
      shell?.runtime?.status ?? activeRun?.status ?? detail?.runs.at(-1)?.status ?? "idle";
    const phase = memberPhase(
      status,
      candidate?.archived ?? detail?.thread.archivedAt != null,
      connectedSet.has(member.ref.environmentId) && (shell !== undefined || detail !== undefined),
      shell,
    );
    const activeSince =
      phase === "running"
        ? activeRun?.startedAt
          ? DateTime.formatIso(activeRun.startedAt)
          : (shell?.runtime?.activityStartedAt ??
            (shell?.latestRun?.runId === activeRunId ? shell?.latestRun?.startedAt : undefined))
        : undefined;
    const hasPermission = permitted.has(member.ref.environmentId);
    let operateBlockReason: string | undefined;
    if (phase === "archived") operateBlockReason = gt("This thread is archived.");
    else if (phase === "offline") operateBlockReason = gt("This thread is unavailable.");
    else if (!hasPermission)
      operateBlockReason = gt("This connection cannot change threads or projects.");
    const detailProject = detail?.thread.projectId;
    const detailProjectTitle = detailProject
      ? projectTitles.get(
          scopedProjectKey(scopeProjectRef(member.ref.environmentId, detailProject)),
        )
      : undefined;
    const hasSubagentApproval =
      phase === "approval" &&
      !shell?.hasPendingApprovals &&
      shell?.pendingSubagentRequest?.replaceAll("-", "_") === "approval";
    return {
      member,
      title: candidate?.title ?? detail?.thread.title ?? member.fallbackTitle,
      projectTitle:
        candidate?.projectTitle || detailProjectTitle || member.fallbackProjectTitle || "",
      modelSelection: candidate?.modelSelection ?? detail?.thread.modelSelection ?? null,
      phase,
      ...(activeSince == null ? {} : { activeSince }),
      ...(hasSubagentApproval ? { hasSubagentApproval: true } : {}),
      canOperate: operateBlockReason === undefined,
      ...(operateBlockReason === undefined ? {} : { operateBlockReason }),
    };
  });

  function navigateToRoom(roomId: string | null, replace = false) {
    const preservedView = currentView === "office" ? ({ view: "office" } as const) : {};
    const preservedStandalone =
      standalone || isLatchedStandaloneRoomsWindow() ? ({ standalone: true } as const) : {};
    void navigate({
      to: "/rooms",
      search:
        roomId === null
          ? { ...preservedStandalone, ...preservedView }
          : { ...preservedStandalone, room: roomId, ...preservedView },
      replace,
    });
  }

  function selectRoom(roomId: string) {
    if (!canWriteWorkspaceOrg(roomsSyncWriter)) {
      navigateToRoom(roomId);
      return;
    }
    const previousSnapshot = getSnapshot();
    const useLocalStorage = canUseLocalRoomsStorage();
    const latest = useLocalStorage
      ? readRoomsStorageStrict()
      : ({ ok: true, state: previousSnapshot.data } as const);
    if (!latest.ok) return;
    const state = preserveInMemoryStreamingMessages(latest.state, previousSnapshot.data);
    const room = state.rooms.find(({ id }) => id === roomId);
    if (!room) {
      snapshot = { data: state, storageError: null };
      scheduleRelayWatchRefresh();
      for (const listener of listeners) listener();
      if (roomsRosterChanged(previousSnapshot.data.rooms, state.rooms)) {
        notifyRosterListeners();
      }
      return;
    }
    const now = new Date().toISOString();
    const latestTs = latestRoomTimestamp(room, state.messages[roomId] ?? EMPTY_TIMELINE);
    const watermark = latestTs > now ? latestTs : now;
    // Write ONLY the active-room key and read-watermark key: never rewrites room entries or messages.
    if (useLocalStorage) {
      writeActiveRoomIdStorage(roomId);
      writeRoomLastReadStorage(roomId, watermark);
    }
    const refreshedSelect = useLocalStorage ? readRoomsStorageStrict() : null;
    const effectiveWatermark =
      refreshedSelect?.ok &&
      refreshedSelect.state.lastReadAtByRoom?.[roomId] !== undefined &&
      refreshedSelect.state.lastReadAtByRoom[roomId]! > watermark
        ? refreshedSelect.state.lastReadAtByRoom[roomId]!
        : watermark;
    snapshot = {
      data: {
        ...state,
        activeRoomId: roomId,
        lastReadAtByRoom: { ...state.lastReadAtByRoom, [roomId]: effectiveWatermark },
      },
      storageError: null,
    };
    scheduleRelayWatchRefresh();
    for (const listener of listeners) listener();
    if (roomsRosterChanged(previousSnapshot.data.rooms, snapshot.data.rooms)) {
      notifyRosterListeners();
    }
    roomsSyncWriter?.updateRoomMeta({
      activeRoomId: roomId,
      lastReadAtByRoom: { [roomId]: effectiveWatermark },
    });
    navigateToRoom(roomId);
  }

  async function saveRoom(input: RoomDraftInput, roomId?: string) {
    const res = await persistRoomDraft(input, roomId);
    if (!res.ok) return res;
    if (roomId === undefined) navigateToRoom(res.room.id);
    return res;
  }

  async function deleteRoom(roomId: string) {
    if (!(await deleteStoredRoom(roomId))) return false;
    const nextActiveId = getSnapshot().data.activeRoomId;
    if (activeRoomId === roomId) navigateToRoom(nextActiveId, true);
    return true;
  }

  function parseDraftMentions(text: string) {
    return resolveRoomRouting(text, activeRoom?.members ?? [], activeRoom?.defaultOwnerKey ?? null)
      .mentions;
  }

  async function sendRoomMessage(input: RoomSendInput) {
    if ((await writableWorkspaceOrgWriter(() => roomsSyncWriter)) === undefined) {
      return { ok: false, error: gt("Could not save group chat.") } as const;
    }
    const initialState = getSnapshot().data;
    const initialRoom = initialState.rooms.find(({ id }) => id === input.roomId);
    if (!initialRoom) return { ok: false, error: gt("Choose a room first.") } as const;
    const text = input.text.trim();
    const draftAttachments = input.attachments ?? [];
    if (!text && draftAttachments.length === 0) {
      return { ok: false, error: gt("Enter a message or attach a file.") } as const;
    }
    const routeDecision = resolveRoomMessageRoutePreview({
      text,
      members: initialRoom.members,
      defaultOwnerKey: initialRoom.defaultOwnerKey,
      workflow: initialRoom.workflow,
      autoWorkflowEnabled: input.startWorkflow === true,
      racePreset: input.racePreset ?? null,
    });
    if (!routeDecision.canSend) {
      return { ok: false, error: formatRoomRouteBlockedReason(routeDecision, m) } as const;
    }

    const activeRelay =
      routeDecision.kind === "relay" ? parseRoomRelayChain(text, initialRoom.members) : null;
    const shouldStartWorkflow = routeDecision.kind === "workflow";
    const racePreset = routeDecision.kind === "race" ? routeDecision.racePreset : undefined;
    const initialWorkflowSnapshot = shouldStartWorkflow ? initialRoom.workflow : undefined;
    const initialWorkflowDigest =
      initialWorkflowSnapshot !== undefined ? JSON.stringify(initialWorkflowSnapshot) : null;

    const initialMembers = new Map(initialRoom.members.map((member) => [member.key, member]));
    const targetKeys = routeDecision.targetMemberKeys;
    const firstInitialWorkflowNode = initialWorkflowSnapshot?.nodes[0];
    const raceModelSpecs: readonly SquadModelSpec[] | undefined =
      racePreset === "standard" || racePreset === "flagship"
        ? SQUAD_RACE_PRESETS[racePreset].models
        : shouldStartWorkflow &&
            firstInitialWorkflowNode?.kind === "race" &&
            firstInitialWorkflowNode.raceModels
          ? firstInitialWorkflowNode.raceModels
          : undefined;
    const initialTargets = targetKeys
      .map((key) => initialMembers.get(key))
      .filter((member): member is RoomMember => member !== undefined);
    if (
      initialTargets.length === 0 &&
      !(shouldStartWorkflow && firstInitialWorkflowNode?.kind === "human_gate")
    ) {
      return { ok: false, error: gt("Mention a room member to send your message.") } as const;
    }

    // For model-pinned race presets (Standard / Flagship), require both distinct preset models
    // to be available rather than silently falling back both contestants to the same model.
    const resolveValidatedRacePresetModels = (
      targets: readonly RoomMember[],
    ):
      | { readonly ok: true; readonly selections: readonly (ModelSelection | null)[] }
      | { readonly ok: false; readonly error: string } => {
      if (
        (racePreset !== "standard" && racePreset !== "flagship") ||
        !raceModelSpecs ||
        raceModelSpecs.length < 2
      ) {
        return { ok: true, selections: [] };
      }
      const resolvedPresetModels: ModelSelection[] = [];
      for (let index = 0; index < targets.length; index += 1) {
        const target = targets[index]!;
        const spec = raceModelSpecs[index];
        if (!spec) continue;
        const resolved = resolveModelSelectionForEnvironment(target.ref.environmentId, spec, {
          allowFallback: false,
          allowScarceFallback: false,
        });
        if (!resolved) {
          return {
            ok: false,
            error: gt("No enabled provider model available for {role}.", {
              role: spec.displayName,
            }),
          };
        }
        resolvedPresetModels.push(resolved);
      }
      if (
        resolvedPresetModels.length >= 2 &&
        new Set(resolvedPresetModels.map((selection) => selection.model)).size < 2
      ) {
        return {
          ok: false,
          error: gt("No enabled provider model available for {role}.", {
            role: raceModelSpecs[1]?.displayName ?? racePreset,
          }),
        };
      }
      return { ok: true, selections: resolvedPresetModels };
    };

    const preUploadPresetModels = resolveValidatedRacePresetModels(initialTargets);
    if (!preUploadPresetModels.ok) {
      return preUploadPresetModels;
    }

    let uploadedByEnv: ReadonlyMap<EnvironmentId, readonly ChatAttachment[]> | undefined;
    let messageAttachments: readonly RoomMessageAttachment[] | undefined;
    let allocatedUploads: readonly RoomUploadedAttachmentRef[] = [];
    if (draftAttachments.length > 0) {
      const uploadResult = await uploadRoomAttachmentsForEnvironments(
        draftAttachments,
        initialTargets.map((member) => member.ref.environmentId),
        input.signal,
      );
      if (!uploadResult.ok) {
        return {
          ok: false,
          error: uploadResult.error,
          ...(uploadResult.aborted ? { aborted: true } : {}),
        } as const;
      }
      uploadedByEnv = uploadResult.byEnvironment;
      messageAttachments = uploadResult.messageAttachments;
      allocatedUploads = uploadResult.allocatedUploads;
    }

    // Re-read the room after the upload await. Keep the exact recipients resolved when Send was
    // clicked so a mid-upload default-host or alias reassignment never misroutes or drops uploads.
    const latestState = getSnapshot().data;
    const room = latestState.rooms.find(({ id }) => id === input.roomId);
    if (!room) {
      cleanupPendingRoomAttachments(allocatedUploads);
      return { ok: false, error: gt("This room no longer exists.") } as const;
    }
    const members = new Map(room.members.map((member) => [member.key, member]));
    const targetMembers = initialTargets.map((original) => {
      const current = members.get(original.key);
      if (
        !current ||
        current.ref.environmentId !== original.ref.environmentId ||
        current.ref.threadId !== original.ref.threadId
      ) {
        return null;
      }
      return current;
    });
    const allTargetsIntact =
      targetMembers.every((member) => member !== null) &&
      (draftAttachments.length === 0 ||
        initialTargets.every((target) => uploadedByEnv?.has(target.ref.environmentId)));
    if (!allTargetsIntact) {
      cleanupPendingRoomAttachments(allocatedUploads);
      return {
        ok: false,
        error: gt("Room members changed while uploading. Please try again."),
      } as const;
    }
    if (
      shouldStartWorkflow &&
      (room.workflow === undefined || JSON.stringify(room.workflow) !== initialWorkflowDigest)
    ) {
      cleanupPendingRoomAttachments(allocatedUploads);
      return {
        ok: false,
        error: gt("Room workflow changed while uploading. Please try again."),
      } as const;
    }
    const verifiedTargets = targetMembers.filter(
      (member): member is NonNullable<typeof member> => member !== null,
    );

    // Re-validate model-pinned race presets after any async upload await so mid-upload model
    // removals never slip through with missing or duplicated model selections.
    const postUploadPresetModels = resolveValidatedRacePresetModels(verifiedTargets);
    if (!postUploadPresetModels.ok) {
      cleanupPendingRoomAttachments(allocatedUploads);
      return postUploadPresetModels;
    }

    const createdAt = new Date().toISOString();
    const recentMessages = latestState.messages[room.id] ?? EMPTY_TIMELINE;
    const replyTo = input.replyTo ?? undefined;
    const replyStyleMode = getClientSettings().replyStyleMode;
    const workflowRun =
      shouldStartWorkflow && initialWorkflowSnapshot
        ? startRoomWorkflowRun(
            initialWorkflowSnapshot,
            text,
            createdAt,
            m,
            input.stepByStep !== undefined ? { stepByStep: input.stepByStep } : undefined,
          )
        : undefined;
    const workflowStepTag = workflowRun ? workflowStepTagFor(workflowRun) : undefined;
    const firstWorkflowNode = workflowRun?.nodes[0];
    if (shouldStartWorkflow && firstWorkflowNode?.kind !== "human_gate") {
      for (let index = 0; index < verifiedTargets.length; index += 1) {
        const member = verifiedTargets[index]!;
        const spec = raceModelSpecs?.[index];
        const explicitModel = spec
          ? resolveModelSelectionForEnvironment(member.ref.environmentId, spec)
          : null;
        const effectiveBase = explicitModel ?? readLiveThreadModelSelection(member.ref);
        if (isWorkflowModelBelowHighFloorForEnvironment(member.ref.environmentId, effectiveBase)) {
          cleanupPendingRoomAttachments(allocatedUploads);
          return {
            ok: false,
            error: gt("No enabled provider model available for {role}.", { role: member.alias }),
          } as const;
        }
      }
    }
    const messageId = randomUUID();
    const baseMessage: RoomUserMessage = {
      id: messageId,
      kind: "user",
      text,
      ...(messageAttachments && messageAttachments.length > 0
        ? { attachments: messageAttachments }
        : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(workflowRun ? { workflowRun } : {}),
      createdAt,
      targetMemberKeys: verifiedTargets.map((member) => member.key),
      broadcastAll: routeDecision.kind === "broadcast",
      routedToDefaultOwner: routeDecision.kind === "default_owner",
      deliveries:
        activeRelay || firstWorkflowNode?.kind === "human_gate"
          ? []
          : verifiedTargets.map((member, index) => {
              const deliveryAttachments = uploadedByEnv?.get(member.ref.environmentId);
              const spec = raceModelSpecs?.[index];
              const explicitModel =
                racePreset === "standard" || racePreset === "flagship"
                  ? (postUploadPresetModels.selections[index] ?? null)
                  : spec
                    ? resolveModelSelectionForEnvironment(member.ref.environmentId, spec)
                    : null;
              const resolvedModel = shouldStartWorkflow
                ? resolveWorkflowModelSelectionForMember(member, explicitModel)
                : explicitModel;
              const stepCmdId = workflowStepTag
                ? `${messageId}-${workflowStepTag}-${index}`
                : randomUUID();
              return {
                memberKey: member.key,
                ref: member.ref,
                alias: member.alias,
                commandId: stepCmdId,
                messageId: workflowStepTag ? stepCmdId : newMessageId(),
                prompt: buildRoomPromptForMember({
                  room,
                  member,
                  userText: firstWorkflowNode
                    ? // oxlint-disable-next-line t3code/no-untranslated-copy -- Internal agent workflow prompt header, not UI copy.
                      `[Workflow Stage · ${firstWorkflowNode.label}]\n${text}`
                    : text,
                  ...(messageAttachments ? { attachments: messageAttachments } : {}),
                  ...(replyTo ? { replyTo } : {}),
                  recentMessages,
                  replyStyleMode,
                }),
                ...(deliveryAttachments && deliveryAttachments.length > 0
                  ? { attachments: deliveryAttachments }
                  : {}),
                ...(resolvedModel ? { modelSelection: resolvedModel } : {}),
                ...(workflowStepTag ? { workflowStepTag } : {}),
                status: "queued",
                updatedAt: createdAt,
              };
            }),
    };
    const user = activeRelay
      ? queueRoomRelayStep({
          room,
          message: baseMessage,
          relay: {
            status: "running",
            currentStepIndex: 0,
            steps: activeRelay.steps.map((step, index) => {
              const member = verifiedTargets[index]!;
              return { ...step, alias: member.alias, ref: member.ref, status: "pending" };
            }),
          },
          stepIndex: 0,
          recentMessages,
          queuedAt: createdAt,
          replyStyleMode,
        })
      : baseMessage;
    const syncPreconditions: RoomsSyncPreconditions = {
      expectedRoomUpdatedAt: room.updatedAt,
      expectedMemberRefs: room.members.map((member) => member.key),
      ...(shouldStartWorkflow && initialWorkflowSnapshot
        ? { expectedWorkflowJson: encodeExpectedWorkflowJson(initialWorkflowSnapshot) }
        : {}),
      expectedMessageState: {
        messageId: user.id,
        expectedJson: null,
      },
    };
    const validateAuthoritativeRoom = (authoritativeRoom: ChatRoom): string | null => {
      const authoritativeMembers = new Map(
        authoritativeRoom.members.map((member) => [member.key, member]),
      );
      const authoritativeTargetsIntact = verifiedTargets.every((target) => {
        const current = authoritativeMembers.get(target.key);
        return (
          current !== undefined &&
          current.ref.environmentId === target.ref.environmentId &&
          current.ref.threadId === target.ref.threadId
        );
      });
      if (!authoritativeTargetsIntact) {
        return gt("Room members changed while uploading. Please try again.");
      }
      if (
        shouldStartWorkflow &&
        (authoritativeRoom.workflow === undefined ||
          JSON.stringify(authoritativeRoom.workflow) !== initialWorkflowDigest)
      ) {
        return gt("Room workflow changed while uploading. Please try again.");
      }
      return null;
    };
    if (roomsSyncWriter !== null) {
      if (canUseLocalRoomsStorage()) {
        const persistedCheck = readRoomsStorageStrict();
        const persistedRoom = persistedCheck.ok
          ? persistedCheck.state.rooms.find(({ id }) => id === room.id)
          : undefined;
        if (persistedRoom) {
          const validationError = validateAuthoritativeRoom(persistedRoom);
          if (validationError !== null) {
            cleanupPendingRoomAttachments(allocatedUploads);
            return { ok: false, error: validationError } as const;
          }
        }
      }
      const expectedWriter = roomsSyncWriter;
      const { committed, checkCancellation } = await commitTrackedRoom(expectedWriter, user.id, {
        room,
        messages: durableRoomTimeline([user]),
        lastReadAt: createdAt,
        setActive: true,
        messagesOnly: true,
        ...syncPreconditions,
      });
      const cancelled = checkCancellation();
      if (!committed.ok) {
        cleanupPendingRoomAttachments(allocatedUploads);
        return committed;
      }
      if (
        roomsSyncWriter !== expectedWriter ||
        cancelled ||
        !getSnapshot().data.rooms.some((entry) => entry.id === room.id)
      ) {
        cleanupPendingRoomAttachments(allocatedUploads);
        return { ok: false, error: gt("Could not save group chat.") } as const;
      }
      const accepted = verifyCommittedDeliveriesAccepted(
        committed.snapshot,
        room.id,
        user.id,
        user.deliveries,
      );
      if (!accepted) {
        applySyncedRoomsSnapshot(committed.snapshot, {
          persistLocalCache: canUseLocalRoomsStorage(),
        });
        cleanupPendingRoomAttachments(allocatedUploads);
        return { ok: false, error: gt("Could not save group chat.") } as const;
      }
      const hasCommittedLocally = (getSnapshot().data.messages[room.id] ?? EMPTY_TIMELINE).some(
        (entry) => entry.id === user.id,
      );
      if (!hasCommittedLocally) {
        updateTimeline(
          room.id,
          (timeline) => ({ timeline: [...timeline, user], durable: true }),
          true,
          undefined,
          undefined,
          { skipSyncWrite: true },
        );
      }
      authorizeDeliveryPlans(room, user, user.deliveries, { registerRun: true });
      for (const delivery of user.deliveries) {
        void dispatchDelivery(
          room,
          user,
          delivery,
          threadMetadata.get(delivery.memberKey)?.archived,
        );
      }
      return { ok: true, userMessageId: user.id } as const;
    }
    const saved = updateTimeline(
      room.id,
      (timeline) => ({ timeline: [...timeline, user], durable: true }),
      true,
      validateAuthoritativeRoom,
      syncPreconditions,
    );
    if (!saved.ok) {
      cleanupPendingRoomAttachments(allocatedUploads);
      return saved;
    }
    authorizeDeliveryPlans(room, user, user.deliveries, { registerRun: true });
    markRoomAsRead(room.id);
    // Dispatch in the background once persisted so the composer clears immediately like Grok.
    for (const delivery of user.deliveries) {
      void dispatchDelivery(room, user, delivery, threadMetadata.get(delivery.memberKey)?.archived);
    }
    return { ok: true, userMessageId: user.id } as const;
  }

  async function retryDelivery(userMessageId: string, memberKey: string, commandId?: string) {
    if ((await writableWorkspaceOrgWriter(() => roomsSyncWriter)) === undefined) return;
    const state = getSnapshot().data;
    const room = state.rooms.find(({ id }) => id === activeRoomId);
    if (!room) return;
    const user = state.messages[room.id]?.find(({ id }) => id === userMessageId);
    if (user?.kind !== "user") return;
    const relay = user.relay;
    const step = relay?.steps[relay.currentStepIndex];
    if (
      relay &&
      (relay.status !== "failed" || step?.status !== "failed" || step.memberKey !== memberKey)
    ) {
      return;
    }
    const deliveryIndex = relay
      ? user.deliveries.findIndex((entry) => entry.commandId === step?.deliveryCommandId)
      : commandId !== undefined
        ? user.deliveries.findIndex(
            (entry) => entry.commandId === commandId && entry.memberKey === memberKey,
          )
        : user.deliveries.findLastIndex(
            (entry) => entry.memberKey === memberKey && entry.status === "failed",
          );
    const delivery = user.deliveries[deliveryIndex];
    if (delivery?.status !== "failed") return;

    // If the thread already accepted the original message and its run failed, start a fresh run
    // using the thread's permanent claimed attachments so retries still work after pending expiry.
    const projection = appAtomRegistry.get(
      environmentThreadDetails.threadAtom(delivery.ref),
    )?.projection;
    const acceptedMessage = projection?.messages.find(
      (entry) => entry.role === "user" && entry.id === delivery.messageId,
    );
    const permanentAttachments =
      acceptedMessage && acceptedMessage.attachments.length > 0
        ? acceptedMessage.attachments.filter((att) => !isPendingRoomAttachmentId(att.id))
        : delivery.attachments?.filter((att) => !isPendingRoomAttachmentId(att.id));
    let retryAttachments: readonly ChatAttachment[] | undefined =
      permanentAttachments && permanentAttachments.length > 0 ? permanentAttachments : undefined;
    let updatedUserAttachments = user.attachments;
    let reuploadedPending: readonly RoomUploadedAttachmentRef[] = [];
    const needsPendingRefresh =
      !retryAttachments &&
      (delivery.attachments?.some((att) => isPendingRoomAttachmentId(att.id)) ?? false) &&
      (user.attachments?.some((att) =>
        att.uploads.some((upload) => !isPendingRoomAttachmentId(upload.attachmentId)),
      ) ??
        false);
    if (needsPendingRefresh && user.attachments) {
      const reuploaded = await reuploadClaimedRoomAttachments(
        delivery.ref.environmentId,
        user.attachments,
      );
      if (!reuploaded.ok) {
        updateUserMessage(room.id, user.id, (current) => {
          const idx = current.deliveries.findIndex(
            (entry) => entry.commandId === delivery.commandId,
          );
          if (idx < 0) return current;
          const prev = current.deliveries[idx]!;
          const failed = transitionDelivery(prev, "failed", prev.runId, reuploaded.error);
          return { ...current, deliveries: current.deliveries.with(idx, failed) };
        });
        return;
      }
      retryAttachments = reuploaded.chatAttachments;
      updatedUserAttachments = reuploaded.updatedAttachments;
      reuploadedPending = reuploaded.allocatedUploads;
    }

    const shouldStartFreshRun =
      delivery.runId !== undefined ||
      acceptedMessage !== undefined ||
      retryAttachments !== undefined;
    const nextAttempt = (delivery.attempt ?? 1) + 1;
    const nextDelivery: RoomDeliveryRecord = shouldStartFreshRun
      ? {
          ...transitionDelivery(delivery, "queued", undefined, undefined),
          commandId: randomUUID(),
          messageId: newMessageId(),
          attempt: nextAttempt,
          ...(retryAttachments && retryAttachments.length > 0
            ? { attachments: retryAttachments }
            : {}),
        }
      : {
          ...transitionDelivery(delivery, "queued", undefined, undefined),
          attempt: nextAttempt,
        };

    const nextUser: RoomUserMessage = {
      ...user,
      ...(updatedUserAttachments ? { attachments: updatedUserAttachments } : {}),
      deliveries: user.deliveries.with(deliveryIndex, nextDelivery),
      ...(user.workflowRun?.status === "failed" &&
      matchesWorkflowStepTag(nextDelivery.workflowStepTag, user.workflowRun)
        ? { workflowRun: { ...user.workflowRun, status: "running" } }
        : {}),
      ...(relay && step
        ? {
            relay: {
              ...relay,
              status: "running",
              steps: relay.steps.with(relay.currentStepIndex, {
                ...step,
                status: "running",
                deliveryCommandId: nextDelivery.commandId,
              }),
            },
          }
        : {}),
    };
    if (roomsSyncWriter !== null) {
      const expectedWriter = roomsSyncWriter;
      const { committed, checkCancellation } = await commitTrackedRoom(expectedWriter, user.id, {
        room,
        messages: durableRoomTimeline([nextUser]),
        messagesOnly: true,
        ...buildDispatchSyncPreconditions(room, nextUser, {
          messageId: user.id,
          expectedJson: encodeExpectedMessageJson(user),
        }),
      });
      const cancelled = checkCancellation();
      if (!committed.ok) {
        cleanupPendingRoomAttachments(reuploadedPending);
        return;
      }
      const latestRetryState = getSnapshot().data;
      const latestRetryUser = latestRetryState.messages[room.id]?.find(
        (entry): entry is RoomUserMessage => entry.kind === "user" && entry.id === user.id,
      );
      if (
        roomsSyncWriter !== expectedWriter ||
        cancelled ||
        !latestRetryState.rooms.some((entry) => entry.id === room.id) ||
        !latestRetryUser ||
        latestRetryUser.relay?.status === "cancelled" ||
        latestRetryUser.workflowRun?.status === "cancelled"
      ) {
        cleanupPendingRoomAttachments(reuploadedPending);
        return;
      }
      const accepted = verifyCommittedDeliveriesAccepted(committed.snapshot, room.id, user.id, [
        nextDelivery,
      ]);
      if (!accepted) {
        applySyncedRoomsSnapshot(committed.snapshot, {
          persistLocalCache: canUseLocalRoomsStorage(),
        });
        cleanupPendingRoomAttachments(reuploadedPending);
        return;
      }
      updateUserMessage(room.id, user.id, () => nextUser, true, { skipSyncWrite: true });
      authorizeDeliveryPlans(room, nextUser, [nextDelivery], { registerRun: true });
      await dispatchDelivery(room, nextUser, nextDelivery, threadMetadata.get(memberKey)?.archived);
      return;
    }
    const saved = updateUserMessage(
      room.id,
      user.id,
      (current) => (current === user ? nextUser : current),
      true,
    );
    if (!saved.ok) {
      cleanupPendingRoomAttachments(reuploadedPending);
      return;
    }
    authorizeDeliveryPlans(room, nextUser, [nextDelivery], { registerRun: true });
    await dispatchDelivery(room, nextUser, nextDelivery, threadMetadata.get(memberKey)?.archived);
  }

  function clearCancelledDeliveryDispatchMarkers(user: RoomUserMessage): void {
    for (const delivery of user.deliveries) {
      if (delivery.status === "cancelled") {
        roomDispatches.retire(delivery.commandId);
      }
    }
  }

  async function commitCancelUserMessage(
    roomId: string,
    userMessageId: string,
    transform: (user: RoomUserMessage) => RoomUserMessage,
    canRetryOnFreshUser: (user: RoomUserMessage) => boolean,
  ): Promise<RoomActionResult> {
    revokeAuthorizedDeliveriesForUser(userMessageId);
    const writer = roomsSyncWriter;
    if (!writer) {
      return updateUserMessage(roomId, userMessageId, transform, true);
    }
    const state = getSnapshot().data;
    const room = state.rooms.find((entry) => entry.id === roomId);
    if (!room) {
      return { ok: false, error: m(msg("This room no longer exists.")) };
    }
    const existing = (state.messages[roomId] ?? EMPTY_TIMELINE).find(
      (entry): entry is RoomUserMessage => entry.kind === "user" && entry.id === userMessageId,
    );
    if (!existing) {
      return { ok: true };
    }
    const cancelled = transform(existing);
    if (cancelled === existing) {
      return { ok: true };
    }
    const expectedMessageState = {
      messageId: existing.id,
      expectedJson: encodeExpectedMessageJson(existing),
    };
    const localSaved = updateUserMessage(
      roomId,
      userMessageId,
      (current) => (current === existing ? cancelled : current),
      true,
      { skipSyncWrite: true },
    );
    if (!localSaved.ok) {
      const errorTitle = m(msg("Could not save group chat."));
      toastManager.add({
        type: "error",
        title: errorTitle,
        ...(localSaved.error !== errorTitle ? { description: localSaved.error } : {}),
      });
      return localSaved;
    }
    const latestState = getSnapshot().data;
    const syncedLastReadAt = latestState.lastReadAtByRoom?.[roomId];
    const committed = await writer.commitRoom({
      room,
      messages: durableRoomTimeline([cancelled]),
      messagesOnly: true,
      ...(syncedLastReadAt !== undefined ? { lastReadAt: syncedLastReadAt } : {}),
      ...(latestState.activeRoomId === roomId ? { setActive: true } : {}),
      expectedMessageState,
      retryOnConflict(latestSnapshot) {
        const freshRoom = latestSnapshot.rooms.find((r) => r.id === roomId);
        if (!freshRoom) return null;
        const freshUser = latestSnapshot.messages[roomId]?.find(
          (entry): entry is RoomUserMessage => entry.kind === "user" && entry.id === userMessageId,
        );
        if (!freshUser || !canRetryOnFreshUser(freshUser)) return null;
        const rebased = transform(freshUser);
        if (rebased === freshUser) return null;
        return {
          room: freshRoom,
          messages: durableRoomTimeline([rebased]),
          messagesOnly: true,
          expectedMessageState: {
            messageId: freshUser.id,
            expectedJson: encodeExpectedMessageJson(freshUser),
          },
        };
      },
    });
    if (!committed.ok) {
      updateUserMessage(
        roomId,
        userMessageId,
        (current) => (current === cancelled ? existing : current),
        false,
        { skipSyncWrite: true },
      );
      const errorTitle = m(msg("Could not save group chat."));
      toastManager.add({
        type: "error",
        title: errorTitle,
        ...(committed.error !== errorTitle ? { description: committed.error } : {}),
      });
      return { ok: false, error: committed.error };
    }
    return { ok: true };
  }

  function applyCancelRelayTransform(user: RoomUserMessage): RoomUserMessage {
    const cancelled = cancelRoomRelayMessage(user);
    if (cancelled !== user) {
      clearCancelledDeliveryDispatchMarkers(cancelled);
    }
    return cancelled;
  }

  function cancelRelay(userMessageId: string): Promise<RoomActionResult> {
    if (activeRoomId === undefined) return Promise.resolve({ ok: true });
    return commitCancelUserMessage(
      activeRoomId,
      userMessageId,
      applyCancelRelayTransform,
      (freshUser) => freshUser.relay?.status === "running",
    );
  }

  function applyWorkflowTransition(
    roomId: string,
    userMessageId: string,
    buildNext: (
      room: ChatRoom,
      user: RoomUserMessage,
      timeline: readonly RoomTimelineMessage[],
    ) => {
      readonly nextUser: RoomUserMessage;
      readonly deliveriesToDispatch?: readonly RoomDeliveryRecord[];
    } | null,
  ): boolean {
    const state = getSnapshot().data;
    const room = state.rooms.find(({ id }) => id === roomId);
    if (!room) return false;
    const timeline = state.messages[roomId] ?? EMPTY_TIMELINE;
    const user = timeline.find(
      (entry): entry is RoomUserMessage => entry.kind === "user" && entry.id === userMessageId,
    );
    if (!user) return false;
    const built = buildNext(room, user, timeline);
    if (!built) return false;
    if (
      roomsSyncWriter !== null &&
      built.deliveriesToDispatch &&
      built.deliveriesToDispatch.length > 0
    ) {
      const archivedByMemberKey = new Map(
        built.deliveriesToDispatch.map((delivery) => [
          delivery.memberKey,
          threadMetadata.get(delivery.memberKey)?.archived ?? false,
        ]),
      );
      void commitAndDispatchSyncedUserUpdate(
        room,
        user.id,
        user,
        built.nextUser,
        built.deliveriesToDispatch,
        { authorize: true, archivedByMemberKey },
      );
      return true;
    }
    const saved = updateUserMessage(
      roomId,
      user.id,
      (current) => (current === user ? built.nextUser : current),
      true,
    );
    if (!saved.ok) return false;
    if (built.nextUser.workflowRun) {
      const owned = locallyOwnedExecutions.get(user.id);
      if (owned && !owned.cancelled && owned.roomId === roomId) {
        owned.localWorkflowRun = structuredClone(built.nextUser.workflowRun);
      }
    }
    if (built.deliveriesToDispatch && built.deliveriesToDispatch.length > 0) {
      authorizeDeliveryPlans(room, built.nextUser, built.deliveriesToDispatch, {
        registerRun: true,
      });
      for (const delivery of built.deliveriesToDispatch) {
        void dispatchDelivery(
          room,
          built.nextUser,
          delivery,
          threadMetadata.get(delivery.memberKey)?.archived,
        );
      }
    }
    return true;
  }

  function pauseWorkflow(userMessageId: string) {
    if (activeRoomId === undefined) return;
    updateUserMessage(
      activeRoomId,
      userMessageId,
      (user) => {
        const status = user.workflowRun?.status;
        if (
          !user.workflowRun ||
          (status !== "running" &&
            status !== "waiting_race_pick" &&
            status !== "waiting_escalation" &&
            status !== "waiting_human_gate" &&
            status !== "waiting_step_confirm")
        ) {
          return user;
        }
        const nextRun: RoomWorkflowRunState = {
          ...user.workflowRun,
          status: "paused",
          pausedFromStatus: status,
        };
        const owned = locallyOwnedExecutions.get(user.id);
        if (owned && !owned.cancelled && owned.roomId === activeRoomId && owned.localWorkflowRun) {
          owned.localWorkflowRun = {
            ...owned.localWorkflowRun,
            status: "paused",
            pausedFromStatus: status,
          };
        }
        return {
          ...user,
          workflowRun: nextRun,
        };
      },
      true,
    );
  }

  function continueWorkflowStepInRoom(roomId: string, userMessageId: string) {
    applyWorkflowTransition(roomId, userMessageId, (room, user, timeline) => {
      if (user.workflowRun?.status !== "waiting_step_confirm") return null;
      const nowIso = new Date().toISOString();
      const pendingTargets = user.workflowRun.pendingStepAdvance?.dispatchTargetMemberKeys ?? [];
      const targetMembers = pendingTargets
        .map((key) => room.members.find((member) => member.key === key))
        .filter((member): member is RoomMember => member !== undefined);
      const action = continueWorkflowAfterStepConfirm(user.workflowRun, nowIso, m, {
        canUseEscalatedModel: (candidate) =>
          targetMembers.length > 0 &&
          targetMembers.every(
            (member) =>
              resolveModelSelectionForEnvironment(member.ref.environmentId, candidate, {
                allowFallback: false,
                allowScarceFallback: false,
                requireRequestedEffort: true,
              }) !== null,
          ),
      });
      const nextNode = action.state.nodes[action.state.currentNodeIndex];
      const deliveriesToDispatch =
        action.dispatchTargetMemberKeys.length > 0 && action.dispatchPrompt
          ? buildWorkflowDeliveries({
              room,
              user,
              workflowRun: action.state,
              targetMemberKeys: action.dispatchTargetMemberKeys,
              promptText: action.dispatchPrompt,
              recentMessages: timeline,
              queuedAt: nowIso,
              modelOverride: action.tier1EscalatedModel,
              ...(action.tier1EscalatedModel
                ? {
                    modelOverrideOptions: {
                      allowFallback: false,
                      allowScarceFallback: false,
                      requireRequestedEffort: true,
                    },
                  }
                : {}),
              ...(nextNode?.kind === "race" && nextNode.raceModels
                ? { perTargetModelSpecs: nextNode.raceModels }
                : {}),
            })
          : [];
      return {
        nextUser: {
          ...user,
          workflowRun: action.state,
          ...(deliveriesToDispatch.length > 0
            ? { deliveries: [...user.deliveries, ...deliveriesToDispatch] }
            : {}),
        },
        deliveriesToDispatch,
      };
    });
  }

  function continueWorkflowStep(userMessageId: string) {
    if (activeRoomId === undefined) return;
    continueWorkflowStepInRoom(activeRoomId, userMessageId);
  }

  function setWorkflowRunStepByStepInRoom(roomId: string, userMessageId: string, enabled: boolean) {
    let shouldAutoContinue = false;
    const saved = updateUserMessage(
      roomId,
      userMessageId,
      (user) => {
        const run = user.workflowRun;
        if (!run || !isActiveWorkflowStatus(run.status)) return user;
        const currentEnabled = run.stepByStep === true;
        if (currentEnabled === enabled) return user;
        if (!enabled && run.status === "waiting_step_confirm" && run.pendingStepAdvance) {
          shouldAutoContinue = true;
        }
        const { stepByStep: _prev, ...rest } = run;
        const nextRun: RoomWorkflowRunState = enabled ? { ...rest, stepByStep: true } : rest;
        const owned = locallyOwnedExecutions.get(user.id);
        if (owned && !owned.cancelled && owned.roomId === roomId && owned.localWorkflowRun) {
          const { stepByStep: _localPrev, ...localRest } = owned.localWorkflowRun;
          owned.localWorkflowRun = enabled ? { ...localRest, stepByStep: true } : localRest;
        }
        return {
          ...user,
          workflowRun: nextRun,
        };
      },
      true,
    );
    if (saved.ok && shouldAutoContinue) {
      continueWorkflowStepInRoom(roomId, userMessageId);
    }
  }

  function setWorkflowRunStepByStep(userMessageId: string, enabled: boolean) {
    if (activeRoomId === undefined) return;
    setWorkflowRunStepByStepInRoom(activeRoomId, userMessageId, enabled);
  }

  async function updateRoomWorkflowConfig(
    roomId: string,
    updater: (workflow: RoomWorkflowDefinition | undefined) => RoomWorkflowDefinition | undefined,
  ): Promise<RoomActionResult> {
    const state = getSnapshot().data;
    const room = state.rooms.find(({ id }) => id === roomId);
    if (!room) {
      return { ok: false, error: m(msg("Room not found.")) };
    }
    const nextWorkflow = updater(room.workflow);
    const saved = await persistRoomDraft(
      {
        name: room.name,
        description: room.description,
        members: room.members,
        defaultOwnerKey: room.defaultOwnerKey,
        ...(nextWorkflow ? { workflow: nextWorkflow } : {}),
      },
      room.id,
    );
    if (!saved.ok) return saved;

    if (nextWorkflow) {
      const latestTimeline = getSnapshot().data.messages[roomId] ?? EMPTY_TIMELINE;
      const stepByStepChanged =
        (room.workflow?.stepByStepDefault === true) !== (nextWorkflow.stepByStepDefault === true);
      const escalationPolicyChanged =
        room.workflow?.escalationPolicy !== nextWorkflow.escalationPolicy;

      for (const entry of latestTimeline) {
        if (entry.kind !== "user" || !isActiveWorkflowStatus(entry.workflowRun?.status)) continue;
        if (stepByStepChanged) {
          setWorkflowRunStepByStepInRoom(roomId, entry.id, nextWorkflow.stepByStepDefault === true);
        }
        if (escalationPolicyChanged) {
          updateUserMessage(
            roomId,
            entry.id,
            (user) => {
              const run = user.workflowRun;
              if (!run || !isActiveWorkflowStatus(run.status)) return user;
              const nextPolicy = nextWorkflow.escalationPolicy ?? "hybrid";
              if (run.escalationPolicy === nextPolicy) return user;
              const nextRun: RoomWorkflowRunState = { ...run, escalationPolicy: nextPolicy };
              const owned = locallyOwnedExecutions.get(user.id);
              if (owned && !owned.cancelled && owned.roomId === roomId && owned.localWorkflowRun) {
                owned.localWorkflowRun = {
                  ...owned.localWorkflowRun,
                  escalationPolicy: nextPolicy,
                };
              }
              return { ...user, workflowRun: nextRun };
            },
            true,
          );
        }
      }
    }

    return saved;
  }

  function retryCurrentWorkflowStep(roomId: string, userMessageId: string): boolean {
    return applyWorkflowTransition(roomId, userMessageId, (room, user, timeline) => {
      const run = user.workflowRun;
      if (!run || run.status === "completed" || run.status === "cancelled") return null;

      if (run.status === "running") {
        const currentStepDeliveries = selectLatestStepDeliveriesByMember(
          user.deliveries.filter((delivery) =>
            matchesWorkflowStepTag(delivery.workflowStepTag, run),
          ),
        );
        const hasFailedOrCancelled = currentStepDeliveries.some(
          (delivery) => delivery.status === "failed" || delivery.status === "cancelled",
        );
        const hasActiveRunningMember = currentStepDeliveries.some((delivery) => {
          if (
            delivery.status !== "queued" &&
            delivery.status !== "running" &&
            delivery.status !== "waiting"
          ) {
            return false;
          }
          const runtimeStatus = readThreadShell(delivery.ref)?.runtime?.status;
          return (
            runtimeStatus === "preparing" ||
            runtimeStatus === "starting" ||
            runtimeStatus === "running" ||
            runtimeStatus === "waiting"
          );
        });
        if (currentStepDeliveries.length > 0 && !hasFailedOrCancelled && hasActiveRunningMember) {
          return null;
        }
      }

      const nowIso = new Date().toISOString();
      const action = retryCurrentWorkflowStepState(run, nowIso, m);
      if (!action) return null;
      const currentNode = action.state.nodes[action.state.currentNodeIndex];
      const deliveriesToDispatch =
        action.dispatchTargetMemberKeys.length > 0 && action.dispatchPrompt
          ? buildWorkflowDeliveries({
              room,
              user,
              workflowRun: action.state,
              targetMemberKeys: action.dispatchTargetMemberKeys,
              promptText: action.dispatchPrompt,
              recentMessages: timeline,
              queuedAt: nowIso,
              ...(currentNode?.kind === "race" && currentNode.raceModels
                ? { perTargetModelSpecs: currentNode.raceModels }
                : {}),
            })
          : [];
      return {
        nextUser: {
          ...user,
          workflowRun: action.state,
          ...(deliveriesToDispatch.length > 0
            ? { deliveries: [...user.deliveries, ...deliveriesToDispatch] }
            : {}),
        },
        deliveriesToDispatch,
      };
    });
  }

  async function setRoomWorkflowStepByStep(roomId: string, enabled: boolean) {
    const state = getSnapshot().data;
    const room = state.rooms.find(({ id }) => id === roomId);
    if (!room?.workflow) return;
    if ((room.workflow.stepByStepDefault === true) !== enabled) {
      const saved = await persistRoomDraft(
        {
          name: room.name,
          description: room.description,
          members: room.members,
          defaultOwnerKey: room.defaultOwnerKey,
          workflow: { ...room.workflow, stepByStepDefault: enabled },
        },
        room.id,
      );
      if (!saved.ok) return;
    }
    const latestTimeline = getSnapshot().data.messages[roomId] ?? EMPTY_TIMELINE;
    for (const entry of latestTimeline) {
      if (entry.kind === "user" && isActiveWorkflowStatus(entry.workflowRun?.status)) {
        setWorkflowRunStepByStepInRoom(roomId, entry.id, enabled);
      }
    }
  }

  function resumeWorkflow(userMessageId: string) {
    if (activeRoomId === undefined) return;
    const currentTimeline = getSnapshot().data.messages[activeRoomId] ?? EMPTY_TIMELINE;
    const currentUser = currentTimeline.find(
      (entry): entry is RoomUserMessage => entry.kind === "user" && entry.id === userMessageId,
    );
    if (currentUser?.workflowRun?.status === "waiting_step_confirm") {
      continueWorkflowStepInRoom(activeRoomId, userMessageId);
      return;
    }
    let restoredStatus: RoomWorkflowRunStatus | null = null;
    const resumed = updateUserMessage(
      activeRoomId,
      userMessageId,
      (user) => {
        if (user.workflowRun?.status !== "paused") return user;
        const { pausedFromStatus, ...runRest } = user.workflowRun;
        const currentNode = runRest.nodes[runRest.currentNodeIndex];
        const targetStatus: RoomWorkflowRunStatus =
          pausedFromStatus ??
          (runRest.escalationBrief !== null
            ? "waiting_escalation"
            : runRest.pendingStepAdvance != null
              ? "waiting_step_confirm"
              : currentNode?.kind === "human_gate"
                ? "waiting_human_gate"
                : "running");
        restoredStatus = targetStatus;
        const nextRun: RoomWorkflowRunState = { ...runRest, status: targetStatus };
        const owned = locallyOwnedExecutions.get(user.id);
        if (owned && !owned.cancelled && owned.roomId === activeRoomId && owned.localWorkflowRun) {
          const { pausedFromStatus: _ignoredLocalPaused, ...localRunRest } = owned.localWorkflowRun;
          owned.localWorkflowRun = { ...localRunRest, status: targetStatus };
        }
        return { ...user, workflowRun: nextRun };
      },
      true,
    );
    if (resumed.ok && restoredStatus === "running") {
      reconcileRoomWorkflows(activeRoomId);
    }
  }

  function skipWorkflowNode(userMessageId: string) {
    if (activeRoomId === undefined) return;
    applyWorkflowTransition(activeRoomId, userMessageId, (room, user, timeline) => {
      const run = user.workflowRun;
      if (!run || !isActiveWorkflowStatus(run.status)) return null;
      const nowIso = new Date().toISOString();
      const currentNode = run.nodes[run.currentNodeIndex];
      const previousOutput =
        (currentNode ? run.outputsByNodeId[currentNode.id] : undefined) ??
        Object.values(run.outputsByNodeId).at(-1) ??
        run.originalPrompt;
      const {
        pausedFromStatus: _ignoredPausedStatus,
        pendingStepAdvance: _ignoredPendingStep,
        ...runWithoutPause
      } = run;
      const nextIndex = run.currentNodeIndex + 1;
      const nextNode = run.nodes[nextIndex];
      if (!nextNode) {
        return {
          nextUser: {
            ...user,
            workflowRun: {
              ...runWithoutPause,
              status: "completed",
              currentNodeIndex: Math.max(0, run.nodes.length - 1),
              escalationBrief: null,
            },
          },
        };
      }
      if (nextNode.kind === "human_gate") {
        return {
          nextUser: {
            ...user,
            workflowRun: {
              ...runWithoutPause,
              status: "waiting_human_gate",
              currentNodeIndex: nextIndex,
              escalationBrief: null,
              events: [
                ...run.events,
                {
                  id: `evt-skip-gate-${nextNode.id}-${Date.now()}`,
                  kind: "human_gate",
                  detail: m(msg("Waiting for owner sign-off: {step}", { step: nextNode.label })),
                  at: nowIso,
                },
              ],
            },
          },
        };
      }
      const nextState: RoomWorkflowRunState = {
        ...runWithoutPause,
        status: "running",
        currentNodeIndex: nextIndex,
        escalationBrief: null,
        events: [
          ...run.events,
          {
            id: `evt-skip-${nextNode.id}-${Date.now()}`,
            kind: "handoff",
            detail: m(msg("Skipped to {step}", { step: nextNode.label })),
            at: nowIso,
          },
        ],
      };
      const promptText = [
        `[Workflow Stage · ${nextNode.label}]`,
        `Original goal:\n${run.originalPrompt}`,
        `Previous context:\n${previousOutput.trim()}`,
        "Continue this stage and summarize your deliverables for the next role.",
      ].join("\n\n");
      const deliveriesToDispatch = buildWorkflowDeliveries({
        room,
        user,
        workflowRun: nextState,
        targetMemberKeys: nextNode.memberKeys,
        promptText,
        recentMessages: timeline,
        queuedAt: nowIso,
        ...(nextNode.kind === "race" && nextNode.raceModels
          ? { perTargetModelSpecs: nextNode.raceModels }
          : {}),
      });
      return {
        nextUser: {
          ...user,
          workflowRun: nextState,
          deliveries: [...user.deliveries, ...deliveriesToDispatch],
        },
        deliveriesToDispatch,
      };
    });
  }

  function applyCancelWorkflowTransform(user: RoomUserMessage): RoomUserMessage {
    const cancelled = cancelRoomWorkflowMessage(user);
    if (cancelled !== user) {
      clearCancelledDeliveryDispatchMarkers(cancelled);
    }
    return cancelled;
  }

  function cancelWorkflow(userMessageId: string): Promise<RoomActionResult> {
    if (activeRoomId === undefined) return Promise.resolve({ ok: true });
    return commitCancelUserMessage(
      activeRoomId,
      userMessageId,
      applyCancelWorkflowTransform,
      (freshUser) => {
        const status = freshUser.workflowRun?.status;
        return (
          status !== undefined &&
          status !== "cancelled" &&
          status !== "completed" &&
          status !== "failed"
        );
      },
    );
  }

  function approveWorkflowGate(userMessageId: string) {
    if (activeRoomId === undefined) return;
    applyWorkflowTransition(activeRoomId, userMessageId, (room, user, timeline) => {
      if (user.workflowRun?.status !== "waiting_human_gate") return null;
      const nowIso = new Date().toISOString();
      const action = approveWorkflowHumanGate(user.workflowRun, nowIso, m);
      const nextNode = action.state.nodes[action.state.currentNodeIndex];
      const deliveriesToDispatch =
        action.dispatchTargetMemberKeys.length > 0 && action.dispatchPrompt
          ? buildWorkflowDeliveries({
              room,
              user,
              workflowRun: action.state,
              targetMemberKeys: action.dispatchTargetMemberKeys,
              promptText: action.dispatchPrompt,
              recentMessages: timeline,
              queuedAt: nowIso,
              ...(nextNode?.kind === "race" && nextNode.raceModels
                ? { perTargetModelSpecs: nextNode.raceModels }
                : {}),
            })
          : [];
      return {
        nextUser: {
          ...user,
          workflowRun: action.state,
          ...(deliveriesToDispatch.length > 0
            ? { deliveries: [...user.deliveries, ...deliveriesToDispatch] }
            : {}),
        },
        deliveriesToDispatch,
      };
    });
  }

  function resolveWorkflowRace(userMessageId: string, chosenSummary: string) {
    if (activeRoomId === undefined) return;
    applyWorkflowTransition(activeRoomId, userMessageId, (room, user, timeline) => {
      if (user.workflowRun?.status !== "waiting_race_pick") return null;
      const nowIso = new Date().toISOString();
      const action = resolveWorkflowRaceDecision(user.workflowRun, chosenSummary, nowIso, m);
      const nextNode = action.state.nodes[action.state.currentNodeIndex];
      const deliveriesToDispatch =
        action.dispatchTargetMemberKeys.length > 0 && action.dispatchPrompt
          ? buildWorkflowDeliveries({
              room,
              user,
              workflowRun: action.state,
              targetMemberKeys: action.dispatchTargetMemberKeys,
              promptText: action.dispatchPrompt,
              recentMessages: timeline,
              queuedAt: nowIso,
              ...(nextNode?.kind === "race" && nextNode.raceModels
                ? { perTargetModelSpecs: nextNode.raceModels }
                : {}),
            })
          : [];
      return {
        nextUser: {
          ...user,
          workflowRun: action.state,
          ...(deliveriesToDispatch.length > 0
            ? { deliveries: [...user.deliveries, ...deliveriesToDispatch] }
            : {}),
        },
        deliveriesToDispatch,
      };
    });
  }

  async function handleWorkflowEscalationAction(
    userMessageId: string,
    action: RoomWorkflowEscalationAction,
  ) {
    if (activeRoomId === undefined) return;
    if (action === "manual_takeover") {
      updateUserMessage(
        activeRoomId,
        userMessageId,
        (user) => {
          if (user.workflowRun?.status !== "waiting_escalation") return user;
          return {
            ...user,
            workflowRun: {
              ...user.workflowRun,
              status: "paused",
              pausedFromStatus: "waiting_escalation",
            },
          };
        },
        true,
      );
      return;
    }

    applyWorkflowTransition(activeRoomId, userMessageId, (room, user, timeline) => {
      const run = user.workflowRun;
      if (run?.status !== "waiting_escalation" || !run.escalationBrief) return null;
      const brief = run.escalationBrief;
      const nowIso = new Date().toISOString();
      const failedTargetKey =
        room.members.find((member) => member.key === brief.failedMemberKey)?.key ??
        room.defaultOwnerKey ??
        room.members[0]?.key;
      if (!failedTargetKey) return null;

      const targetNodeIndex = Math.max(
        0,
        run.nodes
          .slice(0, run.currentNodeIndex)
          .findLastIndex((node) => node.memberKeys.includes(failedTargetKey)),
      );

      if (action === "flagship_race") {
        const secondMember =
          room.members.find(
            (member) => member.key !== failedTargetKey && member.key !== brief.reviewerMemberKey,
          ) ?? room.members.find((member) => member.key !== failedTargetKey);
        if (!secondMember) return null;
        const firstMember = room.members.find((member) => member.key === failedTargetKey);
        if (!firstMember) return null;
        const flagshipSpecs = SQUAD_RACE_PRESETS.flagship.models;
        const firstSpec = flagshipSpecs[0];
        const secondSpec = flagshipSpecs[1];
        if (!firstSpec || !secondSpec) return null;
        const firstResolved = resolveModelSelectionForEnvironment(
          firstMember.ref.environmentId,
          firstSpec,
          { allowFallback: false, allowScarceFallback: false },
        );
        const secondResolved = resolveModelSelectionForEnvironment(
          secondMember.ref.environmentId,
          secondSpec,
          { allowFallback: false, allowScarceFallback: false },
        );
        // Never dispatch a flagship rescue race if either distinct flagship model is unavailable
        // (prevents silently racing two copies of the same fallback model).
        if (!firstResolved || !secondResolved || firstResolved.model === secondResolved.model) {
          return null;
        }
        const raceTargets = [failedTargetKey, secondMember.key];
        const raceNode = {
          id: `escalation-race-${Date.now()}`,
          kind: "race" as const,
          label: m(msg("Flagship rescue race")),
          memberKeys: raceTargets,
          raceModels: flagshipSpecs,
        };
        const nextNodes = [
          ...run.nodes.slice(0, run.currentNodeIndex),
          raceNode,
          ...run.nodes.slice(run.currentNodeIndex),
        ];
        const nextState: RoomWorkflowRunState = {
          ...run,
          status: "running",
          currentNodeIndex: run.currentNodeIndex,
          nodes: nextNodes,
          escalationBrief: null,
          events: [
            ...run.events,
            {
              id: `evt-flagship-race-${Date.now()}`,
              kind: "tier1_escalated",
              detail: m(
                msg("Launched Flagship Race rescue (GPT-6.3-Astra xhigh vs Gemini 4 Neon xhigh)"),
              ),
              at: nowIso,
            },
          ],
        };
        const deliveriesToDispatch = buildWorkflowDeliveries({
          room,
          user,
          workflowRun: nextState,
          targetMemberKeys: raceTargets,
          promptText: brief.compressedBrief,
          recentMessages: timeline,
          queuedAt: nowIso,
          perTargetModelSpecs: flagshipSpecs,
          perTargetModelOptions: { allowFallback: false, allowScarceFallback: false },
          freshContext: true,
        });
        return {
          nextUser: {
            ...user,
            workflowRun: nextState,
            deliveries: [...user.deliveries, ...deliveriesToDispatch],
          },
          deliveriesToDispatch,
        };
      }

      const rescueSpec: SquadModelSpec =
        action === "opus_rescue"
          ? {
              driverKind: "antigravity",
              model: "claude-opus-5-5",
              displayName: "Claude Opus 5.5",
              effort: "high",
            }
          : {
              driverKind: "codex",
              model: "gpt-6.2-sol",
              displayName: "GPT-6.2-Sol (max)",
              effort: "max",
              serviceTier: "default",
            };
      const failedMember = room.members.find((member) => member.key === failedTargetKey);
      if (
        !failedMember ||
        resolveModelSelectionForEnvironment(failedMember.ref.environmentId, rescueSpec, {
          allowFallback: false,
          allowScarceFallback: false,
        }) === null
      ) {
        return null;
      }

      const nextState: RoomWorkflowRunState = {
        ...run,
        status: "running",
        currentNodeIndex: targetNodeIndex,
        escalationBrief: null,
        events: [
          ...run.events,
          {
            id: `evt-rescue-${action}-${Date.now()}`,
            kind: "tier1_escalated",
            detail:
              action === "opus_rescue"
                ? m(msg("Rescuing with Claude Opus 5.5 (short brief)"))
                : m(msg("Retrying with GPT-6.2-Sol (max)")),
            at: nowIso,
          },
        ],
      };
      const deliveriesToDispatch = buildWorkflowDeliveries({
        room,
        user,
        workflowRun: nextState,
        targetMemberKeys: [failedTargetKey],
        promptText: brief.compressedBrief,
        recentMessages: timeline,
        queuedAt: nowIso,
        modelOverride: rescueSpec,
        modelOverrideOptions: { allowFallback: false, allowScarceFallback: false },
        freshContext: action === "opus_rescue",
      });
      return {
        nextUser: {
          ...user,
          workflowRun: nextState,
          deliveries: [...user.deliveries, ...deliveriesToDispatch],
        },
        deliveriesToDispatch,
      };
    });
  }

  async function synthesizeRaceRound(userMessageId: string, raceStepTag?: string) {
    if (activeRoomId === undefined) return;
    const state = getSnapshot().data;
    const room = state.rooms.find(({ id }) => id === activeRoomId);
    if (!room) return;
    const roomTimeline = state.messages[room.id] ?? EMPTY_TIMELINE;
    const user = roomTimeline.find(
      (entry): entry is RoomUserMessage => entry.kind === "user" && entry.id === userMessageId,
    );
    if (!user) return;
    const derivedRounds = deriveRaceRounds(roomTimeline);
    const round = raceStepTag
      ? derivedRounds.find(
          (candidate) =>
            candidate.userMessageId === userMessageId && candidate.raceStepTag === raceStepTag,
        )
      : derivedRounds.findLast((candidate) => candidate.userMessageId === userMessageId);
    if (!round) return;

    const entries = round.members
      .map((memberResult) => ({
        alias: memberResult.alias,
        text: memberResult.assistantMessages
          .map((message) => message.text.trim())
          .filter(Boolean)
          .join("\n\n"),
      }))
      .filter((entry) => entry.text.length > 0);
    if (entries.length === 0) return;

    const synthesisPrompt = buildRaceSynthesisPrompt({
      originalPrompt: user.text,
      entries,
    });

    if (
      user.workflowRun?.status === "waiting_race_pick" &&
      (round.raceStepTag === undefined ||
        matchesWorkflowStepTag(round.raceStepTag, user.workflowRun))
    ) {
      const nowIso = new Date().toISOString();
      const previewAction = resolveWorkflowRaceDecision(
        user.workflowRun,
        synthesisPrompt,
        nowIso,
        m,
      );
      if (previewAction.dispatchTargetMemberKeys.length > 0) {
        resolveWorkflowRace(userMessageId, synthesisPrompt);
        return;
      }
      // Next node is human_gate or end of workflow: resolve the race node and also dispatch synthesis to owner.
      resolveWorkflowRace(userMessageId, synthesisPrompt);
    }

    const owner =
      room.members.find((member) => member.key === room.defaultOwnerKey) ?? room.members[0];
    if (!owner) return;
    await sendRoomMessage({
      roomId: room.id,
      text: `@${owner.alias} ${synthesisPrompt}`,
      startWorkflow: false,
    });
  }

  function selectRaceWinner(userMessageId: string, memberKey: string | null, raceStepTag?: string) {
    if (activeRoomId === undefined) return;
    let shouldAdvanceWorkflow = false;
    let winnerSummary = "";
    const currentTimeline = getSnapshot().data.messages[activeRoomId] ?? EMPTY_TIMELINE;
    updateUserMessage(
      activeRoomId,
      userMessageId,
      (user) => {
        if (!isRoomRaceMessage(user)) return user;
        if (user.workflowRun !== undefined) {
          const groups = workflowRaceDeliveryGroups(user);
          const targetGroup = raceStepTag
            ? groups.find((group) => group.stepTag === raceStepTag)
            : groups.at(-1);
          if (!targetGroup) return user;
          const stepTag = targetGroup.stepTag;
          if (memberKey !== null) {
            if (!targetGroup.deliveries.some((delivery) => delivery.memberKey === memberKey)) {
              return user;
            }
            if (
              user.workflowRun.status === "waiting_race_pick" &&
              matchesWorkflowStepTag(stepTag, user.workflowRun)
            ) {
              const round = deriveRaceRounds(currentTimeline).find(
                (candidate) =>
                  candidate.userMessageId === userMessageId && candidate.raceStepTag === stepTag,
              );
              const winnerResult = round?.members.find((entry) => entry.memberKey === memberKey);
              const winnerText =
                winnerResult?.assistantMessages
                  .map((entry) => entry.text.trim())
                  .filter(Boolean)
                  .join("\n\n") ?? "";
              shouldAdvanceWorkflow = true;
              winnerSummary = winnerText || `Selected winner: @${winnerResult?.alias ?? memberKey}`;
            }
            if (user.winnerByRaceStepTag?.[stepTag] === memberKey) return user;
            return {
              ...user,
              winnerByRaceStepTag: {
                ...user.winnerByRaceStepTag,
                [stepTag]: memberKey,
              },
            };
          }
          if (!user.winnerByRaceStepTag || !(stepTag in user.winnerByRaceStepTag)) return user;
          const restWinners = Object.fromEntries(
            Object.entries(user.winnerByRaceStepTag).filter(([key]) => key !== stepTag),
          );
          if (Object.keys(restWinners).length === 0) {
            const { winnerByRaceStepTag: _all, ...withoutStepWinners } = user;
            return withoutStepWinners;
          }
          return { ...user, winnerByRaceStepTag: restWinners };
        }
        if (memberKey !== null) {
          return user.winnerMemberKey !== memberKey &&
            user.deliveries.some((delivery) => delivery.memberKey === memberKey)
            ? { ...user, winnerMemberKey: memberKey }
            : user;
        }
        if (user.winnerMemberKey === undefined) return user;
        const { winnerMemberKey: _winner, ...withoutWinner } = user;
        return withoutWinner;
      },
      true,
    );
    if (shouldAdvanceWorkflow) {
      resolveWorkflowRace(userMessageId, winnerSummary);
    }
  }

  function openMemberThread(ref: ScopedThreadRef) {
    if (standalone || isLatchedStandaloneRoomsWindow()) {
      const openRouteInMainWindow = window.desktopBridge?.openRouteInMainWindow;
      if (typeof openRouteInMainWindow === "function") {
        void openRouteInMainWindow({
          kind: "thread",
          environmentId: ref.environmentId,
          threadId: ref.threadId,
        }).catch(() => undefined);
      }
      return;
    }
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
  }

  const roomBadges = new Map<string, RoomBadgeSummary>();
  for (const room of data.rooms) {
    roomBadges.set(
      room.id,
      deriveRoomBadgeSummary(
        data.messages[room.id] ?? EMPTY_TIMELINE,
        data.lastReadAtByRoom?.[room.id],
        room.id === activeRoomId,
      ),
    );
  }

  return {
    rooms: data.rooms,
    activeRoom,
    activeRoomMembers,
    timeline,
    roomBadges,
    candidateThreads,
    allCandidateThreads,
    liveThreads,
    searchQuery,
    setSearchQuery,
    selectRoom: useStableCallback(selectRoom),
    createRoom: useStableCallback((input: RoomDraftInput) => saveRoom(input)),
    updateRoom: useStableCallback((roomId: string, input: RoomDraftInput) =>
      saveRoom(input, roomId),
    ),
    deleteRoom: useStableCallback(deleteRoom),
    parseDraftMentions: useStableCallback(parseDraftMentions),
    sendRoomMessage: useStableCallback(sendRoomMessage),
    retryDelivery: useStableCallback(retryDelivery),
    cancelRelay: useStableCallback(cancelRelay),
    selectRaceWinner: useStableCallback(selectRaceWinner),
    pauseWorkflow: useStableCallback(pauseWorkflow),
    resumeWorkflow: useStableCallback(resumeWorkflow),
    continueWorkflowStep: useStableCallback(continueWorkflowStep),
    setWorkflowRunStepByStep: useStableCallback(setWorkflowRunStepByStep),
    setRoomWorkflowStepByStep: useStableCallback(setRoomWorkflowStepByStep),
    updateRoomWorkflowConfig: useStableCallback(updateRoomWorkflowConfig),
    retryCurrentWorkflowStep: useStableCallback(retryCurrentWorkflowStep),
    skipWorkflowNode: useStableCallback(skipWorkflowNode),
    cancelWorkflow: useStableCallback(cancelWorkflow),
    approveWorkflowGate: useStableCallback(approveWorkflowGate),
    resolveWorkflowRace: useStableCallback(resolveWorkflowRace),
    handleWorkflowEscalationAction: useStableCallback(handleWorkflowEscalationAction),
    synthesizeRaceRound: useStableCallback(synthesizeRaceRound),
    openMemberThread: useStableCallback(openMemberThread),
    storageError,
  };
}
