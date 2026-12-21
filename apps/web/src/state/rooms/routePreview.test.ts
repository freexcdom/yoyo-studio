import { describe, expect, it } from "vite-plus/test";
import {
  formatRoomRouteBlockedReason,
  formatRoomWorkflowNodeKindLabel,
  hasExplicitRoomMention,
  resolveRoomMessageRoutePreview,
} from "./routePreview";
import type { RoomWorkflowDefinition } from "./workflowEngine";

const MEMBERS = [
  { key: "pm", alias: "PM" },
  { key: "dev", alias: "Dev" },
  { key: "qa", alias: "QA" },
] as const;

const WORKFLOW: RoomWorkflowDefinition = {
  id: "wf-eng",
  name: "Engineering · Auto-Workflow",
  budgetTier: "balanced",
  escalationPolicy: "hybrid",
  nodes: [
    {
      id: "n-race",
      kind: "race",
      label: "Architecture Race",
      memberKeys: ["pm", "dev"],
      raceModels: [
        {
          driverKind: "codex",
          model: "gpt-6.2-sol",
          displayName: "GPT-6.2-Sol (high)",
          effort: "high",
        },
        {
          driverKind: "antigravity",
          model: "gemini-4-neon",
          displayName: "Gemini 4 Neon (high)",
          effort: "high",
        },
      ],
    },
    { id: "n-dev", kind: "handoff", label: "Implementation", memberKeys: ["dev"] },
    { id: "n-review", kind: "review", label: "QA Review", memberKeys: ["qa"] },
    { id: "n-gate", kind: "human_gate", label: "Owner Sign-off", memberKeys: ["pm"] },
  ],
};

describe("routePreview", () => {
  it("distinguishes explicit mentions from email addresses", () => {
    expect(hasExplicitRoomMention("plain text")).toBe(false);
    expect(hasExplicitRoomMention("reach out to user@example.com for details")).toBe(false);
    expect(hasExplicitRoomMention("ask @Dev about user@example.com")).toBe(true);
    expect(hasExplicitRoomMention("@所有人 check this")).toBe(true);
  });

  it("prioritizes race mode over workflow, relay, and mentions", () => {
    const standard = resolveRoomMessageRoutePreview({
      text: "@Dev → @QA compare options",
      members: MEMBERS,
      defaultOwnerKey: "pm",
      workflow: WORKFLOW,
      autoWorkflowEnabled: true,
      racePreset: "standard",
    });
    expect(standard).toMatchObject({
      kind: "race",
      canSend: true,
      racePreset: "standard",
      targetMemberKeys: ["dev", "qa"],
      targetAliases: ["Dev", "QA"],
      raceModels: ["GPT-6.2-Sol (high)", "Gemini 4 Neon (high)"],
    });

    const flagshipDefault = resolveRoomMessageRoutePreview({
      text: "compare architecture",
      members: MEMBERS,
      defaultOwnerKey: "qa",
      workflow: WORKFLOW,
      autoWorkflowEnabled: true,
      racePreset: "flagship",
    });
    expect(flagshipDefault).toMatchObject({
      kind: "race",
      canSend: true,
      racePreset: "flagship",
      targetMemberKeys: ["pm", "dev"],
      targetAliases: ["PM", "Dev"],
    });
    if (flagshipDefault.kind === "race") {
      expect(flagshipDefault.raceModels).toEqual([
        "GPT-6.3-Astra (xhigh)",
        "Gemini 4 Neon (xhigh)",
      ]);
    }

    const membersRace = resolveRoomMessageRoutePreview({
      text: "brainstorm",
      members: MEMBERS,
      defaultOwnerKey: "pm",
      racePreset: "members",
    });
    expect(membersRace).toMatchObject({
      kind: "race",
      canSend: true,
      racePreset: "members",
      targetMemberKeys: ["pm", "dev", "qa"],
      targetAliases: ["PM", "Dev", "QA"],
      raceModels: [],
    });

    const blockedRace = resolveRoomMessageRoutePreview({
      text: "race solo",
      members: [MEMBERS[0]],
      defaultOwnerKey: "pm",
      racePreset: "standard",
    });
    expect(blockedRace).toMatchObject({
      kind: "blocked",
      canSend: false,
      reason: "race_needs_two_members",
    });
  });

  it("lets explicit relay chains (valid or invalid) override auto-workflow", () => {
    const validRelay = resolveRoomMessageRoutePreview({
      text: "@PM write spec → @Dev implement → @QA verify",
      members: MEMBERS,
      defaultOwnerKey: "pm",
      workflow: WORKFLOW,
      autoWorkflowEnabled: true,
    });
    expect(validRelay).toEqual({
      kind: "relay",
      canSend: true,
      steps: [
        { memberKey: "pm", alias: "PM" },
        { memberKey: "dev", alias: "Dev" },
        { memberKey: "qa", alias: "QA" },
      ],
      targetMemberKeys: ["pm", "dev", "qa"],
      targetAliases: ["PM", "Dev", "QA"],
    });

    const dupRelay = resolveRoomMessageRoutePreview({
      text: "@PM first → @PM second",
      members: MEMBERS,
      defaultOwnerKey: "pm",
      workflow: WORKFLOW,
      autoWorkflowEnabled: true,
    });
    expect(dupRelay).toMatchObject({
      kind: "blocked",
      canSend: false,
      reason: "relay_duplicate_adjacent",
    });

    const tooLongRelay = resolveRoomMessageRoutePreview({
      text: "@PM 1 → @Dev 2 → @QA 3 → @PM 4 → @Dev 5",
      members: MEMBERS,
      defaultOwnerKey: "pm",
      workflow: WORKFLOW,
      autoWorkflowEnabled: true,
    });
    expect(tooLongRelay).toMatchObject({
      kind: "blocked",
      canSend: false,
      reason: "relay_too_long",
      maxRelayHops: 4,
    });

    const unknownRelay = resolveRoomMessageRoutePreview({
      text: "@PM 1 → @Ghost 2",
      members: MEMBERS,
      defaultOwnerKey: "pm",
      workflow: WORKFLOW,
      autoWorkflowEnabled: true,
    });
    expect(unknownRelay).toMatchObject({
      kind: "blocked",
      canSend: false,
      reason: "unknown_mention",
      unknownAliases: ["Ghost"],
    });
  });

  it("resolves auto-workflow entry step, chain, active-run flag, and fallback owner", () => {
    const wfPreview = resolveRoomMessageRoutePreview({
      text: "@Dev fix login",
      members: MEMBERS,
      defaultOwnerKey: "pm",
      workflow: WORKFLOW,
      autoWorkflowEnabled: true,
      activeWorkflowRun: { workflowName: WORKFLOW.name, status: "running" },
    });
    expect(wfPreview).toMatchObject({
      kind: "workflow",
      canSend: true,
      workflowName: "Engineering · Auto-Workflow",
      entryNodeKind: "race",
      entryNodeLabel: "Architecture Race",
      targetMemberKeys: ["pm", "dev"],
      targetAliases: ["PM", "Dev"],
      entryRaceModels: ["GPT-6.2-Sol (high)", "Gemini 4 Neon (high)"],
      hasActiveWorkflowRun: true,
      hasExplicitMentionsInDraft: true,
    });
    if (wfPreview.kind === "workflow") {
      expect(wfPreview.workflowSteps.map((step) => [step.kind, step.aliases])).toEqual([
        ["race", ["PM", "Dev"]],
        ["handoff", ["Dev"]],
        ["review", ["QA"]],
        ["human_gate", ["PM"]],
      ]);
    }

    // Stale memberKeys in entry node fall back to defaultOwnerKey, matching sendRoomMessage.
    const staleEntryWf: RoomWorkflowDefinition = {
      ...WORKFLOW,
      nodes: [{ id: "n-1", kind: "handoff", label: "Kickoff", memberKeys: ["removed-member"] }],
    };
    const fallbackPreview = resolveRoomMessageRoutePreview({
      text: "start",
      members: MEMBERS,
      defaultOwnerKey: "qa",
      workflow: staleEntryWf,
      autoWorkflowEnabled: true,
    });
    expect(fallbackPreview).toMatchObject({
      kind: "workflow",
      canSend: true,
      entryNodeKind: "handoff",
      targetMemberKeys: ["qa"],
      targetAliases: ["QA"],
    });

    // Human gate entry node stays sendable.
    const gateEntryWf: RoomWorkflowDefinition = {
      ...WORKFLOW,
      nodes: [{ id: "n-gate", kind: "human_gate", label: "Owner Sign-off", memberKeys: ["pm"] }],
    };
    expect(
      resolveRoomMessageRoutePreview({
        text: "release",
        members: MEMBERS,
        defaultOwnerKey: "pm",
        workflow: gateEntryWf,
        autoWorkflowEnabled: true,
      }),
    ).toMatchObject({
      kind: "workflow",
      canSend: true,
      entryNodeKind: "human_gate",
      entryNodeLabel: "Owner Sign-off",
    });
  });

  it("resolves broadcast, explicit mentions, default host, sole member, and blocked states when workflow is off", () => {
    expect(
      resolveRoomMessageRoutePreview({
        text: "@所有人 status update",
        members: MEMBERS,
        defaultOwnerKey: "pm",
        workflow: WORKFLOW,
        autoWorkflowEnabled: false,
      }),
    ).toEqual({
      kind: "broadcast",
      canSend: true,
      targetMemberKeys: ["pm", "dev", "qa"],
      targetAliases: ["PM", "Dev", "QA"],
    });

    expect(
      resolveRoomMessageRoutePreview({
        text: "@Dev @QA check build",
        members: MEMBERS,
        defaultOwnerKey: "pm",
        workflow: WORKFLOW,
        autoWorkflowEnabled: false,
      }),
    ).toEqual({
      kind: "mention",
      canSend: true,
      targetMemberKeys: ["dev", "qa"],
      targetAliases: ["Dev", "QA"],
    });

    expect(
      resolveRoomMessageRoutePreview({
        text: "hello team",
        members: MEMBERS,
        defaultOwnerKey: "pm",
        workflow: WORKFLOW,
        autoWorkflowEnabled: false,
      }),
    ).toEqual({
      kind: "default_owner",
      canSend: true,
      targetMemberKeys: ["pm"],
      targetAliases: ["PM"],
    });

    expect(
      resolveRoomMessageRoutePreview({
        text: "hello solo",
        members: [{ key: "solo", alias: "Solo" }],
        defaultOwnerKey: null,
      }),
    ).toEqual({
      kind: "sole_member",
      canSend: true,
      targetMemberKeys: ["solo"],
      targetAliases: ["Solo"],
    });

    expect(
      resolveRoomMessageRoutePreview({
        text: "@Solo explicit mention",
        members: [{ key: "solo", alias: "Solo" }],
        defaultOwnerKey: null,
      }),
    ).toEqual({
      kind: "mention",
      canSend: true,
      targetMemberKeys: ["solo"],
      targetAliases: ["Solo"],
    });

    const unknownMention = resolveRoomMessageRoutePreview({
      text: "@Ghost hello",
      members: MEMBERS,
      defaultOwnerKey: "pm",
    });
    expect(unknownMention).toMatchObject({
      kind: "blocked",
      canSend: false,
      reason: "unknown_mention",
      unknownAliases: ["Ghost"],
    });

    const noTarget = resolveRoomMessageRoutePreview({
      text: "no mentions and no host",
      members: MEMBERS,
      defaultOwnerKey: null,
    });
    expect(noTarget).toMatchObject({
      kind: "blocked",
      canSend: false,
      reason: "no_target_member",
    });

    const noMembers = resolveRoomMessageRoutePreview({
      text: "anyone there",
      members: [],
      defaultOwnerKey: null,
    });
    expect(noMembers).toMatchObject({
      kind: "blocked",
      canSend: false,
      reason: "no_members",
    });
  });

  it("formats workflow node kind labels and blocked reasons cleanly", () => {
    expect(formatRoomWorkflowNodeKindLabel("race")).toBe("Race");
    expect(formatRoomWorkflowNodeKindLabel("handoff")).toBe("Handoff");
    expect(formatRoomWorkflowNodeKindLabel("review")).toBe("Review");
    expect(formatRoomWorkflowNodeKindLabel("human_gate")).toBe("Sign-off");

    const unknown = resolveRoomMessageRoutePreview({
      text: "@Ghost hi",
      members: MEMBERS,
      defaultOwnerKey: "pm",
    });
    expect(unknown.kind).toBe("blocked");
    if (unknown.kind === "blocked") {
      expect(formatRoomRouteBlockedReason(unknown)).toBe("Unknown member: @Ghost");
    }
  });
});
