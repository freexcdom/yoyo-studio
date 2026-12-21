import {
  DEFAULT_AUTO_LIGHTEN_ITEM_THRESHOLD,
  evaluateWorkflowCrossModelConflicts,
  isScarceWorkflowModel,
  type EnvironmentId,
  type LightenThreadNowReason,
  type LightenThreadNowResult,
  type ModelSelection,
  type ScopedThreadRef,
  type ServerProvider,
  type ServerSettings,
  type WorkflowGraphCrossModelConflict,
  type WorkflowGraphDocument,
  type WorkflowGraphEdge,
  type WorkflowGraphEdgeKind,
  type WorkflowGraphEscalationPolicy,
  type WorkflowGraphNode,
  type WorkflowGraphPosition,
  type WorkflowGraphScope,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  BookOpenIcon,
  BotIcon,
  CheckIcon,
  Code2Icon,
  ExternalLinkIcon,
  GitBranchIcon,
  HistoryIcon,
  MessagesSquareIcon,
  PauseIcon,
  PlayIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  Settings2Icon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  TrophyIcon,
  UsersIcon,
  WindIcon,
} from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import type { DepartmentIconId } from "~/state/departments/storage";
import {
  resolveSquadModelSelection,
  toAvailableProviderModelEntries,
} from "~/state/rooms/squadModelSelection";
import type {
  ChatRoom,
  RoomActionResult,
  RoomMember,
  RoomMemberAccent,
  RoomMemberLiveInfo,
  RoomUserMessage,
} from "~/state/rooms/types";
import type {
  RoomWorkflowDefinition,
  RoomWorkflowNode,
  RoomWorkflowRunState,
} from "~/state/rooms/workflowEngine";
import { SIDEBAR_DEPARTMENT_ICONS } from "../sidebar/SidebarDepartmentHeader";
import { openRoleProfileDialog } from "../roles/roleProfileDialogState";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { CHARACTER_ACCENT_HEX } from "./characterIdentity";
import {
  applyCrossModelConflictFix,
  describeModelConfig,
  describeNodeBackupRoute,
  detectCrossModelReviewConflicts,
  diagnoseWorkflowHandoffIssue,
  evaluateMemberContextHealth,
  formatModelFamilyLabel,
  generateWorkflowGraphDraft,
  listSelectableModelsForEnvironment,
  resolveWorkflowGraphEnvironmentId,
  type CrossModelReviewConflict,
  type ModelFamily,
  type ParsedModelDisplay,
  type SelectableModelOption,
  type WorkflowDraftTemplateId,
} from "./departmentWorkflowBoard.logic";
import { RoomPelicanAvatar } from "./RoomPelicanAvatar";
import { WorkflowGraphCanvas } from "./WorkflowGraphCanvas";
import {
  addWorkflowGraphEdge,
  addWorkflowGraphNode,
  applyWorkflowCanvasLayout,
  commitDraftMutation,
  createScopeDraftFromDocument,
  createWorkflowGraphNode,
  detectWorkflowGraphDrift,
  mapWorkflowRunNodeStatuses,
  moveWorkflowGraphNodes,
  pickAvailableNodeModelDefaults,
  reconnectWorkflowGraphEdge,
  redoScopeDraft,
  removeWorkflowGraphEdge,
  removeWorkflowGraphNode,
  sanitizeWorkflowGraphForSave,
  undoScopeDraft,
  updateWorkflowGraphEdge,
  updateWorkflowGraphNode,
  type WorkflowCanvasLayoutMode,
  type WorkflowGraphDraftSnapshot,
  type WorkflowGraphScopeDraft,
} from "./workflowGraphCanvas.logic";

export interface WorkflowBoardScopeTab {
  readonly id: string;
  readonly scope: WorkflowGraphScope;
  readonly departmentId: string | null;
  readonly label: string;
}

export interface DepartmentWorkflowBoardDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly icon?: DepartmentIconId | undefined;
  readonly color?: RoomMemberAccent | undefined;
  readonly room: ChatRoom | null;
  readonly fallbackMembers?: readonly RoomMember[] | undefined;
  readonly members?: readonly RoomMemberLiveInfo[] | undefined;
  readonly threadShellByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly providersByEnvironment?:
    | ReadonlyMap<EnvironmentId, readonly ServerProvider[]>
    | undefined;
  readonly serverSettings?:
    | Pick<ServerSettings, "autoLightenLongThreads" | "autoLightenItemThreshold">
    | null
    | undefined;
  readonly activeWorkflowMessage?: RoomUserMessage | null | undefined;
  readonly scopeTabs?: readonly WorkflowBoardScopeTab[] | undefined;
  readonly activeScopeTabId?: string | undefined;
  readonly onSelectScopeTab?: ((tab: WorkflowBoardScopeTab) => void) | undefined;
  readonly serverWorkflowGraphScopeKey?: string | null | undefined;
  readonly serverWorkflowGraphEnvironmentId?: EnvironmentId | null | undefined;
  readonly serverWorkflowGraph?: WorkflowGraphDocument | null | undefined;
  readonly serverWorkflowGraphLoading?: boolean | undefined;
  readonly serverWorkflowGraphWritable?: boolean | undefined;
  readonly canOperate?: boolean | undefined;
  readonly onSaveServerWorkflowGraph?:
    | ((input: {
        readonly name: string | null;
        readonly nodes: readonly WorkflowGraphNode[];
        readonly edges: readonly WorkflowGraphEdge[];
        readonly escalationPolicy: WorkflowGraphEscalationPolicy;
        readonly expectedHash: string | null;
      }) => Promise<WorkflowGraphDocument | null> | void)
    | undefined;
  readonly onRollbackServerWorkflowGraph?:
    | ((
        targetVersion: number,
        expectedHash: string | null,
      ) => Promise<WorkflowGraphDocument | null> | void)
    | undefined;
  readonly onLightenThreadNow?:
    | ((member: RoomMember) => Promise<LightenThreadNowResult | null> | void)
    | undefined;
  readonly onOpenRoom?: (() => void) | undefined;
  readonly onOpenMemberThread?: ((ref: ScopedThreadRef) => void) | undefined;
  readonly onOpenMemberRoleProfile?: ((member: RoomMember) => void) | undefined;
  readonly onOpenThreadSettings?: (() => void) | undefined;
  readonly onRetryCurrentStep?: ((messageId: string) => void) | undefined;
  readonly onPauseWorkflow?: ((messageId: string) => void) | undefined;
  readonly onResumeWorkflow?: ((messageId: string) => void) | undefined;
  readonly onUpdateWorkflowConfig?:
    | ((
        updater: (
          workflow: RoomWorkflowDefinition | undefined,
        ) => RoomWorkflowDefinition | undefined,
      ) => Promise<RoomActionResult> | void)
    | undefined;
  readonly onSwitchMemberModel?:
    | ((member: RoomMember, selection: ModelSelection) => Promise<boolean> | void)
    | undefined;
  readonly onConfigureWorkflow?: (() => void) | undefined;
  readonly onOpenHireSpecialist?: (() => void) | undefined;
}

interface SwitchFeedback {
  readonly tone: "success" | "warning";
  readonly message: string;
}

interface PendingLeaveState {
  readonly action: PendingLeaveAction;
  readonly originScopeKey: string;
  readonly originDirtySignature: string;
}

type PendingLeaveAction =
  | { readonly kind: "close" }
  | { readonly kind: "collapse_pipeline" }
  | { readonly kind: "select_scope_tab"; readonly tab: WorkflowBoardScopeTab }
  | { readonly kind: "open_room" }
  | { readonly kind: "open_thread_settings" }
  | { readonly kind: "configure_workflow" }
  | { readonly kind: "hire_specialist" }
  | { readonly kind: "open_member_thread"; readonly ref: ScopedThreadRef }
  | { readonly kind: "open_member_role_profile"; readonly member: RoomMember };

function modelFamilyBadgeClass(family: ModelFamily): string {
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

function buildSelectionForOption(
  option: SelectableModelOption,
  providers: readonly ServerProvider[],
): ModelSelection {
  if (
    option.driverKind === "codex" ||
    option.driverKind === "antigravity" ||
    option.driverKind === "claudeAgent"
  ) {
    const entries = toAvailableProviderModelEntries(providers, null, null);
    const resolved = resolveSquadModelSelection(
      {
        driverKind: option.driverKind,
        model: option.modelId,
        displayName: option.label,
        effort: "high",
        ...(option.driverKind === "codex" ? { serviceTier: "default" } : {}),
      },
      entries,
      providers,
      { allowFallback: false, allowScarceFallback: true },
    );
    if (resolved) return resolved;
  }
  return {
    instanceId: option.providerInstanceId,
    model: option.modelId,
  };
}

function resolveStepStatus(
  run: RoomWorkflowRunState | null,
  nodeIndex: number,
): "completed" | "running" | "failed" | "paused" | "waiting" | "idle" {
  if (!run) return "idle";
  if (run.status === "completed") return "completed";
  if (nodeIndex < run.currentNodeIndex) return "completed";
  if (nodeIndex > run.currentNodeIndex) return "idle";
  if (run.status === "failed") return "failed";
  if (run.status === "paused") return "paused";
  if (
    run.status === "waiting_escalation" ||
    run.status === "waiting_human_gate" ||
    run.status === "waiting_race_pick" ||
    run.status === "waiting_step_confirm"
  ) {
    return "waiting";
  }
  return "running";
}

function buildDriverByInstanceMap(
  providers: readonly ServerProvider[],
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const provider of providers) {
    map.set(provider.instanceId, provider.driver);
  }
  return map;
}

function findProviderModelLabel(
  providers: readonly ServerProvider[],
  instanceId: string,
  modelId: string,
): string | null {
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  const model = provider?.models.find((candidate) => candidate.slug === modelId);
  return model?.name?.trim() || null;
}

interface ContextCountOverride {
  readonly count: number;
  readonly shell: EnvironmentThreadShell | undefined;
}

interface LightenSession {
  readonly open: boolean;
}

interface LightenRequest {
  readonly session: LightenSession;
  readonly seq: number;
  readonly inFlight: boolean;
}

export function DepartmentWorkflowBoardDialog({
  open,
  onOpenChange,
  title,
  icon = "code",
  color = "blue",
  room,
  fallbackMembers = [],
  members = [],
  threadShellByKey,
  providersByEnvironment,
  serverSettings,
  activeWorkflowMessage,
  scopeTabs,
  activeScopeTabId,
  onSelectScopeTab,
  serverWorkflowGraphScopeKey = null,
  serverWorkflowGraphEnvironmentId,
  serverWorkflowGraph = null,
  serverWorkflowGraphLoading = false,
  serverWorkflowGraphWritable = true,
  canOperate = true,
  onSaveServerWorkflowGraph,
  onRollbackServerWorkflowGraph,
  onLightenThreadNow,
  onOpenRoom,
  onOpenMemberThread,
  onOpenMemberRoleProfile,
  onOpenThreadSettings,
  onRetryCurrentStep,
  onPauseWorkflow,
  onResumeWorkflow,
  onUpdateWorkflowConfig,
  onSwitchMemberModel,
  onConfigureWorkflow,
  onOpenHireSpecialist,
}: DepartmentWorkflowBoardDialogProps) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const [switchFeedback, setSwitchFeedback] = useState<SwitchFeedback | null>(null);
  const [switchingKey, setSwitchingKey] = useState<string | null>(null);
  const [mutatingByScopeKey, setMutatingByScopeKey] = useState<Readonly<Record<string, boolean>>>(
    {},
  );
  const [contextCounts, setContextCounts] = useState(() => ({
    session: { open },
    overrides: new Map<string, ContextCountOverride>(),
    inFlight: new Set<string>(),
  }));
  const latestRequestByThreadKey = useRef(new Map<string, LightenRequest>());
  const committedLightenBoard = useRef<{
    readonly session: LightenSession;
    readonly shells: ReadonlyMap<string, EnvironmentThreadShell | undefined>;
  } | null>(null);
  const [draftsByScopeKey, setDraftsByScopeKey] = useState<
    Readonly<Record<string, WorkflowGraphScopeDraft>>
  >({});
  const [draftEscalationPolicyByScopeKey, setDraftEscalationPolicyByScopeKey] = useState<
    Readonly<Record<string, WorkflowGraphEscalationPolicy>>
  >({});
  const [isPipelineExpanded, setIsPipelineExpanded] = useState(false);
  const [pendingLeaveState, setPendingLeaveState] = useState<PendingLeaveState | null>(null);

  const Icon = SIDEBAR_DEPARTMENT_ICONS[icon] ?? Code2Icon;
  const accentHex = CHARACTER_ACCENT_HEX[color];

  const roomMembers = room ? room.members : fallbackMembers;
  const shellsByThreadKey = new Map(
    roomMembers.map((member) => [scopedThreadKey(member.ref), threadShellByKey.get(member.key)]),
  );
  const { session } = contextCounts;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pending RPCs need the latest committed shell snapshots and an unmount guard.
  useLayoutEffect(() => {
    committedLightenBoard.current = open ? { session, shells: shellsByThreadKey } : null;
    return () => {
      committedLightenBoard.current = null;
    };
  }, [open, session, shellsByThreadKey]);

  if (session.open !== open) {
    setContextCounts({ session: { open }, overrides: new Map(), inFlight: new Set() });
  } else if (contextCounts.overrides.size > 0) {
    const overrides = new Map(contextCounts.overrides);
    for (const [threadKey, override] of overrides) {
      if (
        !shellsByThreadKey.has(threadKey) ||
        shellsByThreadKey.get(threadKey) !== override.shell
      ) {
        overrides.delete(threadKey);
      }
    }
    if (overrides.size !== contextCounts.overrides.size) {
      setContextCounts({ ...contextCounts, overrides });
    }
  }
  const workflow = room?.workflow ?? null;
  const activeRun = activeWorkflowMessage?.workflowRun ?? null;
  const displayNodes: readonly RoomWorkflowNode[] = activeRun?.nodes ?? workflow?.nodes ?? [];
  const isGraphWritable = canOperate && serverWorkflowGraphWritable;

  const scopeKey =
    serverWorkflowGraphScopeKey ??
    (serverWorkflowGraph
      ? `${serverWorkflowGraph.projectId}:${serverWorkflowGraph.scope}:${serverWorkflowGraph.departmentId ?? "root"}`
      : (activeScopeTabId ?? "default"));
  const isCurrentScopeMutating = Boolean(mutatingByScopeKey[scopeKey]);

  const storedScopeDraft = draftsByScopeKey[scopeKey];
  const canReuseStoredDraft =
    storedScopeDraft !== undefined &&
    (storedScopeDraft.dirty ||
      ((storedScopeDraft.undoStack.length > 0 || storedScopeDraft.redoStack.length > 0) &&
        storedScopeDraft.baseVersion === (serverWorkflowGraph?.version ?? 0) &&
        storedScopeDraft.baseContentHash === (serverWorkflowGraph?.contentHash ?? null)));
  const activeScopeDraft = canReuseStoredDraft
    ? storedScopeDraft
    : createScopeDraftFromDocument(serverWorkflowGraph);
  const driftState = detectWorkflowGraphDrift(storedScopeDraft, serverWorkflowGraph);

  const activeGraphNodes = activeScopeDraft.current.nodes;
  const activeGraphEdges = activeScopeDraft.current.edges;
  const showInteractiveCanvas = activeGraphNodes.length > 0 || activeScopeDraft.dirty;
  const workflowNodeCount = showInteractiveCanvas ? activeGraphNodes.length : displayNodes.length;

  const baseEscalationPolicy: RoomWorkflowDefinition["escalationPolicy"] = showInteractiveCanvas
    ? (serverWorkflowGraph?.escalationPolicy ?? "hybrid")
    : (workflow?.escalationPolicy ?? activeRun?.escalationPolicy ?? "hybrid");
  const draftPolicyForCurrentScope = draftEscalationPolicyByScopeKey[scopeKey];
  const currentEscalationPolicy: RoomWorkflowDefinition["escalationPolicy"] =
    draftPolicyForCurrentScope ?? baseEscalationPolicy;
  const isCurrentScopePolicyDirty =
    showInteractiveCanvas &&
    onSaveServerWorkflowGraph !== undefined &&
    draftPolicyForCurrentScope !== undefined &&
    draftPolicyForCurrentScope !== baseEscalationPolicy;

  const dirtyEntries = Object.entries(draftsByScopeKey).filter(([, draft]) => draft.dirty);
  const dirtyPolicyEntries = Object.entries(draftEscalationPolicyByScopeKey).filter(
    ([key]) => key !== scopeKey || isCurrentScopePolicyDirty,
  );
  const hasAnyUnsavedDraft = dirtyEntries.length > 0 || dirtyPolicyEntries.length > 0;
  const dirtySignature = [
    ...dirtyEntries.map(([key, draft]) => `${key}@${draft.revision}`),
    ...dirtyPolicyEntries.map(([key, policy]) => `${key}#policy=${policy}`),
  ]
    .toSorted()
    .join("|");

  const memberByThreadId = new Map(
    roomMembers.map((member) => [String(member.ref.threadId), member]),
  );
  const serverConflicts =
    activeGraphNodes.length > 0
      ? evaluateWorkflowCrossModelConflicts(activeGraphNodes, activeGraphEdges)
      : [];
  const runtimeStatusByNodeId = mapWorkflowRunNodeStatuses(
    activeGraphNodes,
    activeRun,
    roomMembers,
  );

  const graphEnvironmentId = resolveWorkflowGraphEnvironmentId({
    explicitEnvironmentId: serverWorkflowGraphEnvironmentId,
    scopeKey: serverWorkflowGraphScopeKey,
    roomMembers,
    providersByEnvironment,
  });

  const liveMemberByKey = new Map(members.map((entry) => [entry.member.key, entry]));
  const memberByKey = new Map(roomMembers.map((member) => [member.key, member]));

  const memberModelByKey = new Map<string, ParsedModelDisplay>();
  const memberPhaseByKey = new Map<string, RoomMemberLiveInfo["phase"]>();

  for (const member of roomMembers) {
    const shell = threadShellByKey.get(member.key);
    const envProviders = providersByEnvironment?.get(member.ref.environmentId) ?? [];
    const driverByInstance = buildDriverByInstanceMap(envProviders);
    const driverKind = shell?.modelSelection
      ? (driverByInstance.get(shell.modelSelection.instanceId) ?? null)
      : null;
    const modelLabel = shell?.modelSelection
      ? findProviderModelLabel(
          envProviders,
          shell.modelSelection.instanceId,
          shell.modelSelection.model,
        )
      : null;
    memberModelByKey.set(
      member.key,
      describeModelConfig({
        modelSelection: shell?.modelSelection ?? null,
        driverKind,
        modelLabel,
      }),
    );
    const live = liveMemberByKey.get(member.key);
    if (live) {
      memberPhaseByKey.set(member.key, live.phase);
    }
  }

  const effectiveWorkflowForConflictCheck: RoomWorkflowDefinition | null = workflow
    ? workflow
    : activeRun
      ? {
          id: activeRun.workflowId,
          name: activeRun.workflowName,
          budgetTier: "balanced",
          escalationPolicy: activeRun.escalationPolicy,
          nodes: activeRun.nodes,
        }
      : null;

  const conflicts = detectCrossModelReviewConflicts({
    workflow: effectiveWorkflowForConflictCheck,
    members: roomMembers,
    memberModelByKey,
  });

  const handoffIssue = diagnoseWorkflowHandoffIssue({
    run: activeRun,
    ...(activeWorkflowMessage?.deliveries ? { deliveries: activeWorkflowMessage.deliveries } : {}),
    ...(memberPhaseByKey.size > 0 ? { memberPhaseByKey } : {}),
  });

  const autoLightenEnabled = serverSettings?.autoLightenLongThreads ?? true;
  const autoLightenThreshold =
    serverSettings?.autoLightenItemThreshold ?? DEFAULT_AUTO_LIGHTEN_ITEM_THRESHOLD;

  const statusBadge = (() => {
    if (!activeRun) {
      return null;
    }
    switch (activeRun.status) {
      case "running":
        return handoffIssue
          ? { label: gt("Broken handoff"), className: "bg-warning/16 text-warning" }
          : { label: gt("Running"), className: "bg-primary/14 text-primary" };
      case "paused":
        return { label: gt("Paused"), className: "bg-muted text-muted-foreground" };
      case "waiting_escalation":
        return { label: gt("Escalation needed"), className: "bg-warning/16 text-warning" };
      case "waiting_human_gate":
        return { label: gt("Owner sign-off"), className: "bg-success/14 text-success" };
      case "waiting_race_pick":
        return { label: gt("Race ready"), className: "bg-warning/14 text-warning" };
      case "waiting_step_confirm":
        return { label: gt("Step confirmation"), className: "bg-info/14 text-info" };
      case "completed":
        return { label: gt("Completed"), className: "bg-success/14 text-success" };
      case "failed":
        return { label: gt("Failed"), className: "bg-destructive/14 text-destructive" };
      case "cancelled":
        return { label: gt("Cancelled"), className: "bg-muted text-muted-foreground" };
    }
  })();

  function setScopeMutating(targetScopeKey: string, mutating: boolean) {
    setMutatingByScopeKey((previous) => {
      if (mutating) {
        if (previous[targetScopeKey]) return previous;
        return { ...previous, [targetScopeKey]: true };
      }
      if (!(targetScopeKey in previous)) return previous;
      const next = { ...previous };
      delete next[targetScopeKey];
      return next;
    });
  }

  function clearScopeDraft(targetScopeKey: string) {
    setPendingLeaveState(null);
    setDraftsByScopeKey((previous) => {
      if (!(targetScopeKey in previous)) return previous;
      const next = { ...previous };
      delete next[targetScopeKey];
      return next;
    });
    setDraftEscalationPolicyByScopeKey((previous) => {
      if (!(targetScopeKey in previous)) return previous;
      const next = { ...previous };
      delete next[targetScopeKey];
      return next;
    });
  }

  function clearScopeDraftIfUnchanged(
    targetScopeKey: string,
    submittedRevision: number,
    submittedPolicy?: WorkflowGraphEscalationPolicy,
  ) {
    setPendingLeaveState(null);
    setDraftsByScopeKey((previous) => {
      const existing = previous[targetScopeKey];
      if (!existing) return previous;
      // Never swallow edits recorded after the in-flight mutation was submitted.
      if (existing.revision !== submittedRevision) return previous;
      const next = { ...previous };
      delete next[targetScopeKey];
      return next;
    });
    if (submittedPolicy !== undefined) {
      setDraftEscalationPolicyByScopeKey((previous) => {
        const existing = previous[targetScopeKey];
        if (existing === undefined || existing !== submittedPolicy) return previous;
        const next = { ...previous };
        delete next[targetScopeKey];
        return next;
      });
    }
  }

  function executeLeaveAction(action: PendingLeaveAction) {
    switch (action.kind) {
      case "close":
        setIsPipelineExpanded(false);
        onOpenChange(false);
        return;
      case "collapse_pipeline":
        setIsPipelineExpanded(false);
        return;
      case "select_scope_tab":
        onSelectScopeTab?.(action.tab);
        return;
      case "open_room":
        setIsPipelineExpanded(false);
        onOpenChange(false);
        onOpenRoom?.();
        return;
      case "open_thread_settings":
        setIsPipelineExpanded(false);
        onOpenChange(false);
        onOpenThreadSettings?.();
        return;
      case "configure_workflow":
        setIsPipelineExpanded(false);
        onOpenChange(false);
        onConfigureWorkflow?.();
        return;
      case "hire_specialist":
        onOpenHireSpecialist?.();
        return;
      case "open_member_thread":
        setIsPipelineExpanded(false);
        onOpenChange(false);
        onOpenMemberThread?.(action.ref);
        return;
      case "open_member_role_profile":
        if (onOpenMemberRoleProfile) {
          onOpenMemberRoleProfile(action.member);
          return;
        }
        setIsPipelineExpanded(false);
        onOpenChange(false);
        openRoleProfileDialog({
          threadRef: action.member.ref,
          threadTitle: `@${action.member.alias}`,
        });
        return;
    }
  }

  function requestLeaveOrRun(action: PendingLeaveAction) {
    if (hasAnyUnsavedDraft) {
      setPendingLeaveState({
        action,
        originScopeKey: scopeKey,
        originDirtySignature: dirtySignature,
      });
      return;
    }
    setPendingLeaveState(null);
    executeLeaveAction(action);
  }

  const activePendingLeave =
    pendingLeaveState !== null &&
    hasAnyUnsavedDraft &&
    pendingLeaveState.originScopeKey === scopeKey &&
    pendingLeaveState.originDirtySignature === dirtySignature
      ? pendingLeaveState
      : null;

  function handleConfirmDiscardAndLeave() {
    if (!activePendingLeave) {
      setPendingLeaveState(null);
      return;
    }
    const action = activePendingLeave.action;
    setDraftsByScopeKey({});
    setDraftEscalationPolicyByScopeKey({});
    setPendingLeaveState(null);
    executeLeaveAction(action);
  }

  function handleDialogOpenChange(nextOpen: boolean) {
    if (!nextOpen) {
      requestLeaveOrRun({ kind: "close" });
      return;
    }
    onOpenChange(nextOpen);
  }

  function handleRetryCurrentStepGuarded(messageId: string) {
    if (!canOperate || !onRetryCurrentStep) return;
    onRetryCurrentStep(messageId);
  }

  function handlePauseWorkflowGuarded(messageId: string) {
    if (!canOperate || !onPauseWorkflow) return;
    onPauseWorkflow(messageId);
  }

  function handleResumeWorkflowGuarded(messageId: string) {
    if (!canOperate || !onResumeWorkflow) return;
    onResumeWorkflow(messageId);
  }

  function mutateCurrentScopeDraft(
    updater: (current: WorkflowGraphDraftSnapshot) => WorkflowGraphDraftSnapshot,
  ) {
    if (!isGraphWritable || isCurrentScopeMutating) return;
    setPendingLeaveState(null);
    setDraftsByScopeKey((previous) => {
      const existing = previous[scopeKey];
      const baseDraft =
        existing &&
        (existing.dirty ||
          ((existing.undoStack.length > 0 || existing.redoStack.length > 0) &&
            existing.baseVersion === (serverWorkflowGraph?.version ?? 0) &&
            existing.baseContentHash === (serverWorkflowGraph?.contentHash ?? null)))
          ? existing
          : createScopeDraftFromDocument(serverWorkflowGraph);
      const nextSnapshot = updater(baseDraft.current);
      const nextDraft = commitDraftMutation(baseDraft, nextSnapshot);
      if (nextDraft === baseDraft) return previous;
      return {
        ...previous,
        [scopeKey]: nextDraft,
      };
    });
  }

  function handleAddCanvasNode(defaultLabel: string): string {
    if (!isGraphWritable || isCurrentScopeMutating) return "";
    const graphEnvProviders = providersByEnvironment
      ? graphEnvironmentId
        ? (providersByEnvironment.get(graphEnvironmentId) ?? [])
        : []
      : undefined;
    const created = createWorkflowGraphNode({
      existingNodes: activeGraphNodes,
      label: defaultLabel,
      roleKind: "implementer",
      providers: graphEnvProviders,
      resolve: resolveMessage,
    });
    mutateCurrentScopeDraft((current) => addWorkflowGraphNode(current, created));
    return created.id;
  }

  function handleUpdateCanvasNode(nodeId: string, patch: Partial<Omit<WorkflowGraphNode, "id">>) {
    mutateCurrentScopeDraft((current) => {
      let effectivePatch = patch;
      if (patch.threadId !== undefined && patch.model === undefined && providersByEnvironment) {
        const existingNode = current.nodes.find((node) => node.id === nodeId);
        const boundMember =
          patch.threadId !== null ? memberByThreadId.get(String(patch.threadId)) : undefined;
        const targetEnvId =
          patch.threadId !== null ? (boundMember?.ref.environmentId ?? null) : graphEnvironmentId;
        if (existingNode && targetEnvId) {
          const targetEnvProviders = providersByEnvironment.get(targetEnvId) ?? [];
          const targetOptions = listSelectableModelsForEnvironment(targetEnvProviders);
          const currentModelStillValid =
            Boolean(existingNode.model) &&
            targetOptions.some(
              (option) =>
                option.modelId === existingNode.model &&
                (!existingNode.driverKind || option.driverKind === existingNode.driverKind),
            );
          if (!currentModelStillValid) {
            const memberShell = boundMember ? threadShellByKey.get(boundMember.key) : undefined;
            const memberShellModel = memberShell?.modelSelection?.model ?? null;
            const matchedMemberOption = memberShellModel
              ? (targetOptions.find(
                  (option) =>
                    option.modelId === memberShellModel &&
                    !isScarceWorkflowModel({ slug: option.modelId, name: option.label }),
                ) ?? null)
              : null;
            const fallbackDefaults = matchedMemberOption
              ? {
                  driverKind: matchedMemberOption.driverKind,
                  model: matchedMemberOption.modelId,
                  effort:
                    matchedMemberOption.driverKind === "codex" ||
                    matchedMemberOption.driverKind === "antigravity"
                      ? "high"
                      : null,
                  serviceTier: matchedMemberOption.driverKind === "codex" ? "default" : null,
                }
              : pickAvailableNodeModelDefaults({
                  roleKind: existingNode.roleKind,
                  providers: targetEnvProviders,
                });
            effectivePatch = {
              ...patch,
              ...fallbackDefaults,
            };
          }
        }
      }
      return updateWorkflowGraphNode(current, nodeId, effectivePatch);
    });
  }

  function handleDeleteCanvasNode(nodeId: string) {
    mutateCurrentScopeDraft((current) => removeWorkflowGraphNode(current, nodeId));
  }

  function handleMoveCanvasNodes(positionsById: ReadonlyMap<string, WorkflowGraphPosition>) {
    mutateCurrentScopeDraft((current) => moveWorkflowGraphNodes(current, positionsById));
  }

  function handleConnectCanvasEdge(input: { readonly source: string; readonly target: string }): {
    readonly ok: boolean;
    readonly rejectedReason?: "self_loop" | "duplicate" | "missing_node";
  } {
    if (!isGraphWritable || isCurrentScopeMutating) return { ok: false };
    const preview = addWorkflowGraphEdge(activeScopeDraft.current, input);
    if (!preview.edge) {
      return {
        ok: false,
        ...(preview.rejectedReason ? { rejectedReason: preview.rejectedReason } : {}),
      };
    }
    mutateCurrentScopeDraft((current) => {
      const result = addWorkflowGraphEdge(current, input);
      return result.edge ? result.snapshot : current;
    });
    return { ok: true };
  }

  function handleReconnectCanvasEdge(
    edgeId: string,
    next: { readonly source: string; readonly target: string },
  ): {
    readonly ok: boolean;
    readonly rejectedReason?: "self_loop" | "duplicate" | "missing_node";
  } {
    if (!isGraphWritable || isCurrentScopeMutating) return { ok: false };
    const preview = reconnectWorkflowGraphEdge(activeScopeDraft.current, edgeId, next);
    if (!preview.edge) {
      return {
        ok: false,
        ...(preview.rejectedReason ? { rejectedReason: preview.rejectedReason } : {}),
      };
    }
    mutateCurrentScopeDraft((current) => {
      const result = reconnectWorkflowGraphEdge(current, edgeId, next);
      return result.edge ? result.snapshot : current;
    });
    return { ok: true };
  }

  function handleUpdateCanvasEdge(
    edgeId: string,
    patch: { readonly kind?: WorkflowGraphEdgeKind; readonly label?: string | null },
  ) {
    mutateCurrentScopeDraft((current) => {
      const result = updateWorkflowGraphEdge(current, edgeId, patch);
      return result.edge ? result.snapshot : current;
    });
  }

  function handleDeleteCanvasEdge(edgeId: string) {
    mutateCurrentScopeDraft((current) => removeWorkflowGraphEdge(current, edgeId));
  }

  function handleApplyCanvasLayout(mode: WorkflowCanvasLayoutMode) {
    mutateCurrentScopeDraft((current) => ({
      nodes: applyWorkflowCanvasLayout(current.nodes, current.edges, mode),
      edges: current.edges,
    }));
  }

  function handleUndoCanvas() {
    if (!isGraphWritable || isCurrentScopeMutating) return;
    setPendingLeaveState(null);
    setDraftsByScopeKey((previous) => {
      const existing = previous[scopeKey];
      if (!existing || existing.undoStack.length === 0) return previous;
      return {
        ...previous,
        [scopeKey]: undoScopeDraft(existing),
      };
    });
  }

  function handleRedoCanvas() {
    if (!isGraphWritable || isCurrentScopeMutating) return;
    setPendingLeaveState(null);
    setDraftsByScopeKey((previous) => {
      const existing = previous[scopeKey];
      if (!existing || existing.redoStack.length === 0) return previous;
      return {
        ...previous,
        [scopeKey]: redoScopeDraft(existing),
      };
    });
  }

  function handleDiscardCanvasDraft() {
    if (isCurrentScopeMutating) return;
    clearScopeDraft(scopeKey);
  }

  async function handleSaveCanvasDraft() {
    if (!onSaveServerWorkflowGraph || !isGraphWritable || isCurrentScopeMutating) return;
    const capturedScopeKey = scopeKey;
    const submittedRevision = activeScopeDraft.revision;
    const submittedPolicy = currentEscalationPolicy;
    const sanitized = sanitizeWorkflowGraphForSave({
      nodes: activeGraphNodes,
      edges: activeGraphEdges,
    });
    const expectedHash = activeScopeDraft.baseContentHash;
    setScopeMutating(capturedScopeKey, true);
    let saved: WorkflowGraphDocument | null = null;
    try {
      const result = await onSaveServerWorkflowGraph({
        name: serverWorkflowGraph?.name ?? title,
        nodes: sanitized.nodes,
        edges: sanitized.edges,
        escalationPolicy: submittedPolicy,
        expectedHash,
      });
      saved = result ?? null;
    } catch {
      saved = null;
    }
    setScopeMutating(capturedScopeKey, false);
    if (saved) {
      clearScopeDraftIfUnchanged(capturedScopeKey, submittedRevision, submittedPolicy);
      toastManager.add({
        type: "success",
        title: gt("Workflow saved"),
        description: gt("Saved v{version} with {count} stages.", {
          version: saved.version,
          count: saved.nodes.length,
        }),
      });
    }
  }

  async function handleGenerateInitialGraph(templateId: WorkflowDraftTemplateId) {
    if (!onSaveServerWorkflowGraph || !isGraphWritable || isCurrentScopeMutating) return;
    const capturedScopeKey = scopeKey;
    const submittedRevision = activeScopeDraft.revision;
    const submittedPolicy = draftPolicyForCurrentScope;
    const draft = generateWorkflowGraphDraft({
      templateId,
      scopeTitle: title,
      members: roomMembers,
      threadShellByKey,
      providersByEnvironment,
      resolve: resolveMessage,
    });
    setScopeMutating(capturedScopeKey, true);
    try {
      const saved = await onSaveServerWorkflowGraph({
        name: draft.name,
        nodes: draft.nodes,
        edges: draft.edges,
        escalationPolicy: draft.escalationPolicy,
        expectedHash: serverWorkflowGraph?.contentHash ?? null,
      });
      if (saved) {
        clearScopeDraftIfUnchanged(capturedScopeKey, submittedRevision, submittedPolicy);
        toastManager.add({
          type: "success",
          title: gt("Workflow draft saved"),
          description: gt("Created v{version} with {count} stages.", {
            version: saved.version,
            count: saved.nodes.length,
          }),
        });
      }
      setScopeMutating(capturedScopeKey, false);
    } catch (error) {
      setScopeMutating(capturedScopeKey, false);
      throw error;
    }
  }

  async function handleRollbackVersion(nextVersionRaw: string | null) {
    if (
      !nextVersionRaw ||
      !onRollbackServerWorkflowGraph ||
      !isGraphWritable ||
      isCurrentScopeMutating
    ) {
      return;
    }
    const targetVersion = Number.parseInt(nextVersionRaw, 10);
    if (!Number.isInteger(targetVersion) || targetVersion <= 0) return;
    const capturedScopeKey = scopeKey;
    const submittedRevision = activeScopeDraft.revision;
    const submittedPolicy = draftPolicyForCurrentScope;
    setScopeMutating(capturedScopeKey, true);
    try {
      const restored = await onRollbackServerWorkflowGraph(
        targetVersion,
        serverWorkflowGraph?.contentHash ?? null,
      );
      if (restored) {
        clearScopeDraftIfUnchanged(capturedScopeKey, submittedRevision, submittedPolicy);
        toastManager.add({
          type: "success",
          title: gt("Workflow rolled back"),
          description: gt("Restored version v{restored} as v{current}.", {
            restored: targetVersion,
            current: restored.version,
          }),
        });
      }
      setScopeMutating(capturedScopeKey, false);
    } catch (error) {
      setScopeMutating(capturedScopeKey, false);
      throw error;
    }
  }

  async function handleFixServerCrossModelConflict(conflict: WorkflowGraphCrossModelConflict) {
    if (!isGraphWritable || isCurrentScopeMutating) {
      return;
    }
    const targetNode = activeGraphNodes.find((node) => node.id === conflict.targetNodeId);
    const boundMember = targetNode?.threadId
      ? memberByThreadId.get(String(targetNode.threadId))
      : undefined;

    // Pre-validate that a non-scarce heterogeneous model candidate exists before saving or switching.
    let resolvedSelection: ModelSelection | null = null;
    if (boundMember && onSwitchMemberModel) {
      const envProviders = providersByEnvironment?.get(boundMember.ref.environmentId) ?? [];
      const available = toAvailableProviderModelEntries(envProviders, null, null);
      resolvedSelection = resolveSquadModelSelection(
        {
          driverKind:
            conflict.recommendation.driverKind === "antigravity" ? "antigravity" : "codex",
          model: conflict.recommendation.model,
          displayName: conflict.recommendation.displayName,
          effort: conflict.recommendation.effort === "xhigh" ? "xhigh" : "high",
          ...(conflict.recommendation.serviceTier === "default"
            ? { serviceTier: "default" as const }
            : {}),
        },
        available,
        envProviders,
        { allowFallback: false, allowScarceFallback: false },
      );
      if (resolvedSelection === null) {
        setSwitchFeedback({
          tone: "warning",
          message: gt(
            "Cannot switch @{reviewer} automatically: {model} is unavailable in this environment. Enable its provider in Settings or pick another model manually.",
            {
              reviewer: boundMember.alias,
              model: conflict.recommendation.displayName,
            },
          ),
        });
        return;
      }
    }

    if (activeScopeDraft.dirty || isCurrentScopePolicyDirty) {
      mutateCurrentScopeDraft((current) => ({
        nodes: applyCrossModelConflictFix(current.nodes, conflict),
        edges: current.edges,
      }));
      setSwitchFeedback({
        tone: "success",
        message: gt("Updated {node} in draft to {model}. Click Save changes to persist.", {
          node: conflict.targetLabel,
          model: conflict.recommendation.displayName,
        }),
      });
      return;
    }

    if (!serverWorkflowGraph || !onSaveServerWorkflowGraph) {
      return;
    }

    const capturedScopeKey = scopeKey;
    const submittedRevision = activeScopeDraft.revision;
    const fixedNodes = applyCrossModelConflictFix(serverWorkflowGraph.nodes, conflict);
    setScopeMutating(capturedScopeKey, true);
    try {
      const saved = await onSaveServerWorkflowGraph({
        name: serverWorkflowGraph.name ?? null,
        nodes: fixedNodes,
        edges: serverWorkflowGraph.edges,
        escalationPolicy: serverWorkflowGraph.escalationPolicy,
        expectedHash: serverWorkflowGraph.contentHash,
      });
      if (!saved) {
        setScopeMutating(capturedScopeKey, false);
        return;
      }
      clearScopeDraftIfUnchanged(capturedScopeKey, submittedRevision);

      if (boundMember && onSwitchMemberModel && resolvedSelection !== null) {
        let switched = false;
        try {
          switched = (await onSwitchMemberModel(boundMember, resolvedSelection)) === true;
        } catch {
          switched = false;
        }
        if (!switched) {
          setSwitchFeedback({
            tone: "warning",
            message: gt(
              "Workflow graph updated, but could not switch @{member} to {model}. Switch the thread model manually.",
              {
                member: boundMember.alias,
                model: conflict.recommendation.displayName,
              },
            ),
          });
          setScopeMutating(capturedScopeKey, false);
          return;
        }
      }

      setSwitchFeedback({
        tone: "success",
        message: gt("Switched {node} to {model} for cross-model review.", {
          node: conflict.targetLabel,
          model: conflict.recommendation.displayName,
        }),
      });
      setScopeMutating(capturedScopeKey, false);
    } catch (error) {
      setScopeMutating(capturedScopeKey, false);
      throw error;
    }
  }

  function describeLightenRejection(
    reason: LightenThreadNowReason | undefined,
    fallback: string,
  ): string {
    switch (reason) {
      case "not_found":
        return gt("This thread could not be found.");
      case "deleted":
        return gt("This thread has been deleted.");
      case "archived":
        return gt("Restore this thread from the archive before lightening it.");
      case "settled":
        return gt("Reopen this thread before lightening it.");
      case "not_top_level":
        return gt("Only main threads can be lightened.");
      case "snoozed":
        return gt("Unsnooze this thread before lightening it.");
      case "provider_disabled":
        return gt("This thread's AI provider is turned off for this project.");
      case "busy_run":
        return gt("Wait for this thread to finish its current or queued work, then try again.");
      case "pending_plan":
        return gt("Review the proposed plan in this thread before lightening it.");
      case "pending_request":
        return gt("This thread is waiting for your approval or input.");
      case "pending_transfer":
        return gt("This thread is still transferring its context. Try again when it finishes.");
      case "blocked_wait":
        return gt("This thread is waiting for another thread to finish.");
      case "unsettled_checkpoint":
        return gt("This thread is still saving a checkpoint. Try again in a moment.");
      case "active_subagent":
        return gt("Wait for this thread's subagents to finish before lightening it.");
      case "pending_background_work":
        return gt("This thread still has background work or monitoring in progress.");
      case "no_completed_runs":
        return gt("This thread needs to finish a run before it can be lightened.");
      case "already_lightened":
        return gt("This thread is already using a fresh context, so no reset is needed.");
      case "dispatch_failed":
        return gt("Could not start lightening this thread. Please try again.");
      default:
        return fallback;
    }
  }

  async function handleLightenNow(member: RoomMember) {
    if (!onLightenThreadNow || !canOperate) return;
    const threadKey = scopedThreadKey(member.ref);
    const board = committedLightenBoard.current;
    if (!board?.shells.has(threadKey)) return;
    const { session } = board;
    const previous = latestRequestByThreadKey.current.get(threadKey);
    if (previous?.session === session && previous.inFlight) return;

    // The shell store reuses the presented object for an unchanged snapshot.
    const shell = board.shells.get(threadKey);
    const seq = (previous?.seq ?? 0) + 1;
    latestRequestByThreadKey.current.set(threadKey, { session, seq, inFlight: true });
    setContextCounts((current) => ({
      ...current,
      inFlight: new Set(current.inFlight).add(threadKey),
    }));

    function settleRequest() {
      const currentBoard = committedLightenBoard.current;
      const latest = latestRequestByThreadKey.current.get(threadKey);
      if (currentBoard?.session !== session || latest?.seq !== seq) return null;
      latestRequestByThreadKey.current.set(threadKey, { session, seq, inFlight: false });
      setContextCounts((current) => {
        if (current.session !== session) return current;
        const inFlight = new Set(current.inFlight);
        inFlight.delete(threadKey);
        return { ...current, inFlight };
      });
      return currentBoard;
    }

    let result: LightenThreadNowResult | null | void;
    try {
      result = await onLightenThreadNow(member);
    } catch (error) {
      if (settleRequest()) throw error;
      return;
    }

    const currentBoard = settleRequest();
    if (!currentBoard || !result) return;
    const { activeContextItemCount: count, reason } = result;
    if (
      currentBoard.shells.has(threadKey) &&
      currentBoard.shells.get(threadKey) === shell &&
      result.threadId === member.ref.threadId &&
      reason !== "not_found" &&
      reason !== "dispatch_failed" &&
      Number.isSafeInteger(count) &&
      count >= 0
    ) {
      setContextCounts((current) => {
        if (current.session !== session) return current;
        const overrides = new Map(current.overrides);
        if (count === (shell?.activeContextItemCount ?? shell?.itemCount ?? 0)) {
          overrides.delete(threadKey);
        } else {
          overrides.set(threadKey, { count, shell });
        }
        return { ...current, overrides };
      });
    }
    if (result.lightened) {
      toastManager.add({
        type: "success",
        title: gt("Lightened @{member}", { member: member.alias }),
        description: gt("Started a fresh context handoff for @{member}.", {
          member: member.alias,
        }),
      });
    } else {
      toastManager.add({
        type: "warning",
        title: gt("Cannot lighten @{member} right now", { member: member.alias }),
        description: describeLightenRejection(reason, result.message),
      });
    }
  }

  function renderNodeKindLabel(kind: RoomWorkflowNode["kind"]): string {
    switch (kind) {
      case "race":
        return gt("Race");
      case "handoff":
        return gt("Handoff");
      case "review":
        return gt("Review loop");
      case "human_gate":
        return gt("Owner sign-off");
    }
  }

  function handleCrossModelSwitch(conflict: CrossModelReviewConflict) {
    if (!canOperate) return;
    const reviewer = memberByKey.get(conflict.reviewerMemberKey);
    if (!reviewer || !onSwitchMemberModel) {
      setSwitchFeedback({
        tone: "warning",
        message: gt("Reviewer thread is unavailable for model switching."),
      });
      return;
    }

    const envProviders = providersByEnvironment?.get(reviewer.ref.environmentId) ?? [];
    const available = toAvailableProviderModelEntries(envProviders, null, null);
    const resolved = resolveSquadModelSelection(conflict.recommendedSpec, available, envProviders, {
      allowFallback: false,
      allowScarceFallback: false,
    });

    if (!resolved) {
      setSwitchFeedback({
        tone: "warning",
        message: gt(
          "Cannot switch @{reviewer} automatically: {model} is unavailable in this environment. Enable its provider in Settings or pick another model manually.",
          {
            reviewer: conflict.reviewerAlias,
            model: conflict.recommendedSpec.displayName,
          },
        ),
      });
      return;
    }

    const opKey = `${conflict.nodeId}:${conflict.reviewerMemberKey}`;
    setSwitchingKey(opKey);
    Promise.resolve(onSwitchMemberModel(reviewer, resolved)).then(
      (ok) => {
        setSwitchingKey(null);
        if (ok === false) {
          setSwitchFeedback({
            tone: "warning",
            message: gt("Failed to switch @{reviewer} to {model}.", {
              reviewer: conflict.reviewerAlias,
              model: conflict.recommendedSpec.displayName,
            }),
          });
          return;
        }
        setSwitchFeedback({
          tone: "success",
          message: gt("Switched @{reviewer} to {model} for cross-model review.", {
            reviewer: conflict.reviewerAlias,
            model: conflict.recommendedSpec.displayName,
          }),
        });
      },
      () => {
        setSwitchingKey(null);
        setSwitchFeedback({
          tone: "warning",
          message: gt("Failed to switch @{reviewer} to {model}.", {
            reviewer: conflict.reviewerAlias,
            model: conflict.recommendedSpec.displayName,
          }),
        });
      },
    );
  }

  function handleManualMemberModelChange(member: RoomMember, nextValue: string) {
    if (!canOperate || !onSwitchMemberModel) return;
    const envProviders = providersByEnvironment?.get(member.ref.environmentId) ?? [];
    const options = listSelectableModelsForEnvironment(envProviders);
    const chosen = options.find((opt) => opt.value === nextValue);
    if (!chosen) return;
    const selection = buildSelectionForOption(chosen, envProviders);
    setSwitchingKey(member.key);
    Promise.resolve(onSwitchMemberModel(member, selection)).then(
      (ok) => {
        setSwitchingKey(null);
        if (ok === false) {
          setSwitchFeedback({
            tone: "warning",
            message: gt("Could not update model for @{member}.", { member: member.alias }),
          });
          return;
        }
        setSwitchFeedback({
          tone: "success",
          message: gt("Updated @{member} to {model}.", {
            member: member.alias,
            model: chosen.label,
          }),
        });
      },
      () => {
        setSwitchingKey(null);
        setSwitchFeedback({
          tone: "warning",
          message: gt("Could not update model for @{member}.", { member: member.alias }),
        });
      },
    );
  }

  const showEscalationPolicySelect =
    showInteractiveCanvas || Boolean(workflow && onUpdateWorkflowConfig);
  const canEditEscalationPolicy = showInteractiveCanvas
    ? Boolean(onSaveServerWorkflowGraph && isGraphWritable && !isCurrentScopeMutating)
    : Boolean(workflow && onUpdateWorkflowConfig && canOperate);

  function handleEscalationPolicyChange(nextPolicy: string | null) {
    if (
      !canEditEscalationPolicy ||
      (nextPolicy !== "hybrid" && nextPolicy !== "notify_only" && nextPolicy !== "auto")
    ) {
      return;
    }
    const typedPolicy: RoomWorkflowDefinition["escalationPolicy"] = nextPolicy;
    if (showInteractiveCanvas) {
      setPendingLeaveState(null);
      setDraftEscalationPolicyByScopeKey((previous) => {
        if (typedPolicy === baseEscalationPolicy) {
          if (!(scopeKey in previous)) return previous;
          const next = { ...previous };
          delete next[scopeKey];
          return next;
        }
        return {
          ...previous,
          [scopeKey]: typedPolicy,
        };
      });
      return;
    }
    if (workflow && onUpdateWorkflowConfig) {
      void onUpdateWorkflowConfig((current) =>
        current ? { ...current, escalationPolicy: typedPolicy } : current,
      );
    }
  }

  const showUnsavedLeaveBanner = activePendingLeave !== null;
  const isCurrentScopeDirty = activeScopeDraft.dirty || isCurrentScopePolicyDirty;
  const escalationPolicyLabel =
    currentEscalationPolicy === "notify_only"
      ? gt("Notify boss only")
      : currentEscalationPolicy === "auto"
        ? gt("Auto rescue")
        : gt("Hybrid (auto Tier-1 + ask)");

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogPopup
        data-testid="department-workflow-board-dialog"
        className={cn(isPipelineExpanded ? "sm:max-w-6xl" : "sm:max-w-3xl")}
      >
        <DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-2 pr-6">
            <div className="flex min-w-0 items-center gap-2.5">
              <span
                aria-hidden
                className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/40"
                style={{ color: accentHex }}
              >
                <Icon className="size-4" />
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <DialogTitle>{title}</DialogTitle>
                  {statusBadge ? (
                    <span
                      data-testid="board-workflow-status-badge"
                      className={cn(
                        "inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-3xs font-medium",
                        statusBadge.className,
                      )}
                    >
                      {statusBadge.label}
                    </span>
                  ) : null}
                </div>
                <DialogDescription>
                  {gt("View team models, edit role personas, and lighten long threads")}
                </DialogDescription>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {activeRun &&
              activeWorkflowMessage &&
              handoffIssue?.canRetryCurrentStep &&
              onRetryCurrentStep ? (
                <Button
                  size="xs"
                  variant="default"
                  data-testid="board-retry-current-step"
                  disabled={!canOperate}
                  onClick={() => handleRetryCurrentStepGuarded(activeWorkflowMessage.id)}
                >
                  <RefreshCwIcon aria-hidden className="size-3" />
                  <T>Resume from this step</T>
                </Button>
              ) : null}
              {activeRun &&
              activeWorkflowMessage &&
              activeRun.status === "paused" &&
              onResumeWorkflow ? (
                <Button
                  size="xs"
                  variant="outline"
                  data-testid="board-resume-workflow"
                  disabled={!canOperate}
                  onClick={() => handleResumeWorkflowGuarded(activeWorkflowMessage.id)}
                >
                  <PlayIcon aria-hidden className="size-3" />
                  <T>Resume</T>
                </Button>
              ) : activeRun &&
                activeWorkflowMessage &&
                (activeRun.status === "running" ||
                  activeRun.status === "waiting_escalation" ||
                  activeRun.status === "waiting_human_gate" ||
                  activeRun.status === "waiting_race_pick" ||
                  activeRun.status === "waiting_step_confirm") &&
                onPauseWorkflow ? (
                <Button
                  size="xs"
                  variant="outline"
                  data-testid="board-pause-workflow"
                  disabled={!canOperate}
                  onClick={() => handlePauseWorkflowGuarded(activeWorkflowMessage.id)}
                >
                  <PauseIcon aria-hidden className="size-3" />
                  <T>Pause</T>
                </Button>
              ) : null}
              <Button
                size="xs"
                variant="outline"
                data-testid="board-toggle-workflow-pipeline"
                aria-expanded={isPipelineExpanded}
                onClick={() => {
                  if (isPipelineExpanded) {
                    requestLeaveOrRun({ kind: "collapse_pipeline" });
                  } else {
                    setIsPipelineExpanded(true);
                  }
                }}
              >
                {isPipelineExpanded ? (
                  <>
                    <ArrowLeftIcon aria-hidden className="size-3" />
                    <T>Back to team overview</T>
                  </>
                ) : (
                  <>
                    <GitBranchIcon aria-hidden className="size-3" />
                    {workflowNodeCount > 0
                      ? gt("Fixed workflow ({count})", { count: workflowNodeCount })
                      : gt("Fixed workflow")}
                  </>
                )}
              </Button>
              {onOpenRoom ? (
                <Button
                  size="xs"
                  variant="secondary"
                  data-testid="board-open-room"
                  onClick={() => requestLeaveOrRun({ kind: "open_room" })}
                >
                  <MessagesSquareIcon aria-hidden className="size-3" />
                  <T>Open group chat</T>
                </Button>
              ) : null}
            </div>
          </div>

          {scopeTabs && scopeTabs.length > 1 ? (
            <div
              role="tablist"
              aria-label={gt("Workflow scope switcher")}
              data-testid="board-scope-tabs"
              className="mt-2 flex flex-wrap items-center gap-1 border-t border-border/60 pt-2"
            >
              {scopeTabs.map((tab) => {
                const isSelected = tab.id === activeScopeTabId;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    data-testid={
                      tab.scope === "project"
                        ? "board-scope-tab-project"
                        : `board-scope-tab-department-${tab.departmentId}`
                    }
                    onClick={() => {
                      if (isSelected) return;
                      requestLeaveOrRun({ kind: "select_scope_tab", tab });
                    }}
                    className={cn(
                      "inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                      isSelected
                        ? "bg-primary/12 text-primary"
                        : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                    )}
                  >
                    <GitBranchIcon aria-hidden className="size-3" />
                    <span>{tab.label}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </DialogHeader>

        {/* Unsaved draft exit guard banner — pinned outside scroll container so it is always visible */}
        {showUnsavedLeaveBanner ? (
          <div
            data-testid="board-unsaved-leave-banner"
            className="mx-6 mt-2 flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/50 bg-warning/12 px-3 py-2 text-xs"
          >
            <div className="flex min-w-0 items-center gap-2">
              <AlertTriangleIcon aria-hidden className="size-4 shrink-0 text-warning" />
              <p className="font-medium text-foreground">
                <T>You have unsaved workflow draft changes. Leaving now will discard your draft.</T>
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                size="xs"
                variant="outline"
                data-testid="board-unsaved-leave-cancel"
                onClick={() => setPendingLeaveState(null)}
              >
                <T>Keep editing</T>
              </Button>
              <Button
                size="xs"
                variant="destructive"
                data-testid="board-unsaved-leave-confirm"
                onClick={handleConfirmDiscardAndLeave}
              >
                <T>Discard draft & continue</T>
              </Button>
            </div>
          </div>
        ) : null}

        <DialogPanel>
          {/* Broken handoff / stall alert bar */}
          {handoffIssue && activeWorkflowMessage ? (
            <div
              data-testid="board-handoff-issue-banner"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs"
            >
              <div className="flex min-w-0 items-start gap-2">
                <AlertTriangleIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
                <div className="min-w-0">
                  <p className="font-medium text-foreground">{handoffIssue.reason}</p>
                </div>
              </div>
              {handoffIssue.canRetryCurrentStep && onRetryCurrentStep ? (
                <Button
                  size="xs"
                  variant="default"
                  data-testid="board-issue-retry-button"
                  disabled={!canOperate}
                  onClick={() => handleRetryCurrentStepGuarded(activeWorkflowMessage.id)}
                >
                  <RefreshCwIcon aria-hidden className="size-3" />
                  <T>Resume from this step</T>
                </Button>
              ) : null}
            </div>
          ) : null}

          {/* 3. Cross-model review isolation warning banner */}
          {conflicts.length > 0 ? (
            <section
              data-testid="cross-model-conflict-banner"
              aria-label={gt("Cross-model review isolation warning")}
              className="space-y-2 rounded-xl border border-warning/45 bg-warning/10 p-3 text-xs"
            >
              <div className="flex items-center gap-2 font-semibold text-warning">
                <ShieldAlertIcon aria-hidden className="size-4 shrink-0" />
                <span>
                  <T>Same-family review detected: switch to cross-model review</T>
                </span>
              </div>
              <div className="space-y-2">
                {conflicts.map((conflict) => {
                  const opKey = `${conflict.nodeId}:${conflict.reviewerMemberKey}`;
                  const familyLabel = formatModelFamilyLabel(conflict.workerFamily);
                  return (
                    <div
                      key={opKey}
                      data-testid={`cross-model-conflict-${conflict.nodeId}-${conflict.reviewerMemberKey}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/25 bg-background/70 px-2.5 py-2"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <p className="font-medium text-foreground">
                          <T>
                            <Var>{conflict.nodeLabel}</Var>: @<Var>{conflict.workerAlias}</Var> (
                            <Var>{conflict.workerModelName}</Var>) and @
                            <Var>{conflict.reviewerAlias}</Var> (
                            <Var>{conflict.reviewerModelName}</Var>) both use{" "}
                            <Var>{familyLabel}</Var>.
                          </T>
                        </p>
                        <p className="text-2xs text-muted-foreground">
                          {conflict.recommendationSummary}
                        </p>
                      </div>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!canOperate || !onSwitchMemberModel || switchingKey === opKey}
                        data-testid={`switch-cross-model-${conflict.nodeId}-${conflict.reviewerMemberKey}`}
                        onClick={() => handleCrossModelSwitch(conflict)}
                      >
                        <ShieldCheckIcon aria-hidden className="size-3" />
                        <T>Switch to cross-model review</T>
                      </Button>
                    </div>
                  );
                })}
              </div>
            </section>
          ) : null}

          {/* 3b. Server workflow graph cross-model review isolation warning banner */}
          {serverConflicts.length > 0 ? (
            <section
              data-testid="server-cross-model-conflict-banner"
              aria-label={gt("Workflow graph cross-model review conflict")}
              className="space-y-2 rounded-xl border border-destructive/45 bg-destructive/10 p-3 text-xs"
            >
              <div className="flex items-center gap-2 font-semibold text-destructive">
                <ShieldAlertIcon aria-hidden className="size-4 shrink-0" />
                <span>
                  {activeScopeDraft.dirty ? (
                    <T>Same-family review conflict detected in workflow draft</T>
                  ) : (
                    <T>Same-family review conflict detected in saved workflow graph</T>
                  )}
                </span>
              </div>
              <div className="space-y-2">
                {serverConflicts.map((conflict) => (
                  <div
                    key={`${conflict.edgeId}:${conflict.targetNodeId}`}
                    data-testid={`server-cross-model-conflict-${conflict.targetNodeId}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/25 bg-background/80 px-2.5 py-2"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <p className="font-medium text-foreground">
                        <T>
                          <Var>{conflict.sourceLabel}</Var> and reviewer{" "}
                          <Var>{conflict.targetLabel}</Var> both use{" "}
                          <Var>{conflict.sourceFamily}</Var>.
                        </T>
                      </p>
                      <p className="text-2xs text-muted-foreground">
                        <T>
                          Recommended heterogeneous reviewer:{" "}
                          <Var>{conflict.recommendation.displayName}</Var>
                        </T>
                      </p>
                    </div>
                    {onSaveServerWorkflowGraph ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!isGraphWritable || isCurrentScopeMutating}
                        data-testid={`fix-server-cross-model-${conflict.targetNodeId}`}
                        onClick={() => {
                          void handleFixServerCrossModelConflict(conflict);
                        }}
                      >
                        <ShieldCheckIcon aria-hidden className="size-3" />
                        <T>Fix cross-model review</T>
                      </Button>
                    ) : null}
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {switchFeedback ? (
            <div
              data-testid="cross-model-switch-feedback"
              data-tone={switchFeedback.tone}
              className={cn(
                "rounded-lg border px-3 py-2 text-xs",
                switchFeedback.tone === "success"
                  ? "border-success/35 bg-success/10 text-success"
                  : "border-warning/40 bg-warning/10 text-warning",
              )}
            >
              {switchFeedback.message}
            </div>
          ) : null}

          {isPipelineExpanded ? (
            <section data-testid="workflow-board-pipeline" className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2 text-xs">
                  <GitBranchIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate font-semibold text-foreground">
                    {serverWorkflowGraph?.name ?? workflow?.name ?? gt("Fixed workflow")}
                  </span>
                  {displayNodes.length > 0 || showInteractiveCanvas ? (
                    <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-3xs text-muted-foreground tabular-nums">
                      <T>
                        <Var>{workflowNodeCount}</Var> stages
                      </T>
                    </span>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {showEscalationPolicySelect ? (
                    <div className="flex items-center gap-1.5">
                      <span className="text-2xs text-muted-foreground">
                        {gt("Escalation", {
                          $context: "label for workflow escalation policy selector",
                        })}
                      </span>
                      <div className="w-44">
                        <Select
                          value={currentEscalationPolicy}
                          onValueChange={handleEscalationPolicyChange}
                          disabled={!canEditEscalationPolicy}
                        >
                          <SelectTrigger
                            size="xs"
                            data-testid="board-escalation-policy-select"
                            aria-label={gt("Escalation policy")}
                          >
                            <SelectValue>{escalationPolicyLabel}</SelectValue>
                          </SelectTrigger>
                          <SelectPopup>
                            <SelectItem value="hybrid">
                              {gt("Hybrid (auto Tier-1 + ask)")}
                            </SelectItem>
                            <SelectItem value="notify_only">{gt("Notify boss only")}</SelectItem>
                            <SelectItem value="auto">{gt("Auto rescue")}</SelectItem>
                          </SelectPopup>
                        </Select>
                      </div>
                    </div>
                  ) : null}
                  {serverWorkflowGraph &&
                  serverWorkflowGraph.version > 0 &&
                  serverWorkflowGraph.history.length > 0 &&
                  onRollbackServerWorkflowGraph ? (
                    <div className="w-40">
                      <Select
                        value=""
                        onValueChange={(value) => {
                          void handleRollbackVersion(value);
                        }}
                        disabled={!isGraphWritable || isCurrentScopeMutating}
                      >
                        <SelectTrigger
                          size="xs"
                          data-testid="board-version-rollback-select"
                          aria-label={gt("Rollback workflow version")}
                        >
                          <HistoryIcon
                            aria-hidden
                            className="size-3 shrink-0 text-muted-foreground"
                          />
                          <SelectValue
                            placeholder={gt("v{version} · Rollback…", {
                              version: serverWorkflowGraph.version,
                            })}
                          />
                        </SelectTrigger>
                        <SelectPopup>
                          {serverWorkflowGraph.history.map((snapshot) => (
                            <SelectItem
                              key={snapshot.version}
                              value={String(snapshot.version)}
                              data-testid={`board-version-option-${snapshot.version}`}
                            >
                              {gt("Restore v{version} ({count} stages)", {
                                version: snapshot.version,
                                count: snapshot.nodes.length,
                              })}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </div>
                  ) : null}
                </div>
              </div>

              {serverWorkflowGraphLoading && displayNodes.length === 0 && !showInteractiveCanvas ? (
                <div
                  data-testid="workflow-board-loading"
                  className="rounded-xl border border-border/60 bg-muted/20 p-4 text-center text-xs text-muted-foreground"
                >
                  <T>Loading workflow graph…</T>
                </div>
              ) : showInteractiveCanvas ? (
                <WorkflowGraphCanvas
                  scopeKey={scopeKey}
                  nodes={activeGraphNodes}
                  edges={activeGraphEdges}
                  version={serverWorkflowGraph?.version ?? 0}
                  dirty={isCurrentScopeDirty}
                  saving={isCurrentScopeMutating}
                  canUndo={activeScopeDraft.undoStack.length > 0}
                  canRedo={activeScopeDraft.redoStack.length > 0}
                  canOperate={canOperate}
                  writable={isGraphWritable}
                  driftState={driftState}
                  conflicts={serverConflicts}
                  runtimeStatusByNodeId={runtimeStatusByNodeId}
                  roomMembers={roomMembers}
                  graphEnvironmentId={graphEnvironmentId}
                  providersByEnvironment={providersByEnvironment}
                  activeWorkflowMessageId={activeWorkflowMessage?.id ?? null}
                  activeRunStatus={activeRun?.status ?? null}
                  canRetryCurrentStep={handoffIssue?.canRetryCurrentStep ?? false}
                  onAddNode={handleAddCanvasNode}
                  onUpdateNode={handleUpdateCanvasNode}
                  onDeleteNode={handleDeleteCanvasNode}
                  onMoveNodes={handleMoveCanvasNodes}
                  onConnectEdge={handleConnectCanvasEdge}
                  onReconnectEdge={handleReconnectCanvasEdge}
                  onUpdateEdge={handleUpdateCanvasEdge}
                  onDeleteEdge={handleDeleteCanvasEdge}
                  onApplyLayout={handleApplyCanvasLayout}
                  onUndo={handleUndoCanvas}
                  onRedo={handleRedoCanvas}
                  onSaveDraft={() => {
                    void handleSaveCanvasDraft();
                  }}
                  onDiscardDraft={handleDiscardCanvasDraft}
                  onReloadLatest={handleDiscardCanvasDraft}
                  onFixConflict={(conflict) => {
                    void handleFixServerCrossModelConflict(conflict);
                  }}
                  onOpenMemberThread={
                    onOpenMemberThread
                      ? (ref) => requestLeaveOrRun({ kind: "open_member_thread", ref })
                      : undefined
                  }
                  onOpenMemberRoleProfile={(member) =>
                    requestLeaveOrRun({ kind: "open_member_role_profile", member })
                  }
                  onOpenHireSpecialist={
                    onOpenHireSpecialist
                      ? () => requestLeaveOrRun({ kind: "hire_specialist" })
                      : undefined
                  }
                  onRetryCurrentStep={
                    onRetryCurrentStep ? handleRetryCurrentStepGuarded : undefined
                  }
                  onPauseWorkflow={onPauseWorkflow ? handlePauseWorkflowGuarded : undefined}
                  onResumeWorkflow={onResumeWorkflow ? handleResumeWorkflowGuarded : undefined}
                />
              ) : displayNodes.length > 0 ? (
                <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                  {displayNodes.map((node, index) => {
                    const stepStatus = resolveStepStatus(activeRun, index);
                    const rejectRound = activeRun?.rejectRoundsByNode[node.id] ?? 0;
                    const maxRounds = node.maxRejectRounds ?? 3;
                    const backupRoute = describeNodeBackupRoute(node);
                    const nodeMembers = node.memberKeys
                      .map((key) => memberByKey.get(key))
                      .filter((member): member is RoomMember => member !== undefined);

                    return (
                      <div
                        key={node.id}
                        data-testid={`workflow-board-node-${node.id}`}
                        data-step-status={stepStatus}
                        className={cn(
                          "flex flex-col gap-2 rounded-xl border bg-card/70 p-3 text-xs",
                          stepStatus === "running" && "border-primary/45",
                          stepStatus === "failed" && "border-destructive/45",
                          stepStatus === "waiting" && "border-warning/45",
                          stepStatus === "completed" && "border-success/35",
                          (stepStatus === "idle" || stepStatus === "paused") && "border-border/75",
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-3xs font-semibold tabular-nums text-foreground">
                              {stepStatus === "completed" ? (
                                <CheckIcon aria-hidden className="size-3 text-success" />
                              ) : (
                                index + 1
                              )}
                            </span>
                            <span className="truncate font-semibold text-foreground">
                              {node.label}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <span className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-muted/40 px-1.5 py-0.5 text-3xs text-muted-foreground">
                              {node.kind === "race" ? (
                                <TrophyIcon aria-hidden className="size-2.5 text-warning" />
                              ) : node.kind === "review" ? (
                                <RotateCcwIcon aria-hidden className="size-2.5 text-warning" />
                              ) : node.kind === "human_gate" ? (
                                <ShieldCheckIcon aria-hidden className="size-2.5 text-success" />
                              ) : (
                                <ArrowRightIcon
                                  aria-hidden
                                  className="size-2.5 text-muted-foreground"
                                />
                              )}
                              {renderNodeKindLabel(node.kind)}
                            </span>
                            {rejectRound > 0 ? (
                              <span className="rounded-full bg-warning/16 px-1.5 py-0.5 text-3xs font-medium text-warning tabular-nums">
                                {gt("Round {round}/{max}", { round: rejectRound, max: maxRounds })}
                              </span>
                            ) : null}
                          </div>
                        </div>

                        {nodeMembers.length > 0 ? (
                          <div className="space-y-2">
                            {nodeMembers.map((member) => {
                              const parsedModel =
                                memberModelByKey.get(member.key) ??
                                describeModelConfig({ modelSelection: null });
                              const shell = threadShellByKey.get(member.key);
                              const envProviders =
                                providersByEnvironment?.get(member.ref.environmentId) ?? [];
                              const selectableModels =
                                listSelectableModelsForEnvironment(envProviders);
                              const currentModelValue = shell?.modelSelection
                                ? `${shell.modelSelection.instanceId}::${shell.modelSelection.model}`
                                : "";
                              const matchedModelOption = selectableModels.find(
                                (opt) => opt.value === currentModelValue,
                              );
                              const currentValueAvailable = matchedModelOption !== undefined;

                              return (
                                <div
                                  key={member.key}
                                  data-testid={`board-node-member-${node.id}-${member.key}`}
                                  className="space-y-1.5 rounded-lg border border-border/60 bg-background/60 p-2"
                                >
                                  <div className="flex items-start justify-between gap-2">
                                    <div className="flex min-w-0 items-center gap-2">
                                      <RoomPelicanAvatar
                                        memberKey={member.key}
                                        accent={member.accent}
                                        alias={member.alias}
                                        title={member.fallbackTitle}
                                        size="sm"
                                      />
                                      <div className="min-w-0">
                                        <p className="truncate font-medium text-foreground">
                                          @{member.alias}
                                        </p>
                                        {member.charter ? (
                                          <p className="line-clamp-2 text-2xs text-muted-foreground">
                                            {member.charter}
                                          </p>
                                        ) : null}
                                      </div>
                                    </div>
                                    <div className="flex shrink-0 items-center gap-0.5">
                                      <Button
                                        size="icon-xs"
                                        variant="ghost"
                                        data-testid={`board-role-profile-${member.key}`}
                                        aria-label={gt("Role profile & memory for @{member}", {
                                          member: member.alias,
                                        })}
                                        title={gt("Role profile & memory (SOUL / MEMORY)")}
                                        onClick={() =>
                                          requestLeaveOrRun({
                                            kind: "open_member_role_profile",
                                            member,
                                          })
                                        }
                                      >
                                        <BookOpenIcon aria-hidden className="size-3" />
                                      </Button>
                                      {onOpenMemberThread ? (
                                        <Button
                                          size="icon-xs"
                                          variant="ghost"
                                          data-testid={`board-open-thread-${member.key}`}
                                          aria-label={gt("Open @{member} thread", {
                                            member: member.alias,
                                          })}
                                          onClick={() =>
                                            requestLeaveOrRun({
                                              kind: "open_member_thread",
                                              ref: member.ref,
                                            })
                                          }
                                        >
                                          <ExternalLinkIcon aria-hidden className="size-3" />
                                        </Button>
                                      ) : null}
                                    </div>
                                  </div>

                                  <div className="flex flex-wrap items-center gap-1">
                                    <span
                                      data-testid={`board-member-family-${member.key}`}
                                      className={cn(
                                        "rounded-full border px-1.5 py-0.25 text-3xs font-medium",
                                        modelFamilyBadgeClass(parsedModel.family),
                                      )}
                                    >
                                      {formatModelFamilyLabel(parsedModel.family)}
                                    </span>
                                    <span
                                      data-testid={`board-member-model-${member.key}`}
                                      className="rounded-md bg-muted/60 px-1.5 py-0.25 text-3xs font-medium text-foreground"
                                    >
                                      {parsedModel.displayName}
                                    </span>
                                    {parsedModel.effort ? (
                                      <span className="rounded-md border border-border/60 px-1.5 py-0.25 text-3xs text-muted-foreground">
                                        {gt("Effort: {effort}", { effort: parsedModel.effort })}
                                      </span>
                                    ) : null}
                                    {parsedModel.serviceTierLabel ? (
                                      <span className="rounded-md border border-border/60 px-1.5 py-0.25 text-3xs text-muted-foreground">
                                        {parsedModel.serviceTierLabel}
                                      </span>
                                    ) : null}
                                  </div>

                                  {onSwitchMemberModel && selectableModels.length > 0 ? (
                                    <div className="pt-0.5">
                                      <Select
                                        value={currentValueAvailable ? currentModelValue : ""}
                                        onValueChange={(value) => {
                                          if (typeof value === "string" && value.length > 0) {
                                            handleManualMemberModelChange(member, value);
                                          }
                                        }}
                                        disabled={!canOperate || switchingKey === member.key}
                                      >
                                        <SelectTrigger
                                          size="xs"
                                          data-testid={`board-member-model-select-${member.key}`}
                                          aria-label={gt("Switch model for @{member}", {
                                            member: member.alias,
                                          })}
                                        >
                                          <SelectValue placeholder={gt("Switch model…")}>
                                            {matchedModelOption?.label ?? undefined}
                                          </SelectValue>
                                        </SelectTrigger>
                                        <SelectPopup>
                                          {selectableModels.map((option) => (
                                            <SelectItem key={option.value} value={option.value}>
                                              {option.label}
                                            </SelectItem>
                                          ))}
                                        </SelectPopup>
                                      </Select>
                                    </div>
                                  ) : null}
                                </div>
                              );
                            })}
                          </div>
                        ) : (
                          <p className="text-2xs text-muted-foreground">
                            {node.kind === "human_gate"
                              ? gt("Pauses here for your explicit sign-off before release.")
                              : gt("No bound member assigned to this stage yet.")}
                          </p>
                        )}

                        {backupRoute ? (
                          <p className="text-2xs text-muted-foreground">
                            <span className="font-medium text-foreground/80">
                              <T>Backup / escalation:</T>{" "}
                            </span>
                            {backupRoute}
                          </p>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div
                  data-testid="workflow-board-empty"
                  className="space-y-3 rounded-xl border border-dashed border-border/80 bg-muted/20 p-4 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-muted-foreground">
                      <T>
                        No fixed workflow pipeline is configured here yet. Auto-generate a first
                        draft from existing members or pick a quick template below.
                      </T>
                    </p>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {onSaveServerWorkflowGraph ? (
                        <Button
                          size="xs"
                          variant="default"
                          data-testid="board-auto-generate-workflow"
                          disabled={!isGraphWritable || isCurrentScopeMutating}
                          onClick={() => {
                            void handleGenerateInitialGraph("auto_members");
                          }}
                        >
                          <BotIcon aria-hidden className="size-3" />
                          {isCurrentScopeMutating ? (
                            <T>Generating…</T>
                          ) : (
                            <T>Auto-generate from existing members</T>
                          )}
                        </Button>
                      ) : null}
                      {onConfigureWorkflow ? (
                        <Button
                          size="xs"
                          variant="outline"
                          data-testid="board-configure-workflow"
                          onClick={() => requestLeaveOrRun({ kind: "configure_workflow" })}
                        >
                          <Settings2Icon aria-hidden className="size-3" />
                          <T>Configure workflow</T>
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  {onSaveServerWorkflowGraph ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-2xs text-muted-foreground">
                        <T>Quick templates:</T>
                      </span>
                      <Button
                        size="xs"
                        variant="outline"
                        data-testid="board-template-standard_rd"
                        disabled={!isGraphWritable || isCurrentScopeMutating}
                        onClick={() => {
                          void handleGenerateInitialGraph("standard_rd");
                        }}
                      >
                        <T>Standard R&D Pipeline</T>
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        data-testid="board-template-multi_client_parallel"
                        disabled={!isGraphWritable || isCurrentScopeMutating}
                        onClick={() => {
                          void handleGenerateInitialGraph("multi_client_parallel");
                        }}
                      >
                        <T>Parallel Multi-Client</T>
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        data-testid="board-template-compact_dual_review"
                        disabled={!isGraphWritable || isCurrentScopeMutating}
                        onClick={() => {
                          void handleGenerateInitialGraph("compact_dual_review");
                        }}
                      >
                        <T>Compact Dual Cross-Review</T>
                      </Button>
                    </div>
                  ) : null}
                </div>
              )}
            </section>
          ) : (
            <section data-testid="board-team-health-section" className="space-y-3">
              {/* Compact team & auto-lighten status strip */}
              <div
                data-testid="board-auto-lighten-section"
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/75 bg-card/65 px-3 py-2 text-xs"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    data-testid="board-team-member-count"
                    className="inline-flex items-center gap-1.5 font-medium text-foreground tabular-nums"
                  >
                    <UsersIcon aria-hidden className="size-3.5 text-muted-foreground" />
                    {gt("{count, plural, one {{count} member} other {{count} members}}", {
                      count: roomMembers.length,
                    })}
                  </span>
                  <span aria-hidden className="text-muted-foreground/50">
                    ·
                  </span>
                  <span
                    data-testid="board-auto-lighten-status"
                    className={cn(
                      "inline-flex items-center rounded-full px-2 py-0.5 text-3xs font-medium",
                      autoLightenEnabled
                        ? "bg-success/14 text-success"
                        : "bg-muted text-muted-foreground",
                    )}
                  >
                    {autoLightenEnabled ? gt("Auto-lighten: On") : gt("Auto-lighten: Off")}
                  </span>
                  {autoLightenEnabled ? (
                    <span className="text-2xs text-muted-foreground tabular-nums">
                      {gt("Threshold {threshold}", {
                        threshold: autoLightenThreshold.toLocaleString(),
                      })}
                    </span>
                  ) : null}
                </div>
                {onOpenThreadSettings ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    data-testid="board-open-thread-settings"
                    onClick={() => requestLeaveOrRun({ kind: "open_thread_settings" })}
                  >
                    <Settings2Icon aria-hidden className="size-3" />
                    <T>Thread settings</T>
                  </Button>
                ) : null}
              </div>

              {/* Unified member models + session health list */}
              {roomMembers.length > 0 ? (
                <div className="space-y-2">
                  {roomMembers.map((member) => {
                    const parsedModel =
                      memberModelByKey.get(member.key) ??
                      describeModelConfig({ modelSelection: null });
                    const shell = threadShellByKey.get(member.key);
                    const envProviders =
                      providersByEnvironment?.get(member.ref.environmentId) ?? [];
                    const selectableModels = listSelectableModelsForEnvironment(envProviders);
                    const currentModelValue = shell?.modelSelection
                      ? `${shell.modelSelection.instanceId}::${shell.modelSelection.model}`
                      : "";
                    const matchedModelOption = selectableModels.find(
                      (opt) => opt.value === currentModelValue,
                    );
                    const currentValueAvailable = matchedModelOption !== undefined;
                    const threadKey = scopedThreadKey(member.ref);
                    const override = contextCounts.overrides.get(threadKey);
                    const lightening = contextCounts.inFlight.has(threadKey);
                    const health = evaluateMemberContextHealth(
                      (override?.shell === shell ? override?.count : undefined) ??
                        shell?.activeContextItemCount ??
                        shell?.itemCount ??
                        0,
                      autoLightenThreshold,
                    );
                    const healthLabel =
                      health.level === "lighten_recommended"
                        ? gt("Lighten recommended")
                        : health.level === "approaching"
                          ? gt("Approaching limit")
                          : gt("Healthy");
                    const modelMetaParts = [
                      parsedModel.effort,
                      parsedModel.serviceTierLabel,
                    ].filter((value): value is string => Boolean(value));

                    return (
                      <div
                        key={member.key}
                        data-testid={`board-member-health-${member.key}`}
                        data-health-level={health.level}
                        className="grid grid-cols-1 gap-3 rounded-xl border border-border/75 bg-card/65 p-3 text-xs md:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)_auto] md:items-center"
                      >
                        {/* Left: avatar, member name, model family & model selector/display */}
                        <div className="flex min-w-0 items-center gap-2.5">
                          <RoomPelicanAvatar
                            memberKey={member.key}
                            accent={member.accent}
                            alias={member.alias}
                            title={member.fallbackTitle}
                            size="sm"
                          />
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate font-medium text-foreground">
                                @{member.alias}
                              </span>
                              <span
                                data-testid={`board-member-family-${member.key}`}
                                className={cn(
                                  "shrink-0 rounded-full border px-1.5 py-0.25 text-3xs font-medium",
                                  modelFamilyBadgeClass(parsedModel.family),
                                )}
                              >
                                {formatModelFamilyLabel(parsedModel.family)}
                              </span>
                              {modelMetaParts.length > 0 ? (
                                <span className="truncate text-3xs text-muted-foreground">
                                  {modelMetaParts.join(" · ")}
                                </span>
                              ) : null}
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5">
                              {onSwitchMemberModel && selectableModels.length > 0 ? (
                                <div className="w-44 max-w-full">
                                  <Select
                                    value={currentValueAvailable ? currentModelValue : ""}
                                    onValueChange={(value) => {
                                      if (typeof value === "string" && value.length > 0) {
                                        handleManualMemberModelChange(member, value);
                                      }
                                    }}
                                    disabled={!canOperate || switchingKey === member.key}
                                  >
                                    <SelectTrigger
                                      size="xs"
                                      data-testid={`board-member-model-select-${member.key}`}
                                      aria-label={gt("Switch model for @{member}", {
                                        member: member.alias,
                                      })}
                                    >
                                      <SelectValue
                                        data-testid={`board-member-model-${member.key}`}
                                        placeholder={parsedModel.displayName}
                                      >
                                        {matchedModelOption?.label ?? parsedModel.displayName}
                                      </SelectValue>
                                    </SelectTrigger>
                                    <SelectPopup>
                                      {selectableModels.map((option) => (
                                        <SelectItem key={option.value} value={option.value}>
                                          {option.label}
                                        </SelectItem>
                                      ))}
                                    </SelectPopup>
                                  </Select>
                                </div>
                              ) : (
                                <span
                                  data-testid={`board-member-model-${member.key}`}
                                  className="truncate rounded-md bg-muted/60 px-1.5 py-0.5 text-2xs font-medium text-foreground"
                                >
                                  {parsedModel.displayName}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>

                        {/* Middle: session context health progress bar, count & status */}
                        <div className="min-w-0 space-y-1.5">
                          <div className="flex items-center justify-between gap-2 text-2xs tabular-nums">
                            <span className="text-muted-foreground">
                              {health.itemCount.toLocaleString()} /{" "}
                              {health.threshold.toLocaleString()}
                            </span>
                            <span
                              className={cn(
                                "shrink-0 rounded-full px-1.5 py-0.25 text-3xs font-medium",
                                health.level === "lighten_recommended" &&
                                  "bg-warning/16 text-warning",
                                health.level === "approaching" && "bg-info/14 text-info",
                                health.level === "healthy" && "bg-success/12 text-success",
                              )}
                            >
                              {healthLabel}
                            </span>
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                            <div
                              className={cn(
                                "h-full rounded-full",
                                health.level === "lighten_recommended" && "bg-warning",
                                health.level === "approaching" && "bg-info",
                                health.level === "healthy" && "bg-success",
                              )}
                              style={{ width: `${Math.min(100, Math.max(2, health.percent))}%` }}
                            />
                          </div>
                        </div>

                        {/* Right: high-frequency actions (Lighten now, Persona, Open) */}
                        <div className="flex shrink-0 flex-wrap items-center gap-1.5 md:justify-end">
                          {onLightenThreadNow ? (
                            <Button
                              size="xs"
                              variant={
                                health.level === "lighten_recommended" ? "default" : "outline"
                              }
                              data-testid={`board-lighten-now-${member.key}`}
                              disabled={!canOperate || lightening}
                              onClick={() => {
                                void handleLightenNow(member);
                              }}
                            >
                              <WindIcon aria-hidden className="size-3" />
                              {lightening ? <T>Lightening…</T> : <T>Lighten now</T>}
                            </Button>
                          ) : null}
                          <Button
                            size="xs"
                            variant="outline"
                            data-testid={`board-role-profile-${member.key}`}
                            aria-label={gt("Role profile & memory for @{member}", {
                              member: member.alias,
                            })}
                            title={gt("Role profile & memory (SOUL / MEMORY)")}
                            onClick={() =>
                              requestLeaveOrRun({
                                kind: "open_member_role_profile",
                                member,
                              })
                            }
                          >
                            <BookOpenIcon aria-hidden className="size-3" />
                            {gt("Persona", { $context: "noun, opens role SOUL.md profile" })}
                          </Button>
                          {onOpenMemberThread ? (
                            <Button
                              size="xs"
                              variant="ghost"
                              data-testid={`board-open-thread-${member.key}`}
                              aria-label={gt("Open @{member} thread", {
                                member: member.alias,
                              })}
                              onClick={() =>
                                requestLeaveOrRun({
                                  kind: "open_member_thread",
                                  ref: member.ref,
                                })
                              }
                            >
                              <ExternalLinkIcon aria-hidden className="size-3" />
                              {gt("Open", { $context: "verb, opens a member thread" })}
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="rounded-xl border border-dashed border-border/80 bg-muted/20 p-4 text-center text-2xs text-muted-foreground">
                  <T>No member threads bound to this department yet.</T>
                </div>
              )}
            </section>
          )}
        </DialogPanel>

        <DialogFooter>
          <Button
            variant="outline"
            size="sm"
            data-testid="board-close-button"
            onClick={() => requestLeaveOrRun({ kind: "close" })}
          >
            <T>Close</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
