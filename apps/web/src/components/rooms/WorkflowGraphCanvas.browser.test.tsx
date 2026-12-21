import "../../index.css";

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
  type WorkflowGraphDocument,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { ChatRoom, RoomMember, RoomUserMessage } from "~/state/rooms/types";
import { DepartmentWorkflowBoardDialog } from "./DepartmentWorkflowBoardDialog";
import {
  useScopedWorkflowGraphController,
  type ScopedWorkflowGraphTarget,
  type ScopedWorkflowGraphTransport,
} from "./useScopedWorkflowGraphController";

const ENV_ID = EnvironmentId.make("env-canvas-browser");
const PROJECT_ID = ProjectId.make("proj-canvas-browser");
const DEV_THREAD_ID = ThreadId.make("t-canvas-dev");
const QA_THREAD_ID = ThreadId.make("t-canvas-qa");

function makeProviders(): ReadonlyMap<EnvironmentId, readonly ServerProvider[]> {
  const providers: ServerProvider[] = [
    {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-12-16T00:00:00.000Z",
      slashCommands: [],
      skills: [],
      models: [
        {
          slug: "gpt-6.2-sol",
          name: "GPT-6.2-Sol",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning",
                type: "select",
                role: "reasoning",
                currentValue: "high",
                options: [
                  { id: "high", label: "High" },
                  { id: "xhigh", label: "XHigh" },
                  { id: "max", label: "Max" },
                ],
              },
              {
                id: "serviceTier",
                label: "Service Tier",
                type: "select",
                currentValue: "default",
                options: [
                  { id: "default", label: "Standard" },
                  { id: "priority", label: "Priority" },
                ],
              },
            ],
          }),
        },
      ],
    } as unknown as ServerProvider,
    {
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-12-16T00:00:00.000Z",
      slashCommands: [],
      skills: [],
      models: [
        {
          slug: "gemini-4-neon",
          name: "Gemini 4 Neon",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "thought_level",
                label: "Thinking",
                type: "select",
                role: "reasoning",
                currentValue: "high",
                options: [{ id: "high", label: "High" }],
              },
            ],
          }),
        },
      ],
    } as unknown as ServerProvider,
  ];
  return new Map([[ENV_ID, providers]]);
}

function makeMembers(): readonly RoomMember[] {
  return [
    {
      key: "dev",
      alias: "Dev",
      ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
      accent: "emerald",
      fallbackTitle: "Dev",
      joinedAt: "2026-12-16T00:00:00.000Z",
    },
    {
      key: "qa",
      alias: "QA",
      ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
      accent: "amber",
      fallbackTitle: "QA",
      joinedAt: "2026-12-16T00:00:00.000Z",
    },
  ];
}

function makeSampleGraph(overrides: Partial<WorkflowGraphDocument> = {}): WorkflowGraphDocument {
  return {
    scope: "project",
    projectId: PROJECT_ID,
    departmentId: null,
    name: "Interactive Canvas Graph",
    nodes: [
      {
        id: "n-pm",
        label: "Coordinator",
        roleKind: "coordinator",
        threadId: null,
        driverKind: "antigravity",
        model: "gemini-4-neon",
        effort: "high",
        serviceTier: null,
        freshContext: false,
        condition: null,
        position: { x: 10, y: 10 },
      },
      {
        id: "n-dev",
        label: "Backend Dev",
        roleKind: "implementer",
        threadId: DEV_THREAD_ID,
        driverKind: "codex",
        model: "gpt-6.2-sol",
        effort: "high",
        serviceTier: "default",
        freshContext: false,
        condition: null,
        position: { x: 120, y: 260 },
      },
      {
        id: "n-fe",
        label: "Frontend Dev",
        roleKind: "implementer",
        threadId: null,
        driverKind: "antigravity",
        model: "gemini-4-neon",
        effort: "high",
        serviceTier: null,
        freshContext: false,
        condition: null,
        position: { x: 120, y: 10 },
      },
      {
        id: "n-qa",
        label: "QA Auditor",
        roleKind: "reviewer",
        threadId: QA_THREAD_ID,
        driverKind: "antigravity",
        model: "gemini-4-neon",
        effort: "high",
        serviceTier: null,
        freshContext: true,
        condition: null,
        position: { x: 380, y: 120 },
      },
    ],
    edges: [
      { id: "e-pm-dev", source: "n-pm", target: "n-dev", kind: "parallel" },
      { id: "e-pm-fe", source: "n-pm", target: "n-fe", kind: "parallel" },
      { id: "e-dev-qa", source: "n-dev", target: "n-qa", kind: "handoff" },
      { id: "e-qa-dev", source: "n-qa", target: "n-dev", kind: "review_reject" },
    ],
    escalationPolicy: "hybrid",
    version: 1,
    updatedAt: "2026-12-16T00:00:00.000Z",
    contentHash: "hash-canvas-v1",
    history: [],
    ...overrides,
  };
}

describe("WorkflowGraphCanvas (interactive board)", () => {
  it("renders nodes & edges, switches Pipeline / Mind-map auto-layout, edits node in inspector, and saves with expectedHash", async () => {
    const graph = makeSampleGraph();
    const onSaveServerWorkflowGraph = vi.fn().mockImplementation(async (input) => ({
      ...graph,
      nodes: input.nodes,
      edges: input.edges,
      version: 2,
      contentHash: "hash-canvas-v2",
    }));
    const onOpenHireSpecialist = vi.fn();

    await using screen = await render(
      <DepartmentWorkflowBoardDialog
        open
        onOpenChange={() => undefined}
        title="Canvas Project"
        room={null}
        fallbackMembers={makeMembers()}
        threadShellByKey={new Map()}
        providersByEnvironment={makeProviders()}
        serverWorkflowGraph={graph}
        serverWorkflowGraphWritable
        canOperate
        onSaveServerWorkflowGraph={onSaveServerWorkflowGraph}
        onOpenHireSpecialist={onOpenHireSpecialist}
      />,
    );

    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
    await expect.element(screen.getByTestId("workflow-board-server-graph")).toBeVisible();
    await expect.element(screen.getByTestId("server-workflow-node-n-pm")).toBeVisible();
    await expect.element(screen.getByTestId("server-workflow-node-n-qa")).toBeVisible();

    // Hire specialist callback is immediately reachable when there is no unsaved draft
    await userEvent.click(screen.getByTestId("server-workflow-node-n-dev"));
    await expect.element(screen.getByTestId("workflow-node-inspector")).toBeVisible();
    await userEvent.click(screen.getByTestId("inspector-hire-specialist"));
    expect(onOpenHireSpecialist).toHaveBeenCalledTimes(1);

    // Auto-layout: Pipeline vs Mind-map changes node coordinates cleanly
    await userEvent.click(screen.getByTestId("canvas-layout-pipeline"));
    const pipelinePmX = Number(
      screen.getByTestId("server-workflow-node-n-pm").element().getAttribute("data-pos-x"),
    );
    const pipelineQaX = Number(
      screen.getByTestId("server-workflow-node-n-qa").element().getAttribute("data-pos-x"),
    );
    expect(pipelinePmX).toBeLessThan(pipelineQaX);

    await userEvent.click(screen.getByTestId("canvas-layout-mindmap"));
    const mindmapQaX = Number(
      screen.getByTestId("server-workflow-node-n-qa").element().getAttribute("data-pos-x"),
    );
    expect(mindmapQaX).not.toBe(pipelineQaX);

    // Click node to open right-hand inspector and edit label, role, freshContext, condition
    await userEvent.click(screen.getByTestId("server-workflow-node-n-dev"));
    await expect.element(screen.getByTestId("workflow-node-inspector")).toBeVisible();

    const labelInput = screen.getByTestId("inspector-node-label");
    await userEvent.clear(labelInput);
    await userEvent.type(labelInput, "Core API Engineer");

    await userEvent.click(screen.getByTestId("inspector-node-fresh-context"));

    const conditionInput = screen.getByTestId("inspector-node-condition");
    await userEvent.type(conditionInput, "Stuck > 2 rounds -> escalate Opus 5.5");

    await userEvent.click(screen.getByTestId("inspector-node-role"));
    await userEvent.click(screen.getByRole("option", { name: "Specialist" }));

    // Save changes sends updated node payload + expectedHash
    await userEvent.click(screen.getByTestId("canvas-save-draft"));
    expect(onSaveServerWorkflowGraph).toHaveBeenCalledTimes(1);
    const payload = onSaveServerWorkflowGraph.mock.calls[0]?.[0];
    expect(payload.expectedHash).toBe("hash-canvas-v1");
    const savedDev = payload.nodes.find((n: { readonly id: string }) => n.id === "n-dev");
    expect(savedDev).toMatchObject({
      label: "Core API Engineer",
      roleKind: "specialist",
      freshContext: true,
      condition: "Stuck > 2 rounds -> escalate Opus 5.5",
    });
  });

  it("supports Add stage -> Delete stage -> Undo -> Redo round-trip cleanly", async () => {
    const graph = makeSampleGraph({
      nodes: [makeSampleGraph().nodes[0]!, makeSampleGraph().nodes[1]!],
      edges: [{ id: "e-1", source: "n-pm", target: "n-dev", kind: "handoff" }],
    });

    await using screen = await render(
      <DepartmentWorkflowBoardDialog
        open
        onOpenChange={() => undefined}
        title="Undo Redo Project"
        room={null}
        fallbackMembers={makeMembers()}
        threadShellByKey={new Map()}
        providersByEnvironment={makeProviders()}
        serverWorkflowGraph={graph}
        serverWorkflowGraphWritable
        canOperate
        onSaveServerWorkflowGraph={vi.fn()}
      />,
    );

    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
    await expect.element(screen.getByTestId("canvas-undo")).toBeDisabled();

    // Add a new stage (auto-selected in inspector)
    await userEvent.click(screen.getByTestId("canvas-add-node"));
    await expect.element(screen.getByTestId("server-workflow-node-node-stage-3")).toBeVisible();
    await expect.element(screen.getByTestId("workflow-node-inspector")).toBeVisible();

    // Delete the newly added stage
    await userEvent.click(screen.getByTestId("inspector-delete-node"));
    expect(screen.getByTestId("server-workflow-node-node-stage-3").query()).toBeNull();

    // Undo restores the deleted stage
    await userEvent.click(screen.getByTestId("canvas-undo"));
    await expect.element(screen.getByTestId("server-workflow-node-node-stage-3")).toBeVisible();

    // Redo removes it again
    await userEvent.click(screen.getByTestId("canvas-redo"));
    expect(screen.getByTestId("server-workflow-node-node-stage-3").query()).toBeNull();
  });

  it("highlights same-family review conflict live in draft mode and fixes it in draft with save prompt", async () => {
    const graph = makeSampleGraph({
      nodes: [makeSampleGraph().nodes[1]!, makeSampleGraph().nodes[3]!],
      edges: [{ id: "e-dev-qa", source: "n-dev", target: "n-qa", kind: "handoff" }],
    });
    const onSaveServerWorkflowGraph = vi.fn().mockResolvedValue({
      ...graph,
      version: 2,
      contentHash: "hash-canvas-v2",
    });

    await using screen = await render(
      <DepartmentWorkflowBoardDialog
        open
        onOpenChange={() => undefined}
        title="Draft Conflict Project"
        room={null}
        fallbackMembers={makeMembers()}
        threadShellByKey={new Map()}
        providersByEnvironment={makeProviders()}
        serverWorkflowGraph={graph}
        serverWorkflowGraphWritable
        canOperate
        onSaveServerWorkflowGraph={onSaveServerWorkflowGraph}
      />,
    );

    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
    // Initially no conflict (Codex -> Neon)
    expect(screen.getByTestId("server-cross-model-conflict-banner").query()).toBeNull();
    await expect
      .element(screen.getByTestId("server-workflow-node-n-qa"))
      .toHaveAttribute("data-conflict", "false");

    // Rename QA reviewer and switch its model to GPT-6.2-Sol in draft -> live conflict highlights immediately
    await userEvent.click(screen.getByTestId("server-workflow-node-n-qa"));
    const labelInput = screen.getByTestId("inspector-node-label");
    await userEvent.clear(labelInput);
    await userEvent.type(labelInput, "Strict QA");
    await userEvent.click(screen.getByTestId("inspector-node-model"));
    await userEvent.click(screen.getByRole("option", { name: "GPT-6.2-Sol" }));

    await expect
      .element(screen.getByTestId("server-workflow-node-n-qa"))
      .toHaveAttribute("data-conflict", "true");
    await expect.element(screen.getByTestId("server-cross-model-conflict-banner")).toBeVisible();
    await expect.element(screen.getByTestId("inspector-conflict-alert")).toBeVisible();

    // One-click fix in draft updates draft without prematurely saving and clears conflict
    await userEvent.click(screen.getByTestId("inspector-fix-cross-model"));
    expect(onSaveServerWorkflowGraph).not.toHaveBeenCalled();
    await expect
      .element(screen.getByTestId("server-workflow-node-n-qa"))
      .toHaveAttribute("data-conflict", "false");
    expect(screen.getByTestId("server-cross-model-conflict-banner").query()).toBeNull();
    await expect
      .element(screen.getByTestId("cross-model-switch-feedback"))
      .toHaveAttribute("data-tone", "success");
    await expect.element(screen.getByTestId("canvas-save-draft")).toBeVisible();

    // Saving persists the draft with heterogeneous Gemini 4 Neon model
    await userEvent.click(screen.getByTestId("canvas-save-draft"));
    expect(onSaveServerWorkflowGraph).toHaveBeenCalledTimes(1);
    const savedQa = onSaveServerWorkflowGraph.mock.calls[0]?.[0]?.nodes.find(
      (n: { readonly id: string }) => n.id === "n-qa",
    );
    expect(savedQa).toMatchObject({
      label: "Strict QA",
      driverKind: "antigravity",
      model: "gemini-4-neon",
    });
  });

  it("isolates unsaved drafts across Project and Department scope tabs without loss or cross-contamination", async () => {
    const projectDoc = makeSampleGraph({
      scope: "project",
      departmentId: null,
      nodes: [makeSampleGraph().nodes[0]!],
      edges: [],
    });
    const deptDoc = makeSampleGraph({
      scope: "department",
      departmentId: "dept-rd",
      nodes: [makeSampleGraph().nodes[1]!],
      edges: [],
    });

    function ScopeDraftHarness() {
      const [activeScope, setActiveScope] = useState<"project" | "department">("project");
      return (
        <DepartmentWorkflowBoardDialog
          open
          onOpenChange={() => undefined}
          title={activeScope === "project" ? "Project Scope" : "R&D Scope"}
          room={null}
          fallbackMembers={makeMembers()}
          threadShellByKey={new Map()}
          providersByEnvironment={makeProviders()}
          scopeTabs={[
            { id: "scope:project", scope: "project", departmentId: null, label: "Project" },
            { id: "scope:dept:rd", scope: "department", departmentId: "dept-rd", label: "R&D" },
          ]}
          activeScopeTabId={activeScope === "project" ? "scope:project" : "scope:dept:rd"}
          onSelectScopeTab={(tab) => setActiveScope(tab.scope)}
          serverWorkflowGraph={activeScope === "project" ? projectDoc : deptDoc}
          serverWorkflowGraphWritable
          canOperate
          onSaveServerWorkflowGraph={vi.fn()}
        />
      );
    }

    await using screen = await render(<ScopeDraftHarness />);
    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));

    // Add a draft stage in Project scope
    await expect.element(screen.getByTestId("server-workflow-node-n-pm")).toBeVisible();
    await userEvent.click(screen.getByTestId("canvas-add-node"));
    await expect.element(screen.getByTestId("server-workflow-node-node-stage-2")).toBeVisible();
    await expect.element(screen.getByTestId("canvas-dirty-badge")).toBeVisible();

    // Switching to R&D Department tab while dirty guards the unsaved draft first
    await userEvent.click(screen.getByTestId("board-scope-tab-department-dept-rd"));
    await expect.element(screen.getByTestId("board-unsaved-leave-banner")).toBeVisible();
    await expect.element(screen.getByTestId("server-workflow-node-node-stage-2")).toBeVisible();

    // Cancelling keeps Project scope & unsaved draft intact
    await userEvent.click(screen.getByTestId("board-unsaved-leave-cancel"));
    expect(screen.getByTestId("board-unsaved-leave-banner").query()).toBeNull();
    await expect.element(screen.getByTestId("server-workflow-node-node-stage-2")).toBeVisible();

    // Confirming discards draft and switches cleanly to R&D Department tab with zero contamination
    await userEvent.click(screen.getByTestId("board-scope-tab-department-dept-rd"));
    await userEvent.click(screen.getByTestId("board-unsaved-leave-confirm"));
    await expect.element(screen.getByTestId("server-workflow-node-n-dev")).toBeVisible();
    expect(screen.getByTestId("server-workflow-node-node-stage-2").query()).toBeNull();
    expect(screen.getByTestId("canvas-dirty-badge").query()).toBeNull();

    // Switch back to Project tab -> clean saved state (discarded draft did not resurface)
    await userEvent.click(screen.getByTestId("board-scope-tab-project"));
    await expect.element(screen.getByTestId("server-workflow-node-n-pm")).toBeVisible();
    expect(screen.getByTestId("server-workflow-node-node-stage-2").query()).toBeNull();
  });

  it("shows version drift banner without overwriting unsaved draft when server advances v1 -> v2, and reloads v2 on confirmation", async () => {
    const v1Doc = makeSampleGraph({
      nodes: [makeSampleGraph().nodes[0]!],
      edges: [],
      version: 1,
      contentHash: "hash-v1",
    });
    const v2Doc = makeSampleGraph({
      nodes: [
        {
          ...makeSampleGraph().nodes[0]!,
          id: "n-v2-server",
          label: "Server V2 Stage",
        },
      ],
      edges: [],
      version: 2,
      contentHash: "hash-v2",
    });

    const renderBoard = (doc: WorkflowGraphDocument) => (
      <DepartmentWorkflowBoardDialog
        open
        onOpenChange={() => undefined}
        title="Drift Guard"
        room={null}
        fallbackMembers={makeMembers()}
        threadShellByKey={new Map()}
        providersByEnvironment={makeProviders()}
        serverWorkflowGraph={doc}
        serverWorkflowGraphWritable
        canOperate
        onSaveServerWorkflowGraph={vi.fn()}
      />
    );

    await using screen = await render(renderBoard(v1Doc));
    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));

    // Make a local unsaved edit on v1
    await userEvent.click(screen.getByTestId("canvas-add-node"));
    await expect.element(screen.getByTestId("server-workflow-node-node-stage-2")).toBeVisible();

    // External client pushes v2 while user has unsaved draft
    await screen.rerender(renderBoard(v2Doc));

    // Drift banner appears AND local draft node is preserved (NOT clobbered!)
    await expect.element(screen.getByTestId("canvas-version-drift-banner")).toBeVisible();
    await expect.element(screen.getByTestId("server-workflow-node-node-stage-2")).toBeVisible();
    expect(screen.getByTestId("server-workflow-node-n-v2-server").query()).toBeNull();

    // Confirm Reload latest -> adopts v2 and clears drift banner
    await userEvent.click(screen.getByTestId("canvas-drift-reload"));
    await expect.element(screen.getByTestId("server-workflow-node-n-v2-server")).toBeVisible();
    expect(screen.getByTestId("canvas-version-drift-banner").query()).toBeNull();
    expect(screen.getByTestId("server-workflow-node-node-stage-2").query()).toBeNull();
  });

  it("enforces read-only mode when canOperate is false or graph is not writable while allowing inspection and displays live run status", async () => {
    const graph = makeSampleGraph({
      nodes: [makeSampleGraph().nodes[1]!, makeSampleGraph().nodes[3]!],
      edges: [{ id: "e-dev-qa", source: "n-dev", target: "n-qa", kind: "handoff" }],
    });
    const activeMessage: RoomUserMessage = {
      id: "msg-live-run",
      kind: "user",
      text: "Run canvas pipeline",
      createdAt: "2026-12-16T00:00:00.000Z",
      targetMemberKeys: ["dev"],
      broadcastAll: false,
      routedToDefaultOwner: false,
      deliveries: [],
      workflowRun: {
        workflowId: "wf-live",
        workflowName: "Live Run",
        escalationPolicy: "hybrid",
        originalPrompt: "Run canvas pipeline",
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
      },
    };

    await using screen = await render(
      <DepartmentWorkflowBoardDialog
        open
        onOpenChange={() => undefined}
        title="Read-only Canvas"
        room={null}
        fallbackMembers={makeMembers()}
        threadShellByKey={new Map()}
        providersByEnvironment={makeProviders()}
        activeWorkflowMessage={activeMessage}
        serverWorkflowGraph={graph}
        serverWorkflowGraphWritable={false}
        canOperate
        onSaveServerWorkflowGraph={vi.fn()}
      />,
    );

    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
    // Live runtime statuses map cleanly onto nodes
    await expect
      .element(screen.getByTestId("server-workflow-node-n-dev"))
      .toHaveAttribute("data-runtime-status", "completed");
    await expect
      .element(screen.getByTestId("server-workflow-node-n-qa"))
      .toHaveAttribute("data-runtime-status", "running");

    // Mutating toolbar buttons are strictly disabled
    await expect.element(screen.getByTestId("canvas-readonly-badge")).toBeVisible();
    await expect.element(screen.getByTestId("canvas-add-node")).toBeDisabled();
    await expect.element(screen.getByTestId("canvas-layout-pipeline")).toBeDisabled();
    await expect.element(screen.getByTestId("canvas-layout-mindmap")).toBeDisabled();
    await expect.element(screen.getByTestId("canvas-undo")).toBeDisabled();
    await expect.element(screen.getByTestId("canvas-redo")).toBeDisabled();
    await expect.element(screen.getByTestId("canvas-fit-view")).not.toBeDisabled();

    // Clicking a node still opens read-only inspector with inputs disabled and no Delete/Save controls
    await userEvent.click(screen.getByTestId("server-workflow-node-n-qa"));
    await expect.element(screen.getByTestId("workflow-node-inspector")).toBeVisible();
    await expect.element(screen.getByTestId("inspector-runtime-status")).toBeVisible();
    await expect.element(screen.getByTestId("inspector-node-label")).toBeDisabled();
    expect(screen.getByTestId("inspector-delete-node").query()).toBeNull();
    expect(screen.getByTestId("canvas-save-draft").query()).toBeNull();
  });

  it("locks canvas & inspector edits while save, rollback, or direct conflict fix is in flight (P1 #1)", async () => {
    const baseGraph = makeSampleGraph({
      nodes: [
        makeSampleGraph().nodes[1]!,
        {
          ...makeSampleGraph().nodes[3]!,
          driverKind: "codex",
          model: "gpt-6.2-sol",
          serviceTier: "default",
        },
      ],
      edges: [{ id: "e-dev-qa", source: "n-dev", target: "n-qa", kind: "handoff" }],
      version: 2,
      contentHash: "hash-v2",
      history: [
        {
          version: 1,
          updatedAt: "2026-12-16T00:00:00.000Z",
          contentHash: "hash-v1",
          name: "Interactive Canvas Graph",
          nodes: [makeSampleGraph().nodes[1]!],
          edges: [],
          escalationPolicy: "hybrid",
        },
      ],
    });

    const pending: {
      save?: (doc: WorkflowGraphDocument | null) => void;
      rollback?: (doc: WorkflowGraphDocument | null) => void;
    } = {};
    const onSaveServerWorkflowGraph = vi.fn().mockImplementation(
      () =>
        new Promise<WorkflowGraphDocument | null>((resolve) => {
          pending.save = resolve;
        }),
    );

    const onRollbackServerWorkflowGraph = vi.fn().mockImplementation(
      () =>
        new Promise<WorkflowGraphDocument | null>((resolve) => {
          pending.rollback = resolve;
        }),
    );

    await using screen = await render(
      <DepartmentWorkflowBoardDialog
        open
        onOpenChange={() => undefined}
        title="In-Flight Lock"
        room={null}
        fallbackMembers={makeMembers()}
        threadShellByKey={new Map()}
        providersByEnvironment={makeProviders()}
        serverWorkflowGraph={baseGraph}
        serverWorkflowGraphWritable
        canOperate
        onSaveServerWorkflowGraph={onSaveServerWorkflowGraph}
        onRollbackServerWorkflowGraph={onRollbackServerWorkflowGraph}
      />,
    );

    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
    // 1. Draft save in-flight locks canvas & inspector editing until response settles
    await userEvent.click(screen.getByTestId("canvas-add-node"));
    await expect.element(screen.getByTestId("workflow-node-inspector")).toBeVisible();
    await userEvent.click(screen.getByTestId("canvas-save-draft"));

    await expect.element(screen.getByTestId("canvas-saving-badge")).toBeVisible();
    await expect.element(screen.getByTestId("canvas-add-node")).toBeDisabled();
    await expect.element(screen.getByTestId("canvas-layout-pipeline")).toBeDisabled();
    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
    await expect.element(screen.getByTestId("canvas-undo")).toBeDisabled();
    await expect.element(screen.getByTestId("inspector-node-label")).toBeDisabled();
    await expect.element(screen.getByTestId("inspector-delete-node")).toBeDisabled();
    await expect.element(screen.getByTestId("board-version-rollback-select")).toBeDisabled();

    pending.save?.({ ...baseGraph, version: 3, contentHash: "hash-v3" });
    await expect.element(screen.getByTestId("canvas-add-node")).not.toBeDisabled();

    // 2. Rollback in-flight also locks canvas editing
    await userEvent.click(screen.getByTestId("board-version-rollback-select"));
    await userEvent.click(screen.getByTestId("board-version-option-1"));
    await expect.element(screen.getByTestId("canvas-saving-badge")).toBeVisible();
    await expect.element(screen.getByTestId("canvas-add-node")).toBeDisabled();

    pending.rollback?.({ ...baseGraph, version: 4, contentHash: "hash-v4" });
    await expect.element(screen.getByTestId("canvas-add-node")).not.toBeDisabled();

    // 3. Direct cross-model fix in-flight locks canvas editing
    await userEvent.click(screen.getByTestId("fix-server-cross-model-n-qa"));
    await expect.element(screen.getByTestId("canvas-saving-badge")).toBeVisible();
    await expect.element(screen.getByTestId("canvas-add-node")).toBeDisabled();

    pending.save?.({ ...baseGraph, version: 5, contentHash: "hash-v5" });
    await expect.element(screen.getByTestId("canvas-add-node")).not.toBeDisabled();
  });

  it("disables and blocks all runtime workflow controls (retry, pause, resume) when canOperate is false (P1 #2)", async () => {
    const graph = makeSampleGraph({
      nodes: [makeSampleGraph().nodes[1]!, makeSampleGraph().nodes[3]!],
      edges: [{ id: "e-dev-qa", source: "n-dev", target: "n-qa", kind: "handoff" }],
    });
    const makeRunMessage = (status: "running" | "paused"): RoomUserMessage => ({
      id: `msg-${status}`,
      kind: "user",
      text: "Operate check",
      createdAt: "2026-12-16T00:00:00.000Z",
      targetMemberKeys: ["dev"],
      broadcastAll: false,
      routedToDefaultOwner: false,
      deliveries: [],
      workflowRun: {
        workflowId: "wf-readonly-op",
        workflowName: "Readonly Ops",
        escalationPolicy: "hybrid",
        originalPrompt: "Operate check",
        status,
        currentNodeIndex: 1,
        nodes: [
          { id: "n-dev", kind: "handoff", label: "Dev", memberKeys: ["dev"] },
          { id: "n-qa", kind: "review", label: "QA", memberKeys: ["qa"] },
        ],
        rejectRoundsByNode: {},
        tier1EscalatedNodes: [],
        outputsByNodeId: {},
        escalationBrief: null,
        events: [],
      },
    });

    const onRetryCurrentStep = vi.fn();
    const onPauseWorkflow = vi.fn();
    const onResumeWorkflow = vi.fn();

    const renderReadOnly = (status: "running" | "paused") => (
      <DepartmentWorkflowBoardDialog
        open
        onOpenChange={() => undefined}
        title="Read-only Runtime"
        room={null}
        fallbackMembers={makeMembers()}
        threadShellByKey={new Map()}
        providersByEnvironment={makeProviders()}
        activeWorkflowMessage={makeRunMessage(status)}
        serverWorkflowGraph={graph}
        serverWorkflowGraphWritable
        canOperate={false}
        onRetryCurrentStep={onRetryCurrentStep}
        onPauseWorkflow={onPauseWorkflow}
        onResumeWorkflow={onResumeWorkflow}
      />
    );

    await using screen = await render(renderReadOnly("running"));

    await expect.element(screen.getByTestId("board-retry-current-step")).toBeDisabled();
    await expect.element(screen.getByTestId("board-issue-retry-button")).toBeDisabled();
    await expect.element(screen.getByTestId("board-pause-workflow")).toBeDisabled();

    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
    await userEvent.click(screen.getByTestId("server-workflow-node-n-qa"));
    await expect.element(screen.getByTestId("inspector-retry-step")).toBeDisabled();
    await expect.element(screen.getByTestId("inspector-pause-workflow")).toBeDisabled();

    // Switch run to paused -> Resume buttons in header & inspector must also be disabled
    await screen.rerender(renderReadOnly("paused"));
    await expect.element(screen.getByTestId("board-resume-workflow")).toBeDisabled();
    await expect.element(screen.getByTestId("inspector-resume-workflow")).toBeDisabled();

    expect(onRetryCurrentStep).not.toHaveBeenCalled();
    expect(onPauseWorkflow).not.toHaveBeenCalled();
    expect(onResumeWorkflow).not.toHaveBeenCalled();
  });

  it("guards all exit paths (Hire specialist, Open thread, Close dialog) against silent draft loss until explicitly confirmed (P1 #3)", async () => {
    const graph = makeSampleGraph({
      nodes: [makeSampleGraph().nodes[1]!],
      edges: [],
    });
    const onOpenHireSpecialist = vi.fn();
    const onOpenMemberThread = vi.fn();
    const onCloseBoard = vi.fn();

    function ConditionalMountHarness() {
      const [mounted, setMounted] = useState(true);
      if (!mounted) {
        return <div data-testid="board-unmounted">Unmounted</div>;
      }
      return (
        <DepartmentWorkflowBoardDialog
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              onCloseBoard();
              setMounted(false);
            }
          }}
          title="Guarded Exits"
          room={null}
          fallbackMembers={makeMembers()}
          threadShellByKey={new Map()}
          providersByEnvironment={makeProviders()}
          serverWorkflowGraph={graph}
          serverWorkflowGraphWritable
          canOperate
          onSaveServerWorkflowGraph={vi.fn()}
          onOpenHireSpecialist={() => {
            onOpenHireSpecialist();
            setMounted(false);
          }}
          onOpenMemberThread={onOpenMemberThread}
        />
      );
    }

    await using screen = await render(<ConditionalMountHarness />);
    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));

    // Create an unsaved draft stage
    await userEvent.click(screen.getByTestId("canvas-add-node"));
    await expect.element(screen.getByTestId("server-workflow-node-node-stage-2")).toBeVisible();

    // 1. Clicking Hire specialist intercepts with inline confirmation; callback 0 calls, draft intact
    await userEvent.click(screen.getByTestId("inspector-hire-specialist"));
    await expect.element(screen.getByTestId("board-unsaved-leave-banner")).toBeVisible();
    expect(onOpenHireSpecialist).not.toHaveBeenCalled();
    await expect.element(screen.getByTestId("server-workflow-node-node-stage-2")).toBeVisible();

    // Returning keeps editing & preserves draft
    await userEvent.click(screen.getByTestId("board-unsaved-leave-cancel"));
    expect(screen.getByTestId("board-unsaved-leave-banner").query()).toBeNull();
    await expect.element(screen.getByTestId("server-workflow-node-node-stage-2")).toBeVisible();

    // 2. Clicking Open thread on a bound node also intercepts cleanly
    await userEvent.click(screen.getByTestId("server-workflow-node-n-dev"));
    await userEvent.click(screen.getByTestId("inspector-open-member-thread"));
    await expect.element(screen.getByTestId("board-unsaved-leave-banner")).toBeVisible();
    expect(onOpenMemberThread).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId("board-unsaved-leave-cancel"));

    // 3. Clicking Close button intercepts; confirming discards draft & runs close
    await userEvent.click(screen.getByTestId("board-close-button"));
    await expect.element(screen.getByTestId("board-unsaved-leave-banner")).toBeVisible();
    expect(onCloseBoard).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId("board-unsaved-leave-confirm"));
    expect(onCloseBoard).toHaveBeenCalledTimes(1);
    await expect.element(screen.getByTestId("board-unmounted")).toBeVisible();
  });

  it("auto-refreshes authoritative v2 after CAS save conflict (null) so drift recovery reloads v2 hash for the next save (P2 #4)", async () => {
    const v1Doc = makeSampleGraph({
      nodes: [makeSampleGraph().nodes[0]!],
      edges: [],
      version: 1,
      contentHash: "hash-v1",
    });
    const v2Doc = makeSampleGraph({
      nodes: [
        {
          ...makeSampleGraph().nodes[0]!,
          label: "Server V2 Coordinator",
        },
      ],
      edges: [],
      version: 2,
      contentHash: "hash-v2",
    });

    let getCount = 0;
    const recordedExpectedHashes: Array<string | null> = [];

    const transport: ScopedWorkflowGraphTransport = {
      getGraph: async () => {
        getCount += 1;
        return {
          ok: true,
          writable: true,
          exists: true,
          document: getCount === 1 ? v1Doc : v2Doc,
        };
      },
      saveGraph: async (_target, input) => {
        recordedExpectedHashes.push(input.expectedHash);
        if (input.expectedHash === "hash-v1") {
          // Simulate server CAS conflict because another client already saved v2.
          return null;
        }
        return {
          ...v2Doc,
          nodes: [...input.nodes],
          edges: [...input.edges],
          version: 3,
          contentHash: "hash-v3",
        };
      },
      rollbackGraph: async () => null,
    };

    function CasRecoveryHarness() {
      const target: ScopedWorkflowGraphTarget = {
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        scope: "project",
        departmentId: null,
      };
      const scopedGraph = useScopedWorkflowGraphController({ target, transport });
      return (
        <DepartmentWorkflowBoardDialog
          open
          onOpenChange={() => undefined}
          title="CAS Recovery"
          room={null}
          fallbackMembers={makeMembers()}
          threadShellByKey={new Map()}
          providersByEnvironment={makeProviders()}
          serverWorkflowGraphScopeKey={scopedGraph.scopeKey}
          serverWorkflowGraph={scopedGraph.document}
          serverWorkflowGraphLoading={scopedGraph.loading}
          serverWorkflowGraphWritable={scopedGraph.writable}
          canOperate
          onSaveServerWorkflowGraph={scopedGraph.save}
          onRollbackServerWorkflowGraph={scopedGraph.rollback}
        />
      );
    }

    await using screen = await render(<CasRecoveryHarness />);
    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
    await expect.element(screen.getByTestId("server-workflow-node-n-pm")).toBeVisible();

    // Edit draft on v1 and click Save -> CAS conflict returns null -> controller auto-fetches v2
    await userEvent.click(screen.getByTestId("canvas-add-node"));
    await userEvent.click(screen.getByTestId("canvas-save-draft"));

    await expect.element(screen.getByTestId("canvas-version-drift-banner")).toBeVisible();
    expect(getCount).toBeGreaterThanOrEqual(2);
    expect(recordedExpectedHashes).toEqual(["hash-v1"]);
    // User draft node stays preserved until user decides
    await expect.element(screen.getByTestId("server-workflow-node-node-stage-2")).toBeVisible();

    // Reload latest adopts v2, then next edit & save carries hash-v2 cleanly
    await userEvent.click(screen.getByTestId("canvas-drift-reload"));
    expect(screen.getByTestId("canvas-version-drift-banner").query()).toBeNull();
    await userEvent.click(screen.getByTestId("canvas-add-node"));
    await userEvent.click(screen.getByTestId("canvas-save-draft"));

    expect(recordedExpectedHashes).toEqual(["hash-v1", "hash-v2"]);
    await expect.element(screen.getByTestId("canvas-version-badge")).toHaveTextContent("v3");
  });

  it("syncs keyboard ArrowRight node movement into draft coordinates and persists moved x on save (P2 #5)", async () => {
    const graph = makeSampleGraph({
      nodes: [
        {
          ...makeSampleGraph().nodes[1]!,
          position: { x: 120, y: 80 },
        },
      ],
      edges: [],
    });
    const onSaveServerWorkflowGraph = vi.fn().mockImplementation(async (input) => ({
      ...graph,
      nodes: input.nodes,
      version: 2,
      contentHash: "hash-moved-v2",
    }));

    await using screen = await render(
      <DepartmentWorkflowBoardDialog
        open
        onOpenChange={() => undefined}
        title="Keyboard Move"
        room={null}
        fallbackMembers={makeMembers()}
        threadShellByKey={new Map()}
        providersByEnvironment={makeProviders()}
        serverWorkflowGraph={graph}
        serverWorkflowGraphWritable
        canOperate
        onSaveServerWorkflowGraph={onSaveServerWorkflowGraph}
      />,
    );

    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
    const nodeEl = screen.getByTestId("server-workflow-node-n-dev");
    await expect.element(nodeEl).toHaveAttribute("data-pos-x", "120");

    // Click node so ReactFlow focuses & selects the node wrapper, then press ArrowRight
    await userEvent.click(nodeEl);
    await userEvent.keyboard("{ArrowRight}");

    await expect
      .element(screen.getByTestId("workflow-board-server-graph"))
      .toHaveAttribute("data-dirty", "true");
    const movedX = Number(nodeEl.element().getAttribute("data-pos-x"));
    expect(movedX).toBeGreaterThan(120);

    // Rename in inspector and save -> saved payload carries moved x coordinate
    const labelInput = screen.getByTestId("inspector-node-label");
    await userEvent.clear(labelInput);
    await userEvent.type(labelInput, "Moved Backend Dev");
    await userEvent.click(screen.getByTestId("canvas-save-draft"));

    expect(onSaveServerWorkflowGraph).toHaveBeenCalledTimes(1);
    const savedNode = onSaveServerWorkflowGraph.mock.calls[0]?.[0]?.nodes[0];
    expect(savedNode?.label).toBe("Moved Backend Dev");
    expect(savedNode?.position.x).toBe(movedX);
  });

  it("renders interactive canvas and reachable Hire specialist action for department RoomsPage-equivalent board props (P2 #7)", async () => {
    const deptRoom: ChatRoom = {
      id: "room-dept-rd",
      name: "R&D Squad",
      description: "Department room",
      createdAt: "2026-12-16T00:00:00.000Z",
      updatedAt: "2026-12-16T00:00:00.000Z",
      members: [...makeMembers()],
      defaultOwnerKey: "dev",
    };
    const deptGraph = makeSampleGraph({
      scope: "department",
      departmentId: "dept-rd",
      nodes: [makeSampleGraph().nodes[1]!, makeSampleGraph().nodes[3]!],
      edges: [{ id: "e-dept", source: "n-dev", target: "n-qa", kind: "handoff" }],
    });
    const onOpenHireSpecialist = vi.fn();

    await using screen = await render(
      <DepartmentWorkflowBoardDialog
        open
        onOpenChange={() => undefined}
        title={deptRoom.name}
        room={deptRoom}
        threadShellByKey={new Map()}
        providersByEnvironment={makeProviders()}
        serverWorkflowGraphScopeKey={`${ENV_ID}:${PROJECT_ID}:department:dept-rd`}
        serverWorkflowGraph={deptGraph}
        serverWorkflowGraphWritable
        canOperate
        onSaveServerWorkflowGraph={vi.fn()}
        onRollbackServerWorkflowGraph={vi.fn()}
        onOpenHireSpecialist={onOpenHireSpecialist}
      />,
    );

    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
    await expect.element(screen.getByTestId("workflow-board-server-graph")).toBeVisible();
    await userEvent.click(screen.getByTestId("server-workflow-node-n-dev"));
    await userEvent.click(screen.getByTestId("inspector-hire-specialist"));
    expect(onOpenHireSpecialist).toHaveBeenCalledTimes(1);
  });

  it("isolates drafts across projects using serverWorkflowGraphScopeKey even when activeScopeTabId is reused without unmount (P2 #8)", async () => {
    const projectAId = ProjectId.make("proj-alpha");
    const projectBId = ProjectId.make("proj-beta");
    const docA = makeSampleGraph({
      projectId: projectAId,
      scope: "project",
      departmentId: null,
      nodes: [{ ...makeSampleGraph().nodes[0]!, id: "node-alpha", label: "Alpha PM" }],
      edges: [],
      contentHash: "hash-alpha-v1",
    });
    const docB = makeSampleGraph({
      projectId: projectBId,
      scope: "project",
      departmentId: null,
      nodes: [{ ...makeSampleGraph().nodes[1]!, id: "node-beta", label: "Beta Dev" }],
      edges: [],
      contentHash: "hash-beta-v1",
    });

    const renderForProject = (which: "A" | "B") => (
      <DepartmentWorkflowBoardDialog
        open
        onOpenChange={() => undefined}
        title={which === "A" ? "Project Alpha" : "Project Beta"}
        room={null}
        fallbackMembers={makeMembers()}
        threadShellByKey={new Map()}
        providersByEnvironment={makeProviders()}
        activeScopeTabId="scope:project"
        serverWorkflowGraphScopeKey={
          which === "A"
            ? `${ENV_ID}:${projectAId}:project:root`
            : `${ENV_ID}:${projectBId}:project:root`
        }
        serverWorkflowGraph={which === "A" ? docA : docB}
        serverWorkflowGraphWritable
        canOperate
        onSaveServerWorkflowGraph={vi.fn()}
      />
    );

    await using screen = await render(renderForProject("A"));
    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
    await expect.element(screen.getByTestId("server-workflow-node-node-alpha")).toBeVisible();

    // Add draft stage in Project A
    await userEvent.click(screen.getByTestId("canvas-add-node"));
    await expect.element(screen.getByTestId("server-workflow-node-node-stage-2")).toBeVisible();
    await expect.element(screen.getByTestId("canvas-dirty-badge")).toBeVisible();

    // Switch to Project B with identical activeScopeTabId="scope:project" -> zero leak
    await screen.rerender(renderForProject("B"));
    await expect.element(screen.getByTestId("server-workflow-node-node-beta")).toBeVisible();
    expect(screen.getByTestId("server-workflow-node-node-stage-2").query()).toBeNull();
    expect(screen.getByTestId("canvas-dirty-badge").query()).toBeNull();

    // Switch back to Project A -> Project A draft is still intact
    await screen.rerender(renderForProject("A"));
    await expect.element(screen.getByTestId("server-workflow-node-node-stage-2")).toBeVisible();
    await expect.element(screen.getByTestId("canvas-dirty-badge")).toBeVisible();
  });

  it("cancels leave confirmation on scope switch or save resolution and keeps the confirmation banner pinned inside the viewport (R2 P2 #2 & #3)", async () => {
    const projectDoc = makeSampleGraph({
      scope: "project",
      departmentId: null,
      nodes: [{ ...makeSampleGraph().nodes[0]!, id: "node-proj", label: "Project PM" }],
      edges: [],
      version: 1,
      contentHash: "hash-proj-v1",
    });
    const deptDoc = makeSampleGraph({
      scope: "department",
      departmentId: "dept-b",
      nodes: [{ ...makeSampleGraph().nodes[1]!, id: "node-dept", label: "Dept B Dev" }],
      edges: [],
      version: 1,
      contentHash: "hash-dept-v1",
    });

    const hireProjectA = vi.fn();
    const hireDeptB = vi.fn();
    const saveMock = vi.fn(async (input) => ({
      ...projectDoc,
      nodes: [...input.nodes],
      edges: [...input.edges],
      version: 2,
      contentHash: "hash-proj-v2",
    }));

    function ScopedLeaveGuardHarness() {
      const [tab, setTab] = useState<"project" | "dept">("project");
      const [projGraph, setProjGraph] = useState(projectDoc);
      return (
        <DepartmentWorkflowBoardDialog
          open
          onOpenChange={() => undefined}
          title={tab === "project" ? "Project A" : "Dept B"}
          room={null}
          fallbackMembers={makeMembers()}
          threadShellByKey={new Map()}
          providersByEnvironment={makeProviders()}
          scopeTabs={[
            { id: "scope:project", scope: "project", departmentId: null, label: "Project A" },
            { id: "scope:dept", scope: "department", departmentId: "dept-b", label: "Dept B" },
          ]}
          activeScopeTabId={tab === "project" ? "scope:project" : "scope:dept"}
          onSelectScopeTab={(nextTab) => {
            setTab(nextTab.scope === "project" ? "project" : "dept");
          }}
          serverWorkflowGraphScopeKey={
            tab === "project"
              ? `${ENV_ID}:${PROJECT_ID}:project:root`
              : `${ENV_ID}:${PROJECT_ID}:department:dept-b`
          }
          serverWorkflowGraph={tab === "project" ? projGraph : deptDoc}
          serverWorkflowGraphWritable
          canOperate
          onSaveServerWorkflowGraph={async (input) => {
            const saved = await saveMock(input);
            setProjGraph(saved);
            return saved;
          }}
          onOpenHireSpecialist={tab === "project" ? hireProjectA : hireDeptB}
        />
      );
    }

    await using screen = await render(<ScopedLeaveGuardHarness />);
    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
    await expect.element(screen.getByTestId("server-workflow-node-node-proj")).toBeVisible();

    // 1. Dirty Project A, scroll DialogPanel down, then click Hire in inspector -> banner MUST stay inside viewport
    await userEvent.click(screen.getByTestId("canvas-add-node"));
    const scrollViewport = document.querySelector<HTMLElement>(
      '[data-testid="department-workflow-board-dialog"] [data-slot="scroll-area-viewport"]',
    );
    if (scrollViewport) {
      scrollViewport.scrollTop = scrollViewport.scrollHeight;
    }
    await userEvent.click(screen.getByTestId("inspector-hire-specialist"));
    await expect.element(screen.getByTestId("board-unsaved-leave-banner")).toBeVisible();

    const confirmBtn = document.querySelector<HTMLElement>(
      '[data-testid="board-unsaved-leave-confirm"]',
    );
    expect(confirmBtn).not.toBeNull();
    const confirmRect = confirmBtn!.getBoundingClientRect();
    expect(confirmRect.top).toBeGreaterThanOrEqual(0);
    expect(confirmRect.bottom).toBeLessThanOrEqual(window.innerHeight);

    // 2. Click Dept B tab while dirty -> replaces pending Hire action with guarded scope switch; confirming switches to Dept B (never fires Dept B's hire)
    await userEvent.click(screen.getByTestId("board-scope-tab-department-dept-b"));
    await expect.element(screen.getByTestId("board-unsaved-leave-banner")).toBeVisible();
    await userEvent.click(screen.getByTestId("board-unsaved-leave-confirm"));
    await expect.element(screen.getByTestId("server-workflow-node-node-dept")).toBeVisible();
    expect(screen.getByTestId("board-unsaved-leave-banner").query()).toBeNull();
    expect(hireDeptB).not.toHaveBeenCalled();

    // 3. Switch back to Project A, dirty Project A, trigger Hire confirmation, then click Save instead -> re-editing MUST NOT resurrect old Hire banner
    await userEvent.click(screen.getByTestId("board-scope-tab-project"));
    await userEvent.click(screen.getByTestId("canvas-add-node"));
    await userEvent.click(screen.getByTestId("server-workflow-node-node-proj"));
    await userEvent.click(screen.getByTestId("inspector-hire-specialist"));
    await expect.element(screen.getByTestId("board-unsaved-leave-banner")).toBeVisible();

    await userEvent.click(screen.getByTestId("canvas-save-draft"));
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("board-unsaved-leave-banner").query()).toBeNull();

    // Edit again after saving -> old confirmation MUST stay gone
    await userEvent.click(screen.getByTestId("canvas-add-node"));
    await expect.element(screen.getByTestId("canvas-dirty-badge")).toBeVisible();
    expect(screen.getByTestId("board-unsaved-leave-banner").query()).toBeNull();
    expect(hireProjectA).not.toHaveBeenCalled();
    expect(hireDeptB).not.toHaveBeenCalled();
  });

  it("blocks cross-model switch and escalation policy mutations when canOperate=false and renders human-readable inspector select labels", async () => {
    const codexSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.2-sol",
      options: [{ id: "reasoningEffort", value: "high" }],
    };
    const members = makeMembers();
    const room: ChatRoom = {
      id: "room-ro-gap",
      name: "Read-only Room",
      description: "Read-only verification",
      createdAt: "2026-12-16T00:00:00.000Z",
      updatedAt: "2026-12-16T00:00:00.000Z",
      members: [...members],
      defaultOwnerKey: "dev",
      workflow: {
        id: "wf-ro-gap",
        name: "RO Workflow",
        budgetTier: "balanced",
        escalationPolicy: "hybrid",
        nodes: [
          { id: "n-dev", kind: "handoff", label: "Implement", memberKeys: ["dev"] },
          { id: "n-qa", kind: "review", label: "Review", memberKeys: ["qa"] },
        ],
      },
    };
    const shells = new Map<string, EnvironmentThreadShell>([
      [
        "dev",
        {
          environmentId: ENV_ID,
          id: DEV_THREAD_ID,
          projectId: PROJECT_ID,
          title: "Dev",
          modelSelection: codexSelection,
          itemCount: 50,
        } as unknown as EnvironmentThreadShell,
      ],
      [
        "qa",
        {
          environmentId: ENV_ID,
          id: QA_THREAD_ID,
          projectId: PROJECT_ID,
          title: "QA",
          modelSelection: codexSelection,
          itemCount: 50,
        } as unknown as EnvironmentThreadShell,
      ],
    ]);
    const onSwitchMemberModel = vi.fn().mockResolvedValue(true);
    const onUpdateWorkflowConfig = vi.fn();

    const spacedGraph = makeSampleGraph({
      nodes: [
        { ...makeSampleGraph().nodes[0]!, position: { x: 0, y: 40 } },
        { ...makeSampleGraph().nodes[3]!, position: { x: 340, y: 40 } },
      ],
      edges: [{ id: "e-ro", source: "n-pm", target: "n-qa", kind: "handoff" }],
    });

    await using screen = await render(
      <DepartmentWorkflowBoardDialog
        open
        onOpenChange={() => undefined}
        title="Read-only Room"
        room={room}
        threadShellByKey={shells}
        providersByEnvironment={makeProviders()}
        serverWorkflowGraph={spacedGraph}
        serverWorkflowGraphWritable={false}
        canOperate={false}
        onSwitchMemberModel={onSwitchMemberModel}
        onUpdateWorkflowConfig={onUpdateWorkflowConfig}
      />,
    );

    // Running cross-model switch & escalation policy select MUST be disabled when canOperate=false
    await expect.element(screen.getByTestId("switch-cross-model-n-qa-qa")).toBeDisabled();
    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
    await expect.element(screen.getByTestId("board-escalation-policy-select")).toBeDisabled();
    expect(onSwitchMemberModel).not.toHaveBeenCalled();
    expect(onUpdateWorkflowConfig).not.toHaveBeenCalled();

    // Inspector selects MUST show human labels (not raw __unbound__, codex::..., or raw thread IDs)
    await userEvent.click(screen.getByTestId("server-workflow-node-n-pm"));
    await expect
      .element(screen.getByTestId("inspector-node-member"))
      .toHaveTextContent("Unbound (role slot)");
    await expect
      .element(screen.getByTestId("inspector-node-member"))
      .not.toHaveTextContent("__unbound__");
    await expect
      .element(screen.getByTestId("inspector-node-model"))
      .not.toHaveTextContent("antigravity::");

    await userEvent.click(screen.getByTestId("server-workflow-node-n-qa"));
    await expect.element(screen.getByTestId("inspector-node-member")).toHaveTextContent("@QA");
    await expect
      .element(screen.getByTestId("inspector-node-member"))
      .not.toHaveTextContent("thread-qa");
    await expect
      .element(screen.getByTestId("inspector-node-model"))
      .not.toHaveTextContent("codex::");
  });

  it("never auto-inherits a scarce Opus model when rebinding a node to a member running Opus (falls back to Neon or clears model)", async () => {
    const envA = EnvironmentId.make("env-rebind-a");
    const envB = EnvironmentId.make("env-rebind-b");
    const threadA = ThreadId.make("t-rebind-a");
    const threadB = ThreadId.make("t-rebind-b");
    const opusModel = {
      slug: "claude-opus-5.5",
      name: "Claude Opus 5.5",
      capabilities: null,
    };
    const neonModel = {
      slug: "gemini-4-neon",
      name: "Gemini 4 Neon",
      capabilities: null,
    };
    const codexProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: "codex",
      enabled: true,
      installed: true,
      availability: "available",
      status: "ready",
      models: [{ slug: "gpt-6.2-sol", name: "GPT-6.2-Sol", capabilities: null }],
    } as unknown as ServerProvider;

    const members: readonly RoomMember[] = [
      {
        key: "memberA",
        ref: { environmentId: envA, threadId: threadA },
        alias: "MemberA",
        fallbackTitle: "Member A",
        accent: "amber",
        joinedAt: "2026-12-16T00:00:00.000Z",
      },
      {
        key: "memberB",
        ref: { environmentId: envB, threadId: threadB },
        alias: "MemberB",
        fallbackTitle: "Member B",
        accent: "blue",
        joinedAt: "2026-12-16T00:00:00.000Z",
      },
    ];
    const shells = new Map<string, EnvironmentThreadShell>([
      [
        "memberA",
        {
          environmentId: envA,
          id: threadA,
          projectId: PROJECT_ID,
          title: "Member A",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.2-sol",
          },
          itemCount: 10,
        } as unknown as EnvironmentThreadShell,
      ],
      [
        "memberB",
        {
          environmentId: envB,
          id: threadB,
          projectId: PROJECT_ID,
          title: "Member B",
          modelSelection: {
            instanceId: ProviderInstanceId.make("claude"),
            model: "claude-opus-5.5",
          },
          itemCount: 10,
        } as unknown as EnvironmentThreadShell,
      ],
    ]);

    for (const scenario of ["opus_and_neon", "opus_only"] as const) {
      const envBProviders: ServerProvider[] = [
        {
          instanceId: ProviderInstanceId.make("claude"),
          driver: "claudeAgent",
          enabled: true,
          installed: true,
          availability: "available",
          status: "ready",
          models: [opusModel],
        } as unknown as ServerProvider,
        ...(scenario === "opus_and_neon"
          ? [
              {
                instanceId: ProviderInstanceId.make("antigravity"),
                driver: "antigravity",
                enabled: true,
                installed: true,
                availability: "available",
                status: "ready",
                models: [neonModel],
              } as unknown as ServerProvider,
            ]
          : []),
      ];
      const providers = new Map<EnvironmentId, readonly ServerProvider[]>([
        [envA, [codexProvider]],
        [envB, envBProviders],
      ]);
      const baseGraph = makeSampleGraph({
        nodes: [
          {
            ...makeSampleGraph().nodes[1]!,
            id: "n-rebind",
            label: "Stage",
            threadId: threadA,
            driverKind: "codex",
            model: "gpt-6.2-sol",
            position: { x: 40, y: 40 },
          },
        ],
        edges: [],
      });
      const onSave = vi.fn(async (input) => ({
        ...baseGraph,
        nodes: [...input.nodes],
        edges: [...input.edges],
        version: 2,
        contentHash: "hash-v2",
      }));

      await using screen = await render(
        <DepartmentWorkflowBoardDialog
          open
          onOpenChange={() => undefined}
          title="Rebind Opus Guard"
          room={null}
          fallbackMembers={members}
          threadShellByKey={shells}
          providersByEnvironment={providers}
          serverWorkflowGraphScopeKey={`${envB}:${PROJECT_ID}:department:rd`}
          serverWorkflowGraphEnvironmentId={envB}
          serverWorkflowGraph={baseGraph}
          serverWorkflowGraphWritable
          canOperate
          onSaveServerWorkflowGraph={onSave}
        />,
      );

      await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
      await userEvent.click(screen.getByTestId("server-workflow-node-n-rebind"));
      await userEvent.click(screen.getByTestId("inspector-node-member"));
      await userEvent.click(page.getByRole("option", { name: "@MemberB" }));
      await userEvent.click(screen.getByTestId("canvas-save-draft"));

      expect(onSave).toHaveBeenCalledTimes(1);
      const savedNode = onSave.mock.calls[0]?.[0]?.nodes[0];
      expect(savedNode?.threadId).toBe(threadB);
      if (scenario === "opus_and_neon") {
        expect(savedNode?.driverKind).toBe("antigravity");
        expect(savedNode?.model).toBe("gemini-4-neon");
      } else {
        expect(savedNode?.driverKind).toBeNull();
        expect(savedNode?.model).toBeNull();
      }
    }
  });
});
