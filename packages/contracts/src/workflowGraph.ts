import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import type { ProviderOptionSelection } from "./model.ts";
import type { ProviderInstanceId } from "./providerInstance.ts";
import type { ServerProvider, ServerProviderModel } from "./server.ts";

export const WORKFLOW_GRAPH_MAX_BYTES = 64 * 1024;
export const WORKFLOW_GRAPH_HISTORY_LIMIT = 10;
export const WORKFLOW_GRAPH_SUMMARY_MAX_CHARS = 1_500;

export const WorkflowGraphScope = Schema.Literals(["project", "department"]);
export type WorkflowGraphScope = typeof WorkflowGraphScope.Type;

export const WorkflowGraphRoleKind = Schema.Literals([
  "coordinator",
  "implementer",
  "reviewer",
  "specialist",
]);
export type WorkflowGraphRoleKind = typeof WorkflowGraphRoleKind.Type;

export const WorkflowGraphEdgeKind = Schema.Literals([
  "handoff",
  "parallel",
  "review_reject",
  "escalate",
]);
export type WorkflowGraphEdgeKind = typeof WorkflowGraphEdgeKind.Type;

export const WorkflowGraphEscalationPolicy = Schema.Literals(["hybrid", "notify_only", "auto"]);
export type WorkflowGraphEscalationPolicy = typeof WorkflowGraphEscalationPolicy.Type;

export const WorkflowGraphModelFamily = Schema.Literals([
  "codex",
  "antigravity",
  "claude",
  "other",
]);
export type WorkflowGraphModelFamily = typeof WorkflowGraphModelFamily.Type;

export const WorkflowGraphPosition = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
});
export type WorkflowGraphPosition = typeof WorkflowGraphPosition.Type;

export const WorkflowGraphNode = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  roleKind: WorkflowGraphRoleKind,
  threadId: Schema.optional(Schema.NullOr(ThreadId)),
  driverKind: Schema.optional(Schema.NullOr(Schema.String)),
  model: Schema.optional(Schema.NullOr(Schema.String)),
  effort: Schema.optional(Schema.NullOr(Schema.String)),
  serviceTier: Schema.optional(Schema.NullOr(Schema.String)),
  freshContext: Schema.Boolean,
  condition: Schema.optional(Schema.NullOr(Schema.String)),
  position: WorkflowGraphPosition,
});
export type WorkflowGraphNode = typeof WorkflowGraphNode.Type;

export const WorkflowGraphEdge = Schema.Struct({
  id: TrimmedNonEmptyString,
  source: TrimmedNonEmptyString,
  target: TrimmedNonEmptyString,
  kind: WorkflowGraphEdgeKind,
  label: Schema.optional(Schema.NullOr(Schema.String)),
});
export type WorkflowGraphEdge = typeof WorkflowGraphEdge.Type;

export const WorkflowGraphSnapshot = Schema.Struct({
  version: NonNegativeInt,
  updatedAt: IsoDateTime,
  contentHash: Schema.String,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  nodes: Schema.Array(WorkflowGraphNode),
  edges: Schema.Array(WorkflowGraphEdge),
  escalationPolicy: WorkflowGraphEscalationPolicy,
});
export type WorkflowGraphSnapshot = typeof WorkflowGraphSnapshot.Type;

export const WorkflowGraphDocument = Schema.Struct({
  projectId: ProjectId,
  scope: WorkflowGraphScope,
  departmentId: Schema.NullOr(TrimmedNonEmptyString),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  nodes: Schema.Array(WorkflowGraphNode),
  edges: Schema.Array(WorkflowGraphEdge),
  escalationPolicy: WorkflowGraphEscalationPolicy,
  version: NonNegativeInt,
  updatedAt: Schema.NullOr(IsoDateTime),
  contentHash: Schema.NullOr(Schema.String),
  history: Schema.Array(WorkflowGraphSnapshot),
});
export type WorkflowGraphDocument = typeof WorkflowGraphDocument.Type;

export const WorkflowGraphRecommendedPairing = Schema.Struct({
  driverKind: Schema.String,
  model: Schema.String,
  displayName: Schema.String,
  effort: Schema.NullOr(Schema.String),
  serviceTier: Schema.NullOr(Schema.String),
  family: WorkflowGraphModelFamily,
});
export type WorkflowGraphRecommendedPairing = typeof WorkflowGraphRecommendedPairing.Type;

export const WorkflowGraphCrossModelConflict = Schema.Struct({
  code: Schema.Literal("same_family_review"),
  edgeId: Schema.String,
  sourceNodeId: Schema.String,
  sourceLabel: Schema.String,
  sourceFamily: WorkflowGraphModelFamily,
  targetNodeId: Schema.String,
  targetLabel: Schema.String,
  targetFamily: WorkflowGraphModelFamily,
  recommendation: WorkflowGraphRecommendedPairing,
  message: Schema.String,
});
export type WorkflowGraphCrossModelConflict = typeof WorkflowGraphCrossModelConflict.Type;

export const GetWorkflowGraphInput = Schema.Struct({
  projectId: ProjectId,
  scope: WorkflowGraphScope,
  departmentId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
});
export type GetWorkflowGraphInput = typeof GetWorkflowGraphInput.Type;

export const GetWorkflowGraphResult = Schema.Struct({
  writable: Schema.Boolean,
  exists: Schema.Boolean,
  document: WorkflowGraphDocument,
  crossModelWarnings: Schema.Array(WorkflowGraphCrossModelConflict),
});
export type GetWorkflowGraphResult = typeof GetWorkflowGraphResult.Type;

export const ListWorkflowGraphsInput = Schema.Struct({
  projectId: ProjectId,
});
export type ListWorkflowGraphsInput = typeof ListWorkflowGraphsInput.Type;

export const ListWorkflowGraphsResult = Schema.Struct({
  projectId: ProjectId,
  writable: Schema.Boolean,
  graphs: Schema.Array(WorkflowGraphDocument),
});
export type ListWorkflowGraphsResult = typeof ListWorkflowGraphsResult.Type;

export const SaveWorkflowGraphInput = Schema.Struct({
  projectId: ProjectId,
  scope: WorkflowGraphScope,
  departmentId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  nodes: Schema.Array(WorkflowGraphNode),
  edges: Schema.Array(WorkflowGraphEdge),
  escalationPolicy: Schema.optional(WorkflowGraphEscalationPolicy),
  expectedHash: Schema.optional(Schema.NullOr(Schema.String)),
});
export type SaveWorkflowGraphInput = typeof SaveWorkflowGraphInput.Type;

export const SaveWorkflowGraphResult = Schema.Struct({
  document: WorkflowGraphDocument,
  crossModelWarnings: Schema.Array(WorkflowGraphCrossModelConflict),
});
export type SaveWorkflowGraphResult = typeof SaveWorkflowGraphResult.Type;

export const RollbackWorkflowGraphInput = Schema.Struct({
  projectId: ProjectId,
  scope: WorkflowGraphScope,
  departmentId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  targetVersion: NonNegativeInt,
  expectedHash: Schema.optional(Schema.NullOr(Schema.String)),
});
export type RollbackWorkflowGraphInput = typeof RollbackWorkflowGraphInput.Type;

export const RollbackWorkflowGraphResult = Schema.Struct({
  document: WorkflowGraphDocument,
  rolledBackFromVersion: NonNegativeInt,
  restoredVersion: NonNegativeInt,
  crossModelWarnings: Schema.Array(WorkflowGraphCrossModelConflict),
});
export type RollbackWorkflowGraphResult = typeof RollbackWorkflowGraphResult.Type;

export const WorkflowGraphErrorCode = Schema.Literals([
  "conflict",
  "not_found",
  "read_only",
  "too_large",
  "path_escape",
  "invalid_graph",
  "version_not_found",
  "io_error",
]);
export type WorkflowGraphErrorCode = typeof WorkflowGraphErrorCode.Type;

export class WorkflowGraphError extends Schema.TaggedError<WorkflowGraphError>()(
  "WorkflowGraphError",
  {
    code: WorkflowGraphErrorCode,
    projectId: Schema.optional(ProjectId),
    scope: Schema.optional(WorkflowGraphScope),
    departmentId: Schema.optional(Schema.NullOr(Schema.String)),
    sizeBytes: Schema.optional(NonNegativeInt),
    maxBytes: Schema.optional(NonNegativeInt),
    detail: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.code) {
      case "conflict":
        return "Workflow graph changed on disk. Reload before saving or rolling back.";
      case "not_found":
        return "Target project or workflow graph was not found.";
      case "read_only":
        return "This project is archived or read-only, so its workflow graph cannot be modified.";
      case "too_large":
        return `Workflow graph exceeds the ${this.maxBytes ?? WORKFLOW_GRAPH_MAX_BYTES}-byte limit${
          this.sizeBytes !== undefined ? ` (${this.sizeBytes} bytes)` : ""
        }.`;
      case "path_escape":
        return "Refused to access workflow graph outside the isolated workflow storage root.";
      case "invalid_graph":
        return this.detail ?? "Workflow graph definition is invalid.";
      case "version_not_found":
        return this.detail ?? "Requested workflow graph version was not found in history.";
      case "io_error":
        return "Could not access workflow graph storage.";
    }
  }
}

export const LightenThreadNowInput = Schema.Struct({
  threadId: ThreadId,
});
export type LightenThreadNowInput = typeof LightenThreadNowInput.Type;

export const LightenThreadNowReason = Schema.Literals([
  "not_found",
  "deleted",
  "archived",
  "settled",
  "not_top_level",
  "snoozed",
  "provider_disabled",
  "busy_run",
  "pending_plan",
  "pending_request",
  "pending_transfer",
  "blocked_wait",
  "unsettled_checkpoint",
  "active_subagent",
  "pending_background_work",
  "no_completed_runs",
  "already_lightened",
  "dispatch_failed",
]);
export type LightenThreadNowReason = typeof LightenThreadNowReason.Type;

export const LightenThreadNowResult = Schema.Struct({
  threadId: ThreadId,
  lightened: Schema.Boolean,
  activeContextItemCount: NonNegativeInt,
  handoffFilePath: Schema.NullOr(Schema.String),
  reason: Schema.optional(LightenThreadNowReason),
  message: Schema.String,
});
export type LightenThreadNowResult = typeof LightenThreadNowResult.Type;

const CODEX_PAIRING: WorkflowGraphRecommendedPairing = {
  driverKind: "codex",
  model: "gpt-6.2-sol",
  displayName: "Codex GPT-6.2-Sol (high, Standard)",
  effort: "high",
  serviceTier: "default",
  family: "codex",
};

const NEON_PAIRING: WorkflowGraphRecommendedPairing = {
  driverKind: "antigravity",
  model: "gemini-4-neon",
  displayName: "Gemini 4 Neon (high)",
  effort: "high",
  serviceTier: null,
  family: "antigravity",
};

const REASONING_OPTION_IDS = new Set([
  "reasoningEffort",
  "effort",
  "thought_level",
  "thinking_level",
]);

/**
 * Classifies a provider/model into its review-isolation family (`codex`, `antigravity`, `claude`, `other`).
 * Inspects model slug before driver so `claude-*` models hosted on `antigravity` stay isolated from Gemini/Neon.
 */
export function classifyWorkflowModelFamily(input: {
  readonly driverKind?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly instanceId?: string | null | undefined;
}): WorkflowGraphModelFamily {
  const model = (input.model ?? "").trim().toLowerCase();
  if (model.length > 0) {
    if (/(?:^|[-_/:])claude(?=$|[-_/:0-9.])|sonnet|opus|haiku/i.test(model)) {
      return "claude";
    }
    if (/(?:^|[-_/:])gemini(?=$|[-_/:0-9.])|orchestrator-neon|\bneon\b|hydrogen/i.test(model)) {
      return "antigravity";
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
  if (/\b(?:antigravity|gemini)\b/i.test(driverOrInstance)) {
    return "antigravity";
  }
  return "other";
}

export type WorkflowAvailableProvider = Pick<
  ServerProvider,
  "instanceId" | "driver" | "enabled" | "status" | "models"
>;

export function isScarceWorkflowModel(input: {
  readonly slug?: string | null | undefined;
  readonly name?: string | null | undefined;
}): boolean {
  const combined = `${input.slug ?? ""} ${input.name ?? ""}`.toLowerCase();
  return /(?:^|[-_/: ])opus(?=$|[-_/:0-9. ])/i.test(combined);
}

function pickMatchingModel(
  models: ReadonlyArray<ServerProviderModel>,
  desiredSlug: string,
  family: WorkflowGraphModelFamily,
): ServerProviderModel | null {
  const eligible = models.filter(
    (candidate) =>
      !isScarceWorkflowModel(candidate) &&
      classifyWorkflowModelFamily({ model: candidate.slug }) === family,
  );
  if (eligible.length === 0) return null;

  const desiredLower = desiredSlug.toLowerCase();
  const exact = eligible.find((candidate) => candidate.slug.toLowerCase() === desiredLower);
  if (exact) return exact;

  const nonLegacy = eligible.find((candidate) => !candidate.isLegacy);
  return nonLegacy ?? eligible[0] ?? null;
}

function buildProviderOptions(
  model: ServerProviderModel | null,
  recommendation: WorkflowGraphRecommendedPairing,
): ReadonlyArray<ProviderOptionSelection> {
  const descriptors = model?.capabilities?.optionDescriptors ?? [];
  const options: ProviderOptionSelection[] = [];

  if (recommendation.effort !== null) {
    const reasoningDescriptor = descriptors.find(
      (descriptor) =>
        descriptor.type === "select" &&
        (descriptor.role === "reasoning" || REASONING_OPTION_IDS.has(descriptor.id)),
    );
    if (reasoningDescriptor && reasoningDescriptor.type === "select") {
      const preferredOrder = [recommendation.effort, "xhigh", "high", "max"];
      const matched = preferredOrder.find((choice) =>
        reasoningDescriptor.options.some((opt) => opt.id === choice),
      );
      if (matched) {
        options.push({ id: reasoningDescriptor.id, value: matched });
      }
    } else if (recommendation.driverKind === "codex") {
      options.push({ id: "reasoningEffort", value: recommendation.effort });
    } else if (recommendation.driverKind === "antigravity") {
      options.push({ id: "thought_level", value: recommendation.effort });
    }
  }

  if (recommendation.serviceTier !== null) {
    const tierDescriptor = descriptors.find(
      (descriptor) => descriptor.type === "select" && descriptor.id === "serviceTier",
    );
    if (tierDescriptor && tierDescriptor.type === "select") {
      const matched = tierDescriptor.options.find((opt) => opt.id === recommendation.serviceTier);
      if (matched) {
        options.push({ id: "serviceTier", value: matched.id });
      }
    } else if (recommendation.driverKind === "codex") {
      options.push({ id: "serviceTier", value: recommendation.serviceTier });
    }
  }

  return options;
}

/**
 * Resolves bidirectional Codex <-> Neon cross-model pairing without silently degrading to scarce Opus.
 * - Codex counterpart -> Antigravity / Gemini 4 Neon (high)
 * - Antigravity/Neon counterpart -> Codex / GPT-6.2-Sol (high, Standard serviceTier: default)
 * - Without a counterpart: implementer/reviewer default to Codex high+default; coordinator/specialist default to Neon high.
 */
export function resolveCrossModelPairing(input: {
  readonly roleKind: WorkflowGraphRoleKind;
  readonly counterpartDriver?: string | null | undefined;
  readonly counterpartModel?: string | null | undefined;
  readonly availableProviders?: ReadonlyArray<WorkflowAvailableProvider> | undefined;
}): {
  readonly recommendation: WorkflowGraphRecommendedPairing;
  readonly instanceId: ProviderInstanceId | null;
  readonly model: string;
  readonly options: ReadonlyArray<ProviderOptionSelection>;
} {
  const counterpartFamily = classifyWorkflowModelFamily({
    driverKind: input.counterpartDriver,
    model: input.counterpartModel,
  });

  let recommendation: WorkflowGraphRecommendedPairing;
  if (counterpartFamily === "codex") {
    recommendation = NEON_PAIRING;
  } else if (counterpartFamily === "antigravity") {
    recommendation = CODEX_PAIRING;
  } else if (counterpartFamily === "claude") {
    recommendation = input.roleKind === "reviewer" ? CODEX_PAIRING : NEON_PAIRING;
  } else if (input.roleKind === "coordinator" || input.roleKind === "specialist") {
    recommendation = NEON_PAIRING;
  } else {
    recommendation = CODEX_PAIRING;
  }

  const providers = input.availableProviders ?? [];
  const candidates = providers.filter(
    (provider) =>
      provider.enabled &&
      provider.status !== "disabled" &&
      provider.driver === recommendation.driverKind,
  );
  const rankedCandidates = [
    ...candidates.filter((provider) => provider.status === "ready"),
    ...candidates.filter((provider) => provider.status !== "ready" && provider.status !== "error"),
    ...candidates.filter((provider) => provider.status === "error"),
  ];

  let matchedProvider: WorkflowAvailableProvider | null = null;
  let pickedModel: ServerProviderModel | null = null;
  for (const candidate of rankedCandidates) {
    const model = pickMatchingModel(candidate.models, recommendation.model, recommendation.family);
    if (model !== null) {
      matchedProvider = candidate;
      pickedModel = model;
      break;
    }
  }

  if (matchedProvider === null || pickedModel === null) {
    return {
      recommendation,
      instanceId: null,
      model: recommendation.model,
      options: buildProviderOptions(null, recommendation),
    };
  }

  const resolvedModel = pickedModel.slug;
  return {
    recommendation:
      resolvedModel === recommendation.model
        ? recommendation
        : {
            ...recommendation,
            model: resolvedModel,
            displayName: pickedModel.name ?? resolvedModel,
          },
    instanceId: matchedProvider.instanceId,
    model: resolvedModel,
    options: buildProviderOptions(pickedModel, recommendation),
  };
}

/**
 * Audits workflow graph edges for same-family review violations (Codex <-> Codex, Antigravity/Neon <-> Antigravity/Neon, Claude <-> Claude).
 */
export function evaluateWorkflowCrossModelConflicts(
  nodes: ReadonlyArray<
    Pick<WorkflowGraphNode, "id" | "label" | "roleKind" | "driverKind" | "model">
  >,
  edges: ReadonlyArray<Pick<WorkflowGraphEdge, "id" | "source" | "target" | "kind">>,
): ReadonlyArray<WorkflowGraphCrossModelConflict> {
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const conflicts: WorkflowGraphCrossModelConflict[] = [];
  const seenPairs = new Set<string>();

  for (const edge of edges) {
    const sourceNode = nodeById.get(edge.source);
    const targetNode = nodeById.get(edge.target);
    if (!sourceNode || !targetNode) continue;

    let workerNode: (typeof nodes)[number] | null = null;
    let reviewerNode: (typeof nodes)[number] | null = null;

    if (targetNode.roleKind === "reviewer" && sourceNode.id !== targetNode.id) {
      workerNode = sourceNode;
      reviewerNode = targetNode;
    } else if (
      edge.kind === "review_reject" &&
      sourceNode.roleKind === "reviewer" &&
      targetNode.roleKind !== "reviewer" &&
      sourceNode.id !== targetNode.id
    ) {
      workerNode = targetNode;
      reviewerNode = sourceNode;
    }

    if (!workerNode || !reviewerNode) continue;

    const workerFamily = classifyWorkflowModelFamily({
      driverKind: workerNode.driverKind,
      model: workerNode.model,
    });
    const reviewerFamily = classifyWorkflowModelFamily({
      driverKind: reviewerNode.driverKind,
      model: reviewerNode.model,
    });

    if (workerFamily === "other" || reviewerFamily === "other" || workerFamily !== reviewerFamily) {
      continue;
    }

    const pairKey = `${workerNode.id}::${reviewerNode.id}`;
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);

    const { recommendation } = resolveCrossModelPairing({
      roleKind: "reviewer",
      counterpartDriver: workerNode.driverKind,
      counterpartModel: workerNode.model,
    });

    const recommendationText =
      recommendation.family === "antigravity"
        ? `antigravity / ${recommendation.model} (high)`
        : `codex / ${recommendation.model} (${recommendation.effort ?? "high"}, serviceTier: ${recommendation.serviceTier ?? "default"})`;

    conflicts.push({
      code: "same_family_review",
      edgeId: edge.id,
      sourceNodeId: workerNode.id,
      sourceLabel: workerNode.label,
      sourceFamily: workerFamily,
      targetNodeId: reviewerNode.id,
      targetLabel: reviewerNode.label,
      targetFamily: reviewerFamily,
      recommendation,
      message: `${workerNode.label} and reviewer ${reviewerNode.label} both use ${workerFamily}. Switch reviewer to ${recommendationText}.`,
    });
  }

  return conflicts;
}
