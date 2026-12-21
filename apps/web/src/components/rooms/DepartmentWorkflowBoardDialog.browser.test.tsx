import "../../index.css";

import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type LightenThreadNowResult,
  type ModelSelection,
  type ServerProvider,
  type WorkflowGraphDocument,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { createModelCapabilities } from "@t3tools/shared/model";
import { createOrUpdateBrowserConditionStore, getTranslationsSnapshot } from "gt-react";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import type { ChatRoom, RoomUserMessage } from "~/state/rooms/types";
import { toastManager, ToastProvider } from "../ui/toast";
import { DepartmentWorkflowBoardDialog } from "./DepartmentWorkflowBoardDialog";
import {
  useScopedWorkflowGraphController,
  type ScopedWorkflowGraphTarget,
  type ScopedWorkflowGraphTransport,
} from "./useScopedWorkflowGraphController";

const ENV_ID = EnvironmentId.make("env-board-test");
const DEV_THREAD_ID = ThreadId.make("t-board-dev");
const QA_THREAD_ID = ThreadId.make("t-board-qa");

function makeShell(
  threadId: ThreadId,
  title: string,
  modelSelection: ModelSelection,
  itemCount: number,
): EnvironmentThreadShell {
  return {
    environmentId: ENV_ID,
    id: threadId,
    projectId: "proj-board" as EnvironmentThreadShell["projectId"],
    title,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "feat/group-chat",
    worktreePath: null,
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:00.000Z",
    archivedAt: null,
    settledAt: null,
    settledOverride: null,
    snoozedUntil: null,
    lineage: {
      relationshipToParent: "none",
      parentThreadId: null,
      rootThreadId: threadId,
      depth: 0,
    },
    delegatedFrom: null,
    itemCount,
    latestTurn: null,
    runtime: { status: "idle", activeRunId: null },
  } as unknown as EnvironmentThreadShell;
}

function makeRoom(): ChatRoom {
  return {
    id: "room-eng-board",
    name: "Engineering",
    description: "Engineering squad",
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:00.000Z",
    members: [
      {
        key: "dev",
        alias: "Dev",
        ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
        accent: "emerald",
        fallbackTitle: "Dev",
        joinedAt: "2026-12-15T00:00:00.000Z",
        charter: "Ship clean TypeScript and enforce all 3 safety fuses.",
      },
      {
        key: "qa",
        alias: "QA",
        ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
        accent: "amber",
        fallbackTitle: "QA",
        joinedAt: "2026-12-15T00:00:00.000Z",
        charter: "Audit independently and catch regressions.",
      },
    ],
    defaultOwnerKey: "dev",
    workflow: {
      id: "wf-eng-board",
      name: "Engineering Delivery Pipeline",
      budgetTier: "balanced",
      escalationPolicy: "hybrid",
      nodes: [
        { id: "dev-node", kind: "handoff", label: "Implement", memberKeys: ["dev"] },
        {
          id: "qa-node",
          kind: "review",
          label: "QA Audit",
          memberKeys: ["qa"],
          rejectTargetMemberKey: "dev",
          maxRejectRounds: 3,
        },
      ],
    },
  };
}

function makeLightenResult(threadId: ThreadId, count: number): LightenThreadNowResult {
  return {
    threadId,
    lightened: true,
    activeContextItemCount: count,
    handoffFilePath: null,
    message: "Started a fresh context.",
  };
}

function makeProviders(
  includeAntigravity: boolean,
): ReadonlyMap<EnvironmentId, readonly ServerProvider[]> {
  const list: ServerProvider[] = [
    {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-12-15T00:00:00.000Z",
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
  ];
  if (includeAntigravity) {
    list.push({
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-12-15T00:00:00.000Z",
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
    } as unknown as ServerProvider);
  }
  return new Map([[ENV_ID, list]]);
}

describe("DepartmentWorkflowBoardDialog", () => {
  it("opens on the unified team & health view without static lane cards, supports conflict fix, retry, model switch, and expandable workflow pipeline", async () => {
    const room = makeRoom();
    const codexSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    const threadShellByKey = new Map<string, EnvironmentThreadShell>([
      ["dev", makeShell(DEV_THREAD_ID, "Dev", codexSelection, 2600)],
      ["qa", makeShell(QA_THREAD_ID, "QA", codexSelection, 3200)],
    ]);
    const brokenMessage: RoomUserMessage = {
      id: "msg-broken-board",
      kind: "user",
      text: "Ship Wave 45-1",
      createdAt: "2026-12-15T00:01:00.000Z",
      targetMemberKeys: ["dev"],
      broadcastAll: false,
      routedToDefaultOwner: false,
      deliveries: [
        {
          memberKey: "qa",
          ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
          alias: "QA",
          commandId: "cmd-qa",
          messageId: "msg-qa",
          prompt: "Audit",
          workflowStepTag: "wf:review:1:2",
          status: "failed",
          error: "timeout",
          updatedAt: "2026-12-15T00:03:00.000Z",
        },
      ],
      workflowRun: {
        workflowId: room.workflow!.id,
        workflowName: room.workflow!.name,
        escalationPolicy: "hybrid",
        originalPrompt: "Ship Wave 45-1",
        status: "running",
        currentNodeIndex: 1,
        nodes: room.workflow!.nodes,
        rejectRoundsByNode: {},
        tier1EscalatedNodes: [],
        outputsByNodeId: { "dev-node": "Implemented feature" },
        escalationBrief: null,
        events: [
          { id: "e1", kind: "handoff", detail: "Started", at: "2026-12-15T00:01:00.000Z" },
          { id: "e2", kind: "handoff", detail: "To QA", at: "2026-12-15T00:02:00.000Z" },
        ],
      },
    };

    const onRetryCurrentStep = vi.fn();
    const onSwitchMemberModel = vi.fn().mockResolvedValue(true);
    const onOpenThreadSettings = vi.fn();
    const onOpenRoom = vi.fn();
    const onOpenMemberThread = vi.fn();
    const onUpdateWorkflowConfig = vi.fn();
    const onOpenChange = vi.fn();

    await using screen = await render(
      <DepartmentWorkflowBoardDialog
        open
        onOpenChange={onOpenChange}
        title="Engineering"
        room={room}
        threadShellByKey={threadShellByKey}
        providersByEnvironment={makeProviders(true)}
        serverSettings={{ autoLightenLongThreads: true, autoLightenItemThreshold: 3000 }}
        activeWorkflowMessage={brokenMessage}
        onRetryCurrentStep={onRetryCurrentStep}
        onSwitchMemberModel={onSwitchMemberModel}
        onOpenThreadSettings={onOpenThreadSettings}
        onOpenRoom={onOpenRoom}
        onOpenMemberThread={onOpenMemberThread}
        onUpdateWorkflowConfig={onUpdateWorkflowConfig}
      />,
    );

    await expect.element(screen.getByTestId("department-workflow-board-dialog")).toBeVisible();
    await expect.element(screen.getByTestId("board-handoff-issue-banner")).toBeVisible();
    await expect.element(screen.getByTestId("cross-model-conflict-banner")).toBeVisible();
    await expect.element(screen.getByTestId("board-team-health-section")).toBeVisible();
    // Workflow pipeline starts collapsed by default and static three-lane cards are removed.
    expect(screen.getByTestId("workflow-board-pipeline").query()).toBeNull();
    expect(screen.getByTestId("workflow-board-lanes-and-health").query()).toBeNull();
    await expect
      .element(screen.getByTestId("board-toggle-workflow-pipeline"))
      .toHaveTextContent("Fixed workflow (2)");

    // Unified team & health view reflects member count, status, health levels, models & actions.
    await expect
      .element(screen.getByTestId("board-team-member-count"))
      .toHaveTextContent("2 members");
    await expect
      .element(screen.getByTestId("board-auto-lighten-status"))
      .toHaveTextContent("Auto-lighten: On");
    await expect
      .element(screen.getByTestId("board-member-health-dev"))
      .toHaveAttribute("data-health-level", "approaching");
    await expect
      .element(screen.getByTestId("board-member-health-qa"))
      .toHaveAttribute("data-health-level", "lighten_recommended");
    await expect
      .element(screen.getByTestId("board-member-model-dev"))
      .toHaveTextContent("GPT-6.2-Sol");
    await expect.element(screen.getByTestId("board-role-profile-dev")).toBeVisible();
    await expect.element(screen.getByTestId("board-open-thread-dev")).toBeVisible();

    // Expanding fixed workflow shows legacy stages and escalation policy selector; collapsing returns to team view.
    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
    await expect.element(screen.getByTestId("workflow-board-pipeline")).toBeVisible();
    await expect.element(screen.getByTestId("workflow-board-node-dev-node")).toBeVisible();
    await expect.element(screen.getByTestId("board-escalation-policy-select")).toBeVisible();
    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
    await expect.element(screen.getByTestId("board-team-health-section")).toBeVisible();
    expect(screen.getByTestId("workflow-board-pipeline").query()).toBeNull();

    // One-click heterogeneous review switch switches QA to Gemini 4 Neon.
    await userEvent.click(screen.getByTestId("switch-cross-model-qa-node-qa"));
    expect(onSwitchMemberModel).toHaveBeenCalledTimes(1);
    expect(onSwitchMemberModel.mock.calls[0]?.[0]?.key).toBe("qa");
    expect(onSwitchMemberModel.mock.calls[0]?.[1]?.model).toBe("gemini-4-neon");
    await expect
      .element(screen.getByTestId("cross-model-switch-feedback"))
      .toHaveAttribute("data-tone", "success");

    // One-click retry from broken current step triggers callback with the broken message id.
    await userEvent.click(screen.getByTestId("board-retry-current-step"));
    expect(onRetryCurrentStep).toHaveBeenCalledWith("msg-broken-board");

    // Thread settings button navigates cleanly.
    await userEvent.click(screen.getByTestId("board-open-thread-settings"));
    expect(onOpenThreadSettings).toHaveBeenCalledTimes(1);
  });

  it("shows explicit warning feedback instead of silent failure when heterogeneous provider is unavailable", async () => {
    const room = makeRoom();
    const codexSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    const threadShellByKey = new Map<string, EnvironmentThreadShell>([
      ["dev", makeShell(DEV_THREAD_ID, "Dev", codexSelection, 100)],
      ["qa", makeShell(QA_THREAD_ID, "QA", codexSelection, 100)],
    ]);
    const onSwitchMemberModel = vi.fn();
    const onOpenMemberRoleProfile = vi.fn();

    await using screen = await render(
      <DepartmentWorkflowBoardDialog
        open
        onOpenChange={() => undefined}
        title="Engineering"
        room={room}
        threadShellByKey={threadShellByKey}
        providersByEnvironment={makeProviders(false)}
        serverSettings={{ autoLightenLongThreads: false, autoLightenItemThreshold: 3000 }}
        onSwitchMemberModel={onSwitchMemberModel}
        onOpenMemberRoleProfile={onOpenMemberRoleProfile}
      />,
    );

    await userEvent.click(screen.getByTestId("board-role-profile-qa"));
    expect(onOpenMemberRoleProfile).toHaveBeenCalledTimes(1);
    expect(onOpenMemberRoleProfile.mock.calls[0]?.[0]?.key).toBe("qa");

    await expect
      .element(screen.getByTestId("board-auto-lighten-status"))
      .toHaveTextContent("Auto-lighten: Off");
    await userEvent.click(screen.getByTestId("switch-cross-model-qa-node-qa"));

    expect(onSwitchMemberModel).not.toHaveBeenCalled();
    await expect
      .element(screen.getByTestId("cross-model-switch-feedback"))
      .toHaveAttribute("data-tone", "warning");
  });

  it("supports project/department scope switching and auto-generating an initial workflow draft for legacy teams", async () => {
    const pmThreadId = ThreadId.make("t-board-pm");
    const codexSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    const neonSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "high" }],
    };
    const fallbackMembers = [
      {
        key: "pm",
        alias: "项目经理",
        ref: { environmentId: ENV_ID, threadId: pmThreadId },
        accent: "blue" as const,
        fallbackTitle: "项目经理",
        joinedAt: "2026-12-15T00:00:00.000Z",
      },
      {
        key: "dev",
        alias: "后端研发",
        ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
        accent: "emerald" as const,
        fallbackTitle: "后端研发",
        joinedAt: "2026-12-15T00:00:00.000Z",
      },
      {
        key: "qa",
        alias: "质检官",
        ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
        accent: "amber" as const,
        fallbackTitle: "质检官",
        joinedAt: "2026-12-15T00:00:00.000Z",
      },
    ];
    const threadShellByKey = new Map<string, EnvironmentThreadShell>([
      ["pm", makeShell(pmThreadId, "项目经理", neonSelection, 200)],
      ["dev", makeShell(DEV_THREAD_ID, "后端研发", codexSelection, 400)],
      ["qa", makeShell(QA_THREAD_ID, "质检官", codexSelection, 3400)],
    ]);

    const onSelectScopeTab = vi.fn();
    const onSaveServerWorkflowGraph = vi.fn().mockImplementation(async (input) => ({
      scope: "department" as const,
      projectId: ProjectId.make("proj-board"),
      departmentId: "dept-rd",
      name: input.name,
      nodes: input.nodes,
      edges: input.edges,
      escalationPolicy: input.escalationPolicy,
      version: 1,
      updatedAt: "2026-12-15T01:00:00.000Z",
      contentHash: "hash-v1",
      history: [],
    }));

    await using screen = await render(
      <DepartmentWorkflowBoardDialog
        open
        onOpenChange={() => undefined}
        title="Acme · 研发部"
        room={null}
        fallbackMembers={fallbackMembers}
        threadShellByKey={threadShellByKey}
        providersByEnvironment={makeProviders(true)}
        serverSettings={{ autoLightenLongThreads: true, autoLightenItemThreshold: 3000 }}
        scopeTabs={[
          { id: "project", scope: "project", departmentId: null, label: "Project workflow" },
          { id: "dept:dept-rd", scope: "department", departmentId: "dept-rd", label: "研发部" },
        ]}
        activeScopeTabId="dept:dept-rd"
        onSelectScopeTab={onSelectScopeTab}
        serverWorkflowGraph={null}
        serverWorkflowGraphWritable
        canOperate
        onSaveServerWorkflowGraph={onSaveServerWorkflowGraph}
      />,
    );

    await expect.element(screen.getByTestId("board-scope-tabs")).toBeVisible();
    await userEvent.click(screen.getByTestId("board-scope-tab-project"));
    expect(onSelectScopeTab).toHaveBeenCalledWith(
      expect.objectContaining({ id: "project", scope: "project", departmentId: null }),
    );

    // Fixed workflow starts collapsed; expanding reveals auto-generate & templates.
    expect(screen.getByTestId("workflow-board-empty").query()).toBeNull();
    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
    await expect.element(screen.getByTestId("workflow-board-empty")).toBeVisible();
    await userEvent.click(screen.getByTestId("board-auto-generate-workflow"));

    expect(onSaveServerWorkflowGraph).toHaveBeenCalledTimes(1);
    const savedInput = onSaveServerWorkflowGraph.mock.calls[0]?.[0];
    expect(savedInput.nodes.length).toBeGreaterThanOrEqual(3);
    const reviewerNode = savedInput.nodes.find(
      (node: { readonly roleKind: string }) => node.roleKind === "reviewer",
    );
    expect(reviewerNode?.driverKind).toBe("antigravity");
    expect(reviewerNode?.model).toBe("gemini-4-neon");
  });

  it("renders server workflow graph conflicts, supports one-click fix, version rollback, and manual lighten-now", async () => {
    const codexSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    const fallbackMembers = [
      {
        key: "dev",
        alias: "Dev",
        ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
        accent: "emerald" as const,
        fallbackTitle: "Dev",
        joinedAt: "2026-12-15T00:00:00.000Z",
      },
      {
        key: "qa",
        alias: "QA",
        ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
        accent: "amber" as const,
        fallbackTitle: "QA",
        joinedAt: "2026-12-15T00:00:00.000Z",
      },
    ];
    const threadShellByKey = new Map<string, EnvironmentThreadShell>([
      ["dev", makeShell(DEV_THREAD_ID, "Dev", codexSelection, 500)],
      ["qa", makeShell(QA_THREAD_ID, "QA", codexSelection, 26_808)],
    ]);

    const serverWorkflowGraph: WorkflowGraphDocument = {
      scope: "project",
      projectId: ProjectId.make("proj-board"),
      departmentId: null,
      name: "Project Pipeline",
      nodes: [
        {
          id: "n-dev",
          label: "Implement",
          roleKind: "implementer",
          threadId: DEV_THREAD_ID,
          driverKind: "codex",
          model: "gpt-6.2-sol",
          effort: "high",
          serviceTier: "default",
          freshContext: false,
          condition: null,
          position: { x: 0, y: 0 },
        },
        {
          id: "n-qa",
          label: "Review",
          roleKind: "reviewer",
          threadId: QA_THREAD_ID,
          driverKind: "codex",
          model: "gpt-6.2-sol",
          effort: "high",
          serviceTier: "default",
          freshContext: true,
          condition: null,
          position: { x: 260, y: 0 },
        },
      ],
      edges: [
        {
          id: "e-dev-qa",
          source: "n-dev",
          target: "n-qa",
          kind: "handoff",
          label: "Submit for review",
        },
      ],
      escalationPolicy: "hybrid",
      version: 2,
      updatedAt: "2026-12-15T02:00:00.000Z",
      contentHash: "hash-v2",
      history: [
        {
          version: 1,
          updatedAt: "2026-12-15T01:00:00.000Z",
          contentHash: "hash-v1",
          name: "Project Pipeline",
          nodes: [
            {
              id: "n-dev",
              label: "Implement",
              roleKind: "implementer",
              threadId: DEV_THREAD_ID,
              driverKind: "codex",
              model: "gpt-6.2-sol",
              effort: "high",
              serviceTier: "default",
              freshContext: false,
              condition: null,
              position: { x: 0, y: 0 },
            },
          ],
          edges: [],
          escalationPolicy: "hybrid",
        },
      ],
    };

    const onSaveServerWorkflowGraph = vi.fn().mockResolvedValue({
      ...serverWorkflowGraph,
      version: 3,
      contentHash: "hash-v3",
    });
    const onRollbackServerWorkflowGraph = vi.fn().mockResolvedValue({
      ...serverWorkflowGraph,
      version: 3,
      contentHash: "hash-v3-restored",
    });
    const onSwitchMemberModel = vi.fn().mockResolvedValue(true);
    const onLightenThreadNow = vi.fn().mockResolvedValue({
      threadId: QA_THREAD_ID,
      lightened: true,
      reason: "lightened" as const,
      commandId: "cmd-lighten-1",
    });

    const board = (shells: ReadonlyMap<string, EnvironmentThreadShell>) => (
      <DepartmentWorkflowBoardDialog
        open
        onOpenChange={() => undefined}
        title="Project Pipeline"
        room={null}
        fallbackMembers={fallbackMembers}
        threadShellByKey={shells}
        providersByEnvironment={makeProviders(true)}
        serverSettings={{ autoLightenLongThreads: true, autoLightenItemThreshold: 3000 }}
        serverWorkflowGraph={serverWorkflowGraph}
        serverWorkflowGraphWritable
        canOperate
        onSaveServerWorkflowGraph={onSaveServerWorkflowGraph}
        onRollbackServerWorkflowGraph={onRollbackServerWorkflowGraph}
        onSwitchMemberModel={onSwitchMemberModel}
        onLightenThreadNow={onLightenThreadNow}
      />
    );
    await using screen = await render(board(threadShellByKey));

    await expect.element(screen.getByTestId("server-cross-model-conflict-banner")).toBeVisible();
    expect(screen.getByTestId("workflow-board-server-graph").query()).toBeNull();

    // One-click lighten on the unified team health row (available right on default view)
    await expect.element(screen.getByTestId("board-lighten-now-dev")).toBeVisible();
    const health = screen.getByTestId("board-member-health-qa");
    await expect.element(health).toHaveAttribute("data-health-level", "lighten_recommended");
    await expect.element(health.getByText("26,808 / 3,000")).toBeVisible();
    expect(health.element().querySelector<HTMLElement>("div[style]")?.style.width).toBe("100%");
    await userEvent.click(screen.getByTestId("board-lighten-now-qa"));
    expect(onLightenThreadNow).toHaveBeenCalledWith(expect.objectContaining({ key: "qa" }));
    await screen.rerender(
      board(
        new Map(threadShellByKey).set("qa", {
          ...threadShellByKey.get("qa")!,
          itemCount: 26_810,
          activeContextItemCount: 2,
        }),
      ),
    );
    await expect.element(health).toHaveAttribute("data-health-level", "healthy");
    await expect.element(health.getByText("Healthy", { exact: true })).toBeVisible();
    await expect.element(health.getByText("2 / 3,000", { exact: true })).toBeVisible();
    expect(health.element().querySelector<HTMLElement>("div[style]")?.style.width).toBe("2%");

    // Fix same-family conflict directly from the top conflict banner
    await userEvent.click(screen.getByTestId("fix-server-cross-model-n-qa"));
    expect(onSaveServerWorkflowGraph).toHaveBeenCalledTimes(1);
    const fixedNodes = onSaveServerWorkflowGraph.mock.calls[0]?.[0]?.nodes;
    const fixedQaNode = fixedNodes?.find((node: { readonly id: string }) => node.id === "n-qa");
    expect(fixedQaNode?.driverKind).toBe("antigravity");
    expect(fixedQaNode?.model).toBe("gemini-4-neon");
    expect(onSwitchMemberModel).toHaveBeenCalledTimes(1);

    // Expand fixed workflow canvas -> shows graph, escalation policy selector, and version rollback
    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
    await expect.element(screen.getByTestId("workflow-board-server-graph")).toBeVisible();
    await expect.element(screen.getByTestId("board-escalation-policy-select")).toBeVisible();

    // Version history rollback dropdown
    await userEvent.click(screen.getByTestId("board-version-rollback-select"));
    await userEvent.click(screen.getByTestId("board-version-option-1"));
    expect(onRollbackServerWorkflowGraph).toHaveBeenCalledWith(1, "hash-v2");
  });

  it("localizes an already-lightened rejection and uses the returned count until the shell updates or the board closes", async () => {
    const room = makeRoom();
    const qaShell = makeShell(
      QA_THREAD_ID,
      "QA",
      { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      4200,
    );
    const onLightenThreadNow = vi.fn().mockResolvedValue({
      threadId: QA_THREAD_ID,
      lightened: false,
      activeContextItemCount: 2,
      handoffFilePath: null,
      reason: "already_lightened",
      message: "Thread was already reset into a fresh context.",
    });
    await getTranslationsSnapshot("zh");
    const locale = createOrUpdateBrowserConditionStore({ locale: "zh" });
    using _restoreLocale = { [Symbol.dispose]: () => locale.updateLocale("en") };
    const board = (shell: EnvironmentThreadShell, open = true) => (
      <ToastProvider>
        <DepartmentWorkflowBoardDialog
          open={open}
          onOpenChange={() => undefined}
          title="Engineering"
          room={room}
          threadShellByKey={new Map([["qa", shell]])}
          serverSettings={{ autoLightenLongThreads: true, autoLightenItemThreshold: 3000 }}
          onLightenThreadNow={onLightenThreadNow}
        />
      </ToastProvider>
    );
    await using screen = await render(board(qaShell));
    const health = screen.getByTestId("board-member-health-qa");
    const lighten = screen.getByTestId("board-lighten-now-qa");
    await expect.element(health.getByText("4,200 / 3,000")).toBeVisible();

    await userEvent.click(lighten);
    await expect.element(page.getByText("该线程已是轻装状态，无需重复轻装。")).toBeVisible();
    await expect.element(health.getByText("2 / 3,000")).toBeVisible();
    await expect.element(health).toHaveAttribute("data-health-level", "healthy");

    const updatedShell = { ...qaShell, activeContextItemCount: 9 };
    await screen.rerender(board(updatedShell));
    await expect.element(health.getByText("9 / 3,000")).toBeVisible();
    await screen.rerender(board(qaShell));
    await expect.element(health.getByText("4,200 / 3,000")).toBeVisible();

    await screen.rerender(board(updatedShell));
    await userEvent.click(lighten);
    await expect.element(health.getByText("2 / 3,000")).toBeVisible();
    await screen.rerender(board(updatedShell, false));
    await screen.rerender(board(updatedShell));
    await expect.element(health.getByText("9 / 3,000")).toBeVisible();
  });

  it.each([
    { shellKind: "legacy", activeContextItemCount: undefined, advancedCount: "4,201" },
    { shellKind: "current", activeContextItemCount: 4200, advancedCount: "4,200" },
  ])(
    "reconciles counts only against the original $shellKind shell snapshot",
    async ({ activeContextItemCount, advancedCount }) => {
      const room = makeRoom();
      const initialShell = {
        ...makeShell(
          QA_THREAD_ID,
          "QA",
          { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          4200,
        ),
        activeContextItemCount,
      };
      const advancedShell = { ...initialShell, itemCount: 4201, updatedAt: "2026-12-16T00:00:00Z" };
      const pending = Promise.withResolvers<LightenThreadNowResult>();
      const onLightenThreadNow = vi
        .fn()
        .mockResolvedValueOnce(makeLightenResult(QA_THREAD_ID, 2))
        .mockReturnValueOnce(pending.promise);
      const board = (shell: EnvironmentThreadShell) => (
        <DepartmentWorkflowBoardDialog
          open
          onOpenChange={() => undefined}
          title="Engineering"
          room={room}
          threadShellByKey={new Map([["qa", shell]])}
          serverSettings={{ autoLightenLongThreads: true, autoLightenItemThreshold: 3000 }}
          onLightenThreadNow={onLightenThreadNow}
        />
      );
      await using screen = await render(board(initialShell));
      using _toast = vi.spyOn(toastManager, "add").mockReturnValue("lighten-toast");
      const health = screen.getByTestId("board-member-health-qa");
      const lighten = screen.getByTestId("board-lighten-now-qa");
      await expect.element(health.getByText("4,200 / 3,000")).toBeVisible();
      await userEvent.click(lighten);
      await expect.element(health.getByText("2 / 3,000")).toBeVisible();

      await screen.rerender(board(advancedShell));
      await expect.element(health.getByText(`${advancedCount} / 3,000`)).toBeVisible();

      await screen.rerender(board(initialShell));
      await expect.element(health.getByText("4,200 / 3,000")).toBeVisible();
      await userEvent.click(lighten);
      await expect.element(lighten).toBeDisabled();
      await screen.rerender(board(advancedShell));
      await act(() => pending.resolve(makeLightenResult(QA_THREAD_ID, 2)));
      await expect.element(lighten).toBeEnabled();
      await expect.element(health.getByText(`${advancedCount} / 3,000`)).toBeVisible();
      await screen.rerender(board(initialShell));
      await expect.element(health.getByText("4,200 / 3,000")).toBeVisible();
    },
  );

  it("keeps each thread in flight independently and discards an older dialog session's response", async () => {
    const room = makeRoom();
    const model = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    const shells = new Map([
      ["qa", makeShell(QA_THREAD_ID, "QA", model, 4200)],
      ["dev", makeShell(DEV_THREAD_ID, "Dev", model, 4200)],
    ]);
    const olderQa = Promise.withResolvers<LightenThreadNowResult>();
    const newerQa = Promise.withResolvers<LightenThreadNowResult>();
    const dev = Promise.withResolvers<LightenThreadNowResult>();
    const onLightenThreadNow = vi
      .fn()
      .mockReturnValueOnce(olderQa.promise)
      .mockReturnValueOnce(dev.promise)
      .mockReturnValueOnce(newerQa.promise);
    const board = (open: boolean) => (
      <DepartmentWorkflowBoardDialog
        open={open}
        onOpenChange={() => undefined}
        title="Engineering"
        room={room}
        threadShellByKey={shells}
        serverSettings={{ autoLightenLongThreads: true, autoLightenItemThreshold: 3000 }}
        onLightenThreadNow={onLightenThreadNow}
      />
    );
    await using screen = await render(board(true));
    using toast = vi.spyOn(toastManager, "add").mockReturnValue("lighten-toast");
    const qaButton = screen.getByTestId("board-lighten-now-qa");
    const devButton = screen.getByTestId("board-lighten-now-dev");
    const qaHealth = screen.getByTestId("board-member-health-qa");

    await userEvent.click(qaButton);
    await expect.element(qaButton).toBeDisabled();
    await userEvent.click(devButton);
    await expect.element(qaButton).toBeDisabled();
    await expect.element(devButton).toBeDisabled();
    await act(() => {
      const button = qaButton.element();
      if (button instanceof HTMLButtonElement) button.click();
    });
    expect(onLightenThreadNow).toHaveBeenCalledTimes(2);

    await act(() => dev.resolve(makeLightenResult(DEV_THREAD_ID, 7)));
    await expect.element(devButton).toBeEnabled();
    await expect.element(qaButton).toBeDisabled();

    await screen.rerender(board(false));
    await screen.rerender(board(true));
    await userEvent.click(qaButton);
    await expect.element(qaButton).toBeDisabled();
    expect(onLightenThreadNow).toHaveBeenCalledTimes(3);
    await act(() => newerQa.resolve(makeLightenResult(QA_THREAD_ID, 11)));
    await expect.element(qaHealth.getByText("11 / 3,000")).toBeVisible();
    await act(() => olderQa.resolve(makeLightenResult(QA_THREAD_ID, 2)));
    await expect.element(qaHealth.getByText("11 / 3,000")).toBeVisible();
    await expect.element(qaButton).toBeEnabled();
    expect(toast).toHaveBeenCalledTimes(2);
    expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Lightened @QA" }));
  });

  it("disables one-click lighten button in read-only environments", async () => {
    const codexSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    const room = makeRoom();
    const threadShellByKey = new Map<string, EnvironmentThreadShell>([
      ["dev", makeShell(DEV_THREAD_ID, "Dev", codexSelection, 100)],
      ["qa", makeShell(QA_THREAD_ID, "QA", codexSelection, 3400)],
    ]);

    await using screen = await render(
      <DepartmentWorkflowBoardDialog
        open
        onOpenChange={() => undefined}
        title="Engineering"
        room={room}
        threadShellByKey={threadShellByKey}
        providersByEnvironment={makeProviders(true)}
        serverSettings={{ autoLightenLongThreads: true, autoLightenItemThreshold: 3000 }}
        canOperate={false}
        onLightenThreadNow={vi.fn()}
      />,
    );

    await expect.element(screen.getByTestId("board-lighten-now-qa")).toBeDisabled();
  });

  it("keeps cross-model server graph fix atomic: aborts on missing candidate, skips switch on failed save, and warns when switch returns false", async () => {
    const codexSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    const fallbackMembers = [
      {
        key: "dev",
        alias: "Dev",
        ref: { environmentId: ENV_ID, threadId: DEV_THREAD_ID },
        accent: "emerald" as const,
        fallbackTitle: "Dev",
        joinedAt: "2026-12-15T00:00:00.000Z",
      },
      {
        key: "qa",
        alias: "QA",
        ref: { environmentId: ENV_ID, threadId: QA_THREAD_ID },
        accent: "amber" as const,
        fallbackTitle: "QA",
        joinedAt: "2026-12-15T00:00:00.000Z",
      },
    ];
    const threadShellByKey = new Map<string, EnvironmentThreadShell>([
      ["dev", makeShell(DEV_THREAD_ID, "Dev", codexSelection, 500)],
      ["qa", makeShell(QA_THREAD_ID, "QA", codexSelection, 500)],
    ]);
    const conflictingGraph: WorkflowGraphDocument = {
      scope: "project",
      projectId: ProjectId.make("proj-board"),
      departmentId: null,
      name: "Conflict Graph",
      nodes: [
        {
          id: "n-dev",
          label: "Dev",
          roleKind: "implementer",
          threadId: DEV_THREAD_ID,
          driverKind: "codex",
          model: "gpt-6.2-sol",
          effort: "high",
          serviceTier: "default",
          freshContext: false,
          condition: null,
          position: { x: 0, y: 0 },
        },
        {
          id: "n-qa",
          label: "QA",
          roleKind: "reviewer",
          threadId: QA_THREAD_ID,
          driverKind: "codex",
          model: "gpt-6.2-sol",
          effort: "high",
          serviceTier: "default",
          freshContext: true,
          condition: null,
          position: { x: 260, y: 0 },
        },
      ],
      edges: [{ id: "e1", source: "n-dev", target: "n-qa", kind: "handoff" }],
      escalationPolicy: "hybrid",
      version: 1,
      updatedAt: "2026-12-15T02:00:00.000Z",
      contentHash: "hash-v1",
      history: [],
    };

    // Case 1: Neon unavailable -> 0 calls to save, 0 calls to switch, explicit warning banner.
    const saveUnavailable = vi.fn();
    const switchUnavailable = vi.fn();
    {
      await using screen = await render(
        <DepartmentWorkflowBoardDialog
          open
          onOpenChange={() => undefined}
          title="Conflict Graph"
          room={null}
          fallbackMembers={fallbackMembers}
          threadShellByKey={threadShellByKey}
          providersByEnvironment={makeProviders(false)}
          serverWorkflowGraph={conflictingGraph}
          serverWorkflowGraphWritable
          canOperate
          onSaveServerWorkflowGraph={saveUnavailable}
          onSwitchMemberModel={switchUnavailable}
        />,
      );
      await userEvent.click(screen.getByTestId("fix-server-cross-model-n-qa"));
      expect(saveUnavailable).not.toHaveBeenCalled();
      expect(switchUnavailable).not.toHaveBeenCalled();
      await expect
        .element(screen.getByTestId("cross-model-switch-feedback"))
        .toHaveAttribute("data-tone", "warning");
    }

    // Case 2: Save returns null -> 0 calls to switch, no success feedback.
    const saveFailed = vi.fn().mockResolvedValue(null);
    const switchSkipped = vi.fn();
    {
      await using screen = await render(
        <DepartmentWorkflowBoardDialog
          open
          onOpenChange={() => undefined}
          title="Conflict Graph"
          room={null}
          fallbackMembers={fallbackMembers}
          threadShellByKey={threadShellByKey}
          providersByEnvironment={makeProviders(true)}
          serverWorkflowGraph={conflictingGraph}
          serverWorkflowGraphWritable
          canOperate
          onSaveServerWorkflowGraph={saveFailed}
          onSwitchMemberModel={switchSkipped}
        />,
      );
      await userEvent.click(screen.getByTestId("fix-server-cross-model-n-qa"));
      expect(saveFailed).toHaveBeenCalledTimes(1);
      expect(switchSkipped).not.toHaveBeenCalled();
      expect(screen.getByTestId("cross-model-switch-feedback").query()).toBeNull();
    }

    // Case 3: Save succeeds, switch returns false -> explicit partial-failure warning (never success).
    const saveOk = vi.fn().mockResolvedValue({ ...conflictingGraph, version: 2 });
    const switchFalse = vi.fn().mockResolvedValue(false);
    {
      await using screen = await render(
        <DepartmentWorkflowBoardDialog
          open
          onOpenChange={() => undefined}
          title="Conflict Graph"
          room={null}
          fallbackMembers={fallbackMembers}
          threadShellByKey={threadShellByKey}
          providersByEnvironment={makeProviders(true)}
          serverWorkflowGraph={conflictingGraph}
          serverWorkflowGraphWritable
          canOperate
          onSaveServerWorkflowGraph={saveOk}
          onSwitchMemberModel={switchFalse}
        />,
      );
      await userEvent.click(screen.getByTestId("fix-server-cross-model-n-qa"));
      expect(saveOk).toHaveBeenCalledTimes(1);
      expect(switchFalse).toHaveBeenCalledTimes(1);
      await expect
        .element(screen.getByTestId("cross-model-switch-feedback"))
        .toHaveAttribute("data-tone", "warning");
    }
  });

  it("isolates workflow graph saves and rollbacks by scopeKey so a stale project reply never overwrites or re-loads the active department tab", async () => {
    const projectId = ProjectId.make("proj-scope-race");
    const projectDocV1: WorkflowGraphDocument = {
      scope: "project",
      projectId,
      departmentId: null,
      name: "Project Pipeline",
      nodes: [
        {
          id: "proj-node-1",
          label: "Project PM",
          roleKind: "coordinator",
          threadId: null,
          driverKind: "antigravity",
          model: "gemini-4-neon",
          effort: "high",
          serviceTier: null,
          freshContext: false,
          condition: null,
          position: { x: 0, y: 0 },
        },
      ],
      edges: [],
      escalationPolicy: "hybrid",
      version: 2,
      updatedAt: "2026-12-15T01:00:00.000Z",
      contentHash: "hash-proj-v2",
      history: [
        {
          version: 1,
          updatedAt: "2026-12-15T00:00:00.000Z",
          contentHash: "hash-proj-v1",
          name: "Project Pipeline",
          nodes: [
            {
              id: "proj-node-old",
              label: "Old Project Node",
              roleKind: "coordinator",
              threadId: null,
              driverKind: "antigravity",
              model: "gemini-4-neon",
              effort: "high",
              serviceTier: null,
              freshContext: false,
              condition: null,
              position: { x: 0, y: 0 },
            },
          ],
          edges: [],
          escalationPolicy: "hybrid",
        },
      ],
    };
    const deptDoc: WorkflowGraphDocument = {
      scope: "department",
      projectId,
      departmentId: "dept-rd",
      name: "R&D Department Pipeline",
      nodes: [
        {
          id: "dept-node-be",
          label: "R&D Backend Node",
          roleKind: "implementer",
          threadId: null,
          driverKind: "codex",
          model: "gpt-6.2-sol",
          effort: "high",
          serviceTier: "default",
          freshContext: false,
          condition: null,
          position: { x: 0, y: 0 },
        },
      ],
      edges: [],
      escalationPolicy: "hybrid",
      version: 1,
      updatedAt: "2026-12-15T02:00:00.000Z",
      contentHash: "hash-dept-v1",
      history: [],
    };

    let resolveProjectRollback!: (doc: WorkflowGraphDocument | null) => void;
    const transport: ScopedWorkflowGraphTransport = {
      getGraph: async (target) => ({
        ok: true,
        writable: true,
        exists: true,
        document: target.scope === "project" ? projectDocV1 : deptDoc,
      }),
      saveGraph: async () => null,
      rollbackGraph: () =>
        new Promise((resolve) => {
          resolveProjectRollback = resolve;
        }),
    };

    function ScopedBoardHarness() {
      const [target, setTarget] = useState<ScopedWorkflowGraphTarget>({
        environmentId: ENV_ID,
        projectId,
        scope: "project",
        departmentId: null,
      });
      const scopedGraph = useScopedWorkflowGraphController({ target, transport });
      return (
        <DepartmentWorkflowBoardDialog
          open
          onOpenChange={() => undefined}
          title={target.scope === "project" ? "Project Pipeline" : "R&D Department"}
          room={null}
          fallbackMembers={[]}
          threadShellByKey={new Map()}
          providersByEnvironment={makeProviders(true)}
          scopeTabs={[
            {
              id: "scope:project",
              scope: "project",
              departmentId: null,
              label: "Project workflow",
            },
            { id: "scope:dept", scope: "department", departmentId: "dept-rd", label: "R&D" },
          ]}
          activeScopeTabId={target.scope === "project" ? "scope:project" : "scope:dept"}
          onSelectScopeTab={(tab) => {
            setTarget({
              environmentId: ENV_ID,
              projectId,
              scope: tab.scope,
              departmentId: tab.departmentId,
            });
          }}
          serverWorkflowGraph={scopedGraph.document}
          serverWorkflowGraphLoading={scopedGraph.loading}
          serverWorkflowGraphWritable={scopedGraph.writable}
          canOperate
          onSaveServerWorkflowGraph={scopedGraph.save}
          onRollbackServerWorkflowGraph={scopedGraph.rollback}
        />
      );
    }

    await using screen = await render(<ScopedBoardHarness />);

    // 1. Expand fixed workflow and wait for project graph to load.
    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
    await expect.element(screen.getByTestId("server-workflow-node-proj-node-1")).toBeVisible();

    // 2. Trigger a slow project rollback, then immediately switch to R&D department tab while pending.
    await userEvent.click(screen.getByTestId("board-version-rollback-select"));
    await userEvent.click(screen.getByTestId("board-version-option-1"));
    await userEvent.click(screen.getByTestId("board-scope-tab-department-dept-rd"));

    // 3. Department graph loads cleanly.
    await expect.element(screen.getByTestId("server-workflow-node-dept-node-be")).toBeVisible();
    expect(screen.getByTestId("workflow-board-loading").query()).toBeNull();

    // 4. Stale project rollback now resolves -> MUST NOT revert R&D tab to loading or overwrite its nodes!
    resolveProjectRollback({
      ...projectDocV1,
      version: 3,
      contentHash: "hash-proj-v3",
      nodes: projectDocV1.history[0]!.nodes,
    });
    await Promise.resolve();
    await Promise.resolve();

    await expect.element(screen.getByTestId("server-workflow-node-dept-node-be")).toBeVisible();
    expect(screen.getByTestId("workflow-board-loading").query()).toBeNull();
    expect(screen.getByTestId("server-workflow-node-proj-node-old").query()).toBeNull();

    // 5. Switch back to Project tab (GET reads v2, while rollback already wrote v3 to project scope) ->
    // MUST stay at newer v3 (never regressed to stale v2!).
    await userEvent.click(screen.getByTestId("board-scope-tab-project"));
    await expect.element(screen.getByTestId("server-workflow-node-proj-node-old")).toBeVisible();

    // 6. Start another slow project rollback (v3 -> v4), switch Dept -> Project so a fresh GET returns v2
    // BEFORE the rollback resolves with v4 -> when rollback resolves with v4, Project MUST update to v4!
    await userEvent.click(screen.getByTestId("board-version-rollback-select"));
    await userEvent.click(screen.getByTestId("board-version-option-1"));
    await userEvent.click(screen.getByTestId("board-scope-tab-department-dept-rd"));
    await expect.element(screen.getByTestId("server-workflow-node-dept-node-be")).toBeVisible();
    await userEvent.click(screen.getByTestId("board-scope-tab-project"));
    await expect.element(screen.getByTestId("server-workflow-node-proj-node-old")).toBeVisible();

    resolveProjectRollback({
      ...projectDocV1,
      version: 4,
      contentHash: "hash-proj-v4",
      nodes: [
        {
          id: "proj-node-v4",
          label: "Project V4 Restored Node",
          roleKind: "coordinator",
          threadId: null,
          driverKind: "antigravity",
          model: "gemini-4-neon",
          effort: "high",
          serviceTier: null,
          freshContext: false,
          condition: null,
          position: { x: 0, y: 0 },
        },
      ],
    });
    await expect.element(screen.getByTestId("server-workflow-node-proj-node-v4")).toBeVisible();
  });

  it("applies strictly newer pre-mutation GET (v4) after rollback or save settles at v3 so the next submission carries v4 expectedHash", async () => {
    const projectId = ProjectId.make("proj-newer-get");
    const makeNode = (
      id: string,
      label: string,
      driverKind: "codex" | "antigravity",
      model: string,
      roleKind: "implementer" | "reviewer",
    ) => ({
      id,
      label,
      roleKind,
      threadId: null,
      driverKind,
      model,
      effort: "high" as const,
      serviceTier: driverKind === "codex" ? ("default" as const) : null,
      freshContext: false,
      condition: null,
      position: { x: 0, y: 0 },
    });

    const baseHistory = [
      {
        version: 1,
        updatedAt: "2026-12-15T00:00:00.000Z",
        contentHash: "hash-v1",
        name: "Project Pipeline",
        nodes: [makeNode("n-v1", "V1 Node", "antigravity", "gemini-4-neon", "implementer")],
        edges: [],
        escalationPolicy: "hybrid" as const,
      },
    ];
    const v2Doc: WorkflowGraphDocument = {
      scope: "project",
      projectId,
      departmentId: null,
      name: "Project Pipeline",
      nodes: [
        makeNode("n-dev", "Dev", "codex", "gpt-6.2-sol", "implementer"),
        makeNode("n-qa", "QA", "codex", "gpt-6.2-sol", "reviewer"),
      ],
      edges: [{ id: "e1", source: "n-dev", target: "n-qa", kind: "handoff" }],
      escalationPolicy: "hybrid",
      version: 2,
      updatedAt: "2026-12-15T01:00:00.000Z",
      contentHash: "hash-v2",
      history: baseHistory,
    };
    const v3Doc: WorkflowGraphDocument = {
      ...v2Doc,
      version: 3,
      contentHash: "hash-v3",
      nodes: [makeNode("n-v3", "V3 Node", "antigravity", "gemini-4-neon", "implementer")],
      edges: [],
    };
    const v4Doc: WorkflowGraphDocument = {
      ...v2Doc,
      version: 4,
      contentHash: "hash-v4",
      nodes: [
        makeNode(
          "n-v4",
          "V4 Concurrent External Node",
          "antigravity",
          "gemini-4-neon",
          "implementer",
        ),
      ],
      edges: [],
    };
    const deptDoc: WorkflowGraphDocument = {
      scope: "department",
      projectId,
      departmentId: "dept-rd",
      name: "R&D",
      nodes: [makeNode("n-dept", "Dept Node", "codex", "gpt-6.2-sol", "implementer")],
      edges: [],
      escalationPolicy: "hybrid",
      version: 1,
      updatedAt: "2026-12-15T01:00:00.000Z",
      contentHash: "hash-dept-v1",
      history: [],
    };

    for (const mode of ["rollback", "save"] as const) {
      let projectGetCount = 0;
      const deferred: {
        resolveHeldProjectGet?: (doc: WorkflowGraphDocument) => void;
        resolvePendingMutation?: (doc: WorkflowGraphDocument | null) => void;
      } = {};
      const recordedRollbackHashes: Array<string | null> = [];

      const transport: ScopedWorkflowGraphTransport = {
        getGraph: (target) => {
          if (target.scope === "department") {
            return Promise.resolve({ ok: true, writable: true, exists: true, document: deptDoc });
          }
          projectGetCount += 1;
          if (projectGetCount === 1) {
            return Promise.resolve({ ok: true, writable: true, exists: true, document: v2Doc });
          }
          return new Promise((resolve) => {
            deferred.resolveHeldProjectGet = (doc) =>
              resolve({ ok: true, writable: true, exists: true, document: doc });
          });
        },
        saveGraph: () =>
          new Promise((resolve) => {
            deferred.resolvePendingMutation = resolve;
          }),
        rollbackGraph: (_target, _version, expectedHash) => {
          recordedRollbackHashes.push(expectedHash);
          if (recordedRollbackHashes.length === 1 && mode === "rollback") {
            return new Promise((resolve) => {
              deferred.resolvePendingMutation = resolve;
            });
          }
          return Promise.resolve(v4Doc);
        },
      };

      function ScopedNewerGetHarness() {
        const [target, setTarget] = useState<ScopedWorkflowGraphTarget>({
          environmentId: ENV_ID,
          projectId,
          scope: "project",
          departmentId: null,
        });
        const scopedGraph = useScopedWorkflowGraphController({ target, transport });
        return (
          <DepartmentWorkflowBoardDialog
            open
            onOpenChange={() => undefined}
            title={target.scope === "project" ? "Project Pipeline" : "R&D"}
            room={null}
            fallbackMembers={[]}
            threadShellByKey={new Map()}
            providersByEnvironment={makeProviders(true)}
            scopeTabs={[
              {
                id: "scope:project",
                scope: "project",
                departmentId: null,
                label: "Project workflow",
              },
              { id: "scope:dept", scope: "department", departmentId: "dept-rd", label: "R&D" },
            ]}
            activeScopeTabId={target.scope === "project" ? "scope:project" : "scope:dept"}
            onSelectScopeTab={(tab) => {
              setTarget({
                environmentId: ENV_ID,
                projectId,
                scope: tab.scope,
                departmentId: tab.departmentId,
              });
            }}
            serverWorkflowGraph={scopedGraph.document}
            serverWorkflowGraphLoading={scopedGraph.loading}
            serverWorkflowGraphWritable={scopedGraph.writable}
            canOperate
            onSaveServerWorkflowGraph={scopedGraph.save}
            onRollbackServerWorkflowGraph={scopedGraph.rollback}
          />
        );
      }

      await using screen = await render(<ScopedNewerGetHarness />);
      await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
      await expect.element(screen.getByTestId("server-workflow-node-n-dev")).toBeVisible();

      if (mode === "rollback") {
        await userEvent.click(screen.getByTestId("board-version-rollback-select"));
        await userEvent.click(screen.getByTestId("board-version-option-1"));
      } else {
        await userEvent.click(screen.getByTestId("fix-server-cross-model-n-qa"));
      }

      // Switch Dept -> back to Project so a fresh GET is in-flight BEFORE the mutation resolves.
      await userEvent.click(screen.getByTestId("board-scope-tab-department-dept-rd"));
      await expect.element(screen.getByTestId("server-workflow-node-n-dept")).toBeVisible();
      await userEvent.click(screen.getByTestId("board-scope-tab-project"));

      // Mutation resolves first at v3.
      deferred.resolvePendingMutation?.(v3Doc);
      await expect.element(screen.getByTestId("server-workflow-node-n-v3")).toBeVisible();

      // Now the pre-mutation GET resolves with strictly newer v4 committed by another client.
      deferred.resolveHeldProjectGet?.(v4Doc);
      await expect.element(screen.getByTestId("server-workflow-node-n-v4")).toBeVisible();

      // Next rollback submission MUST carry hash-v4 (not stale hash-v3).
      await userEvent.click(screen.getByTestId("board-version-rollback-select"));
      await userEvent.click(screen.getByTestId("board-version-option-1"));
      expect(recordedRollbackHashes.at(-1)).toBe("hash-v4");
    }
  });

  it("guards collapsing the workflow pipeline and switching scope tabs when unsaved graph or escalation policy edits exist", async () => {
    const projectId = ProjectId.make("proj-unsaved-collapse");
    const projectGraph: WorkflowGraphDocument = {
      scope: "project",
      projectId,
      departmentId: null,
      name: "Project Pipeline",
      nodes: [
        {
          id: "n-dev",
          label: "Dev",
          roleKind: "implementer",
          threadId: DEV_THREAD_ID,
          driverKind: "codex",
          model: "gpt-6.2-sol",
          effort: "high",
          serviceTier: "default",
          freshContext: false,
          condition: null,
          position: { x: 0, y: 0 },
        },
      ],
      edges: [],
      escalationPolicy: "hybrid",
      version: 1,
      updatedAt: "2026-12-16T00:00:00.000Z",
      contentHash: "hash-proj-v1",
      history: [],
    };
    const deptGraph: WorkflowGraphDocument = {
      scope: "department",
      projectId,
      departmentId: "dept-rd",
      name: "R&D Pipeline",
      nodes: [
        {
          id: "n-dept",
          label: "R&D Dev",
          roleKind: "implementer",
          threadId: null,
          driverKind: "codex",
          model: "gpt-6.2-sol",
          effort: "high",
          serviceTier: "default",
          freshContext: false,
          condition: null,
          position: { x: 0, y: 0 },
        },
      ],
      edges: [],
      escalationPolicy: "hybrid",
      version: 1,
      updatedAt: "2026-12-16T00:00:00.000Z",
      contentHash: "hash-dept-v1",
      history: [],
    };

    const onSaveServerWorkflowGraph = vi.fn().mockImplementation(async (input) => ({
      ...projectGraph,
      nodes: input.nodes,
      edges: input.edges,
      escalationPolicy: input.escalationPolicy,
      version: 2,
      contentHash: "hash-proj-v2",
    }));

    function UnsavedGuardHarness() {
      const [activeScope, setActiveScope] = useState<"project" | "department">("project");
      const [currentProjGraph, setCurrentProjGraph] = useState(projectGraph);
      return (
        <DepartmentWorkflowBoardDialog
          open
          onOpenChange={() => undefined}
          title={activeScope === "project" ? "Project" : "R&D"}
          room={null}
          fallbackMembers={[]}
          threadShellByKey={new Map()}
          providersByEnvironment={makeProviders(true)}
          scopeTabs={[
            { id: "scope:project", scope: "project", departmentId: null, label: "Project" },
            { id: "scope:dept:rd", scope: "department", departmentId: "dept-rd", label: "R&D" },
          ]}
          activeScopeTabId={activeScope === "project" ? "scope:project" : "scope:dept:rd"}
          onSelectScopeTab={(tab) => setActiveScope(tab.scope)}
          serverWorkflowGraph={activeScope === "project" ? currentProjGraph : deptGraph}
          serverWorkflowGraphWritable
          canOperate
          onSaveServerWorkflowGraph={async (input) => {
            const saved = await onSaveServerWorkflowGraph(input);
            if (saved && activeScope === "project") {
              setCurrentProjGraph(saved);
            }
            return saved;
          }}
        />
      );
    }

    await using screen = await render(<UnsavedGuardHarness />);

    // Expand workflow canvas and update escalation policy -> marks draft dirty and persists on save.
    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
    await expect.element(screen.getByTestId("workflow-board-server-graph")).toBeVisible();
    await userEvent.click(screen.getByTestId("board-escalation-policy-select"));
    await userEvent.click(screen.getByRole("option", { name: "Auto rescue" }));
    await expect.element(screen.getByTestId("canvas-dirty-badge")).toBeVisible();

    // Collapsing while escalation policy is unsaved triggers unsaved-leave guard.
    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
    await expect.element(screen.getByTestId("board-unsaved-leave-banner")).toBeVisible();
    await userEvent.click(screen.getByTestId("board-unsaved-leave-cancel"));
    expect(screen.getByTestId("board-unsaved-leave-banner").query()).toBeNull();
    await expect.element(screen.getByTestId("workflow-board-server-graph")).toBeVisible();

    // Saving persists updated escalationPolicy and clears dirty state.
    await userEvent.click(screen.getByTestId("canvas-save-draft"));
    expect(onSaveServerWorkflowGraph).toHaveBeenCalledWith(
      expect.objectContaining({ escalationPolicy: "auto", expectedHash: "hash-proj-v1" }),
    );
    expect(screen.getByTestId("canvas-dirty-badge").query()).toBeNull();

    // Add an unsaved stage -> switching scope tab triggers unsaved guard; confirm discards & switches.
    await userEvent.click(screen.getByTestId("canvas-add-node"));
    await expect.element(screen.getByTestId("server-workflow-node-node-stage-2")).toBeVisible();
    await userEvent.click(screen.getByTestId("board-scope-tab-department-dept-rd"));
    await expect.element(screen.getByTestId("board-unsaved-leave-banner")).toBeVisible();
    // Still on project until user confirms.
    await expect.element(screen.getByTestId("server-workflow-node-node-stage-2")).toBeVisible();

    await userEvent.click(screen.getByTestId("board-unsaved-leave-confirm"));
    expect(screen.getByTestId("board-unsaved-leave-banner").query()).toBeNull();
    await expect.element(screen.getByTestId("server-workflow-node-n-dept")).toBeVisible();

    // Add an unsaved stage on Dept -> clicking collapse & confirming discards draft and returns to team view.
    await userEvent.click(screen.getByTestId("canvas-add-node"));
    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
    await expect.element(screen.getByTestId("board-unsaved-leave-banner")).toBeVisible();
    await userEvent.click(screen.getByTestId("board-unsaved-leave-confirm"));
    await expect.element(screen.getByTestId("board-team-health-section")).toBeVisible();
    expect(screen.getByTestId("workflow-board-pipeline").query()).toBeNull();
  });

  it("edits escalation policy purely in server graph draft without calling onUpdateWorkflowConfig on discard", async () => {
    const room = makeRoom();
    const serverWorkflowGraph: WorkflowGraphDocument = {
      scope: "department",
      projectId: ProjectId.make("proj-policy-draft"),
      departmentId: "dept-rd",
      name: "Server Graph Pipeline",
      nodes: [
        {
          id: "n-dev",
          label: "Dev",
          roleKind: "implementer",
          threadId: DEV_THREAD_ID,
          driverKind: "codex",
          model: "gpt-6.2-sol",
          effort: "high",
          serviceTier: "default",
          freshContext: false,
          condition: null,
          position: { x: 0, y: 0 },
        },
      ],
      edges: [],
      escalationPolicy: "hybrid",
      version: 1,
      updatedAt: "2026-12-18T00:00:00.000Z",
      contentHash: "hash-policy-v1",
      history: [],
    };
    const onSaveServerWorkflowGraph = vi.fn();
    const onUpdateWorkflowConfig = vi.fn();

    await using screen = await render(
      <DepartmentWorkflowBoardDialog
        open
        onOpenChange={() => undefined}
        title="Engineering"
        room={room}
        threadShellByKey={new Map()}
        providersByEnvironment={makeProviders(true)}
        serverWorkflowGraph={serverWorkflowGraph}
        serverWorkflowGraphWritable
        canOperate
        onSaveServerWorkflowGraph={onSaveServerWorkflowGraph}
        onUpdateWorkflowConfig={onUpdateWorkflowConfig}
      />,
    );

    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
    await expect.element(screen.getByTestId("workflow-board-server-graph")).toBeVisible();

    // Change escalation policy in server graph mode -> only marks server graph draft dirty.
    await userEvent.click(screen.getByTestId("board-escalation-policy-select"));
    await userEvent.click(screen.getByRole("option", { name: "Auto rescue" }));
    await expect.element(screen.getByTestId("canvas-dirty-badge")).toBeVisible();
    expect(onUpdateWorkflowConfig).not.toHaveBeenCalled();

    // Discard draft -> reverts policy cleanly with zero room or server writes.
    await userEvent.click(screen.getByTestId("canvas-discard-draft"));
    expect(screen.getByTestId("canvas-dirty-badge").query()).toBeNull();
    await expect
      .element(screen.getByTestId("board-escalation-policy-select"))
      .toHaveTextContent("Hybrid (auto Tier-1 + ask)");
    expect(onUpdateWorkflowConfig).not.toHaveBeenCalled();
    expect(onSaveServerWorkflowGraph).not.toHaveBeenCalled();
  });

  it("disables escalation policy selector when server workflow graph is read-only even if room workflow and canOperate are present", async () => {
    const room = makeRoom();
    const serverWorkflowGraph: WorkflowGraphDocument = {
      scope: "department",
      projectId: ProjectId.make("proj-policy-ro"),
      departmentId: "dept-rd",
      name: "Read-only Server Graph",
      nodes: [
        {
          id: "n-dev",
          label: "Dev",
          roleKind: "implementer",
          threadId: DEV_THREAD_ID,
          driverKind: "codex",
          model: "gpt-6.2-sol",
          effort: "high",
          serviceTier: "default",
          freshContext: false,
          condition: null,
          position: { x: 0, y: 0 },
        },
      ],
      edges: [],
      escalationPolicy: "hybrid",
      version: 1,
      updatedAt: "2026-12-18T00:00:00.000Z",
      contentHash: "hash-ro-v1",
      history: [],
    };
    const onSaveServerWorkflowGraph = vi.fn();
    const onUpdateWorkflowConfig = vi.fn();

    await using screen = await render(
      <DepartmentWorkflowBoardDialog
        open
        onOpenChange={() => undefined}
        title="Engineering"
        room={room}
        threadShellByKey={new Map()}
        providersByEnvironment={makeProviders(true)}
        serverWorkflowGraph={serverWorkflowGraph}
        serverWorkflowGraphWritable={false}
        canOperate
        onSaveServerWorkflowGraph={onSaveServerWorkflowGraph}
        onUpdateWorkflowConfig={onUpdateWorkflowConfig}
      />,
    );

    await userEvent.click(screen.getByTestId("board-toggle-workflow-pipeline"));
    await expect.element(screen.getByTestId("workflow-board-server-graph")).toBeVisible();
    await expect.element(screen.getByTestId("board-escalation-policy-select")).toBeDisabled();
    expect(onUpdateWorkflowConfig).not.toHaveBeenCalled();
    expect(onSaveServerWorkflowGraph).not.toHaveBeenCalled();
  });
});
