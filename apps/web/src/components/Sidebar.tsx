import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useGT, useMessages } from "gt-react";
import { m } from "../i18n/messages";
import { attachSidebarTree } from "../lib/sidebarTree";
import { type EnvironmentId, type ScopedProjectRef } from "@t3tools/contracts";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  dropThreadContext,
  endThreadContextDrag,
  moveThreadContextDrag as moveThreadContextDragGhost,
} from "./chat/threadContextDrag";
import { discardComposerDraft } from "../lib/discardComposerDraft";
import { requestCustomSnooze } from "./CustomSnoozeDialog";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import {
  DndContext,
  useSensor,
  useSensors,
  type AutoScrollOptions,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type Modifier,
} from "@dnd-kit/core";
import { SortableContext } from "@dnd-kit/sortable";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  canSnooze,
  effectiveSnoozed,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  asLaunchingThread,
  createInboxReturnTracker,
  isThreadWorking,
} from "@t3tools/client-runtime/state/thread-inbox";
import { sortSettledThreads } from "@t3tools/client-runtime/state/thread-sort";
import {
  nextShownOrder,
  threadSearchMatchKey,
  threadSearchSubject,
  type ShownOrder,
} from "@t3tools/client-runtime/state/thread-search";
import { foldSearchQuery, rankMessageMatches } from "@t3tools/shared/paletteSearch";
import { findForMessageMatch, openThreadFindOnQuery } from "./chat/threadFindStore";
import {
  threadRuntimeCanArchive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  parseScopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  type ContextMenuSource,
  type ModelSelection,
  ProjectId,
  type ScopedThreadRef,
  type ThreadId,
  type WorkflowGraphScope,
} from "@t3tools/contracts";
import {
  resolveListedAncestorThreadRef,
  type OlderSettledScope,
} from "@t3tools/client-runtime/state/threads";

import {
  CheckIcon,
  ChevronDownIcon,
  FolderIcon,
  FolderPlusIcon,
  PlusIcon,
  SettingsIcon,
} from "lucide-react";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { type AnyRouter, useRouter } from "@tanstack/react-router";

import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { isElectron } from "../env";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  threadJumpCommandForIndex,
  threadJumpIndexFromCommand,
  threadTraversalDirectionFromCommand,
} from "../keybindings";
import { isModelPickerOpen } from "../modelPickerVisibility";
import { isMacPlatform } from "~/lib/utils";
import { readLocalApi } from "../localApi";
import { configuredHostedAppUrl } from "../hostedPairing";
import { useSidebarPendingFileDropStore } from "../sidebarPendingFileDropStore";
import { isEditableFocused } from "../lib/editableFocus";
import { SidebarFolderDrop } from "./sidebar/SidebarFolderDrop";
import { useProjectRailEnabled } from "./sidebar/projectRailPreference";
import { SidebarProjectRail } from "./sidebar/SidebarProjectRail";
import type { ProjectRailOverviewActions } from "./sidebar/ProjectRailOverviewPopover";
import {
  deriveProjectRailStatuses,
  deriveRecentCompletedOverviewItems,
  orderProjectRailGroups,
  resolveProjectRailShortcutAction,
  type RecentCompletedOverviewItem,
} from "./sidebar/sidebarProjectRail.logic";
import { SidebarStatusFilterBar } from "./sidebar/SidebarStatusFilterBar";
import {
  deriveSidebarStatusFilterModel,
  floatProjectUnreadThreads,
  resolveUnreadRowPreview,
  type SidebarJumpTarget,
  type SidebarStatusFilter,
} from "./sidebar/sidebarStatusFilter.logic";
import {
  getOptimisticCompletedReadsSnapshot,
  subscribeOptimisticCompletedReads,
  type OptimisticCompletedRead,
} from "./island/agentIslandLogic";
import { useMarkThreadRead } from "../hooks/useMarkThreadRead";
import { clearThreadDing, useThreadDingSnapshot } from "../state/threadDingStore";
import {
  pickableProjectGroups,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  buildScopedProjectIdToLogicalKeyMap,
  projectGroupsSpanEnvironments,
  resolveSidebarProjectScopeKeys,
  getSidebarProjectSettingsKey,
  type SidebarProjectSnapshot,
} from "../sidebarProjectGrouping";
import { resolveProjectExpanded, useUiStateStore } from "../uiStateStore";
import {
  getThreadKeysToDeselectAfterDelete,
  useThreadSelectionStore,
} from "../threadSelectionStore";
import {
  canTurnThreadIntoProject,
  useAcknowledgeThreadWoke,
  useThreadActions,
} from "../hooks/useThreadActions";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useOrderWhileOpen } from "../hooks/useOrderWhileOpen";
import { useProjectPin } from "../hooks/useProjectGroupUpdate";
import { useSidebarProjectGroups } from "../hooks/useSidebarProjectGroups";
import { isCommandPaletteOpen, openCommandPalette } from "../commandPaletteBus";
import { registerAdvanceToNextThread } from "../advanceToNextThread";
import { registerSettleAndAdvance } from "../settleAndAdvance";
import { startNewThreadFromContext } from "../lib/chatThreadActions";
import { useClientSettings } from "../hooks/useSettings";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { useLocalStorage } from "../hooks/useLocalStorage";
import {
  useEnvironmentIdentities,
  useConnectedEnvironmentIds,
  useEnvironmentMachines,
  usePrimaryEnvironmentId,
} from "../state/environments";
import {
  readEnvironmentSupportsRoleProfiles,
  readThreadShell,
  useAllEnvironmentProjectSnapshotsReady,
  useDelegatedUnderParent,
  useHiddenThreadKeys,
  useProjects,
  useServerConfigs,
  useQuietThreadShells,
  useThreadCharacterSyncMetas,
  useVisibleThreadShells,
} from "../state/entities";
import { environmentPresentations } from "../state/presentation";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { environmentProjects } from "../state/projects";
import { threadEnvironment } from "../state/threads";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../state/olderSettledShelf";
import { useThreadSearch } from "../state/queries";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { canShareWithGuestAtom } from "./chat/guestShareAvailability";
import { openGuestShareDialog } from "./chat/guestShareDialogState";
import { openRoleProfileDialog } from "./roles/roleProfileDialogState";
import { openSpecialistTemplateDialog } from "./roles/specialistTemplateDialogState";
import { openThreadWorkspaceDialog, readCanMoveThreadWorkspace } from "../state/threadWorkspace";
import {
  buildThreadRouteParams,
  resolveActiveThreadRouteRef,
  resolveThreadRouteTarget,
} from "../threadRoutes";
import type { SidebarThreadSummary } from "../types";
import { resolveSidebarRowLayout } from "./sidebar/sidebarRowLayout";
import { cn } from "~/lib/utils";
import { ProjectEnvironmentBadge } from "./ProjectEnvironmentBadge";
import { ProjectRowActions } from "./ProjectComboboxRow";
import {
  buildDraftActionMenuItems,
  buildThreadActionMenuItems,
  threadActionRequiresOperate,
} from "./threadActionMenu.logic";
import { useRoomsController, useRoomsRosterSnapshot } from "../state/rooms/useRoomsController";
import type { RoomMember, RoomUserMessage } from "../state/rooms/types";
import { useThreadCharacterOverrides } from "../state/rooms/characterOverrides";
import { runDepartmentSquadLaunch } from "../state/rooms/bootstrapDepartmentSquad";
import { toAvailableProviderModelEntries } from "../state/rooms/squadModelSelection";
import {
  assignThreadToProjectDepartment,
  deleteProjectDepartment,
  renameProjectDepartment,
  toggleProjectDepartmentCollapsed,
  useProjectDepartments,
  type ProjectDepartment,
} from "../state/departments/storage";
import { useArchivedThreadSnapshots } from "../lib/archivedThreadsState";
import {
  CharacterAvatarPickerDialog,
  type CharacterAvatarPickerTarget,
} from "./rooms/CharacterAvatarPickerDialog";
import { DepartmentSquadWizardDialog } from "./rooms/DepartmentSquadWizardDialog";
import {
  DepartmentWorkflowBoardDialog,
  type WorkflowBoardScopeTab,
} from "./rooms/DepartmentWorkflowBoardDialog";
import {
  isProjectWorkflowBoardMember,
  resolveWorkflowBoardOwner,
} from "./rooms/departmentWorkflowBoard.logic";
import { useScopedWorkflowGraphController } from "./rooms/useScopedWorkflowGraphController";
import { triggerRoomsEntrance } from "./rooms/roomsEntrance";
import {
  CHARACTER_ACCENT_HEX,
  CHARACTER_BY_ID,
  resolveCharacterIdentity,
} from "./rooms/characterIdentity";
import {
  buildSidebarCharacterHints,
  type SidebarThreadCharacterInput,
} from "./rooms/threadCharacterSync";

import {
  applySidebarThreadDrop,
  filterSidebarV2VisibleThreads,
  groupSidebarThreadsByProject,
  sidebarFolderExpansionKeys,
  buildBulkTitleRegenerationContextMenuItem,
  buildBulkUnpinContextMenuItem,
  deleteSelectedThreadEntries,
  ADD_PROJECT_SCOPE_ITEM_VALUE,
  filterSidebarProjectScopeItems,
  firstValidTimestampMs,
  isSidebarNestedLinkClick,
  isTrailingDoubleClick,
  orderItemsByPreferredIds,
  planSidebarThreadDrop,
  reduceSidebarProjectScopeMenuState,
  resolveAdjacentThreadId,
  resolveSidebarSweepKeys,
  resolveSidebarDropTarget,
  resolveSidebarDropVerb,
  resolveSidebarFolderDot,
  resolveSidebarThreadSection,
  resolveSidebarReorderableThreadKeys,
  resolveThreadLastVisitedAt,
  searchSidebarThreads,
  shouldCreateNewThreadInCurrentProject,
  resolveScopedNewThreadProjectRef,
  shouldNavigateAfterThreadPark,
  sidebarListItemId,
  sidebarThreadKeyAtY,
  sortInboxThreadsByReturn,
  sortPinnedThreadsForSidebar,
  sortThreadsForSidebar,
  sortWorkingThreadsBySend,
  useSnoozeWakeClock,
  threadShortcutContext,
  useThreadJumpHintsVisible,
  type SidebarListItem,
  type SidebarSection,
} from "./Sidebar.logic";
import {
  createSidebarCollisionDetection,
  createSidebarSortingStrategy,
  restrictBelowSidebarLabel,
} from "./Sidebar.drag";
import { SidebarPointerSensor } from "./Sidebar.pointer";
import { createSidebarListMotion } from "./Sidebar.motion";
import { createSidebarShiftGuard } from "./Sidebar.shiftGuard";
import {
  pickSnoozePreset,
  resolveSnoozePresets,
  snoozeWakeLabel,
  type SnoozePreset,
} from "./Sidebar.snooze";
import { ProjectFavicon } from "./ProjectFavicon";
import { deriveProviderEntriesByEnvironment } from "../providerInstances";
import { useStableCallback } from "../hooks/useStableCallback";
import {
  resolveCrossProjectJumpScopeKeys,
  resolveSidebarRouteReveal,
  type SidebarRouteReveal,
  useActiveRowReveal,
} from "./sidebar/routeReveal";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { titleRegenerationToast } from "./threadTitleRegenerationToast";
import { copyThreadReference } from "../lib/copyThreadReference";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { ProjectArchiveButton } from "./ProjectArchiveButton";
import { isProjectPinShortcut, ProjectPinButton } from "./ProjectPinButton";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxSearchInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxTrigger,
  useComboboxFilter,
} from "./ui/combobox";
import { SidebarContent, SidebarGroup, useSidebar } from "./ui/sidebar";
import { SidebarAttentionSection } from "./sidebar/SidebarAttentionSection";
import { SidebarChromeFooter, SidebarChromeHeader } from "./sidebar/SidebarChrome";
import { SidebarHeaderIconButton, SidebarThreadHeader } from "./sidebar/SidebarThreadHeader";
import { TooltipProvider } from "./ui/tooltip";
import { SharedTooltipProvider } from "./ui/shared-tooltip";
import {
  SidebarWindowList,
  type SidebarWindowEntry,
  type SidebarWindowThread,
} from "./sidebar/SidebarWindowList";
import {
  DraftId,
  type DraftSessionState,
  useComposerDraftStore,
  usePromotingDraftThreadKeys,
} from "../composerDraftStore";
import { usePendingKeyOwners } from "./chat/pendingKeys";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import {
  SidebarSearchResultRow,
  SortableThreadRow,
  type SidebarProviderEntry,
  type SidebarSweepAction,
} from "./sidebar/SidebarThreadRow";
import {
  SidebarDraftBlock,
  sidebarDraftHasContent,
  useDraftTerminalLabels,
  useSidebarDrafts,
} from "./sidebar/SidebarDraftBlock";
import {
  SidebarProjectFolderHeader,
  sidebarFolderRowId,
} from "./sidebar/SidebarProjectFolderHeader";
import { CreateEmptyDepartmentDialog } from "./sidebar/CreateEmptyDepartmentDialog";
import { SidebarDepartmentHeader } from "./sidebar/SidebarDepartmentHeader";
import { SidebarDepartmentFilterBar } from "./sidebar/SidebarDepartmentFilterBar";
import {
  buildDepartmentThreadKeyMap,
  deriveSidebarDepartmentFilterModel,
  encodeSidebarDepartmentFilter,
  filterThreadsBySidebarDepartment,
  resolveSidebarFolderDepartmentLayout,
  shouldFlattenDepartmentFolders,
  SIDEBAR_DEPARTMENT_FILTER_ALL,
  sidebarDepartmentFilterStore,
  threadMatchesSidebarDepartmentFilter,
  toggleSidebarDepartmentFilter,
  useSidebarDepartmentFilter,
} from "./sidebar/sidebarDepartmentFilter.logic";
import {
  SidebarDragBoundary,
  SidebarSectionHeader,
  SidebarSectionPlaceholder,
} from "./sidebar/SidebarListMarkers";

function sameSidebarProviderEntries(
  left: ReadonlyMap<string, SidebarProviderEntry>,
  right: ReadonlyMap<string, SidebarProviderEntry>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [instanceId, entry] of right) {
    const other = left.get(instanceId);
    if (
      other === undefined ||
      other.driverKind !== entry.driverKind ||
      other.enabled !== entry.enabled ||
      other.displayName !== entry.displayName ||
      other.accentColor !== entry.accentColor ||
      other.acpRegistryAgentId !== entry.acpRegistryAgentId ||
      other.acpRegistryIconUrl !== entry.acpRegistryIconUrl ||
      other.models !== entry.models
    ) {
      return false;
    }
  }
  return true;
}

// Resolve providers per environment because default instance ids collide across environments.
export const sidebarProviderEntriesAtom = Atom.make((get) => {
  const providersByEnvironment = get(environmentPresentations.providersByEnvironmentAtom);
  const derived = deriveProviderEntriesByEnvironment(
    [...get(environmentPresentations.serverConfigsAtom)].map(
      ([environmentId, config]) =>
        [environmentId, providersByEnvironment.get(environmentId) ?? [], config.settings] as const,
    ),
  );
  const previous = Option.getOrNull(
    get.self<ReadonlyMap<string, ReadonlyMap<string, SidebarProviderEntry>>>(),
  );
  const next = new Map<string, ReadonlyMap<string, SidebarProviderEntry>>();
  let changed = previous === null || previous.size !== derived.size;
  for (const [environmentId, entries] of derived) {
    const prior = previous?.get(environmentId);
    if (prior !== undefined && sameSidebarProviderEntries(prior, entries)) {
      next.set(environmentId, prior);
    } else {
      next.set(environmentId, entries);
      changed = true;
    }
  }
  return !changed && previous !== null ? previous : next;
}).pipe(Atom.withLabel("sidebar-provider-entries"));

const EMPTY_PROVIDER_ENTRIES: ReadonlyMap<string, SidebarProviderEntry> = new Map();
const EMPTY_THREADS: readonly EnvironmentThreadShell[] = [];
const EMPTY_DRAFT_IDS: readonly DraftId[] = [];

function computeSidebarCharacterHints(
  rooms: Parameters<typeof buildSidebarCharacterHints>[0]["rooms"],
  overrides: Parameters<typeof buildSidebarCharacterHints>[0]["overrides"],
  projects: Parameters<typeof buildScopedProjectIdToLogicalKeyMap>[0]["projects"],
  projectGroupingSettings: Parameters<typeof buildScopedProjectIdToLogicalKeyMap>[0]["settings"],
  primaryEnvironmentId: EnvironmentId | null,
  archivedSnapshots: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly snapshot: {
      readonly threads: ReadonlyArray<{
        readonly id: ThreadId;
        readonly projectId: ProjectId;
        readonly title: string;
      }>;
    };
  }>,
  listedThreads: ReadonlyArray<EnvironmentThreadShell>,
  hiddenRoomMemberMetas: ReadonlyArray<{
    readonly key: string;
    readonly title: string;
    readonly scopedProjectId: string;
  }>,
) {
  const logicalProjectKeyByScopedId = buildScopedProjectIdToLogicalKeyMap({
    projects,
    settings: projectGroupingSettings,
    primaryEnvironmentId,
    groupScratchProjects: true,
  });
  const syncThreadsByKey = new Map<string, SidebarThreadCharacterInput>();
  for (const { environmentId, snapshot: archive } of archivedSnapshots) {
    for (const thread of archive.threads) {
      const key = scopedThreadKey(scopeThreadRef(environmentId, thread.id));
      const scopedProjectId = `${environmentId}:${thread.projectId}`;
      syncThreadsByKey.set(key, {
        key,
        title: thread.title,
        projectKey: logicalProjectKeyByScopedId.get(scopedProjectId) ?? scopedProjectId,
      });
    }
  }
  for (const thread of listedThreads) {
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const scopedProjectId = `${thread.environmentId}:${thread.projectId}`;
    syncThreadsByKey.set(key, {
      key,
      title: thread.title,
      projectKey: logicalProjectKeyByScopedId.get(scopedProjectId) ?? scopedProjectId,
    });
  }
  for (const hiddenMeta of hiddenRoomMemberMetas) {
    if (syncThreadsByKey.has(hiddenMeta.key)) continue;
    syncThreadsByKey.set(hiddenMeta.key, {
      key: hiddenMeta.key,
      title: hiddenMeta.title,
      projectKey:
        logicalProjectKeyByScopedId.get(hiddenMeta.scopedProjectId) ?? hiddenMeta.scopedProjectId,
    });
  }
  return buildSidebarCharacterHints({
    rooms,
    threads: [...syncThreadsByKey.values()],
    overrides,
  });
}

function useSidebarCharacterHints(input: {
  readonly rooms: Parameters<typeof buildSidebarCharacterHints>[0]["rooms"];
  readonly overrides: Parameters<typeof buildSidebarCharacterHints>[0]["overrides"];
  readonly projects: Parameters<typeof buildScopedProjectIdToLogicalKeyMap>[0]["projects"];
  readonly projectGroupingSettings: Parameters<
    typeof buildScopedProjectIdToLogicalKeyMap
  >[0]["settings"];
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly connectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly listedThreads: ReadonlyArray<EnvironmentThreadShell>;
}) {
  const {
    rooms,
    overrides,
    projects,
    projectGroupingSettings,
    primaryEnvironmentId,
    connectedEnvironmentIds,
    listedThreads,
  } = input;
  const listedThreadKeySet = new Set(
    listedThreads.map((thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))),
  );
  const unlistedRoomMembers = new Map<string, ScopedThreadRef>();
  for (const room of rooms) {
    for (const member of room.members) {
      if (!listedThreadKeySet.has(member.key)) unlistedRoomMembers.set(member.key, member.ref);
    }
  }
  const hiddenRoomMemberMetas = useThreadCharacterSyncMetas([...unlistedRoomMembers.values()]);
  const knownMembers = new Set(hiddenRoomMemberMetas.map((member) => member.key));
  const missingMembers = new Set<string>();
  const environmentsWithMissingMembers = new Set<EnvironmentId>();
  for (const [key, ref] of unlistedRoomMembers) {
    if (knownMembers.has(key)) continue;
    missingMembers.add(key);
    environmentsWithMissingMembers.add(ref.environmentId);
  }
  const { snapshots } = useArchivedThreadSnapshots(
    connectedEnvironmentIds.filter((id) => environmentsWithMissingMembers.has(id)),
  );
  const archivedSnapshots = snapshots.map(({ environmentId, snapshot }) => ({
    environmentId,
    snapshot: {
      threads: snapshot.threads.filter((thread) =>
        missingMembers.has(scopedThreadKey(scopeThreadRef(environmentId, thread.id))),
      ),
    },
  }));
  const hints = computeSidebarCharacterHints(
    rooms,
    overrides,
    projects,
    projectGroupingSettings,
    primaryEnvironmentId,
    archivedSnapshots,
    listedThreads,
    hiddenRoomMemberMetas,
  );
  return hints;
}

const SETTLED_TAIL_INITIAL_COUNT = 10;
const SETTLED_TAIL_PAGE_COUNT = 25;
const SETTLED_SHELF_EXPANDED_KEY = "t3code:sidebar:settled-expanded";
const SNOOZED_SHELF_EXPANDED_KEY = "t3code:sidebar:snoozed-expanded";
const WORKING_SHELF_EXPANDED_KEY = "t3code:sidebar:working-expanded";

const inboxReturns = createInboxReturnTracker();

type SidebarOptimisticDrop = {
  readonly key: string;
  readonly sourceSection: SidebarSection;
  readonly section: "pinned" | "active" | "settled";
  readonly occurredAt: string;
  readonly clearsSnooze: boolean;
  readonly order: readonly string[] | null;
  readonly keysAtDrop: ReadonlyMap<string, string | null>;
  readonly assignedKeys: ReadonlyMap<string, string>;
};

interface SidebarThreadPartitionInput {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  /** Tasks linked environments run for a listed thread; they show under it. */
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, EnvironmentServerConfig>;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly optimisticDrop: SidebarOptimisticDrop | null;
  readonly workingShelfEnabled: boolean;
  /** Boring mode: folders list active threads by the user's latest message. */
  readonly sortActiveBySend: boolean;
  // Snooze and Working shelf deadlines can repartition without a shell update.
  readonly clockKey: string;
}

function scrollSidebarToTop(content: HTMLElement | null) {
  content?.closest("[data-slot=scroll-area-viewport]")?.scrollTo({ top: 0 });
}

function threadShellKey(thread: Pick<SidebarThreadSummary, "environmentId" | "id">): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

const SidebarSortableRow = memo(SortableThreadRow);
const idleSidebarSortingStrategy = () => null;

function SidebarSortableContext(props: {
  readonly order: string;
  readonly strategy: ReturnType<typeof createSidebarSortingStrategy>;
  readonly children: ReactNode;
}) {
  // dnd-kit's context reaches every row, even when only their render props changed.
  const items = JSON.parse(props.order) as string[];
  return (
    <SortableContext items={items} strategy={props.strategy}>
      {props.children}
    </SortableContext>
  );
}

function LiveSidebarProjectRail({
  threads,
  delegatedUnderParent,
  muteAgentTriggeredCompletions,
  ...props
}: Omit<
  ComponentProps<typeof SidebarProjectRail>,
  "statusesByScopeKey" | "allStatus" | "recentCompletedItems"
> & {
  threads: readonly EnvironmentThreadShell[];
  delegatedUnderParent: ReadonlySet<string>;
  muteAgentTriggeredCompletions: boolean;
}) {
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const optimisticReadByKey = useSyncExternalStore(
    subscribeOptimisticCompletedReads,
    getOptimisticCompletedReadsSnapshot,
    getOptimisticCompletedReadsSnapshot,
  );
  const statuses = deriveProjectRailStatuses({
    scopeGroups: props.scopeGroups,
    threads,
    delegatedUnderParent,
    muteAgentTriggeredCompletions,
    localLastVisitedAtById,
    optimisticReadByKey,
  });
  const recentCompletedItems = deriveRecentCompletedOverviewItems({
    scopeGroups: props.scopeGroups,
    threads,
    delegatedUnderParent,
    muteAgentTriggeredCompletions,
    localLastVisitedAtById,
    optimisticReadByKey,
  });
  return (
    <SidebarProjectRail
      {...props}
      statusesByScopeKey={statuses.byScopeKey}
      allStatus={statuses.all}
      recentCompletedItems={recentCompletedItems}
    />
  );
}

function LiveSidebarDepartmentFilterBar({
  input,
  ...props
}: Omit<ComponentProps<typeof SidebarDepartmentFilterBar>, "model"> & {
  input: Omit<Parameters<typeof deriveSidebarDepartmentFilterModel>[0], "localLastVisitedAtById">;
}) {
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  return (
    <SidebarDepartmentFilterBar
      {...props}
      model={deriveSidebarDepartmentFilterModel({ ...input, localLastVisitedAtById })}
    />
  );
}

function LiveSidebarDepartmentHeader({
  hiddenThreads,
  muteAgentTriggeredCompletions,
  ...props
}: Omit<ComponentProps<typeof SidebarDepartmentHeader>, "statusDot"> & {
  hiddenThreads: readonly EnvironmentThreadShell[];
  muteAgentTriggeredCompletions: boolean;
}) {
  const statusDot = useUiStateStore((state) =>
    props.department.collapsed
      ? resolveSidebarFolderDot(
          hiddenThreads.map((thread) => ({
            ...thread,
            lastVisitedAt: resolveThreadLastVisitedAt(
              thread.lastVisitedAt,
              state.threadLastVisitedAtById[threadShellKey(thread)],
            ),
          })),
          { muteAgentTriggeredCompletions },
        )
      : null,
  );
  return <SidebarDepartmentHeader {...props} statusDot={statusDot} />;
}

interface SidebarWorkflowBoardTarget {
  readonly scope: WorkflowGraphScope;
  readonly projectGroup: SidebarProjectSnapshot | null;
  readonly departmentId: string | null;
}

function LiveSidebarDepartmentWorkflowBoardDialog({
  target,
  onSelectTarget,
  projectDepartments,
  serverConfigs,
  primaryEnvironmentId,
  router,
  onOpenRoom,
  onClose,
}: {
  readonly target: SidebarWorkflowBoardTarget;
  readonly onSelectTarget: (next: SidebarWorkflowBoardTarget) => void;
  readonly projectDepartments: readonly ProjectDepartment[];
  readonly serverConfigs: ReadonlyMap<EnvironmentId, EnvironmentServerConfig>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly router: AnyRouter;
  readonly onOpenRoom: (roomId: string) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const allThreads = useVisibleThreadShells();
  const activeDepartment =
    target.scope === "department" && target.departmentId !== null
      ? (projectDepartments.find((candidate) => candidate.id === target.departmentId) ?? null)
      : null;
  const projectKey = target.projectGroup?.projectKey ?? activeDepartment?.projectKey ?? null;
  const scopedDepartments = projectKey
    ? projectDepartments.filter((candidate) => candidate.projectKey === projectKey)
    : activeDepartment
      ? [activeDepartment]
      : [];

  const roomId = activeDepartment?.roomId?.trim() || undefined;
  const controller = useRoomsController(roomId);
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

  const room = roomId
    ? (controller.rooms.find((candidate) => candidate.id === roomId) ?? null)
    : null;
  let activeWorkflowMessage: RoomUserMessage | null = null;
  if (room) {
    for (let index = controller.timeline.length - 1; index >= 0; index -= 1) {
      const entry = controller.timeline[index];
      if (entry?.kind === "user" && entry.workflowRun && entry.workflowRun.status !== "cancelled") {
        activeWorkflowMessage = entry;
        break;
      }
    }
  }

  const shellByScopedKey = new Map(
    allThreads.map(
      (shell) => [scopedThreadKey(scopeThreadRef(shell.environmentId, shell.id)), shell] as const,
    ),
  );
  const fallbackMembers: RoomMember[] = [];
  const threadShellByKey = new Map<string, EnvironmentThreadShell>();
  if (room) {
    for (const member of room.members) {
      const shell = shellByScopedKey.get(scopedThreadKey(member.ref));
      if (shell) threadShellByKey.set(member.key, shell);
    }
  } else if (activeDepartment) {
    for (const key of activeDepartment.threadKeys) {
      const shell = shellByScopedKey.get(key);
      if (!shell) continue;
      threadShellByKey.set(key, shell);
      fallbackMembers.push({
        key,
        ref: scopeThreadRef(shell.environmentId, shell.id),
        alias: shell.title,
        fallbackTitle: shell.title,
        accent: activeDepartment.color,
        joinedAt: shell.createdAt,
      });
    }
  } else if (target.projectGroup) {
    for (const shell of allThreads) {
      if (!isProjectWorkflowBoardMember(shell, target.projectGroup)) {
        continue;
      }
      const key = scopedThreadKey(scopeThreadRef(shell.environmentId, shell.id));
      threadShellByKey.set(key, shell);
      fallbackMembers.push({
        key,
        ref: scopeThreadRef(shell.environmentId, shell.id),
        alias: shell.title,
        fallbackTitle: shell.title,
        accent: "blue",
        joinedAt: shell.createdAt,
      });
    }
  }

  const projectGroups = useSidebarProjectGroups();
  const departmentShells = activeDepartment
    ? activeDepartment.threadKeys
        .map((key) => shellByScopedKey.get(key))
        .filter((shell): shell is EnvironmentThreadShell => shell !== undefined)
    : [];
  const roomMemberShells = (room?.members ?? fallbackMembers)
    .map((member) => threadShellByKey.get(member.key))
    .filter((shell): shell is EnvironmentThreadShell => shell !== undefined);
  const resolvedOwner = resolveWorkflowBoardOwner({
    explicitProjectGroup: target.projectGroup,
    department: activeDepartment,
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
          scope: target.scope,
          departmentId: activeDepartment?.id ?? null,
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

  const scopeTabs: WorkflowBoardScopeTab[] = [];
  if (target.projectGroup) {
    scopeTabs.push({
      id: "scope:project",
      scope: "project",
      departmentId: null,
      label: gt("Project workflow"),
    });
  }
  for (const dept of scopedDepartments) {
    scopeTabs.push({
      id: `scope:department:${dept.id}`,
      scope: "department",
      departmentId: dept.id,
      label: dept.name,
    });
  }
  const activeScopeTabId =
    target.scope === "project"
      ? "scope:project"
      : activeDepartment
        ? `scope:department:${activeDepartment.id}`
        : undefined;

  const boardTitle =
    target.scope === "project"
      ? (target.projectGroup?.displayName ?? gt("Project workflow"))
      : (activeDepartment?.name ?? target.projectGroup?.displayName ?? gt("Workflow"));

  return (
    <DepartmentWorkflowBoardDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={boardTitle}
      icon={activeDepartment?.icon ?? "code"}
      color={activeDepartment?.color ?? "blue"}
      room={room}
      fallbackMembers={fallbackMembers}
      members={controller.activeRoomMembers}
      threadShellByKey={threadShellByKey}
      providersByEnvironment={providersByEnvironment}
      serverSettings={serverSettings}
      activeWorkflowMessage={activeWorkflowMessage}
      scopeTabs={scopeTabs}
      activeScopeTabId={activeScopeTabId}
      onSelectScopeTab={(tab) => {
        onSelectTarget({
          scope: tab.scope,
          projectGroup: target.projectGroup,
          departmentId: tab.departmentId,
        });
      }}
      serverWorkflowGraphScopeKey={scopedGraph.scopeKey}
      serverWorkflowGraphEnvironmentId={resolvedOwner?.environmentId ?? null}
      serverWorkflowGraph={scopedGraph.document}
      serverWorkflowGraphLoading={scopedGraph.loading}
      serverWorkflowGraphWritable={workflowGraphTarget ? scopedGraph.writable : false}
      canOperate={canOperate}
      onSaveServerWorkflowGraph={workflowGraphTarget ? scopedGraph.save : undefined}
      onRollbackServerWorkflowGraph={workflowGraphTarget ? scopedGraph.rollback : undefined}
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
      onOpenRoom={room ? () => onOpenRoom(room.id) : undefined}
      onOpenMemberThread={controller.openMemberThread}
      onOpenThreadSettings={() => {
        void router.navigate({ to: "/settings/threads" });
      }}
      onRetryCurrentStep={
        room
          ? (messageId) => {
              controller.retryCurrentWorkflowStep?.(room.id, messageId);
            }
          : undefined
      }
      onPauseWorkflow={(messageId) => {
        controller.pauseWorkflow?.(messageId);
      }}
      onResumeWorkflow={(messageId) => {
        controller.resumeWorkflow?.(messageId);
      }}
      onUpdateWorkflowConfig={
        room ? (updater) => controller.updateRoomWorkflowConfig?.(room.id, updater) : undefined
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
      onOpenHireSpecialist={
        canOperate && resolvedOwner
          ? () => {
              onClose();
              openSpecialistTemplateDialog({
                environmentId: resolvedOwner.environmentId,
                projectId: resolvedOwner.projectId,
                projectKey:
                  activeDepartment?.projectKey ??
                  resolvedOwner.projectKey ??
                  projectKey ??
                  undefined,
                departmentId: activeDepartment?.id ?? null,
              });
            }
          : undefined
      }
    />
  );
}

const NO_DRAGGED_ORDER: readonly string[] = [];
const NO_DRAGGED_ORDERS: {
  readonly settledOrder: readonly string[];
  readonly activeOrder: readonly string[] | undefined;
} = { settledOrder: NO_DRAGGED_ORDER, activeOrder: undefined };

function resolveDraggedOrders(input: {
  readonly drag: { readonly activeKey: string; readonly occurredAt: string };
  readonly threadByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly settledThreads: readonly EnvironmentThreadShell[];
  readonly activeThreads: readonly EnvironmentThreadShell[];
  readonly workingShelfEnabled: boolean;
  readonly projectFloatedActiveOrder?: (
    candidates: readonly EnvironmentThreadShell[],
  ) => readonly EnvironmentThreadShell[];
}): typeof NO_DRAGGED_ORDERS {
  const {
    drag,
    threadByKey,
    settledThreads,
    activeThreads,
    workingShelfEnabled,
    projectFloatedActiveOrder,
  } = input;
  const thread = threadByKey.get(drag.activeKey);
  if (thread === undefined) return NO_DRAGGED_ORDERS;
  const others = (list: readonly EnvironmentThreadShell[]) =>
    list.filter((candidate) => threadShellKey(candidate) !== drag.activeKey);
  const activeCandidates = [
    ...others(activeThreads),
    applySidebarThreadDrop(thread, "active", drag.occurredAt),
  ];
  const baseActiveOrder = workingShelfEnabled
    ? sortInboxThreadsByReturn(activeCandidates, inboxReturns.returnedAt)
    : projectFloatedActiveOrder
      ? sortThreadsForSidebar(activeCandidates)
      : null;
  const projectedActiveOrder =
    baseActiveOrder === null
      ? undefined
      : (projectFloatedActiveOrder
          ? projectFloatedActiveOrder(baseActiveOrder)
          : baseActiveOrder
        ).map(threadShellKey);
  return {
    settledOrder: sortSettledThreads([
      ...others(settledThreads),
      applySidebarThreadDrop(thread, "settled", drag.occurredAt),
    ]).map(threadShellKey),
    activeOrder: projectedActiveOrder,
  };
}

function routeThreadOnly(
  threads: readonly EnvironmentThreadShell[],
  routeThreadKey: string | null,
): readonly EnvironmentThreadShell[] {
  if (routeThreadKey === null) return EMPTY_THREADS;
  const routeThread = threads.find((thread) => threadShellKey(thread) === routeThreadKey);
  return routeThread === undefined ? EMPTY_THREADS : [routeThread];
}

// Separate hooks cache maps independently of later Sidebar hooks and preserve dnd-kit inputs.
function useSidebarThreads(input: {
  readonly projectScopeKey: string | null;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, EnvironmentServerConfig>;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly optimisticDrop: SidebarOptimisticDrop | null;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly routeRowThreadKey: string | null;
  readonly departingThreadKey: string | null;
  // Set in boring mode: the project groups to fold active threads into, in order.
  readonly folderGroups: readonly SidebarProjectSnapshot[] | null;
  readonly projectDepartments: readonly ProjectDepartment[];
  // Temporarily expands project folders when a department filter is active without mutating saved state.
  readonly forceExpandFolders?: boolean;
  // Keeps folders with no active threads, so a project the user filtered to or pinned can start one.
  readonly keepEmptyFolders: (group: SidebarProjectSnapshot) => boolean;
  // Server-side older settled pagination scopes by project, not client-side department filter.
  readonly excludeUnloadedSettledThreads?: boolean;
  // Floats unread threads above read threads when viewing a single project from the rail.
  readonly floatUnreadFirst?: boolean;
  readonly frozenFloatUnreadKeys?: readonly string[] | null;
  readonly localLastVisitedAtById: Readonly<Record<string, string>>;
  readonly optimisticReadByKey: ReadonlyMap<string, OptimisticCompletedRead>;
  readonly dingedAtByThreadKey: ReadonlyMap<string, number>;
  readonly muteAgentTriggeredCompletions: boolean;
}) {
  const {
    projectScopeKey,
    scopedProjectKeys,
    serverConfigs,
    connectedEnvironmentIds,
    optimisticDrop,
    threads,
    delegatedUnderParent,
    routeRowThreadKey,
    departingThreadKey,
    folderGroups,
    projectDepartments,
    forceExpandFolders = false,
    keepEmptyFolders: keepEmpty,
    excludeUnloadedSettledThreads = false,
    floatUnreadFirst = false,
    frozenFloatUnreadKeys = null,
    localLastVisitedAtById,
    optimisticReadByKey,
    dingedAtByThreadKey,
    muteAgentTriggeredCompletions,
  } = input;
  const shelfRouteThreadKey = routeRowThreadKey === departingThreadKey ? null : routeRowThreadKey;
  // Folders already separate the work, so boring mode has no Working shelf.
  const workingShelfEnabled =
    useClientSettings((s) => s.sidebarWorkingShelfEnabled) && folderGroups === null;
  const inboxReturnsVersion = useSyncExternalStore(
    inboxReturns.subscribe,
    inboxReturns.getSnapshot,
  );
  // Minute-quantized clocks would delay second-precise snooze wakes by up to a minute.
  const snoozeWakeClock = useSnoozeWakeClock(threads);
  const [settledShelfExpanded, setSettledShelfExpanded] = useLocalStorage(
    SETTLED_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const [snoozedShelfExpanded, setSnoozedShelfExpanded] = useLocalStorage(
    SNOOZED_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const [workingShelfExpanded, setWorkingShelfExpanded] = useLocalStorage(
    WORKING_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  // Shared with the old per-project sidebar, so folders keep their open state.
  const projectExpandedById = useUiStateStore((store) => store.projectExpandedById);
  const setProjectExpanded = useUiStateStore((store) => store.setProjectExpanded);
  const [settledTail, setSettledTail] = useState({
    scopeKey: projectScopeKey,
    count: SETTLED_TAIL_INITIAL_COUNT,
  });
  const settledVisibleCount =
    settledTail.scopeKey === projectScopeKey ? settledTail.count : SETTLED_TAIL_INITIAL_COUNT;

  const partition = partitionSidebarThreads({
    threads,
    scopedProjectKeys,
    delegatedUnderParent,
    serverConfigs,
    connectedEnvironmentIds,
    optimisticDrop,
    workingShelfEnabled,
    sortActiveBySend: folderGroups !== null,
    clockKey: `${snoozeWakeClock}:${inboxReturnsVersion}`,
  });

  const { pinnedThreads, workingThreads, snoozedThreads, settledThreads } = partition;
  const { threads: activeThreads, floatedKeys: floatedUnreadKeys } = floatProjectUnreadThreads(
    partition.activeThreads,
    {
      enabled: floatUnreadFirst,
      frozenKeys: frozenFloatUnreadKeys,
      localLastVisitedAtById,
      optimisticReadByKey,
      dingedAtByThreadKey,
      muteAgentTriggeredCompletions,
    },
  );
  const hasFloatedProjectUnreads = floatedUnreadKeys.length > 0;
  // Older settled threads load in pages; the shelf lists them only as far as they are loaded.
  const olderSettledShelf = useOlderSettledShelf({
    scopes: olderSettledScopes([...serverConfigs.keys()], scopedProjectKeys),
    expanded: settledShelfExpanded,
    // Keep mounted pages intact under a department filter while pausing new cross-department fetches.
    visibleCount: excludeUnloadedSettledThreads ? 0 : settledVisibleCount,
  });
  const listedSettledThreads = excludeUnloadedSettledThreads
    ? settledThreads
    : settledThreads.filter(olderSettledShelf.isListed);
  useOlderSettledShelfGrowth(olderSettledShelf, listedSettledThreads);
  const settledCount = excludeUnloadedSettledThreads
    ? settledThreads.length
    : settledThreads.length + olderSettledShelf.unloadedCount(partition.visibleThreads);
  const visibleSettledThreads = (() => {
    const visible = listedSettledThreads.slice(0, settledVisibleCount);
    if (
      shelfRouteThreadKey !== null &&
      !visible.some((thread) => threadShellKey(thread) === shelfRouteThreadKey)
    ) {
      const routeThread = settledThreads.find(
        (thread) => threadShellKey(thread) === shelfRouteThreadKey,
      );
      if (routeThread !== undefined) visible.push(routeThread);
    }
    return visible.length === settledThreads.length ? settledThreads : visible;
  })();
  const renderedSettledThreads = settledShelfExpanded
    ? visibleSettledThreads
    : routeThreadOnly(visibleSettledThreads, shelfRouteThreadKey);
  const visibleSnoozedThreads = snoozedShelfExpanded
    ? snoozedThreads
    : routeThreadOnly(snoozedThreads, shelfRouteThreadKey);
  const visibleWorkingThreads = workingShelfExpanded
    ? workingThreads
    : routeThreadOnly(workingThreads, routeRowThreadKey);
  const projectFolders =
    folderGroups === null
      ? null
      : groupSidebarThreadsByProject(folderGroups, activeThreads, keepEmpty).map((folder) => {
          const collapsed = forceExpandFolders
            ? false
            : !resolveProjectExpanded(
                projectExpandedById,
                sidebarFolderExpansionKeys(folder.group),
              );
          // A closed folder still shows the open thread, and hints at the rest.
          const visibleFolderThreads = collapsed
            ? routeThreadOnly(folder.threads, routeRowThreadKey)
            : folder.threads;
          const departmentLayout = resolveSidebarFolderDepartmentLayout({
            projectKey: folder.group.projectKey,
            folderCollapsed: collapsed,
            flattenDepartmentFolders: forceExpandFolders,
            threads: visibleFolderThreads,
            departments: projectDepartments,
            routeRowThreadKey,
          });
          return {
            group: folder.group,
            collapsed,
            threads: visibleFolderThreads,
            departmentLayout,
            hiddenThreads: collapsed
              ? folder.threads.filter((thread) => threadShellKey(thread) !== routeRowThreadKey)
              : EMPTY_THREADS,
          };
        });
  const orderedThreads = [
    ...pinnedThreads,
    ...(projectFolders === null
      ? activeThreads
      : projectFolders.flatMap((folder) => folder.departmentLayout.visibleThreads)),
    ...visibleWorkingThreads,
    ...visibleSnoozedThreads,
    ...renderedSettledThreads,
  ];
  const sectionByThreadKey = new Map<string, SidebarSection>();
  for (const [list, section] of [
    [pinnedThreads, "pinned"],
    [activeThreads, "active"],
    [workingThreads, "working"],
    [snoozedThreads, "snoozed"],
    [settledThreads, "settled"],
  ] as const) {
    for (const thread of list) sectionByThreadKey.set(threadShellKey(thread), section);
  }
  return {
    ...partition,
    activeThreads,
    floatedUnreadKeys,
    hasFloatedProjectUnreads,
    threads,
    workingShelfEnabled,
    searchableThreads: [
      ...pinnedThreads,
      ...activeThreads,
      ...workingThreads,
      ...snoozedThreads,
      ...settledThreads,
    ],
    settledVisibleCount,
    settledCount,
    olderSettledShelf,
    hiddenSettledCount: Math.max(0, settledCount - visibleSettledThreads.length),
    showMoreSettled: () =>
      setSettledTail((current) => ({
        scopeKey: projectScopeKey,
        count:
          (current.scopeKey === projectScopeKey ? current.count : SETTLED_TAIL_INITIAL_COUNT) +
          SETTLED_TAIL_PAGE_COUNT,
      })),
    settledShelfExpanded,
    toggleSettledShelf: () => setSettledShelfExpanded((value) => !value),
    snoozedShelfExpanded,
    toggleSnoozedShelf: () => setSnoozedShelfExpanded((value) => !value),
    workingShelfExpanded,
    toggleWorkingShelf: () => setWorkingShelfExpanded((value) => !value),
    projectFolders,
    toggleProjectFolder: (group: SidebarProjectSnapshot) => {
      const keys = sidebarFolderExpansionKeys(group);
      setProjectExpanded(keys, !resolveProjectExpanded(projectExpandedById, keys));
    },
    expandProjectFolder: (group: SidebarProjectSnapshot) => {
      const keys = sidebarFolderExpansionKeys(group);
      if (!resolveProjectExpanded(projectExpandedById, keys)) {
        setProjectExpanded(keys, true);
      }
    },
    renderedSettledThreads,
    visibleSnoozedThreads,
    visibleWorkingThreads,
    orderedThreadKeys: orderedThreads.map(threadShellKey),
    threadByKey: new Map(orderedThreads.map((thread) => [threadShellKey(thread), thread] as const)),
    settledThreadKeys: new Set(settledThreads.map(threadShellKey)),
    snoozedThreadKeys: new Set(snoozedThreads.map(threadShellKey)),
    sectionByThreadKey,
    pinnedKeys: pinnedThreads.map(threadShellKey),
    activeKeys: activeThreads.map(threadShellKey),
    pinnedKeysById: new Map(
      threads.map((thread) => [threadShellKey(thread), thread.pinOrderKey ?? null] as const),
    ),
    activeKeysById: new Map(
      threads.map((thread) => [threadShellKey(thread), thread.activeOrderKey ?? null] as const),
    ),
  };
}

function partitionSidebarThreads(input: SidebarThreadPartitionInput) {
  const {
    threads,
    scopedProjectKeys,
    delegatedUnderParent,
    serverConfigs,
    optimisticDrop,
    workingShelfEnabled,
    sortActiveBySend,
  } = input;
  const preciseNow = new Date().toISOString();
  const visible = filterSidebarV2VisibleThreads(threads, scopedProjectKeys, delegatedUnderParent);
  const inboxObservation = inboxReturns.observe(workingShelfEnabled ? threads : null);
  const pinned: EnvironmentThreadShell[] = [];
  const active: EnvironmentThreadShell[] = [];
  const working: EnvironmentThreadShell[] = [];
  const inbox = (thread: EnvironmentThreadShell, manuallyMoved = false) =>
    workingShelfEnabled &&
    (manuallyMoved ? isThreadWorking(thread) : inboxObservation.isWorking(thread))
      ? working
      : active;
  const snoozed: EnvironmentThreadShell[] = [];
  const settled: EnvironmentThreadShell[] = [];
  const { draggableThreadKeys, activeReorderableThreadKeys } = resolveSidebarReorderableThreadKeys({
    threads: visible,
    serverConfigs,
    connectedEnvironmentIds: input.connectedEnvironmentIds,
  });
  for (const thread of visible) {
    const configLoaded = serverConfigs.has(thread.environmentId);
    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    if (optimisticDrop?.key === threadKey) {
      const projected = applySidebarThreadDrop(
        thread,
        optimisticDrop.section,
        optimisticDrop.occurredAt,
        optimisticDrop.assignedKeys.get(threadKey),
      );
      (optimisticDrop.section === "pinned"
        ? pinned
        : optimisticDrop.section === "settled"
          ? settled
          : inbox(projected, true)
      ).push(
        optimisticDrop.clearsSnooze
          ? projected
          : { ...projected, snoozedAt: thread.snoozedAt, snoozedUntil: thread.snoozedUntil },
      );
    } else {
      const section = resolveSidebarThreadSection({
        snoozed: configLoaded && effectiveSnoozed(thread, { now: preciseNow }),
        settled: configLoaded && thread.settledOverride === "settled",
        pinned: thread.pinnedAt != null,
      });
      (section === "snoozed"
        ? snoozed
        : section === "settled"
          ? settled
          : section === "pinned"
            ? pinned
            : inbox(thread)
      ).push(thread);
    }
  }
  // Availability gates dragging only; sorting must stay consistent across clients.
  const sortedPinned = sortPinnedThreadsForSidebar(pinned);
  const sortedActive = sortActiveBySend
    ? sortWorkingThreadsBySend(active)
    : workingShelfEnabled
      ? sortInboxThreadsByReturn(active, inboxObservation.returnedAt)
      : sortThreadsForSidebar(active);
  return {
    pinnedThreads:
      optimisticDrop?.section !== "pinned" || optimisticDrop.order === null
        ? sortedPinned
        : orderItemsByPreferredIds({
            items: sortedPinned,
            preferredIds: optimisticDrop.order,
            getId: (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          }),
    draggableThreadKeys,
    activeReorderableThreadKeys,
    activeThreads:
      optimisticDrop?.section !== "active" || optimisticDrop.order === null
        ? sortedActive
        : orderItemsByPreferredIds({
            items: sortedActive,
            preferredIds: optimisticDrop.order,
            getId: (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          }),
    workingThreads: sortWorkingThreadsBySend(working),
    snoozedThreads: snoozed.toSorted(
      (left, right) =>
        firstValidTimestampMs(left.snoozedUntil ?? null) -
        firstValidTimestampMs(right.snoozedUntil ?? null),
    ),
    settledThreads: sortSettledThreads(settled),
    visibleThreads: visible,
    snoozeNow: preciseNow,
  };
}

/** The sidebar's scope per environment: the scoped projects there, or every project. */
function olderSettledScopes(
  environmentIds: ReadonlyArray<EnvironmentId>,
  scopedProjectKeys: ReadonlySet<string> | null,
): ReadonlyArray<OlderSettledScope> {
  if (scopedProjectKeys === null) {
    return environmentIds.map((environmentId) => ({ environmentId, projectIds: null }));
  }
  return environmentIds.flatMap((environmentId) => {
    const prefix = `${environmentId}:`;
    const projectIds = [...scopedProjectKeys].flatMap((key) =>
      key.startsWith(prefix) ? [ProjectId.make(key.slice(prefix.length))] : [],
    );
    return projectIds.length === 0 ? [] : [{ environmentId, projectIds }];
  });
}

function isOptimisticDropReleased(input: {
  readonly optimisticDrop: SidebarOptimisticDrop;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly pinnedKeys: readonly string[];
  readonly activeKeys: readonly string[];
  readonly now: string;
}): boolean {
  const { optimisticDrop, threads, pinnedKeys, activeKeys, now } = input;
  const canonicalByKey = new Map(
    threads.map((thread) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      thread,
    ]),
  );
  const thread = canonicalByKey.get(optimisticDrop.key);
  if (thread === undefined || thread.archivedAt !== null) {
    return true;
  }
  const canonicalSection = effectiveSnoozed(thread, { now })
    ? "snoozed"
    : thread.settledOverride === "settled"
      ? "settled"
      : thread.pinnedAt != null
        ? "pinned"
        : "active";
  if (
    canonicalSection !== optimisticDrop.sourceSection &&
    canonicalSection !== optimisticDrop.section
  ) {
    return true;
  }
  if (optimisticDrop.order === null) {
    // Settle emits unpin/unsnooze too; hold projected fields and sort times until the whole move completes.
    if (
      canonicalSection === optimisticDrop.section &&
      thread.pinnedAt == null &&
      (!optimisticDrop.clearsSnooze || thread.snoozedUntil == null)
    ) {
      return true;
    }
    return false;
  }
  if (canonicalSection !== optimisticDrop.section) return false;
  if (optimisticDrop.clearsSnooze && thread.snoozedUntil != null) return false;
  const destinationKeys = optimisticDrop.section === "pinned" ? pinnedKeys : activeKeys;
  const canonicalDestination = destinationKeys.flatMap((key) => {
    const canonical = canonicalByKey.get(key);
    return canonical === undefined ? [] : [canonical];
  });
  const keyByThread = new Map(
    canonicalDestination.map((thread) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      (optimisticDrop.section === "pinned" ? thread.pinOrderKey : thread.activeOrderKey) ?? null,
    ]),
  );
  const heldOrder = optimisticDrop.order;
  const heldKeys = new Set(heldOrder);
  const membershipChanged =
    destinationKeys.length !== heldOrder.length ||
    destinationKeys.some((key) => !heldKeys.has(key));
  const foreignKeyLanded = destinationKeys.some((threadKey) => {
    const currentKey = keyByThread.get(threadKey) ?? null;
    if (currentKey === (optimisticDrop.keysAtDrop.get(threadKey) ?? null)) return false;
    return currentKey !== optimisticDrop.assignedKeys.get(threadKey);
  });
  const allAssignmentsLanded = [...optimisticDrop.assignedKeys].every(
    ([threadKey, orderKey]) => keyByThread.get(threadKey) === orderKey,
  );
  return membershipChanged || foreignKeyLanded || allAssignmentsLanded;
}

// Build maps in a hook so the compiler can prove they are frozen and cache them.
function useSidebarLookups() {
  const gt = useGT();
  const projects = useProjects();
  const environments = useEnvironmentIdentities();
  const serverConfigs = useServerConfigs();
  const providerEntriesByEnvironment = useAtomValue(sidebarProviderEntriesAtom);
  const projectGroups = useSidebarProjectGroups();
  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const projectByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project] as const),
  );
  const projectDisplayNameByKey = new Map(
    projectGroups.flatMap((group) =>
      group.memberProjects.map(
        (project) => [`${project.environmentId}:${project.id}`, group.displayName] as const,
      ),
    ),
  );
  const projectGroupByScopeKey = new Map(
    projectGroups.map((project) => [project.projectKey, project] as const),
  );
  const pickableGroups = pickableProjectGroups(projectGroups);
  const pickableProjectScopeKeyByKey = new Map(
    pickableGroups.flatMap((group) =>
      group.memberProjects.map(
        (project) => [`${project.environmentId}:${project.id}`, group.projectKey] as const,
      ),
    ),
  );
  const projectScopeItems = [
    { value: ADD_PROJECT_SCOPE_ITEM_VALUE, label: gt("Add project") },
    { value: "all", label: gt("All projects") },
    ...pickableGroups.map((project) => ({
      value: project.projectKey,
      label: project.displayName,
    })),
  ];
  return {
    projects,
    serverConfigs,
    projectGroups,
    environmentLabelById,
    providerEntriesByEnvironment,
    projectByKey,
    projectDisplayNameByKey,
    projectGroupByScopeKey,
    pickableProjectScopeKeyByKey,
    projectScopeItems,
  };
}

function ProjectScopeRowIcon(props: { isSelected: boolean; children: ReactNode }) {
  return (
    <span className="relative flex shrink-0">
      {props.children}
      {props.isSelected ? (
        <span className="pointer-events-none absolute -right-1 -bottom-1 grid size-3 place-items-center rounded-full bg-primary ring-2 ring-popover">
          <CheckIcon className="size-2 text-primary-foreground" strokeWidth={4} aria-hidden />
        </span>
      ) : null}
    </span>
  );
}

function canOperateThreads(
  threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId">>,
): boolean {
  return threads.every((thread) =>
    readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope),
  );
}

function checkThreadOperations(
  threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId">>,
): boolean {
  if (canOperateThreads(threads)) return true;
  toastManager.add({
    type: "error",
    title: m(msg("Thread action unavailable")),
    description: m(msg("This connection cannot change one or more selected threads.")),
  });
  return false;
}

const SIDEBAR_DRAG_DISTANCE = 6;

// dnd-kit's 20% edge zone at full speed runs the list away while the pointer rests near the bottom.
const SIDEBAR_AUTO_SCROLL: AutoScrollOptions = { threshold: { x: 0, y: 0.05 }, acceleration: 3 };

const SIDEBAR_DRAG_LABEL_HEIGHT = 24;

const threadSearchResultId = (index: number) => `sidebar-thread-search-result-${index}`;

// Continuations that outlive a render read the open thread from the router.
function readRouteThreadKey(router: AnyRouter): string | null {
  const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  const draft =
    target?.kind === "draft"
      ? useComposerDraftStore.getState().getDraftSession(target.draftId)
      : null;
  const ref = resolveActiveThreadRouteRef(target, draft);
  return ref === null ? null : scopedThreadKey(ref);
}

export default function Sidebar({ routeReveal }: { routeReveal: SidebarRouteReveal }) {
  const gt = useGT();
  const messages = useMessages();
  const {
    projects,
    serverConfigs,
    projectGroups,
    environmentLabelById,
    providerEntriesByEnvironment,
    projectByKey,
    projectDisplayNameByKey,
    projectGroupByScopeKey,
    pickableProjectScopeKeyByKey,
    projectScopeItems: lookupProjectScopeItems,
  } = useSidebarLookups();
  const delegatedUnderParent = useDelegatedUnderParent();
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebar();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const confirmThreadDelete = useClientSettings((s) => s.confirmThreadDelete);
  const confirmThreadArchive = useClientSettings((s) => s.confirmThreadArchive);
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const {
    settleThread,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    unpinThread,
    confirmAndUnpinThread,
    setThreadAutoSettle,
    turnThreadIntoProject,
    reorderPinnedThread,
    reorderActiveThread,
    markThreadUnread,
    archiveThread,
    deleteThread,
  } = useThreadActions();
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const regenerateThreadTitle = useOrchestrationCommand(threadEnvironment.regenerateTitle, {
    reportFailure: false,
  });
  const { copyToClipboard: copyPathToClipboard } = useCopyToClipboard<{ path: string }>({
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Failed to copy path"),
          description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
        }),
      );
    },
  });
  const { copyToClipboard: copyBranchToClipboard } = useCopyToClipboard<{ branch: string }>({
    target: {
      target: "branch name",
      unavailableMessage: msg("Clipboard API is unavailable while copying branch name."),
      failureMessage: msg("Failed to copy branch name to the clipboard."),
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Failed to copy branch"),
          description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
        }),
      );
    },
  });
  const { copyToClipboard: copyThreadIdToClipboard } = useCopyToClipboard<{ threadId: ThreadId }>({
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Failed to copy thread ID"),
          description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
        }),
      );
    },
  });
  const boringSidebarEnabled = useClientSettings((settings) => settings.boringSidebarEnabled);
  const folderRowsMultiline = useClientSettings((settings) => settings.boringSidebarMultilineRows);
  const storedRowLayout = useClientSettings((settings) => settings.sidebarRowLayout);
  const newThreadContext = useHandleNewThread();
  // Row callbacks capture only the handler; the rest of the context changes with the route.
  const { handleNewThread } = newThreadContext;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const clearSelection = useThreadSelectionStore((s) => s.clearSelection);
  const setSelectionAnchor = useThreadSelectionStore((s) => s.setAnchor);
  const toggleThreadSelection = useThreadSelectionStore((s) => s.toggleThread);
  const rangeSelectTo = useThreadSelectionStore((s) => s.rangeSelectTo);
  const acknowledgeWoke = useAcknowledgeThreadWoke();
  // A Settings or Usage modal keeps the thread behind it current.
  const routeTarget = useShownThreadRouteTarget().shownTarget;
  const routeDraftThread = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getDraftSession(routeTarget.draftId) : null,
  );
  const routeDraftRedirect = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getPromotedDraftRedirect(routeTarget.draftId) : null,
  );
  const environmentMachineById = useEnvironmentMachines();
  const projectGroupsRef = useRef(projectGroups);
  const persistedProjectScopeKeys = useUiStateStore((store) => store.sidebarProjectScopeKeys);
  const setPersistedProjectScopeKeys = useUiStateStore((store) => store.setSidebarProjectScopeKeys);
  const [projectScopeMenuState, dispatchProjectScopeMenu] = useReducer(
    reduceSidebarProjectScopeMenuState,
    { open: false, query: "" },
  );
  const projectScopeFilter = useComboboxFilter();
  const allProjectSnapshotsReady = useAllEnvironmentProjectSnapshotsReady();
  const allProjectConfigsReady = useAtomValue(environmentProjects.projectConfigsReadyAtom);
  // Safari may click after Ctrl+click opens settings; suppress that selection until the picker reopens.
  const suppressNextScopeChangeRef = useRef(false);
  const highlightedProjectScopeKeyRef = useRef<string | null>(null);
  // Hold dropped rows until server placement is confirmed; block another pickup from replacing the hold.
  const [optimisticDrop, setOptimisticDrop] = useState<SidebarOptimisticDrop | null>(null);
  const threadSearchInputRef = useRef<HTMLInputElement>(null);
  const [threadSearchQuery, setThreadSearchQuery] = useState("");
  const [searchHighlightKey, setSearchHighlightKey] = useState<string | null>(null);
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const queuePendingFileDrop = useSidebarPendingFileDropStore((s) => s.queuePendingFileDrop);
  const clearPendingFileDrop = useSidebarPendingFileDropStore((s) => s.clearPendingFileDrop);
  const [renamingThreadRef, setRenamingThreadRef] = useState<ScopedThreadRef | null>(null);
  const canOperateRenamingThread = useEnvironmentScope(
    renamingThreadRef?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  // Losing operate access cancels the rename without committing the title, so
  // the editor does not return and take focus when access comes back.
  if (renamingThreadRef !== null && !canOperateRenamingThread) setRenamingThreadRef(null);
  const renamingThreadKey =
    renamingThreadRef !== null && canOperateRenamingThread
      ? scopedThreadKey(renamingThreadRef)
      : null;
  const [renamingTitle, setRenamingTitle] = useState("");
  const renamingOriginalTitleRef = useRef("");
  const settlingThreadKeysRef = useRef(new Set<string>());
  const threadListRef = useRef<HTMLUListElement | null>(null);
  const searchResultsListRef = useRef<HTMLUListElement | null>(null);
  const sidebarContentRef = useRef<HTMLDivElement | null>(null);
  const dragLabelOffsetRef = useRef(0);
  const listMotionRef = useRef<ReturnType<typeof createSidebarListMotion> | null>(null);
  const shiftGuardRef = useRef<ReturnType<typeof createSidebarShiftGuard> | null>(null);
  const [dragState, setDragState] = useState<{
    readonly activeKey: string;
    readonly activeSection: SidebarSection;
    readonly occurredAt: string;
    readonly activationY: number | null;
    readonly targetSection: SidebarSection | null;
    readonly contextDrag: boolean;
    readonly unmountedHeights: ReadonlyMap<string, number>;
    readonly frozenFloatUnreadKeys: readonly string[] | null;
  } | null>(null);
  const dragSensorRef = useRef<SidebarPointerSensor | null>(null);
  const contextDragKeyRef = useRef<string | null>(null);
  const dragScrollRef = useRef<{ readonly viewport: Element; readonly top: number } | null>(null);
  const [actionSweep, setActionSweep] = useState<{
    action: SidebarSweepAction;
    keys: ReadonlySet<string>;
  } | null>(null);
  const snoozingThreadKeysRef = useRef(new Set<string>());
  const removeFromSelection = useThreadSelectionStore((s) => s.removeFromSelection);
  const openAddProjectCommandPalette = () => openCommandPalette({ open: "add-project" });
  const routeThreadRef = resolveActiveThreadRouteRef(
    routeTarget,
    routeDraftThread,
    routeDraftRedirect,
  );
  const routeThreadKey = routeThreadRef ? scopedThreadKey(routeThreadRef) : null;

  // A selection made under one scope can hold threads the next scope hides.
  // The viewport outlives the scope and does not anchor, so a new list starts at the top.
  const setProjectScopeKeys = (keys: readonly string[]) => {
    clearSelection();
    setPersistedProjectScopeKeys(keys);
    scrollSidebarToTop(sidebarContentRef.current);
  };
  // A scope whose project is gone reads as all projects once every snapshot has
  // loaded. The stored keys are left alone, so the scope returns with its project.
  // An archived project's scope reads as all projects, matching the menu.
  const scopeGroups = pickableProjectGroups(projectGroups);
  const archivedProjectKeys = new Set(
    projectGroups.filter((project) => project.archived).map((project) => project.projectKey),
  );
  const chosenProjectScopeKeys = resolveSidebarProjectScopeKeys({
    groups: projectGroups,
    keys: persistedProjectScopeKeys,
    settings: projectGroupingSettings,
    canClearMissingScope: allProjectSnapshotsReady && allProjectConfigsReady,
  }).filter((key) => !archivedProjectKeys.has(key));
  const chosenProjectGroups = scopeGroups.filter((project) =>
    chosenProjectScopeKeys.includes(project.projectKey),
  );
  const chosenScopeProjectKeys =
    chosenProjectGroups.length === 0
      ? null
      : new Set(
          chosenProjectGroups.flatMap((project) =>
            project.memberProjectRefs.map(
              (projectRef) => `${projectRef.environmentId}:${projectRef.projectId}`,
            ),
          ),
        );
  const threads = useQuietThreadShells();
  const promotingDraftThreadKeys = usePromotingDraftThreadKeys();
  const listedThreads =
    promotingDraftThreadKeys.length === 0
      ? threads
      : threads.map((thread) =>
          promotingDraftThreadKeys.includes(threadShellKey(thread))
            ? asLaunchingThread(thread)
            : thread,
        );
  const routeRowThreadKey =
    routeThreadRef === null
      ? null
      : scopedThreadKey(resolveListedAncestorThreadRef(routeThreadRef, threads));
  const isSearchingThreads = threadSearchQuery.trim().length > 0;
  // The open draft's first send names its thread in place; a finalized draft reached by
  // navigation resolves through its redirect instead, and still reveals.
  const routeKeyInPlace = routeDraftThread?.promotedTo != null;

  // History, the palette and links can open a thread the scope hides or the list
  // scrolled away; a remount starts at the top, so each mount scrolls to the open
  // thread once. Render decides the widening, so the first frame of the new route
  // already lists the row; the active row's ref callback scrolls to it.
  const { widensScope: revealWidensScope } = resolveSidebarRouteReveal({
    reveal: routeReveal,
    routeKey: routeRowThreadKey,
    rawRouteKey: routeThreadKey,
    routeKeyInPlace,
    isSearching: isSearchingThreads,
    scopedProjectKeys: chosenScopeProjectKeys,
    delegatedUnderParent,
    findThread: (key) => threads.find((candidate) => threadShellKey(candidate) === key),
  });
  const revealTargetThread =
    revealWidensScope && routeRowThreadKey !== null
      ? threads.find((candidate) => threadShellKey(candidate) === routeRowThreadKey)
      : undefined;
  const revealNextScopeKeys = revealWidensScope
    ? (resolveCrossProjectJumpScopeKeys({
        scopedProjectKeys: chosenScopeProjectKeys,
        targetScopedProjectKey:
          revealTargetThread === undefined
            ? null
            : `${revealTargetThread.environmentId}:${revealTargetThread.projectId}`,
        scopeGroups,
      }) ?? [])
    : null;
  const revealTargetProjectGroup =
    revealNextScopeKeys !== null && revealNextScopeKeys.length === 1
      ? (scopeGroups.find((project) => project.projectKey === revealNextScopeKeys[0]) ?? null)
      : null;
  const revealNextScopeKey = revealNextScopeKeys === null ? null : revealNextScopeKeys.join("\n");
  const projectScopeKeys = revealNextScopeKeys ?? chosenProjectScopeKeys;
  const projectScopeKey = projectScopeKeys.length === 0 ? null : projectScopeKeys.join("\n");
  const singleScopedProjectKey =
    projectScopeKeys.length === 1 ? (projectScopeKeys[0] ?? null) : null;
  const handleFilterProjectScope = useStableCallback((scopeKey: string | null) => {
    setProjectScopeKeys(scopeKey === null ? [] : [scopeKey]);
  });
  const toggleProjectScopeKey = (key: string) =>
    setProjectScopeKeys(
      projectScopeKeys.includes(key)
        ? projectScopeKeys.filter((candidate) => candidate !== key)
        : [...projectScopeKeys, key],
    );
  // The switched scope outlives the reveal, so it is written back to the persisted
  // scope. Route changes arrive from history, links and the palette, and only this
  // component holds the project groups that decide the target scope, so no single
  // navigation handler can make the write.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes a route reveal's switched project scope back to the persisted sidebar scope and clears selection
  useEffect(() => {
    if (revealNextScopeKey === null) return;
    const nextKeys = revealNextScopeKey.length === 0 ? [] : revealNextScopeKey.split("\n");
    clearSelection();
    setPersistedProjectScopeKeys(nextKeys);
    if (nextKeys.length === 1 && nextKeys[0]) {
      sidebarDepartmentFilterStore.getState().clearProjectFilter(nextKeys[0]);
    }
  }, [clearSelection, revealNextScopeKey, setPersistedProjectScopeKeys]);
  const revealActiveRow = useActiveRowReveal(
    routeReveal,
    routeRowThreadKey,
    routeKeyInPlace,
    routeThreadKey,
  );
  const [departingThreadKey, setDepartingThreadKey] = useState<string | null>(null);
  const [avatarPickerTarget, setAvatarPickerTarget] = useState<CharacterAvatarPickerTarget | null>(
    null,
  );
  const projectDepartments = useProjectDepartments();
  const [departmentWizardGroup, setDepartmentWizardGroup] = useState<SidebarProjectSnapshot | null>(
    null,
  );
  const [emptyDepartmentTarget, setEmptyDepartmentTarget] = useState<{
    readonly group: SidebarProjectSnapshot;
    readonly initialName: string;
  } | null>(null);
  const [launchingDepartment, setLaunchingDepartment] = useState(false);
  const [workflowBoardTarget, setWorkflowBoardTarget] = useState<SidebarWorkflowBoardTarget | null>(
    null,
  );
  const [renamingDepartment, setRenamingDepartment] = useState<{
    readonly id: string;
    readonly name: string;
  } | null>(null);
  const roomsRoster = useRoomsRosterSnapshot();
  const characterOverrides = useThreadCharacterOverrides();
  const hiddenThreadKeys = useHiddenThreadKeys();
  const sidebarCharacterHints = useSidebarCharacterHints({
    rooms: roomsRoster,
    overrides: characterOverrides,
    projects,
    projectGroupingSettings,
    primaryEnvironmentId,
    connectedEnvironmentIds,
    listedThreads,
  });
  if (departingThreadKey !== null && departingThreadKey !== routeThreadKey) {
    setDepartingThreadKey(null);
  }
  const departRouteThread = (threadKey: string) => setDepartingThreadKey(threadKey);
  const stayOnRouteThread = (threadKey: string) =>
    setDepartingThreadKey((current) => (current === threadKey ? null : current));
  const showProjectEnvironments = projectGroupsSpanEnvironments(projectGroups);
  const rowLayout = resolveSidebarRowLayout(storedRowLayout);
  // Pinning from a row keeps rows in place while the menu is open.
  const projectScopeItems = useOrderWhileOpen(
    lookupProjectScopeItems,
    (item) => item.value,
    projectScopeMenuState.open,
  );
  const selectedProjectScopeItem =
    projectScopeKeys.length > 1
      ? null
      : (projectScopeItems.find((item) => item.value === (projectScopeKeys[0] ?? "all")) ??
        projectScopeItems.find((item) => item.value === "all")!);
  const filteredProjectScopeItems = filterSidebarProjectScopeItems({
    items: projectScopeItems,
    query: projectScopeMenuState.query,
    matches: (item, query) =>
      projectScopeFilter.contains(item, query, (candidate) => candidate.label),
  });
  const scopedProjectGroups =
    revealNextScopeKeys !== null
      ? revealTargetProjectGroup !== null
        ? [revealTargetProjectGroup]
        : []
      : chosenProjectGroups;
  const scopedProjectRefs = scopedProjectGroups.flatMap((project) => project.memberProjectRefs);
  const scopedProjectKeys =
    revealNextScopeKeys !== null
      ? revealTargetProjectGroup !== null
        ? new Set(
            revealTargetProjectGroup.memberProjectRefs.map(
              (projectRef) => `${projectRef.environmentId}:${projectRef.projectId}`,
            ),
          )
        : null
      : chosenScopeProjectKeys;
  const threadSearch = useThreadSearch(
    connectedEnvironmentIds,
    threadSearchQuery,
    scopedProjectGroups.length === 0
      ? {}
      : { projectIds: scopedProjectRefs.map((projectRef) => projectRef.projectId) },
  );
  const routeDraftIdForRows = routeTarget?.kind === "draft" ? routeTarget.draftId : null;
  const draftTerminalLabels = useDraftTerminalLabels();

  const openProjectSettings = useStableCallback(
    (projectGroup: SidebarProjectSnapshot, projectRef?: ScopedProjectRef) => {
      if (isMobile) {
        setOpenMobile(false);
      }
      void router.navigate({
        to: "/projects/$projectKey",
        params: {
          projectKey: getSidebarProjectSettingsKey(
            projectGroup,
            projectGroupingSettings,
            projects,
            projectRef,
          ),
        },
      });
    },
  );
  const {
    canPinProjectGroup: canPinProject,
    setProjectGroupPinned,
    toggleProjectGroupPin,
    archiveProjectGroup,
  } = useProjectPin();
  const handleProjectSettings = useStableCallback(
    (
      event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLInputElement>,
      projectGroup: SidebarProjectSnapshot,
    ) => {
      event.preventDefault();
      event.stopPropagation();
      suppressNextScopeChangeRef.current = true;
      dispatchProjectScopeMenu({ type: "project-settings-opened" });
      openProjectSettings(projectGroup);
    },
  );
  const startThreadInProjectFolder = useStableCallback((group: SidebarProjectSnapshot) => {
    if (isMobile) setOpenMobile(false);
    void handleNewThread(scopeProjectRef(group.environmentId, group.id));
  });
  const startThreadInDepartment = useStableCallback(
    (group: SidebarProjectSnapshot, departmentId: string) => {
      if (isMobile) setOpenMobile(false);
      void handleNewThread(scopeProjectRef(group.environmentId, group.id)).then(async (created) => {
        if (!created) return;
        const createdKey = scopedThreadKey(scopeThreadRef(group.environmentId, created.threadId));
        const result = await assignThreadToProjectDepartment(
          group.projectKey,
          createdKey,
          departmentId,
        );
        if (!result.ok) toastManager.add({ type: "error", title: result.error });
      });
    },
  );
  const openDepartmentRoom = useStableCallback((roomId: string) => {
    if (isMobile) setOpenMobile(false);
    triggerRoomsEntrance("navigation");
    void router.navigate({ to: "/rooms", search: { room: roomId } });
  });
  const saveDepartmentName = useStableCallback(async () => {
    const department = renamingDepartment;
    if (!department?.name.trim()) return;
    const result = await renameProjectDepartment(department.id, department.name);
    if (!result.ok) {
      toastManager.add({ type: "error", title: result.error });
      return;
    }
    setRenamingDepartment((current) => (current === department ? null : current));
  });
  const toggleDepartment = useStableCallback(async (departmentId: string) => {
    const result = await toggleProjectDepartmentCollapsed(departmentId);
    if (!result.ok) toastManager.add({ type: "error", title: result.error });
  });
  const handleDepartmentContextMenu = useStableCallback(
    (department: ProjectDepartment, position: { x: number; y: number }) => {
      const api = readLocalApi();
      if (!api) return;
      void (async () => {
        const rawRoomId = department.roomId?.trim() || null;
        const roomId =
          rawRoomId && roomsRoster.some((room) => room.id === rawRoomId) ? rawRoomId : null;
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            [
              { id: "workflow-board", label: gt("View workflow board"), icon: "git-branch" },
              ...(roomId
                ? [{ id: "open-room", label: gt("Open group chat"), icon: "message-square" }]
                : []),
              {
                id: "hire-specialist",
                label: gt("Hire specialist from template"),
                icon: "user-plus",
              },
              { id: "rename", label: gt("Rename department"), icon: "pencil" },
              {
                id: "delete",
                label: gt("Delete department"),
                icon: "trash",
                destructive: true,
                separatorBefore: true,
              },
            ],
            position,
            "mouse",
          ),
        );
        if (clicked._tag === "Failure" || clicked.value === null) return;
        switch (clicked.value) {
          case "workflow-board": {
            const targetGroup = projectGroupByScopeKey.get(department.projectKey) ?? null;
            setWorkflowBoardTarget({
              scope: "department",
              projectGroup: targetGroup,
              departmentId: department.id,
            });
            return;
          }
          case "open-room":
            if (roomId) openDepartmentRoom(roomId);
            return;
          case "hire-specialist": {
            const targetGroup = projectGroupByScopeKey.get(department.projectKey);
            if (isMobile) setOpenMobile(false);
            openSpecialistTemplateDialog({
              environmentId: targetGroup?.environmentId,
              projectId: targetGroup?.id,
              projectKey: department.projectKey,
              departmentId: department.id,
            });
            return;
          }
          case "rename":
            setRenamingDepartment({ id: department.id, name: department.name });
            return;
          case "delete": {
            const confirmed = await settlePromise(() =>
              api.dialogs.confirm(
                gt('Delete department "{name}"? Threads inside will remain in the project.', {
                  name: department.name,
                }),
                { variant: "destructive" },
              ),
            );
            if (confirmed._tag === "Success" && confirmed.value) {
              const result = await deleteProjectDepartment(department.id);
              if (!result.ok) {
                toastManager.add({ type: "error", title: result.error });
                return;
              }
              sidebarDepartmentFilterStore
                .getState()
                .clearDeletedDepartmentFilter(department.projectKey, department.id);
            }
            return;
          }
        }
      })();
    },
  );
  const handleProjectFolderContextMenu = useStableCallback(
    (
      group: SidebarProjectSnapshot,
      position: { x: number; y: number },
      source: ContextMenuSource,
    ) => {
      const api = readLocalApi();
      if (!api) return;
      void (async () => {
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            [
              { id: "new-thread", label: gt("New thread") },
              { id: "workflow-board", label: gt("View / edit workflow"), icon: "git-branch" },
              {
                id: "hire-specialist",
                label: gt("Hire specialist from template"),
                icon: "user-plus",
              },
              { id: "new-department", label: gt("New department / squad"), icon: "users" },
              {
                id: "new-empty-department",
                label: gt("New empty department"),
                icon: "folder-plus",
              },
              { id: "copy-path", label: gt("Copy path") },
              ...(canPinProject(group)
                ? [
                    group.pinned
                      ? { id: "unpin", label: gt("Unpin project"), icon: "pin-off" }
                      : { id: "pin", label: gt("Pin project"), icon: "pin" },
                    { id: "archive", label: gt("Archive project"), icon: "archive" },
                  ]
                : []),
              ...(!group.isScratch
                ? [{ id: "project-rules", label: gt("Project rules"), icon: "file-text" }]
                : []),
              { id: "project-settings", label: gt("Project settings"), icon: "settings" },
            ],
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure") return;
        switch (clicked.value) {
          case "new-thread":
            startThreadInProjectFolder(group);
            return;
          case "workflow-board":
            setWorkflowBoardTarget({
              scope: "project",
              projectGroup: group,
              departmentId: null,
            });
            return;
          case "hire-specialist":
            if (isMobile) setOpenMobile(false);
            openSpecialistTemplateDialog({
              environmentId: group.environmentId,
              projectId: group.id,
              projectKey: group.projectKey,
            });
            return;
          case "new-department":
            setDepartmentWizardGroup(group);
            return;
          case "new-empty-department":
            setEmptyDepartmentTarget({ group, initialName: "" });
            return;
          case "copy-path":
            copyPathToClipboard(group.workspaceRoot, { path: group.workspaceRoot });
            return;
          case "pin":
          case "unpin":
            setProjectGroupPinned(group, clicked.value === "pin");
            return;
          case "archive":
            void archiveProjectGroup(group);
            return;
          case "project-rules":
            if (isMobile) setOpenMobile(false);
            void router.navigate({
              to: "/settings/rules",
              search: {
                environmentId: group.environmentId,
                projectId: group.id,
                file: "AGENTS.md",
              },
            });
            return;
          case "project-settings":
            openProjectSettings(group);
            return;
        }
      })();
    },
  );

  const muteAgentTriggeredCompletions = useClientSettings(
    (settings) => settings.muteAgentTriggeredCompletions,
  );
  const departmentFilterScopeKey =
    scopedProjectGroups.length === 1 ? (scopedProjectGroups[0]?.projectKey ?? null) : null;
  const { filter: requestedDepartmentFilter, setFilter: setDepartmentFilter } =
    useSidebarDepartmentFilter(departmentFilterScopeKey);
  const existingRoomIds = new Set(roomsRoster.map((room) => room.id));
  const departmentFilterInput = {
    scopedProjectGroups,
    departments: projectDepartments,
    threads: listedThreads,
    delegatedUnderParent,
    requestedFilter: requestedDepartmentFilter,
    existingRoomIds,
    hiddenThreadKeys,
    muteAgentTriggeredCompletions,
  };
  const departmentFilterModel = deriveSidebarDepartmentFilterModel({
    ...departmentFilterInput,
    localLastVisitedAtById: {},
  });
  const flattenDepartmentFolders = shouldFlattenDepartmentFolders(
    departmentFilterModel.activeFilter,
  );
  const departmentFilteredThreads = filterThreadsBySidebarDepartment({
    threads: listedThreads,
    projectKey: departmentFilterModel.projectKey,
    filter: departmentFilterModel.activeFilter,
    departments: projectDepartments,
  });

  const [statusFilter, setStatusFilter] = useState<SidebarStatusFilter>("all");
  const { markThreadRead, markThreadsRead } = useMarkThreadRead();
  const dingSnapshot = useThreadDingSnapshot();
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const optimisticReadByKey = useSyncExternalStore(
    subscribeOptimisticCompletedReads,
    getOptimisticCompletedReadsSnapshot,
    getOptimisticCompletedReadsSnapshot,
  );
  const handleMarkRowRead = useStableCallback(
    (
      threadRef: ScopedThreadRef,
      completedAt: string,
      serverLastVisitedAt: string | null | undefined,
    ) => {
      markThreadRead({
        key: scopedThreadKey(threadRef),
        threadRef,
        completedAt,
        serverLastVisitedAt,
      });
    },
  );
  const {
    workingShelfEnabled,
    pinnedThreads,
    draggableThreadKeys,
    activeReorderableThreadKeys,
    activeThreads,
    floatedUnreadKeys,
    hasFloatedProjectUnreads,
    workingThreads,
    snoozedThreads,
    settledThreads,
    snoozeNow,
    searchableThreads,
    settledVisibleCount,
    settledCount,
    olderSettledShelf,
    hiddenSettledCount,
    showMoreSettled,
    settledShelfExpanded,
    toggleSettledShelf,
    snoozedShelfExpanded,
    toggleSnoozedShelf,
    workingShelfExpanded,
    toggleWorkingShelf,
    projectFolders,
    toggleProjectFolder,
    expandProjectFolder,
    renderedSettledThreads,
    visibleSnoozedThreads,
    visibleWorkingThreads,
    orderedThreadKeys,
    threadByKey,
    settledThreadKeys,
    snoozedThreadKeys,
    sectionByThreadKey,
    pinnedKeys,
    activeKeys,
    pinnedKeysById,
    activeKeysById,
  } = useSidebarThreads({
    projectScopeKey,
    scopedProjectKeys,
    serverConfigs,
    connectedEnvironmentIds,
    optimisticDrop,
    threads: departmentFilteredThreads,
    delegatedUnderParent,
    routeRowThreadKey,
    departingThreadKey,
    folderGroups: boringSidebarEnabled
      ? scopedProjectGroups.length === 0
        ? // An archived project keeps a folder for its active threads, below the rest.
          [...scopeGroups, ...projectGroups.filter((project) => project.archived)]
        : scopedProjectGroups
      : null,
    projectDepartments,
    forceExpandFolders: flattenDepartmentFolders,
    excludeUnloadedSettledThreads: flattenDepartmentFolders,
    floatUnreadFirst: singleScopedProjectKey !== null,
    frozenFloatUnreadKeys: dragState?.frozenFloatUnreadKeys ?? null,
    localLastVisitedAtById,
    optimisticReadByKey,
    dingedAtByThreadKey: dingSnapshot.dingedAtByThreadKey,
    muteAgentTriggeredCompletions,
    keepEmptyFolders: (group) =>
      scopedProjectGroups.length > 0 || (group.pinned && !group.archived),
  });

  const statusFilterModel = deriveSidebarStatusFilterModel({
    threads: departmentFilteredThreads,
    allThreads: listedThreads,
    scopedProjectKeys,
    delegatedUnderParent,
    localLastVisitedAtById,
    optimisticReadByKey,
    dingedAtByThreadKey: dingSnapshot.dingedAtByThreadKey,
    lastDingedThreadKey: dingSnapshot.lastDingedThreadKey,
    activeThreadKey: routeRowThreadKey,
    muteAgentTriggeredCompletions,
  });
  const activeFilteredThreads =
    statusFilter === "unread"
      ? statusFilterModel.unreadThreads
      : statusFilter === "running"
        ? statusFilterModel.runningThreads
        : statusFilter === "recent"
          ? statusFilterModel.recentCompletedThreads
          : null;
  const visibleThreadByKey =
    activeFilteredThreads === null
      ? threadByKey
      : new Map([
          ...threadByKey,
          ...activeFilteredThreads.map((thread) => [threadShellKey(thread), thread] as const),
        ]);
  const activeOrderLocked = workingShelfEnabled || hasFloatedProjectUnreads;
  const handleMarkAllUnreadRead = useStableCallback(() => {
    markThreadsRead(
      statusFilterModel.unreadThreads.flatMap((thread) =>
        thread.latestRun?.completedAt
          ? [
              {
                key: scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
                threadRef: scopeThreadRef(thread.environmentId, thread.id),
                completedAt: thread.latestRun.completedAt,
                serverLastVisitedAt: thread.lastVisitedAt,
              },
            ]
          : [],
      ),
    );
  });

  // Ranked across environments as the palette ranks them, so one
  // environment's list does not sit above another's better matches; rows
  // already shown keep their places while slower environments answer.
  const threadByMatchKey =
    threadSearch.matches.length === 0
      ? null
      : new Map(
          searchableThreads.map((thread) => [
            threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
            thread,
          ]),
        );
  const rankedServerMatches =
    threadByMatchKey === null
      ? []
      : rankMessageMatches(
          threadSearch.matches,
          (match) => {
            const thread = threadByMatchKey.get(threadSearchMatchKey(match));
            return thread ? threadSearchSubject(thread, null) : undefined;
          },
          foldSearchQuery(threadSearchQuery),
          // oxlint-disable-next-line react/purity -- Recency ranking samples the clock when the search matches change; the compiler recomputes it only then.
          Date.now(),
          // A list filter, as on mobile: a pick would move rows unexplained.
          { picks: false },
        );
  const serverMatchByKey = new Map(
    rankedServerMatches.map((match) => [threadSearchMatchKey(match), match] as const),
  );
  const [shownMessageOrder, setShownMessageOrder] = useState<ShownOrder | null>(null);
  const messageOrder = nextShownOrder(
    shownMessageOrder,
    threadSearch.query,
    [...serverMatchByKey.keys()],
    Number.POSITIVE_INFINITY,
  );
  if (messageOrder !== shownMessageOrder) setShownMessageOrder(messageOrder);
  const { titleMatches: threadTitleResults, contentMatches: threadContentResults } =
    searchSidebarThreads(searchableThreads, threadSearchQuery, new Set(messageOrder.keys));
  const threadSearchResults = [...threadTitleResults, ...threadContentResults];
  // Only rows listed for their messages show one, and open find on it.
  const threadSearchMatchByKey = new Map(
    threadContentResults.flatMap((thread) => {
      const key = threadSearchMatchKey({
        environmentId: thread.environmentId,
        threadId: thread.id,
      });
      const match = serverMatchByKey.get(key);
      return match ? [[key, match] as const] : [];
    }),
  );
  const threadSearchResultKeys = threadSearchResults.map((thread) =>
    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
  );

  // The highlight follows its thread, so rows that arrive late do not move
  // it under Enter; a new query starts at the top.
  const activeSearchResultIndex = Math.max(
    0,
    searchHighlightKey === null ? 0 : threadSearchResultKeys.indexOf(searchHighlightKey),
  );
  const setActiveSearchResultIndex = (index: number | ((index: number) => number)) =>
    setSearchHighlightKey(
      threadSearchResultKeys[
        typeof index === "function" ? index(activeSearchResultIndex) : index
      ] ?? null,
    );
  const moveSearchHighlight = (step: 1 | -1) => {
    const count = threadSearchResults.length;
    setActiveSearchResultIndex((activeSearchResultIndex + step + count) % count);
  };

  const orderedThreadKeysRef = useRef(orderedThreadKeys);
  // Read changing maps/sets through refs so streamed events preserve row callbacks.
  const threadByKeyRef = useRef(threadByKey);
  const settledThreadKeysRef = useRef(settledThreadKeys);
  const snoozedThreadKeysRef = useRef(snoozedThreadKeys);

  const departmentOwnerByThreadKey =
    departmentFilterModel.activeFilter.kind === "all" || departmentFilterModel.projectKey === null
      ? null
      : buildDepartmentThreadKeyMap(projectDepartments, departmentFilterModel.projectKey);
  const matchesDraftDepartmentFilter =
    departmentOwnerByThreadKey === null
      ? undefined
      : (session: DraftSessionState) =>
          threadMatchesSidebarDepartmentFilter({
            threadKey: scopedThreadKey(scopeThreadRef(session.environmentId, session.threadId)),
            filter: departmentFilterModel.activeFilter,
            ownerDepartmentByThreadKey: departmentOwnerByThreadKey,
          });
  const pendingKeyOwners = usePendingKeyOwners();
  const visibleDraftSessionCount = useComposerDraftStore((store) => {
    let count = 0;
    for (const [draftKey, session] of Object.entries(store.draftThreadsByThreadKey)) {
      if (session.promotedTo != null) {
        continue;
      }
      if (
        !sidebarDraftHasContent(
          session,
          store.draftsByThreadKey[draftKey],
          draftTerminalLabels,
          pendingKeyOwners.has(draftKey),
        )
      ) {
        continue;
      }
      if (
        scopedProjectKeys !== null &&
        !scopedProjectKeys.has(`${session.environmentId}:${session.projectId}`)
      ) {
        continue;
      }
      if (matchesDraftDepartmentFilter && !matchesDraftDepartmentFilter(session)) {
        continue;
      }
      count += 1;
    }
    return count;
  });
  const { draftIds, routeDraftComposer } = useSidebarDrafts(
    scopedProjectKeys,
    routeDraftIdForRows,
    draftTerminalLabels,
    matchesDraftDepartmentFilter,
  );
  // Draft rows sit above the threads, so jumps and traversal reach them first.
  // Search and status filters hide them, so they drop out while active.
  const listedDraftIds =
    isSearchingThreads || activeFilteredThreads !== null ? EMPTY_DRAFT_IDS : draftIds;
  const draftIdByRowKey = new Map<string, DraftId>(listedDraftIds.map((id) => [`draft:${id}`, id]));
  const visibleOrderedThreadKeys =
    activeFilteredThreads !== null ? activeFilteredThreads.map(threadShellKey) : orderedThreadKeys;
  const orderedRowKeys = [...draftIdByRowKey.keys(), ...visibleOrderedThreadKeys];
  const routeDraftRowKey = `draft:${routeDraftIdForRows}`;
  const routeRowKey = draftIdByRowKey.has(routeDraftRowKey) ? routeDraftRowKey : routeRowThreadKey;

  const jumpLabelByKey = (() => {
    const mapping = new Map<string, string>();
    for (const [index, rowKey] of orderedRowKeys.entries()) {
      const jumpCommand = threadJumpCommandForIndex(index);
      if (!jumpCommand) break;
      const label = shortcutLabelForCommand(keybindings, jumpCommand);
      if (label) mapping.set(rowKey, label);
    }
    return mapping;
  })();

  const navigateToThread = (threadRef: ScopedThreadRef) => {
    clearThreadDing(scopedThreadKey(threadRef));
    if (useThreadSelectionStore.getState().selectedThreadKeys.size > 0) {
      clearSelection();
    }
    setSelectionAnchor(scopedThreadKey(threadRef));
    if (isMobile) {
      setOpenMobile(false);
    }
    return router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };
  const handleJumpToLatestDing = useStableCallback((target: SidebarJumpTarget) => {
    clearThreadDing(target.key);
    const nextScopeKeys = resolveCrossProjectJumpScopeKeys({
      scopedProjectKeys,
      targetScopedProjectKey: `${target.threadRef.environmentId}:${target.projectId}`,
      scopeGroups,
    });
    if (nextScopeKeys !== null) {
      setProjectScopeKeys(nextScopeKeys);
      if (nextScopeKeys.length === 1 && nextScopeKeys[0]) {
        sidebarDepartmentFilterStore.getState().clearProjectFilter(nextScopeKeys[0]);
      }
    } else if (departmentFilterModel.activeFilter.kind !== "all") {
      setDepartmentFilter(SIDEBAR_DEPARTMENT_FILTER_ALL);
    }
    if (statusFilter !== "all") {
      setStatusFilter("all");
    }
    void navigateToThread(target.threadRef);
  });

  const handleSelectRecentOverviewThread = useStableCallback(
    (item: RecentCompletedOverviewItem) => {
      clearThreadDing(item.threadKey);
      const nextScopeKeys = resolveCrossProjectJumpScopeKeys({
        scopedProjectKeys,
        targetScopedProjectKey: `${item.threadRef.environmentId}:${item.projectId}`,
        scopeGroups,
      });
      if (nextScopeKeys !== null) {
        setProjectScopeKeys(nextScopeKeys);
        if (nextScopeKeys.length === 1 && nextScopeKeys[0]) {
          sidebarDepartmentFilterStore.getState().clearProjectFilter(nextScopeKeys[0]);
        }
      } else if (departmentFilterModel.activeFilter.kind !== "all") {
        setDepartmentFilter(SIDEBAR_DEPARTMENT_FILTER_ALL);
      }
      if (statusFilter === "unread" || statusFilter === "running") {
        setStatusFilter("all");
      }
      void navigateToThread(item.threadRef);
    },
  );

  const handleThreadFileDrop = async (threadRef: ScopedThreadRef, files: File[]) => {
    const dropId = queuePendingFileDrop({ threadRef, files });
    const landedBefore =
      router.buildLocation({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(threadRef),
      }).pathname === router.state.location.pathname;
    if (landedBefore) return;

    try {
      await navigateToThread(threadRef);
      const landed =
        router.buildLocation({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        }).pathname === router.state.location.pathname;
      if (!landed) clearPendingFileDrop(dropId);
    } catch {
      clearPendingFileDrop(dropId);
    }
  };

  const navigateToDraft = (draftId: DraftId) => {
    clearSelection();
    if (isMobile) {
      setOpenMobile(false);
    }
    void router.navigate({ to: "/draft/$draftId", params: { draftId } });
  };

  const clearThreadSearch = () => {
    setThreadSearchQuery("");
    setSearchHighlightKey(null);
  };
  const selectThreadSearchResult = (thread: EnvironmentThreadShell) => {
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    // A row listed for a message match opens find on it, as the palette does.
    const match = threadSearchMatchByKey.get(
      threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
    );
    const query = threadSearch.query;
    clearThreadSearch();
    navigateToThread(ref);
    if (match) openThreadFindOnQuery(scopedThreadKey(ref), findForMessageMatch(match, query));
  };
  const handleThreadSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape" && isSearchingThreads) {
      event.preventDefault();
      event.stopPropagation();
      clearThreadSearch();
      return;
    }
    if (threadSearchResults.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveSearchHighlight(1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveSearchHighlight(-1);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const result = threadSearchResults[activeSearchResultIndex];
      if (result) selectThreadSearchResult(result);
    }
  };

  // The ref write stops the compiler memoizing this, and every row receives it.
  const startThreadRename = useStableCallback((threadRef: ScopedThreadRef, title: string) => {
    if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
    setRenamingThreadRef(threadRef);
    setRenamingTitle(title);
    renamingOriginalTitleRef.current = title;
  });
  const cancelThreadRename = () => setRenamingThreadRef(null);
  const commitThreadRename = (threadRef: ScopedThreadRef, title: string) => {
    const originalTitle = renamingOriginalTitleRef.current;
    void (async () => {
      if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
      const trimmed = title.trim();
      setRenamingThreadRef(null);
      if (trimmed.length === 0) {
        toastManager.add({ type: "warning", title: gt("Thread title cannot be empty") });
        return;
      }
      if (trimmed === originalTitle) return;
      const result = await updateThreadMetadata({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, title: trimmed },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to rename thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
    })();
  };

  const readOpensPullRequestsInRightPanel = useStableCallback(() => routeThreadRef !== null);
  const handleThreadClick = (event: ReactMouseEvent, threadRef: ScopedThreadRef) => {
    if (isSidebarNestedLinkClick(event.target)) return;
    const isMac = isMacPlatform(navigator.platform);
    const isModClick = isMac ? event.metaKey : event.ctrlKey;
    const threadKey = scopedThreadKey(threadRef);
    if (isModClick) {
      event.preventDefault();
      toggleThreadSelection(threadKey);
      return;
    }
    if (event.shiftKey) {
      event.preventDefault();
      rangeSelectTo(threadKey, orderedThreadKeysRef.current);
      return;
    }
    // macOS keeps counting quick clicks across rows, so only the open row's trailing click is a double-click.
    if (isTrailingDoubleClick(event.detail) && routeThreadKey === threadKey) {
      return;
    }
    navigateToThread(threadRef);
  };
  const handleThreadClickStable = useStableCallback(handleThreadClick);

  // Snapshot navigation before partition mutation; background parks use a null plan.
  const planForwardNavigation = (
    threadKey: string,
    coParkingKeys?: ReadonlySet<string>,
    wrap = true,
  ): (() => void) | null => {
    if (readRouteThreadKey(router) !== threadKey) return null;
    const shell = threadByKeyRef.current.get(threadKey);
    const orderedKeys = orderedThreadKeysRef.current;
    const settledKeys = settledThreadKeysRef.current;
    const snoozedKeys = snoozedThreadKeysRef.current;
    const currentIndex = orderedKeys.indexOf(threadKey);
    const nextCardKey =
      currentIndex === -1
        ? null
        : ([
            ...orderedKeys.slice(currentIndex + 1),
            ...(wrap ? orderedKeys.slice(0, currentIndex) : []),
          ].find(
            (key) => !settledKeys.has(key) && !snoozedKeys.has(key) && !coParkingKeys?.has(key),
          ) ?? null);
    const nextThread = nextCardKey ? threadByKeyRef.current.get(nextCardKey) : null;
    return nextThread
      ? () => navigateToThread(scopeThreadRef(nextThread.environmentId, nextThread.id))
      : shell
        ? () => void handleNewThread(scopeProjectRef(shell.environmentId, shell.projectId))
        : () => void router.navigate({ to: "/" });
  };

  const attemptSettle = (
    threadRef: ScopedThreadRef,
    opts: { coSettlingKeys?: ReadonlySet<string> } = {},
  ) => {
    void (async () => {
      const threadKey = scopedThreadKey(threadRef);
      if (settlingThreadKeysRef.current.has(threadKey)) return;
      settlingThreadKeysRef.current.add(threadKey);
      const navigateAfterSettle = planForwardNavigation(threadKey, opts.coSettlingKeys);
      if (navigateAfterSettle) departRouteThread(threadKey);
      const result = await settleThread(threadRef);
      settlingThreadKeysRef.current.delete(threadKey);
      if (result._tag === "Failure") {
        stayOnRouteThread(threadKey);
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt("Failed to settle thread"),
              description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
            }),
          );
        }
        return;
      }
      if (
        shouldNavigateAfterThreadPark({
          threadKey,
          currentThreadKey: readRouteThreadKey(router),
          action: "settle",
          now: new Date().toISOString(),
          thread: readThreadShell(threadRef),
        })
      ) {
        navigateAfterSettle?.();
      } else {
        stayOnRouteThread(threadKey);
      }
    })();
  };
  const attemptSettleStable = useStableCallback(attemptSettle);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this sidebar's settle handler in the module-level settleAndAdvance registry
  useEffect(() => registerSettleAndAdvance(attemptSettleStable), [attemptSettleStable]);
  // Send-and-next stops at the end of the list (new thread) instead of wrapping to the top.
  const planNextThreadStable = useStableCallback(
    (threadRef: ScopedThreadRef) =>
      planForwardNavigation(scopedThreadKey(threadRef), undefined, false) ?? (() => {}),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this sidebar's list order in the module-level advanceToNextThread registry
  useEffect(() => registerAdvanceToNextThread(planNextThreadStable), [planNextThreadStable]);
  const settleThreads = (threadKeys: readonly string[]) => {
    const coSettlingKeys = new Set(threadKeys);
    for (const threadKey of threadKeys) {
      const thread = threadByKeyRef.current.get(threadKey);
      if (!thread || thread.settledOverride === "settled") continue;
      attemptSettle(scopeThreadRef(thread.environmentId, thread.id), { coSettlingKeys });
    }
  };
  const attemptUnsettle = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await unsettleThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to un-settle thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
    })();
  };
  const attemptUnsnooze = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await unsnoozeThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to wake thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
    })();
  };
  const restrictBelowPins: Modifier = (args) =>
    restrictBelowSidebarLabel(args, dragLabelOffsetRef.current);
  const dndModifiers = [
    restrictToVerticalAxis,
    restrictBelowPins,
    restrictToFirstScrollableAncestor,
  ];
  const attachListMotionRef = (node: HTMLUListElement) => {
    threadListRef.current = node;
    const motion = createSidebarListMotion(node);
    listMotionRef.current = motion;
    const shiftGuard = createSidebarShiftGuard(node, false);
    shiftGuardRef.current = shiftGuard;
    return () => {
      // Search replaces this list while the Sidebar stays mounted, and a drag
      // whose rows are gone can never drop. The compiler memoizes this callback
      // with no deps (it reads only refs), so the cleanup runs only on unmount.
      dragSensorRef.current?.cancel();
      motion.dispose();
      shiftGuard.dispose();
      if (listMotionRef.current === motion) listMotionRef.current = null;
      if (shiftGuardRef.current === shiftGuard) shiftGuardRef.current = null;
      if (threadListRef.current === node) threadListRef.current = null;
    };
  };

  const attachTreeRef = (node: HTMLUListElement) => {
    const detachMotion = attachListMotionRef(node);
    const detachTree = attachSidebarTree(node);
    return () => {
      detachTree?.();
      detachMotion();
    };
  };
  const rebaseWindowMotion = useStableCallback(() => {
    listMotionRef.current?.rebaseWindow((rows) => shiftGuardRef.current?.rebase(rows));
  });

  // Folder rows only drag out to the composer; folders own their order, so nothing drops in the list.
  const isContextDrag =
    projectFolders !== null ||
    dragState?.contextDrag === true ||
    dragState?.activeSection === "working";
  const dragTargetSection = isContextDrag ? null : (dragState?.targetSection ?? null);
  const finishThreadDrag = (started: boolean) => {
    dragSensorRef.current = null;
    contextDragKeyRef.current = null;
    dragScrollRef.current = null;
    endThreadContextDrag();
    if (started) {
      listMotionRef.current?.release();
      setDragState(null);
    }
  };
  const attachDragSensor = (sensor: SidebarPointerSensor) => {
    dragSensorRef.current = sensor;
  };
  const cancelThreadDrag = () => {
    dragSensorRef.current?.cancel();
  };
  const contextDragThreads = (): ReadonlyArray<ScopedThreadRef> => {
    const key = contextDragKeyRef.current;
    if (key === null) return [];
    const selected = useThreadSelectionStore.getState().selectedThreadKeys;
    const keys = selected.has(key) ? [...selected] : [key];
    return keys.flatMap((candidate) => {
      const ref = parseScopedThreadKey(candidate);
      return ref ? [ref] : [];
    });
  };
  const pointerOutsideThreadList = (point: { x: number; y: number }) => {
    // Search results replace the thread list, so only one of them is mounted.
    const bounds = (threadListRef.current ?? searchResultsListRef.current)?.getBoundingClientRect();
    return bounds !== undefined && (point.x < bounds.left || point.x > bounds.right);
  };
  // The path out of the list often crosses dnd-kit's edge zone, which autoscrolls the sidebar.
  const restoreDragScroll = () => {
    const scroll = dragScrollRef.current;
    if (scroll && scroll.viewport.scrollTop !== scroll.top) scroll.viewport.scrollTop = scroll.top;
  };
  const moveThreadContextDrag = (point: { x: number; y: number }) => {
    // Search results cannot reorder, so their context preview starts inside the list.
    const contextDrag = searchResultsListRef.current !== null || pointerOutsideThreadList(point);
    setDragState((current) =>
      current === null || current.contextDrag === contextDrag
        ? current
        : { ...current, contextDrag },
    );
    if (!contextDrag) {
      endThreadContextDrag();
      return false;
    }
    restoreDragScroll();
    const threads = contextDragThreads();
    const threadRef = parseScopedThreadKey(contextDragKeyRef.current ?? "");
    const title = (threadRef && readThreadShell(threadRef)?.title.trim()) || gt("Thread");
    moveThreadContextDragGhost(point, { title, count: threads.length });
    return true;
  };
  const dropThreadContextDrag = (point: { x: number; y: number }) => {
    if (!pointerOutsideThreadList(point)) return false;
    restoreDragScroll();
    dropThreadContext(point, contextDragThreads());
    return true;
  };
  // useSensor memoizes options identity; fresh options rebuild DndContext and every sortable row.
  const pointerSensorOptions = {
    distance: SIDEBAR_DRAG_DISTANCE,
    onAttach: attachDragSensor,
    onFinish: finishThreadDrag,
    onMove: moveThreadContextDrag,
    onDrop: dropThreadContextDrag,
  };
  const dndSensors = useSensors(useSensor(SidebarPointerSensor, pointerSensorOptions));
  const sectionByThreadKeyRef = useRef(sectionByThreadKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed list data to refs read by stable drag and sweep callbacks
  useLayoutEffect(() => {
    projectGroupsRef.current = projectGroups;
    orderedThreadKeysRef.current = visibleOrderedThreadKeys;
    threadByKeyRef.current = visibleThreadByKey;
    settledThreadKeysRef.current = settledThreadKeys;
    snoozedThreadKeysRef.current = snoozedThreadKeys;
    sectionByThreadKeyRef.current = sectionByThreadKey;
  });
  const startActionSweep = useStableCallback(
    (threadRef: ScopedThreadRef, action: SidebarSweepAction, event: PointerEvent) => {
      const originKey = scopedThreadKey(threadRef);
      const originSection = sectionByThreadKeyRef.current.get(originKey);
      const canApply = (key: string) => {
        const thread = threadByKeyRef.current.get(key);
        return (
          thread !== undefined &&
          sectionByThreadKeyRef.current.get(key) === originSection &&
          serverConfigs.has(thread.environmentId)
        );
      };
      let targetKey: string | null = null;
      let sweptKeys: string[] = [];
      const sweepTo = (key: string | null) => {
        if (key === null || key === targetKey) return;
        targetKey = key;
        sweptKeys = resolveSidebarSweepKeys(orderedThreadKeysRef.current, originKey, key, canApply);
        setActionSweep({ action, keys: new Set(sweptKeys) });
      };
      dragSensorRef.current = new SidebarPointerSensor({
        active: originKey,
        event,
        options: {
          distance: SIDEBAR_DRAG_DISTANCE,
          onAttach: () => {},
          onFinish: () => {
            dragSensorRef.current = null;
            setActionSweep(null);
          },
        },
        onPending: () => {},
        onStart: () => sweepTo(originKey),
        onMove: ({ y }) =>
          sweepTo(threadListRef.current && sidebarThreadKeyAtY(threadListRef.current, y)),
        onEnd: () => {
          const keys = sweptKeys.filter(canApply);
          if (action === "settle") {
            settleThreads(keys);
            return;
          }
          for (const key of keys) {
            const ref = parseScopedThreadKey(key);
            if (ref === null) continue;
            if (action === "unsettle") attemptUnsettle(ref);
            else attemptUnsnooze(ref);
          }
        },
        onCancel: () => {},
        onAbort: () => {},
      });
    },
  );
  // Release during render when server state catches up so canonical order appears in the same frame.
  if (
    optimisticDrop !== null &&
    isOptimisticDropReleased({
      optimisticDrop,
      threads,
      pinnedKeys,
      activeKeys,
      now: snoozeNow,
    })
  ) {
    setOptimisticDrop(null);
  }
  const attemptPin = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await pinThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to pin thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
    })();
  };
  const attemptUnpin = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await confirmAndUnpinThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to unpin thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
    })();
  };

  const handleThreadDragStart = (event: DragStartEvent) => {
    const activeKey = String(event.active.id);
    contextDragKeyRef.current = activeKey;
    const activeSection = sectionByThreadKey.get(activeKey);
    if (activeSection === undefined) return;
    listMotionRef.current?.suspend();
    const list = threadListRef.current;
    const viewport = list?.closest('[data-slot="scroll-area-viewport"]');
    dragScrollRef.current = viewport ? { viewport, top: viewport.scrollTop } : null;
    const header = list?.querySelector<HTMLElement>('[data-testid="sidebar-pinned-header"]');
    if (list && header) {
      const listRect = list.getBoundingClientRect();
      const scale = list.offsetWidth > 0 ? listRect.width / list.offsetWidth : 1;
      dragLabelOffsetRef.current =
        header.getBoundingClientRect().top - listRect.top + SIDEBAR_DRAG_LABEL_HEIGHT * scale;
    } else {
      dragLabelOffsetRef.current = 0;
    }
    setDragState({
      activeKey,
      activeSection,
      targetSection: activeSection,
      contextDrag: false,
      unmountedHeights: new Map(
        Array.from(
          list?.querySelectorAll<HTMLElement>("[data-sidebar-virtual-row]") ?? [],
          (row) => [row.dataset.sidebarVirtualRow!, Number.parseFloat(row.style.height)],
        ),
      ),
      occurredAt: new Date().toISOString(),
      activationY:
        event.activatorEvent instanceof PointerEvent ? event.activatorEvent.clientY : null,
      frozenFloatUnreadKeys: floatedUnreadKeys,
    });
  };
  const hasProjectFolders = projectFolders !== null && projectFolders.length > 0;
  const sidebarListItems = ((): readonly SidebarListItem[] => {
    const rowsOf = (
      list: readonly EnvironmentThreadShell[],
      section: SidebarSection,
    ): SidebarListItem[] =>
      list.map((thread) => {
        const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
        return { kind: "thread", key, section };
      });
    // Boring mode keeps a pinned open project or one the user filtered to, so it can start a thread.
    if (
      !hasProjectFolders &&
      pinnedThreads.length +
        activeThreads.length +
        workingThreads.length +
        snoozedThreads.length +
        settledCount ===
        0
    ) {
      return [];
    }
    const items: SidebarListItem[] = [{ kind: "marker", marker: "pinned-header" }];
    const pinnedRows = rowsOf(pinnedThreads, "pinned");
    items.push(...pinnedRows);
    items.push({ kind: "marker", marker: "pinned-divider" });
    const activeRows = rowsOf(activeThreads, "active");
    items.push({ kind: "marker", marker: "active-placeholder" });
    items.push(...activeRows);
    if (workingThreads.length > 0) {
      items.push({ kind: "marker", marker: "working-header" });
      items.push(...rowsOf(visibleWorkingThreads, "working"));
    }
    if (snoozedThreads.length > 0) {
      items.push({ kind: "marker", marker: "snoozed-header" });
      items.push(...rowsOf(visibleSnoozedThreads, "snoozed"));
    }
    items.push({ kind: "marker", marker: "settled-header" });
    const settledRows = rowsOf(renderedSettledThreads, "settled");
    items.push({ kind: "marker", marker: "settled-placeholder" });
    items.push(...settledRows);
    return items;
  })();
  const sidebarListItemsKey = sidebarListItems
    .map((item) => (item.kind === "thread" ? item.section + ":" + item.key : item.marker))
    .join("\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the dnd-kit drag sensor when the dragged row leaves the list
  useEffect(() => {
    if (
      dragState !== null &&
      !sidebarListItems.some((item) => item.kind === "thread" && item.key === dragState.activeKey)
    ) {
      cancelThreadDrag();
    }
  }, [cancelThreadDrag, dragState, sidebarListItems]);
  // Only order, section, or draft changes need layout reads and motion.
  const listMotionLayoutKey = [
    sidebarListItemsKey,
    projectFolders
      ?.map((folder) => `${folder.group.projectKey}:${folder.threads.length}`)
      .join("\n") ?? "",
    projectDepartments
      .map((dept) => `${dept.id}:${dept.collapsed ? "1" : "0"}:${dept.threadKeys.length}`)
      .join("\n"),
    encodeSidebarDepartmentFilter(departmentFilterModel.activeFilter),
    visibleDraftSessionCount,
    routeDraftIdForRows ?? "",
  ].join("\0");
  const listMotionAnimate =
    dragState === null && sidebarListItems.length + visibleDraftSessionCount > 0;
  // Cache on both fields so layout-key changes trigger the effect even when animate is unchanged.
  const listMotionPass = { layoutKey: listMotionLayoutKey, animate: listMotionAnimate };
  const listMotionScopeKey = JSON.stringify([
    projectScopeKey,
    statusFilter,
    encodeSidebarDepartmentFilter(departmentFilterModel.activeFilter),
    workingShelfExpanded,
    snoozedShelfExpanded,
    settledShelfExpanded,
  ]);
  const previousMotionScopeRef = useRef(listMotionScopeKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records moved rows and updates list motion after each layout-affecting commit
  useLayoutEffect(() => {
    const { animate } = listMotionPass;
    const scopeChanged = previousMotionScopeRef.current !== listMotionScopeKey;
    previousMotionScopeRef.current = listMotionScopeKey;
    const shiftGuard = shiftGuardRef.current;
    const motion = listMotionRef.current;
    if (scopeChanged) {
      shiftGuard?.suspend();
      if (animate) {
        motion?.update(false, (rows) => shiftGuard?.rebase(rows));
      } else {
        motion?.suspend();
      }
      return;
    }
    if (!animate) {
      shiftGuard?.suspend();
      motion?.suspend();
      return;
    }
    shiftGuard?.update();
    motion?.update(true);
  }, [listMotionPass, listMotionScopeKey, previousMotionScopeRef, shiftGuardRef, listMotionRef]);
  const handleThreadDragOver = (event: DragOverEvent) => {
    const target = event.over
      ? resolveSidebarDropTarget(sidebarListItems, String(event.active.id), String(event.over.id))
      : null;
    setDragState((current) =>
      current === null || current.activeKey !== String(event.active.id)
        ? current
        : { ...current, targetSection: target?.section ?? null },
    );
  };
  const sortableIdsKey = JSON.stringify(
    activeFilteredThreads !== null
      ? activeFilteredThreads.map(threadShellKey)
      : sidebarListItems.map(sidebarListItemId),
  );
  // Keep non-drag orders constant to preserve sorting strategy and row identity during streaming.
  const { settledOrder: draggedSettledOrder, activeOrder: draggedActiveOrder } =
    dragState === null
      ? NO_DRAGGED_ORDERS
      : resolveDraggedOrders({
          drag: dragState,
          threadByKey,
          settledThreads,
          activeThreads,
          workingShelfEnabled,
          ...(hasFloatedProjectUnreads
            ? {
                projectFloatedActiveOrder: (candidates: readonly EnvironmentThreadShell[]) =>
                  floatProjectUnreadThreads(candidates, {
                    enabled: true,
                    frozenKeys: dragState.frozenFloatUnreadKeys,
                    localLastVisitedAtById,
                    optimisticReadByKey,
                    dingedAtByThreadKey: dingSnapshot.dingedAtByThreadKey,
                    muteAgentTriggeredCompletions,
                  }).threads,
              }
            : {}),
        });
  const sidebarSortingStrategy =
    dragState === null
      ? idleSidebarSortingStrategy
      : createSidebarSortingStrategy({
          items: sidebarListItems,
          enabled: !isContextDrag,
          boundaryLabelHeight: SIDEBAR_DRAG_LABEL_HEIGHT,
          unmountedHeights: dragState.unmountedHeights,
          settledOrder: draggedSettledOrder,
          ...(draggedActiveOrder === undefined ? {} : { activeOrder: draggedActiveOrder }),
          settledExpanded: settledShelfExpanded,
          settledVisibleCount,
          routeThreadKey: routeRowThreadKey,
          snoozedThreadCount: snoozedThreads.length,
        });
  const draggedThreadKey = dragState?.activeKey;
  const draggedFromSection = dragState?.activeSection;
  const dragActivationY = dragState?.activationY;
  const dndCollisionDetection = (() => {
    if (draggedThreadKey === undefined || draggedFromSection === undefined)
      return createSidebarCollisionDetection(() => true);
    const source = threadByKey.get(draggedThreadKey);
    if (source === undefined) return createSidebarCollisionDetection(() => false);
    return createSidebarCollisionDetection(
      (id) => {
        const target = resolveSidebarDropTarget(sidebarListItems, draggedThreadKey, id);
        if (target === null) return false;
        return (
          planSidebarThreadDrop({
            activeKey: draggedThreadKey,
            activeSection: draggedFromSection,
            activePinned: source.pinnedAt != null,
            activeSettled: source.settledOverride === "settled",
            supportsSettlement: serverConfigs.has(source.environmentId),
            target,
            pinnedOrder: pinnedKeys,
            pinnedKeysById,
            reorderableKeys: draggableThreadKeys,
            activeOrder: activeKeys,
            activeKeysById,
            activeReorderableKeys: activeReorderableThreadKeys,
            activeTimeOrdered: activeOrderLocked,
          }).kind !== "none"
        );
      },
      {
        items: sidebarListItems,
        activationY: dragActivationY ?? null,
      },
    );
  })();
  const handleThreadDragEnd = (event: DragEndEvent) => {
    if (projectFolders !== null) return;
    const activeKey = String(event.active.id);
    const activeSection = sectionByThreadKey.get(activeKey);
    const target =
      event.over === null
        ? null
        : resolveSidebarDropTarget(sidebarListItems, activeKey, String(event.over.id));
    const activeThread = threadByKey.get(activeKey);
    if (activeSection === undefined || target === null || activeThread === undefined) return;
    const threadRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
    const plan = planSidebarThreadDrop({
      activeKey,
      activeSection,
      activePinned: activeThread.pinnedAt != null,
      activeSettled: activeThread.settledOverride === "settled",
      supportsSettlement: serverConfigs.has(activeThread.environmentId),
      target,
      pinnedOrder: pinnedKeys,
      pinnedKeysById,
      reorderableKeys: draggableThreadKeys,
      activeOrder: activeKeys,
      activeKeysById,
      activeReorderableKeys: activeReorderableThreadKeys,
      activeTimeOrdered: activeOrderLocked,
    });
    if (plan.kind === "none") return;
    if (plan.kind === "settle" && settlingThreadKeysRef.current.has(activeKey)) return;
    const assignments =
      plan.kind === "pin"
        ? [
            ...(plan.orderKey === undefined ? [] : [{ id: activeKey, orderKey: plan.orderKey }]),
            ...plan.extraAssignments,
          ]
        : plan.kind === "reorder-pinned" || plan.kind === "move-active"
          ? plan.assignments
          : [];
    if (
      !checkThreadOperations(
        [activeKey, ...assignments.map(({ id }) => id)].flatMap((key) => {
          const thread = threadByKey.get(key);
          return thread ? [thread] : [];
        }),
      )
    )
      return;
    const drop = {
      key: activeKey,
      sourceSection: activeSection,
      section: target.section,
      occurredAt: new Date().toISOString(),
      clearsSnooze:
        plan.kind === "pin" ||
        plan.kind === "settle" ||
        (plan.kind === "move-active" && plan.unsnooze),
      order: plan.kind === "settle" ? null : plan.order,
      keysAtDrop: target.section === "active" ? activeKeysById : pinnedKeysById,
      assignedKeys: new Map(assignments.map(({ id, orderKey }) => [id, orderKey])),
    };
    setOptimisticDrop(drop);
    void (async () => {
      const run = async (
        operation: Promise<AtomCommandResult<unknown, unknown>>,
        title: string,
      ) => {
        const result = await operation;
        if (result._tag === "Success") return true;
        setOptimisticDrop((current) => (current === drop ? null : current));
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title,
              description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
            }),
          );
        }
        return false;
      };
      switch (plan.kind) {
        case "settle": {
          settlingThreadKeysRef.current.add(activeKey);
          const navigateAfterSettle = planForwardNavigation(activeKey);
          if (navigateAfterSettle) departRouteThread(activeKey);
          const settled = await run(settleThread(threadRef), gt("Failed to settle thread")).finally(
            () => settlingThreadKeysRef.current.delete(activeKey),
          );
          if (
            settled &&
            shouldNavigateAfterThreadPark({
              threadKey: activeKey,
              currentThreadKey: readRouteThreadKey(router),
              action: "settle",
              now: new Date().toISOString(),
              thread: readThreadShell(threadRef),
            })
          )
            navigateAfterSettle?.();
          else stayOnRouteThread(activeKey);
          return;
        }
        case "move-active":
          if (plan.unpin && !(await run(unpinThread(threadRef), gt("Failed to unpin thread"))))
            return;
          if (
            plan.unsettle &&
            !(await run(unsettleThread(threadRef), gt("Failed to un-settle thread")))
          )
            return;
          if (plan.unsnooze && !(await run(unsnoozeThread(threadRef), gt("Failed to wake thread"))))
            return;
          break;
        case "pin":
          if (
            !(await run(
              pinThread(threadRef, plan.orderKey === undefined ? {} : { orderKey: plan.orderKey }),
              gt("Failed to pin thread"),
            ))
          )
            return;
          break;
        case "reorder-pinned":
          break;
      }
      const keyWrites = plan.kind === "pin" ? plan.extraAssignments : plan.assignments;
      for (const assignment of keyWrites) {
        const thread = threadByKey.get(assignment.id);
        if (thread === undefined) continue;
        if (
          !(await run(
            (plan.kind === "move-active" ? reorderActiveThread : reorderPinnedThread)(
              scopeThreadRef(thread.environmentId, thread.id),
              assignment.orderKey,
            ),
            plan.kind === "move-active"
              ? gt("Failed to reorder active threads")
              : gt("Failed to reorder pinned threads"),
          ))
        )
          return;
      }
    })();
  };
  const performSnooze = async (
    threadRef: ScopedThreadRef,
    preset: Pick<SnoozePreset, "snoozedUntil">,
    opts: { coSnoozingKeys?: ReadonlySet<string> } = {},
  ) => {
    const threadKey = scopedThreadKey(threadRef);
    if (snoozingThreadKeysRef.current.has(threadKey)) {
      return { status: "skipped" } as const;
    }
    snoozingThreadKeysRef.current.add(threadKey);
    const navigateAfterSnooze = planForwardNavigation(threadKey, opts.coSnoozingKeys);
    if (navigateAfterSnooze) departRouteThread(threadKey);
    const result = await snoozeThread(threadRef, preset.snoozedUntil);
    snoozingThreadKeysRef.current.delete(threadKey);
    if (result._tag === "Failure") {
      stayOnRouteThread(threadKey);
      return isAtomCommandInterrupted(result)
        ? ({ status: "interrupted" } as const)
        : ({ status: "failure", error: squashAtomCommandFailure(result) } as const);
    }
    if (
      shouldNavigateAfterThreadPark({
        threadKey,
        currentThreadKey: readRouteThreadKey(router),
        action: "snooze",
        now: new Date().toISOString(),
        thread: readThreadShell(threadRef),
      })
    ) {
      navigateAfterSnooze?.();
    } else {
      stayOnRouteThread(threadKey);
    }
    return { status: "success" } as const;
  };
  const attemptSnooze = useStableCallback(
    (
      threadRef: ScopedThreadRef,
      preset: Pick<SnoozePreset, "snoozedUntil">,
      opts: { coSnoozingKeys?: ReadonlySet<string> } = {},
    ) => {
      void (async () => {
        const outcome = await performSnooze(threadRef, preset, opts);
        if (outcome.status === "failure") {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt("Failed to snooze thread"),
              description: thrownErrorMessage(outcome.error, m) ?? gt("An error occurred."),
            }),
          );
          return;
        }
      })();
    },
  );

  const handleMultiSelectContextMenu = useStableCallback(
    async (position: { x: number; y: number }, source: ContextMenuSource) => {
      const api = readLocalApi();
      if (!api) return;
      const selectedThreadKeys = [...useThreadSelectionStore.getState().selectedThreadKeys];
      const threadKeys = selectedThreadKeys.filter((threadKey) =>
        threadByKeyRef.current.has(threadKey),
      );
      if (threadKeys.length === 0) return;
      const count = threadKeys.length;
      const selectionNow = new Date();
      const selectedThreads = threadKeys.flatMap((threadKey) => {
        const thread = threadByKeyRef.current.get(threadKey);
        return thread ? [thread] : [];
      });
      const settlingThreads = selectedThreads.filter(
        (thread) => thread.settledOverride !== "settled",
      );
      const canSnoozeSelection = selectedThreads.every(
        (thread) =>
          serverConfigs.has(thread.environmentId) &&
          canSnooze(thread, { now: selectionNow.toISOString() }),
      );
      const titleRegenerationThreads = selectedThreads.filter((thread) =>
        serverConfigs.has(thread.environmentId),
      );
      const regeneratableTitleThreads = titleRegenerationThreads.filter(
        (thread) => thread.titleRegeneration == null,
      );
      const titleRegenerationMenuItem = buildBulkTitleRegenerationContextMenuItem({
        supportedCount: titleRegenerationThreads.length,
        actionableCount: regeneratableTitleThreads.length,
      });
      const pinnedSelectedThreads = selectedThreads.filter(
        (thread) => serverConfigs.has(thread.environmentId) && thread.pinnedAt != null,
      );
      const unpinMenuItem = buildBulkUnpinContextMenuItem({
        pinnedCount: pinnedSelectedThreads.length,
      });
      // Presets sync across environments, so the first selected thread's stand for all.
      const menuOpenedAt = new Date();
      const snoozePresets = resolveSnoozePresets(
        menuOpenedAt,
        timestampFormat,
        selectedThreads[0]!.environmentId,
      );
      const clicked = await settlePromise(() =>
        api.contextMenu.show(
          [
            ...(unpinMenuItem
              ? [{ ...unpinMenuItem, disabled: !canOperateThreads(pinnedSelectedThreads) }]
              : []),
            {
              id: "settle",
              label: gt("Settle ({count})", { count }),
              disabled: settlingThreads.length === 0 || !canOperateThreads(settlingThreads),
            },
            ...(canSnoozeSelection
              ? [
                  {
                    id: "snooze",
                    label: gt("Snooze ({count})", { count }),
                    disabled: !canOperateThreads(selectedThreads),
                    children: [
                      ...snoozePresets.map((preset) => ({
                        id: `snooze:${preset.id}`,
                        label: preset.label,
                        detail: preset.whenLabel,
                        disabled: !canOperateThreads(selectedThreads),
                      })),
                      {
                        id: "snooze:custom",
                        label: gt("Custom…"),
                        separatorBefore: snoozePresets.length > 0,
                        disabled: !canOperateThreads(selectedThreads),
                      },
                    ],
                  },
                ]
              : []),
            ...(titleRegenerationMenuItem
              ? [
                  {
                    ...titleRegenerationMenuItem,
                    disabled:
                      titleRegenerationMenuItem.disabled ||
                      !canOperateThreads(regeneratableTitleThreads),
                  },
                ]
              : []),
            { id: "mark-unread", label: gt("Mark unread ({count})", { count }) },
            {
              id: "delete",
              label: gt("Delete ({count})", { count }),
              destructive: true,
              disabled: !canOperateThreads(selectedThreads),
            },
          ],
          position,
          source,
        ),
      );
      if (clicked._tag === "Failure" || clicked.value === null) return;
      const actionTargets =
        clicked.value === "unpin"
          ? pinnedSelectedThreads
          : clicked.value === "regenerate-title"
            ? regeneratableTitleThreads
            : clicked.value === "settle"
              ? settlingThreads.flatMap((thread) => {
                  const current = threadByKeyRef.current.get(
                    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
                  );
                  return current && current.settledOverride !== "settled" ? [current] : [];
                })
              : selectedThreads;
      if (clicked.value === "settle" && actionTargets.length === 0) return;
      if (clicked.value !== "mark-unread" && !checkThreadOperations(actionTargets)) return;
      if (clicked.value?.startsWith("snooze:")) {
        const preset =
          clicked.value === "snooze:custom"
            ? await requestCustomSnooze()
            : pickSnoozePreset(
                snoozePresets,
                clicked.value.slice("snooze:".length),
                timestampFormat,
                selectedThreads[0]!.environmentId,
              );
        if (preset) {
          const coSnoozingKeys = new Set(threadKeys);
          clearSelection();
          const outcomes = await Promise.all(
            selectedThreads.map(async (thread) => {
              const threadRef = scopeThreadRef(thread.environmentId, thread.id);
              const outcome = await performSnooze(threadRef, preset, { coSnoozingKeys });
              return { outcome, threadRef };
            }),
          );
          const snoozedThreadRefs = outcomes.flatMap(({ outcome, threadRef }) =>
            outcome.status === "success" ? [threadRef] : [],
          );
          const failures = outcomes.flatMap(({ outcome }) =>
            outcome.status === "failure" ? [outcome.error] : [],
          );

          if (failures.length > 0) {
            const firstError = failures[0];
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title:
                  snoozedThreadRefs.length > 0
                    ? gt(
                        "{count, plural, one {Failed to snooze {count} thread} other {Failed to snooze {count} threads}}",
                        { count: failures.length },
                      )
                    : gt("Failed to snooze threads"),
                description: thrownErrorMessage(firstError, m) ?? gt("An error occurred."),
              }),
            );
          }
        }
        return;
      }
      if (clicked.value === "unpin") {
        for (const thread of pinnedSelectedThreads) {
          attemptUnpin(scopeThreadRef(thread.environmentId, thread.id));
        }
        clearSelection();
        return;
      }
      if (clicked.value === "regenerate-title") {
        clearSelection();
        const toast = titleRegenerationToast(
          await Promise.all(
            regeneratableTitleThreads.map((thread) =>
              regenerateThreadTitle({
                environmentId: thread.environmentId,
                input: { threadId: thread.id },
              }),
            ),
          ),
        );
        if (toast) toastManager.add(toast);
        return;
      }
      if (clicked.value === "settle") {
        settleThreads(
          actionTargets.map((thread) =>
            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          ),
        );
        clearSelection();
        return;
      }
      if (clicked.value === "mark-unread") {
        for (const threadKey of threadKeys) {
          const thread = threadByKeyRef.current.get(threadKey);
          if (thread) markThreadUnread(scopeThreadRef(thread.environmentId, thread.id));
        }
        clearSelection();
        return;
      }
      if (clicked.value !== "delete") return;
      if (confirmThreadDelete) {
        const confirmed = await settlePromise(() =>
          api.dialogs.confirm(
            [
              gt("{count, plural, one {Delete {count} thread?} other {Delete {count} threads?}}", {
                count,
              }),
              gt("This permanently clears conversation history for these threads."),
            ].join("\n"),
            { variant: "destructive" },
          ),
        );
        if (confirmed._tag === "Failure" || !confirmed.value) return;
      }
      if (
        !checkThreadOperations(
          threadKeys.flatMap((threadKey) => {
            const thread = threadByKeyRef.current.get(threadKey);
            return thread ? [thread] : [];
          }),
        )
      )
        return;
      const { deletedThreadKeys, firstFailure } = await deleteSelectedThreadEntries({
        entries: threadKeys.map((threadKey) => ({ threadKey })),
        delete: async ({ threadKey }, deletedThreadKeys) => {
          const thread = threadByKeyRef.current.get(threadKey);
          if (!thread) return null;
          return deleteThread(scopeThreadRef(thread.environmentId, thread.id), {
            deletedThreadKeys,
          });
        },
      });
      if (firstFailure !== null) {
        const firstError = squashAtomCommandFailure(firstFailure);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to delete threads"),
            description: thrownErrorMessage(firstError, m) ?? gt("An error occurred."),
          }),
        );
      }
      removeFromSelection(
        getThreadKeysToDeselectAfterDelete(selectedThreadKeys, deletedThreadKeys, (threadKey) => {
          const threadRef = parseScopedThreadKey(threadKey);
          return threadRef !== null && readThreadShell(threadRef) !== null;
        }),
      );
    },
  );

  const handleDraftContextMenu = useStableCallback(
    (draftId: DraftId, position: { x: number; y: number }, source: ContextMenuSource) => {
      void (async () => {
        const api = readLocalApi();
        const session = useComposerDraftStore.getState().getDraftSession(draftId);
        if (!api || !session || session.promotedTo) return;
        const projectGroup = projectGroupsRef.current.find((group) =>
          group.memberProjectRefs.some(
            (ref) =>
              ref.environmentId === session.environmentId && ref.projectId === session.projectId,
          ),
        );
        const workspacePath =
          session.worktreePath ??
          projectByKey.get(`${session.environmentId}:${session.projectId}`)?.workspaceRoot;
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            buildDraftActionMenuItems({
              hasPath: Boolean(workspacePath),
              hasBranch: Boolean(session.branch),
              hasProject: projectGroup != null,
            }),
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure") return;
        switch (clicked.value) {
          case "project-settings":
            if (projectGroup)
              openProjectSettings(projectGroup, {
                environmentId: session.environmentId,
                projectId: session.projectId,
              });
            return;
          case "copy-path":
            if (workspacePath) copyPathToClipboard(workspacePath, { path: workspacePath });
            return;
          case "copy-branch":
            if (session.branch) copyBranchToClipboard(session.branch, { branch: session.branch });
            return;
          case "discard": {
            // The menu may outlive draft promotion; discarding then would strand the send.
            const current = useComposerDraftStore.getState().getDraftSession(draftId);
            if (current && !current.promotedTo) discardComposerDraft(draftId);
            return;
          }
        }
      })();
    },
  );

  const handleThreadContextMenu = useStableCallback(
    (
      threadRef: ScopedThreadRef,
      position: { x: number; y: number },
      source: ContextMenuSource,
      fromSearch = false,
    ) => {
      void (async () => {
        const api = readLocalApi();
        if (!api) return;
        const threadKey = scopedThreadKey(threadRef);
        const selectionState = useThreadSelectionStore.getState();
        // Search results are not selectable rows, so they always act on their own thread.
        if (
          !fromSearch &&
          selectionState.hasSelection() &&
          selectionState.selectedThreadKeys.has(threadKey)
        ) {
          await handleMultiSelectContextMenu(position, source);
          return;
        }
        // Search results also reach threads in collapsed shelves, which are not rendered rows.
        const thread =
          threadByKeyRef.current.get(threadKey) ??
          searchableThreads.find((candidate) => threadShellKey(candidate) === threadKey);
        if (!thread) return;
        const threadWorkspacePath =
          thread.worktreePath ??
          projectByKey.get(`${thread.environmentId}:${thread.projectId}`)?.workspaceRoot ??
          null;
        const configLoaded = serverConfigs.has(thread.environmentId);
        const supportsAutoSettleOptOut =
          serverConfigs.get(thread.environmentId)?.environment.capabilities
            .threadAutoSettleOptOut === true;
        const isRegeneratingTitle = thread.titleRegeneration != null;
        const isSettled = settledThreadKeysRef.current.has(threadKey);
        const isSnoozed = snoozedThreadKeysRef.current.has(threadKey);
        const isPinned = thread.pinnedAt != null;
        const snoozePresets = resolveSnoozePresets(
          new Date(),
          timestampFormat,
          thread.environmentId,
        );
        const threadProjectGroup =
          projectGroupsRef.current.find((project) =>
            project.memberProjectRefs.some(
              (projectRef) =>
                projectRef.environmentId === thread.environmentId &&
                projectRef.projectId === thread.projectId,
            ),
          ) ?? null;
        const threadProjectDepartments = threadProjectGroup
          ? projectDepartments.filter((dept) => dept.projectKey === threadProjectGroup.projectKey)
          : [];
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            buildThreadActionMenuItems({
              canOperate: readEnvironmentScope(
                threadRef.environmentId,
                AuthOrchestrationOperateScope,
              ),
              branch: thread.branch ?? null,
              // An archived project is not a filter choice.
              projectFilter:
                threadProjectGroup && !threadProjectGroup.archived
                  ? {
                      label: threadProjectGroup.displayName,
                      isActive: projectScopeKeys.includes(threadProjectGroup.projectKey),
                    }
                  : null,
              isPinned,
              isSettled,
              autoSettleEnabled: thread.autoSettleDisabledAt == null,
              isSnoozed,
              canSnoozeNow: canSnooze(thread, { now: new Date().toISOString() }),
              isRegeneratingTitle,
              isRunning: !threadRuntimeCanArchive(thread.runtime),
              hasCompletedRun: thread.latestRun?.completedAt != null,
              canShareWithGuest: appAtomRegistry.get(
                canShareWithGuestAtom(threadRef.environmentId),
              ),
              canMoveWorkspace:
                thread.lineage.relationshipToParent !== "subagent" &&
                readCanMoveThreadWorkspace(threadRef.environmentId),
              canTurnIntoProject: canTurnThreadIntoProject(threadRef),
              canRename: !fromSearch,
              canChangeAvatar: true,
              ...(threadProjectDepartments.length > 0
                ? {
                    departments: threadProjectDepartments.map((dept) => ({
                      id: dept.id,
                      name: dept.name,
                      assigned: dept.threadKeys.includes(threadKey),
                    })),
                  }
                : {}),
              supports: {
                settlement: configLoaded,
                autoSettleOptOut: supportsAutoSettleOptOut,
                snooze: configLoaded,
                pinning: configLoaded,
                titleRegeneration: configLoaded,
                roleProfiles: readEnvironmentSupportsRoleProfiles(threadRef.environmentId),
              },
              snoozePresets,
            }),
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure" || clicked.value === null) return;
        if (threadActionRequiresOperate(clicked.value) && !checkThreadOperations([thread])) return;
        if (clicked.value.startsWith("move-to-department:") && threadProjectGroup) {
          const targetDeptId = clicked.value.slice("move-to-department:".length);
          const result = await assignThreadToProjectDepartment(
            threadProjectGroup.projectKey,
            threadKey,
            targetDeptId === "__none__" ? null : targetDeptId,
          );
          if (!result.ok) toastManager.add({ type: "error", title: result.error });
          return;
        }
        if (clicked.value?.startsWith("snooze:")) {
          const preset =
            clicked.value === "snooze:custom"
              ? await requestCustomSnooze()
              : pickSnoozePreset(
                  snoozePresets,
                  clicked.value.slice("snooze:".length),
                  timestampFormat,
                  thread.environmentId,
                );
          if (preset) attemptSnooze(threadRef, preset);
          return;
        }
        switch (clicked.value) {
          case "filter-by-project":
            if (threadProjectGroup) {
              setProjectScopeKeys(
                projectScopeKeys.includes(threadProjectGroup.projectKey)
                  ? []
                  : [threadProjectGroup.projectKey],
              );
            }
            return;
          case "project-settings":
            if (threadProjectGroup)
              openProjectSettings(threadProjectGroup, {
                environmentId: threadRef.environmentId,
                projectId: thread.projectId,
              });
            return;
          case "new-thread-on-branch": {
            const result = await settlePromise(() =>
              handleNewThread(scopeProjectRef(thread.environmentId, thread.projectId), {
                branch: thread.branch,
                worktreePath: thread.worktreePath,
                envMode: thread.worktreePath ? "worktree" : "local",
                startFromOrigin: false,
              }),
            );
            if (result._tag === "Failure") {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt("Could not create thread"),
                  description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
                }),
              );
            }
            return;
          }
          case "settle":
            attemptSettle(threadRef);
            return;
          case "unsettle":
            attemptUnsettle(threadRef);
            return;
          case "unsnooze":
            attemptUnsnooze(threadRef);
            return;
          case "pin":
            attemptPin(threadRef);
            return;
          case "unpin":
            attemptUnpin(threadRef);
            return;
          case "turn-into-project": {
            const result = await turnThreadIntoProject(threadRef);
            if (result._tag === "Success") {
              toastManager.add({
                type: "success",
                title: gt("Project created"),
                description: thread.title,
              });
            } else if (!isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt("Could not turn thread into a project"),
                  description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
                }),
              );
            }
            return;
          }
          case "auto-settle:enabled":
          case "auto-settle:disabled": {
            const result = await setThreadAutoSettle(
              threadRef,
              clicked.value === "auto-settle:enabled",
            );
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt("Failed to update auto-settle"),
                  description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
                }),
              );
            }
            return;
          }
          case "rename":
            startThreadRename(threadRef, thread.title);
            return;
          case "change-avatar": {
            const hint = sidebarCharacterHints.get(threadKey);
            const fallbackIdentity = resolveCharacterIdentity({
              memberKey: threadKey,
              alias: hint?.alias,
              title: thread.title,
              isRoomLeader: hint?.isRoomLeader,
            });
            const resolvedCharacterId = hint?.characterId ?? fallbackIdentity.id;
            const resolvedAccent = hint?.accent ?? fallbackIdentity.accent;
            setAvatarPickerTarget({
              threadKey,
              title: thread.title,
              alias: hint?.alias,
              isRoomLeader: hint?.isRoomLeader,
              defaultAccent: hint?.accent,
              currentVisual: {
                characterId: resolvedCharacterId,
                imageUrl: CHARACTER_BY_ID[resolvedCharacterId].imageUrl,
                accent: resolvedAccent,
                outfitColor: CHARACTER_ACCENT_HEX[resolvedAccent],
                mirrorX: hint?.mirrorX ?? false,
                hueRotateDeg: hint?.hueRotateDeg ?? 0,
                isCustomOverride: characterOverrides[threadKey] !== undefined,
                ...(hint?.customAvatarDataUrl
                  ? { customAvatarDataUrl: hint.customAvatarDataUrl }
                  : {}),
              },
            });
            return;
          }
          case "share-guest":
            openGuestShareDialog(threadRef);
            return;
          case "role-profile":
            openRoleProfileDialog({ threadRef, threadTitle: thread.title });
            return;
          case "move-workspace":
            openThreadWorkspaceDialog(threadRef, "project");
            return;
          case "regenerate-title": {
            if (isRegeneratingTitle) return;
            const toast = titleRegenerationToast([
              await regenerateThreadTitle({
                environmentId: threadRef.environmentId,
                input: { threadId: threadRef.threadId },
              }),
            ]);
            if (toast) toastManager.add(toast);
            return;
          }
          case "mark-unread":
            markThreadUnread(threadRef);
            return;
          case "copy-path":
            if (!threadWorkspacePath) {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt("Path unavailable"),
                  description: gt("This thread does not have a workspace path to copy."),
                }),
              );
              return;
            }
            copyPathToClipboard(threadWorkspacePath, { path: threadWorkspacePath });
            return;
          case "copy-branch":
            if (thread.branch) {
              copyBranchToClipboard(thread.branch, { branch: thread.branch });
            }
            return;
          case "copy-thread":
            void copyThreadReference(
              threadChipCopyTarget(threadRef, thread.title, configuredHostedAppUrl(), m),
            );
            return;
          case "copy-thread-id":
            copyThreadIdToClipboard(thread.id, { threadId: thread.id });
            return;
          case "archive": {
            if (confirmThreadArchive) {
              const confirmed = await settlePromise(() =>
                api.dialogs.confirm(gt('Archive thread "{title}"?', { title: thread.title })),
              );
              if (confirmed._tag === "Failure" || !confirmed.value) return;
            }
            let didArchive = false;
            const result = await archiveThread(threadRef, {
              onArchived: () => {
                didArchive = true;
              },
            });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: didArchive
                    ? gt("Thread archived, but navigation failed")
                    : gt("Failed to archive thread"),
                  description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
                }),
              );
              return;
            }
            return;
          }
          case "delete": {
            if (confirmThreadDelete) {
              const confirmed = await settlePromise(() =>
                api.dialogs.confirm(
                  [
                    gt('Delete thread "{title}"?', { title: thread.title }),
                    gt("This permanently clears conversation history for this thread."),
                  ].join("\n"),
                  { variant: "destructive" },
                ),
              );
              if (confirmed._tag === "Failure" || !confirmed.value) return;
            }
            const result = await deleteThread(threadRef);
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt("Failed to delete thread"),
                  description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
                }),
              );
              return;
            }
            return;
          }
          default:
            return;
        }
      })();
    },
  );
  const handleSearchResultContextMenu = useStableCallback(
    (threadRef: ScopedThreadRef, position: { x: number; y: number }, source: ContextMenuSource) =>
      handleThreadContextMenu(threadRef, position, source, true),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window keydown for thread navigation shortcuts using the current thread list
  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || isCommandPaletteOpen() || isModelPickerOpen()) {
        return;
      }
      const command = resolveShortcutCommand(event, keybindings, {
        platform: navigator.platform,
        context: threadShortcutContext(routeThreadRef),
      });
      const navigateToRowKey = (targetRowKey: string | null) => {
        if (!targetRowKey) return false;
        const targetDraftId = draftIdByRowKey.get(targetRowKey);
        const targetThread = visibleThreadByKey.get(targetRowKey);
        if (targetDraftId === undefined && !targetThread) return false;
        event.preventDefault();
        event.stopPropagation();
        if (targetDraftId !== undefined) navigateToDraft(targetDraftId);
        else if (targetThread)
          navigateToThread(scopeThreadRef(targetThread.environmentId, targetThread.id));
        return true;
      };
      const traversalDirection = threadTraversalDirectionFromCommand(command);
      if (traversalDirection !== null) {
        navigateToRowKey(
          resolveAdjacentThreadId({
            threadIds: orderedRowKeys,
            currentThreadId: routeRowKey,
            direction: traversalDirection,
          }),
        );
        return;
      }
      const jumpIndex = threadJumpIndexFromCommand(command ?? "");
      if (jumpIndex === null) return;
      navigateToRowKey(orderedRowKeys[jumpIndex] ?? null);
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [
    draftIdByRowKey,
    keybindings,
    navigateToDraft,
    navigateToThread,
    orderedRowKeys,
    routeRowKey,
    routeThreadRef,
    visibleThreadByKey,
  ]);

  const showJumpHints = useThreadJumpHintsVisible(keybindings, routeThreadRef);
  const draftJumpLabelById = showJumpHints
    ? new Map(
        listedDraftIds.flatMap((id) => {
          const label = jumpLabelByKey.get(`draft:${id}`);
          return label ? [[id, label] as const] : [];
        }),
      )
    : null;

  const handleNewThreadClick = (event?: ReactMouseEvent) => {
    if (
      !(event?.shiftKey ?? false) &&
      departmentFilterModel.activeDepartmentChip &&
      departmentFilterModel.projectGroup
    ) {
      startThreadInDepartment(
        departmentFilterModel.projectGroup,
        departmentFilterModel.activeDepartmentChip.department.id,
      );
      return;
    }
    const scopedProjectRef = resolveScopedNewThreadProjectRef({
      shiftKey: event?.shiftKey ?? false,
      // The folder sidebar's header button always opens the picker.
      scopedProjectGroups: boringSidebarEnabled ? [] : scopedProjectGroups,
      viewed: newThreadContext.activeThread ?? newThreadContext.activeDraftThread,
    });
    if (scopedProjectRef) {
      if (isMobile) setOpenMobile(false);
      void handleNewThread(scopedProjectRef);
      return;
    }
    if (
      shouldCreateNewThreadInCurrentProject(
        event?.shiftKey ?? false,
        scopeGroups.length,
        projectGroups.length,
      )
    ) {
      if (isMobile) setOpenMobile(false);
      // With no current or open project, such as when every project is archived, pick one.
      void startNewThreadFromContext({
        activeDraftThread: newThreadContext.activeDraftThread,
        activeThread: newThreadContext.activeThread ?? undefined,
        defaultProjectRef: newThreadContext.defaultProjectRef,
        handleNewThread,
      }).then((started) => {
        if (!started) openCommandPalette({ open: "new-thread-in" });
      });
      return;
    }
    if (isMobile) setOpenMobile(false);
    openCommandPalette({ open: "new-thread-in" });
  };

  const projectRailEnabled = useProjectRailEnabled();
  const showProjectRail = projectRailEnabled && scopeGroups.length > 0;
  const projectOverviewActionsRef = useRef<ProjectRailOverviewActions | null>(null);
  const orderedRailScopeKeys = orderProjectRailGroups(scopeGroups).ordered.map(
    (group) => group.projectKey,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- global Alt+0..9 project-rail keyboard shortcuts
  useEffect(() => {
    if (!showProjectRail) return;
    const onProjectRailKeyDown = (event: KeyboardEvent) => {
      const blocked =
        isCommandPaletteOpen() || isModelPickerOpen() || isEditableFocused(event.target);
      const action = resolveProjectRailShortcutAction(event, orderedRailScopeKeys, blocked);
      if (!action) return;
      event.preventDefault();
      if (action.kind === "all") {
        if (projectScopeKeys.length === 0) {
          projectOverviewActionsRef.current?.toggle();
        } else {
          handleFilterProjectScope(null);
        }
        return;
      }
      if (action.kind === "project") {
        handleFilterProjectScope(action.scopeKey);
      }
    };
    window.addEventListener("keydown", onProjectRailKeyDown);
    return () => window.removeEventListener("keydown", onProjectRailKeyDown);
  }, [handleFilterProjectScope, orderedRailScopeKeys, projectScopeKeys.length, showProjectRail]);

  const newThreadShortcutLabel =
    shortcutLabelForCommand(keybindings, "chat.new") ??
    (shouldCreateNewThreadInCurrentProject(false, scopeGroups.length, projectGroups.length)
      ? shortcutLabelForCommand(keybindings, "chat.newLocal")
      : undefined);
  const singleProjectForEmptyDepartment = !departmentFilterModel.visible
    ? scopedProjectGroups.length === 1
      ? scopedProjectGroups[0]!
      : !hasProjectFolders && projectGroups.length === 1
        ? projectGroups[0]!
        : null
    : null;
  const newThreadInProjectShortcutLabel = shortcutLabelForCommand(keybindings, "chat.newLocal");
  const windowEntries = isSearchingThreads
    ? []
    : (() => {
        const renderThreadRow = (
          thread: EnvironmentThreadShell,
          section: SidebarSection,
          // The tree row of the project folder this row sits in.
          folderRow?: string,
          overrides?: {
            readonly subtitlePreview?: string | null;
            readonly forceCard?: boolean;
            readonly disableSortable?: boolean;
          },
        ): SidebarWindowThread => {
          const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
          const isCard =
            overrides?.forceCard === true ||
            section === "active" ||
            section === "pinned" ||
            section === "working";
          const rowVariant =
            overrides?.forceCard === true
              ? "card"
              : folderRow
                ? folderRowsMultiline
                  ? "folder-multiline"
                  : "folder"
                : isCard
                  ? "card"
                  : "slim";
          const navigationParent =
            overrides?.forceCard === true
              ? undefined
              : (folderRow ??
                (section === "working" || section === "snoozed" || section === "settled"
                  ? `shelf:${section}`
                  : undefined));
          return {
            kind: "thread" as const,
            key: threadKey,
            parent: navigationParent,
            variant: rowVariant,
            render: () => (
              <SidebarSortableRow
                key={threadKey}
                sortableId={threadKey}
                contextDrag={isContextDrag}
                sortableDisabled={
                  overrides?.disableSortable === true ||
                  renamingThreadKey === threadKey ||
                  !draggableThreadKeys.has(threadKey) ||
                  optimisticDrop !== null
                }
                thread={thread}
                variant={rowVariant}
                layout={rowLayout}
                navigationParent={navigationParent}
                variantAction={
                  section === "snoozed" ? "unsnooze" : section === "settled" ? "unsettle" : "settle"
                }
                settlementSupported={serverConfigs.has(thread.environmentId)}
                snoozeSupported={serverConfigs.has(thread.environmentId)}
                pinningSupported={serverConfigs.has(thread.environmentId)}
                isPinned={thread.pinnedAt != null}
                dropVerb={
                  dragState?.activeKey === threadKey
                    ? resolveSidebarDropVerb(dragState.activeSection, dragTargetSection)
                    : null
                }
                dragOverPinned={
                  dragState?.activeKey === threadKey && dragTargetSection === "pinned"
                }
                sweepAction={actionSweep?.keys.has(threadKey) ? actionSweep.action : null}
                snoozeWakeLabelText={
                  section === "snoozed" && thread.snoozedUntil != null
                    ? snoozeWakeLabel(
                        thread.snoozedUntil,
                        { now: new Date().toISOString() },
                        messages,
                      )
                    : null
                }
                wokeAt={threadWokeAt(thread, { now: snoozeNow })}
                isActive={routeRowThreadKey === threadKey}
                revealRef={routeRowThreadKey === threadKey ? revealActiveRow : undefined}
                isRouteThread={routeThreadKey === threadKey}
                readOpensPullRequestsInRightPanel={readOpensPullRequestsInRightPanel}
                jumpLabel={showJumpHints ? (jumpLabelByKey.get(threadKey) ?? null) : null}
                environmentLabel={environmentLabelById.get(thread.environmentId) ?? null}
                environmentMachine={environmentMachineById.get(thread.environmentId) ?? "server"}
                project={projectByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null}
                projectDisplayName={
                  projectDisplayNameByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null
                }
                projectScopeKey={
                  pickableProjectScopeKeyByKey.get(`${thread.environmentId}:${thread.projectId}`) ??
                  null
                }
                isScopedToProject={
                  singleScopedProjectKey !== null &&
                  pickableProjectScopeKeyByKey.get(
                    `${thread.environmentId}:${thread.projectId}`,
                  ) === singleScopedProjectKey
                }
                onFilterProject={handleFilterProjectScope}
                providerEntryByInstanceId={
                  providerEntriesByEnvironment.get(thread.environmentId) ?? EMPTY_PROVIDER_ENTRIES
                }
                timestampFormat={timestampFormat}
                onThreadClick={handleThreadClickStable}
                onThreadActivate={navigateToThread}
                onStartRename={startThreadRename}
                onRenameTitleChange={setRenamingTitle}
                onCommitRename={commitThreadRename}
                onCancelRename={cancelThreadRename}
                isRenaming={renamingThreadKey === threadKey}
                renamingTitle={renamingThreadKey === threadKey ? renamingTitle : ""}
                onContextMenu={handleThreadContextMenu}
                onSettle={attemptSettleStable}
                onActionSweepStart={startActionSweep}
                onUnsettle={attemptUnsettle}
                onSnooze={attemptSnooze}
                onUnsnooze={attemptUnsnooze}
                onUnpin={attemptUnpin}
                onAcknowledgeWoke={acknowledgeWoke}
                onMarkRead={handleMarkRowRead}
                subtitlePreview={overrides?.subtitlePreview}
                onFileDropThreads={handleThreadFileDrop}
                {...sidebarCharacterHints.get(threadKey)}
              />
            ),
          };
        };
        if (activeFilteredThreads !== null) {
          return activeFilteredThreads.map((thread) => {
            const projectDisplayName =
              projectDisplayNameByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null;
            return renderThreadRow(thread, "active", undefined, {
              forceCard: true,
              disableSortable: true,
              subtitlePreview:
                statusFilter === "unread" || statusFilter === "recent"
                  ? resolveUnreadRowPreview(thread, projectDisplayName)
                  : null,
            });
          });
        }
        const from = isContextDrag ? null : (dragState?.activeSection ?? null);
        const items: SidebarWindowEntry[] = [
          <SidebarDraftBlock
            key="draft-sessions"
            draftIds={draftIds}
            routeDraftComposer={routeDraftComposer}
            terminalLabels={draftTerminalLabels}
            jumpLabelByDraftId={draftJumpLabelById}
            projectByKey={projectByKey}
            projectDisplayNameByKey={projectDisplayNameByKey}
            routeDraftId={routeDraftIdForRows}
            onNavigateToDraft={navigateToDraft}
            onDraftContextMenu={handleDraftContextMenu}
          />,
        ];
        for (const item of sidebarListItems) {
          if (item.kind === "thread") {
            // Folders draw active rows in their own place below.
            if (projectFolders !== null && item.section === "active") continue;
            items.push(renderThreadRow(threadByKey.get(item.key)!, item.section));
            continue;
          }
          if (projectFolders !== null && item.marker === "active-placeholder") {
            for (const folder of projectFolders) {
              items.push(
                <SidebarProjectFolderHeader
                  key={`project-folder:${folder.group.projectKey}`}
                  group={folder.group}
                  collapsed={folder.collapsed}
                  hiddenThreads={folder.hiddenThreads}
                  onToggle={toggleProjectFolder}
                  onNewThread={startThreadInProjectFolder}
                  onOpenWorkflowBoard={(group) =>
                    setWorkflowBoardTarget({
                      scope: "project",
                      projectGroup: group,
                      departmentId: null,
                    })
                  }
                  onNewDepartment={(group) => setDepartmentWizardGroup(group)}
                  onContextMenu={handleProjectFolderContextMenu}
                />,
              );
              const { departmentLayout } = folder;
              if (departmentLayout.departments.length === 0) {
                for (const thread of departmentLayout.unassignedThreads) {
                  items.push(
                    renderThreadRow(thread, "active", sidebarFolderRowId(folder.group.projectKey)),
                  );
                }
              } else {
                for (const bucket of departmentLayout.departments) {
                  const dept = bucket.department;
                  items.push(
                    <LiveSidebarDepartmentHeader
                      key={`department:${dept.id}`}
                      department={dept}
                      threadCount={bucket.threads.length}
                      hiddenThreads={bucket.hiddenThreads}
                      muteAgentTriggeredCompletions={muteAgentTriggeredCompletions}
                      onToggle={toggleDepartment}
                      onOpenRoom={openDepartmentRoom}
                      onOpenWorkflowBoard={(department) =>
                        setWorkflowBoardTarget({
                          scope: "department",
                          projectGroup: folder.group,
                          departmentId: department.id,
                        })
                      }
                      onNewThread={(deptId) => startThreadInDepartment(folder.group, deptId)}
                      onContextMenu={handleDepartmentContextMenu}
                    />,
                  );
                  for (const thread of bucket.visibleThreads) {
                    items.push(renderThreadRow(thread, "active", `department:${dept.id}`));
                  }
                }
                for (const thread of departmentLayout.unassignedThreads) {
                  items.push(
                    renderThreadRow(thread, "active", sidebarFolderRowId(folder.group.projectKey)),
                  );
                }
              }
            }
            continue;
          }
          switch (item.marker) {
            case "pinned-header":
              items.push(
                <SidebarDragBoundary
                  key="pinned-header"
                  marker="pinned-header"
                  label={gt("Pinned", { $context: "sidebar section" })}
                  visible={from !== null}
                  isDropTarget={dragTargetSection === "pinned"}
                />,
              );
              break;
            case "pinned-divider":
              items.push(
                <SidebarDragBoundary
                  key="pinned-divider"
                  marker="pinned-divider"
                  label={gt("Active", { $context: "sidebar section" })}
                  visible={from !== null}
                  isDropTarget={dragTargetSection === "active"}
                />,
              );
              break;
            case "active-placeholder":
              items.push(
                <SidebarSectionPlaceholder
                  key="active-placeholder"
                  marker="active-placeholder"
                  label={gt("Active", { $context: "sidebar section" })}
                  showHint={
                    from !== null &&
                    (activeThreads.length === 0 ||
                      (from === "active" &&
                        activeThreads.length === 1 &&
                        dragTargetSection !== null &&
                        dragTargetSection !== "active"))
                  }
                  isDropTarget={dragTargetSection === "active"}
                />,
              );
              break;
            case "working-header":
              items.push(
                <SidebarSectionHeader
                  key="working-shelf-header"
                  marker="working-header"
                  className="mt-auto"
                  label={gt("Working", { $context: "sidebar section" })}
                  count={workingThreads.length}
                  toggle={{
                    expanded: workingShelfExpanded,
                    onToggle: toggleWorkingShelf,
                  }}
                />,
              );
              break;
            case "snoozed-header":
              items.push(
                <SidebarSectionHeader
                  key="snoozed-shelf-header"
                  marker="snoozed-header"
                  className={cn(workingThreads.length === 0 && "mt-auto")}
                  label={gt("Snoozed", { $context: "sidebar section" })}
                  count={snoozedThreads.length}
                  toggle={{
                    expanded: snoozedShelfExpanded,
                    onToggle: toggleSnoozedShelf,
                  }}
                />,
              );
              break;
            case "settled-header":
              items.push(
                <SidebarSectionHeader
                  key="settled-shelf-header"
                  marker="settled-header"
                  className={cn(workingThreads.length + snoozedThreads.length === 0 && "mt-auto")}
                  label={gt("Settled", { $context: "sidebar section" })}
                  count={settledCount}
                  dragging={from !== null}
                  isDropTarget={dragTargetSection === "settled"}
                  toggle={{
                    expanded: settledShelfExpanded,
                    onToggle: toggleSettledShelf,
                  }}
                />,
              );
              break;
            case "settled-placeholder":
              items.push(
                <SidebarSectionPlaceholder
                  key="settled-placeholder"
                  marker="settled-placeholder"
                  label={gt("Settled", { $context: "sidebar section" })}
                  showHint={
                    from !== null &&
                    (renderedSettledThreads.length === 0 ||
                      (from === "settled" &&
                        renderedSettledThreads.length === 1 &&
                        dragTargetSection !== null &&
                        dragTargetSection !== "settled"))
                  }
                  isDropTarget={dragTargetSection === "settled"}
                />,
              );
              break;
          }
        }
        if (settledShelfExpanded && hiddenSettledCount > 0)
          items.push(
            <li className="list-none" key="settled-more">
              <button
                type="button"
                data-sidebar-row="settled:more"
                data-sidebar-parent="shelf:settled"
                aria-disabled={olderSettledShelf.loading}
                onClick={() => {
                  if (olderSettledShelf.loading) return;
                  olderSettledShelf.retry();
                  showMoreSettled();
                }}
                className="flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground aria-disabled:cursor-default"
              >
                {/* Plus means "add", so revealing more uses a chevron. */}
                <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
                {olderSettledShelf.loading
                  ? gt("Loading")
                  : olderSettledShelf.failed
                    ? gt("Could not load older threads. Retry")
                    : gt("{count, plural, one {Show {count} more} other {Show {count} more}}", {
                        count: Math.min(hiddenSettledCount, SETTLED_TAIL_PAGE_COUNT),
                      })}
              </button>
            </li>,
          );
        return items;
      })();

  return (
    <SidebarFolderDrop>
      <SidebarChromeHeader isElectron={isElectron} />
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {showProjectRail ? (
          <LiveSidebarProjectRail
            scopeGroups={scopeGroups}
            selectedScopeKeys={projectScopeKeys}
            threads={listedThreads}
            delegatedUnderParent={delegatedUnderParent}
            muteAgentTriggeredCompletions={muteAgentTriggeredCompletions}
            activeThreadKey={routeRowThreadKey}
            overviewActionsRef={projectOverviewActionsRef}
            onSelectAll={() => setProjectScopeKeys([])}
            onSelectProject={(scopeKey) => setProjectScopeKeys([scopeKey])}
            onToggleProject={toggleProjectScopeKey}
            onSelectRecentThread={handleSelectRecentOverviewThread}
            onRecentThreadContextMenu={handleSearchResultContextMenu}
            onProjectContextMenu={handleProjectFolderContextMenu}
            onAddProject={openAddProjectCommandPalette}
          />
        ) : null}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <SidebarContent
            ref={sidebarContentRef}
            className="min-h-full"
            fixedHeader={
              <SidebarGroup className="z-[1]">
                <SidebarThreadHeader
                  hasProjects={projectGroups.length > 0}
                  projectScope={
                    <Combobox
                      items={projectScopeItems}
                      filteredItems={filteredProjectScopeItems}
                      autoHighlight
                      itemToStringLabel={(item) => item.label}
                      isItemEqualToValue={(a, b) => a.value === b.value}
                      open={projectScopeMenuState.open}
                      onOpenChange={(open, eventDetails) => {
                        if (eventDetails.isCanceled) return;
                        if (open) suppressNextScopeChangeRef.current = false;
                        dispatchProjectScopeMenu({ type: "open-changed", open });
                      }}
                      onItemHighlighted={(item) => {
                        highlightedProjectScopeKeyRef.current = item?.value ?? null;
                      }}
                      value={selectedProjectScopeItem}
                      onValueChange={(item, eventDetails) => {
                        if (suppressNextScopeChangeRef.current) {
                          suppressNextScopeChangeRef.current = false;
                          return;
                        }
                        if (!item) return;
                        if (item.value === ADD_PROJECT_SCOPE_ITEM_VALUE) {
                          dispatchProjectScopeMenu({ type: "open-changed", open: false });
                          openAddProjectCommandPalette();
                        } else if (item.value === "all") {
                          setProjectScopeKeys([]);
                        } else if (
                          eventDetails.event instanceof MouseEvent &&
                          eventDetails.event.shiftKey
                        ) {
                          // Canceling skips Base UI's commit, which would freeze the search query, and its close.
                          eventDetails.cancel();
                          toggleProjectScopeKey(item.value);
                        } else {
                          setProjectScopeKeys([item.value]);
                        }
                      }}
                    >
                      <ComboboxTrigger
                        render={
                          <SidebarHeaderIconButton
                            label={
                              scopedProjectGroups.length > 0
                                ? gt("Projects: {projects}", {
                                    projects: scopedProjectGroups
                                      .map((project) => project.displayName)
                                      .join(", "),
                                  })
                                : gt("Projects")
                            }
                          />
                        }
                      >
                        {scopedProjectGroups.length > 1 ? (
                          <span className="flex shrink-0">
                            {scopedProjectGroups.slice(0, 2).map((project, index) => (
                              <span
                                key={project.projectKey}
                                className={
                                  index === 0
                                    ? "flex"
                                    : "-ml-1 flex rounded-[25%] bg-sidebar ring-2 ring-sidebar"
                                }
                              >
                                <ProjectFavicon project={project} className="size-3.5" />
                              </span>
                            ))}
                          </span>
                        ) : scopedProjectGroups[0] ? (
                          <span className="flex shrink-0">
                            <ProjectFavicon project={scopedProjectGroups[0]} className="size-4" />
                          </span>
                        ) : (
                          <FolderIcon className="size-4" />
                        )}
                      </ComboboxTrigger>
                      {/* Refocusing the trigger after a pointer close shows its focus ring and opens its tooltip. */}
                      <ComboboxPopup
                        align="start"
                        collisionAvoidance={{ side: "flip", align: "shift" }}
                        className="w-[min(18rem,var(--available-width))] overflow-hidden"
                        finalFocus={(closeType) => closeType === "keyboard"}
                      >
                        <ComboboxSearchInput
                          aria-label={gt("Search projects")}
                          placeholder={gt("Search projects...")}
                          value={projectScopeMenuState.query}
                          onKeyDown={(event) => {
                            if (
                              event.defaultPrevented ||
                              event.nativeEvent.isComposing ||
                              event.keyCode === 229
                            ) {
                              return;
                            }
                            const scopeKey = highlightedProjectScopeKeyRef.current;
                            const project = scopeKey ? projectGroupByScopeKey.get(scopeKey) : null;
                            // The thread pin shortcut pins the highlighted project here.
                            if (
                              project &&
                              canPinProject(project) &&
                              isProjectPinShortcut(event, keybindings)
                            ) {
                              event.preventDefault();
                              event.stopPropagation();
                              toggleProjectGroupPin(project);
                              return;
                            }
                            if (event.ctrlKey || event.altKey || event.metaKey) return;
                            if (event.shiftKey && event.key === "Enter") {
                              if (!project) return;
                              event.preventDefault();
                              toggleProjectScopeKey(project.projectKey);
                              return;
                            }
                            if (
                              event.key !== "ContextMenu" &&
                              !(event.shiftKey && event.key === "F10")
                            ) {
                              return;
                            }
                            if (project) handleProjectSettings(event, project);
                          }}
                          onChange={(event) =>
                            dispatchProjectScopeMenu({
                              type: "query-changed",
                              query: event.target.value,
                            })
                          }
                        />
                        <ComboboxEmpty>
                          <T>No matching projects.</T>
                        </ComboboxEmpty>
                        <ComboboxList aria-multiselectable>
                          {(item: (typeof projectScopeItems)[number]) => {
                            if (item.value === ADD_PROJECT_SCOPE_ITEM_VALUE) {
                              return (
                                <ComboboxItem key={item.value} hideIndicator value={item}>
                                  <FolderPlusIcon className="size-4 shrink-0" />
                                  <span className="min-w-0 truncate text-sm">{item.label}</span>
                                  {/* Keeps "Add project" as tall as the project rows. */}
                                  <span className="ml-auto size-7 shrink-0 sm:size-6" />
                                </ComboboxItem>
                              );
                            }
                            const project = projectGroupByScopeKey.get(item.value) ?? null;
                            const isSelected = project
                              ? projectScopeKeys.includes(item.value)
                              : projectScopeKeys.length === 0;
                            return (
                              <ComboboxItem
                                key={item.value}
                                hideIndicator
                                value={item}
                                aria-selected={isSelected}
                                // The icon badge marks selection; Base UI's single value would shade one row.
                                data-selected={undefined}
                                onContextMenu={(event) => {
                                  if (project) handleProjectSettings(event, project);
                                }}
                              >
                                <ProjectScopeRowIcon isSelected={isSelected}>
                                  {project ? (
                                    <ProjectFavicon project={project} className="size-4 shrink-0" />
                                  ) : (
                                    <FolderIcon className="size-4 shrink-0" />
                                  )}
                                </ProjectScopeRowIcon>
                                <span className="min-w-0 truncate text-sm">{item.label}</span>
                                {project && showProjectEnvironments ? (
                                  <ProjectEnvironmentBadge
                                    group={project}
                                    primaryEnvironmentId={primaryEnvironmentId}
                                    machineByEnvironmentId={environmentMachineById}
                                  />
                                ) : null}
                                {project ? (
                                  <ProjectRowActions
                                    archive={
                                      canPinProject(project) ? (
                                        <ProjectArchiveButton
                                          name={project.displayName}
                                          onArchive={() => void archiveProjectGroup(project)}
                                        />
                                      ) : null
                                    }
                                    pin={
                                      canPinProject(project) ? (
                                        <ProjectPinButton
                                          name={project.displayName}
                                          pinned={project.pinned}
                                          shortcutLabel={shortcutLabelForCommand(
                                            keybindings,
                                            "thread.pin",
                                          )}
                                          onToggle={() => toggleProjectGroupPin(project)}
                                        />
                                      ) : null
                                    }
                                    settings={
                                      <Button
                                        size="icon-xs"
                                        variant="ghost-muted"
                                        tabIndex={-1}
                                        aria-hidden="true"
                                        title={gt("Project settings for {project}", {
                                          project: project.displayName,
                                        })}
                                        onPointerDown={(event) => event.stopPropagation()}
                                        onClick={(event) => {
                                          void handleProjectSettings(event, project);
                                        }}
                                      >
                                        <SettingsIcon className="size-3.5" />
                                      </Button>
                                    }
                                  />
                                ) : (
                                  // Keeps "All projects" as tall as the project rows.
                                  <span className="ml-auto size-7 shrink-0 sm:size-6" />
                                )}
                              </ComboboxItem>
                            );
                          }}
                        </ComboboxList>
                      </ComboboxPopup>
                    </Combobox>
                  }
                  onNewEmptyDepartment={
                    singleProjectForEmptyDepartment
                      ? () =>
                          setEmptyDepartmentTarget({
                            group: singleProjectForEmptyDepartment,
                            initialName: "",
                          })
                      : undefined
                  }
                  newEmptyDepartmentLabel={
                    singleProjectForEmptyDepartment
                      ? gt("New empty department in {project}", {
                          project: singleProjectForEmptyDepartment.displayName,
                        })
                      : undefined
                  }
                  onNewThread={handleNewThreadClick}
                  newThreadDisabled={projects.length === 0}
                  newThreadShortcutLabel={newThreadShortcutLabel}
                  newThreadInProjectShortcutLabel={newThreadInProjectShortcutLabel}
                  showNewThreadInProjectHint={
                    !shouldCreateNewThreadInCurrentProject(
                      false,
                      scopeGroups.length,
                      projectGroups.length,
                    )
                  }
                  searchInputRef={threadSearchInputRef}
                  searchQuery={threadSearchQuery}
                  onSearchQueryChange={(value) => {
                    setThreadSearchQuery(value);
                    setSearchHighlightKey(null);
                  }}
                  onSearchKeyDown={handleThreadSearchKeyDown}
                  isSearching={isSearchingThreads}
                  searchResultCount={threadSearchResults.length}
                  activeSearchResultIndex={activeSearchResultIndex}
                  onClearSearch={clearThreadSearch}
                />
                {departmentFilterModel.visible ? (
                  <LiveSidebarDepartmentFilterBar
                    input={departmentFilterInput}
                    onSelectFilter={(target) =>
                      setDepartmentFilter(
                        toggleSidebarDepartmentFilter(departmentFilterModel.activeFilter, target),
                      )
                    }
                    onOpenDepartmentRoom={openDepartmentRoom}
                    onNewThreadInDepartment={(departmentId) => {
                      if (!departmentFilterModel.projectGroup) return;
                      startThreadInDepartment(departmentFilterModel.projectGroup, departmentId);
                    }}
                    onNewEmptyDepartment={
                      departmentFilterModel.projectGroup
                        ? () => {
                            const group = departmentFilterModel.projectGroup;
                            if (!group) return;
                            setEmptyDepartmentTarget({ group, initialName: "" });
                          }
                        : undefined
                    }
                    onDepartmentContextMenu={handleDepartmentContextMenu}
                  />
                ) : null}
                {!isSearchingThreads ? (
                  <SidebarStatusFilterBar
                    filter={statusFilter}
                    unreadCount={statusFilterModel.unreadCount}
                    runningCount={statusFilterModel.runningCount}
                    jumpTarget={statusFilterModel.jumpTarget}
                    jumpProjectName={
                      statusFilterModel.jumpTarget
                        ? (projectDisplayNameByKey.get(
                            `${statusFilterModel.jumpTarget.threadRef.environmentId}:${statusFilterModel.jumpTarget.projectId}`,
                          ) ?? null)
                        : null
                    }
                    onFilterChange={setStatusFilter}
                    onMarkAllRead={handleMarkAllUnreadRead}
                    onJumpToLatest={handleJumpToLatestDing}
                  />
                ) : null}
              </SidebarGroup>
            }
          >
            <SidebarGroup className="flex-1" role="presentation">
              {isSearchingThreads ? null : <SidebarAttentionSection />}
              {isSearchingThreads ? (
                threadSearchResults.length > 0 ? (
                  <TooltipProvider
                    key="sidebar-thread-search-tooltips-150"
                    delay={150}
                    closeDelay={0}
                    timeout={400}
                  >
                    <SharedTooltipProvider delay={150}>
                      <DndContext
                        sensors={dndSensors}
                        autoScroll={false}
                        onDragStart={(event) => {
                          contextDragKeyRef.current = String(event.active.id);
                        }}
                      >
                        <ul
                          ref={searchResultsListRef}
                          id="sidebar-thread-search-results"
                          role="listbox"
                          aria-label={gt("Thread search results")}
                          className="flex flex-col gap-px"
                        >
                          {threadSearchResults.map((thread, index) => {
                            const threadKey = scopedThreadKey(
                              scopeThreadRef(thread.environmentId, thread.id),
                            );
                            return (
                              <SidebarSearchResultRow
                                isSettled={settledThreadKeys.has(threadKey)}
                                key={threadKey}
                                thread={thread}
                                project={
                                  projectByKey.get(`${thread.environmentId}:${thread.projectId}`) ??
                                  null
                                }
                                projectDisplayName={
                                  projectDisplayNameByKey.get(
                                    `${thread.environmentId}:${thread.projectId}`,
                                  ) ?? null
                                }
                                environmentLabel={
                                  environmentLabelById.get(thread.environmentId) ?? null
                                }
                                environmentMachine={
                                  environmentMachineById.get(thread.environmentId) ?? "server"
                                }
                                providerEntryByInstanceId={
                                  providerEntriesByEnvironment.get(thread.environmentId) ??
                                  EMPTY_PROVIDER_ENTRIES
                                }
                                isHighlighted={activeSearchResultIndex === index}
                                isRouteActive={routeRowThreadKey === threadKey}
                                resultId={threadSearchResultId(index)}
                                searchMatch={
                                  threadSearchMatchByKey.get(
                                    threadSearchMatchKey({
                                      environmentId: thread.environmentId,
                                      threadId: thread.id,
                                    }),
                                  ) ?? null
                                }
                                searchQuery={threadSearchQuery}
                                searchMatchQuery={threadSearch.query}
                                onHighlight={() => setActiveSearchResultIndex(index)}
                                onSelect={() => selectThreadSearchResult(thread)}
                                onContextMenu={handleSearchResultContextMenu}
                                onFileDropThreads={handleThreadFileDrop}
                              />
                            );
                          })}
                        </ul>
                      </DndContext>
                    </SharedTooltipProvider>
                  </TooltipProvider>
                ) : (
                  <p
                    role="status"
                    className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground"
                  >
                    {threadSearch.isPending
                      ? gt("Searching thread messages…")
                      : threadSearch.failed
                        ? gt("Couldn't search thread messages")
                        : gt("No threads found")}
                  </p>
                )
              ) : null}
              {!isSearchingThreads &&
              statusFilter !== "all" &&
              (activeFilteredThreads?.length ?? 0) === 0 ? (
                <div
                  data-testid="sidebar-status-filter-empty"
                  className="flex flex-col items-center gap-2 px-2 py-8 text-center text-xs text-muted-foreground/70"
                >
                  <span>
                    {statusFilter === "unread"
                      ? gt("All caught up")
                      : statusFilter === "running"
                        ? gt("No running tasks")
                        : gt("No recently completed conversations")}
                  </span>
                  <button
                    type="button"
                    onClick={() => setStatusFilter("all")}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                  >
                    <T>Show all</T>
                  </button>
                </div>
              ) : null}
              {/* A scope can hide every active thread; say so even when its project still has settled ones. */}
              {!isSearchingThreads &&
              statusFilter === "all" &&
              (!hasProjectFolders || departmentFilterModel.activeFilter.kind !== "all") &&
              visibleDraftSessionCount === 0 &&
              pinnedThreads.length +
                activeThreads.length +
                workingThreads.length +
                snoozedThreads.length ===
                0 &&
              (settledCount === 0 || scopedProjectGroups.length > 0) ? (
                <div className="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-muted-foreground/60">
                  {projects.length === 0 ? (
                    <>
                      <span>
                        <T>No projects yet</T>
                      </span>
                      <button
                        type="button"
                        onClick={openAddProjectCommandPalette}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                      >
                        <PlusIcon className="-mx-0.5 size-3" />
                        <T>Add project</T>
                      </button>
                    </>
                  ) : departmentFilterModel.activeFilter.kind !== "all" ? (
                    <>
                      <span>
                        {departmentFilterModel.activeDepartmentChip
                          ? settledCount > 0
                            ? gt("No active threads in {department}", {
                                department:
                                  departmentFilterModel.activeDepartmentChip.department.name,
                              })
                            : gt("No threads in {department} yet", {
                                department:
                                  departmentFilterModel.activeDepartmentChip.department.name,
                              })
                          : gt("No unassigned threads")}
                      </span>
                      <div className="flex flex-wrap items-center justify-center gap-1.5">
                        {departmentFilterModel.activeDepartmentChip &&
                        departmentFilterModel.projectGroup ? (
                          <button
                            type="button"
                            data-testid="sidebar-department-empty-new-thread"
                            onClick={() => {
                              const group = departmentFilterModel.projectGroup;
                              const activeChip = departmentFilterModel.activeDepartmentChip;
                              if (!group || !activeChip) return;
                              startThreadInDepartment(group, activeChip.department.id);
                            }}
                            className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                          >
                            <PlusIcon className="-mx-0.5 size-3" />
                            <span>
                              <T context="sidebar department empty state">New thread here</T>
                            </span>
                          </button>
                        ) : null}
                        <button
                          type="button"
                          onClick={() => setDepartmentFilter(SIDEBAR_DEPARTMENT_FILTER_ALL)}
                          className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                        >
                          <T context="sidebar department empty state">Show all</T>
                        </button>
                      </div>
                    </>
                  ) : scopedProjectGroups.length > 0 ? (
                    <>
                      <span>
                        {settledCount > 0
                          ? scopedProjectGroups.length > 1
                            ? gt("No active threads in these projects")
                            : gt("No active threads in {project}", {
                                project: scopedProjectGroups[0]!.displayName,
                              })
                          : scopedProjectGroups.length > 1
                            ? gt("No threads in these projects yet")
                            : gt("No threads in {project} yet", {
                                project: scopedProjectGroups[0]!.displayName,
                              })}
                      </span>
                      <button
                        type="button"
                        onClick={() => setProjectScopeKeys([])}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                      >
                        <T>Show all projects</T>
                      </button>
                    </>
                  ) : (
                    <T>No threads yet</T>
                  )}
                </div>
              ) : null}
              {!isSearchingThreads ? (
                <TooltipProvider
                  key="sidebar-thread-tooltips-150"
                  delay={150}
                  closeDelay={0}
                  timeout={400}
                >
                  <SharedTooltipProvider delay={150}>
                    <DndContext
                      sensors={dndSensors}
                      autoScroll={isContextDrag ? false : SIDEBAR_AUTO_SCROLL}
                      collisionDetection={dndCollisionDetection}
                      modifiers={dndModifiers}
                      onDragStart={handleThreadDragStart}
                      onDragOver={handleThreadDragOver}
                      onDragEnd={handleThreadDragEnd}
                    >
                      <SidebarSortableContext
                        order={sortableIdsKey}
                        strategy={sidebarSortingStrategy}
                      >
                        <SidebarWindowList
                          attach={attachTreeRef}
                          scope={listMotionScopeKey}
                          retainedKeys={
                            new Set([routeRowThreadKey, dragState?.activeKey, renamingThreadKey])
                          }
                          onWindowCommit={rebaseWindowMotion}
                          data-sidebar-window-dragging={dragState !== null ? "" : undefined}
                          // Presentation flattens VoiceOver's list interaction boundary while preserving descendant
                          // controls.
                          role="presentation"
                          className={cn(
                            "relative flex flex-col gap-px",
                            sidebarListItems.length > 0 && "flex-1",
                            actionSweep !== null && "**:pointer-events-none",
                            // Projected rows (two boundary labels, two hints) extend the scroll range; a range that
                            // shrinks as the target changes clamps scrollTop and flips the target under a still pointer.
                            dragState !== null &&
                              "after:pointer-events-none after:absolute after:inset-x-0 after:-bottom-30 after:h-px after:content-['']",
                          )}
                          entries={windowEntries}
                        />
                      </SidebarSortableContext>
                    </DndContext>
                  </SharedTooltipProvider>
                </TooltipProvider>
              ) : null}
            </SidebarGroup>
          </SidebarContent>
          <SidebarChromeFooter compactUtilityForRail={showProjectRail} />
        </div>
      </div>
      <CharacterAvatarPickerDialog
        target={avatarPickerTarget}
        open={avatarPickerTarget !== null}
        onOpenChange={(open) => {
          if (!open) setAvatarPickerTarget(null);
        }}
      />
      {departmentWizardGroup ? (
        <DepartmentSquadWizardDialog
          open
          onOpenChange={(open) => {
            if (!open && !launchingDepartment) setDepartmentWizardGroup(null);
          }}
          projectName={departmentWizardGroup.displayName}
          submitting={launchingDepartment}
          onSwitchToEmptyDepartment={(initialName) => {
            const targetGroup = departmentWizardGroup;
            setDepartmentWizardGroup(null);
            setEmptyDepartmentTarget({ group: targetGroup, initialName });
          }}
          onSwitchToSpecialistLibrary={() => {
            const targetGroup = departmentWizardGroup;
            setDepartmentWizardGroup(null);
            if (isMobile) setOpenMobile(false);
            openSpecialistTemplateDialog({
              environmentId: targetGroup.environmentId,
              projectId: targetGroup.id,
              projectKey: targetGroup.projectKey,
            });
          }}
          availableProviders={toAvailableProviderModelEntries(
            appAtomRegistry
              .get(environmentPresentations.providersByEnvironmentAtom)
              .get(departmentWizardGroup.environmentId) ?? [],
            serverConfigs.get(departmentWizardGroup.environmentId)?.settings ?? null,
            departmentWizardGroup.id,
          )}
          onSubmit={async ({ draft, silentOnboarding }) => {
            if (launchingDepartment) return;
            const targetGroup = departmentWizardGroup;
            setLaunchingDepartment(true);
            const serverProviders =
              appAtomRegistry
                .get(environmentPresentations.providersByEnvironmentAtom)
                .get(targetGroup.environmentId) ?? [];
            const availableProviders = toAvailableProviderModelEntries(
              serverProviders,
              serverConfigs.get(targetGroup.environmentId)?.settings ?? null,
              targetGroup.id,
            );
            await runDepartmentSquadLaunch(
              {
                environmentId: targetGroup.environmentId,
                projectId: targetGroup.id,
                projectKey: targetGroup.projectKey,
                projectTitle: targetGroup.displayName,
                draft,
                silentOnboarding,
                availableProviders,
                serverProviders,
                navigateToRoom: (roomId) => {
                  if (isMobile) setOpenMobile(false);
                  void router.navigate({ to: "/rooms", search: { room: roomId } });
                },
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
                  setDepartmentWizardGroup(null);
                },
                onFinally: () => {
                  setLaunchingDepartment(false);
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
          projectKey={emptyDepartmentTarget.group.projectKey}
          projectName={emptyDepartmentTarget.group.displayName}
          initialName={emptyDepartmentTarget.initialName}
          onCreated={(department) => {
            expandProjectFolder(emptyDepartmentTarget.group);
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
      {workflowBoardTarget ? (
        <LiveSidebarDepartmentWorkflowBoardDialog
          target={workflowBoardTarget}
          onSelectTarget={setWorkflowBoardTarget}
          projectDepartments={projectDepartments}
          serverConfigs={serverConfigs}
          primaryEnvironmentId={primaryEnvironmentId}
          router={router}
          onOpenRoom={openDepartmentRoom}
          onClose={() => setWorkflowBoardTarget(null)}
        />
      ) : null}
      <Dialog
        open={renamingDepartment !== null}
        onOpenChange={(open) => {
          if (!open) setRenamingDepartment(null);
        }}
      >
        <DialogPopup className="max-w-sm">
          <DialogHeader>
            <DialogTitle>
              <T>Rename department</T>
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <Input
              aria-label={gt("Department name")}
              value={renamingDepartment?.name ?? ""}
              onChange={(event) =>
                setRenamingDepartment((prev) =>
                  prev ? { ...prev, name: event.target.value } : null,
                )
              }
              onKeyDown={(event) => {
                if (event.key === "Enter" && renamingDepartment?.name.trim()) {
                  event.preventDefault();
                  void saveDepartmentName();
                }
              }}
            />
          </DialogPanel>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setRenamingDepartment(null)}>
              <T>Cancel</T>
            </Button>
            <Button disabled={!renamingDepartment?.name.trim()} onClick={saveDepartmentName}>
              <T>Save</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </SidebarFolderDrop>
  );
}
