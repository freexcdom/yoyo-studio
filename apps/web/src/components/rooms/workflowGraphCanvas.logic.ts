import {
  isScarceWorkflowModel,
  resolveCrossModelPairing,
  type ServerProvider,
  type WorkflowGraphDocument,
  type WorkflowGraphEdge,
  type WorkflowGraphEdgeKind,
  type WorkflowGraphNode,
  type WorkflowGraphPosition,
  type WorkflowGraphRoleKind,
} from "@t3tools/contracts";

import { msg } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";
import type { RoomMember } from "~/state/rooms/types";
import type { RoomWorkflowRunState } from "~/state/rooms/workflowEngine";
import { listSelectableModelsForEnvironment } from "./departmentWorkflowBoard.logic";

export type WorkflowCanvasLayoutMode = "pipeline" | "mindmap";

export type WorkflowNodeRuntimeStatus =
  | "idle"
  | "running"
  | "completed"
  | "failed"
  | "waiting"
  | "paused";

export interface WorkflowGraphDraftSnapshot {
  readonly nodes: readonly WorkflowGraphNode[];
  readonly edges: readonly WorkflowGraphEdge[];
}

export interface WorkflowGraphScopeDraft {
  readonly baseVersion: number;
  readonly baseContentHash: string | null;
  readonly revision: number;
  readonly base: WorkflowGraphDraftSnapshot;
  readonly current: WorkflowGraphDraftSnapshot;
  readonly undoStack: readonly WorkflowGraphDraftSnapshot[];
  readonly redoStack: readonly WorkflowGraphDraftSnapshot[];
  readonly dirty: boolean;
}

export interface WorkflowGraphDriftState {
  readonly drifted: boolean;
  readonly baseVersion: number;
  readonly serverVersion: number;
}

export const MAX_WORKFLOW_UNDO_STACK = 40;

const PIPELINE_COL_SPACING = 300;
const PIPELINE_ROW_SPACING = 152;
const MINDMAP_COL_SPACING = 310;
const MINDMAP_LEAF_SPACING = 148;
const CANVAS_ORIGIN_OFFSET = 40;

const ROLE_PRIORITY: Readonly<Record<WorkflowGraphRoleKind, number>> = {
  coordinator: 0,
  implementer: 1,
  reviewer: 2,
  specialist: 3,
};

export function roundGraphPosition(position: {
  readonly x: number;
  readonly y: number;
}): WorkflowGraphPosition {
  return {
    x: Number.isFinite(position.x) ? Math.round(position.x) : 0,
    y: Number.isFinite(position.y) ? Math.round(position.y) : 0,
  };
}

function isFeedbackEdge(edge: Pick<WorkflowGraphEdge, "kind">): boolean {
  return edge.kind === "review_reject" || edge.kind === "escalate";
}

function areNodesEqual(a: WorkflowGraphNode, b: WorkflowGraphNode): boolean {
  return (
    a.id === b.id &&
    a.label === b.label &&
    a.roleKind === b.roleKind &&
    (a.threadId ?? null) === (b.threadId ?? null) &&
    (a.driverKind ?? null) === (b.driverKind ?? null) &&
    (a.model ?? null) === (b.model ?? null) &&
    (a.effort ?? null) === (b.effort ?? null) &&
    (a.serviceTier ?? null) === (b.serviceTier ?? null) &&
    a.freshContext === b.freshContext &&
    (a.condition ?? null) === (b.condition ?? null) &&
    a.position.x === b.position.x &&
    a.position.y === b.position.y
  );
}

function areEdgesEqual(a: WorkflowGraphEdge, b: WorkflowGraphEdge): boolean {
  return (
    a.id === b.id &&
    a.source === b.source &&
    a.target === b.target &&
    a.kind === b.kind &&
    (a.label ?? null) === (b.label ?? null)
  );
}

function areWorkflowGraphSnapshotsEqual(
  a: WorkflowGraphDraftSnapshot,
  b: WorkflowGraphDraftSnapshot,
): boolean {
  if (a.nodes.length !== b.nodes.length || a.edges.length !== b.edges.length) {
    return false;
  }
  for (let i = 0; i < a.nodes.length; i += 1) {
    if (!areNodesEqual(a.nodes[i]!, b.nodes[i]!)) return false;
  }
  for (let i = 0; i < a.edges.length; i += 1) {
    if (!areEdgesEqual(a.edges[i]!, b.edges[i]!)) return false;
  }
  return true;
}

export function createScopeDraftFromDocument(
  doc: WorkflowGraphDocument | null,
): WorkflowGraphScopeDraft {
  const snapshot: WorkflowGraphDraftSnapshot = {
    nodes: (doc?.nodes ?? []).map((node) => ({
      ...node,
      position: roundGraphPosition(node.position),
    })),
    edges: doc?.edges ?? [],
  };
  return {
    baseVersion: doc?.version ?? 0,
    baseContentHash: doc?.contentHash ?? null,
    revision: 0,
    base: snapshot,
    current: snapshot,
    undoStack: [],
    redoStack: [],
    dirty: false,
  };
}

export function commitDraftMutation(
  draft: WorkflowGraphScopeDraft,
  next: WorkflowGraphDraftSnapshot,
): WorkflowGraphScopeDraft {
  if (areWorkflowGraphSnapshotsEqual(draft.current, next)) {
    return draft;
  }
  const nextUndo = [...draft.undoStack, draft.current];
  const cappedUndo =
    nextUndo.length > MAX_WORKFLOW_UNDO_STACK
      ? nextUndo.slice(nextUndo.length - MAX_WORKFLOW_UNDO_STACK)
      : nextUndo;
  return {
    ...draft,
    revision: draft.revision + 1,
    current: next,
    undoStack: cappedUndo,
    redoStack: [],
    dirty: !areWorkflowGraphSnapshotsEqual(draft.base, next),
  };
}

export function undoScopeDraft(draft: WorkflowGraphScopeDraft): WorkflowGraphScopeDraft {
  if (draft.undoStack.length === 0) return draft;
  const previous = draft.undoStack[draft.undoStack.length - 1]!;
  const nextUndo = draft.undoStack.slice(0, -1);
  const nextRedo = [...draft.redoStack, draft.current];
  return {
    ...draft,
    revision: draft.revision + 1,
    current: previous,
    undoStack: nextUndo,
    redoStack: nextRedo,
    dirty: !areWorkflowGraphSnapshotsEqual(draft.base, previous),
  };
}

export function redoScopeDraft(draft: WorkflowGraphScopeDraft): WorkflowGraphScopeDraft {
  if (draft.redoStack.length === 0) return draft;
  const next = draft.redoStack[draft.redoStack.length - 1]!;
  const nextRedo = draft.redoStack.slice(0, -1);
  const nextUndo = [...draft.undoStack, draft.current];
  return {
    ...draft,
    revision: draft.revision + 1,
    current: next,
    undoStack: nextUndo,
    redoStack: nextRedo,
    dirty: !areWorkflowGraphSnapshotsEqual(draft.base, next),
  };
}

export function detectWorkflowGraphDrift(
  draft: WorkflowGraphScopeDraft | undefined,
  serverDoc: WorkflowGraphDocument | null,
): WorkflowGraphDriftState {
  if (!draft || !draft.dirty || !serverDoc) {
    return {
      drifted: false,
      baseVersion: draft?.baseVersion ?? 0,
      serverVersion: serverDoc?.version ?? 0,
    };
  }
  const versionChanged = serverDoc.version !== draft.baseVersion;
  const hashChanged =
    serverDoc.contentHash !== null && serverDoc.contentHash !== draft.baseContentHash;
  return {
    drifted: versionChanged || hashChanged,
    baseVersion: draft.baseVersion,
    serverVersion: serverDoc.version,
  };
}

/**
 * Builds a cycle-free forward adjacency list by dropping feedback edges (`review_reject` / `escalate`)
 * and breaking any remaining back-edges via DFS color marking.
 */
function buildAcyclicForwardGraph(
  nodes: readonly WorkflowGraphNode[],
  edges: readonly WorkflowGraphEdge[],
): {
  readonly forwardBySource: ReadonlyMap<string, readonly string[]>;
  readonly orderedRoots: readonly string[];
} {
  const indexById = new Map(nodes.map((node, idx) => [node.id, idx]));
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const rawForward = new Map<string, string[]>();
  const rawInDegree = new Map<string, number>();

  for (const node of nodes) {
    rawForward.set(node.id, []);
    rawInDegree.set(node.id, 0);
  }

  for (const edge of edges) {
    if (isFeedbackEdge(edge)) continue;
    if (edge.source === edge.target) continue;
    if (!indexById.has(edge.source) || !indexById.has(edge.target)) continue;
    const targets = rawForward.get(edge.source)!;
    if (!targets.includes(edge.target)) {
      targets.push(edge.target);
      rawInDegree.set(edge.target, (rawInDegree.get(edge.target) ?? 0) + 1);
    }
  }

  const compareNodeIds = (a: string, b: string) => {
    const degA = rawInDegree.get(a) ?? 0;
    const degB = rawInDegree.get(b) ?? 0;
    if ((degA === 0) !== (degB === 0)) return degA === 0 ? -1 : 1;
    const roleA = ROLE_PRIORITY[nodeById.get(a)!.roleKind];
    const roleB = ROLE_PRIORITY[nodeById.get(b)!.roleKind];
    if (roleA !== roleB) return roleA - roleB;
    return (indexById.get(a) ?? 0) - (indexById.get(b) ?? 0);
  };

  const seedOrder = nodes.map((node) => node.id).toSorted(compareNodeIds);

  // Color DFS: 0 = unvisited, 1 = on stack (active), 2 = done.
  const color = new Map<string, 0 | 1 | 2>();
  const dagForward = new Map<string, string[]>();
  for (const node of nodes) {
    color.set(node.id, 0);
    dagForward.set(node.id, []);
  }

  function visit(nodeId: string) {
    color.set(nodeId, 1);
    const neighbors = rawForward.get(nodeId) ?? [];
    for (const target of neighbors) {
      const targetColor = color.get(target) ?? 0;
      if (targetColor === 1) {
        // Back-edge creating a cycle: drop for layering safety.
        continue;
      }
      dagForward.get(nodeId)!.push(target);
      if (targetColor === 0) {
        visit(target);
      }
    }
    color.set(nodeId, 2);
  }

  for (const nodeId of seedOrder) {
    if (color.get(nodeId) === 0) {
      visit(nodeId);
    }
  }

  return {
    forwardBySource: dagForward,
    orderedRoots: seedOrder,
  };
}

/**
 * Cycle-safe horizontal topological pipeline layout (left to right).
 * Feedback edges (`review_reject`, `escalate`) and arbitrary manual cycles never cause infinite loops.
 */
export function layoutWorkflowGraphPipeline(
  nodes: readonly WorkflowGraphNode[],
  edges: readonly WorkflowGraphEdge[],
): readonly WorkflowGraphNode[] {
  if (nodes.length === 0) return [];

  const { forwardBySource, orderedRoots } = buildAcyclicForwardGraph(nodes, edges);
  const inDegree = new Map<string, number>();
  for (const node of nodes) {
    inDegree.set(node.id, 0);
  }
  for (const targets of forwardBySource.values()) {
    for (const target of targets) {
      inDegree.set(target, (inDegree.get(target) ?? 0) + 1);
    }
  }

  const queue: string[] = [];
  for (const id of orderedRoots) {
    if ((inDegree.get(id) ?? 0) === 0) {
      queue.push(id);
    }
  }

  const topoOrder: string[] = [];
  const depthById = new Map<string, number>();
  for (const node of nodes) {
    depthById.set(node.id, 0);
  }

  let head = 0;
  while (head < queue.length) {
    const current = queue[head]!;
    head += 1;
    topoOrder.push(current);
    const currentDepth = depthById.get(current) ?? 0;
    for (const next of forwardBySource.get(current) ?? []) {
      const candidateDepth = currentDepth + 1;
      if (candidateDepth > (depthById.get(next) ?? 0)) {
        depthById.set(next, candidateDepth);
      }
      const nextIn = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, nextIn);
      if (nextIn === 0) {
        queue.push(next);
      }
    }
  }

  // Fallback for any node not reached (defensive guard).
  const placed = new Set(topoOrder);
  for (const node of nodes) {
    if (!placed.has(node.id)) {
      topoOrder.push(node.id);
    }
  }

  const columns = new Map<number, string[]>();
  for (const id of topoOrder) {
    const col = depthById.get(id) ?? 0;
    const bucket = columns.get(col) ?? [];
    bucket.push(id);
    columns.set(col, bucket);
  }

  const maxRows = Math.max(1, ...[...columns.values()].map((bucket) => bucket.length));
  const totalHeight = (maxRows - 1) * PIPELINE_ROW_SPACING;
  const positionById = new Map<string, WorkflowGraphPosition>();

  for (const [col, bucket] of columns.entries()) {
    const colHeight = (bucket.length - 1) * PIPELINE_ROW_SPACING;
    const startY = CANVAS_ORIGIN_OFFSET + Math.round((totalHeight - colHeight) / 2);
    bucket.forEach((id, rowIdx) => {
      positionById.set(
        id,
        roundGraphPosition({
          x: CANVAS_ORIGIN_OFFSET + col * PIPELINE_COL_SPACING,
          y: startY + rowIdx * PIPELINE_ROW_SPACING,
        }),
      );
    });
  }

  return nodes.map((node) => ({
    ...node,
    position: positionById.get(node.id) ?? roundGraphPosition(node.position),
  }));
}

/**
 * Cycle-safe mind-map tree layout fanning rightward from coordinator/root nodes.
 */
export function layoutWorkflowGraphMindMap(
  nodes: readonly WorkflowGraphNode[],
  edges: readonly WorkflowGraphEdge[],
): readonly WorkflowGraphNode[] {
  if (nodes.length === 0) return [];

  const { forwardBySource, orderedRoots } = buildAcyclicForwardGraph(nodes, edges);
  const childrenById = new Map<string, string[]>();
  const visited = new Set<string>();
  const roots: string[] = [];

  for (const node of nodes) {
    childrenById.set(node.id, []);
  }

  // BFS spanning forest from prioritized roots guarantees every node appears once with no cycles.
  for (const seed of orderedRoots) {
    if (visited.has(seed)) continue;
    roots.push(seed);
    visited.add(seed);
    const bfsQueue = [seed];
    let head = 0;
    while (head < bfsQueue.length) {
      const current = bfsQueue[head]!;
      head += 1;
      for (const target of forwardBySource.get(current) ?? []) {
        if (visited.has(target)) continue;
        visited.add(target);
        childrenById.get(current)!.push(target);
        bfsQueue.push(target);
      }
    }
  }

  const leafCountById = new Map<string, number>();
  function computeLeafCount(nodeId: string): number {
    const children = childrenById.get(nodeId) ?? [];
    if (children.length === 0) {
      leafCountById.set(nodeId, 1);
      return 1;
    }
    let total = 0;
    for (const child of children) {
      total += computeLeafCount(child);
    }
    leafCountById.set(nodeId, Math.max(1, total));
    return Math.max(1, total);
  }

  for (const rootId of roots) {
    computeLeafCount(rootId);
  }

  const positionById = new Map<string, WorkflowGraphPosition>();
  function placeSubtree(nodeId: string, depth: number, topY: number): number {
    const children = childrenById.get(nodeId) ?? [];
    const x = CANVAS_ORIGIN_OFFSET + depth * MINDMAP_COL_SPACING;
    if (children.length === 0) {
      positionById.set(nodeId, roundGraphPosition({ x, y: topY }));
      return topY;
    }

    let cursorY = topY;
    const childYs: number[] = [];
    for (const child of children) {
      const span = (leafCountById.get(child) ?? 1) * MINDMAP_LEAF_SPACING;
      const centerY = placeSubtree(child, depth + 1, cursorY);
      childYs.push(centerY);
      cursorY += span;
    }

    const firstY = childYs[0] ?? topY;
    const lastY = childYs[childYs.length - 1] ?? topY;
    const midY = Math.round((firstY + lastY) / 2);
    positionById.set(nodeId, roundGraphPosition({ x, y: midY }));
    return midY;
  }

  let rootCursorY = CANVAS_ORIGIN_OFFSET;
  for (const rootId of roots) {
    const span = (leafCountById.get(rootId) ?? 1) * MINDMAP_LEAF_SPACING;
    placeSubtree(rootId, 0, rootCursorY);
    rootCursorY += span + Math.round(MINDMAP_LEAF_SPACING * 0.35);
  }

  return nodes.map((node) => ({
    ...node,
    position: positionById.get(node.id) ?? roundGraphPosition(node.position),
  }));
}

export function applyWorkflowCanvasLayout(
  nodes: readonly WorkflowGraphNode[],
  edges: readonly WorkflowGraphEdge[],
  mode: WorkflowCanvasLayoutMode,
): readonly WorkflowGraphNode[] {
  return mode === "mindmap"
    ? layoutWorkflowGraphMindMap(nodes, edges)
    : layoutWorkflowGraphPipeline(nodes, edges);
}

function computeNonOverlappingNodePosition(
  nodes: readonly WorkflowGraphNode[],
): WorkflowGraphPosition {
  if (nodes.length === 0) {
    return { x: CANVAS_ORIGIN_OFFSET, y: CANVAS_ORIGIN_OFFSET };
  }

  let maxX = -Infinity;
  let anchorY = CANVAS_ORIGIN_OFFSET;
  for (const node of nodes) {
    if (node.position.x > maxX) {
      maxX = node.position.x;
      anchorY = node.position.y;
    }
  }

  const candidateX = Math.round(maxX + PIPELINE_COL_SPACING);
  let candidateY = Math.round(anchorY);

  const collides = (x: number, y: number) =>
    nodes.some(
      (node) => Math.abs(node.position.x - x) < 180 && Math.abs(node.position.y - y) < 100,
    );

  let guard = 0;
  while (collides(candidateX, candidateY) && guard < 40) {
    candidateY += PIPELINE_ROW_SPACING;
    guard += 1;
  }

  return roundGraphPosition({ x: candidateX, y: candidateY });
}

export interface ResolvedNodeModelDefaults {
  readonly driverKind: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly serviceTier: string | null;
}

/**
 * Picks a valid non-scarce model configuration from the target environment's enabled providers.
 * Returns null fields if the environment has no eligible non-scarce models so we never write
 * another environment's unavailable model into a newly created or rebound stage.
 */
export function pickAvailableNodeModelDefaults(input: {
  readonly roleKind: WorkflowGraphRoleKind;
  readonly providers: readonly ServerProvider[];
}): ResolvedNodeModelDefaults {
  const pairing = resolveCrossModelPairing({
    roleKind: input.roleKind,
    availableProviders: input.providers,
  });
  if (pairing.instanceId !== null) {
    return {
      driverKind: pairing.recommendation.driverKind,
      model: pairing.recommendation.model,
      effort: pairing.recommendation.effort,
      serviceTier: pairing.recommendation.serviceTier,
    };
  }
  const selectable = listSelectableModelsForEnvironment(input.providers);
  const firstNonScarce = selectable.find(
    (option) => !isScarceWorkflowModel({ slug: option.modelId, name: option.label }),
  );
  if (!firstNonScarce) {
    return {
      driverKind: null,
      model: null,
      effort: null,
      serviceTier: null,
    };
  }
  return {
    driverKind: firstNonScarce.driverKind,
    model: firstNonScarce.modelId,
    effort:
      firstNonScarce.driverKind === "codex" || firstNonScarce.driverKind === "antigravity"
        ? "high"
        : null,
    serviceTier: firstNonScarce.driverKind === "codex" ? "default" : null,
  };
}

export function createWorkflowGraphNode(input: {
  readonly existingNodes: readonly WorkflowGraphNode[];
  readonly label: string;
  readonly roleKind?: WorkflowGraphRoleKind;
  readonly providers?: readonly ServerProvider[] | undefined;
  readonly resolve?: MessageResolver;
}): WorkflowGraphNode {
  const resolve = input.resolve ?? m;
  const roleKind = input.roleKind ?? "implementer";
  const existingIds = new Set(input.existingNodes.map((node) => node.id));
  let seq = input.existingNodes.length + 1;
  let id = `node-stage-${seq}`;
  while (existingIds.has(id)) {
    seq += 1;
    id = `node-stage-${seq}`;
  }

  const defaults: ResolvedNodeModelDefaults =
    input.providers !== undefined
      ? pickAvailableNodeModelDefaults({ roleKind, providers: input.providers })
      : (() => {
          const pairing = resolveCrossModelPairing({ roleKind });
          return {
            driverKind: pairing.recommendation.driverKind,
            model: pairing.recommendation.model,
            effort: pairing.recommendation.effort,
            serviceTier: pairing.recommendation.serviceTier,
          };
        })();

  return {
    id,
    label: input.label.trim() || resolve(msg("Stage {number}", { number: seq })),
    roleKind,
    threadId: null,
    driverKind: defaults.driverKind,
    model: defaults.model,
    effort: defaults.effort,
    serviceTier: defaults.serviceTier,
    freshContext: roleKind === "reviewer",
    condition: null,
    position: computeNonOverlappingNodePosition(input.existingNodes),
  };
}

export function addWorkflowGraphNode(
  snapshot: WorkflowGraphDraftSnapshot,
  node: WorkflowGraphNode,
): WorkflowGraphDraftSnapshot {
  return {
    nodes: [...snapshot.nodes, { ...node, position: roundGraphPosition(node.position) }],
    edges: snapshot.edges,
  };
}

export function updateWorkflowGraphNode(
  snapshot: WorkflowGraphDraftSnapshot,
  nodeId: string,
  patch: Partial<Omit<WorkflowGraphNode, "id">>,
): WorkflowGraphDraftSnapshot {
  let changed = false;
  const nextNodes = snapshot.nodes.map((node) => {
    if (node.id !== nodeId) return node;
    const nextNode: WorkflowGraphNode = {
      ...node,
      ...patch,
      position: patch.position ? roundGraphPosition(patch.position) : node.position,
    };
    if (!areNodesEqual(node, nextNode)) {
      changed = true;
      return nextNode;
    }
    return node;
  });
  return changed ? { nodes: nextNodes, edges: snapshot.edges } : snapshot;
}

export function removeWorkflowGraphNode(
  snapshot: WorkflowGraphDraftSnapshot,
  nodeId: string,
): WorkflowGraphDraftSnapshot {
  const nextNodes = snapshot.nodes.filter((node) => node.id !== nodeId);
  if (nextNodes.length === snapshot.nodes.length) return snapshot;
  const nextEdges = snapshot.edges.filter(
    (edge) => edge.source !== nodeId && edge.target !== nodeId,
  );
  return {
    nodes: nextNodes,
    edges: nextEdges,
  };
}

export function moveWorkflowGraphNodes(
  snapshot: WorkflowGraphDraftSnapshot,
  positionsById: ReadonlyMap<string, WorkflowGraphPosition>,
): WorkflowGraphDraftSnapshot {
  if (positionsById.size === 0) return snapshot;
  let changed = false;
  const nextNodes = snapshot.nodes.map((node) => {
    const nextPos = positionsById.get(node.id);
    if (!nextPos) return node;
    const rounded = roundGraphPosition(nextPos);
    if (rounded.x === node.position.x && rounded.y === node.position.y) {
      return node;
    }
    changed = true;
    return {
      ...node,
      position: rounded,
    };
  });
  return changed ? { nodes: nextNodes, edges: snapshot.edges } : snapshot;
}

export interface EdgeMutationResult {
  readonly snapshot: WorkflowGraphDraftSnapshot;
  readonly edge: WorkflowGraphEdge | null;
  readonly rejectedReason?: "self_loop" | "duplicate" | "missing_node";
}

export function addWorkflowGraphEdge(
  snapshot: WorkflowGraphDraftSnapshot,
  input: {
    readonly source: string;
    readonly target: string;
    readonly kind?: WorkflowGraphEdgeKind;
    readonly label?: string | null;
  },
): EdgeMutationResult {
  const kind = input.kind ?? "handoff";
  if (input.source === input.target) {
    return { snapshot, edge: null, rejectedReason: "self_loop" };
  }
  const hasSource = snapshot.nodes.some((node) => node.id === input.source);
  const hasTarget = snapshot.nodes.some((node) => node.id === input.target);
  if (!hasSource || !hasTarget) {
    return { snapshot, edge: null, rejectedReason: "missing_node" };
  }
  const duplicate = snapshot.edges.some(
    (edge) => edge.source === input.source && edge.target === input.target && edge.kind === kind,
  );
  if (duplicate) {
    return { snapshot, edge: null, rejectedReason: "duplicate" };
  }

  const existingIds = new Set(snapshot.edges.map((edge) => edge.id));
  let seq = snapshot.edges.length + 1;
  let id = `edge-${input.source}-${input.target}-${seq}`;
  while (existingIds.has(id)) {
    seq += 1;
    id = `edge-${input.source}-${input.target}-${seq}`;
  }

  const edge: WorkflowGraphEdge = {
    id,
    source: input.source,
    target: input.target,
    kind,
    ...(input.label ? { label: input.label } : {}),
  };

  return {
    snapshot: {
      nodes: snapshot.nodes,
      edges: [...snapshot.edges, edge],
    },
    edge,
  };
}

export function reconnectWorkflowGraphEdge(
  snapshot: WorkflowGraphDraftSnapshot,
  edgeId: string,
  next: { readonly source: string; readonly target: string },
): EdgeMutationResult {
  const existing = snapshot.edges.find((edge) => edge.id === edgeId);
  if (!existing) {
    return { snapshot, edge: null, rejectedReason: "missing_node" };
  }
  if (next.source === next.target) {
    return { snapshot, edge: null, rejectedReason: "self_loop" };
  }
  const hasSource = snapshot.nodes.some((node) => node.id === next.source);
  const hasTarget = snapshot.nodes.some((node) => node.id === next.target);
  if (!hasSource || !hasTarget) {
    return { snapshot, edge: null, rejectedReason: "missing_node" };
  }
  const duplicate = snapshot.edges.some(
    (edge) =>
      edge.id !== edgeId &&
      edge.source === next.source &&
      edge.target === next.target &&
      edge.kind === existing.kind,
  );
  if (duplicate) {
    return { snapshot, edge: null, rejectedReason: "duplicate" };
  }
  if (existing.source === next.source && existing.target === next.target) {
    return { snapshot, edge: existing };
  }
  const updated: WorkflowGraphEdge = {
    ...existing,
    source: next.source,
    target: next.target,
  };
  return {
    snapshot: {
      nodes: snapshot.nodes,
      edges: snapshot.edges.map((edge) => (edge.id === edgeId ? updated : edge)),
    },
    edge: updated,
  };
}

export function updateWorkflowGraphEdge(
  snapshot: WorkflowGraphDraftSnapshot,
  edgeId: string,
  patch: {
    readonly kind?: WorkflowGraphEdgeKind;
    readonly label?: string | null;
  },
): EdgeMutationResult {
  const existing = snapshot.edges.find((edge) => edge.id === edgeId);
  if (!existing) {
    return { snapshot, edge: null, rejectedReason: "missing_node" };
  }
  const nextKind = patch.kind ?? existing.kind;
  const duplicate = snapshot.edges.some(
    (edge) =>
      edge.id !== edgeId &&
      edge.source === existing.source &&
      edge.target === existing.target &&
      edge.kind === nextKind,
  );
  if (duplicate) {
    return { snapshot, edge: null, rejectedReason: "duplicate" };
  }
  const nextLabel = patch.label !== undefined ? patch.label : (existing.label ?? null);
  const updated: WorkflowGraphEdge = {
    id: existing.id,
    source: existing.source,
    target: existing.target,
    kind: nextKind,
    ...(nextLabel !== null && nextLabel.length > 0 ? { label: nextLabel } : { label: null }),
  };
  if (areEdgesEqual(existing, updated)) {
    return { snapshot, edge: existing };
  }
  return {
    snapshot: {
      nodes: snapshot.nodes,
      edges: snapshot.edges.map((edge) => (edge.id === edgeId ? updated : edge)),
    },
    edge: updated,
  };
}

export function removeWorkflowGraphEdge(
  snapshot: WorkflowGraphDraftSnapshot,
  edgeId: string,
): WorkflowGraphDraftSnapshot {
  const nextEdges = snapshot.edges.filter((edge) => edge.id !== edgeId);
  if (nextEdges.length === snapshot.edges.length) return snapshot;
  return {
    nodes: snapshot.nodes,
    edges: nextEdges,
  };
}

export function sanitizeWorkflowGraphForSave(
  snapshot: WorkflowGraphDraftSnapshot,
): WorkflowGraphDraftSnapshot {
  const nodes: WorkflowGraphNode[] = snapshot.nodes.map((node) => ({
    ...node,
    label: node.label.trim() || node.id,
    condition: node.condition?.trim() || null,
    position: roundGraphPosition(node.position),
  }));
  const validNodeIds = new Set(nodes.map((node) => node.id));
  const edges: WorkflowGraphEdge[] = snapshot.edges
    .filter(
      (edge) =>
        edge.source !== edge.target &&
        validNodeIds.has(edge.source) &&
        validNodeIds.has(edge.target),
    )
    .map((edge) => ({
      ...edge,
      label: edge.label?.trim() || null,
    }));
  return { nodes, edges };
}

function resolveRunStepStatus(
  run: RoomWorkflowRunState,
  stepIndex: number,
): WorkflowNodeRuntimeStatus {
  if (run.status === "completed") return "completed";
  if (stepIndex < run.currentNodeIndex) return "completed";
  if (stepIndex > run.currentNodeIndex) return "idle";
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

/**
 * Maps active room workflow run states onto server workflow graph nodes:
 * 1. Exact node id match (`canvasNode.id === workflowNode.id`),
 * 2. One-to-one ordered consumption of remaining steps for `threadId`-bound nodes,
 * 3. Positional fallback for remaining unconsumed unbound steps.
 */
export function mapWorkflowRunNodeStatuses(
  graphNodes: readonly WorkflowGraphNode[],
  run: RoomWorkflowRunState | null | undefined,
  roomMembers: readonly RoomMember[],
): ReadonlyMap<string, WorkflowNodeRuntimeStatus> {
  const statusByNodeId = new Map<string, WorkflowNodeRuntimeStatus>();
  if (!run || run.nodes.length === 0) return statusByNodeId;

  const memberKeyByThreadId = new Map(
    roomMembers.map((member) => [String(member.ref.threadId), member.key]),
  );
  const runIndexById = new Map(run.nodes.map((runNode, index) => [runNode.id, index]));
  const consumedRunIndices = new Set<number>();

  // Pass 1: exact node ID matches take precedence so multi-step bindings for the same member stay distinct.
  for (const graphNode of graphNodes) {
    const exactIndex = runIndexById.get(graphNode.id);
    if (exactIndex !== undefined) {
      statusByNodeId.set(graphNode.id, resolveRunStepStatus(run, exactIndex));
      consumedRunIndices.add(exactIndex);
    }
  }

  // Pass 2: build ordered queues of remaining run steps per memberKey and consume 1-to-1 for threadId matches.
  const remainingRunIndicesByMemberKey = new Map<string, number[]>();
  run.nodes.forEach((runNode, index) => {
    if (consumedRunIndices.has(index)) return;
    for (const memberKey of runNode.memberKeys) {
      const queue = remainingRunIndicesByMemberKey.get(memberKey) ?? [];
      queue.push(index);
      remainingRunIndicesByMemberKey.set(memberKey, queue);
    }
  });

  for (const graphNode of graphNodes) {
    if (statusByNodeId.has(graphNode.id)) continue;
    if (!graphNode.threadId) continue;
    const memberKey = memberKeyByThreadId.get(String(graphNode.threadId));
    if (!memberKey) continue;
    const queue = remainingRunIndicesByMemberKey.get(memberKey);
    if (!queue || queue.length === 0) continue;
    while (queue.length > 0) {
      const candidateIndex = queue.shift()!;
      if (consumedRunIndices.has(candidateIndex)) continue;
      consumedRunIndices.add(candidateIndex);
      statusByNodeId.set(graphNode.id, resolveRunStepStatus(run, candidateIndex));
      break;
    }
  }

  // Pass 3: positional fallback only for still-unmatched nodes and unconsumed run indices.
  graphNodes.forEach((graphNode, graphIndex) => {
    if (statusByNodeId.has(graphNode.id)) return;
    if (graphIndex < run.nodes.length && !consumedRunIndices.has(graphIndex)) {
      consumedRunIndices.add(graphIndex);
      statusByNodeId.set(graphNode.id, resolveRunStepStatus(run, graphIndex));
    }
  });

  return statusByNodeId;
}
