import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { resetRoomsEntranceForTests } from "~/components/rooms/roomsEntrance";
import {
  createProjectDepartment,
  getProjectDepartmentsSnapshot,
  PROJECT_DEPARTMENTS_STORAGE_KEY,
  readProjectDepartmentsStorage,
  resetProjectDepartmentsForTests,
} from "~/state/departments/storage";
import {
  readThreadCharacterOverrides,
  resetThreadCharacterOverridesForTests,
} from "./characterOverrides";
import {
  readRoomsStorage,
  ROOMS_STORAGE_KEY,
  writeRoomEntryStorage,
  writeRoomLastReadStorage,
} from "./storage";
import { createStoredRoom, deleteStoredRoom, markRoomAsRead } from "./useRoomsController";
import {
  bootstrapDepartmentSquad,
  PENDING_SQUAD_ATTEMPT_KEY_PREFIX,
  PENDING_SQUAD_FENCE_KEY_PREFIX,
  resetPendingSquadCleanupForTests,
} from "./bootstrapDepartmentSquad";
import { buildPresetSquadBlueprint, type AvailableProviderModelEntry } from "./squadBlueprints";

const ENV_ID = EnvironmentId.make("env-test");
const PROJECT_ID = ProjectId.make("proj-test");

const FULL_PROVIDERS: readonly AvailableProviderModelEntry[] = [
  {
    providerInstanceId: "codex-main",
    driverKind: "codex",
    enabled: true,
    models: [
      { id: "gpt-6.2-sol", label: "GPT-6.2-Sol" },
      { id: "gpt-6.2-astra", label: "GPT-6.2-Astra" },
    ],
  },
  {
    providerInstanceId: "ag-main",
    driverKind: "antigravity",
    enabled: true,
    models: [
      { id: "gemini-4-neon", label: "Gemini 4 Neon" },
      { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
      { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
    ],
  },
];

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
  };
}

beforeEach(() => {
  const storage = createMemoryStorage();
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("window", {
    localStorage: storage,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
});

afterEach(() => {
  resetPendingSquadCleanupForTests();
  resetProjectDepartmentsForTests();
  resetThreadCharacterOverridesForTests();
  resetRoomsEntranceForTests();
  vi.unstubAllGlobals();
});

describe("bootstrapDepartmentSquad", () => {
  it("creates role threads, writes 2.5D character overrides, binds workflow, links department, and skips turns in silent mode", async () => {
    const createThread = vi.fn(async () => ({ ok: true as const }));
    const startTurn = vi.fn(async () => ({ ok: true as const }));
    const triggerEntrance = vi.fn();
    const navigateToRoom = vi.fn();

    const draft = buildPresetSquadBlueprint("engineering", "balanced", "hybrid");
    const result = await bootstrapDepartmentSquad(
      {
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        projectKey: `${ENV_ID}:${PROJECT_ID}`,
        projectTitle: "T3 Code",
        draft,
        silentOnboarding: true,
        availableProviders: FULL_PROVIDERS,
        navigateToRoom,
      },
      {
        canOperateEnvironment: () => true,
        createThread,
        startTurn,
        triggerEntrance,
      },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // 4 engineering roles created, zero onboarding turns dispatched when silentOnboarding=true.
    expect(createThread).toHaveBeenCalledTimes(4);
    expect(startTurn).not.toHaveBeenCalled();

    // Room has 4 members with charters, leader as defaultOwnerKey, and mapped workflow nodes.
    expect(result.room.members).toHaveLength(4);
    expect(result.room.members.every((member) => Boolean(member.charter))).toBe(true);
    expect(result.room.defaultOwnerKey).toBe(result.room.members[0]?.key);
    expect(result.room.workflow).toBeDefined();
    expect(result.room.workflow?.nodes).toHaveLength(5);
    expect(
      result.room.workflow?.nodes.find((n) => n.kind === "review")?.rejectTargetMemberKey,
    ).toBe(result.room.members[2]?.key);

    // 2.5D animal avatars persisted for each thread key.
    const overrides = readThreadCharacterOverrides();
    expect(overrides[result.room.members[0]!.key]?.characterId).toBe("boss-pelican");
    expect(overrides[result.room.members[1]!.key]?.characterId).toBe("design-cat");
    expect(overrides[result.room.members[2]!.key]?.characterId).toBe("panda-arch");
    expect(overrides[result.room.members[3]!.key]?.characterId).toBe("qa-owl");

    // Department created and linked to room + all created thread keys.
    const departments = getProjectDepartmentsSnapshot();
    expect(departments).toHaveLength(1);
    expect(departments[0]?.roomId).toBe(result.room.id);
    expect(departments[0]?.threadKeys).toEqual(result.createdThreadKeys);

    // Entrance motion triggered and navigated directly to the new room.
    expect(triggerEntrance).toHaveBeenCalledWith("navigation");
    expect(navigateToRoom).toHaveBeenCalledWith(result.room.id);
  });

  it("dispatches role onboarding turns when silentOnboarding is false", async () => {
    const createThread = vi.fn(async () => ({ ok: true as const }));
    const startTurn = vi.fn(async (_params: { readonly text: string }) => ({ ok: true as const }));

    const draft = buildPresetSquadBlueprint("operations", "economy", "hybrid");
    const result = await bootstrapDepartmentSquad(
      {
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        projectKey: `${ENV_ID}:${PROJECT_ID}`,
        projectTitle: "Growth App",
        draft,
        silentOnboarding: false,
        availableProviders: FULL_PROVIDERS,
      },
      {
        canOperateEnvironment: () => true,
        createThread,
        startTurn,
      },
    );

    expect(result.ok).toBe(true);
    expect(createThread).toHaveBeenCalledTimes(4);
    expect(startTurn).toHaveBeenCalledTimes(4);
    expect(startTurn.mock.calls[0]?.[0]?.text).toContain("Role charter:");
  });

  it("fails cleanly when no enabled provider model is available", async () => {
    const createThread = vi.fn(async () => ({ ok: true as const }));
    const draft = buildPresetSquadBlueprint("engineering", "economy", "hybrid");

    const result = await bootstrapDepartmentSquad(
      {
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        projectKey: `${ENV_ID}:${PROJECT_ID}`,
        projectTitle: "T3 Code",
        draft,
        silentOnboarding: true,
        availableProviders: [],
      },
      {
        canOperateEnvironment: () => true,
        createThread,
      },
    );

    expect(result.ok).toBe(false);
    expect(createThread).not.toHaveBeenCalled();
  });

  it("rolls back already-created threads and avatar overrides when a subsequent thread fails", async () => {
    const createdThreadIds: string[] = [];
    const deletedThreadIds: string[] = [];
    let callCount = 0;
    const createThread = vi.fn(async (params: { readonly threadId: string }) => {
      callCount += 1;
      if (callCount === 2) {
        return { ok: false as const, error: "Simulated thread #2 failure" };
      }
      createdThreadIds.push(params.threadId);
      return { ok: true as const };
    });
    const deleteThread = vi.fn(async (params: { readonly threadId: string }) => {
      deletedThreadIds.push(params.threadId);
      return { ok: true as const };
    });

    const draft = buildPresetSquadBlueprint("engineering", "economy", "hybrid");
    const firstAttempt = await bootstrapDepartmentSquad(
      {
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        projectKey: `${ENV_ID}:${PROJECT_ID}`,
        projectTitle: "T3 Code",
        draft,
        silentOnboarding: true,
        availableProviders: FULL_PROVIDERS,
      },
      {
        canOperateEnvironment: () => true,
        createThread,
        deleteThread,
      },
    );

    expect(firstAttempt.ok).toBe(false);
    expect(createdThreadIds).toHaveLength(1);
    // Write-ahead rollback cleans both confirmed role #1 and ambiguous failed role #2.
    expect(deletedThreadIds).toContain(createdThreadIds[0]);
    expect(deletedThreadIds).toHaveLength(2);
    expect(readThreadCharacterOverrides()).toEqual({});
    expect(getProjectDepartmentsSnapshot()).toEqual([]);
  });

  it("rolls back created room, threads, and overrides when department persistence fails", async () => {
    const deletedThreadIds: string[] = [];
    const deletedRoomIds: string[] = [];
    const navigateToRoom = vi.fn();
    const createThread = vi.fn(async () => ({ ok: true as const }));
    const deleteThread = vi.fn(async (params: { readonly threadId: string }) => {
      deletedThreadIds.push(params.threadId);
      return { ok: true as const };
    });
    const deleteRoom = vi.fn((roomId: string) => {
      deletedRoomIds.push(roomId);
      return true;
    });
    const createDepartment = vi.fn(() => ({
      ok: false as const,
      error: "QuotaExceededError",
    }));

    const draft = buildPresetSquadBlueprint("engineering", "economy", "hybrid");
    const result = await bootstrapDepartmentSquad(
      {
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        projectKey: `${ENV_ID}:${PROJECT_ID}`,
        projectTitle: "T3 Code",
        draft,
        silentOnboarding: true,
        availableProviders: FULL_PROVIDERS,
        navigateToRoom,
      },
      {
        canOperateEnvironment: () => true,
        createThread,
        deleteThread,
        deleteRoom,
        createDepartment,
      },
    );

    expect(result.ok).toBe(false);
    expect(deletedThreadIds).toHaveLength(4);
    expect(deletedRoomIds).toHaveLength(1);
    expect(readThreadCharacterOverrides()).toEqual({});
    expect(navigateToRoom).not.toHaveBeenCalled();
  });

  it("cleans up leftover threads from an offline rollback failure before retry so Lead is never duplicated", async () => {
    const liveThreads = new Set<string>();
    let online = false;
    let attempt1Calls = 0;

    const createThread = vi.fn(async (params: { readonly threadId: string }) => {
      if (!online) {
        attempt1Calls += 1;
        if (attempt1Calls === 2) {
          return { ok: false as const, error: "Disconnected mid-bootstrap" };
        }
      }
      liveThreads.add(params.threadId);
      return { ok: true as const };
    });
    const deleteThread = vi.fn(async (params: { readonly threadId: string }) => {
      if (!online) {
        return { ok: false as const, error: "Still disconnected during rollback" };
      }
      liveThreads.delete(params.threadId);
      return { ok: true as const };
    });

    const draft = buildPresetSquadBlueprint("engineering", "economy", "hybrid");

    // Attempt 1: role #1 succeeds, role #2 fails while offline, rollback delete also fails.
    const failedAttempt = await bootstrapDepartmentSquad(
      {
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        projectKey: `${ENV_ID}:${PROJECT_ID}`,
        projectTitle: "T3 Code",
        draft,
        silentOnboarding: true,
        availableProviders: FULL_PROVIDERS,
      },
      { canOperateEnvironment: () => true, createThread, deleteThread },
    );
    expect(failedAttempt.ok).toBe(false);
    expect(liveThreads.size).toBe(1);

    // Reconnect and retry: stale Lead thread is deleted first, leaving exactly 4 threads total (1 Lead).
    online = true;
    const retryAttempt = await bootstrapDepartmentSquad(
      {
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        projectKey: `${ENV_ID}:${PROJECT_ID}`,
        projectTitle: "T3 Code",
        draft,
        silentOnboarding: true,
        availableProviders: FULL_PROVIDERS,
      },
      { canOperateEnvironment: () => true, createThread, deleteThread },
    );
    expect(retryAttempt.ok).toBe(true);
    expect(liveThreads.size).toBe(4);
  });

  it("cleans up lost-ACK threads and persisted pending rollbacks across reload before retrying", async () => {
    const serverThreads = new Set<string>();
    let callNum = 0;

    // Simulate server creating role #2 (lost ACK: server created thread, RPC returned failure).
    const createThread = vi.fn(async (params: { readonly threadId: string }) => {
      callNum += 1;
      serverThreads.add(params.threadId);
      if (callNum === 2) {
        return { ok: false as const, error: "Network timeout (ACK lost)" };
      }
      return { ok: true as const };
    });
    let deleteOnline = false;
    const deleteThread = vi.fn(async (params: { readonly threadId: string }) => {
      if (!deleteOnline) {
        return { ok: false as const, error: "Still offline" };
      }
      serverThreads.delete(params.threadId);
      return { ok: true as const };
    });

    const draft = buildPresetSquadBlueprint("engineering", "economy", "hybrid");
    const attempt1 = await bootstrapDepartmentSquad(
      {
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        projectKey: `${ENV_ID}:${PROJECT_ID}`,
        projectTitle: "T3 Code",
        draft,
        silentOnboarding: true,
        availableProviders: FULL_PROVIDERS,
      },
      { canOperateEnvironment: () => true, createThread, deleteThread },
    );
    expect(attempt1.ok).toBe(false);
    // Both role #1 and lost-ACK role #2 exist on server and were persisted to localStorage.
    expect(serverThreads.size).toBe(2);

    // Simulate a page reload by clearing only in-memory state while keeping localStorage intact.
    const savedEntries: [string, string][] = [];
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (key?.startsWith(PENDING_SQUAD_ATTEMPT_KEY_PREFIX)) {
        const value = window.localStorage.getItem(key);
        if (value) savedEntries.push([key, value]);
      }
    }
    expect(savedEntries.length).toBeGreaterThan(0);
    resetPendingSquadCleanupForTests();
    for (const [key, value] of savedEntries) {
      window.localStorage.setItem(key, value);
    }

    // Reconnect and retry after reload: both stale threads are deleted before creating the new squad.
    deleteOnline = true;
    const attempt2 = await bootstrapDepartmentSquad(
      {
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        projectKey: `${ENV_ID}:${PROJECT_ID}`,
        projectTitle: "T3 Code",
        draft,
        silentOnboarding: true,
        availableProviders: FULL_PROVIDERS,
      },
      { canOperateEnvironment: () => true, createThread, deleteThread },
    );
    expect(attempt2.ok).toBe(true);
    expect(serverThreads.size).toBe(4);
    const remainingKeys: string[] = [];
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (key?.startsWith(PENDING_SQUAD_ATTEMPT_KEY_PREFIX)) remainingKeys.push(key);
    }
    expect(remainingKeys).toEqual([]);
  });

  it("rolls back and reports failure when non-silent onboarding turns fail", async () => {
    const deletedThreadIds: string[] = [];
    const deletedRoomIds: string[] = [];
    const navigateToRoom = vi.fn();
    const createThread = vi.fn(async () => ({ ok: true as const }));
    const deleteThread = vi.fn(async (params: { readonly threadId: string }) => {
      deletedThreadIds.push(params.threadId);
      return { ok: true as const };
    });
    const deleteRoom = vi.fn((roomId: string) => {
      deletedRoomIds.push(roomId);
      return true;
    });
    const startTurn = vi.fn(async () => ({
      ok: false as const,
      error: "Onboarding turn rejected",
    }));

    const draft = buildPresetSquadBlueprint("operations", "economy", "hybrid");
    const result = await bootstrapDepartmentSquad(
      {
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        projectKey: `${ENV_ID}:${PROJECT_ID}`,
        projectTitle: "Growth App",
        draft,
        silentOnboarding: false,
        availableProviders: FULL_PROVIDERS,
        navigateToRoom,
      },
      {
        canOperateEnvironment: () => true,
        createThread,
        deleteThread,
        deleteRoom,
        startTurn,
      },
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("Onboarding turn rejected");
    }
    expect(deletedThreadIds).toHaveLength(4);
    expect(deletedRoomIds).toHaveLength(0);
    expect(readRoomsStorage().rooms).toEqual([]);
    expect(getProjectDepartmentsSnapshot()).toEqual([]);
    expect(readThreadCharacterOverrides()).toEqual({});
    expect(navigateToRoom).not.toHaveBeenCalled();
  });

  it("does not delete another tab's active in-progress threads when launching concurrently in the same project", async () => {
    const serverThreads = new Set<string>();
    const deletedThreads: string[] = [];
    let releaseTabAOnboarding!: () => void;
    const tabAWaiting = new Promise<void>((resolve) => {
      releaseTabAOnboarding = resolve;
    });
    let tabAOnboardingStarted!: () => void;
    const tabAReady = new Promise<void>((resolve) => {
      tabAOnboardingStarted = resolve;
    });

    const createThread = vi.fn(async (params: { readonly threadId: string }) => {
      serverThreads.add(params.threadId);
      return { ok: true as const };
    });
    const deleteThread = vi.fn(async (params: { readonly threadId: string }) => {
      deletedThreads.push(params.threadId);
      serverThreads.delete(params.threadId);
      return { ok: true as const };
    });

    let startTurnCalls = 0;
    const startTurnA = vi.fn(async () => {
      startTurnCalls += 1;
      if (startTurnCalls === 1) {
        tabAOnboardingStarted();
        await tabAWaiting;
      }
      return { ok: true as const };
    });

    const launchA = bootstrapDepartmentSquad(
      {
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        projectKey: `${ENV_ID}:${PROJECT_ID}`,
        projectTitle: "T3 Code",
        draft: buildPresetSquadBlueprint("engineering", "economy", "hybrid"),
        silentOnboarding: false,
        availableProviders: FULL_PROVIDERS,
      },
      { canOperateEnvironment: () => true, createThread, deleteThread, startTurn: startTurnA },
    );

    // Wait until Tab A has created its room & department and is awaiting onboarding.
    await tabAReady;

    // Tab B launches concurrently in the same project.
    const resultB = await bootstrapDepartmentSquad(
      {
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        projectKey: `${ENV_ID}:${PROJECT_ID}`,
        projectTitle: "T3 Code",
        draft: buildPresetSquadBlueprint("operations", "economy", "hybrid"),
        silentOnboarding: true,
        availableProviders: FULL_PROVIDERS,
      },
      { canOperateEnvironment: () => true, createThread, deleteThread },
    );

    releaseTabAOnboarding();
    const resultA = await launchA;

    expect(resultA.ok).toBe(true);
    expect(resultB.ok).toBe(true);
    expect(deletedThreads).toEqual([]);
    expect(serverThreads.size).toBe(8);
  });

  it("fails closed when write-ahead cleanup persistence fails, and protects committed squads if post-commit clear fails", async () => {
    // 1. Write-ahead failure aborts BEFORE creating any role thread.
    const createThreadBlocked = vi.fn(async () => ({ ok: true as const }));
    const failingWriteStorage: Storage = {
      ...createMemoryStorage(),
      setItem: (key: string) => {
        if (key.startsWith(PENDING_SQUAD_ATTEMPT_KEY_PREFIX)) {
          throw new Error("QuotaExceededError");
        }
      },
    };
    vi.stubGlobal("localStorage", failingWriteStorage);
    vi.stubGlobal("window", {
      localStorage: failingWriteStorage,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    const blocked = await bootstrapDepartmentSquad(
      {
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        projectKey: `${ENV_ID}:${PROJECT_ID}`,
        projectTitle: "T3 Code",
        draft: buildPresetSquadBlueprint("engineering", "economy", "hybrid"),
        silentOnboarding: true,
        availableProviders: FULL_PROVIDERS,
      },
      { canOperateEnvironment: () => true, createThread: createThreadBlocked },
    );
    expect(blocked.ok).toBe(false);
    expect(createThreadBlocked).not.toHaveBeenCalled();

    // 2. Post-commit clear failure + reload + expired lease still never deletes committed squad threads.
    const baseStorage = createMemoryStorage();
    let failRemove = true;
    const flakyRemoveStorage: Storage = {
      get length() {
        return baseStorage.length;
      },
      clear: () => baseStorage.clear(),
      getItem: (key: string) => baseStorage.getItem(key),
      key: (index: number) => baseStorage.key(index),
      setItem: (key: string, value: string) => baseStorage.setItem(key, value),
      removeItem: (key: string) => {
        if (failRemove && key.startsWith(PENDING_SQUAD_ATTEMPT_KEY_PREFIX)) {
          throw new Error("Storage remove failed");
        }
        baseStorage.removeItem(key);
      },
    };
    vi.stubGlobal("localStorage", flakyRemoveStorage);
    vi.stubGlobal("window", {
      localStorage: flakyRemoveStorage,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    const serverThreads = new Set<string>();
    const deletedThreads: string[] = [];
    const createThread = vi.fn(async (params: { readonly threadId: string }) => {
      serverThreads.add(params.threadId);
      return { ok: true as const };
    });
    const deleteThread = vi.fn(async (params: { readonly threadId: string }) => {
      deletedThreads.push(params.threadId);
      serverThreads.delete(params.threadId);
      return { ok: true as const };
    });

    const first = await bootstrapDepartmentSquad(
      {
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        projectKey: `${ENV_ID}:${PROJECT_ID}`,
        projectTitle: "T3 Code",
        draft: buildPresetSquadBlueprint("engineering", "economy", "hybrid"),
        silentOnboarding: true,
        availableProviders: FULL_PROVIDERS,
      },
      { canOperateEnvironment: () => true, createThread, deleteThread },
    );
    expect(first.ok).toBe(true);
    expect(serverThreads.size).toBe(4);

    // Simulate reload + expired lease on the stale persisted entry.
    const expiredEntries: [string, string][] = [];
    for (let index = 0; index < baseStorage.length; index += 1) {
      const key = baseStorage.key(index);
      if (!key?.startsWith(PENDING_SQUAD_ATTEMPT_KEY_PREFIX)) continue;
      const raw = baseStorage.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as { heartbeatAt: number };
      parsed.heartbeatAt = 0;
      expiredEntries.push([key, JSON.stringify(parsed)]);
    }
    expect(expiredEntries.length).toBeGreaterThan(0);
    failRemove = false;
    resetPendingSquadCleanupForTests();
    for (const [key, value] of expiredEntries) {
      baseStorage.setItem(key, value);
    }

    const second = await bootstrapDepartmentSquad(
      {
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        projectKey: `${ENV_ID}:${PROJECT_ID}`,
        projectTitle: "T3 Code",
        draft: buildPresetSquadBlueprint("operations", "economy", "hybrid"),
        silentOnboarding: true,
        availableProviders: FULL_PROVIDERS,
      },
      { canOperateEnvironment: () => true, createThread, deleteThread },
    );
    expect(second.ok).toBe(true);
    expect(deletedThreads).toEqual([]);
    expect(serverThreads.size).toBe(8);
  });

  it("fences a stalled attempt past the 60s lease so it rolls back instead of committing deleted threads, and isolates per-attempt keys across projects", async () => {
    let fakeNow = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      const serverThreads = new Set<string>();
      let releaseStalledRpc!: () => void;
      const stalledRpcGate = new Promise<void>((resolve) => {
        releaseStalledRpc = resolve;
      });
      let stalledRpcEntered!: () => void;
      const stalledRpcReady = new Promise<void>((resolve) => {
        stalledRpcEntered = resolve;
      });
      let tabACalls = 0;

      const createThreadA = vi.fn(async (params: { readonly threadId: string }) => {
        tabACalls += 1;
        serverThreads.add(params.threadId);
        if (tabACalls === 2) {
          stalledRpcEntered();
          await stalledRpcGate;
        }
        return { ok: true as const };
      });
      const createThreadB = vi.fn(async (params: { readonly threadId: string }) => {
        serverThreads.add(params.threadId);
        return { ok: true as const };
      });
      const deleteThread = vi.fn(async (params: { readonly threadId: string }) => {
        serverThreads.delete(params.threadId);
        return { ok: true as const };
      });

      const launchA = bootstrapDepartmentSquad(
        {
          environmentId: ENV_ID,
          projectId: PROJECT_ID,
          projectKey: `${ENV_ID}:${PROJECT_ID}`,
          projectTitle: "T3 Code",
          draft: buildPresetSquadBlueprint("engineering", "economy", "hybrid"),
          silentOnboarding: true,
          availableProviders: FULL_PROVIDERS,
        },
        { canOperateEnvironment: () => true, createThread: createThreadA, deleteThread },
      );

      await stalledRpcReady;
      // Advance clock past the 60s lease without firing heartbeat intervals.
      fakeNow += 60_001;

      const resultB = await bootstrapDepartmentSquad(
        {
          environmentId: ENV_ID,
          projectId: PROJECT_ID,
          projectKey: `${ENV_ID}:${PROJECT_ID}`,
          projectTitle: "T3 Code",
          draft: buildPresetSquadBlueprint("operations", "economy", "hybrid"),
          silentOnboarding: true,
          availableProviders: FULL_PROVIDERS,
        },
        { canOperateEnvironment: () => true, createThread: createThreadB, deleteThread },
      );
      expect(resultB.ok).toBe(true);

      // Now Tab A's stalled RPC finally resolves: A detects fencing and aborts without committing.
      releaseStalledRpc();
      const resultA = await launchA;
      expect(resultA.ok).toBe(false);
      // Only Tab B's 4 healthy threads remain on the server and 1 department exists.
      expect(serverThreads.size).toBe(4);
      expect(getProjectDepartmentsSnapshot()).toHaveLength(1);
      expect(getProjectDepartmentsSnapshot()[0]?.name).toBe("Operations");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("refuses to delete an expired attempt's threads when fence persistence fails, and prevents stale heartbeats from clearing an active fence", async () => {
    let fakeNow = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      // 1. Fence write fails -> Tab B aborts without deleting any of Tab A's threads.
      const baseStorage = createMemoryStorage();
      let failFenceWrite = true;
      const fenceBlockingStorage: Storage = {
        get length() {
          return baseStorage.length;
        },
        clear: () => baseStorage.clear(),
        getItem: (key: string) => baseStorage.getItem(key),
        key: (index: number) => baseStorage.key(index),
        removeItem: (key: string) => baseStorage.removeItem(key),
        setItem: (key: string, value: string) => {
          if (failFenceWrite && key.startsWith(PENDING_SQUAD_FENCE_KEY_PREFIX)) {
            throw new Error("Fence QuotaExceededError");
          }
          baseStorage.setItem(key, value);
        },
      };
      vi.stubGlobal("localStorage", fenceBlockingStorage);
      vi.stubGlobal("window", {
        localStorage: fenceBlockingStorage,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      });

      const serverThreads = new Set<string>();
      const deletedThreads: string[] = [];
      let releaseA!: () => void;
      const gateA = new Promise<void>((resolve) => {
        releaseA = resolve;
      });
      let enteredA!: () => void;
      const readyA = new Promise<void>((resolve) => {
        enteredA = resolve;
      });
      let callsA = 0;

      const createThreadA = vi.fn(async (params: { readonly threadId: string }) => {
        callsA += 1;
        serverThreads.add(params.threadId);
        if (callsA === 2) {
          enteredA();
          await gateA;
        }
        return { ok: true as const };
      });
      const deleteThread = vi.fn(async (params: { readonly threadId: string }) => {
        deletedThreads.push(params.threadId);
        serverThreads.delete(params.threadId);
        return { ok: true as const };
      });

      const launchA = bootstrapDepartmentSquad(
        {
          environmentId: ENV_ID,
          projectId: PROJECT_ID,
          projectKey: `${ENV_ID}:${PROJECT_ID}`,
          projectTitle: "T3 Code",
          draft: buildPresetSquadBlueprint("engineering", "economy", "hybrid"),
          silentOnboarding: true,
          availableProviders: FULL_PROVIDERS,
        },
        { canOperateEnvironment: () => true, createThread: createThreadA, deleteThread },
      );

      await readyA;
      fakeNow += 60_001;

      // Tab B tries to fence A, fence write throws -> B fails closed and deletes 0 threads of A.
      const blockedB = await bootstrapDepartmentSquad(
        {
          environmentId: ENV_ID,
          projectId: PROJECT_ID,
          projectKey: `${ENV_ID}:${PROJECT_ID}`,
          projectTitle: "T3 Code",
          draft: buildPresetSquadBlueprint("operations", "economy", "hybrid"),
          silentOnboarding: true,
          availableProviders: FULL_PROVIDERS,
        },
        {
          canOperateEnvironment: () => true,
          createThread: vi.fn(async () => ({ ok: true as const })),
          deleteThread,
        },
      );
      expect(blockedB.ok).toBe(false);
      expect(deletedThreads).toEqual([]);

      // 2. Now allow fence write; B fences A on separate key, even if A overwrites its attempt key
      // with an `in_progress` heartbeat, A still observes the separate fence key and aborts!
      failFenceWrite = false;
      const createThreadB = vi.fn(async (params: { readonly threadId: string }) => {
        serverThreads.add(params.threadId);
        return { ok: true as const };
      });
      let attemptKeyA = "";
      for (let i = 0; i < baseStorage.length; i += 1) {
        const key = baseStorage.key(i);
        if (key?.startsWith(PENDING_SQUAD_ATTEMPT_KEY_PREFIX)) {
          attemptKeyA = key;
        }
      }
      const snapshotAttemptA = baseStorage.getItem(attemptKeyA)!;

      const resultB = await bootstrapDepartmentSquad(
        {
          environmentId: ENV_ID,
          projectId: PROJECT_ID,
          projectKey: `${ENV_ID}:${PROJECT_ID}`,
          projectTitle: "T3 Code",
          draft: buildPresetSquadBlueprint("operations", "economy", "hybrid"),
          silentOnboarding: true,
          availableProviders: FULL_PROVIDERS,
        },
        { canOperateEnvironment: () => true, createThread: createThreadB, deleteThread },
      );
      expect(resultB.ok).toBe(true);

      // Simulate A's stale heartbeat blindly writing back `in_progress` onto its own attempt key.
      baseStorage.setItem(attemptKeyA, snapshotAttemptA);

      releaseA();
      const resultA = await launchA;
      expect(resultA.ok).toBe(false);
      expect(serverThreads.size).toBe(4);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("aborts if fenced right between final check and room commit, and never drops concurrently appended threads during reclaim", async () => {
    let fakeNow = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      // 1. Fence injected right inside `createRoom` (after final pre-commit check) -> A rolls back.
      const serverThreads = new Set<string>();
      const baseStorage = createMemoryStorage();
      vi.stubGlobal("localStorage", baseStorage);
      vi.stubGlobal("window", {
        localStorage: baseStorage,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      });
      const createThread = vi.fn(async (params: { readonly threadId: string }) => {
        serverThreads.add(params.threadId);
        return { ok: true as const };
      });
      const deleteThread = vi.fn(async (params: { readonly threadId: string }) => {
        serverThreads.delete(params.threadId);
        return { ok: true as const };
      });
      const createRoomWithMidCommitFence = vi.fn(
        (roomInput: Parameters<typeof import("./useRoomsController").createStoredRoom>[0]) => {
          // Simulate Tab B writing the fence right during room commit.
          for (let i = 0; i < baseStorage.length; i += 1) {
            const key = baseStorage.key(i);
            if (key?.startsWith(PENDING_SQUAD_ATTEMPT_KEY_PREFIX)) {
              const attemptId = key.slice(PENDING_SQUAD_ATTEMPT_KEY_PREFIX.length);
              baseStorage.setItem(`${PENDING_SQUAD_FENCE_KEY_PREFIX}${attemptId}`, "1");
            }
          }
          return {
            ok: true as const,
            room: {
              id: "room-fenced",
              name: roomInput.name,
              description: roomInput.description,
              members: roomInput.members,
              defaultOwnerKey: roomInput.defaultOwnerKey,
              createdAt: "2026-11-27T00:00:00.000Z",
              updatedAt: "2026-11-27T00:00:00.000Z",
            },
          };
        },
      );
      const deletedRooms: string[] = [];

      const fencedRes = await bootstrapDepartmentSquad(
        {
          environmentId: ENV_ID,
          projectId: PROJECT_ID,
          projectKey: `${ENV_ID}:${PROJECT_ID}`,
          projectTitle: "T3 Code",
          draft: buildPresetSquadBlueprint("engineering", "economy", "hybrid"),
          silentOnboarding: true,
          availableProviders: FULL_PROVIDERS,
        },
        {
          canOperateEnvironment: () => true,
          createThread,
          deleteThread,
          createRoom: createRoomWithMidCommitFence,
          deleteRoom: (roomId) => {
            deletedRooms.push(roomId);
            return true;
          },
        },
      );
      expect(fencedRes.ok).toBe(false);
      expect(deletedRooms).toEqual(["room-fenced"]);
      expect(serverThreads.size).toBe(0);

      // 2. Concurrent thread #2 written to attempt A before B finishes reclaim -> B re-reads after
      // fence & drain and deletes BOTH thread #1 and thread #2 (zero orphaned server threads).
      resetPendingSquadCleanupForTests();
      const attemptId = "stale-concurrent-attempt";
      const t1 = { environmentId: ENV_ID, threadId: "t-stale-1", memberKey: `${ENV_ID}:t-stale-1` };
      const t2 = { environmentId: ENV_ID, threadId: "t-stale-2", memberKey: `${ENV_ID}:t-stale-2` };
      serverThreads.add(t1.threadId);
      serverThreads.add(t2.threadId);
      baseStorage.setItem(
        `${PENDING_SQUAD_ATTEMPT_KEY_PREFIX}${attemptId}`,
        JSON.stringify({
          attemptId,
          scopeKey: `${ENV_ID}:${PROJECT_ID}`,
          status: "in_progress",
          heartbeatAt: fakeNow - 60_001,
          threads: [t1],
        }),
      );

      let injectedT2 = false;
      const deleteThreadWithConcurrentAppend = vi.fn(
        async (params: { readonly threadId: string }) => {
          if (!injectedT2 && params.threadId === t1.threadId) {
            injectedT2 = true;
            // Simulate A appending t2 onto its attempt record concurrently while B deletes t1.
            baseStorage.setItem(
              `${PENDING_SQUAD_ATTEMPT_KEY_PREFIX}${attemptId}`,
              JSON.stringify({
                attemptId,
                scopeKey: `${ENV_ID}:${PROJECT_ID}`,
                status: "in_progress",
                heartbeatAt: fakeNow - 60_001,
                threads: [t1, t2],
              }),
            );
          }
          serverThreads.delete(params.threadId);
          return { ok: true as const };
        },
      );

      const reclaimRes = await bootstrapDepartmentSquad(
        {
          environmentId: ENV_ID,
          projectId: PROJECT_ID,
          projectKey: `${ENV_ID}:${PROJECT_ID}`,
          projectTitle: "T3 Code",
          draft: buildPresetSquadBlueprint("operations", "economy", "hybrid"),
          silentOnboarding: true,
          availableProviders: FULL_PROVIDERS,
        },
        {
          canOperateEnvironment: () => true,
          createThread,
          deleteThread: deleteThreadWithConcurrentAppend,
        },
      );
      expect(reclaimRes.ok).toBe(true);
      expect(serverThreads.has(t1.threadId)).toBe(false);
      expect(serverThreads.has(t2.threadId)).toBe(false);
      expect(serverThreads.size).toBe(4);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("preserves member threads when room rollback fails, recognizes server missing-projection errors, and retains deferred sweeps for in-flight not-found creates", async () => {
    const baseStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", baseStorage);
    vi.stubGlobal("window", {
      localStorage: baseStorage,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    // 1. Room rollback returns false -> member threads and cleanup record are preserved.
    const serverThreads = new Set<string>();
    const deletedThreads: string[] = [];
    const createThread = vi.fn(async (params: { readonly threadId: string }) => {
      serverThreads.add(params.threadId);
      return { ok: true as const };
    });
    const deleteThread = vi.fn(async (params: { readonly threadId: string }) => {
      deletedThreads.push(params.threadId);
      serverThreads.delete(params.threadId);
      return { ok: true as const };
    });
    const createRoomThenFence = vi.fn(
      (roomInput: Parameters<typeof import("./useRoomsController").createStoredRoom>[0]) => {
        for (let i = 0; i < baseStorage.length; i += 1) {
          const key = baseStorage.key(i);
          if (key?.startsWith(PENDING_SQUAD_ATTEMPT_KEY_PREFIX)) {
            const attemptId = key.slice(PENDING_SQUAD_ATTEMPT_KEY_PREFIX.length);
            baseStorage.setItem(`${PENDING_SQUAD_FENCE_KEY_PREFIX}${attemptId}`, "1");
          }
        }
        return {
          ok: true as const,
          room: {
            id: "room-stuck",
            name: roomInput.name,
            description: roomInput.description,
            members: roomInput.members,
            defaultOwnerKey: roomInput.defaultOwnerKey,
            createdAt: "2026-11-27T00:00:00.000Z",
            updatedAt: "2026-11-27T00:00:00.000Z",
          },
        };
      },
    );

    const failedRoomRollback = await bootstrapDepartmentSquad(
      {
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        projectKey: `${ENV_ID}:${PROJECT_ID}`,
        projectTitle: "T3 Code",
        draft: buildPresetSquadBlueprint("engineering", "economy", "hybrid"),
        silentOnboarding: true,
        availableProviders: FULL_PROVIDERS,
      },
      {
        canOperateEnvironment: () => true,
        createThread,
        deleteThread,
        createRoom: createRoomThenFence,
        deleteRoom: () => false,
      },
    );
    expect(failedRoomRollback.ok).toBe(false);
    expect(deletedThreads).toEqual([]);
    expect(serverThreads.size).toBe(4);
    const preservedAttemptKeys: string[] = [];
    for (let i = 0; i < baseStorage.length; i += 1) {
      const key = baseStorage.key(i);
      if (key?.startsWith(PENDING_SQUAD_ATTEMPT_KEY_PREFIX)) preservedAttemptKeys.push(key);
    }
    expect(preservedAttemptKeys).toHaveLength(1);

    // 2. Specific missing-projection error unblocks retry, while generic projection read failure
    // on an existing thread MUST NOT be mistaken for missing.
    resetPendingSquadCleanupForTests();
    serverThreads.clear();
    baseStorage.setItem(
      `${PENDING_SQUAD_ATTEMPT_KEY_PREFIX}aborted-read-err`,
      JSON.stringify({
        attemptId: "aborted-read-err",
        scopeKey: `${ENV_ID}:${PROJECT_ID}`,
        status: "aborted",
        heartbeatAt: 0,
        threads: [
          {
            environmentId: ENV_ID,
            threadId: "existing-thread-1",
            memberKey: `${ENV_ID}:existing-thread-1`,
          },
        ],
      }),
    );
    const readErrBlocked = await bootstrapDepartmentSquad(
      {
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        projectKey: `${ENV_ID}:${PROJECT_ID}`,
        projectTitle: "T3 Code",
        draft: buildPresetSquadBlueprint("operations", "economy", "hybrid"),
        silentOnboarding: true,
        availableProviders: FULL_PROVIDERS,
      },
      {
        canOperateEnvironment: () => true,
        createThread,
        deleteThread: vi.fn(async () => ({
          ok: false as const,
          error: "Failed to load orchestration projection for thread existing-thread-1.",
        })),
      },
    );
    expect(readErrBlocked.ok).toBe(false);
    expect(baseStorage.getItem(`${PENDING_SQUAD_ATTEMPT_KEY_PREFIX}aborted-read-err`)).toBeTruthy();

    resetPendingSquadCleanupForTests();
    serverThreads.clear();
    baseStorage.setItem(
      `${PENDING_SQUAD_ATTEMPT_KEY_PREFIX}aborted-missing-proj`,
      JSON.stringify({
        attemptId: "aborted-missing-proj",
        scopeKey: `${ENV_ID}:${PROJECT_ID}`,
        status: "aborted",
        heartbeatAt: 0,
        threads: [
          {
            environmentId: ENV_ID,
            threadId: "never-created-1",
            memberKey: `${ENV_ID}:never-created-1`,
          },
        ],
      }),
    );
    const unblocked = await bootstrapDepartmentSquad(
      {
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        projectKey: `${ENV_ID}:${PROJECT_ID}`,
        projectTitle: "T3 Code",
        draft: buildPresetSquadBlueprint("operations", "economy", "hybrid"),
        silentOnboarding: true,
        availableProviders: FULL_PROVIDERS,
      },
      {
        canOperateEnvironment: () => true,
        createThread,
        deleteThread: vi.fn(async () => ({
          ok: false as const,
          error: "No orchestration projection exists for thread never-created-1.",
        })),
      },
    );
    expect(unblocked.ok).toBe(true);
    expect(serverThreads.size).toBe(4);

    // 3. Expired `in_progress` attempt retains deferred `mayBeInFlight` sweep across MULTIPLE
    // retries EVEN PAST 15 minutes (no client clock expiry!) until the late create is deleted.
    let fakeNow = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      resetPendingSquadCleanupForTests();
      serverThreads.clear();
      const lateThreadId = "late-inflight-thread";
      baseStorage.setItem(
        `${PENDING_SQUAD_ATTEMPT_KEY_PREFIX}inflight-late`,
        JSON.stringify({
          attemptId: "inflight-late",
          scopeKey: `${ENV_ID}:${PROJECT_ID}`,
          status: "in_progress",
          heartbeatAt: 0,
          threads: [
            {
              environmentId: ENV_ID,
              threadId: lateThreadId,
              memberKey: `${ENV_ID}:${lateThreadId}`,
            },
          ],
        }),
      );
      const deleteWithLateArrival = vi.fn(async (params: { readonly threadId: string }) => {
        if (!serverThreads.has(params.threadId)) {
          return {
            ok: false as const,
            error: `No orchestration projection exists for thread ${params.threadId}.`,
          };
        }
        serverThreads.delete(params.threadId);
        return { ok: true as const };
      });

      const sweep1 = await bootstrapDepartmentSquad(
        {
          environmentId: ENV_ID,
          projectId: PROJECT_ID,
          projectKey: `${ENV_ID}:${PROJECT_ID}`,
          projectTitle: "T3 Code",
          draft: buildPresetSquadBlueprint("engineering", "economy", "hybrid"),
          silentOnboarding: true,
          availableProviders: FULL_PROVIDERS,
        },
        { canOperateEnvironment: () => true, createThread, deleteThread: deleteWithLateArrival },
      );
      expect(sweep1.ok).toBe(true);
      // Advance clock 2 hours (far past any 15-minute window) before Sweep #2!
      fakeNow += 2 * 60 * 60_000;
      const sweep2 = await bootstrapDepartmentSquad(
        {
          environmentId: ENV_ID,
          projectId: PROJECT_ID,
          projectKey: `${ENV_ID}:${PROJECT_ID}`,
          projectTitle: "T3 Code",
          draft: buildPresetSquadBlueprint("content", "economy", "hybrid"),
          silentOnboarding: true,
          availableProviders: FULL_PROVIDERS,
        },
        { canOperateEnvironment: () => true, createThread, deleteThread: deleteWithLateArrival },
      );
      expect(sweep2.ok).toBe(true);
      const retainedAfterSweep2 = baseStorage.getItem(
        `${PENDING_SQUAD_ATTEMPT_KEY_PREFIX}inflight-late`,
      );
      expect(retainedAfterSweep2).toBeTruthy();
      expect(JSON.parse(retainedAfterSweep2!).mayBeInFlight).toBe(true);

      // Late create arrives on server AFTER Sweep #2 (>2 hours later) -> Sweep #3 catches & deletes it!
      serverThreads.add(lateThreadId);
      const sweep3 = await bootstrapDepartmentSquad(
        {
          environmentId: ENV_ID,
          projectId: PROJECT_ID,
          projectKey: `${ENV_ID}:${PROJECT_ID}`,
          projectTitle: "T3 Code",
          draft: buildPresetSquadBlueprint("operations", "economy", "hybrid"),
          silentOnboarding: true,
          availableProviders: FULL_PROVIDERS,
        },
        { canOperateEnvironment: () => true, createThread, deleteThread: deleteWithLateArrival },
      );
      expect(sweep3.ok).toBe(true);
      expect(serverThreads.has(lateThreadId)).toBe(false);
      expect(baseStorage.getItem(`${PENDING_SQUAD_ATTEMPT_KEY_PREFIX}inflight-late`)).toBeNull();

      // 4. Cross-tab stale department cache: B warms empty cache, A persists department + aborted
      // record in localStorage -> B retries with real deleteProjectDepartment and actually deletes
      // both the persisted department and stale member threads (zero leaked threads).
      resetPendingSquadCleanupForTests();
      resetProjectDepartmentsForTests(baseStorage);
      expect(getProjectDepartmentsSnapshot()).toEqual([]); // B's in-memory cache is now empty []
      serverThreads.clear();
      const crossTabThreadId = "cross-tab-stale-1";
      const crossTabMemberKey = `${ENV_ID}:${crossTabThreadId}`;
      serverThreads.add(crossTabThreadId);
      // Simulate Tab A persisting a department directly into localStorage (without updating B's cache)
      baseStorage.setItem(
        PROJECT_DEPARTMENTS_STORAGE_KEY,
        JSON.stringify({
          departments: [
            {
              id: "dept-tab-a",
              projectKey: `${ENV_ID}:${PROJECT_ID}`,
              name: "Tab A Aborted",
              icon: "code",
              color: "blue",
              roomId: null,
              threadKeys: [crossTabMemberKey],
              collapsed: false,
              createdAt: "2026-11-27T00:00:00.000Z",
              updatedAt: "2026-11-27T00:00:00.000Z",
            },
          ],
        }),
      );
      baseStorage.setItem(
        `${PENDING_SQUAD_ATTEMPT_KEY_PREFIX}aborted-tab-a`,
        JSON.stringify({
          attemptId: "aborted-tab-a",
          scopeKey: `${ENV_ID}:${PROJECT_ID}`,
          status: "aborted",
          heartbeatAt: 0,
          departmentId: "dept-tab-a",
          threads: [
            { environmentId: ENV_ID, threadId: crossTabThreadId, memberKey: crossTabMemberKey },
          ],
        }),
      );
      const crossTabRetry = await bootstrapDepartmentSquad(
        {
          environmentId: ENV_ID,
          projectId: PROJECT_ID,
          projectKey: `${ENV_ID}:${PROJECT_ID}`,
          projectTitle: "T3 Code",
          draft: buildPresetSquadBlueprint("engineering", "economy", "hybrid"),
          silentOnboarding: true,
          availableProviders: FULL_PROVIDERS,
        },
        { canOperateEnvironment: () => true, createThread, deleteThread },
      );
      expect(crossTabRetry.ok).toBe(true);
      expect(serverThreads.has(crossTabThreadId)).toBe(false);
      expect(serverThreads.size).toBe(4);
      expect(
        readProjectDepartmentsStorage(baseStorage).departments.some((d) => d.id === "dept-tab-a"),
      ).toBe(false);

      // 5. Room rollback delete AND aborted-record write BOTH fail (quota full), leaving the
      // pre-commit `in_progress` record (which already holds planned `roomId`/`departmentId`).
      // After storage recovers & lease expires, retry deletes the uncommitted room & threads!
      resetPendingSquadCleanupForTests();
      resetProjectDepartmentsForTests(baseStorage);
      baseStorage.clear();
      serverThreads.clear();
      let blockRollbackWrites = false;
      const quotaRollbackStorage: Storage = {
        get length() {
          return baseStorage.length;
        },
        clear: () => baseStorage.clear(),
        getItem: (key: string) => baseStorage.getItem(key),
        key: (index: number) => baseStorage.key(index),
        removeItem: (key: string) => {
          if (blockRollbackWrites) {
            throw new Error("Storage write/remove unavailable during rollback");
          }
          baseStorage.removeItem(key);
        },
        setItem: (key: string, value: string) => {
          if (blockRollbackWrites) {
            throw new Error("QuotaExceededError during rollback");
          }
          baseStorage.setItem(key, value);
        },
      };
      vi.stubGlobal("localStorage", quotaRollbackStorage);
      vi.stubGlobal("window", {
        localStorage: quotaRollbackStorage,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      });
      const failedQuotaLaunch = await bootstrapDepartmentSquad(
        {
          environmentId: ENV_ID,
          projectId: PROJECT_ID,
          projectKey: `${ENV_ID}:${PROJECT_ID}`,
          projectTitle: "T3 Code",
          draft: buildPresetSquadBlueprint("engineering", "economy", "hybrid"),
          silentOnboarding: true,
          availableProviders: FULL_PROVIDERS,
        },
        {
          canOperateEnvironment: () => true,
          createThread,
          deleteThread,
          createDepartment: () => {
            // Right after room was saved, storage hits quota -> department creation fails,
            // AND deleteRoom + writeAttemptRecord("aborted") BOTH throw!
            blockRollbackWrites = true;
            return { ok: false as const, error: "Department QuotaExceededError" };
          },
        },
      );
      expect(failedQuotaLaunch.ok).toBe(false);
      // Room still persisted on disk, 4 threads preserved (no dangling room refs).
      expect(readRoomsStorage().rooms).toHaveLength(1);
      expect(serverThreads.size).toBe(4);

      // Storage recovers & lease expires -> next retry cleans up the uncommitted room & threads!
      blockRollbackWrites = false;
      fakeNow += 60_001;
      const recoveredLaunch = await bootstrapDepartmentSquad(
        {
          environmentId: ENV_ID,
          projectId: PROJECT_ID,
          projectKey: `${ENV_ID}:${PROJECT_ID}`,
          projectTitle: "T3 Code",
          draft: buildPresetSquadBlueprint("operations", "economy", "hybrid"),
          silentOnboarding: true,
          availableProviders: FULL_PROVIDERS,
        },
        { canOperateEnvironment: () => true, createThread, deleteThread },
      );
      expect(recoveredLaunch.ok).toBe(true);
      expect(readRoomsStorage().rooms).toHaveLength(1);
      expect(readRoomsStorage().rooms[0]?.name).toContain("Operations");
      expect(serverThreads.size).toBe(4);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("never overwrites rooms on storage read failure, preserves concurrent cross-tab creations, and prevents stale reclaimers from deleting a just-committed squad", async () => {
    const baseStorage = createMemoryStorage();
    let failNextRoomRead = false;
    let onSetItemHook: ((key: string, value: string) => void) | null = null;
    const hookedStorage: Storage = {
      get length() {
        return baseStorage.length;
      },
      clear: () => baseStorage.clear(),
      key: (index: number) => baseStorage.key(index),
      removeItem: (key: string) => baseStorage.removeItem(key),
      getItem: (key: string) => {
        if (failNextRoomRead && key.startsWith("t3code:room")) {
          throw new Error("Simulated room storage read error");
        }
        return baseStorage.getItem(key);
      },
      setItem: (key: string, value: string) => {
        onSetItemHook?.(key, value);
        baseStorage.setItem(key, value);
      },
    };
    vi.stubGlobal("localStorage", hookedStorage);
    vi.stubGlobal("window", {
      localStorage: hookedStorage,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    // 1. Storage read failure during `createStoredRoom` must fail closed and keep existing room/history intact.
    const existingRoomRes = await createStoredRoom({
      createWithId: "room-existing",
      name: "Existing Room",
      description: "",
      members: [],
      defaultOwnerKey: null,
    });
    expect(existingRoomRes.ok).toBe(true);
    if (!existingRoomRes.ok) return;
    writeRoomEntryStorage({
      room: existingRoomRes.room,
      messages: [
        {
          id: "msg-keep",
          kind: "user",
          text: "Important history",
          createdAt: "2026-11-27T00:00:00.000Z",
          targetMemberKeys: [],
          broadcastAll: false,
          routedToDefaultOwner: false,
          deliveries: [],
        },
      ],
    });
    failNextRoomRead = true;
    const blockedCreate = await createStoredRoom({
      name: "New Room During Read Error",
      description: "",
      members: [],
      defaultOwnerKey: null,
    });
    failNextRoomRead = false;
    expect(blockedCreate.ok).toBe(false);
    const afterReadError = readRoomsStorage();
    expect(afterReadError.rooms.map((r) => r.id)).toEqual(["room-existing"]);
    expect(afterReadError.messages["room-existing"]).toHaveLength(1);

    // 2. Concurrent interleaved department AND room creations preserve BOTH tabs' records.
    let departmentB: ReturnType<typeof createProjectDepartment> | undefined;
    onSetItemHook = (key: string) => {
      if (!departmentB && key.startsWith("t3code:project-department:v1:dept-a")) {
        departmentB = createProjectDepartment({
          id: "dept-b",
          projectKey: `${ENV_ID}:${PROJECT_ID}`,
          name: "Concurrent Dept B",
        });
      }
    };
    const deptARes = await createProjectDepartment({
      id: "dept-a",
      projectKey: `${ENV_ID}:${PROJECT_ID}`,
      name: "Concurrent Dept A",
    });
    onSetItemHook = null;
    expect(deptARes.ok).toBe(true);
    expect((await departmentB)?.ok).toBe(true);
    const allDepts = readProjectDepartmentsStorage().departments.map((d) => d.id);
    expect(allDepts).toContain("dept-a");
    expect(allDepts).toContain("dept-b");

    let roomB: ReturnType<typeof createStoredRoom> | undefined;
    onSetItemHook = (key: string) => {
      if (!roomB && key.startsWith("t3code:room:v1:room-a")) {
        roomB = createStoredRoom({
          createWithId: "room-b",
          name: "Concurrent Room B",
          description: "",
          members: [],
          defaultOwnerKey: null,
        });
      }
    };
    const roomARes = await createStoredRoom({
      createWithId: "room-a",
      name: "Concurrent Room A",
      description: "",
      members: [],
      defaultOwnerKey: null,
    });
    onSetItemHook = null;
    expect(roomARes.ok).toBe(true);
    expect((await roomB)?.ok).toBe(true);
    const allRoomIds = readRoomsStorage().rooms.map((r) => r.id);
    expect(allRoomIds).toContain("room-existing");
    expect(allRoomIds).toContain("room-a");
    expect(allRoomIds).toContain("room-b");

    // 3. Reclaimer B passes pre-fence check, A finishes committing (room + dept + removes attempt
    // record) right before B writes FENCE_KEY -> B re-reads post-fence record (null) and deletes NOTHING!
    resetPendingSquadCleanupForTests();
    resetProjectDepartmentsForTests(baseStorage);
    baseStorage.clear();
    const serverThreads = new Set<string>(["t-commit-1", "t-commit-2"]);
    const deletedThreads: string[] = [];
    const attemptA = "attempt-race-commit";
    baseStorage.setItem(
      `${PENDING_SQUAD_ATTEMPT_KEY_PREFIX}${attemptA}`,
      JSON.stringify({
        attemptId: attemptA,
        scopeKey: `${ENV_ID}:${PROJECT_ID}`,
        status: "in_progress",
        heartbeatAt: 0,
        roomId: "room-committed-a",
        departmentId: "dept-committed-a",
        threads: [
          { environmentId: ENV_ID, threadId: "t-commit-1", memberKey: `${ENV_ID}:t-commit-1` },
          { environmentId: ENV_ID, threadId: "t-commit-2", memberKey: `${ENV_ID}:t-commit-2` },
        ],
      }),
    );

    let simulatedACommit = false;
    onSetItemHook = (key: string) => {
      if (!simulatedACommit && key === `${PENDING_SQUAD_FENCE_KEY_PREFIX}${attemptA}`) {
        simulatedACommit = true;
        void createStoredRoom({
          createWithId: "room-committed-a",
          name: "Committed Squad A",
          description: "",
          members: [],
          defaultOwnerKey: null,
        });
        void createProjectDepartment({
          id: "dept-committed-a",
          projectKey: `${ENV_ID}:${PROJECT_ID}`,
          name: "Committed Squad A",
          roomId: "room-committed-a",
          threadKeys: [`${ENV_ID}:t-commit-1`, `${ENV_ID}:t-commit-2`],
        });
        baseStorage.removeItem(`${PENDING_SQUAD_ATTEMPT_KEY_PREFIX}${attemptA}`);
      }
    };

    const launchB = await bootstrapDepartmentSquad(
      {
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        projectKey: `${ENV_ID}:${PROJECT_ID}`,
        projectTitle: "T3 Code",
        draft: buildPresetSquadBlueprint("operations", "economy", "hybrid"),
        silentOnboarding: true,
        availableProviders: FULL_PROVIDERS,
      },
      {
        canOperateEnvironment: () => true,
        createThread: vi.fn(async (params: { readonly threadId: string }) => {
          serverThreads.add(params.threadId);
          return { ok: true as const };
        }),
        deleteThread: vi.fn(async (params: { readonly threadId: string }) => {
          deletedThreads.push(params.threadId);
          serverThreads.delete(params.threadId);
          return { ok: true as const };
        }),
      },
    );
    onSetItemHook = null;

    expect(launchB.ok).toBe(true);
    expect(deletedThreads).toEqual([]);
    expect(serverThreads.has("t-commit-1")).toBe(true);
    expect(serverThreads.has("t-commit-2")).toBe(true);
    expect(readRoomsStorage().rooms.some((r) => r.id === "room-committed-a")).toBe(true);
    expect(
      readProjectDepartmentsStorage().departments.some((d) => d.id === "dept-committed-a"),
    ).toBe(true);
  });

  it("deletes rooms durably without cross-tab resurrection, and preserves attempt records on simultaneous commit+fence ties", async () => {
    const baseStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", baseStorage);
    vi.stubGlobal("window", {
      localStorage: baseStorage,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    // 1. Legacy blob room deleted by Tab B is NOT resurrected when Tab A interacts with another room.
    baseStorage.setItem(
      ROOMS_STORAGE_KEY,
      JSON.stringify({
        rooms: [
          {
            id: "legacy-room-1",
            name: "Legacy 1",
            description: "",
            members: [],
            defaultOwnerKey: null,
            createdAt: "2026-11-27T00:00:00.000Z",
            updatedAt: "2026-11-27T00:00:00.000Z",
          },
          {
            id: "legacy-room-2",
            name: "Legacy 2",
            description: "",
            members: [],
            defaultOwnerKey: null,
            createdAt: "2026-11-27T00:00:00.000Z",
            updatedAt: "2026-11-27T00:00:00.000Z",
          },
        ],
        messages: { "legacy-room-1": [], "legacy-room-2": [] },
        activeRoomId: "legacy-room-1",
      }),
    );
    // Warm in-memory snapshot with both rooms, then delete legacy-room-2.
    expect(readRoomsStorage().rooms.map((r) => r.id)).toEqual(["legacy-room-1", "legacy-room-2"]);
    expect(await deleteStoredRoom("legacy-room-2")).toBe(true);
    expect(readRoomsStorage().rooms.map((r) => r.id)).toEqual(["legacy-room-1"]);
    // Marking legacy-room-1 as read must NOT resurrect legacy-room-2 or drop its tombstone.
    markRoomAsRead("legacy-room-1");
    expect(readRoomsStorage().rooms.map((r) => r.id)).toEqual(["legacy-room-1"]);

    // 2. Exclusive per-project Web Lock (`navigator.locks`) serializes concurrent commit vs reclaim
    // so B1/B2 can NEVER interleave inside A's commit phase!
    resetPendingSquadCleanupForTests();
    resetProjectDepartmentsForTests(baseStorage);
    baseStorage.clear();
    const serverThreads = new Set<string>();
    const lockOrder: string[] = [];
    let lockChain = Promise.resolve();
    const sharedExclusiveLock = async <T>(
      scopeKey: string,
      run: () => T | Promise<T>,
    ): Promise<T> => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const prev = lockChain;
      lockChain = lockChain.then(() => gate);
      await prev;
      lockOrder.push(`enter:${scopeKey}`);
      try {
        return await run();
      } finally {
        lockOrder.push(`exit:${scopeKey}`);
        release();
      }
    };

    const createThread = vi.fn(async (params: { readonly threadId: string }) => {
      serverThreads.add(params.threadId);
      return { ok: true as const };
    });
    const deleteThread = vi.fn(async (params: { readonly threadId: string }) => {
      serverThreads.delete(params.threadId);
      return { ok: true as const };
    });

    const [launchA, launchB] = await Promise.all([
      bootstrapDepartmentSquad(
        {
          environmentId: ENV_ID,
          projectId: PROJECT_ID,
          projectKey: `${ENV_ID}:${PROJECT_ID}`,
          projectTitle: "T3 Code",
          draft: buildPresetSquadBlueprint("engineering", "economy", "hybrid"),
          silentOnboarding: true,
          availableProviders: FULL_PROVIDERS,
        },
        {
          canOperateEnvironment: () => true,
          createThread,
          deleteThread,
          withProjectLock: sharedExclusiveLock,
        },
      ),
      bootstrapDepartmentSquad(
        {
          environmentId: ENV_ID,
          projectId: PROJECT_ID,
          projectKey: `${ENV_ID}:${PROJECT_ID}`,
          projectTitle: "T3 Code",
          draft: buildPresetSquadBlueprint("operations", "economy", "hybrid"),
          silentOnboarding: true,
          availableProviders: FULL_PROVIDERS,
        },
        {
          canOperateEnvironment: () => true,
          createThread,
          deleteThread,
          withProjectLock: sharedExclusiveLock,
        },
      ),
    ]);
    expect(launchA.ok).toBe(true);
    expect(launchB.ok).toBe(true);
    expect(serverThreads.size).toBe(8);
    expect(readRoomsStorage().rooms).toHaveLength(2);
    expect(readProjectDepartmentsStorage().departments).toHaveLength(2);
    // Lock acquisitions strictly alternate enter -> exit (never nested/interleaved).
    for (let i = 0; i < lockOrder.length; i += 2) {
      expect(lockOrder[i]?.startsWith("enter:")).toBe(true);
      expect(lockOrder[i + 1]?.startsWith("exit:")).toBe(true);
    }
  });

  it("never resurrects a concurrently deleted room or overwrites concurrent messages on markRoomAsRead, and reclaims aborted attempts despite a stale COMMIT_KEY", async () => {
    const baseStorage = createMemoryStorage();
    let onSetItemHook: ((key: string, value: string) => void) | null = null;
    const hookedStorage: Storage = {
      get length() {
        return baseStorage.length;
      },
      clear: () => baseStorage.clear(),
      getItem: (key: string) => baseStorage.getItem(key),
      key: (index: number) => baseStorage.key(index),
      removeItem: (key: string) => baseStorage.removeItem(key),
      setItem: (key: string, value: string) => {
        onSetItemHook?.(key, value);
        baseStorage.setItem(key, value);
      },
    };
    vi.stubGlobal("localStorage", hookedStorage);
    vi.stubGlobal("window", {
      localStorage: hookedStorage,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    // 1. Concurrent delete right as Tab A marks the SAME room as read -> room stays deleted
    // (immutable tombstone is never removed and read-watermark never writes room payload).
    const roomCreated = await createStoredRoom({
      createWithId: "room-race-del",
      name: "Race Delete Room",
      description: "",
      members: [],
      defaultOwnerKey: null,
    });
    expect(roomCreated.ok).toBe(true);
    if (!roomCreated.ok) return;
    writeRoomEntryStorage({
      room: roomCreated.room,
      messages: [
        {
          id: "msg-future",
          kind: "user",
          text: "New unread message",
          createdAt: "2099-01-01T00:00:00.000Z",
          targetMemberKeys: [],
          broadcastAll: false,
          routedToDefaultOwner: false,
          deliveries: [],
        },
      ],
    });
    let deletedMidRead = false;
    onSetItemHook = (key: string) => {
      if (!deletedMidRead && key.startsWith("t3code:room-read:v1:room-race-del::")) {
        deletedMidRead = true;
        void deleteStoredRoom("room-race-del");
      }
    };
    markRoomAsRead("room-race-del");
    onSetItemHook = null;
    expect(deletedMidRead).toBe(true);
    expect(readRoomsStorage().rooms.some((r) => r.id === "room-race-del")).toBe(false);

    // 2. Concurrent message written by Tab B is NEVER overwritten when Tab A marks the room read!
    const roomMsgCreated = await createStoredRoom({
      createWithId: "room-concurrent-msg",
      name: "Concurrent Msg Room",
      description: "",
      members: [],
      defaultOwnerKey: null,
    });
    expect(roomMsgCreated.ok).toBe(true);
    if (!roomMsgCreated.ok) return;
    // Tab B writes a normal message into storage while Tab A still holds an empty timeline snapshot.
    writeRoomEntryStorage({
      room: roomMsgCreated.room,
      messages: [
        {
          id: "msg-tab-b",
          kind: "user",
          text: "Message from Tab B",
          createdAt: "2026-11-27T00:00:01.000Z",
          targetMemberKeys: [],
          broadcastAll: false,
          routedToDefaultOwner: false,
          deliveries: [],
        },
      ],
    });
    markRoomAsRead("room-concurrent-msg");
    const afterMarkRead = readRoomsStorage();
    expect(afterMarkRead.messages["room-concurrent-msg"]?.map((msg) => msg.id)).toEqual([
      "msg-tab-b",
    ]);
    expect(afterMarkRead.lastReadAtByRoom?.["room-concurrent-msg"]).toBeTruthy();

    // 3. Stale COMMIT_KEY = "1" left behind when `clearAttemptCommit` failed during rollback MUST
    // NOT block reclaiming an authoritatively `aborted` attempt!
    resetPendingSquadCleanupForTests();
    resetProjectDepartmentsForTests(baseStorage);
    baseStorage.clear();
    const serverThreads = new Set<string>(["t-stale-commit-1", "t-stale-commit-2"]);
    const attemptId = "attempt-aborted-with-stale-commit";
    await createStoredRoom({
      createWithId: "room-stale-commit",
      name: "Aborted Room With Stale Commit Key",
      description: "",
      members: [],
      defaultOwnerKey: null,
    });
    baseStorage.setItem(`${PENDING_SQUAD_FENCE_KEY_PREFIX}${attemptId}`, "1");
    baseStorage.setItem(
      `${PENDING_SQUAD_ATTEMPT_KEY_PREFIX}${attemptId}`,
      JSON.stringify({
        attemptId,
        scopeKey: `${ENV_ID}:${PROJECT_ID}`,
        status: "aborted",
        heartbeatAt: 0,
        roomId: "room-stale-commit",
        threads: [
          {
            environmentId: ENV_ID,
            threadId: "t-stale-commit-1",
            memberKey: `${ENV_ID}:t-stale-commit-1`,
          },
          {
            environmentId: ENV_ID,
            threadId: "t-stale-commit-2",
            memberKey: `${ENV_ID}:t-stale-commit-2`,
          },
        ],
      }),
    );

    const retryRes = await bootstrapDepartmentSquad(
      {
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        projectKey: `${ENV_ID}:${PROJECT_ID}`,
        projectTitle: "T3 Code",
        draft: buildPresetSquadBlueprint("operations", "economy", "hybrid"),
        silentOnboarding: true,
        availableProviders: FULL_PROVIDERS,
      },
      {
        canOperateEnvironment: () => true,
        createThread: vi.fn(async (params: { readonly threadId: string }) => {
          serverThreads.add(params.threadId);
          return { ok: true as const };
        }),
        deleteThread: vi.fn(async (params: { readonly threadId: string }) => {
          serverThreads.delete(params.threadId);
          return { ok: true as const };
        }),
      },
    );
    expect(retryRes.ok).toBe(true);
    expect(serverThreads.has("t-stale-commit-1")).toBe(false);
    expect(serverThreads.has("t-stale-commit-2")).toBe(false);
    expect(serverThreads.size).toBe(4);
    expect(readRoomsStorage().rooms).toHaveLength(1);
    expect(readRoomsStorage().rooms.some((r) => r.id === "room-stale-commit")).toBe(false);
  });

  it("reclaims fenced unfinalized attempts after totally unwritable rollback and keeps read watermarks monotonic under concurrent writes", async () => {
    const baseStorage = createMemoryStorage();
    let onSetItemHook: ((key: string, value: string) => void) | null = null;
    const hookedStorage: Storage = {
      get length() {
        return baseStorage.length;
      },
      clear: () => baseStorage.clear(),
      getItem: (key: string) => baseStorage.getItem(key),
      key: (index: number) => baseStorage.key(index),
      removeItem: (key: string) => baseStorage.removeItem(key),
      setItem: (key: string, value: string) => {
        onSetItemHook?.(key, value);
        baseStorage.setItem(key, value);
      },
    };
    vi.stubGlobal("localStorage", hookedStorage);
    vi.stubGlobal("window", {
      localStorage: hookedStorage,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    // 1. P1: Unfinalized attempt where `status: "committed"` write AND rollback BOTH failed
    // (leaving room + department + `in_progress` record on disk WITHOUT any fence key). Once
    // storage recovers and lease expires, next retry reclaims room, department, and threads!
    resetPendingSquadCleanupForTests();
    resetProjectDepartmentsForTests(baseStorage);
    const serverThreads = new Set<string>(["t-unfinalized-1", "t-unfinalized-2"]);
    const attemptId = "attempt-unfinalized-no-fence";
    await createStoredRoom({
      createWithId: "room-unfinalized",
      name: "Unfinalized Squad",
      description: "",
      members: [],
      defaultOwnerKey: null,
    });
    await createProjectDepartment({
      id: "dept-unfinalized",
      projectKey: `${ENV_ID}:${PROJECT_ID}`,
      name: "Unfinalized Squad",
      roomId: "room-unfinalized",
      threadKeys: [`${ENV_ID}:t-unfinalized-1`, `${ENV_ID}:t-unfinalized-2`],
    });
    baseStorage.setItem(
      `${PENDING_SQUAD_ATTEMPT_KEY_PREFIX}${attemptId}`,
      JSON.stringify({
        attemptId,
        scopeKey: `${ENV_ID}:${PROJECT_ID}`,
        status: "in_progress",
        heartbeatAt: 0,
        roomId: "room-unfinalized",
        departmentId: "dept-unfinalized",
        threads: [
          {
            environmentId: ENV_ID,
            threadId: "t-unfinalized-1",
            memberKey: `${ENV_ID}:t-unfinalized-1`,
          },
          {
            environmentId: ENV_ID,
            threadId: "t-unfinalized-2",
            memberKey: `${ENV_ID}:t-unfinalized-2`,
          },
        ],
      }),
    );

    const recoveredRes = await bootstrapDepartmentSquad(
      {
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        projectKey: `${ENV_ID}:${PROJECT_ID}`,
        projectTitle: "T3 Code",
        draft: buildPresetSquadBlueprint("operations", "economy", "hybrid"),
        silentOnboarding: true,
        availableProviders: FULL_PROVIDERS,
      },
      {
        canOperateEnvironment: () => true,
        createThread: vi.fn(async (params: { readonly threadId: string }) => {
          serverThreads.add(params.threadId);
          return { ok: true as const };
        }),
        deleteThread: vi.fn(async (params: { readonly threadId: string }) => {
          serverThreads.delete(params.threadId);
          return { ok: true as const };
        }),
      },
    );
    expect(recoveredRes.ok).toBe(true);
    expect(serverThreads.has("t-unfinalized-1")).toBe(false);
    expect(serverThreads.has("t-unfinalized-2")).toBe(false);
    expect(serverThreads.size).toBe(4);
    expect(readRoomsStorage().rooms).toHaveLength(1);
    expect(readRoomsStorage().rooms.some((r) => r.id === "room-unfinalized")).toBe(false);
    expect(
      readProjectDepartmentsStorage().departments.some((d) => d.id === "dept-unfinalized"),
    ).toBe(false);

    // 2. P2: Monotonic read-watermark CRDT — neither sequential nor interleaved concurrent older
    // writes can ever regress a newer `lastReadAt` watermark.
    const monoRoom = await createStoredRoom({
      createWithId: "room-monotonic",
      name: "Monotonic Read Room",
      description: "",
      members: [],
      defaultOwnerKey: null,
    });
    expect(monoRoom.ok).toBe(true);
    // Sequential: B writes .200Z, then A writes older .100Z -> .200Z stays.
    writeRoomLastReadStorage("room-monotonic", "2099-01-01T08:00:00.200Z");
    writeRoomLastReadStorage("room-monotonic", "2099-01-01T08:00:00.100Z");
    expect(readRoomsStorage().lastReadAtByRoom?.["room-monotonic"]).toBe(
      "2099-01-01T08:00:00.200Z",
    );
    // Interleaved concurrent: right as A is about to write .300Z, B writes .400Z -> .400Z wins!
    let interleavedNewer = false;
    onSetItemHook = (key: string) => {
      if (
        !interleavedNewer &&
        key === "t3code:room-read:v1:room-monotonic::2099-01-01T08:00:00.300Z"
      ) {
        interleavedNewer = true;
        writeRoomLastReadStorage("room-monotonic", "2099-01-01T08:00:00.400Z");
      }
    };
    writeRoomLastReadStorage("room-monotonic", "2099-01-01T08:00:00.300Z");
    onSetItemHook = null;
    expect(interleavedNewer).toBe(true);
    expect(readRoomsStorage().lastReadAtByRoom?.["room-monotonic"]).toBe(
      "2099-01-01T08:00:00.400Z",
    );
  });

  it("injects shared delivery discipline into engineering onboarding prompts without changing non-engineering presets", async () => {
    const createThread = vi.fn(async () => ({ ok: true as const }));
    const engineeringStartTurn = vi.fn(async (_params: { readonly text: string }) => ({
      ok: true as const,
    }));
    const operationsStartTurn = vi.fn(async (_params: { readonly text: string }) => ({
      ok: true as const,
    }));

    const engineeringDraft = buildPresetSquadBlueprint("engineering", "economy", "hybrid");
    const engineeringResult = await bootstrapDepartmentSquad(
      {
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        projectKey: `${ENV_ID}:${PROJECT_ID}`,
        projectTitle: "Yoyo Studio",
        draft: engineeringDraft,
        silentOnboarding: false,
        availableProviders: FULL_PROVIDERS,
      },
      {
        canOperateEnvironment: () => true,
        createThread,
        startTurn: engineeringStartTurn,
      },
    );

    expect(engineeringResult.ok).toBe(true);
    expect(engineeringStartTurn).toHaveBeenCalledTimes(4);
    for (const [params] of engineeringStartTurn.mock.calls) {
      expect(params.text).toContain("Role charter:");
      expect(params.text).toContain("Shared engineering delivery discipline:");
      expect(params.text).toContain("Auto 3-Lane Routing");
      expect(params.text).toContain("3 Anti-Regression Fuses");
      expect(params.text).toContain("Long-Thread Auto-Lighten");
    }

    const operationsDraft = buildPresetSquadBlueprint("operations", "economy", "hybrid");
    const operationsResult = await bootstrapDepartmentSquad(
      {
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        projectKey: `${ENV_ID}:${PROJECT_ID}`,
        projectTitle: "Growth App",
        draft: operationsDraft,
        silentOnboarding: false,
        availableProviders: FULL_PROVIDERS,
      },
      {
        canOperateEnvironment: () => true,
        createThread,
        startTurn: operationsStartTurn,
      },
    );

    expect(operationsResult.ok).toBe(true);
    expect(operationsStartTurn).toHaveBeenCalledTimes(4);
    for (const [params] of operationsStartTurn.mock.calls) {
      expect(params.text).toContain("Role charter:");
      expect(params.text).not.toContain("Shared engineering delivery discipline:");
    }
  });
});
