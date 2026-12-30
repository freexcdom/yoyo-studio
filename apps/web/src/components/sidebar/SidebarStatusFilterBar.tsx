import { useGT } from "gt-react";
import { ArrowRightIcon, BellRingIcon, CheckCheckIcon } from "lucide-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { formatCompactBadgeCount } from "~/state/rooms/notifications";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { SidebarJumpTarget, SidebarStatusFilter } from "./sidebarStatusFilter.logic";

export interface SidebarStatusFilterBarProps {
  readonly filter: SidebarStatusFilter;
  readonly unreadCount: number;
  readonly runningCount: number;
  readonly jumpTarget: SidebarJumpTarget | null;
  readonly jumpProjectName: string | null;
  readonly onFilterChange: (next: SidebarStatusFilter) => void;
  readonly onMarkAllRead: () => void;
  readonly onJumpToLatest: (target: SidebarJumpTarget) => void;
}

export const SidebarStatusFilterBar = memo(function SidebarStatusFilterBar({
  filter,
  unreadCount,
  runningCount,
  jumpTarget,
  jumpProjectName,
  onFilterChange,
  onMarkAllRead,
  onJumpToLatest,
}: SidebarStatusFilterBarProps) {
  const gt = useGT();
  const unreadLabel = formatCompactBadgeCount(unreadCount);
  const runningLabel = formatCompactBadgeCount(runningCount);

  return (
    <div className="mt-1.5 flex flex-col gap-1.5">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-1">
        <div
          role="tablist"
          aria-label={gt("Filter conversations")}
          className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-0.5 rounded-md border border-sidebar-border/80 bg-sidebar-control-surface/60 p-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={filter === "all"}
            data-testid="sidebar-filter-all"
            onClick={() => onFilterChange("all")}
            className={cn(
              "inline-flex h-6 cursor-pointer items-center gap-1 rounded-sm px-2 text-2xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              filter === "all"
                ? "bg-sidebar-row-active font-medium text-sidebar-foreground shadow-2xs"
                : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
            )}
          >
            {gt("All")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === "unread"}
            data-testid="sidebar-filter-unread"
            onClick={() => onFilterChange(filter === "unread" ? "all" : "unread")}
            className={cn(
              "inline-flex h-6 cursor-pointer items-center gap-1 rounded-sm px-2 text-2xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              filter === "unread"
                ? "bg-sidebar-row-active font-medium text-sidebar-foreground shadow-2xs"
                : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
            )}
          >
            <span>{gt("Unread")}</span>
            {unreadCount > 0 ? (
              <span
                data-testid="sidebar-filter-unread-count"
                className={cn(
                  "inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 font-mono text-3xs leading-none font-semibold tabular-nums",
                  filter === "unread"
                    ? "bg-primary text-primary-foreground"
                    : "bg-primary/15 text-primary",
                )}
              >
                {unreadLabel || String(unreadCount)}
              </span>
            ) : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === "running"}
            data-testid="sidebar-filter-running"
            onClick={() => onFilterChange(filter === "running" ? "all" : "running")}
            className={cn(
              "inline-flex h-6 cursor-pointer items-center gap-1 rounded-sm px-2 text-2xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              filter === "running"
                ? "bg-sidebar-row-active font-medium text-sidebar-foreground shadow-2xs"
                : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
            )}
          >
            <span>{gt("Running")}</span>
            {runningCount > 0 ? (
              <span
                data-testid="sidebar-filter-running-count"
                className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-info/20 px-1 font-mono text-3xs leading-none font-semibold text-info-foreground tabular-nums"
              >
                {runningLabel || String(runningCount)}
              </span>
            ) : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === "recent"}
            data-testid="sidebar-filter-recent"
            onClick={() => onFilterChange(filter === "recent" ? "all" : "recent")}
            className={cn(
              "inline-flex h-6 cursor-pointer items-center gap-1 rounded-sm px-2 text-2xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              filter === "recent"
                ? "bg-sidebar-row-active font-medium text-sidebar-foreground shadow-2xs"
                : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
            )}
          >
            <span>
              {gt("Recent", { $context: "filter tab for recently completed conversations" })}
            </span>
          </button>
        </div>

        {filter === "unread" && unreadCount > 0 ? (
          <button
            type="button"
            data-testid="sidebar-mark-all-read"
            onClick={onMarkAllRead}
            className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-2xs font-medium text-sidebar-muted-foreground transition-colors outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <CheckCheckIcon aria-hidden className="size-3 shrink-0" />
            <span>{gt("Mark all read")}</span>
          </button>
        ) : null}
      </div>

      {jumpTarget !== null ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                data-testid="sidebar-jump-latest-ding"
                data-jump-kind={jumpTarget.kind}
                onClick={() => onJumpToLatest(jumpTarget)}
                className={cn(
                  "group/jump flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-left text-2xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  jumpTarget.kind === "failed"
                    ? "border-destructive/35 bg-destructive/10 text-sidebar-foreground hover:bg-destructive/15"
                    : jumpTarget.kind === "attention"
                      ? "border-warning/35 bg-warning/10 text-sidebar-foreground hover:bg-warning/15"
                      : jumpTarget.isDinged
                        ? "border-success/35 bg-success/10 text-sidebar-foreground hover:bg-success/15"
                        : "border-primary/25 bg-primary/8 text-sidebar-foreground hover:bg-primary/14",
                )}
              />
            }
          >
            <BellRingIcon
              aria-hidden
              className={cn(
                "size-3 shrink-0",
                jumpTarget.kind === "failed"
                  ? "text-destructive-foreground"
                  : jumpTarget.kind === "attention"
                    ? "text-warning-foreground"
                    : jumpTarget.isDinged
                      ? "text-success-foreground"
                      : "text-primary",
              )}
            />
            <span
              className={cn(
                "shrink-0 font-medium",
                jumpTarget.kind === "failed"
                  ? "text-destructive-foreground"
                  : jumpTarget.kind === "attention"
                    ? "text-warning-foreground"
                    : jumpTarget.isDinged
                      ? "text-success-foreground"
                      : "text-primary",
              )}
            >
              {jumpTarget.kind === "failed"
                ? gt("Failed")
                : jumpTarget.kind === "attention"
                  ? gt("Needs attention")
                  : jumpTarget.isDinged
                    ? gt("Just finished")
                    : gt("Latest unread")}
            </span>
            <span className="min-w-0 flex-1 truncate text-sidebar-foreground/90">
              {jumpProjectName ? `${jumpProjectName} · ${jumpTarget.title}` : jumpTarget.title}
            </span>
            <ArrowRightIcon
              aria-hidden
              className="size-3 shrink-0 text-sidebar-muted-foreground transition-transform group-hover/jump:translate-x-0.5 group-hover/jump:text-sidebar-foreground"
            />
          </TooltipTrigger>
          <TooltipPopup side="right">
            {jumpProjectName ? `${jumpProjectName} · ${jumpTarget.title}` : jumpTarget.title}
          </TooltipPopup>
        </Tooltip>
      ) : null}
    </div>
  );
});
