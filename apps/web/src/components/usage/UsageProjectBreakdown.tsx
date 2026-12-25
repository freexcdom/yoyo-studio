import {
  type EnvironmentId,
  type ThreadId,
  type UsageModelEffortSlice,
  type UsageProviderKind,
  type UsageTokenTotals,
} from "@t3tools/contracts";
import {
  formatDateTimeShort,
  formatPercent,
  formatTokens,
  formatUsd,
} from "@t3tools/shared/usageFormat";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useLocale } from "gt-react";
import { ArrowUpRightIcon, ChevronRightIcon } from "lucide-react";
import { Fragment, useState } from "react";

import { cn } from "../../lib/utils";
import type { ScopedUsageProjectBreakdown, UsageBreakdownView } from "../../state/usage";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Skeleton } from "../ui/skeleton";
import { PROVIDER_PRESENTATION } from "./usageProviders";

function sumTokenTotals(totals: UsageTokenTotals): number {
  return (
    totals.uncachedInputTokens +
    totals.cachedInputTokens +
    totals.cacheCreationTokens +
    totals.outputTokens
  );
}

function EffortPill({
  slice,
  showTurns = false,
}: {
  readonly slice: UsageModelEffortSlice;
  readonly showTurns?: boolean;
}) {
  const gt = useGT();
  const presentation = PROVIDER_PRESENTATION[slice.provider];
  const effortLabel = slice.effort ?? gt("Default", { $context: "model reasoning effort unset" });
  return (
    <span
      data-usage-slice={`${slice.provider}:${slice.model}:${slice.effort ?? "default"}`}
      className="inline-flex max-w-full items-center gap-1 rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 text-2xs leading-tight text-foreground"
    >
      <ProviderInstanceIcon
        driverKind={presentation.driverKind}
        displayName={presentation.label}
        iconClassName="size-3 shrink-0"
      />
      <span className="truncate font-medium">{slice.model}</span>
      <span className="shrink-0 rounded bg-background/80 px-1 text-3xs text-muted-foreground">
        {effortLabel}
      </span>
      {showTurns ? (
        <span className="shrink-0 text-3xs text-muted-foreground tabular-nums">
          {gt("{count}t", { count: slice.turns, $context: "compact turn count badge" })}
        </span>
      ) : null}
    </span>
  );
}

export function UsageProjectBreakdownTable({
  breakdown,
  metric,
  showEnvironmentLabels,
  timeZone,
  hour12,
}: {
  readonly breakdown: UsageBreakdownView;
  readonly metric: "tokens" | "cost";
  readonly showEnvironmentLabels: boolean;
  readonly timeZone: string;
  readonly hour12: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const navigate = useNavigate();
  const [expandedProjectKeys, setExpandedProjectKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const toggleProject = (projectKey: string) => {
    setExpandedProjectKeys((current) => {
      const next = new Set(current);
      if (next.has(projectKey)) next.delete(projectKey);
      else next.add(projectKey);
      return next;
    });
  };

  const openThread = (environmentId: EnvironmentId, threadId: ThreadId) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams({ environmentId, threadId }),
    });
  };

  const sortedProjects: readonly ScopedUsageProjectBreakdown[] =
    metric === "cost"
      ? [...breakdown.projects].toSorted(
          (a, b) =>
            b.costUsd - a.costUsd ||
            sumTokenTotals(b.totals) - sumTokenTotals(a.totals) ||
            a.projectTitle.localeCompare(b.projectTitle),
        )
      : breakdown.projects;

  const peakValue = sortedProjects.reduce(
    (peak, project) =>
      Math.max(peak, metric === "tokens" ? sumTokenTotals(project.totals) : project.costUsd),
    0,
  );
  const totalMetricValue = metric === "tokens" ? breakdown.totalTokens : breakdown.totalCostUsd;

  if (breakdown.isPending) {
    return (
      <div className="flex flex-col gap-2 py-2">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2" data-testid="usage-project-breakdown">
      <p className="text-xs text-muted-foreground">
        <T>
          Tracks conversations run in Yoyo Studio by project, thread, model, and reasoning effort.
          Click a project to inspect its threads.
        </T>
      </p>
      {breakdown.errors.map((error) => (
        <p key={`${error.environmentLabel}:${error.message}`} className="text-xs text-destructive">
          {showEnvironmentLabels
            ? gt("{environment}: {error}", {
                environment: error.environmentLabel,
                error: error.message,
              })
            : error.message}
        </p>
      ))}
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border text-right text-xs text-muted-foreground">
            <th className="py-2 pr-3 pl-2 text-left font-normal">#</th>
            <th className="w-full py-2 text-left font-normal">
              <T>Project & models</T>
            </th>
            <th className="py-2 pl-6 font-normal">
              <T>Cost</T>
            </th>
            <th className="hidden py-2 pl-6 font-normal sm:table-cell">
              <T context="column heading, percentage share">Share</T>
            </th>
            <th className="py-2 pr-2 pl-6 font-normal">
              <T>Tokens</T>
            </th>
          </tr>
        </thead>
        <tbody>
          {sortedProjects.length === 0 ? (
            breakdown.errors.length > 0 ? null : (
              <tr>
                <td colSpan={5} className="py-6 text-center text-muted-foreground">
                  <T>No Yoyo Studio conversations in this window.</T>
                </td>
              </tr>
            )
          ) : (
            sortedProjects.map((project, index) => {
              const projectKey = `${project.environmentId}:${project.projectId}`;
              const expanded = expandedProjectKeys.has(projectKey);
              const projectTokens = sumTokenTotals(project.totals);
              const barValue = metric === "tokens" ? projectTokens : project.costUsd;
              const share =
                totalMetricValue > 0 && (metric === "tokens" || project.costSource !== "unpriced")
                  ? barValue / totalMetricValue
                  : null;
              const primaryProvider: UsageProviderKind | null = project.slices[0]?.provider ?? null;
              const visibleSlices = project.slices.slice(0, 3);
              const extraSliceCount = Math.max(0, project.slices.length - visibleSlices.length);

              return (
                <Fragment key={projectKey}>
                  <tr
                    data-testid={`usage-project-row-${project.projectId}`}
                    className="border-b border-border/50 text-right align-top whitespace-nowrap text-muted-foreground tabular-nums transition-colors hover:bg-muted/50"
                  >
                    <td className="py-2.5 pr-3 pl-2 text-left text-xs">{index + 1}</td>
                    <td className="py-2.5 text-left whitespace-normal">
                      <button
                        type="button"
                        aria-expanded={expanded}
                        data-testid={`usage-project-toggle-${project.projectId}`}
                        onClick={() => toggleProject(projectKey)}
                        className="group/project flex w-full cursor-pointer flex-col gap-1.5 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        <span className="flex flex-wrap items-center gap-1.5 text-foreground">
                          <ChevronRightIcon
                            aria-hidden
                            className={cn(
                              "size-3.5 shrink-0 text-muted-foreground transition-transform",
                              expanded && "rotate-90 text-foreground",
                            )}
                          />
                          <span className="font-medium">{project.projectTitle}</span>
                          {project.archived ? (
                            <span className="rounded bg-muted px-1 py-0.5 text-3xs text-muted-foreground">
                              <T>Archived</T>
                            </span>
                          ) : null}
                          {showEnvironmentLabels ? (
                            <span className="rounded bg-muted/70 px-1 py-0.5 text-3xs text-muted-foreground">
                              {project.environmentLabel}
                            </span>
                          ) : null}
                          <span className="text-xs text-muted-foreground tabular-nums">
                            {gt(
                              "{threads, plural, one {# thread} other {# threads}} · {turns, plural, one {# turn} other {# turns}}",
                              { threads: project.threadCount, turns: project.turns },
                            )}
                          </span>
                        </span>
                        {visibleSlices.length > 0 ? (
                          <span className="flex flex-wrap items-center gap-1 pl-5">
                            {visibleSlices.map((slice) => (
                              <EffortPill
                                key={`${slice.provider}:${slice.model}:${slice.effort ?? "default"}`}
                                slice={slice}
                              />
                            ))}
                            {extraSliceCount > 0 ? (
                              <span className="text-2xs text-muted-foreground">
                                +{extraSliceCount}
                              </span>
                            ) : null}
                          </span>
                        ) : null}
                      </button>
                      {barValue > 0 && peakValue > 0 ? (
                        <div aria-hidden className="mt-1.5 ml-5 h-0.5 max-w-48">
                          <div
                            className="h-full rounded-full"
                            style={{
                              width: `max(0.5rem, ${(barValue / peakValue) * 100}%)`,
                              backgroundColor: primaryProvider
                                ? PROVIDER_PRESENTATION[primaryProvider].color
                                : "var(--primary)",
                            }}
                          />
                        </div>
                      ) : null}
                    </td>
                    <td className="py-2.5 pl-6 text-foreground">
                      {project.costSource === "unpriced" ? (
                        <span className="text-muted-foreground">
                          <T>Unpriced</T>
                        </span>
                      ) : (
                        formatUsd(project.costUsd, locale)
                      )}
                    </td>
                    <td className="hidden py-2.5 pl-6 sm:table-cell">
                      {share === null ? "" : formatPercent(share)}
                    </td>
                    <td className="py-2.5 pr-2 pl-6">{formatTokens(projectTokens)}</td>
                  </tr>

                  {expanded ? (
                    <tr className="border-b border-border/50 bg-muted/20">
                      <td colSpan={5} className="px-3 py-2">
                        <div className="flex flex-col divide-y divide-border/40 pl-4">
                          {project.threads.map((thread) => {
                            const threadTokens = sumTokenTotals(thread.totals);
                            const threadTime = formatDateTimeShort(
                              thread.lastActivityAt,
                              timeZone,
                              hour12,
                              locale,
                            );
                            return (
                              <div
                                key={thread.threadId}
                                data-testid={`usage-thread-row-${thread.threadId}`}
                                className="flex flex-wrap items-start justify-between gap-3 py-2 text-xs"
                              >
                                <div className="flex min-w-0 flex-1 flex-col gap-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <button
                                      type="button"
                                      onClick={() =>
                                        openThread(project.environmentId, thread.threadId)
                                      }
                                      className="group/thread inline-flex max-w-full cursor-pointer items-center gap-1 rounded-sm text-left font-medium text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                                    >
                                      <span className="truncate">{thread.title}</span>
                                      <ArrowUpRightIcon
                                        aria-hidden
                                        className="size-3 shrink-0 text-muted-foreground opacity-60 transition-opacity group-hover/thread:opacity-100"
                                      />
                                    </button>
                                    {thread.archived ? (
                                      <span className="rounded bg-muted px-1 py-0.5 text-3xs text-muted-foreground">
                                        <T>Archived</T>
                                      </span>
                                    ) : null}
                                    <span className="text-3xs text-muted-foreground tabular-nums">
                                      {gt("{turns, plural, one {# turn} other {# turns}}", {
                                        turns: thread.turns,
                                      })}
                                      {" · "}
                                      {threadTime}
                                    </span>
                                  </div>
                                  <div className="flex flex-wrap items-center gap-1">
                                    {thread.slices.map((slice) => (
                                      <EffortPill
                                        key={`${slice.provider}:${slice.model}:${slice.effort ?? "default"}`}
                                        slice={slice}
                                        showTurns
                                      />
                                    ))}
                                  </div>
                                </div>
                                <div className="flex shrink-0 items-center gap-4 text-right tabular-nums">
                                  <span className="text-foreground">
                                    {thread.costSource === "unpriced" ? (
                                      <span className="text-muted-foreground">
                                        <T>Unpriced</T>
                                      </span>
                                    ) : (
                                      formatUsd(thread.costUsd, locale)
                                    )}
                                  </span>
                                  <span className="min-w-14 text-muted-foreground">
                                    {formatTokens(threadTokens)}
                                  </span>
                                </div>
                              </div>
                            );
                          })}
                          {project.omittedThreadCount > 0 ? (
                            <p className="pt-2 text-2xs text-muted-foreground">
                              {gt(
                                "+{count, plural, one {# smaller thread} other {# smaller threads}} not shown",
                                { count: project.omittedThreadCount },
                              )}
                            </p>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              );
            })
          )}
        </tbody>
      </table>
    </div>
  );
}
