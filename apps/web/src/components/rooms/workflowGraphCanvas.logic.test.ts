import {
  EnvironmentId,
  evaluateWorkflowCrossModelConflicts,
  ProjectId,
  ThreadId,
  type WorkflowGraphDocument,
  type WorkflowGraphEdge,
  type WorkflowGraphNode,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { RoomMember } from "~/state/rooms/types";
import type { RoomWorkflowRunState } from "~/state/rooms/workflowEngine";
import {
  addWorkflowGraphEdge,
  addWorkflowGraphNode,
  applyWorkflowCanvasLayout,
  commitDraftMutation,
  createScopeDraftFromDocument,
  createWorkflowGraphNode,
  detectWorkflowGraphDrift,
  layoutWorkflowGraphMindMap,
  layoutWorkflowGraphPipeline,
  mapWorkflowRunNodeStatuses,
  MAX_WORKFLOW_UNDO_STACK,
  moveWorkflowGraphNodes,
  reconnectWorkflowGraphEdge,
  redoScopeDraft,
  removeWorkflowGraphEdge,
  removeWorkflowGraphNode,
  sanitizeWorkflowGraphForSave,
  undoScopeDraft,
  updateWorkflowGraphEdge,
  updateWorkflowGraphNode,
  type WorkflowGraphDraftSnapshot,
} from "./workflowGraphCanvas.logic";

function makeNode(id: string, overrides: Partial<WorkflowGraphNode> = {}): WorkflowGraphNode {
  return {
    id,
    label: id,
    roleKind: "implementer",
    threadId: null,
    driverKind: "codex",
    model: "gpt-6.2-sol",
    effort: "high",
    serviceTier: "default",
    freshContext: false,
    condition: null,
    position: { x: 0, y: 0 },
    ...overrides,
  };
}

function makeDoc(
  nodes: readonly WorkflowGraphNode[],
  edges: readonly WorkflowGraphEdge[],
  version = 1,
  contentHash = `hash-v${version}`,
): WorkflowGraphDocument {
  return {
    projectId: ProjectId.make("proj-canvas-test"),
    scope: "project",
    departmentId: null,
    name: "Canvas Test Pipeline",
    nodes: [...nodes],
    edges: [...edges],
    escalationPolicy: "hybrid",
    version,
    updatedAt: "2026-12-16T00:00:00.000Z",
    contentHash,
    history: [],
  };
}

describe("workflowGraphCanvas.logic", () => {
  it("lays out horizontal pipeline left-to-right with parallel branches stacked in the same column", () => {
    const nodes = [
      makeNode("pm", {
        label: "PM",
        roleKind: "coordinator",
        driverKind: "antigravity",
        model: "gemini-4-neon",
      }),
      makeNode("fe", { label: "Frontend", roleKind: "implementer" }),
      makeNode("be", { label: "Backend", roleKind: "implementer" }),
      makeNode("qa", {
        label: "QA",
        roleKind: "reviewer",
        driverKind: "antigravity",
        model: "gemini-4-neon",
      }),
    ];
    const edges: WorkflowGraphEdge[] = [
      { id: "e1", source: "pm", target: "fe", kind: "parallel" },
      { id: "e2", source: "pm", target: "be", kind: "parallel" },
      { id: "e3", source: "fe", target: "qa", kind: "handoff" },
      { id: "e4", source: "be", target: "qa", kind: "handoff" },
    ];

    const laidOut = layoutWorkflowGraphPipeline(nodes, edges);
    const byId = new Map(laidOut.map((node) => [node.id, node.position]));

    expect(byId.get("pm")!.x).toBeLessThan(byId.get("fe")!.x);
    expect(byId.get("fe")!.x).toBe(byId.get("be")!.x);
    expect(byId.get("fe")!.y).not.toBe(byId.get("be")!.y);
    expect(byId.get("be")!.x).toBeLessThan(byId.get("qa")!.x);
    for (const pos of byId.values()) {
      expect(Number.isInteger(pos.x)).toBe(true);
      expect(Number.isInteger(pos.y)).toBe(true);
    }
  });

  it("lays out mind-map tree fanning rightward from root with parent centered on its children", () => {
    const nodes = [
      makeNode("root", { label: "Coordinator", roleKind: "coordinator" }),
      makeNode("branch-a", { label: "Frontend" }),
      makeNode("branch-b", { label: "Backend" }),
      makeNode("leaf-b1", { label: "QA", roleKind: "reviewer" }),
    ];
    const edges: WorkflowGraphEdge[] = [
      { id: "e1", source: "root", target: "branch-a", kind: "parallel" },
      { id: "e2", source: "root", target: "branch-b", kind: "parallel" },
      { id: "e3", source: "branch-b", target: "leaf-b1", kind: "handoff" },
    ];

    const laidOut = layoutWorkflowGraphMindMap(nodes, edges);
    const byId = new Map(laidOut.map((node) => [node.id, node.position]));

    expect(byId.get("root")!.x).toBeLessThan(byId.get("branch-a")!.x);
    expect(byId.get("branch-a")!.x).toBe(byId.get("branch-b")!.x);
    expect(byId.get("branch-b")!.x).toBeLessThan(byId.get("leaf-b1")!.x);
    expect(byId.get("root")!.y).toBe(
      Math.round((byId.get("branch-a")!.y + byId.get("branch-b")!.y) / 2),
    );
  });

  it("handles review_reject/escalate feedback loops and arbitrary manual cycles without hanging", () => {
    const nodes = [
      makeNode("pm", { roleKind: "coordinator" }),
      makeNode("dev", { roleKind: "implementer" }),
      makeNode("qa", { roleKind: "reviewer" }),
      makeNode("ops", { roleKind: "specialist" }),
    ];
    const cyclicEdges: WorkflowGraphEdge[] = [
      { id: "e-pm-dev", source: "pm", target: "dev", kind: "handoff" },
      { id: "e-dev-qa", source: "dev", target: "qa", kind: "handoff" },
      { id: "e-qa-dev", source: "qa", target: "dev", kind: "review_reject" },
      { id: "e-qa-pm", source: "qa", target: "pm", kind: "escalate" },
      // Manual forward cycle (ops -> pm)
      { id: "e-qa-ops", source: "qa", target: "ops", kind: "handoff" },
      { id: "e-ops-pm", source: "ops", target: "pm", kind: "handoff" },
    ];

    const pipeline = applyWorkflowCanvasLayout(nodes, cyclicEdges, "pipeline");
    const mindmap = applyWorkflowCanvasLayout(nodes, cyclicEdges, "mindmap");

    expect(pipeline).toHaveLength(4);
    expect(mindmap).toHaveLength(4);

    const pById = new Map(pipeline.map((node) => [node.id, node.position]));
    expect(pById.get("pm")!.x).toBeLessThan(pById.get("dev")!.x);
    expect(pById.get("dev")!.x).toBeLessThan(pById.get("qa")!.x);
    expect(pById.get("qa")!.x).toBeLessThan(pById.get("ops")!.x);

    for (const node of [...pipeline, ...mindmap]) {
      expect(Number.isFinite(node.position.x)).toBe(true);
      expect(Number.isFinite(node.position.y)).toBe(true);
    }
  });

  it("adds non-overlapping nodes, cascades edge deletion when removing a node, and blocks self-loops or duplicate edges", () => {
    const n1 = makeNode("n1", { position: { x: 40, y: 40 } });
    const n2 = makeNode("n2", { position: { x: 340, y: 40 } });
    let snapshot: WorkflowGraphDraftSnapshot = {
      nodes: [n1, n2],
      edges: [{ id: "e-1-2", source: "n1", target: "n2", kind: "handoff" }],
    };

    // Add node at non-overlapping position with non-scarce default model
    const created = createWorkflowGraphNode({
      existingNodes: snapshot.nodes,
      label: "Stage 3",
      roleKind: "reviewer",
    });
    expect(created.position.x).toBeGreaterThan(n2.position.x);
    expect(created.model?.toLowerCase()).not.toContain("opus");
    snapshot = addWorkflowGraphNode(snapshot, created);
    expect(snapshot.nodes).toHaveLength(3);

    // Block self-loop
    const selfLoop = addWorkflowGraphEdge(snapshot, {
      source: "n1",
      target: "n1",
      kind: "handoff",
    });
    expect(selfLoop.edge).toBeNull();
    expect(selfLoop.rejectedReason).toBe("self_loop");

    // Block duplicate edge of identical kind
    const duplicate = addWorkflowGraphEdge(snapshot, {
      source: "n1",
      target: "n2",
      kind: "handoff",
    });
    expect(duplicate.edge).toBeNull();
    expect(duplicate.rejectedReason).toBe("duplicate");

    // Allow edge to created node, then reconnect and edit
    const addedEdge = addWorkflowGraphEdge(snapshot, {
      source: "n2",
      target: created.id,
      kind: "handoff",
    });
    expect(addedEdge.edge).not.toBeNull();
    snapshot = addedEdge.snapshot;

    const updatedEdge = updateWorkflowGraphEdge(snapshot, addedEdge.edge!.id, {
      kind: "escalate",
      label: "Stuck 2 rounds",
    });
    expect(updatedEdge.edge?.kind).toBe("escalate");
    expect(updatedEdge.edge?.label).toBe("Stuck 2 rounds");
    snapshot = updatedEdge.snapshot;

    const badReconnect = reconnectWorkflowGraphEdge(snapshot, addedEdge.edge!.id, {
      source: "n2",
      target: "n2",
    });
    expect(badReconnect.rejectedReason).toBe("self_loop");

    // Removing n2 cascades removal of all edges attached to n2
    snapshot = removeWorkflowGraphNode(snapshot, "n2");
    expect(snapshot.nodes.map((node) => node.id)).toEqual(["n1", created.id]);
    expect(snapshot.edges).toHaveLength(0);

    // Explicit edge removal works cleanly
    const extra = addWorkflowGraphEdge(snapshot, { source: "n1", target: created.id });
    snapshot = removeWorkflowGraphEdge(extra.snapshot, extra.edge!.id);
    expect(snapshot.edges).toHaveLength(0);
  });

  it("rounds dragged node coordinates and maintains bounded Undo/Redo stacks with branch reset", () => {
    const doc = makeDoc([makeNode("n1", { position: { x: 40, y: 40 } })], [], 1, "hash-v1");
    let draft = createScopeDraftFromDocument(doc);
    expect(draft.dirty).toBe(false);

    // Floating point move rounds to integer
    const moved = moveWorkflowGraphNodes(draft.current, new Map([["n1", { x: 120.6, y: 88.2 }]]));
    draft = commitDraftMutation(draft, moved);
    expect(draft.dirty).toBe(true);
    expect(draft.current.nodes[0]?.position).toEqual({ x: 121, y: 88 });
    expect(draft.undoStack).toHaveLength(1);

    // No-op move does not push redundant undo entry
    const samePos = moveWorkflowGraphNodes(draft.current, new Map([["n1", { x: 121.1, y: 88.4 }]]));
    const unchangedDraft = commitDraftMutation(draft, samePos);
    expect(unchangedDraft).toBe(draft);

    // Undo back to base resets dirty to false while keeping redoStack available
    draft = undoScopeDraft(draft);
    expect(draft.dirty).toBe(false);
    expect(draft.current.nodes[0]?.position).toEqual({ x: 40, y: 40 });
    expect(draft.redoStack).toHaveLength(1);

    // Redo brings position back
    draft = redoScopeDraft(draft);
    expect(draft.dirty).toBe(true);
    expect(draft.current.nodes[0]?.position).toEqual({ x: 121, y: 88 });

    // Undo then new mutation clears redoStack (branch reset)
    draft = undoScopeDraft(draft);
    draft = commitDraftMutation(
      draft,
      updateWorkflowGraphNode(draft.current, "n1", { label: "Renamed Stage" }),
    );
    expect(draft.redoStack).toHaveLength(0);
    expect(draft.current.nodes[0]?.label).toBe("Renamed Stage");

    // Cap undo stack at MAX_WORKFLOW_UNDO_STACK
    for (let i = 0; i < MAX_WORKFLOW_UNDO_STACK + 15; i += 1) {
      draft = commitDraftMutation(
        draft,
        updateWorkflowGraphNode(draft.current, "n1", { label: `Step ${i}` }),
      );
    }
    expect(draft.undoStack).toHaveLength(MAX_WORKFLOW_UNDO_STACK);
  });

  it("detects cross-model conflicts live on unsaved drafts and flags server version drift without clobbering edits", () => {
    const dev = makeNode("dev", {
      label: "Dev",
      roleKind: "implementer",
      driverKind: "codex",
      model: "gpt-6.2-sol",
    });
    const qa = makeNode("qa", {
      label: "QA",
      roleKind: "reviewer",
      driverKind: "antigravity",
      model: "gemini-4-neon",
    });
    const v1 = makeDoc(
      [dev, qa],
      [{ id: "e1", source: "dev", target: "qa", kind: "handoff" }],
      1,
      "hash-v1",
    );
    const v2 = makeDoc(
      [dev, qa],
      [{ id: "e1", source: "dev", target: "qa", kind: "handoff" }],
      2,
      "hash-v2",
    );

    let draft = createScopeDraftFromDocument(v1);
    expect(
      evaluateWorkflowCrossModelConflicts(draft.current.nodes, draft.current.edges),
    ).toHaveLength(0);
    expect(detectWorkflowGraphDrift(draft, v2).drifted).toBe(false);

    // Switch QA to Codex in draft -> live same-family conflict detected immediately
    draft = commitDraftMutation(
      draft,
      updateWorkflowGraphNode(draft.current, "qa", {
        driverKind: "codex",
        model: "gpt-6.2-sol",
      }),
    );
    const liveConflicts = evaluateWorkflowCrossModelConflicts(
      draft.current.nodes,
      draft.current.edges,
    );
    expect(liveConflicts).toHaveLength(1);
    expect(liveConflicts[0]?.targetNodeId).toBe("qa");
    expect(liveConflicts[0]?.recommendation.driverKind).toBe("antigravity");

    // Same version -> no drift; newer server version v2 -> drift flagged
    expect(detectWorkflowGraphDrift(draft, v1).drifted).toBe(false);
    const drift = detectWorkflowGraphDrift(draft, v2);
    expect(drift).toEqual({ drifted: true, baseVersion: 1, serverVersion: 2 });
  });

  it("maps live workflow run statuses onto graph nodes by threadId and sanitizes blank labels before save", () => {
    const envId = EnvironmentId.make("env-1");
    const devThread = ThreadId.make("t-dev");
    const qaThread = ThreadId.make("t-qa");
    const members: RoomMember[] = [
      {
        key: "dev",
        alias: "Dev",
        ref: { environmentId: envId, threadId: devThread },
        accent: "emerald",
        fallbackTitle: "Dev",
        joinedAt: "2026-12-16T00:00:00.000Z",
      },
      {
        key: "qa",
        alias: "QA",
        ref: { environmentId: envId, threadId: qaThread },
        accent: "amber",
        fallbackTitle: "QA",
        joinedAt: "2026-12-16T00:00:00.000Z",
      },
    ];
    const run: RoomWorkflowRunState = {
      workflowId: "wf-1",
      workflowName: "Pipeline",
      escalationPolicy: "hybrid",
      originalPrompt: "Ship it",
      status: "running",
      currentNodeIndex: 1,
      nodes: [
        { id: "step-dev", kind: "handoff", label: "Dev", memberKeys: ["dev"] },
        { id: "step-qa", kind: "review", label: "QA", memberKeys: ["qa"] },
      ],
      rejectRoundsByNode: {},
      tier1EscalatedNodes: [],
      outputsByNodeId: {},
      escalationBrief: null,
      events: [],
    };

    const nodes = [
      makeNode("n-dev", { label: "   ", threadId: devThread }),
      makeNode("n-qa", { label: "QA", threadId: qaThread, roleKind: "reviewer" }),
    ];
    const statuses = mapWorkflowRunNodeStatuses(nodes, run, members);
    expect(statuses.get("n-dev")).toBe("completed");
    expect(statuses.get("n-qa")).toBe("running");

    const sanitized = sanitizeWorkflowGraphForSave({
      nodes,
      edges: [
        { id: "e1", source: "n-dev", target: "n-qa", kind: "handoff", label: "  Go  " },
        { id: "e-bad", source: "n-dev", target: "missing", kind: "handoff" },
      ],
    });
    expect(sanitized.nodes[0]?.label).toBe("n-dev");
    expect(sanitized.edges).toHaveLength(1);
    expect(sanitized.edges[0]?.label).toBe("Go");
  });

  it("prioritizes exact node ID matching and 1-to-1 threadId consumption when one member owns multiple workflow steps (P2 #6)", () => {
    const envId = EnvironmentId.make("env-multi");
    const devThread = ThreadId.make("t-multi-dev");
    const members: RoomMember[] = [
      {
        key: "dev",
        alias: "Dev",
        ref: { environmentId: envId, threadId: devThread },
        accent: "emerald",
        fallbackTitle: "Dev",
        joinedAt: "2026-12-16T00:00:00.000Z",
      },
    ];
    const run: RoomWorkflowRunState = {
      workflowId: "wf-multi",
      workflowName: "Multi-step same member",
      escalationPolicy: "hybrid",
      originalPrompt: "Two steps by same member",
      status: "running",
      currentNodeIndex: 1,
      nodes: [
        { id: "step-plan", kind: "handoff", label: "Plan", memberKeys: ["dev"] },
        { id: "step-impl", kind: "handoff", label: "Implement", memberKeys: ["dev"] },
      ],
      rejectRoundsByNode: {},
      tier1EscalatedNodes: [],
      outputsByNodeId: {},
      escalationBrief: null,
      events: [],
    };

    // Case A: exact node ID matching (even when canvas nodes appear in reversed order)
    const exactIdNodes = [
      makeNode("step-impl", { label: "Implement", threadId: devThread }),
      makeNode("step-plan", { label: "Plan", threadId: devThread }),
    ];
    const exactStatuses = mapWorkflowRunNodeStatuses(exactIdNodes, run, members);
    expect(exactStatuses.get("step-plan")).toBe("completed");
    expect(exactStatuses.get("step-impl")).toBe("running");

    // Case B: threadId-only duplicate binding (distinct IDs, same bound thread) consumes steps 1-to-1
    const threadBoundNodes = [
      makeNode("canvas-1", { label: "Draft", threadId: devThread }),
      makeNode("canvas-2", { label: "Build", threadId: devThread }),
    ];
    const threadStatuses = mapWorkflowRunNodeStatuses(threadBoundNodes, run, members);
    expect(threadStatuses.get("canvas-1")).toBe("completed");
    expect(threadStatuses.get("canvas-2")).toBe("running");
  });

  it("increments draft revision on every mutation, undo, and redo so in-flight mutations never swallow newer edits (P1 #1)", () => {
    const doc = makeDoc([makeNode("n1", { position: { x: 40, y: 40 } })], [], 1, "hash-v1");
    let draft = createScopeDraftFromDocument(doc);
    expect(draft.revision).toBe(0);

    draft = commitDraftMutation(
      draft,
      updateWorkflowGraphNode(draft.current, "n1", { label: "A" }),
    );
    expect(draft.revision).toBe(1);

    draft = undoScopeDraft(draft);
    expect(draft.revision).toBe(2);

    draft = redoScopeDraft(draft);
    expect(draft.revision).toBe(3);
  });
});
