import type { WorkspaceOrgSnapshot } from "@t3tools/contracts";
import { msg } from "gt-react";
import { useSyncExternalStore } from "react";

import { m } from "~/i18n/messages";
import { randomUUID } from "~/lib/utils";
import {
  withWorkspaceOrgWriter,
  type WorkspaceOrgWriteAvailability,
} from "../workspaceOrgSyncStartup";

export type DepartmentIconId = "code" | "megaphone" | "pen" | "compass" | "bot" | "shield";
export type DepartmentColorId = "blue" | "emerald" | "violet" | "amber" | "rose" | "cyan";

export interface ProjectDepartment {
  readonly id: string;
  readonly projectKey: string;
  readonly name: string;
  readonly icon: DepartmentIconId;
  readonly color: DepartmentColorId;
  readonly roomId: string | null;
  readonly threadKeys: readonly string[];
  readonly collapsed: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface StoredDepartmentsState {
  readonly departments: readonly ProjectDepartment[];
}

export const PROJECT_DEPARTMENTS_STORAGE_KEY = "t3code:project-departments:v1";
const PROJECT_DEPARTMENT_ITEM_KEY_PREFIX = "t3code:project-department:v1:";
const PROJECT_DEPARTMENT_DELETED_KEY_PREFIX = "t3code:project-department-deleted:v1:";

const VALID_ICONS = new Set<DepartmentIconId>([
  "code",
  "megaphone",
  "pen",
  "compass",
  "bot",
  "shield",
]);
const VALID_COLORS = new Set<DepartmentColorId>([
  "blue",
  "emerald",
  "violet",
  "amber",
  "rose",
  "cyan",
]);

const EMPTY_STATE: StoredDepartmentsState = { departments: [] };

type StorageLike = Pick<Storage, "getItem" | "setItem"> &
  Partial<Pick<Storage, "length" | "key" | "removeItem">>;

type EnumeratedStorage = Pick<Storage, "getItem" | "setItem" | "length" | "key" | "removeItem">;

function supportsEnumeratedStorage(storage: StorageLike | null): storage is EnumeratedStorage {
  return (
    storage !== null &&
    typeof storage.length === "number" &&
    typeof storage.key === "function" &&
    typeof storage.removeItem === "function"
  );
}

function departmentItemKey(departmentId: string): string {
  return `${PROJECT_DEPARTMENT_ITEM_KEY_PREFIX}${departmentId}`;
}

function departmentDeletedKey(departmentId: string): string {
  return `${PROJECT_DEPARTMENT_DELETED_KEY_PREFIX}${departmentId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProjectDepartment(value: unknown): value is ProjectDepartment {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.projectKey === "string" &&
    value.projectKey.length > 0 &&
    typeof value.name === "string" &&
    value.name.trim().length > 0 &&
    VALID_ICONS.has(value.icon as DepartmentIconId) &&
    VALID_COLORS.has(value.color as DepartmentColorId) &&
    (value.roomId === null || typeof value.roomId === "string") &&
    Array.isArray(value.threadKeys) &&
    value.threadKeys.every((key: unknown) => typeof key === "string") &&
    typeof value.collapsed === "boolean" &&
    typeof value.createdAt === "string" &&
    typeof value.updatedAt === "string"
  );
}

type DefaultStorageResolution =
  | { readonly kind: "available"; readonly storage: StorageLike }
  | { readonly kind: "non-browser" }
  | { readonly kind: "unavailable"; readonly error: string };

function formatStorageError(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  if (isRecord(error) && typeof error.message === "string" && error.message.trim().length > 0) {
    return error.message;
  }
  return fallback;
}

function resolveDefaultStorage(): DefaultStorageResolution {
  if (typeof window === "undefined") {
    return { kind: "non-browser" };
  }
  const fallback = m(msg("Local storage is unavailable in this browser."));
  try {
    const storage = window.localStorage;
    if (
      !storage ||
      typeof storage.getItem !== "function" ||
      typeof storage.setItem !== "function"
    ) {
      return { kind: "unavailable", error: fallback };
    }
    return { kind: "available", storage };
  } catch (error) {
    return {
      kind: "unavailable",
      error: formatStorageError(error, fallback),
    };
  }
}

function defaultStorage(): StorageLike | null {
  const resolved = resolveDefaultStorage();
  return resolved.kind === "available" ? resolved.storage : null;
}

function parseDepartmentsRaw(raw: string | null): StoredDepartmentsState {
  if (!raw) return EMPTY_STATE;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.departments)) return EMPTY_STATE;
    const seen = new Set<string>();
    const departments: ProjectDepartment[] = [];
    for (const item of parsed.departments) {
      if (!isProjectDepartment(item) || seen.has(item.id)) continue;
      seen.add(item.id);
      departments.push({
        ...item,
        threadKeys: [...new Set(item.threadKeys)],
      });
    }
    return { departments };
  } catch {
    return EMPTY_STATE;
  }
}

function parseSingleDepartmentRaw(raw: string | null): ProjectDepartment | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isProjectDepartment(parsed)) return null;
    return {
      ...parsed,
      threadKeys: [...new Set(parsed.threadKeys)],
    };
  } catch {
    return null;
  }
}

function readProjectDepartmentsStorageStrict(
  explicitStorage?: StorageLike | null,
):
  | { readonly ok: true; readonly state: StoredDepartmentsState }
  | { readonly ok: false; readonly error: string } {
  let storage: StorageLike | null;
  if (explicitStorage !== undefined) {
    storage = explicitStorage;
  } else {
    const resolved = resolveDefaultStorage();
    if (resolved.kind === "unavailable") {
      return { ok: false, error: resolved.error };
    }
    storage = resolved.kind === "available" ? resolved.storage : null;
  }
  if (!storage) return { ok: true, state: getState() };
  try {
    const legacy = parseDepartmentsRaw(storage.getItem(PROJECT_DEPARTMENTS_STORAGE_KEY));
    const byId = new Map<string, ProjectDepartment>();
    for (const dept of legacy.departments) {
      byId.set(dept.id, dept);
    }
    if (supportsEnumeratedStorage(storage)) {
      const deletedIds = new Set<string>();
      const itemKeys: string[] = [];
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        if (!key) continue;
        if (key.startsWith(PROJECT_DEPARTMENT_DELETED_KEY_PREFIX)) {
          const id = key.slice(PROJECT_DEPARTMENT_DELETED_KEY_PREFIX.length);
          if (id) deletedIds.add(id);
        } else if (key.startsWith(PROJECT_DEPARTMENT_ITEM_KEY_PREFIX)) {
          itemKeys.push(key);
        }
      }
      for (const deletedId of deletedIds) {
        byId.delete(deletedId);
      }
      for (const itemKey of itemKeys) {
        const parsed = parseSingleDepartmentRaw(storage.getItem(itemKey));
        if (parsed && !deletedIds.has(parsed.id)) {
          byId.set(parsed.id, parsed);
        }
      }
    }
    return { ok: true, state: { departments: [...byId.values()] } };
  } catch (error) {
    return {
      ok: false,
      error: formatStorageError(error, m(msg("Could not save group chat."))),
    };
  }
}

export function readProjectDepartmentsStorage(
  storage: StorageLike | null = defaultStorage(),
): StoredDepartmentsState {
  if (!storage) return EMPTY_STATE;
  const result = readProjectDepartmentsStorageStrict(storage);
  return result.ok ? result.state : EMPTY_STATE;
}

export function readProjectDepartmentTombstones(
  storage: StorageLike | null = defaultStorage(),
): readonly string[] {
  if (!supportsEnumeratedStorage(storage)) return [];
  const deletedIds: string[] = [];
  try {
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (!key?.startsWith(PROJECT_DEPARTMENT_DELETED_KEY_PREFIX)) continue;
      const id = key.slice(PROJECT_DEPARTMENT_DELETED_KEY_PREFIX.length);
      if (id) deletedIds.push(id);
    }
  } catch {
    return [];
  }
  return deletedIds;
}

export type DepartmentStorageResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

export type CreateProjectDepartmentResult =
  | { readonly ok: true; readonly department: ProjectDepartment }
  | { readonly ok: false; readonly error: string; readonly commitUncertain?: true };

function writeProjectDepartmentsStorage(
  state: StoredDepartmentsState,
  explicitStorage?: StorageLike | null,
): DepartmentStorageResult {
  let storage: StorageLike | null;
  if (explicitStorage !== undefined) {
    storage = explicitStorage;
  } else {
    const resolved = resolveDefaultStorage();
    if (resolved.kind === "unavailable") {
      return { ok: false, error: resolved.error };
    }
    storage = resolved.kind === "available" ? resolved.storage : null;
  }
  if (!storage) return { ok: true };
  try {
    storage.setItem(PROJECT_DEPARTMENTS_STORAGE_KEY, JSON.stringify(state));
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: formatStorageError(error, m(msg("Could not save group chat."))),
    };
  }
}

export interface ProjectDepartmentSyncWriter extends WorkspaceOrgWriteAvailability {
  readonly upsertDepartment: (
    department: ProjectDepartment,
    expectedDepartmentUpdatedAt: string | null,
    expectedRevision: number,
  ) => Promise<DepartmentStorageResult>;
  readonly upsertDepartments: (
    updates: readonly DepartmentPersistChange[],
    expectedRevision: number,
  ) => Promise<DepartmentStorageResult>;
  readonly deleteDepartment: (departmentId: string) => Promise<DepartmentStorageResult>;
  readonly canMirrorLocalStorage?: () => boolean;
}

let cachedState: StoredDepartmentsState | undefined;
let appliedRevision: number | null = null;
const listeners = new Set<() => void>();
let syncWriter: ProjectDepartmentSyncWriter | null = null;

function canUseLocalDepartmentStorage(): boolean {
  return syncWriter === null || (syncWriter.canMirrorLocalStorage?.() ?? true);
}

type WritableDepartments = { readonly state: StoredDepartmentsState } & (
  | { readonly writer: null }
  | { readonly writer: ProjectDepartmentSyncWriter; readonly expectedRevision: number }
);

function writeDepartments<Result extends DepartmentStorageResult>(
  write: (latest: WritableDepartments) => Result | Promise<Result>,
): Promise<Result | { readonly ok: false; readonly error: string }> {
  return withWorkspaceOrgWriter(
    () => syncWriter,
    (writer) => {
      if (writer === undefined)
        return { ok: false, error: m(msg("Could not save group chat.")) } as const;
      if (writer !== null) {
        if (cachedState === undefined || appliedRevision === null) {
          return { ok: false, error: m(msg("Could not save group chat.")) } as const;
        }
        return write({ state: cachedState, writer, expectedRevision: appliedRevision });
      }
      const latest = readProjectDepartmentsStorageStrict();
      return latest.ok ? write({ state: latest.state, writer }) : latest;
    },
  );
}

export function registerProjectDepartmentSyncWriter(
  writer: ProjectDepartmentSyncWriter | null,
): void {
  if (writer !== syncWriter) appliedRevision = null;
  syncWriter = writer;
}

export function applySyncedProjectDepartments(
  snapshot: Pick<WorkspaceOrgSnapshot, "departments" | "deletedDepartmentIds" | "revision">,
  explicitStorage?: StorageLike | null,
  options?: { readonly persistLocalCache?: boolean },
): void {
  const nextState: StoredDepartmentsState = {
    departments: snapshot.departments.map((dept) => ({
      ...dept,
      threadKeys: [...new Set(dept.threadKeys)],
    })),
  };
  let storage: StorageLike | null;
  if (explicitStorage !== undefined) {
    storage = explicitStorage;
  } else {
    const resolved = resolveDefaultStorage();
    storage = resolved.kind === "available" ? resolved.storage : null;
  }
  if (storage && options?.persistLocalCache !== false) {
    try {
      if (supportsEnumeratedStorage(storage)) {
        const keptIds = new Set(nextState.departments.map((dept) => dept.id));
        const deletedSet = new Set(snapshot.deletedDepartmentIds);
        for (const dept of nextState.departments) {
          storage.setItem(departmentItemKey(dept.id), JSON.stringify(dept));
        }
        for (const deletedId of deletedSet) {
          storage.setItem(departmentDeletedKey(deletedId), "1");
        }
        const keysToRemove: string[] = [];
        for (let index = 0; index < storage.length; index += 1) {
          const key = storage.key(index);
          if (!key) continue;
          if (key === PROJECT_DEPARTMENTS_STORAGE_KEY) {
            keysToRemove.push(key);
          } else if (key.startsWith(PROJECT_DEPARTMENT_ITEM_KEY_PREFIX)) {
            const id = key.slice(PROJECT_DEPARTMENT_ITEM_KEY_PREFIX.length);
            if (!id || !keptIds.has(id)) keysToRemove.push(key);
          } else if (key.startsWith(PROJECT_DEPARTMENT_DELETED_KEY_PREFIX)) {
            const id = key.slice(PROJECT_DEPARTMENT_DELETED_KEY_PREFIX.length);
            if (!id || !deletedSet.has(id)) keysToRemove.push(key);
          }
        }
        for (const key of keysToRemove) {
          storage.removeItem(key);
        }
      } else {
        storage.setItem(PROJECT_DEPARTMENTS_STORAGE_KEY, JSON.stringify(nextState));
      }
    } catch {
      // Best-effort local cache update; in-memory state still reflects authoritative server snapshot.
    }
  }
  cachedState = nextState;
  appliedRevision = snapshot.revision;
  notifyListeners();
}

function getState(): StoredDepartmentsState {
  if (cachedState !== undefined) return cachedState;
  if (!canUseLocalDepartmentStorage()) return EMPTY_STATE;
  return (cachedState = readProjectDepartmentsStorage());
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function commitState(
  next: StoredDepartmentsState,
  explicitStorage?: StorageLike | null,
): DepartmentStorageResult {
  const result = writeProjectDepartmentsStorage(next, explicitStorage);
  if (!result.ok) {
    return result;
  }
  cachedState = next;
  notifyListeners();
  return { ok: true };
}

interface DepartmentPersistChange {
  readonly department: ProjectDepartment;
  readonly expectedDepartmentUpdatedAt: string | null;
}

async function persistDepartmentEntries(
  latest: WritableDepartments,
  updated: readonly DepartmentPersistChange[],
  nextFullState: StoredDepartmentsState,
): Promise<DepartmentStorageResult> {
  if (latest.writer !== null) {
    const first = updated[0];
    if (!first) return { ok: true };
    if (updated.length === 1) {
      const previous = latest.state.departments.find(({ id }) => id === first.department.id);
      const previousKeys = new Set(
        previous?.projectKey === first.department.projectKey ? previous.threadKeys : [],
      );
      if (first.department.threadKeys.every((key) => previousKeys.has(key))) {
        return latest.writer.upsertDepartment(
          first.department,
          first.expectedDepartmentUpdatedAt,
          latest.expectedRevision,
        );
      }
    }
    return latest.writer.upsertDepartments(updated, latest.expectedRevision);
  }
  const resolved = resolveDefaultStorage();
  if (resolved.kind === "unavailable") {
    return { ok: false, error: resolved.error };
  }
  if (resolved.kind === "non-browser") {
    cachedState = nextFullState;
    notifyListeners();
    return { ok: true };
  }
  const storage = resolved.storage;
  if (!supportsEnumeratedStorage(storage)) {
    return commitState(nextFullState, storage);
  }
  try {
    for (const change of updated) {
      storage.setItem(departmentItemKey(change.department.id), JSON.stringify(change.department));
    }
  } catch (error) {
    return {
      ok: false,
      error: formatStorageError(error, m(msg("Could not save group chat."))),
    };
  }
  const refreshed = readProjectDepartmentsStorageStrict(storage);
  cachedState = refreshed.ok ? refreshed.state : nextFullState;
  notifyListeners();
  return { ok: true };
}

async function removeDepartmentEntry(
  writer: ProjectDepartmentSyncWriter | null,
  departmentId: string,
  nextFullState: StoredDepartmentsState,
): Promise<DepartmentStorageResult> {
  if (writer !== null) return writer.deleteDepartment(departmentId);
  const resolved = resolveDefaultStorage();
  if (resolved.kind === "unavailable") {
    return { ok: false, error: resolved.error };
  }
  if (resolved.kind === "non-browser") {
    cachedState = nextFullState;
    notifyListeners();
    return { ok: true };
  }
  const storage = resolved.storage;
  if (!supportsEnumeratedStorage(storage)) {
    return commitState(nextFullState, storage);
  }
  try {
    // Write an immutable deletion tombstone before removing the item key so no concurrent update
    // from another tab can ever resurrect a deleted department.
    storage.setItem(departmentDeletedKey(departmentId), "1");
    storage.removeItem(departmentItemKey(departmentId));
  } catch (error) {
    return {
      ok: false,
      error: formatStorageError(error, m(msg("Could not save group chat."))),
    };
  }
  const refreshed = readProjectDepartmentsStorageStrict(storage);
  cachedState = refreshed.ok ? refreshed.state : nextFullState;
  notifyListeners();
  return { ok: true };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function makeDepartmentId(): string {
  return `dept-${randomUUID()}`;
}

export interface CreateProjectDepartmentInput {
  readonly id?: string;
  readonly projectKey: string;
  readonly name: string;
  readonly icon?: DepartmentIconId;
  readonly color?: DepartmentColorId;
  readonly roomId?: string | null;
  readonly threadKeys?: readonly string[];
}

export function createProjectDepartment(
  input: CreateProjectDepartmentInput,
): Promise<CreateProjectDepartmentResult> {
  return writeDepartments(async (latest) => {
    const now = new Date().toISOString();
    const trimmedName = input.name.trim() || "Department";
    const assignedKeys = new Set(input.threadKeys ?? []);
    const department: ProjectDepartment = {
      id: input.id?.trim() || makeDepartmentId(),
      projectKey: input.projectKey,
      name: trimmedName,
      icon: input.icon ?? "code",
      color: input.color ?? "blue",
      roomId: input.roomId ?? null,
      threadKeys: [...assignedKeys],
      collapsed: false,
      createdAt: now,
      updatedAt: now,
    };
    const prev = latest.state;
    // Keep each thread assigned to at most one department within the same project.
    const modifiedExisting: DepartmentPersistChange[] = [];
    const cleaned = prev.departments.map((existing) => {
      if (existing.projectKey !== input.projectKey || assignedKeys.size === 0) return existing;
      const filtered = existing.threadKeys.filter((key) => !assignedKeys.has(key));
      if (filtered.length === existing.threadKeys.length) return existing;
      const updated = { ...existing, threadKeys: filtered, updatedAt: now };
      modifiedExisting.push({
        department: updated,
        expectedDepartmentUpdatedAt: existing.updatedAt,
      });
      return updated;
    });
    const saved = await persistDepartmentEntries(
      latest,
      [...modifiedExisting, { department, expectedDepartmentUpdatedAt: null }],
      {
        departments: [...cleaned, department],
      },
    );
    if (!saved.ok) return latest.writer === null ? saved : { ...saved, commitUncertain: true };
    return { ok: true, department } as const;
  });
}

export function renameProjectDepartment(
  departmentId: string,
  nextName: string,
): Promise<DepartmentStorageResult> {
  const trimmed = nextName.trim();
  if (!trimmed) return Promise.resolve({ ok: true });
  return writeDepartments((latest) => {
    const now = new Date().toISOString();
    const prev = latest.state;
    const modified: DepartmentPersistChange[] = [];
    const next = prev.departments.map((dept) => {
      if (dept.id !== departmentId || dept.name === trimmed) return dept;
      const updated = { ...dept, name: trimmed, updatedAt: now };
      modified.push({ department: updated, expectedDepartmentUpdatedAt: dept.updatedAt });
      return updated;
    });
    return modified.length > 0
      ? persistDepartmentEntries(latest, modified, { departments: next })
      : { ok: true };
  });
}

export function toggleProjectDepartmentCollapsed(
  departmentId: string,
): Promise<DepartmentStorageResult> {
  return writeDepartments((latest) => {
    const now = new Date().toISOString();
    const prev = latest.state;
    const modified: DepartmentPersistChange[] = [];
    const next = prev.departments.map((dept) => {
      if (dept.id !== departmentId) return dept;
      const updated = { ...dept, collapsed: !dept.collapsed, updatedAt: now };
      modified.push({ department: updated, expectedDepartmentUpdatedAt: dept.updatedAt });
      return updated;
    });
    return modified.length > 0
      ? persistDepartmentEntries(latest, modified, { departments: next })
      : { ok: true };
  });
}

export function deleteProjectDepartment(departmentId: string): Promise<DepartmentStorageResult> {
  return writeDepartments((latest) => {
    const prev = latest.state;
    const next = prev.departments.filter((dept) => dept.id !== departmentId);
    if (latest.writer !== null || next.length !== prev.departments.length) {
      return removeDepartmentEntry(latest.writer, departmentId, { departments: next });
    }
    cachedState = prev;
    return { ok: true };
  });
}

export function assignThreadToProjectDepartment(
  projectKey: string,
  threadKey: string,
  departmentId: string | null,
): Promise<DepartmentStorageResult> {
  return writeDepartments((latest) => {
    const now = new Date().toISOString();
    const prev = latest.state;
    const target = prev.departments.find(
      (dept) => dept.projectKey === projectKey && dept.id === departmentId,
    );
    if (departmentId !== null && !target) {
      return { ok: false, error: m(msg("Could not save group chat.")) };
    }
    const modified: DepartmentPersistChange[] = [];
    const next = prev.departments.map((dept) => {
      if (dept.projectKey !== projectKey) return dept;
      const hasThread = dept.threadKeys.includes(threadKey);
      if (dept.id === departmentId) {
        if (hasThread) return dept;
        const updated = { ...dept, threadKeys: [...dept.threadKeys, threadKey], updatedAt: now };
        modified.push({ department: updated, expectedDepartmentUpdatedAt: dept.updatedAt });
        return updated;
      }
      if (!hasThread) return dept;
      const updated = {
        ...dept,
        threadKeys: dept.threadKeys.filter((key) => key !== threadKey),
        updatedAt: now,
      };
      modified.push({ department: updated, expectedDepartmentUpdatedAt: dept.updatedAt });
      return updated;
    });
    // Validate the destination in the same commit even if it already contains the thread.
    if (
      latest.writer &&
      target &&
      modified.length > 0 &&
      !modified.some(({ department }) => department.id === target.id)
    ) {
      modified.push({ department: target, expectedDepartmentUpdatedAt: target.updatedAt });
    }
    return modified.length > 0
      ? persistDepartmentEntries(latest, modified, { departments: next })
      : { ok: true };
  });
}

export function removeThreadFromAllProjectDepartments(
  threadKey: string,
): Promise<DepartmentStorageResult> {
  return writeDepartments((latest) => {
    const now = new Date().toISOString();
    const prev = latest.state;
    const modified: DepartmentPersistChange[] = [];
    const next = prev.departments.map((dept) => {
      if (!dept.threadKeys.includes(threadKey)) return dept;
      const updated = {
        ...dept,
        threadKeys: dept.threadKeys.filter((key) => key !== threadKey),
        updatedAt: now,
      };
      modified.push({ department: updated, expectedDepartmentUpdatedAt: dept.updatedAt });
      return updated;
    });
    return modified.length > 0
      ? persistDepartmentEntries(latest, modified, { departments: next })
      : { ok: true };
  });
}

export function linkProjectDepartmentRoom(
  departmentId: string,
  roomId: string | null,
): Promise<DepartmentStorageResult> {
  return writeDepartments((latest) => {
    const now = new Date().toISOString();
    const prev = latest.state;
    const modified: DepartmentPersistChange[] = [];
    const next = prev.departments.map((dept) => {
      if (dept.id !== departmentId || dept.roomId === roomId) return dept;
      const updated = { ...dept, roomId, updatedAt: now };
      modified.push({ department: updated, expectedDepartmentUpdatedAt: dept.updatedAt });
      return updated;
    });
    return modified.length > 0
      ? persistDepartmentEntries(latest, modified, { departments: next })
      : { ok: true };
  });
}

export function clearDeletedRoomFromDepartments(roomId: string): Promise<DepartmentStorageResult> {
  return writeDepartments((latest) => {
    const now = new Date().toISOString();
    const prev = latest.state;
    const modified: DepartmentPersistChange[] = [];
    const next = prev.departments.map((dept) => {
      if (dept.roomId !== roomId) return dept;
      const updated = { ...dept, roomId: null, updatedAt: now };
      modified.push({ department: updated, expectedDepartmentUpdatedAt: dept.updatedAt });
      return updated;
    });
    return modified.length > 0
      ? persistDepartmentEntries(latest, modified, { departments: next })
      : { ok: true };
  });
}

export function getProjectDepartmentsSnapshot(): readonly ProjectDepartment[] {
  return getState().departments;
}

export function useProjectDepartments(): readonly ProjectDepartment[] {
  return useSyncExternalStore(
    subscribe,
    () => getState().departments,
    () => EMPTY_STATE.departments,
  );
}

export function resetProjectDepartmentsForTests(
  storage: StorageLike | null = defaultStorage(),
): void {
  cachedState = EMPTY_STATE;
  appliedRevision = null;
  if (storage) {
    try {
      storage.setItem(PROJECT_DEPARTMENTS_STORAGE_KEY, JSON.stringify(EMPTY_STATE));
      if (supportsEnumeratedStorage(storage)) {
        const keysToRemove: string[] = [];
        for (let index = 0; index < storage.length; index += 1) {
          const key = storage.key(index);
          if (
            key?.startsWith(PROJECT_DEPARTMENT_ITEM_KEY_PREFIX) ||
            key?.startsWith(PROJECT_DEPARTMENT_DELETED_KEY_PREFIX)
          ) {
            keysToRemove.push(key);
          }
        }
        for (const key of keysToRemove) {
          storage.removeItem(key);
        }
      }
    } catch {
      // ignore
    }
  }
  notifyListeners();
}
