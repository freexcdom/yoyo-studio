import "../island/agentIsland.css";

import type { ThreadPendingApproval } from "@t3tools/client-runtime/state/thread-requests";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  useLocation,
} from "@tanstack/react-router";
import {
  DEFAULT_CLIENT_SETTINGS,
  EMPTY_WORKSPACE_ORG_SNAPSHOT,
  EnvironmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  type ClientSettings,
  type DesktopBridge,
  type DesktopRoomsWindowState,
  type WorkspaceOrgSnapshot,
} from "@t3tools/contracts";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

const pendingApprovalsByThread = vi.hoisted(
  () => ({}) as Record<string, { readonly approvals: readonly ThreadPendingApproval[] }>,
);

vi.mock("../../state/entities", { spy: true });
vi.mock("../../state/environments", { spy: true });
vi.mock(import("../../state/threads"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const pendingAtom = Atom.family((threadId: string) =>
    Atom.make(() => pendingApprovalsByThread[threadId] ?? null),
  );
  const actual = await original();
  return {
    ...actual,
    environmentThreadDetails: {
      ...actual.environmentThreadDetails,
      pendingRequestsAtom: ((ref: { threadId: string }) => pendingAtom(ref.threadId)) as never,
    },
  };
});

import "~/index.css";
import { ConfirmDialogHost } from "~/components/ConfirmDialogHost";
import { SidebarProvider } from "~/components/ui/sidebar";
import { useBroadcastModeEnabled } from "~/hooks/useBroadcastMode";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  updateClientSettings,
} from "~/hooks/useSettings";
import {
  createProjectDepartment,
  getProjectDepartmentsSnapshot,
  readProjectDepartmentsStorage,
  resetProjectDepartmentsForTests,
} from "~/state/departments/storage";
import { useProjects, useQuietThreadShells } from "~/state/entities";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "~/state/environments";
import { parseRoomMentions } from "~/state/rooms/mentions";
import { readRoomsStorage } from "~/state/rooms/storage";
import {
  applySyncedRoomsSnapshot,
  getCurrentRoomsSnapshot,
  useRoomsController,
} from "~/state/rooms/useRoomsController";
import { createWorkspaceOrgSyncBridge } from "~/state/workspaceOrgSync";
import { makeThreadFixture } from "~/test-fixtures";
import type { Project } from "~/types";
import type {
  ChatRoom,
  RoomBadgeSummary,
  RoomCandidateThread,
  RoomDraftInput,
  RoomMemberLiveInfo,
  RoomSendInput,
  RoomsControllerState,
  RoomTimelineMessage,
} from "~/state/rooms/types";
import { act, render } from "../../../test/render";
import { RoomsPage } from "./RoomsPage";
import { recordNonRoomsLocation, resetRoomsEntranceForTests } from "./roomsEntrance";

const PNG_BYTES = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (c) => c.charCodeAt(0),
);

const ENV_ID = EnvironmentId.make("desktop-test");

function makeRoom(id: string, name: string): ChatRoom {
  return {
    id,
    name,
    description: "",
    defaultOwnerKey: "host",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    members: [
      {
        key: "host",
        ref: { environmentId: ENV_ID, threadId: ThreadId.make(`${id}-host`) },
        alias: "总控",
        fallbackTitle: "总控线程",
        fallbackProjectTitle: "Yoyo Studio",
        accent: "blue",
        joinedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        key: "product",
        ref: { environmentId: ENV_ID, threadId: ThreadId.make(`${id}-product`) },
        alias: "产品",
        fallbackTitle: "产品线程",
        fallbackProjectTitle: "Yoyo Studio",
        accent: "emerald",
        joinedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  };
}

function makeLiveMembers(room: ChatRoom): readonly RoomMemberLiveInfo[] {
  return room.members.map((member) => ({
    member,
    title: member.fallbackTitle,
    projectTitle: member.fallbackProjectTitle ?? "",
    modelSelection: null,
    phase: "idle",
    canOperate: true,
  }));
}

function RoomsHarness({
  onSend,
  onCancelRelay,
  onSelectRaceWinner,
  onCreateRoom,
  onDeleteRoom,
  approvalAlias,
  additionalMembers = [],
  extraRooms = [],
  candidateThreads = [],
  extraTimelineA = [],
  emptyTimelineA = false,
  roomBadges,
}: {
  readonly onSend: RoomsControllerState["sendRoomMessage"];
  readonly onCancelRelay?: RoomsControllerState["cancelRelay"];
  readonly onSelectRaceWinner?: RoomsControllerState["selectRaceWinner"];
  readonly onCreateRoom?: RoomsControllerState["createRoom"];
  readonly onDeleteRoom?: RoomsControllerState["deleteRoom"];
  readonly approvalAlias?: string;
  readonly additionalMembers?: ChatRoom["members"];
  readonly extraRooms?: readonly ChatRoom[];
  readonly candidateThreads?: readonly RoomCandidateThread[];
  readonly extraTimelineA?: readonly RoomTimelineMessage[];
  readonly emptyTimelineA?: boolean;
  readonly roomBadges?: ReadonlyMap<string, RoomBadgeSummary>;
}) {
  const baseRoom = makeRoom("room-a", "产品评审群");
  const roomA = { ...baseRoom, members: [...baseRoom.members, ...additionalMembers] };
  const roomB = makeRoom("room-b", "发布运维群");
  const [activeId, setActiveId] = useState(roomA.id);
  const [winnerOverrides, setWinnerOverrides] = useState<ReadonlyMap<string, string | null>>(
    () => new Map(),
  );
  const rooms = [roomA, roomB, ...extraRooms];
  const activeRoom = rooms.find((r) => r.id === activeId) ?? roomA;
  const timelineA: readonly RoomTimelineMessage[] = [
    ...extraTimelineA.map((message) => {
      if (message.kind !== "user" || !winnerOverrides.has(message.id)) return message;
      const { winnerMemberKey: _previous, ...round } = message;
      const winnerMemberKey = winnerOverrides.get(message.id);
      return winnerMemberKey ? { ...round, winnerMemberKey } : round;
    }),
    {
      id: "assistant-1",
      kind: "assistant",
      memberKey: "product",
      ref: roomA.members[1]!.ref,
      alias: "产品",
      runId: "run-1",
      sourceItemId: "item-1",
      fromStandaloneThread: false,
      text: "Here is **bold** markdown and `inline-code`.",
      streaming: false,
      createdAt: "2026-01-01T00:01:00.000Z",
      modelSelection: null,
    },
  ];

  const controller: RoomsControllerState = {
    rooms,
    activeRoom,
    activeRoomMembers: makeLiveMembers(activeRoom).map((info) =>
      info.member.alias === approvalAlias ? { ...info, phase: "approval" } : info,
    ),
    timeline: activeRoom.id === roomA.id && !emptyTimelineA ? timelineA : [],
    ...(roomBadges ? { roomBadges } : {}),
    candidateThreads,
    allCandidateThreads: candidateThreads,
    searchQuery: "",
    setSearchQuery: () => undefined,
    selectRoom: (roomId) => setActiveId(roomId),
    createRoom: onCreateRoom ?? (async () => ({ ok: true, room: roomA })),
    updateRoom: async () => ({ ok: true, room: roomA }),
    deleteRoom: onDeleteRoom ?? (async () => true),
    parseDraftMentions: (text) =>
      parseRoomMentions(text, activeRoom.members, activeRoom.defaultOwnerKey),
    sendRoomMessage: onSend,
    retryDelivery: async () => undefined,
    ...(onCancelRelay ? { cancelRelay: onCancelRelay } : {}),
    selectRaceWinner: (userMessageId, memberKey) => {
      setWinnerOverrides((before) => new Map(before).set(userMessageId, memberKey));
      onSelectRaceWinner?.(userMessageId, memberKey);
    },
    openMemberThread: () => undefined,
    storageError: null,
  };

  return (
    <SidebarProvider>
      <RoomsPage controller={controller} />
      <ConfirmDialogHost />
    </SidebarProvider>
  );
}

it("opens a confirmed group while a queued department write is still pending", async () => {
  const thread = makeThreadFixture({ environmentId: ENV_ID, title: "Worker thread" });
  const previousThreads = vi.mocked(useQuietThreadShells).getMockImplementation();
  const previousEnvironments = vi.mocked(useConnectedEnvironmentIds).getMockImplementation();
  vi.mocked(useQuietThreadShells).mockReturnValue([thread as never]);
  vi.mocked(useConnectedEnvironmentIds).mockReturnValue([ENV_ID]);
  localStorage.setItem(`t3code:workspace-org-migrated:v1:${ENV_ID}`, "1");
  localStorage.setItem("t3code:workspace-org-cache-owner:v1", ENV_ID);

  const initial = { ...EMPTY_WORKSPACE_ORG_SNAPSHOT, revision: 7 };
  let server: WorkspaceOrgSnapshot = initial;
  const roomStarted = Promise.withResolvers<void>();
  const releaseRoom = Promise.withResolvers<void>();
  const departmentStarted = Promise.withResolvers<void>();
  const releaseDepartment = Promise.withResolvers<void>();
  const staleAcknowledgement = Promise.withResolvers<void>();
  const unexpected = async () => {
    throw new Error("Unexpected workspace write");
  };
  const stop = createWorkspaceOrgSyncBridge({
    subscribeEnvironmentId: (listener) => {
      listener(ENV_ID);
      return () => {};
    },
    subscribeSession: (_id, listener) => {
      listener({});
      return () => {};
    },
    subscribeEvents: () => () => {},
    subscribeCanOperate: () => () => {},
    readCanOperate: () => true,
    getSnapshot: async () => server,
    mergeImport: unexpected,
    deleteRoom: unexpected,
    deleteDepartment: unexpected,
    upsertDepartments: unexpected,
    async upsertRoom(_id, { room }) {
      roomStarted.resolve();
      await releaseRoom.promise;
      server = { ...server, revision: 8, rooms: [room], activeRoomId: room.id };
      return { ok: true, snapshot: server };
    },
    async upsertDepartment(_id, { department }) {
      departmentStarted.resolve();
      await releaseDepartment.promise;
      server = { ...server, revision: 9, departments: [department] };
      return { ok: true, snapshot: server };
    },
    async updateRoomMeta() {
      staleAcknowledgement.resolve();
      return { ok: true, snapshot: initial };
    },
  });

  const confirmed = Promise.withResolvers<{
    readonly ok: boolean;
    readonly rooms: readonly ChatRoom[];
    readonly cachedRooms: readonly ChatRoom[];
  }>();
  const root = createRootRoute();
  const roomRoute = createRoute({
    getParentRoute: () => root,
    path: "/rooms",
    validateSearch: (search: Record<string, unknown>) => ({
      room: typeof search.room === "string" ? search.room : undefined,
    }),
    component: function TestRoomsPage() {
      const roomId = useLocation({
        select: (location) => new URLSearchParams(location.searchStr).get("room") ?? undefined,
      });
      const controller = useRoomsController(roomId);
      return (
        <SidebarProvider>
          <RoomsPage
            controller={{
              ...controller,
              async createRoom(input) {
                const result = await controller.createRoom(input);
                confirmed.resolve({
                  ok: result.ok,
                  rooms: getCurrentRoomsSnapshot().rooms,
                  cachedRooms: readRoomsStorage().rooms,
                });
                return result;
              },
            }}
          />
        </SidebarProvider>
      );
    },
  });
  const router = createRouter({
    routeTree: root.addChildren([roomRoute]),
    history: createMemoryHistory({ initialEntries: ["/rooms"] }),
  });

  try {
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await userEvent.click(screen.getByRole("button", { name: "Create first group chat" }));
    await page.getByRole("textbox", { name: "Group name", exact: true }).fill("Committed room");
    await userEvent.click(page.getByRole("button", { name: /Worker thread/ }));
    await userEvent.click(page.getByRole("button", { name: "Create group", exact: true }));
    await roomStarted.promise;

    let department: ReturnType<typeof createProjectDepartment> | undefined;
    await act(() => {
      department = createProjectDepartment({
        name: "Slow department",
        projectKey: `${ENV_ID}:project`,
      });
    });
    releaseRoom.resolve();
    await departmentStarted.promise;
    expect(await confirmed.promise).toEqual({
      ok: true,
      rooms: server.rooms,
      cachedRooms: server.rooms,
    });
    await expect.element(screen.getByText("Committed room", { exact: true }).first()).toBeVisible();
    expect(router.state.location.search.room).toBe(server.rooms[0]?.id);

    await act(async () => {
      releaseDepartment.resolve();
      expect(await department).toMatchObject({ ok: true });
      await staleAcknowledgement.promise;
    });
    expect(getCurrentRoomsSnapshot().rooms).toEqual(server.rooms);
    expect(readRoomsStorage().rooms).toEqual(server.rooms);
    expect(getProjectDepartmentsSnapshot()).toEqual(server.departments);
    expect(readProjectDepartmentsStorage().departments).toEqual(server.departments);
    await expect.element(screen.getByText("Committed room", { exact: true }).first()).toBeVisible();
  } finally {
    releaseRoom.resolve();
    releaseDepartment.resolve();
    stop();
    applySyncedRoomsSnapshot(initial);
    resetProjectDepartmentsForTests();
    localStorage.removeItem(`t3code:workspace-org-migrated:v1:${ENV_ID}`);
    localStorage.removeItem("t3code:workspace-org-cache-owner:v1");
    if (previousThreads) vi.mocked(useQuietThreadShells).mockImplementation(previousThreads);
    else vi.mocked(useQuietThreadShells).mockRestore();
    if (previousEnvironments)
      vi.mocked(useConnectedEnvironmentIds).mockImplementation(previousEnvironments);
    else vi.mocked(useConnectedEnvironmentIds).mockRestore();
  }
});

describe("RoomsPage Grok UX and multimodal flow", () => {
  it("attaches multiple images, navigates lightbox gallery, and sends attachment-only to default host", async () => {
    const onSend = vi.fn(async (_input: RoomSendInput) => ({ ok: true as const }));
    await using screen = await render(<RoomsHarness onSend={onSend} />);

    const fileInput = screen.container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).not.toBeNull();

    const first = new File([PNG_BYTES], "screen-1.png", { type: "image/png" });
    const second = new File([PNG_BYTES], "screen-2.png", { type: "image/png" });
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(first);
    dataTransfer.items.add(second);
    Object.defineProperty(fileInput, "files", { value: dataTransfer.files, configurable: true });
    fileInput.dispatchEvent(new Event("change", { bubbles: true }));

    await expect
      .element(screen.getByRole("button", { name: "Preview image screen-1.png" }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Preview image screen-2.png" }))
      .toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Preview image screen-1.png" }));
    await expect.element(page.getByText("screen-1.png (1/2)")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Next media" }));
    await expect.element(page.getByText("screen-2.png (2/2)")).toBeVisible();
    await userEvent.keyboard("{Escape}");

    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledTimes(1);
    const payload = onSend.mock.calls[0]?.[0];
    expect(payload?.roomId).toBe("room-a");
    expect(payload?.text).toBe("");
    expect(payload?.attachments).toHaveLength(2);
  });

  it("dismisses @mention popup on Escape and scopes reply chips per room", async () => {
    const onSend = vi.fn(async (_input: RoomSendInput) => ({ ok: true as const }));
    await using screen = await render(<RoomsHarness onSend={onSend} />);

    // Markdown renders bold text properly in assistant timeline card.
    const strong = screen.container.querySelector("strong");
    expect(strong?.textContent).toBe("bold");

    const textarea = screen.getByRole("textbox");
    await userEvent.click(textarea);
    await userEvent.type(textarea, "@");
    await expect.element(screen.getByText("Send to all members in this room")).toBeVisible();

    // Pressing Escape must keep the autocomplete closed even after keyup fires.
    await userEvent.keyboard("{Escape}");
    await expect
      .element(screen.getByText("Send to all members in this room"))
      .not.toBeInTheDocument();

    // Clicking Reply on assistant message sets quote chip and injects @产品 prefix.
    await userEvent.click(screen.getByRole("button", { name: "Reply" }));
    await expect.element(screen.getByRole("button", { name: "Cancel reply" })).toBeVisible();
    expect((textarea.element() as HTMLTextAreaElement).value).toContain("@产品 ");

    const switcher = screen.getByRole("button", { name: "Switch group chat" });
    (switcher.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter}");
    const roomMenu = page.getByRole("dialog", { name: "Group chats" });
    await expect.element(roomMenu.getByRole("button", { name: "产品评审群" })).toHaveFocus();
    await userEvent.keyboard("{Tab}{Enter}");
    const editor = page.getByRole("dialog", { name: "Edit group chat" });
    await expect
      .element(editor.getByRole("textbox", { name: "Group name" }))
      .toHaveValue("产品评审群");
    const accentButton = editor.getByRole("button", { name: "Switch badge color" }).first();
    await expect.element(accentButton).toHaveAccessibleDescription("总控线程");
    (accentButton.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Space}");
    expect(
      accentButton.element().querySelector('[data-pelican-cue="accent_cycle"]'),
    ).not.toBeNull();
    expect(document.querySelectorAll(".pelican-rig")).toHaveLength(1);
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(document.querySelectorAll(".pelican-rig")).toHaveLength(0));
    await expect.element(switcher).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    const otherRoom = roomMenu.getByRole("button", { name: "发布运维群" });
    await expect.element(otherRoom).toBeVisible();
    (otherRoom.element() as HTMLButtonElement).focus();
    await userEvent.keyboard(" ");
    await expect
      .element(screen.getByRole("button", { name: "Cancel reply" }))
      .not.toBeInTheDocument();
  });

  it("cancels an in-flight upload via the stop button while preserving the draft", async () => {
    let capturedSignal: AbortSignal | undefined;
    const onSend = vi.fn(
      (input: RoomSendInput) =>
        new Promise<{ ok: false; error: string; aborted: true }>((resolve) => {
          capturedSignal = input.signal;
          input.signal?.addEventListener("abort", () =>
            resolve({ ok: false, error: "Upload cancelled", aborted: true }),
          );
        }),
    );

    await using screen = await render(<RoomsHarness onSend={onSend} />);
    const textarea = screen.getByRole("textbox");
    await userEvent.click(textarea);
    await userEvent.type(textarea, "请看截图");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));

    const stopBtn = screen.getByRole("button", { name: "Cancel upload" });
    await expect.element(stopBtn).toBeVisible();
    await userEvent.click(stopBtn);

    expect(capturedSignal?.aborted).toBe(true);
    await expect.element(screen.getByRole("button", { name: "Send" })).toBeVisible();
    expect((textarea.element() as HTMLTextAreaElement).value).toBe("请看截图");
  });

  it("dropping a file onto the composer attaches it exactly once (no double bubble)", async () => {
    const onSend = vi.fn(async (_input: RoomSendInput) => ({ ok: true as const }));
    await using screen = await render(<RoomsHarness onSend={onSend} />);

    const textarea = screen.getByRole("textbox").element();
    const dropped = new File([PNG_BYTES], "dropped-once.png", { type: "image/png" });
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(dropped);
    const dropEvent = new DragEvent("drop", {
      bubbles: true,
      cancelable: true,
      dataTransfer,
    });
    textarea.dispatchEvent(dropEvent);

    await expect
      .element(screen.getByRole("button", { name: "Preview image dropped-once.png" }))
      .toBeVisible();
    await expect.element(screen.getByText(`1/${PROVIDER_SEND_TURN_MAX_ATTACHMENTS}`)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]?.[0]?.attachments).toHaveLength(1);
  });

  it("shows live relay preview in composer, stops an active relay, and hands off a reply", async () => {
    const onSend = vi.fn(async (_input: RoomSendInput) => ({ ok: true as const }));
    const onCancelRelay = vi.fn();
    const roomA = makeRoom("room-a", "产品评审群");
    const relayMessage: RoomTimelineMessage = {
      id: "user-relay-1",
      kind: "user",
      text: "@产品 写方案 → @总控 复核",
      createdAt: "2026-01-01T00:00:30.000Z",
      targetMemberKeys: ["product", "host"],
      broadcastAll: false,
      routedToDefaultOwner: false,
      deliveries: [
        {
          memberKey: "product",
          ref: roomA.members[1]!.ref,
          alias: "产品",
          commandId: "cmd-relay-0",
          messageId: "msg-relay-0",
          status: "running",
          startedAt: "2026-01-01T00:00:30.000Z",
          updatedAt: "2026-01-01T00:00:30.000Z",
        },
      ],
      relay: {
        status: "running",
        currentStepIndex: 0,
        steps: [
          {
            memberKey: "product",
            alias: "产品",
            ref: roomA.members[1]!.ref,
            instruction: "写方案",
            deliveryCommandId: "cmd-relay-0",
            status: "running",
          },
          {
            memberKey: "host",
            alias: "总控",
            ref: roomA.members[0]!.ref,
            instruction: "复核",
            status: "pending",
          },
        ],
      },
    };

    await using screen = await render(
      <RoomsHarness
        onSend={onSend}
        onCancelRelay={onCancelRelay}
        extraTimelineA={[relayMessage]}
      />,
    );

    await expect.element(screen.getByRole("button", { name: "Stop relay" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Stop relay" }));
    expect(onCancelRelay).toHaveBeenCalledWith("user-relay-1");

    // Composer shows live relay chain preview when typing `@A ... → @B ...`.
    const textarea = screen.getByRole("textbox");
    await userEvent.click(textarea);
    await userEvent.type(textarea, "@产品 输出方案 → @总控 评审");
    await expect.element(screen.getByText(/Relay \(2 steps\): @产品 → @总控/)).toBeVisible();

    // Hand off on assistant reply opens portaled menu, pre-fills @总控, and preserves existing draft text without widening mentions.
    await userEvent.click(screen.getByRole("button", { name: "Hand off" }));
    await userEvent.click(page.getByRole("menuitem", { name: "@总控" }));
    const draftAfterHandoff = (textarea.element() as HTMLTextAreaElement).value;
    expect(draftAfterHandoff).toContain("@总控");
    expect(draftAfterHandoff).toContain("＠产品 输出方案 → ＠总控 评审");
    await expect.element(screen.getByRole("button", { name: "Cancel reply" })).toBeVisible();
  });

  it("opens Race Compare board for parallel rounds and selects winners by button or digit key", async () => {
    const onSend = vi.fn(async (_input: RoomSendInput) => ({ ok: true as const }));
    const onSelectRaceWinner = vi.fn();
    const roomA = makeRoom("room-a", "产品评审群");
    const raceTimeline: readonly RoomTimelineMessage[] = [
      {
        id: "user-race-1",
        kind: "user",
        text: "@所有人 对比两个架构方案",
        createdAt: "2026-01-01T00:00:00.000Z",
        targetMemberKeys: ["host", "product"],
        broadcastAll: true,
        routedToDefaultOwner: false,
        winnerMemberKey: "product",
        deliveries: [
          {
            memberKey: "host",
            ref: roomA.members[0]!.ref,
            alias: "总控",
            commandId: "cmd-race-host",
            messageId: "msg-race-host",
            status: "completed",
            runId: "race-run-host",
            startedAt: "2026-01-01T00:00:00.000Z",
            completedAt: "2026-01-01T00:00:05.000Z",
            updatedAt: "2026-01-01T00:00:05.000Z",
          },
          {
            memberKey: "product",
            ref: roomA.members[1]!.ref,
            alias: "产品",
            commandId: "cmd-race-product",
            messageId: "msg-race-product",
            status: "completed",
            runId: "race-run-product",
            startedAt: "2026-01-01T00:00:00.000Z",
            completedAt: "2026-01-01T00:00:12.000Z",
            updatedAt: "2026-01-01T00:00:12.000Z",
          },
        ],
      },
      {
        id: "race-reply-host",
        kind: "assistant",
        memberKey: "host",
        ref: roomA.members[0]!.ref,
        alias: "总控",
        runId: "race-run-host",
        sourceItemId: "item-host",
        triggerUserMessageId: "user-race-1",
        fromStandaloneThread: false,
        text: "方案 A：轻量直接。",
        streaming: false,
        createdAt: "2026-01-01T00:00:05.000Z",
        modelSelection: null,
      },
      {
        id: "race-reply-product",
        kind: "assistant",
        memberKey: "product",
        ref: roomA.members[1]!.ref,
        alias: "产品",
        runId: "race-run-product",
        sourceItemId: "item-product",
        triggerUserMessageId: "user-race-1",
        fromStandaloneThread: false,
        text: "方案 B：分阶段渐进。",
        streaming: false,
        createdAt: "2026-01-01T00:00:12.000Z",
        modelSelection: null,
      },
    ];

    await using screen = await render(
      <RoomsHarness
        onSend={onSend}
        onSelectRaceWinner={onSelectRaceWinner}
        extraTimelineA={raceTimeline}
      />,
    );

    const compareButtons = screen.getByRole("button", { name: /^Compare/ });
    await userEvent.click(compareButtons.first());

    await expect.element(screen.getByText("#1")).toBeVisible();
    await expect.element(screen.getByText("#2")).toBeVisible();
    await expect.element(screen.getByText("方案 A：轻量直接。")).toBeVisible();
    await expect.element(screen.getByText("方案 B：分阶段渐进。")).toBeVisible();
    expect(screen.container.querySelectorAll(".pelican-rig")).toHaveLength(0);
    expect(screen.container.querySelector("[data-winner-sweep]")).toBeNull();

    const pickButtons = screen.getByRole("button", { name: "Pick winner" });
    await userEvent.click(pickButtons.first());
    expect(onSelectRaceWinner).toHaveBeenCalledWith("user-race-1", "host");
    const winnerRigs = () =>
      [...screen.container.querySelectorAll('[data-pelican-cue="winner"]')].map((avatar) =>
        avatar.getAttribute("data-member-key"),
      );
    expect(winnerRigs()).toEqual(["host"]);
    expect(screen.container.querySelectorAll(".pelican-rig")).toHaveLength(1);

    // Digit key `2` selects the second race card as winner.
    await userEvent.keyboard("2");
    expect(onSelectRaceWinner).toHaveBeenCalledWith("user-race-1", "product");
    expect(winnerRigs()).toEqual(["product"]);
    expect(screen.container.querySelectorAll(".pelican-rig")).toHaveLength(1);

    await userEvent.keyboard("2");
    expect(onSelectRaceWinner).toHaveBeenLastCalledWith("user-race-1", null);
    expect(winnerRigs()).toEqual([]);

    const session = cdp();
    await session.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    await using _motion = {
      async [Symbol.asyncDispose]() {
        await session.send("Emulation.setEmulatedMedia", { features: [] });
      },
    };
    await userEvent.keyboard("1");
    expect(onSelectRaceWinner).toHaveBeenLastCalledWith("user-race-1", "host");
    await expect.element(screen.getByRole("button", { name: "Selected" })).toBeVisible();
    expect(screen.container.querySelectorAll(".pelican-rig")).toHaveLength(0);
  });

  it("one-click recommends project/tag groups and sanitizes bracketed aliases", async () => {
    const originalViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
    };
    const onSend = vi.fn(async (_input: RoomSendInput) => ({ ok: true as const }));
    const onCreateRoom = vi.fn(async (input: RoomDraftInput) => ({
      ok: true as const,
      room: {
        ...makeRoom("room-new", input.name),
        members: input.members,
        defaultOwnerKey: input.defaultOwnerKey,
      },
    }));
    const candidates: readonly RoomCandidateThread[] = [
      {
        key: "desktop-test:acme-voice",
        ref: { environmentId: ENV_ID, threadId: ThreadId.make("acme-voice") },
        threadId: ThreadId.make("acme-voice"),
        environmentId: ENV_ID,
        title: "【Acme】AI语音模块（自托管）",
        projectTitle: "Workspace Alpha",
        status: "idle",
        archived: false,
        updatedAt: "2026-11-24T01:00:00.000Z",
      },
      {
        key: "desktop-test:acme-pm",
        ref: { environmentId: ENV_ID, threadId: ThreadId.make("acme-pm") },
        threadId: ThreadId.make("acme-pm"),
        environmentId: ENV_ID,
        title: "【Acme】项目经理",
        projectTitle: "Workspace Alpha",
        status: "idle",
        archived: false,
        updatedAt: "2026-11-24T02:00:00.000Z",
      },
    ];

    await using screen = await render(
      <RoomsHarness onSend={onSend} onCreateRoom={onCreateRoom} candidateThreads={candidates} />,
    );

    await userEvent.click(screen.getByRole("button", { name: "New group" }));
    await expect.element(page.getByText("Quick-add by project or tag")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Acme 2" }));

    await userEvent.click(page.getByRole("button", { name: "Create group" }));
    expect(onCreateRoom).toHaveBeenCalledTimes(1);
    const created = onCreateRoom.mock.calls[0]?.[0];
    expect(created?.name).toBe("Acme群");
    expect(created?.members.map((m) => m.alias)).toEqual(["AI语音模块", "项目经理"]);
    expect(created?.defaultOwnerKey).toBe("desktop-test:acme-pm");
  });

  it("shows WeChat-style unread red badges and latest message preview on inactive rooms", async () => {
    const onSend = vi.fn(async (_input: RoomSendInput) => ({ ok: true as const }));
    const badges = new Map<string, RoomBadgeSummary>([
      [
        "room-b",
        {
          unreadCount: 3,
          runningCount: 1,
          hasFailedUnread: false,
          latestPreview: "@总控: 发布流水线已通过验证",
        },
      ],
    ]);

    await using screen = await render(<RoomsHarness onSend={onSend} roomBadges={badges} />);

    const switcher = screen.getByRole("button", { name: "Switch group chat" });
    await expect.element(switcher).toHaveAccessibleDescription("产品评审群 3 unread");
    await userEvent.click(switcher);
    const roomMenu = page.getByRole("dialog", { name: "Group chats" });
    await expect.element(roomMenu.getByText("@总控: 发布流水线已通过验证")).toBeVisible();
  });

  it("opens searchable roster popover, renders atlas avatars, and mentions a member", async () => {
    const onSend = vi.fn(async (_input: RoomSendInput) => ({ ok: true as const }));
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(360, 720);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    const [member] = makeRoom("fixture", "fixture").members;
    const additionalMembers = Array.from({ length: 12 }, (_, index) => ({
      ...member!,
      key: `member-${index}`,
      alias: `协作${index}`,
      ref: { environmentId: ENV_ID, threadId: ThreadId.make(`thread-${index}`) },
    }));
    await using screen = await render(
      <RoomsHarness onSend={onSend} additionalMembers={additionalMembers} approvalAlias="总控" />,
    );

    const trigger = screen.getByRole("button", { name: "Room members" });
    (trigger.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter}");
    const roster = page.getByRole("dialog", { name: "Room members" });
    const search = roster.getByRole("textbox", { name: "Search members" });
    await expect.element(search).toHaveFocus();
    const bounds = roster.element().getBoundingClientRect();
    expect(bounds.left).toBeGreaterThanOrEqual(0);
    expect(bounds.right).toBeLessThanOrEqual(window.innerWidth);
    await userEvent.type(search, "产品");
    const rosterAvatar = roster
      .element()
      .querySelector(
        '[data-pelican-avatar][data-member-key="product"][data-pelican-stage="static"]',
      );
    expect(rosterAvatar).toBeVisible();
    expect(rosterAvatar?.getAttribute("data-character-id")).toBe("design-cat");
    expect(rosterAvatar?.querySelector("img")?.getAttribute("src")).toBeTruthy();
    await expect.element(roster.getByText("@产品", { exact: true })).toBeVisible();
    await expect.element(roster.getByText("@总控", { exact: true })).not.toBeInTheDocument();

    await userEvent.keyboard("{Tab}{Tab}");
    await expect.element(roster.getByRole("button", { name: "Mention @产品" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    const textarea = screen.getByRole("textbox", { name: "Message" });
    await expect.element(textarea).toHaveFocus();
    await expect.element(textarea).toHaveValue("@产品 ");

    await userEvent.type(textarea, "@");
    await userEvent.keyboard("{ArrowUp}");
    const lastMention = screen.getByRole("option", { name: /^@协作11/ });
    await expect.element(lastMention).toHaveAttribute("aria-selected", "true");
    const listBounds = screen.getByRole("listbox").element().getBoundingClientRect();
    expect(lastMention.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
      listBounds.bottom,
    );
    await userEvent.keyboard("{Enter}");
    await expect.element(textarea).toHaveValue("@产品 @协作11 ");

    await userEvent.click(trigger);
    await userEvent.click(roster.getByRole("button", { name: /@总控.*Approve/ }));
    const approval = screen.getByRole("region", { name: "Approval needed" });
    await expect.element(approval).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect.element(approval).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Approval needed" })).toHaveFocus();
  });

  it("requires confirmation before deleting a room", async () => {
    const onDeleteRoom = vi.fn(async () => true);
    const onSend = vi.fn(async (_input: RoomSendInput) => ({ ok: true as const }));
    await using screen = await render(<RoomsHarness onSend={onSend} onDeleteRoom={onDeleteRoom} />);

    const switcher = screen.getByRole("button", { name: "Switch group chat" });
    await userEvent.click(switcher);
    const deleteRoom = page
      .getByRole("dialog", { name: "Group chats" })
      .getByRole("button", { name: "Delete group" })
      .first();
    await userEvent.click(deleteRoom);
    const confirmation = page.getByRole("alertdialog", { name: 'Delete group chat "产品评审群"?' });
    await expect.element(confirmation.getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(onDeleteRoom).not.toHaveBeenCalled();
    await userEvent.click(confirmation.getByRole("button", { name: "Confirm" }));
    expect(onDeleteRoom).toHaveBeenCalledExactlyOnceWith("room-a");
  });

  it("triggers event-driven launch pulse, live arrival animation, and relay handoff beam without replaying history", async () => {
    const roomA = makeRoom("room-a", "产品评审群");
    const makeRelayMessage = (step1Running: boolean): RoomTimelineMessage => ({
      id: "user-relay-live",
      kind: "user",
      text: "@产品 写方案 → @总控 复核",
      createdAt: "2026-01-01T00:00:30.000Z",
      targetMemberKeys: ["product", "host"],
      broadcastAll: false,
      routedToDefaultOwner: false,
      deliveries: [],
      relay: {
        status: "running",
        currentStepIndex: step1Running ? 1 : 0,
        steps: [
          {
            memberKey: "product",
            alias: "产品",
            ref: roomA.members[1]!.ref,
            instruction: "写方案",
            status: step1Running ? "completed" : "running",
          },
          {
            memberKey: "host",
            alias: "总控",
            ref: roomA.members[0]!.ref,
            instruction: "复核",
            status: step1Running ? "running" : "pending",
          },
        ],
      },
    });
    const onSend = vi.fn(async (_input: RoomSendInput) => ({ ok: true as const }));
    await using screen = await render(
      <RoomsHarness onSend={onSend} extraTimelineA={[makeRelayMessage(false)]} />,
      { router: false },
    );

    // Initial mount never replays history arrival or relay handoff beams.
    expect(screen.container.querySelector('[data-room-msg-arrive="true"]')).toBeNull();
    expect(screen.container.querySelector('[data-relay-pulse="beam"]')).toBeNull();
    expect(screen.container.querySelector("[data-composer-pulse]")).toBeNull();

    // Sending triggers the one-shot composer launch pulse.
    const textarea = screen.getByRole("textbox");
    await userEvent.click(textarea);
    await userEvent.type(textarea, "启动检查");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(screen.container.querySelector("[data-composer-pulse]")).not.toBeNull();

    // Transitioning step 2 from pending -> running fires the relay beam & node lock once,
    // and newly appended messages animate in.
    const newReply: RoomTimelineMessage = {
      id: "assistant-live-2",
      kind: "assistant",
      memberKey: "host",
      ref: roomA.members[0]!.ref,
      alias: "总控",
      runId: "run-2",
      sourceItemId: "item-2",
      fromStandaloneThread: false,
      text: "复核已开始。",
      streaming: false,
      createdAt: "2026-01-01T00:02:00.000Z",
      modelSelection: null,
    };
    await screen.rerender(
      <RoomsHarness onSend={onSend} extraTimelineA={[makeRelayMessage(true), newReply]} />,
    );
    expect(screen.container.querySelector('[data-relay-pulse="beam"]')).not.toBeNull();
    expect(screen.container.querySelector('[data-relay-pulse="node"]')).not.toBeNull();
    expect(screen.container.querySelectorAll('[data-room-msg-arrive="true"]')).toHaveLength(1);
  });

  it("renders persistent left group rail + collapsible active BOT desks on wide screens and compact summary on narrow screens", async () => {
    window.localStorage.removeItem("t3code:rooms:desksCollapsed");
    const onSend = vi.fn(async (_input: RoomSendInput) => ({ ok: true as const }));
    const badges = new Map<string, RoomBadgeSummary>([
      [
        "room-b",
        {
          unreadCount: 2,
          runningCount: 1,
          hasFailedUnread: false,
          latestPreview: "@运维: 已完成灰度发布",
        },
      ],
    ]);

    const originalViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
    };

    await using screen = await render(<RoomsHarness onSend={onSend} roomBadges={badges} />);

    // Wide viewport shows left room rail and collapsible top active BOT desks.
    await expect.element(screen.getByTestId("room-list-rail")).toBeVisible();
    await expect.element(screen.getByTestId("room-active-desks")).toBeVisible();
    await expect.element(screen.getByTestId("room-narrow-summary")).not.toBeVisible();

    // Clicking a desk card injects @alias into the composer.
    await userEvent.click(screen.getByTestId("room-desk-card-产品"));
    expect((screen.getByRole("textbox").element() as HTMLTextAreaElement).value).toContain(
      "@产品 ",
    );

    // Collapsing and expanding desks works cleanly.
    await userEvent.click(screen.getByTestId("room-desks-collapse"));
    await expect.element(screen.getByTestId("room-active-desks")).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId("room-desks-header-toggle"));
    await expect.element(screen.getByTestId("room-active-desks")).toBeVisible();

    // Narrow viewport automatically collapses the left rail and reveals the compact summary strip.
    await page.viewport(420, 720);
    await expect.element(screen.getByTestId("room-list-rail")).not.toBeVisible();
    await expect.element(screen.getByTestId("room-narrow-summary")).toBeVisible();
    await expect
      .element(screen.getByTestId("room-narrow-summary").getByText("2 unread").first())
      .toBeVisible();
    // On a short narrow screen (400x360) with desks AND approval drawer open, composer & Send stay inside viewport.
    await page.viewport(400, 360);
    const composerRect = screen.getByRole("textbox").element().getBoundingClientRect();
    const sendRect = screen.getByRole("button", { name: "Send" }).element().getBoundingClientRect();
    expect(composerRect.bottom).toBeLessThanOrEqual(360);
    expect(sendRect.bottom).toBeLessThanOrEqual(360);

    // Collapsing desks from inside moves focus back to the visible header overflow trigger at narrow width.
    await userEvent.click(screen.getByTestId("room-desks-collapse"));
    await expect.element(screen.getByTestId("room-header-more-actions")).toHaveFocus();
  });

  it("keeps approval controls, 14-line composer with reply + attachment, and Send button visible inside 400x360 viewport", async () => {
    window.localStorage.removeItem("t3code:rooms:desksCollapsed");
    const onSend = vi.fn(async (_input: RoomSendInput) => ({ ok: true as const }));
    const originalViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(400, 360);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
    };

    const longDetail = Array.from(
      { length: 10 },
      (_, index) => `rm -rf /tmp/build-cache-${index + 1} && pnpm deploy --env=staging`,
    ).join("\n");
    const longReason =
      "This command cleans stale staging artifacts and publishes the updated bundle to the canary pool. Verify target host and environment flags before approving.";
    pendingApprovalsByThread["room-a-host"] = {
      approvals: [
        {
          requestId: RuntimeRequestId.make("req-approval-long"),
          requestKind: "command",
          detail: longDetail,
          reason: longReason,
          responseCapability: "live",
          createdAt: "2026-01-01T00:01:00.000Z",
        },
      ],
    };

    try {
      document.documentElement.dataset.agentIslandVisible = "true";
      await using screen = await render(<RoomsHarness onSend={onSend} approvalAlias="总控" />);

      await expect.element(screen.getByTestId("room-active-desks")).toBeVisible();
      await userEvent.click(screen.getByTestId("room-desk-card-总控"));

      // Approval header + Approve/Decline buttons are immediately visible inside upper chrome without manual scrolling,
      // even when detail and reason are long.
      const upperRect = screen.getByTestId("room-upper-chrome").element().getBoundingClientRect();
      const closeApprovalBtn = screen.getByRole("button", { name: "Close approval panel" });
      const approveBtn = screen
        .getByRole("region", { name: "Approval needed" })
        .getByRole("button", { name: "Approve" });
      const declineBtn = screen
        .getByRole("region", { name: "Approval needed" })
        .getByRole("button", { name: "Decline" });
      await expect.element(closeApprovalBtn).toBeVisible();
      await expect.element(approveBtn).toBeVisible();
      await expect.element(declineBtn).toBeVisible();
      expect(closeApprovalBtn.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
        upperRect.bottom + 1,
      );
      expect(approveBtn.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
        upperRect.bottom + 1,
      );
      expect(declineBtn.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
        upperRect.bottom + 1,
      );

      // Close approval, reply to a message + attach an image + fill 14 lines of text,
      // then reopen approval from the header: both approval controls AND Send stay inside 400x360.
      await userEvent.click(closeApprovalBtn);
      await userEvent.click(screen.getByRole("button", { name: "Reply" }).first());
      await expect.element(screen.getByRole("button", { name: "Cancel reply" })).toBeVisible();
      const fileInput = screen.container.querySelector('input[type="file"]');
      expect(fileInput).not.toBeNull();
      await userEvent.upload(
        fileInput as HTMLInputElement,
        new File([PNG_BYTES], "screen.png", { type: "image/png" }),
      );
      await expect.element(screen.getByRole("button", { name: "Remove screen.png" })).toBeVisible();

      const textarea = screen.getByRole("textbox");
      await userEvent.click(textarea);
      const fourteenLines = Array.from({ length: 14 }, (_, i) => `line-${i + 1}`).join("\n");
      await userEvent.fill(textarea, fourteenLines);
      const sendRect = screen
        .getByRole("button", { name: "Send" })
        .element()
        .getBoundingClientRect();
      expect(sendRect.bottom).toBeLessThanOrEqual(360);

      await userEvent.click(screen.getByRole("button", { name: "Approval needed" }));
      const upperAfterReopen = screen
        .getByTestId("room-upper-chrome")
        .element()
        .getBoundingClientRect();
      const reopenedClose = screen.getByRole("button", { name: "Close approval panel" });
      const reopenedApprove = screen
        .getByRole("region", { name: "Approval needed" })
        .getByRole("button", { name: "Approve" });
      const reopenedDecline = screen
        .getByRole("region", { name: "Approval needed" })
        .getByRole("button", { name: "Decline" });
      expect(reopenedClose.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
        upperAfterReopen.bottom + 1,
      );
      expect(reopenedApprove.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
        upperAfterReopen.bottom + 1,
      );
      expect(reopenedDecline.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
        upperAfterReopen.bottom + 1,
      );
      expect(
        screen.getByRole("button", { name: "Send" }).element().getBoundingClientRect().bottom,
      ).toBeLessThanOrEqual(360);

      // Empty room (no timeline messages) with 14-line draft and approval open keeps Approve/Decline directly hit-testable.
      await screen.rerender(<RoomsHarness onSend={onSend} approvalAlias="总控" emptyTimelineA />);
      const emptyUpper = screen.getByTestId("room-upper-chrome").element().getBoundingClientRect();
      const emptyApprovalRegion = screen.getByRole("region", { name: "Approval needed" }).element();
      const emptyApproveEl = screen
        .getByRole("region", { name: "Approval needed" })
        .getByRole("button", { name: "Approve" })
        .element();
      const emptyDeclineEl = screen
        .getByRole("region", { name: "Approval needed" })
        .getByRole("button", { name: "Decline" })
        .element();
      const emptyApproveRect = emptyApproveEl.getBoundingClientRect();
      const emptyDeclineRect = emptyDeclineEl.getBoundingClientRect();
      expect(emptyApproveRect.top).toBeGreaterThanOrEqual(emptyUpper.top - 1);
      expect(emptyApproveRect.bottom).toBeLessThanOrEqual(emptyUpper.bottom + 1);
      expect(emptyDeclineRect.top).toBeGreaterThanOrEqual(emptyUpper.top - 1);
      expect(emptyDeclineRect.bottom).toBeLessThanOrEqual(emptyUpper.bottom + 1);
      expect(
        emptyApprovalRegion.contains(
          document.elementFromPoint(
            emptyApproveRect.left + emptyApproveRect.width / 2,
            emptyApproveRect.top + emptyApproveRect.height / 2,
          ),
        ),
      ).toBe(true);
      expect(
        emptyApprovalRegion.contains(
          document.elementFromPoint(
            emptyDeclineRect.left + emptyDeclineRect.width / 2,
            emptyDeclineRect.top + emptyDeclineRect.height / 2,
          ),
        ),
      ).toBe(true);
    } finally {
      delete document.documentElement.dataset.agentIslandVisible;
      delete pendingApprovalsByThread["room-a-host"];
    }
  });

  it("restores focus cleanly across narrow-to-wide switcher resize, dialog cancel, and keyboard search clear", async () => {
    window.localStorage.removeItem("t3code:rooms:desksCollapsed");
    const onSend = vi.fn(async (_input: RoomSendInput) => ({ ok: true as const }));
    const originalViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(420, 720);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
    };

    const roomC = makeRoom("room-c", "测试验证群");
    await using screen = await render(<RoomsHarness onSend={onSend} extraRooms={[roomC]} />);

    // Open switcher from narrow summary -> Create group chat -> Escape returns focus to narrow summary button.
    const summaryTrigger = screen.getByTestId("room-narrow-summary").getByRole("button").first();
    await userEvent.click(summaryTrigger);
    await userEvent.click(page.getByRole("button", { name: "Create group chat" }));
    await expect.element(page.getByRole("dialog", { name: "Create AI group chat" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(summaryTrigger).toHaveFocus();

    // Open switcher from narrow summary, widen viewport so summary hides, then Escape falls back to header switcher.
    await userEvent.click(summaryTrigger);
    await expect.element(page.getByRole("dialog", { name: "Group chats" })).toBeVisible();
    await page.viewport(1280, 800);
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByRole("button", { name: "Switch group chat" })).toHaveFocus();

    // Rail search: while filtered, drop rooms from 3 to 2, then clear via keyboard -> focus moves to a room button.
    const railSearch = screen.getByRole("textbox", { name: "Search groups" });
    await userEvent.click(railSearch);
    await userEvent.type(railSearch, "产品");
    await screen.rerender(<RoomsHarness onSend={onSend} extraRooms={[]} />);
    await userEvent.click(railSearch);
    await userEvent.fill(railSearch, "");
    await expect
      .element(screen.getByRole("textbox", { name: "Search groups" }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByTestId("room-rail-item-room-a")).toHaveFocus();
  });

  it("handles repeated-member relay chains without duplicate keys and resets roster filter from +N overflow", async () => {
    window.localStorage.removeItem("t3code:rooms:desksCollapsed");
    const onSend = vi.fn(async (_input: RoomSendInput) => ({ ok: true as const }));
    const roomA = makeRoom("room-a", "产品评审群");
    const [baseMember] = roomA.members;
    const extraMembers = Array.from({ length: 4 }, (_, index) => ({
      ...baseMember!,
      key: `extra-${index}`,
      alias: `专家${index}`,
      ref: { environmentId: ENV_ID, threadId: ThreadId.make(`extra-${index}`) },
    }));
    const repeatRelayMessage: RoomTimelineMessage = {
      id: "user-repeat-relay",
      kind: "user",
      text: "@总控 → @产品 → @专家0 → @产品",
      createdAt: "2026-01-01T00:00:30.000Z",
      targetMemberKeys: ["host", "product", "extra-0"],
      broadcastAll: false,
      routedToDefaultOwner: false,
      deliveries: [],
      relay: {
        status: "running",
        currentStepIndex: 0,
        steps: [
          {
            memberKey: "host",
            alias: "总控",
            ref: roomA.members[0]!.ref,
            instruction: "",
            status: "running",
          },
          {
            memberKey: "product",
            alias: "产品",
            ref: roomA.members[1]!.ref,
            instruction: "",
            status: "pending",
          },
          {
            memberKey: "extra-0",
            alias: "专家0",
            ref: extraMembers[0]!.ref,
            instruction: "",
            status: "pending",
          },
          {
            memberKey: "product",
            alias: "产品",
            ref: roomA.members[1]!.ref,
            instruction: "",
            status: "pending",
          },
        ],
      },
    };

    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await using screen = await render(
        <RoomsHarness
          onSend={onSend}
          additionalMembers={extraMembers}
          extraTimelineA={[repeatRelayMessage]}
        />,
      );

      await expect.element(screen.getByTestId("room-active-relay-banner")).toBeVisible();
      const dupKeyErrors = consoleErrorSpy.mock.calls.filter((args) =>
        args.some((arg) => typeof arg === "string" && arg.includes("same key")),
      );
      expect(dupKeyErrors).toHaveLength(0);

      // Search inside roster, Escape to close, then reopen via +N overflow: filter must be cleared.
      await userEvent.click(screen.getByRole("button", { name: "Room members" }));
      const roster = page.getByRole("dialog", { name: "Room members" });
      await userEvent.type(roster.getByRole("textbox", { name: "Search members" }), "总控");
      await userEvent.keyboard("{Escape}");

      const overflowBtn = screen.getByTestId("room-desk-overflow");
      await userEvent.click(overflowBtn);
      const reopenedRoster = page.getByRole("dialog", { name: "Room members" });
      await expect
        .element(reopenedRoster.getByRole("textbox", { name: "Search members" }))
        .toHaveValue("");
      // Clicking the right-hand "+N more" desk card must anchor the roster beside it, not jump back to the left header pill.
      const overflowRect = overflowBtn.element().getBoundingClientRect();
      const rosterRect = reopenedRoster.element().getBoundingClientRect();
      expect(Math.abs(rosterRect.right - overflowRect.right)).toBeLessThan(24);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("opens Cinema 2.5D Office without race rounds, switches wings, summons corridor bots, pokes 1/3/5, and triages approval", async () => {
    window.localStorage.removeItem("t3code:rooms:desksCollapsed");
    await page.viewport(1280, 800);
    const onSend = vi.fn(async (_input: RoomSendInput) => ({ ok: true as const }));
    const roomA = makeRoom("room-a", "产品评审群");
    const [baseMember] = roomA.members;
    const extraMembers = Array.from({ length: 8 }, (_, index) => ({
      ...baseMember!,
      key: `bot-${index + 3}`,
      alias: `专家${index + 3}`,
      ref: { environmentId: ENV_ID, threadId: ThreadId.make(`room-a-bot-${index + 3}`) },
    }));

    pendingApprovalsByThread["room-a-product"] = {
      approvals: [
        {
          requestId: RuntimeRequestId.make("req-office-1"),
          kind: "command",
          title: "Run build:desktop",
          detail: "vp run build",
          createdAt: "2026-01-01T00:02:00.000Z",
          status: "pending",
        } as unknown as ThreadPendingApproval,
      ],
    };

    try {
      await using screen = await render(
        <RoomsHarness
          onSend={onSend}
          approvalAlias="产品"
          additionalMembers={extraMembers}
          emptyTimelineA
        />,
      );

      // Office view is available even when there are zero race rounds, and hides duplicate top Active BOT desks.
      await userEvent.click(screen.getByTestId("room-view-office"));
      await expect.element(screen.getByTestId("room-office-view")).toBeVisible();
      await expect.element(screen.getByTestId("office-cinema-stage")).toBeVisible();
      await expect.element(screen.getByTestId("room-active-desks")).not.toBeInTheDocument();

      // 10 members -> 6 in main cabin + 4 in corridor + 2 fixed wing tabs.
      await expect.element(screen.getByTestId("office-wing-priority")).toBeVisible();
      await expect.element(screen.getByTestId("office-wing-0")).toBeVisible();
      await expect.element(screen.getByTestId("office-wing-1")).toBeVisible();
      await expect.element(screen.getByTestId("office-corridor-strip")).toBeVisible();

      // Switch to Wing 2 (7-10) and confirm bot-9 is seated.
      await userEvent.click(screen.getByTestId("office-wing-1"));
      await expect.element(screen.getByTestId("office-seat-专家9")).toBeVisible();

      // Return to Priority and summon a corridor bot into main cabin with @mention prefilled.
      await userEvent.click(screen.getByTestId("office-wing-priority"));
      await userEvent.click(screen.getByTestId("office-corridor-专家10"));
      await expect.element(screen.getByTestId("office-seat-专家10")).toBeVisible();
      await expect
        .element(screen.getByRole("textbox", { name: "Message" }))
        .toHaveValue("@专家10 ");

      // 1-click Back-Wall triage opens the inline approval drawer without leaving Office view.
      await userEvent.click(screen.getByTestId("office-wall-triage-ticket"));
      const closeApprovalBtn = screen.getByRole("button", { name: "Close approval panel" });
      await expect.element(closeApprovalBtn).toBeVisible();
      await expect.element(screen.getByTestId("room-office-view")).toBeVisible();
      await userEvent.click(closeApprovalBtn);
      await expect.element(closeApprovalBtn).not.toBeInTheDocument();

      // Poking a desk pelican advances poke1 -> poke3 -> poke5 while keeping at most 1 active rig.
      const hostSeat = screen.getByTestId("office-seat-总控");
      await userEvent.click(hostSeat);
      expect(hostSeat.element().getAttribute("data-cue")).toBe("poke1");
      expect(document.querySelectorAll('[data-pelican-rig="active"]').length).toBeLessThanOrEqual(
        1,
      );
      const hudPoke = screen.getByTestId("office-hud-poke");
      await userEvent.click(hudPoke);
      await userEvent.click(hudPoke);
      expect(hostSeat.element().getAttribute("data-cue")).toBe("poke3");
      await userEvent.click(hudPoke);
      await userEvent.click(hudPoke);
      expect(hostSeat.element().getAttribute("data-cue")).toBe("poke5");

      // Narrow 360px mobile layout uses compact 3-column grid with zero horizontal overflow,
      // non-overlapping HUD info/actions, and full keyboard shortcuts (Arrows, @, a).
      await page.viewport(360, 740);
      await expect.element(screen.getByTestId("office-compact-grid")).toBeVisible();
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(360);

      const hudInfoRect = screen.getByTestId("office-hud-info").element().getBoundingClientRect();
      const hudActionsRect = screen
        .getByTestId("office-hud-actions")
        .element()
        .getBoundingClientRect();
      const separatedHorizontally = hudInfoRect.right <= hudActionsRect.left + 1;
      const separatedVertically = hudInfoRect.bottom <= hudActionsRect.top + 1;
      expect(separatedHorizontally || separatedVertically).toBe(true);

      const compactHost = screen.getByTestId("office-compact-seat-总控");
      const compactProduct = screen.getByTestId("office-compact-seat-产品");
      (compactHost.element() as HTMLElement).focus();
      await userEvent.keyboard("{ArrowRight}");
      await expect.element(compactProduct).toHaveFocus();
      await userEvent.keyboard("@");
      await expect
        .element(screen.getByRole("textbox", { name: "Message" }))
        .toHaveValue("@产品 @专家10 ");
      (compactProduct.element() as HTMLElement).focus();
      // Modified shortcuts (Alt+ArrowLeft, Ctrl+A) must pass through without moving seat focus or opening approval.
      await userEvent.keyboard("{Alt>}{ArrowLeft}{/Alt}");
      await expect.element(compactProduct).toHaveFocus();
      await userEvent.keyboard("{Control>}a{/Control}");
      await expect
        .element(screen.getByRole("button", { name: "Close approval panel" }))
        .not.toBeInTheDocument();
      await userEvent.keyboard("a");
      await expect
        .element(screen.getByRole("button", { name: "Close approval panel" }))
        .toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: "Close approval panel" }));
    } finally {
      delete pendingApprovalsByThread["room-a-product"];
      await page.viewport(1280, 800);
    }
  });

  it("switches office atmosphere themes, swaps seats via Shift+Arrow and drag with per-room persistence, and shows wall telemetry", async () => {
    window.localStorage.removeItem("t3code:rooms:desksCollapsed");
    window.localStorage.removeItem("t3code:rooms:officeTheme");
    window.localStorage.removeItem("t3code:rooms:officeSeatOrder:v1");
    await page.viewport(1280, 800);
    const onSend = vi.fn(async (_input: RoomSendInput) => ({ ok: true as const }));
    const roomA = makeRoom("room-a", "产品评审群");
    const raceUserMsg: RoomTimelineMessage = {
      id: "user-office-race",
      kind: "user",
      text: "@总控 @产品 对比方案",
      createdAt: "2026-01-01T00:00:30.000Z",
      targetMemberKeys: ["host", "product"],
      broadcastAll: false,
      routedToDefaultOwner: false,
      winnerMemberKey: "product",
      deliveries: [
        {
          memberKey: "host",
          ref: roomA.members[0]!.ref,
          alias: "总控",
          commandId: "cmd-h",
          messageId: "msg-h",
          status: "completed",
          updatedAt: "2026-01-01T00:00:45.000Z",
        },
        {
          memberKey: "product",
          ref: roomA.members[1]!.ref,
          alias: "产品",
          commandId: "cmd-p",
          messageId: "msg-p",
          status: "completed",
          updatedAt: "2026-01-01T00:00:40.000Z",
        },
      ],
    };

    try {
      await using screen = await render(
        <RoomsHarness onSend={onSend} extraTimelineA={[raceUserMsg]} />,
      );

      await userEvent.click(screen.getByTestId("room-view-office"));
      const officeView = screen.getByTestId("room-office-view");
      await expect.element(officeView).toBeVisible();
      expect(officeView.element().getAttribute("data-office-theme")).toBe("cyber");

      // Wall telemetry strip and latest race digest render cleanly on the back-wall screen.
      await expect.element(screen.getByTestId("office-wall-telemetry")).toBeVisible();
      expect(screen.getByTestId("office-wall-digest").element().textContent).toContain(
        "Latest race: 2/2 replied · Winner @产品",
      );

      // Theme switching updates attribute and persists to localStorage.
      await userEvent.click(screen.getByTestId("office-theme-warm"));
      expect(officeView.element().getAttribute("data-office-theme")).toBe("warm");
      expect(window.localStorage.getItem("t3code:rooms:officeTheme")).toBe("warm");

      await userEvent.click(screen.getByTestId("office-theme-midnight"));
      expect(officeView.element().getAttribute("data-office-theme")).toBe("midnight");
      expect(window.localStorage.getItem("t3code:rooms:officeTheme")).toBe("midnight");

      // Keyboard Shift+ArrowRight swaps seat 0 (@总控) with seat 1 (@产品) without intercepting Alt/Ctrl.
      const hostSeat = screen.getByTestId("office-seat-总控");
      const productSeat = screen.getByTestId("office-seat-产品");
      expect(hostSeat.element().getAttribute("data-seat-index")).toBe("0");
      expect(productSeat.element().getAttribute("data-seat-index")).toBe("1");

      (hostSeat.element() as HTMLElement).focus();
      await userEvent.keyboard("{Alt>}{ArrowRight}{/Alt}");
      expect(hostSeat.element().getAttribute("data-seat-index")).toBe("0");

      await userEvent.keyboard("{Shift>}{ArrowRight}{/Shift}");
      await expect
        .element(screen.getByTestId("office-seat-总控"))
        .toHaveAttribute("data-seat-index", "1");
      await expect
        .element(screen.getByTestId("office-seat-产品"))
        .toHaveAttribute("data-seat-index", "0");
      await expect.element(screen.getByTestId("office-reset-seats")).toBeVisible();

      // Switch to Room B (must stay default order) and back to Room A (must restore persisted order & theme).
      await userEvent.click(screen.getByTestId("room-rail-item-room-b"));
      await userEvent.click(screen.getByTestId("room-view-office"));
      expect(
        screen.getByTestId("room-office-view").element().getAttribute("data-office-theme"),
      ).toBe("midnight");
      expect(screen.getByTestId("office-seat-总控").element().getAttribute("data-seat-index")).toBe(
        "0",
      );
      await expect.element(screen.getByTestId("office-reset-seats")).not.toBeInTheDocument();

      await userEvent.click(screen.getByTestId("room-rail-item-room-a"));
      await userEvent.click(screen.getByTestId("room-view-office"));
      await expect
        .element(screen.getByTestId("office-seat-总控"))
        .toHaveAttribute("data-seat-index", "1");
      await expect
        .element(screen.getByTestId("office-seat-产品"))
        .toHaveAttribute("data-seat-index", "0");

      // Reset seats restores default order and hides the reset button.
      await userEvent.click(screen.getByTestId("office-reset-seats"));
      expect(screen.getByTestId("office-seat-总控").element().getAttribute("data-seat-index")).toBe(
        "0",
      );
      await expect.element(screen.getByTestId("office-reset-seats")).not.toBeInTheDocument();

      // Pointer drag on desktop SVG stage swaps slot 0 (@总控) onto slot 1 (@产品).
      const stageEl = screen.getByTestId("office-cinema-stage").element();
      const stageRect = stageEl.getBoundingClientRect();
      const slot0X = stageRect.left + (476 / 1664) * stageRect.width;
      const slot0Y = stageRect.top + (410 / 936) * stageRect.height;
      const slot1X = stageRect.left + (836 / 1664) * stageRect.width;
      const slot1Y = stageRect.top + (410 / 936) * stageRect.height;
      screen
        .getByTestId("office-seat-总控")
        .element()
        .dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            button: 0,
            clientX: slot0X,
            clientY: slot0Y,
          }),
        );
      stageEl.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          buttons: 1,
          clientX: slot1X,
          clientY: slot1Y,
        }),
      );
      stageEl.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          button: 0,
          clientX: slot1X,
          clientY: slot1Y,
        }),
      );
      await expect
        .element(screen.getByTestId("office-seat-总控"))
        .toHaveAttribute("data-seat-index", "1");
      await expect
        .element(screen.getByTestId("office-seat-产品"))
        .toHaveAttribute("data-seat-index", "0");

      // Immediately after a cross-seat drag swap, the very first normal click on the other seat must NOT be swallowed.
      await userEvent.click(screen.getByTestId("office-seat-产品"));
      await expect
        .element(screen.getByTestId("office-seat-产品"))
        .toHaveAttribute("data-cue", "poke1");
      expect(screen.getByTestId("office-hud-info").element().textContent).toContain("@产品");

      // 360px narrow viewport keeps theme switcher, telemetry, compact grid, and HUD with zero horizontal overflow.
      await page.viewport(360, 740);
      await expect.element(screen.getByTestId("office-theme-switcher")).toBeVisible();
      await expect.element(screen.getByTestId("office-compact-telemetry")).toBeVisible();
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(360);
    } finally {
      window.localStorage.removeItem("t3code:rooms:officeTheme");
      window.localStorage.removeItem("t3code:rooms:officeSeatOrder:v1");
      await page.viewport(1280, 800);
    }
  });

  it("creates an empty department for a remote scratch workspace under the merged sidebar scratch projectKey", async () => {
    using stack = new DisposableStack();
    resetProjectDepartmentsForTests();
    stack.defer(() => resetProjectDepartmentsForTests());

    const primaryEnvId = EnvironmentId.make("env-primary");
    const remoteEnvId = ENV_ID;
    const localScratch: Project = {
      id: ProjectId.make("local-scratch"),
      environmentId: primaryEnvId,
      title: "No project",
      workspaceRoot: "/local/scratch",
      repositoryIdentity: null,
      isScratch: true,
      defaultModelSelection: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      scripts: [],
    };
    const remoteScratch: Project = {
      id: ProjectId.make("remote-scratch"),
      environmentId: remoteEnvId,
      title: "No project",
      workspaceRoot: "/remote/scratch",
      repositoryIdentity: null,
      isScratch: true,
      defaultModelSelection: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      scripts: [],
    };
    const hostThread = makeThreadFixture({
      id: ThreadId.make("room-a-host"),
      environmentId: remoteEnvId,
      projectId: remoteScratch.id,
      title: "总控线程",
    });

    const prevProjects = vi.mocked(useProjects).getMockImplementation();
    const prevThreads = vi.mocked(useQuietThreadShells).getMockImplementation();
    const prevPrimaryEnv = vi.mocked(usePrimaryEnvironmentId).getMockImplementation();
    stack.defer(() => {
      if (prevProjects) vi.mocked(useProjects).mockImplementation(prevProjects);
      else vi.mocked(useProjects).mockRestore();
      if (prevThreads) vi.mocked(useQuietThreadShells).mockImplementation(prevThreads);
      else vi.mocked(useQuietThreadShells).mockRestore();
      if (prevPrimaryEnv) vi.mocked(usePrimaryEnvironmentId).mockImplementation(prevPrimaryEnv);
      else vi.mocked(usePrimaryEnvironmentId).mockRestore();
    });
    vi.mocked(useProjects).mockReturnValue([localScratch, remoteScratch]);
    vi.mocked(useQuietThreadShells).mockReturnValue([hostThread as never]);
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(primaryEnvId);

    const onSend = vi.fn(async (_input: RoomSendInput) => ({ ok: true as const }));
    await using screen = await render(<RoomsHarness onSend={onSend} />, { router: false });

    await userEvent.click(screen.getByTestId("rooms-new-department"));
    await expect.element(page.getByTestId("wizard-switch-empty-department")).toBeVisible();
    await userEvent.click(page.getByTestId("wizard-switch-empty-department"));

    const nameInput = page.getByTestId("empty-department-name-input");
    await expect.element(nameInput).toBeVisible();
    await userEvent.fill(nameInput, "Scratch Ops");
    await userEvent.click(page.getByTestId("empty-department-submit"));

    const departments = getProjectDepartmentsSnapshot();
    expect(departments).toHaveLength(1);
    expect(departments[0]).toMatchObject({
      name: "Scratch Ops",
      projectKey: "\0no-project",
      roomId: null,
      threadKeys: [],
    });
  });

  it("shows Back to workspace and hides desktop pop-out controls in plain Web mode", async () => {
    using stack = new DisposableStack();
    resetRoomsEntranceForTests();
    stack.defer(() => resetRoomsEntranceForTests());
    const prevBridge = window.desktopBridge;
    delete window.desktopBridge;
    stack.defer(() => {
      if (prevBridge === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = prevBridge;
      }
    });

    recordNonRoomsLocation("/desktop-test/thread-42");

    const room = makeRoom("room-web", "设计讨论组");
    const controller: RoomsControllerState = {
      rooms: [room],
      activeRoom: room,
      activeRoomMembers: makeLiveMembers(room),
      candidateThreads: [],
      timeline: [],
      storageError: null,
      searchQuery: "",
      setSearchQuery: vi.fn(),
      selectRoom: vi.fn(),
      createRoom: vi.fn(async () => ({ ok: true as const, room })),
      updateRoom: vi.fn(async () => ({ ok: true as const, room })),
      deleteRoom: vi.fn(async () => true),
      sendRoomMessage: vi.fn(async () => ({ ok: true as const })),
      retryDelivery: vi.fn(async () => {}),
      openMemberThread: vi.fn(),
      parseDraftMentions: (text) => parseRoomMentions(text, room.members, room.defaultOwnerKey),
    };

    const rootRoute = createRootRoute({
      component: () => (
        <SidebarProvider>
          <RoomsRouteOutlet />
        </SidebarProvider>
      ),
    });
    const threadRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/$environmentId/$threadId",
      component: () => <div data-testid="returned-thread">Thread 42</div>,
    });
    const roomsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/rooms",
      component: () => <RoomsPage controller={controller} />,
    });
    function RoomsRouteOutlet() {
      const location = useLocation();
      if (location.pathname === "/rooms") return <RoomsPage controller={controller} />;
      return <div data-testid="returned-thread">{location.pathname}</div>;
    }
    const router = createRouter({
      routeTree: rootRoute.addChildren([threadRoute, roomsRoute]),
      history: createMemoryHistory({ initialEntries: ["/rooms"] }),
    });

    await using screen = await render(<RouterProvider router={router} />, { router: false });

    const backButton = screen.container.querySelector('[data-testid="room-back-to-workspace"]');
    expect(backButton).not.toBeNull();
    expect(backButton?.getAttribute("title")).toBeNull();
    expect(screen.container.querySelector('[data-testid="room-popout-window"]')).toBeNull();
    expect(screen.container.querySelector('[data-testid="room-pin-window"]')).toBeNull();
    expect(screen.container.querySelector('[data-testid="room-dock-window"]')).toBeNull();

    await userEvent.click(screen.getByTestId("room-back-to-workspace"));
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/desktop-test/thread-42");
    });
  });

  it("pops out and pins from desktop main window and navigates main window back to coding", async () => {
    using stack = new DisposableStack();
    resetRoomsEntranceForTests();
    stack.defer(() => resetRoomsEntranceForTests());
    const prevBridge = window.desktopBridge;
    stack.defer(() => {
      if (prevBridge === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = prevBridge;
      }
    });

    let stateListener: ((state: DesktopRoomsWindowState) => void) | null = null;
    const openRoomsWindow = vi.fn(
      async (input?: { alwaysOnTop?: boolean }): Promise<DesktopRoomsWindowState> => ({
        open: true,
        alwaysOnTop: input?.alwaysOnTop ?? false,
      }),
    );
    const setRoomsWindowAlwaysOnTop = vi.fn(
      async (alwaysOnTop: boolean): Promise<DesktopRoomsWindowState> => ({
        open: true,
        alwaysOnTop,
      }),
    );
    window.desktopBridge = {
      openRoomsWindow,
      setRoomsWindowAlwaysOnTop,
      getRoomsWindowState: vi.fn(async () => ({ open: false, alwaysOnTop: false })),
      onRoomsWindowStateChange: (listener: (state: DesktopRoomsWindowState) => void) => {
        stateListener = listener;
        return () => {
          stateListener = null;
        };
      },
    } as unknown as DesktopBridge;

    recordNonRoomsLocation("/desktop-test/thread-77");

    const room = makeRoom("room-desktop", "研发群");
    const controller: RoomsControllerState = {
      rooms: [room],
      activeRoom: room,
      activeRoomMembers: makeLiveMembers(room),
      candidateThreads: [],
      timeline: [],
      storageError: null,
      searchQuery: "",
      setSearchQuery: vi.fn(),
      selectRoom: vi.fn(),
      createRoom: vi.fn(async () => ({ ok: true as const, room })),
      updateRoom: vi.fn(async () => ({ ok: true as const, room })),
      deleteRoom: vi.fn(async () => true),
      sendRoomMessage: vi.fn(async () => ({ ok: true as const })),
      retryDelivery: vi.fn(async () => {}),
      openMemberThread: vi.fn(),
      parseDraftMentions: (text) => parseRoomMentions(text, room.members, room.defaultOwnerKey),
    };

    const rootRoute = createRootRoute({
      component: () => (
        <SidebarProvider>
          <MainDesktopOutlet />
        </SidebarProvider>
      ),
    });
    const threadRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/$environmentId/$threadId",
      component: () => <div data-testid="coding-thread">Coding</div>,
    });
    const roomsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/rooms",
      component: () => <RoomsPage controller={controller} viewMode="office" />,
    });
    function MainDesktopOutlet() {
      const location = useLocation();
      if (location.pathname === "/rooms") {
        return <RoomsPage controller={controller} viewMode="office" />;
      }
      return <div data-testid="coding-thread">{location.pathname}</div>;
    }
    const router = createRouter({
      routeTree: rootRoute.addChildren([threadRoute, roomsRoute]),
      history: createMemoryHistory({ initialEntries: ["/rooms"] }),
    });

    await using screen = await render(<RouterProvider router={router} />, { router: false });

    const popoutButton = screen.container.querySelector('[data-testid="room-popout-window"]');
    const pinButton = screen.container.querySelector('[data-testid="room-pin-window"]');
    expect(popoutButton).not.toBeNull();
    expect(pinButton).not.toBeNull();
    expect(popoutButton?.getAttribute("title")).toBeNull();
    expect(pinButton?.getAttribute("title")).toBeNull();
    expect(pinButton?.getAttribute("aria-pressed")).toBe("false");

    // Clicking Pop out opens standalone window and returns main window to coding.
    await userEvent.click(screen.getByTestId("room-popout-window"));
    await vi.waitFor(() => {
      expect(openRoomsWindow).toHaveBeenCalledWith({ roomId: "room-desktop", view: "office" });
      expect(router.state.location.pathname).toBe("/desktop-test/thread-77");
    });

    // Return to /rooms and click Pin while closed -> opens with alwaysOnTop: true.
    await router.navigate({ to: "/rooms" });
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[data-testid="room-pin-window"]')).not.toBeNull(),
    );
    await userEvent.click(screen.getByTestId("room-pin-window"));
    await vi.waitFor(() => {
      expect(openRoomsWindow).toHaveBeenLastCalledWith({
        roomId: "room-desktop",
        view: "office",
        alwaysOnTop: true,
      });
      expect(router.state.location.pathname).toBe("/desktop-test/thread-77");
    });

    // When standalone window is already open & pinned, clicking Pin toggles unpin without leaving /rooms.
    await router.navigate({ to: "/rooms" });
    await vi.waitFor(() => expect(stateListener).not.toBeNull());
    await act(async () => {
      stateListener!({ open: true, alwaysOnTop: true });
    });
    expect(
      screen.container
        .querySelector('[data-testid="room-pin-window"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
    await userEvent.click(screen.getByTestId("room-pin-window"));
    await vi.waitFor(() => {
      expect(setRoomsWindowAlwaysOnTop).toHaveBeenCalledWith(false);
      expect(router.state.location.pathname).toBe("/rooms");
    });
  });

  it("renders standalone pop-out header without Back button, syncs pin aria-pressed, sets document title, and docks back", async () => {
    using stack = new DisposableStack();
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    const prevBridge = window.desktopBridge;
    const prevTitle = document.title;
    stack.defer(() => {
      __resetClientSettingsPersistenceForTests();
      if (prevBridge === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = prevBridge;
      }
      document.title = prevTitle;
    });

    let stateListener: ((state: DesktopRoomsWindowState) => void) | null = null;
    const setRoomsWindowAlwaysOnTop = vi.fn(
      async (alwaysOnTop: boolean): Promise<DesktopRoomsWindowState> => ({
        open: true,
        alwaysOnTop,
      }),
    );
    const dockRoomsToMainWindow = vi.fn(async () => {});
    window.desktopBridge = {
      openRoomsWindow: vi.fn(async () => ({ open: true, alwaysOnTop: false })),
      setRoomsWindowAlwaysOnTop,
      dockRoomsToMainWindow,
      getRoomsWindowState: vi.fn(async () => ({ open: true, alwaysOnTop: false })),
      onRoomsWindowStateChange: (listener: (state: DesktopRoomsWindowState) => void) => {
        stateListener = listener;
        return () => {
          stateListener = null;
        };
      },
      getClientSettings: async () => DEFAULT_CLIENT_SETTINGS,
      setClientSettings: async () => {},
    } as unknown as DesktopBridge;

    const room = makeRoom("room-standalone", "独立群聊室");
    const controller: RoomsControllerState = {
      rooms: [room],
      activeRoom: room,
      activeRoomMembers: makeLiveMembers(room),
      candidateThreads: [],
      timeline: [],
      storageError: null,
      searchQuery: "",
      setSearchQuery: vi.fn(),
      selectRoom: vi.fn(),
      createRoom: vi.fn(async () => ({ ok: true as const, room })),
      updateRoom: vi.fn(async () => ({ ok: true as const, room })),
      deleteRoom: vi.fn(async () => true),
      sendRoomMessage: vi.fn(async () => ({ ok: true as const })),
      retryDelivery: vi.fn(async () => {}),
      openMemberThread: vi.fn(),
      parseDraftMentions: (text) => parseRoomMentions(text, room.members, room.defaultOwnerKey),
    };

    await using screen = await render(
      <SidebarProvider>
        <RoomsPage controller={controller} viewMode="office" standalone />
      </SidebarProvider>,
      { router: false },
    );

    expect(screen.container.querySelector('[data-testid="room-back-to-workspace"]')).toBeNull();
    expect(screen.container.querySelector('[data-testid="room-popout-window"]')).toBeNull();
    const pinButton = screen.container.querySelector('[data-testid="room-pin-window"]');
    const dockButton = screen.container.querySelector('[data-testid="room-dock-window"]');
    expect(pinButton).not.toBeNull();
    expect(dockButton).not.toBeNull();
    expect(pinButton?.getAttribute("title")).toBeNull();
    expect(dockButton?.getAttribute("title")).toBeNull();
    expect(pinButton?.getAttribute("aria-pressed")).toBe("false");
    expect(document.title).toContain("独立群聊室");

    await userEvent.click(screen.getByTestId("room-pin-window"));
    await vi.waitFor(() => {
      expect(setRoomsWindowAlwaysOnTop).toHaveBeenCalledWith(true);
      expect(pinButton?.getAttribute("aria-pressed")).toBe("true");
    });

    await act(async () => {
      stateListener?.({ open: true, alwaysOnTop: false });
    });
    expect(pinButton?.getAttribute("aria-pressed")).toBe("false");

    await userEvent.click(screen.getByTestId("room-dock-window"));
    await vi.waitFor(() => {
      expect(dockRoomsToMainWindow).toHaveBeenCalledWith({
        roomId: "room-standalone",
        view: "office",
      });
    });
  });

  it("keeps header buttons hit-testable with zero overlap or WCO caption clipping at 520x480 (.wco + 150px inset) and 390x844 mobile", async () => {
    using stack = new DisposableStack();
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    const prevBridge = window.desktopBridge;
    const originalViewport = { width: window.innerWidth, height: window.innerHeight };
    const hadWco = document.documentElement.classList.contains("wco");
    const prevInset = document.documentElement.style.getPropertyValue(
      "--workspace-native-controls-inset",
    );
    stack.defer(() => {
      __resetClientSettingsPersistenceForTests();
      if (prevBridge === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = prevBridge;
      }
      if (!hadWco) {
        document.documentElement.classList.remove("wco");
      }
      if (prevInset) {
        document.documentElement.style.setProperty("--workspace-native-controls-inset", prevInset);
      } else {
        document.documentElement.style.removeProperty("--workspace-native-controls-inset");
      }
    });
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
    };

    const room: ChatRoom = {
      ...makeRoom("room-compact-wco", "核心架构与发布联调群"),
      workflow: {
        id: "wf-wco",
        name: "Release Flow",
        budgetTier: "balanced",
        escalationPolicy: "hybrid",
        nodes: [
          { id: "n1", kind: "handoff", label: "Build", memberKeys: ["host"] },
          { id: "n2", kind: "review", label: "Review", memberKeys: ["product"] },
        ],
      },
    };
    const raceUserMsg: RoomTimelineMessage = {
      id: "user-wco-race",
      kind: "user",
      text: "@总控 @产品 对比方案",
      createdAt: "2026-01-01T00:00:30.000Z",
      targetMemberKeys: ["host", "product"],
      broadcastAll: false,
      routedToDefaultOwner: false,
      deliveries: [
        {
          memberKey: "host",
          ref: room.members[0]!.ref,
          alias: "总控",
          commandId: "cmd-h",
          messageId: "msg-h",
          status: "completed",
          updatedAt: "2026-01-01T00:00:45.000Z",
        },
        {
          memberKey: "product",
          ref: room.members[1]!.ref,
          alias: "产品",
          commandId: "cmd-p",
          messageId: "msg-p",
          status: "completed",
          updatedAt: "2026-01-01T00:00:40.000Z",
        },
      ],
    };
    const membersWithApproval: readonly RoomMemberLiveInfo[] = makeLiveMembers(room).map(
      (member, index) => (index === 0 ? { ...member, phase: "approval" as const } : member),
    );
    const makeCompactController = (): RoomsControllerState => ({
      rooms: [room],
      activeRoom: room,
      activeRoomMembers: membersWithApproval,
      candidateThreads: [],
      timeline: [raceUserMsg],
      storageError: null,
      searchQuery: "",
      setSearchQuery: vi.fn(),
      selectRoom: vi.fn(),
      createRoom: vi.fn(async () => ({ ok: true as const, room })),
      updateRoom: vi.fn(async () => ({ ok: true as const, room })),
      deleteRoom: vi.fn(async () => true),
      sendRoomMessage: vi.fn(async () => ({ ok: true as const })),
      retryDelivery: vi.fn(async () => {}),
      openMemberThread: vi.fn(),
      parseDraftMentions: (text) => parseRoomMentions(text, room.members, room.defaultOwnerKey),
    });

    const assertHeaderGeometry = (maxRightPx: number) => {
      const header = document.querySelector<HTMLElement>("[data-workspace-page-header]")!;
      expect(header).not.toBeNull();
      const visibleButtons = Array.from(
        header.querySelectorAll<HTMLButtonElement>("button"),
      ).filter((button) => {
        const style = getComputedStyle(button);
        const rect = button.getBoundingClientRect();
        return (
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          rect.width > 0 &&
          rect.height > 0
        );
      });
      expect(visibleButtons.length).toBeGreaterThanOrEqual(4);
      const sorted = visibleButtons
        .map((button) => ({ button, rect: button.getBoundingClientRect() }))
        .toSorted((a, b) => a.rect.left - b.rect.left);
      for (const { button, rect } of sorted) {
        expect(
          rect.left,
          `left clipped: ${button.getAttribute("aria-label")}`,
        ).toBeGreaterThanOrEqual(0);
        expect(
          rect.right,
          `right clipped/WCO overlap (${rect.right} > ${maxRightPx}): ${button.getAttribute("aria-label")}`,
        ).toBeLessThanOrEqual(maxRightPx + 0.5);
      }
      for (let i = 1; i < sorted.length; i++) {
        const prev = sorted[i - 1]!;
        const curr = sorted[i]!;
        expect(
          prev.rect.right,
          `overlap between ${prev.button.getAttribute("aria-label")} and ${curr.button.getAttribute("aria-label")}`,
        ).toBeLessThanOrEqual(curr.rect.left + 0.5);
      }
    };

    // 1) Standalone Desktop 520x480 with .wco and 150px native controls inset (Compare + Approval + Workflow active).
    window.desktopBridge = {
      openRoomsWindow: vi.fn(async () => ({ open: true, alwaysOnTop: false })),
      setRoomsWindowAlwaysOnTop: vi.fn(async (alwaysOnTop: boolean) => ({
        open: true,
        alwaysOnTop,
      })),
      dockRoomsToMainWindow: vi.fn(async () => {}),
      getRoomsWindowState: vi.fn(async () => ({ open: true, alwaysOnTop: false })),
      onRoomsWindowStateChange: () => () => {},
      getClientSettings: async () => DEFAULT_CLIENT_SETTINGS,
      setClientSettings: async () => {},
    } as unknown as DesktopBridge;
    document.documentElement.classList.add("wco");
    document.documentElement.style.setProperty("--workspace-native-controls-inset", "150px");
    await page.viewport(520, 480);

    {
      await using screen = await render(
        <SidebarProvider>
          <RoomsPage controller={makeCompactController()} standalone />
        </SidebarProvider>,
        { router: false },
      );

      assertHeaderGeometry(520 - 150);

      // Hit-test centers of Room Switcher and Members pill with document.elementFromPoint.
      const switcherEl = screen.getByRole("button", { name: "Switch group chat" }).element();
      const switcherRect = switcherEl.getBoundingClientRect();
      expect(switcherRect.width).toBeGreaterThanOrEqual(50);
      const switcherHit = document.elementFromPoint(
        switcherRect.left + switcherRect.width / 2,
        switcherRect.top + switcherRect.height / 2,
      );
      expect(switcherEl.contains(switcherHit)).toBe(true);

      const membersEl = screen.getByRole("button", { name: "Room members" }).element();
      const membersRect = membersEl.getBoundingClientRect();
      const membersHit = document.elementFromPoint(
        membersRect.left + membersRect.width / 2,
        membersRect.top + membersRect.height / 2,
      );
      expect(membersEl.contains(membersHit)).toBe(true);

      // Overflow menu exposes folded secondary actions cleanly.
      await userEvent.click(screen.getByTestId("room-header-more-actions"));
      await expect.element(page.getByTestId("room-menu-compact-view")).toBeVisible();
      await expect.element(page.getByTestId("room-menu-workflow-board")).toBeVisible();
      await expect.element(page.getByTestId("room-menu-artifacts")).toBeVisible();
      await expect.element(page.getByTestId("room-menu-desks-toggle")).toBeVisible();
      await expect.element(page.getByTestId("room-menu-new-group")).toBeVisible();
    }

    // 2) Mobile Web 390x844 (without .wco and without desktopBridge).
    delete window.desktopBridge;
    document.documentElement.classList.remove("wco");
    document.documentElement.style.removeProperty("--workspace-native-controls-inset");
    await page.viewport(390, 844);

    {
      await using screen = await render(
        <SidebarProvider>
          <RoomsPage controller={makeCompactController()} />
        </SidebarProvider>,
        { router: false },
      );

      assertHeaderGeometry(390);

      const switcherEl = screen.getByRole("button", { name: "Switch group chat" }).element();
      const switcherRect = switcherEl.getBoundingClientRect();
      expect(switcherRect.width).toBeGreaterThanOrEqual(60);
      const switcherHit = document.elementFromPoint(
        switcherRect.left + switcherRect.width / 2,
        switcherRect.top + switcherRect.height / 2,
      );
      expect(switcherEl.contains(switcherHit)).toBe(true);

      await userEvent.click(screen.getByTestId("room-header-more-actions"));
      await expect.element(page.getByTestId("room-menu-workflow-board")).toBeVisible();
    }
  });

  it("redacts standalone document.title when broadcast privacy mode is active and restores it when turned off", async () => {
    using stack = new DisposableStack();
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, broadcastMode: false });
    const prevBridge = window.desktopBridge;
    const prevTitle = document.title;
    delete window.desktopBridge;
    stack.defer(() => {
      __resetClientSettingsPersistenceForTests();
      if (prevBridge === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = prevBridge;
      }
      document.title = prevTitle;
    });

    const room = makeRoom("room-secret", "机密收购项目群");
    const controller: RoomsControllerState = {
      rooms: [room],
      activeRoom: room,
      activeRoomMembers: makeLiveMembers(room),
      candidateThreads: [],
      timeline: [],
      storageError: null,
      searchQuery: "",
      setSearchQuery: vi.fn(),
      selectRoom: vi.fn(),
      createRoom: vi.fn(async () => ({ ok: true as const, room })),
      updateRoom: vi.fn(async () => ({ ok: true as const, room })),
      deleteRoom: vi.fn(async () => true),
      sendRoomMessage: vi.fn(async () => ({ ok: true as const })),
      retryDelivery: vi.fn(async () => {}),
      openMemberThread: vi.fn(),
      parseDraftMentions: (text) => parseRoomMentions(text, room.members, room.defaultOwnerKey),
    };

    await using _screen = await render(
      <SidebarProvider>
        <RoomsPage controller={controller} standalone />
      </SidebarProvider>,
      { router: false },
    );

    await vi.waitFor(() => {
      expect(document.title).toBe("机密收购项目群 · Yoyo Chat");
    });

    await act(async () => {
      await updateClientSettings({ broadcastMode: true });
    });
    await vi.waitFor(() => {
      expect(document.title).toBe("Yoyo Chat");
      expect(document.title).not.toContain("机密收购项目群");
    });

    await act(async () => {
      await updateClientSettings({ broadcastMode: false });
    });
    await vi.waitFor(() => {
      expect(document.title).toBe("机密收购项目群 · Yoyo Chat");
    });
  });

  it("syncs broadcastMode live in Electron standalone mode via desktopBridge.onClientSettingsChange", async () => {
    using stack = new DisposableStack();
    __resetClientSettingsPersistenceForTests();
    const prevBridge = window.desktopBridge;
    const prevTitle = document.title;
    let settingsListener: ((settings: ClientSettings) => void) | null = null;
    const unsubscribeSettings = vi.fn(() => {
      settingsListener = null;
    });
    window.desktopBridge = {
      openRoomsWindow: vi.fn(async () => ({ open: true, alwaysOnTop: false })),
      dockRoomsToMainWindow: vi.fn(async () => {}),
      setRoomsWindowAlwaysOnTop: vi.fn(async (alwaysOnTop: boolean) => ({
        open: true,
        alwaysOnTop,
      })),
      getRoomsWindowState: vi.fn(async () => ({ open: true, alwaysOnTop: false })),
      onRoomsWindowStateChange: () => () => {},
      getClientSettings: vi.fn(async () => ({
        ...DEFAULT_CLIENT_SETTINGS,
        broadcastMode: false,
      })),
      setClientSettings: vi.fn(async () => {}),
      onClientSettingsChange: vi.fn((listener: (settings: ClientSettings) => void) => {
        settingsListener = listener;
        return unsubscribeSettings;
      }),
    } as unknown as DesktopBridge;
    stack.defer(() => {
      __resetClientSettingsPersistenceForTests();
      if (prevBridge === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = prevBridge;
      }
      document.title = prevTitle;
    });

    const room = makeRoom("room-secret-electron", "机密收购项目群");
    const controller: RoomsControllerState = {
      rooms: [room],
      activeRoom: room,
      activeRoomMembers: makeLiveMembers(room),
      candidateThreads: [],
      timeline: [],
      storageError: null,
      searchQuery: "",
      setSearchQuery: vi.fn(),
      selectRoom: vi.fn(),
      createRoom: vi.fn(async () => ({ ok: true as const, room })),
      updateRoom: vi.fn(async () => ({ ok: true as const, room })),
      deleteRoom: vi.fn(async () => true),
      sendRoomMessage: vi.fn(async () => ({ ok: true as const })),
      retryDelivery: vi.fn(async () => {}),
      openMemberThread: vi.fn(),
      parseDraftMentions: (text) => parseRoomMentions(text, room.members, room.defaultOwnerKey),
    };

    function BroadcastModeProbe() {
      const enabled = useBroadcastModeEnabled();
      return <span data-testid="standalone-broadcast-mode">{enabled ? "on" : "off"}</span>;
    }

    await using screen = await render(
      <SidebarProvider>
        <BroadcastModeProbe />
        <RoomsPage controller={controller} standalone />
      </SidebarProvider>,
      { router: false },
    );

    await vi.waitFor(() => {
      expect(settingsListener).not.toBeNull();
      expect(document.title).toBe("机密收购项目群 · Yoyo Chat");
      expect(screen.getByTestId("standalone-broadcast-mode").element().textContent).toBe("off");
    });

    await act(async () => {
      settingsListener?.({ ...DEFAULT_CLIENT_SETTINGS, broadcastMode: true });
    });
    await vi.waitFor(() => {
      expect(document.title).toBe("Yoyo Chat");
      expect(document.title).not.toContain("机密收购项目群");
      expect(screen.getByTestId("standalone-broadcast-mode").element().textContent).toBe("on");
    });

    await act(async () => {
      settingsListener?.({ ...DEFAULT_CLIENT_SETTINGS, broadcastMode: false });
    });
    await vi.waitFor(() => {
      expect(document.title).toBe("机密收购项目群 · Yoyo Chat");
      expect(screen.getByTestId("standalone-broadcast-mode").element().textContent).toBe("off");
    });
  });

  it("prevents a slow initial getRoomsWindowState response from overwriting newer pin state updates", async () => {
    using stack = new DisposableStack();
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    const prevBridge = window.desktopBridge;
    stack.defer(() => {
      __resetClientSettingsPersistenceForTests();
      if (prevBridge === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = prevBridge;
      }
    });

    let resolveInitialState!: (state: DesktopRoomsWindowState) => void;
    const deferredInitialState = new Promise<DesktopRoomsWindowState>((resolve) => {
      resolveInitialState = resolve;
    });
    let stateListener: ((state: DesktopRoomsWindowState) => void) | null = null;
    window.desktopBridge = {
      openRoomsWindow: vi.fn(async () => ({ open: true, alwaysOnTop: false })),
      setRoomsWindowAlwaysOnTop: vi.fn(async (alwaysOnTop: boolean) => ({
        open: true,
        alwaysOnTop,
      })),
      dockRoomsToMainWindow: vi.fn(async () => {}),
      getRoomsWindowState: vi.fn(() => deferredInitialState),
      onRoomsWindowStateChange: (listener: (state: DesktopRoomsWindowState) => void) => {
        stateListener = listener;
        return () => {
          stateListener = null;
        };
      },
      getClientSettings: async () => DEFAULT_CLIENT_SETTINGS,
      setClientSettings: async () => {},
    } as unknown as DesktopBridge;

    const room = makeRoom("room-monotonic", "置顶竞态群");
    const controller: RoomsControllerState = {
      rooms: [room],
      activeRoom: room,
      activeRoomMembers: makeLiveMembers(room),
      candidateThreads: [],
      timeline: [],
      storageError: null,
      searchQuery: "",
      setSearchQuery: vi.fn(),
      selectRoom: vi.fn(),
      createRoom: vi.fn(async () => ({ ok: true as const, room })),
      updateRoom: vi.fn(async () => ({ ok: true as const, room })),
      deleteRoom: vi.fn(async () => true),
      sendRoomMessage: vi.fn(async () => ({ ok: true as const })),
      retryDelivery: vi.fn(async () => {}),
      openMemberThread: vi.fn(),
      parseDraftMentions: (text) => parseRoomMentions(text, room.members, room.defaultOwnerKey),
    };

    await using screen = await render(
      <SidebarProvider>
        <RoomsPage controller={controller} standalone />
      </SidebarProvider>,
      { router: false },
    );

    const pinButton = screen.container.querySelector('[data-testid="room-pin-window"]')!;
    await vi.waitFor(() => expect(stateListener).not.toBeNull());

    // Newer live event arrives BEFORE the slow initial getRoomsWindowState() resolves.
    await act(async () => {
      stateListener!({ open: true, alwaysOnTop: true });
    });
    expect(pinButton.getAttribute("aria-pressed")).toBe("true");

    // Slow initial getRoomsWindowState() now resolves with stale alwaysOnTop: false -> MUST be ignored.
    await act(async () => {
      resolveInitialState({ open: true, alwaysOnTop: false });
      await deferredInitialState;
    });
    expect(pinButton.getAttribute("aria-pressed")).toBe("true");
  });
});
