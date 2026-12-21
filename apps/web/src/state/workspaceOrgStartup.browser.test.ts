import { createMemoryHistory } from "@tanstack/react-router";
import {
  EMPTY_WORKSPACE_ORG_SNAPSHOT,
  EnvironmentId,
  type WorkspaceOrgSnapshot,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { startPostCommitAppServices } from "../appInit";
import { getRouter } from "../router";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  createProjectDepartment,
  getProjectDepartmentsSnapshot,
  readProjectDepartmentsStorage,
} from "./departments/storage";
import { readRoomsStorage, writeRoomEntryStorage } from "./rooms/storage";
import { createStoredRoom, getCurrentRoomsSnapshot } from "./rooms/useRoomsController";
import type { WorkspaceOrgSyncDeps } from "./workspaceOrgSync";

const environmentId = EnvironmentId.make("workspace-org-startup");
const otherEnvironmentId = EnvironmentId.make("workspace-org-other");
const deferred = vi.hoisted(() => ({
  moduleRequested: Promise.withResolvers<void>(),
  moduleLoad: Promise.withResolvers<void>(),
  deps: undefined as WorkspaceOrgSyncDeps | undefined,
  selectEnvironment: undefined as ((id: EnvironmentId) => void) | undefined,
}));

vi.mock(import("./primaryEnvironment"), async (original) => {
  const primaryEnvironmentIdAtom = Atom.make(EnvironmentId.make("workspace-org-startup"));
  deferred.selectEnvironment = (id) => appAtomRegistry.set(primaryEnvironmentIdAtom, id);
  return { ...(await original()), primaryEnvironmentIdAtom };
});
vi.mock(import("./workspaceOrgSync"), async (original) => {
  const module = await original();
  deferred.moduleRequested.resolve();
  await deferred.moduleLoad.promise;
  return {
    ...module,
    startWorkspaceOrgSync: () => module.createWorkspaceOrgSyncBridge(deferred.deps!),
  };
});
vi.mock(import("../components/pullRequest/guide/PullRequestGuideRunCoordinator"), () => ({
  startGuideRunNotifications: () => () => {},
}));

function setWorkspaceOrgDependencies(
  dependencies: Pick<WorkspaceOrgSyncDeps, "getSnapshot" | "upsertRoom"> &
    Partial<Pick<WorkspaceOrgSyncDeps, "upsertDepartment">>,
): void {
  const unexpected = async () => {
    throw new Error("Unexpected workspace organization command");
  };
  deferred.deps = {
    subscribeEnvironmentId: (listener) => {
      listener(environmentId);
      return () => {};
    },
    subscribeSession: (_id, listener) => {
      listener({});
      return () => {};
    },
    subscribeEvents: () => () => {},
    subscribeCanOperate: () => () => {},
    readCanOperate: () => true,
    upsertDepartment: unexpected,
    upsertDepartments: unexpected,
    mergeImport: unexpected,
    deleteRoom: unexpected,
    updateRoomMeta: unexpected,
    deleteDepartment: unexpected,
    ...dependencies,
  };
}

it("waits for lazy workspace synchronization and acknowledges room and department writes on the server", async () => {
  const persisted = {
    id: "persisted-room",
    name: "Persisted room",
    description: "",
    members: [],
    defaultOwnerKey: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
  localStorage.setItem(`t3code:workspace-org-migrated:v1:${environmentId}`, "1");
  localStorage.setItem("t3code:workspace-org-cache-owner:v1", environmentId);
  expect(writeRoomEntryStorage({ room: persisted, messages: [] }).ok).toBe(true);
  let server: WorkspaceOrgSnapshot = {
    ...EMPTY_WORKSPACE_ORG_SNAPSHOT,
    revision: 7,
    rooms: [persisted],
  };
  const fetchStarted = Promise.withResolvers<void>();
  const fetchReleased = Promise.withResolvers<void>();
  const firstCommitStarted = Promise.withResolvers<void>();
  const commitReleased = Promise.withResolvers<void>();
  const write = (changes: Partial<WorkspaceOrgSnapshot>) => {
    server = { ...server, ...changes, revision: server.revision + 1 };
    return { ok: true, snapshot: server } as const;
  };
  const getSnapshot: WorkspaceOrgSyncDeps["getSnapshot"] = async () => {
    fetchStarted.resolve();
    await fetchReleased.promise;
    return server;
  };
  const firstCommit = async () => {
    firstCommitStarted.resolve();
    await commitReleased.promise;
  };
  const upsertRoom = vi.fn<WorkspaceOrgSyncDeps["upsertRoom"]>(async (_env, { room }) => {
    await firstCommit();
    return write({ rooms: [...server.rooms, room] });
  });
  const upsertDepartment = vi.fn<WorkspaceOrgSyncDeps["upsertDepartment"]>(
    async (_env, { department }) => {
      await firstCommit();
      return write({ departments: [...server.departments, department] });
    },
  );
  setWorkspaceOrgDependencies({ getSnapshot, upsertRoom, upsertDepartment });
  const stop = startPostCommitAppServices(getRouter(createMemoryHistory()));
  try {
    await deferred.moduleRequested.promise;
    const priorRoom = createStoredRoom({
      name: "Room requested before switching environments",
      description: "",
      members: [],
      defaultOwnerKey: null,
    });
    deferred.selectEnvironment!(otherEnvironmentId);
    deferred.selectEnvironment!(environmentId);
    let roomFinished = false;
    let departmentFinished = false;
    const room = Promise.resolve(
      createStoredRoom({
        name: "New room",
        description: "",
        members: [],
        defaultOwnerKey: null,
      }),
    ).then((result) => {
      roomFinished = true;
      return result;
    });
    const department = Promise.resolve(
      createProjectDepartment({
        name: "New department",
        projectKey: `${environmentId}:project`,
      }),
    ).then((result) => {
      departmentFinished = true;
      return result;
    });
    await Promise.resolve();
    const beforeModuleLoaded = {
      roomFinished,
      departmentFinished,
      rooms: readRoomsStorage().rooms.map(({ name }) => name),
      departments: readProjectDepartmentsStorage().departments,
    };

    deferred.moduleLoad.resolve();
    await fetchStarted.promise;
    expect(upsertRoom).not.toHaveBeenCalled();
    expect(upsertDepartment).not.toHaveBeenCalled();
    fetchReleased.resolve();
    expect(beforeModuleLoaded).toEqual({
      roomFinished: false,
      departmentFinished: false,
      rooms: ["Persisted room"],
      departments: [],
    });
    await firstCommitStarted.promise;
    expect(roomFinished).toBe(false);
    expect(departmentFinished).toBe(false);
    commitReleased.resolve();
    expect(await priorRoom).toMatchObject({ ok: false });
    expect(await room).toMatchObject({ ok: true, room: { name: "New room" } });
    expect(await department).toMatchObject({ ok: true, department: { name: "New department" } });
    expect(upsertRoom).toHaveBeenCalledTimes(1);
    expect(upsertDepartment).toHaveBeenCalledTimes(1);
    expect(getCurrentRoomsSnapshot().rooms).toEqual(server.rooms);
    expect(readRoomsStorage().rooms).toEqual(server.rooms);
    expect(getProjectDepartmentsSnapshot()).toEqual(server.departments);
    expect(readProjectDepartmentsStorage().departments).toEqual(server.departments);
  } finally {
    deferred.moduleLoad.resolve();
    fetchReleased.resolve();
    commitReleased.resolve();
    stop();
    localStorage.clear();
  }
});

it("rejects a room waiting for the first snapshot when the environment is left and reselected", async () => {
  const fetchStarted = Promise.withResolvers<void>();
  const initialSnapshot = Promise.withResolvers<WorkspaceOrgSnapshot>();
  const upsertRoom = vi.fn<WorkspaceOrgSyncDeps["upsertRoom"]>(async (_env, { room }) => ({
    ok: true,
    snapshot: { ...EMPTY_WORKSPACE_ORG_SNAPSHOT, revision: 8, rooms: [room] },
  }));
  setWorkspaceOrgDependencies({
    getSnapshot: () => {
      fetchStarted.resolve();
      return initialSnapshot.promise;
    },
    upsertRoom,
  });
  deferred.moduleLoad.resolve();
  const stop = startPostCommitAppServices(getRouter(createMemoryHistory()));
  try {
    await fetchStarted.promise;
    const stale = createStoredRoom({
      name: "Stale room",
      description: "",
      members: [],
      defaultOwnerKey: null,
    });
    await Promise.resolve();
    deferred.selectEnvironment!(otherEnvironmentId);
    deferred.selectEnvironment!(environmentId);
    initialSnapshot.resolve({ ...EMPTY_WORKSPACE_ORG_SNAPSHOT, revision: 7 });
    expect(await stale).toMatchObject({ ok: false });
    expect(upsertRoom).not.toHaveBeenCalled();
    await expect.poll(() => getCurrentRoomsSnapshot().rooms).toEqual([]);
    expect(readRoomsStorage().rooms).toEqual([]);
  } finally {
    initialSnapshot.resolve(EMPTY_WORKSPACE_ORG_SNAPSHOT);
    stop();
    localStorage.clear();
  }
});
