import {
  EnvironmentId,
  evaluateWorkflowCrossModelConflicts,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { describe, expect, it } from "vite-plus/test";

import type { RoomDeliveryRecord, RoomMember, RoomMemberLiveInfo } from "~/state/rooms/types";
import type { RoomWorkflowDefinition, RoomWorkflowRunState } from "~/state/rooms/workflowEngine";
import {
  applyCrossModelConflictFix,
  classifyMemberWorkflowRole,
  describeModelConfig,
  describeNodeBackupRoute,
  detectCrossModelReviewConflicts,
  diagnoseWorkflowHandoffIssue,
  evaluateMemberContextHealth,
  generateWorkflowGraphDraft,
  isProjectWorkflowBoardMember,
  parseModelFamily,
  recommendCrossModelReviewSpec,
  resolveNodeSelectableModels,
  resolveWorkflowBoardOwner,
  resolveWorkflowGraphEnvironmentId,
} from "./departmentWorkflowBoard.logic";

const ENV = EnvironmentId.make("env-1");

it("uses only non-archived standing threads in the target project and environment", () => {
  const project = { environmentId: ENV, id: ProjectId.make("team-project") };
  const threadId = ThreadId.make("standing");
  const shell = {
    environmentId: ENV,
    projectId: project.id,
    archivedAt: null,
    deletedAt: null,
    delegatedFrom: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
  };
  expect(isProjectWorkflowBoardMember(shell, project)).toBe(true);
  expect(
    isProjectWorkflowBoardMember(
      { ...shell, lineage: { ...shell.lineage, workflowStep: true } },
      project,
    ),
  ).toBe(false);
  expect(
    isProjectWorkflowBoardMember(
      {
        ...shell,
        lineage: { ...shell.lineage, parentThreadId: threadId, relationshipToParent: "subagent" },
      },
      project,
    ),
  ).toBe(false);
  expect(
    isProjectWorkflowBoardMember(
      {
        ...shell,
        lineage: { ...shell.lineage, relationshipToParent: "subagent" },
      },
      project,
    ),
  ).toBe(false);
  expect(
    isProjectWorkflowBoardMember(
      {
        ...shell,
        delegatedFrom: { environmentId: ENV, threadId, title: "Parent" },
      },
      project,
    ),
  ).toBe(false);
  expect(
    isProjectWorkflowBoardMember(
      {
        ...shell,
        lineage: { ...shell.lineage, parentThreadId: threadId, relationshipToParent: "fork" },
      },
      project,
    ),
  ).toBe(false);
  expect(
    isProjectWorkflowBoardMember({ ...shell, archivedAt: "2026-12-16T00:00:00Z" }, project),
  ).toBe(false);
  expect(
    isProjectWorkflowBoardMember({ ...shell, deletedAt: "2026-12-16T00:00:00Z" }, project),
  ).toBe(false);
  expect(
    isProjectWorkflowBoardMember({ ...shell, environmentId: EnvironmentId.make("other") }, project),
  ).toBe(false);
  expect(
    isProjectWorkflowBoardMember({ ...shell, projectId: ProjectId.make("other") }, project),
  ).toBe(false);
});

function makeMember(key: string, alias: string): RoomMember {
  return {
    key,
    ref: { environmentId: ENV, threadId: ThreadId.make(`t-${key}`) },
    alias,
    fallbackTitle: alias,
    accent: "blue",
    joinedAt: "2026-12-15T00:00:00.000Z",
  };
}

function makeWorkflow(overrides: Partial<RoomWorkflowDefinition> = {}): RoomWorkflowDefinition {
  return {
    id: "wf-eng",
    name: "Engineering Pipeline",
    budgetTier: "balanced",
    escalationPolicy: "hybrid",
    nodes: [
      { id: "n-dev", kind: "handoff", label: "Implementation", memberKeys: ["dev"] },
      {
        id: "n-qa",
        kind: "review",
        label: "QA Review",
        memberKeys: ["qa"],
        rejectTargetMemberKey: "dev",
        maxRejectRounds: 3,
      },
      { id: "n-gate", kind: "human_gate", label: "Owner Sign-off", memberKeys: ["pm"] },
    ],
    ...overrides,
  };
}

function makeRun(overrides: Partial<RoomWorkflowRunState> = {}): RoomWorkflowRunState {
  const wf = makeWorkflow();
  return {
    workflowId: wf.id,
    workflowName: wf.name,
    escalationPolicy: "hybrid",
    status: "running",
    currentNodeIndex: 1,
    nodes: wf.nodes,
    originalPrompt: "Build workflow board",
    rejectRoundsByNode: {},
    tier1EscalatedNodes: [],
    outputsByNodeId: { "n-dev": "Implemented logic" },
    escalationBrief: null,
    events: [
      { id: "e-1", kind: "handoff", detail: "Handoff to QA", at: "2026-12-15T00:00:00.000Z" },
    ],
    ...overrides,
  };
}

function makeDelivery(overrides: Partial<RoomDeliveryRecord> = {}): RoomDeliveryRecord {
  return {
    memberKey: "qa",
    ref: { environmentId: ENV, threadId: ThreadId.make("t-qa") },
    alias: "QA",
    commandId: "cmd-1",
    messageId: "msg-1",
    workflowStepTag: "wf:review:1:1",
    status: "running",
    updatedAt: "2026-12-15T00:00:00.000Z",
    ...overrides,
  };
}

describe("departmentWorkflowBoard.logic", () => {
  it("accurately separates gemini and claude models under antigravity and classifies codex models", () => {
    expect(parseModelFamily({ driverKind: "antigravity", model: "gemini-4-neon" })).toBe("gemini");
    expect(
      parseModelFamily({ driverKind: "antigravity", model: "gemini-pro-orchestrator-neon" }),
    ).toBe("gemini");
    expect(parseModelFamily({ driverKind: "antigravity", model: "claude-opus-5-5" })).toBe(
      "claude",
    );
    expect(parseModelFamily({ driverKind: "antigravity", model: "claude-sonnet-5-5" })).toBe(
      "claude",
    );
    expect(parseModelFamily({ driverKind: "codex", model: "gpt-6.2-sol" })).toBe("codex");
    expect(parseModelFamily({ driverKind: "codex", model: "gpt-6.3-astra" })).toBe("codex");
    expect(parseModelFamily({ driverKind: "antigravity", model: "" })).toBe("other");
  });

  it("extracts display name, effort, and service tier from ModelSelection and SquadModelSpec", () => {
    const codex = describeModelConfig({
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6.2-sol",
        options: [
          { id: "reasoningEffort", value: "xhigh" },
          { id: "serviceTier", value: "default" },
        ],
      },
      driverKind: "codex",
      modelLabel: "GPT-6.2-Sol",
    });
    expect(codex).toMatchObject({
      family: "codex",
      displayName: "GPT-6.2-Sol",
      effort: "xhigh",
      serviceTierLabel: "Standard",
    });

    const neon = describeModelConfig({
      modelSelection: {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: "high" }],
      },
      driverKind: "antigravity",
    });
    expect(neon).toMatchObject({
      family: "gemini",
      effort: "high",
      serviceTierLabel: null,
    });

    const raceDesc = describeNodeBackupRoute({
      id: "n-race",
      kind: "race",
      label: "Race",
      memberKeys: ["pm", "dev"],
      raceModels: [
        {
          driverKind: "codex",
          model: "gpt-6.2-sol",
          displayName: "GPT-6.2-Sol (high)",
          effort: "high",
          serviceTier: "default",
        },
        {
          driverKind: "antigravity",
          model: "gemini-4-neon",
          displayName: "Gemini 4 Neon (high)",
          effort: "high",
        },
      ],
    });
    expect(raceDesc).toContain("GPT-6.2-Sol (high)");
    expect(raceDesc).toContain("Gemini 4 Neon (high)");
  });

  it("detects same-family worker/reviewer conflicts and produces boss-approved cross-model recommendations", () => {
    const members = [makeMember("dev", "Dev"), makeMember("qa", "QA"), makeMember("pm", "PM")];
    const wf = makeWorkflow();

    // Codex Dev + Codex QA -> conflict, recommends Gemini 4 Neon (high) + Opus escalation note.
    const codexConflict = detectCrossModelReviewConflicts({
      workflow: wf,
      members,
      memberModelByKey: new Map([
        [
          "dev",
          describeModelConfig({
            driverKind: "codex",
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-6.2-sol",
            },
          }),
        ],
        [
          "qa",
          describeModelConfig({
            driverKind: "codex",
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-6.2-sol",
            },
          }),
        ],
      ]),
    });
    expect(codexConflict).toHaveLength(1);
    expect(codexConflict[0]).toMatchObject({
      nodeId: "n-qa",
      workerAlias: "Dev",
      reviewerAlias: "QA",
      workerFamily: "codex",
      reviewerFamily: "codex",
      recommendedSpec: {
        driverKind: "antigravity",
        model: "gemini-4-neon",
        effort: "high",
      },
    });
    expect(codexConflict[0]?.recommendationSummary).toContain("Claude Opus 5.5");

    // Antigravity Claude Dev + Antigravity Gemini QA -> heterogeneous, NO conflict!
    const agHeterogeneous = detectCrossModelReviewConflicts({
      workflow: wf,
      members,
      memberModelByKey: new Map([
        [
          "dev",
          describeModelConfig({
            driverKind: "antigravity",
            modelSelection: {
              instanceId: ProviderInstanceId.make("antigravity"),
              model: "claude-sonnet-5-5",
            },
          }),
        ],
        [
          "qa",
          describeModelConfig({
            driverKind: "antigravity",
            modelSelection: {
              instanceId: ProviderInstanceId.make("antigravity"),
              model: "gemini-4-neon",
            },
          }),
        ],
      ]),
    });
    expect(agHeterogeneous).toEqual([]);

    // Gemini Dev + Gemini QA -> conflict, recommends Codex gpt-6.2-sol (high, Standard).
    const geminiRec = recommendCrossModelReviewSpec("gemini");
    expect(geminiRec.spec).toMatchObject({
      driverKind: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
      serviceTier: "default",
    });
  });

  it("diagnoses failed, paused, waiting_escalation, delivery_failed, and broken_chain handoff issues", () => {
    expect(
      diagnoseWorkflowHandoffIssue({
        run: makeRun({ status: "failed" }),
        deliveries: [makeDelivery({ status: "failed" })],
      }),
    ).toMatchObject({
      kind: "failed",
      canRetryCurrentStep: true,
      failedAliases: ["QA"],
    });

    expect(
      diagnoseWorkflowHandoffIssue({
        run: makeRun({ status: "paused" }),
      }),
    ).toMatchObject({
      kind: "paused",
      canRetryCurrentStep: true,
    });

    expect(
      diagnoseWorkflowHandoffIssue({
        run: makeRun({ status: "waiting_escalation" }),
      }),
    ).toMatchObject({
      kind: "waiting_escalation",
      canRetryCurrentStep: true,
    });

    expect(
      diagnoseWorkflowHandoffIssue({
        run: makeRun({ status: "running" }),
        deliveries: [makeDelivery({ status: "failed" })],
      }),
    ).toMatchObject({
      kind: "delivery_failed",
      canRetryCurrentStep: true,
      failedAliases: ["QA"],
    });

    // Running workflow with queued/running delivery but member thread is idle (e.g. after server restart).
    const idlePhases = new Map<string, RoomMemberLiveInfo["phase"]>([["qa", "idle"]]);
    expect(
      diagnoseWorkflowHandoffIssue({
        run: makeRun({ status: "running" }),
        deliveries: [makeDelivery({ status: "running" })],
        memberPhaseByKey: idlePhases,
      }),
    ).toMatchObject({
      kind: "broken_chain",
      canRetryCurrentStep: true,
    });

    // Healthy running delivery with active thread phase -> null.
    const activePhases = new Map<string, RoomMemberLiveInfo["phase"]>([["qa", "running"]]);
    expect(
      diagnoseWorkflowHandoffIssue({
        run: makeRun({ status: "running" }),
        deliveries: [makeDelivery({ status: "running" })],
        memberPhaseByKey: activePhases,
      }),
    ).toBeNull();
  });

  it("computes context auto-lighten health levels and percentages accurately", () => {
    expect(evaluateMemberContextHealth(900, 3000)).toEqual({
      itemCount: 900,
      threshold: 3000,
      percent: 30,
      level: "healthy",
    });
    expect(evaluateMemberContextHealth(2400, 3000)).toEqual({
      itemCount: 2400,
      threshold: 3000,
      percent: 80,
      level: "approaching",
    });
    expect(evaluateMemberContextHealth(3500, 3000)).toEqual({
      itemCount: 3500,
      threshold: 3000,
      percent: 100,
      level: "lighten_recommended",
    });
  });

  it("classifies Chinese & English role names and generates cross-model drafts from legacy members", () => {
    expect(classifyMemberWorkflowRole("Acme项目经理").roleKind).toBe("coordinator");
    expect(classifyMemberWorkflowRole("产品经理").roleKind).toBe("coordinator");
    expect(classifyMemberWorkflowRole("小程序前端开发").roleKind).toBe("implementer");
    expect(classifyMemberWorkflowRole("后端工程师").roleKind).toBe("implementer");
    expect(classifyMemberWorkflowRole("质检测试官").roleKind).toBe("reviewer");
    expect(classifyMemberWorkflowRole("发布运维").roleKind).toBe("specialist");

    const members = [
      makeMember("pm", "项目经理"),
      makeMember("be", "后端开发"),
      makeMember("fe", "小程序前端"),
      makeMember("qa", "质检测试"),
      makeMember("ops", "运维发布"),
    ];
    const shells = new Map<string, EnvironmentThreadShell>([
      [
        "be",
        {
          id: ThreadId.make("t-be"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.2-sol",
          },
        } as unknown as EnvironmentThreadShell,
      ],
      [
        "qa",
        {
          id: ThreadId.make("t-qa"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.2-sol",
          },
        } as unknown as EnvironmentThreadShell,
      ],
    ]);

    const autoDraft = generateWorkflowGraphDraft({
      templateId: "auto_members",
      scopeTitle: "Acme · 研发部",
      members,
      threadShellByKey: shells,
    });
    expect(autoDraft.nodes).toHaveLength(5);
    const reviewerNode = autoDraft.nodes.find((node) => node.roleKind === "reviewer");
    // Reviewer automatically paired to Antigravity / Neon to break Codex->Codex same-family conflict.
    expect(reviewerNode?.driverKind).toBe("antigravity");
    expect(reviewerNode?.model).toBe("gemini-4-neon");
    expect(autoDraft.edges.some((edge) => edge.kind === "parallel")).toBe(true);
    expect(autoDraft.edges.some((edge) => edge.kind === "review_reject")).toBe(true);
    expect(evaluateWorkflowCrossModelConflicts(autoDraft.nodes, autoDraft.edges)).toEqual([]);

    // Explicit same-family graph conflict can be fixed with applyCrossModelConflictFix.
    const conflictingNodes = autoDraft.nodes.map((node) =>
      node.roleKind === "reviewer" ? { ...node, driverKind: "codex", model: "gpt-6.2-sol" } : node,
    );
    const conflicts = evaluateWorkflowCrossModelConflicts(conflictingNodes, autoDraft.edges);
    expect(conflicts.length).toBeGreaterThan(0);
    const fixedNodes = applyCrossModelConflictFix(conflictingNodes, conflicts[0]!);
    expect(evaluateWorkflowCrossModelConflicts(fixedNodes, autoDraft.edges)).toEqual([]);
  });

  it("resolves co-sourced workflow board owner from department projectKey and never lets a foreign first member hijack project or mix env/project", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const projA = ProjectId.make("proj-a");
    const projB = ProjectId.make("proj-b");
    const projectGroups = [
      { environmentId: envA, id: projA, projectKey: "key-proj-a" },
      { environmentId: envB, id: projB, projectKey: "key-proj-b" },
    ];

    expect(
      resolveWorkflowBoardOwner({
        department: { projectKey: "key-proj-b" },
        departmentShells: [{ environmentId: envB, projectId: projB }],
        roomMemberShells: [{ environmentId: envA, projectId: projA }],
        projectGroups,
      }),
    ).toEqual({ environmentId: envB, projectId: projB, projectKey: "key-proj-b" });

    const sameEnvGroups = [
      { environmentId: envA, id: projA, projectKey: "key-same-a" },
      { environmentId: envA, id: projB, projectKey: "key-same-b" },
    ];
    expect(
      resolveWorkflowBoardOwner({
        department: { projectKey: "key-same-b" },
        departmentShells: [],
        roomMemberShells: [{ environmentId: envA, projectId: projA }],
        projectGroups: sameEnvGroups,
      }),
    ).toEqual({ environmentId: envA, projectId: projB, projectKey: "key-same-b" });

    expect(
      resolveWorkflowBoardOwner({
        department: { projectKey: "key-unknown" },
        departmentShells: [],
        roomMemberShells: [{ environmentId: envA, projectId: projA }],
        projectGroups,
      }),
    ).toBeNull();

    expect(
      resolveWorkflowBoardOwner({
        department: null,
        roomMemberShells: [
          { environmentId: envA, projectId: projA },
          { environmentId: envB, projectId: projB },
        ],
        projectGroups,
      }),
    ).toBeNull();

    expect(
      resolveWorkflowBoardOwner({
        department: null,
        roomMemberShells: [{ environmentId: envB, projectId: projB }],
        projectGroups,
      }),
    ).toEqual({ environmentId: envB, projectId: projB, projectKey: "key-proj-b" });

    // Grouping switch separate -> repository: department stores old physicalProjectKey while group uses repo key
    const groupedAfterSwitch = [
      {
        environmentId: envB,
        id: projB,
        projectKey: "github.com/example/repo-b",
        memberProjects: [
          {
            environmentId: envB,
            id: projB,
            physicalProjectKey: "env-beta:/repo/project-b",
          },
        ],
      },
    ];
    expect(
      resolveWorkflowBoardOwner({
        department: { projectKey: "env-beta:/repo/project-b" },
        departmentShells: [],
        roomMemberShells: [{ environmentId: envA, projectId: projA }],
        projectGroups: groupedAfterSwitch,
      }),
    ).toEqual({
      environmentId: envB,
      projectId: projB,
      projectKey: "github.com/example/repo-b",
    });
  });

  it("scopes inspector selectable models strictly to bound member env or graph owner env without borrowing another env", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const envC = EnvironmentId.make("env-c");
    const providersByEnvironment = new Map([
      [
        envA,
        [
          {
            instanceId: ProviderInstanceId.make("codex"),
            driver: "codex",
            enabled: true,
            installed: true,
            availability: "available",
            status: "ready",
            models: [{ slug: "gpt-6.2-sol", name: "GPT-6.2-Sol", capabilities: null }],
          },
        ] as never,
      ],
      [
        envB,
        [
          {
            instanceId: ProviderInstanceId.make("antigravity"),
            driver: "antigravity",
            enabled: true,
            installed: true,
            availability: "available",
            status: "ready",
            models: [{ slug: "gemini-4-neon", name: "Gemini 4 Neon", capabilities: null }],
          },
        ] as never,
      ],
    ]);
    const memberA: RoomMember = {
      key: "foreignA",
      ref: { environmentId: envA, threadId: ThreadId.make("t-a") },
      alias: "ForeignA",
      fallbackTitle: "Foreign A",
      accent: "amber",
      joinedAt: "2026-12-16T00:00:00.000Z",
    };
    const memberB: RoomMember = {
      key: "deptB",
      ref: { environmentId: envB, threadId: ThreadId.make("t-b") },
      alias: "DeptB",
      fallbackTitle: "Dept B",
      accent: "blue",
      joinedAt: "2026-12-16T00:00:00.000Z",
    };
    const roomMembers = [memberA, memberB];

    const boundBNode = {
      id: "n-b",
      label: "Dept B Dev",
      roleKind: "implementer" as const,
      threadId: memberB.ref.threadId,
      driverKind: "antigravity",
      model: "gemini-4-neon",
      effort: "high",
      serviceTier: null,
      freshContext: false,
      condition: null,
      position: { x: 0, y: 0 },
    };
    const unboundNode = {
      ...boundBNode,
      id: "n-unbound",
      threadId: null,
    };

    // Bound to B with A listed first -> ONLY env B's Neon
    expect(
      resolveNodeSelectableModels({
        node: boundBNode,
        roomMembers,
        graphEnvironmentId: envB,
        providersByEnvironment,
      }).map((o) => o.modelId),
    ).toEqual(["gemini-4-neon"]);

    // Unbound node on graph owned by B -> ONLY env B's Neon
    expect(
      resolveNodeSelectableModels({
        node: unboundNode,
        roomMembers,
        graphEnvironmentId: envB,
        providersByEnvironment,
      }).map((o) => o.modelId),
    ).toEqual(["gemini-4-neon"]);

    // Missing env C -> [] (never borrows A or B)
    expect(
      resolveNodeSelectableModels({
        node: unboundNode,
        roomMembers,
        graphEnvironmentId: envC,
        providersByEnvironment,
      }),
    ).toEqual([]);

    // Multi-env room with no explicit env or scopeKey -> null (never picks roomMembers[0])
    expect(
      resolveWorkflowGraphEnvironmentId({
        roomMembers,
        providersByEnvironment,
      }),
    ).toBeNull();
  });
});
