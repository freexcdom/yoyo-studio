import {
  AlertTriangleIcon,
  ArrowRightIcon,
  ArrowUpCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CombineIcon,
  GitBranchIcon,
  PauseIcon,
  PlayIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  SkipForwardIcon,
  SquareIcon,
  StepForwardIcon,
  TrophyIcon,
} from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import type { RoomWorkflowRunState } from "~/state/rooms/workflowEngine";
import { Button } from "../ui/button";
import type { WorkflowHandoffDiagnosis } from "./departmentWorkflowBoard.logic";

export type WorkflowEscalationAction =
  | "opus_rescue"
  | "flagship_race"
  | "codex_max_retry"
  | "manual_takeover";

export interface RoomWorkflowBarProps {
  readonly run: RoomWorkflowRunState;
  readonly handoffIssue?: WorkflowHandoffDiagnosis | null;
  readonly stepByStep?: boolean;
  readonly onToggleStepByStep?: (enabled: boolean) => void;
  readonly onContinueStep?: () => void;
  readonly onRetryCurrentStep?: () => void;
  readonly onOpenWorkflowBoard?: () => void;
  readonly onPause?: () => void;
  readonly onResume?: () => void;
  readonly onSkip?: () => void;
  readonly onCancel?: () => void;
  readonly onApproveHumanGate?: () => void;
  readonly onOpenRaceBoard?: () => void;
  readonly onSynthesizeRace?: () => void;
  readonly onEscalationAction?: (action: WorkflowEscalationAction) => void;
}

export function RoomWorkflowBar({
  run,
  handoffIssue,
  stepByStep: stepByStepProp,
  onToggleStepByStep,
  onContinueStep,
  onRetryCurrentStep,
  onOpenWorkflowBoard,
  onPause,
  onResume,
  onSkip,
  onCancel,
  onApproveHumanGate,
  onOpenRaceBoard,
  onSynthesizeRace,
  onEscalationAction,
}: RoomWorkflowBarProps) {
  const gt = useGT();
  const [briefExpanded, setBriefExpanded] = useState(false);
  const stepByStep = stepByStepProp ?? Boolean(run.stepByStep);

  if (run.status === "cancelled") {
    return null;
  }

  const latestTier1Event = [...run.events]
    .reverse()
    .find((event) => event.kind === "tier1_escalated");
  const currentNode = run.nodes[run.currentNodeIndex] ?? null;
  const isTerminal = run.status === "completed" || run.status === "failed";
  const escalationBrief = run.escalationBrief;

  const statusLabel = (() => {
    switch (run.status) {
      case "running":
        return gt("Running");
      case "paused":
        return gt("Paused");
      case "waiting_race_pick":
        return gt("Race ready");
      case "waiting_human_gate":
        return gt("Owner sign-off");
      case "waiting_step_confirm":
        return gt("Step confirmation");
      case "waiting_escalation":
        return gt("Escalation needed");
      case "completed":
        return gt("Completed");
      case "failed":
        return gt("Failed");
    }
  })();

  return (
    <section
      data-testid="room-workflow-bar"
      data-workflow-status={run.status}
      aria-label={gt("Workflow progress")}
      className="flex flex-col gap-2 rounded-xl border border-border/70 bg-card/85 px-3 py-2 text-xs"
    >
      {/* Top bar: workflow name, status, tier-1 escalation note, playback controls */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="truncate font-semibold text-foreground">{run.workflowName}</span>
          <span
            data-testid="workflow-status-badge"
            className={cn(
              "inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-3xs font-medium",
              run.status === "completed" && "bg-success/14 text-success",
              run.status === "waiting_human_gate" && "bg-success/14 text-success",
              run.status === "waiting_step_confirm" && "bg-info/14 text-info",
              run.status === "running" && "bg-primary/14 text-primary",
              run.status === "paused" && "bg-muted text-muted-foreground",
              run.status === "waiting_race_pick" && "bg-warning/14 text-warning",
              run.status === "waiting_escalation" && "bg-warning/16 text-warning",
              run.status === "failed" && "bg-destructive/14 text-destructive",
            )}
          >
            {statusLabel}
          </span>
          {latestTier1Event ? (
            <span
              data-testid="workflow-tier1-badge"
              className="inline-flex max-w-64 items-center gap-1 truncate rounded-full border border-info/35 bg-info/10 px-2 py-0.5 text-3xs font-medium text-info"
            >
              <ArrowUpCircleIcon aria-hidden className="size-3 shrink-0" />
              <span className="truncate">{latestTier1Event.detail}</span>
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap shrink-0 items-center gap-1">
          {onOpenWorkflowBoard ? (
            <Button
              size="xs"
              variant="ghost"
              data-testid="workflow-open-board"
              onClick={onOpenWorkflowBoard}
            >
              <GitBranchIcon aria-hidden className="size-3" />
              <T>Workflow board</T>
            </Button>
          ) : null}
          {!isTerminal ? (
            <>
              {onToggleStepByStep ? (
                <Button
                  size="xs"
                  variant={stepByStep ? "secondary" : "ghost"}
                  data-testid="workflow-step-by-step-toggle"
                  aria-pressed={stepByStep}
                  onClick={() => onToggleStepByStep(!stepByStep)}
                >
                  <StepForwardIcon aria-hidden className="size-3" />
                  <T>Step-by-step</T>
                </Button>
              ) : null}
              {run.status === "paused" ? (
                onResume ? (
                  <Button
                    size="xs"
                    variant="outline"
                    data-testid="workflow-resume"
                    onClick={onResume}
                  >
                    <PlayIcon aria-hidden className="size-3" />
                    <T>Resume</T>
                  </Button>
                ) : null
              ) : onPause ? (
                <Button size="xs" variant="ghost" data-testid="workflow-pause" onClick={onPause}>
                  <PauseIcon aria-hidden className="size-3" />
                  <T>Pause</T>
                </Button>
              ) : null}
              {onSkip ? (
                <Button size="xs" variant="ghost" data-testid="workflow-skip" onClick={onSkip}>
                  <SkipForwardIcon aria-hidden className="size-3" />
                  <T>Skip step</T>
                </Button>
              ) : null}
              {onCancel ? (
                <Button size="xs" variant="ghost" data-testid="workflow-stop" onClick={onCancel}>
                  <SquareIcon aria-hidden className="size-3" />
                  <T>Stop</T>
                </Button>
              ) : null}
            </>
          ) : null}
        </div>
      </div>

      {/* Step pills */}
      <div data-testid="workflow-steps" className="flex flex-wrap items-center gap-1">
        {run.nodes.map((node, index) => {
          const isCompleted = run.status === "completed" || index < run.currentNodeIndex;
          const isCurrent = run.status !== "completed" && index === run.currentNodeIndex;
          const rejectRound = run.rejectRoundsByNode[node.id] ?? 0;
          const maxRounds = node.maxRejectRounds ?? 3;

          return (
            <div key={node.id} className="inline-flex items-center gap-1">
              <span
                data-workflow-step={node.id}
                data-step-state={isCompleted ? "completed" : isCurrent ? "current" : "pending"}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-2xs",
                  isCurrent
                    ? "border-primary/45 bg-primary/12 font-medium text-foreground"
                    : isCompleted
                      ? "border-success/30 bg-success/8 text-foreground/85"
                      : "border-border/65 bg-muted/30 text-muted-foreground",
                )}
              >
                {isCompleted ? (
                  <CheckIcon aria-hidden className="size-3 shrink-0 text-success" />
                ) : node.kind === "human_gate" ? (
                  <ShieldCheckIcon aria-hidden className="size-3 shrink-0 text-success" />
                ) : node.kind === "race" ? (
                  <TrophyIcon aria-hidden className="size-3 shrink-0 text-warning" />
                ) : node.kind === "review" ? (
                  <RotateCcwIcon aria-hidden className="size-3 shrink-0 text-warning" />
                ) : (
                  <span className="text-3xs font-semibold tabular-nums text-muted-foreground">
                    {index + 1}
                  </span>
                )}
                <span className="max-w-36 truncate">{node.label}</span>
                {rejectRound > 0 ? (
                  <span
                    data-workflow-reject-badge={node.id}
                    className="rounded-full bg-warning/16 px-1.5 py-0.25 text-3xs font-medium text-warning tabular-nums"
                  >
                    {gt("Round {round}/{max}", { round: rejectRound, max: maxRounds })}
                  </span>
                ) : null}
              </span>
              {index < run.nodes.length - 1 ? (
                <ChevronRightIcon
                  aria-hidden
                  className="size-3 shrink-0 text-muted-foreground/50"
                />
              ) : null}
            </div>
          );
        })}
      </div>

      {/* Failed / broken-chain recovery banner */}
      {onRetryCurrentStep &&
      (run.status === "failed" ||
        (handoffIssue?.canRetryCurrentStep &&
          (handoffIssue.kind === "delivery_failed" ||
            handoffIssue.kind === "broken_chain" ||
            handoffIssue.kind === "failed"))) ? (
        <div
          data-testid="workflow-broken-chain-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/35 bg-destructive/10 px-2.5 py-2"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
            <AlertTriangleIcon aria-hidden className="size-4 shrink-0 text-destructive" />
            <span>
              {handoffIssue?.reason ??
                gt(
                  "Workflow stopped at this step. Resume from here without re-running finished stages.",
                )}
            </span>
          </span>
          <Button
            size="xs"
            variant="default"
            data-testid="workflow-retry-current-step"
            onClick={onRetryCurrentStep}
          >
            <RefreshCwIcon aria-hidden className="size-3" />
            <T>Resume from this step</T>
          </Button>
        </div>
      ) : null}

      {/* Waiting for step-by-step confirmation banner */}
      {run.status === "waiting_step_confirm" ? (
        <div
          data-testid="workflow-step-confirm-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-info/35 bg-info/10 px-2.5 py-2"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
            <StepForwardIcon aria-hidden className="size-4 shrink-0 text-info" />
            <span>
              {run.pendingStepAdvance?.isRejectRetry ? (
                <T>
                  Paused after review rejection. Next step:{" "}
                  <Var>{run.pendingStepAdvance.nextNodeLabel}</Var>
                </T>
              ) : run.pendingStepAdvance ? (
                <T>
                  Step finished. Ready for next step:{" "}
                  <Var>{run.pendingStepAdvance.nextNodeLabel}</Var>
                </T>
              ) : (
                <T>Step finished. Confirm to continue to the next step.</T>
              )}
            </span>
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {onToggleStepByStep ? (
              <Button
                size="xs"
                variant="ghost"
                data-testid="workflow-disable-step-and-run"
                onClick={() => onToggleStepByStep(false)}
              >
                <PlayIcon aria-hidden className="size-3" />
                <T>Auto-run remaining</T>
              </Button>
            ) : null}
            {onContinueStep ? (
              <Button
                size="xs"
                variant="default"
                data-testid="workflow-continue-step"
                onClick={onContinueStep}
              >
                <ArrowRightIcon aria-hidden className="size-3.5" />
                <T>Continue next step</T>
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Waiting for race pick banner */}
      {run.status === "waiting_race_pick" ? (
        <div
          data-testid="workflow-race-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/35 bg-warning/8 px-2.5 py-2"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5 text-xs text-foreground">
            <TrophyIcon aria-hidden className="size-3.5 shrink-0 text-warning" />
            <span>
              <T>
                Race proposals are ready. Pick a winner on the Compare board or synthesize both.
              </T>
            </span>
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {onOpenRaceBoard ? (
              <Button
                size="xs"
                variant="outline"
                data-testid="workflow-open-race"
                onClick={onOpenRaceBoard}
              >
                <TrophyIcon aria-hidden className="size-3" />
                <T>Open Compare board</T>
              </Button>
            ) : null}
            {onSynthesizeRace ? (
              <Button
                size="xs"
                variant="default"
                data-testid="workflow-synthesize-race"
                onClick={onSynthesizeRace}
              >
                <CombineIcon aria-hidden className="size-3" />
                <T>Synthesize both proposals</T>
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Waiting for human gate banner */}
      {run.status === "waiting_human_gate" ? (
        <div
          data-testid="workflow-human-gate-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-success/40 bg-success/10 px-2.5 py-2"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
            <ShieldCheckIcon aria-hidden className="size-4 shrink-0 text-success" />
            <span>
              {currentNode ? (
                <T>
                  Owner sign-off required: <Var>{currentNode.label}</Var>
                </T>
              ) : (
                <T>Owner sign-off required before continuing.</T>
              )}
            </span>
          </span>
          {onApproveHumanGate ? (
            <Button
              size="xs"
              variant="default"
              data-testid="workflow-approve-gate"
              onClick={onApproveHumanGate}
            >
              <CheckIcon aria-hidden className="size-3.5" />
              <T>Approve & continue</T>
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* Waiting for escalation rescue banner (Round 3 circuit breaker) */}
      {run.status === "waiting_escalation" ? (
        <div
          data-testid="workflow-escalation-banner"
          className="flex flex-col gap-2 rounded-lg border border-warning/40 bg-warning/10 p-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
              <AlertTriangleIcon aria-hidden className="size-4 shrink-0 text-warning" />
              <span>
                {escalationBrief ? (
                  gt("Stalled at review round {round}/{max}: choose a rescue action", {
                    round: escalationBrief.rejectRound,
                    max: escalationBrief.maxRejectRounds,
                  })
                ) : (
                  <T>Review loop reached limit: choose a rescue action</T>
                )}
              </span>
            </span>

            {escalationBrief?.compressedBrief ? (
              <Button
                size="xs"
                variant="ghost"
                data-testid="workflow-toggle-brief"
                aria-expanded={briefExpanded}
                onClick={() => setBriefExpanded((prev) => !prev)}
              >
                <ChevronDownIcon
                  aria-hidden
                  className={cn("size-3 transition-transform", briefExpanded && "rotate-180")}
                />
                {briefExpanded ? <T>Hide compressed brief</T> : <T>View compressed brief</T>}
              </Button>
            ) : null}
          </div>

          {briefExpanded && escalationBrief?.compressedBrief ? (
            <pre
              data-testid="workflow-compressed-brief"
              className="max-h-44 overflow-auto rounded-md border border-border/65 bg-background/85 p-2 font-mono text-2xs leading-relaxed whitespace-pre-wrap text-foreground/90"
            >
              {escalationBrief.compressedBrief}
            </pre>
          ) : null}

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="xs"
              variant="default"
              data-testid="workflow-escalation-opus_rescue"
              onClick={() => onEscalationAction?.("opus_rescue")}
            >
              <T>Rescue with Opus 5.5 (short brief)</T>
            </Button>
            <Button
              size="xs"
              variant="outline"
              data-testid="workflow-escalation-flagship_race"
              onClick={() => onEscalationAction?.("flagship_race")}
            >
              <T>Run Flagship Race (GPT-6.3-Astra vs Neon)</T>
            </Button>
            <Button
              size="xs"
              variant="outline"
              data-testid="workflow-escalation-codex_max_retry"
              onClick={() => onEscalationAction?.("codex_max_retry")}
            >
              <T>Retry with Codex max</T>
            </Button>
            <Button
              size="xs"
              variant="ghost"
              data-testid="workflow-escalation-manual_takeover"
              onClick={() => onEscalationAction?.("manual_takeover")}
            >
              <T>Take over manually</T>
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
