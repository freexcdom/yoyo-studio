import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import type { ProjectDepartment } from "../../state/departments/storage";
import {
  buildDepartmentThreadKeyMap,
  createSidebarDepartmentFilterStore,
  decodePersistedSidebarDepartmentFilters,
  decodeSidebarDepartmentFilter,
  departmentFilterForId,
  deriveSidebarDepartmentFilterModel,
  encodeSidebarDepartmentFilter,
  filterThreadsBySidebarDepartment,
  isSameSidebarDepartmentFilter,
  MAX_PERSISTED_DEPARTMENT_FILTER_PROJECTS,
  resolveEffectiveDepartmentFilter,
  resolveSidebarFolderDepartmentLayout,
  shouldFlattenDepartmentFolders,
  SIDEBAR_DEPARTMENT_FILTER_ALL,
  SIDEBAR_DEPARTMENT_FILTER_STORAGE_KEY,
  SIDEBAR_DEPARTMENT_FILTER_UNASSIGNED,
  sidebarDepartmentFilterStore,
  threadMatchesSidebarDepartmentFilter,
  toggleSidebarDepartmentFilter,
  useSidebarDepartmentFilter,
  type SidebarDepartmentFilterStorageLike,
} from "./sidebarDepartmentFilter.logic";

const ENV_LOCAL = EnvironmentId.make("env-local");
const ENV_REMOTE = EnvironmentId.make("env-remote");
const PROJECT_A = ProjectId.make("proj-a");
const PROJECT_B = ProjectId.make("proj-b");
const PROJECT_KEY_A = `${ENV_LOCAL}:${PROJECT_A}`;
const PROJECT_KEY_B = `${ENV_REMOTE}:${PROJECT_A}`;
const T0 = "2026-11-28T10:00:00.000Z";
const T1 = "2026-11-28T10:05:00.000Z";

function makeProjectGroup(overrides: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectKey: string;
  readonly displayName: string;
}): SidebarProjectSnapshot {
  return {
    id: overrides.projectId,
    environmentId: overrides.environmentId,
    name: overrides.displayName,
    cwd: "/repo/app",
    projectKey: overrides.projectKey,
    displayName: overrides.displayName,
    groupedProjectCount: 1,
    environmentPresence: "local-only",
    allRemoteMembersAreDesktopLocal: true,
    allRemoteMembersAreWsl: false,
    memberProjects: [],
    memberProjectRefs: [scopeProjectRef(overrides.environmentId, overrides.projectId)],
    remoteEnvironmentLabels: [],
    pinned: false,
    archived: false,
  } as unknown as SidebarProjectSnapshot;
}

function makeDepartment(
  overrides: Partial<ProjectDepartment> & {
    readonly id: string;
    readonly projectKey: string;
    readonly name: string;
  },
): ProjectDepartment {
  return {
    icon: "code",
    color: "blue",
    roomId: null,
    threadKeys: [],
    collapsed: false,
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

function makeThread(overrides: {
  readonly environmentId?: EnvironmentId;
  readonly projectId?: ProjectId;
  readonly id: string;
  readonly status?: "idle" | "running" | "error";
  readonly hasPendingApprovals?: boolean;
  readonly hasPendingUserInput?: boolean;
  readonly settledAt?: string | null;
  readonly settledOverride?: "settled" | "active" | null;
  readonly deletedAt?: string | null;
  readonly archivedAt?: string | null;
  readonly latestTurnCompletedAt?: string | null;
  readonly lastVisitedAt?: string | null;
  readonly delegated?: boolean;
}): EnvironmentThreadShell {
  const environmentId = overrides.environmentId ?? ENV_LOCAL;
  const projectId = overrides.projectId ?? PROJECT_A;
  const threadId = ThreadId.make(overrides.id);
  const status = overrides.status ?? "idle";
  return {
    environmentId,
    projectId,
    id: threadId,
    title: `Thread ${overrides.id}`,
    createdAt: T0,
    updatedAt: T1,
    deletedAt: overrides.deletedAt ?? null,
    archivedAt: overrides.archivedAt ?? null,
    settledAt: overrides.settledAt ?? null,
    settledOverride: overrides.settledOverride ?? null,
    lastVisitedAt: overrides.lastVisitedAt ?? T0,
    hasPendingApprovals: overrides.hasPendingApprovals ?? false,
    hasPendingUserInput: overrides.hasPendingUserInput ?? false,
    pendingSubagentRequest: null,
    hasActionableProposedPlan: false,
    limitRecovery: null,
    workflowRun: null,
    lineage: overrides.delegated
      ? {
          rootThreadId: ThreadId.make("parent-1"),
          parentThreadId: ThreadId.make("parent-1"),
          relationshipToParent: "subagent",
        }
      : {
          rootThreadId: threadId,
          parentThreadId: null,
          relationshipToParent: null,
        },
    delegatedFrom: null,
    runtime:
      status === "running"
        ? { status: "running", activeRunId: "run-1", activityStartedAt: T0 }
        : status === "error"
          ? { status: "failed", lastErrorClass: null }
          : null,
    latestRun:
      status === "error"
        ? {
            id: "run-err",
            status: "failed",
            startedAt: T0,
            completedAt: T1,
            createdBy: "user",
          }
        : overrides.latestTurnCompletedAt
          ? {
              id: "run-done",
              status: "completed",
              startedAt: T0,
              completedAt: overrides.latestTurnCompletedAt,
              createdBy: "user",
            }
          : null,
  } as unknown as EnvironmentThreadShell;
}

function makeMemoryStorage() {
  const map = new Map<string, string>();
  const storage: SidebarDepartmentFilterStorageLike = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
  return { map, storage };
}

describe("sidebarDepartmentFilter.logic", () => {
  it("hides the filter bar for all-projects, multi-project, or zero-department scopes and shows accurate counts, status dots, and room validity for a single project", () => {
    const groupA = makeProjectGroup({
      environmentId: ENV_LOCAL,
      projectId: PROJECT_A,
      projectKey: PROJECT_KEY_A,
      displayName: "Local App",
    });
    const groupRemoteSamePath = makeProjectGroup({
      environmentId: ENV_REMOTE,
      projectId: PROJECT_A,
      projectKey: PROJECT_KEY_B,
      displayName: "Remote App",
    });

    const t1 = makeThread({ id: "t1", hasPendingApprovals: true });
    const t2 = makeThread({ id: "t2", status: "error" });
    const t3 = makeThread({ id: "t3", latestTurnCompletedAt: T1, lastVisitedAt: T0 });
    const t4 = makeThread({ id: "t4", status: "running" });
    const tUnassigned = makeThread({ id: "t5" });
    const tSettled = makeThread({ id: "t-settled", settledAt: T1, settledOverride: "settled" });
    const tDelegated = makeThread({ id: "t-sub", delegated: true });
    const tRemote = makeThread({ environmentId: ENV_REMOTE, projectId: PROJECT_A, id: "t-remote" });

    const k1 = scopedThreadKey(scopeThreadRef(ENV_LOCAL, ThreadId.make("t1")));
    const k2 = scopedThreadKey(scopeThreadRef(ENV_LOCAL, ThreadId.make("t2")));
    const k3 = scopedThreadKey(scopeThreadRef(ENV_LOCAL, ThreadId.make("t3")));
    const k4 = scopedThreadKey(scopeThreadRef(ENV_LOCAL, ThreadId.make("t4")));
    const kSettled = scopedThreadKey(scopeThreadRef(ENV_LOCAL, ThreadId.make("t-settled")));

    const deptFe = makeDepartment({
      id: "dept-fe",
      projectKey: PROJECT_KEY_A,
      name: "Frontend",
      roomId: "room-fe",
      threadKeys: [k1, k2, kSettled],
      collapsed: true,
    });
    const deptOps = makeDepartment({
      id: "dept-ops",
      projectKey: PROJECT_KEY_A,
      name: "Ops",
      roomId: "room-deleted",
      threadKeys: [k3, k4],
    });
    const deptOtherEnv = makeDepartment({
      id: "dept-remote",
      projectKey: PROJECT_KEY_B,
      name: "Frontend",
      roomId: "room-remote",
      threadKeys: [scopedThreadKey(scopeThreadRef(ENV_REMOTE, ThreadId.make("t-remote")))],
    });

    const allThreads = [t1, t2, t3, t4, tUnassigned, tSettled, tDelegated, tRemote];
    const allDepts = [deptFe, deptOps, deptOtherEnv];
    const existingRoomIds = new Set(["room-fe", "room-remote"]);

    // Hidden when All projects ([]) or Multi-project ([groupA, groupRemoteSamePath]).
    expect(
      deriveSidebarDepartmentFilterModel({
        scopedProjectGroups: [],
        departments: allDepts,
        threads: allThreads,
        delegatedUnderParent: new Set(),
        localLastVisitedAtById: {},
        requestedFilter: departmentFilterForId("dept-fe"),
        existingRoomIds,
      }).visible,
    ).toBe(false);

    expect(
      deriveSidebarDepartmentFilterModel({
        scopedProjectGroups: [groupA, groupRemoteSamePath],
        departments: allDepts,
        threads: allThreads,
        delegatedUnderParent: new Set(),
        localLastVisitedAtById: {},
        requestedFilter: departmentFilterForId("dept-fe"),
        existingRoomIds,
      }).visible,
    ).toBe(false);

    // Hidden when single project has 0 departments.
    const emptyProjGroup = makeProjectGroup({
      environmentId: ENV_LOCAL,
      projectId: PROJECT_B,
      projectKey: `${ENV_LOCAL}:${PROJECT_B}`,
      displayName: "No Dept Project",
    });
    expect(
      deriveSidebarDepartmentFilterModel({
        scopedProjectGroups: [emptyProjGroup],
        departments: allDepts,
        threads: allThreads,
        delegatedUnderParent: new Set(),
        localLastVisitedAtById: {},
        requestedFilter: SIDEBAR_DEPARTMENT_FILTER_ALL,
        existingRoomIds,
      }).visible,
    ).toBe(false);

    // Single project with departments: counts exclude settled/delegated/other-env threads,
    // status dots follow attention > failed > unread > working, and stale roomId resolves to null.
    const model = deriveSidebarDepartmentFilterModel({
      scopedProjectGroups: [groupA],
      departments: allDepts,
      threads: allThreads,
      delegatedUnderParent: new Set(),
      localLastVisitedAtById: {},
      requestedFilter: departmentFilterForId("dept-fe"),
      existingRoomIds,
    });

    expect(model.visible).toBe(true);
    expect(model.projectKey).toBe(PROJECT_KEY_A);
    expect(model.allCount).toBe(5);
    expect(model.allStatusDot).toBe("attention");
    expect(model.unassignedCount).toBe(1);
    expect(model.unassignedStatusDot).toBeNull();
    expect(model.departments).toHaveLength(2);
    expect(model.departments[0]).toMatchObject({
      department: deptFe,
      threadCount: 2, // t1 + t2 (tSettled excluded from active count)
      statusDot: "attention", // attention beats failed
      validRoomId: "room-fe",
    });
    expect(model.departments[1]).toMatchObject({
      department: deptOps,
      threadCount: 2, // t3 + t4
      statusDot: "unread", // unread beats working
      validRoomId: null, // room-deleted is not in existingRoomIds
    });
    expect(model.activeFilter).toEqual({ kind: "department", departmentId: "dept-fe" });
    expect(model.activeDepartmentChip?.department.id).toBe("dept-fe");
    expect(shouldFlattenDepartmentFolders(model.activeFilter)).toBe(true);
    expect(shouldFlattenDepartmentFolders(SIDEBAR_DEPARTMENT_FILTER_ALL)).toBe(false);

    // Legacy imported active thread with historical settledAt != null and settledOverride: null
    // stays counted in allCount/unassignedCount and keeps the unassigned filter selectable.
    const legacyImportedActive = makeThread({
      id: "t-legacy-imported",
      settledAt: T1,
      settledOverride: null,
    });
    const legacyModel = deriveSidebarDepartmentFilterModel({
      scopedProjectGroups: [groupA],
      departments: [deptFe],
      threads: [legacyImportedActive],
      delegatedUnderParent: new Set(),
      localLastVisitedAtById: {},
      requestedFilter: SIDEBAR_DEPARTMENT_FILTER_UNASSIGNED,
      existingRoomIds,
    });
    expect(legacyModel.allCount).toBe(1);
    expect(legacyModel.unassignedCount).toBe(1);
    expect(legacyModel.activeFilter).toEqual(SIDEBAR_DEPARTMENT_FILTER_UNASSIGNED);
  });

  it("filters threads accurately, supports reversible toggle, and auto-converges when a department is deleted or unassigned becomes empty", () => {
    const t1 = makeThread({ id: "t1" });
    const t2 = makeThread({ id: "t2" });
    const t3 = makeThread({ id: "t3" });
    const k1 = scopedThreadKey(scopeThreadRef(ENV_LOCAL, ThreadId.make("t1")));
    const k2 = scopedThreadKey(scopeThreadRef(ENV_LOCAL, ThreadId.make("t2")));
    const k3 = scopedThreadKey(scopeThreadRef(ENV_LOCAL, ThreadId.make("t3")));

    const deptA = makeDepartment({
      id: "dept-a",
      projectKey: PROJECT_KEY_A,
      name: "Alpha",
      threadKeys: [k1],
    });
    const deptB = makeDepartment({
      id: "dept-b",
      projectKey: PROJECT_KEY_A,
      name: "Beta",
      threadKeys: [k2],
    });

    const ownerMap = buildDepartmentThreadKeyMap([deptA, deptB], PROJECT_KEY_A);
    expect(
      threadMatchesSidebarDepartmentFilter({
        threadKey: k1,
        filter: departmentFilterForId("dept-a"),
        ownerDepartmentByThreadKey: ownerMap,
      }),
    ).toBe(true);
    expect(
      threadMatchesSidebarDepartmentFilter({
        threadKey: k3,
        filter: SIDEBAR_DEPARTMENT_FILTER_UNASSIGNED,
        ownerDepartmentByThreadKey: ownerMap,
      }),
    ).toBe(true);

    // Filter to dept-a, unassigned, all, and deleted department fallback.
    expect(
      filterThreadsBySidebarDepartment({
        threads: [t1, t2, t3],
        projectKey: PROJECT_KEY_A,
        filter: departmentFilterForId("dept-a"),
        departments: [deptA, deptB],
      }).map((t) => t.id),
    ).toEqual([ThreadId.make("t1")]);

    expect(
      filterThreadsBySidebarDepartment({
        threads: [t1, t2, t3],
        projectKey: PROJECT_KEY_A,
        filter: SIDEBAR_DEPARTMENT_FILTER_UNASSIGNED,
        departments: [deptA, deptB],
      }).map((t) => t.id),
    ).toEqual([ThreadId.make("t3")]);

    // Deleted department falls back cleanly to unfiltered threads.
    expect(
      filterThreadsBySidebarDepartment({
        threads: [t1, t2, t3],
        projectKey: PROJECT_KEY_A,
        filter: departmentFilterForId("dept-gone"),
        departments: [deptA, deptB],
      }).map((t) => t.id),
    ).toEqual([ThreadId.make("t1"), ThreadId.make("t2"), ThreadId.make("t3")]);

    // Reversible toggle semantics.
    const filterA = departmentFilterForId("dept-a");
    expect(toggleSidebarDepartmentFilter(SIDEBAR_DEPARTMENT_FILTER_ALL, filterA)).toEqual(filterA);
    expect(toggleSidebarDepartmentFilter(filterA, filterA)).toEqual(SIDEBAR_DEPARTMENT_FILTER_ALL);
    expect(
      toggleSidebarDepartmentFilter(
        SIDEBAR_DEPARTMENT_FILTER_UNASSIGNED,
        SIDEBAR_DEPARTMENT_FILTER_UNASSIGNED,
      ),
    ).toEqual(SIDEBAR_DEPARTMENT_FILTER_ALL);
    expect(isSameSidebarDepartmentFilter(filterA, departmentFilterForId("dept-a"))).toBe(true);
    expect(isSameSidebarDepartmentFilter(filterA, departmentFilterForId("dept-b"))).toBe(false);

    // Convergence when department disappears or unassigned count drops to 0.
    expect(
      resolveEffectiveDepartmentFilter({
        requestedFilter: departmentFilterForId("dept-deleted"),
        visible: true,
        departments: [{ department: deptA, threadCount: 1, statusDot: null, validRoomId: null }],
        unassignedCount: 1,
      }).activeFilter,
    ).toEqual(SIDEBAR_DEPARTMENT_FILTER_ALL);

    expect(
      resolveEffectiveDepartmentFilter({
        requestedFilter: SIDEBAR_DEPARTMENT_FILTER_UNASSIGNED,
        visible: true,
        departments: [{ department: deptA, threadCount: 1, statusDot: null, validRoomId: null }],
        unassignedCount: 0,
      }).activeFilter,
    ).toEqual(SIDEBAR_DEPARTMENT_FILTER_ALL);
  });

  it("persists per-project selection safely across windows and degrades cleanly on storage quota errors", () => {
    const { map, storage } = makeMemoryStorage();
    const winA = createSidebarDepartmentFilterStore({ storage });
    const winB = createSidebarDepartmentFilterStore({ storage });

    winA.getState().setFilter(PROJECT_KEY_A, departmentFilterForId("dept-fe"));
    winB.getState().setFilter(PROJECT_KEY_B, SIDEBAR_DEPARTMENT_FILTER_UNASSIGNED);

    // Rehydrating sees BOTH projects' saved selections (no cross-window clobbering).
    const reloaded = createSidebarDepartmentFilterStore({ storage });
    expect(reloaded.getState().getFilter(PROJECT_KEY_A)).toEqual({
      kind: "department",
      departmentId: "dept-fe",
    });
    expect(reloaded.getState().getFilter(PROJECT_KEY_B)).toEqual(
      SIDEBAR_DEPARTMENT_FILTER_UNASSIGNED,
    );

    // Toggling active filter back to all cleans up only that project key.
    winA.getState().toggleFilter(PROJECT_KEY_A, departmentFilterForId("dept-fe"));
    const afterToggle = createSidebarDepartmentFilterStore({ storage });
    expect(afterToggle.getState().getFilter(PROJECT_KEY_A)).toEqual(SIDEBAR_DEPARTMENT_FILTER_ALL);
    expect(afterToggle.getState().getFilter(PROJECT_KEY_B)).toEqual(
      SIDEBAR_DEPARTMENT_FILTER_UNASSIGNED,
    );
    // clearDeletedDepartmentFilter clears only matching project+department and leaves others intact.
    winA.getState().setFilter(PROJECT_KEY_A, departmentFilterForId("dept-fe"));
    winA.getState().clearDeletedDepartmentFilter(PROJECT_KEY_A, "dept-other");
    expect(winA.getState().getFilter(PROJECT_KEY_A)).toEqual({
      kind: "department",
      departmentId: "dept-fe",
    });
    winA.getState().clearDeletedDepartmentFilter(PROJECT_KEY_A, "dept-fe");
    expect(winA.getState().getFilter(PROJECT_KEY_A)).toEqual(SIDEBAR_DEPARTMENT_FILTER_ALL);

    afterToggle.getState().clearProjectFilter(PROJECT_KEY_B);
    expect(map.has(SIDEBAR_DEPARTMENT_FILTER_STORAGE_KEY)).toBe(false);

    // Encode/decode & corrupt storage resilience.
    expect(encodeSidebarDepartmentFilter(SIDEBAR_DEPARTMENT_FILTER_ALL)).toBe("all");
    expect(encodeSidebarDepartmentFilter(SIDEBAR_DEPARTMENT_FILTER_UNASSIGNED)).toBe("unassigned");
    expect(encodeSidebarDepartmentFilter(departmentFilterForId("d1"))).toBe("department:d1");
    expect(decodeSidebarDepartmentFilter("department:d1")).toEqual({
      kind: "department",
      departmentId: "d1",
    });
    expect(decodeSidebarDepartmentFilter("department:   ")).toEqual(SIDEBAR_DEPARTMENT_FILTER_ALL);
    expect(decodePersistedSidebarDepartmentFilters("{bad-json")).toEqual({});

    // QuotaExceededError degrades cleanly to in-memory state.
    const throwingStorage: SidebarDepartmentFilterStorageLike = {
      getItem: () => null,
      setItem: () => {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      },
    };
    const degraded = createSidebarDepartmentFilterStore({ storage: throwingStorage });
    degraded.getState().setFilter(PROJECT_KEY_A, departmentFilterForId("dept-mem"));
    expect(degraded.getState().getFilter(PROJECT_KEY_A)).toEqual({
      kind: "department",
      departmentId: "dept-mem",
    });

    // Bounded persistence caps total stored project entries.
    const bounded = makeMemoryStorage();
    const boundedStore = createSidebarDepartmentFilterStore({ storage: bounded.storage });
    for (let i = 0; i < MAX_PERSISTED_DEPARTMENT_FILTER_PROJECTS + 10; i += 1) {
      boundedStore.getState().setFilter(`env:proj-${i}`, departmentFilterForId(`d-${i}`));
    }
    const storedMap = decodePersistedSidebarDepartmentFilters(
      bounded.map.get(SIDEBAR_DEPARTMENT_FILTER_STORAGE_KEY) ?? null,
    );
    expect(Object.keys(storedMap)).toHaveLength(MAX_PERSISTED_DEPARTMENT_FILTER_PROJECTS);

    // Default singleton store & hook exported cleanly for Stage 2.
    expect(sidebarDepartmentFilterStore.getState).toBeTypeOf("function");
    expect(useSidebarDepartmentFilter).toBeTypeOf("function");
  });

  it("resolveSidebarFolderDepartmentLayout mirrors rendered department grouping and hides collapsed department threads", () => {
    const threadA = makeThread({ id: "t-a" });
    const threadB = makeThread({ id: "t-b" });
    const threadC = makeThread({ id: "t-c" });
    const keyA = scopedThreadKey(scopeThreadRef(ENV_LOCAL, threadA.id));
    const keyB = scopedThreadKey(scopeThreadRef(ENV_LOCAL, threadB.id));
    const deptVisible = makeDepartment({
      id: "dept-1",
      projectKey: PROJECT_KEY_A,
      name: "Visible",
      threadKeys: [keyA],
      collapsed: false,
    });
    const deptCollapsed = makeDepartment({
      id: "dept-2",
      projectKey: PROJECT_KEY_A,
      name: "Collapsed",
      threadKeys: [keyB],
      collapsed: true,
    });

    const collapsedLayout = resolveSidebarFolderDepartmentLayout({
      projectKey: PROJECT_KEY_A,
      folderCollapsed: false,
      flattenDepartmentFolders: false,
      threads: [threadC, threadB, threadA],
      departments: [deptVisible, deptCollapsed],
      routeRowThreadKey: keyA,
    });
    expect(collapsedLayout.visibleThreads.map((t) => t.id)).toEqual([threadA.id, threadC.id]);
    expect(collapsedLayout.departments[1]?.hiddenThreads.map((t) => t.id)).toEqual([threadB.id]);

    const activeInsideCollapsed = resolveSidebarFolderDepartmentLayout({
      projectKey: PROJECT_KEY_A,
      folderCollapsed: false,
      flattenDepartmentFolders: false,
      threads: [threadC, threadB, threadA],
      departments: [deptVisible, deptCollapsed],
      routeRowThreadKey: keyB,
    });
    expect(activeInsideCollapsed.visibleThreads.map((t) => t.id)).toEqual([
      threadA.id,
      threadB.id,
      threadC.id,
    ]);
    expect(activeInsideCollapsed.departments[1]?.hiddenThreads).toEqual([]);

    const expandedLayout = resolveSidebarFolderDepartmentLayout({
      projectKey: PROJECT_KEY_A,
      folderCollapsed: false,
      flattenDepartmentFolders: false,
      threads: [threadC, threadB, threadA],
      departments: [deptVisible, { ...deptCollapsed, collapsed: false }],
      routeRowThreadKey: keyA,
    });
    expect(expandedLayout.visibleThreads.map((t) => t.id)).toEqual([
      threadA.id,
      threadB.id,
      threadC.id,
    ]);

    const flattenedLayout = resolveSidebarFolderDepartmentLayout({
      projectKey: PROJECT_KEY_A,
      folderCollapsed: false,
      flattenDepartmentFolders: true,
      threads: [threadC, threadB, threadA],
      departments: [deptVisible, deptCollapsed],
      routeRowThreadKey: keyA,
    });
    expect(flattenedLayout.departments).toEqual([]);
    expect(flattenedLayout.visibleThreads.map((t) => t.id)).toEqual([
      threadC.id,
      threadB.id,
      threadA.id,
    ]);
  });
});
