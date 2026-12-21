import "@xyflow/react/dist/style.css";

import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Connection,
  type Edge,
  type Node,
  type NodeProps,
  type OnNodesChange,
  type OnReconnect,
} from "@xyflow/react";
import type {
  EnvironmentId,
  ScopedThreadRef,
  ServerProvider,
  WorkflowGraphCrossModelConflict,
  WorkflowGraphEdge,
  WorkflowGraphEdgeKind,
  WorkflowGraphNode,
  WorkflowGraphPosition,
  WorkflowGraphRoleKind,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  BotIcon,
  CheckIcon,
  Code2Icon,
  GitBranchIcon,
  Maximize2Icon,
  NetworkIcon,
  PlusIcon,
  Redo2Icon,
  RotateCcwIcon,
  SaveIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  Undo2Icon,
  WorkflowIcon,
  WrenchIcon,
} from "lucide-react";
import { useState, type KeyboardEvent } from "react";

import { cn } from "~/lib/utils";
import type { RoomMember } from "~/state/rooms/types";
import type { RoomWorkflowRunState } from "~/state/rooms/workflowEngine";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import {
  describeModelConfig,
  formatModelFamilyLabel,
  resolveNodeSelectableModels,
  type ModelFamily,
} from "./departmentWorkflowBoard.logic";
import {
  roundGraphPosition,
  type WorkflowCanvasLayoutMode,
  type WorkflowGraphDriftState,
  type WorkflowNodeRuntimeStatus,
} from "./workflowGraphCanvas.logic";
import { WorkflowNodeInspector } from "./WorkflowNodeInspector";

export interface WorkflowGraphCanvasProps {
  readonly scopeKey: string;
  readonly nodes: readonly WorkflowGraphNode[];
  readonly edges: readonly WorkflowGraphEdge[];
  readonly version: number;
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly canOperate: boolean;
  readonly writable: boolean;
  readonly driftState: WorkflowGraphDriftState;
  readonly conflicts: readonly WorkflowGraphCrossModelConflict[];
  readonly runtimeStatusByNodeId: ReadonlyMap<string, WorkflowNodeRuntimeStatus>;
  readonly roomMembers: readonly RoomMember[];
  readonly graphEnvironmentId: EnvironmentId | null;
  readonly providersByEnvironment?:
    | ReadonlyMap<EnvironmentId, readonly ServerProvider[]>
    | undefined;
  readonly activeWorkflowMessageId: string | null;
  readonly activeRunStatus: RoomWorkflowRunState["status"] | null;
  readonly canRetryCurrentStep: boolean;
  readonly onAddNode: (defaultLabel: string) => string;
  readonly onUpdateNode: (nodeId: string, patch: Partial<Omit<WorkflowGraphNode, "id">>) => void;
  readonly onDeleteNode: (nodeId: string) => void;
  readonly onMoveNodes: (positionsById: ReadonlyMap<string, WorkflowGraphPosition>) => void;
  readonly onConnectEdge: (input: { readonly source: string; readonly target: string }) => {
    readonly ok: boolean;
    readonly rejectedReason?: "self_loop" | "duplicate" | "missing_node";
  };
  readonly onReconnectEdge: (
    edgeId: string,
    next: { readonly source: string; readonly target: string },
  ) => {
    readonly ok: boolean;
    readonly rejectedReason?: "self_loop" | "duplicate" | "missing_node";
  };
  readonly onUpdateEdge: (
    edgeId: string,
    patch: { readonly kind?: WorkflowGraphEdgeKind; readonly label?: string | null },
  ) => void;
  readonly onDeleteEdge: (edgeId: string) => void;
  readonly onApplyLayout: (mode: WorkflowCanvasLayoutMode) => void;
  readonly onUndo: () => void;
  readonly onRedo: () => void;
  readonly onSaveDraft: () => void;
  readonly onDiscardDraft: () => void;
  readonly onReloadLatest: () => void;
  readonly onFixConflict?: ((conflict: WorkflowGraphCrossModelConflict) => void) | undefined;
  readonly onOpenMemberThread?: ((ref: ScopedThreadRef) => void) | undefined;
  readonly onOpenMemberRoleProfile?: ((member: RoomMember) => void) | undefined;
  readonly onOpenHireSpecialist?: (() => void) | undefined;
  readonly onRetryCurrentStep?: ((messageId: string) => void) | undefined;
  readonly onPauseWorkflow?: ((messageId: string) => void) | undefined;
  readonly onResumeWorkflow?: ((messageId: string) => void) | undefined;
}

interface WorkflowCanvasNodeData extends Record<string, unknown> {
  readonly graphNode: WorkflowGraphNode;
  readonly roleLabel: string;
  readonly family: ModelFamily;
  readonly familyLabel: string;
  readonly modelDisplay: string;
  readonly boundMemberAlias: string | null;
  readonly hasConflict: boolean;
  readonly runtimeStatus: WorkflowNodeRuntimeStatus;
  readonly runtimeLabel: string | null;
  readonly writable: boolean;
}

type WorkflowCanvasFlowNode = Node<WorkflowCanvasNodeData, "workflowNode">;

function modelFamilyPillClass(family: ModelFamily): string {
  switch (family) {
    case "codex":
      return "border-success/30 bg-success/10 text-success";
    case "gemini":
      return "border-info/30 bg-info/10 text-info";
    case "claude":
      return "border-primary/30 bg-primary/10 text-primary";
    case "other":
      return "border-border bg-muted/50 text-muted-foreground";
  }
}

function runtimePillClass(status: WorkflowNodeRuntimeStatus): string {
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

function RoleKindIcon({ roleKind }: { readonly roleKind: WorkflowGraphRoleKind }) {
  switch (roleKind) {
    case "coordinator":
      return <BotIcon aria-hidden className="size-3.5 shrink-0 text-info" />;
    case "implementer":
      return <Code2Icon aria-hidden className="size-3.5 shrink-0 text-success" />;
    case "reviewer":
      return <ShieldCheckIcon aria-hidden className="size-3.5 shrink-0 text-warning" />;
    case "specialist":
      return <WrenchIcon aria-hidden className="size-3.5 shrink-0 text-primary" />;
  }
}

function WorkflowCanvasNode({ data, selected }: NodeProps<WorkflowCanvasFlowNode>) {
  const {
    graphNode,
    roleLabel,
    family,
    familyLabel,
    modelDisplay,
    boundMemberAlias,
    hasConflict,
    runtimeStatus,
    runtimeLabel,
    writable,
  } = data;

  return (
    <div
      data-testid={`server-workflow-node-${graphNode.id}`}
      data-conflict={hasConflict ? "true" : "false"}
      data-pos-x={String(graphNode.position.x)}
      data-pos-y={String(graphNode.position.y)}
      data-runtime-status={runtimeStatus}
      className={cn(
        "w-58 rounded-xl border bg-card px-3 py-2.5 text-xs shadow-xs",
        hasConflict
          ? "border-destructive ring-2 ring-destructive/20"
          : selected
            ? "border-primary ring-2 ring-primary/20"
            : runtimeStatus === "running"
              ? "border-primary/50"
              : runtimeStatus === "failed"
                ? "border-destructive/50"
                : runtimeStatus === "completed"
                  ? "border-success/40"
                  : "border-border/85",
      )}
    >
      <Handle
        type="target"
        position={Position.Left}
        isConnectable={writable}
        className="size-2.5 border-2 border-card bg-primary"
      />
      <Handle
        type="source"
        position={Position.Right}
        isConnectable={writable}
        className="size-2.5 border-2 border-card bg-primary"
      />

      {/* Header row */}
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <RoleKindIcon roleKind={graphNode.roleKind} />
          <span className="truncate font-semibold text-foreground">{graphNode.label}</span>
        </div>
        <span className="inline-flex shrink-0 items-center rounded-full border border-border/70 bg-muted/45 px-1.5 py-0.25 text-3xs text-muted-foreground">
          {roleLabel}
        </span>
      </div>

      {/* Model pills */}
      <div className="mt-2 flex flex-wrap items-center gap-1">
        <span
          className={cn(
            "rounded-full border px-1.5 py-0.25 text-3xs font-medium",
            modelFamilyPillClass(family),
          )}
        >
          {familyLabel}
        </span>
        <span className="max-w-32 truncate rounded-md bg-muted/60 px-1.5 py-0.25 text-3xs font-medium text-foreground">
          {modelDisplay}
        </span>
        {graphNode.effort ? (
          <span className="rounded-md border border-border/60 px-1.5 py-0.25 text-3xs text-muted-foreground">
            {graphNode.effort}
          </span>
        ) : null}
        {graphNode.freshContext ? (
          <span className="rounded-md border border-info/30 bg-info/10 px-1.5 py-0.25 text-3xs text-info">
            <T>Fresh</T>
          </span>
        ) : null}
      </div>

      {/* Member & runtime / conflict footer */}
      {boundMemberAlias || runtimeLabel || hasConflict ? (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-1 border-t border-border/50 pt-1.5 text-3xs">
          {boundMemberAlias ? (
            <span className="truncate font-medium text-muted-foreground">@{boundMemberAlias}</span>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-1">
            {runtimeLabel ? (
              <span
                className={cn(
                  "inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.25 font-medium",
                  runtimePillClass(runtimeStatus),
                )}
              >
                {runtimeStatus === "completed" ? (
                  <CheckIcon aria-hidden className="size-2.5" />
                ) : null}
                {runtimeLabel}
              </span>
            ) : null}
            {hasConflict ? (
              <span
                data-testid={`canvas-node-conflict-badge-${graphNode.id}`}
                className="inline-flex items-center gap-0.5 rounded-full bg-destructive/14 px-1.5 py-0.25 font-medium text-destructive"
              >
                <ShieldAlertIcon aria-hidden className="size-2.5" />
                <T>Same family</T>
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      {graphNode.condition ? (
        <p className="mt-1.5 truncate text-3xs text-muted-foreground">{graphNode.condition}</p>
      ) : null}
    </div>
  );
}

const WORKFLOW_NODE_TYPES = {
  workflowNode: WorkflowCanvasNode,
} as const;

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select" || target.isContentEditable;
}

function edgeVisualStyle(kind: WorkflowGraphEdgeKind, conflicting: boolean) {
  if (conflicting) {
    return {
      stroke: "var(--destructive)",
      strokeWidth: 2.5,
      strokeDasharray: kind === "review_reject" ? "6 4" : undefined,
      markerColor: "var(--destructive)",
    };
  }
  switch (kind) {
    case "handoff":
      return {
        stroke: "var(--muted-foreground)",
        strokeWidth: 1.75,
        strokeDasharray: undefined,
        markerColor: "var(--muted-foreground)",
      };
    case "parallel":
      return {
        stroke: "var(--info)",
        strokeWidth: 2,
        strokeDasharray: "8 4",
        markerColor: "var(--info)",
      };
    case "review_reject":
      return {
        stroke: "var(--warning)",
        strokeWidth: 2,
        strokeDasharray: "5 4",
        markerColor: "var(--warning)",
      };
    case "escalate":
      return {
        stroke: "var(--destructive)",
        strokeWidth: 2,
        strokeDasharray: "3 3",
        markerColor: "var(--destructive)",
      };
  }
}

function WorkflowGraphCanvasInner({
  scopeKey,
  nodes,
  edges,
  version,
  dirty,
  saving,
  canUndo,
  canRedo,
  canOperate,
  writable,
  driftState,
  conflicts,
  runtimeStatusByNodeId,
  roomMembers,
  graphEnvironmentId,
  providersByEnvironment,
  activeWorkflowMessageId,
  activeRunStatus,
  canRetryCurrentStep,
  onAddNode,
  onUpdateNode,
  onDeleteNode,
  onMoveNodes,
  onConnectEdge,
  onReconnectEdge,
  onUpdateEdge,
  onDeleteEdge,
  onApplyLayout,
  onUndo,
  onRedo,
  onSaveDraft,
  onDiscardDraft,
  onReloadLatest,
  onFixConflict,
  onOpenMemberThread,
  onOpenMemberRoleProfile,
  onOpenHireSpecialist,
  onRetryCurrentStep,
  onPauseWorkflow,
  onResumeWorkflow,
}: WorkflowGraphCanvasProps) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const reactFlow = useReactFlow();
  const canEdit = writable && !saving;

  const [layoutMode, setLayoutMode] = useState<WorkflowCanvasLayoutMode>("pipeline");
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [dragPositions, setDragPositions] = useState<
    Readonly<Record<string, WorkflowGraphPosition>>
  >({});
  const [dismissedDriftKey, setDismissedDriftKey] = useState<string | null>(null);

  const memberByThreadId = new Map(
    roomMembers.map((member) => [String(member.ref.threadId), member]),
  );
  const conflictNodeIds = new Set<string>();
  const conflictEdgeIds = new Set<string>();
  for (const conflict of conflicts) {
    conflictNodeIds.add(conflict.sourceNodeId);
    conflictNodeIds.add(conflict.targetNodeId);
    conflictEdgeIds.add(conflict.edgeId);
  }

  function roleLabelFor(roleKind: WorkflowGraphRoleKind): string {
    switch (roleKind) {
      case "coordinator":
        return gt("Coordinator");
      case "implementer":
        return gt("Implementer");
      case "reviewer":
        return gt("Reviewer");
      case "specialist":
        return gt("Specialist");
    }
  }

  function edgeKindLabelFor(kind: WorkflowGraphEdgeKind): string {
    switch (kind) {
      case "handoff":
        return gt("Handoff");
      case "parallel":
        return gt("Parallel");
      case "review_reject":
        return gt("Reject & rework");
      case "escalate":
        return gt("Escalate");
    }
  }

  function runtimeLabelFor(status: WorkflowNodeRuntimeStatus): string | null {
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
        return null;
    }
  }

  const flowNodes: WorkflowCanvasFlowNode[] = nodes.map((graphNode) => {
    const parsed = describeModelConfig(
      {
        driverKind: graphNode.driverKind ?? null,
        spec:
          graphNode.driverKind && graphNode.model
            ? {
                driverKind:
                  graphNode.driverKind === "antigravity"
                    ? "antigravity"
                    : graphNode.driverKind === "claudeAgent"
                      ? "claudeAgent"
                      : "codex",
                model: graphNode.model,
                displayName: graphNode.model,
                effort: graphNode.effort === "xhigh" ? "xhigh" : "high",
                ...(graphNode.serviceTier === "default" ? { serviceTier: "default" as const } : {}),
              }
            : null,
      },
      resolveMessage,
    );
    const boundMember = graphNode.threadId
      ? (memberByThreadId.get(String(graphNode.threadId)) ?? null)
      : null;
    const runtimeStatus = runtimeStatusByNodeId.get(graphNode.id) ?? "idle";
    const position = dragPositions[graphNode.id] ?? graphNode.position;

    return {
      id: graphNode.id,
      type: "workflowNode",
      position,
      selected: graphNode.id === selectedNodeId,
      data: {
        graphNode,
        roleLabel: roleLabelFor(graphNode.roleKind),
        family: parsed.family,
        familyLabel: formatModelFamilyLabel(parsed.family, resolveMessage),
        modelDisplay: graphNode.model ?? gt("Unassigned model"),
        boundMemberAlias: boundMember?.alias ?? null,
        hasConflict: conflictNodeIds.has(graphNode.id),
        runtimeStatus,
        runtimeLabel: runtimeLabelFor(runtimeStatus),
        writable: canEdit,
      },
    };
  });

  const flowEdges: Edge[] = edges.map((graphEdge) => {
    const isConflicting = conflictEdgeIds.has(graphEdge.id);
    const visual = edgeVisualStyle(graphEdge.kind, isConflicting);
    const customLabel = graphEdge.label?.trim();
    const displayLabel = customLabel
      ? customLabel
      : graphEdge.kind !== "handoff"
        ? edgeKindLabelFor(graphEdge.kind)
        : isConflicting
          ? gt("Same-family conflict")
          : undefined;

    return {
      id: graphEdge.id,
      source: graphEdge.source,
      target: graphEdge.target,
      type:
        graphEdge.kind === "review_reject" || graphEdge.kind === "escalate"
          ? "smoothstep"
          : "default",
      animated: false,
      selected: graphEdge.id === selectedEdgeId,
      ...(displayLabel ? { label: displayLabel } : {}),
      labelStyle: {
        fontSize: 10,
        fontWeight: isConflicting ? 600 : 500,
        fill: isConflicting ? "var(--destructive)" : "var(--foreground)",
      },
      labelBgStyle: {
        fill: "var(--card)",
        fillOpacity: 0.92,
      },
      labelBgPadding: [5, 2] as [number, number],
      labelBgBorderRadius: 4,
      style: {
        stroke: visual.stroke,
        strokeWidth: visual.strokeWidth,
        ...(visual.strokeDasharray ? { strokeDasharray: visual.strokeDasharray } : {}),
      },
      markerEnd: {
        type: MarkerType.ArrowClosed,
        color: visual.markerColor,
        width: 16,
        height: 16,
      },
    };
  });

  const effectiveSelectedNode = selectedNodeId
    ? (nodes.find((node) => node.id === selectedNodeId) ?? null)
    : null;
  const effectiveSelectedEdge = selectedEdgeId
    ? (edges.find((edge) => edge.id === selectedEdgeId) ?? null)
    : null;
  const inspectorOpen = effectiveSelectedNode !== null || effectiveSelectedEdge !== null;

  const currentDriftKey = driftState.drifted
    ? `${scopeKey}:${driftState.baseVersion}->${driftState.serverVersion}`
    : null;
  const showDriftBanner = driftState.drifted && currentDriftKey !== dismissedDriftKey;

  const handleNodesChange: OnNodesChange<WorkflowCanvasFlowNode> = (changes) => {
    if (!canEdit) return;
    let nextDrag: Record<string, WorkflowGraphPosition> | null = null;
    const discreteMoves = new Map<string, WorkflowGraphPosition>();
    for (const change of changes.getByType("position")) {
      if (!change.position) continue;
      const rounded = roundGraphPosition(change.position);
      if (change.dragging === true) {
        if (!nextDrag) nextDrag = { ...dragPositions };
        nextDrag[change.id] = rounded;
      } else {
        // Non-drag discrete moves (e.g. keyboard Arrow keys) commit directly to the draft & undo stack.
        discreteMoves.set(change.id, rounded);
        if (change.id in dragPositions) {
          if (!nextDrag) nextDrag = { ...dragPositions };
          delete nextDrag[change.id];
        }
      }
    }
    if (nextDrag) {
      setDragPositions(nextDrag);
    }
    if (discreteMoves.size > 0) {
      onMoveNodes(discreteMoves);
    }
  };

  function handleNodeDragStop(_event: unknown, node: WorkflowCanvasFlowNode) {
    if (!canEdit) return;
    const rounded = roundGraphPosition(node.position);
    setDragPositions({});
    onMoveNodes(new Map([[node.id, rounded]]));
  }

  function notifyEdgeRejection(reason: "self_loop" | "duplicate" | "missing_node" | undefined) {
    if (reason === "self_loop") {
      toastManager.add({
        type: "warning",
        title: gt("Self-loop is not allowed"),
      });
    } else if (reason === "duplicate") {
      toastManager.add({
        type: "warning",
        title: gt("Identical connection already exists"),
      });
    }
  }

  function handleConnect(connection: Connection) {
    if (!canEdit || !connection.source || !connection.target) return;
    const result = onConnectEdge({ source: connection.source, target: connection.target });
    if (!result.ok) {
      notifyEdgeRejection(result.rejectedReason);
    }
  }

  const handleReconnect: OnReconnect = (oldEdge, newConnection) => {
    if (!canEdit || !newConnection.source || !newConnection.target) return;
    const result = onReconnectEdge(oldEdge.id, {
      source: newConnection.source,
      target: newConnection.target,
    });
    if (!result.ok) {
      notifyEdgeRejection(result.rejectedReason);
    }
  };

  function handleAddStageClick() {
    if (!canEdit) return;
    const nextStageNumber = nodes.length + 1;
    const createdId = onAddNode(gt("Stage {number}", { number: nextStageNumber }));
    setSelectedEdgeId(null);
    setSelectedNodeId(createdId);
  }

  function handleApplyLayoutMode(mode: WorkflowCanvasLayoutMode) {
    if (!canEdit) return;
    setLayoutMode(mode);
    setDragPositions({});
    onApplyLayout(mode);
    requestAnimationFrame(() => {
      void reactFlow.fitView({ padding: 0.18 });
    });
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!canEdit || isEditableKeyboardTarget(event.target)) return;
    if (!(event.ctrlKey || event.metaKey)) return;
    const key = event.key.toLowerCase();
    if (key === "z" && event.shiftKey) {
      event.preventDefault();
      if (canRedo) onRedo();
    } else if (key === "z") {
      event.preventDefault();
      if (canUndo) onUndo();
    } else if (key === "y") {
      event.preventDefault();
      if (canRedo) onRedo();
    }
  }

  return (
    <div
      data-testid="workflow-board-server-graph"
      data-dirty={dirty ? "true" : "false"}
      data-layout-mode={layoutMode}
      onKeyDown={handleKeyDown}
      className="space-y-2"
    >
      {/* Version drift guard banner */}
      {showDriftBanner ? (
        <div
          data-testid="canvas-version-drift-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/45 bg-warning/10 px-3 py-2 text-xs"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertTriangleIcon aria-hidden className="size-4 shrink-0 text-warning" />
            <p className="text-foreground">
              <T>
                A newer workflow version (v<Var>{driftState.serverVersion}</Var>) was saved while
                you have unsaved edits based on v<Var>{driftState.baseVersion}</Var>.
              </T>
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              size="xs"
              variant="outline"
              data-testid="canvas-drift-keep"
              onClick={() => setDismissedDriftKey(currentDriftKey)}
            >
              <T>Keep my draft</T>
            </Button>
            <Button
              size="xs"
              variant="default"
              data-testid="canvas-drift-reload"
              onClick={() => {
                setDismissedDriftKey(null);
                setSelectedNodeId(null);
                setSelectedEdgeId(null);
                onReloadLatest();
              }}
            >
              <RotateCcwIcon aria-hidden className="size-3" />
              <T>Reload latest</T>
            </Button>
          </div>
        </div>
      ) : null}

      {/* Compact canvas toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/75 bg-card/70 px-2.5 py-2">
        <div className="flex flex-wrap items-center gap-1">
          <Button
            size="xs"
            variant={layoutMode === "pipeline" ? "secondary" : "ghost"}
            data-testid="canvas-layout-pipeline"
            disabled={!canEdit}
            onClick={() => handleApplyLayoutMode("pipeline")}
          >
            <WorkflowIcon aria-hidden className="size-3" />
            <T>Pipeline</T>
          </Button>
          <Button
            size="xs"
            variant={layoutMode === "mindmap" ? "secondary" : "ghost"}
            data-testid="canvas-layout-mindmap"
            disabled={!canEdit}
            onClick={() => handleApplyLayoutMode("mindmap")}
          >
            <NetworkIcon aria-hidden className="size-3" />
            <T>Mind-map</T>
          </Button>
          <span aria-hidden className="mx-1 h-4 w-px bg-border/70" />
          <Button
            size="xs"
            variant="outline"
            data-testid="canvas-add-node"
            disabled={!canEdit}
            onClick={handleAddStageClick}
          >
            <PlusIcon aria-hidden className="size-3" />
            <T>Add stage</T>
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            data-testid="canvas-undo"
            aria-label={gt("Undo")}
            title={gt("Undo (Ctrl+Z)")}
            disabled={!canEdit || !canUndo}
            onClick={onUndo}
          >
            <Undo2Icon aria-hidden className="size-3.5" />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            data-testid="canvas-redo"
            aria-label={gt("Redo")}
            title={gt("Redo (Ctrl+Shift+Z)")}
            disabled={!canEdit || !canRedo}
            onClick={onRedo}
          >
            <Redo2Icon aria-hidden className="size-3.5" />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            data-testid="canvas-fit-view"
            aria-label={gt("Fit view")}
            title={gt("Fit view")}
            onClick={() => {
              void reactFlow.fitView({ padding: 0.18 });
            }}
          >
            <Maximize2Icon aria-hidden className="size-3.5" />
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {saving ? (
            <span
              data-testid="canvas-saving-badge"
              className="rounded-full bg-primary/14 px-2 py-0.5 text-3xs font-medium text-primary"
            >
              <T>Saving…</T>
            </span>
          ) : dirty ? (
            <span
              data-testid="canvas-dirty-badge"
              className="inline-flex items-center gap-1 rounded-full bg-warning/16 px-2 py-0.5 text-3xs font-medium text-warning"
            >
              <GitBranchIcon aria-hidden className="size-2.5" />
              <T>Unsaved draft</T>
            </span>
          ) : version > 0 ? (
            <span
              data-testid="canvas-version-badge"
              className="rounded-full bg-muted px-2 py-0.5 text-3xs font-medium text-muted-foreground tabular-nums"
            >
              v{version}
            </span>
          ) : null}

          {!writable ? (
            <span
              data-testid="canvas-readonly-badge"
              className="rounded-full bg-muted px-2 py-0.5 text-3xs font-medium text-muted-foreground"
            >
              <T>Read-only</T>
            </span>
          ) : null}

          {dirty && writable ? (
            <>
              <Button
                size="xs"
                variant="ghost"
                data-testid="canvas-discard-draft"
                disabled={saving}
                onClick={() => {
                  setDragPositions({});
                  setDismissedDriftKey(null);
                  onDiscardDraft();
                }}
              >
                <T>Discard</T>
              </Button>
              <Button
                size="xs"
                variant="default"
                data-testid="canvas-save-draft"
                disabled={saving}
                onClick={onSaveDraft}
              >
                <SaveIcon aria-hidden className="size-3" />
                {saving ? <T>Saving…</T> : <T>Save changes</T>}
              </Button>
            </>
          ) : null}
        </div>
      </div>

      {/* Main canvas + compact right inspector */}
      <div className="flex flex-col gap-3 lg:flex-row">
        <div className="workflow-graph-canvas relative h-[440px] w-full shrink-0 overflow-hidden rounded-xl border border-border/80 bg-background lg:min-w-0 lg:flex-1">
          <ReactFlow
            className="h-full w-full"
            nodes={flowNodes}
            edges={flowEdges}
            nodeTypes={WORKFLOW_NODE_TYPES}
            nodesDraggable={canEdit}
            nodesConnectable={canEdit}
            edgesReconnectable={canEdit}
            elementsSelectable
            panOnDrag
            zoomOnScroll
            fitView
            fitViewOptions={{ padding: 0.2 }}
            proOptions={{ hideAttribution: true }}
            onNodesChange={handleNodesChange}
            onNodeDragStop={handleNodeDragStop}
            onConnect={handleConnect}
            onReconnect={handleReconnect}
            onNodeClick={(_event, node) => {
              setSelectedEdgeId(null);
              setSelectedNodeId(node.id);
            }}
            onEdgeClick={(_event, edge) => {
              setSelectedNodeId(null);
              setSelectedEdgeId(edge.id);
            }}
            onPaneClick={() => {
              setSelectedNodeId(null);
              setSelectedEdgeId(null);
            }}
          >
            <Background variant={BackgroundVariant.Dots} gap={18} size={1} />
            <Controls showInteractive={false} />
            <MiniMap pannable zoomable />
          </ReactFlow>
        </div>

        {inspectorOpen ? (
          <WorkflowNodeInspector
            selectedNode={effectiveSelectedNode}
            selectedEdge={effectiveSelectedEdge}
            allNodes={nodes}
            roomMembers={roomMembers}
            selectableModels={
              effectiveSelectedNode
                ? resolveNodeSelectableModels({
                    node: effectiveSelectedNode,
                    roomMembers,
                    graphEnvironmentId,
                    providersByEnvironment,
                  })
                : []
            }
            conflicts={conflicts}
            runtimeStatus={
              effectiveSelectedNode
                ? (runtimeStatusByNodeId.get(effectiveSelectedNode.id) ?? "idle")
                : "idle"
            }
            activeWorkflowMessageId={activeWorkflowMessageId}
            activeRunStatus={activeRunStatus}
            canRetryCurrentStep={canRetryCurrentStep}
            canOperate={canOperate}
            writable={writable}
            saving={saving}
            onClose={() => {
              setSelectedNodeId(null);
              setSelectedEdgeId(null);
            }}
            onUpdateNode={onUpdateNode}
            onDeleteNode={(nodeId) => {
              onDeleteNode(nodeId);
              setSelectedNodeId(null);
            }}
            onUpdateEdge={onUpdateEdge}
            onDeleteEdge={(edgeId) => {
              onDeleteEdge(edgeId);
              setSelectedEdgeId(null);
            }}
            onFixConflict={onFixConflict}
            onOpenMemberThread={onOpenMemberThread}
            onOpenMemberRoleProfile={onOpenMemberRoleProfile}
            onOpenHireSpecialist={onOpenHireSpecialist}
            onRetryCurrentStep={onRetryCurrentStep}
            onPauseWorkflow={onPauseWorkflow}
            onResumeWorkflow={onResumeWorkflow}
          />
        ) : null}
      </div>

      {/* Subtle legend */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-3xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden className="h-0.5 w-4 bg-muted-foreground" />
            <T>Handoff</T>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden className="h-0 w-4 border-t-2 border-dashed border-info" />
            <T>Parallel</T>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden className="h-0 w-4 border-t-2 border-dashed border-warning" />
            <T>Reject & rework</T>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden className="h-0 w-4 border-t-2 border-dotted border-destructive" />
            <T>Escalate</T>
          </span>
        </div>
        <span>
          <T>Click a stage or connection to edit details</T>
        </span>
      </div>
    </div>
  );
}

export function WorkflowGraphCanvas(props: WorkflowGraphCanvasProps) {
  return (
    <ReactFlowProvider>
      <WorkflowGraphCanvasInner key={props.scopeKey} {...props} />
    </ReactFlowProvider>
  );
}
