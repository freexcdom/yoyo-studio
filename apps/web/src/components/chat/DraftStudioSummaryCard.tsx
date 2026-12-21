import { useAtomValue } from "@effect/atom-react";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import {
  ActivityIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  SettingsIcon,
  UsersIcon,
} from "lucide-react";
import { useState, useSyncExternalStore } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { useQuietThreadShells } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { deriveAgentIslandQuota, type AgentIslandQuotaRow } from "../island/agentIslandLogic";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { barColor } from "../usage/UsageLimits";
import {
  deriveDraftActivityHeatmap,
  readDraftSummaryCollapsed,
  writeDraftSummaryCollapsed,
  type DraftActivityHeatmapSummary,
  type DraftActivityLevel,
} from "./draftStudioSummary.logic";

// DraftHeroHeadline sits inside `bottom-full` above the centered composer; only expand inline when
// enough vertical headroom exists so the project selector never gets pushed above the viewport.
const INLINE_EXPAND_HEADROOM_QUERY =
  "(min-width: 640px) and (min-height: 680px), (max-width: 639.98px) and (min-height: 820px)";
const MAX_VISIBLE_QUOTA_ROWS = 3;

const ACTIVITY_LEVEL_CLASS: Record<DraftActivityLevel, string> = {
  0: "bg-muted",
  1: "bg-primary/25",
  2: "bg-primary/50",
  3: "bg-primary/75",
  4: "bg-primary",
};

function subscribeInlineExpandHeadroom(listener: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const query = window.matchMedia(INLINE_EXPAND_HEADROOM_QUERY);
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
}

function getInlineExpandHeadroomSnapshot(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return true;
  }
  return window.matchMedia(INLINE_EXPAND_HEADROOM_QUERY).matches;
}

function DraftStudioSummaryBody({
  heatmap,
  visibleQuotaRows,
  nowMs,
  compactLayout,
}: {
  readonly heatmap: DraftActivityHeatmapSummary;
  readonly visibleQuotaRows: ReadonlyArray<AgentIslandQuotaRow>;
  readonly nowMs: number;
  readonly compactLayout: boolean;
}) {
  const gt = useGT();
  const m = useMessages();

  return (
    <div
      data-draft-summary-body="true"
      className={cn(
        "grid grid-cols-1 gap-3 px-3 py-2.5",
        !compactLayout &&
          "border-t border-border/60 sm:grid-cols-[auto_minmax(0,1fr)] sm:items-center",
      )}
    >
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-3 text-xs">
          <span className="font-medium text-foreground/90">{gt("28-day activity")}</span>
          <span className="text-muted-foreground tabular-nums">
            {gt("Today: {count}", { count: heatmap.todayCount })}
          </span>
        </div>
        <div
          role="group"
          aria-label={gt("28-day activity heatmap: {total} active threads across {days} days", {
            total: heatmap.active28dCount,
            days: heatmap.activeDaysCount,
          })}
          data-draft-activity-grid="true"
          className="grid w-fit grid-cols-7 gap-1"
        >
          {heatmap.days.map((day) => {
            const dayLabel = gt("{date}: {count} active", {
              date: day.dateKey,
              count: day.count,
            });
            return (
              <Tooltip key={day.dateKey}>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      aria-label={dayLabel}
                      data-activity-date={day.dateKey}
                      data-activity-level={day.level}
                      className={cn(
                        "size-2.5 cursor-pointer rounded-xs p-0 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        ACTIVITY_LEVEL_CLASS[day.level],
                        day.isToday && "ring-1 ring-foreground/45",
                      )}
                    />
                  }
                />
                <TooltipPopup side="top">{dayLabel}</TooltipPopup>
              </Tooltip>
            );
          })}
        </div>
      </div>

      <div className={cn("min-w-0", !compactLayout && "sm:border-l sm:border-border/60 sm:pl-3")}>
        {visibleQuotaRows.length > 0 ? (
          <div className="flex flex-col gap-1.5" data-draft-quota-list="true">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-medium text-foreground/90">{gt("Model quota")}</span>
              <Link
                to="/usage"
                className="text-muted-foreground transition-colors hover:text-foreground focus-visible:rounded-xs focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                {gt("View usage")}
              </Link>
            </div>
            <div className="flex flex-col gap-1.5">
              {visibleQuotaRows.map((row) => {
                const resetText = formatResetsIn(row.window, nowMs, m);
                const isCritical = row.remaining <= 10;
                const isWarning = !isCritical && row.remaining <= 20;
                return (
                  <Link
                    key={row.key}
                    to="/usage"
                    data-draft-quota-row={row.key}
                    className="group flex flex-col gap-1 rounded-md px-1 py-0.5 transition-colors hover:bg-muted/50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="min-w-0 truncate text-muted-foreground group-hover:text-foreground">
                        {row.accountLabel} · {row.windowLabel}
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5 tabular-nums">
                        {resetText ? (
                          <span className="hidden text-muted-foreground/80 sm:inline">
                            {resetText}
                          </span>
                        ) : null}
                        <span
                          className={cn(
                            "font-medium",
                            isCritical
                              ? "text-error-foreground"
                              : isWarning
                                ? "text-warning-foreground"
                                : "text-foreground/90",
                          )}
                        >
                          {row.remaining}%
                        </span>
                      </span>
                    </div>
                    <span className="relative h-1.5 w-full overflow-hidden rounded-full bg-muted-foreground/20 ring-1 ring-inset ring-border/50">
                      {row.remaining > 0 ? (
                        <span
                          className={cn(
                            "absolute inset-y-0 left-0 rounded-full transition-[width,background-color] duration-200 ease-out motion-reduce:transition-none",
                            isCritical && "bg-error",
                            isWarning && "bg-warning",
                          )}
                          style={{
                            width: `${row.remaining}%`,
                            backgroundColor:
                              !isCritical && !isWarning
                                ? (row.accentColor ?? barColor(row.driver))
                                : undefined,
                          }}
                        />
                      ) : null}
                    </span>
                  </Link>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-2" data-draft-quota-fallback="true">
            <span className="text-xs text-muted-foreground">
              {gt("No active quota limits reported")}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              <Link
                to="/rooms"
                className="inline-flex items-center gap-1.5 rounded-md border border-border/70 bg-muted/40 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <UsersIcon className="size-3 text-muted-foreground" aria-hidden />
                {gt("Group chat")}
              </Link>
              <Link
                to="/settings"
                className="inline-flex items-center gap-1.5 rounded-md border border-border/70 bg-muted/40 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <SettingsIcon className="size-3 text-muted-foreground" aria-hidden />
                {gt("Settings")}
              </Link>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export function DraftStudioSummaryCard() {
  const gt = useGT();
  const threads = useQuietThreadShells();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00Z`);

  const [collapsedPref, setCollapsedPref] = useState<boolean>(() => readDraftSummaryCollapsed());
  const [popoverOpen, setPopoverOpen] = useState<boolean>(false);
  const canExpandInline = useSyncExternalStore(
    subscribeInlineExpandHeadroom,
    getInlineExpandHeadroomSnapshot,
    () => true,
  );
  const isCompactViewport = !canExpandInline;
  const isInlineExpanded = canExpandInline && !collapsedPref;
  const isExpanded = isCompactViewport ? popoverOpen : isInlineExpanded;

  const heatmap = deriveDraftActivityHeatmap(threads, nowMs);
  const quota = deriveAgentIslandQuota(presentations, nowMs);
  const visibleQuotaRows = quota.rows.slice(0, MAX_VISIBLE_QUOTA_ROWS);

  const handleToggleInlineCollapsed = () => {
    const next = !collapsedPref;
    setCollapsedPref(next);
    writeDraftSummaryCollapsed(next);
  };

  const toggleButtonClassName =
    "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

  return (
    <section
      aria-label={gt("Workspace activity and quota summary")}
      data-draft-studio-summary="true"
      data-collapsed={isExpanded ? "false" : "true"}
      data-compact-viewport={isCompactViewport ? "true" : "false"}
      className="pointer-events-auto mt-3 w-full max-w-xl px-2"
    >
      <div className="overflow-hidden rounded-xl border border-border/70 bg-card/75 shadow-xs backdrop-blur-sm">
        <div className="flex items-center justify-between gap-2 px-3 py-1.5">
          <div className="flex min-w-0 items-center gap-2 text-xs">
            <ActivityIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="truncate font-medium text-foreground">{gt("Activity & Quota")}</span>
            <span className="truncate text-muted-foreground tabular-nums">
              {gt("{count} active (28d)", { count: heatmap.active28dCount })}
            </span>
            {quota.lowestRemaining !== null ? (
              <span
                className={cn(
                  "hidden shrink-0 font-medium tabular-nums sm:inline",
                  quota.lowestRemaining <= 10
                    ? "text-error-foreground"
                    : quota.lowestRemaining <= 20
                      ? "text-warning-foreground"
                      : "text-muted-foreground",
                )}
              >
                · {gt("{percent}% left", { percent: quota.lowestRemaining })}
              </span>
            ) : null}
          </div>

          {isCompactViewport ? (
            <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
              <PopoverTrigger
                render={
                  <button
                    type="button"
                    aria-expanded={popoverOpen}
                    aria-label={popoverOpen ? gt("Collapse summary") : gt("Expand summary")}
                    data-draft-summary-toggle="true"
                    className={toggleButtonClassName}
                  />
                }
              >
                {popoverOpen ? (
                  <ChevronUpIcon className="size-3.5" aria-hidden />
                ) : (
                  <ChevronDownIcon className="size-3.5" aria-hidden />
                )}
              </PopoverTrigger>
              <PopoverPopup side="bottom" align="end" width="md" padding="none">
                <DraftStudioSummaryBody
                  heatmap={heatmap}
                  visibleQuotaRows={visibleQuotaRows}
                  nowMs={nowMs}
                  compactLayout
                />
              </PopoverPopup>
            </Popover>
          ) : (
            <button
              type="button"
              aria-expanded={isInlineExpanded}
              aria-label={isInlineExpanded ? gt("Collapse summary") : gt("Expand summary")}
              data-draft-summary-toggle="true"
              onClick={handleToggleInlineCollapsed}
              className={toggleButtonClassName}
            >
              {isInlineExpanded ? (
                <ChevronUpIcon className="size-3.5" aria-hidden />
              ) : (
                <ChevronDownIcon className="size-3.5" aria-hidden />
              )}
            </button>
          )}
        </div>

        {isInlineExpanded ? (
          <DraftStudioSummaryBody
            heatmap={heatmap}
            visibleQuotaRows={visibleQuotaRows}
            nowMs={nowMs}
            compactLayout={false}
          />
        ) : null}
      </div>
    </section>
  );
}
