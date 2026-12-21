import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "./auth.ts";
import { CLIENT_GUARDED_RPC_SCOPES } from "./clientRpcPermissions.ts";
import { ExecutionEnvironmentCapabilities } from "./environment.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { WS_METHODS } from "./rpc.ts";
import {
  classifyWorkflowModelFamily,
  evaluateWorkflowCrossModelConflicts,
  resolveCrossModelPairing,
  WorkflowGraphDocument,
  WorkflowGraphError,
  type WorkflowAvailableProvider,
} from "./workflowGraph.ts";

const decodeCapabilities = Schema.decodeSync(ExecutionEnvironmentCapabilities);
const decodeWorkflowGraphDocument = Schema.decodeSync(WorkflowGraphDocument);

function makeProvider(input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly modelSlug: string;
  readonly modelName: string;
  readonly status?: WorkflowAvailableProvider["status"];
  readonly enabled?: boolean;
}): WorkflowAvailableProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    enabled: input.enabled ?? true,
    status: input.status ?? "ready",
    models: [
      {
        slug: input.modelSlug,
        name: input.modelName,
        isCustom: false,
        capabilities: {
          optionDescriptors:
            input.driver === "codex"
              ? [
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
                ]
              : [
                  {
                    id: "thought_level",
                    label: "Thought",
                    type: "select",
                    role: "reasoning",
                    currentValue: "high",
                    options: [{ id: "high", label: "High" }],
                  },
                ],
        },
      } as WorkflowAvailableProvider["models"][number],
    ],
  };
}

describe("workflowGraph contracts", () => {
  it("classifies model families accurately including claude hosted on antigravity", () => {
    expect(classifyWorkflowModelFamily({ driverKind: "codex", model: "gpt-6.2-sol" })).toBe(
      "codex",
    );
    expect(classifyWorkflowModelFamily({ driverKind: "antigravity", model: "gemini-4-neon" })).toBe(
      "antigravity",
    );
    expect(
      classifyWorkflowModelFamily({ driverKind: "antigravity", model: "claude-opus-5-5" }),
    ).toBe("claude");
    expect(classifyWorkflowModelFamily({ driverKind: "antigravity", model: null })).toBe(
      "antigravity",
    );
    expect(classifyWorkflowModelFamily({ driverKind: "codex", model: null })).toBe("codex");
  });

  it("enforces bidirectional Codex <-> Neon pairing without silent downgrade to Opus", () => {
    const providers = [
      makeProvider({
        instanceId: "codex",
        driver: "codex",
        modelSlug: "gpt-6.2-sol",
        modelName: "GPT-6.2-Sol",
      }),
      makeProvider({
        instanceId: "antigravity",
        driver: "antigravity",
        modelSlug: "gemini-4-neon",
        modelName: "Gemini 4 Neon",
      }),
      makeProvider({
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        modelSlug: "claude-opus-5-5",
        modelName: "Claude Opus 5.5",
      }),
    ];

    const reviewForCodexDev = resolveCrossModelPairing({
      roleKind: "reviewer",
      counterpartDriver: "codex",
      counterpartModel: "gpt-6.2-sol",
      availableProviders: providers,
    });
    expect(reviewForCodexDev.recommendation.driverKind).toBe("antigravity");
    expect(reviewForCodexDev.recommendation.model).toBe("gemini-4-neon");
    expect(reviewForCodexDev.instanceId).toBe("antigravity");
    expect(reviewForCodexDev.options).toEqual([{ id: "thought_level", value: "high" }]);

    const reviewForNeonDev = resolveCrossModelPairing({
      roleKind: "reviewer",
      counterpartDriver: "antigravity",
      counterpartModel: "gemini-4-neon",
      availableProviders: providers,
    });
    expect(reviewForNeonDev.recommendation.driverKind).toBe("codex");
    expect(reviewForNeonDev.recommendation.model).toBe("gpt-6.2-sol");
    expect(reviewForNeonDev.recommendation.effort).toBe("high");
    expect(reviewForNeonDev.recommendation.serviceTier).toBe("default");
    expect(reviewForNeonDev.instanceId).toBe("codex");
    expect(reviewForNeonDev.options).toEqual([
      { id: "reasoningEffort", value: "high" },
      { id: "serviceTier", value: "default" },
    ]);

    // When target heterogeneous provider is missing, returns instanceId=null instead of Opus.
    const missingNeon = resolveCrossModelPairing({
      roleKind: "reviewer",
      counterpartDriver: "codex",
      counterpartModel: "gpt-6.2-sol",
      availableProviders: providers.filter((provider) => provider.driver !== "antigravity"),
    });
    expect(missingNeon.instanceId).toBeNull();
    expect(missingNeon.recommendation.driverKind).toBe("antigravity");
  });

  it("detects same-family review conflicts for both Codex->Codex and Neon->Neon", () => {
    const conflicts = evaluateWorkflowCrossModelConflicts(
      [
        {
          id: "dev-codex",
          label: "后端开发",
          roleKind: "implementer",
          driverKind: "codex",
          model: "gpt-6.2-sol",
        },
        {
          id: "qa-codex",
          label: "同族审查A",
          roleKind: "reviewer",
          driverKind: "codex",
          model: "gpt-6.2-astra",
        },
        {
          id: "fe-neon",
          label: "前端开发",
          roleKind: "implementer",
          driverKind: "antigravity",
          model: "gemini-4-neon",
        },
        {
          id: "qa-neon",
          label: "同族审查B",
          roleKind: "reviewer",
          driverKind: "antigravity",
          model: "gemini-4-neon",
        },
      ],
      [
        { id: "e1", source: "dev-codex", target: "qa-codex", kind: "handoff" },
        { id: "e2", source: "fe-neon", target: "qa-neon", kind: "handoff" },
        { id: "e3", source: "qa-codex", target: "dev-codex", kind: "review_reject" },
      ],
    );

    expect(conflicts).toHaveLength(2);
    expect(conflicts[0]).toMatchObject({
      code: "same_family_review",
      sourceNodeId: "dev-codex",
      targetNodeId: "qa-codex",
      sourceFamily: "codex",
      targetFamily: "codex",
      recommendation: { driverKind: "antigravity", model: "gemini-4-neon" },
    });
    expect(conflicts[1]).toMatchObject({
      code: "same_family_review",
      sourceNodeId: "fe-neon",
      targetNodeId: "qa-neon",
      sourceFamily: "antigravity",
      targetFamily: "antigravity",
      recommendation: {
        driverKind: "codex",
        model: "gpt-6.2-sol",
        effort: "high",
        serviceTier: "default",
      },
    });
  });

  it("passes clean cross-model edges without conflicts", () => {
    const conflicts = evaluateWorkflowCrossModelConflicts(
      [
        {
          id: "dev",
          label: "Dev",
          roleKind: "implementer",
          driverKind: "codex",
          model: "gpt-6.2-sol",
        },
        {
          id: "qa",
          label: "QA",
          roleKind: "reviewer",
          driverKind: "antigravity",
          model: "gemini-4-neon",
        },
      ],
      [{ id: "e1", source: "dev", target: "qa", kind: "handoff" }],
    );
    expect(conflicts).toEqual([]);
  });

  it("declares RPC scopes, capabilities, and decodes WorkflowGraphDocument + WorkflowGraphError", () => {
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.workflowGraphGet]).toBe(AuthOrchestrationReadScope);
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.workflowGraphList]).toBe(
      AuthOrchestrationReadScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.workflowGraphSave]).toBe(
      AuthOrchestrationOperateScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.workflowGraphRollback]).toBe(
      AuthOrchestrationOperateScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.roleProfileAutoDraftSoul]).toBe(
      AuthOrchestrationOperateScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.threadLightenNow]).toBe(
      AuthOrchestrationOperateScope,
    );

    const caps = decodeCapabilities({
      workflowGraphs: true,
      roleProfileAutoDraft: true,
    });
    expect(caps.workflowGraphs).toBe(true);
    expect(caps.roleProfileAutoDraft).toBe(true);
    const legacy = decodeCapabilities({});
    expect(legacy.workflowGraphs).toBeUndefined();
    expect(legacy.roleProfileAutoDraft).toBeUndefined();

    // Antigravity catalog containing only scarce claude-opus-5-5 must NEVER be selected.
    const opusOnlyAntigravity = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      modelSlug: "claude-opus-5-5",
      modelName: "Claude Opus 5.5",
    });
    const pairingWithOpusOnly = resolveCrossModelPairing({
      roleKind: "reviewer",
      counterpartDriver: "codex",
      counterpartModel: "gpt-6.2-sol",
      availableProviders: [opusOnlyAntigravity],
    });
    expect(pairingWithOpusOnly.instanceId).toBeNull();
    expect(pairingWithOpusOnly.model).toBe("gemini-4-neon");

    const decoded = decodeWorkflowGraphDocument({
      projectId: "proj-1",
      scope: "project",
      departmentId: null,
      nodes: [],
      edges: [],
      escalationPolicy: "hybrid",
      version: 0,
      updatedAt: null,
      contentHash: null,
      history: [],
    });
    expect(decoded.version).toBe(0);

    const err = new WorkflowGraphError({ code: "read_only" });
    expect(err.message).toContain("archived");
  });
});
