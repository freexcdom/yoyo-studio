import { T, useGT } from "gt-react";
import { memo } from "react";

import {
  formatCompactTurnTokenCount,
  formatTokensPerSecond,
  type TurnTokenBadgeSummary,
} from "~/lib/turnTokenBadge";
import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export interface TurnTokenBadgeProps {
  readonly summary: TurnTokenBadgeSummary;
  readonly className?: string;
}

function formatExactTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  return Math.round(tokens).toLocaleString();
}

function formatServiceTierLabel(tier: string | null, gt: ReturnType<typeof useGT>): string | null {
  if (!tier) return null;
  const normalized = tier.trim().toLowerCase();
  if (normalized.length === 0) return null;
  switch (normalized) {
    case "ultrafast":
      return gt("Ultrafast", { $context: "turn speed tier" });
    case "priority":
    case "fast":
      return gt("Fast", { $context: "turn speed tier" });
    case "default":
    case "standard":
      return gt("Standard", { $context: "turn speed tier" });
    case "flex":
      return gt("Flex", { $context: "turn speed tier" });
    default:
      return tier.trim();
  }
}

export const TurnTokenBadge = memo(function TurnTokenBadge({
  summary,
  className,
}: TurnTokenBadgeProps) {
  const gt = useGT();

  if (summary.totalTokens <= 0) {
    return null;
  }

  const compactTotal = formatCompactTurnTokenCount(summary.totalTokens);
  const speedLabel = !summary.isLive ? formatTokensPerSecond(summary.outputTokensPerSecond) : null;
  const serviceTierLabel = formatServiceTierLabel(summary.serviceTier, gt);
  const cacheHitPercent =
    summary.cacheHitRate !== null ? Math.round(summary.cacheHitRate * 100) : null;
  const showInput = summary.totalInputTokens !== null;
  const showCacheRead =
    summary.cacheReadTokens !== null && (summary.cacheReadTokens > 0 || cacheHitPercent !== null);
  const showCacheWrite = summary.cacheWriteTokens !== null && summary.cacheWriteTokens > 0;
  const showOutput = summary.outputTokens !== null;
  const showReasoning = summary.reasoningTokens !== null && summary.reasoningTokens > 0;
  const hasBreakdownRows =
    showInput || showCacheRead || showCacheWrite || showOutput || showReasoning;
  const hasSpeedSection = speedLabel !== null || serviceTierLabel !== null;
  const hasDetails = hasBreakdownRows || cacheHitPercent !== null || hasSpeedSection;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-testid="turn-token-badge"
            data-run-id={summary.runId}
            data-turn-token-live={summary.isLive ? "true" : "false"}
            data-turn-token-status={summary.usageStatus}
            data-scroll-anchor-ignore
            aria-label={
              speedLabel !== null
                ? gt("Turn token usage: {count} tokens, {speed}", {
                    count: compactTotal,
                    speed: speedLabel,
                  })
                : gt("Turn token usage: {count} tokens", { count: compactTotal })
            }
            onClick={(event) => event.stopPropagation()}
            className={cn(
              "inline-flex min-w-0 shrink cursor-default select-none items-center gap-1 rounded px-1 py-0.5 text-xs leading-tight text-muted-foreground/75 tabular-nums transition-colors duration-150 motion-reduce:transition-none hover:text-muted-foreground focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
              className,
            )}
          />
        }
      >
        <span aria-hidden="true" className="shrink-0 opacity-60">
          ·
        </span>
        <span className="truncate">{gt("{count} tokens", { count: compactTotal })}</span>
        {speedLabel !== null ? (
          <>
            <span aria-hidden="true" className="shrink-0 opacity-60">
              ·
            </span>
            <span data-testid="turn-token-speed" className="shrink-0 tabular-nums">
              {speedLabel}
            </span>
          </>
        ) : null}
      </TooltipTrigger>

      <TooltipPopup
        side="top"
        align="start"
        sideOffset={6}
        data-testid="turn-token-tooltip"
        className="w-56 max-w-68"
      >
        <div className="flex flex-col gap-1.5 py-0.5 text-xs tabular-nums">
          <div
            className={cn(
              "flex items-center justify-between gap-2",
              hasDetails && "border-b border-border/60 pb-1",
            )}
          >
            <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
              <T context="turn token tooltip title">Turn tokens</T>
              {summary.isLive ? (
                <span className="rounded bg-muted px-1 py-px text-2xs font-normal text-muted-foreground">
                  <T context="turn token status">Live</T>
                </span>
              ) : summary.usageStatus === "partial" ? (
                <span className="rounded bg-muted px-1 py-px text-2xs font-normal text-muted-foreground">
                  <T context="turn token status">Partial</T>
                </span>
              ) : null}
            </span>
            <span data-testid="turn-token-total" className="font-medium text-foreground">
              {formatExactTokenCount(summary.totalTokens)}
            </span>
          </div>

          {hasBreakdownRows ? (
            <div className="flex flex-col gap-1">
              {showInput ? (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-muted-foreground">
                    <T context="turn token breakdown">Input</T>
                  </span>
                  <span data-testid="turn-token-input" className="text-foreground">
                    {formatExactTokenCount(summary.totalInputTokens!)}
                  </span>
                </div>
              ) : null}

              {showCacheRead ? (
                <div className="flex items-center justify-between gap-3 ps-2.5 text-2xs">
                  <span className="text-muted-foreground/85">
                    <T context="turn token breakdown">Cache read</T>
                  </span>
                  <span
                    data-testid="turn-token-cache-read"
                    className={
                      summary.cacheReadTokens! > 0 ? "text-success-foreground" : "text-foreground"
                    }
                  >
                    {formatExactTokenCount(summary.cacheReadTokens!)}
                  </span>
                </div>
              ) : null}

              {showCacheWrite ? (
                <div className="flex items-center justify-between gap-3 ps-2.5 text-2xs">
                  <span className="text-muted-foreground/85">
                    <T context="turn token breakdown">Cache write</T>
                  </span>
                  <span data-testid="turn-token-cache-write" className="text-foreground">
                    {formatExactTokenCount(summary.cacheWriteTokens!)}
                  </span>
                </div>
              ) : null}

              {showOutput ? (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-muted-foreground">
                    <T context="turn token breakdown">Output</T>
                  </span>
                  <span data-testid="turn-token-output" className="text-foreground">
                    {formatExactTokenCount(summary.outputTokens!)}
                  </span>
                </div>
              ) : null}

              {showReasoning ? (
                <div className="flex items-center justify-between gap-3 ps-2.5 text-2xs">
                  <span className="text-muted-foreground/85">
                    <T context="turn token breakdown">Reasoning</T>
                  </span>
                  <span data-testid="turn-token-reasoning" className="text-foreground">
                    {formatExactTokenCount(summary.reasoningTokens!)}
                  </span>
                </div>
              ) : null}
            </div>
          ) : null}

          {cacheHitPercent !== null ? (
            <div className="flex items-center justify-between gap-3 border-t border-border/60 pt-1">
              <span className="text-muted-foreground">
                <T context="turn token breakdown">Cache hit</T>
              </span>
              <span
                data-testid="turn-token-cache-hit"
                className={
                  cacheHitPercent > 0 ? "font-medium text-success-foreground" : "text-foreground"
                }
              >
                {`${cacheHitPercent}%`}
              </span>
            </div>
          ) : null}

          {hasSpeedSection ? (
            <div className="flex flex-col gap-1 border-t border-border/60 pt-1">
              {speedLabel !== null ? (
                <>
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-muted-foreground">
                      <T context="turn token breakdown">Effective output speed</T>
                    </span>
                    <span
                      data-testid="turn-token-tooltip-speed"
                      className="font-medium text-foreground"
                    >
                      {speedLabel}
                    </span>
                  </div>
                  <span
                    data-testid="turn-token-speed-note"
                    className="text-2xs leading-snug text-muted-foreground/80"
                  >
                    <T context="turn speed methodology">
                      Output tokens ÷ total turn time (includes thinking & tool wait)
                    </T>
                  </span>
                </>
              ) : null}

              {serviceTierLabel !== null ? (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-muted-foreground">
                    <T context="turn token breakdown">Speed tier</T>
                  </span>
                  <span data-testid="turn-token-service-tier" className="text-foreground">
                    {serviceTierLabel}
                  </span>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
});
