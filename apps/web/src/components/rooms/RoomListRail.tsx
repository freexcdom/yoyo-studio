import { useGT } from "gt-react";
import { PencilIcon, PlusIcon, SearchIcon, Trash2Icon, XIcon } from "lucide-react";
import { useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { formatUnreadBadgeCount } from "~/state/rooms/notifications";
import { useThreadCharacterOverrides } from "~/state/rooms/characterOverrides";
import type { ChatRoom, RoomBadgeSummary } from "~/state/rooms/types";
import type { ResolvedCharacterVisual } from "./characterIdentity";
import { RoomPelicanAvatar } from "./RoomPelicanAvatar";
import { resolveRoomMemberVisuals } from "./threadCharacterSync";

export interface RoomListRailProps {
  readonly rooms: readonly ChatRoom[];
  readonly activeRoomId: string | null;
  readonly roomBadges?: ReadonlyMap<string, RoomBadgeSummary>;
  readonly titleByKey?: ReadonlyMap<string, string>;
  readonly roomVisualsByRoomId?: ReadonlyMap<string, ReadonlyMap<string, ResolvedCharacterVisual>>;
  readonly onSelectRoom: (roomId: string) => void;
  readonly onCreateRoom: (trigger: HTMLButtonElement | null) => void;
  readonly onEditRoom: (room: ChatRoom, trigger: HTMLButtonElement | null) => void;
  readonly onDeleteRoom: (room: ChatRoom) => void;
}

/**
 * Persistent WeChat/Feishu-style group list rail shown on wide viewports (`@4xl+`).
 * On narrow screens this collapses automatically and hands off to the topbar switcher + compact strip.
 */
export function RoomListRail({
  rooms,
  activeRoomId,
  roomBadges,
  titleByKey,
  roomVisualsByRoomId,
  onSelectRoom,
  onCreateRoom,
  onEditRoom,
  onDeleteRoom,
}: RoomListRailProps) {
  const gt = useGT();
  const characterOverrides = useThreadCharacterOverrides();
  const [query, setQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const railListRef = useRef<HTMLDivElement>(null);
  const normalizedQuery = query.trim().toLowerCase();
  const visibleRooms = normalizedQuery
    ? rooms.filter((room) => {
        const preview = roomBadges?.get(room.id)?.latestPreview ?? room.description;
        return `${room.name} ${preview}`.toLowerCase().includes(normalizedQuery);
      })
    : rooms;
  const showSearch = rooms.length > 2 || query.length > 0;
  const restoreSearchFocus = () => {
    requestAnimationFrame(() => {
      if (searchInputRef.current) {
        searchInputRef.current.focus();
        return;
      }
      railListRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    });
  };
  const clearSearch = () => {
    setQuery("");
    restoreSearchFocus();
  };
  const handleQueryChange = (nextValue: string) => {
    setQuery(nextValue);
    if (nextValue.length === 0 && rooms.length <= 2) {
      restoreSearchFocus();
    }
  };

  return (
    <aside
      aria-label={gt("Group list")}
      data-testid="room-list-rail"
      className="hidden w-60 shrink-0 flex-col border-r border-border/60 bg-card/35 @4xl:flex"
    >
      <div className="flex items-center justify-between border-b border-border/50 px-3 py-2.5">
        <div className="flex items-center gap-1.5">
          <span className="text-xs font-semibold text-foreground">{gt("Group chats")}</span>
          <span className="rounded-full bg-muted px-1.5 font-mono text-3xs text-muted-foreground tabular-nums">
            {rooms.length}
          </span>
        </div>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt("Create group chat")}
                onClick={(event) => onCreateRoom(event.currentTarget)}
              />
            }
          >
            <PlusIcon className="size-3.5" />
          </TooltipTrigger>
          <TooltipPopup side="bottom">{gt("Create group chat")}</TooltipPopup>
        </Tooltip>
      </div>

      {showSearch ? (
        <div className="border-b border-border/40 px-2.5 py-2">
          <div className="flex items-center gap-1.5 rounded-lg border border-border/60 bg-background/80 px-2 py-1 focus-within:border-ring">
            <SearchIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
            <input
              ref={searchInputRef}
              type="text"
              value={query}
              onChange={(event) => handleQueryChange(event.target.value)}
              placeholder={gt("Search groups...")}
              aria-label={gt("Search groups")}
              className="w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
            />
            {query.length > 0 ? (
              <button
                type="button"
                aria-label={gt("Clear group search")}
                onClick={clearSearch}
                className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
              >
                <XIcon className="size-3" />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      <ScrollArea className="min-h-0 flex-1" viewportTabIndex={-1}>
        <div ref={railListRef} className="space-y-1 p-2">
          {visibleRooms.length === 0 ? (
            <div className="space-y-2 px-2 py-6 text-center">
              <p className="text-2xs text-muted-foreground">{gt("No matching groups.")}</p>
              {query.length > 0 ? (
                <Button size="xs" variant="ghost" onClick={clearSearch}>
                  {gt("Clear search")}
                </Button>
              ) : null}
            </div>
          ) : (
            visibleRooms.map((room) => {
              const isActive = room.id === activeRoomId;
              const badge = roomBadges?.get(room.id);
              const unreadCount = !isActive && badge ? badge.unreadCount : 0;
              const unreadText = formatUnreadBadgeCount(unreadCount);
              const runningCount = badge?.runningCount ?? 0;
              const previewText = badge?.latestPreview || room.description;

              return (
                <div
                  key={room.id}
                  className={cn(
                    "group relative flex items-start gap-1 rounded-xl border p-1 transition-colors",
                    isActive
                      ? "border-primary/35 bg-accent/65 text-foreground"
                      : "border-transparent text-foreground/90 hover:border-border/50 hover:bg-accent/35",
                  )}
                >
                  <button
                    type="button"
                    aria-current={isActive ? "true" : undefined}
                    data-testid={`room-rail-item-${room.id}`}
                    onClick={() => onSelectRoom(room.id)}
                    className="flex min-w-0 flex-1 cursor-pointer flex-col gap-1 rounded-lg px-2 py-1.5 text-left focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
                  >
                    <span className="flex items-center justify-between gap-1.5">
                      <span className="truncate text-xs font-semibold text-foreground">
                        {room.name}
                      </span>
                      {runningCount > 0 || unreadText ? (
                        <span className="inline-flex shrink-0 items-center gap-1">
                          {runningCount > 0 ? (
                            <span className="inline-flex items-center gap-1 font-mono text-3xs font-medium text-info tabular-nums">
                              <span aria-hidden className="size-1.5 rounded-full bg-info" />
                              <span className="sr-only">
                                {gt("{count} running", { count: runningCount })}
                              </span>
                              <span aria-hidden>{runningCount}</span>
                            </span>
                          ) : null}
                          {unreadText ? (
                            <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 font-mono text-3xs leading-none font-semibold text-destructive-foreground tabular-nums">
                              <span className="sr-only">
                                {gt("{count} unread", { count: unreadCount })}
                              </span>
                              <span aria-hidden>{unreadText}</span>
                            </span>
                          ) : null}
                        </span>
                      ) : null}
                    </span>

                    {previewText ? (
                      <span className="line-clamp-1 text-2xs text-muted-foreground">
                        {previewText}
                      </span>
                    ) : null}

                    <span className="flex items-center justify-between gap-1.5 text-3xs text-muted-foreground/80">
                      <span className="inline-flex min-w-0 items-center gap-1.5">
                        {room.members.length > 0 ? (
                          <span
                            aria-hidden
                            className="inline-flex shrink-0 items-center -space-x-1.5"
                          >
                            {(() => {
                              const roomVisuals =
                                roomVisualsByRoomId?.get(room.id) ??
                                resolveRoomMemberVisuals(
                                  room.members,
                                  room.defaultOwnerKey,
                                  characterOverrides,
                                  titleByKey,
                                );
                              return room.members
                                .slice()
                                .sort(
                                  (a, b) =>
                                    Number(b.key === room.defaultOwnerKey) -
                                    Number(a.key === room.defaultOwnerKey),
                                )
                                .slice(0, 3)
                                .map((member) => {
                                  const visual = roomVisuals.get(member.key);
                                  const liveTitle =
                                    titleByKey?.get(member.key) ?? member.fallbackTitle;
                                  return (
                                    <RoomPelicanAvatar
                                      key={member.key}
                                      memberKey={member.key}
                                      accent={visual?.accent ?? member.accent}
                                      alias={member.alias}
                                      title={liveTitle}
                                      isRoomLeader={member.key === room.defaultOwnerKey}
                                      characterId={visual?.characterId}
                                      mirrorX={visual?.mirrorX}
                                      hueRotateDeg={visual?.hueRotateDeg}
                                      customAvatarDataUrl={visual?.customAvatarDataUrl}
                                      size="xs"
                                      className="rounded-full ring-1 ring-card"
                                    />
                                  );
                                });
                            })()}
                          </span>
                        ) : null}
                        <span className="truncate">
                          {gt("{count} BOTs", { count: room.members.length })}
                        </span>
                      </span>
                      {badge?.hasFailedUnread ? (
                        <span className="shrink-0 font-medium text-destructive">
                          {gt("Failed")}
                        </span>
                      ) : null}
                    </span>
                  </button>

                  <div className="flex shrink-0 items-center gap-0.5 pt-1 pr-0.5 opacity-0 transition-opacity pointer-coarse:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100">
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={gt("Edit group {name}", { name: room.name })}
                      title={gt("Edit group")}
                      onClick={(event) => onEditRoom(room, event.currentTarget)}
                    >
                      <PencilIcon className="size-3" />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost-destructive"
                      aria-label={gt("Delete group {name}", { name: room.name })}
                      title={gt("Delete group")}
                      onClick={() => onDeleteRoom(room)}
                    >
                      <Trash2Icon className="size-3" />
                    </Button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </ScrollArea>
    </aside>
  );
}
