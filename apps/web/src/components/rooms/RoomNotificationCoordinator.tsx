import { useNavigate, useRouterState } from "@tanstack/react-router";
import { msg } from "gt-react";
import { AlertCircleIcon, CheckCircle2Icon, MessagesSquareIcon } from "lucide-react";
import { useEffect, useEffectEvent } from "react";

import { toastManager } from "~/components/ui/toast";
import { getClientSettings } from "~/hooks/useSettings";
import { m } from "~/i18n/messages";
import { isWindowsPlatform } from "~/lib/utils";
import type { RoomCompletionNotice } from "~/state/rooms/notifications";
import {
  markRoomAsRead,
  readActiveRoomId,
  readTotalUnreadRoomCount,
  startRoomBackgroundWatch,
  subscribeRoomCompletionNotices,
} from "~/state/rooms/useRoomsController";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
  setNotificationBadge,
} from "~/threadNotifications";

function readViewingRoomId(pathname: string, search: unknown): string | null {
  if (!pathname.startsWith("/rooms")) return null;
  const requested =
    typeof search === "object" && search !== null && "room" in search
      ? typeof (search as { readonly room?: unknown }).room === "string"
        ? (search as { readonly room: string }).room
        : null
      : null;
  return readActiveRoomId(requested);
}

function noticeTitle(notice: RoomCompletionNotice): string {
  if (notice.kind === "relay_completed") {
    return m(msg("{room} · Relay completed", { room: notice.roomName }));
  }
  if (notice.kind === "failed") {
    return m(
      msg("{room} · @{alias} failed", {
        room: notice.roomName,
        alias: notice.senderAlias ?? "?",
      }),
    );
  }
  return m(
    msg("{room} · @{alias} replied", {
      room: notice.roomName,
      alias: notice.senderAlias ?? "?",
    }),
  );
}

/**
 * Watches in-flight group chat deliveries across routes, keeps read watermarks current while
 * viewing a room, and pops WeChat-style completion toasts / desktop alerts when replies land.
 */
export function RoomNotificationCoordinator() {
  const navigate = useNavigate();
  const viewingRoomId = useRouterState({
    select: (state) => readViewingRoomId(state.location.pathname, state.location.search),
  });

  const handleNotices = useEffectEvent((notices: readonly RoomCompletionNotice[]) => {
    const isWindowActive =
      typeof document !== "undefined" &&
      document.visibilityState === "visible" &&
      document.hasFocus();
    const { notificationMode } = getClientSettings();
    let shouldPlaySound = false;

    for (const notice of notices) {
      const viewingThisRoom = isWindowActive && viewingRoomId === notice.roomId;
      if (viewingThisRoom) {
        markRoomAsRead(notice.roomId);
        shouldPlaySound = true;
        continue;
      }

      shouldPlaySound = true;
      const title = noticeTitle(notice);
      const description = notice.preview || undefined;

      if (isWindowActive) {
        const toastId = toastManager.add({
          type: notice.kind === "failed" ? "error" : "success",
          title,
          ...(description ? { description } : {}),
          data: {
            hideCopyButton: true,
            leadingIcon:
              notice.kind === "failed" ? (
                <AlertCircleIcon aria-hidden className="size-4 text-destructive-foreground" />
              ) : notice.kind === "relay_completed" ? (
                <CheckCircle2Icon aria-hidden className="size-4 text-success-foreground" />
              ) : (
                <MessagesSquareIcon aria-hidden className="size-4 text-success-foreground" />
              ),
          },
          actionProps: {
            children: m(msg("Open group")),
            onClick: () => {
              toastManager.close(toastId);
              markRoomAsRead(notice.roomId);
              void navigate({ to: "/rooms", search: { room: notice.roomId } });
            },
          },
        });
        continue;
      }

      setNotificationBadge(Math.max(1, readTotalUnreadRoomCount()));
      if (
        hasDesktopNotifications(notificationMode) &&
        typeof Notification !== "undefined" &&
        Notification.permission === "granted"
      ) {
        try {
          const desktopNotice = new Notification(title, {
            ...(description ? { body: description } : {}),
            tag: `room-${notice.roomId}`,
            silent: true,
            requireInteraction: isWindowsPlatform(navigator.platform),
          });
          desktopNotice.addEventListener("click", () => {
            desktopNotice.close();
            window.focus();
            void window.desktopBridge?.revealWindow().catch(() => undefined);
            markRoomAsRead(notice.roomId);
            void navigate({ to: "/rooms", search: { room: notice.roomId } });
          });
        } catch {
          // Desktop Notification constructor can reject in restricted contexts.
        }
      }
    }

    if (shouldPlaySound && hasNotificationSound(notificationMode)) {
      void playNotificationSound("completion", () =>
        hasNotificationSound(getClientSettings().notificationMode),
      );
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to background room delivery completion notices while mounted
  useEffect(() => {
    startRoomBackgroundWatch();
    return subscribeRoomCompletionNotices((notices) => handleNotices(notices));
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- marks the actively viewed room read on route change or window focus
  useEffect(() => {
    if (!viewingRoomId) return;
    if (document.visibilityState === "visible" && document.hasFocus()) {
      markRoomAsRead(viewingRoomId);
    }
    const onFocus = () => markRoomAsRead(viewingRoomId);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [viewingRoomId]);

  return null;
}
