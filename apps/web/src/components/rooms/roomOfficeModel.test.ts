import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import type {
  RoomMemberLiveInfo,
  RoomRaceRound,
  RoomTimelineMessage,
  RoomUserMessage,
} from "~/state/rooms/types";
import {
  applyCustomSeatOrder,
  deriveOfficeRelayArc,
  deriveOfficeSeatStatus,
  deriveOfficeTelemetry,
  deriveOfficeTriageQueue,
  deriveOfficeWallDigest,
  deriveOfficeWings,
  findLatestFailedDeliveries,
  findNearestDeskSlot,
  hasCustomSeatOrderDifference,
  isOfficeMemberStalled,
  OFFICE_DESK_COUNT,
  OFFICE_DESK_SLOTS,
  OFFICE_STALLED_THRESHOLD_MS,
  OFFICE_THEME_PALETTES,
  OFFICE_THEMES,
  readStoredOfficeSeatOrder,
  readStoredOfficeTheme,
  resolveOfficePelicanVisual,
  selectOfficeCabinMembers,
  swapSeatOrder,
  writeStoredOfficeSeatOrder,
  writeStoredOfficeTheme,
  type OfficeSeatStatus,
} from "./roomOfficeModel";

const ENV_ID = EnvironmentId.make("env-test");

function makeMember(
  index: number,
  overrides: Partial<RoomMemberLiveInfo> = {},
): RoomMemberLiveInfo {
  const key = `bot-${index}`;
  return {
    member: {
      key,
      ref: { environmentId: ENV_ID, threadId: ThreadId.make(`thread-${index}`) },
      alias: `bot${index}`,
      fallbackTitle: `Bot ${index}`,
      fallbackProjectTitle: "T3",
      accent: "blue",
      joinedAt: "2026-01-01T00:00:00.000Z",
    },
    title: `Bot ${index}`,
    projectTitle: "T3",
    modelSelection: null,
    phase: "idle",
    canOperate: true,
    ...overrides,
  };
}

describe("roomOfficeModel", () => {
  it("splits 14 members into fixed 6-seat wings cleanly", () => {
    const members = Array.from({ length: 14 }, (_, i) => makeMember(i + 1));
    const wings = deriveOfficeWings(members);
    expect(wings).toHaveLength(3);
    expect(wings.map((w) => [w.id, w.startSeat, w.endSeat, w.members.length])).toEqual([
      ["wing-0", 1, 6, 6],
      ["wing-1", 7, 12, 6],
      ["wing-2", 13, 14, 2],
    ]);
  });

  it("prioritizes approval/stalled/working and corridor-pinned bots in Main Cabin", () => {
    const members = Array.from({ length: 10 }, (_, i) => makeMember(i + 1));
    const statusByKey = new Map<string, OfficeSeatStatus>(
      members.map(({ member }) => [member.key, "idle"]),
    );
    statusByKey.set("bot-9", "approval");
    statusByKey.set("bot-8", "stalled");
    statusByKey.set("bot-7", "working");

    const { cabinMembers, standbyMembers } = selectOfficeCabinMembers(
      members,
      "priority",
      ["bot-10"],
      "bot-1",
      statusByKey,
    );

    expect(cabinMembers).toHaveLength(OFFICE_DESK_COUNT);
    const visibleKeys = cabinMembers.map(({ member }) => member.key);
    expect(visibleKeys).toContain("bot-9");
    expect(visibleKeys).toContain("bot-8");
    expect(visibleKeys).toContain("bot-10");
    expect(visibleKeys).toContain("bot-7");
    expect(visibleKeys).toContain("bot-1");
    expect(standbyMembers).toHaveLength(4);
  });

  it("lets an explicitly summoned corridor bot swap into Main Cabin even when all 6 desks have approvals", () => {
    const members = Array.from({ length: 7 }, (_, i) => makeMember(i + 1));
    const statusByKey = new Map<string, OfficeSeatStatus>(
      members.map(({ member }, idx) => [member.key, idx < 6 ? "approval" : "idle"]),
    );

    const { cabinMembers, standbyMembers } = selectOfficeCabinMembers(
      members,
      "priority",
      ["bot-7"],
      null,
      statusByKey,
    );

    expect(cabinMembers).toHaveLength(OFFICE_DESK_COUNT);
    expect(cabinMembers.map(({ member }) => member.key)).toContain("bot-7");
    expect(standbyMembers).toHaveLength(1);
    const triage = deriveOfficeTriageQueue(members, statusByKey, new Map());
    expect(triage).toHaveLength(6);
  });

  it("switches to fixed wing slice and puts all other bots in corridor standby", () => {
    const members = Array.from({ length: 10 }, (_, i) => makeMember(i + 1));
    const statusByKey = new Map<string, OfficeSeatStatus>();
    const { cabinMembers, standbyMembers, effectiveWingId } = selectOfficeCabinMembers(
      members,
      "wing-1",
      [],
      null,
      statusByKey,
    );

    expect(effectiveWingId).toBe("wing-1");
    expect(cabinMembers.map(({ member }) => member.key)).toEqual([
      "bot-7",
      "bot-8",
      "bot-9",
      "bot-10",
    ]);
    expect(standbyMembers.map(({ member }) => member.key)).toEqual([
      "bot-1",
      "bot-2",
      "bot-3",
      "bot-4",
      "bot-5",
      "bot-6",
    ]);
  });

  it("resolves unified Zootopia character species with Boss Pelican for leaders and preserves species across approval/input/offline", () => {
    const leaderIdle = resolveOfficePelicanVisual(
      {
        memberKey: "bot-qa",
        alias: "审核官",
        title: "QA Review",
        isRoomLeader: true,
        accent: "rose",
      },
      "idle",
    );
    expect(leaderIdle.sprite).toBe("boss-pelican");
    expect(leaderIdle.hueRotateDeg).toBe(0);

    const owlIdle = resolveOfficePelicanVisual(
      {
        memberKey: "bot-qa",
        alias: "审核官",
        title: "QA Review",
        isRoomLeader: false,
        accent: "rose",
      },
      "idle",
    );
    const owlApproval = resolveOfficePelicanVisual(
      {
        memberKey: "bot-qa",
        alias: "审核官",
        title: "QA Review",
        isRoomLeader: false,
        accent: "rose",
      },
      "approval",
    );
    const owlInput = resolveOfficePelicanVisual(
      {
        memberKey: "bot-qa",
        alias: "审核官",
        title: "QA Review",
        isRoomLeader: false,
        accent: "rose",
      },
      "input",
    );
    const owlOffline = resolveOfficePelicanVisual(
      {
        memberKey: "bot-qa",
        alias: "审核官",
        title: "QA Review",
        isRoomLeader: false,
        accent: "rose",
      },
      "offline",
    );
    expect(owlIdle.sprite).toBe("qa-owl");
    expect(owlApproval.sprite).toBe("qa-owl");
    expect(owlInput.sprite).toBe("qa-owl");
    expect(owlOffline.sprite).toBe("qa-owl");

    const catVisual = resolveOfficePelicanVisual(
      { memberKey: "bot-ui", alias: "设计神", title: "UI Designer", isRoomLeader: false },
      "working",
    );
    expect(catVisual.sprite).toBe("design-cat");
    expect(catVisual.hueRotateDeg).toBe(0);
    expect(catVisual.mirrorX).toBe(false);

    const customAvatar =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    const overriddenVisual = resolveOfficePelicanVisual(
      {
        memberKey: "bot-overflow",
        alias: "溢出",
        title: "Overflow",
        isRoomLeader: false,
        resolvedVisual: {
          characterId: "panda-arch",
          imageUrl: "/panda.png",
          accent: "cyan",
          outfitColor: "#06b6d4",
          mirrorX: true,
          hueRotateDeg: 14,
          customAvatarDataUrl: customAvatar,
          isCustomOverride: true,
        },
      },
      "idle",
    );
    expect(overriddenVisual.sprite).toBe("panda-arch");
    expect(overriddenVisual.mirrorX).toBe(true);
    expect(overriddenVisual.hueRotateDeg).toBe(14);
    expect(overriddenVisual.customAvatarDataUrl).toBe(customAvatar);
  });

  it("detects stalled running members past 8 minutes and ignores idle members", () => {
    const now = Date.parse("2026-01-01T00:20:00.000Z");
    const runningOld = makeMember(1, {
      phase: "running",
      activeSince: "2026-01-01T00:05:00.000Z",
    });
    const runningFresh = makeMember(2, {
      phase: "running",
      activeSince: "2026-01-01T00:16:00.000Z",
    });
    const idleOld = makeMember(3, {
      phase: "idle",
      activeSince: "2026-01-01T00:01:00.000Z",
    });

    expect(isOfficeMemberStalled(runningOld, undefined, now)).toBe(true);
    expect(isOfficeMemberStalled(runningOld, now - OFFICE_STALLED_THRESHOLD_MS + 60_000, now)).toBe(
      false,
    );
    expect(isOfficeMemberStalled(runningFresh, undefined, now)).toBe(false);
    expect(isOfficeMemberStalled(idleOld, undefined, now)).toBe(false);
  });

  it("ranks triage queue approval > input > error > stalled and clears resolved failures", () => {
    const members = [makeMember(1), makeMember(2), makeMember(3), makeMember(4)];
    const timeline: RoomTimelineMessage[] = [
      {
        id: "user-1",
        kind: "user",
        text: "go",
        createdAt: "2026-01-01T00:00:00.000Z",
        targetMemberKeys: ["bot-1", "bot-2"],
        broadcastAll: false,
        routedToDefaultOwner: false,
        deliveries: [
          {
            memberKey: "bot-1",
            ref: members[0]!.member.ref,
            alias: "bot1",
            commandId: "cmd-1",
            messageId: "msg-1",
            status: "failed",
            error: "Connection dropped",
            updatedAt: "2026-01-01T00:00:01.000Z",
          },
          {
            memberKey: "bot-2",
            ref: members[1]!.member.ref,
            alias: "bot2",
            commandId: "cmd-2",
            messageId: "msg-2",
            status: "failed",
            error: "Old failure",
            updatedAt: "2026-01-01T00:00:01.000Z",
          },
        ],
      },
      {
        id: "asst-2",
        kind: "assistant",
        memberKey: "bot-2",
        ref: members[1]!.member.ref,
        alias: "bot2",
        runId: "run-2",
        sourceItemId: "item-2",
        fromStandaloneThread: false,
        text: "Recovered",
        streaming: false,
        createdAt: "2026-01-01T00:01:00.000Z",
      },
    ];

    const failed = findLatestFailedDeliveries(
      timeline,
      new Set(members.map(({ member }) => member.key)),
    );
    expect(failed.has("bot-1")).toBe(true);
    expect(failed.has("bot-2")).toBe(false);

    const statusByKey = new Map<string, OfficeSeatStatus>([
      ["bot-1", deriveOfficeSeatStatus(members[0]!, "none", false, failed.has("bot-1"))],
      ["bot-2", "stalled"],
      ["bot-3", "approval"],
      ["bot-4", "input"],
    ]);
    const queue = deriveOfficeTriageQueue(members, statusByKey, failed);
    expect(queue.map((t) => `${t.kind}:${t.memberKey}`)).toEqual([
      "approval:bot-3",
      "input:bot-4",
      "error:bot-1",
      "stalled:bot-2",
    ]);
  });

  it("derives SVG relay arc path between two visible cabin desks", () => {
    const members = [makeMember(1), makeMember(2), makeMember(3)];
    const relayMsg: RoomUserMessage = {
      id: "user-relay",
      kind: "user",
      text: "relay",
      createdAt: "2026-01-01T00:00:00.000Z",
      targetMemberKeys: ["bot-1", "bot-2"],
      broadcastAll: false,
      routedToDefaultOwner: false,
      deliveries: [],
      relay: {
        status: "running",
        currentStepIndex: 1,
        steps: [
          {
            memberKey: "bot-1",
            alias: "bot1",
            ref: members[0]!.member.ref,
            instruction: "step 1",
            status: "completed",
          },
          {
            memberKey: "bot-2",
            alias: "bot2",
            ref: members[1]!.member.ref,
            instruction: "step 2",
            status: "running",
          },
        ],
      },
    };

    const arc = deriveOfficeRelayArc(relayMsg, members);
    expect(arc).not.toBeNull();
    expect(arc?.fromSlotIndex).toBe(0);
    expect(arc?.toSlotIndex).toBe(1);
    expect(arc?.path).toMatch(/^M \d+ \d+ Q \d+ \d+ \d+ \d+$/);
  });

  it("swaps custom seat order cleanly, ignores stale keys, appends new members, and detects default parity", () => {
    const members = Array.from({ length: 4 }, (_, i) => makeMember(i + 1));
    expect(hasCustomSeatOrderDifference(members, [])).toBe(false);

    const swapped = swapSeatOrder(members, undefined, "bot-1", "bot-4");
    expect(swapped).toEqual(["bot-4", "bot-2", "bot-3", "bot-1"]);
    expect(hasCustomSeatOrderDifference(members, swapped)).toBe(true);

    const withStaleAndNew = applyCustomSeatOrder(
      [...members, makeMember(5)],
      ["ghost-99", ...swapped],
    );
    expect(withStaleAndNew.map(({ member }) => member.key)).toEqual([
      "bot-4",
      "bot-2",
      "bot-3",
      "bot-1",
      "bot-5",
    ]);

    const restored = swapSeatOrder(members, swapped, "bot-1", "bot-4");
    expect(hasCustomSeatOrderDifference(members, restored)).toBe(false);
  });

  it("resolves nearest desk slot hit testing for pointer drag-and-drop", () => {
    const slot2 = OFFICE_DESK_SLOTS[2]!;
    const slot5 = OFFICE_DESK_SLOTS[5]!;
    expect(findNearestDeskSlot(slot2.cx + 12, slot2.deskY - 25, 6)).toBe(2);
    expect(findNearestDeskSlot(slot5.cx - 10, slot5.deskY - 40, 6)).toBe(5);
    expect(findNearestDeskSlot(50, 50, 6)).toBeNull();
  });

  it("computes wall screen operational telemetry and earliest active timer", () => {
    const members = [
      makeMember(1, { phase: "running", activeSince: "2026-01-01T00:05:00.000Z" }),
      makeMember(2, { phase: "running", activeSince: "2026-01-01T00:02:00.000Z" }),
      makeMember(3, { phase: "approval" }),
      makeMember(4, { phase: "idle" }),
      makeMember(5, { phase: "idle" }),
      makeMember(6, { phase: "offline" }),
    ];
    const statusByKey = new Map<string, OfficeSeatStatus>([
      ["bot-1", "working"],
      ["bot-2", "stalled"],
      ["bot-3", "approval"],
      ["bot-4", "idle"],
      ["bot-5", "idle"],
      ["bot-6", "offline"],
    ]);
    const timeline: RoomTimelineMessage[] = [
      {
        id: "asst-4",
        kind: "assistant",
        memberKey: "bot-4",
        ref: members[3]!.member.ref,
        alias: "bot4",
        runId: "run-4",
        sourceItemId: "item-4",
        fromStandaloneThread: false,
        text: "Done!",
        streaming: false,
        createdAt: "2026-01-01T00:04:00.000Z",
      },
    ];

    const telemetry = deriveOfficeTelemetry(members, statusByKey, timeline);
    expect(telemetry.runningCount).toBe(2);
    expect(telemetry.stalledCount).toBe(1);
    expect(telemetry.approvalCount).toBe(1);
    expect(telemetry.inputCount).toBe(0);
    expect(telemetry.completedCount).toBe(1);
    expect(telemetry.idleCount).toBe(1);
    expect(telemetry.activeTimer?.activeSince).toBe("2026-01-01T00:02:00.000Z");

    // Input-only members must NOT be counted as approvals.
    const inputOnlyMembers = [makeMember(1, { phase: "input" })];
    const inputOnlyTelemetry = deriveOfficeTelemetry(
      inputOnlyMembers,
      new Map([["bot-1", "input"]]),
      [],
    );
    expect(inputOnlyTelemetry.approvalCount).toBe(0);
    expect(inputOnlyTelemetry.inputCount).toBe(1);
  });

  it("derives wall digest preferring active relay, then latest race/relay round", () => {
    const members = [makeMember(1), makeMember(2)];
    const completedRelayMsg: RoomUserMessage = {
      id: "user-relay-1",
      kind: "user",
      text: "@bot1 -> @bot2",
      createdAt: "2026-01-01T00:00:00.000Z",
      targetMemberKeys: ["bot-1", "bot-2"],
      broadcastAll: false,
      routedToDefaultOwner: false,
      deliveries: [],
      relay: {
        status: "completed",
        currentStepIndex: 1,
        steps: [
          {
            memberKey: "bot-1",
            alias: "bot1",
            ref: members[0]!.member.ref,
            instruction: "",
            status: "completed",
          },
          {
            memberKey: "bot-2",
            alias: "bot2",
            ref: members[1]!.member.ref,
            instruction: "",
            status: "completed",
          },
        ],
      },
    };
    const raceMsg: RoomUserMessage = {
      id: "user-race-2",
      kind: "user",
      text: "@bot1 @bot2 compare",
      createdAt: "2026-01-01T00:02:00.000Z",
      targetMemberKeys: ["bot-1", "bot-2"],
      broadcastAll: false,
      routedToDefaultOwner: false,
      deliveries: [],
      winnerMemberKey: "bot-2",
    };
    const raceRound: RoomRaceRound = {
      roundKey: "user-race-2",
      userMessageId: "user-race-2",
      winnerMemberKey: "bot-2",
      members: [
        {
          memberKey: "bot-1",
          alias: "bot1",
          status: "completed",
          rank: 2,
          durationMs: 2200,
          assistantMessages: [],
        },
        {
          memberKey: "bot-2",
          alias: "bot2",
          status: "completed",
          rank: 1,
          durationMs: 1400,
          assistantMessages: [],
        },
      ],
    };

    expect(deriveOfficeWallDigest(null, [completedRelayMsg], [])).toEqual({
      kind: "recent_relay",
      status: "completed",
      chainLabel: "@bot1 → @bot2",
    });

    expect(deriveOfficeWallDigest(null, [completedRelayMsg, raceMsg], [raceRound])).toEqual({
      kind: "recent_race",
      completedCount: 2,
      totalCount: 2,
      winnerAlias: "bot2",
    });
  });

  it("exposes all 3 office atmosphere palettes and handles storage helpers safely in node", () => {
    expect(OFFICE_THEMES).toEqual(["cyber", "warm", "midnight"]);
    for (const id of OFFICE_THEMES) {
      expect(OFFICE_THEME_PALETTES[id].id).toBe(id);
      expect(OFFICE_THEME_PALETTES[id].wallPrimary).toBeTruthy();
    }
    expect(readStoredOfficeTheme()).toBe("cyber");
    writeStoredOfficeTheme("warm");
    expect(readStoredOfficeSeatOrder("room-a")).toEqual([]);
    writeStoredOfficeSeatOrder("room-a", ["bot-2", "bot-1"]);
  });
});
