import {
  EMPTY_WORKSPACE_ORG_SNAPSHOT,
  WORKSPACE_ORG_MAX_DEPARTMENTS,
  WORKSPACE_ORG_MAX_MESSAGES_PER_ROOM,
  WORKSPACE_ORG_MAX_ROOMS,
  WORKSPACE_ORG_MAX_TOMBSTONES,
  WorkspaceDepartment,
  WorkspaceOrgError,
  WorkspaceRoom,
  WorkspaceRoomMessage,
  type EnvironmentId,
  type WorkspaceOrgChangeEvent,
  type WorkspaceOrgDeleteDepartmentInput,
  type WorkspaceOrgDeleteRoomInput,
  type WorkspaceOrgMergeImportInput,
  type WorkspaceOrgSnapshot,
  type WorkspaceOrgUpdateRoomMetaInput,
  type WorkspaceOrgUpsertDepartmentInput,
  type WorkspaceOrgUpsertDepartmentsInput,
  type WorkspaceOrgUpsertRoomInput,
} from "@t3tools/contracts";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";

import { isGuestPage } from "../guestPage";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  workspaceOrgDeleteDepartment,
  workspaceOrgDeleteRoom,
  workspaceOrgGet,
  workspaceOrgMergeImport,
  workspaceOrgSession,
  workspaceOrgSubscribe,
  workspaceOrgUpdateRoomMeta,
  workspaceOrgUpsertDepartment,
  workspaceOrgUpsertDepartments,
  workspaceOrgUpsertRoom,
  type WorkspaceOrgSubscriptionFrame,
} from "../rpc/workspaceOrg";
import {
  PROJECT_DEPARTMENTS_STORAGE_KEY,
  applySyncedProjectDepartments,
  readProjectDepartmentsStorage,
  readProjectDepartmentTombstones,
  registerProjectDepartmentSyncWriter,
  type ProjectDepartment,
  type ProjectDepartmentSyncWriter,
} from "./departments/storage";
import { workspaceOrgSyncEnvironmentIdAtom } from "./workspaceOrgSyncStartup";
import {
  ROOMS_STORAGE_KEY,
  durableRoomTimeline,
  isRoomsStorageEventKey,
  readRoomsStorage,
  readRoomTombstones,
  type StoredRoomsState,
} from "./rooms/storage";
import type { ChatRoom, RoomTimelineMessage } from "./rooms/types";
import {
  applySyncedRoomsSnapshot,
  registerRoomsSyncWriter,
  type RoomsSyncCommitResult,
  type RoomsSyncUpsertInput,
  type RoomsSyncWriter,
} from "./rooms/useRoomsController";

const WORKSPACE_ORG_MIGRATED_KEY_PREFIX = "t3code:workspace-org-migrated:v1:";
const WORKSPACE_ORG_MIGRATION_BACKUP_KEY_PREFIX = "t3code:workspace-org-migration-backup:v1:";
const WORKSPACE_ORG_CACHE_OWNER_KEY = "t3code:workspace-org-cache-owner:v1";

const ROOM_ITEM_KEY_PREFIX = "t3code:room:v1:";
const DEPARTMENT_ITEM_KEY_PREFIX = "t3code:project-department:v1:";
const DEPARTMENT_DELETED_KEY_PREFIX = "t3code:project-department-deleted:v1:";

const decodeWorkspaceRoomOption = Schema.decodeUnknownOption(WorkspaceRoom);
const decodeWorkspaceRoomMessageOption = Schema.decodeUnknownOption(WorkspaceRoomMessage);
const decodeWorkspaceDepartmentOption = Schema.decodeUnknownOption(WorkspaceDepartment);
const isWorkspaceOrgError = Schema.is(WorkspaceOrgError);

export function workspaceOrgMigrationStorageKey(environmentId: EnvironmentId): string {
  return `${WORKSPACE_ORG_MIGRATED_KEY_PREFIX}${environmentId}`;
}

export function workspaceOrgMigrationBackupStorageKey(environmentId: EnvironmentId): string {
  return `${WORKSPACE_ORG_MIGRATION_BACKUP_KEY_PREFIX}${environmentId}`;
}

type SyncStorage = Pick<Storage, "getItem" | "setItem"> &
  Partial<Pick<Storage, "removeItem" | "length" | "key">>;

function defaultSyncStorage(): SyncStorage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function readStorageItem(storage: SyncStorage | null, key: string): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorageItem(storage: SyncStorage | null, key: string, value: string): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function isEnvironmentMigrated(storage: SyncStorage | null, environmentId: EnvironmentId): boolean {
  return readStorageItem(storage, workspaceOrgMigrationStorageKey(environmentId)) === "1";
}

function markEnvironmentMigrated(storage: SyncStorage | null, environmentId: EnvironmentId): void {
  writeStorageItem(storage, workspaceOrgMigrationStorageKey(environmentId), "1");
}

function isWorkspaceOrgLegacyDataKey(key: string): boolean {
  return (
    isRoomsStorageEventKey(key) ||
    key === PROJECT_DEPARTMENTS_STORAGE_KEY ||
    key.startsWith(DEPARTMENT_ITEM_KEY_PREFIX) ||
    key.startsWith(DEPARTMENT_DELETED_KEY_PREFIX)
  );
}

function collectRawLegacyWorkspaceOrgEntries(storage: SyncStorage | null): Record<string, string> {
  const entries: Record<string, string> = {};
  if (!storage) return entries;
  try {
    if (typeof storage.length === "number" && typeof storage.key === "function") {
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        if (!key || !isWorkspaceOrgLegacyDataKey(key)) continue;
        const value = storage.getItem(key);
        if (value !== null) {
          entries[key] = value;
        }
      }
      return entries;
    }
    const legacyRooms = storage.getItem(ROOMS_STORAGE_KEY);
    if (legacyRooms !== null) entries[ROOMS_STORAGE_KEY] = legacyRooms;
    const legacyDepts = storage.getItem(PROJECT_DEPARTMENTS_STORAGE_KEY);
    if (legacyDepts !== null) entries[PROJECT_DEPARTMENTS_STORAGE_KEY] = legacyDepts;
  } catch {
    return entries;
  }
  return entries;
}

function hasAnyRawLegacyWorkspaceOrgKeys(storage: SyncStorage | null): boolean {
  const entries = collectRawLegacyWorkspaceOrgEntries(storage);
  for (const [key, value] of Object.entries(entries)) {
    if (key === ROOMS_STORAGE_KEY) {
      try {
        const parsed: unknown = JSON.parse(value);
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          Array.isArray((parsed as { rooms?: unknown }).rooms) &&
          (parsed as { rooms: unknown[] }).rooms.length === 0 &&
          ((parsed as { activeRoomId?: unknown }).activeRoomId ?? null) === null
        ) {
          continue;
        }
      } catch {
        return true;
      }
      return true;
    }
    if (key === PROJECT_DEPARTMENTS_STORAGE_KEY) {
      try {
        const parsed: unknown = JSON.parse(value);
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          Array.isArray((parsed as { departments?: unknown }).departments) &&
          (parsed as { departments: unknown[] }).departments.length === 0
        ) {
          continue;
        }
      } catch {
        return true;
      }
      return true;
    }
    return true;
  }
  return false;
}

function sanitizeWorkspaceRoom(room: ChatRoom): WorkspaceRoom | null {
  return Option.getOrNull(decodeWorkspaceRoomOption(room));
}

function sanitizeWorkspaceRoomMessages(messages: readonly RoomTimelineMessage[]): {
  readonly messages: readonly WorkspaceRoomMessage[];
  readonly droppedOrTruncated: boolean;
} {
  const durable = durableRoomTimeline(messages);
  const valid: WorkspaceRoomMessage[] = [];
  let droppedOrTruncated = false;
  for (const message of durable) {
    const decoded = decodeWorkspaceRoomMessageOption(message);
    if (Option.isSome(decoded)) {
      valid.push(decoded.value);
    } else {
      droppedOrTruncated = true;
    }
  }
  if (valid.length > WORKSPACE_ORG_MAX_MESSAGES_PER_ROOM) {
    droppedOrTruncated = true;
    return {
      messages: valid.slice(-WORKSPACE_ORG_MAX_MESSAGES_PER_ROOM),
      droppedOrTruncated,
    };
  }
  return { messages: valid, droppedOrTruncated };
}

function sanitizeWorkspaceDepartment(department: ProjectDepartment): WorkspaceDepartment | null {
  return Option.getOrNull(decodeWorkspaceDepartmentOption(department));
}

function sanitizeTombstones(ids: readonly string[]): {
  readonly ids: readonly string[];
  readonly droppedOrTruncated: boolean;
} {
  const seen = new Set<string>();
  const cleaned: string[] = [];
  let droppedOrTruncated = false;
  for (const rawId of ids) {
    const trimmed = rawId.trim();
    if (!trimmed) {
      droppedOrTruncated = true;
      continue;
    }
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    cleaned.push(trimmed);
  }
  if (cleaned.length > WORKSPACE_ORG_MAX_TOMBSTONES) {
    droppedOrTruncated = true;
    return { ids: cleaned.slice(-WORKSPACE_ORG_MAX_TOMBSTONES), droppedOrTruncated };
  }
  return { ids: cleaned, droppedOrTruncated };
}

interface LocalMigrationScan {
  readonly payload: WorkspaceOrgMergeImportInput;
  readonly rawEntries: Readonly<Record<string, string>>;
  readonly hasSkippedOrTruncatedData: boolean;
  readonly reasons: readonly string[];
}

function scanRawEntriesForCorruption(rawEntries: Readonly<Record<string, string>>): string[] {
  const reasons: string[] = [];
  for (const [key, rawValue] of Object.entries(rawEntries)) {
    if (key.startsWith(ROOM_ITEM_KEY_PREFIX)) {
      try {
        const parsed: unknown = JSON.parse(rawValue);
        if (typeof parsed !== "object" || parsed === null || !("room" in parsed)) {
          reasons.push(`malformed_room_entry:${key}`);
          continue;
        }
        const record = parsed as { room?: unknown; messages?: unknown };
        if (Option.isNone(decodeWorkspaceRoomOption(record.room))) {
          reasons.push(`invalid_room_schema:${key}`);
        }
        if (Array.isArray(record.messages)) {
          for (const msgEntry of record.messages) {
            if (
              typeof msgEntry === "object" &&
              msgEntry !== null &&
              (msgEntry as { kind?: unknown; streaming?: unknown }).kind === "assistant" &&
              (msgEntry as { streaming?: unknown }).streaming === true
            ) {
              continue;
            }
            if (Option.isNone(decodeWorkspaceRoomMessageOption(msgEntry))) {
              reasons.push(`invalid_room_message:${key}`);
              break;
            }
          }
        }
      } catch {
        reasons.push(`invalid_room_json:${key}`);
      }
    } else if (key === ROOMS_STORAGE_KEY) {
      try {
        const parsed: unknown = JSON.parse(rawValue);
        if (typeof parsed !== "object" || parsed === null) {
          reasons.push("malformed_legacy_rooms");
          continue;
        }
        const record = parsed as { rooms?: unknown; messages?: unknown };
        if (Array.isArray(record.rooms)) {
          for (const roomEntry of record.rooms) {
            if (Option.isNone(decodeWorkspaceRoomOption(roomEntry))) {
              reasons.push("invalid_legacy_room_schema");
              break;
            }
          }
        }
        if (typeof record.messages === "object" && record.messages !== null) {
          for (const timeline of Object.values(record.messages as Record<string, unknown>)) {
            if (!Array.isArray(timeline)) continue;
            for (const msgEntry of timeline) {
              if (
                typeof msgEntry === "object" &&
                msgEntry !== null &&
                (msgEntry as { kind?: unknown; streaming?: unknown }).kind === "assistant" &&
                (msgEntry as { streaming?: unknown }).streaming === true
              ) {
                continue;
              }
              if (Option.isNone(decodeWorkspaceRoomMessageOption(msgEntry))) {
                reasons.push("invalid_legacy_room_message");
                break;
              }
            }
          }
        }
      } catch {
        reasons.push("invalid_legacy_rooms_json");
      }
    } else if (key.startsWith(DEPARTMENT_ITEM_KEY_PREFIX)) {
      try {
        const parsed: unknown = JSON.parse(rawValue);
        if (Option.isNone(decodeWorkspaceDepartmentOption(parsed))) {
          reasons.push(`invalid_department_schema:${key}`);
        }
      } catch {
        reasons.push(`invalid_department_json:${key}`);
      }
    } else if (key === PROJECT_DEPARTMENTS_STORAGE_KEY) {
      try {
        const parsed: unknown = JSON.parse(rawValue);
        if (typeof parsed !== "object" || parsed === null) {
          reasons.push("malformed_legacy_departments");
          continue;
        }
        const record = parsed as { departments?: unknown };
        if (Array.isArray(record.departments)) {
          for (const deptEntry of record.departments) {
            if (Option.isNone(decodeWorkspaceDepartmentOption(deptEntry))) {
              reasons.push("invalid_legacy_department_schema");
              break;
            }
          }
        }
      } catch {
        reasons.push("invalid_legacy_departments_json");
      }
    }
  }
  return reasons;
}

function scanLocalWorkspaceOrgForMigration(
  storage: SyncStorage | null = defaultSyncStorage(),
): LocalMigrationScan {
  const rawEntries = collectRawLegacyWorkspaceOrgEntries(storage);
  const reasons = scanRawEntriesForCorruption(rawEntries);

  const roomsState: StoredRoomsState = readRoomsStorage(storage ?? undefined);
  const roomTombstonesResult = sanitizeTombstones(readRoomTombstones(storage ?? undefined));
  if (roomTombstonesResult.droppedOrTruncated) {
    reasons.push("room_tombstones_truncated");
  }
  const departmentsState = readProjectDepartmentsStorage(storage);
  const departmentTombstonesResult = sanitizeTombstones(readProjectDepartmentTombstones(storage));
  if (departmentTombstonesResult.droppedOrTruncated) {
    reasons.push("department_tombstones_truncated");
  }

  const rooms: WorkspaceRoom[] = [];
  for (const room of roomsState.rooms) {
    const sanitized = sanitizeWorkspaceRoom(room);
    if (!sanitized) {
      reasons.push(`invalid_room:${room.id}`);
      continue;
    }
    if (rooms.length >= WORKSPACE_ORG_MAX_ROOMS) {
      reasons.push("rooms_exceed_limit");
      break;
    }
    rooms.push(sanitized);
  }

  const roomIds = new Set(rooms.map((room) => room.id));
  const messages: Record<string, readonly WorkspaceRoomMessage[]> = {};
  const lastReadAtByRoom: Record<string, string> = {};
  for (const room of rooms) {
    const timeline = roomsState.messages[room.id];
    if (timeline && timeline.length > 0) {
      const sanitizedMessages = sanitizeWorkspaceRoomMessages(timeline);
      if (sanitizedMessages.droppedOrTruncated) {
        reasons.push(`room_messages_truncated:${room.id}`);
      }
      if (sanitizedMessages.messages.length > 0) {
        messages[room.id] = sanitizedMessages.messages;
      }
    }
    const lastReadAt = roomsState.lastReadAtByRoom?.[room.id];
    if (typeof lastReadAt === "string" && lastReadAt.length > 0) {
      lastReadAtByRoom[room.id] = lastReadAt;
    }
  }

  const departments: WorkspaceDepartment[] = [];
  for (const department of departmentsState.departments) {
    const sanitized = sanitizeWorkspaceDepartment(department);
    if (!sanitized) {
      reasons.push(`invalid_department:${department.id}`);
      continue;
    }
    if (departments.length >= WORKSPACE_ORG_MAX_DEPARTMENTS) {
      reasons.push("departments_exceed_limit");
      break;
    }
    departments.push(sanitized);
  }

  const activeRoomId =
    roomsState.activeRoomId !== null && roomIds.has(roomsState.activeRoomId)
      ? roomsState.activeRoomId
      : null;

  const payload: WorkspaceOrgMergeImportInput = {
    ...(rooms.length > 0 ? { rooms } : {}),
    ...(Object.keys(messages).length > 0 ? { messages } : {}),
    ...(activeRoomId !== null ? { activeRoomId } : {}),
    ...(Object.keys(lastReadAtByRoom).length > 0 ? { lastReadAtByRoom } : {}),
    ...(roomTombstonesResult.ids.length > 0 ? { deletedRoomIds: roomTombstonesResult.ids } : {}),
    ...(departments.length > 0 ? { departments } : {}),
    ...(departmentTombstonesResult.ids.length > 0
      ? { deletedDepartmentIds: departmentTombstonesResult.ids }
      : {}),
  };

  return {
    payload,
    rawEntries,
    hasSkippedOrTruncatedData: reasons.length > 0,
    reasons,
  };
}

function hasLocalMigrationData(payload: WorkspaceOrgMergeImportInput): boolean {
  return (
    (payload.rooms?.length ?? 0) > 0 ||
    (payload.departments?.length ?? 0) > 0 ||
    (payload.deletedRoomIds?.length ?? 0) > 0 ||
    (payload.deletedDepartmentIds?.length ?? 0) > 0 ||
    (payload.activeRoomId ?? null) !== null ||
    Object.keys(payload.lastReadAtByRoom ?? {}).length > 0 ||
    Object.keys(payload.messages ?? {}).length > 0
  );
}

export type WorkspaceOrgMutationResult =
  | { readonly ok: true; readonly snapshot: WorkspaceOrgSnapshot }
  | { readonly ok: false; readonly conflict: boolean; readonly error?: string };

function classifyCommandResult(
  result:
    | AsyncResult.Success<WorkspaceOrgSnapshot, unknown>
    | AsyncResult.Failure<WorkspaceOrgSnapshot, unknown>,
): WorkspaceOrgMutationResult {
  if (result._tag === "Success") {
    return { ok: true, snapshot: result.value };
  }
  const failReason = result.cause.reasons.find((reason) => reason._tag === "Fail");
  const errorValue = failReason?._tag === "Fail" ? failReason.error : undefined;
  const conflict = isWorkspaceOrgError(errorValue) && errorValue.code === "conflict";
  const errorMessage =
    isWorkspaceOrgError(errorValue) && errorValue.message.trim().length > 0
      ? errorValue.message
      : undefined;
  return { ok: false, conflict, ...(errorMessage !== undefined ? { error: errorMessage } : {}) };
}

export interface WorkspaceOrgSyncFrame {
  readonly session: unknown;
  readonly event: WorkspaceOrgChangeEvent;
}

export interface WorkspaceOrgSyncDeps {
  readonly subscribeEnvironmentId: (
    listener: (environmentId: EnvironmentId | null) => void,
  ) => () => void;
  readonly subscribeSession?: (
    environmentId: EnvironmentId,
    listener: (session: unknown | null) => void,
  ) => () => void;
  readonly subscribeEvents: (
    environmentId: EnvironmentId,
    listener: (frame: WorkspaceOrgSyncFrame) => void,
  ) => () => void;
  readonly subscribeCanOperate: (
    environmentId: EnvironmentId,
    listener: (canOperate: boolean) => void,
  ) => () => void;
  readonly readCanOperate: (environmentId: EnvironmentId) => boolean;
  readonly getSnapshot: (environmentId: EnvironmentId) => Promise<WorkspaceOrgSnapshot | null>;
  readonly mergeImport: (
    environmentId: EnvironmentId,
    input: WorkspaceOrgMergeImportInput,
  ) => Promise<WorkspaceOrgMutationResult>;
  readonly upsertRoom: (
    environmentId: EnvironmentId,
    input: WorkspaceOrgUpsertRoomInput,
  ) => Promise<WorkspaceOrgMutationResult>;
  readonly deleteRoom: (
    environmentId: EnvironmentId,
    input: WorkspaceOrgDeleteRoomInput,
  ) => Promise<WorkspaceOrgMutationResult>;
  readonly updateRoomMeta: (
    environmentId: EnvironmentId,
    input: WorkspaceOrgUpdateRoomMetaInput,
  ) => Promise<WorkspaceOrgMutationResult>;
  readonly upsertDepartment: (
    environmentId: EnvironmentId,
    input: WorkspaceOrgUpsertDepartmentInput,
  ) => Promise<WorkspaceOrgMutationResult>;
  readonly upsertDepartments: (
    environmentId: EnvironmentId,
    input: WorkspaceOrgUpsertDepartmentsInput,
  ) => Promise<WorkspaceOrgMutationResult>;
  readonly deleteDepartment: (
    environmentId: EnvironmentId,
    input: WorkspaceOrgDeleteDepartmentInput,
  ) => Promise<WorkspaceOrgMutationResult>;
  readonly storage?: SyncStorage | null;
  readonly applySnapshot?: (
    snapshot: WorkspaceOrgSnapshot,
    options?: { readonly persistLocalCache?: boolean },
  ) => void;
  readonly registerWriters?: (writers: {
    readonly departments: ProjectDepartmentSyncWriter | null;
    readonly rooms: RoomsSyncWriter | null;
  }) => void;
}

function applySnapshotToLocalStores(
  snapshot: WorkspaceOrgSnapshot,
  options?: { readonly persistLocalCache?: boolean },
): void {
  applySyncedRoomsSnapshot(
    {
      rooms: snapshot.rooms,
      messages: snapshot.messages,
      activeRoomId: snapshot.activeRoomId,
      lastReadAtByRoom: snapshot.lastReadAtByRoom,
      deletedRoomIds: snapshot.deletedRoomIds,
    },
    options,
  );
  applySyncedProjectDepartments(snapshot, undefined, options);
}

export function createWorkspaceOrgSyncBridge(deps: WorkspaceOrgSyncDeps): () => void {
  const storage = deps.storage !== undefined ? deps.storage : defaultSyncStorage();
  const applySnapshotImpl = deps.applySnapshot ?? applySnapshotToLocalStores;
  const registerWriters =
    deps.registerWriters ??
    ((writers) => {
      registerProjectDepartmentSyncWriter(writers.departments);
      registerRoomsSyncWriter(writers.rooms);
    });

  let disposed = false;
  let currentEnvironmentId: EnvironmentId | null = null;
  let connectionGeneration = 0;
  let hydrated = false;
  let activeSession: unknown = null;
  let lastAppliedRevision = -1;
  let refreshing: Promise<void> | null = null;
  let generationEnded = Promise.withResolvers<void>();
  let pendingRefresh = false;
  let pendingRefreshMinRevision = -1;
  let migratingGeneration: number | null = null;
  let pendingLocalMigration: LocalMigrationScan | null = null;
  let inFlightWrites = 0;
  let deferredSnapshot: WorkspaceOrgSnapshot | null = null;
  let writeQueue: Promise<void> = Promise.resolve();
  let unsubSession: (() => void) | null = null;
  let unsubStream: (() => void) | null = null;
  let unsubPermission: (() => void) | null = null;
  const hasSessionLifecycleSource = deps.subscribeSession !== undefined;

  const isCurrentGeneration = (environmentId: EnvironmentId, generation: number): boolean =>
    !disposed && currentEnvironmentId === environmentId && connectionGeneration === generation;

  const claimCacheOwner = (environmentId: EnvironmentId): boolean => {
    if (!storage) return false;
    const written = writeStorageItem(storage, WORKSPACE_ORG_CACHE_OWNER_KEY, environmentId);
    if (!written) return false;
    return readStorageItem(storage, WORKSPACE_ORG_CACHE_OWNER_KEY) === environmentId;
  };

  const canUseLocalMirrorStorage = (environmentId: EnvironmentId, generation: number): boolean =>
    isCurrentGeneration(environmentId, generation) &&
    hydrated &&
    readStorageItem(storage, WORKSPACE_ORG_CACHE_OWNER_KEY) === environmentId &&
    isEnvironmentMigrated(storage, environmentId);

  const canOverwriteLocalMirrorCache = (environmentId: EnvironmentId): boolean => {
    const cacheOwner = readStorageItem(storage, WORKSPACE_ORG_CACHE_OWNER_KEY);
    if (cacheOwner === environmentId) {
      return isEnvironmentMigrated(storage, environmentId);
    }
    if (cacheOwner === null) {
      // Never overwrite unowned legacy localStorage; only claim an empty unowned localStorage.
      if (hasAnyRawLegacyWorkspaceOrgKeys(storage)) {
        return false;
      }
      return isEnvironmentMigrated(storage, environmentId) && deps.readCanOperate(environmentId);
    }
    // Another environment owns the local cache. Never overwrite it while the owning environment's
    // migration is still unconfirmed on its server.
    if (!isEnvironmentMigrated(storage, cacheOwner as EnvironmentId)) {
      return false;
    }
    return isEnvironmentMigrated(storage, environmentId) && deps.readCanOperate(environmentId);
  };

  const commitAuthoritativeSnapshot = (
    environmentId: EnvironmentId,
    generation: number,
    snapshot: WorkspaceOrgSnapshot,
    options?: { readonly force?: boolean; readonly persistLocalCache?: boolean },
  ): void => {
    if (!isCurrentGeneration(environmentId, generation)) return;
    // Never regress below an already-applied higher revision within the same generation.
    if (snapshot.revision < lastAppliedRevision) return;
    if (options?.force !== true && snapshot.revision === lastAppliedRevision) return;
    lastAppliedRevision = snapshot.revision;
    if (
      lastFetchedServerSnapshot === null ||
      snapshot.revision >= lastFetchedServerSnapshot.revision
    ) {
      lastFetchedServerSnapshot = snapshot;
    }
    let persistLocalCache =
      options?.persistLocalCache ?? canOverwriteLocalMirrorCache(environmentId);
    if (
      persistLocalCache &&
      readStorageItem(storage, WORKSPACE_ORG_CACHE_OWNER_KEY) !== environmentId &&
      !claimCacheOwner(environmentId)
    ) {
      persistLocalCache = false;
    }
    applySnapshotImpl(snapshot, { persistLocalCache });
  };

  const reconcileConflict = async (
    environmentId: EnvironmentId,
    generation: number,
  ): Promise<void> => {
    const latest = await deps.getSnapshot(environmentId).catch(() => null);
    if (!latest || !isCurrentGeneration(environmentId, generation)) return;
    deferredSnapshot = null;
    commitAuthoritativeSnapshot(environmentId, generation, latest, { force: true });
  };

  const enqueueWrite = (
    boundEnvId: EnvironmentId,
    boundGen: number,
    execute: () => Promise<WorkspaceOrgMutationResult>,
    retryOnConflict?: (
      latestSnapshot: WorkspaceOrgSnapshot,
    ) => (() => Promise<WorkspaceOrgMutationResult>) | null,
  ): Promise<RoomsSyncCommitResult> => {
    if (!isCurrentGeneration(boundEnvId, boundGen) || !hydrated) {
      return Promise.resolve({ ok: false, error: m(msg("Could not save group chat.")) });
    }
    if (!deps.readCanOperate(boundEnvId)) {
      return Promise.resolve({
        ok: false,
        error: m(msg("This connection cannot change threads or projects.")),
      });
    }
    inFlightWrites += 1;
    let commitOutcome: RoomsSyncCommitResult = {
      ok: false,
      error: m(msg("Could not save group chat.")),
    };
    const task = writeQueue
      .then(async () => {
        if (!isCurrentGeneration(boundEnvId, boundGen) || !hydrated) {
          commitOutcome = { ok: false, error: m(msg("Could not save group chat.")) };
          return;
        }
        if (!deps.readCanOperate(boundEnvId)) {
          commitOutcome = {
            ok: false,
            error: m(msg("This connection cannot change threads or projects.")),
          };
          return;
        }
        let result = await execute().catch((): WorkspaceOrgMutationResult => ({
          ok: false,
          conflict: false,
        }));
        if (!isCurrentGeneration(boundEnvId, boundGen)) {
          commitOutcome = { ok: false, error: m(msg("Could not save group chat.")) };
          return;
        }
        if (retryOnConflict) {
          for (let attempt = 0; attempt < 2 && !result.ok && result.conflict; attempt += 1) {
            const latest = await deps.getSnapshot(boundEnvId).catch(() => null);
            if (!latest || !isCurrentGeneration(boundEnvId, boundGen)) {
              commitOutcome = { ok: false, error: m(msg("Could not save group chat.")) };
              return;
            }
            const nextExecute = retryOnConflict(latest);
            if (!nextExecute) {
              commitAuthoritativeSnapshot(boundEnvId, boundGen, latest);
              commitOutcome = { ok: true, snapshot: latest };
              return;
            }
            result = await nextExecute().catch((): WorkspaceOrgMutationResult => ({
              ok: false,
              conflict: false,
            }));
            if (!isCurrentGeneration(boundEnvId, boundGen)) {
              commitOutcome = { ok: false, error: m(msg("Could not save group chat.")) };
              return;
            }
          }
        }
        if (result.ok) {
          commitAuthoritativeSnapshot(boundEnvId, boundGen, result.snapshot);
          commitOutcome = { ok: true, snapshot: result.snapshot };
        } else {
          commitOutcome = {
            ok: false,
            error: result.error ?? m(msg("Could not save group chat.")),
          };
          if (result.conflict) {
            await reconcileConflict(boundEnvId, boundGen);
          }
        }
      })
      .finally(() => {
        if (boundGen !== connectionGeneration) return;
        inFlightWrites = Math.max(0, inFlightWrites - 1);
        if (
          inFlightWrites === 0 &&
          deferredSnapshot !== null &&
          isCurrentGeneration(boundEnvId, boundGen) &&
          hydrated &&
          migratingGeneration !== boundGen
        ) {
          const next = deferredSnapshot;
          deferredSnapshot = null;
          commitAuthoritativeSnapshot(boundEnvId, boundGen, next);
        }
      });
    writeQueue = task;
    return task.then(() => commitOutcome);
  };

  const buildUpsertRoomPayload = (
    input: RoomsSyncUpsertInput,
  ): WorkspaceOrgUpsertRoomInput | null => {
    const room = sanitizeWorkspaceRoom(input.room);
    if (!room) return null;
    const messages =
      input.messages !== undefined
        ? sanitizeWorkspaceRoomMessages(input.messages).messages
        : undefined;
    return {
      room,
      ...(messages !== undefined ? { messages } : {}),
      ...(input.lastReadAt !== undefined ? { lastReadAt: input.lastReadAt } : {}),
      ...(input.setActive !== undefined ? { setActive: input.setActive } : {}),
      ...(input.messagesOnly !== undefined ? { messagesOnly: input.messagesOnly } : {}),
      ...(input.expectedRoomUpdatedAt !== undefined
        ? { expectedRoomUpdatedAt: input.expectedRoomUpdatedAt }
        : {}),
      ...(input.expectedWorkflowJson !== undefined
        ? { expectedWorkflowJson: input.expectedWorkflowJson }
        : {}),
      ...(input.expectedMemberRefs !== undefined
        ? { expectedMemberRefs: input.expectedMemberRefs }
        : {}),
      ...(input.expectedMessageState !== undefined
        ? { expectedMessageState: input.expectedMessageState }
        : {}),
    };
  };

  const createBoundWriters = (boundEnvId: EnvironmentId, boundGen: number) => {
    const canMirrorLocalStorage = () => canUseLocalMirrorStorage(boundEnvId, boundGen);
    const isReady = () =>
      isCurrentGeneration(boundEnvId, boundGen) && hydrated && migratingGeneration !== boundGen;
    const availability = {
      canWrite: () => isReady() && deps.readCanOperate(boundEnvId),
      waitUntilWritable: async () => {
        if (
          !isCurrentGeneration(boundEnvId, boundGen) ||
          (hasSessionLifecycleSource && activeSession === null)
        )
          return false;
        if (!hydrated) {
          const ended = generationEnded.promise;
          const refresh = refreshing ?? requestAuthoritativeRefresh(boundEnvId, boundGen, 0);
          await Promise.race([ended, refresh]);
        }
        return isReady();
      },
    };
    const makeConflictRetry = (input: RoomsSyncUpsertInput) => {
      const resolver = input.retryOnConflict;
      if (!resolver) return undefined;
      return (latestSnapshot: WorkspaceOrgSnapshot) => {
        const rebased = resolver(latestSnapshot);
        if (!rebased) return null;
        const nextPayload = buildUpsertRoomPayload(rebased);
        if (!nextPayload) return null;
        return () => deps.upsertRoom(boundEnvId, nextPayload);
      };
    };
    const roomsWriter: RoomsSyncWriter = {
      ...availability,
      canMirrorLocalStorage,
      upsertRoom(input: RoomsSyncUpsertInput) {
        if (!isCurrentGeneration(boundEnvId, boundGen) || !hydrated) return;
        if (!deps.readCanOperate(boundEnvId)) return;
        const payload = buildUpsertRoomPayload(input);
        if (!payload) return;
        void enqueueWrite(
          boundEnvId,
          boundGen,
          () => deps.upsertRoom(boundEnvId, payload),
          makeConflictRetry(input),
        );
      },
      commitRoom(input: RoomsSyncUpsertInput): Promise<RoomsSyncCommitResult> {
        if (!isCurrentGeneration(boundEnvId, boundGen) || !hydrated) {
          return Promise.resolve({ ok: false, error: m(msg("Could not save group chat.")) });
        }
        if (!deps.readCanOperate(boundEnvId)) {
          return Promise.resolve({
            ok: false,
            error: m(msg("This connection cannot change threads or projects.")),
          });
        }
        const payload = buildUpsertRoomPayload(input);
        if (!payload) {
          return Promise.resolve({ ok: false, error: m(msg("Could not save group chat.")) });
        }
        return enqueueWrite(
          boundEnvId,
          boundGen,
          () => deps.upsertRoom(boundEnvId, payload),
          makeConflictRetry(input),
        );
      },
      deleteRoom(roomId: string, nextActiveRoomId: string | null) {
        return enqueueWrite(boundEnvId, boundGen, () =>
          deps.deleteRoom(boundEnvId, { roomId, nextActiveRoomId }),
        );
      },
      updateRoomMeta(input) {
        if (!isCurrentGeneration(boundEnvId, boundGen) || !hydrated) return;
        if (!deps.readCanOperate(boundEnvId)) return;
        if (input.activeRoomId === undefined && input.lastReadAtByRoom === undefined) return;
        void enqueueWrite(boundEnvId, boundGen, () => deps.updateRoomMeta(boundEnvId, input));
      },
    };

    const departmentsWriter: ProjectDepartmentSyncWriter = {
      ...availability,
      canMirrorLocalStorage,
      upsertDepartment(department, expectedDepartmentUpdatedAt, expectedRevision) {
        const sanitized = sanitizeWorkspaceDepartment(department);
        if (!sanitized)
          return Promise.resolve({ ok: false, error: m(msg("Could not save group chat.")) });
        return enqueueWrite(boundEnvId, boundGen, () =>
          deps.upsertDepartment(boundEnvId, {
            department: sanitized,
            expectedDepartmentUpdatedAt,
            expectedRevision,
          }),
        );
      },
      upsertDepartments(changes, expectedRevision) {
        const updates: WorkspaceOrgUpsertDepartmentsInput["updates"][number][] = [];
        for (const change of changes) {
          const department = sanitizeWorkspaceDepartment(change.department);
          if (!department) {
            return Promise.resolve({ ok: false, error: m(msg("Could not save group chat.")) });
          }
          updates.push({
            department,
            expectedDepartmentUpdatedAt: change.expectedDepartmentUpdatedAt,
          });
        }
        return enqueueWrite(boundEnvId, boundGen, () =>
          deps.upsertDepartments(boundEnvId, { expectedRevision, updates }),
        );
      },
      deleteDepartment(departmentId: string) {
        return enqueueWrite(boundEnvId, boundGen, () =>
          deps.deleteDepartment(boundEnvId, { departmentId }),
        );
      },
    };

    return { rooms: roomsWriter, departments: departmentsWriter };
  };

  const runOneTimeMigration = async (
    boundEnvId: EnvironmentId,
    boundGen: number,
    scan: LocalMigrationScan,
    initialServerSnapshot: WorkspaceOrgSnapshot,
  ): Promise<void> => {
    if (
      !isCurrentGeneration(boundEnvId, boundGen) ||
      migratingGeneration === boundGen ||
      isEnvironmentMigrated(storage, boundEnvId) ||
      !deps.readCanOperate(boundEnvId)
    ) {
      return;
    }
    const existingOwner = readStorageItem(storage, WORKSPACE_ORG_CACHE_OWNER_KEY);
    if (existingOwner !== null && existingOwner !== boundEnvId) {
      // Another environment already claimed ownership of the local cache; never import it here.
      return;
    }
    if (scan.hasSkippedOrTruncatedData) {
      const backupWritten = writeStorageItem(
        storage,
        workspaceOrgMigrationBackupStorageKey(boundEnvId),
        JSON.stringify({
          version: 1,
          environmentId: boundEnvId,
          rawEntries: scan.rawEntries,
          reasons: scan.reasons,
        }),
      );
      if (!backupWritten) {
        // Never overwrite or drop unbacked-up legacy localStorage if backup storage failed.
        return;
      }
    }

    // Lock local cache ownership to `boundEnvId` BEFORE sending mergeImport so switching to
    // another environment mid-flight can neither import nor overwrite this environment's data.
    // Abort immediately if the ownership marker cannot be durably written and read back.
    if (existingOwner === null && !claimCacheOwner(boundEnvId)) {
      return;
    }

    if (!hasLocalMigrationData(scan.payload)) {
      if (!isCurrentGeneration(boundEnvId, boundGen)) return;
      pendingLocalMigration = null;
      markEnvironmentMigrated(storage, boundEnvId);
      hydrated = true;
      commitAuthoritativeSnapshot(boundEnvId, boundGen, initialServerSnapshot, { force: true });
      return;
    }

    migratingGeneration = boundGen;
    try {
      const result = await deps
        .mergeImport(boundEnvId, scan.payload)
        .catch((): WorkspaceOrgMutationResult => ({ ok: false, conflict: false }));
      if (result.ok) {
        // Server committed `boundEnvId`'s import; mark only `boundEnvId`'s own migration key.
        markEnvironmentMigrated(storage, boundEnvId);
      }
      // Strictly check generation before touching ANY mutable sync state.
      if (!isCurrentGeneration(boundEnvId, boundGen)) {
        return;
      }
      if (migratingGeneration === boundGen) {
        migratingGeneration = null;
      }
      if (!result.ok) {
        // Leave migration marker unset and preserve localStorage intact for safe retry on reconnect.
        return;
      }
      pendingLocalMigration = null;
      hydrated = true;
      const next =
        deferredSnapshot !== null && deferredSnapshot.revision > result.snapshot.revision
          ? deferredSnapshot
          : result.snapshot;
      deferredSnapshot = null;
      commitAuthoritativeSnapshot(boundEnvId, boundGen, next, { force: true });
    } finally {
      if (isCurrentGeneration(boundEnvId, boundGen) && migratingGeneration === boundGen) {
        migratingGeneration = null;
      }
    }
  };

  let lastFetchedServerSnapshot: WorkspaceOrgSnapshot | null = null;

  const hydrateFromInitialSnapshot = async (
    boundEnvId: EnvironmentId,
    boundGen: number,
    snapshot: WorkspaceOrgSnapshot,
  ): Promise<void> => {
    if (!isCurrentGeneration(boundEnvId, boundGen)) return;
    lastFetchedServerSnapshot = snapshot;

    if (isEnvironmentMigrated(storage, boundEnvId)) {
      hydrated = true;
      commitAuthoritativeSnapshot(boundEnvId, boundGen, snapshot, { force: true });
      return;
    }

    const cacheOwner = readStorageItem(storage, WORKSPACE_ORG_CACHE_OWNER_KEY);
    const ownsLocalCache = cacheOwner === null || cacheOwner === boundEnvId;
    const scan: LocalMigrationScan = ownsLocalCache
      ? scanLocalWorkspaceOrgForMigration(storage)
      : { payload: {}, rawEntries: {}, hasSkippedOrTruncatedData: false, reasons: [] };
    const hasDataOrAnomaly = hasLocalMigrationData(scan.payload) || scan.hasSkippedOrTruncatedData;

    if (deps.readCanOperate(boundEnvId)) {
      if (hasDataOrAnomaly) {
        pendingLocalMigration = scan;
        await runOneTimeMigration(boundEnvId, boundGen, scan, snapshot);
        return;
      }
      markEnvironmentMigrated(storage, boundEnvId);
      hydrated = true;
      // Never force persistLocalCache here: let `canOverwriteLocalMirrorCache` protect any
      // other environment's unconfirmed localStorage cache.
      commitAuthoritativeSnapshot(boundEnvId, boundGen, snapshot, { force: true });
      return;
    }

    // Read-only or permissions still settling: render server snapshot in memory without
    // clobbering unmigrated localStorage, and keep the scan ready if write permission arrives.
    pendingLocalMigration = hasDataOrAnomaly ? scan : null;
    hydrated = true;
    commitAuthoritativeSnapshot(boundEnvId, boundGen, snapshot, {
      force: true,
      persistLocalCache: false,
    });
  };

  const requestAuthoritativeRefresh = (
    boundEnvId: EnvironmentId,
    boundGen: number,
    targetRevision: number,
  ): Promise<void> | undefined => {
    if (!isCurrentGeneration(boundEnvId, boundGen)) return;
    if (refreshing) {
      pendingRefresh = true;
      pendingRefreshMinRevision = Math.max(pendingRefreshMinRevision, targetRevision);
      return refreshing;
    }
    const refresh = Promise.withResolvers<void>();
    refreshing = refresh.promise;
    void (async () => {
      try {
        while (isCurrentGeneration(boundEnvId, boundGen)) {
          pendingRefresh = false;
          pendingRefreshMinRevision = -1;
          const snapshot = await deps.getSnapshot(boundEnvId).catch(() => null);
          if (!isCurrentGeneration(boundEnvId, boundGen)) break;
          if (snapshot !== null) {
            if (
              lastFetchedServerSnapshot === null ||
              snapshot.revision >= lastFetchedServerSnapshot.revision
            ) {
              lastFetchedServerSnapshot = snapshot;
            }
            if (!hydrated) {
              await hydrateFromInitialSnapshot(boundEnvId, boundGen, snapshot);
            } else if (snapshot.revision > lastAppliedRevision) {
              if (inFlightWrites > 0 || migratingGeneration === boundGen) {
                if (deferredSnapshot === null || snapshot.revision > deferredSnapshot.revision) {
                  deferredSnapshot = snapshot;
                }
              } else {
                commitAuthoritativeSnapshot(boundEnvId, boundGen, snapshot);
              }
            }
          }
          const needsFollowUp =
            pendingRefresh &&
            (snapshot === null ||
              pendingRefreshMinRevision > Math.max(lastAppliedRevision, snapshot.revision));
          if (!needsFollowUp) break;
        }
      } catch (error) {
        if (isCurrentGeneration(boundEnvId, boundGen)) {
          hydrated = false;
          console.error("Could not refresh workspace organization", error);
        }
      } finally {
        if (isCurrentGeneration(boundEnvId, boundGen)) {
          refreshing = null;
        }
        refresh.resolve();
      }
    })();
    return refresh.promise;
  };

  const rotateSessionGeneration = (
    environmentId: EnvironmentId,
    nextSession: unknown | null,
  ): number => {
    connectionGeneration += 1;
    const nextGen = connectionGeneration;
    activeSession = nextSession;
    hydrated = false;
    lastAppliedRevision = -1;
    refreshing = null;
    generationEnded.resolve();
    generationEnded = Promise.withResolvers<void>();
    pendingRefresh = false;
    pendingRefreshMinRevision = -1;
    migratingGeneration = null;
    pendingLocalMigration = null;
    lastFetchedServerSnapshot = null;
    inFlightWrites = 0;
    deferredSnapshot = null;
    writeQueue = Promise.resolve();
    registerWriters(createBoundWriters(environmentId, nextGen));
    return nextGen;
  };

  const handlePermissionChange = (environmentId: EnvironmentId, canOperate: boolean): void => {
    if (disposed || currentEnvironmentId !== environmentId || !canOperate) return;
    const boundGen = connectionGeneration;
    if (!hydrated || isEnvironmentMigrated(storage, environmentId)) return;
    if (migratingGeneration === boundGen) return;
    const baseSnapshot =
      deferredSnapshot !== null &&
      (lastFetchedServerSnapshot === null ||
        deferredSnapshot.revision >= lastFetchedServerSnapshot.revision)
        ? deferredSnapshot
        : (lastFetchedServerSnapshot ?? EMPTY_WORKSPACE_ORG_SNAPSHOT);
    if (
      pendingLocalMigration !== null &&
      (hasLocalMigrationData(pendingLocalMigration.payload) ||
        pendingLocalMigration.hasSkippedOrTruncatedData)
    ) {
      void runOneTimeMigration(environmentId, boundGen, pendingLocalMigration, baseSnapshot);
      return;
    }
    markEnvironmentMigrated(storage, environmentId);
    if (baseSnapshot.revision >= lastAppliedRevision) {
      commitAuthoritativeSnapshot(environmentId, boundGen, baseSnapshot, { force: true });
    }
  };

  const handleSessionChange = (environmentId: EnvironmentId, session: unknown | null): void => {
    if (disposed || currentEnvironmentId !== environmentId) return;
    if (session === null) {
      if (activeSession !== null || hydrated || refreshing || inFlightWrites > 0) {
        rotateSessionGeneration(environmentId, null);
      }
      return;
    }
    if (session !== activeSession) {
      const nextGen = rotateSessionGeneration(environmentId, session);
      // Proactively bootstrap hydration for the new session so an early subscription frame that
      // arrived before `subscribeSession` fired can never leave the environment stuck unhydrated.
      requestAuthoritativeRefresh(environmentId, nextGen, 0);
    }
  };

  const handleChangeEvent = (environmentId: EnvironmentId, frame: WorkspaceOrgSyncFrame): void => {
    if (disposed || currentEnvironmentId !== environmentId) return;
    if (hasSessionLifecycleSource) {
      // When `subscribeSession` is present, it exclusively owns session rotation. Drop late or
      // cached frames that do not match the currently active session.
      if (activeSession === null || frame.session !== activeSession) {
        return;
      }
    } else if (frame.session !== activeSession) {
      const nextGen = rotateSessionGeneration(environmentId, frame.session);
      requestAuthoritativeRefresh(environmentId, nextGen, frame.event.revision);
      return;
    }
    const boundGen = connectionGeneration;
    if (hydrated && frame.event.revision <= lastAppliedRevision) return;
    requestAuthoritativeRefresh(environmentId, boundGen, frame.event.revision);
  };

  const teardownActiveEnvironment = (clearMemoryState: boolean): void => {
    connectionGeneration += 1;
    unsubSession?.();
    unsubSession = null;
    unsubStream?.();
    unsubStream = null;
    unsubPermission?.();
    unsubPermission = null;
    currentEnvironmentId = null;
    hydrated = false;
    activeSession = null;
    lastAppliedRevision = -1;
    refreshing = null;
    generationEnded.resolve();
    generationEnded = Promise.withResolvers<void>();
    pendingRefresh = false;
    pendingRefreshMinRevision = -1;
    migratingGeneration = null;
    pendingLocalMigration = null;
    lastFetchedServerSnapshot = null;
    inFlightWrites = 0;
    deferredSnapshot = null;
    writeQueue = Promise.resolve();
    registerWriters({ departments: null, rooms: null });
    if (clearMemoryState) {
      // Clear in-memory display stores without touching localStorage so unmigrated legacy data
      // or another environment's offline cache is never overwritten.
      applySnapshotImpl(EMPTY_WORKSPACE_ORG_SNAPSHOT, { persistLocalCache: false });
    }
  };

  const switchEnvironment = (nextEnvironmentId: EnvironmentId | null): void => {
    if (disposed || nextEnvironmentId === currentEnvironmentId) return;
    const hadPreviousEnvironment = currentEnvironmentId !== null;
    teardownActiveEnvironment(hadPreviousEnvironment);
    if (nextEnvironmentId === null) return;
    const boundGen = connectionGeneration;
    currentEnvironmentId = nextEnvironmentId;
    registerWriters(createBoundWriters(nextEnvironmentId, boundGen));
    unsubSession =
      deps.subscribeSession?.(nextEnvironmentId, (session) =>
        handleSessionChange(nextEnvironmentId, session),
      ) ?? null;
    unsubPermission = deps.subscribeCanOperate(nextEnvironmentId, (canOperate) =>
      handlePermissionChange(nextEnvironmentId, canOperate),
    );
    unsubStream = deps.subscribeEvents(nextEnvironmentId, (frame) =>
      handleChangeEvent(nextEnvironmentId, frame),
    );
  };

  const unsubEnv = deps.subscribeEnvironmentId(switchEnvironment);

  return () => {
    if (disposed) return;
    disposed = true;
    unsubEnv();
    teardownActiveEnvironment(false);
  };
}

export function startWorkspaceOrgSync(): () => void {
  if (isGuestPage()) {
    return () => {};
  }
  return createWorkspaceOrgSyncBridge({
    subscribeEnvironmentId(listener) {
      return appAtomRegistry.subscribe(workspaceOrgSyncEnvironmentIdAtom, listener, {
        immediate: true,
      });
    },
    subscribeSession(environmentId, listener) {
      return appAtomRegistry.subscribe(
        workspaceOrgSession({ environmentId, input: {} }),
        (result) => {
          if (AsyncResult.isSuccess(result)) {
            listener(result.value);
          }
        },
        { immediate: true },
      );
    },
    subscribeEvents(environmentId, listener) {
      return appAtomRegistry.subscribe(
        workspaceOrgSubscribe({ environmentId, input: {} }),
        (result: AsyncResult.AsyncResult<WorkspaceOrgSubscriptionFrame | null, unknown>) => {
          if (!AsyncResult.isSuccess(result) || result.value === null) return;
          const currentSessionResult = appAtomRegistry.get(
            workspaceOrgSession({ environmentId, input: {} }),
          );
          if (
            AsyncResult.isSuccess(currentSessionResult) &&
            (currentSessionResult.value === null ||
              currentSessionResult.value !== result.value.session)
          ) {
            return;
          }
          listener(result.value);
        },
        { immediate: true },
      );
    },
    subscribeCanOperate(environmentId, listener) {
      return appAtomRegistry.subscribe(
        workspaceOrgUpsertRoom.permissionAtom(environmentId),
        listener,
        { immediate: true },
      );
    },
    readCanOperate(environmentId) {
      return appAtomRegistry.get(workspaceOrgUpsertRoom.permissionAtom(environmentId));
    },
    async getSnapshot(environmentId) {
      const result = await executeAtomQuery(
        appAtomRegistry,
        workspaceOrgGet({ environmentId, input: {} }),
        {
          label: "workspaceOrg.get",
          refresh: true,
          reportFailure: false,
          reportDefect: false,
        },
      );
      return result._tag === "Success" ? result.value : null;
    },
    async mergeImport(environmentId, input) {
      const result = await runAtomCommand(
        appAtomRegistry,
        workspaceOrgMergeImport,
        { environmentId, input },
        {
          label: "workspaceOrg.mergeImport",
          reportFailure: false,
          reportDefect: false,
        },
      );
      return classifyCommandResult(result);
    },
    async upsertRoom(environmentId, input) {
      const result = await runAtomCommand(
        appAtomRegistry,
        workspaceOrgUpsertRoom,
        { environmentId, input },
        {
          label: "workspaceOrg.upsertRoom",
          reportFailure: false,
          reportDefect: false,
        },
      );
      return classifyCommandResult(result);
    },
    async deleteRoom(environmentId, input) {
      const result = await runAtomCommand(
        appAtomRegistry,
        workspaceOrgDeleteRoom,
        { environmentId, input },
        {
          label: "workspaceOrg.deleteRoom",
          reportFailure: false,
          reportDefect: false,
        },
      );
      return classifyCommandResult(result);
    },
    async updateRoomMeta(environmentId, input) {
      const result = await runAtomCommand(
        appAtomRegistry,
        workspaceOrgUpdateRoomMeta,
        { environmentId, input },
        {
          label: "workspaceOrg.updateRoomMeta",
          reportFailure: false,
          reportDefect: false,
        },
      );
      return classifyCommandResult(result);
    },
    async upsertDepartment(environmentId, input) {
      const result = await runAtomCommand(
        appAtomRegistry,
        workspaceOrgUpsertDepartment,
        { environmentId, input },
        {
          label: "workspaceOrg.upsertDepartment",
          reportFailure: false,
          reportDefect: false,
        },
      );
      return classifyCommandResult(result);
    },
    async upsertDepartments(environmentId, input) {
      const result = await runAtomCommand(
        appAtomRegistry,
        workspaceOrgUpsertDepartments,
        { environmentId, input },
        {
          label: "workspaceOrg.upsertDepartments",
          reportFailure: false,
          reportDefect: false,
        },
      );
      return classifyCommandResult(result);
    },
    async deleteDepartment(environmentId, input) {
      const result = await runAtomCommand(
        appAtomRegistry,
        workspaceOrgDeleteDepartment,
        { environmentId, input },
        {
          label: "workspaceOrg.deleteDepartment",
          reportFailure: false,
          reportDefect: false,
        },
      );
      return classifyCommandResult(result);
    },
  });
}
