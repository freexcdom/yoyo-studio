import { describe, expect, it, vi } from "vite-plus/test";
import {
  DRAFT_ACTIVITY_WINDOW_DAYS,
  DRAFT_SUMMARY_COLLAPSED_STORAGE_KEY,
  deriveDraftActivityHeatmap,
  readDraftSummaryCollapsed,
  writeDraftSummaryCollapsed,
  type DraftActivityThreadInput,
} from "./draftStudioSummary.logic";

function isoLocal(year: number, month: number, day: number, hour = 12): string {
  return new Date(year, month - 1, day, hour, 0, 0).toISOString();
}

describe("draftStudioSummary.logic", () => {
  const nowMs = new Date(2026, 4, 28, 15, 30, 0).getTime();

  it("returns 28 zeroed days for empty thread input", () => {
    const result = deriveDraftActivityHeatmap([], nowMs);
    expect(result.days).toHaveLength(DRAFT_ACTIVITY_WINDOW_DAYS);
    expect(result.active28dCount).toBe(0);
    expect(result.todayCount).toBe(0);
    expect(result.activeDaysCount).toBe(0);
    expect(result.days[0]).toEqual({
      dateKey: "2026-05-01",
      count: 0,
      level: 0,
      isToday: false,
    });
    expect(result.days[27]).toEqual({
      dateKey: "2026-05-28",
      count: 0,
      level: 0,
      isToday: true,
    });
  });

  it("buckets threads by local day, excludes deleted and out-of-window threads, and maps intensity levels", () => {
    const threads: DraftActivityThreadInput[] = [
      // Today: 7 threads -> level 4
      ...Array.from({ length: 7 }, (_, index) => ({
        updatedAt: isoLocal(2026, 5, 28, 8 + index),
        deletedAt: null,
      })),
      // Yesterday: 4 threads -> level 3 (latestRun.completedAt takes precedence over updatedAt)
      ...Array.from({ length: 4 }, (_, index) => ({
        updatedAt: isoLocal(2026, 4, 1, 10),
        deletedAt: null,
        latestRun: { completedAt: isoLocal(2026, 5, 27, 9 + index) },
      })),
      // 3 days ago: 2 threads -> level 2
      { updatedAt: isoLocal(2026, 5, 25, 10), deletedAt: null },
      { updatedAt: isoLocal(2026, 5, 25, 14), deletedAt: null },
      // First day of window: 1 thread -> level 1
      { updatedAt: isoLocal(2026, 5, 1, 11), deletedAt: null },
      // Deleted thread today -> ignored
      { updatedAt: isoLocal(2026, 5, 28, 11), deletedAt: isoLocal(2026, 5, 28, 12) },
      // Outside 28-day window (2026-04-30) -> ignored
      { updatedAt: isoLocal(2026, 4, 30, 23), deletedAt: null },
    ];

    const result = deriveDraftActivityHeatmap(threads, nowMs);
    expect(result.active28dCount).toBe(14);
    expect(result.todayCount).toBe(7);
    expect(result.activeDaysCount).toBe(4);
    expect(result.days[0]).toMatchObject({ dateKey: "2026-05-01", count: 1, level: 1 });
    expect(result.days[24]).toMatchObject({ dateKey: "2026-05-25", count: 2, level: 2 });
    expect(result.days[26]).toMatchObject({ dateKey: "2026-05-27", count: 4, level: 3 });
    expect(result.days[27]).toMatchObject({
      dateKey: "2026-05-28",
      count: 7,
      level: 4,
      isToday: true,
    });
  });

  it("persists collapsed preference in localStorage and degrades safely when unavailable", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
      },
    });
    try {
      expect(readDraftSummaryCollapsed()).toBe(false);
      writeDraftSummaryCollapsed(true);
      expect(store.get(DRAFT_SUMMARY_COLLAPSED_STORAGE_KEY)).toBe("1");
      expect(readDraftSummaryCollapsed()).toBe(true);
      writeDraftSummaryCollapsed(false);
      expect(store.get(DRAFT_SUMMARY_COLLAPSED_STORAGE_KEY)).toBe("0");
      expect(readDraftSummaryCollapsed()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
