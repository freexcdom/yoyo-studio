export const DRAFT_SUMMARY_COLLAPSED_STORAGE_KEY = "t3code:draftStudioSummary:collapsed";
export const DRAFT_ACTIVITY_WINDOW_DAYS = 28;

export interface DraftActivityThreadInput {
  readonly updatedAt: string;
  readonly createdAt?: string | null | undefined;
  readonly deletedAt: string | null;
  readonly latestRun?: { readonly completedAt?: string | null | undefined } | null | undefined;
}

export type DraftActivityLevel = 0 | 1 | 2 | 3 | 4;

export interface DraftActivityDay {
  readonly dateKey: string;
  readonly count: number;
  readonly level: DraftActivityLevel;
  readonly isToday: boolean;
}

export interface DraftActivityHeatmapSummary {
  readonly days: ReadonlyArray<DraftActivityDay>;
  readonly active28dCount: number;
  readonly todayCount: number;
  readonly activeDaysCount: number;
}

function localDayStart(timestampMs: number): Date {
  const date = new Date(timestampMs);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function formatLocalDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function resolveActivityLevel(count: number): DraftActivityLevel {
  if (count <= 0) return 0;
  if (count === 1) return 1;
  if (count <= 3) return 2;
  if (count <= 6) return 3;
  return 4;
}

function resolveThreadActivityMs(thread: DraftActivityThreadInput): number | null {
  const candidate = thread.latestRun?.completedAt ?? thread.updatedAt ?? thread.createdAt;
  if (!candidate) return null;
  const parsed = Date.parse(candidate);
  return Number.isNaN(parsed) ? null : parsed;
}

export function deriveDraftActivityHeatmap(
  threads: ReadonlyArray<DraftActivityThreadInput>,
  nowMs: number,
): DraftActivityHeatmapSummary {
  const todayStart = localDayStart(nowMs);
  const bucketCounts = new Map<string, number>();
  const dayKeys: string[] = [];

  for (let offset = DRAFT_ACTIVITY_WINDOW_DAYS - 1; offset >= 0; offset -= 1) {
    const day = new Date(
      todayStart.getFullYear(),
      todayStart.getMonth(),
      todayStart.getDate() - offset,
    );
    const key = formatLocalDateKey(day);
    dayKeys.push(key);
    bucketCounts.set(key, 0);
  }

  let active28dCount = 0;
  for (const thread of threads) {
    if (thread.deletedAt !== null) continue;
    const activityMs = resolveThreadActivityMs(thread);
    if (activityMs === null) continue;
    const key = formatLocalDateKey(localDayStart(activityMs));
    const previous = bucketCounts.get(key);
    if (previous === undefined) continue;
    bucketCounts.set(key, previous + 1);
    active28dCount += 1;
  }

  const todayKey = dayKeys[dayKeys.length - 1]!;
  let activeDaysCount = 0;
  const days: DraftActivityDay[] = dayKeys.map((dateKey) => {
    const count = bucketCounts.get(dateKey) ?? 0;
    if (count > 0) activeDaysCount += 1;
    return {
      dateKey,
      count,
      level: resolveActivityLevel(count),
      isToday: dateKey === todayKey,
    };
  });

  return {
    days,
    active28dCount,
    todayCount: bucketCounts.get(todayKey) ?? 0,
    activeDaysCount,
  };
}

export function readDraftSummaryCollapsed(): boolean {
  try {
    const raw = window.localStorage.getItem(DRAFT_SUMMARY_COLLAPSED_STORAGE_KEY);
    return raw === "1" || raw === "true";
  } catch {
    return false;
  }
}

export function writeDraftSummaryCollapsed(collapsed: boolean): void {
  try {
    window.localStorage.setItem(DRAFT_SUMMARY_COLLAPSED_STORAGE_KEY, collapsed ? "1" : "0");
  } catch {
    // Ignore storage write errors in restricted browser contexts.
  }
}
