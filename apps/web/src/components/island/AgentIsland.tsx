import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { formatWorkingDurationLabel } from "@t3tools/client-runtime/state/models";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { ThreadPendingApproval } from "@t3tools/client-runtime/state/thread-requests";
import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import {
  AuthOrchestrationOperateScope,
  type CodexBoostTier,
  type ComputeMode,
  type ComputeModeProfile,
  type ComputeModeProfiles,
  type EnvironmentId,
  type ProviderApprovalDecision,
  type RuntimeRequestId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import type { NotificationMode } from "@t3tools/contracts/settings";
import { isCodexBoostActive } from "@t3tools/shared/codexBoost";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  ArrowRightLeftIcon,
  ArrowUpRightIcon,
  BellIcon,
  BellOffIcon,
  CheckCircle2Icon,
  ClockIcon,
  CpuIcon,
  FolderIcon,
  GaugeIcon,
  MessagesSquareIcon,
  MoonIcon,
  RefreshCwIcon,
  SlidersHorizontalIcon,
  SunIcon,
  ZapIcon,
} from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import {
  getClientSettings,
  updateClientSettings,
  useClientSettings,
  usePrimarySettings,
} from "../../hooks/useSettings";
import { useVisibleSecond } from "../../hooks/useNowSecond";
import { useTheme } from "../../hooks/useTheme";
import { resolveShortcutCommand, shortcutLabelForCommand } from "../../keybindings";
import { dispatchSnapShotComposerFocus } from "../../lib/desktopSnapShot";
import { isEditableFocused } from "../../lib/editableFocus";
import { isPreviewFocused } from "../../lib/previewFocus";
import { isTerminalFocused } from "../../lib/terminalFocus";
import { cn } from "../../lib/utils";
import { isModelPickerOpen, subscribeToModelPickerVisibility } from "../../modelPickerVisibility";
import { selectActiveRightPanel, useRightPanelStore } from "../../rightPanelStore";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../../terminalUiStateStore";
import {
  readEnvironmentShellSequence,
  useProject,
  useQuietThreadShells,
} from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { environmentPresentations } from "../../state/presentation";
import { formatUnreadBadgeCount } from "../../state/rooms/notifications";
import {
  getCurrentRoomsSnapshot,
  markRoomAsRead,
  readActiveRoomId,
  useRoomsBadgeSummary,
} from "../../state/rooms/useRoomsController";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { getThemeColorsForMode, getThemeDefinition } from "../../themePalette";
import {
  hasNotificationSound,
  playUiFeedbackSound,
  unlockNotificationAudio,
} from "../../threadNotifications";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { useUiStateStore } from "../../uiStateStore";
import { pickHighestPrioritySummonTarget } from "../globalSummonLogic";
import { suppressNextSidebarRouteReveal } from "../sidebar/routeReveal";
import { ComposerPendingApprovalActions } from "../chat/ComposerPendingApprovalActions";
import {
  ComputeModeProfileEditor,
  ComputeModeSegmentedControl,
  ProjectComputeModeSegmentedControl,
  useComputeModeMeta,
  useEnvironmentComputeMode,
  useProjectComputeMode,
} from "../computeMode/ComputeModeControls";
import type { SelectableComputeModeModel } from "../computeMode/computeMode.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Kbd } from "../ui/kbd";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  CodexBoostTierSegmentedControl,
  resolveCodexBoostAutoDisable,
  useCodexBoostState,
  type CodexBoostControlMode,
} from "../usage/CodexBoostControls";
import { clearThreadDing, getThreadDingSnapshot } from "../../state/threadDingStore";
import { barColor } from "../usage/UsageLimits";
import "./agentIsland.css";
import {
  collectAgentIslandEnabledBoostEnvironments,
  completionToastEventKey,
  cycleAgentIslandIndex,
  deriveAgentIslandQuota,
  deriveAgentIslandSummary,
  detectNewIslandCompletionToast,
  getActiveThreadAccountContextSnapshot,
  getOptimisticCompletedReadsSnapshot,
  reconcileOptimisticCompletedReads,
  requestActiveThreadAccountSwitch,
  resolveAgentIslandActiveThreadAccountContext,
  resolveAgentIslandCodexBoostEnvironment,
  resolveAgentIslandKeyAction,
  resolveAgentIslandSelectedIndex,
  selectNextAttentionTarget,
  shouldShowAgentIsland,
  subscribeActiveThreadAccountContext,
  subscribeAgentIslandNextAttention,
  subscribeAgentIslandToggle,
  subscribeOptimisticCompletedReads,
  type ActiveThreadAccountContext,
  type ActiveThreadAccountSwitchRequest,
  type AgentIslandAttentionItem,
  type AgentIslandCompletedItem,
  type AgentIslandCompletionToast,
  type AgentIslandEnabledBoostEnvironment,
  type AgentIslandKeyAction,
  type AgentIslandQuotaRow,
  type AgentIslandQuotaSummary,
  type AgentIslandRunningItem,
  type AgentIslandSelection,
  type AgentIslandSummary,
} from "./agentIslandLogic";

const INITIAL_SELECTION: AgentIslandSelection = { key: null, index: 0 };
const HOVER_OPEN_DELAY_MS = 110;
const HOVER_CLOSE_DELAY_MS = 220;
const COMPLETION_TOAST_DURATION_MS = 2800;
const APPROVAL_PULSE_DURATION_MS = 560;

const playApprovalClick = () =>
  void playUiFeedbackSound("click", () =>
    hasNotificationSound(getClientSettings().notificationMode),
  );

function keyActionOf(event: KeyboardEvent): AgentIslandKeyAction | null {
  return resolveAgentIslandKeyAction(event, event.target instanceof Element ? event.target : null);
}

interface AgentIslandFocusContextSnapshot {
  readonly terminalFocus: boolean;
  readonly previewFocus: boolean;
  readonly editableFocus: boolean;
}

function readAgentIslandFocusContext(target?: EventTarget | null): AgentIslandFocusContextSnapshot {
  return {
    terminalFocus: isTerminalFocused(),
    previewFocus: isPreviewFocused(),
    editableFocus: isEditableFocused(
      target ?? (typeof document !== "undefined" ? document.activeElement : null),
    ),
  };
}

function buildAgentIslandShortcutContext(input: {
  readonly focus: AgentIslandFocusContextSnapshot;
  readonly storeTerminalOpen: boolean;
  readonly storePreviewOpen: boolean;
  readonly modelPickerOpen: boolean;
  readonly pathname: string;
}) {
  return {
    terminalFocus: input.focus.terminalFocus,
    terminalOpen: input.focus.terminalFocus || input.storeTerminalOpen,
    previewFocus: input.focus.previewFocus,
    previewOpen: input.focus.previewFocus || input.storePreviewOpen,
    editableFocus: input.focus.editableFocus,
    modelPickerOpen: input.modelPickerOpen,
    usagePageOpen: input.pathname === "/usage",
  };
}

function useThreadNavigation() {
  const navigate = useNavigate();
  return (threadRef: ScopedThreadRef): Promise<void> => {
    suppressNextSidebarRouteReveal(scopedThreadKey(threadRef));
    return Promise.resolve(
      navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) }),
    );
  };
}

function quotaFillColor(row: AgentIslandQuotaRow): string {
  if (row.isLow) return "var(--destructive)";
  return normalizeProviderAccentColor(row.accentColor) ?? barColor(row.driver);
}

/**
 * Single-body Dynamic Island docked in the topbar center: liquid-spring morph on hover/shortcut,
 * cursor spotlight, live multi-provider quota preview, rapid approval queue, and completion micro-toast.
 */
export function AgentIsland({
  hidden = false,
  onSwitchAccount,
}: {
  hidden?: boolean;
  onSwitchAccount?: (request: ActiveThreadAccountSwitchRequest) => void;
}) {
  const shells = useQuietThreadShells();
  const muteAgentTriggeredCompletions = useClientSettings(
    (settings) => settings.muteAgentTriggeredCompletions,
  );
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const optimisticReadByKey = useSyncExternalStore(
    subscribeOptimisticCompletedReads,
    getOptimisticCompletedReadsSnapshot,
    getOptimisticCompletedReadsSnapshot,
  );
  const externalAccountContext = useSyncExternalStore(
    subscribeActiveThreadAccountContext,
    getActiveThreadAccountContextSnapshot,
    getActiveThreadAccountContextSnapshot,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- prunes superseded optimistic read entries once server thread shells advance
  useEffect(() => {
    reconcileOptimisticCompletedReads(
      shells,
      undefined,
      (environmentId) => readEnvironmentShellSequence(environmentId) !== undefined,
    );
  }, [shells]);
  const summary = deriveAgentIslandSummary(shells, {
    muteAgentTriggeredCompletions,
    localLastVisitedAtById,
    optimisticReadByKey,
  });
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const [quotaNow, setQuotaNow] = useState(() => Date.now());
  const quota = deriveAgentIslandQuota(presentations, quotaNow);

  const pathname = useLocation({ select: (location) => location.pathname });
  const roomId = useLocation({
    select: ({ pathname, search }) =>
      (pathname === "/rooms" || pathname === "/rooms/") && typeof search.room === "string"
        ? search.room
        : null,
  });
  const isRooms = pathname === "/rooms" || pathname === "/rooms/";
  const threadMatch = /^\/([^/]+)\/([^/]+)$/.exec(pathname);
  const routeEnvironmentId =
    !isRooms && threadMatch?.[1] && threadMatch[2]
      ? (decodeURIComponent(threadMatch[1]) as EnvironmentId)
      : null;
  const routeThreadId =
    !isRooms && threadMatch?.[1] && threadMatch[2]
      ? (decodeURIComponent(threadMatch[2]) as ThreadId)
      : null;
  const currentThreadKey =
    routeEnvironmentId !== null && routeThreadId !== null
      ? `${routeEnvironmentId}:${routeThreadId}`
      : null;
  const routeInfo = {
    pathname,
    isRooms,
    roomId,
    routeEnvironmentId,
    routeThreadId,
    currentThreadKey,
  };
  const routeThreadRef =
    routeInfo.routeEnvironmentId !== null && routeInfo.routeThreadId !== null
      ? scopeThreadRef(routeInfo.routeEnvironmentId, routeInfo.routeThreadId)
      : null;
  const terminalOpen = useTerminalUiStateStore((state) =>
    routeThreadRef
      ? selectThreadTerminalUiState(state.terminalUiStateByThreadKey, routeThreadRef).terminalOpen
      : false,
  );
  const previewOpen = useRightPanelStore((state) =>
    routeThreadRef
      ? selectActiveRightPanel(state.byThreadKey, routeThreadRef) === "preview"
      : false,
  );
  const modelPickerOpen = useSyncExternalStore(
    subscribeToModelPickerVisibility,
    isModelPickerOpen,
    () => false,
  );
  const [focusContext, setFocusContext] = useState<AgentIslandFocusContextSnapshot>(() =>
    readAgentIslandFocusContext(),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks DOM focus flags so the <Kbd> shortcut hint matches live keydown resolution
  useEffect(() => {
    const syncFocus = () => {
      const next = readAgentIslandFocusContext();
      setFocusContext((prev) =>
        prev.terminalFocus === next.terminalFocus &&
        prev.previewFocus === next.previewFocus &&
        prev.editableFocus === next.editableFocus
          ? prev
          : next,
      );
    };
    const onFocusOut = () => {
      window.queueMicrotask(syncFocus);
    };
    window.addEventListener("focusin", syncFocus, true);
    window.addEventListener("focusout", onFocusOut, true);
    window.addEventListener("blur", syncFocus);
    return () => {
      window.removeEventListener("focusin", syncFocus, true);
      window.removeEventListener("focusout", onFocusOut, true);
      window.removeEventListener("blur", syncFocus);
    };
  }, []);
  const viewingRoomId = routeInfo.isRooms ? readActiveRoomId(routeInfo.roomId) : null;
  const { totalUnread: unreadRoomsCount } = useRoomsBadgeSummary(viewingRoomId);
  const activeAccountContext = resolveAgentIslandActiveThreadAccountContext(
    externalAccountContext,
    routeInfo.currentThreadKey,
    shells,
  );
  const activeEnvironmentId = activeAccountContext?.environmentId ?? routeInfo.routeEnvironmentId;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const computeModeEnvironmentId =
    activeEnvironmentId ?? primaryEnvironmentId ?? [...presentations.keys()][0] ?? null;
  const computeModePresentation =
    computeModeEnvironmentId !== null ? presentations.get(computeModeEnvironmentId) : undefined;
  const computeModeEnvironmentLabel =
    presentations.size > 1 ? (computeModePresentation?.entry.target.label ?? null) : null;
  const computeModeEnvironmentSnapshots = new Map(
    [...presentations.entries()].flatMap(([envId, presentation]) =>
      presentation.serverConfig?.settings
        ? [
            [
              envId,
              {
                mode: presentation.serverConfig.settings.computeMode,
                profiles: presentation.serverConfig.settings.computeModeProfiles,
                settingsRevision: presentation.serverConfig.settingsRevision,
                bootId: presentation.serverConfig.usageAccessRevocationBootId,
              },
            ] as const,
          ]
        : [],
    ),
  );
  const computeModeState = useEnvironmentComputeMode(computeModeEnvironmentId, {
    computeModeOverride: computeModePresentation?.serverConfig?.settings?.computeMode,
    computeModeProfilesOverride:
      computeModePresentation?.serverConfig?.settings?.computeModeProfiles,
    settingsRevisionOverride: computeModePresentation?.serverConfig?.settingsRevision,
    bootIdOverride: computeModePresentation?.serverConfig?.usageAccessRevocationBootId,
    allEnvironmentSnapshotsOverride: computeModeEnvironmentSnapshots,
    managedPolicyOverride: computeModePresentation?.serverConfig?.managedPolicy,
    providersOverride: computeModePresentation?.serverConfig?.providers,
  });
  const activeThreadShell =
    routeInfo.currentThreadKey !== null
      ? shells.find(
          (shell) =>
            scopedThreadKey(scopeThreadRef(shell.environmentId, shell.id)) ===
            routeInfo.currentThreadKey,
        )
      : undefined;
  const activeThreadProject = useProject(
    activeThreadShell
      ? scopeProjectRef(activeThreadShell.environmentId, activeThreadShell.projectId)
      : null,
  );
  const activeProjectId =
    activeThreadProject &&
    !activeThreadProject.isScratch &&
    activeThreadProject.environmentId === computeModeEnvironmentId
      ? activeThreadProject.id
      : null;
  const activeProjectName = activeProjectId !== null ? (activeThreadProject?.title ?? null) : null;
  const projectComputeModeState = useProjectComputeMode(
    activeProjectId !== null ? computeModeEnvironmentId : null,
    activeProjectId,
    {
      settingsOverride: computeModePresentation?.serverConfig?.settings,
      settingsRevisionOverride: computeModePresentation?.serverConfig?.settingsRevision,
      bootIdOverride: computeModePresentation?.serverConfig?.usageAccessRevocationBootId,
      managedPolicyOverride: computeModePresentation?.serverConfig?.managedPolicy,
      providersOverride: computeModePresentation?.serverConfig?.providers,
    },
  );
  const activePillComputeMode =
    computeModeEnvironmentId === null
      ? null
      : activeProjectId !== null && projectComputeModeState.isModeOverridden
        ? projectComputeModeState.computeMode
        : computeModeState.computeMode;
  const activePillComputeModeIsProjectOverride =
    activeProjectId !== null && projectComputeModeState.isModeOverridden;
  const nowMinuteMs = Date.parse(useNowMinute());
  const boostTarget = resolveAgentIslandCodexBoostEnvironment({
    presentations,
    activeEnvironmentId,
    primaryEnvironmentId,
    now: nowMinuteMs,
  });
  const enabledBoostEnvironments = collectAgentIslandEnabledBoostEnvironments({
    presentations,
    now: nowMinuteMs,
  });
  const otherEnabledBoostEnvironments = enabledBoostEnvironments.filter(
    (entry) => entry.environmentId !== boostTarget?.environmentId,
  );
  const boostTargetPresentation = boostTarget
    ? presentations.get(boostTarget.environmentId)
    : undefined;
  const codexBoost = useCodexBoostState(boostTarget?.environmentId ?? null, {
    providersOverride: boostTargetPresentation?.serverConfig?.providers,
    boostModeOverride: boostTargetPresentation?.serverConfig?.settings?.codexBoostMode,
  });
  const showCodexBoost = boostTarget !== null && codexBoost.visible;
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const boostAutoDisablePref = useClientSettings(
    (settings) => settings.codexBoostAutoDisableAtReset,
  );
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const toggleShortcutLabel = shortcutLabelForCommand(keybindings, "agentIsland.toggle", {
    context: buildAgentIslandShortcutContext({
      focus: focusContext,
      storeTerminalOpen: terminalOpen,
      storePreviewOpen: previewOpen,
      modelPickerOpen,
      pathname: routeInfo.pathname,
    }),
  });
  const cardId = useId();
  const gt = useGT();
  const messages = useMessages();
  const openThread = useThreadNavigation();

  const handleSwitchAccount = (request: ActiveThreadAccountSwitchRequest) => {
    if (onSwitchAccount) {
      onSwitchAccount(request);
      return;
    }
    requestActiveThreadAccountSwitch(request);
  };

  const [pinnedOpen, setPinnedOpen] = useState(false);
  const [hoverOpen, setHoverOpen] = useState(false);
  const [selection, setSelection] = useState<AgentIslandSelection>(INITIAL_SELECTION);
  const [pulseActive, setPulseActive] = useState(false);
  const [completionToast, setCompletionToast] = useState<AgentIslandCompletionToast | null>(null);
  const [refreshingQuota, setRefreshingQuota] = useState(false);
  const [boostPending, setBoostPending] = useState(false);
  const [seenBoostEnvId, setSeenBoostEnvId] = useState<EnvironmentId | null>(
    boostTarget?.environmentId ?? null,
  );

  const shellRef = useRef<HTMLDivElement | null>(null);
  const pillRef = useRef<HTMLButtonElement | null>(null);
  const hoverOpenTimerRef = useRef<number | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const pulseTimerRef = useRef<number | null>(null);
  const seenCompletionKeysRef = useRef<Set<string> | null>(null);
  const boostRequestIdRef = useRef(0);
  const currentThreadKeyRef = useRef<string | null>(routeInfo.currentThreadKey);
  const pendingComposerFocusRef = useRef<{
    readonly originThreadKey: string | null;
    readonly targetKey: string;
    readonly token: number;
    navigationSettled: boolean;
  } | null>(null);
  const composerFocusTokenRef = useRef(0);
  const composerFocusRafRef = useRef<number | null>(null);
  const composerFocusRafTargetKeyRef = useRef<string | null>(null);

  const expanded = pinnedOpen || hoverOpen;
  const attentionCount = summary.attentionItems.length;
  const [seenAttentionCount, setSeenAttentionCount] = useState(attentionCount);
  const visible = shouldShowAgentIsland({
    hidden,
    summary,
    hasQuota: quota.rows.length > 0,
    hasUnreadRooms: unreadRoomsCount > 0,
    hasToast: completionToast !== null,
    hasActiveCodexBoost:
      (showCodexBoost && codexBoost.boostMode.enabled) || enabledBoostEnvironments.length > 0,
  });

  const currentBoostEnvId = boostTarget?.environmentId ?? null;
  if (seenBoostEnvId !== currentBoostEnvId) {
    setSeenBoostEnvId(currentBoostEnvId);
    if (boostPending) {
      setBoostPending(false);
    }
  }
  if (seenAttentionCount !== attentionCount) {
    setSeenAttentionCount(attentionCount);
    // Answering the last request is the end of the run of decisions, so the island collapses out of the way.
    if (attentionCount === 0 && (pinnedOpen || hoverOpen)) {
      setPinnedOpen(false);
      setHoverOpen(false);
    }
  }
  if (!visible && (pinnedOpen || hoverOpen)) {
    setPinnedOpen(false);
    setHoverOpen(false);
  }

  const clearHoverTimers = () => {
    if (hoverOpenTimerRef.current !== null) {
      window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  };

  const closeIsland = () => {
    clearHoverTimers();
    setPinnedOpen(false);
    setHoverOpen(false);
    setSelection(INITIAL_SELECTION);
  };

  const openPinned = (focusPill = false) => {
    clearHoverTimers();
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setCompletionToast(null);
    setPinnedOpen(true);
    setSelection(INITIAL_SELECTION);
    setQuotaNow(Date.now());
    if (focusPill) {
      window.requestAnimationFrame(() => pillRef.current?.focus({ preventScroll: true }));
    }
  };

  const triggerApprovalPulse = () => {
    if (pulseTimerRef.current !== null) {
      window.clearTimeout(pulseTimerRef.current);
    }
    setPulseActive(false);
    window.requestAnimationFrame(() => {
      setPulseActive(true);
      pulseTimerRef.current = window.setTimeout(() => {
        setPulseActive(false);
        pulseTimerRef.current = null;
      }, APPROVAL_PULSE_DURATION_MS);
    });
  };

  const clearPendingComposerFocus = () => {
    pendingComposerFocusRef.current = null;
    composerFocusRafTargetKeyRef.current = null;
    if (composerFocusRafRef.current !== null) {
      window.cancelAnimationFrame(composerFocusRafRef.current);
      composerFocusRafRef.current = null;
    }
  };

  const scheduleComposerFocus = (token: number, targetKey: string) => {
    if (composerFocusRafRef.current !== null) {
      window.cancelAnimationFrame(composerFocusRafRef.current);
    }
    composerFocusRafTargetKeyRef.current = targetKey;
    composerFocusRafRef.current = window.requestAnimationFrame(() => {
      composerFocusRafRef.current = null;
      const expectedTargetKey = composerFocusRafTargetKeyRef.current;
      composerFocusRafTargetKeyRef.current = null;
      if (
        composerFocusTokenRef.current !== token ||
        expectedTargetKey === null ||
        currentThreadKeyRef.current !== expectedTargetKey
      ) {
        return;
      }
      pendingComposerFocusRef.current = null;
      dispatchSnapShotComposerFocus();
    });
  };

  const syncPendingComposerFocusForRoute = useEffectEvent((activeThreadKey: string | null) => {
    currentThreadKeyRef.current = activeThreadKey;
    if (
      composerFocusRafRef.current !== null &&
      composerFocusRafTargetKeyRef.current !== activeThreadKey
    ) {
      window.cancelAnimationFrame(composerFocusRafRef.current);
      composerFocusRafRef.current = null;
      composerFocusRafTargetKeyRef.current = null;
    }
    const pending = pendingComposerFocusRef.current;
    if (!pending) return;
    if (activeThreadKey === pending.targetKey) {
      if (pending.navigationSettled) {
        pendingComposerFocusRef.current = null;
        scheduleComposerFocus(pending.token, pending.targetKey);
      }
      return;
    }
    if (pending.navigationSettled || activeThreadKey !== pending.originThreadKey) {
      clearPendingComposerFocus();
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks active route so deferred next-attention focus fires only after the target thread mounts
  useLayoutEffect(() => {
    syncPendingComposerFocusForRoute(routeInfo.currentThreadKey);
  }, [routeInfo.currentThreadKey]);

  const toggle = useEffectEvent(() => {
    if (!visible) return;
    if (expanded) closeIsland();
    else openPinned(true);
  });

  const jumpToNextAttention = useEffectEvent(() => {
    const target = selectNextAttentionTarget({
      attentionItems: summary.attentionItems,
      completedUnreadItems: summary.completedUnreadItems,
      currentThreadKey: routeInfo.currentThreadKey,
      lastDingedThreadKey: getThreadDingSnapshot().lastDingedThreadKey,
    });
    if (target === null) {
      toastManager.add({
        type: "info",
        title: gt("No threads need attention"),
      });
      return;
    }
    clearThreadDing(target.item.key);
    closeIsland();
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setCompletionToast(null);
    const token = ++composerFocusTokenRef.current;
    clearPendingComposerFocus();
    const shouldFocusComposer = target.kind !== "attention" || target.item.kind !== "approval";
    if (!shouldFocusComposer) {
      void openThread(target.item.threadRef);
      return;
    }
    if (routeInfo.currentThreadKey === target.item.key) {
      void openThread(target.item.threadRef);
      scheduleComposerFocus(token, target.item.key);
      return;
    }
    pendingComposerFocusRef.current = {
      originThreadKey: routeInfo.currentThreadKey,
      targetKey: target.item.key,
      token,
      navigationSettled: false,
    };
    void openThread(target.item.threadRef).then(
      () => {
        const pending = pendingComposerFocusRef.current;
        if (!pending || pending.token !== token) return;
        pending.navigationSettled = true;
        if (currentThreadKeyRef.current === pending.targetKey) {
          pendingComposerFocusRef.current = null;
          scheduleComposerFocus(token, pending.targetKey);
        } else if (currentThreadKeyRef.current !== pending.originThreadKey) {
          clearPendingComposerFocus();
        }
      },
      () => {
        if (pendingComposerFocusRef.current?.token === token) {
          clearPendingComposerFocus();
        }
      },
    );
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the command palette's toggle bus while mounted
  useEffect(() => subscribeAgentIslandToggle(() => toggle()), []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the command palette's next-attention bus while mounted
  useEffect(() => subscribeAgentIslandNextAttention(() => jumpToNextAttention()), []);

  const handleGlobalKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (
      hidden ||
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.repeat ||
      (event.target instanceof HTMLElement &&
        event.target.closest("[data-keybinding-capture]") !== null)
    ) {
      return;
    }
    const storeTerminalOpen =
      routeThreadRef !== null
        ? selectThreadTerminalUiState(
            useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
            routeThreadRef,
          ).terminalOpen
        : false;
    const storePreviewOpen =
      routeThreadRef !== null
        ? selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, routeThreadRef) ===
          "preview"
        : false;
    const command = resolveShortcutCommand(event, keybindings, {
      context: buildAgentIslandShortcutContext({
        focus: readAgentIslandFocusContext(event.target),
        storeTerminalOpen,
        storePreviewOpen,
        modelPickerOpen: isModelPickerOpen(),
        pathname: routeInfo.pathname,
      }),
    });
    if (command === "agentIsland.toggle") {
      if (!visible) return;
      event.preventDefault();
      toggle();
    } else if (command === "agentIsland.nextAttention") {
      event.preventDefault();
      jumpToNextAttention();
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window keydown listener for configured Agent Island keybindings across any focus
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => handleGlobalKeyDown(event);
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handleOutsidePointerDown = useEffectEvent((event: PointerEvent) => {
    const target = event.target;
    if (
      target instanceof Element &&
      (shellRef.current?.contains(target) ||
        target.closest(
          '[role="menu"],[role="dialog"],[role="alertdialog"],[role="listbox"],[data-slot="menu-popup"],[data-slot="popover-popup"],[data-slot="select-popup"]',
        ) !== null)
    ) {
      return;
    }
    closeIsland();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes a pinned island when clicking outside it
  useEffect(() => {
    if (!pinnedOpen) return;
    const onPointerDown = (event: PointerEvent) => handleOutsidePointerDown(event);
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [pinnedOpen]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- detects newly completed background runs after mount to trigger the 2.8s micro-toast
  useEffect(() => {
    if (seenCompletionKeysRef.current === null) {
      seenCompletionKeysRef.current = new Set(
        summary.completedUnreadItems.map(completionToastEventKey),
      );
      return;
    }
    const nextToast = detectNewIslandCompletionToast(
      seenCompletionKeysRef.current,
      summary.completedUnreadItems,
    );
    for (const item of summary.completedUnreadItems) {
      seenCompletionKeysRef.current.add(completionToastEventKey(item));
    }
    if (nextToast === null || expanded || hidden) return;
    setCompletionToast(nextToast);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setCompletionToast(null);
      toastTimerRef.current = null;
    }, COMPLETION_TOAST_DURATION_MS);
  }, [summary.completedUnreadItems, expanded, hidden]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reserves a narrow-viewport band below workspace headers while the island is visible
  useLayoutEffect(() => {
    if (!visible) return;
    const root = document.documentElement;
    root.dataset.agentIslandVisible = "true";
    return () => {
      delete root.dataset.agentIslandVisible;
    };
  }, [visible]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears pending timers and deferred focus requests on unmount
  useEffect(() => {
    return () => {
      composerFocusTokenRef.current += 1;
      pendingComposerFocusRef.current = null;
      composerFocusRafTargetKeyRef.current = null;
      if (composerFocusRafRef.current !== null) {
        window.cancelAnimationFrame(composerFocusRafRef.current);
        composerFocusRafRef.current = null;
      }
      if (hoverOpenTimerRef.current !== null) window.clearTimeout(hoverOpenTimerRef.current);
      if (hoverCloseTimerRef.current !== null) window.clearTimeout(hoverCloseTimerRef.current);
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    };
  }, [composerFocusRafTargetKeyRef, pendingComposerFocusRef]);

  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });

  const handleRefreshQuota = () => {
    if (refreshingQuota || quota.environmentIds.length === 0) return;
    setRefreshingQuota(true);
    void Promise.allSettled(
      quota.environmentIds.map((environmentId) =>
        refreshUsageLimits(environmentId, () =>
          refreshProviders({ environmentId, input: { limitsOnly: true, fresh: true } }),
        ),
      ),
    ).finally(() => {
      setQuotaNow(Date.now());
      setRefreshingQuota(false);
    });
  };

  const cancelHoverOpen = () => {
    if (hoverOpenTimerRef.current !== null) {
      window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
  };

  const handleShellMouseEnter = () => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  };

  const handlePillMouseEnter = () => {
    handleShellMouseEnter();
    if (expanded) return;
    cancelHoverOpen();
    hoverOpenTimerRef.current = window.setTimeout(() => {
      hoverOpenTimerRef.current = null;
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
      setCompletionToast(null);
      setQuotaNow(Date.now());
      setHoverOpen(true);
    }, HOVER_OPEN_DELAY_MS);
  };

  const handleMouseLeave = () => {
    cancelHoverOpen();
    if (shellRef.current) {
      shellRef.current.style.setProperty("--island-glow-o", "0");
    }
    if (pinnedOpen) return;
    hoverCloseTimerRef.current = window.setTimeout(() => {
      hoverCloseTimerRef.current = null;
      setHoverOpen(false);
    }, HOVER_CLOSE_DELAY_MS);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const node = shellRef.current;
    if (!node) return;
    const rect = node.getBoundingClientRect();
    node.style.setProperty("--island-mx", `${event.clientX - rect.left}px`);
    node.style.setProperty("--island-my", `${event.clientY - rect.top}px`);
    node.style.setProperty("--island-glow-o", "1");
  };

  const handleSelectCodexBoostMode = (
    nextMode: CodexBoostControlMode,
    autoDisableOnReset: boolean,
  ) => {
    if (boostPending || !showCodexBoost || !codexBoost.canWriteSettings) return;
    const requestId = ++boostRequestIdRef.current;
    setBoostPending(true);
    const finish = () => {
      if (boostRequestIdRef.current === requestId) {
        setBoostPending(false);
      }
    };
    if (nextMode === "off") {
      const started = codexBoost.disableBoost({
        onSaved: () => {
          finish();
          toastManager.add({
            type: "info",
            title: gt("Codex Boost mode turned off"),
            description: gt("Codex threads returned to their original speed settings."),
          });
        },
        onFailed: finish,
      });
      if (!started) finish();
      return;
    }
    const started = codexBoost.switchBoostTier(nextMode, autoDisableOnReset, {
      onSaved: (saved) => {
        finish();
        if (!isCodexBoostActive(saved, Date.now())) {
          toastManager.add({
            type: "info",
            title: gt("Codex Boost tier updated"),
            description: gt(
              "Boost is currently off. The new tier will apply next time you turn it on.",
            ),
          });
          return;
        }
        toastManager.add({
          type: "success",
          title:
            saved.tier === "fast"
              ? gt("Codex Fast mode turned on")
              : gt("Codex Ultrafast mode turned on"),
          description:
            saved.autoDisableAt !== null
              ? gt("Applies on the next turn and auto-turns off at quota reset.")
              : gt("Applies on the next turn until you turn it off manually."),
        });
      },
      onFailed: finish,
    });
    if (!started) finish();
  };

  const handleCodexBoostAutoDisableChange = (checked: boolean) => {
    void updateClientSettings({ codexBoostAutoDisableAtReset: checked });
    if (
      !isCodexBoostActive(codexBoost.boostMode, Date.now()) ||
      boostPending ||
      !codexBoost.canWriteSettings
    ) {
      return;
    }
    const requestId = ++boostRequestIdRef.current;
    setBoostPending(true);
    const finish = () => {
      if (boostRequestIdRef.current === requestId) {
        setBoostPending(false);
      }
    };
    const started = codexBoost.enableBoost(checked, {
      onSaved: finish,
      onFailed: finish,
    });
    if (!started) finish();
  };

  if (!visible) return null;

  const hasAlert = attentionCount > 0 || quota.hasLowQuota;
  const activeToast = !expanded ? completionToast : null;
  const lowestQuotaRow = quota.rows[0] ?? null;
  const formattedBoostAutoDisableAt = codexBoost.boostMode.autoDisableAt
    ? formatUpcomingTimestamp(
        codexBoost.boostMode.autoDisableAt,
        timestampFormat,
        nowMinuteMs,
        undefined,
        messages,
      )
    : null;
  const formattedBoostNextResetAt = codexBoost.earliestResetAt
    ? formatUpcomingTimestamp(
        codexBoost.earliestResetAt,
        timestampFormat,
        nowMinuteMs,
        undefined,
        messages,
      )
    : null;

  const otherEnabledBoostLabels = otherEnabledBoostEnvironments
    .map((entry) => entry.environmentLabel)
    .join(", ");
  const hasAnyActiveBoost =
    (showCodexBoost && codexBoost.active) ||
    otherEnabledBoostEnvironments.some((entry) => entry.active);
  const formattedOtherEnabledBoostEnvironments = otherEnabledBoostEnvironments.map((entry) => ({
    environment: entry,
    formattedAutoDisableAt: entry.autoDisableAt
      ? formatUpcomingTimestamp(
          entry.autoDisableAt,
          timestampFormat,
          nowMinuteMs,
          undefined,
          messages,
        )
      : null,
  }));

  return (
    <div
      data-agent-island-anchor="true"
      className="pointer-events-none fixed inset-x-0 z-40 flex justify-center px-3"
    >
      <div
        ref={shellRef}
        data-agent-island-shell="true"
        data-expanded={expanded ? "true" : "false"}
        data-alert={hasAlert ? "true" : "false"}
        data-boost={hasAnyActiveBoost ? "true" : undefined}
        data-pulse={pulseActive ? "ok" : undefined}
        data-toast={activeToast ? (activeToast.failed ? "failed" : "true") : undefined}
        onMouseEnter={handleShellMouseEnter}
        onMouseLeave={handleMouseLeave}
        onPointerMove={handlePointerMove}
        className="pointer-events-auto [-webkit-app-region:no-drag]"
      >
        <div
          data-agent-island-bar="true"
          className={cn(
            "relative z-[2] flex items-center",
            expanded ? "h-9 border-b border-border/65 px-1" : "h-8",
          )}
        >
          {activeToast ? (
            <button
              type="button"
              data-agent-island-toast="true"
              onClick={() => {
                if (toastTimerRef.current !== null) {
                  window.clearTimeout(toastTimerRef.current);
                  toastTimerRef.current = null;
                }
                setCompletionToast(null);
                openThread(activeToast.threadRef);
              }}
              className="flex h-full w-full min-w-0 cursor-pointer items-center gap-2 px-3 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              {activeToast.failed ? (
                <AlertCircleIcon aria-hidden className="size-3.5 shrink-0 text-destructive" />
              ) : (
                <CheckCircle2Icon aria-hidden className="size-3.5 shrink-0 text-success" />
              )}
              <span className="max-w-44 truncate">{activeToast.title}</span>
              <span
                className={cn(
                  "shrink-0 text-3xs font-semibold",
                  activeToast.failed ? "text-destructive" : "text-success",
                )}
              >
                {activeToast.failed ? gt("Failed") : gt("Done")}
              </span>
            </button>
          ) : (
            <>
              <button
                ref={pillRef}
                type="button"
                data-agent-island-pill="true"
                aria-expanded={expanded}
                aria-controls={expanded ? cardId : undefined}
                aria-label={
                  summary.stalledCount > 0
                    ? gt(
                        "Agent Island: {attention} need you, {stalled} suspected stuck, {running} running",
                        {
                          attention: attentionCount,
                          stalled: summary.stalledCount,
                          running: summary.runningCount,
                        },
                      )
                    : gt("Agent Island: {attention} need you, {running} running", {
                        attention: attentionCount,
                        running: summary.runningCount,
                      })
                }
                onMouseEnter={handlePillMouseEnter}
                onClick={() => {
                  if (pinnedOpen) closeIsland();
                  else openPinned();
                }}
                className={cn(
                  "flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  expanded
                    ? "justify-between px-2.5"
                    : showCodexBoost
                      ? "justify-center ps-3.5 pe-2"
                      : "justify-center px-3.5",
                )}
              >
                <AgentIslandPillContent
                  summary={summary}
                  quota={quota}
                  unreadRoomsCount={unreadRoomsCount}
                  computeMode={activePillComputeMode}
                  computeModeIsProjectOverride={activePillComputeModeIsProjectOverride}
                />
                {expanded && toggleShortcutLabel ? (
                  <span className="hidden items-center gap-1.5 text-3xs text-muted-foreground sm:inline-flex">
                    <Kbd>{toggleShortcutLabel}</Kbd>
                  </span>
                ) : null}
              </button>
              {!expanded && showCodexBoost ? (
                <>
                  <span aria-hidden className="h-3.5 w-px shrink-0 bg-border/75" />
                  <AgentIslandCodexBoostPillToggle
                    enabled={codexBoost.boostMode.enabled}
                    tier={codexBoost.tier}
                    active={codexBoost.active}
                    expired={codexBoost.expired}
                    canWriteSettings={codexBoost.canWriteSettings}
                    pending={boostPending}
                    formattedAutoDisableAt={formattedBoostAutoDisableAt}
                    environmentLabel={
                      boostTarget.multipleEnvironments ? boostTarget.environmentLabel : null
                    }
                    otherEnabledBoostCount={otherEnabledBoostEnvironments.length}
                    otherEnabledBoostLabels={otherEnabledBoostLabels || null}
                    onMouseEnter={cancelHoverOpen}
                    onToggle={() =>
                      handleSelectCodexBoostMode(
                        codexBoost.boostMode.enabled ? "off" : codexBoost.tier,
                        boostAutoDisablePref,
                      )
                    }
                  />
                </>
              ) : null}
            </>
          )}
        </div>

        {/* Bottom 2px embedded quota energy rail visible while collapsed */}
        {!expanded && lowestQuotaRow !== null ? (
          <div
            aria-hidden
            className="pointer-events-none absolute right-3.5 bottom-0 left-3.5 z-[3] h-0.5 overflow-hidden rounded-full bg-muted/65"
          >
            <div
              className="h-full rounded-full transition-[width,background-color] duration-300 ease-out"
              style={{
                width: `${Math.max(4, lowestQuotaRow.remaining)}%`,
                backgroundColor: quotaFillColor(lowestQuotaRow),
              }}
            />
          </div>
        ) : null}

        <div data-agent-island-body="true">
          <div className="min-h-0 overflow-hidden">
            {expanded ? (
              <AgentIslandCard
                id={cardId}
                keyboardActive={pinnedOpen}
                toggleShortcutLabel={toggleShortcutLabel}
                summary={summary}
                quota={quota}
                quotaNow={quotaNow}
                refreshingQuota={refreshingQuota}
                onRefreshQuota={handleRefreshQuota}
                activeAccountContext={activeAccountContext}
                onSwitchAccount={handleSwitchAccount}
                unreadRoomsCount={unreadRoomsCount}
                currentThreadKey={routeInfo.currentThreadKey}
                currentViewingRoomId={viewingRoomId}
                selection={selection}
                onSelect={setSelection}
                onApproved={triggerApprovalPulse}
                onClose={closeIsland}
                computeMode={
                  computeModeEnvironmentId !== null
                    ? {
                        mode: computeModeState.computeMode,
                        profiles: computeModeState.computeModeProfiles,
                        selectableModels: computeModeState.selectableModels,
                        canWriteSettings: computeModeState.canWriteSettings,
                        canEditMode: computeModeState.canEditMode,
                        canEditProfile: computeModeState.canEditProfile,
                        managedOrganization:
                          computeModeState.modeLockedByManagedPolicy ||
                          computeModeState.profileLockedByManagedPolicy
                            ? computeModeState.managedOrganization
                            : null,
                        pending: computeModeState.pending,
                        profileResetKey: computeModeState.profileResetKey,
                        environmentLabel: computeModeEnvironmentLabel,
                        projectOverride:
                          activeProjectId !== null
                            ? {
                                projectName: activeProjectName,
                                mode: projectComputeModeState.computeMode,
                                isOverridden: projectComputeModeState.isModeOverridden,
                                canEditMode: projectComputeModeState.canEditMode,
                                pending: projectComputeModeState.pending,
                                onSelect: (nextMode: ComputeMode) =>
                                  void projectComputeModeState.setProjectComputeMode(nextMode),
                                onFollowGlobal: () =>
                                  void projectComputeModeState.followGlobalComputeMode(),
                              }
                            : null,
                        onSelect: (nextMode: ComputeMode) =>
                          void computeModeState.setComputeMode(nextMode),
                        onUpdateProfile: (mode: ComputeMode, profile: ComputeModeProfile | null) =>
                          void computeModeState.updateComputeModeProfile(mode, profile),
                        onPinOpen: () => setPinnedOpen(true),
                      }
                    : null
                }
                codexBoost={
                  showCodexBoost
                    ? {
                        enabled: codexBoost.boostMode.enabled,
                        tier: codexBoost.tier,
                        active: codexBoost.active,
                        expired: codexBoost.expired,
                        hasEnabledCodex: codexBoost.hasEnabledCodex,
                        canWriteSettings: codexBoost.canWriteSettings,
                        pending: boostPending,
                        hasEarliestResetAt: codexBoost.earliestResetAt !== null,
                        hasExpiredResetWindow: codexBoost.hasExpiredResetWindow,
                        autoDisableChecked: codexBoost.active
                          ? codexBoost.boostMode.autoDisableAt !== null
                          : codexBoost.expired || codexBoost.hasExpiredResetWindow
                            ? boostAutoDisablePref
                            : resolveCodexBoostAutoDisable(
                                boostAutoDisablePref,
                                codexBoost.earliestResetAt,
                              ),
                        formattedAutoDisableAt: formattedBoostAutoDisableAt,
                        formattedNextResetAt: formattedBoostNextResetAt,
                        environmentLabel: boostTarget.multipleEnvironments
                          ? boostTarget.environmentLabel
                          : null,
                        otherEnabledBoostEnvironments: formattedOtherEnabledBoostEnvironments,
                        onSelectMode: (nextMode: CodexBoostControlMode) =>
                          handleSelectCodexBoostMode(nextMode, boostAutoDisablePref),
                        onAutoDisableChange: handleCodexBoostAutoDisableChange,
                      }
                    : null
                }
              />
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

interface AgentIslandFormattedRemoteBoost {
  readonly environment: AgentIslandEnabledBoostEnvironment;
  readonly formattedAutoDisableAt: string | null;
}

interface AgentIslandComputeModeCardProps {
  readonly mode: ComputeMode;
  readonly profiles: ComputeModeProfiles;
  readonly selectableModels: readonly SelectableComputeModeModel[];
  readonly canWriteSettings: boolean;
  readonly canEditMode: boolean;
  readonly canEditProfile: boolean;
  readonly managedOrganization: string | null;
  readonly pending: boolean;
  readonly profileResetKey: number;
  readonly environmentLabel: string | null;
  readonly projectOverride?:
    | {
        readonly projectName: string | null;
        readonly mode: ComputeMode;
        readonly isOverridden: boolean;
        readonly canEditMode: boolean;
        readonly pending: boolean;
        readonly onSelect: (nextMode: ComputeMode) => void;
        readonly onFollowGlobal: () => void;
      }
    | null
    | undefined;
  readonly onSelect: (nextMode: ComputeMode) => void;
  readonly onUpdateProfile: (mode: ComputeMode, profile: ComputeModeProfile | null) => void;
  readonly onPinOpen: () => void;
}

function AgentIslandComputeModeSection(props: AgentIslandComputeModeCardProps) {
  const gt = useGT();
  const [editingModels, setEditingModels] = useState(false);
  const meta = useComputeModeMeta(props.mode, props.profiles, props.selectableModels);
  const projectOverride = props.projectOverride ?? null;
  const projectMeta = useComputeModeMeta(
    projectOverride?.mode ?? props.mode,
    props.profiles,
    props.selectableModels,
  );

  return (
    <div
      data-testid="agent-island-compute-mode-panel"
      data-compute-mode={props.mode}
      data-agent-island-stagger="1"
      className="flex flex-col gap-1.5 rounded-xl border border-border/75 bg-muted/30 px-2.5 py-2 text-xs"
    >
      {projectOverride !== null ? (
        <div
          data-testid="agent-island-project-compute-mode-row"
          data-project-compute-mode={projectOverride.mode}
          data-project-compute-mode-overridden={projectOverride.isOverridden ? "true" : "false"}
          className="flex flex-col gap-1.5 border-b border-border/60 pb-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <FolderIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate font-semibold text-foreground">
                {projectOverride.projectName
                  ? gt("This project · {project}", { project: projectOverride.projectName })
                  : gt("This project")}
              </span>
            </div>
            <Badge
              variant={projectOverride.isOverridden ? "secondary" : "outline"}
              size="sm"
              data-testid="agent-island-project-compute-mode-status"
            >
              {projectOverride.isOverridden ? (
                <>
                  <span
                    aria-hidden
                    className={cn("size-1.5 shrink-0 rounded-full", projectMeta.dotClassName)}
                  />
                  <span>{projectMeta.shortLabel}</span>
                </>
              ) : (
                <T>Follows global</T>
              )}
            </Badge>
          </div>
          <ProjectComputeModeSegmentedControl
            value={projectOverride.mode}
            isFollowingGlobal={!projectOverride.isOverridden}
            disabled={!projectOverride.canEditMode || projectOverride.pending}
            testIdPrefix="agent-island-project-compute-mode"
            onSelect={projectOverride.onSelect}
            onFollowGlobal={projectOverride.onFollowGlobal}
          />
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <CpuIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="font-semibold text-foreground">
            {projectOverride !== null ? <T>Global default</T> : <T>Compute mode</T>}
          </span>
          <Badge variant="outline" size="sm" data-testid="agent-island-compute-mode-status">
            <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", meta.dotClassName)} />
            <span>{meta.shortLabel}</span>
          </Badge>
          {meta.isCustomized ? (
            <Badge variant="secondary" size="sm" data-testid="agent-island-compute-mode-custom">
              <T>Custom</T>
            </Badge>
          ) : null}
          {props.environmentLabel ? (
            <Badge variant="secondary" size="sm">
              {props.environmentLabel}
            </Badge>
          ) : null}
        </div>
        <ComputeModeSegmentedControl
          value={props.mode}
          disabled={!props.canEditMode || props.pending}
          testIdPrefix="agent-island-compute-mode"
          onSelect={props.onSelect}
        />
      </div>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-0.5 text-2xs leading-snug text-muted-foreground">
          <p className="truncate">{meta.devSummary}</p>
          <p className="truncate">{meta.reviewSummary}</p>
        </div>
        <Button
          size="xs"
          variant={editingModels ? "secondary" : "outline"}
          data-testid="agent-island-compute-mode-configure"
          onClick={() => {
            const next = !editingModels;
            setEditingModels(next);
            if (next) props.onPinOpen();
          }}
        >
          <SlidersHorizontalIcon aria-hidden className="size-3" />
          <span>{editingModels ? gt("Done") : gt("Models")}</span>
        </Button>
      </div>
      {editingModels ? (
        <ComputeModeProfileEditor
          mode={props.mode}
          profiles={props.profiles}
          selectableModels={props.selectableModels}
          disabled={!props.canEditProfile || props.pending}
          hideReset={!props.canEditProfile}
          overlayResetKey={props.profileResetKey}
          testIdPrefix="agent-island-compute-mode-profile"
          onChangeProfile={(mode, nextProfile) => props.onUpdateProfile(mode, nextProfile)}
          onResetMode={(mode) => props.onUpdateProfile(mode, null)}
        />
      ) : null}
      {!props.canWriteSettings ? (
        <p
          data-testid="agent-island-compute-mode-permission-note"
          className="text-2xs text-muted-foreground"
        >
          <T>Settings write permission is required to change compute mode.</T>
        </p>
      ) : props.managedOrganization ? (
        <p
          data-testid="agent-island-compute-mode-managed-note"
          className="text-2xs text-muted-foreground"
        >
          {gt("Managed by {organization}.", { organization: props.managedOrganization })}
        </p>
      ) : null}
    </div>
  );
}

interface AgentIslandCodexBoostCardProps {
  readonly enabled: boolean;
  readonly tier: CodexBoostTier;
  readonly active: boolean;
  readonly expired: boolean;
  readonly hasEnabledCodex: boolean;
  readonly canWriteSettings: boolean;
  readonly pending: boolean;
  readonly hasEarliestResetAt: boolean;
  readonly hasExpiredResetWindow: boolean;
  readonly autoDisableChecked: boolean;
  readonly formattedAutoDisableAt: string | null;
  readonly formattedNextResetAt: string | null;
  readonly environmentLabel: string | null;
  readonly otherEnabledBoostEnvironments: ReadonlyArray<AgentIslandFormattedRemoteBoost>;
  readonly onSelectMode: (nextMode: CodexBoostControlMode) => void;
  readonly onAutoDisableChange: (checked: boolean) => void;
}

function AgentIslandCodexBoostPillToggle(props: {
  readonly enabled: boolean;
  readonly tier: CodexBoostTier;
  readonly active: boolean;
  readonly expired: boolean;
  readonly canWriteSettings: boolean;
  readonly pending: boolean;
  readonly formattedAutoDisableAt: string | null;
  readonly environmentLabel: string | null;
  readonly otherEnabledBoostCount: number;
  readonly otherEnabledBoostLabels: string | null;
  readonly onMouseEnter: () => void;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const disabled = !props.canWriteSettings || props.pending;
  const hasOtherEnabledBoost = !props.enabled && props.otherEnabledBoostCount > 0;
  const tooltipText = !props.canWriteSettings
    ? gt("Settings write permission is required to change Codex Boost mode.")
    : props.enabled
      ? props.formattedAutoDisableAt && props.active
        ? props.tier === "fast"
          ? gt("Codex Fast active. Auto-turns off at {time}. Click to turn off.", {
              time: props.formattedAutoDisableAt,
            })
          : gt("Codex Ultrafast active. Auto-turns off at {time}. Click to turn off.", {
              time: props.formattedAutoDisableAt,
            })
        : props.tier === "fast"
          ? gt("Codex Fast active. Click to turn off.")
          : gt("Codex Ultrafast active. Click to turn off.")
      : props.tier === "fast"
        ? gt("Turn on Codex Fast mode")
        : gt("Turn on Codex Ultrafast mode");

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className="inline-flex h-full shrink-0 items-center ps-1 pe-1.5"
            onMouseEnter={props.onMouseEnter}
          />
        }
      >
        <button
          type="button"
          data-testid="agent-island-codex-boost-toggle"
          data-codex-boost-active={props.active ? "true" : "false"}
          data-codex-boost-tier={props.active ? props.tier : undefined}
          data-other-codex-boost-count={
            props.otherEnabledBoostCount > 0 ? String(props.otherEnabledBoostCount) : undefined
          }
          aria-pressed={props.enabled}
          aria-label={
            props.enabled
              ? gt("Turn off Codex Boost mode")
              : props.tier === "fast"
                ? gt("Turn on Codex Fast mode")
                : gt("Turn on Codex Ultrafast mode")
          }
          disabled={disabled}
          onPointerDown={(event) => {
            event.stopPropagation();
          }}
          onClick={(event) => {
            event.stopPropagation();
            props.onMouseEnter();
            props.onToggle();
          }}
          className={cn(
            "inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-full border text-3xs font-semibold outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-50",
            props.active
              ? "border-warning/45 bg-warning/15 px-2 text-warning-foreground hover:bg-warning/22"
              : props.enabled && props.expired
                ? "border-border/80 bg-secondary px-2 text-muted-foreground hover:bg-accent"
                : hasOtherEnabledBoost
                  ? "border-warning/35 bg-warning/8 px-1.5 text-warning-foreground hover:bg-warning/16"
                  : "border-transparent bg-transparent px-1.5 text-muted-foreground hover:bg-accent hover:text-foreground",
          )}
        >
          <ZapIcon aria-hidden className={cn("size-3 shrink-0", props.active && "fill-current")} />
          {props.active ? (
            <span className="whitespace-nowrap">
              {props.tier === "fast" ? (
                <T context="composer boost pill">Fast</T>
              ) : (
                <T context="composer boost pill">Ultrafast</T>
              )}
            </span>
          ) : props.enabled && props.expired ? (
            <span className="whitespace-nowrap">
              <T context="codex boost status">Resetting</T>
            </span>
          ) : hasOtherEnabledBoost ? (
            <span
              aria-hidden
              data-testid="agent-island-other-boost-dot"
              className="size-1.5 shrink-0 rounded-full bg-warning"
            />
          ) : null}
        </button>
      </TooltipTrigger>
      <TooltipPopup side="bottom" align="end">
        <div className="flex flex-col gap-0.5">
          <span>{tooltipText}</span>
          {props.environmentLabel ? (
            <span className="text-2xs text-muted-foreground">{props.environmentLabel}</span>
          ) : null}
          {props.otherEnabledBoostLabels ? (
            <span className="text-2xs text-warning-foreground">
              {gt("Boost on in {environments}. Open Agent Island to turn off.", {
                environments: props.otherEnabledBoostLabels,
              })}
            </span>
          ) : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

function AgentIslandCodexBoostSection(props: AgentIslandCodexBoostCardProps) {
  const gt = useGT();
  const activeMode: CodexBoostControlMode | null = props.active
    ? props.tier
    : props.enabled
      ? null
      : "off";

  return (
    <div
      data-testid="agent-island-codex-boost-panel"
      data-codex-boost-active={props.active ? "true" : "false"}
      data-codex-boost-tier={props.active ? props.tier : undefined}
      data-agent-island-stagger="1"
      className={cn(
        "flex flex-col gap-1.5 rounded-xl border px-2.5 py-2 text-xs transition-colors",
        props.active ? "border-warning/40 bg-warning/8" : "border-border/75 bg-muted/30",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <ZapIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0",
              props.active ? "fill-current text-warning-foreground" : "text-muted-foreground",
            )}
          />
          <span className="font-semibold text-foreground">
            <T>Codex Boost mode</T>
          </span>
          {props.active ? (
            <Badge variant="warning" size="sm" data-testid="agent-island-codex-boost-status">
              {props.tier === "fast" ? (
                <T context="codex boost status">Fast active</T>
              ) : (
                <T context="codex boost status">Ultrafast active</T>
              )}
            </Badge>
          ) : props.enabled && props.expired ? (
            <Badge variant="secondary" size="sm" data-testid="agent-island-codex-boost-status">
              <T context="codex boost status">Resetting</T>
            </Badge>
          ) : (
            <Badge variant="secondary" size="sm" data-testid="agent-island-codex-boost-status">
              <T context="codex boost status">Off</T>
            </Badge>
          )}
          {props.environmentLabel ? (
            <Badge variant="outline" size="sm">
              {props.environmentLabel}
            </Badge>
          ) : null}
        </div>

        <CodexBoostTierSegmentedControl
          value={activeMode}
          disabled={!props.canWriteSettings || props.pending}
          offLabel={gt("Off", { $context: "codex boost status" })}
          testIdPrefix="agent-island-codex-boost-tier"
          onSelect={props.onSelectMode}
        />
      </div>

      {props.hasEarliestResetAt || props.expired || props.hasExpiredResetWindow ? (
        <label
          className={cn(
            "inline-flex items-center gap-1.5 text-2xs text-muted-foreground",
            props.canWriteSettings && !props.pending
              ? "cursor-pointer"
              : "cursor-not-allowed opacity-70",
          )}
        >
          <Checkbox
            data-testid="agent-island-codex-boost-auto-disable"
            checked={props.autoDisableChecked}
            disabled={!props.canWriteSettings || props.pending}
            onCheckedChange={(checked) => props.onAutoDisableChange(Boolean(checked))}
          />
          <span className="min-w-0 flex-1 tabular-nums">
            {props.active ? (
              props.formattedAutoDisableAt ? (
                gt("Auto-turns off at {time}", { time: props.formattedAutoDisableAt })
              ) : (
                <T>Stays on until turned off manually.</T>
              )
            ) : props.formattedNextResetAt ? (
              gt("Auto-off at reset ({time})", { time: props.formattedNextResetAt })
            ) : (
              gt("Auto-off at quota reset")
            )}
          </span>
        </label>
      ) : (
        <div
          data-testid="agent-island-codex-boost-reset-note"
          className="flex items-center gap-1.5 text-2xs text-muted-foreground tabular-nums"
        >
          <ClockIcon aria-hidden className="size-3 shrink-0 opacity-75" />
          <span>
            {props.enabled ? (
              props.formattedAutoDisableAt && props.active ? (
                gt("Auto-turns off at {time}", { time: props.formattedAutoDisableAt })
              ) : (
                <T>Stays on until turned off manually.</T>
              )
            ) : (
              <T>No reset time detected. Stays on until turned off manually.</T>
            )}
          </span>
        </div>
      )}

      {props.enabled && !props.hasEnabledCodex ? (
        <p
          data-testid="agent-island-codex-boost-offline-note"
          className="text-2xs text-muted-foreground"
        >
          <T>
            Codex is currently offline or disabled, but Boost is still turned on. You can turn it
            off anytime.
          </T>
        </p>
      ) : null}

      {!props.canWriteSettings ? (
        <p
          data-testid="agent-island-codex-boost-permission-note"
          className="text-2xs text-muted-foreground"
        >
          <T>Settings write permission is required to change Codex Boost mode.</T>
        </p>
      ) : null}

      {props.otherEnabledBoostEnvironments.length > 0 ? (
        <div
          data-testid="agent-island-remote-codex-boost-list"
          className="mt-0.5 flex flex-col gap-1.5 border-t border-border/60 pt-1.5"
        >
          <span className="text-3xs font-medium text-muted-foreground">
            <T>Boost on in other environments</T>
          </span>
          {props.otherEnabledBoostEnvironments.map((entry) => (
            <AgentIslandRemoteCodexBoostRow
              key={entry.environment.environmentId}
              environment={entry.environment}
              formattedAutoDisableAt={entry.formattedAutoDisableAt}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function AgentIslandRemoteCodexBoostRow(props: AgentIslandFormattedRemoteBoost) {
  const gt = useGT();
  const [pending, setPending] = useState(false);
  const requestIdRef = useRef(0);
  const { canWriteSettings, disableBoost } = useCodexBoostState(props.environment.environmentId, {
    boostModeOverride: {
      enabled: true,
      tier: props.environment.tier,
      autoDisableAt: props.environment.autoDisableAt,
    },
  });

  const handleTurnOff = () => {
    if (pending || !canWriteSettings) return;
    const requestId = ++requestIdRef.current;
    setPending(true);
    const finish = () => {
      if (requestIdRef.current === requestId) {
        setPending(false);
      }
    };
    const started = disableBoost({
      onSaved: () => {
        finish();
        toastManager.add({
          type: "info",
          title: gt("Codex Boost mode turned off"),
          description: gt("Codex threads returned to their original speed settings."),
        });
      },
      onFailed: finish,
    });
    if (!started) finish();
  };

  return (
    <div
      data-testid={`agent-island-remote-codex-boost-${props.environment.environmentId}`}
      className="flex flex-col gap-1 rounded-lg border border-warning/35 bg-warning/8 px-2 py-1.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <ZapIcon
            aria-hidden
            className={cn(
              "size-3 shrink-0",
              props.environment.active
                ? "fill-current text-warning-foreground"
                : "text-muted-foreground",
            )}
          />
          <span className="truncate font-medium text-foreground">
            {props.environment.environmentLabel}
          </span>
          {props.environment.active ? (
            <Badge variant="warning" size="sm">
              {props.environment.tier === "fast" ? (
                <T context="codex boost status">Fast active</T>
              ) : (
                <T context="codex boost status">Ultrafast active</T>
              )}
            </Badge>
          ) : (
            <Badge variant="secondary" size="sm">
              <T context="codex boost status">Resetting</T>
            </Badge>
          )}
        </div>
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={!canWriteSettings || pending}
          data-testid={`agent-island-remote-codex-boost-off-${props.environment.environmentId}`}
          onClick={handleTurnOff}
        >
          <T>Return to Standard</T>
        </Button>
      </div>
      <div className="flex items-center gap-1.5 text-2xs text-muted-foreground tabular-nums">
        <ClockIcon aria-hidden className="size-3 shrink-0 opacity-75" />
        <span>
          {props.formattedAutoDisableAt && props.environment.active ? (
            gt("Auto-turns off at {time}", { time: props.formattedAutoDisableAt })
          ) : (
            <T>Stays on until turned off manually.</T>
          )}
        </span>
      </div>
      {!canWriteSettings ? (
        <p
          data-testid={`agent-island-remote-codex-boost-permission-${props.environment.environmentId}`}
          className="text-2xs text-muted-foreground"
        >
          <T>Settings write permission is required to turn off Boost mode.</T>
        </p>
      ) : null}
    </div>
  );
}

function AgentIslandPillContent({
  summary,
  quota,
  unreadRoomsCount,
  computeMode,
  computeModeIsProjectOverride = false,
}: {
  summary: AgentIslandSummary;
  quota: AgentIslandQuotaSummary;
  unreadRoomsCount: number;
  computeMode: ComputeMode | null;
  computeModeIsProjectOverride?: boolean | undefined;
}) {
  const gt = useGT();
  const computeModeMeta = useComputeModeMeta(computeMode ?? "mixed");
  const showNonDefaultComputeMode =
    computeMode !== null && (computeMode !== "mixed" || computeModeIsProjectOverride);
  const attentionCount = summary.attentionItems.length;
  const activeRunningCount = Math.max(0, summary.runningCount - summary.stalledCount);
  const isIdle =
    attentionCount === 0 &&
    summary.runningCount === 0 &&
    summary.completedUnreadCount === 0 &&
    unreadRoomsCount === 0;

  return (
    <span aria-hidden className="flex items-center gap-2 text-xs whitespace-nowrap">
      {attentionCount > 0 ? (
        <span className="flex items-center gap-1.5">
          <span
            data-agent-island-dot="warning"
            className="size-1.5 shrink-0 rounded-full bg-warning"
          />
          <span className="font-mono font-semibold tabular-nums">{attentionCount}</span>
          <span className="text-muted-foreground">
            <T>Needs you</T>
          </span>
        </span>
      ) : null}
      {summary.stalledCount > 0 ? (
        <span className="flex items-center gap-1 text-warning-foreground">
          <AlertTriangleIcon aria-hidden className="size-3 shrink-0 text-warning" />
          <span className="font-mono font-semibold tabular-nums">{summary.stalledCount}</span>
          <span>
            {gt("Stalled", { $context: "thread status: active run silent past threshold" })}
          </span>
        </span>
      ) : null}
      {activeRunningCount > 0 ? (
        <span className="flex items-center gap-1.5">
          <span data-agent-island-dot="info" className="size-1.5 shrink-0 rounded-full bg-info" />
          <span className="font-mono font-semibold tabular-nums">{activeRunningCount}</span>
          <span className="text-muted-foreground">
            <T>Running</T>
          </span>
        </span>
      ) : null}
      {summary.completedUnreadCount > 0 ? (
        <span className="flex items-center gap-1.5">
          <span className="size-1.5 shrink-0 rounded-full bg-success" />
          <span className="font-mono font-semibold tabular-nums">
            {summary.completedUnreadCount}
          </span>
          <span className="text-muted-foreground">
            <T>Done</T>
          </span>
        </span>
      ) : null}
      {unreadRoomsCount > 0 && attentionCount === 0 ? (
        <span className="flex items-center gap-1 text-primary">
          <MessagesSquareIcon className="size-3 shrink-0" />
          <span className="font-mono font-semibold tabular-nums">
            {formatUnreadBadgeCount(unreadRoomsCount)}
          </span>
        </span>
      ) : null}
      {isIdle ? (
        <span className="flex items-center gap-1.5">
          <span className="size-1.5 shrink-0 rounded-full bg-success" />
          <span className="text-muted-foreground">
            <T>Standby</T>
          </span>
        </span>
      ) : null}
      {showNonDefaultComputeMode ? (
        <>
          <span className="h-2.5 w-px bg-border/85" />
          <span
            data-testid="agent-island-compute-mode-pill"
            data-compute-mode={computeMode}
            data-compute-mode-scope={computeModeIsProjectOverride ? "project" : "global"}
            className="inline-flex items-center gap-1 font-medium text-foreground/90"
          >
            <span
              aria-hidden
              className={cn("size-1.5 shrink-0 rounded-full", computeModeMeta.dotClassName)}
            />
            <span>{computeModeMeta.shortLabel}</span>
          </span>
        </>
      ) : null}
      {quota.lowestRemaining !== null ? (
        <>
          <span className="h-2.5 w-px bg-border/85" />
          <span
            className={cn(
              "inline-flex items-center gap-0.5 font-mono font-semibold tabular-nums",
              quota.hasLowQuota ? "text-destructive" : "text-foreground/90",
            )}
          >
            <GaugeIcon className="size-3 shrink-0" />
            <span>{quota.lowestRemaining}%</span>
          </span>
        </>
      ) : null}
    </span>
  );
}

function AgentIslandCard(props: {
  id: string;
  keyboardActive: boolean;
  toggleShortcutLabel: string | null;
  summary: AgentIslandSummary;
  quota: AgentIslandQuotaSummary;
  quotaNow: number;
  refreshingQuota: boolean;
  onRefreshQuota: () => void;
  activeAccountContext: ActiveThreadAccountContext | null;
  onSwitchAccount: (request: ActiveThreadAccountSwitchRequest) => void;
  unreadRoomsCount: number;
  currentThreadKey: string | null;
  currentViewingRoomId: string | null;
  selection: AgentIslandSelection;
  onSelect: (selection: AgentIslandSelection) => void;
  onApproved: () => void;
  onClose: () => void;
  computeMode: AgentIslandComputeModeCardProps | null;
  codexBoost: AgentIslandCodexBoostCardProps | null;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const openThread = useThreadNavigation();
  const items = props.summary.attentionItems;
  const index = resolveAgentIslandSelectedIndex(items, props.selection);
  const current = index === -1 ? null : (items[index] ?? null);

  const select = (nextIndex: number) => {
    const next = items[nextIndex];
    if (next) props.onSelect({ key: next.key, index: nextIndex });
  };
  const jump = (threadRef: ScopedThreadRef) => {
    openThread(threadRef);
    props.onClose();
  };
  const openRooms = (roomId?: string) => {
    if (roomId) markRoomAsRead(roomId);
    void navigate({ to: "/rooms", search: roomId ? { room: roomId } : {} });
    props.onClose();
  };
  const openUsage = () => {
    void navigate({ to: "/usage" });
    props.onClose();
  };

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const action = keyActionOf(event);
    if (action === null) return;
    // A live approval answers Enter itself, so its decision and this card never both run.
    if (action === "approve" && current?.kind !== "input") return;
    if ((action === "next" || action === "previous") && items.length <= 1) return;
    if (action === "jump" && current === null) return;
    event.preventDefault();
    event.stopPropagation();
    if (action === "close") props.onClose();
    else if (action === "next") select(cycleAgentIslandIndex(index, items.length, 1));
    else if (action === "previous") select(cycleAgentIslandIndex(index, items.length, -1));
    else if (current !== null) jump(current.threadRef);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window keydown listener while explicitly pinned; hover previews stay passive so stray Enter on the page never approves
  useEffect(() => {
    if (!props.keyboardActive) return;
    const listener = (event: KeyboardEvent) => onKeyDown(event);
    window.addEventListener("keydown", listener, true);
    return () => window.removeEventListener("keydown", listener, true);
  }, [props.keyboardActive]);

  const hasActivity =
    props.summary.runningItems.length > 0 ||
    props.summary.completedUnreadItems.length > 0 ||
    props.unreadRoomsCount > 0;

  return (
    <section
      id={props.id}
      data-agent-island-card="true"
      aria-label={gt("Agent Island")}
      className="flex flex-col gap-2.5 overflow-y-auto p-3 text-xs text-popover-foreground"
    >
      {current !== null ? (
        <div
          data-agent-island-stagger="1"
          className="rounded-xl border border-warning/35 bg-warning/8 p-2.5"
        >
          <AgentIslandItemHeader item={current} position={index + 1} total={items.length} />
          <AgentIslandRequestDetail
            key={current.key}
            item={current}
            keyboardActive={props.keyboardActive}
            onApproved={props.onApproved}
            onJump={jump}
          />
          <AgentIslandKeyHints
            kind={current.kind}
            multiple={items.length > 1}
            toggleShortcutLabel={props.toggleShortcutLabel}
          />
        </div>
      ) : null}

      {props.computeMode !== null ? <AgentIslandComputeModeSection {...props.computeMode} /> : null}

      {props.codexBoost !== null ? <AgentIslandCodexBoostSection {...props.codexBoost} /> : null}

      {props.quota.rows.length > 0 ? (
        <AgentIslandQuotaSection
          quota={props.quota}
          now={props.quotaNow}
          refreshing={props.refreshingQuota}
          onRefresh={props.onRefreshQuota}
          onOpenUsage={openUsage}
          activeAccountContext={props.activeAccountContext}
          onSwitchAccount={props.onSwitchAccount}
        />
      ) : null}

      {hasActivity ? (
        <AgentIslandActivitySection
          runningItems={props.summary.runningItems}
          completedUnreadItems={props.summary.completedUnreadItems}
          unreadRoomsCount={props.unreadRoomsCount}
          onJumpThread={jump}
          onOpenRooms={() => openRooms()}
        />
      ) : null}

      <AgentIslandQuickDock
        summary={props.summary}
        unreadRoomsCount={props.unreadRoomsCount}
        currentThreadKey={props.currentThreadKey}
        currentViewingRoomId={props.currentViewingRoomId}
        onJumpThread={jump}
        onOpenRooms={openRooms}
      />
    </section>
  );
}

function AgentIslandQuotaSection(props: {
  quota: AgentIslandQuotaSummary;
  now: number;
  refreshing: boolean;
  onRefresh: () => void;
  onOpenUsage: () => void;
  activeAccountContext: ActiveThreadAccountContext | null;
  onSwitchAccount: (request: ActiveThreadAccountSwitchRequest) => void;
}) {
  const gt = useGT();
  const messages = useMessages();

  return (
    <div data-agent-island-stagger="2" className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
          <GaugeIcon aria-hidden className="size-3.5 text-primary" />
          <T>Model quotas</T>
        </span>
        <span className="inline-flex items-center gap-1">
          <button
            type="button"
            disabled={props.refreshing}
            onClick={props.onRefresh}
            className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
          >
            <RefreshCwIcon
              aria-hidden
              className={cn("size-3", props.refreshing && "animate-spin")}
            />
            <T>Refresh</T>
          </button>
          <button
            type="button"
            onClick={props.onOpenUsage}
            className="inline-flex cursor-pointer items-center gap-0.5 rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <T>Usage</T>
            <ArrowUpRightIcon aria-hidden className="size-3" />
          </button>
        </span>
      </div>

      <div className="flex max-h-64 flex-col gap-2 overflow-y-auto pe-0.5">
        {props.quota.groups.map((group) => {
          const sameEnvironment =
            props.activeAccountContext !== null &&
            group.environmentId === props.activeAccountContext.environmentId;
          const isCurrent =
            sameEnvironment &&
            group.instanceId !== undefined &&
            props.activeAccountContext?.instanceId === group.instanceId;
          const canSwitch = sameEnvironment && group.instanceId !== undefined && !isCurrent;
          const switchDisabled = props.activeAccountContext?.switchDisabled === true;
          const accountAccent =
            normalizeProviderAccentColor(group.accentColor) ?? barColor(group.driver);

          return (
            <div
              key={group.key}
              data-agent-island-quota-group={group.instanceId ?? group.key}
              className={cn(
                "flex flex-col gap-1.5 rounded-lg",
                isCurrent && "bg-primary/6 px-2 py-1.5",
                canSwitch && "px-1.5 py-1 transition-colors hover:bg-accent/45",
              )}
            >
              <div className="flex items-center justify-between gap-2 text-2xs">
                <span className="flex min-w-0 items-center gap-1.5">
                  {canSwitch || isCurrent ? (
                    <span
                      aria-hidden
                      className="size-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: accountAccent }}
                    />
                  ) : null}
                  <span className="truncate font-semibold text-foreground">
                    {group.accountLabel}
                  </span>
                  {group.plan ? (
                    <span className="shrink-0 text-3xs text-muted-foreground">{group.plan}</span>
                  ) : null}
                </span>
                {isCurrent ? (
                  <span
                    data-agent-island-current={group.instanceId}
                    className="inline-flex shrink-0 items-center rounded-full bg-primary/12 px-1.5 py-0.5 text-3xs font-medium text-primary"
                  >
                    <T>Current</T>
                  </span>
                ) : canSwitch && group.instanceId !== undefined ? (
                  <button
                    type="button"
                    disabled={switchDisabled}
                    data-agent-island-switch={group.instanceId}
                    aria-label={gt("Switch to {account}", { account: group.accountLabel })}
                    onClick={() => {
                      const targetInstanceId = group.instanceId;
                      if (targetInstanceId === undefined) return;
                      props.onSwitchAccount({
                        environmentId: group.environmentId,
                        instanceId: targetInstanceId,
                        driver: group.driver,
                        accountLabel: group.accountLabel,
                      });
                    }}
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-border/70 bg-background/70 px-1.5 py-0.5 text-3xs font-medium text-foreground transition-colors hover:border-border hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <ArrowRightLeftIcon aria-hidden className="size-2.5 shrink-0" />
                    <T>Switch</T>
                  </button>
                ) : null}
              </div>
              <div className="flex flex-col gap-1.5">
                {group.windows.map((row) => {
                  const resetsIn = formatResetsIn(row.window, props.now, messages);
                  const color = quotaFillColor(row);
                  return (
                    <div key={row.key} className="flex flex-col gap-1">
                      <div className="flex items-baseline justify-between gap-2 text-2xs">
                        <span className="min-w-0 flex-1 truncate text-muted-foreground">
                          {row.windowLabel}
                        </span>
                        <span className="flex shrink-0 items-baseline gap-1.5 font-mono whitespace-nowrap tabular-nums">
                          <span
                            className={cn(
                              "font-semibold",
                              row.isLow ? "text-destructive" : "text-foreground",
                            )}
                          >
                            {row.remaining}%
                          </span>
                          {resetsIn ? (
                            <span className="text-3xs text-muted-foreground">{resetsIn}</span>
                          ) : null}
                        </span>
                      </div>
                      <div
                        role="img"
                        aria-label={gt("{account} {window}: {remaining}% left", {
                          account: row.accountLabel,
                          window: row.windowLabel,
                          remaining: row.remaining,
                        })}
                        className="relative h-1.5 w-full rounded-full bg-muted/90"
                      >
                        {row.remaining > 0 ? (
                          <div
                            data-agent-island-bar-fill="true"
                            className="h-full rounded-full"
                            style={{ width: `${row.remaining}%`, backgroundColor: color }}
                          />
                        ) : null}
                        {row.timeLeft !== null ? (
                          <span
                            aria-hidden
                            className="absolute -top-0.5 -bottom-0.5 w-0.5 -translate-x-1/2 rounded-full bg-foreground/80"
                            style={{ left: `clamp(2px, ${row.timeLeft}%, calc(100% - 2px))` }}
                          />
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function AgentIslandActivitySection(props: {
  runningItems: ReadonlyArray<AgentIslandRunningItem>;
  completedUnreadItems: ReadonlyArray<AgentIslandCompletedItem>;
  unreadRoomsCount: number;
  onJumpThread: (threadRef: ScopedThreadRef) => void;
  onOpenRooms: () => void;
}) {
  const gt = useGT();

  return (
    <div
      data-agent-island-stagger="3"
      className="flex flex-col gap-1 border-t border-border/65 pt-2"
    >
      <div className="flex items-center justify-between text-2xs text-muted-foreground">
        <span className="font-semibold text-foreground">
          <T>Active tasks</T>
        </span>
        <span>
          <T>Click to jump</T>
        </span>
      </div>
      <ul className="flex max-h-36 flex-col gap-0.5 overflow-y-auto">
        {props.runningItems.map((item) => (
          <li key={item.key}>
            <button
              type="button"
              onClick={() => props.onJumpThread(item.threadRef)}
              className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              {item.stalledSince != null ? (
                <AlertTriangleIcon aria-hidden className="size-3.5 shrink-0 text-warning" />
              ) : (
                <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-info" />
              )}
              <span className="min-w-0 flex-1 truncate text-xs">{item.title}</span>
              {item.stalledSince != null ? (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-warning-surface px-1.5 py-0.5 text-3xs font-medium text-warning-foreground">
                  <span>
                    {item.subagentStalled
                      ? gt("Subagent stalled", {
                          $context: "thread status: subagent silent past threshold",
                        })
                      : gt("Stalled", {
                          $context: "thread status: active run silent past threshold",
                        })}
                  </span>
                  <WorkingDuration
                    environmentId={item.threadRef.environmentId}
                    startedAt={item.stalledSince}
                    tone="warning"
                  />
                </span>
              ) : (
                <WorkingDuration
                  environmentId={item.threadRef.environmentId}
                  startedAt={item.startedAt}
                />
              )}
            </button>
          </li>
        ))}
        {props.completedUnreadItems.slice(0, 4).map((item) => (
          <li key={item.key}>
            <button
              type="button"
              onClick={() => props.onJumpThread(item.threadRef)}
              className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              {item.failed ? (
                <AlertCircleIcon aria-hidden className="size-3.5 shrink-0 text-destructive" />
              ) : (
                <CheckCircle2Icon aria-hidden className="size-3.5 shrink-0 text-success" />
              )}
              <span className="min-w-0 flex-1 truncate text-xs">{item.title}</span>
              <span
                className={cn(
                  "shrink-0 rounded-sm px-1.5 py-0.5 text-3xs font-medium",
                  item.failed ? "bg-destructive/15 text-destructive" : "bg-success/15 text-success",
                )}
              >
                {item.failed ? gt("Failed") : gt("Done")}
              </span>
            </button>
          </li>
        ))}
        {props.unreadRoomsCount > 0 ? (
          <li>
            <button
              type="button"
              onClick={props.onOpenRooms}
              className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <MessagesSquareIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
              <span className="min-w-0 flex-1 truncate text-xs">
                <T>Group chat</T>
              </span>
              <span className="shrink-0 rounded-sm bg-primary/15 px-1.5 py-0.5 font-mono text-3xs font-medium text-primary tabular-nums">
                {gt("{count} unread", { count: formatUnreadBadgeCount(props.unreadRoomsCount) })}
              </span>
            </button>
          </li>
        ) : null}
      </ul>
    </div>
  );
}

function AgentIslandQuickDock(props: {
  summary: AgentIslandSummary;
  unreadRoomsCount: number;
  currentThreadKey: string | null;
  currentViewingRoomId: string | null;
  onJumpThread: (threadRef: ScopedThreadRef) => void;
  onOpenRooms: (roomId?: string) => void;
}) {
  const gt = useGT();
  const notificationMode = useClientSettings((settings) => settings.notificationMode);
  const { theme, resolvedTheme, themeHalves, setTheme, setAppearanceMode } = useTheme();
  const isMuted = !hasNotificationSound(notificationMode);
  const isDark = resolvedTheme === "dark";
  const themeToggleLabel = isDark ? gt("Switch to light mode") : gt("Switch to dark mode");

  const toggleMute = () => {
    const next: NotificationMode =
      notificationMode === "off"
        ? "sound"
        : notificationMode === "notifications"
          ? "notifications-and-sound"
          : notificationMode === "notifications-and-sound"
            ? "notifications"
            : "off";
    if (hasNotificationSound(next)) {
      unlockNotificationAudio();
      void updateClientSettings({ notificationMode: next });
      void playUiFeedbackSound("click", () => true);
      return;
    }
    void updateClientSettings({ notificationMode: next });
  };

  const jumpUrgent = () => {
    const target = pickHighestPrioritySummonTarget({
      attentionItems: props.summary.attentionItems,
      completedUnreadItems: props.summary.completedUnreadItems,
      roomsStorage: getCurrentRoomsSnapshot(),
      currentThreadKey: props.currentThreadKey,
      currentViewingRoomId: props.currentViewingRoomId,
    });
    if (target === null) return;
    if (target.kind === "room") props.onOpenRooms(target.roomId);
    else props.onJumpThread(target.threadRef);
  };

  const toggleTheme = () => {
    const nextAppearance = isDark ? "light" : "dark";
    const definition = getThemeDefinition(theme);
    const supportsNextAppearance =
      Boolean(themeHalves?.[nextAppearance]) ||
      !definition ||
      getThemeColorsForMode(definition, nextAppearance) !== null;
    if (supportsNextAppearance) {
      setAppearanceMode(nextAppearance);
      return;
    }
    setTheme(nextAppearance);
    setAppearanceMode(nextAppearance);
  };

  const hasUrgentTarget =
    props.summary.attentionItems.length > 0 ||
    props.summary.completedUnreadItems.length > 0 ||
    props.unreadRoomsCount > 0;

  return (
    <div
      data-agent-island-stagger="4"
      className="grid grid-cols-4 gap-1.5 border-t border-border/65 pt-2"
    >
      <button
        type="button"
        onClick={toggleMute}
        aria-pressed={isMuted}
        className={cn(
          "inline-flex cursor-pointer items-center justify-center gap-1 rounded-lg border px-2 py-1 text-2xs font-medium transition-colors",
          isMuted
            ? "border-warning/45 bg-warning/15 text-warning"
            : "border-border/80 bg-secondary/70 text-foreground hover:bg-accent",
        )}
      >
        {isMuted ? (
          <BellOffIcon aria-hidden className="size-3 shrink-0" />
        ) : (
          <BellIcon aria-hidden className="size-3 shrink-0" />
        )}
        <span className="truncate">{isMuted ? gt("Muted") : gt("Sound")}</span>
      </button>

      <button
        type="button"
        onClick={() => props.onOpenRooms()}
        className="inline-flex cursor-pointer items-center justify-center gap-1 rounded-lg border border-border/80 bg-secondary/70 px-2 py-1 text-2xs font-medium text-foreground transition-colors hover:bg-accent"
      >
        <MessagesSquareIcon aria-hidden className="size-3 shrink-0 text-primary" />
        <span className="truncate">
          <T>Group chat</T>
        </span>
      </button>

      <button
        type="button"
        disabled={!hasUrgentTarget}
        onClick={jumpUrgent}
        className="inline-flex cursor-pointer items-center justify-center gap-1 rounded-lg border border-border/80 bg-secondary/70 px-2 py-1 text-2xs font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-45"
      >
        <ZapIcon aria-hidden className="size-3 shrink-0 text-warning" />
        <span className="truncate">
          <T>Next urgent</T>
        </span>
      </button>

      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              onClick={toggleTheme}
              aria-pressed={isDark}
              aria-label={themeToggleLabel}
              className="inline-flex cursor-pointer items-center justify-center gap-1 rounded-lg border border-border/80 bg-secondary/70 px-2 py-1 text-2xs font-medium text-foreground transition-colors hover:bg-accent"
            />
          }
        >
          {isDark ? (
            <SunIcon aria-hidden className="size-3 shrink-0 text-warning" />
          ) : (
            <MoonIcon aria-hidden className="size-3 shrink-0" />
          )}
          <span className="truncate">
            {isDark
              ? gt("Light", { $context: "quick action button, switch to light mode" })
              : gt("Dark", { $context: "quick action button, switch to dark mode" })}
          </span>
        </TooltipTrigger>
        <TooltipPopup side="bottom">{themeToggleLabel}</TooltipPopup>
      </Tooltip>
    </div>
  );
}

function AgentIslandItemHeader(props: {
  item: AgentIslandAttentionItem;
  position: number;
  total: number;
}) {
  const gt = useGT();
  const project = useProject(
    scopeProjectRef(props.item.threadRef.environmentId, props.item.projectId),
  );
  return (
    <div className="mb-2 flex min-w-0 items-start gap-2">
      <span
        className={
          props.item.kind === "approval"
            ? "shrink-0 rounded-sm bg-warning-surface px-1.5 py-0.5 font-medium text-warning-foreground"
            : "shrink-0 rounded-sm bg-info/12 px-1.5 py-0.5 font-medium text-info-foreground"
        }
      >
        {props.item.kind === "approval" ? gt("Approval needed") : gt("Input needed")}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium text-sm">{props.item.title}</span>
        {project ? <span className="truncate text-muted-foreground">{project.title}</span> : null}
      </span>
      <span className="shrink-0 text-muted-foreground tabular-nums">
        {gt("{position} / {total}", { position: props.position, total: props.total })}
      </span>
    </div>
  );
}

function AgentIslandRequestDetail(props: {
  item: AgentIslandAttentionItem;
  keyboardActive: boolean;
  onApproved: () => void;
  onJump: (threadRef: ScopedThreadRef) => void;
}) {
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(props.item.threadRef));
  const approval = props.item.kind === "approval" ? (pending?.approvals[0] ?? null) : null;
  if (approval !== null) {
    return (
      <AgentIslandApproval
        key={approval.requestId}
        threadRef={props.item.threadRef}
        approval={approval}
        keyboardActive={props.keyboardActive}
        onApproved={props.onApproved}
        onJump={props.onJump}
      />
    );
  }
  const question = pending?.userInputs[0]?.questions[0]?.question ?? null;
  return (
    <div className="flex flex-col gap-2">
      {question !== null ? (
        <p className="line-clamp-3 whitespace-pre-wrap break-words">{question}</p>
      ) : props.item.kind === "approval" ? (
        <p className="text-muted-foreground">
          <T>Loading request…</T>
        </p>
      ) : null}
      <div className="flex justify-end">
        <Button size="xs" onClick={() => props.onJump(props.item.threadRef)}>
          <T>Jump to thread</T>
        </Button>
      </div>
    </div>
  );
}

function AgentIslandApproval(props: {
  threadRef: ScopedThreadRef;
  approval: ThreadPendingApproval;
  keyboardActive: boolean;
  onApproved: () => void;
  onJump: (threadRef: ScopedThreadRef) => void;
}) {
  const { approval, threadRef } = props;
  const canRespond = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const gt = useGT();
  const [responding, setResponding] = useState(false);
  const [answered, setAnswered] = useState(false);
  const [failed, setFailed] = useState(false);
  const live = approval.responseCapability === "live";

  const respondToApproval = async (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => {
    if (!canRespond || !live || responding || answered) return;
    if (decision === "accept" || decision === "acceptForSession") {
      playApprovalClick();
      props.onApproved();
    }
    setResponding(true);
    setFailed(false);
    const result = await respond({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, requestId, decision },
    });
    const succeeded = result._tag === "Success";
    // The request stays listed until the shell catches up; a second Enter must not answer it again.
    if (succeeded) setAnswered(true);
    else if (!isAtomCommandInterrupted(result)) setFailed(true);
    setResponding(false);
    return result;
  };
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (keyActionOf(event) !== "approve") return;
    event.preventDefault();
    event.stopPropagation();
    void respondToApproval(approval.requestId, "accept");
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window keydown listener that answers Enter for the shown approval only when explicitly pinned
  useEffect(() => {
    if (!props.keyboardActive) return;
    const listener = (event: KeyboardEvent) => onKeyDown(event);
    window.addEventListener("keydown", listener, true);
    return () => window.removeEventListener("keydown", listener, true);
  }, [props.keyboardActive]);

  return (
    <div className="flex flex-col gap-2">
      <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/60 px-2 py-1.5 font-mono">
        {approval.detail || approval.requestKind}
      </pre>
      {approval.reason ? <p className="text-muted-foreground">{approval.reason}</p> : null}
      {!live ? (
        <p className="text-warning">
          <T>Provider process is gone. Interrupt or restart the thread to respond.</T>
        </p>
      ) : null}
      {failed ? (
        <p role="alert" className="text-destructive">
          {gt("Failed to submit approval decision.")}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        <Button size="xs" variant="ghost" onClick={() => props.onJump(threadRef)}>
          <T>Open thread</T>
        </Button>
        <ComposerPendingApprovalActions
          requestId={approval.requestId}
          isResponding={responding || answered}
          canRespond={live}
          disabled={!canRespond}
          options={approval.options}
          onRespondToApproval={respondToApproval}
        />
      </div>
    </div>
  );
}

function AgentIslandKeyHints(props: {
  kind: AgentIslandAttentionItem["kind"];
  multiple: boolean;
  toggleShortcutLabel: string | null;
}) {
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-border/60 border-t pt-2 text-muted-foreground">
      {props.kind === "approval" ? (
        <span className="flex items-center gap-1">
          <Kbd>Enter</Kbd>
          <T>approve</T>
        </span>
      ) : null}
      <span className="flex items-center gap-1">
        <Kbd>{props.kind === "approval" ? "⇧ Enter" : "Enter"}</Kbd>
        <T>open</T>
      </span>
      {props.multiple ? (
        <span className="flex items-center gap-1">
          <Kbd>Tab</Kbd>
          <T>next</T>
        </span>
      ) : null}
      <span className="flex items-center gap-1">
        <Kbd>Esc</Kbd>
        <T>close</T>
      </span>
      {props.toggleShortcutLabel ? (
        <span className="ms-auto flex items-center gap-1">
          <Kbd>{props.toggleShortcutLabel}</Kbd>
        </span>
      ) : null}
    </div>
  );
}

function WorkingDuration(props: {
  environmentId: EnvironmentId;
  startedAt: string | null;
  tone?: "info" | "warning";
}) {
  const startedMs = props.startedAt === null ? Number.NaN : Date.parse(props.startedAt);
  if (Number.isNaN(startedMs)) return null;
  return (
    <WorkingDurationLabel
      environmentId={props.environmentId}
      startedMs={startedMs}
      tone={props.tone ?? "info"}
    />
  );
}

// Self-ticking so only the label re-renders each second, and only while the card is open.
function WorkingDurationLabel(props: {
  environmentId: EnvironmentId;
  startedAt?: never;
  startedMs: number;
  tone: "info" | "warning";
}) {
  const [nowMs, observe] = useVisibleSecond();
  const messages = useMessages();
  return (
    <span
      ref={observe}
      className={cn(
        "shrink-0 font-mono text-2xs tabular-nums",
        props.tone === "warning" ? "text-warning-foreground" : "text-info",
      )}
    >
      {formatWorkingDurationLabel(
        toServerClock(props.environmentId, nowMs) - props.startedMs,
        messages,
      )}
    </span>
  );
}
