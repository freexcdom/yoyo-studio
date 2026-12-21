import {
  EMPTY_WORKSPACE_ORG_SNAPSHOT,
  EnvironmentId,
  ThreadId,
  WORKSPACE_ORG_MAX_ROOMS,
  type WorkspaceDepartment,
  type WorkspaceOrgDeleteDepartmentInput,
  type WorkspaceOrgDeleteRoomInput,
  type WorkspaceOrgMergeImportInput,
  type WorkspaceOrgSnapshot,
  type WorkspaceOrgUpdateRoomMetaInput,
  type WorkspaceOrgUpsertDepartmentInput,
  type WorkspaceOrgUpsertDepartmentsInput,
  type WorkspaceOrgUpsertRoomInput,
  type WorkspaceRoom,
} from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  PROJECT_DEPARTMENTS_STORAGE_KEY,
  assignThreadToProjectDepartment,
  createProjectDepartment,
  deleteProjectDepartment,
  getProjectDepartmentsSnapshot,
  readProjectDepartmentsStorage,
  registerProjectDepartmentSyncWriter,
  renameProjectDepartment,
  resetProjectDepartmentsForTests,
  toggleProjectDepartmentCollapsed,
} from "./departments/storage";
import {
  ROOMS_STORAGE_KEY,
  deleteRoomEntryStorage,
  readRoomsStorage,
  writeRoomEntryStorage,
} from "./rooms/storage";
import {
  createStoredRoom,
  deleteStoredRoom,
  getCurrentRoomsSnapshot,
  markRoomAsRead,
  persistRoomDraft,
  registerRoomsSyncWriter,
  useRoomsRosterSnapshot,
} from "./rooms/useRoomsController";
import {
  createWorkspaceOrgSyncBridge,
  workspaceOrgMigrationBackupStorageKey,
  workspaceOrgMigrationStorageKey,
  type WorkspaceOrgMutationResult,
  type WorkspaceOrgSyncFrame,
} from "./workspaceOrgSync";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const THREAD_1 = ThreadId.make("thread-1");
const TS_1 = "2026-12-08T00:00:00.000Z";
const TS_2 = "2026-12-08T00:05:00.000Z";

function createMemoryStorage(): Storage {
  const entries = new Map<string, string>();
  return {
    get length() {
      return entries.size;
    },
    clear() {
      entries.clear();
    },
    getItem(key: string) {
      return entries.get(key) ?? null;
    },
    key(index: number) {
      return [...entries.keys()][index] ?? null;
    },
    removeItem(key: string) {
      entries.delete(key);
    },
    setItem(key: string, value: string) {
      entries.set(key, value);
    },
  };
}

function makeRoom(id: string, name: string, updatedAt = TS_1): WorkspaceRoom {
  return {
    id,
    name,
    description: "",
    members: [
      {
        key: `${ENV_A}:${THREAD_1}`,
        ref: { environmentId: ENV_A, threadId: THREAD_1 },
        alias: "Dev",
        fallbackTitle: "Dev",
        accent: "blue",
        joinedAt: TS_1,
      },
    ],
    defaultOwnerKey: `${ENV_A}:${THREAD_1}`,
    createdAt: TS_1,
    updatedAt,
  };
}

function makeDepartment(id: string, name: string, updatedAt = TS_1): WorkspaceDepartment {
  return {
    id,
    projectKey: "proj:demo",
    name,
    icon: "code",
    color: "blue",
    roomId: null,
    threadKeys: [`${ENV_A}:${THREAD_1}`],
    collapsed: false,
    createdAt: TS_1,
    updatedAt,
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 120; index += 1) {
    await Promise.resolve();
  }
}

function createHarness(options?: {
  readonly initialEnvironmentId?: EnvironmentId | null;
  readonly canOperateByEnv?: Readonly<Record<string, boolean>>;
  readonly storage?: Storage;
  readonly snapshotsByEnv?: Readonly<Record<string, WorkspaceOrgSnapshot>>;
}) {
  const storage = options?.storage ?? createMemoryStorage();
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("window", { localStorage: storage });

  let currentEnv: EnvironmentId | null = options?.initialEnvironmentId ?? null;
  const envListeners = new Set<(env: EnvironmentId | null) => void>();
  const sessionListeners = new Map<EnvironmentId, Set<(session: unknown | null) => void>>();
  const streamListeners = new Map<EnvironmentId, Set<(frame: WorkspaceOrgSyncFrame) => void>>();
  const permListeners = new Map<EnvironmentId, Set<(canOperate: boolean) => void>>();
  const unsubscribedSessions: EnvironmentId[] = [];
  const unsubscribedStreams: EnvironmentId[] = [];
  const unsubscribedPerms: EnvironmentId[] = [];
  const canOperateMap = new Map<string, boolean>(Object.entries(options?.canOperateByEnv ?? {}));
  const serverSnapshotByEnv = new Map<string, WorkspaceOrgSnapshot>(
    Object.entries(options?.snapshotsByEnv ?? {}),
  );

  const calls = {
    getSnapshot: [] as EnvironmentId[],
    mergeImport: [] as Array<{
      readonly environmentId: EnvironmentId;
      readonly input: WorkspaceOrgMergeImportInput;
    }>,
    upsertRoom: [] as Array<{
      readonly environmentId: EnvironmentId;
      readonly input: WorkspaceOrgUpsertRoomInput;
    }>,
    deleteRoom: [] as Array<{
      readonly environmentId: EnvironmentId;
      readonly input: WorkspaceOrgDeleteRoomInput;
    }>,
    updateRoomMeta: [] as Array<{
      readonly environmentId: EnvironmentId;
      readonly input: WorkspaceOrgUpdateRoomMetaInput;
    }>,
    upsertDepartment: [] as Array<{
      readonly environmentId: EnvironmentId;
      readonly input: WorkspaceOrgUpsertDepartmentInput;
    }>,
    upsertDepartments: [] as WorkspaceOrgUpsertDepartmentsInput[],
    deleteDepartment: [] as Array<{
      readonly environmentId: EnvironmentId;
      readonly input: WorkspaceOrgDeleteDepartmentInput;
    }>,
  };

  let getSnapshotHandler: (env: EnvironmentId) => Promise<WorkspaceOrgSnapshot | null> = async (
    env,
  ) => serverSnapshotByEnv.get(env) ?? EMPTY_WORKSPACE_ORG_SNAPSHOT;
  let mergeImportHandler: (
    env: EnvironmentId,
    input: WorkspaceOrgMergeImportInput,
  ) => Promise<WorkspaceOrgMutationResult> = async (_env, input) => ({
    ok: true,
    snapshot: {
      revision: 1,
      rooms: [...(input.rooms ?? [])],
      messages: { ...input.messages },
      activeRoomId: input.activeRoomId ?? input.rooms?.[0]?.id ?? null,
      lastReadAtByRoom: { ...input.lastReadAtByRoom },
      deletedRoomIds: [...(input.deletedRoomIds ?? [])],
      departments: [...(input.departments ?? [])],
      deletedDepartmentIds: [...(input.deletedDepartmentIds ?? [])],
    },
  });
  let upsertRoomHandler: (
    env: EnvironmentId,
    input: WorkspaceOrgUpsertRoomInput,
  ) => Promise<WorkspaceOrgMutationResult> = async () => ({
    ok: true,
    snapshot: EMPTY_WORKSPACE_ORG_SNAPSHOT,
  });
  let deleteRoomHandler: (
    env: EnvironmentId,
    input: WorkspaceOrgDeleteRoomInput,
  ) => Promise<WorkspaceOrgMutationResult> = async () => ({
    ok: true,
    snapshot: EMPTY_WORKSPACE_ORG_SNAPSHOT,
  });
  let updateRoomMetaHandler: (
    env: EnvironmentId,
    input: WorkspaceOrgUpdateRoomMetaInput,
  ) => Promise<WorkspaceOrgMutationResult> = async () => ({
    ok: true,
    snapshot: EMPTY_WORKSPACE_ORG_SNAPSHOT,
  });
  let upsertDepartmentHandler: (
    env: EnvironmentId,
    input: WorkspaceOrgUpsertDepartmentInput,
  ) => Promise<WorkspaceOrgMutationResult> = async () => ({
    ok: true,
    snapshot: EMPTY_WORKSPACE_ORG_SNAPSHOT,
  });
  let deleteDepartmentHandler: (
    env: EnvironmentId,
    input: WorkspaceOrgDeleteDepartmentInput,
  ) => Promise<WorkspaceOrgMutationResult> = async () => ({
    ok: true,
    snapshot: EMPTY_WORKSPACE_ORG_SNAPSHOT,
  });
  let upsertDepartmentsHandler: (
    input: WorkspaceOrgUpsertDepartmentsInput,
  ) => Promise<WorkspaceOrgMutationResult> = async () => ({
    ok: true,
    snapshot: EMPTY_WORKSPACE_ORG_SNAPSHOT,
  });

  const stop = createWorkspaceOrgSyncBridge({
    storage,
    subscribeEnvironmentId(listener) {
      envListeners.add(listener);
      listener(currentEnv);
      return () => {
        envListeners.delete(listener);
      };
    },
    subscribeSession(environmentId, listener) {
      let set = sessionListeners.get(environmentId);
      if (!set) {
        set = new Set();
        sessionListeners.set(environmentId, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        unsubscribedSessions.push(environmentId);
      };
    },
    subscribeEvents(environmentId, listener) {
      let set = streamListeners.get(environmentId);
      if (!set) {
        set = new Set();
        streamListeners.set(environmentId, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        unsubscribedStreams.push(environmentId);
      };
    },
    subscribeCanOperate(environmentId, listener) {
      let set = permListeners.get(environmentId);
      if (!set) {
        set = new Set();
        permListeners.set(environmentId, set);
      }
      set.add(listener);
      listener(canOperateMap.get(environmentId) ?? false);
      return () => {
        set.delete(listener);
        unsubscribedPerms.push(environmentId);
      };
    },
    readCanOperate(environmentId) {
      return canOperateMap.get(environmentId) ?? false;
    },
    async getSnapshot(environmentId) {
      calls.getSnapshot.push(environmentId);
      return getSnapshotHandler(environmentId);
    },
    async mergeImport(environmentId, input) {
      calls.mergeImport.push({ environmentId, input });
      return mergeImportHandler(environmentId, input);
    },
    async upsertRoom(environmentId, input) {
      calls.upsertRoom.push({ environmentId, input });
      return upsertRoomHandler(environmentId, input);
    },
    async deleteRoom(environmentId, input) {
      calls.deleteRoom.push({ environmentId, input });
      return deleteRoomHandler(environmentId, input);
    },
    async updateRoomMeta(environmentId, input) {
      calls.updateRoomMeta.push({ environmentId, input });
      return updateRoomMetaHandler(environmentId, input);
    },
    async upsertDepartment(environmentId, input) {
      calls.upsertDepartment.push({ environmentId, input });
      return upsertDepartmentHandler(environmentId, input);
    },
    async upsertDepartments(_environmentId, input) {
      calls.upsertDepartments.push(input);
      return upsertDepartmentsHandler(input);
    },
    async deleteDepartment(environmentId, input) {
      calls.deleteDepartment.push({ environmentId, input });
      return deleteDepartmentHandler(environmentId, input);
    },
  });

  const activeSessionByEnv = new Map<EnvironmentId, unknown | null>();
  const explicitlyControlledSessionEnvs = new Set<EnvironmentId>();

  const emitSession = (env: EnvironmentId, session: unknown | null) => {
    activeSessionByEnv.set(env, session);
    for (const listener of sessionListeners.get(env) ?? []) listener(session);
  };

  return {
    storage,
    calls,
    unsubscribedSessions,
    unsubscribedStreams,
    unsubscribedPerms,
    stop,
    setEnvironment(env: EnvironmentId | null) {
      currentEnv = env;
      for (const listener of envListeners) listener(env);
    },
    setSession(env: EnvironmentId, session: unknown | null) {
      explicitlyControlledSessionEnvs.add(env);
      emitSession(env, session);
    },
    setCanOperate(env: EnvironmentId, value: boolean) {
      canOperateMap.set(env, value);
      for (const listener of permListeners.get(env) ?? []) listener(value);
    },
    setServerSnapshot(env: EnvironmentId, snapshot: WorkspaceOrgSnapshot) {
      serverSnapshotByEnv.set(env, snapshot);
    },
    pushRawEvent(env: EnvironmentId, session: unknown, revision: number) {
      for (const listener of streamListeners.get(env) ?? []) {
        listener({ session, event: { revision } });
      }
    },
    pushEvent(env: EnvironmentId, session: unknown, revision: number) {
      if (!explicitlyControlledSessionEnvs.has(env) && activeSessionByEnv.get(env) !== session) {
        emitSession(env, session);
      }
      for (const listener of streamListeners.get(env) ?? []) {
        listener({ session, event: { revision } });
      }
    },
    pushSnapshot(env: EnvironmentId, session: unknown, snapshot: WorkspaceOrgSnapshot) {
      serverSnapshotByEnv.set(env, snapshot);
      if (!explicitlyControlledSessionEnvs.has(env) && activeSessionByEnv.get(env) !== session) {
        emitSession(env, session);
      }
      for (const listener of streamListeners.get(env) ?? []) {
        listener({ session, event: { revision: snapshot.revision } });
      }
    },
    onGetSnapshot(handler: typeof getSnapshotHandler) {
      getSnapshotHandler = handler;
    },
    onMergeImport(handler: typeof mergeImportHandler) {
      mergeImportHandler = handler;
    },
    onUpsertRoom(handler: typeof upsertRoomHandler) {
      upsertRoomHandler = handler;
    },
    onDeleteRoom(handler: typeof deleteRoomHandler) {
      deleteRoomHandler = handler;
    },
    onUpdateRoomMeta(handler: typeof updateRoomMetaHandler) {
      updateRoomMetaHandler = handler;
    },
    onUpsertDepartment(handler: typeof upsertDepartmentHandler) {
      upsertDepartmentHandler = handler;
    },
    onUpsertDepartments(handler: typeof upsertDepartmentsHandler) {
      upsertDepartmentsHandler = handler;
    },
    onDeleteDepartment(handler: typeof deleteDepartmentHandler) {
      deleteDepartmentHandler = handler;
    },
    totalWriteCount() {
      return (
        calls.mergeImport.length +
        calls.upsertRoom.length +
        calls.deleteRoom.length +
        calls.updateRoomMeta.length +
        calls.upsertDepartment.length +
        calls.upsertDepartments.length +
        calls.deleteDepartment.length
      );
    },
  };
}

afterEach(() => {
  registerProjectDepartmentSyncWriter(null);
  registerRoomsSyncWriter(null);
  resetProjectDepartmentsForTests();
  vi.unstubAllGlobals();
});

describe("workspaceOrgSync", () => {
  it("hydrates both Rooms and Departments from initial change event + getSnapshot with zero echo writes", async () => {
    const serverRoom = makeRoom("room-srv-1", "Server Squad");
    const serverDept = makeDepartment("dept-srv-1", "Server Engineering");
    const harness = createHarness({
      initialEnvironmentId: ENV_A,
      canOperateByEnv: { [ENV_A]: true },
    });

    try {
      harness.pushSnapshot(
        ENV_A,
        { id: "s1" },
        {
          ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
          revision: 3,
          rooms: [serverRoom],
          activeRoomId: serverRoom.id,
          departments: [serverDept],
        },
      );
      await flushMicrotasks();

      expect(harness.calls.getSnapshot).toEqual([ENV_A]);
      expect(readRoomsStorage(harness.storage).rooms.map((r) => r.id)).toEqual([serverRoom.id]);
      expect(readRoomsStorage(harness.storage).activeRoomId).toBe(serverRoom.id);
      expect(getProjectDepartmentsSnapshot().map((d) => d.id)).toEqual([serverDept.id]);
      expect(harness.storage.getItem(workspaceOrgMigrationStorageKey(ENV_A))).toBe("1");
      expect(harness.totalWriteCount()).toBe(0);
    } finally {
      harness.stop();
    }
  });

  it("performs one-time lossless auto-migration with tombstones, respects server deletions, and never re-imports", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", { localStorage: storage });

    const localRoom = makeRoom("room-local-1", "Local Room");
    const serverDeletedRoom = makeRoom("room-server-deleted", "Deleted Elsewhere");
    writeRoomEntryStorage({ room: localRoom, messages: [], setActive: true }, storage);
    writeRoomEntryStorage({ room: serverDeletedRoom, messages: [] }, storage);
    deleteRoomEntryStorage("room-tombstone-local", localRoom.id, storage);

    const createdDept = await createProjectDepartment({
      id: "dept-local-1",
      projectKey: "proj:demo",
      name: "Local Dept",
      threadKeys: [`${ENV_A}:${THREAD_1}`],
    });
    expect(createdDept.ok).toBe(true);
    const deletedLocalDept = await createProjectDepartment({
      id: "dept-tombstone-local",
      projectKey: "proj:demo",
      name: "Deleted Dept",
    });
    expect(deletedLocalDept.ok).toBe(true);
    await deleteProjectDepartment("dept-tombstone-local");

    const harness = createHarness({
      initialEnvironmentId: ENV_A,
      canOperateByEnv: { [ENV_A]: true },
      storage,
    });

    const mergedServerSnapshot: WorkspaceOrgSnapshot = {
      revision: 4,
      rooms: [localRoom],
      messages: {},
      activeRoomId: localRoom.id,
      lastReadAtByRoom: {},
      deletedRoomIds: ["room-server-deleted", "room-tombstone-local"],
      departments: [makeDepartment("dept-local-1", "Local Dept")],
      deletedDepartmentIds: ["dept-tombstone-local"],
    };
    harness.onMergeImport(async () => ({ ok: true, snapshot: mergedServerSnapshot }));

    try {
      harness.pushSnapshot(
        ENV_A,
        { id: "s1" },
        {
          ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
          revision: 3,
          deletedRoomIds: ["room-server-deleted"],
        },
      );
      await flushMicrotasks();

      expect(harness.calls.mergeImport).toHaveLength(1);
      const sent = harness.calls.mergeImport[0]!;
      expect(sent.environmentId).toBe(ENV_A);
      expect(sent.input.rooms?.map((r) => r.id).sort()).toEqual([
        "room-local-1",
        "room-server-deleted",
      ]);
      expect(sent.input.deletedRoomIds).toEqual(["room-tombstone-local"]);
      expect(sent.input.departments?.map((d) => d.id)).toEqual(["dept-local-1"]);
      expect(sent.input.deletedDepartmentIds).toEqual(["dept-tombstone-local"]);

      expect(readRoomsStorage(storage).rooms.map((r) => r.id)).toEqual(["room-local-1"]);
      expect(getProjectDepartmentsSnapshot().map((d) => d.id)).toEqual(["dept-local-1"]);
      expect(storage.getItem(workspaceOrgMigrationStorageKey(ENV_A))).toBe("1");

      harness.pushSnapshot(ENV_A, { id: "s2" }, mergedServerSnapshot);
      await flushMicrotasks();
      expect(harness.calls.mergeImport).toHaveLength(1);
      expect(harness.totalWriteCount()).toBe(1);
    } finally {
      harness.stop();
    }
  });

  it("retries one-time migration safely on reconnect after a transient mergeImport failure", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", { localStorage: storage });

    const localRoom = makeRoom("room-retry-1", "Retry Room");
    writeRoomEntryStorage({ room: localRoom, messages: [], setActive: true }, storage);

    const harness = createHarness({
      initialEnvironmentId: ENV_A,
      canOperateByEnv: { [ENV_A]: true },
      storage,
    });

    let attempt = 0;
    harness.onMergeImport(async (_env, input) => {
      attempt += 1;
      if (attempt === 1) {
        return { ok: false, conflict: false, error: "Temporary network error" };
      }
      return {
        ok: true,
        snapshot: {
          ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
          revision: 2,
          rooms: [...(input.rooms ?? [])],
          activeRoomId: input.rooms?.[0]?.id ?? null,
        },
      };
    });

    try {
      harness.pushSnapshot(ENV_A, { id: "s1" }, EMPTY_WORKSPACE_ORG_SNAPSHOT);
      await flushMicrotasks();

      expect(harness.calls.mergeImport).toHaveLength(1);
      expect(storage.getItem(workspaceOrgMigrationStorageKey(ENV_A))).toBeNull();
      expect(readRoomsStorage(storage).rooms.map((r) => r.id)).toEqual([localRoom.id]);

      harness.pushSnapshot(ENV_A, { id: "s2" }, EMPTY_WORKSPACE_ORG_SNAPSHOT);
      await flushMicrotasks();

      expect(harness.calls.mergeImport).toHaveLength(2);
      expect(storage.getItem(workspaceOrgMigrationStorageKey(ENV_A))).toBe("1");
      expect(readRoomsStorage(storage).rooms.map((r) => r.id)).toEqual([localRoom.id]);
    } finally {
      harness.stop();
    }
  });

  it("backs up malformed and over-limit legacy localStorage before migration and preserves legacy data on limit_exceeded", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", { localStorage: storage });

    // Seed > WORKSPACE_ORG_MAX_ROOMS rooms + 1 malformed room entry + 1 malformed department entry.
    const totalLegacyRooms = WORKSPACE_ORG_MAX_ROOMS + 3;
    for (let index = 0; index < totalLegacyRooms; index += 1) {
      writeRoomEntryStorage(
        {
          room: makeRoom(`room-bulk-${index}`, `Room ${index}`),
          messages: [],
          setActive: index === 0,
        },
        storage,
      );
    }
    storage.setItem("t3code:room:v1:corrupt-room", "{not valid json");
    storage.setItem("t3code:project-department:v1:corrupt-dept", JSON.stringify({ bad: true }));
    storage.setItem(ROOMS_STORAGE_KEY, "{broken-legacy");
    storage.setItem(PROJECT_DEPARTMENTS_STORAGE_KEY, JSON.stringify({ departments: [{ bad: 1 }] }));

    const harness = createHarness({
      initialEnvironmentId: ENV_A,
      canOperateByEnv: { [ENV_A]: true },
      storage,
    });
    harness.onMergeImport(async () => ({
      ok: false,
      conflict: false,
      error: "Merged rooms exceed the maximum of 200.",
    }));

    try {
      harness.pushSnapshot(ENV_A, { id: "s1" }, EMPTY_WORKSPACE_ORG_SNAPSHOT);
      await flushMicrotasks();

      // Backup MUST preserve full raw legacy entries before attempting migration.
      const backupRaw = storage.getItem(workspaceOrgMigrationBackupStorageKey(ENV_A));
      expect(backupRaw).not.toBeNull();
      const backup = JSON.parse(backupRaw ?? "{}") as {
        readonly version: number;
        readonly rawEntries: Record<string, string>;
        readonly reasons: string[];
      };
      expect(backup.version).toBe(1);
      expect(backup.rawEntries["t3code:room:v1:corrupt-room"]).toBe("{not valid json");
      expect(backup.rawEntries[`t3code:room:v1:room-bulk-${totalLegacyRooms - 1}`]).toBeTruthy();
      expect(backup.reasons.length).toBeGreaterThan(0);

      // Because mergeImport failed with limit_exceeded, original localStorage is intact and
      // the migration marker is NOT written.
      expect(storage.getItem(workspaceOrgMigrationStorageKey(ENV_A))).toBeNull();
      expect(storage.getItem("t3code:room:v1:corrupt-room")).toBe("{not valid json");
      expect(readRoomsStorage(storage).rooms).toHaveLength(totalLegacyRooms);
    } finally {
      harness.stop();
    }
  });

  it("receives snapshots in read-only sessions with zero write RPCs and preserves unmigrated legacy localStorage across env switches", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", { localStorage: storage });

    const localRoom = makeRoom("room-unmigrated", "Local Unmigrated");
    writeRoomEntryStorage({ room: localRoom, messages: [], setActive: true }, storage);

    const serverRoomA = makeRoom("room-ro-a", "Read-Only Env A Room");
    const serverDeptA = makeDepartment("dept-ro-a", "Read-Only Env A Dept");
    const serverRoomB = makeRoom("room-ro-b", "Read-Only Env B Room");
    const harness = createHarness({
      initialEnvironmentId: ENV_A,
      canOperateByEnv: { [ENV_A]: false, [ENV_B]: false },
      storage,
    });

    try {
      harness.pushSnapshot(
        ENV_A,
        { id: "s1" },
        {
          ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
          revision: 5,
          rooms: [serverRoomA],
          activeRoomId: serverRoomA.id,
          departments: [serverDeptA],
        },
      );
      await flushMicrotasks();

      expect(getProjectDepartmentsSnapshot().map((d) => d.id)).toEqual([serverDeptA.id]);
      expect(readRoomsStorage(storage).rooms.map((r) => r.id)).toEqual([localRoom.id]);
      expect(storage.getItem(workspaceOrgMigrationStorageKey(ENV_A))).toBeNull();

      // Switching to another read-only environment also never clobbers unmigrated legacy localStorage.
      harness.setEnvironment(ENV_B);
      harness.pushSnapshot(
        ENV_B,
        { id: "sb1" },
        {
          ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
          revision: 2,
          rooms: [serverRoomB],
          activeRoomId: serverRoomB.id,
        },
      );
      await flushMicrotasks();

      expect(readRoomsStorage(storage).rooms.map((r) => r.id)).toEqual([localRoom.id]);

      // Local mutations attempted in a read-only session must NEVER emit write RPCs.
      await createProjectDepartment({ projectKey: "proj:demo", name: "Blocked Write" });
      await createStoredRoom({
        name: "Blocked Room",
        description: "",
        members: [],
        defaultOwnerKey: null,
      });
      await flushMicrotasks();

      expect(harness.totalWriteCount()).toBe(0);
    } finally {
      harness.stop();
    }
  });

  it("blocks writes before new environment hydrates after switch and isolates generation queues", async () => {
    const roomA = makeRoom("room-a", "Env A Room");
    const deptA = makeDepartment("dept-a", "Env A Dept");
    const roomB = makeRoom("room-b", "Env B Room");
    const harness = createHarness({
      initialEnvironmentId: ENV_A,
      canOperateByEnv: { [ENV_A]: true, [ENV_B]: true },
    });

    let resolveEnvBGet!: (snapshot: WorkspaceOrgSnapshot) => void;
    try {
      harness.pushSnapshot(
        ENV_A,
        { id: "sa" },
        {
          ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
          revision: 3,
          rooms: [roomA],
          activeRoomId: roomA.id,
          departments: [deptA],
        },
      );
      await flushMicrotasks();

      expect(readRoomsStorage(harness.storage).rooms.map((r) => r.id)).toEqual([roomA.id]);

      // Hold Env B's initial getSnapshot pending so Env B is not hydrated yet.
      harness.onGetSnapshot(
        (env) =>
          new Promise<WorkspaceOrgSnapshot>((resolve) => {
            if (env === ENV_B) {
              resolveEnvBGet = resolve;
            } else {
              resolve(EMPTY_WORKSPACE_ORG_SNAPSHOT);
            }
          }),
      );

      harness.setEnvironment(ENV_B);
      harness.pushEvent(ENV_B, { id: "sb" }, 1);
      await flushMicrotasks();

      // In-memory departments are cleared immediately upon switching environments.
      expect(getProjectDepartmentsSnapshot()).toEqual([]);

      // Attempt writes BEFORE Env B finishes initial hydration: ZERO write RPCs may reach Env B!
      const departmentWrite = createProjectDepartment({
        projectKey: "proj:demo",
        name: "Pre-Hydration Dept",
      });
      const roomWrite = createStoredRoom({
        createWithId: "room-pre-hydration",
        name: "Pre-Hydration Room",
        description: "",
        members: [],
        defaultOwnerKey: null,
      });
      await flushMicrotasks();

      expect(harness.calls.upsertRoom.filter((c) => c.environmentId === ENV_B)).toHaveLength(0);
      expect(harness.calls.upsertDepartment.filter((c) => c.environmentId === ENV_B)).toHaveLength(
        0,
      );
      expect(harness.calls.mergeImport.filter((c) => c.environmentId === ENV_B)).toHaveLength(0);

      let serverSnapshot: WorkspaceOrgSnapshot = {
        ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
        revision: 1,
        rooms: [roomB],
        activeRoomId: roomB.id,
      };
      harness.onUpsertRoom(async (_env, { room }) => {
        serverSnapshot = {
          ...serverSnapshot,
          revision: serverSnapshot.revision + 1,
          rooms: [...serverSnapshot.rooms, room],
        };
        return { ok: true, snapshot: serverSnapshot };
      });
      harness.onUpsertDepartment(async (_env, { department }) => {
        serverSnapshot = {
          ...serverSnapshot,
          revision: serverSnapshot.revision + 1,
          departments: [department],
        };
        return { ok: true, snapshot: serverSnapshot };
      });
      resolveEnvBGet(serverSnapshot);
      expect(await departmentWrite).toMatchObject({ ok: true });
      expect(await roomWrite).toMatchObject({ ok: true });
      expect(harness.calls.upsertRoom.map(({ environmentId }) => environmentId)).toEqual([ENV_B]);
      expect(harness.calls.upsertDepartment.map(({ environmentId }) => environmentId)).toEqual([
        ENV_B,
      ]);
      expect(readRoomsStorage(harness.storage).rooms.map((r) => r.id)).toEqual([
        roomB.id,
        "room-pre-hydration",
      ]);
    } finally {
      harness.stop();
    }
  });

  it("rejects a write waiting on an environment that was switched away", async () => {
    const harness = createHarness({
      initialEnvironmentId: ENV_A,
      canOperateByEnv: { [ENV_A]: true, [ENV_B]: true },
    });
    const initial = Promise.withResolvers<WorkspaceOrgSnapshot>();
    harness.onGetSnapshot((env) =>
      env === ENV_A ? initial.promise : Promise.resolve(EMPTY_WORKSPACE_ORG_SNAPSHOT),
    );
    try {
      harness.setSession(ENV_A, { id: "session-a" });
      const waiting = createStoredRoom({
        name: "Waiting room",
        description: "",
        members: [],
        defaultOwnerKey: null,
      });
      await flushMicrotasks();
      expect(harness.calls.upsertRoom).toHaveLength(0);
      harness.setEnvironment(ENV_B);
      harness.setSession(ENV_B, { id: "session-b" });
      expect(await waiting).toMatchObject({ ok: false });
      initial.resolve(EMPTY_WORKSPACE_ORG_SNAPSHOT);
      await flushMicrotasks();
      expect(harness.calls.upsertRoom).toHaveLength(0);
      expect(getCurrentRoomsSnapshot().rooms).toEqual([]);
    } finally {
      initial.resolve(EMPTY_WORKSPACE_ORG_SNAPSHOT);
      harness.stop();
    }
  });

  it.each(["conflict", "read-only", "disconnect", "missing target"] as const)(
    "keeps the original department when a move is rejected by %s",
    async (failure) => {
      const source = makeDepartment("source", "Source");
      const target = { ...makeDepartment("target", "Target"), threadKeys: [] };
      const initial = {
        ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
        revision: 10,
        departments: failure === "missing target" ? [source] : [source, target],
      };
      let server = initial;
      const harness = createHarness({
        initialEnvironmentId: ENV_A,
        canOperateByEnv: { [ENV_A]: true },
      });
      const reject = (): WorkspaceOrgMutationResult => {
        switch (failure) {
          case "conflict":
            return { ok: false, conflict: true };
          case "read-only":
            harness.setCanOperate(ENV_A, false);
            return { ok: false, conflict: false };
          case "disconnect":
            harness.setSession(ENV_A, null);
            throw new Error("Connection closed before committing the move");
          case "missing target":
            throw new Error("A missing target must not be submitted");
        }
      };
      harness.onGetSnapshot(async () => server);
      harness.onUpsertDepartment(async (_env, { department }) => {
        if (department.id === target.id) return reject();
        server = {
          ...server,
          revision: server.revision + 1,
          departments: server.departments.map((item) =>
            item.id === department.id ? department : item,
          ),
        };
        return { ok: true, snapshot: server };
      });
      harness.onUpsertDepartments(async () => reject());
      try {
        harness.pushSnapshot(ENV_A, {}, server);
        await flushMicrotasks();
        expect(
          await assignThreadToProjectDepartment(
            source.projectKey,
            source.threadKeys[0]!,
            target.id,
          ),
        ).toMatchObject({ ok: false });
        expect(server).toEqual(initial);
        expect(getProjectDepartmentsSnapshot()).toEqual(initial.departments);
        expect(readProjectDepartmentsStorage(harness.storage).departments).toEqual(
          initial.departments,
        );
        expect(harness.calls.upsertDepartment).toHaveLength(0);
        expect(harness.calls.upsertDepartments).toHaveLength(failure === "missing target" ? 0 : 1);
        if (failure !== "missing target") {
          expect(harness.calls.upsertDepartments[0]).toMatchObject({
            expectedRevision: initial.revision,
            updates: [
              {
                department: { id: source.id, threadKeys: [] },
                expectedDepartmentUpdatedAt: source.updatedAt,
              },
              {
                department: { id: target.id, threadKeys: source.threadKeys },
                expectedDepartmentUpdatedAt: target.updatedAt,
              },
            ],
          });
        }
      } finally {
        harness.stop();
      }
    },
  );

  it("keeps the department draft revision when another queued write commits first", async () => {
    const source = makeDepartment("source", "Source");
    const target = { ...makeDepartment("target", "Target"), threadKeys: [] };
    const initial = { ...EMPTY_WORKSPACE_ORG_SNAPSHOT, revision: 3, departments: [source, target] };
    let server = initial;
    const harness = createHarness({
      initialEnvironmentId: ENV_A,
      canOperateByEnv: { [ENV_A]: true },
    });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    harness.onGetSnapshot(async () => server);
    harness.onUpsertDepartment(async (_env, { department }) => {
      started.resolve();
      await release.promise;
      server = {
        ...server,
        revision: server.revision + 1,
        departments: [...server.departments, department],
      };
      return { ok: true, snapshot: server };
    });
    harness.onUpsertDepartments(async ({ expectedRevision, updates }) => {
      if (expectedRevision !== server.revision) return { ok: false, conflict: true };
      server = {
        ...server,
        revision: server.revision + 1,
        departments: [
          ...updates.map(({ department }) => department),
          ...server.departments.slice(2),
        ],
      };
      return { ok: true, snapshot: server };
    });
    try {
      harness.pushSnapshot(ENV_A, {}, server);
      await flushMicrotasks();
      const unrelated = createProjectDepartment({
        id: "unrelated",
        projectKey: source.projectKey,
        name: "Unrelated",
      });
      await started.promise;
      const move = assignThreadToProjectDepartment(
        source.projectKey,
        source.threadKeys[0]!,
        target.id,
      );
      await flushMicrotasks();
      expect(harness.calls.upsertDepartments).toHaveLength(0);
      release.resolve();

      expect(await unrelated).toMatchObject({ ok: true });
      expect(await move).toMatchObject({ ok: false });
      expect(harness.calls.upsertDepartments).toEqual([
        expect.objectContaining({ expectedRevision: 3 }),
      ]);
      expect(server.revision).toBe(4);
      expect(server.departments.slice(0, 2)).toEqual(initial.departments);
      expect(getProjectDepartmentsSnapshot()).toEqual(server.departments);
    } finally {
      release.resolve();
      harness.stop();
    }
  });

  it.each(["rename", "collapse"] as const)(
    "rejects a pending single department %s after a same-millisecond move",
    async (operation) => {
      const origin = makeDepartment("origin", "Origin");
      const target = { ...makeDepartment("target", "Target"), threadKeys: [] };
      const initial = {
        ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
        revision: 2,
        departments: [origin, target],
      };
      let server: WorkspaceOrgSnapshot = initial;
      const moved = {
        ...initial,
        revision: 3,
        departments: [
          { ...origin, threadKeys: [] },
          { ...target, threadKeys: origin.threadKeys },
        ],
      };
      const harness = createHarness({
        initialEnvironmentId: ENV_A,
        canOperateByEnv: { [ENV_A]: true },
      });
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      harness.onGetSnapshot(async () => server);
      harness.onUpsertDepartment(async (_env, input) => {
        started.resolve();
        await release.promise;
        const current = server.departments.find(({ id }) => id === input.department.id);
        if (
          (input.expectedRevision !== undefined && input.expectedRevision !== server.revision) ||
          input.expectedDepartmentUpdatedAt !== current?.updatedAt
        ) {
          return { ok: false, conflict: true };
        }
        server = {
          ...server,
          revision: server.revision + 1,
          departments: server.departments.map((department) =>
            department.id === input.department.id ? input.department : department,
          ),
        };
        return { ok: true, snapshot: server };
      });
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(TS_1));
      try {
        harness.pushSnapshot(ENV_A, {}, initial);
        await flushMicrotasks();
        const pending =
          operation === "rename"
            ? renameProjectDepartment(origin.id, "Renamed origin")
            : toggleProjectDepartmentCollapsed(origin.id);
        await started.promise;
        server = moved;
        release.resolve();
        const result = await pending;
        expect({
          ok: result.ok,
          revision: server.revision,
          departments: server.departments,
        }).toEqual({
          ok: false,
          revision: 3,
          departments: moved.departments,
        });
        expect(harness.calls.upsertDepartment).toEqual([
          expect.objectContaining({
            input: {
              department:
                operation === "rename"
                  ? { ...origin, name: "Renamed origin" }
                  : { ...origin, collapsed: true },
              expectedDepartmentUpdatedAt: origin.updatedAt,
              expectedRevision: initial.revision,
            },
          }),
        ]);
        expect(harness.calls.upsertDepartments).toHaveLength(0);
        expect(getProjectDepartmentsSnapshot()).toEqual(moved.departments);
        expect(readProjectDepartmentsStorage(harness.storage).departments).toEqual(
          moved.departments,
        );
      } finally {
        release.resolve();
        harness.stop();
        vi.useRealTimers();
      }
    },
  );

  it("writes through granular RPCs with expected*UpdatedAt, reconciles conflicts, and coalesces change events via single-flight get", async () => {
    const harness = createHarness({
      initialEnvironmentId: ENV_A,
      canOperateByEnv: { [ENV_A]: true },
    });

    let rev = 1;
    const serverRooms = new Map<string, WorkspaceRoom>();
    const serverDepts = new Map<string, WorkspaceDepartment>();
    const snapshotNow = (): WorkspaceOrgSnapshot => ({
      revision: rev,
      rooms: [...serverRooms.values()],
      messages: {},
      activeRoomId: [...serverRooms.keys()][0] ?? null,
      lastReadAtByRoom: {},
      deletedRoomIds: [],
      departments: [...serverDepts.values()],
      deletedDepartmentIds: [],
    });

    harness.onGetSnapshot(async () => snapshotNow());
    harness.onUpsertDepartment(async (_env, input) => {
      if (input.expectedRevision !== rev) return { ok: false, conflict: true };
      rev += 1;
      serverDepts.set(input.department.id, input.department);
      return { ok: true, snapshot: snapshotNow() };
    });
    harness.onUpsertDepartments(async ({ expectedRevision, updates }) => {
      if (expectedRevision !== rev) return { ok: false, conflict: true };
      rev += 1;
      for (const { department } of updates) serverDepts.set(department.id, department);
      return { ok: true, snapshot: snapshotNow() };
    });
    harness.onDeleteDepartment(async (_env, input) => {
      rev += 1;
      serverDepts.delete(input.departmentId);
      return { ok: true, snapshot: snapshotNow() };
    });
    harness.onUpsertRoom(async (_env, input) => {
      rev += 1;
      serverRooms.set(input.room.id, input.room);
      return { ok: true, snapshot: snapshotNow() };
    });
    harness.onDeleteRoom(async (_env, input) => {
      rev += 1;
      serverRooms.delete(input.roomId);
      return { ok: true, snapshot: snapshotNow() };
    });
    harness.onUpdateRoomMeta(async () => {
      rev += 1;
      return { ok: true, snapshot: snapshotNow() };
    });

    const session = { id: "s1" };
    try {
      harness.pushEvent(ENV_A, session, 1);
      await flushMicrotasks();

      // 1. Department write-through passes expectedDepartmentUpdatedAt=null on create, previous updatedAt on edit.
      const deptRes = await createProjectDepartment({
        id: "dept-1",
        projectKey: "proj:demo",
        name: "Alpha",
      });
      expect(deptRes.ok).toBe(true);
      if (!deptRes.ok) return;
      await renameProjectDepartment("dept-1", "Alpha Renamed");
      await toggleProjectDepartmentCollapsed("dept-1");
      const assignmentRevision = rev;
      expect(
        await assignThreadToProjectDepartment("proj:demo", `${ENV_A}:${THREAD_1}`, "dept-1"),
      ).toMatchObject({ ok: true });
      await deleteProjectDepartment("dept-1");
      await flushMicrotasks();

      expect(harness.calls.upsertDepartment).toHaveLength(3);
      expect(harness.calls.upsertDepartment[0]?.input.expectedDepartmentUpdatedAt).toBeNull();
      expect(harness.calls.upsertDepartment[1]?.input.expectedDepartmentUpdatedAt).toBe(
        deptRes.department.updatedAt,
      );
      expect(harness.calls.upsertDepartment.at(-1)?.input.department.name).toBe("Alpha Renamed");
      expect(harness.calls.upsertDepartment.at(-1)?.input.department.collapsed).toBe(true);
      expect(harness.calls.upsertDepartments).toEqual([
        expect.objectContaining({
          expectedRevision: assignmentRevision,
          updates: [
            expect.objectContaining({
              department: expect.objectContaining({
                id: "dept-1",
                threadKeys: [`${ENV_A}:${THREAD_1}`],
              }),
            }),
          ],
        }),
      ]);
      expect(harness.calls.deleteDepartment.map((c) => c.input.departmentId)).toEqual(["dept-1"]);

      // 2. Room write-through passes expectedRoomUpdatedAt=null on create, then delete.
      const roomRes = await createStoredRoom({
        createWithId: "room-1",
        name: "Sync Room",
        description: "",
        members: [],
        defaultOwnerKey: null,
      });
      expect(roomRes.ok).toBe(true);
      await deleteStoredRoom("room-1");
      await flushMicrotasks();

      expect(harness.calls.upsertRoom).toHaveLength(1);
      expect(harness.calls.upsertRoom[0]?.input.room.id).toBe("room-1");
      expect(harness.calls.upsertRoom[0]?.input.expectedRoomUpdatedAt).toBeNull();
      expect(harness.calls.deleteRoom.map((c) => c.input.roomId)).toEqual(["room-1"]);

      const writesBeforeRemotePush = harness.totalWriteCount();

      // 3. Stale revision event is ignored; burst of higher revision events coalesces into single-flight get.
      const getCountBeforeStale = harness.calls.getSnapshot.length;
      harness.pushEvent(ENV_A, session, rev - 1);
      await flushMicrotasks();
      expect(harness.calls.getSnapshot.length).toBe(getCountBeforeStale);

      const remoteRoom = makeRoom("room-remote", "Remote Peer Room", TS_2);
      const remoteDept = makeDepartment("dept-remote", "Remote Peer Dept", TS_2);
      serverRooms.set(remoteRoom.id, remoteRoom);
      serverDepts.set(remoteDept.id, remoteDept);

      let releaseFirstGet!: (snap: WorkspaceOrgSnapshot) => void;
      let inFlightGets = 0;
      let maxConcurrentGets = 0;
      let getBatchCalls = 0;
      harness.onGetSnapshot(async () => {
        getBatchCalls += 1;
        inFlightGets += 1;
        maxConcurrentGets = Math.max(maxConcurrentGets, inFlightGets);
        try {
          if (getBatchCalls === 1) {
            return await new Promise<WorkspaceOrgSnapshot>((resolve) => {
              releaseFirstGet = resolve;
            });
          }
          return snapshotNow();
        } finally {
          inFlightGets -= 1;
        }
      });

      const burstBase = rev;
      rev = burstBase + 3;
      // Push 3 rapid change events while the first get is still pending.
      harness.pushEvent(ENV_A, session, burstBase + 1);
      harness.pushEvent(ENV_A, session, burstBase + 2);
      harness.pushEvent(ENV_A, session, burstBase + 3);
      await flushMicrotasks();
      expect(getBatchCalls).toBe(1);

      // First get resolves at burstBase + 1 -> single follow-up get fetches burstBase + 3.
      releaseFirstGet({ ...snapshotNow(), revision: burstBase + 1 });
      await flushMicrotasks();

      expect(maxConcurrentGets).toBe(1);
      expect(getBatchCalls).toBe(2);
      expect(readRoomsStorage(harness.storage).rooms.map((r) => r.id)).toEqual([remoteRoom.id]);
      expect(getProjectDepartmentsSnapshot().map((d) => d.id)).toEqual([remoteDept.id]);
      expect(harness.totalWriteCount()).toBe(writesBeforeRemotePush);

      // Marking synced remote room as read advances lastReadAt and calls updateRoomMeta.
      markRoomAsRead(remoteRoom.id);
      await flushMicrotasks();
      expect(harness.calls.updateRoomMeta).toHaveLength(1);
      expect(harness.calls.updateRoomMeta[0]?.input.lastReadAtByRoom?.[remoteRoom.id]).toBeTruthy();

      // 4. Tombstone conflict on department triggers workspaceOrg.get reconciliation.
      harness.onUpsertDepartment(async () => ({ ok: false, conflict: true }));
      harness.onGetSnapshot(async () => ({
        ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
        revision: rev + 1,
        rooms: [remoteRoom],
        departments: [],
        deletedDepartmentIds: [remoteDept.id],
      }));
      const getCountBeforeConflict = harness.calls.getSnapshot.length;
      await renameProjectDepartment(remoteDept.id, "Resurrect Attempt");
      await flushMicrotasks();

      expect(harness.calls.getSnapshot.length).toBe(getCountBeforeConflict + 1);
      expect(getProjectDepartmentsSnapshot()).toEqual([]);
    } finally {
      harness.stop();
    }
  });

  it("unsubscribes old streams, isolates migration markers, and never leaks Env A data into Env B on environment switch", async () => {
    const roomA = makeRoom("room-env-a", "Env A Room");
    const deptA = makeDepartment("dept-env-a", "Env A Dept");
    const roomB = makeRoom("room-env-b", "Env B Room");
    const deptB = makeDepartment("dept-env-b", "Env B Dept");

    const harness = createHarness({
      initialEnvironmentId: ENV_A,
      canOperateByEnv: { [ENV_A]: true, [ENV_B]: true },
    });

    try {
      harness.pushSnapshot(
        ENV_A,
        { id: "sa" },
        {
          ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
          revision: 10,
          rooms: [roomA],
          activeRoomId: roomA.id,
          departments: [deptA],
        },
      );
      await flushMicrotasks();

      expect(readRoomsStorage(harness.storage).rooms.map((r) => r.id)).toEqual([roomA.id]);
      expect(harness.storage.getItem(workspaceOrgMigrationStorageKey(ENV_A))).toBe("1");
      expect(harness.storage.getItem(workspaceOrgMigrationStorageKey(ENV_B))).toBeNull();

      harness.setEnvironment(ENV_B);
      expect(harness.unsubscribedStreams).toEqual([ENV_A]);
      expect(harness.unsubscribedPerms).toEqual([ENV_A]);

      harness.pushSnapshot(
        ENV_B,
        { id: "sb" },
        {
          ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
          revision: 1,
          rooms: [roomB],
          activeRoomId: roomB.id,
          departments: [deptB],
        },
      );
      await flushMicrotasks();

      expect(harness.calls.mergeImport).toHaveLength(0);
      expect(readRoomsStorage(harness.storage).rooms.map((r) => r.id)).toEqual([roomB.id]);
      expect(getProjectDepartmentsSnapshot().map((d) => d.id)).toEqual([deptB.id]);
      expect(harness.storage.getItem(workspaceOrgMigrationStorageKey(ENV_B))).toBe("1");
    } finally {
      harness.stop();
    }
  });

  it("preserves local data and migrates once permissions transition from pending/false to true", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", { localStorage: storage });

    const localRoom = makeRoom("room-late-perm", "Late Perm Room");
    writeRoomEntryStorage({ room: localRoom, messages: [], setActive: true }, storage);

    const harness = createHarness({
      initialEnvironmentId: ENV_A,
      canOperateByEnv: { [ENV_A]: false },
      storage,
    });

    try {
      harness.pushSnapshot(ENV_A, { id: "s1" }, EMPTY_WORKSPACE_ORG_SNAPSHOT);
      await flushMicrotasks();

      expect(harness.calls.mergeImport).toHaveLength(0);
      expect(storage.getItem(workspaceOrgMigrationStorageKey(ENV_A))).toBeNull();

      harness.setCanOperate(ENV_A, true);
      await flushMicrotasks();

      expect(harness.calls.mergeImport).toHaveLength(1);
      expect(harness.calls.mergeImport[0]?.input.rooms?.map((r) => r.id)).toEqual([localRoom.id]);
      expect(storage.getItem(workspaceOrgMigrationStorageKey(ENV_A))).toBe("1");
      expect(readRoomsStorage(storage).rooms.map((r) => r.id)).toEqual([localRoom.id]);
    } finally {
      harness.stop();
    }
  });

  it("locks cache ownership before Env A mergeImport so switching to empty Env B never imports or overwrites Env A legacy data", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", { localStorage: storage });

    const localRoom = makeRoom("room-env-a-legacy", "Env A Legacy Room");
    writeRoomEntryStorage({ room: localRoom, messages: [], setActive: true }, storage);

    let resolveEnvAMerge!: (result: WorkspaceOrgMutationResult) => void;
    const harness = createHarness({
      initialEnvironmentId: ENV_A,
      canOperateByEnv: { [ENV_A]: true, [ENV_B]: true },
      storage,
    });
    harness.onMergeImport((env) => {
      if (env === ENV_A) {
        return new Promise<WorkspaceOrgMutationResult>((resolve) => {
          resolveEnvAMerge = resolve;
        });
      }
      return Promise.resolve({ ok: true, snapshot: EMPTY_WORKSPACE_ORG_SNAPSHOT });
    });

    try {
      // Env A starts mergeImport (still in flight).
      harness.pushSnapshot(ENV_A, { id: "sa" }, EMPTY_WORKSPACE_ORG_SNAPSHOT);
      await flushMicrotasks();
      expect(harness.calls.mergeImport.map((c) => c.environmentId)).toEqual([ENV_A]);

      // Switch to empty Env B BEFORE Env A's mergeImport resolves.
      harness.setEnvironment(ENV_B);
      harness.pushSnapshot(ENV_B, { id: "sb" }, EMPTY_WORKSPACE_ORG_SNAPSHOT);
      await flushMicrotasks();

      // (a) Env B must NOT import Env A's legacy data.
      expect(harness.calls.mergeImport.filter((c) => c.environmentId === ENV_B)).toHaveLength(0);
      // (b) Env B must NOT overwrite Env A's unconfirmed localStorage cache.
      expect(readRoomsStorage(storage).rooms.map((r) => r.id)).toEqual([localRoom.id]);

      // (c) Late failure of Env A's stale mergeImport must not touch Env B state or localStorage.
      resolveEnvAMerge({ ok: false, conflict: false, error: "Network dropped" });
      await flushMicrotasks();

      expect(storage.getItem(workspaceOrgMigrationStorageKey(ENV_A))).toBeNull();
      expect(readRoomsStorage(storage).rooms.map((r) => r.id)).toEqual([localRoom.id]);

      // Even if a late-resolving Env A mergeImport succeeds after switching away, Env B's
      // in-memory state stays untouched and localStorage is not clobbered by Env B.
      harness.setEnvironment(ENV_A);
      let resolveEnvAMergeSecond!: (result: WorkspaceOrgMutationResult) => void;
      harness.onMergeImport(
        () =>
          new Promise((resolve) => {
            resolveEnvAMergeSecond = resolve;
          }),
      );
      harness.pushSnapshot(ENV_A, { id: "sa2" }, EMPTY_WORKSPACE_ORG_SNAPSHOT);
      await flushMicrotasks();
      harness.setEnvironment(ENV_B);
      harness.pushSnapshot(ENV_B, { id: "sb2" }, EMPTY_WORKSPACE_ORG_SNAPSHOT);
      await flushMicrotasks();

      resolveEnvAMergeSecond({
        ok: true,
        snapshot: {
          ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
          revision: 9,
          rooms: [localRoom],
          activeRoomId: localRoom.id,
        },
      });
      await flushMicrotasks();

      // Env B's memory stays empty (no Env A rooms leaked into Env B), while Env A's own
      // migration marker is recorded and localStorage keeps Env A's data intact.
      expect(getProjectDepartmentsSnapshot()).toEqual([]);
      expect(storage.getItem(workspaceOrgMigrationStorageKey(ENV_A))).toBe("1");
      expect(readRoomsStorage(storage).rooms.map((r) => r.id)).toEqual([localRoom.id]);
    } finally {
      harness.stop();
    }
  });

  it("rotates generation on same-environment disconnect/reconnect, blocks pre-hydration writes, and ignores stale session getSnapshot", async () => {
    const roomS1 = makeRoom("room-s1", "Session 1 Room");
    const roomS2 = makeRoom("room-s2", "Session 2 Room", TS_2);
    const session1 = { id: "session-1" };
    const session2 = { id: "session-2" };

    const harness = createHarness({
      initialEnvironmentId: ENV_A,
      canOperateByEnv: { [ENV_A]: true },
    });

    let resolveStaleS1Get!: (snap: WorkspaceOrgSnapshot) => void;
    let resolveS2InitialGet!: (snap: WorkspaceOrgSnapshot) => void;
    let getCallIndex = 0;

    harness.onGetSnapshot(async () => {
      getCallIndex += 1;
      if (getCallIndex === 1) {
        return {
          ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
          revision: 1,
          rooms: [roomS1],
          activeRoomId: roomS1.id,
        };
      }
      if (getCallIndex === 2) {
        return new Promise<WorkspaceOrgSnapshot>((resolve) => {
          resolveStaleS1Get = resolve;
        });
      }
      if (getCallIndex === 3) {
        return new Promise<WorkspaceOrgSnapshot>((resolve) => {
          resolveS2InitialGet = resolve;
        });
      }
      return {
        ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
        revision: 3,
        rooms: [roomS2],
        activeRoomId: roomS2.id,
      };
    });

    harness.onUpsertDepartment(async (_env, input) => ({
      ok: true,
      snapshot: {
        ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
        revision: 4,
        rooms: [roomS2],
        activeRoomId: roomS2.id,
        departments: [input.department],
      },
    }));

    try {
      // Hydrate Env A on session-1.
      harness.setSession(ENV_A, session1);
      harness.pushEvent(ENV_A, session1, 1);
      await flushMicrotasks();
      expect(readRoomsStorage(harness.storage).rooms.map((r) => r.id)).toEqual([roomS1.id]);

      // Start an in-flight getSnapshot on session-1 (call #2), then disconnect & reconnect to session-2.
      harness.pushEvent(ENV_A, session1, 2);
      await flushMicrotasks();
      expect(getCallIndex).toBe(2);

      // Disconnect on same ENV_A -> immediately rotates generation & blocks writes.
      harness.setSession(ENV_A, null);
      await createProjectDepartment({ projectKey: "proj:demo", name: "While Disconnected" });
      await flushMicrotasks();
      expect(harness.calls.upsertDepartment).toHaveLength(0);

      // Reconnect on session-2 (call #3 pending).
      harness.setSession(ENV_A, session2);
      harness.pushEvent(ENV_A, session2, 3);
      await flushMicrotasks();
      expect(getCallIndex).toBe(3);

      // (a) Writes before session-2 finishes initial getSnapshot MUST be blocked.
      const waitingDepartment = createProjectDepartment({
        id: "dept-before-hydration",
        projectKey: "proj:demo",
        name: "Before Session 2 Hydrated",
      });
      await flushMicrotasks();
      expect(harness.calls.upsertDepartment).toHaveLength(0);

      // (b) Late resolution of stale session-1 getSnapshot MUST be ignored.
      resolveStaleS1Get({
        ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
        revision: 99,
        rooms: [makeRoom("room-stale-s1", "Stale Session 1")],
      });
      await flushMicrotasks();
      expect(readRoomsStorage(harness.storage).rooms.map((r) => r.id)).toEqual([roomS1.id]);

      // (c) Session-2 initial getSnapshot resolves -> hydrates and allows subsequent writes.
      resolveS2InitialGet({
        ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
        revision: 3,
        rooms: [roomS2],
        activeRoomId: roomS2.id,
      });
      await flushMicrotasks();
      expect(readRoomsStorage(harness.storage).rooms.map((r) => r.id)).toEqual([roomS2.id]);
      expect(await waitingDepartment).toMatchObject({ ok: true });

      await createProjectDepartment({
        id: "dept-after-reconnect",
        projectKey: "proj:demo",
        name: "After Reconnect",
      });
      await flushMicrotasks();
      expect(harness.calls.upsertDepartment.map((c) => c.input.department.id)).toEqual([
        "dept-before-hydration",
        "dept-after-reconnect",
      ]);
    } finally {
      harness.stop();
    }
  });

  it("isolates Env B room and department mutations from Env A unmigrated legacy localStorage", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", { localStorage: storage });

    // Seed Env A's unmigrated legacy localStorage with a room and a department (owned by Env A,
    // not yet confirmed migrated on Env A).
    const envALegacyRoom = makeRoom("room-env-a-unmigrated", "Env A Unmigrated Room");
    const envALegacyDept = makeDepartment("dept-env-a-unmigrated", "Env A Unmigrated Dept");
    writeRoomEntryStorage({ room: envALegacyRoom, messages: [], setActive: true }, storage);
    storage.setItem(
      PROJECT_DEPARTMENTS_STORAGE_KEY,
      JSON.stringify({ departments: [envALegacyDept] }),
    );
    storage.setItem("t3code:workspace-org-cache-owner:v1", ENV_A);

    let envBRev = 1;
    let envBRooms: WorkspaceRoom[] = [];
    let envBDepts: WorkspaceDepartment[] = [];
    const harness = createHarness({
      initialEnvironmentId: ENV_B,
      canOperateByEnv: { [ENV_B]: true },
      storage,
    });
    harness.onUpsertRoom(async (_env, input) => {
      envBRev += 1;
      envBRooms = [...envBRooms.filter((r) => r.id !== input.room.id), input.room];
      return {
        ok: true,
        snapshot: {
          ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
          revision: envBRev,
          rooms: envBRooms,
          activeRoomId: input.room.id,
          departments: envBDepts,
        },
      };
    });
    harness.onUpsertDepartment(async (_env, input) => {
      envBRev += 1;
      envBDepts = [...envBDepts.filter((d) => d.id !== input.department.id), input.department];
      return {
        ok: true,
        snapshot: {
          ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
          revision: envBRev,
          rooms: envBRooms,
          activeRoomId: envBRooms[0]?.id ?? null,
          departments: envBDepts,
        },
      };
    });

    try {
      // Hydrate Env B (empty server state) while Env A's legacy localStorage is still unmigrated.
      harness.pushSnapshot(ENV_B, { id: "sb-iso" }, EMPTY_WORKSPACE_ORG_SNAPSHOT);
      await flushMicrotasks();

      // Create & edit a room and a department in Env B.
      const createdRoom = await createStoredRoom({
        createWithId: "room-env-b-new",
        name: "Env B Room",
        description: "",
        members: [],
        defaultOwnerKey: null,
      });
      expect(createdRoom.ok).toBe(true);
      const editedRoom = await persistRoomDraft(
        {
          name: "Env B Room Edited",
          description: "",
          members: [],
          defaultOwnerKey: null,
        },
        "room-env-b-new",
      );
      expect(editedRoom.ok).toBe(true);

      const createdDept = await createProjectDepartment({
        id: "dept-env-b-new",
        projectKey: "proj:demo",
        name: "Env B Dept",
      });
      expect(createdDept.ok).toBe(true);
      await renameProjectDepartment("dept-env-b-new", "Env B Dept Renamed");
      await flushMicrotasks();

      // (a) Env A's legacy room & department must NEVER leak into Env B's in-memory stores or RPCs.
      expect(getCurrentRoomsSnapshot().rooms.map((r) => r.id)).toEqual(["room-env-b-new"]);
      expect(getProjectDepartmentsSnapshot().map((d) => d.id)).toEqual(["dept-env-b-new"]);
      expect(harness.calls.upsertRoom.map((c) => c.input.room.id)).toEqual([
        "room-env-b-new",
        "room-env-b-new",
      ]);
      expect(harness.calls.upsertDepartment.map((c) => c.input.department.id)).toEqual([
        "dept-env-b-new",
        "dept-env-b-new",
      ]);
      expect(harness.calls.mergeImport).toHaveLength(0);

      // (b) Env B's new/edited records must NEVER touch or overwrite Env A's legacy localStorage.
      expect(readRoomsStorage(storage).rooms.map((r) => r.id)).toEqual([envALegacyRoom.id]);
      expect(readProjectDepartmentsStorage(storage).departments.map((d) => d.id)).toEqual([
        envALegacyDept.id,
      ]);
      expect(storage.getItem("t3code:workspace-org-cache-owner:v1")).toBe(ENV_A);
      // Keep unused import check happy while asserting roster hook export exists.
      expect(typeof useRoomsRosterSnapshot).toBe("function");
    } finally {
      harness.stop();
    }
  });

  it("aborts mergeImport with 0 RPC calls when claiming cache ownership throws or fails readback", async () => {
    for (const mode of ["throw", "silent-mismatch"] as const) {
      const baseStorage = createMemoryStorage();
      const legacyRoom = makeRoom(`room-owner-fail-${mode}`, "Legacy Owner Fail");
      writeRoomEntryStorage({ room: legacyRoom, messages: [], setActive: true }, baseStorage);

      const guardedStorage: Storage = {
        get length() {
          return baseStorage.length;
        },
        clear() {
          baseStorage.clear();
        },
        getItem(key: string) {
          return baseStorage.getItem(key);
        },
        key(index: number) {
          return baseStorage.key(index);
        },
        removeItem(key: string) {
          baseStorage.removeItem(key);
        },
        setItem(key: string, value: string) {
          if (key === "t3code:workspace-org-cache-owner:v1") {
            if (mode === "throw") {
              throw new Error("QuotaExceededError");
            }
            // Silent failure: do not persist ownership key so readback returns null.
            return;
          }
          baseStorage.setItem(key, value);
        },
      };

      const harness = createHarness({
        initialEnvironmentId: ENV_A,
        canOperateByEnv: { [ENV_A]: true },
        storage: guardedStorage,
      });

      try {
        harness.pushSnapshot(ENV_A, { id: `s-${mode}` }, EMPTY_WORKSPACE_ORG_SNAPSHOT);
        await flushMicrotasks();

        expect(harness.calls.mergeImport).toHaveLength(0);
        expect(guardedStorage.getItem(workspaceOrgMigrationStorageKey(ENV_A))).toBeNull();
        expect(readRoomsStorage(guardedStorage).rooms.map((r) => r.id)).toEqual([legacyRoom.id]);
      } finally {
        harness.stop();
      }
    }
  });

  it("ignores stale session-1 subscription frames during disconnect and session-2 without re-promoting session-1", async () => {
    const roomS1 = makeRoom("room-excl-s1", "Session 1 Room");
    const roomS2 = makeRoom("room-excl-s2", "Session 2 Room", TS_2);
    const session1 = { id: "excl-session-1" };
    const session2 = { id: "excl-session-2" };

    let currentServerSnapshot: WorkspaceOrgSnapshot = {
      ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
      revision: 1,
      rooms: [roomS1],
      activeRoomId: roomS1.id,
    };

    const harness = createHarness({
      initialEnvironmentId: ENV_A,
      canOperateByEnv: { [ENV_A]: true },
    });
    harness.onGetSnapshot(async () => currentServerSnapshot);
    harness.onUpsertDepartment(async (_env, input) => ({
      ok: true,
      snapshot: {
        ...currentServerSnapshot,
        revision: currentServerSnapshot.revision + 1,
        departments: [input.department],
      },
    }));

    try {
      // Hydrate Env A on session-1.
      harness.setSession(ENV_A, session1);
      harness.pushRawEvent(ENV_A, session1, 1);
      await flushMicrotasks();
      expect(harness.calls.getSnapshot).toHaveLength(1);
      expect(readRoomsStorage(harness.storage).rooms.map((r) => r.id)).toEqual([roomS1.id]);

      // Disconnect: subscribeSession pushes null.
      harness.setSession(ENV_A, null);

      // Inject late/cached session-1 subscription frame while disconnected -> must be dropped!
      harness.pushRawEvent(ENV_A, session1, 2);
      await flushMicrotasks();
      expect(harness.calls.getSnapshot).toHaveLength(1);

      // Reconnect: subscribeSession pushes session-2 and proactively bootstraps hydration once.
      currentServerSnapshot = {
        ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
        revision: 4,
        rooms: [roomS2],
        activeRoomId: roomS2.id,
      };
      harness.setSession(ENV_A, session2);
      await flushMicrotasks();
      expect(harness.calls.getSnapshot).toHaveLength(2);
      expect(readRoomsStorage(harness.storage).rooms.map((r) => r.id)).toEqual([roomS2.id]);

      // Inject late/cached session-1 subscription frame while session-2 is active -> must be dropped
      // without rotating generation, triggering getSnapshot, or disrupting session-2.
      harness.pushRawEvent(ENV_A, session1, 99);
      await flushMicrotasks();
      expect(harness.calls.getSnapshot).toHaveLength(2);
      expect(readRoomsStorage(harness.storage).rooms.map((r) => r.id)).toEqual([roomS2.id]);

      // Writes work normally on session-2.
      await createProjectDepartment({
        id: "dept-excl-s2",
        projectKey: "proj:demo",
        name: "Session 2 Dept",
      });
      await flushMicrotasks();
      expect(harness.calls.upsertDepartment.map((c) => c.input.department.id)).toEqual([
        "dept-excl-s2",
      ]);
    } finally {
      harness.stop();
    }
  });

  it("bootstraps hydration via handleSessionChange even when session-2 initial frame arrives early and is dropped", async () => {
    const roomS1 = makeRoom("room-early-s1", "Session 1 Room");
    const roomS2 = makeRoom("room-early-s2", "Session 2 Room", TS_2);
    const session1 = { id: "early-session-1" };
    const session2 = { id: "early-session-2" };

    let currentServerSnapshot: WorkspaceOrgSnapshot = {
      ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
      revision: 1,
      rooms: [roomS1],
      activeRoomId: roomS1.id,
    };

    const harness = createHarness({
      initialEnvironmentId: ENV_A,
      canOperateByEnv: { [ENV_A]: true },
    });
    harness.onGetSnapshot(async () => currentServerSnapshot);
    harness.onUpsertDepartment(async (_env, input) => ({
      ok: true,
      snapshot: {
        ...currentServerSnapshot,
        revision: currentServerSnapshot.revision + 1,
        departments: [input.department],
      },
    }));

    try {
      // Hydrate session-1, then disconnect.
      harness.setSession(ENV_A, session1);
      await flushMicrotasks();
      expect(harness.calls.getSnapshot).toHaveLength(1);
      expect(getCurrentRoomsSnapshot().rooms.map((r) => r.id)).toEqual([roomS1.id]);

      harness.setSession(ENV_A, null);

      // Session-2's ONLY change event frame arrives BEFORE subscribeSession updates to session-2:
      // it is dropped because activeSession is still null.
      currentServerSnapshot = {
        ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
        revision: 5,
        rooms: [roomS2],
        activeRoomId: roomS2.id,
      };
      harness.pushRawEvent(ENV_A, session2, 5);
      await flushMicrotasks();
      expect(harness.calls.getSnapshot).toHaveLength(1);

      // Now subscribeSession emits session-2 with NO further change frames -> handleSessionChange
      // proactively triggers getSnapshot, hydrates session-2, and restores writes.
      harness.setSession(ENV_A, session2);
      await flushMicrotasks();
      expect(harness.calls.getSnapshot).toHaveLength(2);
      expect(getCurrentRoomsSnapshot().rooms.map((r) => r.id)).toEqual([roomS2.id]);

      await createProjectDepartment({
        id: "dept-after-early-frame",
        projectKey: "proj:demo",
        name: "Recovered Write",
      });
      await flushMicrotasks();
      expect(harness.calls.upsertDepartment.map((c) => c.input.department.id)).toEqual([
        "dept-after-early-frame",
      ]);
    } finally {
      harness.stop();
    }
  });

  it("does not regress applied revision when write permission upgrades late in the same session", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", { localStorage: storage });

    const roomRev1 = makeRoom("room-rev-1", "Rev 1 Room", TS_1);
    const roomRev2 = makeRoom("room-rev-2", "Rev 2 Room", TS_2);
    const rev1Snapshot: WorkspaceOrgSnapshot = {
      ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
      revision: 1,
      rooms: [roomRev1],
      activeRoomId: roomRev1.id,
    };
    const rev2Snapshot: WorkspaceOrgSnapshot = {
      ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
      revision: 2,
      rooms: [roomRev2],
      activeRoomId: roomRev2.id,
    };

    let currentServerSnapshot = rev1Snapshot;
    const appliedRevisions: number[] = [];
    const envListeners = new Set<(env: EnvironmentId | null) => void>();
    const sessionListeners = new Set<(session: unknown | null) => void>();
    const streamListeners = new Set<(frame: WorkspaceOrgSyncFrame) => void>();
    const permListeners = new Set<(canOperate: boolean) => void>();
    let canOperate = false;

    const stop = createWorkspaceOrgSyncBridge({
      storage,
      subscribeEnvironmentId(listener) {
        envListeners.add(listener);
        listener(ENV_A);
        return () => envListeners.delete(listener);
      },
      subscribeSession(_env, listener) {
        sessionListeners.add(listener);
        return () => sessionListeners.delete(listener);
      },
      subscribeEvents(_env, listener) {
        streamListeners.add(listener);
        return () => streamListeners.delete(listener);
      },
      subscribeCanOperate(_env, listener) {
        permListeners.add(listener);
        listener(canOperate);
        return () => permListeners.delete(listener);
      },
      readCanOperate: () => canOperate,
      getSnapshot: async () => currentServerSnapshot,
      mergeImport: async () => ({ ok: true, snapshot: currentServerSnapshot }),
      upsertRoom: async () => ({ ok: true, snapshot: currentServerSnapshot }),
      deleteRoom: async () => ({ ok: true, snapshot: currentServerSnapshot }),
      updateRoomMeta: async () => ({ ok: true, snapshot: currentServerSnapshot }),
      upsertDepartment: async () => ({ ok: true, snapshot: currentServerSnapshot }),
      upsertDepartments: async () => ({ ok: true, snapshot: currentServerSnapshot }),
      deleteDepartment: async () => ({ ok: true, snapshot: currentServerSnapshot }),
      applySnapshot(snapshot, options) {
        appliedRevisions.push(snapshot.revision);
        if (options?.persistLocalCache !== false) {
          for (const room of snapshot.rooms) {
            writeRoomEntryStorage({ room, messages: [], setActive: true }, storage);
          }
        }
      },
    });

    const session = { id: "late-perm-session" };
    try {
      // 1. Hydrate rev 1 while read-only on empty storage.
      for (const listener of sessionListeners) listener(session);
      await flushMicrotasks();
      expect(appliedRevisions).toEqual([1]);

      // 2. Receive rev 2 while still read-only.
      currentServerSnapshot = rev2Snapshot;
      for (const listener of streamListeners) listener({ session, event: { revision: 2 } });
      await flushMicrotasks();
      expect(appliedRevisions).toEqual([1, 2]);

      // 3. Write permission upgrades late (false -> true): MUST NOT regress to rev 1!
      canOperate = true;
      for (const listener of permListeners) listener(true);
      await flushMicrotasks();

      const uniqueTransitions = appliedRevisions.filter(
        (revision, index) => index === 0 || revision !== appliedRevisions[index - 1],
      );
      expect(uniqueTransitions).toEqual([1, 2]);
      expect(appliedRevisions.every((r, i) => i === 0 || r >= appliedRevisions[i - 1]!)).toBe(true);
      expect(appliedRevisions.at(-1)).toBe(2);
      expect(readRoomsStorage(storage).rooms.map((r) => r.id)).toEqual([roomRev2.id]);
      expect(storage.getItem(workspaceOrgMigrationStorageKey(ENV_A))).toBe("1");
    } finally {
      stop();
    }
  });
});
