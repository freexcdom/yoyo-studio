import {
  classifyWorkflowModelFamily,
  DEFAULT_AUTO_LIGHTEN_ITEM_THRESHOLD,
  isListedThreadLineage,
  ProviderInstanceId,
  resolveCrossModelPairing,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProviderOptionSelection,
  type ServerProvider,
  type WorkflowGraphCrossModelConflict,
  type WorkflowGraphEdge,
  type WorkflowGraphEscalationPolicy,
  type WorkflowGraphNode,
  type WorkflowGraphRoleKind,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { msg } from "gt-react";
import { m, type MessageResolver } from "~/i18n/messages";
import type { SquadModelSpec } from "~/state/rooms/squadBlueprints";
import { toAvailableProviderModelEntries } from "~/state/rooms/squadModelSelection";
import type { RoomDeliveryRecord, RoomMember, RoomMemberLiveInfo } from "~/state/rooms/types";
import type {
  RoomWorkflowDefinition,
  RoomWorkflowNode,
  RoomWorkflowRunState,
} from "~/state/rooms/workflowEngine";

export type ModelFamily = "codex" | "gemini" | "claude" | "other";

export function isProjectWorkflowBoardMember(
  shell: Pick<
    EnvironmentThreadShell,
    "environmentId" | "projectId" | "lineage" | "delegatedFrom" | "archivedAt" | "deletedAt"
  >,
  project: { readonly environmentId: EnvironmentId; readonly id: ProjectId },
): boolean {
  return (
    shell.environmentId === project.environmentId &&
    shell.projectId === project.id &&
    shell.archivedAt === null &&
    shell.deletedAt === null &&
    shell.lineage.parentThreadId === null &&
    isListedThreadLineage(shell.lineage) &&
    shell.delegatedFrom == null
  );
}

export interface ParsedModelDisplay {
  readonly family: ModelFamily;
  readonly modelId: string | null;
  readonly displayName: string;
  readonly driverKind: string | null;
  readonly effort: string | null;
  readonly serviceTierLabel: string | null;
  readonly isExplicit: boolean;
}

export interface CrossModelReviewConflict {
  readonly nodeId: string;
  readonly nodeLabel: string;
  readonly workerMemberKey: string;
  readonly workerAlias: string;
  readonly workerFamily: ModelFamily;
  readonly workerModelName: string;
  readonly reviewerMemberKey: string;
  readonly reviewerAlias: string;
  readonly reviewerFamily: ModelFamily;
  readonly reviewerModelName: string;
  readonly recommendedSpec: SquadModelSpec;
  readonly recommendationSummary: string;
}

export type WorkflowHandoffIssueKind =
  | "failed"
  | "paused"
  | "waiting_escalation"
  | "delivery_failed"
  | "broken_chain";

export interface WorkflowHandoffDiagnosis {
  readonly kind: WorkflowHandoffIssueKind;
  readonly currentNodeIndex: number;
  readonly currentNodeLabel: string;
  readonly reason: string;
  readonly failedAliases: readonly string[];
  readonly canRetryCurrentStep: boolean;
}

export type MemberContextHealthLevel = "healthy" | "approaching" | "lighten_recommended";

export interface MemberContextHealth {
  readonly itemCount: number;
  readonly threshold: number;
  readonly percent: number;
  readonly level: MemberContextHealthLevel;
}

const REASONING_OPTION_IDS = new Set([
  "reasoningEffort",
  "effort",
  "thought_level",
  "thinking_level",
]);

const ACTIVE_THREAD_PHASES = new Set<RoomMemberLiveInfo["phase"]>([
  "running",
  "waiting",
  "approval",
  "input",
]);

const CROSS_REVIEW_GEMINI_SPEC: SquadModelSpec = {
  driverKind: "antigravity",
  model: "gemini-4-neon",
  displayName: "Gemini 4 Neon (high)",
  effort: "high",
};

const CROSS_REVIEW_CODEX_SPEC: SquadModelSpec = {
  driverKind: "codex",
  model: "gpt-6.2-sol",
  displayName: "GPT-6.2-Sol (high)",
  effort: "high",
  serviceTier: "default",
};

/**
 * Classifies a model into its underlying model family (`codex` / `gemini` / `claude` / `other`).
 * Checks the model slug first so `claude-*` and `gemini-*` models hosted under `antigravity`
 * are strictly separated into their true families.
 */
export function parseModelFamily(input: {
  readonly model?: string | null;
  readonly driverKind?: string | null;
  readonly instanceId?: string | null;
}): ModelFamily {
  const model = (input.model ?? "").trim().toLowerCase();
  if (model.length > 0) {
    if (/(?:^|[-_/:])claude(?=$|[-_/:0-9.])|sonnet|opus|haiku/i.test(model)) {
      return "claude";
    }
    if (/(?:^|[-_/:])gemini(?=$|[-_/:0-9.])|orchestrator-neon|\bneon\b|hydrogen/i.test(model)) {
      return "gemini";
    }
    if (/(?:^|[-_/:])(?:gpt|codex|o1|o3|o4)(?=$|[-_/:0-9.])/i.test(model)) {
      return "codex";
    }
  }

  const driverOrInstance = `${input.driverKind ?? ""} ${input.instanceId ?? ""}`.toLowerCase();
  if (/\b(?:claudeagent|claude|anthropic)\b/i.test(driverOrInstance)) {
    return "claude";
  }
  if (/\b(?:codex|openai)\b/i.test(driverOrInstance)) {
    return "codex";
  }
  if (/\bgemini\b/i.test(driverOrInstance)) {
    return "gemini";
  }
  return "other";
}

export function formatModelFamilyLabel(family: ModelFamily, resolve: MessageResolver = m): string {
  switch (family) {
    case "codex":
      return "Codex";
    case "gemini":
      return resolve(msg("Gemini"));
    case "claude":
      return "Claude";
    case "other":
      return resolve(msg("Other"));
  }
}

function readOptionValue(
  options: readonly ProviderOptionSelection[] | undefined,
  predicate: (id: string) => boolean,
): string | null {
  if (!options || options.length === 0) return null;
  for (const option of options) {
    if (!predicate(option.id)) continue;
    if (typeof option.value === "string" && option.value.trim().length > 0) {
      return option.value.trim();
    }
  }
  return null;
}

function formatServiceTierLabel(
  serviceTier: string | null | undefined,
  resolve: MessageResolver = m,
): string | null {
  const normalized = serviceTier?.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "default" || normalized === "standard") {
    return resolve(msg("Standard"));
  }
  if (normalized === "priority" || normalized === "fast" || normalized === "ultrafast") {
    return resolve(msg("Priority"));
  }
  if (normalized === "flex") {
    return resolve(msg("Flex"));
  }
  return serviceTier?.trim() ?? null;
}

export function describeModelConfig(
  input: {
    readonly modelSelection?: ModelSelection | null;
    readonly spec?: SquadModelSpec | null;
    readonly driverKind?: string | null;
    readonly modelLabel?: string | null;
  },
  resolve: MessageResolver = m,
): ParsedModelDisplay {
  const selection = input.modelSelection ?? null;
  const spec = input.spec ?? null;
  const modelId = selection?.model ?? spec?.model ?? null;
  const driverKind = input.driverKind ?? spec?.driverKind ?? selection?.instanceId ?? null;
  const family = parseModelFamily({
    model: modelId,
    driverKind,
    instanceId: selection?.instanceId ?? null,
  });

  const effort =
    readOptionValue(selection?.options, (id) => REASONING_OPTION_IDS.has(id)) ??
    spec?.effort ??
    null;

  const rawServiceTier =
    readOptionValue(selection?.options, (id) => id === "serviceTier") ??
    spec?.serviceTier ??
    (family === "codex" && selection !== null ? "default" : null);

  const displayName =
    input.modelLabel?.trim() ||
    spec?.displayName?.trim() ||
    modelId ||
    resolve(msg("Unassigned model"));

  return {
    family,
    modelId,
    displayName,
    driverKind,
    effort,
    serviceTierLabel: formatServiceTierLabel(rawServiceTier, resolve),
    isExplicit: selection !== null || spec !== null,
  };
}

export function describeNodeBackupRoute(
  node: RoomWorkflowNode,
  resolve: MessageResolver = m,
): string {
  switch (node.kind) {
    case "review":
      return resolve(
        msg("Stuck 2 rounds -> escalate short-context Claude Opus 5.5 for rescue review"),
      );
    case "race": {
      if (node.raceModels && node.raceModels.length > 0) {
        const labels = node.raceModels.map((spec) => {
          const parsed = describeModelConfig({ spec }, resolve);
          const meta = [parsed.effort, parsed.serviceTierLabel].filter(Boolean).join(" · ");
          return meta ? `${parsed.displayName} [${meta}]` : parsed.displayName;
        });
        return resolve(msg("Parallel race: {models}", { models: labels.join(" vs ") }));
      }
      return resolve(msg("Parallel race across assigned members"));
    }
    case "handoff":
      return resolve(msg("Auto-escalates reasoning (high -> xhigh) on review rejection"));
    case "human_gate":
      return resolve(msg("Pauses for owner sign-off before releasing or continuing"));
  }
}

export function recommendCrossModelReviewSpec(
  workerFamily: ModelFamily,
  resolve: MessageResolver = m,
): {
  readonly spec: SquadModelSpec;
  readonly summary: string;
} {
  if (workerFamily === "codex") {
    return {
      spec: CROSS_REVIEW_GEMINI_SPEC,
      summary: resolve(
        msg(
          "Recommend Gemini 4 Neon (high) for cross-model initial review; escalate to short-context Claude Opus 5.5 on high-risk changes or 2+ stuck rounds",
        ),
      ),
    };
  }
  return {
    spec: CROSS_REVIEW_CODEX_SPEC,
    summary: resolve(
      msg("Recommend Codex GPT-6.2-Sol (high, Standard) for independent cross-review"),
    ),
  };
}

export function detectCrossModelReviewConflicts(input: {
  readonly workflow: RoomWorkflowDefinition | null | undefined;
  readonly members: readonly RoomMember[];
  readonly memberModelByKey: ReadonlyMap<string, ParsedModelDisplay>;
  readonly resolve?: MessageResolver;
}): readonly CrossModelReviewConflict[] {
  const { workflow, members, memberModelByKey } = input;
  const resolve = input.resolve ?? m;
  if (!workflow || workflow.nodes.length === 0) return [];

  const aliasByKey = new Map(members.map((member) => [member.key, member.alias]));
  const conflicts: CrossModelReviewConflict[] = [];
  const seen = new Set<string>();

  for (let index = 0; index < workflow.nodes.length; index += 1) {
    const node = workflow.nodes[index];
    if (!node || node.kind !== "review") continue;

    let workerKeys: readonly string[] = [];
    if (node.rejectTargetMemberKey) {
      workerKeys = [node.rejectTargetMemberKey];
    } else {
      for (let prevIndex = index - 1; prevIndex >= 0; prevIndex -= 1) {
        const prev = workflow.nodes[prevIndex];
        if (
          prev &&
          (prev.kind === "handoff" || prev.kind === "race") &&
          prev.memberKeys.length > 0
        ) {
          workerKeys = prev.memberKeys;
          break;
        }
      }
    }

    for (const reviewerKey of node.memberKeys) {
      const reviewerModel = memberModelByKey.get(reviewerKey);
      if (!reviewerModel || reviewerModel.family === "other") continue;

      for (const workerKey of workerKeys) {
        const workerModel = memberModelByKey.get(workerKey);
        if (!workerModel || workerModel.family === "other") continue;
        if (workerModel.family !== reviewerModel.family) continue;

        const dedupeKey = `${node.id}:${workerKey}:${reviewerKey}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        const recommendation = recommendCrossModelReviewSpec(workerModel.family, resolve);
        conflicts.push({
          nodeId: node.id,
          nodeLabel: node.label,
          workerMemberKey: workerKey,
          workerAlias: aliasByKey.get(workerKey) ?? workerKey,
          workerFamily: workerModel.family,
          workerModelName: workerModel.displayName,
          reviewerMemberKey: reviewerKey,
          reviewerAlias: aliasByKey.get(reviewerKey) ?? reviewerKey,
          reviewerFamily: reviewerModel.family,
          reviewerModelName: reviewerModel.displayName,
          recommendedSpec: recommendation.spec,
          recommendationSummary: recommendation.summary,
        });
      }
    }
  }

  return conflicts;
}

function matchesCurrentWorkflowStepTag(
  tag: string | undefined,
  run: Pick<RoomWorkflowRunState, "currentNodeIndex" | "events" | "nodes">,
): boolean {
  if (!tag) return false;
  const kind = run.nodes[run.currentNodeIndex]?.kind ?? "handoff";
  const currentTag = `wf:${kind}:${run.currentNodeIndex}:${run.events.length}`;
  const legacyTag = `wf:${run.currentNodeIndex}:${run.events.length}`;
  return tag === currentTag || tag === legacyTag;
}

export function diagnoseWorkflowHandoffIssue(input: {
  readonly run: RoomWorkflowRunState | null | undefined;
  readonly deliveries?: readonly RoomDeliveryRecord[];
  readonly memberPhaseByKey?: ReadonlyMap<string, RoomMemberLiveInfo["phase"]>;
  readonly resolve?: MessageResolver;
}): WorkflowHandoffDiagnosis | null {
  const { run } = input;
  const resolve = input.resolve ?? m;
  if (!run) return null;
  if (run.status === "completed" || run.status === "cancelled") {
    return null;
  }

  const currentNode = run.nodes[run.currentNodeIndex];
  const currentNodeLabel =
    currentNode?.label ?? resolve(msg("Step {step}", { step: run.currentNodeIndex + 1 }));

  if (run.status === "failed") {
    const stepDeliveries = (input.deliveries ?? []).filter((delivery) =>
      matchesCurrentWorkflowStepTag(delivery.workflowStepTag, run),
    );
    const failedAliases = [
      ...new Set(
        stepDeliveries
          .filter((delivery) => delivery.status === "failed" || delivery.status === "cancelled")
          .map((delivery) => delivery.alias),
      ),
    ];
    return {
      kind: "failed",
      currentNodeIndex: run.currentNodeIndex,
      currentNodeLabel,
      failedAliases,
      reason:
        failedAliases.length > 0
          ? resolve(
              msg(
                "Step {step} failed ({members}). Resume from this step without re-running finished stages.",
                {
                  step: currentNodeLabel,
                  members: failedAliases.join(", "),
                },
              ),
            )
          : resolve(
              msg("Step {step} failed. Resume from this step without re-running finished stages.", {
                step: currentNodeLabel,
              }),
            ),
      canRetryCurrentStep: currentNode !== undefined,
    };
  }

  if (run.status === "paused") {
    return {
      kind: "paused",
      currentNodeIndex: run.currentNodeIndex,
      currentNodeLabel,
      failedAliases: [],
      reason: resolve(
        msg("Workflow is paused at {step}. Resume or re-dispatch this step when ready.", {
          step: currentNodeLabel,
        }),
      ),
      canRetryCurrentStep: currentNode !== undefined,
    };
  }

  if (run.status === "waiting_escalation") {
    return {
      kind: "waiting_escalation",
      currentNodeIndex: run.currentNodeIndex,
      currentNodeLabel,
      failedAliases: [],
      reason: resolve(
        msg("Review loop stalled at {step}. Pick a rescue action or retry from this step.", {
          step: currentNodeLabel,
        }),
      ),
      canRetryCurrentStep: currentNode !== undefined,
    };
  }

  if (run.status === "running" && currentNode && currentNode.kind !== "human_gate") {
    const deliveries = input.deliveries ?? [];
    const currentStepDeliveries = deliveries.filter((delivery) =>
      matchesCurrentWorkflowStepTag(delivery.workflowStepTag, run),
    );

    if (currentStepDeliveries.length === 0) {
      return {
        kind: "broken_chain",
        currentNodeIndex: run.currentNodeIndex,
        currentNodeLabel,
        failedAliases: [],
        reason: resolve(
          msg("No active dispatch found for {step} (broken handoff chain). Retry from this step.", {
            step: currentNodeLabel,
          }),
        ),
        canRetryCurrentStep: true,
      };
    }

    // Check latest delivery per member in this step so a previous retry does not stay flagged.
    const latestByMember = new Map<string, RoomDeliveryRecord>();
    for (const delivery of currentStepDeliveries) {
      latestByMember.set(delivery.memberKey, delivery);
    }
    const latestDeliveries = [...latestByMember.values()];
    const failedDeliveries = latestDeliveries.filter(
      (delivery) => delivery.status === "failed" || delivery.status === "cancelled",
    );
    if (failedDeliveries.length > 0) {
      const failedAliases = failedDeliveries.map((delivery) => delivery.alias);
      return {
        kind: "delivery_failed",
        currentNodeIndex: run.currentNodeIndex,
        currentNodeLabel,
        failedAliases,
        reason: resolve(
          msg("Handoff interrupted at {step} ({members} failed or cancelled). Retry this step.", {
            step: currentNodeLabel,
            members: failedAliases.join(", "),
          }),
        ),
        canRetryCurrentStep: true,
      };
    }

    if (input.memberPhaseByKey) {
      const pendingDeliveries = latestDeliveries.filter(
        (delivery) =>
          delivery.status === "queued" ||
          delivery.status === "running" ||
          delivery.status === "waiting",
      );
      if (pendingDeliveries.length > 0) {
        const anyMemberActive = pendingDeliveries.some((delivery) => {
          const phase = input.memberPhaseByKey?.get(delivery.memberKey);
          return phase !== undefined && ACTIVE_THREAD_PHASES.has(phase);
        });
        if (!anyMemberActive) {
          return {
            kind: "broken_chain",
            currentNodeIndex: run.currentNodeIndex,
            currentNodeLabel,
            failedAliases: pendingDeliveries.map((delivery) => delivery.alias),
            reason: resolve(
              msg(
                "Handoff stalled at {step}: no target thread is actively running (e.g. after a restart). Retry from this step.",
                { step: currentNodeLabel },
              ),
            ),
            canRetryCurrentStep: true,
          };
        }
      }
    }
  }

  return null;
}

export function evaluateMemberContextHealth(
  itemCount: number,
  threshold: number = DEFAULT_AUTO_LIGHTEN_ITEM_THRESHOLD,
): MemberContextHealth {
  const safeThreshold = Math.max(1, Math.floor(threshold));
  const safeCount = Math.max(0, Math.floor(itemCount));
  const ratio = safeCount / safeThreshold;
  const percent = Math.min(100, Math.round(ratio * 100));
  const level: MemberContextHealthLevel =
    safeCount >= safeThreshold ? "lighten_recommended" : ratio >= 0.75 ? "approaching" : "healthy";
  return {
    itemCount: safeCount,
    threshold: safeThreshold,
    percent,
    level,
  };
}

export type WorkflowDraftTemplateId =
  | "auto_members"
  | "standard_rd"
  | "multi_client_parallel"
  | "compact_dual_review";

export interface ClassifiedMemberRole {
  readonly roleKind: WorkflowGraphRoleKind;
  readonly stageOrder: number;
  readonly subKind: "pm" | "frontend" | "backend" | "qa" | "ops" | "general";
}

/**
 * Classifies a member's title or alias into a workflow graph roleKind and stage order
 * (recognizing PM/产品, 前端/小程序, 后端/研发, 质检/测试/审核, 运维/发布).
 */
export function classifyMemberWorkflowRole(label: string): ClassifiedMemberRole {
  const normalized = label.trim().toLowerCase();
  if (
    /项目经理|产品|需求|主控|统筹|协调|排期|\bpm\b|coordinator|product|manager|planner/i.test(
      normalized,
    )
  ) {
    return { roleKind: "coordinator", stageOrder: 0, subKind: "pm" };
  }
  if (/质检|测试|审核|审查|验收|\bqa\b|review|audit|test|verifier/i.test(normalized)) {
    return { roleKind: "reviewer", stageOrder: 2, subKind: "qa" };
  }
  if (/运维|发布|部署|安全|监控|devops|\bops\b|infra|sre|security|release/i.test(normalized)) {
    return { roleKind: "specialist", stageOrder: 3, subKind: "ops" };
  }
  if (
    /前端|小程序|界面|页面|移动端|客户端|\bui\b|\bux\b|frontend|web|mobile|miniprogram/i.test(
      normalized,
    )
  ) {
    return { roleKind: "implementer", stageOrder: 1, subKind: "frontend" };
  }
  if (
    /后端|服务|接口|数据库|架构|研发|开发|全栈|工程师|backend|server|api|dev|engineer/i.test(
      normalized,
    )
  ) {
    return { roleKind: "implementer", stageOrder: 1, subKind: "backend" };
  }
  return { roleKind: "specialist", stageOrder: 3, subKind: "general" };
}

function resolveMemberDriverAndModel(
  member: RoomMember,
  threadShellByKey: ReadonlyMap<string, EnvironmentThreadShell>,
  providersByEnvironment?: ReadonlyMap<EnvironmentId, readonly ServerProvider[]>,
): {
  readonly driverKind: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly serviceTier: string | null;
} {
  const shell = threadShellByKey.get(member.key);
  if (!shell?.modelSelection) {
    return { driverKind: null, model: null, effort: null, serviceTier: null };
  }
  const envProviders = providersByEnvironment?.get(member.ref.environmentId) ?? [];
  const driverKind =
    envProviders.find((provider) => provider.instanceId === shell.modelSelection.instanceId)
      ?.driver ?? shell.modelSelection.instanceId;
  const parsed = describeModelConfig({
    modelSelection: shell.modelSelection,
    driverKind,
  });
  const rawServiceTier = readOptionValue(
    shell.modelSelection.options,
    (id) => id === "serviceTier",
  );
  return {
    driverKind,
    model: shell.modelSelection.model,
    effort:
      parsed.effort ?? (driverKind === "codex" || driverKind === "antigravity" ? "high" : null),
    serviceTier: rawServiceTier ?? (driverKind === "codex" ? "default" : null),
  };
}

function defaultModelForRole(
  roleKind: WorkflowGraphRoleKind,
  subKind: ClassifiedMemberRole["subKind"],
  counterpartDriver?: string | null,
  counterpartModel?: string | null,
): {
  readonly driverKind: string;
  readonly model: string;
  readonly effort: string | null;
  readonly serviceTier: string | null;
} {
  if (roleKind === "reviewer") {
    const pairing = resolveCrossModelPairing({
      roleKind: "reviewer",
      counterpartDriver: counterpartDriver ?? "codex",
      counterpartModel: counterpartModel ?? "gpt-6.2-sol",
    });
    return {
      driverKind: pairing.recommendation.driverKind,
      model: pairing.recommendation.model,
      effort: pairing.recommendation.effort,
      serviceTier: pairing.recommendation.serviceTier,
    };
  }
  if (roleKind === "coordinator") {
    return {
      driverKind: "antigravity",
      model: "gemini-4-neon",
      effort: "high",
      serviceTier: null,
    };
  }
  return {
    driverKind: "codex",
    model: "gpt-6.2-sol",
    effort: "high",
    serviceTier: "default",
  };
}

function makeGraphNodeFromMember(input: {
  readonly id: string;
  readonly member: RoomMember | undefined;
  readonly fallbackLabel: string;
  readonly roleKind: WorkflowGraphRoleKind;
  readonly subKind: ClassifiedMemberRole["subKind"];
  readonly position: { readonly x: number; readonly y: number };
  readonly threadShellByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly providersByEnvironment?:
    | ReadonlyMap<EnvironmentId, readonly ServerProvider[]>
    | undefined;
  readonly counterpartDriver?: string | null | undefined;
  readonly counterpartModel?: string | null | undefined;
}): WorkflowGraphNode {
  const existing = input.member
    ? resolveMemberDriverAndModel(
        input.member,
        input.threadShellByKey,
        input.providersByEnvironment,
      )
    : null;
  const fallback = defaultModelForRole(
    input.roleKind,
    input.subKind,
    input.counterpartDriver,
    input.counterpartModel,
  );

  let driverKind = existing?.driverKind ?? fallback.driverKind;
  let model = existing?.model ?? fallback.model;
  let effort = existing?.effort ?? fallback.effort;
  let serviceTier = existing?.serviceTier ?? fallback.serviceTier;

  // Enforce Codex <-> Neon cross-model isolation when generating initial reviewer nodes.
  if (input.roleKind === "reviewer" && (input.counterpartDriver || input.counterpartModel)) {
    const workerFamily = classifyWorkflowModelFamily({
      driverKind: input.counterpartDriver,
      model: input.counterpartModel,
    });
    const reviewerFamily = classifyWorkflowModelFamily({ driverKind, model });
    if (workerFamily !== "other" && reviewerFamily === workerFamily) {
      driverKind = fallback.driverKind;
      model = fallback.model;
      effort = fallback.effort;
      serviceTier = fallback.serviceTier;
    }
  }

  return {
    id: input.id,
    label: input.member?.alias ?? input.fallbackLabel,
    roleKind: input.roleKind,
    threadId: input.member?.ref.threadId ?? null,
    driverKind,
    model,
    effort,
    serviceTier,
    freshContext: input.roleKind === "reviewer",
    condition: null,
    position: input.position,
  };
}

export interface GeneratedWorkflowGraphDraft {
  readonly name: string;
  readonly nodes: readonly WorkflowGraphNode[];
  readonly edges: readonly WorkflowGraphEdge[];
  readonly escalationPolicy: WorkflowGraphEscalationPolicy;
}

/**
 * Generates an initial server-persisted workflow graph draft from existing members or a quick
 * template while enforcing bidirectional Codex <-> Neon cross-model review pairing.
 */
export function generateWorkflowGraphDraft(input: {
  readonly templateId: WorkflowDraftTemplateId;
  readonly scopeTitle: string;
  readonly members: readonly RoomMember[];
  readonly threadShellByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly providersByEnvironment?:
    | ReadonlyMap<EnvironmentId, readonly ServerProvider[]>
    | undefined;
  readonly resolve?: MessageResolver;
}): GeneratedWorkflowGraphDraft {
  const resolve = input.resolve ?? m;
  const classified = input.members.map((member) => ({
    member,
    role: classifyMemberWorkflowRole(`${member.alias} ${member.fallbackTitle}`),
  }));

  const pickMember = (
    predicate: (entry: (typeof classified)[number]) => boolean,
    used: Set<string>,
  ) => {
    const found = classified.find((entry) => !used.has(entry.member.key) && predicate(entry));
    if (found) used.add(found.member.key);
    return found?.member;
  };

  if (input.templateId === "compact_dual_review") {
    const used = new Set<string>();
    const implMember =
      pickMember((e) => e.role.roleKind === "implementer", used) ?? pickMember(() => true, used);
    const revMember =
      pickMember((e) => e.role.roleKind === "reviewer", used) ?? pickMember(() => true, used);

    const implNode = makeGraphNodeFromMember({
      id: "node-implement",
      member: implMember,
      fallbackLabel: resolve(msg("Core Developer")),
      roleKind: "implementer",
      subKind: "backend",
      position: { x: 0, y: 0 },
      threadShellByKey: input.threadShellByKey,
      providersByEnvironment: input.providersByEnvironment,
    });
    const revNode = makeGraphNodeFromMember({
      id: "node-review",
      member: revMember,
      fallbackLabel: resolve(msg("Cross-Model Reviewer")),
      roleKind: "reviewer",
      subKind: "qa",
      position: { x: 260, y: 0 },
      threadShellByKey: input.threadShellByKey,
      providersByEnvironment: input.providersByEnvironment,
      counterpartDriver: implNode.driverKind,
      counterpartModel: implNode.model,
    });

    return {
      name: resolve(msg("{title} · Dual Cross-Review", { title: input.scopeTitle })),
      nodes: [implNode, revNode],
      edges: [
        { id: "edge-impl-review", source: implNode.id, target: revNode.id, kind: "handoff" },
        {
          id: "edge-review-reject",
          source: revNode.id,
          target: implNode.id,
          kind: "review_reject",
        },
      ],
      escalationPolicy: "hybrid",
    };
  }

  if (input.templateId === "multi_client_parallel") {
    const used = new Set<string>();
    const pmMember = pickMember((e) => e.role.roleKind === "coordinator", used);
    const feMember =
      pickMember((e) => e.role.subKind === "frontend", used) ??
      pickMember((e) => e.role.roleKind === "implementer", used);
    const beMember =
      pickMember((e) => e.role.subKind === "backend", used) ??
      pickMember((e) => e.role.roleKind === "implementer", used);
    const qaMember = pickMember((e) => e.role.roleKind === "reviewer", used);

    const pmNode = makeGraphNodeFromMember({
      id: "node-pm",
      member: pmMember,
      fallbackLabel: resolve(msg("Project Manager")),
      roleKind: "coordinator",
      subKind: "pm",
      position: { x: 0, y: 60 },
      threadShellByKey: input.threadShellByKey,
      providersByEnvironment: input.providersByEnvironment,
    });
    const feNode = makeGraphNodeFromMember({
      id: "node-frontend",
      member: feMember,
      fallbackLabel: resolve(msg("Frontend / Mini-Program")),
      roleKind: "implementer",
      subKind: "frontend",
      position: { x: 240, y: 0 },
      threadShellByKey: input.threadShellByKey,
      providersByEnvironment: input.providersByEnvironment,
    });
    const beNode = makeGraphNodeFromMember({
      id: "node-backend",
      member: beMember,
      fallbackLabel: resolve(msg("Backend Engineer")),
      roleKind: "implementer",
      subKind: "backend",
      position: { x: 240, y: 120 },
      threadShellByKey: input.threadShellByKey,
      providersByEnvironment: input.providersByEnvironment,
    });
    const qaNode = makeGraphNodeFromMember({
      id: "node-qa",
      member: qaMember,
      fallbackLabel: resolve(msg("Independent QA")),
      roleKind: "reviewer",
      subKind: "qa",
      position: { x: 480, y: 60 },
      threadShellByKey: input.threadShellByKey,
      providersByEnvironment: input.providersByEnvironment,
      counterpartDriver: beNode.driverKind,
      counterpartModel: beNode.model,
    });

    return {
      name: resolve(msg("{title} · Parallel Multi-Client", { title: input.scopeTitle })),
      nodes: [pmNode, feNode, beNode, qaNode],
      edges: [
        { id: "edge-pm-fe", source: pmNode.id, target: feNode.id, kind: "parallel" },
        { id: "edge-pm-be", source: pmNode.id, target: beNode.id, kind: "parallel" },
        { id: "edge-fe-qa", source: feNode.id, target: qaNode.id, kind: "handoff" },
        { id: "edge-be-qa", source: beNode.id, target: qaNode.id, kind: "handoff" },
        { id: "edge-qa-be", source: qaNode.id, target: beNode.id, kind: "review_reject" },
      ],
      escalationPolicy: "hybrid",
    };
  }

  if (input.templateId === "standard_rd" || input.members.length === 0) {
    const used = new Set<string>();
    const pmMember = pickMember((e) => e.role.roleKind === "coordinator", used);
    const devMember =
      pickMember((e) => e.role.roleKind === "implementer", used) ??
      pickMember((e) => e.role.roleKind === "specialist", used);
    const qaMember = pickMember((e) => e.role.roleKind === "reviewer", used);
    const opsMember = pickMember((e) => e.role.subKind === "ops", used);

    const pmNode = makeGraphNodeFromMember({
      id: "node-pm",
      member: pmMember,
      fallbackLabel: resolve(msg("Project Manager")),
      roleKind: "coordinator",
      subKind: "pm",
      position: { x: 0, y: 0 },
      threadShellByKey: input.threadShellByKey,
      providersByEnvironment: input.providersByEnvironment,
    });
    const devNode = makeGraphNodeFromMember({
      id: "node-dev",
      member: devMember,
      fallbackLabel: resolve(msg("Core Developer")),
      roleKind: "implementer",
      subKind: "backend",
      position: { x: 240, y: 0 },
      threadShellByKey: input.threadShellByKey,
      providersByEnvironment: input.providersByEnvironment,
    });
    const qaNode = makeGraphNodeFromMember({
      id: "node-qa",
      member: qaMember,
      fallbackLabel: resolve(msg("Independent Reviewer")),
      roleKind: "reviewer",
      subKind: "qa",
      position: { x: 480, y: 0 },
      threadShellByKey: input.threadShellByKey,
      providersByEnvironment: input.providersByEnvironment,
      counterpartDriver: devNode.driverKind,
      counterpartModel: devNode.model,
    });

    const nodes: WorkflowGraphNode[] = [pmNode, devNode, qaNode];
    const edges: WorkflowGraphEdge[] = [
      { id: "edge-pm-dev", source: pmNode.id, target: devNode.id, kind: "handoff" },
      { id: "edge-dev-qa", source: devNode.id, target: qaNode.id, kind: "handoff" },
      { id: "edge-qa-dev", source: qaNode.id, target: devNode.id, kind: "review_reject" },
    ];

    if (opsMember) {
      const opsNode = makeGraphNodeFromMember({
        id: "node-ops",
        member: opsMember,
        fallbackLabel: resolve(msg("Release & Ops")),
        roleKind: "specialist",
        subKind: "ops",
        position: { x: 720, y: 0 },
        threadShellByKey: input.threadShellByKey,
        providersByEnvironment: input.providersByEnvironment,
      });
      nodes.push(opsNode);
      edges.push({ id: "edge-qa-ops", source: qaNode.id, target: opsNode.id, kind: "handoff" });
    }

    return {
      name: resolve(msg("{title} · Standard R&D Pipeline", { title: input.scopeTitle })),
      nodes,
      edges,
      escalationPolicy: "hybrid",
    };
  }

  // auto_members: group all existing members into ordered stages (coordinator -> implementer -> reviewer -> specialist).
  const coordinators = classified.filter((entry) => entry.role.roleKind === "coordinator");
  const implementers = classified.filter((entry) => entry.role.roleKind === "implementer");
  const reviewers = classified.filter((entry) => entry.role.roleKind === "reviewer");
  const specialists = classified.filter((entry) => entry.role.roleKind === "specialist");

  const nodes: WorkflowGraphNode[] = [];
  const edges: WorkflowGraphEdge[] = [];

  const stageGroups: Array<{
    readonly roleKind: WorkflowGraphRoleKind;
    readonly entries: typeof classified;
  }> = [
    ...(coordinators.length > 0
      ? [{ roleKind: "coordinator" as const, entries: coordinators }]
      : []),
    ...(implementers.length > 0
      ? [{ roleKind: "implementer" as const, entries: implementers }]
      : []),
    ...(reviewers.length > 0 ? [{ roleKind: "reviewer" as const, entries: reviewers }] : []),
    ...(specialists.length > 0 ? [{ roleKind: "specialist" as const, entries: specialists }] : []),
  ];

  const primaryImplEntry = implementers[0];
  const primaryImplModel = primaryImplEntry
    ? resolveMemberDriverAndModel(
        primaryImplEntry.member,
        input.threadShellByKey,
        input.providersByEnvironment,
      )
    : null;
  const effectiveCounterpartDriver = primaryImplModel?.driverKind ?? "codex";
  const effectiveCounterpartModel = primaryImplModel?.model ?? "gpt-6.2-sol";

  const stageNodeIds: Array<readonly string[]> = [];

  stageGroups.forEach((stage, stageIndex) => {
    const ids: string[] = [];
    stage.entries.forEach((entry, rowIndex) => {
      const nodeId = `member-${stageIndex}-${rowIndex}`;
      ids.push(nodeId);
      nodes.push(
        makeGraphNodeFromMember({
          id: nodeId,
          member: entry.member,
          fallbackLabel: entry.member.alias,
          roleKind: stage.roleKind,
          subKind: entry.role.subKind,
          position: { x: stageIndex * 240, y: rowIndex * 110 },
          threadShellByKey: input.threadShellByKey,
          providersByEnvironment: input.providersByEnvironment,
          ...(stage.roleKind === "reviewer"
            ? {
                counterpartDriver: effectiveCounterpartDriver,
                counterpartModel: effectiveCounterpartModel,
              }
            : {}),
        }),
      );
    });
    stageNodeIds.push(ids);
  });

  // If existing members had implementers but no reviewer yet, add a placeholder cross-model reviewer stage.
  if (implementers.length > 0 && reviewers.length === 0) {
    const reviewerId = "node-auto-reviewer";
    nodes.push(
      makeGraphNodeFromMember({
        id: reviewerId,
        member: undefined,
        fallbackLabel: resolve(msg("Cross-Model Reviewer")),
        roleKind: "reviewer",
        subKind: "qa",
        position: { x: stageNodeIds.length * 240, y: 0 },
        threadShellByKey: input.threadShellByKey,
        providersByEnvironment: input.providersByEnvironment,
        counterpartDriver: effectiveCounterpartDriver,
        counterpartModel: effectiveCounterpartModel,
      }),
    );
    stageNodeIds.push([reviewerId]);
  }

  for (let stageIdx = 0; stageIdx < stageNodeIds.length - 1; stageIdx += 1) {
    const currentStage = stageNodeIds[stageIdx]!;
    const nextStage = stageNodeIds[stageIdx + 1]!;
    const edgeKind = nextStage.length > 1 ? "parallel" : "handoff";
    for (const sourceId of currentStage) {
      for (const targetId of nextStage) {
        edges.push({
          id: `edge-${sourceId}-${targetId}`,
          source: sourceId,
          target: targetId,
          kind: edgeKind,
        });
      }
    }
  }

  // Wire review_reject edge from first reviewer back to first implementer.
  const firstImplementerNode = nodes.find((node) => node.roleKind === "implementer");
  const firstReviewerNode = nodes.find((node) => node.roleKind === "reviewer");
  if (firstImplementerNode && firstReviewerNode) {
    edges.push({
      id: `edge-reject-${firstReviewerNode.id}-${firstImplementerNode.id}`,
      source: firstReviewerNode.id,
      target: firstImplementerNode.id,
      kind: "review_reject",
    });
  }

  return {
    name: resolve(msg("{title} · Member Workflow", { title: input.scopeTitle })),
    nodes,
    edges,
    escalationPolicy: "hybrid",
  };
}

export interface SelectableModelOption {
  readonly value: string;
  readonly label: string;
  readonly driverKind: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly modelId: string;
}

export function listSelectableModelsForEnvironment(
  providers: readonly ServerProvider[],
): readonly SelectableModelOption[] {
  const entries = toAvailableProviderModelEntries(providers, null, null);
  const options: SelectableModelOption[] = [];
  for (const entry of entries) {
    if (!entry.enabled) continue;
    for (const model of entry.models) {
      options.push({
        value: `${entry.providerInstanceId}::${model.id}`,
        label: model.label,
        driverKind: entry.driverKind,
        providerInstanceId: ProviderInstanceId.make(entry.providerInstanceId),
        modelId: model.id,
      });
    }
  }
  return options;
}

export function applyCrossModelConflictFix(
  nodes: readonly WorkflowGraphNode[],
  conflict: WorkflowGraphCrossModelConflict,
): readonly WorkflowGraphNode[] {
  return nodes.map((node) =>
    node.id === conflict.targetNodeId
      ? {
          ...node,
          driverKind: conflict.recommendation.driverKind,
          model: conflict.recommendation.model,
          effort: conflict.recommendation.effort,
          serviceTier: conflict.recommendation.serviceTier,
        }
      : node,
  );
}

export interface WorkflowBoardOwnerProjectCandidate {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  readonly projectKey: string;
  readonly memberProjects?: readonly {
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
    readonly physicalProjectKey?: string | undefined;
  }[];
}

export interface ResolvedWorkflowBoardOwner {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectKey: string | null;
}

function resolveUniqueCoSourcedShellOwner(
  shells: readonly Pick<EnvironmentThreadShell, "environmentId" | "projectId">[] | undefined,
): { readonly environmentId: EnvironmentId; readonly projectId: ProjectId } | null {
  if (!shells || shells.length === 0) return null;
  let unique: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId } | null =
    null;
  for (const shell of shells) {
    if (!unique) {
      unique = { environmentId: shell.environmentId, projectId: shell.projectId };
      continue;
    }
    if (unique.environmentId !== shell.environmentId || unique.projectId !== shell.projectId) {
      return null;
    }
  }
  return unique;
}

/**
 * Resolves a co-sourced `(environmentId, projectId, projectKey)` owner for the workflow board.
 * Never mixes environment and project across unrelated sources, and never lets a foreign room
 * member hijack a department's owning project.
 */
export function resolveWorkflowBoardOwner(input: {
  readonly explicitProjectGroup?: WorkflowBoardOwnerProjectCandidate | null | undefined;
  readonly department?: { readonly projectKey: string } | null | undefined;
  readonly departmentShells?:
    | readonly Pick<EnvironmentThreadShell, "environmentId" | "projectId">[]
    | undefined;
  readonly roomMemberShells?:
    | readonly Pick<EnvironmentThreadShell, "environmentId" | "projectId">[]
    | undefined;
  readonly projectGroups: readonly WorkflowBoardOwnerProjectCandidate[];
}): ResolvedWorkflowBoardOwner | null {
  if (input.explicitProjectGroup) {
    return {
      environmentId: input.explicitProjectGroup.environmentId,
      projectId: input.explicitProjectGroup.id,
      projectKey: input.explicitProjectGroup.projectKey,
    };
  }

  if (input.department) {
    const exactGroup = input.projectGroups.find(
      (group) => group.projectKey === input.department!.projectKey,
    );
    if (exactGroup) {
      return {
        environmentId: exactGroup.environmentId,
        projectId: exactGroup.id,
        projectKey: exactGroup.projectKey,
      };
    }

    for (const group of input.projectGroups) {
      const matchedPhysicalMember = group.memberProjects?.find(
        (member) => member.physicalProjectKey === input.department!.projectKey,
      );
      if (matchedPhysicalMember) {
        return {
          environmentId: matchedPhysicalMember.environmentId,
          projectId: matchedPhysicalMember.id,
          projectKey: group.projectKey,
        };
      }
    }

    for (const group of input.projectGroups) {
      const matchedMember = group.memberProjects?.find(
        (member) => `${member.environmentId}:${member.id}` === input.department!.projectKey,
      );
      if (matchedMember) {
        return {
          environmentId: matchedMember.environmentId,
          projectId: matchedMember.id,
          projectKey: group.projectKey,
        };
      }
    }

    const uniqueDeptShellOwner = resolveUniqueCoSourcedShellOwner(input.departmentShells);
    if (uniqueDeptShellOwner) {
      return {
        environmentId: uniqueDeptShellOwner.environmentId,
        projectId: uniqueDeptShellOwner.projectId,
        projectKey: input.department.projectKey,
      };
    }

    return null;
  }

  const uniqueRoomShellOwner = resolveUniqueCoSourcedShellOwner(input.roomMemberShells);
  if (!uniqueRoomShellOwner) return null;

  const matchedGroup =
    input.projectGroups.find(
      (group) =>
        (group.environmentId === uniqueRoomShellOwner.environmentId &&
          group.id === uniqueRoomShellOwner.projectId) ||
        group.memberProjects?.some(
          (member) =>
            member.environmentId === uniqueRoomShellOwner.environmentId &&
            member.id === uniqueRoomShellOwner.projectId,
        ),
    ) ?? null;

  return {
    environmentId: uniqueRoomShellOwner.environmentId,
    projectId: uniqueRoomShellOwner.projectId,
    projectKey: matchedGroup?.projectKey ?? null,
  };
}

/**
 * Resolves the owning environment for unbound workflow graph nodes.
 * Uses the explicit graph owner environment first, then a matching environment prefix from
 * `scopeKey`, and finally a unique environment shared by all room members (never picks
 * `roomMembers[0]` when members span multiple environments, and never borrows another env).
 */
export function resolveWorkflowGraphEnvironmentId(input: {
  readonly explicitEnvironmentId?: EnvironmentId | null | undefined;
  readonly scopeKey?: string | null | undefined;
  readonly roomMembers: readonly RoomMember[];
  readonly providersByEnvironment?:
    | ReadonlyMap<EnvironmentId, readonly ServerProvider[]>
    | undefined;
}): EnvironmentId | null {
  if (input.explicitEnvironmentId !== undefined) {
    return input.explicitEnvironmentId;
  }

  if (input.scopeKey && input.providersByEnvironment) {
    for (const envId of input.providersByEnvironment.keys()) {
      if (input.scopeKey.startsWith(`${envId}:`)) {
        return envId;
      }
    }
  }

  let uniqueMemberEnvId: EnvironmentId | null = null;
  for (const member of input.roomMembers) {
    if (uniqueMemberEnvId === null) {
      uniqueMemberEnvId = member.ref.environmentId;
      continue;
    }
    if (uniqueMemberEnvId !== member.ref.environmentId) {
      return null;
    }
  }
  return uniqueMemberEnvId;
}

/**
 * Resolves selectable models strictly from the selected node's owning environment:
 * bound nodes use their bound member's environment; unbound nodes use the graph's owning
 * environment. Never borrows models from another environment when missing.
 */
export function resolveNodeSelectableModels(input: {
  readonly node: WorkflowGraphNode;
  readonly roomMembers: readonly RoomMember[];
  readonly graphEnvironmentId: EnvironmentId | null;
  readonly providersByEnvironment?:
    | ReadonlyMap<EnvironmentId, readonly ServerProvider[]>
    | undefined;
}): readonly SelectableModelOption[] {
  if (!input.providersByEnvironment || input.providersByEnvironment.size === 0) {
    return [];
  }
  const boundMember = input.node.threadId
    ? (input.roomMembers.find(
        (member) => String(member.ref.threadId) === String(input.node.threadId),
      ) ?? null)
    : null;
  const targetEnvId = boundMember ? boundMember.ref.environmentId : input.graphEnvironmentId;
  if (!targetEnvId) return [];
  const envProviders = input.providersByEnvironment.get(targetEnvId);
  if (!envProviders || envProviders.length === 0) return [];
  return listSelectableModelsForEnvironment(envProviders);
}
