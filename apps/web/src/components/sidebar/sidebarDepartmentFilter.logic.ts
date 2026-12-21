import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isDelegatedAppThread } from "@t3tools/contracts";
import { createStore, useStore } from "zustand";

import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import type { ProjectDepartment } from "../../state/departments/storage";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import type { SidebarDepartmentStatusDot } from "./SidebarDepartmentHeader";

export type SidebarDepartmentFilter =
  | { readonly kind: "all" }
  | { readonly kind: "unassigned" }
  | { readonly kind: "department"; readonly departmentId: string };

export const SIDEBAR_DEPARTMENT_FILTER_ALL: SidebarDepartmentFilter = { kind: "all" };
export const SIDEBAR_DEPARTMENT_FILTER_UNASSIGNED: SidebarDepartmentFilter = {
  kind: "unassigned",
};

export const SIDEBAR_DEPARTMENT_FILTER_STORAGE_KEY = "t3code:sidebar-department-filter:v1";
export const MAX_PERSISTED_DEPARTMENT_FILTER_PROJECTS = 60;

const DEPARTMENT_FILTER_PREFIX = "department:";

export function departmentFilterForId(departmentId: string): SidebarDepartmentFilter {
  const trimmed = departmentId.trim();
  return trimmed.length > 0
    ? { kind: "department", departmentId: trimmed }
    : SIDEBAR_DEPARTMENT_FILTER_ALL;
}

export function isSameSidebarDepartmentFilter(
  left: SidebarDepartmentFilter,
  right: SidebarDepartmentFilter,
): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "department" && right.kind === "department") {
    return left.departmentId === right.departmentId;
  }
  return true;
}

export function toggleSidebarDepartmentFilter(
  current: SidebarDepartmentFilter,
  target: SidebarDepartmentFilter,
): SidebarDepartmentFilter {
  if (target.kind === "all") return SIDEBAR_DEPARTMENT_FILTER_ALL;
  if (isSameSidebarDepartmentFilter(current, target)) return SIDEBAR_DEPARTMENT_FILTER_ALL;
  return target;
}

export function shouldFlattenDepartmentFolders(filter: SidebarDepartmentFilter): boolean {
  return filter.kind !== "all";
}

export interface SidebarFolderDepartmentBucket<TThread> {
  readonly department: ProjectDepartment;
  readonly threads: readonly TThread[];
  readonly visibleThreads: readonly TThread[];
  readonly hiddenThreads: readonly TThread[];
}

export interface SidebarFolderDepartmentLayout<TThread> {
  readonly departments: readonly SidebarFolderDepartmentBucket<TThread>[];
  readonly unassignedThreads: readonly TThread[];
  readonly visibleThreads: readonly TThread[];
}

export function resolveSidebarFolderDepartmentLayout<
  TThread extends Pick<EnvironmentThreadShell, "environmentId" | "id">,
>(input: {
  readonly projectKey: string;
  readonly folderCollapsed: boolean;
  readonly flattenDepartmentFolders: boolean;
  readonly threads: readonly TThread[];
  readonly departments: readonly ProjectDepartment[];
  readonly routeRowThreadKey: string | null;
}): SidebarFolderDepartmentLayout<TThread> {
  const folderDepartments =
    input.folderCollapsed || input.flattenDepartmentFolders
      ? []
      : input.departments.filter((dept) => dept.projectKey === input.projectKey);

  if (folderDepartments.length === 0) {
    return {
      departments: [],
      unassignedThreads: input.threads,
      visibleThreads: input.threads,
    };
  }

  const assignedKeys = new Set<string>();
  const buckets: SidebarFolderDepartmentBucket<TThread>[] = [];
  const visibleThreads: TThread[] = [];

  for (const dept of folderDepartments) {
    const deptKeySet = new Set(dept.threadKeys);
    const deptThreads: TThread[] = [];
    for (const thread of input.threads) {
      const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      if (!deptKeySet.has(key) || assignedKeys.has(key)) continue;
      assignedKeys.add(key);
      deptThreads.push(thread);
    }
    const visibleDeptThreads = dept.collapsed
      ? deptThreads.filter(
          (thread) =>
            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) ===
            input.routeRowThreadKey,
        )
      : deptThreads;
    const hiddenDeptThreads = dept.collapsed
      ? deptThreads.filter(
          (thread) =>
            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) !==
            input.routeRowThreadKey,
        )
      : [];
    buckets.push({
      department: dept,
      threads: deptThreads,
      visibleThreads: visibleDeptThreads,
      hiddenThreads: hiddenDeptThreads,
    });
    visibleThreads.push(...visibleDeptThreads);
  }

  const unassignedThreads: TThread[] = [];
  for (const thread of input.threads) {
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    if (assignedKeys.has(key)) continue;
    unassignedThreads.push(thread);
    visibleThreads.push(thread);
  }

  return {
    departments: buckets,
    unassignedThreads,
    visibleThreads,
  };
}

export function encodeSidebarDepartmentFilter(filter: SidebarDepartmentFilter): string {
  switch (filter.kind) {
    case "all":
      return "all";
    case "unassigned":
      return "unassigned";
    case "department":
      return `${DEPARTMENT_FILTER_PREFIX}${filter.departmentId}`;
  }
}

export function decodeSidebarDepartmentFilter(raw: unknown): SidebarDepartmentFilter {
  if (raw === "unassigned") return SIDEBAR_DEPARTMENT_FILTER_UNASSIGNED;
  if (typeof raw === "string" && raw.startsWith(DEPARTMENT_FILTER_PREFIX)) {
    const id = raw.slice(DEPARTMENT_FILTER_PREFIX.length).trim();
    if (id.length > 0) return { kind: "department", departmentId: id };
  }
  return SIDEBAR_DEPARTMENT_FILTER_ALL;
}

export interface SidebarDepartmentFilterChip {
  readonly department: ProjectDepartment;
  readonly threadCount: number;
  readonly statusDot: SidebarDepartmentStatusDot;
  /** Non-null only when `department.roomId` is non-empty and exists in `existingRoomIds` (if supplied). */
  readonly validRoomId: string | null;
}

export interface SidebarDepartmentFilterModel {
  /** Visible ONLY when a single project is scoped AND that project has at least one department. */
  readonly visible: boolean;
  readonly projectGroup: SidebarProjectSnapshot | null;
  readonly projectKey: string | null;
  readonly allCount: number;
  readonly allStatusDot: SidebarDepartmentStatusDot;
  readonly departments: readonly SidebarDepartmentFilterChip[];
  readonly unassignedCount: number;
  readonly unassignedStatusDot: SidebarDepartmentStatusDot;
  /** Converged filter: automatically falls back to `all` when department is deleted or unassigned becomes empty. */
  readonly activeFilter: SidebarDepartmentFilter;
  /** Selected department metadata when `activeFilter.kind === "department"`. */
  readonly activeDepartmentChip: SidebarDepartmentFilterChip | null;
}

const HIDDEN_FILTER_MODEL: SidebarDepartmentFilterModel = {
  visible: false,
  projectGroup: null,
  projectKey: null,
  allCount: 0,
  allStatusDot: null,
  departments: [],
  unassignedCount: 0,
  unassignedStatusDot: null,
  activeFilter: SIDEBAR_DEPARTMENT_FILTER_ALL,
  activeDepartmentChip: null,
};

function isCountedDepartmentThread(
  thread: Pick<
    EnvironmentThreadShell,
    | "environmentId"
    | "id"
    | "lineage"
    | "delegatedFrom"
    | "deletedAt"
    | "archivedAt"
    | "settledOverride"
  >,
  delegatedUnderParent: ReadonlySet<string>,
  hiddenThreadKeys: ReadonlySet<string> | undefined,
): boolean {
  if (thread.deletedAt !== null || thread.archivedAt !== null) return false;
  // Matches partitionSidebarThreads: imported legacy threads can carry a historical settledAt
  // while remaining active (`settledOverride !== "settled"`), so only settledOverride excludes them.
  if (thread.settledOverride === "settled") return false;
  if (
    isDelegatedAppThread({
      lineage: thread.lineage,
      delegatedFrom: thread.delegatedFrom ?? undefined,
    })
  ) {
    return false;
  }
  const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  if (delegatedUnderParent.has(key)) return false;
  if (hiddenThreadKeys?.has(key)) return false;
  return true;
}

export function buildDepartmentThreadKeyMap(
  departments: readonly ProjectDepartment[],
  projectKey: string,
): ReadonlyMap<string, string> {
  const ownerByThreadKey = new Map<string, string>();
  for (const dept of departments) {
    if (dept.projectKey !== projectKey) continue;
    for (const threadKey of dept.threadKeys) {
      if (!ownerByThreadKey.has(threadKey)) {
        ownerByThreadKey.set(threadKey, dept.id);
      }
    }
  }
  return ownerByThreadKey;
}

export function threadMatchesSidebarDepartmentFilter(input: {
  readonly threadKey: string;
  readonly filter: SidebarDepartmentFilter;
  readonly ownerDepartmentByThreadKey: ReadonlyMap<string, string>;
}): boolean {
  const { threadKey, filter, ownerDepartmentByThreadKey } = input;
  switch (filter.kind) {
    case "all":
      return true;
    case "unassigned":
      return !ownerDepartmentByThreadKey.has(threadKey);
    case "department":
      return ownerDepartmentByThreadKey.get(threadKey) === filter.departmentId;
  }
}

export function resolveEffectiveDepartmentFilter(input: {
  readonly requestedFilter: SidebarDepartmentFilter;
  readonly visible: boolean;
  readonly departments: readonly SidebarDepartmentFilterChip[];
  readonly unassignedCount: number;
}): {
  readonly activeFilter: SidebarDepartmentFilter;
  readonly activeDepartmentChip: SidebarDepartmentFilterChip | null;
} {
  if (!input.visible || input.requestedFilter.kind === "all") {
    return { activeFilter: SIDEBAR_DEPARTMENT_FILTER_ALL, activeDepartmentChip: null };
  }
  if (input.requestedFilter.kind === "unassigned") {
    return input.unassignedCount > 0
      ? { activeFilter: SIDEBAR_DEPARTMENT_FILTER_UNASSIGNED, activeDepartmentChip: null }
      : { activeFilter: SIDEBAR_DEPARTMENT_FILTER_ALL, activeDepartmentChip: null };
  }
  const targetDepartmentId = input.requestedFilter.departmentId;
  const matched =
    input.departments.find((chip) => chip.department.id === targetDepartmentId) ?? null;
  if (!matched) {
    return { activeFilter: SIDEBAR_DEPARTMENT_FILTER_ALL, activeDepartmentChip: null };
  }
  return {
    activeFilter: input.requestedFilter,
    activeDepartmentChip: matched,
  };
}

export function deriveSidebarDepartmentFilterModel(input: {
  readonly scopedProjectGroups: readonly SidebarProjectSnapshot[];
  readonly departments: readonly ProjectDepartment[];
  readonly threads: readonly EnvironmentThreadShell[];
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly localLastVisitedAtById: Readonly<Record<string, string>>;
  readonly requestedFilter: SidebarDepartmentFilter;
  readonly existingRoomIds?: ReadonlySet<string> | undefined;
  readonly hiddenThreadKeys?: ReadonlySet<string> | undefined;
  readonly muteAgentTriggeredCompletions?: boolean | undefined;
}): SidebarDepartmentFilterModel {
  if (input.scopedProjectGroups.length !== 1) {
    return HIDDEN_FILTER_MODEL;
  }

  const projectGroup = input.scopedProjectGroups[0]!;
  const projectKey = projectGroup.projectKey;
  const projectDepartments = input.departments.filter((dept) => dept.projectKey === projectKey);
  if (projectDepartments.length === 0) {
    return HIDDEN_FILTER_MODEL;
  }

  const memberPhysicalKeys = new Set(
    projectGroup.memberProjectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`),
  );
  const ownerByThreadKey = buildDepartmentThreadKeyMap(projectDepartments, projectKey);
  type EnrichedDepartmentThread = Omit<EnvironmentThreadShell, "lastVisitedAt"> & {
    readonly lastVisitedAt: string | undefined;
  };
  const threadsByDeptId = new Map<string, EnrichedDepartmentThread[]>();
  for (const dept of projectDepartments) {
    threadsByDeptId.set(dept.id, []);
  }
  const allProjectThreads: EnrichedDepartmentThread[] = [];
  const unassignedThreads: EnrichedDepartmentThread[] = [];

  for (const thread of input.threads) {
    if (!memberPhysicalKeys.has(`${thread.environmentId}:${thread.projectId}`)) continue;
    if (!isCountedDepartmentThread(thread, input.delegatedUnderParent, input.hiddenThreadKeys)) {
      continue;
    }
    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const enriched: EnrichedDepartmentThread = {
      ...thread,
      lastVisitedAt: resolveThreadLastVisitedAt(
        thread.lastVisitedAt,
        input.localLastVisitedAtById[threadKey],
      ),
    };
    allProjectThreads.push(enriched);
    const ownerDeptId = ownerByThreadKey.get(threadKey);
    if (ownerDeptId !== undefined) {
      threadsByDeptId.get(ownerDeptId)?.push(enriched);
    } else {
      unassignedThreads.push(enriched);
    }
  }

  const dotOptions = {
    muteAgentTriggeredCompletions: input.muteAgentTriggeredCompletions ?? false,
  };

  const departmentChips: SidebarDepartmentFilterChip[] = projectDepartments.map((dept) => {
    const deptThreads = threadsByDeptId.get(dept.id) ?? [];
    const rawRoomId = dept.roomId?.trim() || null;
    const validRoomId =
      rawRoomId !== null &&
      (input.existingRoomIds === undefined || input.existingRoomIds.has(rawRoomId))
        ? rawRoomId
        : null;
    return {
      department: dept,
      threadCount: deptThreads.length,
      statusDot: resolveSidebarFolderDot(deptThreads, dotOptions),
      validRoomId,
    };
  });

  const resolved = resolveEffectiveDepartmentFilter({
    requestedFilter: input.requestedFilter,
    visible: true,
    departments: departmentChips,
    unassignedCount: unassignedThreads.length,
  });

  return {
    visible: true,
    projectGroup,
    projectKey,
    allCount: allProjectThreads.length,
    allStatusDot: resolveSidebarFolderDot(allProjectThreads, dotOptions),
    departments: departmentChips,
    unassignedCount: unassignedThreads.length,
    unassignedStatusDot: resolveSidebarFolderDot(unassignedThreads, dotOptions),
    activeFilter: resolved.activeFilter,
    activeDepartmentChip: resolved.activeDepartmentChip,
  };
}

export function filterThreadsBySidebarDepartment<
  T extends Pick<EnvironmentThreadShell, "environmentId" | "id">,
>(input: {
  readonly threads: readonly T[];
  readonly projectKey: string | null;
  readonly filter: SidebarDepartmentFilter;
  readonly departments: readonly ProjectDepartment[];
}): readonly T[] {
  if (input.projectKey === null || input.filter.kind === "all") {
    return input.threads;
  }
  const projectDepartments = input.departments.filter(
    (dept) => dept.projectKey === input.projectKey,
  );
  if (projectDepartments.length === 0) {
    return input.threads;
  }
  if (input.filter.kind === "department") {
    const targetDepartmentId = input.filter.departmentId;
    const exists = projectDepartments.some((dept) => dept.id === targetDepartmentId);
    if (!exists) return input.threads;
  }
  const ownerByThreadKey = buildDepartmentThreadKeyMap(projectDepartments, input.projectKey);
  return input.threads.filter((thread) =>
    threadMatchesSidebarDepartmentFilter({
      threadKey: scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      filter: input.filter,
      ownerDepartmentByThreadKey: ownerByThreadKey,
    }),
  );
}

export interface SidebarDepartmentFilterStorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem?: (key: string) => void;
}

interface PersistedDepartmentFilterMap {
  readonly version: 1;
  readonly byProjectKey: Readonly<Record<string, string>>;
}

function getDefaultStorage(): SidebarDepartmentFilterStorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function decodePersistedSidebarDepartmentFilters(
  rawJson: string | null,
): Record<string, SidebarDepartmentFilter> {
  if (!rawJson) return {};
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!isPlainRecord(parsed) || parsed.version !== 1 || !isPlainRecord(parsed.byProjectKey)) {
      return {};
    }
    const result: Record<string, SidebarDepartmentFilter> = {};
    for (const [projectKey, encoded] of Object.entries(parsed.byProjectKey)) {
      if (projectKey.trim().length === 0) continue;
      const decoded = decodeSidebarDepartmentFilter(encoded);
      if (decoded.kind !== "all") {
        result[projectKey] = decoded;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function encodePersistedMap(
  filters: Readonly<Record<string, SidebarDepartmentFilter>>,
): PersistedDepartmentFilterMap {
  const entries = Object.entries(filters)
    .filter(([key, value]) => key.trim().length > 0 && value.kind !== "all")
    .slice(-MAX_PERSISTED_DEPARTMENT_FILTER_PROJECTS);
  const byProjectKey: Record<string, string> = {};
  for (const [key, value] of entries) {
    byProjectKey[key] = encodeSidebarDepartmentFilter(value);
  }
  return { version: 1, byProjectKey };
}

export interface SidebarDepartmentFilterStoreState {
  readonly byProjectKey: Readonly<Record<string, SidebarDepartmentFilter>>;
  readonly getFilter: (projectKey: string | null) => SidebarDepartmentFilter;
  readonly setFilter: (projectKey: string | null, filter: SidebarDepartmentFilter) => void;
  readonly toggleFilter: (projectKey: string | null, target: SidebarDepartmentFilter) => void;
  readonly clearProjectFilter: (projectKey: string | null) => void;
  readonly clearDeletedDepartmentFilter: (projectKey: string, departmentId: string) => void;
}

export function createSidebarDepartmentFilterStore(options?: {
  readonly storage?: SidebarDepartmentFilterStorageLike | null | undefined;
  readonly storageKey?: string | undefined;
}) {
  const storage = options?.storage !== undefined ? options.storage : getDefaultStorage();
  const storageKey = options?.storageKey ?? SIDEBAR_DEPARTMENT_FILTER_STORAGE_KEY;

  let storageDegraded = storage === null;
  let initialMap: Record<string, SidebarDepartmentFilter> = {};
  if (storage) {
    try {
      initialMap = decodePersistedSidebarDepartmentFilters(storage.getItem(storageKey));
    } catch {
      storageDegraded = true;
    }
  }

  return createStore<SidebarDepartmentFilterStoreState>((set, get) => {
    const readLatestMap = (
      fallback: Readonly<Record<string, SidebarDepartmentFilter>>,
    ): Record<string, SidebarDepartmentFilter> => {
      if (!storage || storageDegraded) return { ...fallback };
      try {
        return decodePersistedSidebarDepartmentFilters(storage.getItem(storageKey));
      } catch {
        storageDegraded = true;
        return { ...fallback };
      }
    };

    const writeProjectFilter = (
      latest: Readonly<Record<string, SidebarDepartmentFilter>>,
      projectKey: string,
      filter: SidebarDepartmentFilter,
    ): Record<string, SidebarDepartmentFilter> => {
      // Re-insert key at end so most recently used project scopes survive bounded trimming.
      const merged: Record<string, SidebarDepartmentFilter> = {};
      for (const [existingKey, existingValue] of Object.entries(latest)) {
        if (existingKey !== projectKey && existingValue.kind !== "all") {
          merged[existingKey] = existingValue;
        }
      }
      if (filter.kind !== "all") {
        merged[projectKey] = filter;
      }

      if (storage && !storageDegraded) {
        try {
          const persisted = encodePersistedMap(merged);
          if (Object.keys(persisted.byProjectKey).length === 0) {
            if (typeof storage.removeItem === "function") {
              storage.removeItem(storageKey);
            } else {
              storage.setItem(storageKey, JSON.stringify(persisted));
            }
          } else {
            storage.setItem(storageKey, JSON.stringify(persisted));
          }
        } catch {
          storageDegraded = true;
        }
      }
      return merged;
    };

    return {
      byProjectKey: initialMap,

      getFilter: (projectKey) => {
        if (!projectKey) return SIDEBAR_DEPARTMENT_FILTER_ALL;
        return get().byProjectKey[projectKey] ?? SIDEBAR_DEPARTMENT_FILTER_ALL;
      },

      setFilter: (projectKey, filter) => {
        if (!projectKey) return;
        set((state) => {
          const latest = readLatestMap(state.byProjectKey);
          const nextByProjectKey = writeProjectFilter(latest, projectKey, filter);
          return { byProjectKey: nextByProjectKey };
        });
      },

      toggleFilter: (projectKey, target) => {
        if (!projectKey) return;
        set((state) => {
          const latest = readLatestMap(state.byProjectKey);
          const current =
            latest[projectKey] ?? state.byProjectKey[projectKey] ?? SIDEBAR_DEPARTMENT_FILTER_ALL;
          const nextFilter = toggleSidebarDepartmentFilter(current, target);
          const nextByProjectKey = writeProjectFilter(latest, projectKey, nextFilter);
          return { byProjectKey: nextByProjectKey };
        });
      },

      clearProjectFilter: (projectKey) => {
        if (!projectKey) return;
        get().setFilter(projectKey, SIDEBAR_DEPARTMENT_FILTER_ALL);
      },

      clearDeletedDepartmentFilter: (projectKey, departmentId) => {
        if (!projectKey || !departmentId) return;
        set((state) => {
          const latest = readLatestMap(state.byProjectKey);
          const current = latest[projectKey] ?? state.byProjectKey[projectKey];
          if (current?.kind !== "department" || current.departmentId !== departmentId) {
            return state;
          }
          const nextByProjectKey = writeProjectFilter(
            latest,
            projectKey,
            SIDEBAR_DEPARTMENT_FILTER_ALL,
          );
          return { byProjectKey: nextByProjectKey };
        });
      },
    };
  });
}

export const sidebarDepartmentFilterStore = createSidebarDepartmentFilterStore();

export function useSidebarDepartmentFilter(projectKey: string | null): {
  readonly filter: SidebarDepartmentFilter;
  readonly setFilter: (next: SidebarDepartmentFilter) => void;
  readonly toggleFilter: (target: SidebarDepartmentFilter) => void;
  readonly clearFilter: () => void;
} {
  const filter = useStore(sidebarDepartmentFilterStore, (state) =>
    projectKey
      ? (state.byProjectKey[projectKey] ?? SIDEBAR_DEPARTMENT_FILTER_ALL)
      : SIDEBAR_DEPARTMENT_FILTER_ALL,
  );
  return {
    filter,
    setFilter: (next) => sidebarDepartmentFilterStore.getState().setFilter(projectKey, next),
    toggleFilter: (target) =>
      sidebarDepartmentFilterStore.getState().toggleFilter(projectKey, target),
    clearFilter: () => sidebarDepartmentFilterStore.getState().clearProjectFilter(projectKey),
  };
}
