import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { isAgentTriggeredLatestTurn, presentThreadShell } from "./models.ts";

const envId = EnvironmentId.make("env-1");
const now = DateTime.makeUnsafe("2026-11-25T10:00:00.000Z");

const baseV2Shell: OrchestrationV2ThreadShell = {
  id: ThreadId.make("thread-1"),
  projectId: ProjectId.make("proj-1"),
  title: "Bot task",
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-6.2-sol",
  },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: {
    rootThreadId: ThreadId.make("thread-1"),
    parentThreadId: null,
    relationshipToParent: null,
  },
  forkedFrom: null,
  createdBy: "agent",
  creationSource: "mcp",
  latestRunId: null,
  activeRunId: null,
  status: "idle",
  pendingRuntimeRequest: null,
  latestVisibleMessage: null,
  latestUserMessageAt: DateTime.makeUnsafe("2026-11-25T10:05:00.000Z"),
  hasActionableProposedPlan: false,
  itemCount: 1,
  visibleItemCount: 1,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  deletedAt: null,
};

describe("isAgentTriggeredLatestTurn", () => {
  it("returns true only when latestRunAgentTriggered is explicitly true", () => {
    expect(isAgentTriggeredLatestTurn({ latestRunAgentTriggered: true })).toBe(true);
    expect(isAgentTriggeredLatestTurn({ latestRunAgentTriggered: false })).toBe(false);
    expect(isAgentTriggeredLatestTurn({ latestRunAgentTriggered: undefined })).toBe(false);
    expect(isAgentTriggeredLatestTurn({})).toBe(false);
  });

  it("passes latestRunAgentTriggered through presentThreadShell and keeps notifications when absent or false", () => {
    const legacy = presentThreadShell(envId, baseV2Shell);
    expect(legacy.latestRunAgentTriggered).toBeUndefined();
    expect(isAgentTriggeredLatestTurn(legacy)).toBe(false);

    const agentTriggered = presentThreadShell(envId, {
      ...baseV2Shell,
      latestRunAgentTriggered: true,
    });
    expect(agentTriggered.latestRunAgentTriggered).toBe(true);
    expect(isAgentTriggeredLatestTurn(agentTriggered)).toBe(true);

    // User-started turn steered by a bot advances latestUserMessageAt past latestUserAuthoredMessageAt,
    // but latestRunAgentTriggered stays false so user completion notifications are preserved.
    const userStartedBotSteered = presentThreadShell(envId, {
      ...baseV2Shell,
      latestUserAuthoredMessageAt: DateTime.makeUnsafe("2026-11-25T10:00:00.000Z"),
      latestRunAgentTriggered: false,
    });
    expect(userStartedBotSteered.latestRunAgentTriggered).toBe(false);
    expect(isAgentTriggeredLatestTurn(userStartedBotSteered)).toBe(false);
  });
});
