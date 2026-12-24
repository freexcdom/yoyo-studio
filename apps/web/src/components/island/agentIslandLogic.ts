import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAgentTriggeredLatestTurn,
  resolveThreadWorkingStartedAt,
} from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  PROVIDER_DISPLAY_NAMES,
  type CodexBoostModeSettings,
  type CodexBoostTier,
  type EnvironmentId,
  type ProviderInstanceId,
  type RunId,
  type ScopedThreadRef,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import {
  isCodexBoostActive,
  isCodexBoostExpired,
  resolveCodexBoostModeTier,
} from "@t3tools/shared/codexBoost";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  collectLimitAccounts,
  paceRemainingPercent,
  remainingPercent,
  type LimitAccount,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";

export type AgentIslandThread = Pick<
  EnvironmentThreadShell,
  | "environmentId"
  | "id"
  | "projectId"
  | "title"
  | "lineage"
  | "archivedAt"
  | "deletedAt"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingUserInputAt"
  | "updatedAt"
  | "runtime"
  | "latestRun"
  | "lastVisitedAt"
  | "settledOverride"
> & {
  readonly latestRunAgentTriggered?: boolean | undefined;
  readonly hasActionableProposedPlan?: boolean | undefined;
  readonly blockedOnThreadWait?: boolean | undefined;
  readonly pendingBackgroundTasks?: EnvironmentThreadShell["pendingBackgroundTasks"] | undefined;
  readonly stalledSubagentSince?: string | null | undefined;
};

export type AgentIslandAttentionKind = "approval" | "input";

export interface AgentIslandAttentionItem {
  readonly key: string;
  readonly kind: AgentIslandAttentionKind;
  readonly threadRef: ScopedThreadRef;
  readonly projectId: AgentIslandThread["projectId"];
  readonly title: string;
  readonly requestedAt: string;
}

export interface AgentIslandRunningItem {
  readonly key: string;
  readonly threadRef: ScopedThreadRef;
  readonly projectId: AgentIslandThread["projectId"];
  readonly title: string;
  readonly startedAt: string | null;
  readonly waiting?: boolean | undefined;
  readonly stalledSince?: string | null | undefined;
  readonly subagentStalled?: boolean | undefined;
}

export interface AgentIslandCompletedItem {
  readonly key: string;
  readonly threadRef: ScopedThreadRef;
  readonly projectId: AgentIslandThread["projectId"];
  readonly title: string;
  readonly completedAt: string;
  readonly failed: boolean;
  readonly runId?: RunId | null | undefined;
  readonly serverLastVisitedAt?: string | null | undefined;
  readonly hasActionableProposedPlan?: boolean | undefined;
}

export interface OptimisticCompletedRead {
  readonly operationId: number;
  readonly environmentId: EnvironmentId;
  readonly baselineLastVisitedAt: string | null | undefined;
  readonly completedAt: string;
  readonly acknowledgedSequence?: number | null | undefined;
}

type OptimisticCompletedReadInput = Omit<OptimisticCompletedRead, "operationId">;

let nextOptimisticCompletedReadOperationId = 1;
const optimisticCompletedReads = new Map<string, OptimisticCompletedRead>();
const optimisticCompletedReadCleanups = new Map<string, () => void>();
let optimisticCompletedReadsSnapshot: ReadonlyMap<string, OptimisticCompletedRead> = new Map();
const optimisticCompletedReadListeners = new Set<() => void>();

function cancelOptimisticReadCleanup(key: string): void {
  const cleanup = optimisticCompletedReadCleanups.get(key);
  if (!cleanup) return;
  optimisticCompletedReadCleanups.delete(key);
  cleanup();
}

function deleteOptimisticReadEntry(key: string): boolean {
  cancelOptimisticReadCleanup(key);
  return optimisticCompletedReads.delete(key);
}

function emitOptimisticCompletedReads(): void {
  optimisticCompletedReadsSnapshot = new Map(optimisticCompletedReads);
  for (const listener of optimisticCompletedReadListeners) listener();
}

export function recordOptimisticCompletedRead(
  key: string,
  entry: OptimisticCompletedReadInput,
): number {
  cancelOptimisticReadCleanup(key);
  const operationId = nextOptimisticCompletedReadOperationId++;
  optimisticCompletedReads.set(key, { ...entry, operationId });
  emitOptimisticCompletedReads();
  return operationId;
}

export function acknowledgeOptimisticCompletedRead(
  key: string,
  operationId: number,
  acknowledgedSequence: number,
  currentEnvironmentSequence?: number,
): boolean {
  const existing = optimisticCompletedReads.get(key);
  if (!existing || existing.operationId !== operationId) return false;
  if (
    currentEnvironmentSequence !== undefined &&
    currentEnvironmentSequence >= acknowledgedSequence
  ) {
    deleteOptimisticReadEntry(key);
    emitOptimisticCompletedReads();
    return false;
  }
  if (existing.acknowledgedSequence === acknowledgedSequence) return true;
  optimisticCompletedReads.set(key, { ...existing, acknowledgedSequence });
  emitOptimisticCompletedReads();
  return true;
}

export function attachOptimisticCompletedReadCleanup(
  key: string,
  operationId: number,
  cleanup: () => void,
): void {
  const existing = optimisticCompletedReads.get(key);
  if (!existing || existing.operationId !== operationId) {
    cleanup();
    return;
  }
  cancelOptimisticReadCleanup(key);
  optimisticCompletedReadCleanups.set(key, cleanup);
}

export function clearOptimisticCompletedRead(key: string, expectedOperationId?: number): void {
  const existing = optimisticCompletedReads.get(key);
  if (!existing) return;
  if (expectedOperationId !== undefined && existing.operationId !== expectedOperationId) return;
  deleteOptimisticReadEntry(key);
  emitOptimisticCompletedReads();
}

/**
 * Decides from an authoritative server thread read (performed after a sequence-wait timeout)
 * whether the dismissed run is still unread on the server (e.g. a remote mark-unread was
 * coalesced & deduplicated on the shell stream). Returns false while a slow stream catches up
 * or when a newer turn has already started so stale local shells never re-flash an already-read turn.
 */
export function shouldClearOptimisticReadFromAuthoritativeShell(input: {
  readonly snapshotSequence: number;
  readonly acknowledgedSequence: number;
  readonly completedAt: string;
  readonly authoritativeLastVisitedAt: string | null | undefined;
}): boolean {
  if (input.snapshotSequence < input.acknowledgedSequence) return false;
  if (input.authoritativeLastVisitedAt == null) return false;
  return timestampMs(input.completedAt) > timestampMs(input.authoritativeLastVisitedAt);
}

export interface AuthoritativeThreadVisitSnapshot {
  readonly snapshotSequence: number;
  readonly authoritativeLastVisitedAt: string | null | undefined;
}

const AUTHORITATIVE_READ_RETRY_DELAYS_MS = [1_500, 3_000] as const;
const DEFAULT_AUTHORITATIVE_READ_ATTEMPT_TIMEOUT_MS = 4_000;

/**
 * Runs a bounded authoritative read check with per-attempt cancellable deadlines and retries.
 * Cancels immediately if the optimistic operation is superseded or already reconciled.
 * When all attempts fail without an authoritative answer, hands off to `onExhausted` (e.g.
 * triggering an authoritative shell resync) instead of rolling back onto a stale shell snapshot.
 */
export function startBoundedAuthoritativeReadCheck(input: {
  readonly key: string;
  readonly operationId: number;
  readonly acknowledgedSequence: number;
  readonly completedAt: string;
  readonly fetchAuthoritative: (
    signal: AbortSignal,
  ) => Promise<AuthoritativeThreadVisitSnapshot | null>;
  readonly onExhausted: () => void;
  readonly retryDelaysMs?: ReadonlyArray<number>;
  readonly attemptTimeoutMs?: number;
}): () => void {
  const retryDelays = input.retryDelaysMs ?? AUTHORITATIVE_READ_RETRY_DELAYS_MS;
  const attemptTimeoutMs = input.attemptTimeoutMs ?? DEFAULT_AUTHORITATIVE_READ_ATTEMPT_TIMEOUT_MS;
  let cancelled = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let attemptTimer: ReturnType<typeof setTimeout> | null = null;
  let activeController: AbortController | null = null;

  const clearTimersAndAbort = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (attemptTimer !== null) {
      clearTimeout(attemptTimer);
      attemptTimer = null;
    }
    if (activeController !== null) {
      activeController.abort();
      activeController = null;
    }
  };
  const cancel = () => {
    cancelled = true;
    clearTimersAndAbort();
  };
  const isStillActive = () =>
    !cancelled && optimisticCompletedReads.get(input.key)?.operationId === input.operationId;

  const attempt = (retryIndex: number) => {
    if (!isStillActive()) {
      cancel();
      return;
    }
    const controller = new AbortController();
    activeController = controller;
    let settled = false;

    const handleAttemptResult = (snapshot: AuthoritativeThreadVisitSnapshot | null) => {
      if (settled) return;
      settled = true;
      if (attemptTimer !== null) {
        clearTimeout(attemptTimer);
        attemptTimer = null;
      }
      if (activeController === controller) {
        activeController = null;
      }
      if (!isStillActive()) {
        cancel();
        return;
      }
      if (snapshot !== null && snapshot.snapshotSequence >= input.acknowledgedSequence) {
        cancel();
        if (
          shouldClearOptimisticReadFromAuthoritativeShell({
            snapshotSequence: snapshot.snapshotSequence,
            acknowledgedSequence: input.acknowledgedSequence,
            completedAt: input.completedAt,
            authoritativeLastVisitedAt: snapshot.authoritativeLastVisitedAt,
          })
        ) {
          clearOptimisticCompletedRead(input.key, input.operationId);
        }
        return;
      }
      const nextDelay = retryDelays[retryIndex];
      if (nextDelay !== undefined) {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          attempt(retryIndex + 1);
        }, nextDelay);
        return;
      }
      cancel();
      input.onExhausted();
    };

    attemptTimer = setTimeout(() => {
      attemptTimer = null;
      controller.abort();
      handleAttemptResult(null);
    }, attemptTimeoutMs);

    void input
      .fetchAuthoritative(controller.signal)
      .catch(() => null)
      .then(handleAttemptResult);
  };

  attempt(0);
  return cancel;
}

function isOptimisticReadSuperseded(
  entry: OptimisticCompletedRead,
  thread: Pick<AgentIslandThread, "lastVisitedAt" | "latestRun"> | undefined,
  environmentSequenceById?: ReadonlyMap<EnvironmentId, number>,
  environmentHasSnapshot?: (environmentId: EnvironmentId) => boolean,
): boolean {
  if (!thread) {
    return environmentHasSnapshot ? environmentHasSnapshot(entry.environmentId) : true;
  }
  if (
    thread.lastVisitedAt !== entry.baselineLastVisitedAt ||
    thread.latestRun?.completedAt !== entry.completedAt
  ) {
    return true;
  }
  if (entry.acknowledgedSequence != null) {
    const currentSequence = environmentSequenceById?.get(entry.environmentId);
    if (currentSequence !== undefined && currentSequence >= entry.acknowledgedSequence) {
      return true;
    }
  }
  return false;
}

export function reconcileOptimisticCompletedReads(
  threads: ReadonlyArray<
    Pick<AgentIslandThread, "environmentId" | "id" | "lastVisitedAt" | "latestRun">
  >,
  environmentSequenceById?: ReadonlyMap<EnvironmentId, number>,
  environmentHasSnapshot?: (environmentId: EnvironmentId) => boolean,
): void {
  if (optimisticCompletedReads.size === 0) return;
  const threadByKey = new Map<string, Pick<AgentIslandThread, "lastVisitedAt" | "latestRun">>();
  for (const thread of threads) {
    threadByKey.set(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)), thread);
  }
  let changed = false;
  for (const [key, entry] of optimisticCompletedReads) {
    if (
      isOptimisticReadSuperseded(
        entry,
        threadByKey.get(key),
        environmentSequenceById,
        environmentHasSnapshot,
      )
    ) {
      deleteOptimisticReadEntry(key);
      changed = true;
    }
  }
  if (changed) {
    emitOptimisticCompletedReads();
  }
}

function pruneSupersededOptimisticReadQuietly(key: string, entry: OptimisticCompletedRead): void {
  if (optimisticCompletedReads.get(key) !== entry) return;
  deleteOptimisticReadEntry(key);
  optimisticCompletedReadsSnapshot = new Map(optimisticCompletedReads);
}

export function getOptimisticCompletedReadsSnapshot(): ReadonlyMap<
  string,
  OptimisticCompletedRead
> {
  return optimisticCompletedReadsSnapshot;
}

export function subscribeOptimisticCompletedReads(listener: () => void): () => void {
  optimisticCompletedReadListeners.add(listener);
  return () => {
    optimisticCompletedReadListeners.delete(listener);
  };
}

export interface AgentIslandSummary {
  readonly attentionItems: ReadonlyArray<AgentIslandAttentionItem>;
  readonly runningItems: ReadonlyArray<AgentIslandRunningItem>;
  readonly completedUnreadItems: ReadonlyArray<AgentIslandCompletedItem>;
  readonly runningCount: number;
  readonly stalledCount: number;
  readonly completedUnreadCount: number;
  readonly shouldShowIsland: boolean;
}

const RUNNING_STATUSES = new Set(["preparing", "queued", "starting", "running"]);

function timestampMs(value: string | null | undefined): number {
  const parsed = value == null ? Number.NaN : Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function isRunning(thread: AgentIslandThread): boolean {
  return (
    thread.runtime !== null &&
    RUNNING_STATUSES.has(thread.runtime.status) &&
    !(thread.runtime.status === "running" && thread.blockedOnThreadWait === true)
  );
}

function isWaiting(thread: AgentIslandThread): boolean {
  if (thread.settledOverride === "settled") return false;
  if (thread.runtime?.status === "waiting") return true;
  if (thread.runtime?.status === "running" && thread.blockedOnThreadWait === true) return true;
  if (isRunning(thread)) return false;
  // Let an unseen failed run surface as Failed rather than hiding behind background tasks.
  if (thread.latestRun?.status === "failed") return false;
  return backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []);
}

/** Pure read-only check safe inside `useSyncExternalStore` snapshots. */
export function isThreadOptimisticallyRead(
  key: string,
  thread: Pick<AgentIslandThread, "lastVisitedAt" | "latestRun">,
  optimisticReadByKey?: ReadonlyMap<string, OptimisticCompletedRead>,
  environmentSequenceById?: ReadonlyMap<EnvironmentId, number>,
): boolean {
  const optimistic = optimisticReadByKey?.get(key);
  if (!optimistic) return false;
  return !isOptimisticReadSuperseded(optimistic, thread, environmentSequenceById);
}

/** Same rule as the sidebar's unread dot: a finished run newer than the last visit. */
function hasUnreadCompletion(
  thread: AgentIslandThread,
  key: string,
  muteAgentTriggeredCompletions: boolean,
  localLastVisitedAtById?: Readonly<Record<string, string>>,
  optimisticReadByKey?: ReadonlyMap<string, OptimisticCompletedRead>,
  environmentSequenceById?: ReadonlyMap<EnvironmentId, number>,
): boolean {
  const run = thread.latestRun;
  if (!run?.completedAt || run.status === "interrupted" || run.status === "cancelled") return false;
  if (thread.settledOverride === "settled") return false;
  // Server visits are authoritative (including mark-unread rewinds); fall back to local only on older servers.
  const effectiveVisitedAt =
    thread.lastVisitedAt === undefined
      ? (localLastVisitedAtById?.[key] ?? null)
      : thread.lastVisitedAt;
  if (!effectiveVisitedAt) return false;
  if (
    muteAgentTriggeredCompletions &&
    run.status !== "failed" &&
    isAgentTriggeredLatestTurn(thread)
  ) {
    return false;
  }
  const optimistic = optimisticReadByKey?.get(key);
  if (optimistic) {
    if (!isOptimisticReadSuperseded(optimistic, thread, environmentSequenceById)) {
      return false;
    }
    if (optimisticReadByKey === optimisticCompletedReadsSnapshot) {
      pruneSupersededOptimisticReadQuietly(key, optimistic);
    }
  }
  return timestampMs(run.completedAt) > timestampMs(effectiveVisitedAt);
}

/**
 * Only the thread that asks appears; a parent mirroring its subagent's request
 * would list the same decision twice.
 */
export function deriveAgentIslandSummary(
  threads: ReadonlyArray<AgentIslandThread>,
  options?: {
    readonly muteAgentTriggeredCompletions?: boolean;
    readonly localLastVisitedAtById?: Readonly<Record<string, string>>;
    readonly optimisticReadByKey?: ReadonlyMap<string, OptimisticCompletedRead>;
    readonly environmentSequenceById?: ReadonlyMap<EnvironmentId, number>;
  },
): AgentIslandSummary {
  const muteAgentTriggeredCompletions = options?.muteAgentTriggeredCompletions === true;
  const localLastVisitedAtById = options?.localLastVisitedAtById;
  const optimisticReadByKey = options?.optimisticReadByKey;
  const environmentSequenceById = options?.environmentSequenceById;
  const attentionItems: AgentIslandAttentionItem[] = [];
  const runningItems: AgentIslandRunningItem[] = [];
  const completedUnreadItems: AgentIslandCompletedItem[] = [];
  for (const thread of threads) {
    if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    const key = scopedThreadKey(threadRef);
    const kind: AgentIslandAttentionKind | null = thread.hasPendingApprovals
      ? "approval"
      : thread.hasPendingUserInput
        ? "input"
        : null;
    if (kind !== null) {
      attentionItems.push({
        key,
        kind,
        threadRef,
        projectId: thread.projectId,
        title: thread.title,
        requestedAt:
          kind === "input" ? (thread.pendingUserInputAt ?? thread.updatedAt) : thread.updatedAt,
      });
      continue;
    }
    // Subagents run under a parent that already counts as working.
    const running = isRunning(thread);
    const waiting = !running && isWaiting(thread);
    const subagentStalledSince =
      thread.settledOverride === "settled" ? null : (thread.stalledSubagentSince ?? null);
    if (
      (running || waiting || subagentStalledSince !== null) &&
      thread.lineage.relationshipToParent !== "subagent"
    ) {
      const ownStalledSince = running ? (thread.runtime?.stalledSince ?? null) : null;
      const stalledSince = ownStalledSince ?? subagentStalledSince;
      const subagentStalled = ownStalledSince === null && subagentStalledSince !== null;
      const effectiveWaiting = !running;
      runningItems.push({
        key,
        threadRef,
        projectId: thread.projectId,
        title: thread.title,
        startedAt: effectiveWaiting ? null : resolveThreadWorkingStartedAt(thread),
        ...(effectiveWaiting ? { waiting: true } : {}),
        ...(stalledSince !== null ? { stalledSince } : {}),
        ...(subagentStalled ? { subagentStalled: true } : {}),
      });
      continue;
    }
    if (
      hasUnreadCompletion(
        thread,
        key,
        muteAgentTriggeredCompletions,
        localLastVisitedAtById,
        optimisticReadByKey,
        environmentSequenceById,
      ) &&
      thread.lineage.relationshipToParent !== "subagent" &&
      thread.latestRun?.completedAt
    ) {
      completedUnreadItems.push({
        key,
        threadRef,
        projectId: thread.projectId,
        title: thread.title,
        completedAt: thread.latestRun.completedAt,
        failed: thread.latestRun.status === "failed",
        runId: thread.latestRun.runId,
        serverLastVisitedAt: thread.lastVisitedAt,
        hasActionableProposedPlan: thread.hasActionableProposedPlan === true,
      });
    }
  }
  attentionItems.sort(
    (left, right) =>
      Number(left.kind === "input") - Number(right.kind === "input") ||
      timestampMs(right.requestedAt) - timestampMs(left.requestedAt) ||
      left.key.localeCompare(right.key),
  );
  runningItems.sort(
    (left, right) =>
      Number(left.stalledSince == null) - Number(right.stalledSince == null) ||
      Number(left.waiting === true) - Number(right.waiting === true) ||
      timestampMs(right.startedAt) - timestampMs(left.startedAt) ||
      left.key.localeCompare(right.key),
  );
  completedUnreadItems.sort(
    (left, right) =>
      timestampMs(right.completedAt) - timestampMs(left.completedAt) ||
      left.key.localeCompare(right.key),
  );
  const stalledCount = runningItems.filter((item) => item.stalledSince != null).length;
  return {
    attentionItems,
    runningItems,
    completedUnreadItems,
    runningCount: runningItems.length,
    stalledCount,
    completedUnreadCount: completedUnreadItems.length,
    shouldShowIsland: attentionItems.length > 0 || runningItems.length > 0,
  };
}

export interface AgentIslandSelection {
  readonly key: string | null;
  readonly index: number;
}

/**
 * Follows the chosen item by key; once it leaves the queue (answered), the item
 * that slid into its place is next, which is what makes rapid approval advance.
 */
export function resolveAgentIslandSelectedIndex(
  items: ReadonlyArray<Pick<AgentIslandAttentionItem, "key">>,
  selection: AgentIslandSelection,
): number {
  if (items.length === 0) return -1;
  const byKey = selection.key === null ? -1 : items.findIndex((item) => item.key === selection.key);
  if (byKey !== -1) return byKey;
  return Math.min(Math.max(selection.index, 0), items.length - 1);
}

export function cycleAgentIslandIndex(index: number, length: number, direction: 1 | -1): number {
  if (length === 0) return -1;
  return (((index + direction) % length) + length) % length;
}

export type AgentIslandKeyAction = "approve" | "close" | "next" | "previous" | "jump";

interface AgentIslandKeyInput {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly isComposing?: boolean;
  readonly repeat?: boolean;
}

interface AgentIslandKeyTarget {
  readonly tagName?: string;
  readonly isContentEditable?: boolean;
  readonly closest?: (selector: string) => unknown;
}

const EDITABLE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);
// Open menus, dialogs and listboxes own their own Enter, Escape and arrows.
const OWNED_KEYBOARD_SCOPE =
  '[role="menu"],[role="dialog"],[role="alertdialog"],[role="listbox"],[data-slot="select-popup"],[role="combobox"][aria-expanded="true"]';
const INTERACTIVE_CONTROL =
  'button,a,[role="button"],[role="combobox"],[role="menuitem"],[role="checkbox"],[role="switch"]';

function isKeyboardOwnedTarget(target: AgentIslandKeyTarget | null): boolean {
  if (target === null) return false;
  if (target.isContentEditable === true) return true;
  if (target.tagName !== undefined && EDITABLE_TAGS.has(target.tagName.toUpperCase())) return true;
  return typeof target.closest === "function" && target.closest(OWNED_KEYBOARD_SCOPE) != null;
}

function isFocusedActionButton(target: AgentIslandKeyTarget | null): boolean {
  if (target === null) return false;
  if (
    typeof target.closest === "function" &&
    target.closest('[data-agent-island-pill="true"]') != null
  ) {
    return false;
  }
  const tag = target.tagName?.toUpperCase();
  if (tag === "BUTTON" || tag === "A") return true;
  return typeof target.closest === "function" && target.closest(INTERACTIVE_CONTROL) != null;
}

/** Keys the expanded island answers; text fields, focused action buttons and open popups keep theirs. */
export function resolveAgentIslandKeyAction(
  event: AgentIslandKeyInput,
  target: AgentIslandKeyTarget | null,
): AgentIslandKeyAction | null {
  if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return null;
  if (isKeyboardOwnedTarget(target)) return null;
  switch (event.key) {
    case "Enter":
      if (event.repeat) return null;
      if (event.shiftKey) return "jump";
      return isFocusedActionButton(target) ? null : "approve";
    case "Escape":
      return event.shiftKey ? null : "close";
    case "Tab":
      return event.shiftKey ? "previous" : "next";
    case "ArrowDown":
      return event.shiftKey ? null : "next";
    case "ArrowUp":
      return event.shiftKey ? null : "previous";
    default:
      return null;
  }
}

export type AgentIslandNextAttentionTarget =
  | { readonly kind: "attention"; readonly item: AgentIslandAttentionItem }
  | { readonly kind: "completed"; readonly item: AgentIslandCompletedItem };

/** Cycles through pending attention items first, prioritizing the thread that just dinged when unread. */
export function selectNextAttentionTarget(input: {
  readonly attentionItems: ReadonlyArray<AgentIslandAttentionItem>;
  readonly completedUnreadItems: ReadonlyArray<AgentIslandCompletedItem>;
  readonly currentThreadKey: string | null;
  readonly lastDingedThreadKey?: string | null;
}): AgentIslandNextAttentionTarget | null {
  if (input.lastDingedThreadKey && input.lastDingedThreadKey !== input.currentThreadKey) {
    const dingedAttention = input.attentionItems.find(
      (item) => item.key === input.lastDingedThreadKey,
    );
    if (dingedAttention) {
      return { kind: "attention", item: dingedAttention };
    }
    const dingedCompleted = input.completedUnreadItems.find(
      (item) => item.key === input.lastDingedThreadKey,
    );
    if (dingedCompleted) {
      return { kind: "completed", item: dingedCompleted };
    }
  }

  const selectCyclic = <T extends { readonly key: string }>(items: ReadonlyArray<T>): T | null => {
    if (items.length === 0) return null;
    if (input.currentThreadKey === null) return items[0] ?? null;
    const currentIndex = items.findIndex((item) => item.key === input.currentThreadKey);
    if (currentIndex === -1) return items[0] ?? null;
    return items[(currentIndex + 1) % items.length] ?? null;
  };

  const nextAttention = selectCyclic(input.attentionItems);
  if (nextAttention !== null) {
    return { kind: "attention", item: nextAttention };
  }

  const nextCompleted = selectCyclic(input.completedUnreadItems);
  if (nextCompleted !== null) {
    return { kind: "completed", item: nextCompleted };
  }

  return null;
}

const toggleListeners = new Set<() => void>();
const nextAttentionListeners = new Set<() => void>();

/** Lets the command palette open or close the island without sharing React state. */
export function requestAgentIslandToggle(): void {
  for (const listener of toggleListeners) listener();
}

export function subscribeAgentIslandToggle(listener: () => void): () => void {
  toggleListeners.add(listener);
  return () => {
    toggleListeners.delete(listener);
  };
}

/** Lets the command palette jump to the next thread needing attention without sharing React state. */
export function requestAgentIslandNextAttention(): void {
  for (const listener of nextAttentionListeners) listener();
}

export function subscribeAgentIslandNextAttention(listener: () => void): () => void {
  nextAttentionListeners.add(listener);
  return () => {
    nextAttentionListeners.delete(listener);
  };
}

const AGENT_ISLAND_LOW_QUOTA_THRESHOLD = 20;

export interface AgentIslandQuotaRow {
  readonly key: string;
  readonly accountLabel: string;
  readonly windowLabel: string;
  readonly driver: ServerProvider["driver"];
  readonly accentColor: string | undefined;
  readonly remaining: number;
  readonly timeLeft: number | null;
  readonly isLow: boolean;
  readonly window: ServerProviderUsageWindow;
}

export interface AgentIslandQuotaGroup {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId | undefined;
  readonly accountLabel: string;
  readonly plan: string | undefined;
  readonly driver: ServerProvider["driver"];
  readonly accentColor: string | undefined;
  readonly lowestRemaining: number;
  readonly hasLowQuota: boolean;
  readonly windows: ReadonlyArray<AgentIslandQuotaRow>;
}

export interface AgentIslandQuotaSummary {
  readonly groups: ReadonlyArray<AgentIslandQuotaGroup>;
  readonly rows: ReadonlyArray<AgentIslandQuotaRow>;
  readonly lowestRemaining: number | null;
  readonly hasLowQuota: boolean;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
}

function formatQuotaAccountLabel(account: LimitAccount): string {
  const driverLabel = PROVIDER_DISPLAY_NAMES[account.driver] ?? String(account.driver);
  const custom = account.displayName?.trim();
  if (custom && custom.toLowerCase() !== driverLabel.toLowerCase()) {
    return `${driverLabel} · ${custom}`;
  }
  return driverLabel;
}

function sortAccountWindows(
  driver: ServerProvider["driver"],
  windows: ReadonlyArray<ServerProviderUsageWindow>,
): ReadonlyArray<ServerProviderUsageWindow> {
  if (driver === "antigravity") {
    return [...windows].sort(
      (left, right) =>
        Number(!left.id.startsWith("gemini-")) - Number(!right.id.startsWith("gemini-")) ||
        left.id
          .replace(/-(5h|weekly|quota)$/, "")
          .localeCompare(right.id.replace(/-(5h|weekly|quota)$/, "")) ||
        remainingPercent(left) - remainingPercent(right),
    );
  }
  if (driver === "cursor") {
    const hasAuto = windows.some((window) => window.id === "autoPercentUsed");
    const hasApi = windows.some((window) => window.id === "apiPercentUsed");
    if (hasAuto && hasApi) {
      return windows.filter((window) => window.id !== "totalPercentUsed");
    }
  }
  return windows;
}

export function deriveAgentIslandQuota(
  presentations: LimitPresentations,
  now: number,
): AgentIslandQuotaSummary {
  const nativeByAccountKey = new Map<
    string,
    { readonly environmentId: EnvironmentId; readonly instanceId: ProviderInstanceId }
  >();
  const firstEnvironmentId = presentations.keys().next().value;
  for (const [envId, presentation] of presentations) {
    for (const provider of presentation.serverConfig?.providers ?? []) {
      nativeByAccountKey.set(`${envId}:${provider.instanceId}`, {
        environmentId: envId,
        instanceId: provider.instanceId,
      });
    }
  }
  const accounts = collectLimitAccounts(presentations);
  const groups: AgentIslandQuotaGroup[] = [];
  for (const account of accounts) {
    const orderedWindows = sortAccountWindows(account.driver, account.limits.windows);
    if (orderedWindows.length === 0) continue;
    const nativeEntry = nativeByAccountKey.get(account.key);
    const redeemInstanceId =
      account.redeem && "instanceId" in account.redeem.input
        ? account.redeem.input.instanceId
        : undefined;
    const instanceId = redeemInstanceId ?? nativeEntry?.instanceId;
    const environmentId =
      account.redeem?.environmentId ??
      account.environments[0]?.environmentId ??
      nativeEntry?.environmentId ??
      firstEnvironmentId;
    if (environmentId === undefined) continue;
    const accountLabel = formatQuotaAccountLabel(account);
    const windows: AgentIslandQuotaRow[] = orderedWindows.map((window) => {
      const remaining = remainingPercent(window);
      return {
        key: `${account.key}:${window.id}`,
        accountLabel,
        windowLabel: window.label,
        driver: account.driver,
        accentColor: account.accentColor,
        remaining,
        timeLeft: paceRemainingPercent(window, now),
        isLow: remaining <= AGENT_ISLAND_LOW_QUOTA_THRESHOLD,
        window,
      };
    });
    const lowestRemaining = Math.min(...windows.map((row) => row.remaining));
    groups.push({
      key: account.key,
      environmentId,
      instanceId,
      accountLabel,
      plan: account.plan,
      driver: account.driver,
      accentColor: account.accentColor,
      lowestRemaining,
      hasLowQuota: lowestRemaining <= AGENT_ISLAND_LOW_QUOTA_THRESHOLD,
      windows,
    });
  }
  groups.sort(
    (left, right) =>
      left.lowestRemaining - right.lowestRemaining || left.key.localeCompare(right.key),
  );
  const rows = groups
    .flatMap((group) => group.windows)
    .toSorted(
      (left, right) => left.remaining - right.remaining || left.key.localeCompare(right.key),
    );
  const lowestRemaining = rows[0]?.remaining ?? null;
  return {
    groups,
    rows,
    lowestRemaining,
    hasLowQuota: lowestRemaining !== null && lowestRemaining <= AGENT_ISLAND_LOW_QUOTA_THRESHOLD,
    environmentIds: [...presentations.keys()],
  };
}

export interface AgentIslandCompletionToast {
  readonly eventKey: string;
  readonly threadRef: ScopedThreadRef;
  readonly title: string;
  readonly failed: boolean;
}

export function completionToastEventKey(
  item: Pick<AgentIslandCompletedItem, "key" | "completedAt">,
) {
  return `${item.key}:${item.completedAt}`;
}

export function detectNewIslandCompletionToast(
  seenEventKeys: ReadonlySet<string>,
  completedItems: ReadonlyArray<AgentIslandCompletedItem>,
): AgentIslandCompletionToast | null {
  for (const item of completedItems) {
    const eventKey = completionToastEventKey(item);
    if (!seenEventKeys.has(eventKey)) {
      return {
        eventKey,
        threadRef: item.threadRef,
        title: item.title,
        failed: item.failed,
      };
    }
  }
  return null;
}

export function shouldShowAgentIsland(input: {
  readonly hidden: boolean;
  readonly summary: AgentIslandSummary;
  readonly hasQuota: boolean;
  readonly hasUnreadRooms: boolean;
  readonly hasToast: boolean;
  readonly hasActiveCodexBoost?: boolean;
}): boolean {
  if (input.hidden) return false;
  return (
    input.summary.shouldShowIsland ||
    input.summary.completedUnreadCount > 0 ||
    input.hasQuota ||
    input.hasUnreadRooms ||
    input.hasToast ||
    input.hasActiveCodexBoost === true
  );
}

export interface AgentIslandCodexBoostPresentation {
  readonly entry?:
    | {
        readonly target?:
          | {
              readonly _tag?: string | undefined;
              readonly label?: string | undefined;
            }
          | undefined;
      }
    | undefined;
  readonly connection?:
    | {
        readonly phase: string;
      }
    | undefined;
  readonly serverConfig:
    | {
        readonly providers?: ReadonlyArray<Pick<ServerProvider, "driver" | "enabled">> | undefined;
        readonly settings?:
          | {
              readonly codexBoostMode?: CodexBoostModeSettings | undefined;
            }
          | undefined;
      }
    | null
    | undefined;
}

export interface AgentIslandCodexBoostTarget {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly multipleEnvironments: boolean;
}

function isPresentationConnected(presentation: AgentIslandCodexBoostPresentation): boolean {
  return presentation.connection === undefined || presentation.connection.phase === "connected";
}

function presentationHasEnabledCodex(presentation: AgentIslandCodexBoostPresentation): boolean {
  return (presentation.serverConfig?.providers ?? []).some(
    (provider) => provider.driver === "codex" && provider.enabled,
  );
}

function presentationBoostMode(
  presentation: AgentIslandCodexBoostPresentation,
): CodexBoostModeSettings | undefined {
  return presentation.serverConfig?.settings?.codexBoostMode;
}

function presentationSupportsCodexBoost(presentation: AgentIslandCodexBoostPresentation): boolean {
  return (
    presentationBoostMode(presentation)?.enabled === true ||
    presentationHasEnabledCodex(presentation)
  );
}

/** Targets active Boost-eligible env, else active/enabled Boost, else primary/any connected Codex env. */
export function resolveAgentIslandCodexBoostEnvironment(input: {
  readonly presentations: ReadonlyMap<EnvironmentId, AgentIslandCodexBoostPresentation>;
  readonly activeEnvironmentId?: EnvironmentId | null | undefined;
  readonly primaryEnvironmentId?: EnvironmentId | null | undefined;
  readonly now: number;
}): AgentIslandCodexBoostTarget | null {
  const connected: Array<{
    readonly environmentId: EnvironmentId;
    readonly presentation: AgentIslandCodexBoostPresentation;
  }> = [];
  for (const [environmentId, presentation] of input.presentations) {
    if (!isPresentationConnected(presentation)) continue;
    connected.push({ environmentId, presentation });
  }
  if (connected.length === 0) return null;

  const toTarget = (entry: {
    readonly environmentId: EnvironmentId;
    readonly presentation: AgentIslandCodexBoostPresentation;
  }): AgentIslandCodexBoostTarget => ({
    environmentId: entry.environmentId,
    environmentLabel: entry.presentation.entry?.target?.label?.trim() || null,
    multipleEnvironments: connected.length > 1,
  });

  if (input.activeEnvironmentId != null) {
    const active = connected.find((entry) => entry.environmentId === input.activeEnvironmentId);
    if (active && presentationSupportsCodexBoost(active.presentation)) {
      return toTarget(active);
    }
  }

  const activeBoost = connected.find((entry) =>
    isCodexBoostActive(presentationBoostMode(entry.presentation), input.now),
  );
  if (activeBoost) {
    return toTarget(activeBoost);
  }

  const enabledBoost = connected.find(
    (entry) => presentationBoostMode(entry.presentation)?.enabled === true,
  );
  if (enabledBoost) {
    return toTarget(enabledBoost);
  }

  const primary = connected.find(
    (entry) =>
      (input.primaryEnvironmentId != null
        ? entry.environmentId === input.primaryEnvironmentId
        : entry.presentation.entry?.target?._tag === "PrimaryConnectionTarget") &&
      presentationHasEnabledCodex(entry.presentation),
  );
  if (primary) {
    return toTarget(primary);
  }

  const fallbackCodex = connected.find((entry) => presentationHasEnabledCodex(entry.presentation));
  return fallbackCodex ? toTarget(fallbackCodex) : null;
}

export interface AgentIslandEnabledBoostEnvironment {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly tier: CodexBoostTier;
  readonly active: boolean;
  readonly expired: boolean;
  readonly autoDisableAt: string | null;
}

/** Lists all connected environments with Codex Boost enabled (active first), independent of write target. */
export function collectAgentIslandEnabledBoostEnvironments(input: {
  readonly presentations: ReadonlyMap<EnvironmentId, AgentIslandCodexBoostPresentation>;
  readonly now: number;
}): ReadonlyArray<AgentIslandEnabledBoostEnvironment> {
  const items: AgentIslandEnabledBoostEnvironment[] = [];
  for (const [environmentId, presentation] of input.presentations) {
    if (!isPresentationConnected(presentation)) continue;
    const boostMode = presentationBoostMode(presentation);
    if (boostMode?.enabled !== true) continue;
    items.push({
      environmentId,
      environmentLabel: presentation.entry?.target?.label?.trim() || environmentId,
      tier: resolveCodexBoostModeTier(boostMode),
      active: isCodexBoostActive(boostMode, input.now),
      expired: isCodexBoostExpired(boostMode, input.now),
      autoDisableAt: boostMode.autoDisableAt,
    });
  }
  items.sort(
    (left, right) =>
      Number(right.active) - Number(left.active) ||
      left.environmentLabel.localeCompare(right.environmentLabel) ||
      left.environmentId.localeCompare(right.environmentId),
  );
  return items;
}

export interface ActiveThreadAccountSwitchRequest {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ServerProvider["driver"];
  readonly accountLabel: string;
}

export interface ActiveThreadAccountContext {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId | null;
  readonly switchDisabled?: boolean | undefined;
}

type ActiveThreadAccountSwitchListener = (request: ActiveThreadAccountSwitchRequest) => void;

const accountSwitchListeners = new Set<ActiveThreadAccountSwitchListener>();
const accountContextListeners = new Set<() => void>();
let activeThreadAccountContext: ActiveThreadAccountContext | null = null;

export function requestActiveThreadAccountSwitch(request: ActiveThreadAccountSwitchRequest): void {
  for (const listener of accountSwitchListeners) {
    listener(request);
  }
}

export function subscribeActiveThreadAccountSwitch(
  listener: ActiveThreadAccountSwitchListener,
): () => void {
  accountSwitchListeners.add(listener);
  return () => {
    accountSwitchListeners.delete(listener);
  };
}

export function setActiveThreadAccountContext(context: ActiveThreadAccountContext | null): void {
  if (
    activeThreadAccountContext?.environmentId === context?.environmentId &&
    activeThreadAccountContext?.instanceId === context?.instanceId &&
    activeThreadAccountContext?.switchDisabled === context?.switchDisabled
  ) {
    return;
  }
  activeThreadAccountContext = context;
  for (const listener of accountContextListeners) {
    listener();
  }
}

export function getActiveThreadAccountContextSnapshot(): ActiveThreadAccountContext | null {
  return activeThreadAccountContext;
}

export function subscribeActiveThreadAccountContext(listener: () => void): () => void {
  accountContextListeners.add(listener);
  return () => {
    accountContextListeners.delete(listener);
  };
}

export function resolveAgentIslandActiveThreadAccountContext(
  externalContext: ActiveThreadAccountContext | null,
  currentThreadKey: string | null,
  threads: ReadonlyArray<Pick<AgentIslandThread, "environmentId" | "id" | "runtime">>,
): ActiveThreadAccountContext | null {
  if (externalContext !== null) return externalContext;
  if (currentThreadKey === null) return null;
  const activeThread = threads.find(
    (thread) =>
      scopedThreadKey({ environmentId: thread.environmentId, threadId: thread.id }) ===
      currentThreadKey,
  );
  if (!activeThread) return null;
  return {
    environmentId: activeThread.environmentId,
    instanceId: activeThread.runtime?.providerInstanceId ?? null,
  };
}
