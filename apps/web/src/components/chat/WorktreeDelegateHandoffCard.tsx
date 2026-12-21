import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import type { OrchestrationV2RemoteTaskChild, OrchestrationV2TurnItem } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  GitBranchIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import type { useSideThreadTrigger } from "~/hooks/useSideThreadTrigger";
import { cn } from "~/lib/utils";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { AgentElapsed } from "./AgentElapsed";
import {
  derivePendingDecisionItems,
  extractWorktreeLabel,
  truncateDelegateSummary,
  type DelegateHandoffBrief,
  type WorktreeHandoffChildShell,
} from "./worktreeDelegateHandoff";

const MAX_DISPLAY_DECISIONS = 3;

export interface WorktreeDelegateHandoffCardProps {
  readonly avatar: ReactNode;
  readonly title: string;
  readonly status: OrchestrationV2TurnItem["status"] | null;
  readonly liveStatus: OrchestrationV2TurnItem["status"];
  readonly statusLabel: string;
  readonly settled: boolean;
  readonly result: string | undefined;
  readonly progress: string | undefined;
  readonly brief: DelegateHandoffBrief;
  readonly childShell: WorktreeHandoffChildShell | null;
  readonly remote?: OrchestrationV2RemoteTaskChild | undefined;
  readonly timing: Parameters<typeof AgentElapsed>[0]["agent"];
  readonly eventTimestamp?: string | undefined;
  readonly open: ((intent: SideThreadOpenIntent) => void) | null;
  readonly panel: boolean;
  readonly trigger: ReturnType<typeof useSideThreadTrigger>;
}

function mergeDecisionLabels(
  liveLabels: readonly string[],
  parsedLabels: readonly string[],
): readonly string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const label of [...liveLabels, ...parsedLabels]) {
    const trimmed = label.trim();
    if (trimmed.length === 0) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(trimmed);
    if (merged.length >= MAX_DISPLAY_DECISIONS) break;
  }
  return merged;
}

export function WorktreeDelegateHandoffCard(props: WorktreeDelegateHandoffCardProps) {
  const gt = useGT();
  const m = useMessages();
  const [detailsExpanded, setDetailsExpanded] = useState(false);

  const effectiveStatus = props.status ?? props.liveStatus;
  const failed = effectiveStatus === "failed";
  const isActive =
    effectiveStatus === "pending" || effectiveStatus === "running" || effectiveStatus === "waiting";

  const liveDecisions = derivePendingDecisionItems(props.childShell, m);
  const decisionLabels = mergeDecisionLabels(
    liveDecisions.map((item) => item.label),
    props.brief.decisions,
  );
  const hasDecisions = decisionLabels.length > 0;
  const needsDecisionBadge = hasDecisions && !failed;

  const badgeVariant = needsDecisionBadge
    ? "warning"
    : failed
      ? "error"
      : effectiveStatus === "completed"
        ? "success"
        : isActive
          ? "info"
          : "secondary";
  const badgeLabel = needsDecisionBadge ? gt("Needs decision") : props.statusLabel;

  const worktreeLabel = extractWorktreeLabel(
    props.childShell?.branch,
    props.childShell?.worktreePath,
  );
  const pullRequest =
    props.childShell?.linkedPullRequest ?? props.childShell?.branchPullRequest ?? null;
  const hasMetadata = worktreeLabel !== null || pullRequest !== null;

  const lastError = props.childShell?.lastError?.trim() || null;
  const truncatedLastError = lastError !== null ? truncateDelegateSummary(lastError) : null;
  const lastErrorWasTruncated =
    lastError !== null &&
    truncatedLastError !== null &&
    (truncatedLastError.length < lastError.length || lastError.includes("\n"));

  // Prefer this task's own result/summary over the shared child shell's lastError so historical
  // tasks on a reused child thread never display a later task's failure message.
  const summaryText = failed
    ? props.brief.summary || truncatedLastError || props.progress || props.statusLabel
    : !props.settled
      ? props.progress || props.brief.summary || props.statusLabel
      : props.brief.summary || props.progress || props.statusLabel;

  const PullRequestIcon = PullRequestGlyph.pullRequest;
  const fullReportText = props.result || (failed ? lastError : null) || null;
  const visibleDecisionSet = new Set(decisionLabels);
  const hasHiddenParsedContent =
    (props.brief.summary !== null && summaryText !== props.brief.summary) ||
    props.brief.decisions.some((decision) => !visibleDecisionSet.has(decision));
  const canExpandDetails =
    fullReportText !== null &&
    (props.brief.hasExpandableDetails ||
      hasHiddenParsedContent ||
      (failed && !props.result && lastErrorWasTruncated));

  return (
    <section
      data-v2-item-type="subagent"
      data-testid="worktree-delegate-handoff-card"
      aria-description={badgeLabel}
      className={cn(
        "w-full min-w-0 rounded-lg border px-3 py-2.5 text-left transition-colors",
        needsDecisionBadge
          ? "border-warning/40 bg-warning/5 dark:bg-warning/8"
          : failed
            ? "border-destructive/35 bg-destructive/5 dark:bg-destructive/8"
            : "border-border/70 bg-card/60",
      )}
    >
      {/* Top header bar */}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {props.avatar}
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="min-w-0 truncate text-xs font-medium text-foreground">
              {props.title}
            </span>
            {props.remote !== undefined ? (
              <span className="shrink-0 text-2xs text-muted-foreground">
                {gt("on {environment}", { environment: props.remote.label })}
              </span>
            ) : null}
            <Badge variant={badgeVariant} size="sm" data-testid="worktree-handoff-status">
              {badgeLabel}
            </Badge>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span className="text-2xs text-muted-foreground tabular-nums">
            {props.eventTimestamp ? props.eventTimestamp : <AgentElapsed agent={props.timing} />}
          </span>
          {props.open !== null ? (
            <Button
              size="xs"
              variant={needsDecisionBadge ? "warning-outline" : "outline"}
              data-testid="worktree-handoff-open-thread"
              aria-label={gt("Open {title}", { title: props.title })}
              {...props.trigger(props.open, { panel: props.panel })}
            >
              {hasDecisions ? <T>Review &amp; decide</T> : <T>Open thread</T>}
              <ChevronRightIcon aria-hidden />
            </Button>
          ) : null}
        </div>
      </div>

      {/* Worktree / PR metadata strip */}
      {hasMetadata ? (
        <div
          data-testid="worktree-handoff-meta"
          className="mt-1.5 flex flex-wrap items-center gap-1.5"
        >
          {worktreeLabel !== null ? (
            <Tooltip>
              <TooltipTrigger
                delay={250}
                render={
                  <Badge variant="outline" size="sm" data-testid="worktree-handoff-branch">
                    <GitBranchIcon aria-hidden />
                    <span className="max-w-56 truncate font-mono">{worktreeLabel}</span>
                  </Badge>
                }
              />
              <TooltipPopup>{props.childShell?.worktreePath ?? worktreeLabel}</TooltipPopup>
            </Tooltip>
          ) : null}
          {pullRequest !== null ? (
            <Tooltip>
              <TooltipTrigger
                delay={250}
                render={
                  <Badge variant="secondary" size="sm" data-testid="worktree-handoff-pr">
                    <PullRequestIcon aria-hidden />
                    <span>{gt("PR #{number}", { number: pullRequest.number })}</span>
                  </Badge>
                }
              />
              <TooltipPopup>{`${pullRequest.repository}#${pullRequest.number}`}</TooltipPopup>
            </Tooltip>
          ) : null}
        </div>
      ) : null}

      {/* Highlighted pending decisions block */}
      {hasDecisions ? (
        <div
          data-testid="worktree-handoff-decisions"
          className="mt-2 rounded-md border border-warning/35 bg-warning/10 px-2.5 py-2 dark:bg-warning/15"
        >
          <div className="flex items-center gap-1.5 text-2xs font-semibold text-warning-foreground">
            <AlertTriangleIcon aria-hidden className="size-3.5 shrink-0 text-warning" />
            <span>
              <T>Decisions needed</T>
            </span>
          </div>
          <ul className="mt-1 space-y-1 text-xs leading-relaxed text-foreground">
            {decisionLabels.map((label) => (
              <li key={label} className="flex items-start gap-1.5">
                <span
                  aria-hidden
                  className="mt-1.5 size-1 shrink-0 rounded-full bg-warning-foreground/75"
                />
                <span className="min-w-0 break-words">{label}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* Summary & collapsible full report */}
      <p
        data-testid="worktree-handoff-summary"
        className={cn(
          "mt-1.5 text-xs leading-relaxed break-words",
          failed ? "text-destructive" : "text-muted-foreground",
        )}
      >
        {summaryText}
      </p>

      {canExpandDetails ? (
        <div className="mt-1.5">
          <Button
            size="micro"
            variant="ghost-muted"
            data-testid="worktree-handoff-toggle-details"
            aria-expanded={detailsExpanded}
            onClick={() => setDetailsExpanded((value) => !value)}
          >
            {detailsExpanded ? <ChevronUpIcon aria-hidden /> : <ChevronDownIcon aria-hidden />}
            {detailsExpanded ? <T>Hide details</T> : <T>Show full report</T>}
          </Button>
          {detailsExpanded ? (
            <div
              data-testid="worktree-handoff-details"
              className="mt-1.5 max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-border/60 bg-background/75 px-2.5 py-2 font-mono text-2xs leading-relaxed text-foreground/90"
            >
              {fullReportText}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
