import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { parseRoomMentions } from "~/state/rooms/mentions";
import type {
  ChatRoom,
  RoomCandidateThread,
  RoomMemberLiveInfo,
  RoomSendInput,
} from "~/state/rooms/types";
import { render } from "../../../test/render";
import { RoomComposer } from "./RoomComposer";
import { RoomEditorDialog } from "./RoomEditorDialog";

const ENV_ID = EnvironmentId.make("desktop-route-preview-test");

function makeRoom(): ChatRoom {
  return {
    id: "room-preview",
    name: "Engineering · Preview",
    description: "Route preview test room",
    defaultOwnerKey: "pm",
    createdAt: "2026-12-07T00:00:00.000Z",
    updatedAt: "2026-12-07T00:00:00.000Z",
    members: [
      {
        key: "pm",
        ref: { environmentId: ENV_ID, threadId: ThreadId.make("t-pm") },
        alias: "PM",
        fallbackTitle: "Engineering PM",
        fallbackProjectTitle: "T3 Code",
        accent: "amber",
        joinedAt: "2026-12-07T00:00:00.000Z",
      },
      {
        key: "dev",
        ref: { environmentId: ENV_ID, threadId: ThreadId.make("t-dev") },
        alias: "Dev",
        fallbackTitle: "Fullstack Engineer",
        fallbackProjectTitle: "T3 Code",
        accent: "blue",
        joinedAt: "2026-12-07T00:00:00.000Z",
      },
    ],
    workflow: {
      id: "wf-eng",
      name: "Engineering · Auto-Workflow",
      budgetTier: "balanced",
      escalationPolicy: "hybrid",
      nodes: [
        { id: "n-race", kind: "race", label: "Architecture Race", memberKeys: ["pm", "dev"] },
        { id: "n-dev", kind: "handoff", label: "Implementation", memberKeys: ["dev"] },
        { id: "n-gate", kind: "human_gate", label: "Owner Sign-off", memberKeys: ["pm"] },
      ],
    },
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

function ComposerPreviewHarness({
  room,
  onSend,
}: {
  readonly room: ChatRoom;
  readonly onSend: (input: RoomSendInput) => Promise<{ ok: true }>;
}) {
  const [autoWorkflowEnabled, setAutoWorkflowEnabled] = useState(true);
  return (
    <RoomComposer
      atlasId="route-preview-test"
      roomId={room.id}
      members={makeLiveMembers(room)}
      defaultOwnerKey={room.defaultOwnerKey}
      replyTo={null}
      workflow={room.workflow}
      hasWorkflow={Boolean(room.workflow && room.workflow.nodes.length > 0)}
      {...(room.workflow?.name ? { workflowName: room.workflow.name } : {})}
      autoWorkflowEnabled={autoWorkflowEnabled}
      onToggleAutoWorkflow={setAutoWorkflowEnabled}
      parseDraftMentions={(draft) => parseRoomMentions(draft, room.members, room.defaultOwnerKey)}
      onClearReply={() => undefined}
      onExpandImage={() => undefined}
      onSend={onSend}
    />
  );
}

function EditorPreviewHarness({
  room,
  autoWorkflowEnabled = true,
}: {
  readonly room: ChatRoom;
  readonly autoWorkflowEnabled?: boolean;
}) {
  const returnFocusRef = useRef<HTMLButtonElement | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const candidates: readonly RoomCandidateThread[] = room.members.map((member) => ({
    key: member.key,
    ref: member.ref,
    threadId: member.ref.threadId,
    environmentId: member.ref.environmentId,
    title: member.fallbackTitle,
    projectTitle: member.fallbackProjectTitle ?? "T3 Code",
    status: "idle",
    archived: false,
    updatedAt: member.joinedAt,
  }));

  return (
    <RoomEditorDialog
      activePelicanCue={null}
      onPelicanCueEnd={() => undefined}
      triggerAccentCycle={() => undefined}
      open
      onOpenChange={() => undefined}
      returnFocusRef={returnFocusRef}
      editingRoom={room}
      autoWorkflowEnabled={autoWorkflowEnabled}
      candidateThreads={candidates}
      searchQuery={searchQuery}
      onSearchQueryChange={setSearchQuery}
      onSave={async () => ({ ok: true })}
    />
  );
}

describe("Room live route preview", () => {
  it("updates RoomComposer route preview live across workflow, default host, @mention, @everyone, relay, invalid input, and race presets", async () => {
    const room = makeRoom();
    const onSend = vi.fn(async () => ({ ok: true as const }));
    await using screen = await render(<ComposerPreviewHarness room={room} onSend={onSend} />);

    const preview = screen.getByTestId("room-composer-route-preview");
    const textarea = screen.getByRole("textbox", { name: "Message" });

    // 1. Auto-Workflow ON: shows workflow mode + entry step & chain instead of misleading default host.
    await expect.element(preview).toHaveAttribute("data-route-kind", "workflow");
    await expect
      .element(
        preview.getByText(
          "Engineering · Auto-Workflow · Race(@PM, @Dev) → Handoff(@Dev) → Sign-off",
        ),
      )
      .toBeVisible();

    // 2. Toggle Auto-Workflow OFF: immediately falls back to default host (@PM).
    await screen.getByTestId("room-composer-auto-workflow").click();
    await expect.element(preview).toHaveAttribute("data-route-kind", "default_owner");
    await expect.element(preview.getByText("Default host")).toBeVisible();
    await expect.element(preview.getByText("→ @PM")).toBeVisible();

    // 3. Explicit @mention routes directly to @Dev.
    await textarea.fill("@Dev review this diff");
    await expect.element(preview).toHaveAttribute("data-route-kind", "mention");
    await expect.element(preview.getByText("→ @Dev")).toBeVisible();

    // 4. Broadcast @所有人 shows all members count and aliases.
    await textarea.fill("@所有人 sync status");
    await expect.element(preview).toHaveAttribute("data-route-kind", "broadcast");
    await expect.element(preview.getByText("2 members · @PM, @Dev")).toBeVisible();

    // 5. Unknown @alias shows blocked error and disables Send.
    await textarea.fill("@Ghost hello");
    await expect.element(preview).toHaveAttribute("data-route-kind", "blocked");
    await expect.element(preview.getByText("Unknown member: @Ghost")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Send" })).toBeDisabled();

    // 6. Valid relay chain overrides Auto-Workflow even when Auto-Workflow is ON.
    await screen.getByTestId("room-composer-auto-workflow").click();
    await textarea.fill("@PM spec → @Dev implement");
    await expect.element(preview).toHaveAttribute("data-route-kind", "relay");
    await expect.element(preview.getByText("Relay (2 steps): @PM → @Dev")).toBeVisible();

    // 7. Invalid adjacent-duplicate relay blocks even when Auto-Workflow is ON.
    await textarea.fill("@PM step 1 → @PM step 2");
    await expect.element(preview).toHaveAttribute("data-route-kind", "blocked");
    await expect
      .element(preview.getByText("Adjacent relay steps must use different members."))
      .toBeVisible();

    // 8. Selecting Flagship Race overrides relay and workflow immediately.
    await textarea.fill("compare architecture");
    await screen.getByTestId("room-composer-race-trigger").click();
    const flagshipMenuItem = page.getByTestId("room-race-preset-flagship");
    await expect
      .element(flagshipMenuItem)
      .toHaveTextContent("Flagship Race (GPT-6.3-Astra xhigh vs Gemini 4 Neon xhigh)");
    await flagshipMenuItem.click();
    await expect
      .element(screen.getByTestId("room-composer-race-chip"))
      .toHaveTextContent("Flagship Race (GPT-6.3-Astra xhigh vs Gemini 4 Neon xhigh)");
    await expect.element(preview).toHaveAttribute("data-route-kind", "race");
    await expect.element(preview.getByText("Flagship Race")).toBeVisible();
    await expect.element(preview.getByText(/@PM, @Dev/)).toBeVisible();
  });

  it("updates RoomEditorDialog default route preview live when switching default host, renaming alias, or removing members", async () => {
    const baseRoom = makeRoom();
    const nonWorkflowRoom: ChatRoom = {
      id: baseRoom.id,
      name: baseRoom.name,
      description: baseRoom.description,
      members: baseRoom.members,
      defaultOwnerKey: baseRoom.defaultOwnerKey,
      createdAt: baseRoom.createdAt,
      updatedAt: baseRoom.updatedAt,
    };
    await using _screen = await render(<EditorPreviewHarness room={nonWorkflowRoom} />);

    const preview = page.getByTestId("room-editor-route-preview");
    await expect.element(preview).toHaveAttribute("data-route-kind", "default_owner");
    await expect.element(preview.getByText("→ @PM")).toBeVisible();

    // Switch default host crown to Dev.
    const setHostButtons = page.getByRole("button", { name: "Set as default host" });
    await setHostButtons.nth(1).click();
    await expect.element(preview).toHaveAttribute("data-route-kind", "default_owner");
    await expect.element(preview.getByText("→ @Dev")).toBeVisible();

    // Rename Dev's alias to Frontend and confirm preview updates immediately.
    const aliasInputs = page.getByRole("textbox", { name: "Member alias" });
    await userEvent.clear(aliasInputs.nth(1));
    await userEvent.type(aliasInputs.nth(1), "Frontend");
    await expect.element(preview.getByText("→ @Frontend")).toBeVisible();

    // Remove both members to verify blocked empty-room preview.
    const removeButtons = page.getByRole("button", { name: "Remove member" });
    await removeButtons.nth(0).click();
    await expect.element(preview.getByText("→ @Frontend")).toBeVisible();
    await removeButtons.nth(0).click();
    await expect.element(preview).toHaveAttribute("data-route-kind", "blocked");
  });

  it("shows active fallback route in RoomEditorDialog when room has a workflow but Auto-Workflow is toggled off", async () => {
    const workflowRoom = makeRoom();
    await using _screen = await render(
      <EditorPreviewHarness room={workflowRoom} autoWorkflowEnabled={false} />,
    );

    const preview = page.getByTestId("room-editor-route-preview");
    await expect.element(preview).toHaveAttribute("data-route-kind", "default_owner");
    await expect.element(preview.getByText("→ @PM")).toBeVisible();
    await expect
      .element(
        preview.getByText(
          "Auto-Workflow (Engineering · Auto-Workflow) is currently off. Turn it back on in the composer to resume workflow routing.",
        ),
      )
      .toBeVisible();
  });
});
