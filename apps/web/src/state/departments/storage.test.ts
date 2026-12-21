import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  PROJECT_DEPARTMENTS_STORAGE_KEY,
  assignThreadToProjectDepartment,
  clearDeletedRoomFromDepartments,
  createProjectDepartment,
  deleteProjectDepartment,
  getProjectDepartmentsSnapshot,
  linkProjectDepartmentRoom,
  readProjectDepartmentsStorage,
  removeThreadFromAllProjectDepartments,
  renameProjectDepartment,
  resetProjectDepartmentsForTests,
  toggleProjectDepartmentCollapsed,
} from "./storage";

afterEach(() => {
  resetProjectDepartmentsForTests();
});

describe("project departments storage", () => {
  it("creates, renames, toggles, links room, and deletes departments cleanly", async () => {
    const devResult = await createProjectDepartment({
      projectKey: "proj:keyboard",
      name: "研发部",
      icon: "code",
      color: "blue",
      roomId: "room-dev",
      threadKeys: ["env:t1", "env:t2"],
    });
    expect(devResult.ok).toBe(true);
    if (!devResult.ok) return;
    const dev = devResult.department;

    expect(dev.name).toBe("研发部");
    expect(dev.threadKeys).toEqual(["env:t1", "env:t2"]);
    expect(dev.roomId).toBe("room-dev");

    await renameProjectDepartment(dev.id, "核心研发部");
    await toggleProjectDepartmentCollapsed(dev.id);
    await linkProjectDepartmentRoom(dev.id, "room-dev-2");

    const stored = getProjectDepartmentsSnapshot();
    expect(stored).toHaveLength(1);
    expect(stored[0]?.name).toBe("核心研发部");
    expect(stored[0]?.collapsed).toBe(true);
    expect(stored[0]?.roomId).toBe("room-dev-2");

    await clearDeletedRoomFromDepartments("room-dev-2");
    expect(getProjectDepartmentsSnapshot()[0]?.roomId).toBeNull();

    await deleteProjectDepartment(dev.id);
    expect(getProjectDepartmentsSnapshot()).toHaveLength(0);
  });

  it("keeps each thread assigned to at most one department within the same project", async () => {
    const devResult = await createProjectDepartment({
      projectKey: "proj:keyboard",
      name: "研发部",
      threadKeys: ["env:t1", "env:t2"],
    });
    const opsResult = await createProjectDepartment({
      projectKey: "proj:keyboard",
      name: "运营部",
      threadKeys: ["env:t2", "env:t3"],
    });
    expect(devResult.ok && opsResult.ok).toBe(true);
    if (!devResult.ok || !opsResult.ok) return;
    const dev = devResult.department;
    const ops = opsResult.department;

    let list = getProjectDepartmentsSnapshot();
    expect(list.find((d) => d.id === dev.id)?.threadKeys).toEqual(["env:t1"]);
    expect(list.find((d) => d.id === ops.id)?.threadKeys).toEqual(["env:t2", "env:t3"]);

    await assignThreadToProjectDepartment("proj:keyboard", "env:t1", ops.id);
    list = getProjectDepartmentsSnapshot();
    expect(list.find((d) => d.id === dev.id)?.threadKeys).toEqual([]);
    expect(list.find((d) => d.id === ops.id)?.threadKeys).toEqual(["env:t2", "env:t3", "env:t1"]);

    // Moving to null unassigns from all departments in that project.
    await assignThreadToProjectDepartment("proj:keyboard", "env:t1", null);
    list = getProjectDepartmentsSnapshot();
    expect(list.find((d) => d.id === ops.id)?.threadKeys).toEqual(["env:t2", "env:t3"]);
  });

  it("removes a moved thread from all project departments while keeping other threads intact", async () => {
    const devResult = await createProjectDepartment({
      projectKey: "proj:alpha",
      name: "研发部",
      threadKeys: ["env:t1", "env:t2"],
    });
    const designResult = await createProjectDepartment({
      projectKey: "proj:beta",
      name: "设计部",
      threadKeys: ["env:t3"],
    });
    expect(devResult.ok && designResult.ok).toBe(true);
    if (!devResult.ok || !designResult.ok) return;

    await removeThreadFromAllProjectDepartments("env:t1");
    const after = getProjectDepartmentsSnapshot();
    expect(after.find((d) => d.id === devResult.department.id)?.threadKeys).toEqual(["env:t2"]);
    expect(after.find((d) => d.id === designResult.department.id)?.threadKeys).toEqual(["env:t3"]);

    // No-op when thread is not bound to any department.
    await removeThreadFromAllProjectDepartments("env:unassigned");
    expect(
      getProjectDepartmentsSnapshot().find((d) => d.id === devResult.department.id)?.threadKeys,
    ).toEqual(["env:t2"]);
  });

  it("returns failure without mutating in-memory snapshot when localStorage quota is exceeded", async () => {
    const quotaStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    vi.stubGlobal("window", { localStorage: quotaStorage });
    try {
      const result = await createProjectDepartment({
        projectKey: "proj:keyboard",
        name: "溢出部门",
        threadKeys: ["env:t9"],
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("QuotaExceededError");
      }
      expect(getProjectDepartmentsSnapshot()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("returns failure without mutating in-memory snapshot when window.localStorage getter throws SecurityError", async () => {
    const blockedWindow = {};
    Object.defineProperty(blockedWindow, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
    });
    vi.stubGlobal("window", blockedWindow);
    try {
      const created = await createProjectDepartment({
        projectKey: "proj:keyboard",
        name: "受限浏览器部门",
        roomId: null,
        threadKeys: [],
      });
      expect(created.ok).toBe(false);
      if (!created.ok) {
        expect(created.error).toContain("The operation is insecure.");
      }
      expect(getProjectDepartmentsSnapshot()).toEqual([]);

      const deleted = await deleteProjectDepartment("dept-nonexistent");
      expect(deleted.ok).toBe(false);
      if (!deleted.ok) {
        expect(deleted.error).toContain("The operation is insecure.");
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("returns failure without mutating in-memory snapshot when window.localStorage is null in browser", async () => {
    vi.stubGlobal("window", { localStorage: null });
    try {
      const created = await createProjectDepartment({
        projectKey: "proj:keyboard",
        name: "无存储部门",
        roomId: null,
        threadKeys: [],
      });
      expect(created.ok).toBe(false);
      if (!created.ok) {
        expect(created.error.trim().length).toBeGreaterThan(0);
      }
      expect(getProjectDepartmentsSnapshot()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("recovers safely from corrupted storage payloads", () => {
    const fakeStorage = {
      getItem: (key: string) => (key === PROJECT_DEPARTMENTS_STORAGE_KEY ? "{broken-json" : null),
      setItem: () => {},
    };
    expect(readProjectDepartmentsStorage(fakeStorage)).toEqual({ departments: [] });
  });
});
