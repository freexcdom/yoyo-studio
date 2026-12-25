import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  ClockIcon,
  CoinsIcon,
  GaugeIcon,
  LayersIcon,
  ZapIcon,
} from "lucide-react";
import { useState } from "react";

import {
  formatCompactTokenCount,
  formatSessionDuration,
  formatUsdAmount,
  resolveLiveSessionDurationMs,
  type ThreadSessionStats,
} from "~/lib/sessionStats";
import { formatTokensPerSecond } from "~/lib/turnTokenBadge";
import { tickTextContent } from "~/lib/tickTextContent";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Separator } from "../ui/separator";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export interface SessionStatsPopoverProps {
  readonly stats: ThreadSessionStats;
  readonly onOpenUsage?: () => void;
  readonly className?: string;
}

export function SessionStatsPopover({ stats, onOpenUsage, className }: SessionStatsPopoverProps) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);

  if (!stats.hasUsageData) {
    return null;
  }

  const cacheHitPercent = stats.cacheHitRate !== null ? Math.round(stats.cacheHitRate * 100) : null;
  const averageSpeedLabel =
    stats.speedSampleTurns > 0 ? formatTokensPerSecond(stats.averageOutputTokensPerSecond) : null;
  const hasSavingsUsd =
    stats.estimatedCacheSavingsUsd !== null && stats.estimatedCacheSavingsUsd > 0;
  const durationTickRef = tickTextContent(
    (now) => formatSessionDuration(resolveLiveSessionDurationMs(stats, now), messages),
    stats.isRunning,
  );

  const handleOpenUsage = () => {
    setOpen(false);
    if (onOpenUsage) {
      onOpenUsage();
      return;
    }
    void navigate({ to: "/usage" });
  };

  const savingsDisplay =
    stats.estimatedCacheSavingsUsd !== null
      ? formatUsdAmount(stats.estimatedCacheSavingsUsd)
      : stats.pricingStatus === "unavailable"
        ? gt("Unavailable", { $context: "pricing unavailable for current model" })
        : "-";

  const totalCostDisplay =
    stats.estimatedCostUsd !== null
      ? formatUsdAmount(stats.estimatedCostUsd)
      : stats.pricingStatus === "unavailable"
        ? gt("Unavailable", { $context: "pricing unavailable for current model" })
        : "-";

  const trigger = (
    <PopoverTrigger
      render={
        <button
          type="button"
          data-session-stats-trigger="true"
          data-session-running={stats.isRunning ? "true" : "false"}
          aria-label={gt("Session duration and cache savings")}
          className={cn(
            "inline-flex h-7 max-w-44 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-popup-open:bg-accent data-popup-open:text-foreground",
            className,
          )}
        />
      }
    >
      {stats.isRunning ? (
        <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-success" />
      ) : (
        <ClockIcon aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
      )}
      <span
        ref={durationTickRef}
        data-session-stats-duration="true"
        className="shrink-0 tabular-nums"
      />
      {hasSavingsUsd ? (
        <span
          data-session-stats-savings-chip="true"
          className="hidden shrink-0 items-center gap-0.5 rounded bg-success/10 px-1 py-0.5 text-success-foreground tabular-nums sm:inline-flex"
        >
          <span>
            {gt("Saved {amount}", { amount: formatUsdAmount(stats.estimatedCacheSavingsUsd!) })}
          </span>
        </span>
      ) : cacheHitPercent !== null && cacheHitPercent > 0 ? (
        <span
          data-session-stats-cache-chip="true"
          className="hidden shrink-0 rounded bg-muted px-1 py-0.5 text-muted-foreground tabular-nums sm:inline-flex"
        >
          {gt("{percent}% cache", { percent: cacheHitPercent })}
        </span>
      ) : null}
    </PopoverTrigger>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger render={trigger} />
        <TooltipPopup side="top" align="start">
          <T>Session duration & cache savings</T>
        </TooltipPopup>
      </Tooltip>

      <PopoverPopup
        side="top"
        align="start"
        sideOffset={8}
        width="md"
        padding="compact"
        data-session-stats-popover="true"
      >
        <div className="flex flex-col gap-3 py-1 text-xs">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <ZapIcon aria-hidden="true" className="size-3.5 text-primary" />
              <span>
                <T>Session efficiency</T>
              </span>
            </div>
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-muted-foreground tabular-nums">
              {gt("{count, plural, one {{count} turn} other {{count} turns}}", {
                count: stats.turnCount,
              })}
            </span>
          </div>

          <div className="grid grid-cols-3 gap-1.5">
            <div className="flex flex-col gap-0.5 rounded-md border border-border/70 bg-muted/40 p-2">
              <span className="text-muted-foreground">
                <T>Elapsed</T>
              </span>
              <span
                ref={tickTextContent(
                  (now) =>
                    formatSessionDuration(resolveLiveSessionDurationMs(stats, now), messages),
                  stats.isRunning && open,
                )}
                data-session-stats-popover-duration="true"
                className="font-medium text-sm text-foreground tabular-nums"
              />
              <span className="text-muted-foreground/80">
                {stats.isRunning ? (
                  <T context="session run status">Running</T>
                ) : (
                  <T context="session run status">Settled</T>
                )}
              </span>
            </div>

            <div className="flex flex-col gap-0.5 rounded-md border border-border/70 bg-muted/40 p-2">
              <span className="text-muted-foreground">
                <T>Cache hit</T>
              </span>
              <span
                data-session-stats-cache-rate="true"
                className="font-medium text-sm text-foreground tabular-nums"
              >
                {cacheHitPercent !== null ? `${cacheHitPercent}%` : "-"}
              </span>
              <div className="mt-0.5 h-1 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-success"
                  style={{ width: `${cacheHitPercent ?? 0}%` }}
                />
              </div>
            </div>

            <div className="flex flex-col gap-0.5 rounded-md border border-border/70 bg-muted/40 p-2">
              <span className="text-muted-foreground">
                <T>Cache saved</T>
              </span>
              <span
                data-session-stats-savings-value="true"
                className={cn(
                  "truncate font-medium text-sm tabular-nums",
                  hasSavingsUsd ? "text-success-foreground" : "text-foreground",
                )}
              >
                {savingsDisplay}
              </span>
              <span className="truncate text-muted-foreground/80">
                {stats.pricingStatus === "partial" ? (
                  <T>Partial rate</T>
                ) : stats.pricingStatus === "unavailable" ? (
                  <T>No price table</T>
                ) : (
                  <T>Est. saved</T>
                )}
              </span>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-background/60 px-2.5 py-1.5">
            <span className="inline-flex items-center gap-1.5 text-muted-foreground">
              <CoinsIcon aria-hidden="true" className="size-3.5" />
              <span>
                <T>Estimated session cost</T>
              </span>
            </span>
            <span
              data-session-stats-cost-value="true"
              className="font-medium text-foreground tabular-nums"
            >
              {totalCostDisplay}
            </span>
          </div>

          {averageSpeedLabel !== null ? (
            <div
              data-session-stats-speed-row="true"
              className="flex flex-col gap-0.5 rounded-md border border-border/60 bg-background/60 px-2.5 py-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                  <GaugeIcon aria-hidden="true" className="size-3.5" />
                  <span>
                    <T>Average output speed</T>
                  </span>
                </span>
                <span
                  data-session-stats-speed-value="true"
                  className="font-medium text-foreground tabular-nums"
                >
                  {averageSpeedLabel}
                </span>
              </div>
              <span
                data-session-stats-speed-note="true"
                className="text-2xs text-muted-foreground/80"
              >
                {gt(
                  "Based on {count, plural, one {{count} completed turn} other {{count} completed turns}} · includes thinking & tool wait",
                  { count: stats.speedSampleTurns },
                )}
              </span>
            </div>
          ) : null}

          {stats.unpricedModels.length > 0 ? (
            <div
              data-session-stats-unpriced-note="true"
              className="rounded-md border border-warning/30 bg-warning/10 px-2.5 py-1.5 text-warning-foreground"
            >
              {gt("Pricing unavailable for: {models}", {
                models: stats.unpricedModels.join(", "),
              })}
            </div>
          ) : null}

          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-1.5 font-medium text-muted-foreground">
              <LayersIcon aria-hidden="true" className="size-3" />
              <span>
                <T>Token breakdown</T>
              </span>
            </div>
            <div className="grid grid-cols-2 gap-x-4 gap-y-1 rounded-md border border-border/60 bg-muted/25 px-2.5 py-2 tabular-nums">
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">
                  <T>Uncached in</T>
                </span>
                <span className="text-foreground">
                  {formatCompactTokenCount(stats.uncachedInputTokens)}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">
                  <T>Cache read</T>
                </span>
                <span className="text-success-foreground">
                  {formatCompactTokenCount(stats.cacheReadTokens)}
                </span>
              </div>
              {stats.cacheWriteTokens > 0 ? (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">
                    <T>Cache write</T>
                  </span>
                  <span className="text-foreground">
                    {formatCompactTokenCount(stats.cacheWriteTokens)}
                  </span>
                </div>
              ) : null}
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">
                  <T>Output</T>
                </span>
                <span className="text-foreground">
                  {formatCompactTokenCount(stats.outputTokens)}
                </span>
              </div>
              {stats.reasoningTokens > 0 ? (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">
                    <T>Reasoning</T>
                  </span>
                  <span className="text-foreground">
                    {formatCompactTokenCount(stats.reasoningTokens)}
                  </span>
                </div>
              ) : null}
              <div className="flex items-center justify-between gap-2 font-medium">
                <span className="text-muted-foreground">
                  <T>Total</T>
                </span>
                <span className="text-foreground">
                  {formatCompactTokenCount(stats.totalTokens)}
                </span>
              </div>
            </div>
          </div>

          {stats.models.length > 0 ? (
            <div className="flex flex-col gap-1">
              <span className="font-medium text-muted-foreground">
                <T>By model</T>
              </span>
              <div className="flex max-h-28 flex-col gap-1 overflow-y-auto">
                {stats.models.map((entry) => {
                  const modelCachePct =
                    entry.cacheHitRate !== null ? Math.round(entry.cacheHitRate * 100) : null;
                  return (
                    <div
                      key={entry.model}
                      data-session-stats-model={entry.model}
                      className="flex items-center justify-between gap-2 rounded border border-border/50 bg-background/60 px-2 py-1"
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="min-w-0 truncate font-medium text-foreground">
                          {entry.model}
                        </span>
                        {entry.efforts && entry.efforts.length > 0 ? (
                          <span
                            data-session-stats-model-efforts={entry.efforts.join(",")}
                            className="shrink-0 rounded bg-muted px-1 py-0.5 text-3xs font-medium text-muted-foreground"
                          >
                            {entry.efforts.join(" / ")}
                          </span>
                        ) : null}
                      </span>
                      <span className="flex shrink-0 items-center gap-2 tabular-nums text-muted-foreground">
                        <span>{formatCompactTokenCount(entry.totalTokens)}</span>
                        {modelCachePct !== null ? <span>{modelCachePct}%</span> : null}
                        <span className="text-foreground">
                          {entry.priced && entry.estimatedCacheSavingsUsd !== null
                            ? entry.estimatedCacheSavingsUsd > 0
                              ? gt("-{amount}", {
                                  amount: formatUsdAmount(entry.estimatedCacheSavingsUsd),
                                })
                              : "-"
                            : gt("No rate")}
                        </span>
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          <Separator />

          <div className="flex items-center justify-end">
            <Button
              size="xs"
              variant="outline"
              data-session-stats-open-usage="true"
              onClick={handleOpenUsage}
            >
              <span>
                <T>Open Usage Dashboard</T>
              </span>
              <ArrowUpRightIcon aria-hidden="true" />
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
