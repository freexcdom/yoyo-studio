import { describe, expect, it, vi } from "vite-plus/test";

import {
  evaluateGlobalSummonRegistration,
  normalizeGlobalSummonAccelerator,
} from "./globalSummonShortcut.ts";

describe("normalizeGlobalSummonAccelerator", () => {
  it("normalizes common global summon shortcuts into Electron accelerators", () => {
    expect(normalizeGlobalSummonAccelerator("Alt+Z")).toBe("Alt+Z");
    expect(normalizeGlobalSummonAccelerator("alt + z")).toBe("Alt+Z");
    expect(normalizeGlobalSummonAccelerator("Alt+Shift+Z")).toBe("Alt+Shift+Z");
    expect(normalizeGlobalSummonAccelerator("Control+Shift+Space")).toBe("Control+Shift+Space");
    expect(normalizeGlobalSummonAccelerator("Ctrl+Alt+T")).toBe("Control+Alt+T");
    expect(normalizeGlobalSummonAccelerator("Shift+Alt+Space")).toBe("Alt+Shift+Space");
    expect(normalizeGlobalSummonAccelerator("Cmd+Shift+F2")).toBe("CommandOrControl+Shift+F2");
  });

  it("rejects empty strings, bare keys without modifiers, or multiple main keys", () => {
    expect(normalizeGlobalSummonAccelerator("")).toBeNull();
    expect(normalizeGlobalSummonAccelerator("   ")).toBeNull();
    expect(normalizeGlobalSummonAccelerator("Z")).toBeNull();
    expect(normalizeGlobalSummonAccelerator("Alt")).toBeNull();
    expect(normalizeGlobalSummonAccelerator("Alt+A+B")).toBeNull();
  });
});

describe("evaluateGlobalSummonRegistration", () => {
  it("returns disabled without calling the OS register callback when empty", () => {
    const register = vi.fn(() => true);
    expect(evaluateGlobalSummonRegistration("   ", register)).toEqual({
      status: "disabled",
      configuredShortcut: "",
      accelerator: null,
      reason: null,
    });
    expect(register).not.toHaveBeenCalled();
  });

  it("returns invalid without calling the OS register callback when format is unsupported", () => {
    const register = vi.fn(() => true);
    const result = evaluateGlobalSummonRegistration("Z", register);
    expect(result.status).toBe("invalid");
    expect(result.configuredShortcut).toBe("Z");
    expect(result.accelerator).toBeNull();
    expect(result.reason).toBeTruthy();
    expect(register).not.toHaveBeenCalled();
  });

  it("returns registered when the OS accepts the normalized accelerator", () => {
    const register = vi.fn(() => true);
    expect(evaluateGlobalSummonRegistration("alt + shift + z", register)).toEqual({
      status: "registered",
      configuredShortcut: "alt + shift + z",
      accelerator: "Alt+Shift+Z",
      reason: null,
    });
    expect(register).toHaveBeenCalledExactlyOnceWith("Alt+Shift+Z");
  });

  it("returns conflict when OS registration returns false or throws", () => {
    const taken = evaluateGlobalSummonRegistration("Alt+Z", () => false);
    expect(taken.status).toBe("conflict");
    expect(taken.configuredShortcut).toBe("Alt+Z");
    expect(taken.accelerator).toBe("Alt+Z");
    expect(taken.reason).toBeTruthy();

    const thrown = evaluateGlobalSummonRegistration("Alt+Z", () => {
      throw new Error("RegisterHotKey failed (1409)");
    });
    expect(thrown.status).toBe("conflict");
    expect(thrown.accelerator).toBe("Alt+Z");
    expect(thrown.reason).toBeTruthy();
  });
});
