import type {
  ScopedThreadRef,
  WorkflowGraphCrossModelConflict,
  WorkflowGraphEdge,
  WorkflowGraphEdgeKind,
  WorkflowGraphNode,
  WorkflowGraphRoleKind,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import {
  BookOpenIcon,
  ExternalLinkIcon,
  PauseIcon,
  PlayIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  Trash2Icon,
  UserPlusIcon,
  XIcon,
} from "lucide-react";

import { cn } from "~/lib/utils";
import type { RoomMember } from "~/state/rooms/types";
import type { RoomWorkflowRunState } from "~/state/rooms/workflowEngine";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import type { SelectableModelOption } from "./departmentWorkflowBoard.logic";
import type { WorkflowNodeRuntimeStatus } from "./workflowGraphCanvas.logic";

const UNBOUND_MEMBER_VALUE = "__unbound__";
const CURRENT_MODEL_FALLBACK_VALUE = "__current_model__";
const DEFAULT_EFFORT_VALUE = "__default_effort__";
const DEFAULT_SERVICE_TIER_VALUE = "__default_tier__";

export interface WorkflowNodeInspectorProps {
  readonly selectedNode: WorkflowGraphNode | null;
  readonly selectedEdge: WorkflowGraphEdge | null;
  readonly allNodes: readonly WorkflowGraphNode[];
  readonly roomMembers: readonly RoomMember[];
  readonly selectableModels: readonly SelectableModelOption[];
  readonly conflicts: readonly WorkflowGraphCrossModelConflict[];
  readonly runtimeStatus: WorkflowNodeRuntimeStatus;
  readonly activeWorkflowMessageId: string | null;
  readonly activeRunStatus: RoomWorkflowRunState["status"] | null;
  readonly canRetryCurrentStep: boolean;
  readonly canOperate: boolean;
  readonly writable: boolean;
  readonly saving: boolean;
  readonly onClose: () => void;
  readonly onUpdateNode: (nodeId: string, patch: Partial<Omit<WorkflowGraphNode, "id">>) => void;
  readonly onDeleteNode: (nodeId: string) => void;
  readonly onUpdateEdge: (
    edgeId: string,
    patch: { readonly kind?: WorkflowGraphEdgeKind; readonly label?: string | null },
  ) => void;
  readonly onDeleteEdge: (edgeId: string) => void;
  readonly onFixConflict?: ((conflict: WorkflowGraphCrossModelConflict) => void) | undefined;
  readonly onOpenMemberThread?: ((ref: ScopedThreadRef) => void) | undefined;
  readonly onOpenMemberRoleProfile?: ((member: RoomMember) => void) | undefined;
  readonly onOpenHireSpecialist?: (() => void) | undefined;
  readonly onRetryCurrentStep?: ((messageId: string) => void) | undefined;
  readonly onPauseWorkflow?: ((messageId: string) => void) | undefined;
  readonly onResumeWorkflow?: ((messageId: string) => void) | undefined;
}

function runtimeStatusBadgeClass(status: WorkflowNodeRuntimeStatus): string {
  switch (status) {
    case "running":
      return "bg-primary/14 text-primary";
    case "completed":
      return "bg-success/14 text-success";
    case "failed":
      return "bg-destructive/14 text-destructive";
    case "waiting":
      return "bg-warning/16 text-warning";
    case "paused":
    case "idle":
      return "bg-muted text-muted-foreground";
  }
}

export function WorkflowNodeInspector({
  selectedNode,
  selectedEdge,
  allNodes,
  roomMembers,
  selectableModels,
  conflicts,
  runtimeStatus,
  activeWorkflowMessageId,
  activeRunStatus,
  canRetryCurrentStep,
  canOperate,
  writable,
  saving,
  onClose,
  onUpdateNode,
  onDeleteNode,
  onUpdateEdge,
  onDeleteEdge,
  onFixConflict,
  onOpenMemberThread,
  onOpenMemberRoleProfile,
  onOpenHireSpecialist,
  onRetryCurrentStep,
  onPauseWorkflow,
  onResumeWorkflow,
}: WorkflowNodeInspectorProps) {
  const gt = useGT();
  const canEdit = writable && !saving;

  function renderRuntimeStatusLabel(status: WorkflowNodeRuntimeStatus): string {
    switch (status) {
      case "running":
        return gt("Running");
      case "completed":
        return gt("Completed");
      case "failed":
        return gt("Failed");
      case "waiting":
        return gt("Waiting");
      case "paused":
        return gt("Paused");
      case "idle":
        return gt("Idle");
    }
  }

  if (selectedEdge) {
    const sourceNode = allNodes.find((node) => node.id === selectedEdge.source);
    const targetNode = allNodes.find((node) => node.id === selectedEdge.target);
    const edgeConflict = conflicts.find((conflict) => conflict.edgeId === selectedEdge.id) ?? null;

    return (
      <aside
        data-testid="workflow-edge-inspector"
        aria-label={gt("Connection inspector")}
        className="flex w-full shrink-0 flex-col gap-3 rounded-xl border border-border/80 bg-card/90 p-3 text-xs lg:w-72"
      >
        <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-2">
          <div className="min-w-0">
            <p className="font-semibold text-foreground">
              <T>Connection</T>
            </p>
            <p className="truncate text-2xs text-muted-foreground">
              {sourceNode?.label ?? selectedEdge.source} →{" "}
              {targetNode?.label ?? selectedEdge.target}
            </p>
          </div>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt("Close inspector")}
            onClick={onClose}
          >
            <XIcon aria-hidden className="size-3.5" />
          </Button>
        </div>

        {edgeConflict ? (
          <div className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/10 p-2 text-2xs">
            <div className="flex items-center gap-1.5 font-medium text-destructive">
              <ShieldAlertIcon aria-hidden className="size-3.5 shrink-0" />
              <span>
                <T>Same-family review conflict</T>
              </span>
            </div>
            <p className="text-muted-foreground">
              <T>
                Recommended reviewer: <Var>{edgeConflict.recommendation.displayName}</Var>
              </T>
            </p>
            {onFixConflict && canEdit ? (
              <Button
                size="xs"
                variant="outline"
                data-testid="inspector-fix-cross-model"
                onClick={() => onFixConflict(edgeConflict)}
              >
                <ShieldCheckIcon aria-hidden className="size-3" />
                <T>Fix cross-model review</T>
              </Button>
            ) : null}
          </div>
        ) : null}

        <div className="space-y-1">
          <label className="text-2xs font-medium text-muted-foreground">
            <T>Edge type</T>
          </label>
          <Select
            value={selectedEdge.kind}
            onValueChange={(value) => {
              if (!canEdit) return;
              if (
                value === "handoff" ||
                value === "parallel" ||
                value === "review_reject" ||
                value === "escalate"
              ) {
                onUpdateEdge(selectedEdge.id, { kind: value });
              }
            }}
            disabled={!canEdit}
          >
            <SelectTrigger
              size="xs"
              data-testid="inspector-edge-kind"
              aria-label={gt("Connection type")}
            >
              <SelectValue>
                {selectedEdge.kind === "parallel"
                  ? gt("Parallel")
                  : selectedEdge.kind === "review_reject"
                    ? gt("Reject & rework")
                    : selectedEdge.kind === "escalate"
                      ? gt("Escalate")
                      : gt("Handoff")}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="handoff">{gt("Handoff")}</SelectItem>
              <SelectItem value="parallel">{gt("Parallel")}</SelectItem>
              <SelectItem value="review_reject">{gt("Reject & rework")}</SelectItem>
              <SelectItem value="escalate">{gt("Escalate")}</SelectItem>
            </SelectPopup>
          </Select>
        </div>

        <div className="space-y-1">
          <label className="text-2xs font-medium text-muted-foreground">
            <T>Edge label</T>
          </label>
          <Input
            size="compact"
            data-testid="inspector-edge-label"
            value={selectedEdge.label ?? ""}
            disabled={!canEdit}
            placeholder={gt("Optional handoff label…")}
            onChange={(event) => {
              if (!canEdit) return;
              onUpdateEdge(selectedEdge.id, { label: event.target.value });
            }}
          />
        </div>

        {writable ? (
          <div className="mt-auto border-t border-border/60 pt-2">
            <Button
              size="xs"
              variant="destructive-outline"
              data-testid="inspector-delete-edge"
              disabled={!canEdit}
              onClick={() => {
                if (!canEdit) return;
                onDeleteEdge(selectedEdge.id);
              }}
            >
              <Trash2Icon aria-hidden className="size-3" />
              <T>Delete connection</T>
            </Button>
          </div>
        ) : null}
      </aside>
    );
  }

  if (!selectedNode) return null;

  const boundMember = selectedNode.threadId
    ? (roomMembers.find(
        (member) => String(member.ref.threadId) === String(selectedNode.threadId),
      ) ?? null)
    : null;
  const nodeConflict =
    conflicts.find(
      (conflict) =>
        conflict.targetNodeId === selectedNode.id || conflict.sourceNodeId === selectedNode.id,
    ) ?? null;

  const matchedModelOption = selectedNode.model
    ? (selectableModels.find(
        (opt) =>
          opt.modelId === selectedNode.model &&
          (!selectedNode.driverKind || opt.driverKind === selectedNode.driverKind),
      ) ??
      selectableModels.find((opt) => opt.modelId === selectedNode.model) ??
      null)
    : null;

  const currentModelValue = matchedModelOption
    ? matchedModelOption.value
    : selectedNode.model
      ? CURRENT_MODEL_FALLBACK_VALUE
      : "";

  const isCodexNode =
    selectedNode.driverKind === "codex" ||
    matchedModelOption?.driverKind === "codex" ||
    Boolean(selectedNode.serviceTier);

  const effortValue = selectedNode.effort ?? DEFAULT_EFFORT_VALUE;
  const serviceTierValue = selectedNode.serviceTier ?? DEFAULT_SERVICE_TIER_VALUE;
  const memberValue = boundMember ? String(boundMember.ref.threadId) : UNBOUND_MEMBER_VALUE;

  const isActiveRunPaused = activeRunStatus === "paused";
  const isActiveRunPausable =
    activeRunStatus === "running" ||
    activeRunStatus === "waiting_escalation" ||
    activeRunStatus === "waiting_human_gate" ||
    activeRunStatus === "waiting_race_pick" ||
    activeRunStatus === "waiting_step_confirm";

  return (
    <aside
      data-testid="workflow-node-inspector"
      aria-label={gt("Node inspector")}
      className="flex w-full shrink-0 flex-col gap-3 rounded-xl border border-border/80 bg-card/90 p-3 text-xs lg:w-76"
    >
      <div className="flex items-start justify-between gap-2 border-b border-border/60 pb-2">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-1.5">
            <p className="truncate font-semibold text-foreground">{selectedNode.label}</p>
            {runtimeStatus !== "idle" ? (
              <span
                data-testid="inspector-runtime-status"
                className={cn(
                  "inline-flex shrink-0 items-center rounded-full px-1.5 py-0.25 text-3xs font-medium",
                  runtimeStatusBadgeClass(runtimeStatus),
                )}
              >
                {renderRuntimeStatusLabel(runtimeStatus)}
              </span>
            ) : null}
          </div>
          {!writable ? (
            <p className="text-3xs text-muted-foreground">
              <T>Read-only preview</T>
            </p>
          ) : saving ? (
            <p className="text-3xs text-muted-foreground">
              <T>Saving…</T>
            </p>
          ) : null}
        </div>
        <Button size="icon-xs" variant="ghost" aria-label={gt("Close inspector")} onClick={onClose}>
          <XIcon aria-hidden className="size-3.5" />
        </Button>
      </div>

      {/* Live workflow run quick controls */}
      {activeWorkflowMessageId && runtimeStatus !== "idle" ? (
        <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border/60 bg-muted/30 p-2">
          {canRetryCurrentStep && onRetryCurrentStep ? (
            <Button
              size="xs"
              variant="default"
              data-testid="inspector-retry-step"
              disabled={!canOperate}
              onClick={() => {
                if (!canOperate) return;
                onRetryCurrentStep(activeWorkflowMessageId);
              }}
            >
              <RefreshCwIcon aria-hidden className="size-3" />
              <T>Retry step</T>
            </Button>
          ) : null}
          {isActiveRunPaused && onResumeWorkflow ? (
            <Button
              size="xs"
              variant="outline"
              data-testid="inspector-resume-workflow"
              disabled={!canOperate}
              onClick={() => {
                if (!canOperate) return;
                onResumeWorkflow(activeWorkflowMessageId);
              }}
            >
              <PlayIcon aria-hidden className="size-3" />
              <T>Resume</T>
            </Button>
          ) : isActiveRunPausable && onPauseWorkflow ? (
            <Button
              size="xs"
              variant="outline"
              data-testid="inspector-pause-workflow"
              disabled={!canOperate}
              onClick={() => {
                if (!canOperate) return;
                onPauseWorkflow(activeWorkflowMessageId);
              }}
            >
              <PauseIcon aria-hidden className="size-3" />
              <T>Pause</T>
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* Cross-model conflict quick fix */}
      {nodeConflict ? (
        <div
          data-testid="inspector-conflict-alert"
          className="space-y-1.5 rounded-lg border border-destructive/40 bg-destructive/10 p-2 text-2xs"
        >
          <div className="flex items-center gap-1.5 font-medium text-destructive">
            <ShieldAlertIcon aria-hidden className="size-3.5 shrink-0" />
            <span>
              <T>Same-family review conflict</T>
            </span>
          </div>
          <p className="text-muted-foreground">
            <T>
              Switch <Var>{nodeConflict.targetLabel}</Var> to{" "}
              <Var>{nodeConflict.recommendation.displayName}</Var>.
            </T>
          </p>
          {onFixConflict && writable ? (
            <Button
              size="xs"
              variant="outline"
              data-testid="inspector-fix-cross-model"
              disabled={!canEdit}
              onClick={() => {
                if (!canEdit) return;
                onFixConflict(nodeConflict);
              }}
            >
              <ShieldCheckIcon aria-hidden className="size-3" />
              <T>Fix cross-model review</T>
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* Node label */}
      <div className="space-y-1">
        <label className="text-2xs font-medium text-muted-foreground">
          <T>Stage name</T>
        </label>
        <Input
          size="compact"
          data-testid="inspector-node-label"
          value={selectedNode.label}
          disabled={!canEdit}
          onChange={(event) => {
            if (!canEdit) return;
            onUpdateNode(selectedNode.id, { label: event.target.value });
          }}
        />
      </div>

      {/* Role kind */}
      <div className="space-y-1">
        <label className="text-2xs font-medium text-muted-foreground">
          <T>Role</T>
        </label>
        <Select
          value={selectedNode.roleKind}
          onValueChange={(value) => {
            if (!canEdit) return;
            if (
              value === "coordinator" ||
              value === "implementer" ||
              value === "reviewer" ||
              value === "specialist"
            ) {
              const roleKind: WorkflowGraphRoleKind = value;
              onUpdateNode(selectedNode.id, { roleKind });
            }
          }}
          disabled={!canEdit}
        >
          <SelectTrigger size="xs" data-testid="inspector-node-role" aria-label={gt("Stage role")}>
            <SelectValue>
              {selectedNode.roleKind === "coordinator"
                ? gt("Coordinator")
                : selectedNode.roleKind === "reviewer"
                  ? gt("Reviewer")
                  : selectedNode.roleKind === "specialist"
                    ? gt("Specialist")
                    : gt("Implementer")}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="coordinator">{gt("Coordinator")}</SelectItem>
            <SelectItem value="implementer">{gt("Implementer")}</SelectItem>
            <SelectItem value="reviewer">{gt("Reviewer")}</SelectItem>
            <SelectItem value="specialist">{gt("Specialist")}</SelectItem>
          </SelectPopup>
        </Select>
      </div>

      {/* Bound member thread */}
      <div className="space-y-1.5">
        <label className="text-2xs font-medium text-muted-foreground">
          <T>Bound member thread</T>
        </label>
        <Select
          value={memberValue}
          onValueChange={(value) => {
            if (!canEdit) return;
            if (!value || value === UNBOUND_MEMBER_VALUE) {
              onUpdateNode(selectedNode.id, { threadId: null });
              return;
            }
            const target = roomMembers.find((member) => String(member.ref.threadId) === value);
            if (target) {
              onUpdateNode(selectedNode.id, { threadId: target.ref.threadId });
            }
          }}
          disabled={!canEdit}
        >
          <SelectTrigger
            size="xs"
            data-testid="inspector-node-member"
            aria-label={gt("Bound member thread")}
          >
            <SelectValue>
              {boundMember ? `@${boundMember.alias}` : gt("Unbound (role slot)")}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value={UNBOUND_MEMBER_VALUE}>{gt("Unbound (role slot)")}</SelectItem>
            {roomMembers.map((member) => (
              <SelectItem key={member.key} value={String(member.ref.threadId)}>
                @{member.alias}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>

        <div className="flex flex-wrap items-center gap-1">
          {boundMember && onOpenMemberThread ? (
            <Button
              size="xs"
              variant="ghost"
              data-testid="inspector-open-member-thread"
              onClick={() => onOpenMemberThread(boundMember.ref)}
            >
              <ExternalLinkIcon aria-hidden className="size-3" />
              <T>Open thread</T>
            </Button>
          ) : null}
          {boundMember && onOpenMemberRoleProfile ? (
            <Button
              size="xs"
              variant="ghost"
              data-testid="inspector-open-role-profile"
              onClick={() => onOpenMemberRoleProfile(boundMember)}
            >
              <BookOpenIcon aria-hidden className="size-3" />
              <T>SOUL / MEMORY</T>
            </Button>
          ) : null}
          {onOpenHireSpecialist && writable ? (
            <Button
              size="xs"
              variant="outline"
              data-testid="inspector-hire-specialist"
              disabled={!canEdit}
              onClick={() => {
                if (!canEdit) return;
                onOpenHireSpecialist();
              }}
            >
              <UserPlusIcon aria-hidden className="size-3" />
              <T>Hire specialist</T>
            </Button>
          ) : null}
        </div>
      </div>

      {/* Model selection */}
      <div className="space-y-1">
        <label className="text-2xs font-medium text-muted-foreground">
          <T>Model</T>
        </label>
        <Select
          value={currentModelValue}
          onValueChange={(value) => {
            if (!canEdit) return;
            if (!value || value === CURRENT_MODEL_FALLBACK_VALUE) return;
            const chosen = selectableModels.find((option) => option.value === value);
            if (!chosen) return;
            const nextEffort =
              chosen.driverKind === "codex"
                ? selectedNode.effort === "xhigh" || selectedNode.effort === "max"
                  ? selectedNode.effort
                  : "high"
                : chosen.driverKind === "antigravity"
                  ? (selectedNode.effort ?? "high")
                  : (selectedNode.effort ?? null);
            const nextServiceTier =
              chosen.driverKind === "codex" ? (selectedNode.serviceTier ?? "default") : null;
            onUpdateNode(selectedNode.id, {
              driverKind: chosen.driverKind,
              model: chosen.modelId,
              effort: nextEffort,
              serviceTier: nextServiceTier,
            });
          }}
          disabled={!canEdit || selectableModels.length === 0}
        >
          <SelectTrigger
            size="xs"
            data-testid="inspector-node-model"
            aria-label={gt("Stage model")}
            aria-invalid={!matchedModelOption && Boolean(selectedNode.model) ? true : undefined}
          >
            <SelectValue placeholder={gt("Select model…")}>
              {matchedModelOption?.label ?? selectedNode.model ?? undefined}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {!matchedModelOption && selectedNode.model ? (
              <SelectItem value={CURRENT_MODEL_FALLBACK_VALUE}>{selectedNode.model}</SelectItem>
            ) : null}
            {selectableModels.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>

      {/* Reasoning effort & Service tier */}
      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <label className="text-2xs font-medium text-muted-foreground">
            <T>Reasoning effort</T>
          </label>
          <Select
            value={effortValue}
            onValueChange={(value) => {
              if (!canEdit) return;
              onUpdateNode(selectedNode.id, {
                effort: !value || value === DEFAULT_EFFORT_VALUE ? null : value,
              });
            }}
            disabled={!canEdit}
          >
            <SelectTrigger
              size="xs"
              data-testid="inspector-node-effort"
              aria-label={gt("Reasoning effort")}
            >
              <SelectValue>
                {effortValue === "high"
                  ? gt("High")
                  : effortValue === "xhigh"
                    ? gt("Extra high")
                    : effortValue === "max"
                      ? gt("Max")
                      : gt("Default")}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value={DEFAULT_EFFORT_VALUE}>{gt("Default")}</SelectItem>
              <SelectItem value="high">{gt("High")}</SelectItem>
              <SelectItem value="xhigh">{gt("Extra high")}</SelectItem>
              <SelectItem value="max">{gt("Max")}</SelectItem>
            </SelectPopup>
          </Select>
        </div>

        {isCodexNode ? (
          <div className="space-y-1">
            <label className="text-2xs font-medium text-muted-foreground">
              <T>Service tier</T>
            </label>
            <Select
              value={serviceTierValue}
              onValueChange={(value) => {
                if (!canEdit) return;
                onUpdateNode(selectedNode.id, {
                  serviceTier: !value || value === DEFAULT_SERVICE_TIER_VALUE ? null : value,
                });
              }}
              disabled={!canEdit}
            >
              <SelectTrigger
                size="xs"
                data-testid="inspector-node-service-tier"
                aria-label={gt("Service tier")}
              >
                <SelectValue>
                  {serviceTierValue === "default"
                    ? gt("Standard")
                    : serviceTierValue === "priority"
                      ? gt("Priority")
                      : serviceTierValue === "flex"
                        ? gt("Flex")
                        : gt("Default")}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value={DEFAULT_SERVICE_TIER_VALUE}>{gt("Default")}</SelectItem>
                <SelectItem value="default">{gt("Standard")}</SelectItem>
                <SelectItem value="priority">{gt("Priority")}</SelectItem>
                <SelectItem value="flex">{gt("Flex")}</SelectItem>
              </SelectPopup>
            </Select>
          </div>
        ) : null}
      </div>

      {/* Fresh context toggle */}
      <div className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/60 px-2.5 py-2">
        <div className="min-w-0">
          <p className="font-medium text-foreground">
            <T>Fresh context on handoff</T>
          </p>
          <p className="text-3xs text-muted-foreground">
            <T>Start a clean session before this stage runs</T>
          </p>
        </div>
        <Switch
          size="sm"
          data-testid="inspector-node-fresh-context"
          aria-label={gt("Fresh context on handoff")}
          checked={selectedNode.freshContext}
          disabled={!canEdit}
          onCheckedChange={(checked) => {
            if (!canEdit) return;
            onUpdateNode(selectedNode.id, { freshContext: checked });
          }}
        />
      </div>

      {/* Condition / escalation note */}
      <div className="space-y-1">
        <label className="text-2xs font-medium text-muted-foreground">
          <T>Trigger / escalation condition</T>
        </label>
        <Textarea
          size="sm"
          rows={2}
          data-testid="inspector-node-condition"
          disabled={!canEdit}
          value={selectedNode.condition ?? ""}
          placeholder={gt(
            "e.g. High-risk change or stuck > 2 rounds -> escalate short-context Opus",
          )}
          onChange={(event) => {
            if (!canEdit) return;
            const nextValue = event.target.value;
            onUpdateNode(selectedNode.id, {
              condition: nextValue.length > 0 ? nextValue : null,
            });
          }}
        />
      </div>

      {/* Delete node */}
      {writable ? (
        <div className="mt-auto border-t border-border/60 pt-2">
          <Button
            size="xs"
            variant="destructive-outline"
            data-testid="inspector-delete-node"
            disabled={!canEdit}
            onClick={() => {
              if (!canEdit) return;
              onDeleteNode(selectedNode.id);
            }}
          >
            <Trash2Icon aria-hidden className="size-3" />
            <T>Delete stage</T>
          </Button>
        </div>
      ) : null}
    </aside>
  );
}
