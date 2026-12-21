import * as Schema from "effect/Schema";
import {
  EnvironmentId,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ChatAttachment } from "./chatAttachment.ts";
import { ScopedThreadRef } from "./environment.ts";
import { ModelSelection } from "./modelSelection.ts";

export const WORKSPACE_ORG_MAX_DEPARTMENTS = 500;
export const WORKSPACE_ORG_MAX_ROOMS = 200;
export const WORKSPACE_ORG_COMPLETED_MESSAGE_LIMIT = 200;
export const WORKSPACE_ORG_MAX_MESSAGES_PER_ROOM = 400;
export const WORKSPACE_ORG_MAX_TOMBSTONES = 2_000;
const WORKSPACE_ORG_MAX_RELAY_HOPS = 4;
export const WORKSPACE_ORG_MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;

export const WorkspaceDepartmentIconId = Schema.Literals([
  "code",
  "megaphone",
  "pen",
  "compass",
  "bot",
  "shield",
]);
export type WorkspaceDepartmentIconId = typeof WorkspaceDepartmentIconId.Type;

export const WorkspaceDepartmentColorId = Schema.Literals([
  "blue",
  "emerald",
  "violet",
  "amber",
  "rose",
  "cyan",
]);
export type WorkspaceDepartmentColorId = typeof WorkspaceDepartmentColorId.Type;

export const WorkspaceDepartment = Schema.Struct({
  id: TrimmedNonEmptyString,
  projectKey: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  icon: WorkspaceDepartmentIconId,
  color: WorkspaceDepartmentColorId,
  roomId: Schema.NullOr(Schema.String),
  threadKeys: Schema.Array(Schema.String),
  collapsed: Schema.Boolean,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type WorkspaceDepartment = typeof WorkspaceDepartment.Type;

export const WorkspaceRoomMemberAccent = Schema.Literals([
  "blue",
  "emerald",
  "violet",
  "amber",
  "rose",
  "cyan",
  "indigo",
  "orange",
]);
export type WorkspaceRoomMemberAccent = typeof WorkspaceRoomMemberAccent.Type;

export const WorkspaceSquadBudgetTier = Schema.Literals(["economy", "balanced", "flagship"]);
export type WorkspaceSquadBudgetTier = typeof WorkspaceSquadBudgetTier.Type;

export const WorkspaceWorkflowEscalationPolicy = Schema.Literals(["hybrid", "notify_only", "auto"]);
export type WorkspaceWorkflowEscalationPolicy = typeof WorkspaceWorkflowEscalationPolicy.Type;

export const WorkspaceWorkflowNodeKind = Schema.Literals([
  "race",
  "handoff",
  "review",
  "human_gate",
]);
export type WorkspaceWorkflowNodeKind = typeof WorkspaceWorkflowNodeKind.Type;

export const WorkspaceWorkflowEscalationAction = Schema.Literals([
  "opus_rescue",
  "flagship_race",
  "codex_max_retry",
  "manual_takeover",
]);
export type WorkspaceWorkflowEscalationAction = typeof WorkspaceWorkflowEscalationAction.Type;

export const WorkspaceWorkflowRunStatus = Schema.Literals([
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
export type WorkspaceWorkflowRunStatus = typeof WorkspaceWorkflowRunStatus.Type;

export const WorkspacePausableWorkflowRunStatus = Schema.Literals([
  "running",
  "waiting_race_pick",
  "waiting_escalation",
  "waiting_human_gate",
  "waiting_step_confirm",
]);
export type WorkspacePausableWorkflowRunStatus = typeof WorkspacePausableWorkflowRunStatus.Type;

export const WorkspaceWorkflowEventKind = Schema.Literals([
  "handoff",
  "tier1_escalated",
  "rejected",
  "approved",
  "race_resolved",
  "human_gate",
  "step_confirm",
]);
export type WorkspaceWorkflowEventKind = typeof WorkspaceWorkflowEventKind.Type;

export const WorkspaceSquadModelSpec = Schema.Struct({
  driverKind: Schema.Literals(["codex", "antigravity", "claudeAgent"]),
  model: Schema.String,
  displayName: Schema.String,
  effort: Schema.optionalKey(Schema.String),
  serviceTier: Schema.optionalKey(Schema.String),
});
export type WorkspaceSquadModelSpec = typeof WorkspaceSquadModelSpec.Type;

export const WorkspaceRoomWorkflowNode = Schema.Struct({
  id: Schema.String,
  kind: WorkspaceWorkflowNodeKind,
  label: Schema.String,
  memberKeys: Schema.Array(Schema.String),
  rejectTargetMemberKey: Schema.optionalKey(Schema.String),
  maxRejectRounds: Schema.optionalKey(Schema.Finite),
  raceModels: Schema.optionalKey(Schema.Array(WorkspaceSquadModelSpec)),
});
export type WorkspaceRoomWorkflowNode = typeof WorkspaceRoomWorkflowNode.Type;

export const WorkspaceRoomWorkflowDefinition = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  budgetTier: WorkspaceSquadBudgetTier,
  escalationPolicy: WorkspaceWorkflowEscalationPolicy,
  stepByStepDefault: Schema.optionalKey(Schema.Boolean),
  nodes: Schema.Array(WorkspaceRoomWorkflowNode),
});
export type WorkspaceRoomWorkflowDefinition = typeof WorkspaceRoomWorkflowDefinition.Type;

export const WorkspaceWorkflowPendingStepAdvance = Schema.Struct({
  nextNodeIndex: NonNegativeInt,
  nextNodeLabel: Schema.String,
  dispatchTargetMemberKeys: Schema.Array(Schema.String),
  dispatchPrompt: Schema.String,
  tier1EscalatedModel: Schema.NullOr(WorkspaceSquadModelSpec),
  isRejectRetry: Schema.Boolean,
  tier1EscalationNodeId: Schema.optionalKey(Schema.String),
  tier1EscalationRound: Schema.optionalKey(Schema.Int),
  tier1EscalationNote: Schema.optionalKey(Schema.String),
});
export type WorkspaceWorkflowPendingStepAdvance = typeof WorkspaceWorkflowPendingStepAdvance.Type;

export const WorkspaceWorkflowEscalationBrief = Schema.Struct({
  failedMemberKey: Schema.String,
  reviewerMemberKey: Schema.String,
  rejectRound: Schema.Finite,
  maxRejectRounds: Schema.Finite,
  compressedBrief: Schema.String,
  suggestedActions: Schema.Array(WorkspaceWorkflowEscalationAction),
});
export type WorkspaceWorkflowEscalationBrief = typeof WorkspaceWorkflowEscalationBrief.Type;

export const WorkspaceWorkflowStepEvent = Schema.Struct({
  id: Schema.String,
  kind: WorkspaceWorkflowEventKind,
  detail: Schema.String,
  at: Schema.String,
});
export type WorkspaceWorkflowStepEvent = typeof WorkspaceWorkflowStepEvent.Type;

export const WorkspaceRoomWorkflowRunState = Schema.Struct({
  workflowId: Schema.String,
  workflowName: Schema.String,
  escalationPolicy: WorkspaceWorkflowEscalationPolicy,
  status: WorkspaceWorkflowRunStatus,
  pausedFromStatus: Schema.optionalKey(WorkspacePausableWorkflowRunStatus),
  stepByStep: Schema.optionalKey(Schema.Boolean),
  pendingStepAdvance: Schema.optionalKey(Schema.NullOr(WorkspaceWorkflowPendingStepAdvance)),
  currentNodeIndex: NonNegativeInt,
  nodes: Schema.Array(WorkspaceRoomWorkflowNode),
  originalPrompt: Schema.String,
  rejectRoundsByNode: Schema.Record(Schema.String, Schema.Finite),
  tier1EscalatedNodes: Schema.Array(Schema.String),
  outputsByNodeId: Schema.Record(Schema.String, Schema.String),
  escalationBrief: Schema.NullOr(WorkspaceWorkflowEscalationBrief),
  events: Schema.Array(WorkspaceWorkflowStepEvent),
});
export type WorkspaceRoomWorkflowRunState = typeof WorkspaceRoomWorkflowRunState.Type;

export const WorkspaceRoomMember = Schema.Struct({
  key: Schema.String,
  ref: ScopedThreadRef,
  alias: Schema.String,
  fallbackTitle: Schema.String,
  fallbackProjectTitle: Schema.optionalKey(Schema.String),
  accent: WorkspaceRoomMemberAccent,
  charter: Schema.optionalKey(Schema.String),
  joinedAt: Schema.String,
});
export type WorkspaceRoomMember = typeof WorkspaceRoomMember.Type;

export const WorkspaceRoom = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: Schema.String,
  description: Schema.String,
  members: Schema.Array(WorkspaceRoomMember),
  defaultOwnerKey: Schema.NullOr(Schema.String),
  departmentId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  workflow: Schema.optionalKey(WorkspaceRoomWorkflowDefinition),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type WorkspaceRoom = typeof WorkspaceRoom.Type;

export const WorkspaceRoomUploadedAttachmentRef = Schema.Struct({
  environmentId: EnvironmentId,
  attachmentId: Schema.String,
});
export type WorkspaceRoomUploadedAttachmentRef = typeof WorkspaceRoomUploadedAttachmentRef.Type;

export const WorkspaceRoomMessageAttachment = Schema.Struct({
  id: Schema.String,
  type: Schema.Literals(["image", "file"]),
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Finite,
  uploads: Schema.Array(WorkspaceRoomUploadedAttachmentRef),
});
export type WorkspaceRoomMessageAttachment = typeof WorkspaceRoomMessageAttachment.Type;

export const WorkspaceRoomReplyReference = Schema.Struct({
  messageId: Schema.String,
  kind: Schema.Literals(["user", "assistant"]),
  alias: Schema.optionalKey(Schema.String),
  excerpt: Schema.String,
});
export type WorkspaceRoomReplyReference = typeof WorkspaceRoomReplyReference.Type;

export const WorkspaceRoomDeliveryStatus = Schema.Literals([
  "queued",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
]);
export type WorkspaceRoomDeliveryStatus = typeof WorkspaceRoomDeliveryStatus.Type;

export const WorkspaceRoomDeliveryRecord = Schema.Struct({
  memberKey: Schema.String,
  ref: ScopedThreadRef,
  alias: Schema.String,
  commandId: Schema.String,
  messageId: Schema.String,
  attempt: Schema.optionalKey(PositiveInt),
  prompt: Schema.optionalKey(Schema.String),
  attachments: Schema.optionalKey(Schema.Array(ChatAttachment)),
  modelSelection: Schema.optionalKey(ModelSelection),
  freshContext: Schema.optionalKey(Schema.Boolean),
  workflowStepTag: Schema.optionalKey(Schema.String),
  status: WorkspaceRoomDeliveryStatus,
  runId: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
  startedAt: Schema.optionalKey(Schema.String),
  completedAt: Schema.optionalKey(Schema.String),
  updatedAt: Schema.String,
});
export type WorkspaceRoomDeliveryRecord = typeof WorkspaceRoomDeliveryRecord.Type;

export const WorkspaceRoomRelayStep = Schema.Struct({
  memberKey: Schema.String,
  alias: Schema.String,
  ref: ScopedThreadRef,
  instruction: Schema.String,
  deliveryCommandId: Schema.optionalKey(Schema.String),
  status: Schema.Literals(["pending", "running", "completed", "failed", "cancelled"]),
  summary: Schema.optionalKey(Schema.String),
});
export type WorkspaceRoomRelayStep = typeof WorkspaceRoomRelayStep.Type;

export const WorkspaceRoomRelayState = Schema.Struct({
  status: Schema.Literals(["running", "completed", "cancelled", "failed"]),
  currentStepIndex: NonNegativeInt,
  steps: Schema.Array(WorkspaceRoomRelayStep).check(
    Schema.isMinLength(2),
    Schema.isMaxLength(WORKSPACE_ORG_MAX_RELAY_HOPS),
  ),
}).check(Schema.makeFilter((state) => state.currentStepIndex < state.steps.length));
export type WorkspaceRoomRelayState = typeof WorkspaceRoomRelayState.Type;

export const WorkspaceRoomUserMessage = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: Schema.Literal("user"),
  text: Schema.String,
  attachments: Schema.optionalKey(Schema.Array(WorkspaceRoomMessageAttachment)),
  replyTo: Schema.optionalKey(WorkspaceRoomReplyReference),
  createdAt: Schema.String,
  targetMemberKeys: Schema.Array(Schema.String),
  broadcastAll: Schema.Boolean,
  routedToDefaultOwner: Schema.Boolean,
  deliveries: Schema.Array(WorkspaceRoomDeliveryRecord),
  winnerMemberKey: Schema.optionalKey(Schema.String),
  winnerByRaceStepTag: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  relay: Schema.optionalKey(WorkspaceRoomRelayState),
  workflowRun: Schema.optionalKey(WorkspaceRoomWorkflowRunState),
});
export type WorkspaceRoomUserMessage = typeof WorkspaceRoomUserMessage.Type;

export const WorkspaceRoomAssistantMessage = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: Schema.Literal("assistant"),
  memberKey: Schema.String,
  ref: ScopedThreadRef,
  alias: Schema.String,
  runId: Schema.String,
  sourceItemId: Schema.String,
  triggerUserMessageId: Schema.optionalKey(Schema.String),
  fromStandaloneThread: Schema.Boolean,
  text: Schema.String,
  streaming: Schema.Boolean,
  createdAt: Schema.String,
  modelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
});
export type WorkspaceRoomAssistantMessage = typeof WorkspaceRoomAssistantMessage.Type;

export const WorkspaceRoomMessage = Schema.Union([
  WorkspaceRoomUserMessage,
  WorkspaceRoomAssistantMessage,
]);
export type WorkspaceRoomMessage = typeof WorkspaceRoomMessage.Type;

export const WorkspaceOrgSnapshot = Schema.Struct({
  revision: NonNegativeInt,
  rooms: Schema.Array(WorkspaceRoom).check(Schema.isMaxLength(WORKSPACE_ORG_MAX_ROOMS)),
  messages: Schema.Record(
    Schema.String,
    Schema.Array(WorkspaceRoomMessage).check(
      Schema.isMaxLength(WORKSPACE_ORG_MAX_MESSAGES_PER_ROOM),
    ),
  ),
  activeRoomId: Schema.NullOr(Schema.String),
  lastReadAtByRoom: Schema.Record(Schema.String, Schema.String),
  deletedRoomIds: Schema.Array(TrimmedNonEmptyString).check(
    Schema.isMaxLength(WORKSPACE_ORG_MAX_TOMBSTONES),
  ),
  departments: Schema.Array(WorkspaceDepartment).check(
    Schema.isMaxLength(WORKSPACE_ORG_MAX_DEPARTMENTS),
  ),
  deletedDepartmentIds: Schema.Array(TrimmedNonEmptyString).check(
    Schema.isMaxLength(WORKSPACE_ORG_MAX_TOMBSTONES),
  ),
});
export type WorkspaceOrgSnapshot = typeof WorkspaceOrgSnapshot.Type;

export const EMPTY_WORKSPACE_ORG_SNAPSHOT: WorkspaceOrgSnapshot = {
  revision: 0,
  rooms: [],
  messages: {},
  activeRoomId: null,
  lastReadAtByRoom: {},
  deletedRoomIds: [],
  departments: [],
  deletedDepartmentIds: [],
};

export class WorkspaceOrgError extends Schema.TaggedError<WorkspaceOrgError>()(
  "WorkspaceOrgError",
  {
    code: Schema.Literals(["validation", "conflict", "limit_exceeded", "storage"]),
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const WorkspaceOrgChangeEvent = Schema.Struct({
  revision: NonNegativeInt,
});
export type WorkspaceOrgChangeEvent = typeof WorkspaceOrgChangeEvent.Type;

export const WorkspaceOrgGetInput = Schema.Struct({});
export type WorkspaceOrgGetInput = typeof WorkspaceOrgGetInput.Type;

export const WorkspaceOrgSubscribeInput = Schema.Struct({});
export type WorkspaceOrgSubscribeInput = typeof WorkspaceOrgSubscribeInput.Type;

export const WorkspaceOrgUpsertRoomInput = Schema.Struct({
  room: WorkspaceRoom,
  messages: Schema.optionalKey(
    Schema.Array(WorkspaceRoomMessage).check(
      Schema.isMaxLength(WORKSPACE_ORG_MAX_MESSAGES_PER_ROOM),
    ),
  ),
  lastReadAt: Schema.optionalKey(Schema.String),
  setActive: Schema.optionalKey(Schema.Boolean),
  messagesOnly: Schema.optionalKey(Schema.Boolean),
  expectedRevision: Schema.optionalKey(NonNegativeInt),
  expectedRoomUpdatedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  expectedWorkflowJson: Schema.optionalKey(Schema.String),
  expectedMemberRefs: Schema.optionalKey(Schema.Array(Schema.String)),
  expectedMessageState: Schema.optionalKey(
    Schema.Struct({
      messageId: TrimmedNonEmptyString,
      expectedJson: Schema.NullOr(Schema.String),
    }),
  ),
});
export type WorkspaceOrgUpsertRoomInput = typeof WorkspaceOrgUpsertRoomInput.Type;

export const WorkspaceOrgDeleteRoomInput = Schema.Struct({
  roomId: TrimmedNonEmptyString,
  nextActiveRoomId: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type WorkspaceOrgDeleteRoomInput = typeof WorkspaceOrgDeleteRoomInput.Type;

export const WorkspaceOrgUpdateRoomMetaInput = Schema.Struct({
  activeRoomId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  lastReadAtByRoom: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
export type WorkspaceOrgUpdateRoomMetaInput = typeof WorkspaceOrgUpdateRoomMetaInput.Type;

export const WorkspaceOrgUpsertDepartmentInput = Schema.Struct({
  department: WorkspaceDepartment,
  expectedRevision: Schema.optionalKey(NonNegativeInt),
  expectedDepartmentUpdatedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type WorkspaceOrgUpsertDepartmentInput = typeof WorkspaceOrgUpsertDepartmentInput.Type;

export const WorkspaceOrgUpsertDepartmentsInput = Schema.Struct({
  expectedRevision: NonNegativeInt,
  updates: Schema.Array(
    Schema.Struct({
      department: WorkspaceDepartment,
      expectedDepartmentUpdatedAt: Schema.NullOr(Schema.String),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(WORKSPACE_ORG_MAX_DEPARTMENTS)),
});
export type WorkspaceOrgUpsertDepartmentsInput = typeof WorkspaceOrgUpsertDepartmentsInput.Type;

export const WorkspaceOrgDeleteDepartmentInput = Schema.Struct({
  departmentId: TrimmedNonEmptyString,
});
export type WorkspaceOrgDeleteDepartmentInput = typeof WorkspaceOrgDeleteDepartmentInput.Type;

export const WorkspaceOrgMergeImportInput = Schema.Struct({
  rooms: Schema.optionalKey(
    Schema.Array(WorkspaceRoom).check(Schema.isMaxLength(WORKSPACE_ORG_MAX_ROOMS)),
  ),
  messages: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Array(WorkspaceRoomMessage).check(
        Schema.isMaxLength(WORKSPACE_ORG_MAX_MESSAGES_PER_ROOM),
      ),
    ),
  ),
  activeRoomId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  lastReadAtByRoom: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  deletedRoomIds: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(WORKSPACE_ORG_MAX_TOMBSTONES)),
  ),
  departments: Schema.optionalKey(
    Schema.Array(WorkspaceDepartment).check(Schema.isMaxLength(WORKSPACE_ORG_MAX_DEPARTMENTS)),
  ),
  deletedDepartmentIds: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(WORKSPACE_ORG_MAX_TOMBSTONES)),
  ),
});
export type WorkspaceOrgMergeImportInput = typeof WorkspaceOrgMergeImportInput.Type;
