import type {
  DesktopGlobalSummonShortcutState,
  DesktopMainWindowRouteTarget,
  DesktopRoomsWindowTarget,
  DesktopRoomsWindowViewMode,
} from "@t3tools/contracts";
import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef } from "react";

import { isCommandPaletteOpen } from "../commandPaletteBus";
import { getClientSettings } from "../hooks/useSettings";
import { isModelPickerOpen } from "../modelPickerVisibility";
import { readEnvironmentShellSequence, useQuietThreadShells } from "../state/entities";
import { deriveRoomBadgeSummary } from "../state/rooms/notifications";
import {
  getCurrentRoomsSnapshot,
  markRoomAsRead,
  readActiveRoomId,
  subscribeRoomCompletionNotices,
  subscribeRoomsSnapshot,
} from "../state/rooms/useRoomsController";
import { buildThreadRouteParams } from "../threadRoutes";
import { unlockNotificationAudio } from "../threadNotifications";
import { formatGlobalShortcutLabel, pickHighestPrioritySummonTarget } from "./globalSummonLogic";
import {
  deriveAgentIslandSummary,
  getOptimisticCompletedReadsSnapshot,
  reconcileOptimisticCompletedReads,
} from "./island/agentIslandLogic";
import {
  isGlobalRoomsToggleShortcut,
  isLatchedStandaloneRoomsWindow,
  isRoomsPathname,
  isStandaloneRoomsLocation,
  readLastNonRoomsHref,
  readLastRoomsHref,
  recordNonRoomsLocation,
  recordRoomsLocation,
  triggerRoomsEntrance,
} from "./rooms/roomsEntrance";
import { useUiStateStore } from "../uiStateStore";
import { toastManager } from "./ui/toast";

function isVisibleModalDialog(element: Element): boolean {
  if (!element.isConnected) return false;
  // Base UI keepMounted popups stay in the DOM when closed; ignore them once exit finishes.
  const closedAncestor = element.closest("[data-closed]");
  if (closedAncestor && !closedAncestor.hasAttribute("data-ending-style")) {
    return false;
  }
  if (element.closest('[hidden], [inert], [aria-hidden="true"]')) {
    return false;
  }
  if (element instanceof HTMLElement) {
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") {
      return false;
    }
  }
  return true;
}

function isModalDialogOpen(): boolean {
  if (typeof document === "undefined") return false;
  const dialogs = document.querySelectorAll(
    '[role="alertdialog"], [role="dialog"][aria-modal="true"]',
  );
  for (const dialog of dialogs) {
    if (isVisibleModalDialog(dialog)) {
      return true;
    }
  }
  return false;
}

/**
 * Listens for desktop global summon hotkey events (`Alt+Z` by default), tray actions, and the
 * app-wide `Alt+G` group-chat toggle shortcut (capture-phase, independent of sidebar visibility
 * and composer focus).
 */
export function GlobalSummonCoordinator({
  standaloneRooms = false,
}: {
  readonly standaloneRooms?: boolean;
} = {}) {
  const gt = useGT();
  const shells = useQuietThreadShells();
  const navigate = useNavigate();
  const router = useRouter();
  const notifiedConflictRef = useRef<string | null>(null);
  const routeContext = useRouterState({
    structuralSharing: true,
    select: (state) => {
      const pathname = state.location.pathname;
      const href = state.location.href;
      const searchRecord = state.location.search as Record<string, unknown>;
      const isRooms = isRoomsPathname(pathname);
      const isStandalone = isStandaloneRoomsLocation(pathname, searchRecord);
      const isSettings = pathname.startsWith("/settings");
      const requestedRoomId = typeof searchRecord.room === "string" ? searchRecord.room : null;
      const threadMatch = /^\/([^/]+)\/([^/]+)$/.exec(pathname);
      const currentThreadKey =
        !isRooms && threadMatch?.[1] && threadMatch[2]
          ? `${decodeURIComponent(threadMatch[1])}:${decodeURIComponent(threadMatch[2])}`
          : null;
      return { href, isRooms, isStandalone, requestedRoomId, currentThreadKey, isSettings };
    },
  });
  const isStandalone =
    standaloneRooms || isLatchedStandaloneRoomsWindow() || routeContext.isStandalone;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- remembers last non-rooms and rooms locations (including ?room=&view=office) so Alt+G round-trips preserve view state
  useEffect(() => {
    if (isStandalone) return;
    if (routeContext.isRooms) {
      recordRoomsLocation(routeContext.href);
    } else {
      recordNonRoomsLocation(routeContext.href);
    }
  }, [isStandalone, routeContext.href, routeContext.isRooms]);

  const handleRoomsToggleHotkey = useEffectEvent((event: KeyboardEvent) => {
    if (isStandalone) return;
    const blocked = isCommandPaletteOpen() || isModelPickerOpen() || isModalDialogOpen();
    if (!isGlobalRoomsToggleShortcut(event, blocked)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (routeContext.isRooms) {
      recordRoomsLocation(routeContext.href);
      const returnHref = readLastNonRoomsHref();
      if (returnHref) {
        void router.navigate({ href: returnHref });
      } else {
        void router.navigate({ to: "/" });
      }
      return;
    }
    recordNonRoomsLocation(routeContext.href);
    try {
      unlockNotificationAudio();
    } catch {
      // Never let audio backend restrictions block Alt+G navigation.
    }
    triggerRoomsEntrance("hotkey");
    const lastRoomsHref = readLastRoomsHref();
    if (lastRoomsHref) {
      void router.navigate({ href: lastRoomsHref });
    } else {
      void router.navigate({ to: "/rooms" });
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- global capture-phase Alt+G shortcut works regardless of composer focus, xterm drawer, or collapsed sidebar
  useEffect(() => {
    if (isStandalone) return;
    const onKeyDown = (event: KeyboardEvent) => {
      handleRoomsToggleHotkey(event);
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [isStandalone]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps active room marked read across hydration, focus, visibility change, cross-window snapshot sync, and live completion notices in standalone mode where RoomNotificationCoordinator is suppressed
  useEffect(() => {
    if (!isStandalone || !routeContext.isRooms) return;
    let lastSyncedRoomId: string | null = null;
    let syncingRead = false;
    const resolveActiveRoomId = () => readActiveRoomId(routeContext.requestedRoomId);
    const markIfActive = () => {
      if (syncingRead) return;
      const roomId = resolveActiveRoomId();
      if (!roomId) {
        lastSyncedRoomId = null;
        return;
      }
      if (document.visibilityState === "visible" && document.hasFocus()) {
        lastSyncedRoomId = roomId;
        syncingRead = true;
        markRoomAsRead(roomId);
        syncingRead = false;
      }
    };
    markIfActive();
    const onFocus = () => {
      const roomId = resolveActiveRoomId();
      if (roomId) {
        lastSyncedRoomId = roomId;
        syncingRead = true;
        markRoomAsRead(roomId);
        syncingRead = false;
      }
    };
    const onVisibilityChange = () => markIfActive();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);
    const unsubscribeRooms = subscribeRoomsSnapshot(() => {
      if (syncingRead) return;
      const roomId = resolveActiveRoomId();
      if (!roomId) {
        lastSyncedRoomId = null;
        return;
      }
      if (document.visibilityState !== "visible" || !document.hasFocus()) {
        return;
      }
      if (roomId !== lastSyncedRoomId) {
        markIfActive();
        return;
      }
      const snapshot = getCurrentRoomsSnapshot();
      if (
        deriveRoomBadgeSummary(
          snapshot.messages[roomId] ?? [],
          snapshot.lastReadAtByRoom?.[roomId],
          false,
        ).unreadCount > 0
      ) {
        markIfActive();
      }
    });
    const unsubscribeNotices = subscribeRoomCompletionNotices((notices) => {
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      const activeRoomId = resolveActiveRoomId();
      if (!activeRoomId) return;
      for (const notice of notices) {
        if (notice.roomId === activeRoomId) {
          lastSyncedRoomId = activeRoomId;
          syncingRead = true;
          markRoomAsRead(notice.roomId);
          syncingRead = false;
        }
      }
    });
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      unsubscribeRooms();
      unsubscribeNotices();
    };
  }, [isStandalone, routeContext.isRooms, routeContext.requestedRoomId]);

  const handleShortcutState = useEffectEvent((state: DesktopGlobalSummonShortcutState) => {
    if (state.status !== "conflict") {
      notifiedConflictRef.current = null;
      return;
    }
    const conflictKey = (state.accelerator ?? state.configuredShortcut).trim().toLowerCase();
    if (conflictKey.length === 0 || notifiedConflictRef.current === conflictKey) {
      return;
    }
    notifiedConflictRef.current = conflictKey;
    if (routeContext.isSettings) {
      return;
    }
    const label = formatGlobalShortcutLabel(state.accelerator ?? state.configuredShortcut);
    toastManager.add({
      type: "warning",
      title: gt("Global shortcut {shortcut} is unavailable", { shortcut: label }),
      description: gt(
        "Another app (such as NVIDIA Overlay) may already be using it. Switch to an alternate shortcut in Settings.",
      ),
      actionProps: {
        children: gt("Change shortcut"),
        onClick: () => {
          void navigate({ to: "/settings/general", hash: "global-summon-shortcut" });
        },
      },
    });
  });

  const handleSummonAction = useEffectEvent((action: string) => {
    if (action !== "summon.open-latest" && action !== "summon.focused-toggle") return;
    const optimisticBefore = getOptimisticCompletedReadsSnapshot();
    const environmentSequenceById =
      optimisticBefore.size === 0
        ? undefined
        : new Map(
            [...optimisticBefore.values()].flatMap((entry) => {
              const sequence = readEnvironmentShellSequence(entry.environmentId);
              return sequence === undefined ? [] : ([[entry.environmentId, sequence]] as const);
            }),
          );
    reconcileOptimisticCompletedReads(
      shells,
      environmentSequenceById,
      (environmentId) => readEnvironmentShellSequence(environmentId) !== undefined,
    );
    const summary = deriveAgentIslandSummary(shells, {
      muteAgentTriggeredCompletions: getClientSettings().muteAgentTriggeredCompletions,
      localLastVisitedAtById: useUiStateStore.getState().threadLastVisitedAtById,
      optimisticReadByKey: getOptimisticCompletedReadsSnapshot(),
      ...(environmentSequenceById ? { environmentSequenceById } : {}),
    });
    const target = pickHighestPrioritySummonTarget({
      attentionItems: summary.attentionItems,
      completedUnreadItems: summary.completedUnreadItems,
      roomsStorage: getCurrentRoomsSnapshot(),
      currentThreadKey: routeContext.currentThreadKey,
      currentViewingRoomId: routeContext.isRooms
        ? readActiveRoomId(routeContext.requestedRoomId)
        : null,
    });

    if (target !== null) {
      if (target.kind === "room") {
        markRoomAsRead(target.roomId);
        if (!routeContext.isRooms) {
          recordNonRoomsLocation(routeContext.href);
        }
        triggerRoomsEntrance("navigation");
        void navigate({ to: "/rooms", search: { room: target.roomId } });
      } else {
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(target.threadRef),
        });
      }
      return;
    }

    if (action === "summon.focused-toggle") {
      void window.desktopBridge?.hideWindowToTray?.().catch(() => undefined);
    }
  });

  const handleRoomsWindowNavigate = useEffectEvent((target: DesktopRoomsWindowTarget) => {
    if (target.roomId) {
      markRoomAsRead(target.roomId);
    }
    void navigate({
      to: "/rooms",
      search: (prev) => {
        const prevRecord = prev as Record<string, unknown>;
        const nextRoom =
          target.roomId !== undefined
            ? (target.roomId ?? undefined)
            : typeof prevRecord.room === "string" && prevRecord.room
              ? prevRecord.room
              : undefined;
        const prevView = prevRecord.view as DesktopRoomsWindowViewMode | undefined;
        const nextView =
          target.view !== undefined
            ? target.view && target.view !== "timeline"
              ? target.view
              : undefined
            : prevView && prevView !== "timeline"
              ? prevView
              : undefined;
        return {
          standalone: true,
          ...(nextRoom ? { room: nextRoom } : {}),
          ...(nextView ? { view: nextView } : {}),
        };
      },
      replace: true,
    });
  });

  const handleMainWindowNavigateRooms = useEffectEvent((target: DesktopRoomsWindowTarget) => {
    if (!routeContext.isRooms) {
      recordNonRoomsLocation(routeContext.href);
    }
    if (target.roomId) {
      markRoomAsRead(target.roomId);
    }
    triggerRoomsEntrance("navigation");
    const nextView = target.view && target.view !== "timeline" ? target.view : undefined;
    void navigate({
      to: "/rooms",
      search: {
        ...(target.roomId ? { room: target.roomId } : {}),
        ...(nextView ? { view: nextView } : {}),
      },
    });
  });

  const handleMainWindowNavigateRoute = useEffectEvent((target: DesktopMainWindowRouteTarget) => {
    if (target.kind === "thread") {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams({
          environmentId: target.environmentId,
          threadId: target.threadId,
        }),
      });
      return;
    }
    if (target.kind === "settings" && target.section === "threads") {
      void navigate({ to: "/settings/threads" });
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to desktop global hotkey actions, conflict status, and cross-window rooms navigation from Electron main
  useEffect(() => {
    const bridge = window.desktopBridge;
    if (!bridge) return;
    if (isStandalone) {
      return bridge.onRoomsWindowNavigate?.((target) => {
        handleRoomsWindowNavigate(target);
      });
    }
    let active = true;
    const unsubscribeMenu = bridge.onMenuAction((action) => {
      handleSummonAction(action);
    });
    const unsubscribeMainDock = bridge.onMainWindowNavigateRooms?.((target) => {
      handleMainWindowNavigateRooms(target);
    });
    const unsubscribeMainRoute = bridge.onMainWindowNavigateRoute?.((target) => {
      handleMainWindowNavigateRoute(target);
    });
    void bridge
      .getGlobalSummonShortcutState?.()
      .then((state) => {
        if (active) handleShortcutState(state);
      })
      .catch(() => undefined);
    const unsubscribeShortcutState = bridge.onGlobalSummonShortcutState?.((state) => {
      if (active) handleShortcutState(state);
    });
    return () => {
      active = false;
      unsubscribeMenu();
      unsubscribeMainDock?.();
      unsubscribeMainRoute?.();
      unsubscribeShortcutState?.();
    };
  }, [isStandalone]);

  return null;
}
