import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  consumePendingRoomsEntrance,
  deriveRoomsEntranceTone,
  isGlobalRoomsToggleShortcut,
  isLatchedStandaloneRoomsWindow,
  isRoomsPathname,
  isStandaloneRoomsLocation,
  isStandaloneRoomsWindowHref,
  latchStandaloneRoomsWindow,
  parseStandaloneSearchFlag,
  readLastNonRoomsHref,
  readLastRoomsHref,
  recordNonRoomsLocation,
  recordRoomsLocation,
  resetRoomsEntranceForTests,
  setStandaloneRoomsWindowForTests,
  subscribeRoomsEntrance,
  triggerRoomsEntrance,
} from "./roomsEntrance";

afterEach(() => {
  resetRoomsEntranceForTests();
});

describe("isGlobalRoomsToggleShortcut", () => {
  const base = {
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    code: "KeyG",
    key: "g",
    defaultPrevented: false,
    isComposing: false,
    repeat: false,
  } as const;

  it("matches exact Alt+G regardless of letter case, macOS Option-G, or idle Windows CJK IME Process/229", () => {
    expect(isGlobalRoomsToggleShortcut(base, false)).toBe(true);
    expect(isGlobalRoomsToggleShortcut({ ...base, key: "G" }, false)).toBe(true);
    expect(isGlobalRoomsToggleShortcut({ ...base, key: "©" }, false)).toBe(true);
    expect(isGlobalRoomsToggleShortcut({ ...base, code: "", key: "g" }, false)).toBe(true);
    expect(
      isGlobalRoomsToggleShortcut(
        { ...base, key: "Process", keyCode: 229, isComposing: false },
        false,
      ),
    ).toBe(true);
    expect(
      isGlobalRoomsToggleShortcut({ ...base, key: "Process", isComposing: false }, false),
    ).toBe(true);
    expect(isGlobalRoomsToggleShortcut({ ...base, keyCode: 229, isComposing: false }, false)).toBe(
      true,
    );
  });

  it("rejects blocked, repeated, composing, ambiguous IME Process/229, AltGraph, or extra-modifier events", () => {
    expect(isGlobalRoomsToggleShortcut(base, true)).toBe(false);
    expect(isGlobalRoomsToggleShortcut({ ...base, defaultPrevented: true }, false)).toBe(false);
    expect(isGlobalRoomsToggleShortcut({ ...base, isComposing: true }, false)).toBe(false);
    expect(
      isGlobalRoomsToggleShortcut(
        { ...base, code: "", key: "Process", keyCode: 229, isComposing: false },
        false,
      ),
    ).toBe(false);
    expect(
      isGlobalRoomsToggleShortcut({ ...base, code: "", key: "Process", isComposing: false }, false),
    ).toBe(false);
    expect(
      isGlobalRoomsToggleShortcut({ ...base, code: "", keyCode: 229, isComposing: false }, false),
    ).toBe(false);
    expect(isGlobalRoomsToggleShortcut({ ...base, repeat: true }, false)).toBe(false);
    expect(isGlobalRoomsToggleShortcut({ ...base, ctrlKey: true }, false)).toBe(false);
    expect(isGlobalRoomsToggleShortcut({ ...base, metaKey: true }, false)).toBe(false);
    expect(isGlobalRoomsToggleShortcut({ ...base, shiftKey: true }, false)).toBe(false);
    expect(
      isGlobalRoomsToggleShortcut({ ...base, getModifierState: (k) => k === "AltGraph" }, false),
    ).toBe(false);
    expect(isGlobalRoomsToggleShortcut({ ...base, code: "KeyH", key: "h" }, false)).toBe(false);
  });
});

describe("rooms entrance & return-route memory", () => {
  it("records only navigable non-rooms routes", () => {
    expect(readLastNonRoomsHref()).toBeNull();
    recordNonRoomsLocation("/rooms");
    recordNonRoomsLocation("/rooms?room=abc");
    recordNonRoomsLocation("/pair");
    recordNonRoomsLocation("/welcome");
    expect(readLastNonRoomsHref()).toBeNull();

    recordNonRoomsLocation("/env-1/thread-42");
    expect(readLastNonRoomsHref()).toBe("/env-1/thread-42");

    recordNonRoomsLocation("/rooms?view=office");
    expect(readLastNonRoomsHref()).toBe("/env-1/thread-42");

    recordNonRoomsLocation("/settings/general?machine=local#shortcuts");
    expect(readLastNonRoomsHref()).toBe("/settings/general?machine=local#shortcuts");

    expect(readLastRoomsHref()).toBeNull();
    recordRoomsLocation("/env-1/thread-42");
    expect(readLastRoomsHref()).toBeNull();
    recordRoomsLocation("/rooms?room=command-room&view=office");
    expect(readLastRoomsHref()).toBe("/rooms?room=command-room&view=office");
  });

  it("emits one-shot entrance events with TTL expiry and subscriber notifications", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeRoomsEntrance(listener);

    const event = triggerRoomsEntrance("hotkey", 1_000);
    expect(event.shouldFocusComposer).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(event);

    expect(consumePendingRoomsEntrance(1_200)).toEqual(event);
    expect(consumePendingRoomsEntrance(1_250)).toBeNull();

    triggerRoomsEntrance("navigation", 2_000);
    expect(consumePendingRoomsEntrance(4_000)).toBeNull();

    unsubscribe();
    triggerRoomsEntrance("hotkey", 5_000);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("derives semantic Apple-style glow tone with approval > running > classic priority", () => {
    expect(deriveRoomsEntranceTone([])).toBe("classic");
    expect(deriveRoomsEntranceTone(["idle", "offline", "waiting"])).toBe("classic");
    expect(deriveRoomsEntranceTone(["idle", "running"])).toBe("running");
    expect(deriveRoomsEntranceTone(["running", "approval", "idle"])).toBe("approval");
  });

  it("detects rooms routes and standalone window URLs across both hash and browser history", () => {
    expect(isRoomsPathname("/rooms")).toBe(true);
    expect(isRoomsPathname("/rooms/sub")).toBe(true);
    expect(isRoomsPathname("/rooms-extra")).toBe(false);
    expect(isRoomsPathname("/")).toBe(false);

    expect(parseStandaloneSearchFlag(true)).toBe(true);
    expect(parseStandaloneSearchFlag(1)).toBe(true);
    expect(parseStandaloneSearchFlag("1")).toBe(true);
    expect(parseStandaloneSearchFlag("true")).toBe(true);
    expect(parseStandaloneSearchFlag("0")).toBe(false);
    expect(parseStandaloneSearchFlag(false)).toBe(false);
    expect(parseStandaloneSearchFlag(undefined)).toBe(false);

    expect(isStandaloneRoomsLocation("/rooms", { standalone: true })).toBe(true);
    expect(isStandaloneRoomsLocation("/rooms", { standalone: "1" })).toBe(true);
    expect(isStandaloneRoomsLocation("/rooms", { room: "r1" })).toBe(false);
    expect(isStandaloneRoomsLocation("/", { standalone: true })).toBe(false);

    expect(
      isStandaloneRoomsWindowHref({
        pathname: "/",
        search: "",
        hash: "#/rooms?standalone=1&room=r1&view=office",
      }),
    ).toBe(true);
    expect(
      isStandaloneRoomsWindowHref({
        pathname: "/",
        search: "",
        hash: "#/rooms?room=r1",
      }),
    ).toBe(false);
    expect(
      isStandaloneRoomsWindowHref({
        pathname: "/rooms",
        search: "?standalone=true&room=r1",
        hash: "",
      }),
    ).toBe(true);
    expect(
      isStandaloneRoomsWindowHref({
        pathname: "/env-1/thread-1",
        search: "?standalone=1",
        hash: "",
      }),
    ).toBe(false);
  });

  it("latches standalone window identity stickily at boot until reset for tests", () => {
    expect(
      latchStandaloneRoomsWindow({
        pathname: "/",
        search: "",
        hash: "#/rooms?standalone=1&room=r1",
      }),
    ).toBe(true);
    expect(isLatchedStandaloneRoomsWindow()).toBe(true);

    // Subsequent latch attempts with a non-standalone location cannot un-latch standalone identity.
    expect(
      latchStandaloneRoomsWindow({
        pathname: "/env-1/thread-1",
        search: "",
        hash: "",
      }),
    ).toBe(true);
    expect(isLatchedStandaloneRoomsWindow()).toBe(true);

    setStandaloneRoomsWindowForTests(false);
    expect(isLatchedStandaloneRoomsWindow()).toBe(false);

    resetRoomsEntranceForTests();
    expect(
      latchStandaloneRoomsWindow({
        pathname: "/env-1/thread-1",
        search: "",
        hash: "",
      }),
    ).toBe(false);
    expect(isLatchedStandaloneRoomsWindow()).toBe(false);
  });
});
