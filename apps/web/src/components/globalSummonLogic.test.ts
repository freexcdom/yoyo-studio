import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { EMPTY_ROOMS_STATE, type StoredRoomsState } from "../state/rooms/storage";
import {
  formatGlobalShortcutLabel,
  getSuggestedFallbackShortcuts,
  keyboardEventToGlobalShortcut,
  pickHighestPrioritySummonTarget,
} from "./globalSummonLogic";

const ENV = EnvironmentId.make("env-1");
const PROJ = ProjectId.make("proj-1");
const T1 = ThreadId.make("thread-1");
const T2 = ThreadId.make("thread-2");

const ROOMS_WITH_UNREAD: StoredRoomsState = {
  activeRoomId: "room-1",
  rooms: [
    {
      id: "room-1",
      name: "Dev Room",
      description: "",
      members: [],
      defaultOwnerKey: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:01:00.000Z",
    },
  ],
  messages: {
    "room-1": [
      {
        id: "reply-1",
        kind: "assistant",
        memberKey: `${ENV}:${T1}`,
        ref: { environmentId: ENV, threadId: T1 },
        alias: "coder",
        runId: "run-1",
        sourceItemId: "item-1",
        fromStandaloneThread: false,
        text: "Done!",
        streaming: false,
        createdAt: "2026-01-01T00:01:00.000Z",
      },
    ],
  },
  lastReadAtByRoom: { "room-1": "2026-01-01T00:00:00.000Z" },
};

describe("pickHighestPrioritySummonTarget", () => {
  it("prioritizes waiting attention items over unread rooms and completed threads", () => {
    const target = pickHighestPrioritySummonTarget({
      attentionItems: [
        {
          key: `${ENV}:${T1}`,
          threadRef: { environmentId: ENV, threadId: T1 },
          projectId: PROJ,
          title: "Needs approval",
          kind: "approval",
          requestedAt: "2026-01-01T00:00:30.000Z",
        },
      ],
      completedUnreadItems: [
        {
          key: `${ENV}:${T2}`,
          threadRef: { environmentId: ENV, threadId: T2 },
          projectId: PROJ,
          title: "Finished task",
          completedAt: "2026-01-01T00:02:00.000Z",
          failed: false,
        },
      ],
      roomsStorage: ROOMS_WITH_UNREAD,
      currentThreadKey: null,
      currentViewingRoomId: null,
    });

    expect(target).toEqual({
      kind: "thread",
      threadRef: { environmentId: ENV, threadId: T1 },
    });
  });

  it("picks the unread group room when attention items are empty or already focused", () => {
    const target = pickHighestPrioritySummonTarget({
      attentionItems: [],
      completedUnreadItems: [
        {
          key: `${ENV}:${T2}`,
          threadRef: { environmentId: ENV, threadId: T2 },
          projectId: PROJ,
          title: "Finished task",
          completedAt: "2026-01-01T00:02:00.000Z",
          failed: false,
        },
      ],
      roomsStorage: ROOMS_WITH_UNREAD,
      currentThreadKey: null,
      currentViewingRoomId: null,
    });

    expect(target).toEqual({ kind: "room", roomId: "room-1" });
  });

  it("falls back to newly completed unread threads and returns null when none exist", () => {
    expect(
      pickHighestPrioritySummonTarget({
        attentionItems: [],
        completedUnreadItems: [
          {
            key: `${ENV}:${T2}`,
            threadRef: { environmentId: ENV, threadId: T2 },
            projectId: PROJ,
            title: "Finished task",
            completedAt: "2026-01-01T00:02:00.000Z",
            failed: false,
          },
        ],
        roomsStorage: EMPTY_ROOMS_STATE,
        currentThreadKey: null,
        currentViewingRoomId: null,
      }),
    ).toEqual({ kind: "thread", threadRef: { environmentId: ENV, threadId: T2 } });

    expect(
      pickHighestPrioritySummonTarget({
        attentionItems: [],
        completedUnreadItems: [],
        roomsStorage: EMPTY_ROOMS_STATE,
        currentThreadKey: null,
        currentViewingRoomId: null,
      }),
    ).toBeNull();
  });

  it("falls back to the last active group room when idle outside rooms, and returns null once already in rooms", () => {
    const readRooms: StoredRoomsState = {
      activeRoomId: "room-2",
      rooms: [
        {
          id: "room-1",
          name: "First Room",
          description: "",
          members: [],
          defaultOwnerKey: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:01:00.000Z",
        },
        {
          id: "room-2",
          name: "Active Room",
          description: "",
          members: [],
          defaultOwnerKey: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:02:00.000Z",
        },
      ],
      messages: {},
      lastReadAtByRoom: {},
    };

    expect(
      pickHighestPrioritySummonTarget({
        attentionItems: [],
        completedUnreadItems: [],
        roomsStorage: readRooms,
        currentThreadKey: `${ENV}:${T1}`,
        currentViewingRoomId: null,
      }),
    ).toEqual({ kind: "room", roomId: "room-2" });

    expect(
      pickHighestPrioritySummonTarget({
        attentionItems: [],
        completedUnreadItems: [],
        roomsStorage: { ...readRooms, activeRoomId: "deleted-room" },
        currentThreadKey: `${ENV}:${T1}`,
        currentViewingRoomId: null,
      }),
    ).toEqual({ kind: "room", roomId: "room-1" });

    expect(
      pickHighestPrioritySummonTarget({
        attentionItems: [],
        completedUnreadItems: [],
        roomsStorage: readRooms,
        currentThreadKey: null,
        currentViewingRoomId: "room-2",
      }),
    ).toBeNull();
  });
});

describe("keyboardEventToGlobalShortcut & formatGlobalShortcutLabel", () => {
  it("converts keyboard events with modifiers into normalized Electron accelerators", () => {
    expect(
      keyboardEventToGlobalShortcut({
        key: "z",
        code: "KeyZ",
        altKey: true,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
      }),
    ).toBe("Alt+Z");

    expect(
      keyboardEventToGlobalShortcut({
        key: " ",
        code: "Space",
        altKey: true,
        ctrlKey: true,
        metaKey: false,
        shiftKey: true,
      }),
    ).toBe("Control+Alt+Shift+Space");

    expect(
      keyboardEventToGlobalShortcut({
        key: "z",
        code: "KeyZ",
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: true,
      }),
    ).toBeNull();
  });

  it("formats accelerators cleanly for display", () => {
    expect(formatGlobalShortcutLabel("Alt+Z")).toBe("Alt + Z");
    expect(formatGlobalShortcutLabel("Control+Alt+Space")).toBe("Ctrl + Alt + Space");
    expect(formatGlobalShortcutLabel("")).toBe("");
  });

  it("suggests non-conflicting fallback shortcuts and excludes the current shortcut by normalized accelerator", () => {
    expect(getSuggestedFallbackShortcuts("Alt+Z")).toEqual(["Alt+Shift+Z", "Control+Shift+Space"]);
    expect(getSuggestedFallbackShortcuts("alt+shift+z")).toEqual(["Control+Shift+Space"]);
    expect(getSuggestedFallbackShortcuts("Shift+Alt+Z")).toEqual(["Control+Shift+Space"]);
    expect(getSuggestedFallbackShortcuts("Option + Shift + Z")).toEqual(["Control+Shift+Space"]);
    expect(getSuggestedFallbackShortcuts(" Control+Shift+Space ")).toEqual(["Alt+Shift+Z"]);
    expect(getSuggestedFallbackShortcuts("Ctrl+Shift+Space")).toEqual(["Alt+Shift+Z"]);
    expect(getSuggestedFallbackShortcuts("Shift + Ctrl + Spacebar")).toEqual(["Alt+Shift+Z"]);
    expect(getSuggestedFallbackShortcuts("CommandOrControl+Shift+Space", "win32")).toEqual([
      "Alt+Shift+Z",
    ]);
    expect(getSuggestedFallbackShortcuts("Cmd+Shift+Space", "linux")).toEqual(["Alt+Shift+Z"]);
    expect(getSuggestedFallbackShortcuts("CommandOrControl+Shift+Space", "darwin")).toEqual([
      "Alt+Shift+Z",
      "Control+Shift+Space",
    ]);
  });
});
