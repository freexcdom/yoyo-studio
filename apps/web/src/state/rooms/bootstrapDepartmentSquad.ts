import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  MessageId,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { triggerRoomsEntrance } from "~/components/rooms/roomsEntrance";
import { m } from "~/i18n/messages";
import { newMessageId, newThreadId, randomUUID } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  createProjectDepartment,
  deleteProjectDepartment,
  getProjectDepartmentsSnapshot,
  readProjectDepartmentsStorage,
  type ProjectDepartment,
} from "~/state/departments/storage";
import { readEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { clearThreadCharacterOverride, setThreadCharacterOverride } from "./characterOverrides";
import { isRoomMemberAlias, suggestMemberAlias } from "./mentions";
import type { AvailableProviderModelEntry, SquadBlueprintDraft } from "./squadBlueprints";
import { resolveSquadModelSelection } from "./squadModelSelection";
import { readRoomsStorage, readRoomsStorageStrict } from "./storage";
import type { ChatRoom, RoomMember } from "./types";
import { createStoredRoom, deleteStoredRoom } from "./useRoomsController";
import { readManagedWorkspaceOrgEnvironment } from "../workspaceOrgSyncStartup";

type SquadMutation<Fn extends (...args: never[]) => Promise<unknown>> = (
  ...args: Parameters<Fn>
) => ReturnType<Fn> | Awaited<ReturnType<Fn>>;
import type { RoomWorkflowDefinition, RoomWorkflowNode } from "./workflowEngine";

export interface BootstrapDepartmentSquadInput {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectKey: string;
  readonly projectTitle: string;
  readonly draft: SquadBlueprintDraft;
  readonly silentOnboarding: boolean;
  readonly availableProviders: readonly AvailableProviderModelEntry[];
  readonly serverProviders?: readonly ServerProvider[];
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  readonly navigateToRoom?: (roomId: string) => void;
}

export interface BootstrapDepartmentSquadDeps {
  readonly canOperateEnvironment?: (environmentId: EnvironmentId) => boolean;
  readonly createThread?: (params: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly title: string;
    readonly modelSelection: ModelSelection;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
  }) => Promise<{ ok: true } | { ok: false; error: string }>;
  readonly startTurn?: (params: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly text: string;
    readonly modelSelection: ModelSelection;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
  }) => Promise<{ ok: true } | { ok: false; error: string }>;
  readonly deleteThread?: (params: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }) => Promise<{ ok: true } | { ok: false; error: string; notFound?: boolean }>;
  readonly setCharacterOverride?: typeof setThreadCharacterOverride;
  readonly clearCharacterOverride?: typeof clearThreadCharacterOverride;
  readonly createRoom?: SquadMutation<typeof createStoredRoom>;
  readonly deleteRoom?: SquadMutation<typeof deleteStoredRoom>;
  readonly createDepartment?: SquadMutation<typeof createProjectDepartment>;
  readonly deleteDepartment?: SquadMutation<typeof deleteProjectDepartment>;
  readonly triggerEntrance?: typeof triggerRoomsEntrance;
  readonly withProjectLock?: <T>(scopeKey: string, run: () => T | Promise<T>) => Promise<T>;
}

interface PendingRollbackThread {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly memberKey: string;
}

interface PendingSquadAttemptRecord {
  readonly attemptId: string;
  readonly scopeKey: string;
  readonly status: "in_progress" | "aborted" | "committed";
  readonly heartbeatAt: number;
  readonly threads: readonly PendingRollbackThread[];
  readonly roomId?: string;
  readonly departmentId?: string;
  readonly mayBeInFlight?: boolean;
}

export const PENDING_SQUAD_ATTEMPT_KEY_PREFIX = "t3code:pending-squad-attempt:v1:";
export const PENDING_SQUAD_FENCE_KEY_PREFIX = "t3code:fenced-squad-attempt:v1:";
const LEGACY_PENDING_SQUAD_CLEANUP_STORAGE_KEY = "t3code:pending-squad-cleanup:v1";
const IN_PROGRESS_ATTEMPT_LEASE_MS = 60_000;
const LEASE_HEARTBEAT_INTERVAL_MS = 15_000;
const ENGINEERING_DELIVERY_DISCIPLINE_PROMPT = [
  "Shared engineering delivery discipline:",
  "- Auto 3-Lane Routing: Fast Lane (<=3 files, no DB/auth/security/billing/core/packaging -> targeted verify and deliver directly); Standard Lane (4-10 files, no red lines -> 1 lightweight QA round, fix minor findings directly); Strict Lane (DB/migrations, auth/security/credentials, billing/amounts, core runtime/orchestration/ACP/VCS, or release packaging -> full independent QA until Approved).",
  "- 3 Anti-Regression Fuses: (1) Always pass typecheck, build/lint, and targeted tests before handoff; (2) Lock down any bug recurring a 2nd time with a regression test; (3) Run full regression checks at milestones or idle windows.",
  "- Long-Thread Auto-Lighten: Only after a task is cleanly settled and idle (never mid-task), summarize active status, decisions, and next steps into a concise handoff and restart with a fresh context.",
].join("\n");
const pendingAttemptsById = new Map<string, PendingSquadAttemptRecord>();
const fencedAttemptIds = new Set<string>();
const committedSquadThreadKeys = new Set<string>();

function attemptStorageKey(attemptId: string): string {
  return `${PENDING_SQUAD_ATTEMPT_KEY_PREFIX}${attemptId}`;
}

function attemptFenceKey(attemptId: string): string {
  return `${PENDING_SQUAD_FENCE_KEY_PREFIX}${attemptId}`;
}

async function defaultWithProjectLock<T>(scopeKey: string, run: () => T | Promise<T>): Promise<T> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (typeof locks?.request === "function") {
    return await locks.request(`t3code:squad-bootstrap:${scopeKey}`, { mode: "exclusive" }, () =>
      run(),
    );
  }
  return await run();
}

function isNotFoundThreadDeleteError(error: string): boolean {
  // Match ONLY unambiguous missing-thread errors; never treat generic projection read failures
  // ("Failed to load orchestration projection") as missing because an existing thread may have
  // failed to read from storage.
  return /\b(?:not\s+found|404|does\s+not\s+exist|unknown\s+thread|already\s+deleted|no\s+orchestration\s+projection\s+exists)\b/i.test(
    error,
  );
}

function hasMissingThreadProjectionCause(cause: unknown, depth = 0): boolean {
  if (depth > 5 || cause === null || cause === undefined) return false;
  if (typeof cause === "string") {
    return /no\s+orchestration\s+projection\s+exists/i.test(cause);
  }
  if (typeof cause !== "object") return false;
  const record = cause as Record<string, unknown>;
  if (record._tag === "ProjectionStoreThreadNotFoundError") return true;
  if (
    typeof record.message === "string" &&
    /no\s+orchestration\s+projection\s+exists/i.test(record.message)
  ) {
    return true;
  }
  return (
    ("cause" in record && hasMissingThreadProjectionCause(record.cause, depth + 1)) ||
    ("error" in record && hasMissingThreadProjectionCause(record.error, depth + 1)) ||
    ("details" in record && hasMissingThreadProjectionCause(record.details, depth + 1))
  );
}

function isCommittedSquadThread(memberKey: string): boolean {
  if (committedSquadThreadKeys.has(memberKey)) return true;
  if (readRoomsStorage().rooms.some((room) => room.members.some((m) => m.key === memberKey))) {
    return true;
  }
  if (
    getProjectDepartmentsSnapshot().some((dept) => dept.threadKeys.includes(memberKey)) ||
    readProjectDepartmentsStorage().departments.some((dept) => dept.threadKeys.includes(memberKey))
  ) {
    return true;
  }
  return false;
}

function isRoomPersistedStrict(roomId: string): boolean {
  const result = readRoomsStorageStrict();
  if (!result.ok) return true;
  return result.state.rooms.some((room) => room.id === roomId);
}

function parsePendingThreads(raw: unknown): readonly PendingRollbackThread[] {
  if (!Array.isArray(raw)) return [];
  const valid: PendingRollbackThread[] = [];
  for (const item of raw) {
    if (
      typeof item === "object" &&
      item !== null &&
      typeof (item as Record<string, unknown>).environmentId === "string" &&
      typeof (item as Record<string, unknown>).threadId === "string" &&
      typeof (item as Record<string, unknown>).memberKey === "string"
    ) {
      valid.push({
        environmentId: (item as Record<string, string>).environmentId as EnvironmentId,
        threadId: (item as Record<string, string>).threadId as ThreadId,
        memberKey: (item as Record<string, string>).memberKey!,
      });
    }
  }
  return valid;
}

function parseAttemptRecord(raw: unknown): PendingSquadAttemptRecord | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.attemptId !== "string" ||
    typeof record.scopeKey !== "string" ||
    (record.status !== "in_progress" &&
      record.status !== "aborted" &&
      record.status !== "committed") ||
    typeof record.heartbeatAt !== "number"
  ) {
    return null;
  }
  return {
    attemptId: record.attemptId,
    scopeKey: record.scopeKey,
    status: record.status,
    heartbeatAt: record.heartbeatAt,
    threads: parsePendingThreads(record.threads),
    ...(typeof record.roomId === "string" ? { roomId: record.roomId } : {}),
    ...(typeof record.departmentId === "string" ? { departmentId: record.departmentId } : {}),
    ...(record.mayBeInFlight === true ? { mayBeInFlight: true } : {}),
  };
}

/**
 * Writes an immutable per-attempt fence key that the original attempt never writes to,
 * so a stale heartbeat from the original tab can never overwrite or clear the fence.
 */
function writeAttemptFence(
  attemptId: string,
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  try {
    const storage = typeof window !== "undefined" ? window.localStorage : undefined;
    if (storage) {
      storage.setItem(attemptFenceKey(attemptId), "1");
    }
    fencedAttemptIds.add(attemptId);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : m(msg("Could not save group chat.")),
    };
  }
}

function isAttemptFenced(attemptId: string): boolean {
  if (fencedAttemptIds.has(attemptId)) return true;
  try {
    const storage = typeof window !== "undefined" ? window.localStorage : undefined;
    return storage?.getItem(attemptFenceKey(attemptId)) !== null && storage !== undefined;
  } catch {
    return true;
  }
}

function readAttemptRecordFromStorage(attemptId: string): PendingSquadAttemptRecord | null {
  try {
    const storage = typeof window !== "undefined" ? window.localStorage : undefined;
    if (!storage) return pendingAttemptsById.get(attemptId) ?? null;
    const raw = storage.getItem(attemptStorageKey(attemptId));
    if (!raw) return null;
    return parseAttemptRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Strictly single-key per-attempt write so concurrent tabs across the same or different
 * projects never read-modify-write a shared blob or overwrite each other's records.
 */
function writeAttemptRecord(
  attempt: PendingSquadAttemptRecord,
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  try {
    const storage = typeof window !== "undefined" ? window.localStorage : undefined;
    if (storage) {
      storage.setItem(attemptStorageKey(attempt.attemptId), JSON.stringify(attempt));
    }
    pendingAttemptsById.set(attempt.attemptId, attempt);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : m(msg("Could not save group chat.")),
    };
  }
}

function removeAttemptRecord(attemptId: string): void {
  pendingAttemptsById.delete(attemptId);
  try {
    const storage = typeof window !== "undefined" ? window.localStorage : undefined;
    storage?.removeItem(attemptStorageKey(attemptId));
  } catch {
    // Best-effort removal; committed-squad membership guards live threads on future scans.
  }
}

function readPendingAttemptsForScope(scopeKey: string): readonly PendingSquadAttemptRecord[] {
  const merged = new Map<string, PendingSquadAttemptRecord>();
  try {
    const storage = typeof window !== "undefined" ? window.localStorage : undefined;
    if (storage) {
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        if (!key || !key.startsWith(PENDING_SQUAD_ATTEMPT_KEY_PREFIX)) continue;
        const raw = storage.getItem(key);
        if (!raw) continue;
        try {
          const parsed = parseAttemptRecord(JSON.parse(raw));
          if (parsed && parsed.scopeKey === scopeKey) {
            merged.set(parsed.attemptId, parsed);
          }
        } catch {
          // Ignore malformed individual attempt key.
        }
      }
    } else {
      for (const attempt of pendingAttemptsById.values()) {
        if (attempt.scopeKey === scopeKey) {
          merged.set(attempt.attemptId, attempt);
        }
      }
    }
  } catch {
    for (const attempt of pendingAttemptsById.values()) {
      if (attempt.scopeKey === scopeKey) {
        merged.set(attempt.attemptId, attempt);
      }
    }
  }
  return [...merged.values()];
}

function isAttemptStillOwned(attemptId: string): boolean {
  if (isAttemptFenced(attemptId)) return false;
  const live = readAttemptRecordFromStorage(attemptId);
  return live !== null && live.status === "in_progress";
}

export function resetPendingSquadCleanupForTests(): void {
  pendingAttemptsById.clear();
  fencedAttemptIds.clear();
  committedSquadThreadKeys.clear();
  try {
    const storage = typeof window !== "undefined" ? window.localStorage : undefined;
    if (!storage) return;
    storage.removeItem(LEGACY_PENDING_SQUAD_CLEANUP_STORAGE_KEY);
    const keysToRemove: string[] = [];
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (
        key?.startsWith(PENDING_SQUAD_ATTEMPT_KEY_PREFIX) ||
        key?.startsWith(PENDING_SQUAD_FENCE_KEY_PREFIX)
      ) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      storage.removeItem(key);
    }
  } catch {
    // ignore
  }
}

export type BootstrapDepartmentSquadResult =
  | {
      readonly ok: true;
      readonly department: ProjectDepartment;
      readonly room: ChatRoom;
      readonly createdThreadKeys: readonly string[];
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

function resolveSafeUniqueAlias(
  rawAlias: string,
  taken: Set<string>,
  fallbackTitle: string,
): string {
  const trimmed = rawAlias.trim();
  const base = isRoomMemberAlias(trimmed) ? trimmed : suggestMemberAlias(fallbackTitle, taken);
  let candidate = base;
  let suffix = 2;
  while (taken.has(candidate.toLowerCase())) {
    candidate = `${base}_${suffix}`;
    suffix += 1;
  }
  taken.add(candidate.toLowerCase());
  return candidate;
}

async function defaultCreateThread(params: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.create,
    {
      environmentId: params.environmentId,
      input: {
        commandId: CommandId.make(randomUUID()),
        threadId: params.threadId,
        projectId: params.projectId,
        title: params.title,
        modelSelection: params.modelSelection,
        runtimeMode: params.runtimeMode,
        interactionMode: params.interactionMode,
        branch: null,
        worktreePath: null,
        createdAt: new Date().toISOString(),
      },
    },
    { reportFailure: false },
  );
  if (result._tag === "Failure") {
    const cause = squashAtomCommandFailure(result);
    return {
      ok: false,
      error: thrownErrorMessage(cause, m) ?? m(msg("Could not create role thread.")),
    };
  }
  return { ok: true };
}

async function defaultStartTurn(params: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly text: string;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.startTurn,
    {
      environmentId: params.environmentId,
      input: {
        commandId: CommandId.make(randomUUID()),
        threadId: params.threadId,
        message: {
          messageId: MessageId.make(newMessageId()),
          role: "user",
          text: params.text,
          attachments: [],
        },
        modelSelection: params.modelSelection,
        runtimeMode: params.runtimeMode,
        interactionMode: params.interactionMode,
        dispatchMode: "queue",
        createdAt: new Date().toISOString(),
      },
    },
    { reportFailure: false },
  );
  if (result._tag === "Failure") {
    const cause = squashAtomCommandFailure(result);
    return {
      ok: false,
      error: thrownErrorMessage(cause, m) ?? m(msg("Could not send onboarding message.")),
    };
  }
  return { ok: true };
}

async function defaultDeleteThread(params: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): Promise<{ ok: true } | { ok: false; error: string; notFound?: boolean }> {
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.delete,
    {
      environmentId: params.environmentId,
      input: { threadId: params.threadId },
    },
    { reportFailure: false },
  );
  if (result._tag === "Failure") {
    const cause = squashAtomCommandFailure(result);
    const notFound = hasMissingThreadProjectionCause(cause);
    return {
      ok: false,
      error: thrownErrorMessage(cause, m) ?? m(msg("Could not create role thread.")),
      ...(notFound ? { notFound: true } : {}),
    };
  }
  return { ok: true };
}

/**
 * Runs `bootstrapDepartmentSquad` with a `finally` cleanup callback outside React component
 * render bodies so React Compiler does not bail out on inline `try/finally` blocks.
 */
export async function runDepartmentSquadLaunch(
  input: BootstrapDepartmentSquadInput,
  handlers: {
    readonly onError: (error: string) => void;
    readonly onSuccess: (
      result: Extract<BootstrapDepartmentSquadResult, { readonly ok: true }>,
    ) => void;
    readonly onFinally: () => void;
  },
  deps?: BootstrapDepartmentSquadDeps,
): Promise<void> {
  try {
    const result = await bootstrapDepartmentSquad(input, deps);
    if (!result.ok) {
      handlers.onError(result.error);
      return;
    }
    handlers.onSuccess(result);
  } catch (error) {
    handlers.onError(thrownErrorMessage(error, m) ?? m(msg("Failed to launch department")));
  } finally {
    handlers.onFinally();
  }
}

/**
 * Batch-bootstraps a sub-department squad: creates N role threads with live-resolved models,
 * assigns 2.5D animal avatars, creates a workflow-bound group chat room, links the sub-department,
 * optionally runs silent or active onboarding, and navigates straight into `/rooms?room=<id>`.
 * Rolls back partially created threads, avatar overrides, and rooms if any step fails.
 */
export async function bootstrapDepartmentSquad(
  input: BootstrapDepartmentSquadInput,
  deps: BootstrapDepartmentSquadDeps = {},
): Promise<BootstrapDepartmentSquadResult> {
  const canOperate =
    deps.canOperateEnvironment ??
    ((environmentId: EnvironmentId) =>
      readEnvironmentScope(environmentId, AuthOrchestrationOperateScope));
  if (!canOperate(input.environmentId)) {
    return {
      ok: false,
      error: m(msg("This connection cannot change threads or projects.")),
    };
  }

  const departmentName = input.draft.departmentName.trim();
  if (!departmentName) {
    return { ok: false, error: m(msg("Enter a department name.")) };
  }
  if (input.draft.roles.length === 0) {
    return { ok: false, error: m(msg("Add at least one role to launch a department.")) };
  }

  const resolvedRoles: {
    readonly role: SquadBlueprintDraft["roles"][number];
    readonly modelSelection: ModelSelection;
  }[] = [];
  for (const role of input.draft.roles) {
    const selection = resolveSquadModelSelection(
      role.model,
      input.availableProviders,
      input.serverProviders,
      { allowScarceFallback: false },
    );
    if (!selection) {
      return {
        ok: false,
        error: m(msg("No enabled provider model available for {role}.", { role: role.alias })),
      };
    }
    resolvedRoles.push({ role, modelSelection: selection });
  }

  const runtimeMode = input.runtimeMode ?? DEFAULT_RUNTIME_MODE;
  const interactionMode = input.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE;
  const createThreadFn = deps.createThread ?? defaultCreateThread;
  const deleteThreadFn = deps.deleteThread ?? defaultDeleteThread;
  const startTurnFn = deps.startTurn ?? defaultStartTurn;
  const setOverrideFn = deps.setCharacterOverride ?? setThreadCharacterOverride;
  const clearOverrideFn = deps.clearCharacterOverride ?? clearThreadCharacterOverride;
  const createRoomFn = deps.createRoom ?? createStoredRoom;
  const deleteRoomFn = deps.deleteRoom ?? deleteStoredRoom;
  const createDeptFn = deps.createDepartment ?? createProjectDepartment;
  const deleteDeptFn = deps.deleteDepartment ?? deleteProjectDepartment;
  const triggerEntranceFn = deps.triggerEntrance ?? triggerRoomsEntrance;
  const withProjectLockFn = deps.withProjectLock ?? defaultWithProjectLock;
  const workspaceEnvironment = readManagedWorkspaceOrgEnvironment();
  const hasWorkspaceScope = () => readManagedWorkspaceOrgEnvironment() === workspaceEnvironment;
  if (workspaceEnvironment === null)
    return { ok: false, error: m(msg("Could not save group chat.")) };

  // Before creating any new role threads, drain ONLY aborted or lease-expired attempts from
  // this project scope. Active `in_progress` attempts (e.g. another tab launching in parallel)
  // and threads already committed to a room or department are NEVER touched.
  const projectScopeKey = `${input.environmentId}:${input.projectId}`;
  const attemptId = randomUUID();
  const priorAttempts = readPendingAttemptsForScope(projectScopeKey);
  for (const initialStaleAttempt of priorAttempts) {
    // Serialize fence + commit-check + uncommitted room/department removal under an exclusive
    // per-project Web Lock (`navigator.locks`) so a concurrent committer and reclaimer can never
    // interleave across browser/Electron tabs.
    const reclaimDecision = await withProjectLockFn(projectScopeKey, async () => {
      if (!hasWorkspaceScope()) {
        return {
          action: "error" as const,
          result: { ok: false as const, error: m(msg("Could not save group chat.")) },
        };
      }
      const staleAttempt = readAttemptRecordFromStorage(initialStaleAttempt.attemptId);
      if (!staleAttempt) {
        return { action: "skip" as const };
      }
      const nowMs = Date.now();
      const isActiveOtherTab =
        staleAttempt.status === "in_progress" &&
        !isAttemptFenced(staleAttempt.attemptId) &&
        nowMs - staleAttempt.heartbeatAt < IN_PROGRESS_ATTEMPT_LEASE_MS;
      if (isActiveOtherTab) {
        return { action: "skip" as const };
      }
      if (staleAttempt.status === "committed") {
        removeAttemptRecord(staleAttempt.attemptId);
        return { action: "skip" as const };
      }

      // Persist an immutable fence key BEFORE deleting any uncommitted room, department, or thread.
      if (staleAttempt.status === "in_progress") {
        const fenced = writeAttemptFence(staleAttempt.attemptId);
        if (!fenced.ok) {
          return { action: "error" as const, result: fenced };
        }
      }
      const postFenceRecord = readAttemptRecordFromStorage(staleAttempt.attemptId);
      if (postFenceRecord === null || postFenceRecord.status === "committed") {
        if (postFenceRecord?.status === "committed") {
          removeAttemptRecord(staleAttempt.attemptId);
        }
        return { action: "skip" as const };
      }

      // Remove uncommitted department/room BEFORE releasing the lock and draining member threads.
      if (staleAttempt.departmentId) {
        let deptRemoved = false;
        let deptError = m(msg("Could not save group chat."));
        try {
          const res = await deleteDeptFn(staleAttempt.departmentId);
          deptRemoved = res.ok;
          if (!res.ok) deptError = res.error;
        } catch (error) {
          deptRemoved = false;
          deptError = thrownErrorMessage(error, m) ?? deptError;
        }
        if (!deptRemoved) {
          return { action: "error" as const, result: { ok: false as const, error: deptError } };
        }
      }
      if (staleAttempt.roomId) {
        let roomRemoved = false;
        try {
          roomRemoved = hasWorkspaceScope() && (await deleteRoomFn(staleAttempt.roomId));
        } catch {
          roomRemoved = false;
        }
        const roomStillPersisted =
          !roomRemoved &&
          (workspaceEnvironment !== undefined ||
            deps.deleteRoom !== undefined ||
            isRoomPersistedStrict(staleAttempt.roomId));
        if (roomStillPersisted) {
          return {
            action: "error" as const,
            result: { ok: false as const, error: m(msg("Could not save group chat.")) },
          };
        }
      }

      // Dekker fence-before-read: merge the attempt record re-read AFTER writing the fence key so
      // any thread registered right before the fence was persisted is included and never orphaned.
      const mergedThreadsByKey = new Map<string, PendingRollbackThread>();
      for (const thread of staleAttempt.threads) {
        mergedThreadsByKey.set(thread.memberKey, thread);
      }
      for (const thread of postFenceRecord.threads) {
        mergedThreadsByKey.set(thread.memberKey, thread);
      }
      const retainNotFoundForLateCreate =
        staleAttempt.status === "in_progress" || staleAttempt.mayBeInFlight === true;
      return {
        action: "drain" as const,
        staleAttempt,
        mergedThreads: [...mergedThreadsByKey.values()],
        retainNotFoundForLateCreate,
      };
    });

    if (reclaimDecision.action === "skip") continue;
    if (reclaimDecision.action === "error") return reclaimDecision.result;
    const { staleAttempt, mergedThreads, retainNotFoundForLateCreate } = reclaimDecision;

    // Because server startup command queues have no client-visible TTL, keep sweeping
    // `mayBeInFlight` threads across subsequent launches without local clock expiry until
    // `deleteThread` actually confirms deletion (non-blocking for new launches).
    const deletedKeys = new Set<string>();
    const stillUncleaned: PendingRollbackThread[] = [];
    const deferredInFlightSweep: PendingRollbackThread[] = [];
    let lastCleanupError = m(msg("Could not create role thread."));
    const drainThread = async (stale: PendingRollbackThread): Promise<void> => {
      if (deletedKeys.has(stale.memberKey)) return;
      // Never delete a thread that already belongs to a committed room or department
      // (protects healthy squads even if post-commit cleanup storage removal previously failed).
      if (isCommittedSquadThread(stale.memberKey)) {
        deletedKeys.add(stale.memberKey);
        return;
      }
      try {
        clearOverrideFn(stale.memberKey);
      } catch {
        // Best-effort override cleanup
      }
      try {
        const deleted = await deleteThreadFn({
          environmentId: stale.environmentId,
          threadId: stale.threadId,
        });
        if (!deleted.ok) {
          if (deleted.notFound === true || isNotFoundThreadDeleteError(deleted.error)) {
            deletedKeys.add(stale.memberKey);
            if (retainNotFoundForLateCreate) {
              deferredInFlightSweep.push(stale);
            }
          } else {
            stillUncleaned.push(stale);
            lastCleanupError = deleted.error;
          }
        } else {
          deletedKeys.add(stale.memberKey);
        }
      } catch (error) {
        const msgText = thrownErrorMessage(error, m) ?? lastCleanupError;
        if (isNotFoundThreadDeleteError(msgText)) {
          deletedKeys.add(stale.memberKey);
          if (retainNotFoundForLateCreate) {
            deferredInFlightSweep.push(stale);
          }
        } else {
          stillUncleaned.push(stale);
          lastCleanupError = msgText;
        }
      }
    };

    for (const stale of mergedThreads) {
      await drainThread(stale);
    }
    // Re-read to fixed point so any thread appended concurrently before the original tab
    // observed the fence is also drained before updating/removing the attempt record.
    for (let pass = 0; pass < 8 && stillUncleaned.length === 0; pass += 1) {
      const latestRecord = readAttemptRecordFromStorage(staleAttempt.attemptId);
      const remaining = (latestRecord?.threads ?? []).filter(
        (thread) => !deletedKeys.has(thread.memberKey),
      );
      if (remaining.length === 0) break;
      for (const extra of remaining) {
        await drainThread(extra);
      }
    }

    if (stillUncleaned.length > 0) {
      writeAttemptRecord({
        attemptId: staleAttempt.attemptId,
        scopeKey: projectScopeKey,
        status: "aborted",
        heartbeatAt: Date.now(),
        ...(retainNotFoundForLateCreate ? { mayBeInFlight: true } : {}),
        threads: [...stillUncleaned, ...deferredInFlightSweep],
      });
      return { ok: false, error: lastCleanupError };
    }
    if (deferredInFlightSweep.length > 0) {
      writeAttemptRecord({
        attemptId: staleAttempt.attemptId,
        scopeKey: projectScopeKey,
        status: "aborted",
        heartbeatAt: Date.now(),
        mayBeInFlight: true,
        threads: deferredInFlightSweep,
      });
      continue;
    }
    removeAttemptRecord(staleAttempt.attemptId);
  }

  const nowIso = new Date().toISOString();
  const takenAliases = new Set<string>();
  const memberKeyByRoleId = new Map<string, string>();
  const members: RoomMember[] = [];
  const attemptedThreads: PendingRollbackThread[] = [];
  const createdRecords: {
    readonly role: SquadBlueprintDraft["roles"][number];
    readonly threadId: ThreadId;
    readonly memberKey: string;
    readonly modelSelection: ModelSelection;
  }[] = [];
  let createdRoomId: string | null = null;
  let createdDepartmentId: string | null = null;
  let plannedRoomId: string | undefined;
  let plannedDepartmentId: string | undefined;

  const heartbeatTimer = setInterval(() => {
    if (attemptedThreads.length === 0 || !isAttemptStillOwned(attemptId)) return;
    writeAttemptRecord({
      attemptId,
      scopeKey: projectScopeKey,
      status: "in_progress",
      heartbeatAt: Date.now(),
      ...(plannedRoomId ? { roomId: plannedRoomId } : {}),
      ...(plannedDepartmentId ? { departmentId: plannedDepartmentId } : {}),
      threads: attemptedThreads,
    });
  }, LEASE_HEARTBEAT_INTERVAL_MS);

  const rollbackCreated = async (): Promise<void> => {
    let deptStillExists = false;
    if (createdDepartmentId !== null) {
      let deletedDept = false;
      try {
        deletedDept = hasWorkspaceScope() && (await deleteDeptFn(createdDepartmentId)).ok;
      } catch {
        deletedDept = false;
      }
      if (deletedDept) {
        createdDepartmentId = null;
      } else {
        deptStillExists = true;
      }
    }
    let roomStillExists = false;
    if (createdRoomId !== null) {
      let deletedRoom = false;
      try {
        deletedRoom = hasWorkspaceScope() && (await deleteRoomFn(createdRoomId));
      } catch {
        deletedRoom = false;
      }
      if (deletedRoom) {
        createdRoomId = null;
      } else if (
        workspaceEnvironment !== undefined ||
        deps.deleteRoom !== undefined ||
        isRoomPersistedStrict(createdRoomId)
      ) {
        roomStillExists = true;
      } else {
        createdRoomId = null;
      }
    }
    // If deleting the newly created room or department failed, do NOT delete their member
    // threads or discard the cleanup record — otherwise persisted records would hold dangling
    // references to deleted threads.
    if (roomStillExists || deptStillExists) {
      writeAttemptRecord({
        attemptId,
        scopeKey: projectScopeKey,
        status: "aborted",
        heartbeatAt: Date.now(),
        ...(roomStillExists && createdRoomId !== null ? { roomId: createdRoomId } : {}),
        ...(deptStillExists && createdDepartmentId !== null
          ? { departmentId: createdDepartmentId }
          : {}),
        threads: attemptedThreads,
      });
      return;
    }
    const uncleaned: PendingRollbackThread[] = [];
    const deferredRollbackSweep: PendingRollbackThread[] = [];
    for (const attempt of [...attemptedThreads].reverse()) {
      try {
        clearOverrideFn(attempt.memberKey);
      } catch {
        // Best-effort rollback
      }
      try {
        const deleted = await deleteThreadFn({
          environmentId: attempt.environmentId,
          threadId: attempt.threadId,
        });
        if (!deleted.ok) {
          if (deleted.notFound === true || isNotFoundThreadDeleteError(deleted.error)) {
            deferredRollbackSweep.push(attempt);
          } else {
            uncleaned.push(attempt);
          }
        }
      } catch (error) {
        const msgText = thrownErrorMessage(error, m) ?? "";
        if (isNotFoundThreadDeleteError(msgText)) {
          deferredRollbackSweep.push(attempt);
        } else {
          uncleaned.push(attempt);
        }
      }
    }
    if (uncleaned.length > 0 || deferredRollbackSweep.length > 0) {
      writeAttemptRecord({
        attemptId,
        scopeKey: projectScopeKey,
        status: "aborted",
        heartbeatAt: Date.now(),
        ...(deferredRollbackSweep.length > 0 ? { mayBeInFlight: true } : {}),
        threads: [...uncleaned, ...deferredRollbackSweep],
      });
    } else {
      removeAttemptRecord(attemptId);
    }
  };

  try {
    for (const { role, modelSelection } of resolvedRoles) {
      const threadId = newThreadId();
      const ref = scopeThreadRef(input.environmentId, threadId);
      const memberKey = scopedThreadKey(ref);
      const threadTitle = `${departmentName} · ${role.title}`;
      // If a prior step's lease was fenced/reclaimed while stalled, abort immediately.
      if (attemptedThreads.length > 0 && !isAttemptStillOwned(attemptId)) {
        await rollbackCreated();
        return { ok: false, error: m(msg("Failed to launch department")) };
      }
      // Fail-closed write-ahead intent registration on an isolated per-attempt key.
      const nextAttempted = [
        ...attemptedThreads,
        { environmentId: input.environmentId, threadId, memberKey },
      ];
      const persistedIntent = writeAttemptRecord({
        attemptId,
        scopeKey: projectScopeKey,
        status: "in_progress",
        heartbeatAt: Date.now(),
        threads: nextAttempted,
      });
      if (!persistedIntent.ok) {
        await rollbackCreated();
        return persistedIntent;
      }
      attemptedThreads.push({
        environmentId: input.environmentId,
        threadId,
        memberKey,
      });
      // Dekker write-before-check: check the fence key AFTER persisting this thread ID and
      // BEFORE dispatching `createThreadFn` so a fenced attempt never creates an unregistered thread.
      if (!isAttemptStillOwned(attemptId)) {
        await rollbackCreated();
        return { ok: false, error: m(msg("Failed to launch department")) };
      }

      const created = await createThreadFn({
        environmentId: input.environmentId,
        threadId,
        projectId: input.projectId,
        title: threadTitle,
        modelSelection,
        runtimeMode,
        interactionMode,
      });
      // Re-check fencing token right after the async RPC returns: if another tab reclaimed
      // our expired lease while this RPC was in flight, roll back instead of continuing.
      if (!isAttemptStillOwned(attemptId)) {
        await rollbackCreated();
        return { ok: false, error: m(msg("Failed to launch department")) };
      }
      if (!created.ok) {
        await rollbackCreated();
        return created;
      }

      memberKeyByRoleId.set(role.id, memberKey);
      setOverrideFn(memberKey, {
        characterId: role.characterId,
        accent: role.accent,
      });

      const safeAlias = resolveSafeUniqueAlias(role.alias, takenAliases, role.title);
      members.push({
        key: memberKey,
        ref,
        alias: safeAlias,
        fallbackTitle: threadTitle,
        fallbackProjectTitle: input.projectTitle,
        accent: role.accent,
        charter: role.charter,
        joinedAt: nowIso,
      });
      createdRecords.push({ role, threadId, memberKey, modelSelection });
    }

    // Run non-silent onboarding turns BEFORE persisting the room & department so an onboarding
    // failure never creates local room/department records that could fail to roll back.
    if (!input.silentOnboarding) {
      for (const record of createdRecords) {
        if (!isAttemptStillOwned(attemptId)) {
          await rollbackCreated();
          return { ok: false, error: m(msg("Failed to launch department")) };
        }
        writeAttemptRecord({
          attemptId,
          scopeKey: projectScopeKey,
          status: "in_progress",
          heartbeatAt: Date.now(),
          threads: attemptedThreads,
        });
        const onboardingPrompt = [
          `You are joining the "${departmentName}" department for project "${input.projectTitle}" as ${record.role.title} (@${record.role.alias}).`,
          `Role charter: ${record.role.charter}`,
          ...(input.draft.presetId === "engineering"
            ? [ENGINEERING_DELIVERY_DISCIPLINE_PROMPT]
            : []),
          "Acknowledge your role concisely in one sentence and wait for your first assignment.",
        ].join("\n\n");
        const started = await startTurnFn({
          environmentId: input.environmentId,
          threadId: record.threadId,
          text: onboardingPrompt,
          modelSelection: record.modelSelection,
          runtimeMode,
          interactionMode,
        });
        if (!isAttemptStillOwned(attemptId)) {
          await rollbackCreated();
          return { ok: false, error: m(msg("Failed to launch department")) };
        }
        if (!started.ok) {
          await rollbackCreated();
          return started;
        }
      }
    }

    const workflowNodes: RoomWorkflowNode[] = input.draft.nodes
      .filter((node) => node.enabled)
      .flatMap((node) => {
        const mappedMemberKeys = node.roleIds
          .map((roleId) => memberKeyByRoleId.get(roleId))
          .filter((key): key is string => key !== undefined);
        if (mappedMemberKeys.length === 0) return [];
        const mappedRejectTarget = node.rejectTargetRoleId
          ? memberKeyByRoleId.get(node.rejectTargetRoleId)
          : undefined;
        return [
          {
            id: node.id,
            kind: node.kind,
            label: node.label,
            memberKeys: mappedMemberKeys,
            ...(mappedRejectTarget ? { rejectTargetMemberKey: mappedRejectTarget } : {}),
            ...(node.maxRejectRounds !== undefined
              ? { maxRejectRounds: node.maxRejectRounds }
              : {}),
            ...(node.raceModels ? { raceModels: node.raceModels } : {}),
          },
        ];
      });

    const workflow: RoomWorkflowDefinition | undefined =
      workflowNodes.length > 0
        ? {
            id: `wf-${randomUUID()}`,
            name: `${departmentName} · ${m(msg("Auto-Workflow"))}`,
            budgetTier: input.draft.budgetTier,
            escalationPolicy: input.draft.escalationPolicy,
            nodes: workflowNodes,
          }
        : undefined;

    const leaderRecord =
      createdRecords.find(({ role }) => role.isLeader) ?? createdRecords[0] ?? null;
    const createdThreadKeys = members.map((member) => member.key);

    // Execute the entire commit phase (pre-register room/dept IDs -> create room -> create
    // department -> single-phase `status: "committed"` write -> clear attempt record) under the
    // exclusive per-project Web Lock (`navigator.locks`) so no cross-tab reclaimer can interleave.
    const commitOutcome = await withProjectLockFn(projectScopeKey, async () => {
      if (!hasWorkspaceScope() || !isAttemptStillOwned(attemptId)) {
        return { ok: false as const, error: m(msg("Failed to launch department")) };
      }
      plannedRoomId = randomUUID();
      plannedDepartmentId = `dept-${randomUUID()}`;
      const refreshedBeforeCommit = writeAttemptRecord({
        attemptId,
        scopeKey: projectScopeKey,
        status: "in_progress",
        heartbeatAt: Date.now(),
        roomId: plannedRoomId,
        departmentId: plannedDepartmentId,
        threads: attemptedThreads,
      });
      if (!refreshedBeforeCommit.ok || !isAttemptStillOwned(attemptId)) {
        return refreshedBeforeCommit.ok
          ? { ok: false as const, error: m(msg("Failed to launch department")) }
          : refreshedBeforeCommit;
      }

      const roomResult = await createRoomFn({
        createWithId: plannedRoomId,
        name: `${departmentName} · ${input.projectTitle}`,
        description: `${departmentName} (${members.map((member) => `@${member.alias}`).join(", ")})`,
        members,
        defaultOwnerKey: leaderRecord?.memberKey ?? null,
        ...(workflow ? { workflow } : {}),
      });
      if (!roomResult.ok) {
        if (roomResult.commitUncertain) createdRoomId = plannedRoomId;
        else plannedRoomId = undefined;
        plannedDepartmentId = undefined;
        return roomResult;
      }
      createdRoomId = roomResult.room.id;
      if (createdRoomId !== plannedRoomId) {
        plannedRoomId = createdRoomId;
        writeAttemptRecord({
          attemptId,
          scopeKey: projectScopeKey,
          status: "in_progress",
          heartbeatAt: Date.now(),
          roomId: plannedRoomId,
          departmentId: plannedDepartmentId,
          threads: attemptedThreads,
        });
      }
      if (!hasWorkspaceScope() || !isAttemptStillOwned(attemptId)) {
        return { ok: false as const, error: m(msg("Failed to launch department")) };
      }

      const deptResult = await createDeptFn({
        id: plannedDepartmentId,
        projectKey: input.projectKey,
        name: departmentName,
        icon: input.draft.icon,
        color: input.draft.color,
        roomId: roomResult.room.id,
        threadKeys: createdThreadKeys,
      });
      if (!deptResult.ok) {
        if (deptResult.commitUncertain) createdDepartmentId = plannedDepartmentId;
        return { ok: false as const, error: deptResult.error };
      }
      createdDepartmentId = deptResult.department.id;
      if (createdDepartmentId !== plannedDepartmentId) {
        plannedDepartmentId = createdDepartmentId;
        writeAttemptRecord({
          attemptId,
          scopeKey: projectScopeKey,
          status: "in_progress",
          heartbeatAt: Date.now(),
          roomId: plannedRoomId,
          departmentId: plannedDepartmentId,
          threads: attemptedThreads,
        });
      }
      if (!hasWorkspaceScope() || !isAttemptStillOwned(attemptId)) {
        return { ok: false as const, error: m(msg("Failed to launch department")) };
      }

      // Single-phase commit record write (no separate `COMMIT_KEY` split).
      const finalizedRecord = writeAttemptRecord({
        attemptId,
        scopeKey: projectScopeKey,
        status: "committed",
        heartbeatAt: Date.now(),
        roomId: createdRoomId,
        departmentId: createdDepartmentId,
        threads: attemptedThreads,
      });
      if (!finalizedRecord.ok) {
        return finalizedRecord;
      }
      if (isAttemptFenced(attemptId)) {
        return { ok: false as const, error: m(msg("Failed to launch department")) };
      }
      for (const key of createdThreadKeys) {
        committedSquadThreadKeys.add(key);
      }
      removeAttemptRecord(attemptId);
      return {
        ok: true as const,
        department: deptResult.department,
        room: roomResult.room,
      };
    });

    if (!commitOutcome.ok) {
      await rollbackCreated();
      return commitOutcome;
    }

    triggerEntranceFn("navigation");
    input.navigateToRoom?.(commitOutcome.room.id);

    return {
      ok: true,
      department: commitOutcome.department,
      room: commitOutcome.room,
      createdThreadKeys,
    };
  } catch (error) {
    await rollbackCreated();
    return {
      ok: false,
      error: thrownErrorMessage(error, m) ?? m(msg("Could not create role thread.")),
    };
  } finally {
    clearInterval(heartbeatTimer);
  }
}
