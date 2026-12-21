import { msg } from "gt-react";
import { m, type MessageResolver } from "~/i18n/messages";
import type {
  SquadBudgetTier,
  SquadModelSpec,
  WorkflowEscalationPolicy,
  WorkflowNodeKind,
} from "./squadBlueprints";

export interface RoomWorkflowNode {
  readonly id: string;
  readonly kind: WorkflowNodeKind;
  readonly label: string;
  readonly memberKeys: readonly string[];
  readonly rejectTargetMemberKey?: string;
  readonly maxRejectRounds?: number;
  readonly raceModels?: readonly SquadModelSpec[];
}

export interface RoomWorkflowDefinition {
  readonly id: string;
  readonly name: string;
  readonly budgetTier: SquadBudgetTier;
  readonly escalationPolicy: WorkflowEscalationPolicy;
  readonly stepByStepDefault?: boolean;
  readonly nodes: readonly RoomWorkflowNode[];
}

export type RoomWorkflowRunStatus =
  | "running"
  | "waiting_race_pick"
  | "waiting_escalation"
  | "waiting_human_gate"
  | "waiting_step_confirm"
  | "paused"
  | "completed"
  | "cancelled"
  | "failed";

export interface WorkflowPendingStepAdvance {
  readonly nextNodeIndex: number;
  readonly nextNodeLabel: string;
  readonly dispatchTargetMemberKeys: readonly string[];
  readonly dispatchPrompt: string;
  readonly tier1EscalatedModel: SquadModelSpec | null;
  readonly isRejectRetry: boolean;
  readonly tier1EscalationNodeId?: string;
  readonly tier1EscalationRound?: number;
  readonly tier1EscalationNote?: string;
}

export interface WorkflowEscalationBrief {
  readonly failedMemberKey: string;
  readonly reviewerMemberKey: string;
  readonly rejectRound: number;
  readonly maxRejectRounds: number;
  readonly compressedBrief: string;
  readonly suggestedActions: readonly (
    | "opus_rescue"
    | "flagship_race"
    | "codex_max_retry"
    | "manual_takeover"
  )[];
}

export interface WorkflowStepEvent {
  readonly id: string;
  readonly kind:
    | "handoff"
    | "tier1_escalated"
    | "rejected"
    | "approved"
    | "race_resolved"
    | "human_gate"
    | "step_confirm";
  readonly detail: string;
  readonly at: string;
}

export type PausableWorkflowRunStatus = Exclude<
  RoomWorkflowRunStatus,
  "paused" | "completed" | "cancelled" | "failed"
>;

export interface RoomWorkflowRunState {
  readonly workflowId: string;
  readonly workflowName: string;
  readonly escalationPolicy: WorkflowEscalationPolicy;
  readonly status: RoomWorkflowRunStatus;
  readonly pausedFromStatus?: PausableWorkflowRunStatus;
  readonly stepByStep?: boolean;
  readonly pendingStepAdvance?: WorkflowPendingStepAdvance | null;
  readonly currentNodeIndex: number;
  readonly nodes: readonly RoomWorkflowNode[];
  readonly originalPrompt: string;
  readonly rejectRoundsByNode: Readonly<Record<string, number>>;
  readonly tier1EscalatedNodes: readonly string[];
  readonly outputsByNodeId: Readonly<Record<string, string>>;
  readonly escalationBrief: WorkflowEscalationBrief | null;
  readonly events: readonly WorkflowStepEvent[];
}

export type ReviewVerdict = "approved" | "rejected" | "inconclusive";

const MAX_COMPRESSED_BRIEF_CHARS = 1_800;

const SAFE_APPROVAL_REMARK_PATTERNS: readonly RegExp[] = [
  /^(?:all\s+)?(?:\d+(?:\s*\/\s*\d+)?\s+)?(?:unit\s+|browser\s+|e2e\s+|integration\s+)?(?:tests?|checks?|suites?|builds?|lint|typecheck|ci)\s+(?:are\s+)?(?:green|pass(?:ed|ing)?|clean|ok|good|verified)$/i,
  /^(?:0|zero|no)\s+(?:fail(?:ed|ures?|ing)?|errors?|warnings?|issues?|blockers?|regressions?|findings?|defects?|bugs?|problems?|objections?|concerns?)$/i,
  /^(?:looks?\s+good|lgtm|ready\s+to\s+(?:ship|merge|proceed|continue|release)|good\s+to\s+go|all\s+good|all\s+clear|clean|passed|ok|approved|verified|ship\s+it|no\s+issues\s+found)$/i,
  /^(?:审核通过|已通过|准予放行|签字通过|只读复核通过|复核通过|无问题|没问题|全部通过|均已通过|测试全部通过|全绿|一切正常|可以放行|可以合并|可以继续|无回归|无报错|无失败|0\s*错误|0\s*失败)$/,
];

function isAllowlistedApprovalRemark(clause: string): boolean {
  const trimmed = clause
    .trim()
    .replaceAll(/^\*{1,2}|\*{1,2}$/g, "")
    .trim();
  if (!trimmed) return true;
  return SAFE_APPROVAL_REMARK_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function parseReviewVerdict(text: string): ReviewVerdict {
  const normalized = text.trim();
  if (!normalized) return "inconclusive";
  // Check explicit negative verdicts first so negated forms ("not approved", "not yet approved",
  // "cannot approve", "审核通过不了", etc.) never match positive approval.
  if (
    /\*{0,2}\b(?:not\s+(?:yet\s+|fully\s+|currently\s+|ready\s+to\s+be\s+)?approved|(?:cannot|can't|won't|will\s+not|unable\s+to|do\s+not|don't|refuse\s+to)\s+(?:be\s+)?approv(?:e|ed)|unapproved|disapproved|changes\s+requested|request(?:ing|ed)?\s+changes)\b\*{0,2}|(?:审核|签字)?(?:不通过|未通过|暂不通过|暂未通过|尚未通过|通过不了|无法通过|不能通过|未能通过|没通过|没有通过)|(?:^|\n)\s*(?:打回|退回修改|需要修改|拒绝放行)/i.test(
      normalized,
    )
  ) {
    return "rejected";
  }

  // Questions anywhere in a review (e.g. "All tests passed?\nReady to ship?") are never
  // unconditional approvals; fail closed to owner sign-off before splitting clauses.
  if (/[?？]/.test(normalized)) {
    return "inconclusive";
  }

  // Strict allowlist for auto-approval: the first line must be an explicit approval header,
  // and every additional clause across the entire message must be an allowlisted clean-check
  // confirmation. Any unrecognized, conditional, or contradictory prose (e.g. "CI is red.
  // Merging is prohibited.") fails closed to "inconclusive" (owner sign-off gate).
  const lines = normalized
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const verdictLine = lines[0] ?? "";
  const headerMatch =
    /^(?:(?:verdict|status|result|decision)\s*[:：]\s*)?\*{0,2}(?:approved|审核通过|已通过|准予放行|签字通过)\*{0,2}(?:\s*[-—–:,.;!。，：]\s*(.*))?$/i.exec(
      verdictLine,
    );
  if (!headerMatch) {
    return "inconclusive";
  }

  const trailingText = [headerMatch[1] ?? "", ...lines.slice(1)].filter(Boolean).join("\n");
  if (!trailingText.trim()) {
    return "approved";
  }

  const clauses = trailingText
    .split(/[\n.!?;。！？；,，—–]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (clauses.every(isAllowlistedApprovalRemark)) {
    return "approved";
  }
  return "inconclusive";
}

export interface Tier1EscalationResult {
  readonly upgraded: boolean;
  readonly nextModel: SquadModelSpec;
  readonly note: string | null;
}

/**
 * Tier 1 quiet escalation stays strictly inside the abundant/cheap tier (`high -> xhigh`,
 * or legacy `medium/low -> high`, `hydrogen/astra -> flagship high`). Never silently switches to
 * scarce `claude-opus-5-5` or `max`.
 */
export function computeTier1Escalation(
  current: SquadModelSpec,
  resolve: MessageResolver = m,
): Tier1EscalationResult {
  if (
    current.model === "gpt-6.2-sol" &&
    (current.effort === "low" || current.effort === "medium")
  ) {
    const nextModel: SquadModelSpec = {
      ...current,
      effort: "high",
      serviceTier: "default",
      displayName: "GPT-6.2-Sol (high)",
    };
    return {
      upgraded: true,
      nextModel,
      note: resolve(msg("Auto-escalated to {model}", { model: nextModel.displayName })),
    };
  }
  if (current.model === "gpt-6.2-sol" && current.effort === "high") {
    const nextModel: SquadModelSpec = {
      ...current,
      effort: "xhigh",
      serviceTier: "default",
      displayName: "GPT-6.2-Sol (xhigh)",
    };
    return {
      upgraded: true,
      nextModel,
      note: resolve(msg("Auto-escalated to {model}", { model: nextModel.displayName })),
    };
  }
  if (current.model === "gpt-6.2-astra") {
    const nextModel: SquadModelSpec = {
      driverKind: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
      serviceTier: "default",
      displayName: "GPT-6.2-Sol (high)",
    };
    return {
      upgraded: true,
      nextModel,
      note: resolve(msg("Auto-escalated to {model}", { model: nextModel.displayName })),
    };
  }
  if (current.model === "gemini-4-hydrogen" || current.model === "gemini-3.8-flash") {
    const nextModel: SquadModelSpec = {
      driverKind: "antigravity",
      model: "gemini-4-neon",
      effort: "high",
      displayName: "Gemini 4 Neon (high)",
    };
    return {
      upgraded: true,
      nextModel,
      note: resolve(msg("Auto-escalated to {model}", { model: nextModel.displayName })),
    };
  }
  if (
    current.model === "gemini-4-neon" &&
    (current.effort === "low" || current.effort === "medium")
  ) {
    const nextModel: SquadModelSpec = {
      ...current,
      effort: "high",
      displayName: "Gemini 4 Neon (high)",
    };
    return {
      upgraded: true,
      nextModel,
      note: resolve(msg("Auto-escalated to {model}", { model: nextModel.displayName })),
    };
  }
  if (current.model === "gemini-4-neon" && current.effort === "high") {
    const nextModel: SquadModelSpec = {
      ...current,
      effort: "xhigh",
      displayName: "Gemini 4 Neon (xhigh)",
    };
    return {
      upgraded: true,
      nextModel,
      note: resolve(msg("Auto-escalated to {model}", { model: nextModel.displayName })),
    };
  }
  return { upgraded: false, nextModel: current, note: null };
}

/**
 * Compresses multi-round failure context into a concise 1-page brief so scarce Opus 5.5
 * rescues never ingest bloated 50-turn thread histories.
 */
export function buildCompressedRescueBrief(input: {
  readonly originalPrompt: string;
  readonly latestWorkOutput: string;
  readonly latestReviewFeedback: string;
  readonly rejectRound: number;
}): string {
  const clip = (value: string, max: number) =>
    value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value.trim();
  const sections = [
    `[Short-Context Rescue Brief · Round ${input.rejectRound}]`,
    `Goal:\n${clip(input.originalPrompt, 420)}`,
    `Latest output summary:\n${clip(input.latestWorkOutput || "(no output)", 580)}`,
    `Review blocker:\n${clip(input.latestReviewFeedback || "(no details)", 620)}`,
    "Identify the root cause directly and propose the smallest verifiable fix.",
  ];
  return clip(sections.join("\n\n"), MAX_COMPRESSED_BRIEF_CHARS);
}

export function buildRaceSynthesisPrompt(input: {
  readonly originalPrompt: string;
  readonly entries: readonly { readonly alias: string; readonly text: string }[];
}): string {
  const clip = (value: string, max: number) =>
    value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value.trim();
  const blocks = input.entries.map(
    (entry, index) => `### Proposal ${index + 1} (@${entry.alias})\n${clip(entry.text, 1_400)}`,
  );
  return [
    "Synthesize the parallel race proposals below into one unified, actionable final plan by combining their strongest insights and edge-case coverage:",
    `Topic:\n${clip(input.originalPrompt, 500)}`,
    ...blocks,
    "State which strengths were kept, which risks were dropped, and list the concrete execution steps.",
  ].join("\n\n");
}

export function startRoomWorkflowRun(
  workflow: RoomWorkflowDefinition,
  originalPrompt: string,
  nowIso: string = new Date().toISOString(),
  resolve: MessageResolver = m,
  options?: { readonly stepByStep?: boolean },
): RoomWorkflowRunState {
  const firstNode = workflow.nodes[0];
  const initialStatus: RoomWorkflowRunStatus = !firstNode
    ? "completed"
    : firstNode.kind === "human_gate"
      ? "waiting_human_gate"
      : "running";
  const stepByStep = options?.stepByStep ?? workflow.stepByStepDefault ?? false;

  return {
    workflowId: workflow.id,
    workflowName: workflow.name,
    escalationPolicy: workflow.escalationPolicy,
    status: initialStatus,
    ...(stepByStep ? { stepByStep: true } : {}),
    currentNodeIndex: 0,
    nodes: workflow.nodes,
    originalPrompt: originalPrompt.trim(),
    rejectRoundsByNode: {},
    tier1EscalatedNodes: [],
    outputsByNodeId: {},
    escalationBrief: null,
    events: firstNode
      ? [
          {
            id: `evt-start-${workflow.id}`,
            kind: firstNode.kind === "human_gate" ? "human_gate" : "handoff",
            detail: resolve(msg("Workflow started: {step}", { step: firstNode.label })),
            at: nowIso,
          },
        ]
      : [],
  };
}

export interface WorkflowAdvanceAction {
  readonly state: RoomWorkflowRunState;
  readonly dispatchTargetMemberKeys: readonly string[];
  readonly dispatchPrompt: string | null;
  readonly tier1EscalatedModel: SquadModelSpec | null;
}

interface DeferredTier1EscalationMeta {
  readonly nodeId: string;
  readonly round: number;
  readonly note: string;
}

function maybeGateStepByStep(
  previousState: RoomWorkflowRunState,
  action: WorkflowAdvanceAction,
  completedNodeId: string,
  nowIso: string,
  resolve: MessageResolver,
  deferredTier1Escalation?: DeferredTier1EscalationMeta | null,
): WorkflowAdvanceAction {
  if (
    previousState.stepByStep !== true ||
    action.state.status !== "running" ||
    action.dispatchTargetMemberKeys.length === 0 ||
    action.dispatchPrompt === null
  ) {
    return action;
  }
  const nextNode = action.state.nodes[action.state.currentNodeIndex];
  const nextNodeLabel = nextNode?.label ?? "";
  return {
    state: {
      ...action.state,
      status: "waiting_step_confirm",
      currentNodeIndex: previousState.currentNodeIndex,
      pendingStepAdvance: {
        nextNodeIndex: action.state.currentNodeIndex,
        nextNodeLabel,
        dispatchTargetMemberKeys: action.dispatchTargetMemberKeys,
        dispatchPrompt: action.dispatchPrompt,
        tier1EscalatedModel: action.tier1EscalatedModel,
        isRejectRetry: action.state.currentNodeIndex < previousState.currentNodeIndex,
        ...(deferredTier1Escalation
          ? {
              tier1EscalationNodeId: deferredTier1Escalation.nodeId,
              tier1EscalationRound: deferredTier1Escalation.round,
              tier1EscalationNote: deferredTier1Escalation.note,
            }
          : {}),
      },
      events: [
        ...action.state.events,
        {
          id: `evt-step-confirm-${completedNodeId}-${action.state.events.length}`,
          kind: "step_confirm",
          detail: resolve(
            msg("Step completed; waiting to continue to {step}", { step: nextNodeLabel }),
          ),
          at: nowIso,
        },
      ],
    },
    dispatchTargetMemberKeys: [],
    dispatchPrompt: null,
    tier1EscalatedModel: null,
  };
}

export function continueWorkflowAfterStepConfirm(
  state: RoomWorkflowRunState,
  nowIso: string = new Date().toISOString(),
  resolve: MessageResolver = m,
  options?: {
    readonly canUseEscalatedModel?: (model: SquadModelSpec) => boolean;
  },
): WorkflowAdvanceAction {
  if (state.status !== "waiting_step_confirm" || !state.pendingStepAdvance) {
    return {
      state,
      dispatchTargetMemberKeys: [],
      dispatchPrompt: null,
      tier1EscalatedModel: null,
    };
  }
  const pending = state.pendingStepAdvance;
  const { pendingStepAdvance: _cleared, ...rest } = state;

  const escalationCandidate = pending.tier1EscalatedModel;
  const escalationAllowed =
    escalationCandidate !== null &&
    (options?.canUseEscalatedModel ? options.canUseEscalatedModel(escalationCandidate) : true);
  const effectiveTier1Model = escalationAllowed ? escalationCandidate : null;

  let nextEscalatedNodes = state.tier1EscalatedNodes;
  const nextEvents: WorkflowStepEvent[] = [...state.events];

  if (effectiveTier1Model !== null) {
    if (
      pending.tier1EscalationNodeId &&
      !nextEscalatedNodes.includes(pending.tier1EscalationNodeId)
    ) {
      nextEscalatedNodes = [...nextEscalatedNodes, pending.tier1EscalationNodeId];
    }
    if (
      pending.tier1EscalationNodeId !== undefined &&
      pending.tier1EscalationRound !== undefined &&
      pending.tier1EscalationNote !== undefined
    ) {
      nextEvents.push({
        id: `evt-tier1-${pending.tier1EscalationNodeId}-${pending.tier1EscalationRound}`,
        kind: "tier1_escalated",
        detail: resolve(
          msg("Round {round}: {note}", {
            round: pending.tier1EscalationRound,
            note: pending.tier1EscalationNote,
          }),
        ),
        at: nowIso,
      });
    }
  } else if (escalationCandidate !== null) {
    // Also clean up any legacy pre-recorded escalation event/node persisted before this fix
    // if the escalated model became unavailable before confirmation.
    const currentReviewNode = state.nodes[state.currentNodeIndex];
    const legacyNodeId = pending.tier1EscalationNodeId ?? currentReviewNode?.id;
    const legacyRound =
      pending.tier1EscalationRound ??
      (legacyNodeId ? state.rejectRoundsByNode[legacyNodeId] : undefined);
    if (legacyNodeId && nextEscalatedNodes.includes(legacyNodeId)) {
      nextEscalatedNodes = nextEscalatedNodes.filter((id) => id !== legacyNodeId);
    }
    if (legacyNodeId && legacyRound !== undefined) {
      const legacyEventId = `evt-tier1-${legacyNodeId}-${legacyRound}`;
      for (let index = nextEvents.length - 1; index >= 0; index -= 1) {
        if (
          nextEvents[index]?.id === legacyEventId &&
          nextEvents[index]?.kind === "tier1_escalated"
        ) {
          nextEvents.splice(index, 1);
        }
      }
    }
  }

  nextEvents.push({
    id: `evt-step-continue-${pending.nextNodeIndex}-${nextEvents.length}`,
    kind: "handoff",
    detail: resolve(msg("Continued to {step}", { step: pending.nextNodeLabel })),
    at: nowIso,
  });

  return {
    state: {
      ...rest,
      status: "running",
      currentNodeIndex: pending.nextNodeIndex,
      tier1EscalatedNodes: nextEscalatedNodes,
      events: nextEvents,
    },
    dispatchTargetMemberKeys: pending.dispatchTargetMemberKeys,
    dispatchPrompt: pending.dispatchPrompt,
    tier1EscalatedModel: effectiveTier1Model,
  };
}

export function advanceRoomWorkflowOnNodeOutput(
  state: RoomWorkflowRunState,
  outputText: string,
  options?: {
    readonly targetModelSpec?: SquadModelSpec;
    readonly canUseEscalatedModel?: (model: SquadModelSpec) => boolean;
    readonly nowIso?: string;
    readonly resolve?: MessageResolver;
  },
): WorkflowAdvanceAction {
  if (state.status !== "running") {
    return {
      state,
      dispatchTargetMemberKeys: [],
      dispatchPrompt: null,
      tier1EscalatedModel: null,
    };
  }
  const node = state.nodes[state.currentNodeIndex];
  if (!node) {
    return {
      state: { ...state, status: "completed" },
      dispatchTargetMemberKeys: [],
      dispatchPrompt: null,
      tier1EscalatedModel: null,
    };
  }
  const nowIso = options?.nowIso ?? new Date().toISOString();
  const resolve = options?.resolve ?? m;
  const nextOutputs = { ...state.outputsByNodeId, [node.id]: outputText };

  if (node.kind === "race") {
    return {
      state: {
        ...state,
        status: "waiting_race_pick",
        outputsByNodeId: nextOutputs,
      },
      dispatchTargetMemberKeys: [],
      dispatchPrompt: null,
      tier1EscalatedModel: null,
    };
  }

  if (node.kind === "review") {
    const verdict = parseReviewVerdict(outputText);
    if (verdict === "rejected") {
      const maxRounds = Math.max(1, node.maxRejectRounds ?? 3);
      const nextRound = (state.rejectRoundsByNode[node.id] ?? 0) + 1;
      const nextRejectRounds = { ...state.rejectRoundsByNode, [node.id]: nextRound };
      const targetKey =
        node.rejectTargetMemberKey ?? state.nodes[state.currentNodeIndex - 1]?.memberKeys[0] ?? "";
      const precedingNodes = state.nodes.slice(0, state.currentNodeIndex);
      const handoffTargetIndex = precedingNodes.findLastIndex(
        (candidate) => candidate.kind === "handoff" && candidate.memberKeys.includes(targetKey),
      );
      const targetIndex =
        handoffTargetIndex >= 0
          ? handoffTargetIndex
          : precedingNodes.findLastIndex((candidate) => candidate.memberKeys.includes(targetKey));

      if (nextRound >= maxRounds || !targetKey || targetIndex < 0) {
        const previousWork =
          targetIndex >= 0 ? (nextOutputs[state.nodes[targetIndex]!.id] ?? "") : "";
        const compressedBrief = buildCompressedRescueBrief({
          originalPrompt: state.originalPrompt,
          latestWorkOutput: previousWork,
          latestReviewFeedback: outputText,
          rejectRound: nextRound,
        });
        return {
          state: {
            ...state,
            status: "waiting_escalation",
            rejectRoundsByNode: nextRejectRounds,
            outputsByNodeId: nextOutputs,
            escalationBrief: {
              failedMemberKey: targetKey,
              reviewerMemberKey: node.memberKeys[0] ?? "",
              rejectRound: nextRound,
              maxRejectRounds: maxRounds,
              compressedBrief,
              suggestedActions: [
                "opus_rescue",
                "flagship_race",
                "codex_max_retry",
                "manual_takeover",
              ],
            },
            events: [
              ...state.events,
              {
                id: `evt-escalate-${node.id}-${nextRound}`,
                kind: "rejected",
                detail: resolve(
                  msg("Rejected {round}/{max}; paused for escalation decision", {
                    round: nextRound,
                    max: maxRounds,
                  }),
                ),
                at: nowIso,
              },
            ],
          },
          dispatchTargetMemberKeys: [],
          dispatchPrompt: null,
          tier1EscalatedModel: null,
        };
      }

      let tier1Model: SquadModelSpec | null = null;
      let deferredTier1Escalation: DeferredTier1EscalationMeta | null = null;
      const nextEscalatedNodes = [...state.tier1EscalatedNodes];
      const nextEvents: WorkflowStepEvent[] = [
        ...state.events,
        {
          id: `evt-reject-${node.id}-${nextRound}`,
          kind: "rejected",
          detail: resolve(
            msg("Review round {round}/{max} rejected; auto-routed back for fix", {
              round: nextRound,
              max: maxRounds,
            }),
          ),
          at: nowIso,
        },
      ];
      if (
        nextRound >= 2 &&
        state.escalationPolicy !== "notify_only" &&
        !state.tier1EscalatedNodes.includes(node.id) &&
        options?.targetModelSpec
      ) {
        const bump = computeTier1Escalation(options.targetModelSpec, resolve);
        if (
          bump.upgraded &&
          bump.note &&
          (options.canUseEscalatedModel ? options.canUseEscalatedModel(bump.nextModel) : true)
        ) {
          tier1Model = bump.nextModel;
          if (state.stepByStep === true) {
            // Defer recording the escalation event/flag until the owner confirms Continue and
            // live catalog availability is re-verified.
            deferredTier1Escalation = {
              nodeId: node.id,
              round: nextRound,
              note: bump.note,
            };
          } else {
            nextEscalatedNodes.push(node.id);
            nextEvents.push({
              id: `evt-tier1-${node.id}-${nextRound}`,
              kind: "tier1_escalated",
              detail: resolve(msg("Round {round}: {note}", { round: nextRound, note: bump.note })),
              at: nowIso,
            });
          }
        }
      }

      return maybeGateStepByStep(
        state,
        {
          state: {
            ...state,
            status: "running",
            currentNodeIndex: targetIndex,
            rejectRoundsByNode: nextRejectRounds,
            tier1EscalatedNodes: nextEscalatedNodes,
            outputsByNodeId: nextOutputs,
            events: nextEvents,
          },
          dispatchTargetMemberKeys: [targetKey],
          dispatchPrompt: [
            `[Auto-Fix · Round ${nextRound}/${maxRounds}]`,
            `Original goal:\n${state.originalPrompt}`,
            `Reviewer findings:\n${outputText.trim()}`,
            "Fix all findings, verify locally, and reply with the updated summary so the workflow can re-submit for review.",
          ].join("\n\n"),
          tier1EscalatedModel: tier1Model,
        },
        node.id,
        nowIso,
        resolve,
        deferredTier1Escalation,
      );
    }

    if (verdict !== "approved") {
      return {
        state: {
          ...state,
          status: "waiting_human_gate",
          outputsByNodeId: nextOutputs,
          events: [
            ...state.events,
            {
              id: `evt-inconclusive-${node.id}-${state.events.length}`,
              kind: "human_gate",
              detail: resolve(msg("Waiting for owner sign-off: {step}", { step: node.label })),
              at: nowIso,
            },
          ],
        },
        dispatchTargetMemberKeys: [],
        dispatchPrompt: null,
        tier1EscalatedModel: null,
      };
    }

    const approvedEvents: WorkflowStepEvent[] = [
      ...state.events,
      {
        id: `evt-approve-${node.id}-${Date.now()}`,
        kind: "approved",
        detail: resolve(msg("{step} approved", { step: node.label })),
        at: nowIso,
      },
    ];
    return maybeGateStepByStep(
      state,
      moveToNextNode(
        { ...state, outputsByNodeId: nextOutputs, events: approvedEvents },
        outputText,
        nowIso,
        resolve,
      ),
      node.id,
      nowIso,
      resolve,
    );
  }

  return maybeGateStepByStep(
    state,
    moveToNextNode({ ...state, outputsByNodeId: nextOutputs }, outputText, nowIso, resolve),
    node.id,
    nowIso,
    resolve,
  );
}

function moveToNextNode(
  state: RoomWorkflowRunState,
  previousOutput: string,
  nowIso: string,
  resolve: MessageResolver,
): WorkflowAdvanceAction {
  const nextIndex = state.currentNodeIndex + 1;
  const nextNode = state.nodes[nextIndex];
  if (!nextNode) {
    return {
      state: {
        ...state,
        status: "completed",
        currentNodeIndex: Math.max(0, state.nodes.length - 1),
      },
      dispatchTargetMemberKeys: [],
      dispatchPrompt: null,
      tier1EscalatedModel: null,
    };
  }

  if (nextNode.kind === "human_gate") {
    return {
      state: {
        ...state,
        status: "waiting_human_gate",
        currentNodeIndex: nextIndex,
        events: [
          ...state.events,
          {
            id: `evt-gate-${nextNode.id}`,
            kind: "human_gate",
            detail: resolve(msg("Waiting for owner sign-off: {step}", { step: nextNode.label })),
            at: nowIso,
          },
        ],
      },
      dispatchTargetMemberKeys: [],
      dispatchPrompt: null,
      tier1EscalatedModel: null,
    };
  }

  const prompt =
    nextNode.kind === "review"
      ? [
          `[Auto-Review · ${nextNode.label}]`,
          `Original goal:\n${state.originalPrompt}`,
          `Previous handoff:\n${previousOutput.trim()}`,
          "Audit quality and edge cases independently. Begin your verdict with **Approved** or **Not approved**.",
        ].join("\n\n")
      : [
          `[Auto-Handoff · ${nextNode.label}]`,
          `Original goal:\n${state.originalPrompt}`,
          `Previous handoff:\n${previousOutput.trim()}`,
          "Continue this stage from the previous output and summarize your deliverables for the next role.",
        ].join("\n\n");

  return {
    state: {
      ...state,
      status: "running",
      currentNodeIndex: nextIndex,
      events: [
        ...state.events,
        {
          id: `evt-handoff-${nextNode.id}-${nextIndex}`,
          kind: "handoff",
          detail: resolve(msg("Auto-handed off to {step}", { step: nextNode.label })),
          at: nowIso,
        },
      ],
    },
    dispatchTargetMemberKeys: nextNode.memberKeys,
    dispatchPrompt: prompt,
    tier1EscalatedModel: null,
  };
}

export function resolveWorkflowRaceDecision(
  state: RoomWorkflowRunState,
  chosenSummary: string,
  nowIso: string = new Date().toISOString(),
  resolve: MessageResolver = m,
): WorkflowAdvanceAction {
  const node = state.nodes[state.currentNodeIndex];
  if (!node || state.status !== "waiting_race_pick") {
    return {
      state,
      dispatchTargetMemberKeys: [],
      dispatchPrompt: null,
      tier1EscalatedModel: null,
    };
  }
  const nextOutputs = { ...state.outputsByNodeId, [node.id]: chosenSummary };
  const events: WorkflowStepEvent[] = [
    ...state.events,
    {
      id: `evt-race-${node.id}`,
      kind: "race_resolved",
      detail: resolve(msg("{step} resolved; handed off to next stage", { step: node.label })),
      at: nowIso,
    },
  ];
  return moveToNextNode(
    { ...state, outputsByNodeId: nextOutputs, events },
    chosenSummary,
    nowIso,
    resolve,
  );
}

export function approveWorkflowHumanGate(
  state: RoomWorkflowRunState,
  nowIso: string = new Date().toISOString(),
  resolve: MessageResolver = m,
): WorkflowAdvanceAction {
  if (state.status !== "waiting_human_gate") {
    return {
      state,
      dispatchTargetMemberKeys: [],
      dispatchPrompt: null,
      tier1EscalatedModel: null,
    };
  }
  const current = state.nodes[state.currentNodeIndex];
  const prevOutput = current
    ? (state.outputsByNodeId[current.id] ?? state.originalPrompt)
    : state.originalPrompt;
  return moveToNextNode(state, prevOutput, nowIso, resolve);
}

/**
 * Re-dispatches ONLY `state.currentNodeIndex` while preserving all previously completed
 * steps, `outputsByNodeId`, `rejectRoundsByNode`, and `tier1EscalatedNodes`.
 */
export function retryCurrentWorkflowStepState(
  state: RoomWorkflowRunState,
  nowIso: string = new Date().toISOString(),
  resolve: MessageResolver = m,
): WorkflowAdvanceAction | null {
  if (state.status === "completed" || state.status === "cancelled") {
    return null;
  }
  const currentNode = state.nodes[state.currentNodeIndex];
  if (!currentNode) return null;

  const { pausedFromStatus: _ignoredPaused, pendingStepAdvance: _ignoredPending, ...rest } = state;

  if (currentNode.kind === "human_gate") {
    return {
      state: {
        ...rest,
        status: "waiting_human_gate",
        escalationBrief: null,
        events: [
          ...state.events,
          {
            id: `evt-retry-gate-${currentNode.id}-${state.events.length}`,
            kind: "human_gate",
            detail: resolve(msg("Resumed owner sign-off: {step}", { step: currentNode.label })),
            at: nowIso,
          },
        ],
      },
      dispatchTargetMemberKeys: [],
      dispatchPrompt: null,
      tier1EscalatedModel: null,
    };
  }

  let previousOutput: string | undefined;
  for (let index = state.currentNodeIndex - 1; index >= 0; index -= 1) {
    const prevNode = state.nodes[index];
    const output = prevNode ? state.outputsByNodeId[prevNode.id] : undefined;
    if (output && output.trim().length > 0) {
      previousOutput = output;
      break;
    }
  }
  const contextText = (previousOutput ?? state.originalPrompt).trim();

  const dispatchPrompt =
    currentNode.kind === "review"
      ? [
          `[Auto-Review · ${currentNode.label}]`,
          `Original goal:\n${state.originalPrompt}`,
          `Previous handoff:\n${contextText}`,
          "Audit quality and edge cases independently. Begin your verdict with **Approved** or **Not approved**.",
        ].join("\n\n")
      : currentNode.kind === "race"
        ? [
            `[Race Stage · ${currentNode.label}]`,
            `Original goal:\n${state.originalPrompt}`,
            ...(previousOutput ? [`Previous context:\n${contextText}`] : []),
            "Produce your independent proposal for comparison.",
          ].join("\n\n")
        : [
            `[Workflow Resume · ${currentNode.label}]`,
            `Original goal:\n${state.originalPrompt}`,
            ...(previousOutput ? [`Previous handoff:\n${contextText}`] : []),
            "Continue this stage from the existing outputs and summarize your deliverables for the next role.",
          ].join("\n\n");

  const nextState: RoomWorkflowRunState = {
    ...rest,
    status: "running",
    escalationBrief: null,
    events: [
      ...state.events,
      {
        id: `evt-retry-${currentNode.id}-${state.events.length}`,
        kind: "handoff",
        detail: resolve(msg("Resumed from step: {step}", { step: currentNode.label })),
        at: nowIso,
      },
    ],
  };

  return {
    state: nextState,
    dispatchTargetMemberKeys: currentNode.memberKeys,
    dispatchPrompt,
    tier1EscalatedModel: null,
  };
}
