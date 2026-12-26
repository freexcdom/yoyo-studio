import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  clearNotificationHistory,
  getNotificationHistorySnapshot,
  NOTIFICATION_HISTORY_MAX_ENTRIES,
  pruneNotificationHistory,
  recordNotificationHistory,
  registerNotificationHistoryHost,
  requestNotificationHistoryOpen,
  setNotificationHistoryOpen,
} from "./notificationHistoryStore";

afterEach(() => {
  setNotificationHistoryOpen(false);
  clearNotificationHistory();
});

describe("notificationHistoryStore", () => {
  it("records newest-first entries, tracks unseen count, and clears unseen when opened with a mounted host", () => {
    const unregister = registerNotificationHistoryHost();
    try {
      recordNotificationHistory({
        source: "thread",
        tone: "success",
        title: "Thread completed",
        description: "Fix login",
        projectName: "Yoyo Studio",
        threadRef: { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make("t-1") },
        createdAtMs: 1_000,
      });
      recordNotificationHistory({
        source: "provider-update",
        tone: "success",
        title: "Codex updated: v1.2.3",
        description: "New sessions will use the updated provider.",
        routeTo: "/settings/providers",
        dedupeKey: "provider-update:codex-1.2.3",
        createdAtMs: 2_000,
      });
      recordNotificationHistory({
        source: "thread",
        tone: "info",
        title: "Seen active thread",
        markSeen: true,
        createdAtMs: 2_500,
      });

      const beforeOpen = getNotificationHistorySnapshot();
      expect(beforeOpen.entries.map((entry) => entry.title)).toEqual([
        "Seen active thread",
        "Codex updated: v1.2.3",
        "Thread completed",
      ]);
      expect(beforeOpen.unseenCount).toBe(2);
      expect(beforeOpen.popoverOpen).toBe(false);
      expect(beforeOpen.hasHost).toBe(true);

      setNotificationHistoryOpen(true);
      const whileOpen = getNotificationHistorySnapshot();
      expect(whileOpen.popoverOpen).toBe(true);
      expect(whileOpen.unseenCount).toBe(0);

      // Entries arriving while the popover is open do not re-increment unseenCount.
      recordNotificationHistory({
        source: "toast",
        tone: "warning",
        title: "Some requests are slow",
        createdAtMs: 3_000,
      });
      expect(getNotificationHistorySnapshot().unseenCount).toBe(0);
      expect(getNotificationHistorySnapshot().entries).toHaveLength(4);
    } finally {
      unregister();
    }
    expect(getNotificationHistorySnapshot().hasHost).toBe(false);
    expect(getNotificationHistorySnapshot().popoverOpen).toBe(false);
  });

  it("ignores open requests when no sidebar host is mounted without clearing unseenCount", () => {
    recordNotificationHistory({
      source: "thread",
      tone: "success",
      title: "Background finish",
      createdAtMs: 1_000,
    });
    const before = getNotificationHistorySnapshot();
    expect(before.hasHost).toBe(false);
    expect(before.unseenCount).toBe(1);

    setNotificationHistoryOpen(true);
    requestNotificationHistoryOpen();
    expect(getNotificationHistorySnapshot()).toBe(before);
    expect(getNotificationHistorySnapshot().popoverOpen).toBe(false);
    expect(getNotificationHistorySnapshot().unseenCount).toBe(1);
  });

  it("preserves snapshot identity on no-ops, deduplicates, safely truncates emoji, and caps history", () => {
    const emptySnap = getNotificationHistorySnapshot();
    clearNotificationHistory();
    expect(getNotificationHistorySnapshot()).toBe(emptySnap);

    recordNotificationHistory({
      source: "toast",
      tone: "info",
      title: "   ",
      createdAtMs: 1_000,
    });
    expect(getNotificationHistorySnapshot()).toBe(emptySnap);

    recordNotificationHistory({
      source: "provider-update",
      tone: "success",
      title: "Codex updated",
      dedupeKey: "provider-update:k1",
      createdAtMs: 1_000,
    });
    const afterFirst = getNotificationHistorySnapshot();
    recordNotificationHistory({
      source: "provider-update",
      tone: "success",
      title: "Codex updated",
      dedupeKey: "provider-update:k1",
      createdAtMs: 50_000,
    });
    expect(getNotificationHistorySnapshot()).toBe(afterFirst);

    // Rapid identical burst within 1.5s collapses into one entry without replacing snapshot.
    recordNotificationHistory({
      source: "toast",
      tone: "error",
      title: "Network error",
      description: "Timeout",
      createdAtMs: 60_000,
    });
    const afterErr = getNotificationHistorySnapshot();
    recordNotificationHistory({
      source: "toast",
      tone: "error",
      title: "Network error",
      description: "Timeout",
      createdAtMs: 60_500,
    });
    expect(getNotificationHistorySnapshot()).toBe(afterErr);

    // Emoji truncation never leaves an unpaired UTF-16 surrogate.
    const emojiTitle = "🔔".repeat(160);
    recordNotificationHistory({
      source: "toast",
      tone: "info",
      title: emojiTitle,
      createdAtMs: 70_000,
    });
    const truncated = getNotificationHistorySnapshot().entries[0]?.title ?? "";
    expect(truncated).toBe(`${"🔔".repeat(139)}…`);
    expect(Array.from(truncated)).toHaveLength(140);

    // Non-matching prune keeps exact snapshot reference.
    const beforeNoopPrune = getNotificationHistorySnapshot();
    pruneNotificationHistory(() => false);
    expect(getNotificationHistorySnapshot()).toBe(beforeNoopPrune);

    // Ring buffer caps at NOTIFICATION_HISTORY_MAX_ENTRIES.
    for (let index = 0; index < NOTIFICATION_HISTORY_MAX_ENTRIES + 10; index += 1) {
      recordNotificationHistory({
        source: "toast",
        tone: "info",
        title: `Notice ${index}`,
        createdAtMs: 100_000 + index * 2_000,
      });
    }
    const capped = getNotificationHistorySnapshot();
    expect(capped.entries).toHaveLength(NOTIFICATION_HISTORY_MAX_ENTRIES);
    expect(capped.entries[0]?.title).toBe(`Notice ${NOTIFICATION_HISTORY_MAX_ENTRIES + 9}`);
    expect(capped.unseenCount).toBe(NOTIFICATION_HISTORY_MAX_ENTRIES);
  });

  it("prunes matching entries and clears cleanly", () => {
    recordNotificationHistory({
      source: "thread",
      tone: "success",
      title: "Thread A",
      threadRef: { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make("t-a") },
      createdAtMs: 1_000,
    });
    recordNotificationHistory({
      source: "thread",
      tone: "success",
      title: "Thread B",
      threadRef: { environmentId: EnvironmentId.make("env-2"), threadId: ThreadId.make("t-b") },
      createdAtMs: 2_000,
    });

    pruneNotificationHistory((entry) => entry.threadRef?.environmentId === "env-2");
    expect(getNotificationHistorySnapshot().entries.map((entry) => entry.title)).toEqual([
      "Thread A",
    ]);
    expect(getNotificationHistorySnapshot().unseenCount).toBe(1);

    clearNotificationHistory();
    expect(getNotificationHistorySnapshot().entries).toHaveLength(0);
    expect(getNotificationHistorySnapshot().unseenCount).toBe(0);
  });
});
