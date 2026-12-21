import { useGT, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  AtSignIcon,
  CrownIcon,
  TrophyIcon,
  UserIcon,
  WorkflowIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import {
  formatRoomRouteBlockedReason,
  formatRoomWorkflowNodeKindLabel,
  resolveRoomMessageRoutePreview,
  type RoomMessageRoutePreview,
  type RoomWorkflowPreviewStep,
} from "~/state/rooms/routePreview";
import type { RoomMember } from "~/state/rooms/types";
import type { RoomWorkflowDefinition } from "~/state/rooms/workflowEngine";

type MessageResolver = ReturnType<typeof useMessages>;
type GtFn = ReturnType<typeof useGT>;

function formatAliases(aliases: readonly string[]): string {
  return aliases.map((alias) => `@${alias}`).join(", ");
}

function formatWorkflowStepCompact(
  step: RoomWorkflowPreviewStep,
  resolve: MessageResolver,
): string {
  const kindLabel = formatRoomWorkflowNodeKindLabel(step.kind, resolve);
  if (step.kind === "human_gate" || step.aliases.length === 0) {
    return kindLabel;
  }
  return `${kindLabel}(${formatAliases(step.aliases)})`;
}

function formatWorkflowChainCompact(
  steps: readonly RoomWorkflowPreviewStep[],
  resolve: MessageResolver,
): string {
  return steps.map((step) => formatWorkflowStepCompact(step, resolve)).join(" → ");
}

function badgeMeta(
  preview: RoomMessageRoutePreview,
  gt: GtFn,
): {
  readonly icon: ReactNode;
  readonly label: string;
  readonly badgeClass: string;
  readonly textClass: string;
} {
  switch (preview.kind) {
    case "race":
      return {
        icon: <TrophyIcon aria-hidden className="size-3 shrink-0" />,
        label:
          preview.racePreset === "flagship"
            ? gt("Flagship Race")
            : preview.racePreset === "standard"
              ? gt("Standard Race")
              : gt("Parallel Race"),
        badgeClass: "border-warning/35 bg-warning/10 text-warning",
        textClass: "text-foreground/85",
      };
    case "workflow":
      return {
        icon: <WorkflowIcon aria-hidden className="size-3 shrink-0" />,
        label: gt("Workflow"),
        badgeClass: "border-primary/35 bg-primary/10 text-primary",
        textClass: "text-foreground/85",
      };
    case "relay":
      return {
        icon: <ArrowRightIcon aria-hidden className="size-3 shrink-0" />,
        label: gt("Relay"),
        badgeClass: "border-success/35 bg-success/10 text-success",
        textClass: "text-success/90",
      };
    case "broadcast":
      return {
        icon: <AtSignIcon aria-hidden className="size-3 shrink-0" />,
        label: gt("Everyone"),
        badgeClass: "border-info/35 bg-info/10 text-info",
        textClass: "text-foreground/85",
      };
    case "mention":
      return {
        icon: <AtSignIcon aria-hidden className="size-3 shrink-0" />,
        label: gt("Mention"),
        badgeClass: "border-border/80 bg-muted/60 text-foreground/85",
        textClass: "text-foreground/85",
      };
    case "default_owner":
      return {
        icon: <CrownIcon aria-hidden className="size-3 shrink-0" />,
        label: gt("Default host"),
        badgeClass: "border-warning/30 bg-warning/8 text-warning",
        textClass: "text-muted-foreground",
      };
    case "sole_member":
      return {
        icon: <UserIcon aria-hidden className="size-3 shrink-0" />,
        label: gt("Only member"),
        badgeClass: "border-border/80 bg-muted/55 text-muted-foreground",
        textClass: "text-muted-foreground",
      };
    case "blocked":
      return {
        icon: <AlertTriangleIcon aria-hidden className="size-3 shrink-0" />,
        label: gt("Blocked"),
        badgeClass: "border-destructive/35 bg-destructive/10 text-destructive",
        textClass: "text-destructive",
      };
  }
}

function inlineSummary(
  preview: RoomMessageRoutePreview,
  gt: GtFn,
  resolve: MessageResolver,
): string {
  switch (preview.kind) {
    case "race": {
      const aliases = formatAliases(preview.targetAliases);
      if (preview.raceModels.length >= 2) {
        return `${aliases} · ${preview.raceModels.join(" vs ")}`;
      }
      return aliases;
    }
    case "workflow": {
      const chain =
        preview.workflowSteps.length > 0
          ? formatWorkflowChainCompact(preview.workflowSteps, resolve)
          : formatAliases(preview.targetAliases);
      if (preview.workflowName && chain) {
        return `${preview.workflowName} · ${chain}`;
      }
      return preview.workflowName || chain || gt("Auto-Workflow");
    }
    case "relay":
      return `${gt("Relay ({count} steps)", { count: preview.steps.length })}: ${preview.steps
        .map((step) => `@${step.alias}`)
        .join(" → ")}`;
    case "broadcast":
      return `${gt("{count} members", { count: preview.targetAliases.length })} · ${formatAliases(preview.targetAliases)}`;
    case "mention":
      return `→ ${preview.targetAliases.map((alias) => `@${alias}`).join(" ")}`;
    case "default_owner":
    case "sole_member":
      return `→ @${preview.targetAliases[0] ?? ""}`;
    case "blocked":
      return formatRoomRouteBlockedReason(preview, resolve);
  }
}

function RouteTooltipBody({ preview }: { readonly preview: RoomMessageRoutePreview }) {
  const gt = useGT();
  const resolve = useMessages();
  switch (preview.kind) {
    case "race":
      return (
        <div className="max-w-xs space-y-1 text-left">
          <div className="font-medium text-foreground">
            {preview.racePreset === "standard"
              ? gt("Standard Race (GPT-6.2-Sol vs Gemini 4 Neon)")
              : preview.racePreset === "flagship"
                ? gt("Flagship Race (GPT-6.3-Astra xhigh vs Gemini 4 Neon xhigh)")
                : gt("Room members parallel race")}
          </div>
          <div className="font-mono text-3xs text-foreground/90">
            {gt("Contestants: {members}", { members: formatAliases(preview.targetAliases) })}
          </div>
          <div className="text-3xs text-muted-foreground">
            {gt(
              "Runs contestants in parallel and opens the Compare board. Overrides Auto-Workflow and relay for this message.",
            )}
          </div>
        </div>
      );
    case "workflow":
      return (
        <div className="max-w-xs space-y-1 text-left">
          <div className="font-medium text-foreground">
            {preview.workflowName || gt("Auto-Workflow")}
          </div>
          {preview.workflowSteps.length > 0 ? (
            <div className="font-mono text-3xs text-foreground/90">
              {formatWorkflowChainCompact(preview.workflowSteps, resolve)}
            </div>
          ) : null}
          {preview.entryNodeKind === "human_gate" ? (
            <div className="text-3xs text-muted-foreground">
              {gt("Starts at an owner sign-off gate before dispatching to agents.")}
            </div>
          ) : (
            <div className="text-3xs text-muted-foreground">
              {gt("First step hands off to {members}.", {
                members: formatAliases(preview.targetAliases),
              })}
            </div>
          )}
          {preview.hasExplicitMentionsInDraft ? (
            <div className="text-3xs text-warning">
              {gt("Auto-Workflow is on; turn it off to route directly to @mentions.")}
            </div>
          ) : null}
          {preview.hasActiveWorkflowRun ? (
            <div className="text-3xs text-muted-foreground">
              {gt("Another workflow is running; sending starts a new run.")}
            </div>
          ) : null}
        </div>
      );
    case "relay":
      return (
        <div className="max-w-xs space-y-1 text-left">
          <div className="font-medium text-foreground">
            {gt("Relay ({count} steps)", { count: preview.steps.length })}
          </div>
          <div className="font-mono text-3xs text-foreground/90">
            {preview.steps.map((step) => `@${step.alias}`).join(" → ")}
          </div>
          <div className="text-3xs text-muted-foreground">
            {gt(
              "Runs one step at a time and passes each reply to the next member. Overrides Auto-Workflow.",
            )}
          </div>
        </div>
      );
    case "broadcast":
      return (
        <div className="max-w-xs space-y-1 text-left">
          <div className="font-medium text-foreground">
            {gt("Broadcast to all ({count})", { count: preview.targetAliases.length })}
          </div>
          <div className="font-mono text-3xs text-foreground/90">
            {formatAliases(preview.targetAliases)}
          </div>
          <div className="text-3xs text-muted-foreground">
            {gt("Every member in this room receives this message in parallel.")}
          </div>
        </div>
      );
    case "mention":
      return (
        <div className="max-w-xs space-y-1 text-left">
          <div className="font-medium text-foreground">{gt("Direct @mention routing")}</div>
          <div className="font-mono text-3xs text-foreground/90">
            {formatAliases(preview.targetAliases)}
          </div>
          <div className="text-3xs text-muted-foreground">
            {gt("Only the explicitly mentioned members receive this message.")}
          </div>
        </div>
      );
    case "default_owner":
      return (
        <div className="max-w-xs space-y-1 text-left">
          <div className="font-medium text-foreground">
            {gt("Default host: @{alias}", { alias: preview.targetAliases[0] ?? "" })}
          </div>
          <div className="text-3xs text-muted-foreground">
            {gt("No @mention detected. Routes automatically to the room's default host.")}
          </div>
        </div>
      );
    case "sole_member":
      return (
        <div className="max-w-xs space-y-1 text-left">
          <div className="font-medium text-foreground">
            {gt("Only member: @{alias}", { alias: preview.targetAliases[0] ?? "" })}
          </div>
          <div className="text-3xs text-muted-foreground">
            {gt("No @mention detected. Routes automatically to the sole member in this room.")}
          </div>
        </div>
      );
    case "blocked":
      return (
        <div className="max-w-xs space-y-1 text-left">
          <div className="font-medium text-destructive">{gt("Cannot send yet")}</div>
          <div className="text-3xs text-foreground/90">
            {formatRoomRouteBlockedReason(preview, resolve)}
          </div>
        </div>
      );
  }
}

export function RoomComposerRoutePreview({
  preview,
}: {
  readonly preview: RoomMessageRoutePreview;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const meta = badgeMeta(preview, gt);
  const summary = inlineSummary(preview, gt, resolve);

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            tabIndex={0}
            data-testid="room-composer-route-preview"
            data-route-kind={preview.kind}
            className="inline-flex max-w-full min-w-0 cursor-default items-center gap-1.5 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 font-sans text-3xs font-medium",
            meta.badgeClass,
          )}
        >
          {meta.icon}
          <span>{meta.label}</span>
        </span>
        <span
          className={cn(
            "min-w-0 truncate text-2xs",
            preview.kind === "blocked" ? "font-sans font-medium" : "font-mono tabular-nums",
            meta.textClass,
          )}
        >
          {summary}
        </span>
      </TooltipTrigger>
      <TooltipPopup side="top" align="start">
        <RouteTooltipBody preview={preview} />
      </TooltipPopup>
    </Tooltip>
  );
}

export function RoomEditorRoutePreview({
  members,
  defaultOwnerKey,
  workflow,
  autoWorkflowEnabled = true,
}: {
  readonly members: readonly Pick<RoomMember, "key" | "alias" | "fallbackTitle">[];
  readonly defaultOwnerKey: string | null;
  readonly workflow?: RoomWorkflowDefinition | undefined;
  readonly autoWorkflowEnabled?: boolean | undefined;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const normalizedMembers = members.map((member) => ({
    key: member.key,
    alias: member.alias.trim() || member.fallbackTitle,
  }));
  const hasWorkflow = workflow !== undefined && workflow.nodes.length > 0;
  const workflowActive = hasWorkflow && autoWorkflowEnabled;
  const preview = resolveRoomMessageRoutePreview({
    text: "",
    members: normalizedMembers,
    defaultOwnerKey,
    workflow,
    autoWorkflowEnabled: workflowActive,
  });
  const fallbackPreview = workflowActive
    ? resolveRoomMessageRoutePreview({
        text: "",
        members: normalizedMembers,
        defaultOwnerKey,
        autoWorkflowEnabled: false,
      })
    : null;
  const meta = badgeMeta(preview, gt);
  const summary = inlineSummary(preview, gt, resolve);

  return (
    <div
      data-testid="room-editor-route-preview"
      data-route-kind={preview.kind}
      className={cn(
        "rounded-lg border px-3 py-2 text-xs",
        preview.kind === "blocked"
          ? "border-destructive/35 bg-destructive/5"
          : "border-border/70 bg-muted/25",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-foreground">{gt("Default route preview")}</span>
        <span className="text-3xs text-muted-foreground">
          {gt("Next message without @mentions")}
        </span>
      </div>
      <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-1.5">
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-3xs font-medium",
            meta.badgeClass,
          )}
        >
          {meta.icon}
          <span>{meta.label}</span>
        </span>
        <span
          className={cn(
            "min-w-0 flex-1 break-words text-2xs",
            preview.kind === "blocked" ? "font-sans font-medium" : "font-mono",
            meta.textClass,
          )}
        >
          {summary}
        </span>
      </div>
      {fallbackPreview && fallbackPreview.kind !== "blocked" ? (
        <p className="mt-1 text-3xs text-muted-foreground">
          {gt("When Auto-Workflow is off: routes to {members}.", {
            members: formatAliases(fallbackPreview.targetAliases),
          })}
        </p>
      ) : fallbackPreview && fallbackPreview.kind === "blocked" && members.length > 0 ? (
        <p className="mt-1 text-3xs text-muted-foreground">
          {gt("When Auto-Workflow is off: {reason}", {
            reason: formatRoomRouteBlockedReason(fallbackPreview, resolve),
          })}
        </p>
      ) : hasWorkflow && !autoWorkflowEnabled ? (
        <p className="mt-1 text-3xs text-muted-foreground">
          {gt(
            "Auto-Workflow ({name}) is currently off. Turn it back on in the composer to resume workflow routing.",
            { name: workflow.name || gt("Auto-Workflow") },
          )}
        </p>
      ) : null}
    </div>
  );
}
