import type { ContextMenuSource, ScopedThreadRef } from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  BookOpenIcon,
  ChartNoAxesColumnIcon,
  MessagesSquareIcon,
  PlusIcon,
  SettingsIcon,
} from "lucide-react";
import { memo, type ReactNode, type RefObject } from "react";

import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { cn } from "~/lib/utils";
import { formatCompactBadgeCount } from "~/state/rooms/notifications";
import { readActiveRoomId, useRoomsBadgeSummary } from "~/state/rooms/useRoomsController";
import { contextMenuSourceOf, openContextMenuFromKeyboard } from "../../contextMenuSource";
import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useIssuesSupported, usePullRequestsSupported } from "../../state/environments";
import { readIssueListPreferences } from "../issue/issueListPreferences";
import { IssueGlyph } from "../issue/issuePresentation";
import { ProjectFavicon } from "../ProjectFavicon";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  ProjectRailOverviewPopover,
  type ProjectRailOverviewActions,
} from "./ProjectRailOverviewPopover";
import {
  orderProjectRailGroups,
  type ProjectRailStatusSummary,
  type RecentCompletedOverviewItem,
} from "./sidebarProjectRail.logic";

export interface SidebarProjectRailProps {
  readonly scopeGroups: readonly SidebarProjectSnapshot[];
  readonly selectedScopeKeys: readonly string[];
  readonly statusesByScopeKey: ReadonlyMap<string, ProjectRailStatusSummary>;
  readonly allStatus: ProjectRailStatusSummary;
  readonly recentCompletedItems?: readonly RecentCompletedOverviewItem[];
  readonly activeThreadKey?: string | null;
  readonly overviewActionsRef?: RefObject<ProjectRailOverviewActions | null>;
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

function RailStatusCorner({ status }: { readonly status: ProjectRailStatusSummary | undefined }) {
  if (!status || status.dot === null) return null;
  if (status.dot === "attention") {
    return (
      <span
        aria-hidden
        className="pointer-events-none absolute right-0.5 bottom-0.5 size-2 rounded-full bg-warning ring-2 ring-sidebar"
      />
    );
  }
  if (status.dot === "failed") {
    return (
      <span
        aria-hidden
        className="pointer-events-none absolute right-0.5 bottom-0.5 size-2 rounded-full bg-destructive ring-2 ring-sidebar"
      />
    );
  }
  if (status.dot === "unread") {
    const countText = formatCompactBadgeCount(status.unreadCount);
    return (
      <span
        aria-hidden
        className="pointer-events-none absolute -top-0.5 -right-0.5 inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-destructive px-1 font-mono text-3xs leading-none font-semibold text-destructive-foreground ring-2 ring-sidebar tabular-nums"
      >
        {countText || "1"}
      </span>
    );
  }
  const runningText = formatCompactBadgeCount(status.runningCount);
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute -right-0.5 -bottom-0.5 inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-info px-1 font-mono text-3xs leading-none font-semibold text-white ring-2 ring-sidebar tabular-nums"
    >
      {runningText || "1"}
    </span>
  );
}

function RailIconButton({
  label,
  tooltip,
  active = false,
  badge,
  testId,
  onClick,
  onContextMenu,
  children,
}: {
  readonly label: string;
  readonly tooltip: ReactNode;
  readonly active?: boolean;
  readonly badge?: ReactNode;
  readonly testId?: string;
  readonly onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
  readonly onContextMenu?: (event: React.MouseEvent<HTMLButtonElement>) => void;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-testid={testId}
            aria-label={label}
            aria-pressed={active}
            onClick={onClick}
            onContextMenu={onContextMenu}
            onKeyDown={onContextMenu ? openContextMenuFromKeyboard : undefined}
            className={cn(
              "group/rail-btn relative inline-flex size-8.5 shrink-0 cursor-pointer items-center justify-center rounded-lg border transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              active
                ? "border-sidebar-border bg-sidebar-row-active text-sidebar-foreground"
                : "border-transparent text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
            )}
          />
        }
      >
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute top-1/2 -left-[7px] w-[3px] -translate-y-1/2 rounded-r-full transition-[height,opacity] duration-150",
            active
              ? "h-5 bg-sidebar-foreground opacity-100"
              : "h-2.5 bg-sidebar-muted-foreground/70 opacity-0 group-hover/rail-btn:opacity-100",
          )}
        />
        {children}
        {badge}
      </TooltipTrigger>
      <TooltipPopup side="right">{tooltip}</TooltipPopup>
    </Tooltip>
  );
}

export const SidebarProjectRail = memo(function SidebarProjectRail({
  scopeGroups,
  selectedScopeKeys,
  statusesByScopeKey,
  allStatus,
  recentCompletedItems,
  activeThreadKey,
  overviewActionsRef,
  onSelectAll,
  onSelectProject,
  onToggleProject,
  onSelectRecentThread,
  onRecentThreadContextMenu,
  onProjectContextMenu,
  onAddProject,
}: SidebarProjectRailProps) {
  const gt = useGT();
  const navigate = useNavigate();
  const locationInfo = useLocation({
    select: (location) => ({
      pathname: location.pathname,
      roomParam:
        typeof location.search === "object" &&
        location.search !== null &&
        "room" in location.search &&
        typeof (location.search as { readonly room?: unknown }).room === "string"
          ? (location.search as { readonly room: string }).room
          : null,
    }),
  });
  const isRoomsPage = locationInfo.pathname.startsWith("/rooms");
  const isSkillsPage = locationInfo.pathname === "/skills";
  const isSettingsPage = locationInfo.pathname.startsWith("/settings");
  const isUsagePage = locationInfo.pathname.startsWith("/usage");
  const isPullRequestsPage = locationInfo.pathname.startsWith("/pull-requests");
  const isIssuesPage = locationInfo.pathname.startsWith("/issues");
  const viewingRoomId = isRoomsPage ? readActiveRoomId(locationInfo.roomParam) : null;
  const roomsBadge = useRoomsBadgeSummary(viewingRoomId);
  const roomsBadgeText = formatCompactBadgeCount(roomsBadge.totalUnread);
  const pullRequestsSupported = usePullRequestsSupported();
  const issuesSupported = useIssuesSupported();
  const [hiddenEntries] = useHiddenNavigationEntries();

  const { pinned, others, ordered } = orderProjectRailGroups(scopeGroups);
  const shortcutIndexByScopeKey = new Map<string, number>();
  ordered.forEach((group, index) => {
    if (index < 9) shortcutIndexByScopeKey.set(group.projectKey, index + 1);
  });

  const isAllSelected = selectedScopeKeys.length === 0;
  const formatStatusLine = (status: ProjectRailStatusSummary | undefined): string | null => {
    if (!status) return null;
    const parts: string[] = [];
    if (status.attentionCount > 0) {
      parts.push(gt("{count} needs you", { count: status.attentionCount }));
    }
    if (status.failedCount > 0) {
      parts.push(gt("{count} failed", { count: status.failedCount }));
    }
    if (status.runningCount > 0) {
      parts.push(gt("{count} running", { count: status.runningCount }));
    }
    if (status.unreadCount > 0) {
      parts.push(gt("{count} unread", { count: status.unreadCount }));
    }
    if (parts.length === 0 && status.activeCount > 0) {
      parts.push(gt("{count} active", { count: status.activeCount }));
    }
    return parts.length > 0 ? parts.join(" · ") : null;
  };

  const renderProjectButton = (project: SidebarProjectSnapshot) => {
    const isSelected = selectedScopeKeys.includes(project.projectKey);
    const isSoleSelected = selectedScopeKeys.length === 1 && isSelected;
    const status = statusesByScopeKey.get(project.projectKey);
    const shortcutDigit = shortcutIndexByScopeKey.get(project.projectKey);
    const statusLine = formatStatusLine(status);
    return (
      <RailIconButton
        key={project.projectKey}
        testId={`project-rail-item-${project.id}`}
        label={statusLine ? `${project.displayName} (${statusLine})` : project.displayName}
        active={isSelected}
        badge={<RailStatusCorner status={status} />}
        onClick={(event) => {
          if (event.shiftKey) {
            onToggleProject(project.projectKey);
            return;
          }
          if (isSoleSelected) {
            onSelectAll();
            return;
          }
          onSelectProject(project.projectKey);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          onProjectContextMenu(
            project,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        tooltip={
          <span className="flex flex-col gap-0.5">
            <span className="flex items-center gap-1.5 font-medium">
              <span>{project.displayName}</span>
              {shortcutDigit !== undefined ? (
                <kbd className="rounded border border-border/80 bg-muted px-1 font-mono text-3xs text-muted-foreground">
                  {`Alt+${shortcutDigit}`}
                </kbd>
              ) : null}
            </span>
            {statusLine ? (
              <span className="text-3xs text-muted-foreground">{statusLine}</span>
            ) : null}
          </span>
        }
      >
        <ProjectFavicon project={project} className="size-4.5 shrink-0" />
      </RailIconButton>
    );
  };

  const allStatusLine = formatStatusLine(allStatus);

  return (
    <div
      data-testid="sidebar-project-rail"
      role="group"
      aria-label={gt("Project rail")}
      className="hidden min-h-0 w-12 shrink-0 flex-col items-center overflow-hidden border-r border-sidebar-border/80 bg-sidebar/90 py-1.5 md:flex"
    >
      <ProjectRailOverviewPopover
        pinned={pinned}
        others={others}
        selectedScopeKeys={selectedScopeKeys}
        statusesByScopeKey={statusesByScopeKey}
        {...(recentCompletedItems ? { recentCompletedItems } : {})}
        {...(activeThreadKey !== undefined ? { activeThreadKey } : {})}
        shortcutIndexByScopeKey={shortcutIndexByScopeKey}
        allLabel={allStatusLine ? `${gt("All projects")} (${allStatusLine})` : gt("All projects")}
        isAllSelected={isAllSelected}
        badge={<RailStatusCorner status={allStatus} />}
        {...(overviewActionsRef ? { actionsRef: overviewActionsRef } : {})}
        onSelectAll={onSelectAll}
        onSelectProject={onSelectProject}
        onToggleProject={onToggleProject}
        {...(onSelectRecentThread ? { onSelectRecentThread } : {})}
        {...(onRecentThreadContextMenu ? { onRecentThreadContextMenu } : {})}
        onProjectContextMenu={onProjectContextMenu}
        onAddProject={onAddProject}
      />

      <div aria-hidden className="my-1 h-px w-5 shrink-0 bg-sidebar-border/80" />

      <div className="scrollbar-gutter-both scrollbar-none flex min-h-10 w-full flex-1 flex-col items-center gap-1 overflow-y-auto px-1.5 py-0.5">
        {pinned.map(renderProjectButton)}
        {pinned.length > 0 && others.length > 0 ? (
          <div aria-hidden className="my-1 h-px w-4 shrink-0 bg-sidebar-border/70" />
        ) : null}
        {others.map(renderProjectButton)}
      </div>

      <div className="scrollbar-gutter-both scrollbar-none mt-1 flex max-h-[42%] min-h-0 w-full shrink flex-col items-center gap-1 overflow-y-auto border-t border-sidebar-border/80 px-1.5 pt-1.5">
        <RailIconButton
          testId="project-rail-add"
          label={gt("Add project")}
          onClick={onAddProject}
          tooltip={gt("Add project")}
        >
          <PlusIcon className="size-4" />
        </RailIconButton>

        <RailIconButton
          testId="project-rail-rooms"
          label={
            roomsBadge.totalUnread > 0
              ? gt("Group chat ({count} unread)", { count: roomsBadge.totalUnread })
              : gt("Group chat")
          }
          active={isRoomsPage}
          badge={
            roomsBadgeText ? (
              <span
                aria-hidden
                className="pointer-events-none absolute -top-0.5 -right-0.5 inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-destructive px-1 font-mono text-3xs leading-none font-semibold text-destructive-foreground ring-2 ring-sidebar tabular-nums"
              >
                {roomsBadgeText}
              </span>
            ) : roomsBadge.totalRunning > 0 ? (
              <span
                aria-hidden
                className="pointer-events-none absolute right-0.5 bottom-0.5 size-2 rounded-full bg-info ring-2 ring-sidebar"
              />
            ) : null
          }
          onClick={() => void navigate({ to: "/rooms" })}
          tooltip={
            <span className="flex items-center gap-1.5">
              <span>{gt("Group chat")}</span>
              <kbd className="rounded border border-border/80 bg-muted px-1 font-mono text-3xs text-muted-foreground">
                Alt+G
              </kbd>
            </span>
          }
        >
          <MessagesSquareIcon className="size-4" />
        </RailIconButton>

        <RailIconButton
          testId="project-rail-skills"
          label={gt("Skills")}
          active={isSkillsPage}
          onClick={() => void navigate({ to: "/skills" })}
          tooltip={gt("Skills")}
        >
          <BookOpenIcon className="size-4" />
        </RailIconButton>

        {pullRequestsSupported && !hiddenEntries.includes("pullRequests") ? (
          <RailIconButton
            label={gt("Pull requests")}
            active={isPullRequestsPage}
            onClick={() =>
              void navigate({
                to: "/pull-requests",
                search: readPullRequestListPreferences(),
              })
            }
            tooltip={gt("Pull requests")}
          >
            <PullRequestGlyph.pullRequest className="size-4" />
          </RailIconButton>
        ) : null}

        {issuesSupported && !hiddenEntries.includes("issues") ? (
          <RailIconButton
            label={gt("Issues", { $context: "sidebar link to the list of issues" })}
            active={isIssuesPage}
            onClick={() => void navigate({ to: "/issues", search: readIssueListPreferences() })}
            tooltip={gt("Issues", { $context: "sidebar link to the list of issues" })}
          >
            <IssueGlyph.issue className="size-4" />
          </RailIconButton>
        ) : null}

        {!hiddenEntries.includes("usage") ? (
          <RailIconButton
            label={gt("Usage")}
            active={isUsagePage}
            onClick={() => void navigate({ to: "/usage" })}
            tooltip={gt("Usage")}
          >
            <ChartNoAxesColumnIcon className="size-4" />
          </RailIconButton>
        ) : null}
      </div>

      <div className="mt-1 flex w-full shrink-0 flex-col items-center px-1.5">
        <RailIconButton
          testId="project-rail-settings"
          label={gt("Settings")}
          active={isSettingsPage}
          onClick={() => void navigate({ to: "/settings" })}
          tooltip={gt("Settings")}
        >
          <SettingsIcon className="size-4" />
        </RailIconButton>
      </div>
    </div>
  );
});
