import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import {
  readThreadCharacterOverrides,
  resetThreadCharacterOverridesForTests,
  useThreadCharacterOverrides,
} from "~/state/rooms/characterOverrides";
import type { ChatRoom, RoomMemberLiveInfo } from "~/state/rooms/types";
import { render } from "../../../test/render";
import {
  CharacterAvatarPickerDialog,
  type CharacterAvatarPickerTarget,
} from "./CharacterAvatarPickerDialog";
import { RoomOfficeView } from "./RoomOfficeView";
import { RoomPelicanAvatar } from "./RoomPelicanAvatar";
import { buildSidebarCharacterHints, resolveRoomMemberVisuals } from "./threadCharacterSync";

const ENV_ID = EnvironmentId.make("env-avatar-browser");

const PNG_BYTES = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC",
  ),
  (char) => char.charCodeAt(0),
);

function makeRoomWithMembers(count: number): {
  readonly room: ChatRoom;
  readonly liveMembers: readonly RoomMemberLiveInfo[];
} {
  const members: ChatRoom["members"] = [
    {
      key: "env-avatar-browser:leader",
      ref: { environmentId: ENV_ID, threadId: ThreadId.make("leader") },
      alias: "项目经理",
      fallbackTitle: "项目经理",
      fallbackProjectTitle: "Yoyo Studio",
      accent: "blue",
      joinedAt: "2026-01-01T00:00:00.000Z",
    },
    ...Array.from({ length: count }, (_, idx) => ({
      key: `env-avatar-browser:teammate-${idx + 1}`,
      ref: { environmentId: ENV_ID, threadId: ThreadId.make(`teammate-${idx + 1}`) },
      alias: `成员${idx + 1}`,
      fallbackTitle: `普通讨论 ${idx + 1}`,
      fallbackProjectTitle: "Yoyo Studio",
      accent: "blue" as const,
      joinedAt: "2026-01-01T00:00:00.000Z",
    })),
  ];

  const room: ChatRoom = {
    id: "room-avatar-sync",
    name: "动物园同步测试群",
    description: "",
    defaultOwnerKey: "env-avatar-browser:leader",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    members,
  };

  const liveMembers: RoomMemberLiveInfo[] = members.map((member) => ({
    member,
    title: member.fallbackTitle,
    projectTitle: member.fallbackProjectTitle ?? "Yoyo Studio",
    modelSelection: null,
    phase: "idle",
    canOperate: true,
  }));

  return { room, liveMembers };
}

function CrossSurfaceAvatarHarness({ teammateCount = 2 }: { readonly teammateCount?: number }) {
  const { room, liveMembers } = makeRoomWithMembers(teammateCount);
  const overrides = useThreadCharacterOverrides();
  const roomVisuals = resolveRoomMemberVisuals(room.members, room.defaultOwnerKey, overrides);
  const sidebarHints = buildSidebarCharacterHints({
    rooms: [room],
    threads: room.members.map((member) => ({
      key: member.key,
      title: member.fallbackTitle,
      projectKey: "proj-yoyo",
    })),
    overrides,
  });

  const targetMember = room.members[1]!;
  const targetVisual = roomVisuals.get(targetMember.key)!;
  const sidebarHint = sidebarHints.get(targetMember.key)!;

  const [open, setOpen] = useState(false);
  const pickerTarget: CharacterAvatarPickerTarget = {
    threadKey: targetMember.key,
    title: targetMember.fallbackTitle,
    alias: targetMember.alias,
    isRoomLeader: false,
    defaultAccent: targetMember.accent,
    currentVisual: targetVisual,
  };

  return (
    <div className="flex flex-col gap-3 p-3">
      <div className="flex items-center gap-3">
        <button type="button" data-testid="open-avatar-picker" onClick={() => setOpen(true)}>
          Open avatar picker
        </button>

        <div data-testid="sidebar-surface-preview">
          <RoomPelicanAvatar
            memberKey={targetMember.key}
            alias={sidebarHint.alias}
            title={targetMember.fallbackTitle}
            accent={sidebarHint.accent}
            characterId={sidebarHint.characterId}
            mirrorX={sidebarHint.mirrorX}
            hueRotateDeg={sidebarHint.hueRotateDeg}
            customAvatarDataUrl={sidebarHint.customAvatarDataUrl}
            size="md"
          />
        </div>

        <div data-testid="chat-surface-preview">
          <RoomPelicanAvatar
            memberKey={targetMember.key}
            alias={targetMember.alias}
            title={targetMember.fallbackTitle}
            accent={targetVisual.accent}
            characterId={targetVisual.characterId}
            mirrorX={targetVisual.mirrorX}
            hueRotateDeg={targetVisual.hueRotateDeg}
            customAvatarDataUrl={targetVisual.customAvatarDataUrl}
            size="md"
          />
        </div>
      </div>

      <RoomOfficeView
        roomId={room.id}
        roomName={room.name}
        members={liveMembers}
        defaultOwnerKey={room.defaultOwnerKey}
        timeline={[]}
        raceRounds={[]}
        activeRelayMessage={null}
        pelicans={{
          atlasId: "test-atlas",
          activeCue: null,
          restingPoses: new Map(),
          onCueEnd: () => {},
        }}
        latestActivityAtByMember={new Map()}
        onMentionMember={() => {}}
        onPokeMember={() => {}}
        onOpenApproval={() => {}}
        onRetryDelivery={() => {}}
        onOpenMemberThread={() => {}}
      />

      <CharacterAvatarPickerDialog
        target={open ? pickerTarget : null}
        open={open}
        onOpenChange={setOpen}
      />
    </div>
  );
}

describe("CharacterAvatarPickerDialog & cross-surface sync", () => {
  it("syncs manual species/accent override across sidebar, chat, and 2.5D office, and restores auto-assign", async () => {
    window.localStorage.clear();
    resetThreadCharacterOverridesForTests();
    try {
      await using screen = await render(<CrossSurfaceAvatarHarness teammateCount={2} />);
      const targetKey = "env-avatar-browser:teammate-1";

      const sidebarPreview = screen.getByTestId("sidebar-surface-preview");
      const chatPreview = screen.getByTestId("chat-surface-preview");
      const initialCharacterId = sidebarPreview
        .element()
        .querySelector("[data-character-id]")
        ?.getAttribute("data-character-id");
      expect(initialCharacterId).toBeTruthy();
      expect(initialCharacterId).not.toBe("boss-pelican");

      await userEvent.click(screen.getByTestId("open-avatar-picker"));
      await expect.element(page.getByTestId("character-avatar-picker-dialog")).toBeVisible();
      await expect.element(page.getByTestId("avatar-picker-species-boss-pelican")).toBeDisabled();

      await userEvent.click(page.getByTestId("avatar-picker-species-panda-arch"));
      await userEvent.click(page.getByTestId("avatar-picker-accent-cyan"));
      await userEvent.click(page.getByTestId("avatar-picker-save"));

      await expect
        .element(page.getByTestId("character-avatar-picker-dialog"))
        .not.toBeInTheDocument();

      // Sidebar, chat, and 2.5D office seat must all reflect panda-arch immediately.
      expect(
        sidebarPreview
          .element()
          .querySelector("[data-character-id]")
          ?.getAttribute("data-character-id"),
      ).toBe("panda-arch");
      expect(
        chatPreview
          .element()
          .querySelector("[data-character-id]")
          ?.getAttribute("data-character-id"),
      ).toBe("panda-arch");
      const officeSeat = document.querySelector(`[data-testid="office-seat-成员1"]`);
      expect(officeSeat?.getAttribute("data-character-id")).toBe("panda-arch");

      // Reopen and restore auto-assign.
      await userEvent.click(screen.getByTestId("open-avatar-picker"));
      await userEvent.click(page.getByTestId("avatar-picker-reset"));
      await expect
        .element(page.getByTestId("character-avatar-picker-dialog"))
        .not.toBeInTheDocument();

      expect(readThreadCharacterOverrides()[targetKey]).toBeUndefined();
      expect(
        sidebarPreview
          .element()
          .querySelector("[data-character-id]")
          ?.getAttribute("data-character-id"),
      ).toBe(initialCharacterId);
      expect(
        document
          .querySelector(`[data-testid="office-seat-成员1"]`)
          ?.getAttribute("data-character-id"),
      ).toBe(initialCharacterId);
    } finally {
      window.localStorage.clear();
      resetThreadCharacterOverridesForTests();
    }
  });

  it("blocks SVG uploads with an inline error and crops valid PNG uploads across all surfaces", async () => {
    window.localStorage.clear();
    resetThreadCharacterOverridesForTests();
    try {
      await using screen = await render(<CrossSurfaceAvatarHarness teammateCount={2} />);
      const targetKey = "env-avatar-browser:teammate-1";

      await userEvent.click(screen.getByTestId("open-avatar-picker"));
      const fileInput = page.getByTestId("avatar-picker-file-input");

      const svgFile = new File(['<svg xmlns="http://www.w3.org/2000/svg"></svg>'], "evil.svg", {
        type: "image/svg+xml",
      });
      await userEvent.upload(fileInput, svgFile);
      await expect.element(page.getByRole("alert")).toBeVisible();

      const pngFile = new File([PNG_BYTES], "avatar.png", { type: "image/png" });
      await userEvent.upload(fileInput, pngFile);
      await expect.element(page.getByRole("alert")).not.toBeInTheDocument();

      await userEvent.click(page.getByTestId("avatar-picker-save"));
      await expect
        .element(page.getByTestId("character-avatar-picker-dialog"))
        .not.toBeInTheDocument();

      const stored = readThreadCharacterOverrides()[targetKey];
      expect(stored?.customAvatarDataUrl).toMatch(/^data:image\/(png|webp);base64,/);

      expect(
        screen
          .getByTestId("sidebar-surface-preview")
          .element()
          .querySelector("[data-custom-avatar='true']"),
      ).not.toBeNull();
      expect(
        screen
          .getByTestId("chat-surface-preview")
          .element()
          .querySelector("[data-custom-avatar='true']"),
      ).not.toBeNull();
      expect(
        document
          .querySelector(`[data-testid="office-seat-成员1"]`)
          ?.getAttribute("data-custom-avatar"),
      ).toBe("true");
    } finally {
      window.localStorage.clear();
      resetThreadCharacterOverridesForTests();
    }
  });

  it("renders 16th non-leader teammate with mirrorX overflow variant in a 17-member office", async () => {
    window.localStorage.clear();
    resetThreadCharacterOverridesForTests();
    try {
      await using screen = await render(<CrossSurfaceAvatarHarness teammateCount={16} />);
      // Switch to Wing 3 (wing-2, seats 13..17) where 成员16 sits.
      await userEvent.click(screen.getByTestId("office-wing-2"));

      const sixteenthSeat = document.querySelector(`[data-testid="office-seat-成员16"]`);
      expect(sixteenthSeat).not.toBeNull();
      expect(sixteenthSeat?.getAttribute("data-mirror-x")).toBe("true");
      expect(sixteenthSeat?.getAttribute("data-character-id")).not.toBe("boss-pelican");
    } finally {
      window.localStorage.clear();
      resetThreadCharacterOverridesForTests();
    }
  });
});
