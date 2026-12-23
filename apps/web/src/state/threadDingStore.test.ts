import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  clearAllThreadDings,
  clearThreadDing,
  clearThreadDings,
  getThreadDingSnapshot,
  pruneThreadDings,
  recordThreadDing,
  subscribeThreadDingStore,
} from "./threadDingStore";

afterEach(() => {
  clearAllThreadDings();
});

describe("threadDingStore", () => {
  it("tracks most recently dinged thread and falls back to earlier ding when cleared", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeThreadDingStore(listener);

    recordThreadDing("env-1:t-1", "completion", 1_000);
    expect(getThreadDingSnapshot().lastDingedThreadKey).toBe("env-1:t-1");
    expect(getThreadDingSnapshot().dingedAtByThreadKey.get("env-1:t-1")).toBe(1_000);

    recordThreadDing("env-1:t-2", "attention", 2_000);
    expect(getThreadDingSnapshot().lastDingedThreadKey).toBe("env-1:t-2");
    expect(getThreadDingSnapshot().dingByThreadKey.get("env-1:t-2")).toEqual({
      atMs: 2_000,
      kind: "attention",
    });

    // Clearing the newest ding promotes the next most recent remaining ding.
    clearThreadDing("env-1:t-2");
    expect(getThreadDingSnapshot().lastDingedThreadKey).toBe("env-1:t-1");
    expect(getThreadDingSnapshot().dingedAtByThreadKey.has("env-1:t-2")).toBe(false);

    // Clearing a non-existent key is a no-op and does not notify listeners.
    const callsBefore = listener.mock.calls.length;
    clearThreadDing("env-1:missing");
    expect(listener.mock.calls.length).toBe(callsBefore);

    clearThreadDing("env-1:t-1");
    expect(getThreadDingSnapshot().lastDingedThreadKey).toBeNull();
    expect(getThreadDingSnapshot().dingedAtByThreadKey.size).toBe(0);
    unsubscribe();
  });

  it("supports bulk clear and predicate pruning", () => {
    recordThreadDing("env-1:t-1", "completion", 1_000);
    recordThreadDing("env-1:t-2", "completion", 2_000);
    recordThreadDing("env-2:t-3", "completion", 3_000);

    pruneThreadDings((key) => key.startsWith("env-2:"));
    expect(getThreadDingSnapshot().lastDingedThreadKey).toBe("env-1:t-2");
    expect(getThreadDingSnapshot().dingedAtByThreadKey.size).toBe(2);

    clearThreadDings(["env-1:t-1", "env-1:t-2"]);
    expect(getThreadDingSnapshot().lastDingedThreadKey).toBeNull();
    expect(getThreadDingSnapshot().dingedAtByThreadKey.size).toBe(0);
  });
});
