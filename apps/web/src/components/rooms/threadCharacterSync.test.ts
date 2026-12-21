import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import type { ChatRoom } from "~/state/rooms/types";
import {
  buildSidebarCharacterHints,
  resolveAllRoomVisuals,
  resolveRoomMemberVisuals,
} from "./threadCharacterSync";

const ENV_ID = EnvironmentId.make("env-sync");

function makeRoom(
  id: string,
  defaultOwnerKey: string | null,
  members: Array<{
    key: string;
    alias: string;
    title: string;
    accent?: "blue" | "emerald" | "rose";
  }>,
): ChatRoom {
  return {
    id,
    name: id,
    description: "",
    defaultOwnerKey,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    members: members.map((m) => ({
      key: m.key,
      ref: { environmentId: ENV_ID, threadId: ThreadId.make(m.key) },
      alias: m.alias,
      fallbackTitle: m.title,
      fallbackProjectTitle: "Demo",
      accent: m.accent ?? "blue",
      joinedAt: "2026-01-01T00:00:00.000Z",
    })),
  };
}

describe("threadCharacterSync", () => {
  it("matches Sidebar character hints 1-to-1 with Room deduplicated visuals and propagates overrides", () => {
    const room = makeRoom("room-1", "t-leader", [
      { key: "t-leader", alias: "项目经理", title: "项目经理", accent: "blue" },
      { key: "t-qa", alias: "审核官", title: "QA Review", accent: "rose" },
      { key: "t-a", alias: "小甲", title: "普通讨论 A", accent: "emerald" },
      { key: "t-b", alias: "小乙", title: "普通讨论 B", accent: "blue" },
    ]);
    const customPng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    const overrides = {
      "t-a": {
        characterId: "redpanda-art" as const,
        accent: "amber" as const,
        customAvatarDataUrl: customPng,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    };
    const roomVisuals = resolveRoomMemberVisuals(room.members, room.defaultOwnerKey, overrides);
    const sidebarHints = buildSidebarCharacterHints({
      rooms: [room],
      threads: room.members.map((m) => ({
        key: m.key,
        title: m.fallbackTitle,
        projectKey: "proj-1",
      })),
      overrides,
    });

    for (const member of room.members) {
      const roomVisual = roomVisuals.get(member.key)!;
      const hint = sidebarHints.get(member.key)!;
      expect(hint.characterId).toBe(roomVisual.characterId);
      expect(hint.accent).toBe(roomVisual.accent);
      expect(hint.mirrorX).toBe(roomVisual.mirrorX);
      expect(hint.hueRotateDeg).toBe(roomVisual.hueRotateDeg);
      expect(hint.customAvatarDataUrl).toBe(roomVisual.customAvatarDataUrl);
    }
    expect(sidebarHints.get("t-leader")?.isRoomLeader).toBe(true);
    expect(sidebarHints.get("t-leader")?.characterId).toBe("boss-pelican");
    expect(sidebarHints.get("t-a")?.customAvatarDataUrl).toBe(customPng);
  });

  it("prefers leader status when a thread is leader in a later room and deduplicates non-room project cohorts", () => {
    const roomA = makeRoom("room-a", "t-other", [
      { key: "t-other", alias: "大队长", title: "Other Leader" },
      { key: "t-dual", alias: "开发", title: "Dual Member" },
    ]);
    const roomB = makeRoom("room-b", "t-dual", [
      { key: "t-dual", alias: "开发", title: "Dual Member" },
    ]);

    const nonRoomThreads = Array.from({ length: 16 }, (_, i) => ({
      key: `solo-${i + 1}`,
      title: `日常闲聊 ${i + 1}`,
      projectKey: "proj-solo",
    }));

    const hints = buildSidebarCharacterHints({
      rooms: [roomA, roomB],
      threads: [
        { key: "t-other", title: "Other Leader", projectKey: "proj-room" },
        { key: "t-dual", title: "Dual Member", projectKey: "proj-room" },
        ...nonRoomThreads,
      ],
      overrides: {},
    });

    // t-dual is leader in roomB, so sidebar keeps Boss Pelican.
    expect(hints.get("t-dual")?.isRoomLeader).toBe(true);
    expect(hints.get("t-dual")?.characterId).toBe("boss-pelican");

    // First 15 non-room threads in the same project get 15 distinct non-boss species; 16th gets mirrorX.
    const firstFifteen = new Set<string>();
    for (let i = 1; i <= 15; i += 1) {
      const hint = hints.get(`solo-${i}`)!;
      expect(hint.characterId).not.toBe("boss-pelican");
      expect(hint.mirrorX).toBe(false);
      firstFifteen.add(hint.characterId!);
    }
    expect(firstFifteen.size).toBe(15);
    expect(hints.get("solo-16")?.mirrorX).toBe(true);
  });

  it("prevents collisions between room members and non-room threads in the same project and uses live titles", () => {
    const room = makeRoom("room-fe", "t-leader", [
      { key: "t-leader", alias: "项目经理", title: "Project Lead" },
      { key: "t-fe-in-room", alias: "小甲", title: "Frontend" },
    ]);

    const hints = buildSidebarCharacterHints({
      rooms: [room],
      threads: [
        { key: "t-leader", title: "Project Lead", projectKey: "proj-shared" },
        { key: "t-fe-in-room", title: "Frontend", projectKey: "proj-shared" },
        { key: "t-fe-outside", title: "Frontend", projectKey: "proj-shared" },
      ],
      overrides: {},
    });

    expect(hints.get("t-fe-in-room")?.characterId).toBe("dev-raccoon");
    expect(hints.get("t-fe-outside")?.characterId).not.toBe("dev-raccoon");
    expect(hints.get("t-fe-outside")?.characterId).not.toBe("boss-pelican");

    // Live title update (Frontend -> Security) updates room list visuals immediately.
    const liveVisuals = resolveRoomMemberVisuals(
      room.members,
      room.defaultOwnerKey,
      {},
      new Map([["t-fe-in-room", "Security"]]),
    );
    expect(liveVisuals.get("t-fe-in-room")?.characterId).toBe("penguin-sec");
  });

  it("prevents collisions between threads in the same project that belong to two different rooms across all surfaces", () => {
    const room1 = makeRoom("room-1", "t-l1", [
      { key: "t-l1", alias: "队长1", title: "Lead 1" },
      { key: "t-fe-1", alias: "成员甲", title: "Frontend" },
    ]);
    const room2 = makeRoom("room-2", "t-l2", [
      { key: "t-l2", alias: "队长2", title: "Lead 2" },
      { key: "t-fe-2", alias: "成员乙", title: "Frontend" },
    ]);

    const resolved = resolveAllRoomVisuals({
      rooms: [room1, room2],
      threads: [
        { key: "t-l1", title: "Lead 1", projectKey: "proj-same" },
        { key: "t-l2", title: "Lead 2", projectKey: "proj-same" },
        { key: "t-fe-1", title: "Frontend", projectKey: "proj-same" },
        { key: "t-fe-2", title: "Frontend", projectKey: "proj-same" },
      ],
      overrides: {},
    });

    const fe1Room = resolved.byRoomId.get("room-1")?.get("t-fe-1");
    const fe2Room = resolved.byRoomId.get("room-2")?.get("t-fe-2");
    const fe1Sidebar = resolved.sidebarHints.get("t-fe-1");
    const fe2Sidebar = resolved.sidebarHints.get("t-fe-2");

    expect(fe1Room?.characterId).toBe("dev-raccoon");
    expect(fe2Room?.characterId).not.toBe("dev-raccoon");
    expect(fe2Room?.characterId).not.toBe("boss-pelican");
    // Sidebar and room surfaces match 1-to-1 for both rooms.
    expect(fe1Sidebar?.characterId).toBe(fe1Room?.characterId);
    expect(fe2Sidebar?.characterId).toBe(fe2Room?.characterId);
  });

  it("applies overflow variants to the 16th same-project member split across rooms and preserves overflow visuals across multiple rooms", () => {
    const firstEight = Array.from({ length: 8 }, (_, idx) => ({
      key: `t-p-${idx + 1}`,
      alias: `甲${idx + 1}`,
      title: `普通成员 ${idx + 1}`,
    }));
    const nextEight = Array.from({ length: 8 }, (_, idx) => ({
      key: `t-p-${idx + 9}`,
      alias: `乙${idx + 9}`,
      title: `普通成员 ${idx + 9}`,
    }));

    const roomA = makeRoom("room-a", "t-lead-a", [
      { key: "t-lead-a", alias: "队长A", title: "Lead A" },
      ...firstEight,
    ]);
    const roomB = makeRoom("room-b", "t-lead-b", [
      { key: "t-lead-b", alias: "队长B", title: "Lead B" },
      ...nextEight,
    ]);
    // Share the 16th overflow member (t-p-16) into a 3rd room too.
    const roomC = makeRoom("room-c", "t-lead-c", [
      { key: "t-lead-c", alias: "队长C", title: "Lead C" },
      { key: "t-p-16", alias: "乙16", title: "普通成员 16" },
    ]);

    const resolved = resolveAllRoomVisuals({
      rooms: [roomA, roomB, roomC],
      threads: [
        { key: "t-lead-a", title: "Lead A", projectKey: "proj-merged" },
        { key: "t-lead-b", title: "Lead B", projectKey: "proj-merged" },
        { key: "t-lead-c", title: "Lead C", projectKey: "proj-merged" },
        ...firstEight.map((m) => ({ key: m.key, title: m.title, projectKey: "proj-merged" })),
        ...nextEight.map((m) => ({ key: m.key, title: m.title, projectKey: "proj-merged" })),
      ],
      overrides: {},
    });

    const firstFifteenSpecies = new Set<string>();
    for (let i = 1; i <= 15; i += 1) {
      const key = `t-p-${i}`;
      const hint = resolved.sidebarHints.get(key)!;
      expect(hint.characterId).not.toBe("boss-pelican");
      expect(hint.mirrorX).toBe(false);
      firstFifteenSpecies.add(hint.characterId!);
    }
    expect(firstFifteenSpecies.size).toBe(15);

    // 16th member in roomB MUST receive overflow variant (mirrorX + hueRotateDeg) AND keep it in roomC & Sidebar.
    const sixteenthInRoomB = resolved.byRoomId.get("room-b")?.get("t-p-16");
    const sixteenthInRoomC = resolved.byRoomId.get("room-c")?.get("t-p-16");
    const sixteenthInSidebar = resolved.sidebarHints.get("t-p-16");
    expect(sixteenthInRoomB?.mirrorX).toBe(true);
    expect(sixteenthInRoomB?.hueRotateDeg).not.toBe(0);
    expect(sixteenthInRoomC).toEqual(sixteenthInRoomB);
    expect(sixteenthInSidebar?.mirrorX).toBe(true);
    expect(sixteenthInSidebar?.hueRotateDeg).toBe(sixteenthInRoomB?.hueRotateDeg);
  });

  it("does not trigger premature overflow in a mixed-project room when each project individually has fewer than 15 members", () => {
    const projXPrior = Array.from({ length: 8 }, (_, idx) => ({
      key: `x-${idx + 1}`,
      alias: `X${idx + 1}`,
      title: `项目X成员 ${idx + 1}`,
    }));
    const projYPrior = Array.from({ length: 7 }, (_, idx) => ({
      key: `y-${idx + 1}`,
      alias: `Y${idx + 1}`,
      title: `项目Y成员 ${idx + 1}`,
    }));

    const roomX = makeRoom("room-x", "x-lead", [
      { key: "x-lead", alias: "X队长", title: "Lead X" },
      ...projXPrior,
    ]);
    const roomY = makeRoom("room-y", "y-lead", [
      { key: "y-lead", alias: "Y队长", title: "Lead Y" },
      ...projYPrior,
    ]);
    const mixedRoom = makeRoom("room-mixed", "m-lead", [
      { key: "m-lead", alias: "混合队长", title: "Lead Mixed" },
      { key: "x-9", alias: "X9", title: "项目X成员 9" },
      { key: "y-8", alias: "Y8", title: "项目Y成员 8" },
    ]);

    const resolved = resolveAllRoomVisuals({
      rooms: [roomX, roomY, mixedRoom],
      threads: [
        { key: "x-lead", title: "Lead X", projectKey: "proj-x" },
        { key: "y-lead", title: "Lead Y", projectKey: "proj-y" },
        { key: "m-lead", title: "Lead Mixed", projectKey: "proj-x" },
        ...projXPrior.map((m) => ({ key: m.key, title: m.title, projectKey: "proj-x" })),
        ...projYPrior.map((m) => ({ key: m.key, title: m.title, projectKey: "proj-y" })),
        { key: "x-9", title: "项目X成员 9", projectKey: "proj-x" },
        { key: "y-8", title: "项目Y成员 8", projectKey: "proj-y" },
      ],
      overrides: {},
    });

    const x9 = resolved.byRoomId.get("room-mixed")?.get("x-9");
    const y8 = resolved.byRoomId.get("room-mixed")?.get("y-8");
    expect(x9?.mirrorX).toBe(false);
    expect(x9?.hueRotateDeg).toBe(0);
    expect(y8?.mirrorX).toBe(false);
    expect(y8?.hueRotateDeg).toBe(0);
    expect(x9?.characterId).not.toBe(y8?.characterId);
  });

  it("prevents member ordering in a mixed-project room from starving a 14-used project's 15th slot", () => {
    const projXFourteen = Array.from({ length: 14 }, (_, idx) => ({
      key: `x-prior-${idx + 1}`,
      alias: `XP${idx + 1}`,
      title: `普通成员 ${idx + 1}`,
    }));
    const roomX = makeRoom("room-x14", "x-lead", [
      { key: "x-lead", alias: "X队长", title: "Lead X" },
      ...projXFourteen,
    ]);
    // Put Project Y's Frontend member BEFORE Project X's 15th member.
    const mixedRoom = makeRoom("room-order", "m-lead", [
      { key: "m-lead", alias: "混合队长", title: "Lead Mixed" },
      { key: "y-fe", alias: "Y前端", title: "Frontend" },
      { key: "x-15", alias: "X15", title: "普通成员 15" },
    ]);

    const resolved = resolveAllRoomVisuals({
      rooms: [roomX, mixedRoom],
      threads: [
        { key: "x-lead", title: "Lead X", projectKey: "proj-x" },
        { key: "m-lead", title: "Lead Mixed", projectKey: "proj-y" },
        ...projXFourteen.map((m) => ({ key: m.key, title: m.title, projectKey: "proj-x" })),
        { key: "y-fe", title: "Frontend", projectKey: "proj-y" },
        { key: "x-15", title: "普通成员 15", projectKey: "proj-x" },
      ],
      overrides: {},
    });

    const yFe = resolved.byRoomId.get("room-order")?.get("y-fe");
    const x15 = resolved.byRoomId.get("room-order")?.get("x-15");
    expect(x15?.mirrorX).toBe(false);
    expect(x15?.hueRotateDeg).toBe(0);
    expect(yFe?.mirrorX).toBe(false);
    expect(yFe?.hueRotateDeg).toBe(0);
    expect(x15?.characterId).not.toBe(yFe?.characterId);
  });

  it("deduplicates two cross-project members with identical keywords when merged into a third room and keeps one canonical visual across all surfaces", () => {
    const room1 = makeRoom("room-p1", "l1", [
      { key: "l1", alias: "队长1", title: "Lead 1" },
      { key: "fe-p1", alias: "甲前端", title: "Frontend" },
    ]);
    const room2 = makeRoom("room-p2", "l2", [
      { key: "l2", alias: "队长2", title: "Lead 2" },
      { key: "fe-p2", alias: "乙前端", title: "Frontend" },
    ]);
    const mergedRoom = makeRoom("room-merged", "l3", [
      { key: "l3", alias: "队长3", title: "Lead 3" },
      { key: "fe-p1", alias: "甲前端", title: "Frontend" },
      { key: "fe-p2", alias: "乙前端", title: "Frontend" },
    ]);

    const resolved = resolveAllRoomVisuals({
      rooms: [room1, room2, mergedRoom],
      threads: [
        { key: "l1", title: "Lead 1", projectKey: "proj-1" },
        { key: "l2", title: "Lead 2", projectKey: "proj-2" },
        { key: "l3", title: "Lead 3", projectKey: "proj-3" },
        { key: "fe-p1", title: "Frontend", projectKey: "proj-1" },
        { key: "fe-p2", title: "Frontend", projectKey: "proj-2" },
      ],
      overrides: {},
    });

    const p1InRoom1 = resolved.byRoomId.get("room-p1")?.get("fe-p1");
    const p2InRoom2 = resolved.byRoomId.get("room-p2")?.get("fe-p2");
    const p1InMerged = resolved.byRoomId.get("room-merged")?.get("fe-p1");
    const p2InMerged = resolved.byRoomId.get("room-merged")?.get("fe-p2");

    expect(p1InRoom1?.characterId).toBe("dev-raccoon");
    expect(p2InRoom2?.characterId).not.toBe("dev-raccoon");
    expect(p2InRoom2?.characterId).not.toBe("boss-pelican");
    // Same thread keeps identical canonical visual across original room, merged room, and Sidebar.
    expect(p1InMerged).toEqual(p1InRoom1);
    expect(p2InMerged).toEqual(p2InRoom2);
    expect(resolved.sidebarHints.get("fe-p1")?.characterId).toBe(p1InRoom1?.characterId);
    expect(resolved.sidebarHints.get("fe-p2")?.characterId).toBe(p2InRoom2?.characterId);
  });

  it("finds a feasible collision-free base matching via augmenting paths even when free-species counts tie", () => {
    // Project X uses 13 species (leaving 2 free: dev-raccoon + qa-owl).
    // Project Y uses 13 species (leaving 2 free: dev-raccoon + design-cat).
    const xPrior = Array.from({ length: 13 }, (_, idx) => ({
      key: `xp-${idx + 1}`,
      alias: `XP${idx + 1}`,
      title: `普通X ${idx + 1}`,
    }));
    const yPrior = Array.from({ length: 13 }, (_, idx) => ({
      key: `yp-${idx + 1}`,
      alias: `YP${idx + 1}`,
      title: `普通Y ${idx + 1}`,
    }));

    const roomX = makeRoom("room-x13", "xl", [
      { key: "xl", alias: "X队长", title: "Lead X" },
      ...xPrior,
    ]);
    const roomY = makeRoom("room-y13", "yl", [
      { key: "yl", alias: "Y队长", title: "Lead Y" },
      ...yPrior,
    ]);
    // Lock X's 13 prior species to everything except dev-raccoon & qa-owl,
    // and Y's 13 prior species to everything except dev-raccoon & design-cat.
    const allTeammates = [
      "qa-owl",
      "design-cat",
      "dev-raccoon",
      "biz-fox",
      "intel-collie",
      "ops-shiba",
      "guru-capybara",
      "panda-arch",
      "corgi-growth",
      "redpanda-art",
      "penguin-sec",
      "koala-docs",
      "alpaca-data",
      "rabbit-fast",
      "snowleopard-ops",
    ] as const;
    const xTaken = allTeammates.filter((id) => id !== "dev-raccoon" && id !== "qa-owl");
    const yTaken = allTeammates.filter((id) => id !== "dev-raccoon" && id !== "design-cat");
    const overrides: Record<
      string,
      { readonly characterId: (typeof allTeammates)[number]; readonly updatedAt: string }
    > = {};
    xPrior.forEach((m, i) => {
      overrides[m.key] = { characterId: xTaken[i]!, updatedAt: "2026-01-01T00:00:00.000Z" };
    });
    yPrior.forEach((m, i) => {
      overrides[m.key] = { characterId: yTaken[i]!, updatedAt: "2026-01-01T00:00:00.000Z" };
    });

    // Put X first (claims dev-raccoon initially), followed by Y1 and Y2 (both need {dev-raccoon, design-cat}).
    const mixedRoom = makeRoom("room-augment", "ml", [
      { key: "ml", alias: "混队长", title: "Lead M" },
      { key: "x-new", alias: "X新", title: "Frontend" },
      { key: "y-new-1", alias: "Y新1", title: "Frontend" },
      { key: "y-new-2", alias: "Y新2", title: "Design" },
    ]);

    const resolved = resolveAllRoomVisuals({
      rooms: [roomX, roomY, mixedRoom],
      threads: [
        { key: "xl", title: "Lead X", projectKey: "proj-x" },
        { key: "yl", title: "Lead Y", projectKey: "proj-y" },
        { key: "ml", title: "Lead M", projectKey: "proj-z" },
        ...xPrior.map((m) => ({ key: m.key, title: m.title, projectKey: "proj-x" })),
        ...yPrior.map((m) => ({ key: m.key, title: m.title, projectKey: "proj-y" })),
        { key: "x-new", title: "Frontend", projectKey: "proj-x" },
        { key: "y-new-1", title: "Frontend", projectKey: "proj-y" },
        { key: "y-new-2", title: "Design", projectKey: "proj-y" },
      ],
      overrides,
    });

    const xNew = resolved.byRoomId.get("room-augment")?.get("x-new");
    const yNew1 = resolved.byRoomId.get("room-augment")?.get("y-new-1");
    const yNew2 = resolved.byRoomId.get("room-augment")?.get("y-new-2");
    expect(xNew?.mirrorX).toBe(false);
    expect(yNew1?.mirrorX).toBe(false);
    expect(yNew2?.mirrorX).toBe(false);
    expect(new Set([xNew?.characterId, yNew1?.characterId, yNew2?.characterId]).size).toBe(3);
  });

  it("preserves hue-only overflow variants (copyIndex=2, mirrorX=false) when shared into a second room", () => {
    const thirtyOne = Array.from({ length: 31 }, (_, idx) => ({
      key: `m-${idx + 1}`,
      alias: `成${idx + 1}`,
      title: `成员 ${idx + 1}`,
    }));
    const bigRoom = makeRoom("room-31", "big-lead", [
      { key: "big-lead", alias: "大队长", title: "Big Lead" },
      ...thirtyOne,
    ]);
    const secondRoom = makeRoom("room-follow", "follow-lead", [
      { key: "follow-lead", alias: "二队长", title: "Follow Lead" },
      { key: "m-1", alias: "成1", title: "成员 1" },
      { key: "m-31", alias: "成31", title: "成员 31" },
    ]);

    const resolved = resolveAllRoomVisuals({
      rooms: [bigRoom, secondRoom],
      threads: [
        { key: "big-lead", title: "Big Lead", projectKey: "proj-big" },
        { key: "follow-lead", title: "Follow Lead", projectKey: "proj-big" },
        ...thirtyOne.map((m) => ({ key: m.key, title: m.title, projectKey: "proj-big" })),
      ],
      overrides: {},
    });

    const m31InBig = resolved.byRoomId.get("room-31")?.get("m-31");
    const m31InSecond = resolved.byRoomId.get("room-follow")?.get("m-31");
    expect(m31InBig?.mirrorX).toBe(false);
    expect(m31InBig?.hueRotateDeg).not.toBe(0);
    expect(m31InSecond).toEqual(m31InBig);
  });

  it("reserves manual overrides globally so a later room's manual pick never collides with an earlier room's auto pick", () => {
    const room1 = makeRoom("room-1", "l1", [
      { key: "l1", alias: "队长1", title: "Lead 1" },
      { key: "auto-fe", alias: "自动前端", title: "Frontend" },
    ]);
    const room2 = makeRoom("room-2", "l2", [
      { key: "l2", alias: "队长2", title: "Lead 2" },
      { key: "manual-fe", alias: "手动前端", title: "Frontend" },
    ]);
    const merged = makeRoom("room-3", "l3", [
      { key: "l3", alias: "队长3", title: "Lead 3" },
      { key: "auto-fe", alias: "自动前端", title: "Frontend" },
      { key: "manual-fe", alias: "手动前端", title: "Frontend" },
    ]);

    const resolved = resolveAllRoomVisuals({
      rooms: [room1, room2, merged],
      threads: [
        { key: "l1", title: "Lead 1", projectKey: "proj-1" },
        { key: "l2", title: "Lead 2", projectKey: "proj-2" },
        { key: "l3", title: "Lead 3", projectKey: "proj-3" },
        { key: "auto-fe", title: "Frontend", projectKey: "proj-1" },
        { key: "manual-fe", title: "Frontend", projectKey: "proj-2" },
      ],
      overrides: {
        "manual-fe": { characterId: "dev-raccoon", updatedAt: "2026-01-01T00:00:00.000Z" },
      },
    });

    const autoInRoom1 = resolved.byRoomId.get("room-1")?.get("auto-fe");
    const autoInMerged = resolved.byRoomId.get("room-3")?.get("auto-fe");
    const manualInMerged = resolved.byRoomId.get("room-3")?.get("manual-fe");
    expect(manualInMerged?.characterId).toBe("dev-raccoon");
    expect(autoInRoom1?.characterId).not.toBe("dev-raccoon");
    expect(autoInMerged).toEqual(autoInRoom1);
    expect(resolved.sidebarHints.get("auto-fe")?.characterId).toBe(autoInRoom1?.characterId);
  });

  it("avoids premature overflow regardless of room processing order across overlapping rooms", () => {
    const xPrior = Array.from({ length: 14 }, (_, idx) => ({
      key: `xo-${idx + 1}`,
      alias: `XO${idx + 1}`,
      title: `普通X ${idx + 1}`,
    }));
    // Put Room Y (with y-fe) BEFORE Room X (14 members) and Room Shared (y-fe + x-15).
    const roomY = makeRoom("room-y-first", "yl", [
      { key: "yl", alias: "Y队长", title: "Lead Y" },
      { key: "y-fe", alias: "Y前端", title: "Frontend" },
    ]);
    const roomX = makeRoom("room-x-second", "xl", [
      { key: "xl", alias: "X队长", title: "Lead X" },
      ...xPrior,
    ]);
    const sharedRoom = makeRoom("room-shared", "sl", [
      { key: "sl", alias: "合队长", title: "Lead S" },
      { key: "y-fe", alias: "Y前端", title: "Frontend" },
      { key: "x-15", alias: "X15", title: "普通X 15" },
    ]);

    const resolved = resolveAllRoomVisuals({
      rooms: [roomY, roomX, sharedRoom],
      threads: [
        { key: "yl", title: "Lead Y", projectKey: "proj-y" },
        { key: "xl", title: "Lead X", projectKey: "proj-x" },
        { key: "sl", title: "Lead S", projectKey: "proj-s" },
        { key: "y-fe", title: "Frontend", projectKey: "proj-y" },
        ...xPrior.map((m) => ({ key: m.key, title: m.title, projectKey: "proj-x" })),
        { key: "x-15", title: "普通X 15", projectKey: "proj-x" },
      ],
      overrides: {},
    });

    const yInRoomY = resolved.byRoomId.get("room-y-first")?.get("y-fe");
    const yInShared = resolved.byRoomId.get("room-shared")?.get("y-fe");
    const x15InShared = resolved.byRoomId.get("room-shared")?.get("x-15");
    expect(x15InShared?.mirrorX).toBe(false);
    expect(x15InShared?.hueRotateDeg).toBe(0);
    expect(yInShared?.mirrorX).toBe(false);
    expect(yInShared?.hueRotateDeg).toBe(0);
    expect(yInRoomY).toEqual(yInShared);
    expect(x15InShared?.characterId).not.toBe(yInShared?.characterId);
  });

  it("handles 2,000 threads in one project cleanly with 15 unique base species and overflow variants", () => {
    const threads = Array.from({ length: 2000 }, (_, idx) => ({
      key: `perf-t-${idx}`,
      title: `Thread ${idx}`,
      projectKey: "proj-huge",
    }));
    const hints = buildSidebarCharacterHints({
      rooms: [],
      threads,
      overrides: {},
    });
    expect(hints.size).toBe(2000);
    const firstFifteen = new Set<string>();
    for (let i = 0; i < 15; i += 1) {
      const hint = hints.get(`perf-t-${i}`)!;
      expect(hint.mirrorX).toBe(false);
      expect(hint.hueRotateDeg).toBe(0);
      firstFifteen.add(hint.characterId!);
    }
    expect(firstFifteen.size).toBe(15);
    expect(hints.get("perf-t-15")?.mirrorX).toBe(true);
  });

  it("simultaneously displaces two auto-assigned blockers across project and room cohorts to avoid premature overflow", () => {
    const projectManualSpecies = [
      "qa-owl",
      "design-cat",
      "biz-fox",
      "intel-collie",
      "ops-shiba",
      "guru-capybara",
      "panda-arch",
    ] as const;
    const roomManualSpecies = [
      "corgi-growth",
      "redpanda-art",
      "penguin-sec",
      "koala-docs",
      "alpaca-data",
      "rabbit-fast",
      "snowleopard-ops",
    ] as const;

    const overrides: Record<
      string,
      {
        readonly characterId:
          | (typeof projectManualSpecies)[number]
          | (typeof roomManualSpecies)[number];
        readonly updatedAt: string;
      }
    > = {};
    const projectManualMembers = projectManualSpecies.map((species, i) => {
      const key = `pm-${i + 1}`;
      overrides[key] = { characterId: species, updatedAt: "2026-01-01T00:00:00.000Z" };
      return { key, alias: `PM${i + 1}`, title: `Proj Manual ${i + 1}` };
    });
    const roomManualMembers = roomManualSpecies.map((species, i) => {
      const key = `rm-${i + 1}`;
      overrides[key] = { characterId: species, updatedAt: "2026-01-01T00:00:00.000Z" };
      return { key, alias: `RM${i + 1}`, title: `Room Manual ${i + 1}` };
    });

    // Room 1 puts an auto-assigned dev-raccoon in proj-target alongside 7 manual species.
    const roomProject = makeRoom("room-proj", "lp", [
      { key: "lp", alias: "P队长", title: "Lead P" },
      { key: "b-proj", alias: "项目前端", title: "Frontend" },
      ...projectManualMembers,
    ]);
    // Room 2 puts another auto-assigned dev-raccoon (different project) + the other 7 manual species + target.
    const roomTarget = makeRoom("room-target", "lt", [
      { key: "lt", alias: "T队长", title: "Lead T" },
      { key: "b-room", alias: "群前端", title: "Frontend" },
      ...roomManualMembers,
      { key: "target-fe", alias: "目标前端", title: "Frontend" },
    ]);

    const resolved = resolveAllRoomVisuals({
      rooms: [roomProject, roomTarget],
      threads: [
        { key: "lp", title: "Lead P", projectKey: "proj-lead-p" },
        { key: "lt", title: "Lead T", projectKey: "proj-lead-t" },
        { key: "b-proj", title: "Frontend", projectKey: "proj-target" },
        ...projectManualMembers.map((m) => ({
          key: m.key,
          title: m.title,
          projectKey: "proj-target",
        })),
        { key: "b-room", title: "Frontend", projectKey: "proj-other" },
        ...roomManualMembers.map((m) => ({
          key: m.key,
          title: m.title,
          projectKey: "proj-other-manual",
        })),
        { key: "target-fe", title: "Frontend", projectKey: "proj-target" },
      ],
      overrides,
    });

    const targetVisual = resolved.byRoomId.get("room-target")?.get("target-fe");
    const bProjVisual = resolved.byRoomId.get("room-proj")?.get("b-proj");
    const bRoomVisual = resolved.byRoomId.get("room-target")?.get("b-room");
    expect(targetVisual?.characterId).toBe("dev-raccoon");
    expect(targetVisual?.mirrorX).toBe(false);
    expect(targetVisual?.hueRotateDeg).toBe(0);
    expect(bProjVisual?.characterId).not.toBe("dev-raccoon");
    expect(bProjVisual?.mirrorX).toBe(false);
    expect(bRoomVisual?.characterId).not.toBe("dev-raccoon");
    expect(bRoomVisual?.mirrorX).toBe(false);
  });

  it("does not double-count manual species overrides in non-room projects when computing the 16th overflow tier", () => {
    const allFifteenTeammates = [
      "qa-owl",
      "design-cat",
      "dev-raccoon",
      "biz-fox",
      "intel-collie",
      "ops-shiba",
      "guru-capybara",
      "panda-arch",
      "corgi-growth",
      "redpanda-art",
      "penguin-sec",
      "koala-docs",
      "alpaca-data",
      "rabbit-fast",
      "snowleopard-ops",
    ] as const;

    const overrides: Record<
      string,
      { readonly characterId: (typeof allFifteenTeammates)[number]; readonly updatedAt: string }
    > = {};
    const manualThreads = allFifteenTeammates.map((species, idx) => {
      const key = `solo-manual-${idx + 1}`;
      overrides[key] = { characterId: species, updatedAt: "2026-01-01T00:00:00.000Z" };
      return { key, title: `Manual ${idx + 1}`, projectKey: "proj-solo" };
    });
    const sixteenth = { key: "solo-auto-16", title: "Auto 16", projectKey: "proj-solo" };

    const manualHints = buildSidebarCharacterHints({
      rooms: [],
      threads: [...manualThreads, sixteenth],
      overrides,
    });
    const autoHints = buildSidebarCharacterHints({
      rooms: [],
      threads: [
        ...allFifteenTeammates.map((_, idx) => ({
          key: `solo-auto-${idx + 1}`,
          title: `Auto ${idx + 1}`,
          projectKey: "proj-solo",
        })),
        sixteenth,
      ],
      overrides: {},
    });

    const sixteenthAfterManual = manualHints.get("solo-auto-16");
    const sixteenthAfterAuto = autoHints.get("solo-auto-16");
    // Both must land on tier-1 overflow (mirrored, +18° hue) rather than tier-2 (-22° unmirrored).
    expect(sixteenthAfterManual?.mirrorX).toBe(true);
    expect(sixteenthAfterManual?.hueRotateDeg).toBe(18);
    expect(sixteenthAfterManual?.mirrorX).toBe(sixteenthAfterAuto?.mirrorX);
    expect(sixteenthAfterManual?.hueRotateDeg).toBe(sixteenthAfterAuto?.hueRotateDeg);
  });

  it("does not leak a saved boss-pelican override into another room where the thread is not leader", () => {
    const roomA = makeRoom("room-a", "fe-lead-a", [
      { key: "fe-lead-a", alias: "前端", title: "Frontend" },
      { key: "qa-a", alias: "测试", title: "QA" },
    ]);
    const roomB = makeRoom("room-b", "lead-b", [
      { key: "lead-b", alias: "B负责人", title: "Lead B" },
      { key: "fe-lead-a", alias: "前端", title: "Frontend" },
    ]);

    const resolved = resolveAllRoomVisuals({
      rooms: [roomA, roomB],
      threads: [
        { key: "fe-lead-a", title: "Frontend", projectKey: "proj-a" },
        { key: "qa-a", title: "QA", projectKey: "proj-a" },
        { key: "lead-b", title: "Lead B", projectKey: "proj-b" },
      ],
      overrides: {
        "fe-lead-a": { characterId: "boss-pelican", updatedAt: "2026-01-01T00:00:00.000Z" },
      },
    });

    expect(resolved.byRoomId.get("room-a")?.get("fe-lead-a")?.characterId).toBe("boss-pelican");
    expect(resolved.byRoomId.get("room-b")?.get("lead-b")?.characterId).toBe("boss-pelican");
    expect(resolved.byRoomId.get("room-b")?.get("fe-lead-a")?.characterId).toBe("dev-raccoon");
    expect(resolved.byRoomId.get("room-b")?.get("fe-lead-a")?.characterId).not.toBe("boss-pelican");
  });

  it("allows non-adjacent members in an augmenting chain (A-B-C) to reuse A's claimed species", () => {
    const otherThirteen = [
      "design-cat",
      "biz-fox",
      "intel-collie",
      "ops-shiba",
      "guru-capybara",
      "panda-arch",
      "corgi-growth",
      "redpanda-art",
      "penguin-sec",
      "koala-docs",
      "alpaca-data",
      "rabbit-fast",
      "snowleopard-ops",
    ] as const;

    const overrides: Record<
      string,
      {
        readonly characterId: (typeof otherThirteen)[number] | "qa-owl";
        readonly updatedAt: string;
      }
    > = {};
    // Lock 14 species in proj-a (everything except dev-raccoon) so A can ONLY take dev-raccoon.
    const aLocks = [...otherThirteen, "qa-owl" as const].map((species, idx) => {
      const key = `a-lock-${idx + 1}`;
      overrides[key] = { characterId: species, updatedAt: "2026-01-01T00:00:00.000Z" };
      return { key, alias: `AL${idx + 1}`, title: `A Lock ${idx + 1}` };
    });
    // Lock the same 13 species (everything except dev-raccoon & qa-owl) in room-bc so B and C can only swap dev-raccoon <-> qa-owl.
    const bcLocks = otherThirteen.map((species, idx) => {
      const key = `bc-lock-${idx + 1}`;
      overrides[key] = { characterId: species, updatedAt: "2026-01-01T00:00:00.000Z" };
      return { key, alias: `BCL${idx + 1}`, title: `BC Lock ${idx + 1}` };
    });

    // Room BC puts B (dev-raccoon) and C (qa-owl) first.
    const roomBC = makeRoom("room-bc", "lbc", [
      { key: "lbc", alias: "BC队长", title: "Lead BC" },
      { key: "member-b", alias: "B前端", title: "Frontend" },
      { key: "member-c", alias: "C测试", title: "QA" },
      ...bcLocks,
    ]);
    // Room AB joins A (which can only take dev-raccoon) with B (disjoint from C!).
    const roomAB = makeRoom("room-ab", "lab", [
      { key: "lab", alias: "AB队长", title: "Lead AB" },
      { key: "member-b", alias: "B前端", title: "Frontend" },
      { key: "member-a", alias: "A前端", title: "Frontend" },
    ]);
    const roomALocks = makeRoom("room-a-locks", "lal", [
      { key: "lal", alias: "锁队长", title: "Lead AL" },
      ...aLocks,
    ]);

    const resolved = resolveAllRoomVisuals({
      rooms: [roomBC, roomAB, roomALocks],
      threads: [
        { key: "lbc", title: "Lead BC", projectKey: "proj-lbc" },
        { key: "lab", title: "Lead AB", projectKey: "proj-lab" },
        { key: "lal", title: "Lead AL", projectKey: "proj-lal" },
        { key: "member-b", title: "Frontend", projectKey: "proj-b" },
        { key: "member-c", title: "QA", projectKey: "proj-c" },
        { key: "member-a", title: "Frontend", projectKey: "proj-a" },
        ...aLocks.map((m) => ({ key: m.key, title: m.title, projectKey: "proj-a" })),
        ...bcLocks.map((m) => ({ key: m.key, title: m.title, projectKey: "proj-bc-locks" })),
      ],
      overrides,
    });

    const aVisual = resolved.byRoomId.get("room-ab")?.get("member-a");
    const bVisual = resolved.byRoomId.get("room-ab")?.get("member-b");
    const cVisual = resolved.byRoomId.get("room-bc")?.get("member-c");
    expect(aVisual?.characterId).toBe("dev-raccoon");
    expect(aVisual?.mirrorX).toBe(false);
    expect(aVisual?.hueRotateDeg).toBe(0);
    expect(bVisual?.characterId).toBe("qa-owl");
    expect(bVisual?.mirrorX).toBe(false);
    expect(cVisual?.characterId).toBe("dev-raccoon");
    expect(cVisual?.mirrorX).toBe(false);
  });

  it("gives overflow members from two saturated projects distinct visual variants when placed in a shared room", () => {
    const proj1Base = Array.from({ length: 15 }, (_, idx) => ({
      key: `p1-b-${idx + 1}`,
      alias: `P1B${idx + 1}`,
      title: `Proj1 Base ${idx + 1}`,
    }));
    const proj2Base = Array.from({ length: 15 }, (_, idx) => ({
      key: `p2-b-${idx + 1}`,
      alias: `P2B${idx + 1}`,
      title: `Proj2 Base ${idx + 1}`,
    }));

    const roomP1 = makeRoom("room-p1-base", "lp1", [
      { key: "lp1", alias: "P1队长", title: "Lead P1" },
      ...proj1Base,
    ]);
    const roomP2 = makeRoom("room-p2-base", "lp2", [
      { key: "lp2", alias: "P2队长", title: "Lead P2" },
      ...proj2Base,
    ]);
    const sharedOverflowRoom = makeRoom("room-overflow-shared", "los", [
      { key: "los", alias: "合群队长", title: "Lead Shared" },
      { key: "p1-fe-16", alias: "前端1", title: "Frontend" },
      { key: "p2-fe-16", alias: "前端2", title: "Frontend" },
    ]);

    const resolved = resolveAllRoomVisuals({
      rooms: [roomP1, roomP2, sharedOverflowRoom],
      threads: [
        { key: "lp1", title: "Lead P1", projectKey: "proj-l1" },
        { key: "lp2", title: "Lead P2", projectKey: "proj-l2" },
        { key: "los", title: "Lead Shared", projectKey: "proj-ls" },
        ...proj1Base.map((m) => ({ key: m.key, title: m.title, projectKey: "proj-one" })),
        ...proj2Base.map((m) => ({ key: m.key, title: m.title, projectKey: "proj-two" })),
        { key: "p1-fe-16", title: "Frontend", projectKey: "proj-one" },
        { key: "p2-fe-16", title: "Frontend", projectKey: "proj-two" },
      ],
      overrides: {},
    });

    const first = resolved.byRoomId.get("room-overflow-shared")?.get("p1-fe-16");
    const second = resolved.byRoomId.get("room-overflow-shared")?.get("p2-fe-16");
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(
      `${first?.characterId}:${first?.mirrorX}:${first?.hueRotateDeg}:${first?.accent}`,
    ).not.toBe(
      `${second?.characterId}:${second?.mirrorX}:${second?.hueRotateDeg}:${second?.accent}`,
    );
  });

  it("exhausts all 375 unique (species, mirrorX, hue, accent) combinations before repeating in a non-room project", () => {
    // 15 base species + 15 * 24 overflow variants (lcm(6 hues, 8 accents) = 24) = 375 unique looks.
    const threads = Array.from({ length: 375 }, (_, idx) => ({
      key: `fe-scale-${idx + 1}`,
      title: "Frontend",
      projectKey: "proj-scale-variants",
    }));
    const hints = buildSidebarCharacterHints({
      rooms: [],
      threads,
      overrides: {},
    });
    const seen = new Set<string>();
    for (const thread of threads) {
      const hint = hints.get(thread.key);
      expect(hint).toBeDefined();
      seen.add(`${hint?.characterId}:${hint?.mirrorX}:${hint?.hueRotateDeg}:${hint?.accent}`);
    }
    expect(seen.size).toBe(375);
  });
});
