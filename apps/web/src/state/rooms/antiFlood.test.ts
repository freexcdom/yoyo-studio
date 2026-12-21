import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";
import type { RoomAssistantMessage, RoomTimelineMessage, RoomUserMessage } from "./types";

const mockPersistPatch = vi.fn(async (_patch: unknown) => undefined);
let mockCompactView = DEFAULT_CLIENT_SETTINGS.roomCompactWorkflowView;

vi.mock("../../hooks/useSettings", () => ({
  getClientSettings: () => ({
    ...DEFAULT_CLIENT_SETTINGS,
    roomCompactWorkflowView: mockCompactView,
  }),
  persistClientSettingsPatch: (patch: { readonly roomCompactWorkflowView?: boolean }) => {
    if (typeof patch.roomCompactWorkflowView === "boolean") {
      mockCompactView = patch.roomCompactWorkflowView;
    }
    return mockPersistPatch(patch);
  },
  useClientSettings: (selector: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    selector({ ...DEFAULT_CLIENT_SETTINGS, roomCompactWorkflowView: mockCompactView }),
}));

import {
  classifyRoomTimelineAntiFlood,
  countCollapsibleWorkflowMessages,
  extractOneLineHumanSummary,
  getRoomCompactWorkflowView,
  parseWorkflowStepNodeIndex,
  setRoomCompactWorkflowView,
  useRoomCompactWorkflowView,
} from "./antiFlood";

const ENV = EnvironmentId.make("env-room");
const DEV_REF = { environmentId: ENV, threadId: ThreadId.make("t-dev") };
const QA_REF = { environmentId: ENV, threadId: ThreadId.make("t-qa") };
const PM_REF = { environmentId: ENV, threadId: ThreadId.make("t-pm") };

const LONG_HANDOFF = [
  "## Implementation Complete",
  "Finished refactoring `apps/web/src/lib/commandHumanizer.ts` and `apps/web/src/lib/artifactWall.ts`.",
  "All unit tests pass with 0 lint errors and clean typecheck.",
  "Passing to QA reviewer for independent verification.",
].join("\n");

describe("rooms antiFlood", () => {
  it("persists and toggles roomCompactWorkflowView with default true", async () => {
    mockCompactView = true;
    expect(getRoomCompactWorkflowView()).toBe(true);
    expect(useRoomCompactWorkflowView()).toBe(true);

    await setRoomCompactWorkflowView(false);
    expect(mockPersistPatch).toHaveBeenCalledWith({ roomCompactWorkflowView: false });
    expect(getRoomCompactWorkflowView()).toBe(false);
    expect(useRoomCompactWorkflowView()).toBe(false);
  });

  it("parses workflow step tags and extracts clean 1-line human summaries", () => {
    expect(parseWorkflowStepNodeIndex("wf:review:1:3")).toEqual({
      kind: "review",
      nodeIndex: 1,
      eventCount: 3,
    });
    expect(parseWorkflowStepNodeIndex("wf:0:1")).toEqual({
      kind: null,
      nodeIndex: 0,
      eventCount: 1,
    });
    expect(parseWorkflowStepNodeIndex("other")).toBeNull();

    expect(
      extractOneLineHumanSummary(
        "[Auto-Handoff · Implement]\n\n## Done\n- Updated `replyStyle.ts` cleanly.",
      ),
    ).toBe("Done");
  });

  it("folds intermediate workflow process replies while keeping final delivery, race, and decision gates expanded", () => {
    const userMsg: RoomUserMessage = {
      id: "u-wf",
      kind: "user",
      text: "Deliver Wave 9",
      createdAt: "2026-11-28T10:00:00.000Z",
      targetMemberKeys: ["dev"],
      broadcastAll: false,
      routedToDefaultOwner: false,
      deliveries: [
        {
          memberKey: "dev",
          ref: DEV_REF,
          alias: "核心研发",
          commandId: "c-0",
          messageId: "m-0",
          workflowStepTag: "wf:handoff:0:1",
          status: "completed",
          runId: "run-0",
          startedAt: "2026-11-28T10:00:00.000Z",
          completedAt: "2026-11-28T10:00:18.000Z",
          updatedAt: "2026-11-28T10:00:18.000Z",
        },
        {
          memberKey: "qa",
          ref: QA_REF,
          alias: "审核官",
          commandId: "c-1",
          messageId: "m-1",
          workflowStepTag: "wf:review:1:2",
          status: "completed",
          runId: "run-1",
          startedAt: "2026-11-28T10:00:20.000Z",
          completedAt: "2026-11-28T10:00:32.000Z",
          updatedAt: "2026-11-28T10:00:32.000Z",
        },
        {
          memberKey: "pm",
          ref: PM_REF,
          alias: "项目经理",
          commandId: "c-2",
          messageId: "m-2",
          workflowStepTag: "wf:handoff:2:3",
          status: "completed",
          runId: "run-2",
          startedAt: "2026-11-28T10:00:33.000Z",
          completedAt: "2026-11-28T10:00:40.000Z",
          updatedAt: "2026-11-28T10:00:40.000Z",
        },
      ],
      workflowRun: {
        workflowId: "wf-1",
        workflowName: "Full Pipeline",
        escalationPolicy: "hybrid",
        status: "completed",
        currentNodeIndex: 2,
        nodes: [
          { id: "dev", kind: "handoff", label: "Implement", memberKeys: ["dev"] },
          { id: "qa", kind: "review", label: "QA Audit", memberKeys: ["qa"] },
          { id: "pm", kind: "handoff", label: "Final Delivery", memberKeys: ["pm"] },
        ],
        originalPrompt: "Deliver Wave 9",
        rejectRoundsByNode: {},
        tier1EscalatedNodes: [],
        outputsByNodeId: {},
        escalationBrief: null,
        events: [],
      },
    };

    const devReply: RoomAssistantMessage = {
      id: "a-dev",
      kind: "assistant",
      memberKey: "dev",
      ref: DEV_REF,
      alias: "核心研发",
      runId: "run-0",
      sourceItemId: "item-0",
      triggerUserMessageId: "u-wf",
      fromStandaloneThread: false,
      text: LONG_HANDOFF,
      streaming: false,
      createdAt: "2026-11-28T10:00:18.000Z",
    };
    const qaRejectReply: RoomAssistantMessage = {
      id: "a-qa",
      kind: "assistant",
      memberKey: "qa",
      ref: QA_REF,
      alias: "审核官",
      runId: "run-1",
      sourceItemId: "item-1",
      triggerUserMessageId: "u-wf",
      fromStandaloneThread: false,
      text: "**Not approved**\nPlease fix the missing edge case in `antiFlood.ts`.\nAlso add unit test coverage for step-by-step pauses.",
      streaming: false,
      createdAt: "2026-11-28T10:00:32.000Z",
    };
    const finalReply: RoomAssistantMessage = {
      id: "a-pm",
      kind: "assistant",
      memberKey: "pm",
      ref: PM_REF,
      alias: "项目经理",
      runId: "run-2",
      sourceItemId: "item-2",
      triggerUserMessageId: "u-wf",
      fromStandaloneThread: false,
      text: LONG_HANDOFF,
      streaming: false,
      createdAt: "2026-11-28T10:00:40.000Z",
    };

    const timeline: RoomTimelineMessage[] = [userMsg, devReply, qaRejectReply, finalReply];
    const classified = classifyRoomTimelineAntiFlood(timeline, { compactWorkflowView: true });

    const devMeta = classified.get("a-dev")!;
    expect(devMeta.tier).toBe("workflow_process");
    expect(devMeta.collapsed).toBe(true);
    expect(devMeta.stageLabel).toBe("Implement");
    expect(devMeta.formattedDuration).toBe("18s");
    expect(devMeta.artifactCount).toBe(2);
    expect(devMeta.oneLineSummary).toBe("Implementation Complete");

    const qaMeta = classified.get("a-qa")!;
    expect(qaMeta.tier).toBe("workflow_process");
    expect(qaMeta.collapsed).toBe(true);
    expect(qaMeta.isReviewRejected).toBe(true);
    expect(qaMeta.stageLabel).toBe("QA Audit");

    const finalMeta = classified.get("a-pm")!;
    expect(finalMeta.tier).toBe("final_delivery");
    expect(finalMeta.collapsed).toBe(false);
    expect(finalMeta.collapsibleByDefault).toBe(false);

    expect(countCollapsibleWorkflowMessages(classified)).toEqual({
      collapsibleCount: 2,
      collapsedCount: 2,
    });

    // Respects individual expansion override and global compactWorkflowView=false
    const withExpanded = classifyRoomTimelineAntiFlood(timeline, {
      compactWorkflowView: true,
      expandedMessageIds: new Set(["a-dev"]),
    });
    expect(withExpanded.get("a-dev")?.collapsed).toBe(false);
    expect(withExpanded.get("a-qa")?.collapsed).toBe(true);

    const allExpanded = classifyRoomTimelineAntiFlood(timeline, { compactWorkflowView: false });
    expect(allExpanded.get("a-dev")?.collapsed).toBe(false);
    expect(allExpanded.get("a-qa")?.collapsed).toBe(false);
  });

  it("never folds race results, escalation blockers, human gates, or non-workflow chats", () => {
    const escalationUser: RoomUserMessage = {
      id: "u-esc",
      kind: "user",
      text: "Fix critical bug",
      createdAt: "2026-11-28T11:00:00.000Z",
      targetMemberKeys: ["dev"],
      broadcastAll: false,
      routedToDefaultOwner: false,
      deliveries: [
        {
          memberKey: "dev",
          ref: DEV_REF,
          alias: "核心研发",
          commandId: "c-race",
          messageId: "m-race",
          workflowStepTag: "wf:race:0:1",
          status: "completed",
          runId: "run-race",
          updatedAt: "2026-11-28T11:00:10.000Z",
        },
        {
          memberKey: "qa",
          ref: QA_REF,
          alias: "审核官",
          commandId: "c-qa-esc",
          messageId: "m-qa-esc",
          workflowStepTag: "wf:review:1:2",
          status: "completed",
          runId: "run-esc",
          updatedAt: "2026-11-28T11:00:25.000Z",
        },
      ],
      workflowRun: {
        workflowId: "wf-esc",
        workflowName: "Escalation Flow",
        escalationPolicy: "hybrid",
        status: "waiting_escalation",
        currentNodeIndex: 1,
        nodes: [
          { id: "race", kind: "race", label: "Plan Race", memberKeys: ["dev", "pm"] },
          { id: "qa", kind: "review", label: "QA Audit", memberKeys: ["qa"] },
        ],
        originalPrompt: "Fix critical bug",
        rejectRoundsByNode: { qa: 3 },
        tier1EscalatedNodes: [],
        outputsByNodeId: {},
        escalationBrief: null,
        events: [],
      },
    };
    const raceReply: RoomAssistantMessage = {
      id: "a-race",
      kind: "assistant",
      memberKey: "dev",
      ref: DEV_REF,
      alias: "核心研发",
      runId: "run-race",
      sourceItemId: "item-race",
      triggerUserMessageId: "u-esc",
      fromStandaloneThread: false,
      text: LONG_HANDOFF,
      streaming: false,
      createdAt: "2026-11-28T11:00:10.000Z",
    };
    const escReply: RoomAssistantMessage = {
      id: "a-esc",
      kind: "assistant",
      memberKey: "qa",
      ref: QA_REF,
      alias: "审核官",
      runId: "run-esc",
      sourceItemId: "item-esc",
      triggerUserMessageId: "u-esc",
      fromStandaloneThread: false,
      text: LONG_HANDOFF,
      streaming: false,
      createdAt: "2026-11-28T11:00:25.000Z",
    };

    const classified = classifyRoomTimelineAntiFlood([escalationUser, raceReply, escReply], {
      compactWorkflowView: true,
    });
    expect(classified.get("a-race")?.tier).toBe("race_result");
    expect(classified.get("a-race")?.collapsed).toBe(false);
    expect(classified.get("a-esc")?.tier).toBe("decision_required");
    expect(classified.get("a-esc")?.collapsed).toBe(false);
  });
});
