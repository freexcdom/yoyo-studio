import { useAtomValue } from "@effect/atom-react";
import { useRouter } from "@tanstack/react-router";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { formatWorkingDurationLabel } from "@t3tools/client-runtime/state/models";
import {
  AuthOrchestrationOperateScope,
  type DesktopRoomsWindowState,
  type EnvironmentId,
  type ModelSelection,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import {
  AlertCircleIcon,
  ArrowLeftIcon,
  AtSignIcon,
  BotIcon,
  CheckIcon,
  ChevronDownIcon,
  Columns2Icon,
  CrownIcon,
  ExternalLinkIcon,
  FoldVerticalIcon,
  GitBranchIcon,
  LayersIcon,
  LayoutGridIcon,
  Link2Icon,
  ListIcon,
  MessagesSquareIcon,
  Minimize2Icon,
  MonitorIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  SearchIcon,
  Settings2Icon,
  ShieldAlertIcon,
  SquareIcon,
  Trash2Icon,
  UnfoldVerticalIcon,
  UsersIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useId, useRef, useState, type DragEvent } from "react";
import { ExpandedImageDialog } from "~/components/chat/ExpandedImageDialog";
import {
  expandedImageKey,
  type ExpandedImagePreview,
} from "~/components/chat/ExpandedImagePreview";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { ScrollArea } from "~/components/ui/scroll-area";
import { SidebarInset } from "~/components/ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { requestConfirmDialog } from "~/confirmDialog";
import { isElectron } from "~/env";
import { useBroadcastModeEnabled } from "~/hooks/useBroadcastMode";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useVisibleSecond } from "~/hooks/useNowSecond";
import { useSidebarProjectGroups } from "~/hooks/useSidebarProjectGroups";
import { cn } from "~/lib/utils";
import { useThreadCharacterOverrides } from "~/state/rooms/characterOverrides";
import { formatUnreadBadgeCount } from "~/state/rooms/notifications";
import { buildHandoffDraft, deriveRaceRounds } from "~/state/rooms/relay";
import type {
  ChatRoom,
  RoomDraftInput,
  RoomReplyReference,
  RoomsControllerState,
  RoomUserMessage,
} from "~/state/rooms/types";
import { RoomActiveDesks } from "./RoomActiveDesks";
import { RoomApprovalDrawer } from "./RoomApprovalDrawer";
import { DepartmentSquadWizardDialog } from "./DepartmentSquadWizardDialog";
import { DepartmentWorkflowBoardDialog } from "./DepartmentWorkflowBoardDialog";
import {
  diagnoseWorkflowHandoffIssue,
  resolveWorkflowBoardOwner,
} from "./departmentWorkflowBoard.logic";
import { useScopedWorkflowGraphController } from "./useScopedWorkflowGraphController";
import { openSpecialistTemplateDialog } from "../roles/specialistTemplateDialogState";
import { useProjectDepartments } from "~/state/departments/storage";
import { CreateEmptyDepartmentDialog } from "../sidebar/CreateEmptyDepartmentDialog";
import { RoomComposer, type RoomComposerHandle } from "./RoomComposer";
import { RoomEditorDialog } from "./RoomEditorDialog";
import { RoomListRail } from "./RoomListRail";
import { RoomMessageTimeline } from "./RoomMessageTimeline";
import { RoomOfficeView } from "./RoomOfficeView";
import { RoomPelicanAvatar } from "./RoomPelicanAvatar";
import { RoomRaceBoard } from "./RoomRaceBoard";
import { RoomWorkflowBar } from "./RoomWorkflowBar";
import { ArtifactWallPanel } from "~/components/artifacts/ArtifactWallPanel";
import {
  extractRoomArtifacts,
  insertArtifactReferenceIntoDraft,
  type ArtifactWallItem,
} from "~/lib/artifactWall";
import { setRoomCompactWorkflowView, useRoomCompactWorkflowView } from "~/state/rooms/antiFlood";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import { getClientSettings, useClientSettings } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { buildScopedProjectIdToLogicalKeyMap } from "~/sidebarProjectGrouping";
import {
  useProjects,
  useQuietThreadShells,
  useServerConfigs,
  useVisibleThreadShells,
} from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { environmentPresentations } from "~/state/presentation";
import { runDepartmentSquadLaunch } from "~/state/rooms/bootstrapDepartmentSquad";
import { toAvailableProviderModelEntries } from "~/state/rooms/squadModelSelection";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { hasNotificationSound, playRoomSummonChord } from "~/threadNotifications";
import { resolveAllRoomVisuals, type SidebarThreadCharacterInput } from "./threadCharacterSync";
import {
  ROOMS_ENTRANCE_DURATION_MS,
  consumePendingRoomsEntrance,
  deriveRoomsEntranceTone,
  isLatchedStandaloneRoomsWindow,
  readLastNonRoomsHref,
  recordRoomsLocation,
  subscribeRoomsEntrance,
  type RoomsEntranceEvent,
  type RoomsEntranceSource,
  type RoomsEntranceTone,
} from "./roomsEntrance";
import { useRoomPelicanCues } from "./useRoomPelicanCues";

const DESKS_COLLAPSED_STORAGE_KEY = "t3code:rooms:desksCollapsed";

function readInitialDesksCollapsed(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      window.localStorage.getItem(DESKS_COLLAPSED_STORAGE_KEY) === "1"
    );
  } catch {
    return false;
  }
}

function resolveVisibleFocusTarget(
  preferred: HTMLButtonElement | null,
  fallback: HTMLButtonElement | null,
): HTMLButtonElement | null {
  if (preferred?.isConnected && preferred.getClientRects().length > 0) {
    return preferred;
  }
  if (fallback?.isConnected && fallback.getClientRects().length > 0) {
    return fallback;
  }
  return null;
}

export type RoomViewMode = "timeline" | "compare" | "office";

export interface RoomsPageProps {
  readonly controller: RoomsControllerState;
  readonly viewMode?: RoomViewMode;
  readonly standalone?: boolean;
  readonly onChangeViewMode?: (mode: RoomViewMode) => void;
}

interface ScopedReplyState {
  readonly roomId: string;
  readonly reply: RoomReplyReference;
}

interface ScopedViewModeState {
  readonly roomId: string;
  readonly mode: RoomViewMode;
  readonly roundId: string | null;
}

interface ScopedApprovalState {
  readonly roomId: string;
  readonly memberKey: string;
}

function MemberElapsedDuration({
  environmentId,
  activeSince,
}: {
  readonly environmentId: EnvironmentId;
  readonly activeSince: string;
}) {
  const messages = useMessages();
  const [nowMs, observe] = useVisibleSecond();
  const startedAtMs = Date.parse(activeSince);
  if (!Number.isFinite(startedAtMs)) return null;
  const label = formatWorkingDurationLabel(
    Math.max(0, toServerClock(environmentId, nowMs) - startedAtMs),
    messages,
  );
  if (!label) return null;
  return (
    <span ref={observe} className="font-mono text-3xs text-info tabular-nums">
      {label}
    </span>
  );
}

export function RoomsPage({
  controller,
  viewMode,
  standalone = false,
  onChangeViewMode,
}: RoomsPageProps) {
  const gt = useGT();
  const messages = useMessages();
  const router = useRouter({ warn: false });
  const effectiveStandalone = standalone || isLatchedStandaloneRoomsWindow();
  const broadcastMode = useBroadcastModeEnabled();
  const hasDesktopRoomsWindow =
    typeof window !== "undefined" && typeof window.desktopBridge?.openRoomsWindow === "function";
  const [roomsWindowState, setRoomsWindowState] = useState<DesktopRoomsWindowState>(() => ({
    open: effectiveStandalone,
    alwaysOnTop: false,
  }));
  const roomsWindowStateVersionRef = useRef(0);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogSession, setDialogSession] = useState(0);
  const [editingRoom, setEditingRoom] = useState<ChatRoom | null>(null);
  const [squadWizardOpen, setSquadWizardOpen] = useState(false);
  const [emptyDepartmentTarget, setEmptyDepartmentTarget] = useState<{
    readonly projectKey: string;
    readonly projectName: string;
    readonly initialName: string;
  } | null>(null);
  const [launchingSquad, setLaunchingSquad] = useState(false);
  const [autoWorkflowByRoom, setAutoWorkflowByRoom] = useState<Readonly<Record<string, boolean>>>(
    {},
  );
  const [artifactWallOpen, setArtifactWallOpen] = useState(false);
  const compactWorkflowView = useRoomCompactWorkflowView();
  const [replyState, setReplyState] = useState<ScopedReplyState | null>(null);
  const [expandedPreview, setExpandedPreview] = useState<ExpandedImagePreview | null>(null);
  const [viewState, setViewState] = useState<ScopedViewModeState | null>(null);
  const [approvalState, setApprovalState] = useState<ScopedApprovalState | null>(null);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [rosterState, setRosterState] = useState<{
    readonly roomId: string;
    readonly anchor: HTMLButtonElement | null;
    readonly query: string;
  } | null>(null);
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const [desksCollapsed, setDesksCollapsed] = useState(readInitialDesksCollapsed);
  const [workflowBoardOpen, setWorkflowBoardOpen] = useState(false);
  const currentEntranceTone = deriveRoomsEntranceTone(
    controller.activeRoomMembers.map((info) => info.phase),
  );
  const [entranceState, setEntranceState] = useState<{
    readonly nonce: number;
    readonly active: boolean;
    readonly source: RoomsEntranceSource;
    readonly shouldFocusComposer: boolean;
    readonly tone: RoomsEntranceTone;
  }>(() => {
    const pending = consumePendingRoomsEntrance();
    return {
      nonce: pending?.nonce ?? 1,
      active: true,
      source: pending?.source ?? "navigation",
      shouldFocusComposer: pending?.shouldFocusComposer ?? false,
      tone: deriveRoomsEntranceTone(controller.activeRoomMembers.map((info) => info.phase)),
    };
  });
  const setDesksCollapsedPersisted = (next: boolean) => {
    setDesksCollapsed(next);
    try {
      window.localStorage.setItem(DESKS_COLLAPSED_STORAGE_KEY, next ? "1" : "0");
    } catch {
      // Ignore storage quota / sandbox restrictions.
    }
  };
  const composerRef = useRef<RoomComposerHandle>(null);
  const switcherRef = useRef<HTMLButtonElement>(null);
  const switcherReturnFocus = useRef<HTMLButtonElement | null>(null);
  const rosterRef = useRef<HTMLButtonElement>(null);
  const rosterReturnFocus = useRef<HTMLButtonElement | null>(null);
  const rosterSearchRef = useRef<HTMLInputElement>(null);
  const rosterTransferredFocus = useRef(false);
  const newGroupRef = useRef<HTMLButtonElement>(null);
  const moreActionsRef = useRef<HTMLButtonElement>(null);
  const desksToggleRef = useRef<HTMLButtonElement>(null);
  const approvalTriggerRef = useRef<HTMLButtonElement>(null);
  const approvalReturnFocusRef = useRef<HTMLElement | null>(null);
  const editorReturnFocus = useRef<HTMLButtonElement>(null);
  const roomNameId = useId();
  const unreadId = useId();
  const approvalPanelId = useId();
  const desksPanelId = useId();
  const atlasId = useId();
  const {
    activeCue,
    restingPoses,
    latestActivityAtByMember,
    onCueEnd,
    triggerWinner,
    triggerAccentCycle,
    triggerSummon,
    triggerPoke,
  } = useRoomPelicanCues(
    controller.activeRoom?.id ?? null,
    controller.activeRoomMembers,
    controller.timeline,
    dialogOpen,
  );

  const openSwitcher = (returnTarget?: HTMLButtonElement | null) => {
    editorReturnFocus.current = null;
    switcherReturnFocus.current = returnTarget ?? switcherRef.current;
    setSwitcherOpen(true);
  };

  const activeRoom = controller.activeRoom;
  const rosterOpen = activeRoom !== null && rosterState?.roomId === activeRoom.id;
  const rosterAnchor = rosterOpen && rosterState.anchor?.isConnected ? rosterState.anchor : null;
  const rosterQuery = rosterOpen ? rosterState.query : "";

  const openRoster = (returnTarget?: HTMLButtonElement | null) => {
    if (!activeRoom) return;
    rosterTransferredFocus.current = false;
    rosterReturnFocus.current = returnTarget ?? rosterRef.current;
    setRosterState({
      roomId: activeRoom.id,
      anchor: returnTarget && returnTarget !== rosterRef.current ? returnTarget : null,
      query: "",
    });
  };

  const closeRoster = () => setRosterState(null);
  const activeReply = activeRoom && replyState?.roomId === activeRoom.id ? replyState.reply : null;

  const raceRounds = deriveRaceRounds(controller.timeline);
  const userMessagesById = new Map<string, RoomUserMessage>();
  for (const entry of controller.timeline) {
    if (entry.kind === "user") userMessagesById.set(entry.id, entry);
  }

  const activeApprovalKey =
    activeRoom && approvalState?.roomId === activeRoom.id ? approvalState.memberKey : null;
  const approvalMember =
    activeApprovalKey !== null
      ? (controller.activeRoomMembers.find(
          (info) => info.member.key === activeApprovalKey && info.phase === "approval",
        ) ?? null)
      : null;

  const pendingApprovalMembers = controller.activeRoomMembers.filter(
    (info) => info.phase === "approval",
  );
  const firstApprovalMember = pendingApprovalMembers[0];
  const runningMembersCount = controller.activeRoomMembers.filter(
    (info) => info.phase === "running",
  ).length;

  let otherRoomsUnreadCount = 0;
  let otherRoomsRunningCount = 0;
  const otherNotableRooms: Array<{
    readonly room: ChatRoom;
    readonly unreadCount: number;
    readonly runningCount: number;
  }> = [];
  for (const room of controller.rooms) {
    if (room.id === activeRoom?.id) continue;
    const badge = controller.roomBadges?.get(room.id);
    const unread = badge?.unreadCount ?? 0;
    const running = badge?.runningCount ?? 0;
    otherRoomsUnreadCount += unread;
    if (running > 0) otherRoomsRunningCount += 1;
    if (unread > 0 || running > 0) {
      otherNotableRooms.push({ room, unreadCount: unread, runningCount: running });
    }
  }
  const otherRoomsUnreadText = formatUnreadBadgeCount(otherRoomsUnreadCount);

  let activeRelayMessage: RoomUserMessage | null = null;
  let activeWorkflowMessage: RoomUserMessage | null = null;
  for (let index = controller.timeline.length - 1; index >= 0; index -= 1) {
    const entry = controller.timeline[index];
    if (entry?.kind !== "user") continue;
    if (activeRelayMessage === null && entry.relay?.status === "running") {
      activeRelayMessage = entry;
    }
    if (
      activeWorkflowMessage === null &&
      entry.workflowRun &&
      entry.workflowRun.status !== "cancelled"
    ) {
      activeWorkflowMessage = entry;
    }
    if (activeRelayMessage !== null && activeWorkflowMessage !== null) break;
  }

  const characterOverrides = useThreadCharacterOverrides();
  const allThreadShells = useQuietThreadShells();
  const projects = useProjects();
  const serverConfigs = useServerConfigs();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const logicalProjectKeyByScopedId = buildScopedProjectIdToLogicalKeyMap({
    projects,
    settings: projectGroupingSettings,
    primaryEnvironmentId,
    groupScratchProjects: true,
  });
  const resolveLogicalProjectKey = (scopedProjectId: string | null): string | null =>
    scopedProjectId ? (logicalProjectKeyByScopedId.get(scopedProjectId) ?? scopedProjectId) : null;
  const wizardTargetProject = (() => {
    const firstMember = activeRoom?.members[0];
    if (firstMember) {
      const shell = allThreadShells.find(
        (candidate) =>
          candidate.environmentId === firstMember.ref.environmentId &&
          candidate.id === firstMember.ref.threadId,
      );
      if (shell) {
        const matched = projects.find(
          (project) =>
            project.environmentId === shell.environmentId && project.id === shell.projectId,
        );
        if (matched) return matched;
      }
    }
    return projects.find((project) => project.archivedAt == null) ?? projects[0] ?? null;
  })();
  const autoWorkflowEnabled = activeRoom ? (autoWorkflowByRoom[activeRoom.id] ?? true) : false;
  const activeWorkflowStepByStep =
    activeWorkflowMessage?.workflowRun?.stepByStep ??
    activeRoom?.workflow?.stepByStepDefault ??
    false;
  const activeWorkflowMemberPhaseByKey = new Map(
    controller.activeRoomMembers.map((entry) => [entry.member.key, entry.phase] as const),
  );
  const activeWorkflowHandoffIssue = activeWorkflowMessage?.workflowRun
    ? diagnoseWorkflowHandoffIssue({
        run: activeWorkflowMessage.workflowRun,
        deliveries: activeWorkflowMessage.deliveries,
        memberPhaseByKey: activeWorkflowMemberPhaseByKey,
      })
    : null;
  const projectByScopedId = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project] as const),
  );
  const workspaceRootByMemberKey: Record<string, string> = {};
  if (activeRoom) {
    for (const member of activeRoom.members) {
      const shell = allThreadShells.find(
        (candidate) =>
          candidate.environmentId === member.ref.environmentId &&
          candidate.id === member.ref.threadId,
      );
      if (!shell) continue;
      const project = projectByScopedId.get(`${shell.environmentId}:${shell.projectId}`);
      const memberWorkspaceRoot = shell.worktreePath ?? project?.workspaceRoot;
      if (memberWorkspaceRoot) {
        workspaceRootByMemberKey[member.key] = memberWorkspaceRoot;
      }
    }
  }
  const roomArtifacts = activeRoom
    ? extractRoomArtifacts({
        timeline: controller.timeline,
        workspaceRootByMemberKey,
      })
    : [];
  const handleQuoteRoomArtifact = (item: ArtifactWallItem) => {
    composerRef.current?.insertText((draft) =>
      insertArtifactReferenceIntoDraft(draft, item, { targetAlias: item.sourceAlias }),
    );
  };
  const handleSelectArtifactSourceMember = (item: ArtifactWallItem) => {
    if (!item.sourceMemberKey) return;
    const member = activeRoom?.members.find((candidate) => candidate.key === item.sourceMemberKey);
    if (member) {
      controller.openMemberThread(member.ref);
    }
  };
  const syncThreadByKey = new Map<string, SidebarThreadCharacterInput>();
  for (const shell of allThreadShells) {
    const key = scopedThreadKey(scopeThreadRef(shell.environmentId, shell.id));
    syncThreadByKey.set(key, {
      key,
      title: shell.title,
      projectKey: resolveLogicalProjectKey(`${shell.environmentId}:${shell.projectId}`),
    });
  }
  for (const live of controller.liveThreads ?? []) {
    syncThreadByKey.set(live.key, {
      key: live.key,
      title: live.title,
      projectKey: resolveLogicalProjectKey(live.projectKey),
    });
  }
  for (const candidate of controller.allCandidateThreads ?? controller.candidateThreads) {
    if (!syncThreadByKey.has(candidate.key)) {
      syncThreadByKey.set(candidate.key, {
        key: candidate.key,
        title: candidate.title,
        projectKey: candidate.projectTitle
          ? `${candidate.environmentId}:${candidate.projectTitle}`
          : null,
      });
    }
  }
  for (const info of controller.activeRoomMembers) {
    const existing = syncThreadByKey.get(info.member.key);
    syncThreadByKey.set(info.member.key, {
      key: info.member.key,
      title: info.title || existing?.title || info.member.fallbackTitle,
      projectKey:
        existing?.projectKey ??
        (info.projectTitle ? `${info.member.ref.environmentId}:${info.projectTitle}` : null),
    });
  }
  const liveTitleByKey = new Map<string, string>();
  for (const [key, entry] of syncThreadByKey) {
    if (entry.title) liveTitleByKey.set(key, entry.title);
  }
  const allSyncThreads = [...syncThreadByKey.values()];
  const { byRoomId: roomVisualsByRoomId } = resolveAllRoomVisuals({
    rooms: controller.rooms,
    threads: allSyncThreads,
    overrides: characterOverrides,
  });
  const activeMemberVisuals = activeRoom ? roomVisualsByRoomId.get(activeRoom.id) : undefined;

  const normalizedRosterQuery = rosterQuery.trim().toLowerCase();
  const filteredRosterMembers = normalizedRosterQuery
    ? controller.activeRoomMembers.filter((info) => {
        const hay = `${info.member.alias} ${info.projectTitle} ${info.title}`.toLowerCase();
        return hay.includes(normalizedRosterQuery);
      })
    : controller.activeRoomMembers;

  const activeViewMode: RoomViewMode =
    viewMode ?? (activeRoom && viewState?.roomId === activeRoom.id ? viewState.mode : "timeline");
  const selectedRaceRoundId =
    activeRoom && viewState?.roomId === activeRoom.id ? viewState.roundId : null;
  const effectiveViewMode: RoomViewMode =
    activeViewMode === "compare" && raceRounds.length > 0
      ? "compare"
      : activeViewMode === "office"
        ? "office"
        : "timeline";

  const setRoomViewMode = (mode: RoomViewMode, roundId: string | null = null) => {
    if (!activeRoom) return;
    setViewState({ roomId: activeRoom.id, mode, roundId });
    onChangeViewMode?.(mode);
  };

  const openCreateDialog = (trigger: HTMLButtonElement | null) => {
    editorReturnFocus.current = trigger;
    setSwitcherOpen(false);
    setEditingRoom(null);
    setDialogSession((s) => s + 1);
    setDialogOpen(true);
  };

  const openEditDialog = (room: ChatRoom, trigger: HTMLButtonElement | null) => {
    editorReturnFocus.current = trigger;
    if (rosterOpen) rosterTransferredFocus.current = true;
    setSwitcherOpen(false);
    closeRoster();
    setEditingRoom(room);
    setDialogSession((s) => s + 1);
    setDialogOpen(true);
  };

  const handleSelectRoom = (roomId: string) => {
    setSwitcherOpen(false);
    closeRoster();
    setReplyState(null);
    setApprovalState(null);
    setViewState(null);
    controller.selectRoom(roomId);
  };

  const handleSaveRoom = async (input: RoomDraftInput, editingRoomId?: string) => {
    if (editingRoomId) {
      return controller.updateRoom(editingRoomId, input);
    }
    const res = await controller.createRoom(input);
    if (res.ok) {
      handleSelectRoom(res.room.id);
    }
    return res;
  };

  const handleDeleteRoom = async (room: ChatRoom) => {
    const confirmed = await requestConfirmDialog(
      [
        gt('Delete group chat "{name}"?', { name: room.name }),
        gt("This removes the group and its message history. Original threads are kept."),
      ].join("\n"),
      { variant: "destructive" },
    );
    if (!confirmed) return;
    if (!(await controller.deleteRoom(room.id))) {
      toastManager.add({ type: "error", title: gt("Could not save group chat.") });
      return;
    }
    setReplyState((prev) => (prev?.roomId === room.id ? null : prev));
    setApprovalState((prev) => (prev?.roomId === room.id ? null : prev));
    setViewState((prev) => (prev?.roomId === room.id ? null : prev));
    setSwitcherOpen(false);
    requestAnimationFrame(() =>
      resolveVisibleFocusTarget(
        switcherRef.current,
        moreActionsRef.current ?? newGroupRef.current,
      )?.focus(),
    );
  };

  const openApproval = (memberKey: string, trigger?: HTMLElement | null) => {
    if (!activeRoom) return;
    approvalReturnFocusRef.current = trigger ?? approvalTriggerRef.current;
    setApprovalState({ roomId: activeRoom.id, memberKey });
  };

  const closeApproval = () => {
    setApprovalState(null);
    const target = approvalReturnFocusRef.current;
    approvalReturnFocusRef.current = null;
    if (target?.isConnected) {
      target.focus();
    } else {
      approvalTriggerRef.current?.focus();
    }
  };

  const handleClearReply = (roomId: string, replyMessageId?: string) => {
    setReplyState((prev) => {
      if (!prev || prev.roomId !== roomId) return prev;
      if (replyMessageId !== undefined && prev.reply.messageId !== replyMessageId) return prev;
      return null;
    });
  };

  const handleReplyToMessage = (reply: RoomReplyReference, mentionPrefix?: string) => {
    if (!activeRoom) return;
    setReplyState({ roomId: activeRoom.id, reply });
    composerRef.current?.injectPrefix(mentionPrefix ?? "");
  };

  const handleHandoffMessage = (
    reply: RoomReplyReference,
    fromAlias: string,
    excerpt: string,
    targetAlias: string,
  ) => {
    if (!activeRoom) return;
    const draft = buildHandoffDraft({ fromAlias, excerpt, targetAlias }, messages);
    if (!composerRef.current?.applyHandoffDraft(draft)) return;
    setRoomViewMode("timeline", null);
    setReplyState({ roomId: activeRoom.id, reply });
  };

  const handleRaceHandoff = (fromAlias: string, excerpt: string, targetAlias: string) => {
    if (!activeRoom) return;
    const draft = buildHandoffDraft({ fromAlias, excerpt, targetAlias }, messages);
    if (!composerRef.current?.applyHandoffDraft(draft)) return;
    setRoomViewMode("timeline", null);
  };

  const handleOpenCompareRound = (userMessageId: string) => {
    if (!activeRoom) return;
    setRoomViewMode("compare", userMessageId);
  };

  const handlePaneDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!activeRoom || !event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };

  const handlePaneDrop = (event: DragEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || !activeRoom || !event.dataTransfer.types.includes("Files"))
      return;
    event.preventDefault();
    const files = Array.from(event.dataTransfer.files);
    if (files.length > 0) {
      composerRef.current?.intakeFiles(files);
    }
  };

  const previewAvatars = controller.activeRoomMembers.slice(0, 3);
  const memberTitles = new Map(
    controller.activeRoomMembers.map((info) => [info.member.key, info.title]),
  );
  const timelineCue =
    activeCue &&
    !dialogOpen &&
    effectiveViewMode === "timeline" &&
    activeCue.cue !== "winner" &&
    activeCue.cue !== "accent_cycle" &&
    (activeCue.surface === undefined || activeCue.surface === "timeline") &&
    controller.timeline.some(
      (item) => item.kind === "assistant" && item.memberKey === activeCue.memberKey,
    )
      ? activeCue
      : null;
  const compareRound =
    raceRounds.find((round) => round.userMessageId === selectedRaceRoundId) ?? raceRounds.at(-1);
  const raceCue =
    activeCue &&
    !dialogOpen &&
    effectiveViewMode === "compare" &&
    activeCue.cue !== "accent_cycle" &&
    (activeCue.surface === undefined || activeCue.surface === "race") &&
    compareRound?.members.some(({ memberKey }) => memberKey === activeCue.memberKey)
      ? activeCue
      : null;
  const officeCue =
    activeCue &&
    !dialogOpen &&
    effectiveViewMode === "office" &&
    activeCue.cue !== "accent_cycle" &&
    (activeCue.surface === undefined || activeCue.surface === "office")
      ? activeCue
      : null;
  const deskCue =
    !dialogOpen &&
    effectiveViewMode !== "office" &&
    activeCue &&
    activeCue.cue !== "winner" &&
    activeCue.cue !== "accent_cycle" &&
    (activeCue.surface === "desk" ||
      (activeCue.surface === undefined && !timelineCue && !raceCue && !officeCue))
      ? activeCue
      : null;
  const showActiveDesks = !desksCollapsed && effectiveViewMode !== "office";
  const pelicans = { atlasId, restingPoses, onCueEnd };

  const handleEntranceEvent = useEffectEvent((event: RoomsEntranceEvent) => {
    setEntranceState({
      nonce: event.nonce,
      active: true,
      source: event.source,
      shouldFocusComposer: event.shouldFocusComposer,
      tone: currentEntranceTone,
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to external Alt+G / summon entrance signals while mounted
  useEffect(() => subscribeRoomsEntrance(handleEntranceEvent), []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- plays optional summon glass chime, focuses composer on hotkey entry, and clears one-shot FX classes after animation finishes
  useEffect(() => {
    if (!entranceState.active) return;
    let rafId: number | null = null;
    if (entranceState.shouldFocusComposer) {
      rafId = window.requestAnimationFrame(() => {
        if (document.querySelector('[role="alertdialog"], [role="dialog"][aria-modal="true"]')) {
          return;
        }
        composerRef.current?.focus();
      });
    }
    if (entranceState.source === "hotkey" && !reducedMotion) {
      void playRoomSummonChord(entranceState.tone, () =>
        hasNotificationSound(getClientSettings().notificationMode),
      );
    }
    const timer = window.setTimeout(() => {
      setEntranceState((current) =>
        current.nonce === entranceState.nonce ? { ...current, active: false } : current,
      );
    }, ROOMS_ENTRANCE_DURATION_MS);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.clearTimeout(timer);
    };
  }, [
    entranceState.active,
    entranceState.nonce,
    entranceState.shouldFocusComposer,
    entranceState.source,
    entranceState.tone,
    reducedMotion,
  ]);

  const showEntranceFx = entranceState.active && !reducedMotion;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to standalone rooms window open/pin state from Electron main without letting slow initial fetches overwrite newer updates
  useEffect(() => {
    const bridge = window.desktopBridge;
    if (typeof bridge?.openRoomsWindow !== "function") return;
    let active = true;
    const initialVersion = roomsWindowStateVersionRef.current;
    const unsubscribe = bridge.onRoomsWindowStateChange?.((state) => {
      if (!active) return;
      roomsWindowStateVersionRef.current += 1;
      setRoomsWindowState(state);
    });
    void bridge
      .getRoomsWindowState?.()
      .then((state) => {
        if (!active || roomsWindowStateVersionRef.current !== initialVersion) return;
        roomsWindowStateVersionRef.current += 1;
        setRoomsWindowState(state);
      })
      .catch(() => undefined);
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- distinguishes standalone Group Chat OS window in taskbar and Alt+Tab while respecting broadcast privacy mode
  useEffect(() => {
    if (!effectiveStandalone || typeof document === "undefined") return;
    const chatAppLabel = gt("Yoyo Chat");
    document.title =
      broadcastMode || !activeRoom ? chatAppLabel : `${activeRoom.name} · ${chatAppLabel}`;
  }, [activeRoom, broadcastMode, effectiveStandalone, gt]);

  const handleBackToWorkspace = () => {
    const currentHref = router?.state.location.href;
    if (currentHref) {
      recordRoomsLocation(currentHref);
    }
    const returnHref = readLastNonRoomsHref();
    if (returnHref) {
      void router?.navigate({ href: returnHref });
      return;
    }
    void router?.navigate({ to: "/" });
  };

  const applyRoomsWindowRpcState = (nextState: DesktopRoomsWindowState, requestVersion: number) => {
    if (roomsWindowStateVersionRef.current !== requestVersion) return;
    roomsWindowStateVersionRef.current += 1;
    setRoomsWindowState(nextState);
  };

  const handlePopoutWindow = async () => {
    const openRoomsWindow = window.desktopBridge?.openRoomsWindow;
    if (!openRoomsWindow) return;
    const requestVersion = ++roomsWindowStateVersionRef.current;
    try {
      const nextState = await openRoomsWindow({
        roomId: activeRoom?.id ?? null,
        view: effectiveViewMode,
      });
      applyRoomsWindowRpcState(nextState, requestVersion);
      if (nextState.open) {
        handleBackToWorkspace();
      }
    } catch {
      toastManager.add({
        type: "error",
        title: gt("Could not open standalone group chat window."),
      });
    }
  };

  const handlePinWindowFromMain = async () => {
    const bridge = window.desktopBridge;
    if (!bridge?.openRoomsWindow) return;
    const requestVersion = ++roomsWindowStateVersionRef.current;
    try {
      if (roomsWindowState.open && bridge.setRoomsWindowAlwaysOnTop) {
        const nextState = await bridge.setRoomsWindowAlwaysOnTop(!roomsWindowState.alwaysOnTop);
        applyRoomsWindowRpcState(nextState, requestVersion);
        return;
      }
      const nextState = await bridge.openRoomsWindow({
        roomId: activeRoom?.id ?? null,
        view: effectiveViewMode,
        alwaysOnTop: true,
      });
      applyRoomsWindowRpcState(nextState, requestVersion);
      if (nextState.open) {
        handleBackToWorkspace();
      }
    } catch {
      toastManager.add({
        type: "error",
        title: gt("Could not update standalone window pin state."),
      });
    }
  };

  const handlePinWindowStandalone = async () => {
    const setAlwaysOnTop = window.desktopBridge?.setRoomsWindowAlwaysOnTop;
    if (!setAlwaysOnTop) return;
    const requestVersion = ++roomsWindowStateVersionRef.current;
    try {
      const nextState = await setAlwaysOnTop(!roomsWindowState.alwaysOnTop);
      applyRoomsWindowRpcState(nextState, requestVersion);
    } catch {
      toastManager.add({
        type: "error",
        title: gt("Could not update standalone window pin state."),
      });
    }
  };

  const handleDockWindow = async () => {
    const dockRoomsToMainWindow = window.desktopBridge?.dockRoomsToMainWindow;
    if (!dockRoomsToMainWindow) return;
    try {
      await dockRoomsToMainWindow({
        roomId: activeRoom?.id ?? null,
        view: effectiveViewMode,
      });
    } catch {
      toastManager.add({
        type: "error",
        title: gt("Could not dock group chat back to main window."),
      });
    }
  };

  const isPinnedInMain = roomsWindowState.open && roomsWindowState.alwaysOnTop;
  const isPinnedStandalone = roomsWindowState.alwaysOnTop;

  return (
    <SidebarInset className="flex h-dvh min-h-0 flex-1 flex-col overflow-hidden">
      <div
        data-testid="rooms-command-stage"
        data-room-entrance={showEntranceFx ? "active" : "idle"}
        data-room-entrance-tone={showEntranceFx ? entranceState.tone : undefined}
        className={cn(
          "@container relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[inherit]",
          showEntranceFx && "room-command-enter",
        )}
        onDragOver={handlePaneDragOver}
        onDrop={handlePaneDrop}
      >
        {showEntranceFx ? (
          <div
            key={`perimeter-${entranceState.nonce}`}
            aria-hidden="true"
            data-testid="room-ai-perimeter-fx"
            data-room-entrance-tone={entranceState.tone}
            className="room-ai-perimeter-fx"
          >
            <div className="room-ai-island-flare" />
            <div className="room-ai-edge-bloom" />
            <div className="room-ai-edge-crisp" />
          </div>
        ) : null}
        <WorkspacePageHeader
          electron={isElectron}
          reserveNativeControls
          reserveSidebarToggle={false}
          className="border-b border-border/50"
        >
          <div
            data-testid="rooms-header-inner"
            className="@container/rooms-header flex min-w-0 flex-1 items-center justify-between gap-1.5"
          >
            <div className="flex min-w-0 flex-1 items-center gap-1 @[560px]/rooms-header:gap-1.5 [-webkit-app-region:no-drag]">
              {!effectiveStandalone ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        size="xs"
                        variant="ghost-muted"
                        data-testid="room-back-to-workspace"
                        aria-label={gt("Back to workspace")}
                        onClick={handleBackToWorkspace}
                      />
                    }
                  >
                    <ArrowLeftIcon className="size-3.5" />
                    <span className="hidden @2xl/rooms-header:inline">
                      {gt("Back to workspace")}
                    </span>
                  </TooltipTrigger>
                  <TooltipPopup side="bottom">{gt("Back to workspace (Alt+G)")}</TooltipPopup>
                </Tooltip>
              ) : controller.rooms.length > 0 ? (
                <MessagesSquareIcon
                  aria-hidden
                  className="ml-0.5 hidden size-4 shrink-0 text-muted-foreground @[560px]/rooms-header:block"
                />
              ) : null}

              {controller.rooms.length > 0 ? (
                <Popover
                  open={switcherOpen}
                  onOpenChange={(open) => {
                    if (open) {
                      openSwitcher(switcherRef.current);
                      return;
                    }
                    setSwitcherOpen(false);
                  }}
                >
                  <PopoverTrigger
                    render={
                      <button
                        ref={switcherRef}
                        type="button"
                        aria-label={gt("Switch group chat")}
                        aria-describedby={
                          otherRoomsUnreadText ? `${roomNameId} ${unreadId}` : roomNameId
                        }
                        className="inline-flex min-h-7 min-w-0 max-w-64 cursor-pointer items-center gap-1 rounded-lg px-1.5 text-sm font-medium text-foreground transition-colors hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none @[560px]/rooms-header:gap-1.5 @[560px]/rooms-header:px-2"
                      />
                    }
                  >
                    <span id={roomNameId} className="truncate">
                      {activeRoom?.name ?? gt("Group chat")}
                    </span>
                    {otherRoomsUnreadText ? (
                      <span
                        id={unreadId}
                        className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-destructive px-1 font-mono text-3xs leading-none font-semibold text-destructive-foreground tabular-nums"
                      >
                        <span className="sr-only">
                          {gt("{count} unread", { count: otherRoomsUnreadCount })}
                        </span>
                        <span aria-hidden>{otherRoomsUnreadText}</span>
                      </span>
                    ) : null}
                    <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  </PopoverTrigger>
                  <PopoverPopup
                    side="bottom"
                    align="start"
                    width="md"
                    padding="none"
                    aria-label={gt("Group chats")}
                    finalFocus={() =>
                      editorReturnFocus.current !== null
                        ? false
                        : (resolveVisibleFocusTarget(
                            switcherReturnFocus.current,
                            switcherRef.current,
                          ) ?? true)
                    }
                  >
                    <div className="flex flex-col">
                      <div className="flex items-center justify-between border-b border-border/60 px-3 py-2">
                        <span className="text-2xs font-medium text-muted-foreground">
                          {gt("Group chats")}
                        </span>
                        <span className="font-mono text-3xs text-muted-foreground tabular-nums">
                          {controller.rooms.length}
                        </span>
                      </div>
                      <ScrollArea className="max-h-72" viewportTabIndex={-1}>
                        <div className="space-y-0.5 p-1.5">
                          {controller.rooms.map((room) => {
                            const isActive = room.id === activeRoom?.id;
                            const badge = controller.roomBadges?.get(room.id);
                            const unreadText =
                              !isActive && badge ? formatUnreadBadgeCount(badge.unreadCount) : "";
                            const isRunning = (badge?.runningCount ?? 0) > 0;
                            const previewText = badge?.latestPreview || room.description;
                            return (
                              <div
                                key={room.id}
                                className={cn(
                                  "flex items-center gap-1 rounded-md pr-1 transition-colors",
                                  isActive
                                    ? "bg-accent/70 text-foreground"
                                    : "text-foreground/90 hover:bg-accent/40",
                                )}
                              >
                                <button
                                  type="button"
                                  aria-current={isActive || undefined}
                                  onClick={() => handleSelectRoom(room.id)}
                                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-2.5 py-2 text-left focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
                                >
                                  <span className="min-w-0 flex-1">
                                    <span className="flex items-center gap-1.5">
                                      {isRunning ? (
                                        <span
                                          aria-hidden
                                          className="size-1.5 shrink-0 rounded-full bg-info"
                                        />
                                      ) : null}
                                      <span className="truncate text-xs font-medium">
                                        {room.name}
                                      </span>
                                    </span>
                                    {previewText ? (
                                      <span className="mt-0.5 line-clamp-1 text-2xs text-muted-foreground">
                                        {previewText}
                                      </span>
                                    ) : null}
                                  </span>
                                  {unreadText ? (
                                    <span className="inline-flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full bg-destructive px-1.5 font-mono text-3xs leading-none font-semibold text-destructive-foreground tabular-nums">
                                      <span className="sr-only">
                                        {gt("{count} unread", { count: badge?.unreadCount ?? 0 })}
                                      </span>
                                      <span aria-hidden>{unreadText}</span>
                                    </span>
                                  ) : isActive ? (
                                    <CheckIcon
                                      aria-hidden
                                      className="size-3.5 shrink-0 text-muted-foreground"
                                    />
                                  ) : null}
                                </button>
                                <div className="flex shrink-0 items-center gap-0.5">
                                  <Button
                                    size="icon-xs"
                                    variant="ghost-muted"
                                    aria-label={gt("Edit group")}
                                    aria-description={room.name}
                                    title={gt("Edit group")}
                                    onClick={() =>
                                      openEditDialog(
                                        room,
                                        switcherReturnFocus.current ?? switcherRef.current,
                                      )
                                    }
                                  >
                                    <PencilIcon />
                                  </Button>
                                  <Button
                                    size="icon-xs"
                                    variant="ghost-destructive"
                                    aria-label={gt("Delete group")}
                                    aria-description={room.name}
                                    title={gt("Delete group")}
                                    onClick={() => void handleDeleteRoom(room)}
                                  >
                                    <Trash2Icon />
                                  </Button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </ScrollArea>
                      <div className="border-t border-border/60 p-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            openCreateDialog(switcherReturnFocus.current ?? switcherRef.current)
                          }
                          className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
                        >
                          <PlusIcon className="size-3.5" />
                          <span>{gt("Create group chat")}</span>
                        </button>
                      </div>
                    </div>
                  </PopoverPopup>
                </Popover>
              ) : (
                <div className="flex items-center gap-2 px-1 text-sm font-medium text-foreground">
                  <MessagesSquareIcon className="size-4 text-muted-foreground" />
                  <span>{gt("Group chat")}</span>
                </div>
              )}

              {activeRoom ? (
                <Popover
                  open={rosterOpen}
                  onOpenChange={(open) => {
                    if (open) {
                      openRoster(rosterRef.current);
                      return;
                    }
                    closeRoster();
                  }}
                >
                  <PopoverTrigger
                    render={
                      <button
                        ref={rosterRef}
                        type="button"
                        aria-label={gt("Room members")}
                        className="inline-flex min-h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-border/60 bg-muted/30 px-2 text-2xs text-muted-foreground transition-colors hover:border-border hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
                      />
                    }
                  >
                    {previewAvatars.length > 0 ? (
                      <span
                        aria-hidden
                        className="hidden items-center -space-x-1 @xl/rooms-header:flex"
                      >
                        {previewAvatars.map((info) => {
                          const visual = activeMemberVisuals?.get(info.member.key);
                          return (
                            <RoomPelicanAvatar
                              key={info.member.key}
                              memberKey={info.member.key}
                              accent={visual?.accent ?? info.member.accent}
                              alias={info.member.alias}
                              title={info.title}
                              isRoomLeader={info.member.key === activeRoom.defaultOwnerKey}
                              characterId={visual?.characterId}
                              mirrorX={visual?.mirrorX}
                              hueRotateDeg={visual?.hueRotateDeg}
                              customAvatarDataUrl={visual?.customAvatarDataUrl}
                              atlasId={atlasId}
                              size="xs"
                              className="rounded-full ring-1 ring-background"
                              restingPose={restingPoses.get(info.member.key) ?? "none"}
                            />
                          );
                        })}
                      </span>
                    ) : null}
                    <UsersIcon
                      aria-hidden
                      className={cn(
                        "size-3.5",
                        previewAvatars.length > 0 && "@xl/rooms-header:hidden",
                      )}
                    />
                    <span aria-hidden className="font-medium tabular-nums">
                      {activeRoom.members.length}
                    </span>
                    {runningMembersCount > 0 ? (
                      <span
                        aria-hidden
                        className="hidden items-center gap-1 text-info @xl/rooms-header:inline-flex"
                      >
                        <span className="size-1.5 rounded-full bg-info" />
                        <span className="tabular-nums">{runningMembersCount}</span>
                      </span>
                    ) : null}
                  </PopoverTrigger>
                  <PopoverPopup
                    anchor={rosterAnchor ?? undefined}
                    side="bottom"
                    align={rosterAnchor ? "end" : "start"}
                    width="md"
                    padding="none"
                    aria-label={gt("Room members")}
                    initialFocus={(openType) => openType !== "touch" && rosterSearchRef.current}
                    finalFocus={() =>
                      rosterTransferredFocus.current
                        ? false
                        : (resolveVisibleFocusTarget(
                            rosterReturnFocus.current,
                            rosterRef.current,
                          ) ?? true)
                    }
                  >
                    <div className="flex flex-col">
                      <div className="flex items-center gap-2 border-b border-border/60 px-3 py-2 focus-within:border-ring">
                        <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
                        <input
                          ref={rosterSearchRef}
                          type="text"
                          value={rosterQuery}
                          onChange={(e) =>
                            setRosterState((current) =>
                              current && current.roomId === activeRoom.id
                                ? { ...current, query: e.target.value }
                                : current,
                            )
                          }
                          placeholder={gt("Search members...")}
                          aria-label={gt("Search members")}
                          className="w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
                        />
                      </div>
                      <ScrollArea className="max-h-72" viewportTabIndex={-1}>
                        <div className="space-y-0.5 p-1.5">
                          {filteredRosterMembers.length === 0 ? (
                            <p className="px-2.5 py-4 text-center text-2xs text-muted-foreground">
                              {gt("No matching members.")}
                            </p>
                          ) : (
                            filteredRosterMembers.map((info) => {
                              const isOwner = info.member.key === activeRoom.defaultOwnerKey;
                              const visual = activeMemberVisuals?.get(info.member.key);
                              const isApproval = info.phase === "approval";
                              const isInput = info.phase === "input";
                              const dotColor =
                                isApproval || isInput || info.phase === "waiting"
                                  ? "bg-warning"
                                  : info.phase === "running"
                                    ? "bg-info"
                                    : info.phase === "offline" || info.phase === "archived"
                                      ? "bg-muted-foreground/40"
                                      : "bg-success/80";

                              return (
                                <div
                                  key={info.member.key}
                                  className="group flex items-center gap-2 rounded-md px-2 py-1.5 transition-colors hover:bg-accent/45"
                                >
                                  <span aria-hidden className="relative inline-flex shrink-0">
                                    <RoomPelicanAvatar
                                      memberKey={info.member.key}
                                      accent={visual?.accent ?? info.member.accent}
                                      alias={info.member.alias}
                                      title={info.title}
                                      isRoomLeader={isOwner}
                                      characterId={visual?.characterId}
                                      mirrorX={visual?.mirrorX}
                                      hueRotateDeg={visual?.hueRotateDeg}
                                      customAvatarDataUrl={visual?.customAvatarDataUrl}
                                      atlasId={atlasId}
                                      restingPose={restingPoses.get(info.member.key) ?? "none"}
                                    />
                                    <span
                                      aria-hidden
                                      className={cn(
                                        "absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-popover",
                                        dotColor,
                                      )}
                                    />
                                  </span>
                                  <button
                                    type="button"
                                    aria-description={
                                      isApproval
                                        ? gt("Approval needed")
                                        : gt("Open original thread")
                                    }
                                    onClick={() => {
                                      rosterTransferredFocus.current = true;
                                      closeRoster();
                                      if (isApproval) {
                                        setApprovalState({
                                          roomId: activeRoom.id,
                                          memberKey: info.member.key,
                                        });
                                        return;
                                      }
                                      controller.openMemberThread(info.member.ref);
                                    }}
                                    className="min-w-0 flex-1 cursor-pointer rounded-sm text-left focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
                                  >
                                    <span className="flex flex-wrap items-center gap-x-1.5">
                                      <span className="truncate text-xs font-medium text-foreground">
                                        @{info.member.alias}
                                      </span>
                                      {isOwner ? (
                                        <CrownIcon
                                          aria-hidden
                                          className="size-3 shrink-0 text-warning/80"
                                        />
                                      ) : null}
                                      {isApproval ? (
                                        <span className="rounded bg-warning-surface px-1 py-0.5 text-3xs font-medium text-warning">
                                          {gt("Approve")}
                                        </span>
                                      ) : isInput ? (
                                        <span className="text-3xs text-warning">
                                          {gt("Needs input")}
                                        </span>
                                      ) : info.phase === "running" ? (
                                        <span className="inline-flex items-center gap-1 text-3xs text-info">
                                          {gt("Thinking")}
                                          {info.activeSince ? (
                                            <MemberElapsedDuration
                                              environmentId={info.member.ref.environmentId}
                                              activeSince={info.activeSince}
                                            />
                                          ) : null}
                                        </span>
                                      ) : info.phase === "waiting" ? (
                                        <span className="text-3xs text-warning">
                                          {gt("Waiting")}
                                        </span>
                                      ) : info.phase === "offline" ? (
                                        <span className="text-3xs text-muted-foreground">
                                          {gt("Offline")}
                                        </span>
                                      ) : info.phase === "archived" ? (
                                        <span className="text-3xs text-muted-foreground">
                                          {gt("Archived")}
                                        </span>
                                      ) : null}
                                    </span>
                                    <span className="block truncate text-3xs text-muted-foreground">
                                      {info.projectTitle
                                        ? `${info.projectTitle} · ${info.title}`
                                        : info.title}
                                    </span>
                                  </button>
                                  <div className="flex shrink-0 items-center gap-0.5">
                                    <Tooltip>
                                      <TooltipTrigger
                                        render={
                                          <Button
                                            size="icon-xs"
                                            variant="ghost-muted"
                                            aria-label={gt("Mention @{alias}", {
                                              alias: info.member.alias,
                                            })}
                                            onClick={() => {
                                              rosterTransferredFocus.current = true;
                                              closeRoster();
                                              triggerSummon(info.member.key, "desk");
                                              composerRef.current?.injectPrefix(
                                                `@${info.member.alias} `,
                                              );
                                            }}
                                          />
                                        }
                                      >
                                        <AtSignIcon className="size-3" />
                                      </TooltipTrigger>
                                      <TooltipPopup side="top">
                                        {gt("Mention @{alias}", { alias: info.member.alias })}
                                      </TooltipPopup>
                                    </Tooltip>
                                    {isApproval ? (
                                      <Tooltip>
                                        <TooltipTrigger
                                          render={
                                            <Button
                                              size="icon-xs"
                                              variant="ghost-muted"
                                              aria-label={gt("Open original thread")}
                                              onClick={() => {
                                                rosterTransferredFocus.current = true;
                                                closeRoster();
                                                controller.openMemberThread(info.member.ref);
                                              }}
                                            />
                                          }
                                        >
                                          <ExternalLinkIcon className="size-3" />
                                        </TooltipTrigger>
                                        <TooltipPopup side="top">
                                          {gt("Open original thread")}
                                        </TooltipPopup>
                                      </Tooltip>
                                    ) : null}
                                  </div>
                                </div>
                              );
                            })
                          )}
                        </div>
                      </ScrollArea>
                      <div className="border-t border-border/60 p-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            openEditDialog(
                              activeRoom,
                              rosterReturnFocus.current ?? rosterRef.current,
                            )
                          }
                          className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
                        >
                          <Settings2Icon className="size-3.5" />
                          <span>{gt("Manage members")}</span>
                        </button>
                      </div>
                    </div>
                  </PopoverPopup>
                </Popover>
              ) : null}
            </div>

            <div className="flex shrink-0 items-center gap-0.5 @[560px]/rooms-header:gap-1 [-webkit-app-region:no-drag]">
              {activeRoom && firstApprovalMember ? (
                <Button
                  ref={approvalTriggerRef}
                  size="xs"
                  variant="warning-outline"
                  aria-label={gt("Approval needed")}
                  aria-expanded={approvalMember !== null}
                  aria-controls={approvalMember ? approvalPanelId : undefined}
                  title={gt("Approval needed")}
                  onClick={(event) => {
                    if (approvalMember) {
                      closeApproval();
                    } else {
                      openApproval(firstApprovalMember.member.key, event.currentTarget);
                    }
                  }}
                >
                  <ShieldAlertIcon className="size-3.5" />
                  <span className="hidden @2xl/rooms-header:inline">{gt("Approve")}</span>
                  {pendingApprovalMembers.length > 1 ? (
                    <span className="tabular-nums">{pendingApprovalMembers.length}</span>
                  ) : null}
                </Button>
              ) : null}
              {activeRoom ? (
                <div
                  role="group"
                  aria-label={gt("Room view mode")}
                  className="inline-flex items-center rounded-lg border border-border/60 bg-muted/30 p-0.5"
                >
                  <button
                    type="button"
                    data-testid="room-view-timeline"
                    onClick={() => setRoomViewMode("timeline", null)}
                    aria-label={gt("Timeline")}
                    aria-pressed={effectiveViewMode === "timeline"}
                    className={cn(
                      "inline-flex min-h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-2xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none @[560px]/rooms-header:px-2",
                      effectiveViewMode === "timeline"
                        ? "bg-card text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <ListIcon className="size-3" />
                    <span className="hidden @2xl/rooms-header:inline">{gt("Timeline")}</span>
                  </button>
                  {raceRounds.length > 0 ? (
                    <button
                      type="button"
                      data-testid="room-view-compare"
                      onClick={() =>
                        setRoomViewMode(
                          "compare",
                          viewState?.roomId === activeRoom.id ? viewState.roundId : null,
                        )
                      }
                      aria-label={gt("Compare")}
                      aria-pressed={effectiveViewMode === "compare"}
                      className={cn(
                        "inline-flex min-h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-2xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none @[560px]/rooms-header:px-2",
                        effectiveViewMode === "compare"
                          ? "bg-card text-foreground shadow-2xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <Columns2Icon className="size-3" />
                      <span className="hidden @2xl/rooms-header:inline">{gt("Compare")}</span>
                      <span className="hidden rounded-full bg-muted px-1 text-3xs tabular-nums @2xl/rooms-header:inline">
                        {raceRounds.length}
                      </span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    data-testid="room-view-office"
                    onClick={() => setRoomViewMode("office", null)}
                    aria-label={gt("Office")}
                    aria-pressed={effectiveViewMode === "office"}
                    className={cn(
                      "inline-flex min-h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-2xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none @[560px]/rooms-header:px-2",
                      effectiveViewMode === "office"
                        ? "bg-card text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <MonitorIcon className="size-3" />
                    <span className="hidden @2xl/rooms-header:inline">{gt("Office")}</span>
                  </button>
                </div>
              ) : null}

              <div className="hidden items-center gap-1 @[560px]/rooms-header:flex">
                {activeRoom &&
                effectiveViewMode === "timeline" &&
                (Boolean(activeRoom.workflow) || activeWorkflowMessage !== null) ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          size="xs"
                          variant={compactWorkflowView ? "outline" : "ghost-muted"}
                          data-testid="room-compact-view-toggle"
                          aria-pressed={compactWorkflowView}
                          aria-label={
                            compactWorkflowView
                              ? gt("Compact view: process steps folded")
                              : gt("Expanded view: showing all steps")
                          }
                          onClick={() => void setRoomCompactWorkflowView(!compactWorkflowView)}
                        />
                      }
                    >
                      {compactWorkflowView ? (
                        <FoldVerticalIcon className="size-3.5" />
                      ) : (
                        <UnfoldVerticalIcon className="size-3.5" />
                      )}
                      <span className="hidden @3xl/rooms-header:inline">
                        {compactWorkflowView ? gt("Compact") : gt("Expanded")}
                      </span>
                    </TooltipTrigger>
                    <TooltipPopup side="bottom">
                      {compactWorkflowView
                        ? gt("Compact view: workflow process replies folded into 1-line summaries")
                        : gt("Expanded view: showing full workflow process replies")}
                    </TooltipPopup>
                  </Tooltip>
                ) : null}

                {activeRoom ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          size="xs"
                          variant={workflowBoardOpen ? "outline" : "ghost-muted"}
                          data-testid="room-workflow-board-button"
                          aria-label={gt("Workflow board")}
                          onClick={() => setWorkflowBoardOpen(true)}
                        />
                      }
                    >
                      <GitBranchIcon className="size-3.5" />
                      <span className="hidden @3xl/rooms-header:inline">
                        {gt("Workflow board")}
                      </span>
                    </TooltipTrigger>
                    <TooltipPopup side="bottom">
                      {gt("View department workflow board")}
                    </TooltipPopup>
                  </Tooltip>
                ) : null}

                {activeRoom ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          size={roomArtifacts.length > 0 ? "xs" : "icon-xs"}
                          variant={artifactWallOpen ? "outline" : "ghost-muted"}
                          data-testid="room-artifacts-toggle"
                          aria-pressed={artifactWallOpen}
                          aria-label={gt("Artifact wall")}
                          onClick={() => setArtifactWallOpen((prev) => !prev)}
                        />
                      }
                    >
                      <LayersIcon className="size-3.5" />
                      {roomArtifacts.length > 0 ? (
                        <>
                          <span className="hidden @3xl/rooms-header:inline">{gt("Artifacts")}</span>
                          <span className="rounded-full bg-muted px-1 font-mono text-3xs tabular-nums">
                            {roomArtifacts.length}
                          </span>
                        </>
                      ) : null}
                    </TooltipTrigger>
                    <TooltipPopup side="bottom">
                      {roomArtifacts.length > 0
                        ? gt("Artifact wall ({count})", { count: roomArtifacts.length })
                        : gt("Artifact wall")}
                    </TooltipPopup>
                  </Tooltip>
                ) : null}

                {activeRoom &&
                controller.activeRoomMembers.length > 0 &&
                effectiveViewMode !== "office" ? (
                  <Button
                    ref={desksToggleRef}
                    size="xs"
                    variant={desksCollapsed ? "ghost-muted" : "outline"}
                    data-testid="room-desks-header-toggle"
                    aria-label={desksCollapsed ? gt("Show desks") : gt("Hide desks")}
                    aria-expanded={!desksCollapsed}
                    aria-controls={!desksCollapsed ? desksPanelId : undefined}
                    onClick={() => setDesksCollapsedPersisted(!desksCollapsed)}
                  >
                    <LayoutGridIcon className="size-3.5" />
                    <span className="hidden @3xl/rooms-header:inline">
                      {desksCollapsed ? gt("Show desks") : gt("Hide desks")}
                    </span>
                  </Button>
                ) : null}

                {wizardTargetProject ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          size="icon-xs"
                          variant="ghost-muted"
                          data-testid="rooms-new-department"
                          onClick={() => setSquadWizardOpen(true)}
                          aria-label={gt("New department / squad")}
                        />
                      }
                    >
                      <BotIcon />
                    </TooltipTrigger>
                    <TooltipPopup side="bottom">{gt("New department / squad")}</TooltipPopup>
                  </Tooltip>
                ) : null}

                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        ref={newGroupRef}
                        size="icon-xs"
                        variant="ghost-muted"
                        onClick={(event) => openCreateDialog(event.currentTarget)}
                        aria-label={gt("New group")}
                      />
                    }
                  >
                    <PlusIcon />
                  </TooltipTrigger>
                  <TooltipPopup side="bottom">{gt("New group")}</TooltipPopup>
                </Tooltip>
              </div>

              <div className="flex items-center @[560px]/rooms-header:hidden [-webkit-app-region:no-drag]">
                <Menu>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <MenuTrigger
                          render={
                            <Button
                              ref={moreActionsRef}
                              size="icon-xs"
                              variant="ghost-muted"
                              data-testid="room-header-more-actions"
                              aria-label={gt("More actions")}
                            />
                          }
                        >
                          <MoreHorizontalIcon />
                        </MenuTrigger>
                      }
                    />
                    <TooltipPopup side="bottom">{gt("More actions")}</TooltipPopup>
                  </Tooltip>
                  <MenuPopup align="end" side="bottom">
                    {activeRoom &&
                    effectiveViewMode === "timeline" &&
                    (Boolean(activeRoom.workflow) || activeWorkflowMessage !== null) ? (
                      <MenuItem
                        data-testid="room-menu-compact-view"
                        onClick={() => void setRoomCompactWorkflowView(!compactWorkflowView)}
                      >
                        {compactWorkflowView ? <FoldVerticalIcon /> : <UnfoldVerticalIcon />}
                        {compactWorkflowView ? gt("Compact") : gt("Expanded")}
                      </MenuItem>
                    ) : null}
                    {activeRoom ? (
                      <MenuItem
                        data-testid="room-menu-workflow-board"
                        onClick={() => setWorkflowBoardOpen(true)}
                      >
                        <GitBranchIcon />
                        {gt("Workflow board")}
                      </MenuItem>
                    ) : null}
                    {activeRoom ? (
                      <MenuItem
                        data-testid="room-menu-artifacts"
                        onClick={() => setArtifactWallOpen((prev) => !prev)}
                      >
                        <LayersIcon />
                        {roomArtifacts.length > 0
                          ? gt("Artifact wall ({count})", { count: roomArtifacts.length })
                          : gt("Artifact wall")}
                      </MenuItem>
                    ) : null}
                    {activeRoom &&
                    controller.activeRoomMembers.length > 0 &&
                    effectiveViewMode !== "office" ? (
                      <MenuItem
                        data-testid="room-menu-desks-toggle"
                        onClick={() => setDesksCollapsedPersisted(!desksCollapsed)}
                      >
                        <LayoutGridIcon />
                        {desksCollapsed ? gt("Show desks") : gt("Hide desks")}
                      </MenuItem>
                    ) : null}
                    {wizardTargetProject ? (
                      <MenuItem
                        data-testid="room-menu-new-department"
                        onClick={() => setSquadWizardOpen(true)}
                      >
                        <BotIcon />
                        {gt("New department / squad")}
                      </MenuItem>
                    ) : null}
                    <MenuItem
                      data-testid="room-menu-new-group"
                      onClick={() => openCreateDialog(moreActionsRef.current)}
                    >
                      <PlusIcon />
                      {gt("New group")}
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              </div>

              {hasDesktopRoomsWindow && !effectiveStandalone ? (
                <>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          size="xs"
                          variant="ghost-muted"
                          data-testid="room-popout-window"
                          aria-label={gt("Pop out into standalone window")}
                          onClick={() => void handlePopoutWindow()}
                        />
                      }
                    >
                      <ExternalLinkIcon className="size-3.5" />
                      <span className="hidden @2xl/rooms-header:inline">{gt("Pop out")}</span>
                    </TooltipTrigger>
                    <TooltipPopup side="bottom">
                      {gt("Pop out into standalone window")}
                    </TooltipPopup>
                  </Tooltip>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          size="xs"
                          variant={isPinnedInMain ? "default" : "ghost-muted"}
                          data-testid="room-pin-window"
                          aria-pressed={isPinnedInMain}
                          aria-label={
                            isPinnedInMain
                              ? gt("Unpin standalone window")
                              : gt("Pin standalone window on top")
                          }
                          onClick={() => void handlePinWindowFromMain()}
                        />
                      }
                    >
                      {isPinnedInMain ? (
                        <PinOffIcon className="size-3.5" />
                      ) : (
                        <PinIcon className="size-3.5" />
                      )}
                      <span className="hidden @2xl/rooms-header:inline">
                        {isPinnedInMain ? gt("Pinned") : gt("Pin")}
                      </span>
                    </TooltipTrigger>
                    <TooltipPopup side="bottom">
                      {isPinnedInMain ? gt("Unpin standalone window") : gt("Pop out & pin on top")}
                    </TooltipPopup>
                  </Tooltip>
                </>
              ) : null}

              {hasDesktopRoomsWindow && effectiveStandalone ? (
                <>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          size="xs"
                          variant={isPinnedStandalone ? "default" : "ghost-muted"}
                          data-testid="room-pin-window"
                          aria-pressed={isPinnedStandalone}
                          aria-label={isPinnedStandalone ? gt("Unpin from top") : gt("Pin on top")}
                          onClick={() => void handlePinWindowStandalone()}
                        />
                      }
                    >
                      {isPinnedStandalone ? (
                        <PinOffIcon className="size-3.5" />
                      ) : (
                        <PinIcon className="size-3.5" />
                      )}
                      <span className="hidden @2xl/rooms-header:inline">
                        {isPinnedStandalone ? gt("Pinned") : gt("Pin")}
                      </span>
                    </TooltipTrigger>
                    <TooltipPopup side="bottom">
                      {isPinnedStandalone ? gt("Unpin from top") : gt("Pin on top")}
                    </TooltipPopup>
                  </Tooltip>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          size="xs"
                          variant="ghost-muted"
                          data-testid="room-dock-window"
                          aria-label={gt("Dock back to main window")}
                          onClick={() => void handleDockWindow()}
                        />
                      }
                    >
                      <Minimize2Icon className="size-3.5" />
                      <span className="hidden @2xl/rooms-header:inline">{gt("Dock")}</span>
                    </TooltipTrigger>
                    <TooltipPopup side="bottom">{gt("Dock back to main window")}</TooltipPopup>
                  </Tooltip>
                </>
              ) : null}
            </div>
          </div>
        </WorkspacePageHeader>

        {controller.storageError ? (
          <div className="flex items-center gap-2 border-b border-destructive/25 bg-destructive/10 px-4 py-2 text-xs text-destructive">
            <AlertCircleIcon className="size-3.5 shrink-0" />
            <span>{controller.storageError}</span>
          </div>
        ) : null}

        {/* Narrow/mobile collapsed left-rail summary strip */}
        {controller.rooms.length > 1 ? (
          <div
            data-testid="room-narrow-summary"
            className="flex shrink-0 items-center justify-between gap-2 border-b border-border/50 bg-card/35 px-2.5 py-1.5 text-2xs sm:px-3 @4xl:hidden"
          >
            <button
              type="button"
              onClick={(event) => openSwitcher(event.currentTarget)}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-1 py-0.5 whitespace-nowrap text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none sm:gap-1.5"
            >
              <MessagesSquareIcon aria-hidden className="size-3 shrink-0" />
              <span className="font-medium text-foreground">
                {gt("{count} groups", { count: controller.rooms.length })}
              </span>
              {otherRoomsUnreadCount > 0 ? (
                <span className="inline-flex items-center rounded-full bg-destructive px-1.5 py-0.5 font-mono text-3xs leading-none font-semibold text-destructive-foreground tabular-nums">
                  {gt("{count} unread", { count: otherRoomsUnreadCount })}
                </span>
              ) : null}
              {otherRoomsRunningCount > 0 ? (
                <span className="inline-flex items-center gap-1 text-info tabular-nums">
                  <span aria-hidden className="size-1.5 rounded-full bg-info" />
                  {gt("{count} active", { count: otherRoomsRunningCount })}
                </span>
              ) : null}
            </button>

            {otherNotableRooms.length > 0 ? (
              <div className="flex min-w-0 flex-1 items-center justify-end gap-1 overflow-hidden">
                {otherNotableRooms.slice(0, 2).map(({ room, unreadCount, runningCount }) => (
                  <button
                    key={room.id}
                    type="button"
                    onClick={() => {
                      handleSelectRoom(room.id);
                      requestAnimationFrame(() => switcherRef.current?.focus());
                    }}
                    className="inline-flex min-w-0 shrink cursor-pointer items-center gap-1 rounded-full border border-border/60 bg-background/80 px-1.5 py-0.5 text-3xs text-foreground transition-colors hover:border-border hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none sm:px-2"
                  >
                    <span className="min-w-0 max-w-24 truncate">{room.name}</span>
                    {runningCount > 0 ? (
                      <span className="inline-flex shrink-0 items-center gap-0.5 font-mono text-3xs text-info tabular-nums">
                        <span aria-hidden className="size-1.5 rounded-full bg-info" />
                        <span className="sr-only">
                          {gt("{count} running", { count: runningCount })}
                        </span>
                        <span aria-hidden>{runningCount}</span>
                      </span>
                    ) : null}
                    {unreadCount > 0 ? (
                      <span className="inline-flex h-3.5 min-w-3.5 shrink-0 items-center justify-center rounded-full bg-destructive px-1 font-mono text-3xs leading-none font-semibold text-destructive-foreground tabular-nums">
                        <span className="sr-only">
                          {gt("{count} unread", { count: unreadCount })}
                        </span>
                        <span aria-hidden>{formatUnreadBadgeCount(unreadCount)}</span>
                      </span>
                    ) : null}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
          {controller.rooms.length > 0 ? (
            <RoomListRail
              rooms={controller.rooms}
              activeRoomId={activeRoom?.id ?? null}
              {...(controller.roomBadges ? { roomBadges: controller.roomBadges } : {})}
              titleByKey={liveTitleByKey}
              roomVisualsByRoomId={roomVisualsByRoomId}
              onSelectRoom={handleSelectRoom}
              onCreateRoom={openCreateDialog}
              onEditRoom={openEditDialog}
              onDeleteRoom={(room) => void handleDeleteRoom(room)}
            />
          ) : null}

          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {activeRoom ? (
              <>
                {showActiveDesks ||
                activeRelayMessage?.relay ||
                activeWorkflowMessage?.workflowRun ||
                approvalMember ? (
                  <div
                    data-testid="room-upper-chrome"
                    className={cn(
                      "scrollbar-gutter-both min-h-0 shrink overflow-y-auto",
                      approvalMember
                        ? "max-h-[65%] [@media(max-height:420px)]:max-h-[60%]"
                        : "max-h-[45%]",
                    )}
                  >
                    {approvalMember ? (
                      <RoomApprovalDrawer
                        key={`${activeRoom.id}:${approvalMember.member.key}`}
                        id={approvalPanelId}
                        member={approvalMember}
                        isRoomLeader={approvalMember.member.key === activeRoom.defaultOwnerKey}
                        memberVisual={activeMemberVisuals?.get(approvalMember.member.key)}
                        onOpenThread={controller.openMemberThread}
                        onClose={closeApproval}
                      />
                    ) : null}

                    {showActiveDesks ? (
                      <RoomActiveDesks
                        id={desksPanelId}
                        pelicans={{ ...pelicans, activeCue: deskCue }}
                        members={controller.activeRoomMembers}
                        defaultOwnerKey={activeRoom.defaultOwnerKey}
                        visualByMemberKey={activeMemberVisuals}
                        entranceActive={showEntranceFx}
                        onMentionMember={(alias, memberKey) => {
                          triggerSummon(memberKey, "desk");
                          composerRef.current?.injectPrefix(`@${alias} `);
                        }}
                        onPokeMember={(memberKey) => triggerPoke(memberKey, "desk")}
                        onOpenApproval={(memberKey) => openApproval(memberKey)}
                        onOpenMemberThread={controller.openMemberThread}
                        onOpenAllMembers={openRoster}
                        onCollapse={() => {
                          setDesksCollapsedPersisted(true);
                          requestAnimationFrame(() =>
                            resolveVisibleFocusTarget(
                              desksToggleRef.current,
                              moreActionsRef.current,
                            )?.focus(),
                          );
                        }}
                      />
                    ) : null}

                    {activeRelayMessage?.relay ? (
                      <div
                        data-testid="room-active-relay-banner"
                        className="shrink-0 border-b border-info/25 bg-info/8 px-3 py-1.5 sm:px-4"
                      >
                        <div className="mx-auto flex max-w-5xl items-center justify-between gap-2 text-2xs">
                          <div className="flex min-w-0 items-center gap-1.5 overflow-x-auto">
                            <span className="inline-flex shrink-0 items-center gap-1 font-semibold text-info">
                              <Link2Icon aria-hidden className="size-3.5" />
                              {gt("Relay active")}
                            </span>
                            {(() => {
                              const seenCounts = new Map<string, number>();
                              return activeRelayMessage.relay.steps.map((step, index) => {
                                const occurrence = (seenCounts.get(step.memberKey) ?? 0) + 1;
                                seenCounts.set(step.memberKey, occurrence);
                                return (
                                  <span
                                    key={`${step.memberKey}#${occurrence}`}
                                    className="inline-flex shrink-0 items-center gap-1"
                                  >
                                    {index > 0 ? (
                                      <span aria-hidden className="text-muted-foreground">
                                        →
                                      </span>
                                    ) : null}
                                    <span
                                      className={cn(
                                        "rounded-full px-2 py-0.5 text-3xs",
                                        step.status === "completed"
                                          ? "bg-success/15 text-success"
                                          : step.status === "running"
                                            ? "bg-info/20 font-semibold text-info"
                                            : "bg-muted text-muted-foreground",
                                      )}
                                    >
                                      {step.status === "completed" ? "✓ " : ""}@{step.alias}
                                    </span>
                                  </span>
                                );
                              });
                            })()}
                          </div>
                          {controller.cancelRelay ? (
                            <button
                              type="button"
                              aria-label={gt("Stop active relay")}
                              onClick={() => controller.cancelRelay?.(activeRelayMessage.id)}
                              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-3xs font-medium text-destructive transition-colors hover:bg-destructive/15 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
                            >
                              <SquareIcon aria-hidden className="size-2.5 fill-current" />
                              <span>{gt("Stop")}</span>
                            </button>
                          ) : null}
                        </div>
                      </div>
                    ) : null}

                    {activeWorkflowMessage?.workflowRun ? (
                      <div className="shrink-0 border-b border-border/50 px-3 py-2 sm:px-4">
                        <div className="mx-auto max-w-5xl">
                          <RoomWorkflowBar
                            run={activeWorkflowMessage.workflowRun}
                            handoffIssue={activeWorkflowHandoffIssue}
                            stepByStep={activeWorkflowStepByStep}
                            onOpenWorkflowBoard={() => setWorkflowBoardOpen(true)}
                            onRetryCurrentStep={() => {
                              controller.retryCurrentWorkflowStep?.(
                                activeRoom.id,
                                activeWorkflowMessage.id,
                              );
                            }}
                            onToggleStepByStep={(enabled) => {
                              if (controller.setWorkflowRunStepByStep) {
                                controller.setWorkflowRunStepByStep(
                                  activeWorkflowMessage.id,
                                  enabled,
                                );
                              } else {
                                controller.setRoomWorkflowStepByStep?.(activeRoom.id, enabled);
                              }
                            }}
                            onContinueStep={() => {
                              controller.continueWorkflowStep?.(activeWorkflowMessage.id);
                            }}
                            onPause={() => controller.pauseWorkflow?.(activeWorkflowMessage.id)}
                            onResume={() => controller.resumeWorkflow?.(activeWorkflowMessage.id)}
                            onSkip={() => controller.skipWorkflowNode?.(activeWorkflowMessage.id)}
                            onCancel={() => controller.cancelWorkflow?.(activeWorkflowMessage.id)}
                            onApproveHumanGate={() =>
                              controller.approveWorkflowGate?.(activeWorkflowMessage.id)
                            }
                            onOpenRaceBoard={() =>
                              setRoomViewMode("compare", activeWorkflowMessage.id)
                            }
                            onSynthesizeRace={() => {
                              void controller.synthesizeRaceRound?.(activeWorkflowMessage.id);
                            }}
                            onEscalationAction={(action) => {
                              void controller.handleWorkflowEscalationAction?.(
                                activeWorkflowMessage.id,
                                action,
                              );
                            }}
                          />
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {effectiveViewMode === "office" ? (
                  <RoomOfficeView
                    key={`office:${activeRoom.id}`}
                    roomId={activeRoom.id}
                    roomName={activeRoom.name}
                    members={controller.activeRoomMembers}
                    defaultOwnerKey={activeRoom.defaultOwnerKey}
                    memberVisuals={activeMemberVisuals}
                    entranceActive={showEntranceFx}
                    timeline={controller.timeline}
                    raceRounds={raceRounds}
                    activeRelayMessage={activeRelayMessage}
                    pelicans={{ ...pelicans, activeCue: officeCue }}
                    latestActivityAtByMember={latestActivityAtByMember}
                    onMentionMember={(alias, memberKey) => {
                      triggerSummon(memberKey, "office");
                      composerRef.current?.injectPrefix(`@${alias} `);
                    }}
                    onPokeMember={(memberKey) => triggerPoke(memberKey, "office")}
                    onOpenApproval={(memberKey, trigger) => openApproval(memberKey, trigger)}
                    onRetryDelivery={(msgId, memberKey) => {
                      void controller.retryDelivery(msgId, memberKey);
                    }}
                    onOpenMemberThread={controller.openMemberThread}
                  />
                ) : effectiveViewMode === "compare" ? (
                  <RoomRaceBoard
                    key={`compare:${activeRoom.id}`}
                    pelicans={{ ...pelicans, activeCue: raceCue }}
                    triggerWinner={triggerWinner}
                    onPokeMember={(memberKey) => triggerPoke(memberKey, "race")}
                    rounds={raceRounds}
                    userMessagesById={userMessagesById}
                    members={activeRoom.members}
                    memberTitles={memberTitles}
                    defaultOwnerKey={activeRoom.defaultOwnerKey}
                    visualByMemberKey={activeMemberVisuals}
                    selectedRoundId={selectedRaceRoundId}
                    onSelectRound={(roundId) =>
                      setViewState({ roomId: activeRoom.id, mode: "compare", roundId })
                    }
                    onSelectWinner={(userMessageId, memberKey, raceStepTag) => {
                      if (raceStepTag !== undefined) {
                        controller.selectRaceWinner?.(userMessageId, memberKey, raceStepTag);
                      } else {
                        controller.selectRaceWinner?.(userMessageId, memberKey);
                      }
                    }}
                    {...(controller.synthesizeRaceRound
                      ? {
                          onSynthesize: (userMessageId: string, raceStepTag?: string) => {
                            if (raceStepTag !== undefined) {
                              void controller.synthesizeRaceRound?.(userMessageId, raceStepTag);
                            } else {
                              void controller.synthesizeRaceRound?.(userMessageId);
                            }
                          },
                        }
                      : {})}
                    onHandoff={handleRaceHandoff}
                    onOpenMemberThread={controller.openMemberThread}
                    onExpandImage={setExpandedPreview}
                  />
                ) : (
                  <RoomMessageTimeline
                    key={`timeline:${activeRoom.id}`}
                    pelicans={{ ...pelicans, activeCue: timelineCue }}
                    roomName={activeRoom.name}
                    members={activeRoom.members}
                    memberTitles={memberTitles}
                    defaultOwnerKey={activeRoom.defaultOwnerKey}
                    visualByMemberKey={activeMemberVisuals}
                    timeline={controller.timeline}
                    compactWorkflowView={compactWorkflowView}
                    onRetryDelivery={(msgId, memberKey, commandId) => {
                      void controller.retryDelivery(msgId, memberKey, commandId);
                    }}
                    onCancelRelay={(msgId) => {
                      controller.cancelRelay?.(msgId);
                    }}
                    onOpenCompareRound={handleOpenCompareRound}
                    onOpenMemberThread={controller.openMemberThread}
                    onPokeMember={(memberKey) => triggerPoke(memberKey, "timeline")}
                    onReplyToMessage={handleReplyToMessage}
                    onHandoffMessage={handleHandoffMessage}
                    onExpandImage={setExpandedPreview}
                  />
                )}

                <RoomComposer
                  key={activeRoom.id}
                  atlasId={atlasId}
                  roomId={activeRoom.id}
                  composerRef={composerRef}
                  members={controller.activeRoomMembers}
                  defaultOwnerKey={activeRoom.defaultOwnerKey}
                  visualByMemberKey={activeMemberVisuals}
                  replyTo={activeReply}
                  compactMaxHeight={approvalMember !== null}
                  entranceTone={showEntranceFx ? entranceState.tone : null}
                  hasWorkflow={Boolean(activeRoom.workflow && activeRoom.workflow.nodes.length > 0)}
                  {...(activeRoom.workflow?.name ? { workflowName: activeRoom.workflow.name } : {})}
                  workflow={activeRoom.workflow}
                  activeWorkflowRun={activeWorkflowMessage?.workflowRun ?? null}
                  autoWorkflowEnabled={autoWorkflowEnabled}
                  onToggleAutoWorkflow={(enabled) =>
                    setAutoWorkflowByRoom((prev) => ({ ...prev, [activeRoom.id]: enabled }))
                  }
                  parseDraftMentions={controller.parseDraftMentions}
                  onClearReply={handleClearReply}
                  onExpandImage={setExpandedPreview}
                  onMentionMember={(memberKey) =>
                    triggerSummon(memberKey, effectiveViewMode === "office" ? "office" : "desk")
                  }
                  onSend={async (input) => {
                    const firstTarget = controller.parseDraftMentions(input.text)
                      .targetMemberKeys[0];
                    if (firstTarget) triggerSummon(firstTarget);
                    const result = await controller.sendRoomMessage({
                      ...input,
                      ...(activeRoom.workflow?.stepByStepDefault ? { stepByStep: true } : {}),
                    });
                    if (result.ok && input.racePreset) {
                      setRoomViewMode("compare", result.userMessageId ?? null);
                    }
                    return result;
                  }}
                />
              </>
            ) : (
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 p-8 text-center">
                <div className="inline-flex size-12 items-center justify-center rounded-2xl border border-border/70 bg-muted/40 text-muted-foreground">
                  <MessagesSquareIcon className="size-6" />
                </div>
                <div className="max-w-md space-y-1.5">
                  <h2 className="text-base font-medium text-foreground">
                    {gt("Bring your AI roles into one group chat")}
                  </h2>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {gt(
                      "Add existing threads from any project (Product, Dev, QA, Ops) into a shared room. Mention @roles to collaborate in parallel while each thread keeps its own clean context.",
                    )}
                  </p>
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={(event) => openCreateDialog(event.currentTarget)}
                  >
                    <PlusIcon />
                    <span>{gt("Create first group chat")}</span>
                  </Button>
                  {wizardTargetProject ? (
                    <Button
                      variant="default"
                      size="sm"
                      data-testid="rooms-empty-new-department"
                      onClick={() => setSquadWizardOpen(true)}
                    >
                      <BotIcon />
                      <span>{gt("New department / squad")}</span>
                    </Button>
                  ) : null}
                </div>
              </div>
            )}
          </div>

          {activeRoom ? (
            <ArtifactWallPanel
              open={artifactWallOpen}
              items={roomArtifacts}
              surface="room"
              workspaceRoot={wizardTargetProject?.workspaceRoot}
              onClose={() => setArtifactWallOpen(false)}
              onQuoteToComposer={handleQuoteRoomArtifact}
              onExpandImage={setExpandedPreview}
              onSelectSourceMember={handleSelectArtifactSourceMember}
            />
          ) : null}
        </div>
      </div>

      <RoomEditorDialog
        key={`${editingRoom?.id ?? "new"}:${dialogSession}`}
        activePelicanCue={dialogOpen && activeCue?.cue === "accent_cycle" ? activeCue : null}
        onPelicanCueEnd={onCueEnd}
        triggerAccentCycle={triggerAccentCycle}
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        returnFocusRef={editorReturnFocus}
        fallbackReturnFocusRef={activeRoom ? switcherRef : newGroupRef}
        editingRoom={editingRoom}
        autoWorkflowEnabled={editingRoom ? (autoWorkflowByRoom[editingRoom.id] ?? true) : true}
        allRooms={controller.rooms}
        syncThreads={allSyncThreads}
        candidateThreads={controller.candidateThreads}
        allCandidateThreads={controller.allCandidateThreads}
        titleByKey={liveTitleByKey}
        searchQuery={controller.searchQuery}
        onSearchQueryChange={controller.setSearchQuery}
        onSave={handleSaveRoom}
      />

      {wizardTargetProject && squadWizardOpen ? (
        <DepartmentSquadWizardDialog
          open
          onOpenChange={(open) => {
            if (!open && !launchingSquad) setSquadWizardOpen(false);
          }}
          projectName={wizardTargetProject.title}
          submitting={launchingSquad}
          onSwitchToEmptyDepartment={(initialName) => {
            const targetProject = wizardTargetProject;
            const projectKey =
              resolveLogicalProjectKey(`${targetProject.environmentId}:${targetProject.id}`) ??
              `${targetProject.environmentId}:${targetProject.id}`;
            setSquadWizardOpen(false);
            setEmptyDepartmentTarget({
              projectKey,
              projectName: targetProject.title,
              initialName,
            });
          }}
          availableProviders={toAvailableProviderModelEntries(
            appAtomRegistry
              .get(environmentPresentations.providersByEnvironmentAtom)
              .get(wizardTargetProject.environmentId) ?? [],
            serverConfigs.get(wizardTargetProject.environmentId)?.settings ?? null,
            wizardTargetProject.id,
          )}
          onSubmit={async ({ draft, silentOnboarding }) => {
            if (launchingSquad) return;
            const targetProject = wizardTargetProject;
            setLaunchingSquad(true);
            const serverProviders =
              appAtomRegistry
                .get(environmentPresentations.providersByEnvironmentAtom)
                .get(targetProject.environmentId) ?? [];
            const availableProviders = toAvailableProviderModelEntries(
              serverProviders,
              serverConfigs.get(targetProject.environmentId)?.settings ?? null,
              targetProject.id,
            );
            const projectKey =
              resolveLogicalProjectKey(`${targetProject.environmentId}:${targetProject.id}`) ??
              `${targetProject.environmentId}:${targetProject.id}`;
            await runDepartmentSquadLaunch(
              {
                environmentId: targetProject.environmentId,
                projectId: targetProject.id,
                projectKey,
                projectTitle: targetProject.title,
                draft,
                silentOnboarding,
                availableProviders,
                serverProviders,
                navigateToRoom: (roomId) => handleSelectRoom(roomId),
              },
              {
                onError: (description) => {
                  toastManager.add(
                    stackedThreadToast({
                      type: "error",
                      title: gt("Failed to launch department"),
                      description,
                    }),
                  );
                },
                onSuccess: () => {
                  setSquadWizardOpen(false);
                },
                onFinally: () => {
                  setLaunchingSquad(false);
                },
              },
            );
          }}
        />
      ) : null}

      {emptyDepartmentTarget ? (
        <CreateEmptyDepartmentDialog
          open
          onOpenChange={(open) => {
            if (!open) setEmptyDepartmentTarget(null);
          }}
          projectKey={emptyDepartmentTarget.projectKey}
          projectName={emptyDepartmentTarget.projectName}
          initialName={emptyDepartmentTarget.initialName}
          onCreated={(department) => {
            toastManager.add(
              stackedThreadToast({
                type: "success",
                title: gt("Created empty department"),
                description: department.name,
              }),
            );
          }}
        />
      ) : null}

      {workflowBoardOpen && activeRoom ? (
        <LiveRoomWorkflowBoardDialog
          room={activeRoom}
          controller={controller}
          activeWorkflowMessage={activeWorkflowMessage}
          serverConfigs={serverConfigs}
          primaryEnvironmentId={primaryEnvironmentId}
          standalone={effectiveStandalone}
          onClose={() => setWorkflowBoardOpen(false)}
          onConfigureWorkflow={() => openEditDialog(activeRoom, null)}
        />
      ) : null}

      {expandedPreview ? (
        <ExpandedImageDialog
          key={expandedImageKey(expandedPreview)}
          preview={expandedPreview}
          onClose={() => setExpandedPreview(null)}
        />
      ) : null}
    </SidebarInset>
  );
}

function LiveRoomWorkflowBoardDialog({
  room,
  controller,
  activeWorkflowMessage,
  serverConfigs,
  primaryEnvironmentId,
  standalone = false,
  onClose,
  onConfigureWorkflow,
}: {
  readonly room: ChatRoom;
  readonly controller: RoomsControllerState;
  readonly activeWorkflowMessage: RoomUserMessage | null;
  readonly serverConfigs: ReturnType<typeof useServerConfigs>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly standalone?: boolean;
  readonly onClose: () => void;
  readonly onConfigureWorkflow: () => void;
}) {
  const gt = useGT();
  const allThreadShells = useVisibleThreadShells();
  const router = useRouter({ warn: false });
  const projectDepartments = useProjectDepartments();
  const projectGroups = useSidebarProjectGroups();
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const setModelSelection = useOrchestrationCommand(threadEnvironment.setModelSelection, {
    label: "change model",
  });
  const getWorkflowGraph = useAtomCommand(serverEnvironment.getWorkflowGraph, {
    label: "get workflow graph",
    reportFailure: false,
  });
  const saveWorkflowGraph = useAtomCommand(serverEnvironment.saveWorkflowGraph, {
    label: "save workflow graph",
    reportFailure: false,
  });
  const rollbackWorkflowGraph = useAtomCommand(serverEnvironment.rollbackWorkflowGraph, {
    label: "rollback workflow graph",
    reportFailure: false,
  });
  const lightenThreadNow = useAtomCommand(serverEnvironment.lightenThreadNow, {
    label: "lighten thread now",
    reportFailure: false,
  });

  const matchedDepartment =
    projectDepartments.find((candidate) => candidate.roomId === room.id) ?? null;

  const shellByScopedKey = new Map(
    allThreadShells.map(
      (shell) => [scopedThreadKey(scopeThreadRef(shell.environmentId, shell.id)), shell] as const,
    ),
  );
  const threadShellByKey = new Map<string, (typeof allThreadShells)[number]>();
  for (const member of room.members) {
    const shell = shellByScopedKey.get(scopedThreadKey(member.ref));
    if (shell) threadShellByKey.set(member.key, shell);
  }

  const departmentShells = matchedDepartment
    ? matchedDepartment.threadKeys
        .map((key) => shellByScopedKey.get(key))
        .filter((shell): shell is (typeof allThreadShells)[number] => shell !== undefined)
    : [];
  const roomMemberShells = room.members
    .map((member) => threadShellByKey.get(member.key))
    .filter((shell): shell is (typeof allThreadShells)[number] => shell !== undefined);
  const resolvedOwner = resolveWorkflowBoardOwner({
    department: matchedDepartment,
    departmentShells,
    roomMemberShells,
    projectGroups,
  });
  const settingsEnvId = resolvedOwner?.environmentId ?? primaryEnvironmentId;
  const serverConfig = settingsEnvId ? (serverConfigs.get(settingsEnvId) ?? null) : null;
  const serverSettings = serverConfig?.settings ?? null;
  const supportsWorkflowGraphs = serverConfig?.environment.capabilities.workflowGraphs === true;
  const canOperate = useEnvironmentScope(settingsEnvId, AuthOrchestrationOperateScope);

  const workflowGraphTarget =
    resolvedOwner && supportsWorkflowGraphs
      ? {
          environmentId: resolvedOwner.environmentId,
          projectId: resolvedOwner.projectId,
          scope: matchedDepartment ? ("department" as const) : ("project" as const),
          departmentId: matchedDepartment?.id ?? null,
        }
      : null;

  const scopedGraph = useScopedWorkflowGraphController({
    target: workflowGraphTarget,
    transport: {
      getGraph: async (reqTarget) => {
        const result = await getWorkflowGraph({
          environmentId: reqTarget.environmentId,
          input: {
            projectId: reqTarget.projectId,
            scope: reqTarget.scope,
            departmentId: reqTarget.departmentId,
          },
        });
        if (result._tag === "Success") {
          return {
            ok: true,
            writable: result.value.writable,
            exists: result.value.exists,
            document: result.value.document,
          };
        }
        return { ok: false };
      },
      saveGraph: async (reqTarget, input) => {
        const result = await saveWorkflowGraph({
          environmentId: reqTarget.environmentId,
          input: {
            projectId: reqTarget.projectId,
            scope: reqTarget.scope,
            departmentId: reqTarget.departmentId,
            name: input.name,
            nodes: [...input.nodes],
            edges: [...input.edges],
            escalationPolicy: input.escalationPolicy,
            expectedHash: input.expectedHash,
          },
        });
        if (result._tag === "Success") {
          return result.value.document;
        }
        toastManager.add({
          type: "error",
          title: gt("Failed to save workflow graph"),
        });
        return null;
      },
      rollbackGraph: async (reqTarget, targetVersion, expectedHash) => {
        const result = await rollbackWorkflowGraph({
          environmentId: reqTarget.environmentId,
          input: {
            projectId: reqTarget.projectId,
            scope: reqTarget.scope,
            departmentId: reqTarget.departmentId,
            targetVersion,
            expectedHash,
          },
        });
        if (result._tag === "Success") {
          return result.value.document;
        }
        toastManager.add({
          type: "error",
          title: gt("Failed to roll back workflow graph"),
        });
        return null;
      },
    },
  });

  return (
    <DepartmentWorkflowBoardDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={room.name}
      icon={matchedDepartment?.icon ?? "code"}
      color={matchedDepartment?.color ?? "blue"}
      room={room}
      members={controller.activeRoomMembers}
      threadShellByKey={threadShellByKey}
      providersByEnvironment={providersByEnvironment}
      serverSettings={serverSettings}
      activeWorkflowMessage={activeWorkflowMessage}
      serverWorkflowGraphScopeKey={scopedGraph.scopeKey}
      serverWorkflowGraphEnvironmentId={resolvedOwner?.environmentId ?? null}
      serverWorkflowGraph={scopedGraph.document}
      serverWorkflowGraphLoading={scopedGraph.loading}
      serverWorkflowGraphWritable={workflowGraphTarget ? scopedGraph.writable : false}
      canOperate={canOperate}
      onSaveServerWorkflowGraph={workflowGraphTarget ? scopedGraph.save : undefined}
      onRollbackServerWorkflowGraph={workflowGraphTarget ? scopedGraph.rollback : undefined}
      onOpenMemberThread={controller.openMemberThread}
      onOpenThreadSettings={
        standalone || isLatchedStandaloneRoomsWindow()
          ? typeof window !== "undefined" &&
            typeof window.desktopBridge?.openRouteInMainWindow === "function"
            ? () => {
                void window.desktopBridge
                  ?.openRouteInMainWindow?.({ kind: "settings", section: "threads" })
                  .catch(() => undefined);
              }
            : undefined
          : router
            ? () => {
                void router.navigate({ to: "/settings/threads" });
              }
            : undefined
      }
      onRetryCurrentStep={(messageId) => {
        controller.retryCurrentWorkflowStep?.(room.id, messageId);
      }}
      onPauseWorkflow={(messageId) => {
        controller.pauseWorkflow?.(messageId);
      }}
      onResumeWorkflow={(messageId) => {
        controller.resumeWorkflow?.(messageId);
      }}
      onUpdateWorkflowConfig={(updater) => controller.updateRoomWorkflowConfig?.(room.id, updater)}
      onLightenThreadNow={
        supportsWorkflowGraphs
          ? async (member) => {
              const result = await lightenThreadNow({
                environmentId: member.ref.environmentId,
                input: { threadId: member.ref.threadId },
              });
              if (result._tag === "Success") {
                return result.value;
              }
              toastManager.add({
                type: "error",
                title: gt("Failed to lighten @{member}", { member: member.alias }),
              });
              return null;
            }
          : undefined
      }
      onSwitchMemberModel={async (member, selection: ModelSelection) => {
        const result = await setModelSelection({
          environmentId: member.ref.environmentId,
          input: {
            threadId: member.ref.threadId,
            modelSelection: selection,
          },
        });
        return result._tag === "Success";
      }}
      onConfigureWorkflow={onConfigureWorkflow}
      onOpenHireSpecialist={
        canOperate && resolvedOwner
          ? () => {
              onClose();
              openSpecialistTemplateDialog({
                environmentId: resolvedOwner.environmentId,
                projectId: resolvedOwner.projectId,
                projectKey: matchedDepartment?.projectKey ?? resolvedOwner.projectKey ?? undefined,
                departmentId: matchedDepartment?.id ?? null,
              });
            }
          : undefined
      }
    />
  );
}
