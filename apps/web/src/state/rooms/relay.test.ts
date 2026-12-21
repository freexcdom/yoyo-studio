import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { parseRoomMentions } from "./mentions";
import {
  buildHandoffDraft,
  buildRelayStepPrompt,
  deriveRaceRounds,
  MAX_RELAY_HOPS,
  parseRoomRelayChain,
  queueRoomRelayStep,
  settleRoomRelayStep,
} from "./relay";
import type {
  RoomAssistantMessage,
  RoomDeliveryRecord,
  RoomRelayState,
  RoomUserMessage,
} from "./types";

const members = [
  { key: "product", alias: "产品" },
  { key: "dev", alias: "Dev-2" },
  { key: "review", alias: "审核" },
];
const ref = {
  environmentId: EnvironmentId.make("desktop"),
  threadId: ThreadId.make("thread"),
};
const sentAt = "2026-01-01T00:00:00.000Z";
const startedAt = "2026-01-01T00:00:02.000Z";
const completedAt = "2026-01-01T00:00:05.000Z";
const observedAt = "2026-01-01T00:01:00.000Z";
const productDelivery: RoomDeliveryRecord = {
  memberKey: "product",
  alias: "产品",
  ref,
  commandId: "cmd-product",
  messageId: "msg-product",
  runId: "run-product",
  status: "completed",
  startedAt,
  completedAt,
  updatedAt: observedAt,
};
const devDelivery: RoomDeliveryRecord = {
  memberKey: "dev",
  alias: "Dev-2",
  ref,
  commandId: "cmd-dev",
  messageId: "msg-dev",
  runId: "run-dev",
  status: "completed",
  updatedAt: "2026-01-01T00:00:06.000Z",
};
const userMessage: RoomUserMessage = {
  id: "user",
  kind: "user",
  text: "@产品 @Dev-2 @审核 比较方案",
  createdAt: sentAt,
  targetMemberKeys: ["product", "dev", "review"],
  broadcastAll: false,
  routedToDefaultOwner: false,
  deliveries: [devDelivery, productDelivery],
};
const assistant: RoomAssistantMessage = {
  id: "product-reply",
  kind: "assistant",
  memberKey: productDelivery.memberKey,
  ref,
  alias: productDelivery.alias,
  runId: productDelivery.runId!,
  sourceItemId: "item",
  triggerUserMessageId: userMessage.id,
  fromStandaloneThread: false,
  text: "交付计划包含两项。",
  streaming: false,
  createdAt: completedAt,
};
const relayMessage: RoomUserMessage & Required<Pick<RoomUserMessage, "relay">> = {
  ...userMessage,
  targetMemberKeys: ["product", "dev"],
  deliveries: [productDelivery],
  relay: {
    status: "running",
    currentStepIndex: 0,
    steps: [
      {
        memberKey: productDelivery.memberKey,
        alias: productDelivery.alias,
        ref,
        instruction: "写方案",
        deliveryCommandId: productDelivery.commandId,
        status: "running",
      },
      {
        memberKey: devDelivery.memberKey,
        alias: devDelivery.alias,
        ref,
        instruction: "实现",
        status: "pending",
      },
    ],
  },
};

describe("rooms relay", () => {
  it("parses Unicode aliases and mixed arrows, retaining inline instructions and nonadjacent repeats", () => {
    expect(
      parseRoomRelayChain(
        " @产品 写方案，参考 @旧消息 a->b ->@dev-2: 实现\n=> @审核 复核 → @产品",
        members,
      ),
    ).toEqual({
      steps: [
        { memberKey: "product", alias: "产品", instruction: "写方案，参考 @旧消息 a->b" },
        { memberKey: "dev", alias: "Dev-2", instruction: "实现" },
        { memberKey: "review", alias: "审核", instruction: "复核" },
        { memberKey: "product", alias: "产品", instruction: "" },
      ],
      unknownAliases: [],
      tooLong: false,
      hasDuplicateAdjacent: false,
    });
  });

  it.each(["@产品 写方案", "@产品 -> done", "@产品 @Dev-2", "Email name@example.com -> @Dev-2"])(
    "does not interpret ordinary messages as a relay (%s)",
    (text) => expect(parseRoomRelayChain(text, members)).toBeNull(),
  );

  it("reports unknown aliases, adjacent duplicates and overlong chains before routing", () => {
    const text = "@Dev-2->@DEV-2 → @Missing → @missing → @all";
    expect(parseRoomRelayChain(text, members)).toEqual({
      steps: [
        { memberKey: "dev", alias: "Dev-2", instruction: "" },
        { memberKey: "dev", alias: "Dev-2", instruction: "" },
      ],
      unknownAliases: ["Missing", "all"],
      hasDuplicateAdjacent: true,
      tooLong: true,
    });
    expect(MAX_RELAY_HOPS).toBe(4);
  });

  it("passes the original goal and bounded prior results before the current task", () => {
    const prompt = buildRelayStepPrompt({
      room: { name: "交付群" },
      step: { alias: "Dev-2", instruction: "实现并验证" },
      stepIndex: 2,
      totalSteps: 4,
      originalText: "原始目标是交付修复 " + "需求".repeat(3_000) + "过长目标末尾",
      previousOutputs: [
        { alias: "产品", text: "方案细节 " + "😀".repeat(2_000) + "过长输出末尾" },
        { alias: "审核", text: "已确认风险" },
      ],
      recentMessages: [
        { ...userMessage, text: "保持原有接口" },
        { ...assistant, streaming: true, text: "仍在输出" },
      ],
      attachments: [{ type: "file", name: "plan.md" }],
    });
    expect(prompt).toContain("交付群");
    expect(prompt).toContain("第 3 步，共 4 步");
    expect(prompt).toContain("原始目标是交付修复");
    expect(prompt).toContain("保持原有接口");
    expect(prompt).toContain("plan.md");
    expect(prompt).toContain("@产品\n方案细节");
    expect(prompt).toContain("@审核\n已确认风险\n当前任务\n实现并验证");
    expect(prompt).not.toMatch(/过长目标末尾|过长输出末尾|仍在输出/u);
    expect(prompt.length).toBeLessThan(5_500);
  });

  it("makes a handoff draft with only the selected recipient even if the excerpt quotes a chain", () => {
    const draft = buildHandoffDraft({
      fromAlias: "产品",
      excerpt: "方案见 @产品 → @审核\n" + "细节".repeat(1_000) + "过长末尾",
      targetAlias: "Dev-2",
    });
    expect(draft).toMatch(/^@Dev-2 /u);
    expect(draft).toContain("产品");
    expect(draft).toContain("方案见 ＠产品 → ＠审核");
    expect(draft).not.toContain("过长末尾");
    expect(parseRoomRelayChain(draft, members)).toBeNull();
    expect(parseRoomMentions(draft, members, null)).toMatchObject({
      targetMemberKeys: ["dev"],
      unknownAliases: [],
    });
  });

  it("waits for the current run to complete and for all its reply items to finish", () => {
    expect(
      settleRoomRelayStep(
        { ...relayMessage, deliveries: [{ ...productDelivery, status: "running" }] },
        [assistant],
      ),
    ).toBeUndefined();
    expect(settleRoomRelayStep(relayMessage, [{ ...assistant, runId: "other" }])).toBeUndefined();
    expect(
      settleRoomRelayStep(relayMessage, [{ ...assistant, fromStandaloneThread: true }]),
    ).toBeUndefined();
    const followUp = { ...assistant, id: "second-item", text: "下一步使用 plan.md。" };
    expect(
      settleRoomRelayStep(relayMessage, [assistant, { ...followUp, streaming: true }]),
    ).toBeUndefined();

    expect(settleRoomRelayStep(relayMessage, [], { allowEmptyReply: true })).toMatchObject({
      status: "running",
      currentStepIndex: 0,
      steps: [{ status: "completed" }, { status: "pending" }],
    });

    const settled = settleRoomRelayStep(relayMessage, [assistant, followUp])!;
    expect(settled).toMatchObject({
      status: "running",
      currentStepIndex: 0,
      steps: [
        { status: "completed", summary: "交付计划包含两项。\n\n下一步使用 plan.md。" },
        { status: "pending" },
      ],
    });
    expect(
      settleRoomRelayStep({ ...relayMessage, relay: settled }, [assistant, followUp]),
    ).toBeUndefined();

    const final = settleRoomRelayStep(
      {
        ...relayMessage,
        deliveries: [productDelivery, devDelivery],
        relay: {
          ...settled,
          currentStepIndex: 1,
          steps: settled.steps.with(1, {
            ...settled.steps[1]!,
            deliveryCommandId: devDelivery.commandId,
            status: "running",
          }),
        },
      },
      [assistant, { ...assistant, memberKey: "dev", runId: devDelivery.runId!, text: "已交付。" }],
    );
    expect(final).toMatchObject({
      status: "completed",
      currentStepIndex: 1,
      steps: [{ status: "completed" }, { status: "completed", summary: "已交付。" }],
    });
  });

  it("marks a failed delivery and keeps cancelled relays cancelled when an in-flight step settles", () => {
    expect(
      settleRoomRelayStep(
        { ...relayMessage, deliveries: [{ ...productDelivery, status: "failed" }] },
        [],
      ),
    ).toMatchObject({ status: "failed", steps: [{ status: "failed" }, { status: "pending" }] });
    expect(
      settleRoomRelayStep(
        {
          ...relayMessage,
          relay: {
            ...relayMessage.relay,
            status: "cancelled",
            steps: relayMessage.relay.steps.with(1, {
              ...relayMessage.relay.steps[1]!,
              status: "cancelled",
            }),
          },
        },
        [assistant],
      ),
    ).toMatchObject({
      status: "cancelled",
      steps: [{ status: "completed" }, { status: "cancelled" }],
    });
  });

  it("prepares one delivery per step and reuses only uploads from that member's environment", () => {
    const mixedEnvironments: RoomRelayState = {
      ...relayMessage.relay,
      steps: [
        ...relayMessage.relay.steps.map((step) => ({ ...step, status: "pending" as const })),
        {
          memberKey: "review",
          alias: "审核",
          ref: { ...ref, environmentId: EnvironmentId.make("remote") },
          status: "pending",
          instruction: "复核",
        },
      ],
    };
    const message: RoomUserMessage = {
      ...relayMessage,
      deliveries: [],
      attachments: [
        {
          id: "file",
          type: "file",
          name: "plan.md",
          mimeType: "text/markdown",
          sizeBytes: 123,
          uploads: [
            { environmentId: ref.environmentId, attachmentId: "thread-claimed" },
            { environmentId: ref.environmentId, attachmentId: "pending-desktop" },
            {
              environmentId: mixedEnvironments.steps[2]!.ref.environmentId,
              attachmentId: "pending-remote",
            },
          ],
        },
      ],
    };
    const prepare = (current: RoomUserMessage, relay: RoomRelayState, stepIndex: number) =>
      queueRoomRelayStep({
        room: { name: "交付群" },
        message: current,
        relay,
        stepIndex,
        recentMessages: [],
        queuedAt: sentAt,
      });
    const first = prepare(message, mixedEnvironments, 0);
    expect(first.deliveries).toHaveLength(1);
    expect(first.deliveries[0]?.attachments?.map(({ id }) => id)).toEqual(["pending-desktop"]);
    expect(first.relay?.steps.map(({ status }) => status)).toEqual([
      "running",
      "pending",
      "pending",
    ]);

    const firstCompleted = {
      ...first,
      deliveries: [
        { ...first.deliveries[0]!, status: "completed" as const, runId: assistant.runId },
      ],
    };
    const settled = settleRoomRelayStep(firstCompleted, [assistant])!;
    const onSameEnvironment = queueRoomRelayStep({
      room: { name: "交付群" },
      message: firstCompleted,
      relay: settled,
      stepIndex: 1,
      recentMessages: [firstCompleted, assistant],
      queuedAt: completedAt,
    });
    expect(onSameEnvironment.deliveries).toHaveLength(2);
    expect(onSameEnvironment.deliveries[1]?.attachments?.map(({ id }) => id)).toEqual([
      "pending-desktop",
    ]);
    expect(onSameEnvironment.deliveries[1]?.prompt).toContain("@产品\n交付计划包含两项。");

    const secondCompleted = {
      ...onSameEnvironment,
      deliveries: onSameEnvironment.deliveries.with(1, {
        ...onSameEnvironment.deliveries[1]!,
        status: "completed",
        runId: "run-dev",
      }),
    };
    const settledSecond = settleRoomRelayStep(secondCompleted, [
      { ...assistant, memberKey: "dev", runId: "run-dev", text: "已完成实现。" },
    ])!;
    const onDifferentEnvironment = prepare(secondCompleted, settledSecond, 2);
    const remoteDelivery = onDifferentEnvironment.deliveries.at(-1);
    expect(remoteDelivery?.attachments?.map(({ id }) => id)).toEqual(["pending-remote"]);
    expect(remoteDelivery?.prompt).toContain("@Dev-2\n已完成实现。");
    expect(remoteDelivery?.commandId).toBe(
      prepare(secondCompleted, settledSecond, 2).deliveries.at(-1)?.commandId,
    );
  });
});

describe("rooms race rounds", () => {
  it("ranks completions by backend timestamps, falls back for v1 rows, and matches each reply to its run", () => {
    const nextItem = { ...assistant, id: "another-product-reply", sourceItemId: "another-item" };
    const { runId: _runId, ...unstarted } = devDelivery;
    const rounds = deriveRaceRounds([
      { ...userMessage, id: "one-member", deliveries: [productDelivery] },
      { ...relayMessage, id: "relay", deliveries: [productDelivery, devDelivery] },
      {
        ...userMessage,
        winnerMemberKey: "dev",
        deliveries: [
          ...userMessage.deliveries,
          {
            ...unstarted,
            memberKey: "review",
            alias: "审核",
            commandId: "cmd-review",
            status: "queued",
          },
        ],
      },
      assistant,
      { ...assistant, id: "previous-attempt", runId: "discarded" },
      { ...assistant, id: "standalone", fromStandaloneThread: true },
      { ...assistant, id: "different-round", triggerUserMessageId: "one-member" },
      { ...assistant, id: "review-previous-attempt", memberKey: "review", runId: "old-review" },
      nextItem,
    ]);
    expect(rounds).toEqual([
      {
        roundKey: userMessage.id,
        userMessageId: userMessage.id,
        winnerMemberKey: "dev",
        members: [
          {
            memberKey: "dev",
            alias: "Dev-2",
            status: "completed",
            runId: "run-dev",
            rank: 2,
            durationMs: 6_000,
            assistantMessages: [],
          },
          {
            memberKey: "product",
            alias: "产品",
            status: "completed",
            runId: "run-product",
            rank: 1,
            durationMs: 3_000,
            assistantMessages: [assistant, nextItem],
          },
          {
            memberKey: "review",
            alias: "审核",
            status: "queued",
            rank: null,
            durationMs: null,
            assistantMessages: [],
          },
        ],
      },
    ]);
  });

  it("gives tied completions stable ranks and leaves the winner unset until selected", () => {
    const [race] = deriveRaceRounds([
      { ...userMessage, deliveries: [{ ...devDelivery, updatedAt: completedAt }, productDelivery] },
    ]);
    expect(race?.members.map(({ rank }) => rank)).toEqual([1, 2]);
    expect(race?.winnerMemberKey).toBeNull();
  });

  it("ignores multi-member workflow handoffs and isolates winners per workflow race step", () => {
    const workflowMsg: RoomUserMessage = {
      ...userMessage,
      id: "wf-msg-1",
      winnerByRaceStepTag: {
        "wf:race:0:1": "dev",
      },
      workflowRun: {
        workflowId: "wf-1",
        workflowName: "Pipeline",
        escalationPolicy: "hybrid",
        status: "waiting_race_pick",
        currentNodeIndex: 2,
        nodes: [
          { id: "r1", kind: "race", label: "Initial race", memberKeys: ["dev", "product"] },
          { id: "h1", kind: "handoff", label: "Pair handoff", memberKeys: ["dev", "product"] },
          { id: "r2", kind: "race", label: "Rescue race", memberKeys: ["dev", "product"] },
        ],
        originalPrompt: "Build feature",
        rejectRoundsByNode: {},
        tier1EscalatedNodes: [],
        outputsByNodeId: {},
        escalationBrief: null,
        events: [],
      },
      deliveries: [
        { ...devDelivery, commandId: "r1-dev", workflowStepTag: "wf:race:0:1" },
        { ...productDelivery, commandId: "r1-prod", workflowStepTag: "wf:race:0:1" },
        { ...devDelivery, commandId: "h1-dev", workflowStepTag: "wf:handoff:1:2" },
        { ...productDelivery, commandId: "h1-prod", workflowStepTag: "wf:handoff:1:2" },
        { ...devDelivery, commandId: "r2-dev", workflowStepTag: "wf:race:2:5" },
        { ...productDelivery, commandId: "r2-prod", workflowStepTag: "wf:race:2:5" },
      ],
    };

    const rounds = deriveRaceRounds([workflowMsg]);
    expect(rounds).toHaveLength(2);
    expect(rounds[0]?.roundKey).toBe("wf-msg-1::wf:race:0:1");
    expect(rounds[0]?.raceStepTag).toBe("wf:race:0:1");
    expect(rounds[0]?.winnerMemberKey).toBe("dev");
    expect(rounds[1]?.roundKey).toBe("wf-msg-1::wf:race:2:5");
    expect(rounds[1]?.raceStepTag).toBe("wf:race:2:5");
    expect(rounds[1]?.winnerMemberKey).toBeNull();

    // A workflow with ONLY a multi-member handoff step is not a race message.
    const handoffOnlyMsg: RoomUserMessage = {
      ...workflowMsg,
      id: "wf-handoff-only",
      deliveries: [
        { ...devDelivery, commandId: "h1-dev", workflowStepTag: "wf:handoff:1:2" },
        { ...productDelivery, commandId: "h1-prod", workflowStepTag: "wf:handoff:1:2" },
      ],
    };
    expect(deriveRaceRounds([handoffOnlyMsg])).toEqual([]);
  });
});
