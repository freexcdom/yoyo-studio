import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { formatWorkingDurationLabel } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import {
  AlertCircleIcon,
  CheckCheckIcon,
  CheckCircle2Icon,
  CheckIcon,
  FileCode2Icon,
  FileTextIcon,
  MessageCircleQuestionMarkIcon,
  MessagesSquareIcon,
  ShieldAlertIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useId, useState, useSyncExternalStore } from "react";

import { useVisibleSecond } from "../../hooks/useNowSecond";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import {
  readEnvironmentServerConfigLoaded,
  readEnvironmentShellSequence,
  refreshEnvironmentShell,
  useProjects,
  useQuietThreadShells,
  useThreadCheckpointSummaries,
  useThreadVisibleTurnItems,
  watchEnvironmentShellSequenceAtLeast,
} from "../../state/entities";
import { formatUnreadBadgeCount } from "../../state/rooms/notifications";
import { readActiveRoomId, useRoomsBadgeSummary } from "../../state/rooms/useRoomsController";
import { orchestrationEnvironment } from "../../state/orchestration";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useUiStateStore } from "../../uiStateStore";
import {
  acknowledgeOptimisticCompletedRead,
  attachOptimisticCompletedReadCleanup,
  clearOptimisticCompletedRead,
  deriveAgentIslandSummary,
  getOptimisticCompletedReadsSnapshot,
  reconcileOptimisticCompletedReads,
  recordOptimisticCompletedRead,
  startBoundedAuthoritativeReadCheck,
  subscribeOptimisticCompletedReads,
  type AgentIslandCompletedItem,
  type AgentIslandSummary,
} from "../island/agentIslandLogic";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { useSidebar } from "../ui/sidebar";
import { suppressNextSidebarRouteReveal } from "./routeReveal";
import {
  classifyCompletedReviewPriority,
  extractCompletedSummaryPreview,
  extractLatestCompletedAssistantText,
  groupProjectTasks,
  nextVisitedTimestampForCompletion,
  projectTitlesByKey,
  sortCompletedTasksByPriority,
  summarizeCheckpointChangedFiles,
  taskProjectKey,
} from "./SidebarAttentionSection.logic";

const rowClassName =
  "flex h-7 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sidebar-foreground text-xs hover:bg-sidebar-row-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70";
const tagClassName = "shrink-0 rounded-sm px-1 text-3xs font-medium leading-4";

function RunningTaskElapsed({
  environmentId,
  startedAt,
}: {
  readonly environmentId: EnvironmentId;
  readonly startedAt: string | null;
}) {
  const startedMs = startedAt === null ? Number.NaN : Date.parse(startedAt);
  if (Number.isNaN(startedMs)) return null;
  return <RunningTaskElapsedTick environmentId={environmentId} startedMs={startedMs} />;
}

// Self-ticking leaf so only visible running rows re-render each second, and only while expanded.
function RunningTaskElapsedTick({
  environmentId,
  startedMs,
}: {
  readonly environmentId: EnvironmentId;
  readonly startedMs: number;
}) {
  const [nowMs, observe] = useVisibleSecond();
  const messages = useMessages();
  const label = formatWorkingDurationLabel(
    Math.max(0, toServerClock(environmentId, nowMs) - startedMs),
    messages,
  );
  if (!label) return null;
  return (
    <span ref={observe} className="shrink-0 font-mono text-3xs text-info tabular-nums">
      {label}
    </span>
  );
}

function ActivityCounter({
  count,
  label,
  icon,
  className,
}: {
  count: number;
  label: string;
  icon: ReactNode;
  className: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 rounded-sm px-1 font-mono text-3xs tabular-nums leading-4",
        className,
      )}
    >
      {icon}
      <span aria-hidden>{formatUnreadBadgeCount(count)}</span>
      <span className="sr-only"> {label}</span>
    </span>
  );
}

function TaskRow({
  title,
  projectTitle,
  indicator,
  children,
  onClick,
}: {
  title: string;
  projectTitle?: string;
  indicator: ReactNode;
  children?: ReactNode;
  onClick: () => void;
}) {
  return (
    <li>
      <button type="button" onClick={onClick} className={cn(rowClassName, projectTitle && "h-9")}>
        {indicator}
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate">{title}</span>
          {projectTitle ? (
            <span className="truncate text-3xs text-sidebar-muted-foreground leading-none">
              {projectTitle}
            </span>
          ) : null}
        </span>
        {children}
      </button>
    </li>
  );
}

function CompletedTaskRow({
  item,
  onOpen,
  onMarkRead,
}: {
  readonly item: AgentIslandCompletedItem;
  readonly onOpen: () => void;
  readonly onMarkRead: () => void;
}) {
  const gt = useGT();
  const visibleTurnItems = useThreadVisibleTurnItems(item.threadRef);
  const assistantText = extractLatestCompletedAssistantText(visibleTurnItems, item.runId);
  const checkpoints = useThreadCheckpointSummaries(item.threadRef);
  const changedFileCount = summarizeCheckpointChangedFiles(checkpoints, item.runId);
  const priority = classifyCompletedReviewPriority({
    failed: item.failed,
    hasActionableProposedPlan: item.hasActionableProposedPlan,
    changedFileCount,
    assistantText,
  });
  const preview = extractCompletedSummaryPreview(assistantText);

  const indicator =
    priority.reason === "failed" ? (
      <AlertCircleIcon aria-hidden className="size-3.5 shrink-0 text-destructive" />
    ) : priority.reason === "changes" ? (
      <FileCode2Icon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />
    ) : priority.tier === "review" ? (
      <FileTextIcon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />
    ) : (
      <CheckCircle2Icon aria-hidden className="size-3.5 shrink-0 text-success" />
    );

  const tagLabel =
    priority.reason === "failed"
      ? gt("Failed")
      : priority.reason === "plan"
        ? gt("Plan", { $context: "sidebar tag, thread finished with a proposed plan to review" })
        : priority.reason === "changes"
          ? gt("{count, plural, one {# file} other {# files}}", {
              count: priority.changedFileCount,
            })
          : priority.reason === "question"
            ? gt("Reply", { $context: "sidebar tag, completed thread ended with a question" })
            : priority.reason === "detailed"
              ? gt("Review", {
                  $context: "sidebar tag, completed thread has a detailed report worth reading",
                })
              : gt("Done");

  const tagToneClass =
    priority.reason === "failed"
      ? "bg-destructive/15 text-destructive"
      : priority.tier === "review"
        ? "bg-warning-surface text-warning-foreground"
        : "bg-success/15 text-success";

  const accentBorderClass =
    priority.reason === "failed"
      ? "border-l-2 border-l-destructive/75 pl-1.5"
      : priority.tier === "review"
        ? "border-l-2 border-l-warning/75 pl-1.5"
        : "";

  return (
    <li className="group/done relative flex items-center">
      <button
        type="button"
        onClick={onOpen}
        className={cn(
          rowClassName,
          preview ? "h-auto min-h-9 py-1" : "h-7",
          accentBorderClass,
          "pr-7",
        )}
      >
        {indicator}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate leading-tight">{item.title}</span>
          {preview ? (
            <span className="truncate text-3xs text-sidebar-muted-foreground leading-tight">
              {preview}
            </span>
          ) : null}
        </span>
        <span className={cn(tagClassName, tagToneClass)}>{tagLabel}</span>
      </button>
      <button
        type="button"
        aria-label={gt("Mark {title} as read", { title: item.title })}
        onClick={onMarkRead}
        className="absolute right-1 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-sidebar-muted-foreground opacity-0 transition-opacity hover:bg-sidebar-row-active hover:text-sidebar-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 group-hover/done:opacity-100"
      >
        <CheckIcon aria-hidden className="size-3" />
      </button>
    </li>
  );
}

function AttentionPanel({
  id,
  summary,
  unreadRoomsCount,
  onMarkItemRead,
  onMarkAllCompletedRead,
}: {
  id: string;
  summary: AgentIslandSummary;
  unreadRoomsCount: number;
  onMarkItemRead: (item: AgentIslandCompletedItem) => void;
  onMarkAllCompletedRead: () => void;
}) {
  const gt = useGT();
  const projectTitles = projectTitlesByKey(useProjects());
  const groups = groupProjectTasks(summary);
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebar();
  const unknownProject = gt("Unknown project");

  const openThread = (threadRef: ScopedThreadRef) => {
    if (isMobile) setOpenMobile(false);
    suppressNextSidebarRouteReveal(scopedThreadKey(threadRef));
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };
  const openRooms = () => {
    if (isMobile) setOpenMobile(false);
    void navigate({ to: "/rooms" });
  };

  return (
    <div id={id} className="flex max-h-68 min-h-0 flex-col gap-0.5 pb-0.5">
      {summary.attentionItems.length > 0 ? (
        <ul className="max-h-28 shrink-0 overflow-y-auto">
          {summary.attentionItems.map((item) => {
            const approval = item.kind === "approval";
            return (
              <TaskRow
                key={item.key}
                title={item.title}
                projectTitle={projectTitles.get(taskProjectKey(item)) ?? unknownProject}
                indicator={
                  approval ? (
                    <ShieldAlertIcon aria-hidden className="size-3.5 shrink-0 text-warning" />
                  ) : (
                    <MessageCircleQuestionMarkIcon
                      aria-hidden
                      className="size-3.5 shrink-0 text-info"
                    />
                  )
                }
                onClick={() => openThread(item.threadRef)}
              >
                <span
                  className={cn(
                    tagClassName,
                    approval
                      ? "bg-warning-surface text-warning-foreground"
                      : "bg-info/15 text-info-foreground",
                  )}
                >
                  {approval
                    ? gt("Approve", { $context: "sidebar tag, thread is waiting for an approval" })
                    : gt("Input", {
                        $context: "sidebar tag, thread is waiting for the user's answer",
                      })}
                </span>
              </TaskRow>
            );
          })}
        </ul>
      ) : null}
      {unreadRoomsCount > 0 ? (
        <button
          type="button"
          aria-label={gt("Group chat ({count} unread)", { count: unreadRoomsCount })}
          onClick={openRooms}
          className={cn(rowClassName, "shrink-0")}
        >
          <MessagesSquareIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
          <span className="min-w-0 flex-1 truncate">{gt("Group chat")}</span>
          <span className={cn(tagClassName, "bg-primary/15 font-mono text-primary tabular-nums")}>
            {formatUnreadBadgeCount(unreadRoomsCount)}
          </span>
        </button>
      ) : null}
      {summary.completedUnreadItems.length > 0 ? (
        <div className="flex items-center justify-end px-2 pt-0.5">
          <button
            type="button"
            onClick={onMarkAllCompletedRead}
            className="inline-flex cursor-pointer items-center gap-1 rounded-sm px-1.5 py-0.5 text-3xs text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
          >
            <CheckCheckIcon aria-hidden className="size-3" />
            <span>{gt("Mark all read")}</span>
          </button>
        </div>
      ) : null}
      {groups.length > 0 ? (
        <div className="min-h-0 overflow-y-auto">
          {groups.map(({ key, running, completed }) => {
            const title = projectTitles.get(key) ?? unknownProject;
            const orderedCompleted = sortCompletedTasksByPriority(completed);
            return (
              <div key={key} className="border-t border-sidebar-border/60">
                <h3 className="truncate px-2 pt-1 pb-0.5 text-3xs font-semibold tracking-wider text-sidebar-muted-foreground uppercase">
                  {title}
                </h3>
                <ul aria-label={title}>
                  {running.map((item) => (
                    <TaskRow
                      key={item.key}
                      title={item.title}
                      indicator={
                        item.waiting ? (
                          <span
                            aria-hidden
                            className="size-1.5 shrink-0 rounded-full border border-sidebar-muted-foreground/80"
                          />
                        ) : (
                          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-info" />
                        )
                      }
                      onClick={() => openThread(item.threadRef)}
                    >
                      {item.waiting ? (
                        <span
                          className={cn(
                            tagClassName,
                            "bg-sidebar-row-hover text-sidebar-muted-foreground",
                          )}
                        >
                          {gt("Waiting")}
                        </span>
                      ) : (
                        <RunningTaskElapsed
                          environmentId={item.threadRef.environmentId}
                          startedAt={item.startedAt}
                        />
                      )}
                    </TaskRow>
                  ))}
                  {orderedCompleted.map((item) => (
                    <CompletedTaskRow
                      key={item.key}
                      item={item}
                      onOpen={() => openThread(item.threadRef)}
                      onMarkRead={() => onMarkItemRead(item)}
                    />
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export function SidebarAttentionSection() {
  const muteAgentTriggeredCompletions = useClientSettings(
    (settings) => settings.muteAgentTriggeredCompletions,
  );
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const markThreadVisited = useUiStateStore((state) => state.markThreadVisited);
  const visitThreadMutation = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  const loadThreadFamily = useAtomQueryRunner(orchestrationEnvironment.threadFamily, {
    reportFailure: false,
    refresh: true,
  });
  const optimisticReadByKey = useSyncExternalStore(
    subscribeOptimisticCompletedReads,
    getOptimisticCompletedReadsSnapshot,
    getOptimisticCompletedReadsSnapshot,
  );
  const shells = useQuietThreadShells();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- prunes superseded optimistic read entries once server thread shells advance
  useEffect(() => {
    reconcileOptimisticCompletedReads(
      shells,
      undefined,
      (environmentId) => readEnvironmentShellSequence(environmentId) !== undefined,
    );
  }, [shells]);
  const summary = deriveAgentIslandSummary(shells, {
    muteAgentTriggeredCompletions,
    localLastVisitedAtById,
    optimisticReadByKey,
  });
  const roomParam = useLocation({
    select: ({ pathname, search }) =>
      pathname === "/rooms" || pathname === "/rooms/"
        ? typeof search.room === "string"
          ? search.room
          : null
        : false,
  });
  const viewingRoomId = roomParam === false ? null : readActiveRoomId(roomParam);
  const { totalUnread: unreadRoomsCount } = useRoomsBadgeSummary(viewingRoomId);
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  const gt = useGT();

  const markItemRead = (item: AgentIslandCompletedItem) => {
    const visitedAt = nextVisitedTimestampForCompletion(item.completedAt);
    const operationId = recordOptimisticCompletedRead(item.key, {
      environmentId: item.threadRef.environmentId,
      baselineLastVisitedAt: item.serverLastVisitedAt,
      completedAt: item.completedAt,
      acknowledgedSequence: null,
    });
    if (
      item.serverLastVisitedAt !== undefined &&
      readEnvironmentServerConfigLoaded(item.threadRef.environmentId)
    ) {
      void visitThreadMutation({
        environmentId: item.threadRef.environmentId,
        input: { threadId: item.threadRef.threadId, visitedAt },
      }).then((result) => {
        if (result._tag === "Failure") {
          clearOptimisticCompletedRead(item.key, operationId);
          return;
        }
        const envId = item.threadRef.environmentId;
        const stillWaiting = acknowledgeOptimisticCompletedRead(
          item.key,
          operationId,
          result.value.sequence,
          readEnvironmentShellSequence(envId),
        );
        if (stillWaiting) {
          const ackSequence = result.value.sequence;
          const cancelWatch = watchEnvironmentShellSequenceAtLeast(envId, ackSequence, {
            onReached: () => {
              clearOptimisticCompletedRead(item.key, operationId);
            },
            onTimeout: () => {
              const cancelRetry = startBoundedAuthoritativeReadCheck({
                key: item.key,
                operationId,
                acknowledgedSequence: ackSequence,
                completedAt: item.completedAt,
                fetchAuthoritative: async (signal) => {
                  const familyResult = await loadThreadFamily(
                    {
                      environmentId: envId,
                      input: { threadId: item.threadRef.threadId },
                    },
                    { signal },
                  );
                  if (!AsyncResult.isSuccess(familyResult)) return null;
                  const authoritative = familyResult.value.threads.find(
                    (candidate) => candidate.id === item.threadRef.threadId,
                  );
                  const authoritativeLastVisitedAt =
                    authoritative?.lastVisitedAt === undefined
                      ? undefined
                      : authoritative.lastVisitedAt === null
                        ? null
                        : DateTime.formatIso(authoritative.lastVisitedAt);
                  return {
                    snapshotSequence: familyResult.value.snapshotSequence,
                    authoritativeLastVisitedAt,
                  };
                },
                onExhausted: () => {
                  const currentSequence = readEnvironmentShellSequence(envId);
                  if (currentSequence !== undefined && currentSequence >= ackSequence) {
                    clearOptimisticCompletedRead(item.key, operationId);
                    return;
                  }
                  refreshEnvironmentShell(envId);
                  const cancelResyncWatch = watchEnvironmentShellSequenceAtLeast(
                    envId,
                    ackSequence,
                    {
                      onReached: () => {
                        clearOptimisticCompletedRead(item.key, operationId);
                      },
                    },
                  );
                  attachOptimisticCompletedReadCleanup(item.key, operationId, cancelResyncWatch);
                },
              });
              attachOptimisticCompletedReadCleanup(item.key, operationId, cancelRetry);
            },
          });
          attachOptimisticCompletedReadCleanup(item.key, operationId, cancelWatch);
        }
      });
      return;
    }
    if (item.serverLastVisitedAt === undefined) {
      markThreadVisited(item.key, visitedAt);
    }
  };

  const markAllCompletedRead = () => {
    for (const item of summary.completedUnreadItems) {
      markItemRead(item);
    }
  };

  const { attentionItems, runningCount, completedUnreadCount } = summary;
  if (attentionItems.length + runningCount + unreadRoomsCount + completedUnreadCount === 0) {
    return null;
  }

  const approvalCount = attentionItems.filter((item) => item.kind === "approval").length;
  const inputCount = attentionItems.length - approvalCount;
  const hasFailure = summary.completedUnreadItems.some((item) => item.failed);
  const hasProposedPlan = summary.completedUnreadItems.some(
    (item) => item.hasActionableProposedPlan,
  );

  return (
    <section
      aria-label={gt("Active tasks")}
      className="mx-0.5 mb-1.5 flex flex-col rounded-lg border border-sidebar-border/80 bg-sidebar-control-surface/60 p-0.5"
    >
      <CollapsibleSectionHeader
        expanded={expanded}
        onClick={() => setExpanded((current) => !current)}
        aria-controls={expanded ? panelId : undefined}
        data-testid="sidebar-attention-toggle"
        accessory={
          <span className="flex items-center gap-1">
            {approvalCount > 0 ? (
              <ActivityCounter
                count={approvalCount}
                label={gt(
                  "{count, plural, one {{count} pending approval} other {{count} pending approvals}}",
                  {
                    count: approvalCount,
                  },
                )}
                icon={<ShieldAlertIcon aria-hidden className="size-3" />}
                className="bg-warning-surface text-warning-foreground"
              />
            ) : null}
            {inputCount > 0 ? (
              <ActivityCounter
                count={inputCount}
                label={gt("{count} waiting for input", { count: inputCount })}
                icon={<MessageCircleQuestionMarkIcon aria-hidden className="size-3" />}
                className="bg-info/15 text-info-foreground"
              />
            ) : null}
            {runningCount > 0 ? (
              <ActivityCounter
                count={runningCount}
                label={gt("{count} running", { count: runningCount })}
                icon={<span aria-hidden className="size-1.5 rounded-full bg-info" />}
                className="bg-info/15 text-info"
              />
            ) : null}
            {unreadRoomsCount > 0 ? (
              <ActivityCounter
                count={unreadRoomsCount}
                label={gt("Group chat ({count} unread)", { count: unreadRoomsCount })}
                icon={<MessagesSquareIcon aria-hidden className="size-3" />}
                className="bg-primary/15 text-primary"
              />
            ) : null}
            {completedUnreadCount > 0 ? (
              <ActivityCounter
                count={completedUnreadCount}
                label={gt("{count} done", { count: completedUnreadCount })}
                icon={
                  hasFailure ? (
                    <AlertCircleIcon aria-hidden className="size-3" />
                  ) : hasProposedPlan ? (
                    <FileTextIcon aria-hidden className="size-3" />
                  ) : (
                    <CheckCircle2Icon aria-hidden className="size-3" />
                  )
                }
                className={
                  hasFailure
                    ? "bg-destructive/15 text-destructive"
                    : hasProposedPlan
                      ? "bg-warning-surface text-warning-foreground"
                      : "bg-success/15 text-success"
                }
              />
            ) : null}
          </span>
        }
      >
        {gt("Active tasks")}
      </CollapsibleSectionHeader>
      {expanded ? (
        <AttentionPanel
          id={panelId}
          summary={summary}
          unreadRoomsCount={unreadRoomsCount}
          onMarkItemRead={markItemRead}
          onMarkAllCompletedRead={markAllCompletedRead}
        />
      ) : null}
    </section>
  );
}
