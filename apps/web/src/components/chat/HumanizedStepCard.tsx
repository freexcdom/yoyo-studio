import { useGT } from "gt-react";
import {
  AlignLeftIcon,
  BotIcon,
  BrainIcon,
  CheckIcon,
  DownloadIcon,
  FilePenIcon,
  FileTextIcon,
  FlaskConicalIcon,
  GitBranchIcon,
  GitCommitHorizontalIcon,
  GlobeIcon,
  ListChecksIcon,
  MonitorIcon,
  PackageIcon,
  PlayIcon,
  SearchIcon,
  ShieldCheckIcon,
  SmartphoneIcon,
  TerminalIcon,
  Trash2Icon,
  WifiIcon,
  WrenchIcon,
  XIcon,
} from "lucide-react";

import type { HumanizedStepIconKey, HumanizedToolStep } from "../../lib/commandHumanizer";
import { cn } from "../../lib/utils";

export function HumanizedStepIcon({
  iconKey,
  className,
}: {
  readonly iconKey: HumanizedStepIconKey;
  readonly className?: string;
}) {
  const iconClass = cn("block size-3.5 shrink-0", className);
  switch (iconKey) {
    case "flask":
      return <FlaskConicalIcon aria-hidden className={iconClass} />;
    case "shield-check":
      return <ShieldCheckIcon aria-hidden className={iconClass} />;
    case "list-checks":
      return <ListChecksIcon aria-hidden className={iconClass} />;
    case "align-left":
      return <AlignLeftIcon aria-hidden className={iconClass} />;
    case "package":
      return <PackageIcon aria-hidden className={iconClass} />;
    case "download":
      return <DownloadIcon aria-hidden className={iconClass} />;
    case "git-branch":
      return <GitBranchIcon aria-hidden className={iconClass} />;
    case "git-commit":
      return <GitCommitHorizontalIcon aria-hidden className={iconClass} />;
    case "search":
      return <SearchIcon aria-hidden className={iconClass} />;
    case "globe":
      return <GlobeIcon aria-hidden className={iconClass} />;
    case "file-text":
      return <FileTextIcon aria-hidden className={iconClass} />;
    case "file-pen":
      return <FilePenIcon aria-hidden className={iconClass} />;
    case "trash":
      return <Trash2Icon aria-hidden className={iconClass} />;
    case "play":
      return <PlayIcon aria-hidden className={iconClass} />;
    case "wifi":
      return <WifiIcon aria-hidden className={iconClass} />;
    case "monitor":
      return <MonitorIcon aria-hidden className={iconClass} />;
    case "smartphone":
      return <SmartphoneIcon aria-hidden className={iconClass} />;
    case "bot":
      return <BotIcon aria-hidden className={iconClass} />;
    case "brain":
      return <BrainIcon aria-hidden className={iconClass} />;
    case "terminal":
      return <TerminalIcon aria-hidden className={iconClass} />;
    case "wrench":
      return <WrenchIcon aria-hidden className={iconClass} />;
  }
}

function HumanizedStepStatusDot({ status }: { readonly status: HumanizedToolStep["status"] }) {
  const gt = useGT();
  if (status === "failed") {
    return (
      <span
        data-step-status="failed"
        role="img"
        aria-label={gt("Failed")}
        className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-full bg-destructive/15 text-destructive"
      >
        <XIcon aria-hidden className="size-2.5 stroke-2" />
      </span>
    );
  }
  if (status === "running") {
    return (
      <span
        data-step-status="running"
        role="img"
        aria-label={gt("Running")}
        className="inline-flex size-2 shrink-0 rounded-full bg-info"
      />
    );
  }
  if (status === "stopped") {
    return (
      <span
        data-step-status="stopped"
        role="img"
        aria-label={gt("Stopped")}
        className="inline-flex size-2 shrink-0 rounded-full bg-muted-foreground/50"
      />
    );
  }
  return (
    <span
      data-step-status="completed"
      role="img"
      aria-label={gt("Completed")}
      className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-full bg-success/15 text-success"
    >
      <CheckIcon aria-hidden className="size-2.5 stroke-2" />
    </span>
  );
}

/**
 * Compact, single-line humanized step summary rendered inside WorkLogRow so raw commands
 * and outputs stay collapsed until the user expands them.
 */
export function HumanizedStepInlineLabel({
  step,
  headingClassName,
}: {
  readonly step: HumanizedToolStep;
  readonly headingClassName?: string;
}) {
  return (
    <div
      data-testid="humanized-step-card"
      data-step-category={step.category}
      data-step-status={step.status}
      className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-sm leading-relaxed"
    >
      <HumanizedStepStatusDot status={step.status} />
      <span
        data-testid="humanized-step-title"
        className={cn(
          "min-w-0 truncate font-medium",
          step.status === "failed"
            ? "text-destructive"
            : step.status === "running"
              ? "text-foreground"
              : (headingClassName ?? "text-foreground/85"),
        )}
      >
        {step.title}
      </span>
      {step.subtitle && step.subtitle !== step.title ? (
        <span
          data-testid="humanized-step-subtitle"
          className="hidden min-w-0 shrink truncate font-mono text-2xs text-muted-foreground sm:inline"
        >
          {step.subtitle}
        </span>
      ) : null}
    </div>
  );
}

export function HumanizedStepTrailingBadges({ step }: { readonly step: HumanizedToolStep }) {
  if (!step.outputSummary && !step.formattedDuration) {
    return null;
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5">
      {step.outputSummary ? (
        <span
          data-testid="humanized-step-output-count"
          className="inline-flex items-center rounded-full border border-border/60 bg-muted/45 px-1.5 py-0.25 text-3xs font-medium text-muted-foreground tabular-nums"
        >
          {step.outputSummary}
        </span>
      ) : null}
      {step.formattedDuration ? (
        <span
          data-testid="humanized-step-duration"
          className="font-mono text-3xs text-muted-foreground/80 tabular-nums"
        >
          {step.formattedDuration}
        </span>
      ) : null}
    </span>
  );
}
