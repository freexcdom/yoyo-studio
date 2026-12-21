import type {
  ChatAttachment,
  EnvironmentId,
  ModelSelection,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import type { RoomWorkflowDefinition, RoomWorkflowRunState } from "./workflowEngine";

export type RoomRacePresetId = "standard" | "flagship" | "members";

export type RoomWorkflowEscalationAction =
  | "opus_rescue"
  | "flagship_race"
  | "codex_max_retry"
  | "manual_takeover";

export type RoomMemberAccent =
  | "blue"
  | "emerald"
  | "violet"
  | "amber"
  | "rose"
  | "cyan"
  | "indigo"
  | "orange";

export interface RoomMember {
  /** Stable member key = scopedThreadKey(ref) */
  readonly key: string;
  readonly ref: ScopedThreadRef;
  /** Short @mention alias, unique within a room (e.g. "产品", "总控", "测试") */
  readonly alias: string;
  /** Cached display label if thread shell is archived or temporarily unloaded */
  readonly fallbackTitle: string;
  readonly fallbackProjectTitle?: string;
  readonly accent: RoomMemberAccent;
  /** Role charter preserved for silent onboarding and workflow stage prompts. */
  readonly charter?: string;
  readonly joinedAt: string;
}

export type DeliveryStatus =
  | "queued"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled";

export interface RoomDraftAttachment {
  readonly id: string;
  readonly type: "image" | "file";
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly file: File;
  readonly previewUrl?: string;
}

export interface RoomUploadedAttachmentRef {
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
}

export interface RoomMessageAttachment {
  readonly id: string;
  readonly type: "image" | "file";
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly uploads: readonly RoomUploadedAttachmentRef[];
}

export interface RoomReplyReference {
  readonly messageId: string;
  readonly kind: "user" | "assistant";
  readonly alias?: string;
  readonly excerpt: string;
}

export interface RoomDeliveryRecord {
  readonly memberKey: string;
  readonly ref: ScopedThreadRef;
  readonly alias: string;
  readonly commandId: string;
  readonly messageId: string;
  readonly attempt?: number;
  readonly prompt?: string;
  readonly attachments?: readonly ChatAttachment[];
  readonly modelSelection?: ModelSelection;
  readonly freshContext?: boolean;
  readonly workflowStepTag?: string;
  readonly status: DeliveryStatus;
  readonly runId?: string;
  readonly error?: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly updatedAt: string;
}

export interface RoomRelayStep {
  readonly memberKey: string;
  readonly alias: string;
  readonly ref: ScopedThreadRef;
  readonly instruction: string;
  readonly deliveryCommandId?: string;
  readonly status: "pending" | "running" | "completed" | "failed" | "cancelled";
  readonly summary?: string;
}

export interface RoomRelayState {
  readonly status: "running" | "completed" | "cancelled" | "failed";
  readonly currentStepIndex: number;
  readonly steps: readonly RoomRelayStep[];
}

export interface RoomUserMessage {
  readonly id: string;
  readonly kind: "user";
  readonly text: string;
  readonly attachments?: readonly RoomMessageAttachment[];
  readonly replyTo?: RoomReplyReference;
  readonly createdAt: string;
  /** Resolved recipient member keys */
  readonly targetMemberKeys: readonly string[];
  /** Whether @所有人 / @all was explicitly used */
  readonly broadcastAll: boolean;
  /** Whether routing fell back to default owner because no @mention was present */
  readonly routedToDefaultOwner: boolean;
  readonly deliveries: readonly RoomDeliveryRecord[];
  readonly winnerMemberKey?: string;
  readonly winnerByRaceStepTag?: Readonly<Record<string, string>>;
  readonly relay?: RoomRelayState;
  readonly workflowRun?: RoomWorkflowRunState;
}

export interface RoomAssistantMessage {
  readonly id: string;
  readonly kind: "assistant";
  readonly memberKey: string;
  readonly ref: ScopedThreadRef;
  readonly alias: string;
  readonly runId: string;
  readonly sourceItemId: string;
  readonly triggerUserMessageId?: string;
  readonly fromStandaloneThread: boolean;
  readonly text: string;
  readonly streaming: boolean;
  readonly createdAt: string;
  readonly modelSelection?: ModelSelection | null;
}

export type RoomTimelineMessage = RoomUserMessage | RoomAssistantMessage;

export interface RoomRaceMemberResult {
  readonly memberKey: string;
  readonly alias: string;
  readonly status: DeliveryStatus;
  readonly runId?: string;
  readonly rank: number | null;
  readonly durationMs: number | null;
  readonly assistantMessages: readonly RoomAssistantMessage[];
}

export interface RoomRaceRound {
  /** Unique key per race round: `userMessageId` for standalone races, `${userMessageId}::${raceStepTag}` for workflow race steps. */
  readonly roundKey: string;
  readonly userMessageId: string;
  readonly raceStepTag?: string;
  readonly members: readonly RoomRaceMemberResult[];
  readonly winnerMemberKey: string | null;
}

export interface ChatRoom {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly members: readonly RoomMember[];
  /** member.key of the default owner who replies when a user message contains no @mentions */
  readonly defaultOwnerKey: string | null;
  readonly workflow?: RoomWorkflowDefinition;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RoomCandidateThread {
  readonly key: string;
  readonly ref: ScopedThreadRef;
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly projectTitle: string;
  readonly modelSelection?: ModelSelection | null;
  readonly status: string;
  readonly archived: boolean;
  readonly updatedAt: string;
}

export interface RoomMemberLiveInfo {
  readonly member: RoomMember;
  readonly title: string;
  readonly projectTitle: string;
  readonly modelSelection?: ModelSelection | null;
  readonly phase: "idle" | "running" | "approval" | "input" | "waiting" | "offline" | "archived";
  readonly activeSince?: string;
  readonly hasSubagentApproval?: boolean;
  readonly canOperate: boolean;
  readonly operateBlockReason?: string;
}

export interface MentionParseResult {
  readonly targetMemberKeys: readonly string[];
  readonly unknownAliases: readonly string[];
  readonly broadcastAll: boolean;
  readonly routedToDefaultOwner: boolean;
}

export interface RoomDraftInput {
  readonly createWithId?: string;
  readonly name: string;
  readonly description: string;
  readonly members: readonly RoomMember[];
  readonly defaultOwnerKey: string | null;
  readonly workflow?: RoomWorkflowDefinition;
}

export interface RoomSendInput {
  readonly roomId: string;
  readonly text: string;
  readonly attachments?: readonly RoomDraftAttachment[];
  readonly replyTo?: RoomReplyReference | null;
  readonly signal?: AbortSignal;
  readonly startWorkflow?: boolean;
  readonly stepByStep?: boolean;
  readonly racePreset?: RoomRacePresetId;
}

export type RoomActionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

export interface RoomRoundActions {
  readonly cancelRelay: (userMessageId: string) => Promise<RoomActionResult>;
  readonly selectRaceWinner: (
    userMessageId: string,
    memberKey: string | null,
    raceStepTag?: string,
  ) => void;
  readonly pauseWorkflow?: (userMessageId: string) => void;
  readonly resumeWorkflow?: (userMessageId: string) => void;
  readonly continueWorkflowStep?: (userMessageId: string) => void;
  readonly setWorkflowRunStepByStep?: (userMessageId: string, enabled: boolean) => void;
  readonly setRoomWorkflowStepByStep?: (roomId: string, enabled: boolean) => void;
  readonly updateRoomWorkflowConfig?: (
    roomId: string,
    updater: (workflow: RoomWorkflowDefinition | undefined) => RoomWorkflowDefinition | undefined,
  ) => Promise<RoomActionResult>;
  readonly retryCurrentWorkflowStep?: (roomId: string, userMessageId: string) => boolean;
  readonly skipWorkflowNode?: (userMessageId: string) => void;
  readonly cancelWorkflow?: (userMessageId: string) => Promise<RoomActionResult>;
  readonly approveWorkflowGate?: (userMessageId: string) => void;
  readonly resolveWorkflowRace?: (userMessageId: string, chosenSummary: string) => void;
  readonly handleWorkflowEscalationAction?: (
    userMessageId: string,
    action: RoomWorkflowEscalationAction,
  ) => Promise<void>;
  readonly synthesizeRaceRound?: (userMessageId: string, raceStepTag?: string) => Promise<void>;
}

export interface RoomBadgeSummary {
  readonly unreadCount: number;
  readonly runningCount: number;
  readonly hasFailedUnread: boolean;
  readonly latestPreview?: string;
}

export interface RoomsControllerState extends Partial<RoomRoundActions> {
  readonly rooms: readonly ChatRoom[];
  readonly activeRoom: ChatRoom | null;
  readonly activeRoomMembers: readonly RoomMemberLiveInfo[];
  readonly timeline: readonly RoomTimelineMessage[];
  readonly roomBadges?: ReadonlyMap<string, RoomBadgeSummary>;
  readonly candidateThreads: readonly RoomCandidateThread[];
  readonly allCandidateThreads?: readonly RoomCandidateThread[];
  /** All known threads (including settled/archived) for live cross-surface avatar resolution. */
  readonly liveThreads?: readonly {
    readonly key: string;
    readonly title: string;
    readonly projectKey: string | null;
  }[];
  readonly searchQuery: string;
  readonly setSearchQuery: (query: string) => void;
  readonly selectRoom: (roomId: string) => void;
  readonly createRoom: (
    input: RoomDraftInput,
  ) => Promise<{ ok: true; room: ChatRoom } | { ok: false; error: string }>;
  readonly updateRoom: (
    roomId: string,
    input: RoomDraftInput,
  ) => Promise<{ ok: true; room: ChatRoom } | { ok: false; error: string }>;
  readonly deleteRoom: (roomId: string) => Promise<boolean>;
  readonly parseDraftMentions: (text: string) => MentionParseResult;
  readonly sendRoomMessage: (
    input: RoomSendInput,
  ) => Promise<
    { ok: true; userMessageId?: string } | { ok: false; error: string; aborted?: boolean }
  >;
  readonly retryDelivery: (
    userMessageId: string,
    memberKey: string,
    commandId?: string,
  ) => Promise<void>;
  readonly openMemberThread: (ref: ScopedThreadRef) => void;
  readonly storageError: string | null;
}
