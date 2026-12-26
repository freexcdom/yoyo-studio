import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ArrowRightIcon,
  BellIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  InfoIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "lucide-react";
import { memo, useEffect, useRef } from "react";

import { cn } from "~/lib/utils";
import {
  clearNotificationHistory,
  registerNotificationHistoryHost,
  setNotificationHistoryOpen,
  useNotificationHistorySnapshot,
  type NotificationHistoryEntry,
  type NotificationHistoryTone,
} from "~/state/notificationHistoryStore";
import { buildThreadRouteParams } from "~/threadRoutes";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SidebarMenuItem, useSidebar } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

function formatHistoryClockTime(timestampMs: number): string {
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function ToneIcon({ tone }: { readonly tone: NotificationHistoryTone }) {
  switch (tone) {
    case "success":
      return <CircleCheckIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-success" />;
    case "warning":
      return (
        <TriangleAlertIcon
          aria-hidden
          className="mt-0.5 size-3.5 shrink-0 text-warning-foreground"
        />
      );
    case "error":
      return <CircleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-destructive" />;
    case "info":
      return <InfoIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-info" />;
  }
}

export const SidebarNotificationHistoryButton = memo(function SidebarNotificationHistoryButton() {
  const gt = useGT();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebar();
  const { entries, unseenCount, popoverOpen } = useNotificationHistorySnapshot();
  const focusEmptyAfterClearRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this popover host in the module store while mounted
  useEffect(() => registerNotificationHistoryHost(), []);

  const handleClear = () => {
    focusEmptyAfterClearRef.current = true;
    clearNotificationHistory();
  };

  const handleEmptyStateRef = (node: HTMLDivElement | null) => {
    if (node && focusEmptyAfterClearRef.current) {
      focusEmptyAfterClearRef.current = false;
      node.focus();
    }
  };

  const sourceLabel = (entry: NotificationHistoryEntry): string => {
    if (entry.projectName) return entry.projectName;
    switch (entry.source) {
      case "thread":
        return gt("Conversation");
      case "provider-update":
        return gt("Provider update");
      case "undo":
        return gt("Action");
      case "toast":
        return gt("Notification");
    }
  };

  const handleOpenEntry = (entry: NotificationHistoryEntry) => {
    setNotificationHistoryOpen(false);
    if (isMobile) setOpenMobile(false);
    if (entry.threadRef !== null) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(entry.threadRef),
      });
      return;
    }
    if (entry.routeTo !== null) {
      void navigate({ to: entry.routeTo });
    }
  };

  const tooltipLabel =
    unseenCount > 0
      ? gt("Recent notifications ({count} new)", { count: unseenCount })
      : gt("Recent notifications");

  const triggerButton = (
    <button
      type="button"
      data-testid="sidebar-notification-history-trigger"
      aria-label={tooltipLabel}
      className={cn(
        "relative inline-flex size-8 cursor-pointer items-center justify-center rounded-full text-(--sidebar-icon-color) outline-hidden ring-ring transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset",
        popoverOpen && "bg-sidebar-row-active text-sidebar-foreground",
      )}
    >
      <BellIcon aria-hidden className="size-4" />
      {unseenCount > 0 ? (
        <span
          aria-hidden
          data-testid="sidebar-notification-history-dot"
          className="pointer-events-none absolute top-1.5 right-1.5 size-2 rounded-full bg-info ring-2 ring-sidebar"
        />
      ) : null}
    </button>
  );

  return (
    <SidebarMenuItem className="ml-auto shrink-0">
      <Popover open={popoverOpen} onOpenChange={setNotificationHistoryOpen}>
        <Tooltip disabled={popoverOpen}>
          <TooltipTrigger render={<PopoverTrigger render={triggerButton} />} />
          <TooltipPopup align="center" side="top">
            {tooltipLabel}
          </TooltipPopup>
        </Tooltip>

        <PopoverPopup
          align="start"
          aria-label={gt("Recent notifications")}
          data-testid="sidebar-notification-history-popover"
          padding="none"
          side="top"
          width="md"
        >
          <div className="flex flex-col">
            <div className="flex items-center justify-between gap-2 border-b border-border/70 px-3 py-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-xs font-semibold text-foreground">
                  {gt("Recent notifications")}
                </span>
                {entries.length > 0 ? (
                  <span className="rounded-full bg-muted px-1.5 py-0.5 font-mono text-3xs leading-none text-muted-foreground tabular-nums">
                    {entries.length}
                  </span>
                ) : null}
              </div>
              {entries.length > 0 ? (
                <button
                  type="button"
                  data-testid="sidebar-notification-history-clear"
                  onClick={handleClear}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <Trash2Icon aria-hidden className="size-3" />
                  <span>{gt("Clear")}</span>
                </button>
              ) : null}
            </div>

            {entries.length === 0 ? (
              <div
                ref={handleEmptyStateRef}
                tabIndex={-1}
                data-testid="sidebar-notification-history-empty"
                className="flex flex-col items-center justify-center gap-1 px-4 py-7 text-center outline-none"
              >
                <BellIcon aria-hidden className="size-4 text-muted-foreground/60" />
                <p className="text-xs font-medium text-foreground/85">
                  {gt("No recent notifications")}
                </p>
                <p className="text-2xs text-muted-foreground">
                  {gt("Completed runs, tool updates, and alerts will appear here.")}
                </p>
              </div>
            ) : (
              <ul
                data-testid="sidebar-notification-history-list"
                className="max-h-80 divide-y divide-border/50 overflow-y-auto overscroll-contain"
              >
                {entries.map((entry) => {
                  const navigable = entry.threadRef !== null || entry.routeTo !== null;
                  const meta = sourceLabel(entry);
                  const clock = formatHistoryClockTime(entry.createdAtMs);
                  const body = (
                    <div className="flex w-full min-w-0 items-start gap-2.5">
                      <ToneIcon tone={entry.tone} />
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="min-w-0 truncate text-xs font-medium text-foreground">
                            {entry.title}
                          </span>
                          {clock ? (
                            <span className="shrink-0 font-mono text-3xs text-muted-foreground tabular-nums">
                              {clock}
                            </span>
                          ) : null}
                        </div>
                        {entry.description ? (
                          <p className="line-clamp-2 wrap-break-word text-2xs text-muted-foreground">
                            {entry.description}
                          </p>
                        ) : null}
                        <div className="mt-0.5 flex items-center justify-between gap-2">
                          <span className="truncate text-3xs text-muted-foreground/85">{meta}</span>
                          {navigable ? (
                            <ArrowRightIcon
                              aria-hidden
                              className="size-3 shrink-0 text-muted-foreground/70 transition-transform group-hover/notice:translate-x-0.5 group-hover/notice:text-foreground"
                            />
                          ) : null}
                        </div>
                      </div>
                    </div>
                  );

                  return (
                    <li key={entry.id}>
                      {navigable ? (
                        <button
                          type="button"
                          data-testid="sidebar-notification-history-item"
                          onClick={() => handleOpenEntry(entry)}
                          className="group/notice flex w-full cursor-pointer px-3 py-2 text-left transition-colors outline-none hover:bg-accent/70 focus-visible:bg-accent/70 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        >
                          {body}
                        </button>
                      ) : (
                        <div
                          data-testid="sidebar-notification-history-item"
                          className="flex w-full px-3 py-2 text-left"
                        >
                          {body}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
});
