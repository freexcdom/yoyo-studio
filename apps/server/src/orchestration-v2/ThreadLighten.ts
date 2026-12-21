import {
  CommandId,
  isListedThreadLineage,
  MessageId,
  resolveProjectProviderInstanceEnabled,
  RunId,
  type LightenThreadNowReason,
  type OrchestrationV2Actor,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2CreationSource,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

import { cancelledBeforeStart } from "./RestartBackgroundNote.ts";

const AUTO_LIGHTEN_MESSAGE_ID_PREFIX = "auto-lighten:";
const AUTO_LIGHTEN_COMMAND_ID_PREFIX = "server:auto-lighten:";
const MANUAL_LIGHTEN_MESSAGE_ID_PREFIX = "manual-lighten:";
const MANUAL_LIGHTEN_COMMAND_ID_PREFIX = "server:manual-lighten:";
export const AUTO_LIGHTEN_HANDOFF_MAX_CHARS = 3_000;

const MAX_RECENT_MESSAGES = 8;
const MAX_SINGLE_MESSAGE_CHARS = 320;
const MAX_HANDOFF_RECENT_RUNS = 32;

const BUSY_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "preparing",
  "starting",
  "running",
  "queued",
  "waiting",
]);

const ACTIVE_TURN_ITEM_STATUSES: ReadonlySet<
  OrchestrationV2ThreadProjection["turnItems"][number]["status"]
> = new Set(["pending", "running", "waiting"]);

const ACTIVE_SUBAGENT_STATUSES: ReadonlySet<
  OrchestrationV2ThreadProjection["subagents"][number]["status"]
> = new Set(["pending", "running", "waiting"]);

export type ThreadLightenProjection = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "messages"
  | "turnItems"
  | "providerThreads"
  | "runtimeRequests"
  | "contextTransfers"
  | "subagents"
> & {
  readonly plans?: ReadonlyArray<Pick<OrchestrationV2PlanArtifact, "kind" | "status">> | undefined;
  readonly hasActionableProposedPlan?: boolean | undefined;
  readonly blockedOnThreadWait?: boolean | undefined;
  readonly hasUnsettledCheckpointCapture?: boolean | undefined;
  /** Pre-aggregated per-run turn item counts from `ProjectionStoreV2.getThreadRunItemCounts`. */
  readonly runItemCounts?: ReadonlyMap<RunId, number> | undefined;
  /** Optional precomputed count of items with `runId === null`, used only when `boundary === 0`. */
  readonly runlessItemCount?: number | undefined;
  /** Pre-indexed message IDs belonging to scheduled tasks so boundary & counts stay O(R). */
  readonly scheduledFreshMessageIds?: ReadonlySet<MessageId> | undefined;
};

export type ThreadAutoLightenSettings = Pick<
  ServerSettings,
  | "autoLightenLongThreads"
  | "autoLightenItemThreshold"
  | "providerInstances"
  | "projectSettingsOverrides"
>;

export interface ThreadAutoLightenCandidate {
  readonly runId: RunId;
  readonly activeContextItemCount: number;
  readonly boundaryOrdinal: number;
}

export function makeAutoLightenCommandId(threadId: ThreadId, runId: RunId): CommandId {
  return CommandId.make(`${AUTO_LIGHTEN_COMMAND_ID_PREFIX}${threadId}:${runId}`);
}

export function makeAutoLightenMessageId(threadId: ThreadId, runId: RunId): MessageId {
  return MessageId.make(`${AUTO_LIGHTEN_MESSAGE_ID_PREFIX}${threadId}:${runId}`);
}

const MANUAL_LIGHTEN_ATTEMPT_MARKER = ":attempt:";

export function makeManualLightenCommandId(
  threadId: ThreadId,
  runId: RunId,
  attemptNonce?: string,
): CommandId {
  return CommandId.make(
    attemptNonce
      ? `${MANUAL_LIGHTEN_COMMAND_ID_PREFIX}${threadId}:${runId}${MANUAL_LIGHTEN_ATTEMPT_MARKER}${attemptNonce}`
      : `${MANUAL_LIGHTEN_COMMAND_ID_PREFIX}${threadId}:${runId}`,
  );
}

export function makeManualLightenMessageId(
  threadId: ThreadId,
  runId: RunId,
  attemptNonce?: string,
): MessageId {
  return MessageId.make(
    attemptNonce
      ? `${MANUAL_LIGHTEN_MESSAGE_ID_PREFIX}${threadId}:${runId}${MANUAL_LIGHTEN_ATTEMPT_MARKER}${attemptNonce}`
      : `${MANUAL_LIGHTEN_MESSAGE_ID_PREFIX}${threadId}:${runId}`,
  );
}

export function isServerAutoLightenCommand(command: {
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
  readonly messageId: MessageId;
}): boolean {
  return (
    command.creationSource === "server" &&
    command.createdBy === "agent" &&
    String(command.messageId).startsWith(AUTO_LIGHTEN_MESSAGE_ID_PREFIX)
  );
}

export function isServerManualLightenCommand(command: {
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
  readonly messageId: MessageId;
}): boolean {
  return (
    command.creationSource === "server" &&
    command.createdBy === "agent" &&
    String(command.messageId).startsWith(MANUAL_LIGHTEN_MESSAGE_ID_PREFIX)
  );
}

/**
 * Extracts the target completed run ID from `auto-lighten:${threadId}:${runId}` or
 * `manual-lighten:${threadId}:${runId}`, preserving any colons inside `threadId` or `runId`.
 */
export function parseAutoLightenTargetRunId(
  threadId: ThreadId,
  messageId: MessageId,
): RunId | null {
  const raw = String(messageId);
  for (const basePrefix of [AUTO_LIGHTEN_MESSAGE_ID_PREFIX, MANUAL_LIGHTEN_MESSAGE_ID_PREFIX]) {
    const prefix = `${basePrefix}${threadId}:`;
    if (raw.startsWith(prefix)) {
      let runId = raw.slice(prefix.length);
      if (basePrefix === MANUAL_LIGHTEN_MESSAGE_ID_PREFIX) {
        const markerIndex = runId.lastIndexOf(MANUAL_LIGHTEN_ATTEMPT_MARKER);
        if (markerIndex !== -1) {
          runId = runId.slice(0, markerIndex);
        }
      }
      return runId.length > 0 ? RunId.make(runId) : null;
    }
  }
  return null;
}

export function isThreadSettled(
  thread: Pick<OrchestrationV2ThreadProjection["thread"], "settledAt" | "settledOverride">,
): boolean {
  return thread.settledAt !== null || thread.settledOverride === "settled";
}

function hasActionableProposedPlan(
  plans: ReadonlyArray<Pick<OrchestrationV2PlanArtifact, "kind" | "status">> | undefined,
): boolean {
  return plans?.some((plan) => plan.kind === "proposed_plan" && plan.status === "active") ?? false;
}

function hasUndeliveredDelegatedCompletion(
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "delegatedCompletion">>,
  messages: ReadonlyArray<Pick<OrchestrationV2ConversationMessage, "id">>,
): boolean {
  const deliveredIds = new Set(messages.map((message) => message.id));
  return runs.some(
    (run) =>
      run.delegatedCompletion?.disposition === "open" &&
      run.delegatedCompletion.delivery !== null &&
      !deliveredIds.has(run.delegatedCompletion.delivery.messageId),
  );
}

export function isBusyAutoLightenRunStatus(status: OrchestrationV2Run["status"]): boolean {
  return BUSY_RUN_STATUSES.has(status);
}

export function isAutoLightenRun(run: Pick<OrchestrationV2Run, "userMessageId">): boolean {
  const id = String(run.userMessageId);
  return (
    id.startsWith(AUTO_LIGHTEN_MESSAGE_ID_PREFIX) || id.startsWith(MANUAL_LIGHTEN_MESSAGE_ID_PREFIX)
  );
}

/**
 * Collects the narrow set of message IDs needed to evaluate auto-lighten eligibility without
 * loading full thread history: `freshContext` run prompts (to detect scheduled fresh side runs)
 * and open delegated completion delivery messages.
 */
export function collectAutoLightenLookupMessageIds(
  runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "freshContext" | "userMessageId" | "delegatedCompletion">
  >,
): ReadonlyArray<MessageId> {
  const ids = new Set<MessageId>();
  for (const run of runs) {
    if (run.freshContext === true) {
      ids.add(run.userMessageId);
    }
    if (
      run.delegatedCompletion?.disposition === "open" &&
      run.delegatedCompletion.delivery !== null
    ) {
      ids.add(run.delegatedCompletion.delivery.messageId);
    }
  }
  return [...ids];
}

export function indexScheduledFreshMessageIds(input: {
  readonly scheduledFreshMessageIds?: ReadonlySet<MessageId> | undefined;
  readonly messages?:
    | ReadonlyArray<Pick<OrchestrationV2ConversationMessage, "id" | "scheduledTaskId">>
    | undefined;
  readonly turnItems?: ThreadLightenProjection["turnItems"] | undefined;
}): ReadonlySet<MessageId> {
  if (input.scheduledFreshMessageIds !== undefined) {
    return input.scheduledFreshMessageIds;
  }
  const scheduled = new Set<MessageId>();
  if (input.messages !== undefined) {
    for (const message of input.messages) {
      if (message.scheduledTaskId !== undefined) {
        scheduled.add(message.id);
      }
    }
  }
  if (input.turnItems !== undefined) {
    for (const item of input.turnItems) {
      if (item.type === "user_message" && item.scheduledTaskId !== undefined) {
        scheduled.add(item.messageId);
      }
    }
  }
  return scheduled;
}

function isScheduledFreshRunIndexed(
  run: Pick<OrchestrationV2Run, "freshContext" | "userMessageId">,
  scheduledFreshMessageIds: ReadonlySet<MessageId>,
): boolean {
  return run.freshContext === true && scheduledFreshMessageIds.has(run.userMessageId);
}

export type ActiveContextRun = Pick<
  OrchestrationV2Run,
  | "id"
  | "ordinal"
  | "freshContext"
  | "userMessageId"
  | "status"
  | "startedAt"
  | "restartContinuationOfRunId"
>;

export function classifyActiveContextRun(
  run: ActiveContextRun,
  scheduledFreshMessageIds: ReadonlySet<MessageId>,
) {
  const excluded =
    cancelledBeforeStart(run) || isScheduledFreshRunIndexed(run, scheduledFreshMessageIds);
  return {
    startsContext: run.freshContext === true && run.status !== "queued" && !excluded,
    counts: run.status !== "rolled_back" && !excluded,
  };
}

function autoLightenContextBoundaryOrdinal(
  runs: ReadonlyArray<ActiveContextRun>,
  scheduledFreshMessageIds: ReadonlySet<MessageId>,
): number {
  let boundary = 0;
  for (const run of runs) {
    if (
      run.ordinal > boundary &&
      classifyActiveContextRun(run, scheduledFreshMessageIds).startsContext
    ) {
      boundary = run.ordinal;
    }
  }
  return boundary;
}

export function selectRecentHandoffRunIds(
  runs: ReadonlyArray<OrchestrationV2Run>,
  boundaryOrdinal: number,
  scheduledFreshMessageIds: ReadonlySet<MessageId>,
  limit: number = MAX_HANDOFF_RECENT_RUNS,
): ReadonlyArray<RunId> {
  const eligible = runs.filter(
    (run) =>
      run.status !== "rolled_back" &&
      !cancelledBeforeStart(run) &&
      run.ordinal >= boundaryOrdinal &&
      !isScheduledFreshRunIndexed(run, scheduledFreshMessageIds),
  );
  eligible.sort((left, right) => left.ordinal - right.ordinal);
  return eligible.slice(-Math.max(0, limit)).map((run) => run.id);
}

export function activeContextItemCount(
  projection: Pick<
    ThreadLightenProjection,
    "runItemCounts" | "runlessItemCount" | "scheduledFreshMessageIds"
  > & {
    readonly runs: ReadonlyArray<ActiveContextRun>;
    readonly turnItems?: ThreadLightenProjection["turnItems"] | undefined;
    readonly messages?: ThreadLightenProjection["messages"] | undefined;
  },
): number {
  const scheduledFreshMessageIds = indexScheduledFreshMessageIds(projection);
  const boundary = autoLightenContextBoundaryOrdinal(projection.runs, scheduledFreshMessageIds);

  if (projection.runItemCounts !== undefined) {
    let count = 0;
    for (const run of projection.runs) {
      if (
        run.ordinal < boundary ||
        !classifyActiveContextRun(run, scheduledFreshMessageIds).counts
      ) {
        continue;
      }
      count += projection.runItemCounts.get(run.id) ?? 0;
    }
    if (boundary === 0) {
      count += projection.runlessItemCount ?? 0;
    }
    return count;
  }

  const runById = new Map(projection.runs.map((run) => [run.id, run]));
  let count = 0;
  let observedRunless = 0;

  for (const item of projection.turnItems ?? []) {
    if (item.runId === null) {
      observedRunless += 1;
      continue;
    }
    const run = runById.get(item.runId);
    if (
      run === undefined ||
      run.ordinal < boundary ||
      !classifyActiveContextRun(run, scheduledFreshMessageIds).counts
    ) {
      continue;
    }
    count += 1;
  }

  if (boundary === 0) {
    count += projection.runlessItemCount ?? observedRunless;
  }

  return count;
}

export type ManualLightenEvaluation =
  | { readonly ok: true; readonly candidate: ThreadAutoLightenCandidate }
  | {
      readonly ok: false;
      readonly reason: LightenThreadNowReason;
      readonly activeContextItemCount: number;
      readonly message: string;
    };

/**
 * Evaluates whether a user-triggered manual lighten can safely reset this thread now.
 * Enforces every active-work / safety guard of auto-lighten without requiring the auto-lighten
 * toggle or item threshold to be met, and returns a clear rejection reason when unsafe.
 */
export function evaluateThreadManualLighten(
  projection: ThreadLightenProjection,
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  nowMs: number,
): ManualLightenEvaluation {
  const {
    thread,
    runs,
    messages,
    turnItems,
    providerThreads,
    runtimeRequests,
    contextTransfers,
    subagents,
    plans,
  } = projection;

  const scheduledFreshMessageIds = indexScheduledFreshMessageIds(projection);
  const boundaryOrdinal = autoLightenContextBoundaryOrdinal(runs, scheduledFreshMessageIds);
  const activeCount = activeContextItemCount({
    runs,
    turnItems,
    messages,
    runItemCounts: projection.runItemCounts,
    runlessItemCount: projection.runlessItemCount,
    scheduledFreshMessageIds,
  });

  const deny = (reason: LightenThreadNowReason, message: string): ManualLightenEvaluation => ({
    ok: false,
    reason,
    activeContextItemCount: activeCount,
    message,
  });

  if (thread.deletedAt !== null) {
    return deny("deleted", "Deleted threads cannot be lightened.");
  }
  if (thread.archivedAt !== null) {
    return deny("archived", "Archived threads are read-only and cannot be lightened.");
  }
  if (isThreadSettled(thread)) {
    return deny("settled", "Settled threads cannot be lightened. Unsettle the thread first.");
  }
  if (!isListedThreadLineage(thread.lineage)) {
    return deny("not_top_level", "Only top-level threads can be lightened.");
  }
  if (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs) {
    return deny("snoozed", "Snoozed threads cannot be lightened until unsnoozed.");
  }
  if (
    !resolveProjectProviderInstanceEnabled(settings, thread.projectId, thread.providerInstanceId)
  ) {
    return deny("provider_disabled", "This thread's provider is disabled for the project.");
  }
  if (projection.hasActionableProposedPlan === true || hasActionableProposedPlan(plans)) {
    return deny("pending_plan", "Thread has a pending proposed plan awaiting your decision.");
  }
  if (runs.some((run) => isBusyAutoLightenRunStatus(run.status))) {
    return deny(
      "busy_run",
      "Thread is currently running or queued. Wait for it to finish before lightening.",
    );
  }
  if (hasUndeliveredDelegatedCompletion(runs, messages)) {
    return deny("pending_background_work", "Thread has an undelivered delegated task completion.");
  }

  const latestRun = latestExecutedRun(runs);
  if (latestRun?.status !== "completed" || latestRun.completedAt === null) {
    return deny("no_completed_runs", "Thread has no completed run ready to hand off.");
  }
  if (
    isAutoLightenRun(latestRun) ||
    isScheduledFreshRunIndexed(latestRun, scheduledFreshMessageIds)
  ) {
    return deny("already_lightened", "Thread was already reset into a fresh context.");
  }

  const rolledBackRunIds = new Set(
    runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  if (
    turnItems.some(
      (item) =>
        ACTIVE_TURN_ITEM_STATUSES.has(item.status) &&
        (item.runId === null || !rolledBackRunIds.has(item.runId)),
    )
  ) {
    return deny("busy_run", "Thread still has active turn items in progress.");
  }
  if (runtimeRequests.some((request) => request.status === "pending")) {
    return deny(
      "pending_request",
      "Thread has a pending approval or user input request. Resolve it before lightening.",
    );
  }
  if (contextTransfers.some((transfer) => transfer.status === "pending")) {
    return deny("pending_transfer", "Thread has a pending context transfer in progress.");
  }
  if (projection.blockedOnThreadWait === true) {
    return deny("blocked_wait", "Thread is waiting on another thread to finish.");
  }
  if (projection.hasUnsettledCheckpointCapture === true) {
    return deny("unsettled_checkpoint", "Thread is finishing checkpoint capture. Retry shortly.");
  }
  if (subagents.some((subagent) => ACTIVE_SUBAGENT_STATUSES.has(subagent.status))) {
    return deny("active_subagent", "Thread still has active delegated subagents running.");
  }
  if (
    providerThreads.some(
      (providerThread) => (providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
    ) ||
    derivePendingBackgroundWork({
      latestRun,
      runs,
      providerThreads,
      turnItems,
      activeProviderThreadId: thread.activeProviderThreadId,
      pullRequests: thread.pullRequests,
    }).length > 0
  ) {
    return deny("pending_background_work", "Thread still has pending background tasks or watches.");
  }

  return {
    ok: true,
    candidate: {
      runId: latestRun.id,
      activeContextItemCount: activeCount,
      boundaryOrdinal,
    },
  };
}

export function evaluateThreadAutoLightenCandidate(
  projection: ThreadLightenProjection,
  settings: ThreadAutoLightenSettings,
  nowMs: number,
): ThreadAutoLightenCandidate | null {
  if (!settings.autoLightenLongThreads) return null;

  const {
    thread,
    runs,
    messages,
    turnItems,
    providerThreads,
    runtimeRequests,
    contextTransfers,
    subagents,
    plans,
  } = projection;

  if (
    thread.deletedAt !== null ||
    thread.archivedAt !== null ||
    isThreadSettled(thread) ||
    !isListedThreadLineage(thread.lineage)
  ) {
    return null;
  }

  if (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs) {
    return null;
  }

  if (
    !resolveProjectProviderInstanceEnabled(settings, thread.projectId, thread.providerInstanceId)
  ) {
    return null;
  }

  if (projection.hasActionableProposedPlan === true || hasActionableProposedPlan(plans)) {
    return null;
  }

  if (runs.some((run) => isBusyAutoLightenRunStatus(run.status))) {
    return null;
  }

  if (hasUndeliveredDelegatedCompletion(runs, messages)) {
    return null;
  }

  const latestRun = latestExecutedRun(runs);

  if (latestRun?.status !== "completed" || latestRun.completedAt === null) {
    return null;
  }

  const scheduledFreshMessageIds = indexScheduledFreshMessageIds(projection);
  if (
    isAutoLightenRun(latestRun) ||
    isScheduledFreshRunIndexed(latestRun, scheduledFreshMessageIds)
  ) {
    return null;
  }

  const boundaryOrdinal = autoLightenContextBoundaryOrdinal(runs, scheduledFreshMessageIds);
  const activeCount = activeContextItemCount({
    runs,
    turnItems,
    messages,
    runItemCounts: projection.runItemCounts,
    runlessItemCount: projection.runlessItemCount,
    scheduledFreshMessageIds,
  });
  if (activeCount < settings.autoLightenItemThreshold) {
    return null;
  }

  const rolledBackRunIds = new Set(
    runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  if (
    turnItems.some(
      (item) =>
        ACTIVE_TURN_ITEM_STATUSES.has(item.status) &&
        (item.runId === null || !rolledBackRunIds.has(item.runId)),
    )
  ) {
    return null;
  }

  if (runtimeRequests.some((request) => request.status === "pending")) {
    return null;
  }

  if (contextTransfers.some((transfer) => transfer.status === "pending")) {
    return null;
  }

  if (
    projection.blockedOnThreadWait === true ||
    projection.hasUnsettledCheckpointCapture === true
  ) {
    return null;
  }

  if (subagents.some((subagent) => ACTIVE_SUBAGENT_STATUSES.has(subagent.status))) {
    return null;
  }

  if (
    providerThreads.some(
      (providerThread) => (providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
    )
  ) {
    return null;
  }

  if (
    derivePendingBackgroundWork({
      latestRun,
      runs,
      providerThreads,
      turnItems,
      activeProviderThreadId: thread.activeProviderThreadId,
      pullRequests: thread.pullRequests,
    }).length > 0
  ) {
    return null;
  }

  return {
    runId: latestRun.id,
    activeContextItemCount: activeCount,
    boundaryOrdinal,
  };
}

function normalizeInlineExcerpt(raw: string, maxChars: number): string {
  const collapsed = raw.replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

function selectRecentCompletedMessages(
  projection: Pick<ThreadLightenProjection, "runs" | "messages" | "scheduledFreshMessageIds"> & {
    readonly turnItems?: ThreadLightenProjection["turnItems"];
  },
): ReadonlyArray<OrchestrationV2ConversationMessage> {
  const scheduledFreshMessageIds = indexScheduledFreshMessageIds(projection);
  const boundary = autoLightenContextBoundaryOrdinal(projection.runs, scheduledFreshMessageIds);
  const runById = new Map(projection.runs.map((run) => [run.id, run]));

  const eligible = projection.messages.filter((message) => {
    if (message.role !== "user" && message.role !== "assistant") return false;
    if (message.streaming) return false;
    if (
      String(message.id).startsWith(AUTO_LIGHTEN_MESSAGE_ID_PREFIX) ||
      String(message.id).startsWith(MANUAL_LIGHTEN_MESSAGE_ID_PREFIX)
    )
      return false;
    if (message.text.trim().length === 0) return false;
    if (message.runId === null) {
      return boundary === 0;
    }
    const run = runById.get(message.runId);
    if (
      run === undefined ||
      run.status === "rolled_back" ||
      cancelledBeforeStart(run) ||
      isScheduledFreshRunIndexed(run, scheduledFreshMessageIds)
    ) {
      return false;
    }
    return run.ordinal >= boundary;
  });

  return eligible.slice(-MAX_RECENT_MESSAGES);
}

export function buildAutoLightenHandoffSummary(
  projection: Pick<
    ThreadLightenProjection,
    "thread" | "runs" | "messages" | "scheduledFreshMessageIds"
  > & {
    readonly turnItems?: ThreadLightenProjection["turnItems"];
  },
  options?: {
    readonly activeItemCount?: number;
    readonly threshold?: number;
    readonly generatedAtIso?: string;
  },
): string {
  const { thread } = projection;
  const headerLines = [
    "# Thread Auto-Lighten Handoff",
    "",
    `- **Thread**: ${normalizeInlineExcerpt(thread.title, 160)} (\`${thread.id}\`)`,
    ...(thread.branch ? [`- **Branch**: \`${normalizeInlineExcerpt(thread.branch, 120)}\``] : []),
    ...(thread.worktreePath
      ? [`- **Worktree**: \`${normalizeInlineExcerpt(thread.worktreePath, 200)}\``]
      : []),
    ...(options?.activeItemCount !== undefined
      ? [
          `- **Active context items**: ${options.activeItemCount}${
            options.threshold !== undefined ? ` (threshold: ${options.threshold})` : ""
          }`,
        ]
      : []),
    ...(options?.generatedAtIso ? [`- **Generated at**: ${options.generatedAtIso}`] : []),
  ];

  const header = headerLines.join("\n");
  const recentMessages = selectRecentCompletedMessages(projection);

  if (recentMessages.length === 0) {
    return header.slice(0, AUTO_LIGHTEN_HANDOFF_MAX_CHARS);
  }

  const sectionHeader = "\n\n## Recent Completed Messages\n";
  const remainingBudget = AUTO_LIGHTEN_HANDOFF_MAX_CHARS - header.length - sectionHeader.length;
  if (remainingBudget <= 0) {
    return header.slice(0, AUTO_LIGHTEN_HANDOFF_MAX_CHARS);
  }

  // Pack from newest to oldest so the latest context always survives the 1-page budget.
  const selectedLines: string[] = [];
  let usedChars = 0;
  for (let index = recentMessages.length - 1; index >= 0; index -= 1) {
    const message = recentMessages[index]!;
    const speaker = message.role === "user" ? "User" : "Assistant";
    const prefix = `- **${speaker}**: `;
    const lineBudget = Math.min(
      MAX_SINGLE_MESSAGE_CHARS,
      remainingBudget - usedChars - prefix.length - 1,
    );
    if (lineBudget < 24) break;
    const excerpt = normalizeInlineExcerpt(message.text, lineBudget);
    const line = `${prefix}${excerpt}`;
    const separatorChars = selectedLines.length > 0 ? 1 : 0;
    if (usedChars + separatorChars + line.length > remainingBudget) break;
    selectedLines.push(line);
    usedChars += separatorChars + line.length;
  }

  if (selectedLines.length === 0) {
    return header.slice(0, AUTO_LIGHTEN_HANDOFF_MAX_CHARS);
  }

  selectedLines.reverse();
  const summary = `${header}${sectionHeader}${selectedLines.join("\n")}`;
  return summary.length <= AUTO_LIGHTEN_HANDOFF_MAX_CHARS
    ? summary
    : summary.slice(0, AUTO_LIGHTEN_HANDOFF_MAX_CHARS);
}

export function buildAutoLightenPrompt(
  handoffSummary: string,
  options?: { readonly handoffFilePath?: string },
): string {
  const lines = [
    "[Auto-Lighten Context Reset]",
    "This long-running thread finished its previous work and stayed idle, so T3 Code automatically restarted it with a fresh context to keep responses fast.",
    ...(options?.handoffFilePath ? [`Saved handoff archive: ${options.handoffFilePath}`] : []),
    "",
    handoffSummary.trim(),
    "",
    "Instructions:",
    "- Retain the handoff context above and consult AGENTS.md when project rules apply.",
    "- Reply in one brief sentence confirming you are ready and standing by.",
    "- Do not modify files, run commands, or take extra actions until the next task arrives.",
  ];
  return lines.join("\n");
}
