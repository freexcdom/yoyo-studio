import { toServerClock } from "@t3tools/client-runtime/clock";
import { formatWorkingDurationLabel } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import {
  ChevronUpIcon,
  CrownIcon,
  ExternalLinkIcon,
  ShieldAlertIcon,
  UsersIcon,
} from "lucide-react";

import type { CSSProperties } from "react";
import { useVisibleSecond } from "~/hooks/useNowSecond";
import { cn } from "~/lib/utils";
import type { RoomMemberLiveInfo } from "~/state/rooms/types";
import type { ResolvedCharacterVisual } from "./characterIdentity";
import { RoomPelicanAvatar } from "./RoomPelicanAvatar";
import { pelicanAvatarCueProps, type RoomPelicanPresentation } from "./useRoomPelicanCues";

const PHASE_PRIORITY: Readonly<Record<RoomMemberLiveInfo["phase"], number>> = {
  approval: 0,
  input: 1,
  waiting: 2,
  running: 3,
  idle: 4,
  offline: 5,
  archived: 6,
};

/**
 * Sorts room BOT members by operational urgency so pending approvals and live workers always stay
 * pinned in the visible desk slots ahead of idle roles.
 */
export function sortDeskMembers(
  members: readonly RoomMemberLiveInfo[],
  defaultOwnerKey: string | null,
): readonly RoomMemberLiveInfo[] {
  return [...members].toSorted((left, right) => {
    const rankDiff = PHASE_PRIORITY[left.phase] - PHASE_PRIORITY[right.phase];
    if (rankDiff !== 0) return rankDiff;
    const leftOwner = left.member.key === defaultOwnerKey ? 0 : 1;
    const rightOwner = right.member.key === defaultOwnerKey ? 0 : 1;
    if (leftOwner !== rightOwner) return leftOwner - rightOwner;
    return left.member.alias.localeCompare(right.member.alias);
  });
}

function DeskElapsedDuration({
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

export interface RoomActiveDesksProps {
  readonly pelicans: RoomPelicanPresentation;
  readonly id?: string;
  readonly members: readonly RoomMemberLiveInfo[];
  readonly defaultOwnerKey: string | null;
  readonly visualByMemberKey?: ReadonlyMap<string, ResolvedCharacterVisual> | undefined;
  readonly entranceActive?: boolean;
  readonly onMentionMember: (alias: string, memberKey: string) => void;
  readonly onPokeMember?: (memberKey: string) => void;
  readonly onOpenApproval: (memberKey: string) => void;
  readonly onOpenMemberThread: (ref: ScopedThreadRef) => void;
  readonly onOpenAllMembers: (trigger: HTMLButtonElement | null) => void;
  readonly onCollapse: () => void;
}

const MAX_DESK_CARDS = 4;

export function RoomActiveDesks({
  pelicans,
  id,
  members,
  defaultOwnerKey,
  visualByMemberKey,
  entranceActive = false,
  onMentionMember,
  onPokeMember,
  onOpenApproval,
  onOpenMemberThread,
  onOpenAllMembers,
  onCollapse,
}: RoomActiveDesksProps) {
  const gt = useGT();
  if (members.length === 0) return null;

  const sorted = sortDeskMembers(members, defaultOwnerKey);
  const showOverflowCard = sorted.length > MAX_DESK_CARDS;
  const visibleCards = sorted.slice(0, showOverflowCard ? MAX_DESK_CARDS - 1 : MAX_DESK_CARDS);
  const activeDesk = sorted.find(({ member }) => member.key === pelicans.activeCue?.memberKey);
  if (activeDesk && !visibleCards.includes(activeDesk)) {
    visibleCards[visibleCards.length - 1] = activeDesk;
  }
  const hiddenMembers = showOverflowCard
    ? sorted.filter((member) => !visibleCards.includes(member))
    : [];

  const approvalCount = members.filter((info) => info.phase === "approval").length;
  const runningCount = members.filter((info) => info.phase === "running").length;

  return (
    <section
      id={id}
      aria-label={gt("Active BOT desks")}
      data-testid="room-active-desks"
      className="shrink-0 border-b border-border/55 bg-card/45 px-3 py-2 sm:px-4"
    >
      <div className="mx-auto max-w-5xl space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-2xs">
            <span className="font-semibold text-foreground">{gt("Active BOT desks")}</span>
            {approvalCount > 0 ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-warning-surface px-2 py-0.5 text-3xs font-medium text-warning tabular-nums">
                <span aria-hidden className="size-1.5 rounded-full bg-warning" />
                {gt("{count} approval", { count: approvalCount })}
              </span>
            ) : null}
            {runningCount > 0 ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-info/12 px-2 py-0.5 text-3xs font-medium text-info tabular-nums">
                <span aria-hidden className="size-1.5 rounded-full bg-info" />
                {gt("{count} running", { count: runningCount })}
              </span>
            ) : null}
            <span className="hidden text-3xs text-muted-foreground @2xl:inline">
              {gt("Click a card to @mention or approve")}
            </span>
          </div>

          <button
            type="button"
            data-testid="room-desks-collapse"
            onClick={onCollapse}
            className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
          >
            <ChevronUpIcon aria-hidden className="size-3.5" />
            <span>{gt("Hide desks")}</span>
          </button>
        </div>

        {/* Single-row horizontal scroll on narrow screens so desks never squeeze the composer off-screen. */}
        <div className="flex gap-2 overflow-x-auto pb-0.5 @3xl:grid @3xl:grid-cols-4 @3xl:overflow-visible @3xl:pb-0">
          {visibleCards.map((info, cardIndex) => {
            const isOwner = info.member.key === defaultOwnerKey;
            const visual = visualByMemberKey?.get(info.member.key);
            const isApproval = info.phase === "approval";
            const isRunning = info.phase === "running";
            const isWarning = info.phase === "input" || info.phase === "waiting";
            const subtitle = info.projectTitle
              ? `${info.projectTitle} · ${info.title}`
              : info.title;
            const checkinStyle = entranceActive
              ? ({ "--room-checkin-delay": `${Math.min(cardIndex, 3) * 45}ms` } as CSSProperties)
              : undefined;
            const saluteLabel = !entranceActive
              ? null
              : isApproval
                ? gt("Needs approval")
                : isRunning
                  ? gt("Running")
                  : info.phase === "input"
                    ? gt("Needs input")
                    : info.phase === "waiting"
                      ? gt("Waiting")
                      : info.phase === "idle"
                        ? gt("Ready")
                        : null;
            const saluteStyle = saluteLabel
              ? ({
                  "--room-salute-delay": `${100 + Math.min(cardIndex, 3) * 40}ms`,
                } as CSSProperties)
              : undefined;

            return (
              <div
                key={info.member.key}
                data-testid={`room-desk-card-${info.member.alias}`}
                data-desk-checkin={entranceActive ? "active" : undefined}
                style={checkinStyle}
                className={cn(
                  "pelican-interactive group relative flex w-52 shrink-0 flex-col rounded-xl border transition-colors @3xl:w-auto @3xl:min-w-0",
                  entranceActive && "room-desk-checkin",
                  isApproval
                    ? "border-warning/50 bg-warning-surface/55"
                    : isRunning
                      ? "border-info/40 bg-info/8"
                      : isWarning
                        ? "border-warning/35 bg-card/85"
                        : "border-border/65 bg-card/75 hover:border-border",
                )}
              >
                {saluteLabel ? (
                  <span
                    aria-hidden="true"
                    data-desk-salute="active"
                    style={saluteStyle}
                    className={cn(
                      "room-desk-salute pointer-events-none absolute top-1.5 right-2 z-20 rounded-full px-1.5 py-0.5 text-3xs leading-none font-semibold shadow-xs",
                      isApproval
                        ? "bg-warning text-warning-foreground"
                        : isRunning
                          ? "bg-info text-info-foreground"
                          : isWarning
                            ? "bg-warning/90 text-warning-foreground"
                            : "bg-success text-success-foreground",
                    )}
                  >
                    {saluteLabel}
                  </span>
                ) : null}
                <button
                  type="button"
                  data-pelican-poke=""
                  aria-hidden="true"
                  tabIndex={-1}
                  onClick={() => onPokeMember?.(info.member.key)}
                  className="absolute top-2 left-2.5 z-10 inline-flex size-7 cursor-pointer items-center justify-center rounded-full"
                >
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
                    size="md"
                    stage="overscan"
                    compactSlot
                    {...pelicanAvatarCueProps(info.member.key, pelicans)}
                  />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (isApproval) {
                      onOpenApproval(info.member.key);
                      return;
                    }
                    onMentionMember(info.member.alias, info.member.key);
                  }}
                  className="flex min-w-0 flex-1 cursor-pointer flex-col gap-1 rounded-xl px-2.5 py-2 text-left focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
                >
                  <span className="flex min-h-7 items-center gap-2 pr-5 pl-9">
                    <span className="truncate text-xs font-semibold text-foreground">
                      @{info.member.alias}
                    </span>
                    {isOwner ? (
                      <CrownIcon aria-hidden className="size-3 shrink-0 text-warning/85" />
                    ) : null}
                  </span>

                  <span className="truncate text-2xs text-muted-foreground">{subtitle}</span>

                  <span className="flex items-center justify-between gap-2 text-3xs">
                    {isApproval ? (
                      <span className="inline-flex items-center gap-1 font-medium text-warning">
                        <ShieldAlertIcon aria-hidden className="size-3" />
                        {gt("Needs approval")}
                      </span>
                    ) : isRunning ? (
                      <span className="inline-flex items-center gap-1 font-medium text-info">
                        <span aria-hidden className="size-1.5 rounded-full bg-info" />
                        {gt("Running")}
                      </span>
                    ) : info.phase === "input" ? (
                      <span className="inline-flex items-center gap-1 font-medium text-warning">
                        <span aria-hidden className="size-1.5 rounded-full bg-warning" />
                        {gt("Needs input")}
                      </span>
                    ) : info.phase === "waiting" ? (
                      <span className="inline-flex items-center gap-1 font-medium text-warning">
                        <span aria-hidden className="size-1.5 rounded-full bg-warning" />
                        {gt("Waiting")}
                      </span>
                    ) : info.phase === "offline" || info.phase === "archived" ? (
                      <span className="text-muted-foreground">{gt("Offline")}</span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-muted-foreground">
                        <span aria-hidden className="size-1.5 rounded-full bg-success/80" />
                        {gt("Ready")}
                      </span>
                    )}

                    {isRunning && info.activeSince ? (
                      <DeskElapsedDuration
                        environmentId={info.member.ref.environmentId}
                        activeSince={info.activeSince}
                      />
                    ) : isApproval ? (
                      <span className="font-semibold text-warning">{gt("Approve")}</span>
                    ) : null}
                  </span>
                </button>

                <button
                  type="button"
                  aria-label={gt("Open thread for @{alias}", { alias: info.member.alias })}
                  onClick={() => onOpenMemberThread(info.member.ref)}
                  className="absolute top-2 right-2 inline-flex size-5 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity pointer-coarse:opacity-100 hover:bg-accent/70 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none group-hover:opacity-100 [@media(hover:none)]:opacity-100"
                >
                  <ExternalLinkIcon className="size-3" />
                </button>
              </div>
            );
          })}

          {showOverflowCard ? (
            <button
              type="button"
              data-testid="room-desk-overflow"
              onClick={(event) => onOpenAllMembers(event.currentTarget)}
              className="flex min-h-17 w-32 shrink-0 cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border border-dashed border-border/75 bg-muted/25 px-3 py-2 text-center transition-colors hover:border-border hover:bg-muted/45 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none @3xl:w-auto"
            >
              <span aria-hidden className="flex items-center -space-x-1.5">
                {hiddenMembers.slice(0, 3).map((info) => {
                  const visual = visualByMemberKey?.get(info.member.key);
                  return (
                    <RoomPelicanAvatar
                      key={info.member.key}
                      memberKey={info.member.key}
                      accent={visual?.accent ?? info.member.accent}
                      alias={info.member.alias}
                      title={info.title}
                      isRoomLeader={info.member.key === defaultOwnerKey}
                      characterId={visual?.characterId}
                      mirrorX={visual?.mirrorX}
                      hueRotateDeg={visual?.hueRotateDeg}
                      customAvatarDataUrl={visual?.customAvatarDataUrl}
                      atlasId={pelicans.atlasId}
                      size="xs"
                      className="rounded-full ring-2 ring-card"
                      restingPose={pelicans.restingPoses.get(info.member.key) ?? "none"}
                    />
                  );
                })}
              </span>
              <span className="inline-flex items-center gap-1 text-2xs font-semibold text-foreground">
                <UsersIcon aria-hidden className="size-3 text-muted-foreground" />
                {gt("+{count} more", { count: hiddenMembers.length })}
              </span>
              <span className="text-3xs text-muted-foreground">{gt("View all BOTs")}</span>
            </button>
          ) : null}
        </div>
      </div>
    </section>
  );
}
