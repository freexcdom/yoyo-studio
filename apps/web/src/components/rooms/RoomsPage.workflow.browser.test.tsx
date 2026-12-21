import "../island/agentIsland.css";

import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const mockedEntities = vi.hoisted(() => ({
  shells: [] as readonly {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
    readonly projectId: ProjectId;
    readonly title: string;
    readonly worktreePath: string | null;
  }[],
  projects: [] as readonly {
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
    readonly title?: string;
    readonly workspaceRoot: string;
    readonly archivedAt: string | null;
    readonly createdAt?: string;
  }[],
  serverConfigs: null as ReadonlyMap<EnvironmentId, unknown> | null,
  providersByEnv: null as ReadonlyMap<EnvironmentId, unknown> | null,
  providersAtom: null as unknown,
  forceOperate: false,
  departments: null as
    | readonly {
        readonly id: string;
        readonly projectKey: string;
        readonly name: string;
        readonly icon: "code";
        readonly color: "blue";
        readonly threadKeys: readonly string[];
        readonly roomId?: string;
        readonly collapsed?: boolean;
        readonly createdAt: string;
      }[]
    | null,
  graphRpc: null as {
    readonly getCalls: Array<{ readonly environmentId: EnvironmentId; readonly input: unknown }>;
    readonly saveCalls: Array<{ readonly environmentId: EnvironmentId; readonly input: unknown }>;
    readonly onGet: (arg: {
      readonly environmentId: EnvironmentId;
      readonly input: Record<string, unknown>;
    }) => Promise<unknown>;
    readonly onSave: (arg: {
      readonly environmentId: EnvironmentId;
      readonly input: Record<string, unknown>;
    }) => Promise<unknown>;
  } | null,
  hireCalls: [] as Array<Record<string, unknown>>,
  runHireCalls: [] as Array<Record<string, unknown>>,
  operableEnvIds: [] as EnvironmentId[],
}));

vi.mock(import("@effect/atom-react"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useAtomValue: ((atom: unknown) => {
      const real = actual.useAtomValue(atom as never);
      if (mockedEntities.providersByEnv && atom === mockedEntities.providersAtom) {
        return mockedEntities.providersByEnv;
      }
      return real;
    }) as typeof actual.useAtomValue,
  };
});

vi.mock(import("~/state/entities"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useQuietThreadShells: () =>
      mockedEntities.shells.length > 0
        ? (mockedEntities.shells as never)
        : actual.useQuietThreadShells(),
    useProjects: () =>
      mockedEntities.projects.length > 0
        ? (mockedEntities.projects as never)
        : actual.useProjects(),
    useServerConfigs: () =>
      mockedEntities.serverConfigs
        ? (mockedEntities.serverConfigs as never)
        : actual.useServerConfigs(),
  };
});

vi.mock(import("~/state/session"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useEnvironmentScope: (...args: Parameters<typeof actual.useEnvironmentScope>) =>
      mockedEntities.forceOperate ? true : actual.useEnvironmentScope(...args),
    useEnvironmentsWithScope: (...args: Parameters<typeof actual.useEnvironmentsWithScope>) =>
      mockedEntities.operableEnvIds.length > 0
        ? new Set(mockedEntities.operableEnvIds)
        : actual.useEnvironmentsWithScope(...args),
  };
});

vi.mock(import("~/state/roles/hireSpecialist"), async (importOriginal) => {
  const actual = await importOriginal();
  const stub: typeof actual.runHireSpecialist = async (input, handlers) => {
    mockedEntities.runHireCalls.push({
      environmentId: input.environmentId,
      projectId: input.projectId,
      projectKey: input.projectKey,
      departmentId: input.departmentId,
    });
    handlers.onSuccess({
      ok: true,
      environmentId: input.environmentId,
      threadId: ThreadId.make("t-hired-1"),
      threadKey: `${input.environmentId}:t-hired-1`,
      modelSelection: {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
      },
      soulWritten: true,
      scheduleCreated: false,
      warnings: [],
    });
    handlers.onFinally?.();
  };
  return {
    ...actual,
    runHireSpecialist: stub,
  };
});

vi.mock(import("~/state/departments/storage"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useProjectDepartments: () =>
      mockedEntities.departments
        ? (mockedEntities.departments as never)
        : actual.useProjectDepartments(),
  };
});

vi.mock(import("~/state/use-atom-command"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useAtomCommand: ((command: unknown, options: { readonly label?: string }) => {
      const real = actual.useAtomCommand(command as never, options as never);
      if (!mockedEntities.graphRpc) return real;
      if (options?.label === "get workflow graph") {
        return async (arg: {
          readonly environmentId: EnvironmentId;
          readonly input: Record<string, unknown>;
        }) => {
          mockedEntities.graphRpc?.getCalls.push(arg);
          return mockedEntities.graphRpc?.onGet(arg);
        };
      }
      if (options?.label === "save workflow graph") {
        return async (arg: {
          readonly environmentId: EnvironmentId;
          readonly input: Record<string, unknown>;
        }) => {
          mockedEntities.graphRpc?.saveCalls.push(arg);
          return mockedEntities.graphRpc?.onSave(arg);
        };
      }
      return real;
    }) as typeof actual.useAtomCommand,
  };
});

vi.mock(import("~/components/roles/specialistTemplateDialogState"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    openSpecialistTemplateDialog: (
      input?: Parameters<typeof actual.openSpecialistTemplateDialog>[0],
    ) => {
      mockedEntities.hireCalls.push((input ?? {}) as Record<string, unknown>);
      return actual.openSpecialistTemplateDialog(input);
    },
  };
});

import "~/index.css";
import { SidebarProvider } from "~/components/ui/sidebar";
import { setRoomCompactWorkflowView } from "~/state/rooms/antiFlood";
import { parseRoomMentions } from "~/state/rooms/mentions";
import type {
  ChatRoom,
  RoomMemberLiveInfo,
  RoomSendInput,
  RoomsControllerState,
  RoomTimelineMessage,
} from "~/state/rooms/types";
import type { RoomWorkflowRunState } from "~/state/rooms/workflowEngine";
import { render } from "../../../test/render";
import { SpecialistTemplateLibraryDialogHost } from "~/components/roles/SpecialistTemplateLibraryDialog";
import { closeSpecialistTemplateDialog } from "~/components/roles/specialistTemplateDialogState";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { buildSidebarProjectSnapshots } from "~/sidebarProjectGrouping";
import { environmentPresentations } from "~/state/presentation";
import { RoomsPage } from "./RoomsPage";

mockedEntities.providersAtom = environmentPresentations.providersByEnvironmentAtom;

const ENV_ID = EnvironmentId.make("desktop-wf-test");

function makeWorkflowRoom(): ChatRoom {
  return {
    id: "room-wf",
    name: "Engineering · T3 Code",
    description: "Auto-workflow squad",
    defaultOwnerKey: "pm",
    createdAt: "2026-11-27T00:00:00.000Z",
    updatedAt: "2026-11-27T00:00:00.000Z",
    members: [
      {
        key: "pm",
        ref: { environmentId: ENV_ID, threadId: ThreadId.make("t-pm") },
        alias: "PM",
        fallbackTitle: "Engineering PM",
        fallbackProjectTitle: "T3 Code",
        accent: "amber",
        joinedAt: "2026-11-27T00:00:00.000Z",
      },
      {
        key: "dev",
        ref: { environmentId: ENV_ID, threadId: ThreadId.make("t-dev") },
        alias: "Dev",
        fallbackTitle: "Fullstack Engineer",
        fallbackProjectTitle: "T3 Code",
        accent: "blue",
        joinedAt: "2026-11-27T00:00:00.000Z",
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

function makeRaceTimeline(workflowRun?: RoomWorkflowRunState): readonly RoomTimelineMessage[] {
  const room = makeWorkflowRoom();
  return [
    {
      id: "race-msg-1",
      kind: "user",
      text: "Compare state machine architectures",
      createdAt: "2026-11-27T00:01:00.000Z",
      targetMemberKeys: ["pm", "dev"],
      broadcastAll: false,
      routedToDefaultOwner: false,
      ...(workflowRun ? { workflowRun } : {}),
      deliveries: [
        {
          memberKey: "pm",
          ref: room.members[0]!.ref,
          alias: "PM",
          commandId: "cmd-pm",
          messageId: "msg-pm",
          ...(workflowRun ? { workflowStepTag: "wf:0:1" } : {}),
          status: "completed",
          runId: "run-pm",
          updatedAt: "2026-11-27T00:01:10.000Z",
        },
        {
          memberKey: "dev",
          ref: room.members[1]!.ref,
          alias: "Dev",
          commandId: "cmd-dev",
          messageId: "msg-dev",
          ...(workflowRun ? { workflowStepTag: "wf:0:1" } : {}),
          status: "completed",
          runId: "run-dev",
          updatedAt: "2026-11-27T00:01:12.000Z",
        },
      ],
    },
    {
      id: "reply-pm",
      kind: "assistant",
      memberKey: "pm",
      ref: room.members[0]!.ref,
      alias: "PM",
      runId: "run-pm",
      sourceItemId: "item-pm",
      triggerUserMessageId: "race-msg-1",
      fromStandaloneThread: false,
      text: "Proposal A: pure reducer with explicit state transitions.",
      streaming: false,
      createdAt: "2026-11-27T00:01:10.000Z",
      modelSelection: null,
    },
    {
      id: "reply-dev",
      kind: "assistant",
      memberKey: "dev",
      ref: room.members[1]!.ref,
      alias: "Dev",
      runId: "run-dev",
      sourceItemId: "item-dev",
      triggerUserMessageId: "race-msg-1",
      fromStandaloneThread: false,
      text: "Proposal B: event-sourced projection with bounded retry queue.",
      streaming: false,
      createdAt: "2026-11-27T00:01:12.000Z",
      modelSelection: null,
    },
  ];
}

function WorkflowRoomsHarness({
  initialTimeline = [],
  onSend,
  onPauseWorkflow,
  onContinueWorkflowStep,
  onSetWorkflowRunStepByStep,
  onSynthesizeRaceRound,
  onApproveWorkflowGate,
}: {
  readonly initialTimeline?: readonly RoomTimelineMessage[];
  readonly onSend: RoomsControllerState["sendRoomMessage"];
  readonly onPauseWorkflow?: RoomsControllerState["pauseWorkflow"];
  readonly onContinueWorkflowStep?: RoomsControllerState["continueWorkflowStep"];
  readonly onSetWorkflowRunStepByStep?: RoomsControllerState["setWorkflowRunStepByStep"];
  readonly onSynthesizeRaceRound?: RoomsControllerState["synthesizeRaceRound"];
  readonly onApproveWorkflowGate?: RoomsControllerState["approveWorkflowGate"];
}) {
  const room = makeWorkflowRoom();
  const [timeline, setTimeline] = useState<readonly RoomTimelineMessage[]>(initialTimeline);

  const controller: RoomsControllerState = {
    rooms: [room],
    activeRoom: room,
    activeRoomMembers: makeLiveMembers(room),
    timeline,
    candidateThreads: [],
    allCandidateThreads: [],
    searchQuery: "",
    setSearchQuery: () => undefined,
    selectRoom: () => undefined,
    createRoom: async () => ({ ok: true, room }),
    updateRoom: async () => ({ ok: true, room }),
    deleteRoom: async () => true,
    parseDraftMentions: (text) => parseRoomMentions(text, room.members, room.defaultOwnerKey),
    sendRoomMessage: async (input) => {
      const res = await onSend(input);
      if (res.ok && input.racePreset) {
        setTimeline(makeRaceTimeline());
      }
      return res;
    },
    retryDelivery: async () => undefined,
    ...(onPauseWorkflow ? { pauseWorkflow: onPauseWorkflow } : {}),
    ...(onContinueWorkflowStep ? { continueWorkflowStep: onContinueWorkflowStep } : {}),
    ...(onSetWorkflowRunStepByStep ? { setWorkflowRunStepByStep: onSetWorkflowRunStepByStep } : {}),
    ...(onSynthesizeRaceRound ? { synthesizeRaceRound: onSynthesizeRaceRound } : {}),
    ...(onApproveWorkflowGate ? { approveWorkflowGate: onApproveWorkflowGate } : {}),
    selectRaceWinner: () => undefined,
    openMemberThread: () => undefined,
    storageError: null,
  };

  return (
    <SidebarProvider>
      <RoomsPage controller={controller} />
    </SidebarProvider>
  );
}

describe("RoomsPage Wave 8 auto-workflow, race presets, blind mode, and synthesis", () => {
  it("toggles Auto-Workflow pill, launches Flagship Race preset, and auto-switches to Compare board with Blind mode & Synthesize", async () => {
    const onSend = vi.fn(async (_input: RoomSendInput) => ({
      ok: true as const,
      userMessageId: "race-msg-1",
    }));
    const onSynthesizeRaceRound = vi.fn(async () => undefined);

    await using screen = await render(
      <WorkflowRoomsHarness onSend={onSend} onSynthesizeRaceRound={onSynthesizeRaceRound} />,
    );

    // Auto-Workflow toggle pill defaults to ON when room.workflow exists.
    const autoWfToggle = screen.getByTestId("room-composer-auto-workflow");
    await expect.element(autoWfToggle).toBeVisible();
    await expect.element(autoWfToggle).toHaveAttribute("aria-pressed", "true");

    const textarea = screen.getByRole("textbox");
    await userEvent.click(textarea);
    await userEvent.type(textarea, "Ship Wave 8 integration");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]?.[0]).toMatchObject({
      text: "Ship Wave 8 integration",
      startWorkflow: true,
    });

    // Toggle Auto-Workflow OFF and verify startWorkflow is omitted and editor reflects the real toggle state.
    await autoWfToggle.click();
    await expect.element(autoWfToggle).toHaveAttribute("aria-pressed", "false");
    await screen.getByRole("button", { name: "Room members" }).click();
    await page.getByRole("button", { name: "Manage members" }).click();
    const editorPreview = page.getByTestId("room-editor-route-preview");
    await expect.element(editorPreview).toHaveAttribute("data-route-kind", "default_owner");
    await expect.element(editorPreview.getByText("→ @PM")).toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();

    // Pick Flagship Race from the Race quick menu, send, and verify Compare board opens.
    await screen.getByTestId("room-composer-race-trigger").click();
    await page.getByTestId("room-race-preset-flagship").click();
    await expect.element(screen.getByTestId("room-composer-race-chip")).toBeVisible();

    await userEvent.click(textarea);
    await userEvent.type(textarea, "Compare two architectures");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onSend.mock.calls[1]?.[0]).toMatchObject({
      text: "Compare two architectures",
      racePreset: "flagship",
    });

    // Compare board is now visible with Blind mode and Synthesize best of both.
    const blindToggle = screen.getByTestId("race-blind-mode-toggle");
    await expect.element(blindToggle).toBeVisible();
    await blindToggle.click();
    await expect.element(screen.getByText("Contestant A")).toBeVisible();
    await expect.element(screen.getByText("Contestant B")).toBeVisible();
    await expect.element(screen.getByTestId("race-reveal-identities")).toBeVisible();

    await screen.getByTestId("race-reveal-identities").click();
    const compareBoard = screen.getByRole("region", { name: "Compare" });
    await expect.element(compareBoard.getByText("@PM")).toBeVisible();
    await expect.element(compareBoard.getByText("@Dev")).toBeVisible();

    const synthesizeButton = screen.getByTestId("race-synthesize-button");
    await expect.element(synthesizeButton).toBeEnabled();
    await synthesizeButton.click();
    expect(onSynthesizeRaceRound).toHaveBeenCalledWith("race-msg-1");
  });

  it("mounts RoomWorkflowBar for active workflow runs and wires gate approval and pause", async () => {
    const onSend = vi.fn(async () => ({ ok: true as const }));
    const onPauseWorkflow = vi.fn();
    const onApproveWorkflowGate = vi.fn();
    const run: RoomWorkflowRunState = {
      workflowId: "wf-eng",
      workflowName: "Engineering · Auto-Workflow",
      escalationPolicy: "hybrid",
      status: "waiting_human_gate",
      currentNodeIndex: 2,
      nodes: makeWorkflowRoom().workflow!.nodes,
      originalPrompt: "Ship release",
      rejectRoundsByNode: {},
      tier1EscalatedNodes: [],
      outputsByNodeId: {},
      escalationBrief: null,
      events: [],
    };

    await using screen = await render(
      <WorkflowRoomsHarness
        initialTimeline={makeRaceTimeline(run)}
        onSend={onSend}
        onPauseWorkflow={onPauseWorkflow}
        onApproveWorkflowGate={onApproveWorkflowGate}
      />,
    );

    await expect.element(screen.getByTestId("room-workflow-bar")).toBeVisible();
    await screen.getByTestId("workflow-pause").click();
    expect(onPauseWorkflow).toHaveBeenCalledWith("race-msg-1");

    await screen.getByTestId("workflow-approve-gate").click();
    expect(onApproveWorkflowGate).toHaveBeenCalledWith("race-msg-1");
  });

  it("isolates blind mode and winner selection across initial race and flagship rescue race on the same workflow message", async () => {
    const room = makeWorkflowRoom();
    const multiRaceRun: RoomWorkflowRunState = {
      workflowId: "wf-eng",
      workflowName: "Engineering · Auto-Workflow",
      escalationPolicy: "hybrid",
      status: "waiting_race_pick",
      currentNodeIndex: 2,
      nodes: [
        { id: "n-race-1", kind: "race", label: "Initial Race", memberKeys: ["pm", "dev"] },
        { id: "n-dev", kind: "handoff", label: "Implementation", memberKeys: ["dev"] },
        { id: "n-race-2", kind: "race", label: "Flagship rescue race", memberKeys: ["pm", "dev"] },
      ],
      originalPrompt: "Fix hard blocker",
      rejectRoundsByNode: {},
      tier1EscalatedNodes: [],
      outputsByNodeId: {},
      escalationBrief: null,
      events: [],
    };
    const multiRaceTimeline: readonly RoomTimelineMessage[] = [
      {
        id: "wf-multi-race",
        kind: "user",
        text: "Fix hard blocker",
        createdAt: "2026-11-27T00:01:00.000Z",
        targetMemberKeys: ["pm", "dev"],
        broadcastAll: false,
        routedToDefaultOwner: false,
        winnerByRaceStepTag: { "wf:race:0:1": "pm" },
        workflowRun: multiRaceRun,
        deliveries: [
          {
            memberKey: "pm",
            ref: room.members[0]!.ref,
            alias: "PM",
            commandId: "r1-pm",
            messageId: "m1-pm",
            workflowStepTag: "wf:race:0:1",
            status: "completed",
            runId: "run-r1-pm",
            updatedAt: "2026-11-27T00:01:10.000Z",
          },
          {
            memberKey: "dev",
            ref: room.members[1]!.ref,
            alias: "Dev",
            commandId: "r1-dev",
            messageId: "m1-dev",
            workflowStepTag: "wf:race:0:1",
            status: "completed",
            runId: "run-r1-dev",
            updatedAt: "2026-11-27T00:01:12.000Z",
          },
          {
            memberKey: "pm",
            ref: room.members[0]!.ref,
            alias: "PM",
            commandId: "r2-pm",
            messageId: "m2-pm",
            workflowStepTag: "wf:race:2:5",
            status: "completed",
            runId: "run-r2-pm",
            updatedAt: "2026-11-27T00:02:10.000Z",
          },
          {
            memberKey: "dev",
            ref: room.members[1]!.ref,
            alias: "Dev",
            commandId: "r2-dev",
            messageId: "m2-dev",
            workflowStepTag: "wf:race:2:5",
            status: "completed",
            runId: "run-r2-dev",
            updatedAt: "2026-11-27T00:02:12.000Z",
          },
        ],
      },
      {
        id: "reply-r2-pm",
        kind: "assistant",
        memberKey: "pm",
        ref: room.members[0]!.ref,
        alias: "PM",
        runId: "run-r2-pm",
        sourceItemId: "item-r2-pm",
        triggerUserMessageId: "wf-multi-race",
        fromStandaloneThread: false,
        text: "Rescue proposal A",
        streaming: false,
        createdAt: "2026-11-27T00:02:10.000Z",
        modelSelection: null,
      },
      {
        id: "reply-r2-dev",
        kind: "assistant",
        memberKey: "dev",
        ref: room.members[1]!.ref,
        alias: "Dev",
        runId: "run-r2-dev",
        sourceItemId: "item-r2-dev",
        triggerUserMessageId: "wf-multi-race",
        fromStandaloneThread: false,
        text: "Rescue proposal B",
        streaming: false,
        createdAt: "2026-11-27T00:02:12.000Z",
        modelSelection: null,
      },
    ];

    const onSend = vi.fn(async () => ({ ok: true as const }));
    await using screen = await render(
      <WorkflowRoomsHarness initialTimeline={multiRaceTimeline} onSend={onSend} />,
    );

    // Open Compare board from workflow race banner -> lands on newest rescue race (#2).
    await screen.getByTestId("workflow-open-race").click();
    const blindToggle = screen.getByTestId("race-blind-mode-toggle");
    await blindToggle.click();

    // Rescue race (#2) must NOT inherit round #1's winner and must keep identities hidden.
    await expect.element(screen.getByText("Contestant A")).toBeVisible();
    await expect.element(screen.getByText("Contestant B")).toBeVisible();
    await expect.element(screen.getByTestId("race-reveal-identities")).toBeVisible();
    await expect.element(screen.getByText("Rescue proposal A")).toBeVisible();
  });

  it("folds intermediate workflow process messages into 1-line summary cards, keeps final delivery expanded, and opens the room artifact wall to quote items into composer", async () => {
    await page.viewport(1360, 820);
    await setRoomCompactWorkflowView(true);
    const room = makeWorkflowRoom();
    const onContinueWorkflowStep = vi.fn();
    const onSetWorkflowRunStepByStep = vi.fn();
    const completedTimeline: readonly RoomTimelineMessage[] = [
      {
        id: "wf-compact-1",
        kind: "user",
        text: "Ship Wave 9 UI",
        createdAt: "2026-11-28T01:00:00.000Z",
        targetMemberKeys: ["dev", "pm"],
        broadcastAll: false,
        routedToDefaultOwner: false,
        workflowRun: {
          workflowId: "wf-eng",
          workflowName: "Engineering · Auto-Workflow",
          escalationPolicy: "hybrid",
          status: "completed",
          stepByStep: false,
          currentNodeIndex: 2,
          nodes: room.workflow!.nodes,
          originalPrompt: "Ship Wave 9 UI",
          rejectRoundsByNode: {},
          tier1EscalatedNodes: [],
          outputsByNodeId: {},
          escalationBrief: null,
          events: [],
        },
        deliveries: [
          {
            memberKey: "dev",
            ref: room.members[1]!.ref,
            alias: "Dev",
            commandId: "cmd-step-1",
            messageId: "msg-step-1",
            workflowStepTag: "wf:handoff:1:1",
            status: "completed",
            runId: "run-step-1",
            startedAt: "2026-11-28T01:00:00.000Z",
            completedAt: "2026-11-28T01:00:12.000Z",
            updatedAt: "2026-11-28T01:00:12.000Z",
          },
          {
            memberKey: "pm",
            ref: room.members[0]!.ref,
            alias: "PM",
            commandId: "cmd-step-2",
            messageId: "msg-step-2",
            workflowStepTag: "wf:human_gate:2:2",
            status: "completed",
            runId: "run-step-2",
            startedAt: "2026-11-28T01:00:13.000Z",
            completedAt: "2026-11-28T01:00:20.000Z",
            updatedAt: "2026-11-28T01:00:20.000Z",
          },
        ],
      },
      {
        id: "reply-process-dev",
        kind: "assistant",
        memberKey: "dev",
        ref: room.members[1]!.ref,
        alias: "Dev",
        runId: "run-step-1",
        sourceItemId: "item-step-1",
        triggerUserMessageId: "wf-compact-1",
        fromStandaloneThread: false,
        text: [
          "Implemented the Wave 9 frontend components and updated `apps/web/src/components/artifacts/ArtifactWallPanel.tsx`.",
          "Added unit and browser verification tests for every view.",
          "All intermediate logs and diagnostic details are preserved below for auditability.",
        ].join("\n\n"),
        streaming: false,
        createdAt: "2026-11-28T01:00:12.000Z",
        modelSelection: null,
      },
      {
        id: "reply-final-pm",
        kind: "assistant",
        memberKey: "pm",
        ref: room.members[0]!.ref,
        alias: "PM",
        runId: "run-step-2",
        sourceItemId: "item-step-2",
        triggerUserMessageId: "wf-compact-1",
        fromStandaloneThread: false,
        text: "Final delivery approved: Wave 9 is ready for release.",
        streaming: false,
        createdAt: "2026-11-28T01:00:20.000Z",
        modelSelection: null,
      },
    ];

    const onSend = vi.fn(async () => ({ ok: true as const }));
    await using screen = await render(
      <WorkflowRoomsHarness
        initialTimeline={completedTimeline}
        onSend={onSend}
        onContinueWorkflowStep={onContinueWorkflowStep}
        onSetWorkflowRunStepByStep={onSetWorkflowRunStepByStep}
      />,
    );

    // Intermediate workflow process message folds into 1-line compact card; final delivery stays expanded.
    const compactCard = screen.getByTestId("room-message-compact-card");
    await expect.element(compactCard).toBeVisible();
    expect(screen.getByTestId("room-compact-summary").element().textContent).toContain(
      "Implemented the Wave 9 frontend components",
    );
    await expect.element(screen.getByTestId("room-compact-artifact-badge")).toHaveTextContent("1");
    await expect.element(screen.getByTestId("room-compact-duration")).toHaveTextContent("12s");
    await expect
      .element(screen.getByText("Final delivery approved: Wave 9 is ready for release."))
      .toBeVisible();

    // Expand compact card in place, then collapse it back.
    await compactCard.getByRole("button").click({ timeout: 2000 });
    await expect
      .element(
        screen.getByText(
          "All intermediate logs and diagnostic details are preserved below for auditability.",
        ),
      )
      .toBeVisible();
    await screen.getByTestId("room-message-collapse").click({ timeout: 2000 });
    await expect.element(screen.getByTestId("room-message-compact-card")).toBeVisible();

    // Toggle global compact view off -> expands process message; toggle back on -> folds again.
    await screen.getByTestId("room-compact-view-toggle").click({ timeout: 2000 });
    await expect.element(screen.getByTestId("room-message-compact-card")).not.toBeInTheDocument();
    await screen.getByTestId("room-compact-view-toggle").click({ timeout: 2000 });
    await expect.element(screen.getByTestId("room-message-compact-card")).toBeVisible();

    // Open room Artifact Wall, quote the file artifact back to room composer, and close.
    await screen.getByTestId("room-artifacts-toggle").click({ timeout: 2000 });
    await expect.element(screen.getByTestId("artifact-wall-panel")).toBeVisible();
    await screen.getByTestId("artifact-wall-quote").click({ timeout: 2000 });
    const composerTextarea = screen.getByRole("textbox", { name: "Message" });
    await expect
      .element(composerTextarea)
      .toHaveValue("@Dev `apps/web/src/components/artifacts/ArtifactWallPanel.tsx` ");
    await screen.getByTestId("artifact-wall-close").click({ timeout: 2000 });
    await expect.element(screen.getByTestId("artifact-wall-panel")).not.toBeInTheDocument();
  });

  it("prefers a member thread's Git worktreePath over project.workspaceRoot in the room Artifact Wall", async () => {
    await page.viewport(1280, 900);
    const room = makeWorkflowRoom();
    const projectId = ProjectId.make("proj-repo");
    mockedEntities.projects = [
      {
        environmentId: ENV_ID,
        id: projectId,
        workspaceRoot: "/repo",
        archivedAt: null,
      },
    ];
    mockedEntities.shells = [
      {
        environmentId: ENV_ID,
        id: room.members[0]!.ref.threadId,
        projectId,
        title: "Engineering PM",
        worktreePath: null,
      },
      {
        environmentId: ENV_ID,
        id: room.members[1]!.ref.threadId,
        projectId,
        title: "Fullstack Engineer",
        worktreePath: "/repo/worktrees/feature",
      },
    ];

    try {
      const worktreeTimeline: readonly RoomTimelineMessage[] = [
        {
          id: "u-wt-1",
          kind: "user",
          text: "Write report",
          createdAt: "2026-11-28T02:00:00.000Z",
          targetMemberKeys: ["dev"],
          broadcastAll: false,
          routedToDefaultOwner: false,
          deliveries: [],
        },
        {
          id: "a-wt-dev",
          kind: "assistant",
          memberKey: "dev",
          ref: room.members[1]!.ref,
          alias: "Dev",
          runId: "run-wt-1",
          sourceItemId: "item-wt-1",
          triggerUserMessageId: "u-wt-1",
          fromStandaloneThread: false,
          text: "Saved [report](file:///repo/worktrees/feature/docs/report.md).",
          streaming: false,
          createdAt: "2026-11-28T02:00:10.000Z",
          modelSelection: null,
        },
      ];

      await using screen = await render(
        <WorkflowRoomsHarness
          initialTimeline={worktreeTimeline}
          onSend={vi.fn(async () => ({ ok: true as const }))}
        />,
      );

      await screen.getByTestId("room-artifacts-toggle").click({ timeout: 2000 });
      await expect.element(screen.getByTestId("artifact-wall-panel")).toBeVisible();
      await screen.getByTestId("artifact-wall-quote").click({ timeout: 2000 });
      const composerTextarea = screen.getByRole("textbox", { name: "Message" });
      await expect.element(composerTextarea).toHaveValue("@Dev `docs/report.md` ");
    } finally {
      mockedEntities.shells = [];
      mockedEntities.projects = [];
    }
  });

  it("resolves department workflow graph GET, SAVE, and Hire against the department owning project even when the first room member belongs to another project or env (R2 P1 #1)", async () => {
    const envA = EnvironmentId.make("env-alpha");
    const envB = EnvironmentId.make("env-beta");
    const projA = ProjectId.make("proj-a");
    const projB = ProjectId.make("proj-b");

    const projectRecords = [
      {
        environmentId: envA,
        id: projA,
        title: "Project A",
        workspaceRoot: "/repo/project-a",
        archivedAt: null,
        createdAt: "2026-12-16T00:00:00.000Z",
        scripts: [],
      },
      {
        environmentId: envB,
        id: projB,
        title: "Project B",
        workspaceRoot: "/repo/project-b",
        repositoryIdentity: {
          canonicalKey: "github.com/example/repo-b",
          locator: "https://github.com/example/repo-b",
          displayName: "example/repo-b",
          provider: "github",
          owner: "example",
          name: "repo-b",
        },
        archivedAt: null,
        createdAt: "2026-12-16T00:00:00.000Z",
        scripts: [],
      },
    ];
    const repoGroups = buildSidebarProjectSnapshots({
      projects: projectRecords as never,
      groupScratchProjects: true,
      settings: { sidebarProjectGroupingMode: "repository" } as never,
      primaryEnvironmentId: envA,
      resolveEnvironmentLabel: () => null,
    });
    const projectBGroup = repoGroups.find((g) => g.id === projB);
    const oldPhysicalKeyB = projectBGroup?.memberProjects[0]?.physicalProjectKey;
    expect(oldPhysicalKeyB).toBeDefined();
    expect(projectBGroup).toBeDefined();
    expect(oldPhysicalKeyB).not.toBe(projectBGroup!.projectKey);

    const foreignMemberThreadId = ThreadId.make("t-foreign-a");
    const deptMemberThreadId = ThreadId.make("t-dept-b");
    const deptRoom: ChatRoom = {
      ...makeWorkflowRoom(),
      id: "room-dept-rd",
      name: "R&D Department",
      members: [
        {
          key: "foreign",
          ref: { environmentId: envA, threadId: foreignMemberThreadId },
          alias: "ForeignPM",
          fallbackTitle: "Foreign PM",
          fallbackProjectTitle: "Project A",
          accent: "amber",
          joinedAt: "2026-12-16T00:00:00.000Z",
        },
        {
          key: "deptDev",
          ref: { environmentId: envB, threadId: deptMemberThreadId },
          alias: "DeptDev",
          fallbackTitle: "Dept Dev",
          fallbackProjectTitle: "Project B",
          accent: "blue",
          joinedAt: "2026-12-16T00:00:00.000Z",
        },
      ],
    };

    const getCalls: Array<{ readonly environmentId: EnvironmentId; readonly input: unknown }> = [];
    const saveCalls: Array<{ readonly environmentId: EnvironmentId; readonly input: unknown }> = [];

    mockedEntities.projects = projectRecords;
    mockedEntities.shells = [
      {
        environmentId: envA,
        id: foreignMemberThreadId,
        projectId: projA,
        title: "Foreign PM",
        worktreePath: null,
      },
      {
        environmentId: envB,
        id: deptMemberThreadId,
        projectId: projB,
        title: "Dept Dev",
        worktreePath: null,
      },
    ];
    mockedEntities.departments = [
      {
        id: "rd",
        // Store the pre-switch physicalProjectKey with empty threadKeys to prove physicalProjectKey matching works
        projectKey: oldPhysicalKeyB!,
        name: "R&D",
        icon: "code",
        color: "blue",
        threadKeys: [],
        roomId: deptRoom.id,
        createdAt: "2026-12-16T00:00:00.000Z",
      },
    ];
    mockedEntities.providersByEnv = new Map([
      [
        envA,
        [
          {
            instanceId: ProviderInstanceId.make("codex"),
            driver: "codex",
            enabled: true,
            installed: true,
            availability: "available",
            status: "ready",
            models: [{ slug: "gpt-6.2-sol", name: "GPT-6.2-Sol", capabilities: null }],
          },
        ],
      ],
      [
        envB,
        [
          {
            instanceId: ProviderInstanceId.make("antigravity"),
            driver: "antigravity",
            enabled: true,
            installed: true,
            availability: "available",
            status: "ready",
            models: [
              {
                slug: "gemini-4-neon",
                name: "Gemini 4 Neon",
                capabilities: {
                  options: [
                    {
                      id: "thought_level",
                      kind: "select",
                      label: "Thinking",
                      choices: [
                        { value: "high", label: "High" },
                        { value: "xhigh", label: "Extra High" },
                      ],
                    },
                  ],
                },
              },
            ],
          },
        ],
      ],
    ]);
    mockedEntities.serverConfigs = new Map([
      [
        envA,
        {
          environment: {
            label: "Env A",
            capabilities: { workflowGraphs: true, roleProfiles: true },
          },
          settings: {
            autoLightenLongThreads: true,
            autoLightenItemThreshold: 3000,
            providerInstances: { codex: { enabled: true } },
            projectSettingsOverrides: {},
          },
        },
      ],
      [
        envB,
        {
          environment: {
            label: "Env B",
            capabilities: { workflowGraphs: true, roleProfiles: true },
          },
          settings: {
            autoLightenLongThreads: true,
            autoLightenItemThreshold: 3000,
            providerInstances: { antigravity: { enabled: true } },
            projectSettingsOverrides: {},
          },
        },
      ],
    ]);
    mockedEntities.forceOperate = true;
    mockedEntities.operableEnvIds = [envA, envB];
    mockedEntities.hireCalls = [];
    mockedEntities.runHireCalls = [];
    mockedEntities.graphRpc = {
      getCalls,
      saveCalls,
      onGet: async (arg) => ({
        _tag: "Success",
        value: {
          writable: true,
          exists: true,
          document: {
            scope: "department",
            projectId: arg.input.projectId,
            departmentId: "rd",
            name: "R&D Graph",
            nodes: [
              {
                id: "n-1",
                label: "Dept Dev",
                roleKind: "implementer",
                threadId: foreignMemberThreadId,
                driverKind: "codex",
                model: "gpt-6.2-sol",
                effort: "high",
                serviceTier: "default",
                freshContext: false,
                condition: null,
                position: { x: 40, y: 80 },
              },
            ],
            edges: [],
            escalationPolicy: "hybrid",
            version: 1,
            updatedAt: "2026-12-16T00:00:00.000Z",
            contentHash: "hash-rd-v1",
            history: [],
          },
        },
      }),
      onSave: async (arg) => ({
        _tag: "Success",
        value: {
          document: {
            scope: "department",
            projectId: arg.input.projectId,
            departmentId: "rd",
            name: "R&D Graph",
            nodes: arg.input.nodes,
            edges: arg.input.edges,
            escalationPolicy: "hybrid",
            version: 2,
            updatedAt: "2026-12-16T00:01:00.000Z",
            contentHash: "hash-rd-v2",
            history: [],
          },
        },
      }),
    };

    const deptController: RoomsControllerState = {
      rooms: [deptRoom],
      activeRoom: deptRoom,
      activeRoomMembers: makeLiveMembers(deptRoom),
      timeline: [],
      candidateThreads: [],
      allCandidateThreads: [],
      searchQuery: "",
      setSearchQuery: () => undefined,
      selectRoom: () => undefined,
      createRoom: async () => ({ ok: true, room: deptRoom }),
      updateRoom: async () => ({ ok: true, room: deptRoom }),
      deleteRoom: async () => true,
      parseDraftMentions: (text) =>
        parseRoomMentions(text, deptRoom.members, deptRoom.defaultOwnerKey),
      sendRoomMessage: async () => ({ ok: true }),
      retryDelivery: async () => undefined,
      selectRaceWinner: () => undefined,
      openMemberThread: () => undefined,
      storageError: null,
    };

    try {
      await using screen = await render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <SidebarProvider>
            <RoomsPage controller={deptController} />
            <SpecialistTemplateLibraryDialogHost />
          </SidebarProvider>
        </RegistryContext.Provider>,
      );

      // Open the workflow board from real RoomsPage and expand the fixed workflow canvas
      await userEvent.click(screen.getByTestId("room-workflow-board-button"));
      await userEvent.click(page.getByTestId("board-toggle-workflow-pipeline"));
      await expect.element(page.getByTestId("server-workflow-node-n-1")).toBeVisible();

      // GET MUST target envB + projB + rd (never foreign member's envA / projA)
      expect(getCalls).toHaveLength(1);
      expect(getCalls[0]).toEqual({
        environmentId: envB,
        input: { projectId: projB, scope: "department", departmentId: "rd" },
      });

      // Rebind existing Codex node from ForeignPM (envA) to DeptDev (envB, Neon-only)
      await userEvent.click(page.getByTestId("server-workflow-node-n-1"));
      await userEvent.click(page.getByTestId("inspector-node-member"));
      await userEvent.click(page.getByRole("option", { name: "@DeptDev" }));

      // Inspector model dropdown MUST list only envB's Neon (never envA's Codex)
      await userEvent.click(page.getByTestId("inspector-node-model"));
      await expect.element(page.getByRole("option", { name: "Gemini 4 Neon" })).toBeVisible();
      expect(page.getByRole("option", { name: "GPT-6.2-Sol" }).query()).toBeNull();
      await userEvent.keyboard("{Escape}");

      // Add a new unbound stage on envB (Neon-only) and save -> MUST target envB + projB + rd and NEVER submit unavailable Codex
      await userEvent.click(page.getByTestId("canvas-add-node"));
      await userEvent.click(page.getByTestId("canvas-save-draft"));
      expect(saveCalls).toHaveLength(1);
      expect(saveCalls[0]?.environmentId).toBe(envB);
      expect(saveCalls[0]?.input).toMatchObject({
        projectId: projB,
        scope: "department",
        departmentId: "rd",
        expectedHash: "hash-rd-v1",
      });
      const firstSaveInput = saveCalls[0]?.input as
        | {
            readonly nodes: readonly {
              readonly id: string;
              readonly model?: string | null;
              readonly driverKind?: string | null;
            }[];
          }
        | undefined;
      const savedNodes = firstSaveInput?.nodes ?? [];
      expect(savedNodes.find((n) => n.id === "n-1")).toMatchObject({
        driverKind: "antigravity",
        model: "gemini-4-neon",
      });
      expect(savedNodes.find((n) => n.id === "node-stage-2")).toMatchObject({
        driverKind: "antigravity",
        model: "gemini-4-neon",
      });

      // Click Hire specialist -> real SpecialistTemplateLibraryDialogHost opens with R&D pre-selected and submits departmentId="rd"
      await page.getByTestId("server-workflow-node-n-1").click({ timeout: 2000 });
      await page.getByTestId("inspector-hire-specialist").click({ timeout: 2000 });
      expect(mockedEntities.hireCalls).toHaveLength(1);
      expect(mockedEntities.hireCalls[0]).toEqual({
        environmentId: envB,
        projectId: projB,
        projectKey: oldPhysicalKeyB!,
        departmentId: "rd",
      });

      // Verify real SpecialistTemplateLibraryDialogHost pre-selects R&D (enabled) and submits departmentId="rd"
      await expect
        .element(page.getByTestId("specialist-template-list"), { timeout: 2000 })
        .toBeVisible();
      await expect
        .element(page.getByTestId("specialist-department-select"), { timeout: 2000 })
        .toBeEnabled();
      await expect
        .element(page.getByTestId("specialist-department-select"), { timeout: 2000 })
        .toHaveTextContent("R&D");
      const dailyIntelCard = document.querySelector<HTMLButtonElement>(
        '[data-specialist-card="daily-intel"]',
      );
      expect(dailyIntelCard).not.toBeNull();
      await userEvent.click(dailyIntelCard!);
      await page.getByTestId("specialist-hire-submit").click({ timeout: 2000 });
      expect(mockedEntities.runHireCalls).toHaveLength(1);
      expect(mockedEntities.runHireCalls[0]).toEqual({
        environmentId: envB,
        projectId: projB,
        projectKey: oldPhysicalKeyB!,
        departmentId: "rd",
      });
    } finally {
      closeSpecialistTemplateDialog();
      mockedEntities.shells = [];
      mockedEntities.projects = [];
      mockedEntities.serverConfigs = null;
      mockedEntities.providersByEnv = null;
      mockedEntities.forceOperate = false;
      mockedEntities.operableEnvIds = [];
      mockedEntities.departments = null;
      mockedEntities.graphRpc = null;
      mockedEntities.hireCalls = [];
      mockedEntities.runHireCalls = [];
    }
  });
});
