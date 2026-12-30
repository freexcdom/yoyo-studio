import type { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import type { ContextMenuSource, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { LayersIcon, PinIcon, PlusIcon, SearchIcon, XIcon } from "lucide-react";
import { memo, useImperativeHandle, useRef, useState, type ReactNode, type RefObject } from "react";

import { cn } from "~/lib/utils";
import { formatCompactBadgeCount } from "~/state/rooms/notifications";
import { contextMenuSourceOf, openContextMenuFromKeyboard } from "../../contextMenuSource";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import {
  filterProjectOverviewGroups,
  filterRecentCompletedOverviewItems,
  resolveProjectOverviewColumnCount,
  resolveProjectOverviewGridKeyNav,
  type ProjectRailOverviewFilter,
  type ProjectRailStatusSummary,
  type RecentCompletedOverviewItem,
} from "./sidebarProjectRail.logic";
import { RelativeTimeLabel } from "./SidebarThreadRow";

const EMPTY_RECENT_COMPLETED_ITEMS: readonly RecentCompletedOverviewItem[] = [];

export interface ProjectRailOverviewActions {
  readonly toggle: () => void;
}

export interface ProjectRailOverviewPopoverProps {
  readonly pinned: readonly SidebarProjectSnapshot[];
  readonly others: readonly SidebarProjectSnapshot[];
  readonly selectedScopeKeys: readonly string[];
  readonly statusesByScopeKey: ReadonlyMap<string, ProjectRailStatusSummary>;
  readonly recentCompletedItems?: readonly RecentCompletedOverviewItem[];
  readonly activeThreadKey?: string | null;
  readonly shortcutIndexByScopeKey: ReadonlyMap<string, number>;
  readonly allLabel: string;
  readonly isAllSelected: boolean;
  readonly badge: ReactNode;
  readonly actionsRef?: RefObject<ProjectRailOverviewActions | null>;
  readonly onSelectAll: () => void;
  readonly onSelectProject: (scopeKey: string) => void;
  readonly onToggleProject: (scopeKey: string) => void;
  readonly onSelectRecentThread?: (item: RecentCompletedOverviewItem) => void;
  readonly onRecentThreadContextMenu?: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  readonly onProjectContextMenu: (
    group: SidebarProjectSnapshot,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  readonly onAddProject: () => void;
}

const CONTENT_WIDTH_BY_COLUMNS = {
  1: "w-[17rem]",
  2: "w-[27rem]",
  3: "w-[39rem]",
} as const;

const GRID_CLASS_BY_COLUMNS = {
  1: "grid grid-cols-1 gap-1.5",
  2: "grid grid-cols-1 gap-1.5 sm:grid-cols-2",
  3: "grid grid-cols-1 gap-1.5 sm:grid-cols-2 md:grid-cols-3",
} as const;

function resolveRenderedGridColumns(
  container: HTMLElement | null,
  fallbackColumns: 1 | 2 | 3,
): number {
  const grid = container?.querySelector<HTMLElement>("[data-project-overview-grid]");
  if (!grid) return fallbackColumns;
  const template = window.getComputedStyle(grid).gridTemplateColumns;
  if (!template || template === "none") return fallbackColumns;
  const tracks = template.trim().split(/\s+/).filter(Boolean).length;
  return tracks > 0 ? Math.min(fallbackColumns, tracks) : fallbackColumns;
}

export const ProjectRailOverviewPopover = memo(function ProjectRailOverviewPopover({
  pinned,
  others,
  selectedScopeKeys,
  statusesByScopeKey,
  recentCompletedItems = EMPTY_RECENT_COMPLETED_ITEMS,
  activeThreadKey = null,
  shortcutIndexByScopeKey,
  allLabel,
  isAllSelected,
  badge,
  actionsRef,
  onSelectAll,
  onSelectProject,
  onToggleProject,
  onSelectRecentThread,
  onRecentThreadContextMenu,
  onProjectContextMenu,
  onAddProject,
}: ProjectRailOverviewPopoverProps) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ProjectRailOverviewFilter>("all");
  const [highlightedItemKey, setHighlightedItemKey] = useState<string | null>(null);
  const suppressHoverOpenRef = useRef(false);
  const lastPointerPosRef = useRef<{ x: number; y: number } | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const resetLocalState = () => {
    setQuery("");
    setFilter("all");
    setHighlightedItemKey(null);
    lastPointerPosRef.current = null;
  };

  const closeOverview = () => {
    setOpen(false);
    setPinnedOpen(false);
    resetLocalState();
  };

  useImperativeHandle(actionsRef, () => ({
    toggle: () => {
      if (open) {
        closeOverview();
      } else {
        suppressHoverOpenRef.current = false;
        setOpen(true);
        setPinnedOpen(true);
      }
    },
  }));

  const handleOpenChange = (
    nextOpen: boolean,
    details: PopoverPrimitive.Root.ChangeEventDetails,
  ) => {
    if (nextOpen) {
      if (details.reason === "trigger-hover" && suppressHoverOpenRef.current) {
        details.cancel();
        return;
      }
      if (details.reason === "trigger-press") {
        if (!isAllSelected) {
          suppressHoverOpenRef.current = true;
          details.cancel();
          onSelectAll();
          closeOverview();
          return;
        }
        suppressHoverOpenRef.current = false;
        setPinnedOpen(true);
      }
      setOpen(true);
      return;
    }

    if (details.reason === "trigger-press") {
      if (!isAllSelected) {
        suppressHoverOpenRef.current = true;
        onSelectAll();
        closeOverview();
        return;
      }
      if (!pinnedOpen) {
        details.cancel();
        setPinnedOpen(true);
        return;
      }
      suppressHoverOpenRef.current = true;
    }

    if (details.reason === "trigger-hover") {
      const activeInsidePopup =
        popupRef.current !== null && popupRef.current.contains(document.activeElement);
      if (pinnedOpen || query.length > 0 || filter !== "all" || activeInsidePopup) {
        details.cancel();
        return;
      }
    }

    closeOverview();
  };

  const totalProjectCount = pinned.length + others.length;
  const columnCount = resolveProjectOverviewColumnCount(totalProjectCount);
  const isRecentTab = filter === "recent";
  const filtered = open
    ? filterProjectOverviewGroups({
        pinned,
        others,
        statusesByScopeKey,
        query,
        filter,
      })
    : null;
  const recentVisibleItems =
    open && isRecentTab
      ? filterRecentCompletedOverviewItems(recentCompletedItems, query)
      : EMPTY_RECENT_COMPLETED_ITEMS;
  const navKeys = isRecentTab
    ? recentVisibleItems.map((item) => item.threadKey)
    : (filtered?.flatOrdered.map((project) => project.projectKey) ?? []);
  const navSectionSizes = isRecentTab
    ? [recentVisibleItems.length]
    : filtered
      ? [filtered.pinned.length, filtered.others.length]
      : [];
  const effectiveHighlight =
    open && highlightedItemKey !== null ? navKeys.indexOf(highlightedItemKey) : -1;

  const activateProject = (project: SidebarProjectSnapshot, shiftKey: boolean) => {
    if (shiftKey) {
      setPinnedOpen(true);
      onToggleProject(project.projectKey);
      return;
    }
    const isSelected = selectedScopeKeys.includes(project.projectKey);
    const isSoleSelected = selectedScopeKeys.length === 1 && isSelected;
    if (isSoleSelected) {
      onSelectAll();
    } else {
      onSelectProject(project.projectKey);
    }
    closeOverview();
  };

  const activateRecentThread = (item: RecentCompletedOverviewItem) => {
    onSelectRecentThread?.(item);
    closeOverview();
  };

  const handlePopupKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.key === "Process") {
      return;
    }
    if (navKeys.length === 0) return;

    const targetEl = event.target instanceof HTMLElement ? event.target : null;
    const isTypingInSearch = targetEl === searchInputRef.current;
    const focusedCardKey =
      targetEl
        ?.closest<HTMLElement>("[data-project-overview-key]")
        ?.getAttribute("data-project-overview-key") ?? null;
    if (!isTypingInSearch && focusedCardKey === null) {
      return;
    }

    if (event.key === "Enter" && isTypingInSearch) {
      const targetKey =
        effectiveHighlight >= 0
          ? navKeys[effectiveHighlight]
          : highlightedItemKey === null && query.trim().length > 0
            ? navKeys[0]
            : undefined;
      if (targetKey) {
        if (isRecentTab) {
          const targetItem = recentVisibleItems.find((item) => item.threadKey === targetKey);
          if (targetItem) {
            event.preventDefault();
            activateRecentThread(targetItem);
          }
        } else {
          const targetProject = filtered?.flatOrdered.find(
            (project) => project.projectKey === targetKey,
          );
          if (targetProject) {
            event.preventDefault();
            activateProject(targetProject, event.shiftKey);
          }
        }
      }
      return;
    }

    if (
      isTypingInSearch &&
      (event.key === "ArrowLeft" ||
        event.key === "ArrowRight" ||
        event.key === "Home" ||
        event.key === "End")
    ) {
      return;
    }

    const renderedColumns = resolveRenderedGridColumns(popupRef.current, columnCount);
    const currentIndex =
      focusedCardKey !== null ? navKeys.indexOf(focusedCardKey) : effectiveHighlight;
    const nextIndex = resolveProjectOverviewGridKeyNav(
      event.key,
      currentIndex,
      navSectionSizes,
      renderedColumns,
    );
    if (nextIndex === null) return;
    event.preventDefault();
    const nextKey = navKeys[nextIndex];
    if (!nextKey) return;
    setHighlightedItemKey(nextKey);
    const nextCard = popupRef.current?.querySelector<HTMLButtonElement>(
      `[data-project-overview-key="${CSS.escape(nextKey)}"]`,
    );
    nextCard?.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (!isTypingInSearch) {
      nextCard?.focus();
    }
  };

  const handlePopupPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const last = lastPointerPosRef.current;
    if (last && last.x === event.clientX && last.y === event.clientY) {
      return;
    }
    lastPointerPosRef.current = { x: event.clientX, y: event.clientY };
    const cardKey =
      event.target instanceof HTMLElement
        ? (event.target
            .closest<HTMLElement>("[data-project-overview-key]")
            ?.getAttribute("data-project-overview-key") ?? null)
        : null;
    if (cardKey !== null && highlightedItemKey !== cardKey) {
      setHighlightedItemKey(cardKey);
    }
  };

  const renderCard = (project: SidebarProjectSnapshot, flatIndex: number) => {
    const isSelected = selectedScopeKeys.includes(project.projectKey);
    const isHighlighted = effectiveHighlight === flatIndex;
    const status = statusesByScopeKey.get(project.projectKey);
    const shortcutDigit = shortcutIndexByScopeKey.get(project.projectKey);

    let statusDotClass: string | null = null;
    let statusTextClass = "text-muted-foreground";
    let statusText: string;
    let cornerBadge: ReactNode = null;

    if (status && status.attentionCount > 0) {
      statusDotClass = "bg-warning";
      statusTextClass = "font-medium text-warning-foreground";
      statusText = gt("{count} needs you", { count: status.attentionCount });
      cornerBadge = (
        <span
          aria-hidden
          className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-warning px-1 font-mono text-3xs leading-none font-semibold text-warning-foreground tabular-nums"
        >
          !
        </span>
      );
    } else if (status && status.failedCount > 0) {
      statusDotClass = "bg-destructive";
      statusTextClass = "font-medium text-destructive";
      statusText = gt("{count} failed", { count: status.failedCount });
      cornerBadge = (
        <span
          aria-hidden
          className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-destructive px-1 font-mono text-3xs leading-none font-semibold text-destructive-foreground tabular-nums"
        >
          {formatCompactBadgeCount(status.failedCount) || String(status.failedCount)}
        </span>
      );
    } else if (status && status.runningCount > 0) {
      statusDotClass = "bg-info";
      statusTextClass = "font-medium text-info-foreground";
      statusText = gt("{count} running", { count: status.runningCount });
      cornerBadge = (
        <span
          aria-hidden
          className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-info px-1 font-mono text-3xs leading-none font-semibold text-white tabular-nums"
        >
          {formatCompactBadgeCount(status.runningCount) || String(status.runningCount)}
        </span>
      );
    } else if (status && status.unreadCount > 0) {
      statusDotClass = "bg-destructive";
      statusTextClass = "font-medium text-destructive";
      statusText = gt("{count} unread", { count: status.unreadCount });
      cornerBadge = (
        <span
          aria-hidden
          className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-destructive px-1 font-mono text-3xs leading-none font-semibold text-destructive-foreground tabular-nums"
        >
          {formatCompactBadgeCount(status.unreadCount) || String(status.unreadCount)}
        </span>
      );
    } else if (status && status.activeCount > 0) {
      statusText = gt("{count, plural, one {{count} thread} other {{count} threads}}", {
        count: status.activeCount,
      });
    } else {
      statusText = gt("No active threads");
    }

    return (
      <button
        key={project.projectKey}
        type="button"
        data-testid={`project-overview-card-${project.id}`}
        data-project-overview-key={project.projectKey}
        aria-pressed={isSelected}
        onClick={(event) => activateProject(project, event.shiftKey)}
        onFocus={() => setHighlightedItemKey(project.projectKey)}
        onContextMenu={(event) => {
          event.preventDefault();
          closeOverview();
          onProjectContextMenu(
            project,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        onKeyDown={openContextMenuFromKeyboard}
        className={cn(
          "group/overview-card relative flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-lg border px-2.5 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          isSelected
            ? "border-ring/70 bg-accent/70 text-foreground"
            : "border-border/75 bg-background/80 text-foreground hover:border-border hover:bg-accent/55",
          isHighlighted && !isSelected && "border-ring/60 bg-accent/50",
        )}
      >
        <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-border/60 bg-muted/50">
          <ProjectFavicon project={project} className="size-4.5 shrink-0" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-xs font-medium text-foreground">
              {project.displayName}
            </span>
          </span>
          <span className={cn("flex min-w-0 items-center gap-1.5 text-2xs", statusTextClass)}>
            {statusDotClass ? (
              <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", statusDotClass)} />
            ) : null}
            <span className="truncate">{statusText}</span>
          </span>
        </span>
        {cornerBadge ??
          (shortcutDigit !== undefined ? (
            <kbd className="shrink-0 self-start rounded border border-border/70 bg-muted/70 px-1 font-mono text-3xs text-muted-foreground">
              {`Alt+${shortcutDigit}`}
            </kbd>
          ) : null)}
      </button>
    );
  };

  const renderRecentCard = (item: RecentCompletedOverviewItem, flatIndex: number) => {
    const isCurrent = activeThreadKey === item.threadKey;
    const isHighlighted = effectiveHighlight === flatIndex;
    let statusDotClass = "bg-success/65";
    let statusTextClass = "text-muted-foreground";
    let metaText = item.project.displayName;

    if (item.status === "failed") {
      statusDotClass = "bg-destructive";
      statusTextClass = "font-medium text-destructive";
      metaText = `${item.project.displayName} · ${gt("Failed")}`;
    } else if (isCurrent) {
      statusDotClass = "bg-success";
      statusTextClass = "font-medium text-foreground/85";
      metaText = `${item.project.displayName} · ${gt("Current", {
        $context: "currently open conversation badge",
      })}`;
    } else if (item.isUnread) {
      statusDotClass = "bg-primary";
      statusTextClass = "font-medium text-primary";
      metaText = `${item.project.displayName} · ${gt("Unread")}`;
    }

    return (
      <button
        key={item.threadKey}
        type="button"
        data-testid={`project-overview-recent-card-${item.threadRef.threadId}`}
        data-project-overview-key={item.threadKey}
        aria-current={isCurrent ? "page" : undefined}
        onClick={() => activateRecentThread(item)}
        onFocus={() => setHighlightedItemKey(item.threadKey)}
        onContextMenu={(event) => {
          if (!onRecentThreadContextMenu) return;
          event.preventDefault();
          closeOverview();
          onRecentThreadContextMenu(
            item.threadRef,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        onKeyDown={onRecentThreadContextMenu ? openContextMenuFromKeyboard : undefined}
        className={cn(
          "group/overview-card relative flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-lg border px-2.5 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          isCurrent
            ? "border-ring/70 bg-accent/70 text-foreground"
            : "border-border/75 bg-background/80 text-foreground hover:border-border hover:bg-accent/55",
          isHighlighted && !isCurrent && "border-ring/60 bg-accent/50",
        )}
      >
        <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-border/60 bg-muted/50">
          <ProjectFavicon project={item.project} className="size-4.5 shrink-0" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center justify-between gap-1.5">
            <span className="truncate text-xs font-medium text-foreground">{item.title}</span>
            <span className="shrink-0 font-mono text-3xs text-muted-foreground tabular-nums">
              <RelativeTimeLabel timestamp={item.completedAt} />
            </span>
          </span>
          <span className={cn("flex min-w-0 items-center gap-1.5 text-2xs", statusTextClass)}>
            <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", statusDotClass)} />
            <span className="truncate">{metaText}</span>
          </span>
        </span>
      </button>
    );
  };

  const selectedProjectsLabel = isAllSelected
    ? gt("All projects")
    : selectedScopeKeys.length === 1
      ? (pinned.find((g) => g.projectKey === selectedScopeKeys[0])?.displayName ??
        others.find((g) => g.projectKey === selectedScopeKeys[0])?.displayName ??
        gt("1 selected"))
      : gt("{count} selected", { count: selectedScopeKeys.length });

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        openOnHover
        delay={180}
        closeDelay={160}
        render={
          <button
            type="button"
            data-testid="project-rail-all"
            aria-label={allLabel}
            aria-pressed={isAllSelected}
            onPointerLeave={() => {
              suppressHoverOpenRef.current = false;
            }}
            className={cn(
              "group/rail-btn relative inline-flex size-8.5 shrink-0 cursor-pointer items-center justify-center rounded-lg border transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              isAllSelected
                ? "border-sidebar-border bg-sidebar-row-active text-sidebar-foreground"
                : "border-transparent text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
              open && "ring-1 ring-ring/60",
            )}
          />
        }
      >
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute top-1/2 -left-[7px] w-[3px] -translate-y-1/2 rounded-r-full transition-[height,opacity] duration-150",
            isAllSelected
              ? "h-5 bg-sidebar-foreground opacity-100"
              : "h-2.5 bg-sidebar-muted-foreground/70 opacity-0 group-hover/rail-btn:opacity-100",
          )}
        />
        <LayersIcon className="size-4" />
        {badge}
      </PopoverTrigger>

      <PopoverPopup
        side="right"
        align="start"
        sideOffset={8}
        padding="compact"
        className="max-w-[calc(100vw-4.5rem)]"
      >
        {filtered ? (
          <div
            ref={popupRef}
            data-testid="project-rail-overview-popover"
            data-columns={columnCount}
            onKeyDown={handlePopupKeyDown}
            onPointerMove={handlePopupPointerMove}
            onPointerLeave={() => {
              lastPointerPosRef.current = null;
            }}
            className={cn(
              "flex max-w-full flex-col gap-2.5 py-1",
              CONTENT_WIDTH_BY_COLUMNS[columnCount],
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <PopoverTitle>{gt("All projects")}</PopoverTitle>
                <span className="inline-flex h-4.5 shrink-0 items-center rounded-full bg-muted px-1.5 font-mono text-3xs font-medium text-muted-foreground tabular-nums">
                  {filtered.totalCount}
                </span>
                {columnCount >= 2 ? (
                  <kbd className="hidden rounded border border-border/80 bg-muted px-1 font-mono text-3xs text-muted-foreground sm:inline-block">
                    Alt+0
                  </kbd>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {!isAllSelected ? (
                  <Button
                    size="xs"
                    variant="outline"
                    data-testid="project-overview-show-all"
                    onClick={() => {
                      onSelectAll();
                      closeOverview();
                    }}
                  >
                    {gt("Show all")}
                  </Button>
                ) : null}
                <Button
                  size="xs"
                  variant="outline"
                  data-testid="project-overview-add"
                  onClick={() => {
                    closeOverview();
                    onAddProject();
                  }}
                >
                  <PlusIcon aria-hidden className="size-3.5" />
                  {gt("Add", { $context: "button to add a new project" })}
                </Button>
              </div>
            </div>

            {filtered.totalCount > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <InputGroup className="min-w-36 flex-1">
                  <InputGroupAddon align="inline-start">
                    <SearchIcon aria-hidden className="size-3.5 text-muted-foreground" />
                  </InputGroupAddon>
                  <InputGroupInput
                    ref={searchInputRef}
                    data-testid="project-overview-search"
                    type="search"
                    size="compact"
                    value={query}
                    aria-label={
                      isRecentTab ? gt("Filter recent completions") : gt("Filter projects")
                    }
                    placeholder={
                      isRecentTab ? gt("Filter recent completions...") : gt("Filter projects...")
                    }
                    onChange={(event) => {
                      const nextValue = event.target.value;
                      setQuery(nextValue);
                      setHighlightedItemKey(null);
                    }}
                  />
                  {query.length > 0 ? (
                    <InputGroupAddon align="inline-end">
                      <Button
                        size="icon-micro"
                        variant="ghost-muted"
                        aria-label={gt("Clear search")}
                        onClick={() => {
                          setQuery("");
                          setHighlightedItemKey(null);
                          searchInputRef.current?.focus();
                        }}
                      >
                        <XIcon aria-hidden className="size-3" />
                      </Button>
                    </InputGroupAddon>
                  ) : null}
                </InputGroup>

                <div
                  role="tablist"
                  aria-label={gt("Filter projects by status")}
                  className="inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-md border border-border/80 bg-muted/50 p-0.5"
                >
                  {(
                    [
                      {
                        key: "all",
                        label: gt("All", { $context: "project status filter tab" }),
                        count: filtered.totalCount,
                      },
                      {
                        key: "activity",
                        label: gt("Active", {
                          $context: "project filter tab for projects with running or unread work",
                        }),
                        count: filtered.activityCount,
                      },
                      {
                        key: "running",
                        label: gt("Running"),
                        count: filtered.runningCount,
                      },
                      {
                        key: "unread",
                        label: gt("Unread"),
                        count: filtered.unreadCount,
                      },
                      {
                        key: "recent",
                        label: gt("Recent", {
                          $context: "filter tab for recently completed conversations",
                        }),
                        count: recentCompletedItems.length,
                      },
                    ] as const
                  ).map((tab) => {
                    const isActiveTab = filter === tab.key;
                    return (
                      <button
                        key={tab.key}
                        type="button"
                        role="tab"
                        aria-selected={isActiveTab}
                        data-testid={`project-overview-filter-${tab.key}`}
                        onClick={() => {
                          setFilter(isActiveTab && tab.key !== "all" ? "all" : tab.key);
                          setHighlightedItemKey(null);
                        }}
                        className={cn(
                          "inline-flex h-6 cursor-pointer items-center gap-1 rounded-sm px-2 text-2xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                          isActiveTab
                            ? "bg-background font-medium text-foreground shadow-2xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        <span>{tab.label}</span>
                        {tab.count > 0 ? (
                          <span className="font-mono text-3xs opacity-75 tabular-nums">
                            {formatCompactBadgeCount(tab.count) || String(tab.count)}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            <div className="max-h-[min(65vh,30rem)] overflow-y-auto pr-0.5">
              {isRecentTab ? (
                recentVisibleItems.length === 0 ? (
                  <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border/80 px-4 py-6 text-center">
                    <p className="text-xs text-muted-foreground">
                      {query.length > 0
                        ? gt("No matching recent completions.")
                        : gt("No recently completed conversations.")}
                    </p>
                    <Button
                      size="xs"
                      variant="outline"
                      data-testid="project-overview-reset-filters"
                      onClick={() => {
                        resetLocalState();
                        searchInputRef.current?.focus();
                      }}
                    >
                      {gt("Reset filters")}
                    </Button>
                  </div>
                ) : (
                  <div data-project-overview-grid className={GRID_CLASS_BY_COLUMNS[columnCount]}>
                    {recentVisibleItems.map((item, index) => renderRecentCard(item, index))}
                  </div>
                )
              ) : filtered.visibleCount === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border/80 px-4 py-6 text-center">
                  <p className="text-xs text-muted-foreground">
                    {filtered.totalCount === 0
                      ? gt("No projects yet.")
                      : gt("No matching projects.")}
                  </p>
                  {query.length > 0 || filter !== "all" ? (
                    <Button
                      size="xs"
                      variant="outline"
                      data-testid="project-overview-reset-filters"
                      onClick={() => {
                        resetLocalState();
                        searchInputRef.current?.focus();
                      }}
                    >
                      {gt("Reset filters")}
                    </Button>
                  ) : null}
                </div>
              ) : (
                <div className="flex flex-col gap-2.5">
                  {filtered.pinned.length > 0 ? (
                    <div className="flex flex-col gap-1.5">
                      <div className="flex items-center gap-1 px-0.5 text-3xs font-semibold text-muted-foreground">
                        <PinIcon aria-hidden className="size-3 shrink-0" />
                        <span>{gt("Pinned ({count})", { count: filtered.pinned.length })}</span>
                      </div>
                      <div
                        data-project-overview-grid
                        className={GRID_CLASS_BY_COLUMNS[columnCount]}
                      >
                        {filtered.pinned.map((project, index) => renderCard(project, index))}
                      </div>
                    </div>
                  ) : null}

                  {filtered.others.length > 0 ? (
                    <div className="flex flex-col gap-1.5">
                      {filtered.pinned.length > 0 ? (
                        <div className="px-0.5 text-3xs font-semibold text-muted-foreground">
                          {gt("Other projects ({count})", { count: filtered.others.length })}
                        </div>
                      ) : null}
                      <div
                        data-project-overview-grid
                        className={GRID_CLASS_BY_COLUMNS[columnCount]}
                      >
                        {filtered.others.map((project, index) =>
                          renderCard(project, filtered.pinned.length + index),
                        )}
                      </div>
                    </div>
                  ) : null}
                </div>
              )}
            </div>

            {filtered.totalCount > 0 ? (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2 text-3xs text-muted-foreground">
                <span className="truncate font-medium text-foreground/85">
                  {selectedProjectsLabel}
                </span>
                <span>
                  {isRecentTab
                    ? gt("Click to open conversation · Right-click for menu")
                    : gt("Shift+click to multi-select · Right-click for menu")}
                </span>
              </div>
            ) : null}
          </div>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
});
