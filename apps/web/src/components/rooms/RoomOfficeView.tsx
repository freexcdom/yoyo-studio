import { toServerClock } from "@t3tools/client-runtime/clock";
import { formatWorkingDurationLabel } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  AtSignIcon,
  ExternalLinkIcon,
  HandIcon,
  Link2Icon,
  RefreshCwIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
} from "lucide-react";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type PointerEvent,
} from "react";

import backdropCyberUrl from "~/assets/rooms/office/backdrop-cyber.jpg";
import { Button } from "~/components/ui/button";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useVisibleSecond } from "~/hooks/useNowSecond";
import { cn } from "~/lib/utils";
import { useThreadCharacterOverrides } from "~/state/rooms/characterOverrides";
import type {
  RoomMemberLiveInfo,
  RoomRaceRound,
  RoomTimelineMessage,
  RoomUserMessage,
} from "~/state/rooms/types";
import {
  CHARACTER_BY_ID,
  CHARACTER_IDENTITIES,
  type ResolvedCharacterVisual,
} from "./characterIdentity";
import type { PelicanRestingPose } from "./pelicanGenes";
import { RoomPelicanAvatar } from "./RoomPelicanAvatar";
import { resolveLiveRoomMemberVisuals } from "./threadCharacterSync";
import {
  applyCustomSeatOrder,
  deriveOfficeLatestSummaries,
  deriveOfficeRelayArc,
  deriveOfficeSeatStatus,
  deriveOfficeTelemetry,
  deriveOfficeTriageQueue,
  deriveOfficeWallDigest,
  deriveOfficeWings,
  findLatestFailedDeliveries,
  findNearestDeskSlot,
  hasCustomSeatOrderDifference,
  isOfficeMemberStalled,
  OFFICE_DESK_COUNT,
  OFFICE_DESK_SLOTS,
  OFFICE_SCENE_COLORS,
  OFFICE_THEME_PALETTES,
  OFFICE_THEMES,
  readStoredOfficeSeatOrder,
  readStoredOfficeTheme,
  resolveOfficePelicanVisual,
  selectOfficeCabinMembers,
  swapSeatOrder,
  writeStoredOfficeSeatOrder,
  writeStoredOfficeTheme,
  type OfficeDeskSlot,
  type OfficePelicanVisual,
  type OfficeSeatStatus,
  type OfficeThemeId,
  type OfficeThemePalette,
  type OfficeWingId,
} from "./roomOfficeModel";
import type { RoomPelicanPresentation } from "./useRoomPelicanCues";

const STALLED_CHECK_INTERVAL_MS = 60_000;
const DRAG_THRESHOLD_PX = 8;
const C = OFFICE_SCENE_COLORS;

export interface RoomOfficeViewProps {
  readonly roomId: string;
  readonly roomName: string;
  readonly members: readonly RoomMemberLiveInfo[];
  readonly defaultOwnerKey: string | null;
  readonly memberVisuals?: ReadonlyMap<string, ResolvedCharacterVisual> | undefined;
  readonly entranceActive?: boolean;
  readonly timeline: readonly RoomTimelineMessage[];
  readonly raceRounds: readonly RoomRaceRound[];
  readonly activeRelayMessage: RoomUserMessage | null;
  readonly pelicans: RoomPelicanPresentation;
  readonly latestActivityAtByMember: ReadonlyMap<string, number>;
  readonly onMentionMember: (alias: string, memberKey: string) => void;
  readonly onPokeMember: (memberKey: string) => void;
  readonly onOpenApproval: (memberKey: string, trigger: HTMLElement | null) => void;
  readonly onRetryDelivery: (userMessageId: string, memberKey: string) => void;
  readonly onOpenMemberThread: (ref: ScopedThreadRef) => void;
}

function truncateSvgText(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

function useElapsedDurationLabel(environmentId: EnvironmentId, activeSince: string) {
  const messages = useMessages();
  const [nowMs, observe] = useVisibleSecond();
  const startedAtMs = Date.parse(activeSince);
  const label = Number.isFinite(startedAtMs)
    ? formatWorkingDurationLabel(
        Math.max(0, toServerClock(environmentId, nowMs) - startedAtMs),
        messages,
      )
    : null;
  return { label, observe };
}

function WallElapsedSvgText({
  environmentId,
  activeSince,
  fill,
}: {
  readonly environmentId: EnvironmentId;
  readonly activeSince: string;
  readonly fill: string;
}) {
  const { label, observe } = useElapsedDurationLabel(environmentId, activeSince);
  if (!label) return null;
  return (
    <text
      x="1178"
      y="124"
      textAnchor="end"
      ref={observe}
      data-testid="office-wall-elapsed"
      fontFamily="ui-monospace, monospace"
      fontSize="17"
      fontWeight="700"
      fill={fill}
    >
      {`⏱ ${label}`}
    </text>
  );
}

function CompactElapsedBadge({
  environmentId,
  activeSince,
}: {
  readonly environmentId: EnvironmentId;
  readonly activeSince: string;
}) {
  const { label, observe } = useElapsedDurationLabel(environmentId, activeSince);
  if (!label) return null;
  return (
    <span
      ref={observe}
      data-testid="office-compact-elapsed"
      className="inline-flex items-center rounded-full bg-info/12 px-1.5 py-0.5 font-mono text-3xs font-medium text-info tabular-nums"
    >
      {`⏱ ${label}`}
    </span>
  );
}

interface OfficeDeskSeatProps {
  readonly officeId: string;
  readonly clipId: string;
  readonly slot: OfficeDeskSlot;
  readonly info: RoomMemberLiveInfo;
  readonly status: OfficeSeatStatus;
  readonly visual: OfficePelicanVisual;
  readonly palette: OfficeThemePalette;
  readonly toolText: string;
  readonly isSelected: boolean;
  readonly isDragging: boolean;
  readonly isDropTarget: boolean;
  readonly checkinDelayMs: number | null;
  readonly pelicans: RoomPelicanPresentation;
  readonly onRegisterElement: (memberKey: string, node: SVGGElement | null) => void;
  readonly onPointerDownSeat: (event: PointerEvent<SVGGElement>) => void;
  readonly onClickSeat: () => void;
  readonly onClickApprovalBadge: (trigger: HTMLElement | null) => void;
  readonly onKeyDown: (event: KeyboardEvent<SVGGElement>) => void;
}

function OfficeDeskSeat({
  officeId,
  clipId,
  slot,
  info,
  status,
  visual,
  palette,
  toolText,
  isSelected,
  isDragging,
  isDropTarget,
  checkinDelayMs,
  pelicans,
  onRegisterElement,
  onPointerDownSeat,
  onClickSeat,
  onClickApprovalBadge,
  onKeyDown,
}: OfficeDeskSeatProps) {
  const isActiveCue = pelicans.activeCue?.memberKey === info.member.key;
  const cue = isActiveCue ? pelicans.activeCue.cue : "idle";
  const imgX = slot.cx - slot.size / 2;
  const imgY = slot.deskY - slot.size + 12;
  const dim = isDragging ? 0.52 : status === "offline" ? 0.62 : status === "idle" ? 0.92 : 1;
  const isFront = slot.row === "front";
  const pillFill =
    status === "approval" || status === "input" || status === "stalled"
      ? C.amberPillFill
      : status === "error"
        ? C.errorPillFill
        : status === "working"
          ? C.emeraldPillFill
          : C.slatePillFill;
  const pillStroke =
    status === "approval" || status === "input" || status === "stalled"
      ? C.amberStroke
      : status === "error"
        ? C.errorStroke
        : status === "working"
          ? visual.outfitColor
          : C.slatePillStroke;
  const pillText =
    status === "approval" || status === "input" || status === "stalled"
      ? C.amberPillText
      : status === "error"
        ? C.errorText
        : status === "working"
          ? C.emeraldPillText
          : C.slateMuted;

  const customAvatarClipId = `${officeId}-custom-${slot.index}`;
  const spriteFilters: string[] = [];
  if (status === "offline") spriteFilters.push("grayscale(0.75)");
  if (!visual.customAvatarDataUrl && visual.hueRotateDeg !== 0) {
    spriteFilters.push(`hue-rotate(${visual.hueRotateDeg}deg)`);
  }
  const spriteFilterStyle =
    spriteFilters.length > 0 ? { filter: spriteFilters.join(" ") } : undefined;

  return (
    <g
      ref={(node) => onRegisterElement(info.member.key, node)}
      role="button"
      tabIndex={0}
      data-testid={`office-seat-${info.member.alias}`}
      data-character-id={visual.sprite}
      data-mirror-x={!visual.customAvatarDataUrl && visual.mirrorX ? "true" : undefined}
      data-custom-avatar={visual.customAvatarDataUrl ? "true" : undefined}
      data-seat-index={slot.index}
      data-seat-status={status}
      data-cue={cue}
      data-dragging={isDragging ? "true" : undefined}
      data-drop-target={isDropTarget ? "true" : undefined}
      data-pelican-rig={isActiveCue ? "active" : undefined}
      aria-label={`@${info.member.alias} · ${toolText}`}
      className={cn(
        "office-seat-node focus-visible:outline-none",
        isDragging ? "cursor-grabbing" : "cursor-grab",
      )}
      opacity={dim}
      onPointerDown={onPointerDownSeat}
      onClick={onClickSeat}
      onKeyDown={onKeyDown}
    >
      {isDropTarget ? (
        <rect
          x={slot.cx - slot.size * 0.62}
          y={slot.deskY - slot.size * 0.92}
          width={slot.size * 1.24}
          height={slot.size * 1.18}
          rx="18"
          fill="none"
          stroke={palette.dropHighlight}
          strokeWidth="3.5"
          strokeDasharray="10 7"
          pointerEvents="none"
        />
      ) : null}

      <g
        data-seat-checkin={checkinDelayMs !== null ? "active" : undefined}
        className={checkinDelayMs !== null ? "office-seat-checkin" : undefined}
        style={
          checkinDelayMs !== null
            ? ({ "--room-checkin-delay": `${checkinDelayMs}ms` } as CSSProperties)
            : undefined
        }
      >
        <g clipPath={cue === "winner" ? undefined : `url(#${clipId})`}>
          <g transform={`translate(${imgX.toFixed(1)}, ${imgY.toFixed(1)})`}>
            <g
              key={isActiveCue ? pelicans.activeCue.nonce : "idle"}
              className="office-seat-actor"
              onAnimationEnd={() => {
                if (isActiveCue) pelicans.onCueEnd(pelicans.activeCue.nonce);
              }}
            >
              {visual.customAvatarDataUrl ? (
                <g>
                  <defs>
                    <clipPath id={customAvatarClipId}>
                      <circle cx={slot.size / 2} cy={slot.size * 0.44} r={slot.size * 0.34} />
                    </clipPath>
                  </defs>
                  <circle
                    cx={slot.size / 2}
                    cy={slot.size * 0.44}
                    r={slot.size * 0.36}
                    fill={C.plateFill}
                    stroke={visual.outfitColor}
                    strokeWidth="4"
                  />
                  <image
                    href={visual.customAvatarDataUrl}
                    x={slot.size * 0.16}
                    y={slot.size * 0.1}
                    width={slot.size * 0.68}
                    height={slot.size * 0.68}
                    preserveAspectRatio="xMidYMid slice"
                    clipPath={`url(#${customAvatarClipId})`}
                    style={spriteFilterStyle}
                  />
                </g>
              ) : (
                <g
                  transform={visual.mirrorX ? `translate(${slot.size}, 0) scale(-1, 1)` : undefined}
                >
                  <use
                    href={`#${officeId}-spr-${visual.sprite}`}
                    x="0"
                    y="0"
                    width={slot.size}
                    height={slot.size}
                    style={spriteFilterStyle}
                  />
                </g>
              )}
              <g
                className="office-seat-fx office-fx-fish"
                transform={`translate(${(slot.size * 0.62).toFixed(1)}, ${(slot.size * 0.42).toFixed(1)})`}
              >
                <path
                  d="M0,12 C14,0 32,2 40,12 C32,22 14,24 0,12 Z"
                  fill={C.fishBody}
                  stroke={C.fishStroke}
                  strokeWidth="2.6"
                />
                <path
                  d="M38,12 L52,2 L50,22 Z"
                  fill={C.fishTail}
                  stroke={C.fishStroke}
                  strokeWidth="2.2"
                />
              </g>
              <g
                className="office-seat-fx office-fx-anger"
                transform={`translate(${(slot.size * 0.72).toFixed(1)}, 10)`}
              >
                <path
                  d="M0,0 L12,12 L0,24 M30,0 L18,12 L30,24"
                  fill="none"
                  stroke={C.angerStroke}
                  strokeWidth="4.5"
                  strokeLinecap="round"
                />
              </g>
              <g className="office-seat-fx office-fx-stars" transform="translate(0, -14)">
                <path
                  d="M22,0 L27,14 L41,19 L27,24 L22,38 L17,24 L3,19 L17,14 Z"
                  fill={C.amberStroke}
                />
                <path
                  d={`M${slot.size - 24},-6 L${slot.size - 19},8 L${slot.size - 5},13 L${slot.size - 19},18 L${slot.size - 24},32 L${slot.size - 29},18 L${slot.size - 43},13 L${slot.size - 29},8 Z`}
                  fill={C.emeraldBright}
                />
              </g>
            </g>
          </g>
        </g>

        <g
          transform={`translate(${slot.monX}, ${slot.monY})`}
          onPointerDown={(event) => {
            if (status === "approval") event.stopPropagation();
          }}
          onClick={(event) => {
            if (status !== "approval") return;
            event.stopPropagation();
            onClickApprovalBadge(event.currentTarget as unknown as HTMLElement);
          }}
        >
          <rect
            x="-62"
            y="-18"
            width="124"
            height="32"
            rx="8"
            fill={pillFill}
            stroke={pillStroke}
            strokeWidth="2"
          />
          <text
            x="0"
            y="4"
            textAnchor="middle"
            fontFamily="ui-monospace, monospace"
            fontSize="15"
            fontWeight="700"
            fill={pillText}
          >
            {truncateSvgText(toolText, 11)}
          </text>
        </g>

        <g transform={`translate(${slot.plateX}, ${slot.plateY})`}>
          <rect
            x={isFront ? -106 : -88}
            y={isFront ? -22 : -18}
            width={isFront ? 212 : 176}
            height={isFront ? 42 : 34}
            rx="9"
            fill={C.plateFill}
            stroke={
              isDropTarget
                ? palette.dropHighlight
                : isSelected
                  ? visual.outfitColor
                  : C.plateStrokeIdle
            }
            strokeWidth={isDropTarget || isSelected ? 2.8 : 1.5}
          />
          <circle cx={isFront ? -84 : -70} cy="0" r={isFront ? 6.5 : 5} fill={visual.outfitColor} />
          <text
            x="6"
            y={isFront ? 7 : 6}
            textAnchor="middle"
            fontSize={isFront ? 20.5 : 17}
            fontWeight="700"
            fill={status === "offline" ? C.slateMuted : C.whiteText}
          >
            {truncateSvgText(`@${info.member.alias}`, 11)}
          </text>
        </g>
      </g>
    </g>
  );
}

interface ActivePointerDrag {
  readonly memberKey: string;
  readonly startX: number;
  readonly startY: number;
  active: boolean;
  targetKey: string | null;
}

export function RoomOfficeView({
  roomId,
  roomName,
  members,
  defaultOwnerKey,
  memberVisuals,
  entranceActive = false,
  timeline,
  raceRounds,
  activeRelayMessage,
  pelicans,
  latestActivityAtByMember,
  onMentionMember,
  onPokeMember,
  onOpenApproval,
  onRetryDelivery,
  onOpenMemberThread,
}: RoomOfficeViewProps) {
  const gt = useGT();
  const officeId = useId();
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const [themeId, setThemeId] = useState<OfficeThemeId>(readStoredOfficeTheme);
  const [customSeatOrder, setCustomSeatOrder] = useState<readonly string[]>(() =>
    readStoredOfficeSeatOrder(roomId),
  );
  const [wingId, setWingId] = useState<OfficeWingId>("priority");
  const [pinnedKeys, setPinnedKeys] = useState<readonly string[]>([]);
  const [selectedMemberKey, setSelectedMemberKey] = useState<string | null>(null);
  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const [dropTargetKey, setDropTargetKey] = useState<string | null>(null);
  const [minuteNowMs, setMinuteNowMs] = useState(() => Date.now());
  const svgRef = useRef<SVGSVGElement>(null);
  const worldRef = useRef<SVGGElement>(null);
  const svgSeatMapRef = useRef(new Map<string, SVGGElement>());
  const compactSeatMapRef = useRef(new Map<string, HTMLButtonElement>());
  const pointerDragRef = useRef<ActivePointerDrag | null>(null);
  const suppressNextClickRef = useRef(false);

  const hasRunningMember = members.some((info) => info.phase === "running");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 60s minute clock for stalled detection, active only while at least one member is running
  useEffect(() => {
    if (!hasRunningMember) return;
    const timer = window.setInterval(() => setMinuteNowMs(Date.now()), STALLED_CHECK_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [hasRunningMember]);

  const characterOverrides = useThreadCharacterOverrides();
  const visualByMemberKey =
    memberVisuals ?? resolveLiveRoomMemberVisuals(members, defaultOwnerKey, characterOverrides);
  const palette = OFFICE_THEME_PALETTES[themeId];
  const orderedMembers = applyCustomSeatOrder(members, customSeatOrder);
  const hasCustomOrder = hasCustomSeatOrderDifference(members, customSeatOrder);

  const memberKeySet = new Set(orderedMembers.map(({ member }) => member.key));
  const failedDeliveries = findLatestFailedDeliveries(timeline, memberKeySet);
  const latestSummaries = deriveOfficeLatestSummaries(timeline);

  const statusByKey = new Map<string, OfficeSeatStatus>();
  for (const info of orderedMembers) {
    const pose = pelicans.restingPoses.get(info.member.key) ?? "none";
    const envNowMs = toServerClock(info.member.ref.environmentId, minuteNowMs);
    const stalled = isOfficeMemberStalled(
      info,
      latestActivityAtByMember.get(info.member.key),
      envNowMs,
    );
    statusByKey.set(
      info.member.key,
      deriveOfficeSeatStatus(info, pose, stalled, failedDeliveries.has(info.member.key)),
    );
  }

  const wings = deriveOfficeWings(orderedMembers);
  const { cabinMembers, standbyMembers, effectiveWingId } = selectOfficeCabinMembers(
    orderedMembers,
    wingId,
    pinnedKeys,
    defaultOwnerKey,
    statusByKey,
  );
  const triageQueue = deriveOfficeTriageQueue(orderedMembers, statusByKey, failedDeliveries);
  const topTicket = triageQueue[0] ?? null;
  const relayArc = deriveOfficeRelayArc(activeRelayMessage, cabinMembers);
  const telemetry = deriveOfficeTelemetry(orderedMembers, statusByKey, timeline);
  const wallDigest = deriveOfficeWallDigest(activeRelayMessage, timeline, raceRounds);

  const selectedMember =
    orderedMembers.find(({ member }) => member.key === selectedMemberKey) ??
    (topTicket
      ? orderedMembers.find(({ member }) => member.key === topTicket.memberKey)
      : undefined) ??
    cabinMembers[0] ??
    orderedMembers[0] ??
    null;

  function setOfficeTheme(next: OfficeThemeId) {
    setThemeId(next);
    writeStoredOfficeTheme(next);
  }

  function commitSeatSwap(sourceKey: string, targetKey: string) {
    if (sourceKey === targetKey) return;
    const nextOrder = swapSeatOrder(members, customSeatOrder, sourceKey, targetKey);
    setCustomSeatOrder(nextOrder);
    writeStoredOfficeSeatOrder(roomId, nextOrder);
    setSelectedMemberKey(sourceKey);
  }

  function resetSeatOrder() {
    setCustomSeatOrder([]);
    writeStoredOfficeSeatOrder(roomId, null);
  }

  function formatThemeLabel(id: OfficeThemeId): string {
    switch (id) {
      case "cyber":
        return gt("Cyber");
      case "warm":
        return gt("Warm Studio");
      case "midnight":
        return gt("Midnight");
    }
  }

  function formatToolLabel(status: OfficeSeatStatus, pose: PelicanRestingPose): string {
    if (status === "approval") return `! ${gt("Approve")}`;
    if (status === "input") return `? ${gt("Needs input")}`;
    if (status === "error") return `! ${gt("Error")}`;
    if (status === "stalled") return `⏳ ${gt("Stalled")}`;
    if (status === "offline") return `zZ ${gt("Offline")}`;
    if (status === "waiting") return `… ${gt("Waiting")}`;
    if (status === "idle") return `☕ ${gt("Ready")}`;
    switch (pose) {
      case "file_search":
        return `🔍 ${gt("Reading")}`;
      case "web_search":
        return `🌐 ${gt("Browsing")}`;
      case "file_change":
        return `± ${gt("Editing")}`;
      case "command_execution":
        return `>_ ${gt("Terminal")}`;
      case "subagent":
        return `📡 ${gt("Subagent")}`;
      case "compaction":
        return `⤓ ${gt("Compact")}`;
      case "streaming":
        return `✦ ${gt("Replying")}`;
      case "relay":
        return `⚡ ${gt("Relay")}`;
      default:
        return `◈ ${gt("Thinking")}`;
    }
  }

  function clientToSvgCoords(clientX: number, clientY: number): { x: number; y: number } | null {
    const svg = svgRef.current;
    if (!svg) return null;
    const ctm = typeof svg.getScreenCTM === "function" ? svg.getScreenCTM() : null;
    if (ctm && typeof DOMPoint === "function") {
      const point = new DOMPoint(clientX, clientY).matrixTransform(ctm.inverse());
      return { x: point.x, y: point.y };
    }
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: ((clientX - rect.left) / rect.width) * 1664,
      y: ((clientY - rect.top) / rect.height) * 936,
    };
  }

  function handleStagePointerMove(event: PointerEvent<HTMLDivElement>) {
    const drag = pointerDragRef.current;
    if (drag) {
      const dist = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
      if (!drag.active && dist >= DRAG_THRESHOLD_PX) {
        drag.active = true;
        setDraggingKey(drag.memberKey);
      }
      if (drag.active) {
        const coords = clientToSvgCoords(event.clientX, event.clientY);
        const slotIdx = coords
          ? findNearestDeskSlot(coords.x, coords.y, cabinMembers.length)
          : null;
        const hoveredMember = slotIdx !== null ? cabinMembers[slotIdx] : null;
        const nextTarget =
          hoveredMember && hoveredMember.member.key !== drag.memberKey
            ? hoveredMember.member.key
            : null;
        drag.targetKey = nextTarget;
        setDropTargetKey(nextTarget);
        return;
      }
    }

    if (reducedMotion || !worldRef.current) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const nx = ((event.clientX - rect.left) / rect.width - 0.5) * 2;
    const ny = ((event.clientY - rect.top) / rect.height - 0.5) * 2;
    worldRef.current.style.transform = `scale(1.02) translate3d(${(-nx * 10).toFixed(1)}px, ${(-ny * 6).toFixed(1)}px, 0)`;
  }

  function finishPointerDrag(commit: boolean, event?: PointerEvent<HTMLDivElement>) {
    const drag = pointerDragRef.current;
    pointerDragRef.current = null;
    if (drag?.active) {
      suppressNextClickRef.current = true;
      // Clear on the next macrotask so cross-seat drags (which emit no click) never swallow a later click.
      window.setTimeout(() => {
        suppressNextClickRef.current = false;
      }, 0);
      let resolvedTarget = drag.targetKey;
      if (!resolvedTarget && commit && event) {
        const coords = clientToSvgCoords(event.clientX, event.clientY);
        const slotIdx = coords
          ? findNearestDeskSlot(coords.x, coords.y, cabinMembers.length)
          : null;
        const hoveredMember = slotIdx !== null ? cabinMembers[slotIdx] : null;
        if (hoveredMember && hoveredMember.member.key !== drag.memberKey) {
          resolvedTarget = hoveredMember.member.key;
        }
      }
      if (commit && resolvedTarget && resolvedTarget !== drag.memberKey) {
        commitSeatSwap(drag.memberKey, resolvedTarget);
      }
    }
    setDraggingKey(null);
    setDropTargetKey(null);
  }

  function handleStagePointerLeave() {
    if (worldRef.current) worldRef.current.style.transform = "";
    if (pointerDragRef.current) finishPointerDrag(false);
  }

  function registerSvgSeatElement(memberKey: string, node: SVGGElement | null) {
    if (node) svgSeatMapRef.current.set(memberKey, node);
    else svgSeatMapRef.current.delete(memberKey);
  }

  function registerCompactSeatElement(memberKey: string, node: HTMLButtonElement | null) {
    if (node) compactSeatMapRef.current.set(memberKey, node);
    else compactSeatMapRef.current.delete(memberKey);
  }

  function handleCallInCorridorMember(info: RoomMemberLiveInfo) {
    setWingId("priority");
    setPinnedKeys((prev) => [
      info.member.key,
      ...prev.filter((key) => key !== info.member.key).slice(0, OFFICE_DESK_COUNT - 1),
    ]);
    setSelectedMemberKey(info.member.key);
    onMentionMember(info.member.alias, info.member.key);
  }

  function handleTriageAction(trigger: HTMLElement | null) {
    if (!topTicket) return;
    setSelectedMemberKey(topTicket.memberKey);
    const memberInfo = orderedMembers.find(({ member }) => member.key === topTicket.memberKey);
    if (topTicket.kind === "approval") {
      onOpenApproval(topTicket.memberKey, trigger);
    } else if (topTicket.kind === "error" && topTicket.userMessageId) {
      onRetryDelivery(topTicket.userMessageId, topTicket.memberKey);
    } else if (topTicket.kind === "input" && memberInfo) {
      onOpenMemberThread(memberInfo.member.ref);
    } else if (topTicket.kind === "stalled" && memberInfo) {
      onMentionMember(memberInfo.member.alias, memberInfo.member.key);
    }
  }

  function handleSeatKeyDown(
    event: KeyboardEvent<SVGGElement | HTMLButtonElement>,
    slotIndex: number,
    info: RoomMemberLiveInfo,
    status: OfficeSeatStatus,
    surface: "svg" | "compact",
  ) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      setSelectedMemberKey(info.member.key);
      if (status === "approval") {
        onOpenApproval(info.member.key, event.currentTarget as unknown as HTMLElement);
      } else {
        onPokeMember(info.member.key);
      }
      return;
    }
    if (event.key === "a" || event.key === "A") {
      if (status === "approval") {
        event.preventDefault();
        onOpenApproval(info.member.key, event.currentTarget as unknown as HTMLElement);
      }
      return;
    }
    if (event.key === "@") {
      event.preventDefault();
      onMentionMember(info.member.alias, info.member.key);
      return;
    }

    let nextIndex = slotIndex;
    if (event.key === "ArrowRight") nextIndex = (slotIndex + 1) % cabinMembers.length;
    else if (event.key === "ArrowLeft") {
      nextIndex = (slotIndex - 1 + cabinMembers.length) % cabinMembers.length;
    } else if (event.key === "ArrowDown" && slotIndex + 3 < cabinMembers.length) {
      nextIndex = slotIndex + 3;
    } else if (event.key === "ArrowUp" && slotIndex - 3 >= 0) {
      nextIndex = slotIndex - 3;
    }

    if (nextIndex !== slotIndex) {
      event.preventDefault();
      const target = cabinMembers[nextIndex];
      if (!target) return;

      if (event.shiftKey) {
        commitSeatSwap(info.member.key, target.member.key);
        requestAnimationFrame(() => {
          const moved =
            surface === "compact"
              ? compactSeatMapRef.current.get(info.member.key)
              : svgSeatMapRef.current.get(info.member.key);
          moved?.focus();
        });
        return;
      }

      setSelectedMemberKey(target.member.key);
      const focusTarget =
        surface === "compact"
          ? compactSeatMapRef.current.get(target.member.key)
          : svgSeatMapRef.current.get(target.member.key);
      focusTarget?.focus();
    }
  }

  function handleCompactDragStart(event: DragEvent<HTMLButtonElement>, memberKey: string) {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", memberKey);
    setDraggingKey(memberKey);
  }

  function handleCompactDragOver(event: DragEvent<HTMLButtonElement>, targetKey: string) {
    if (!draggingKey || draggingKey === targetKey) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (dropTargetKey !== targetKey) setDropTargetKey(targetKey);
  }

  function handleCompactDrop(event: DragEvent<HTMLButtonElement>, targetKey: string) {
    event.preventDefault();
    const sourceKey = draggingKey ?? event.dataTransfer.getData("text/plain");
    setDraggingKey(null);
    setDropTargetKey(null);
    if (sourceKey && sourceKey !== targetKey) {
      commitSeatSwap(sourceKey, targetKey);
    }
  }

  if (members.length === 0) {
    return (
      <div
        data-testid="room-office-empty"
        className="flex min-h-0 flex-1 items-center justify-center p-6 text-center text-xs text-muted-foreground"
      >
        {gt("Add BOT members to see them at their desks in the virtual office.")}
      </div>
    );
  }

  const clipBackId = `${officeId}-clip-back`;
  const clipFrontId = `${officeId}-clip-front`;
  const tpBeamGradId = `${officeId}-tp-grad`;
  const ambientTintId = `${officeId}-tint-grad`;

  const subagentSlotIndex = cabinMembers.findIndex(({ member }) => {
    const pose = pelicans.restingPoses.get(member.key);
    const activeHere = pelicans.activeCue?.memberKey === member.key;
    return pose === "subagent" || (activeHere && pelicans.activeCue?.cue === "subagent");
  });
  const subagentSlot = subagentSlotIndex >= 0 ? OFFICE_DESK_SLOTS[subagentSlotIndex] : null;

  const selectedStatus = selectedMember
    ? (statusByKey.get(selectedMember.member.key) ?? "idle")
    : "idle";
  const selectedPose = selectedMember
    ? (pelicans.restingPoses.get(selectedMember.member.key) ?? "none")
    : "none";
  const selectedVisual = selectedMember
    ? resolveOfficePelicanVisual(
        {
          memberKey: selectedMember.member.key,
          alias: selectedMember.member.alias,
          title: selectedMember.title,
          isRoomLeader: selectedMember.member.key === defaultOwnerKey,
          accent: selectedMember.member.accent,
          resolvedVisual: visualByMemberKey.get(selectedMember.member.key),
        },
        selectedStatus,
      )
    : null;
  const selectedFailed = selectedMember
    ? failedDeliveries.get(selectedMember.member.key)
    : undefined;
  const selectedCue =
    selectedMember && pelicans.activeCue?.memberKey === selectedMember.member.key
      ? pelicans.activeCue.cue
      : null;

  const selectedSummaryText = (() => {
    if (!selectedMember) return "";
    if (selectedCue === "poke5") return gt("Spit out a blue fish! Stop poking me!");
    if (selectedCue === "poke3") return gt("Hiding behind the desk, peeking out…");
    if (selectedCue === "poke1") return gt("Hey! Poke 3x to hide, 5x for a fish.");
    if (selectedFailed?.error) return selectedFailed.error;
    const latest = latestSummaries.get(selectedMember.member.key);
    if (latest) return latest;
    return selectedMember.projectTitle
      ? `${selectedMember.projectTitle} · ${selectedMember.title}`
      : selectedMember.title;
  })();

  const wallDigestLine = (() => {
    if (wallDigest?.kind === "active_relay") {
      return gt("Relay {step}/{total}: @{from} → @{to}", {
        step: wallDigest.stepNumber,
        total: wallDigest.totalSteps,
        from: wallDigest.fromAlias,
        to: wallDigest.toAlias,
      });
    }
    if (wallDigest?.kind === "recent_race") {
      return wallDigest.winnerAlias
        ? gt("Latest race: {done}/{total} replied · Winner @{winner}", {
            done: wallDigest.completedCount,
            total: wallDigest.totalCount,
            winner: wallDigest.winnerAlias,
          })
        : gt("Latest race: {done}/{total} replied", {
            done: wallDigest.completedCount,
            total: wallDigest.totalCount,
          });
    }
    if (wallDigest?.kind === "recent_relay") {
      if (wallDigest.status === "completed") {
        return gt("Last relay done: {chain}", { chain: wallDigest.chainLabel });
      }
      if (wallDigest.status === "failed") {
        return gt("Last relay failed: {chain}", { chain: wallDigest.chainLabel });
      }
      return gt("Last relay stopped: {chain}", { chain: wallDigest.chainLabel });
    }
    return standbyMembers.length > 0
      ? gt("Drag desks or Shift+Arrows to swap · Click pelican to poke · Click corridor to summon")
      : gt("Drag desks or Shift+Arrows to swap · Click pelican to poke · @mention below");
  })();

  const stageBorderClass =
    themeId === "warm"
      ? "border-warning/40"
      : themeId === "midnight"
        ? "border-info/40"
        : "border-success/35";

  function renderDeskRow(
    rowMembers: readonly RoomMemberLiveInfo[],
    startSlotIndex: number,
    clipId: string,
  ) {
    return rowMembers.map((info, offset) => {
      const slotIndex = startSlotIndex + offset;
      const slot = OFFICE_DESK_SLOTS[slotIndex]!;
      const status = statusByKey.get(info.member.key) ?? "idle";
      const pose = pelicans.restingPoses.get(info.member.key) ?? "none";
      const visual = resolveOfficePelicanVisual(
        {
          memberKey: info.member.key,
          alias: info.member.alias,
          title: info.title,
          isRoomLeader: info.member.key === defaultOwnerKey,
          accent: info.member.accent,
          resolvedVisual: visualByMemberKey.get(info.member.key),
        },
        status,
      );
      return (
        <OfficeDeskSeat
          key={info.member.key}
          officeId={officeId}
          clipId={clipId}
          slot={slot}
          info={info}
          status={status}
          visual={visual}
          palette={palette}
          toolText={formatToolLabel(status, pose)}
          isSelected={selectedMember?.member.key === info.member.key}
          isDragging={draggingKey === info.member.key}
          isDropTarget={dropTargetKey === info.member.key}
          checkinDelayMs={entranceActive && !reducedMotion ? Math.min(slotIndex, 5) * 35 : null}
          pelicans={pelicans}
          onRegisterElement={registerSvgSeatElement}
          onPointerDownSeat={(event) => {
            if (event.button !== 0 || cabinMembers.length < 2) return;
            pointerDragRef.current = {
              memberKey: info.member.key,
              startX: event.clientX,
              startY: event.clientY,
              active: false,
              targetKey: null,
            };
          }}
          onClickSeat={() => {
            if (suppressNextClickRef.current) {
              suppressNextClickRef.current = false;
              return;
            }
            setSelectedMemberKey(info.member.key);
            onPokeMember(info.member.key);
          }}
          onClickApprovalBadge={(trigger) => {
            setSelectedMemberKey(info.member.key);
            onOpenApproval(info.member.key, trigger);
          }}
          onKeyDown={(event) => handleSeatKeyDown(event, slotIndex, info, status, "svg")}
        />
      );
    });
  }

  return (
    <section
      aria-label={gt("Virtual office")}
      data-testid="room-office-view"
      data-office-theme={themeId}
      className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-2.5 sm:px-4"
    >
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {members.length > OFFICE_DESK_COUNT ? (
              <div
                role="group"
                aria-label={gt("Office wings")}
                data-testid="office-wing-tabs"
                className="inline-flex flex-wrap items-center gap-0.5 rounded-lg border border-border/70 bg-card/70 p-0.5"
              >
                <button
                  type="button"
                  data-testid="office-wing-priority"
                  aria-pressed={effectiveWingId === "priority"}
                  onClick={() => setWingId("priority")}
                  className={cn(
                    "inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 text-2xs font-semibold transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none",
                    effectiveWingId === "priority"
                      ? "bg-success/18 text-success shadow-2xs ring-1 ring-success/40"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "size-1.5 rounded-full",
                      telemetry.approvalCount > 0 ||
                        telemetry.inputCount > 0 ||
                        telemetry.stalledCount > 0
                        ? "bg-warning"
                        : telemetry.runningCount > 0
                          ? "bg-success"
                          : "bg-muted-foreground/60",
                    )}
                  />
                  <span>{gt("Main cabin · Priority ({count})", { count: OFFICE_DESK_COUNT })}</span>
                </button>
                {wings.map((wing) => (
                  <button
                    key={wing.id}
                    type="button"
                    data-testid={`office-${wing.id}`}
                    aria-pressed={effectiveWingId === wing.id}
                    onClick={() => setWingId(wing.id)}
                    className={cn(
                      "inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-2xs font-medium tabular-nums transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none",
                      effectiveWingId === wing.id
                        ? "bg-success/18 text-success shadow-2xs ring-1 ring-success/40"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {gt("Wing {index} ({start}–{end})", {
                      index: wing.index + 1,
                      start: wing.startSeat,
                      end: wing.endSeat,
                    })}
                  </button>
                ))}
              </div>
            ) : (
              <div className="flex items-center gap-2 text-2xs">
                <span className="font-semibold text-foreground">{gt("Command Office")}</span>
                <span className="rounded-full bg-muted/60 px-2 py-0.5 font-mono text-3xs text-muted-foreground tabular-nums">
                  {gt("{count} desks", { count: members.length })}
                </span>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <div
              role="group"
              aria-label={gt("Office theme")}
              data-testid="office-theme-switcher"
              className="inline-flex items-center gap-0.5 rounded-lg border border-border/70 bg-card/70 p-0.5"
            >
              {OFFICE_THEMES.map((id) => {
                const active = themeId === id;
                const themePalette = OFFICE_THEME_PALETTES[id];
                return (
                  <button
                    key={id}
                    type="button"
                    data-testid={`office-theme-${id}`}
                    aria-pressed={active}
                    onClick={() => setOfficeTheme(id)}
                    className={cn(
                      "inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-3xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none",
                      active
                        ? "bg-accent text-foreground shadow-2xs ring-1 ring-border"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <span
                      aria-hidden
                      className="size-1.5 rounded-full"
                      style={{ backgroundColor: themePalette.swatch }}
                    />
                    <span>{formatThemeLabel(id)}</span>
                  </button>
                );
              })}
            </div>

            {hasCustomOrder ? (
              <Button
                size="xs"
                variant="ghost-muted"
                data-testid="office-reset-seats"
                onClick={resetSeatOrder}
              >
                <RotateCcwIcon className="size-3" />
                <span>{gt("Reset seats")}</span>
              </Button>
            ) : null}

            {telemetry.inputCount > 0 ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-warning-surface px-2 py-0.5 text-3xs font-medium text-warning tabular-nums">
                {gt("{count} waiting for input", { count: telemetry.inputCount })}
              </span>
            ) : null}

            {telemetry.stalledCount > 0 ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-warning-surface px-2 py-0.5 text-3xs font-medium text-warning tabular-nums">
                <AlertTriangleIcon aria-hidden className="size-3" />
                {gt("{count} stalled", { count: telemetry.stalledCount })}
              </span>
            ) : null}
          </div>
        </div>

        <div
          data-testid="office-cinema-stage"
          onPointerMove={handleStagePointerMove}
          onPointerUp={(event) => finishPointerDrag(true, event)}
          onPointerCancel={() => finishPointerDrag(false)}
          onPointerLeave={handleStagePointerLeave}
          className={cn(
            "relative hidden aspect-video max-h-115 w-full overflow-hidden rounded-xl border bg-background shadow-sm select-none @xl:block",
            stageBorderClass,
          )}
        >
          <svg
            ref={svgRef}
            viewBox="0 0 1664 936"
            preserveAspectRatio="xMidYMid slice"
            className="block size-full"
            role="img"
            aria-label={gt("2.5D virtual command office for {name}", { name: roomName })}
          >
            <defs>
              <clipPath id={clipBackId}>
                <rect x="0" y="0" width="1664" height="456" />
              </clipPath>
              <clipPath id={clipFrontId}>
                <rect x="0" y="0" width="1664" height="660" />
              </clipPath>
              <linearGradient id={tpBeamGradId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={palette.wallPrimary} stopOpacity="0" />
                <stop offset="50%" stopColor={palette.wallPrimary} stopOpacity="0.65" />
                <stop offset="100%" stopColor={palette.wallCore} stopOpacity="0.06" />
              </linearGradient>
              <linearGradient id={ambientTintId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={palette.tintTop} stopOpacity={palette.tintOpacity} />
                <stop
                  offset="100%"
                  stopColor={palette.tintBottom}
                  stopOpacity={palette.tintOpacity * 1.4}
                />
              </linearGradient>
              {CHARACTER_IDENTITIES.map((character) => (
                <symbol
                  key={character.id}
                  id={`${officeId}-spr-${character.id}`}
                  viewBox="0 0 256 256"
                >
                  <image href={character.imageUrl} x="0" y="0" width="256" height="256" />
                </symbol>
              ))}
            </defs>

            <g ref={worldRef} className="office-parallax-world">
              <image
                href={backdropCyberUrl}
                x="0"
                y="0"
                width="1664"
                height="936"
                preserveAspectRatio="xMidYMid slice"
                style={palette.backdropFilter ? { filter: palette.backdropFilter } : undefined}
              />
              {palette.tintOpacity > 0 ? (
                <rect
                  x="0"
                  y="0"
                  width="1664"
                  height="936"
                  fill={`url(#${ambientTintId})`}
                  pointerEvents="none"
                />
              ) : null}

              <g data-testid="office-wall-screen">
                <path
                  d="M468,136 H1196 M468,176 H1196 M468,216 H1196 M468,256 H1196 M468,296 H1196"
                  stroke={palette.wallCore}
                  strokeOpacity="0.08"
                  strokeWidth="2"
                />
                <text
                  x="486"
                  y="124"
                  fontFamily="ui-monospace, monospace"
                  fontSize="18.5"
                  fontWeight="700"
                  fill={palette.wallPrimary}
                >
                  {truncateSvgText(
                    gt("Command Deck · {name} ({count} BOT)", {
                      name: roomName,
                      count: members.length,
                    }),
                    34,
                  )}
                </text>

                {telemetry.activeTimer ? (
                  <WallElapsedSvgText
                    environmentId={telemetry.activeTimer.environmentId}
                    activeSince={telemetry.activeTimer.activeSince}
                    fill={palette.wallSoft}
                  />
                ) : (
                  <text
                    x="1178"
                    y="124"
                    textAnchor="end"
                    fontFamily="ui-monospace, monospace"
                    fontSize="16.5"
                    fill={C.slateMuted}
                  >
                    {gt("{active} active · {approval} approval", {
                      active: telemetry.runningCount,
                      approval: telemetry.approvalCount,
                    })}
                  </text>
                )}

                {/* 4-Metric Operational Telemetry Strip */}
                <g data-testid="office-wall-telemetry" transform="translate(486, 138)">
                  <rect
                    x="0"
                    y="0"
                    width="164"
                    height="30"
                    rx="7"
                    fill={C.metricBg}
                    stroke={telemetry.runningCount > 0 ? palette.wallPrimary : C.metricStroke}
                    strokeWidth="1.5"
                  />
                  <circle cx="16" cy="15" r="4.5" fill={palette.wallPrimary} />
                  <text
                    x="28"
                    y="20"
                    fontFamily="ui-monospace, monospace"
                    fontSize="14.5"
                    fontWeight="700"
                    fill={telemetry.runningCount > 0 ? palette.wallSoft : C.slateMuted}
                  >
                    {truncateSvgText(gt("{count} running", { count: telemetry.runningCount }), 14)}
                  </text>

                  <rect
                    x="176"
                    y="0"
                    width="164"
                    height="30"
                    rx="7"
                    fill={C.metricBg}
                    stroke={telemetry.approvalCount > 0 ? C.amberStroke : C.metricStroke}
                    strokeWidth="1.5"
                  />
                  <circle cx="192" cy="15" r="4.5" fill={C.amberStroke} />
                  <text
                    x="204"
                    y="20"
                    fontFamily="ui-monospace, monospace"
                    fontSize="14.5"
                    fontWeight="700"
                    fill={telemetry.approvalCount > 0 ? C.amberPillText : C.slateMuted}
                  >
                    {truncateSvgText(
                      gt("{count} approval", { count: telemetry.approvalCount }),
                      14,
                    )}
                  </text>

                  <rect
                    x="352"
                    y="0"
                    width="164"
                    height="30"
                    rx="7"
                    fill={C.metricBg}
                    stroke={C.metricStroke}
                    strokeWidth="1.5"
                  />
                  <circle cx="368" cy="15" r="4.5" fill={C.fishBody} />
                  <text
                    x="380"
                    y="20"
                    fontFamily="ui-monospace, monospace"
                    fontSize="14.5"
                    fontWeight="700"
                    fill={telemetry.completedCount > 0 ? C.whiteText : C.slateMuted}
                  >
                    {truncateSvgText(gt("{count} done", { count: telemetry.completedCount }), 14)}
                  </text>

                  <rect
                    x="528"
                    y="0"
                    width="164"
                    height="30"
                    rx="7"
                    fill={C.metricBg}
                    stroke={C.metricStroke}
                    strokeWidth="1.5"
                  />
                  <circle cx="544" cy="15" r="4.5" fill={C.slateMuted} />
                  <text
                    x="556"
                    y="20"
                    fontFamily="ui-monospace, monospace"
                    fontSize="14.5"
                    fontWeight="700"
                    fill={C.slateMuted}
                  >
                    {truncateSvgText(gt("{count} idle", { count: telemetry.idleCount }), 14)}
                  </text>
                </g>

                {topTicket ? (
                  <g
                    role="button"
                    tabIndex={0}
                    data-testid="office-wall-triage-ticket"
                    aria-label={
                      topTicket.kind === "approval"
                        ? gt("Approve @{alias}", { alias: topTicket.alias })
                        : topTicket.kind === "error"
                          ? gt("Retry @{alias}", { alias: topTicket.alias })
                          : topTicket.kind === "input"
                            ? gt("Respond to @{alias}", { alias: topTicket.alias })
                            : gt("Ping stalled @{alias}", { alias: topTicket.alias })
                    }
                    className="cursor-pointer focus-visible:outline-none"
                    onClick={(event) =>
                      handleTriageAction(event.currentTarget as unknown as HTMLElement)
                    }
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        handleTriageAction(event.currentTarget as unknown as HTMLElement);
                      }
                    }}
                  >
                    <rect
                      x="486"
                      y="178"
                      width="692"
                      height="66"
                      rx="11"
                      fill={topTicket.kind === "error" ? C.errorTicketFill : C.amberTicketFill}
                      stroke={
                        topTicket.kind === "error" ? C.errorTicketStroke : C.amberTicketStroke
                      }
                      strokeWidth="2.2"
                    />
                    <text
                      x="512"
                      y="219"
                      fontSize="20.5"
                      fontWeight="700"
                      fill={topTicket.kind === "error" ? C.errorText : C.amberText}
                    >
                      {truncateSvgText(
                        topTicket.kind === "approval"
                          ? gt("Approval needed: @{alias}", { alias: topTicket.alias })
                          : topTicket.kind === "error"
                            ? gt("Delivery failed: @{alias}", { alias: topTicket.alias })
                            : topTicket.kind === "input"
                              ? gt("Input needed: @{alias}", { alias: topTicket.alias })
                              : gt("Stalled >8m: @{alias}", { alias: topTicket.alias }),
                        34,
                      )}
                    </text>
                    <rect
                      x="1018"
                      y="190"
                      width="140"
                      height="42"
                      rx="9"
                      fill={topTicket.kind === "error" ? C.errorFill : palette.wallCore}
                    />
                    <text
                      x="1088"
                      y="218"
                      textAnchor="middle"
                      fontSize="19"
                      fontWeight="800"
                      fill={topTicket.kind === "error" ? C.pureWhite : palette.wallButtonText}
                    >
                      {topTicket.kind === "approval"
                        ? gt("Approve")
                        : topTicket.kind === "error"
                          ? gt("Retry")
                          : topTicket.kind === "input"
                            ? gt("Open")
                            : gt("@Ping")}
                    </text>
                  </g>
                ) : (
                  <g data-testid="office-wall-clear">
                    <rect
                      x="486"
                      y="178"
                      width="692"
                      height="66"
                      rx="11"
                      fill={palette.wallClearFill}
                      stroke={palette.wallClearStroke}
                      strokeWidth="2.2"
                    />
                    <text x="512" y="219" fontSize="20.5" fontWeight="700" fill={palette.wallSoft}>
                      {telemetry.runningCount > 0
                        ? gt("All clear · {count} pelicans actively working", {
                            count: telemetry.runningCount,
                          })
                        : gt("All clear · Team standing by at desks")}
                    </text>
                  </g>
                )}

                <text
                  x="486"
                  y="278"
                  data-testid="office-wall-digest"
                  fontFamily="ui-monospace, monospace"
                  fontSize="15.5"
                  fill={wallDigest ? palette.wallSoft : C.slateMuted}
                >
                  {truncateSvgText(wallDigestLine, 68)}
                </text>
              </g>

              {renderDeskRow(cabinMembers.slice(0, 3), 0, clipBackId)}

              {subagentSlot ? (
                <g data-testid="office-subagent-beam" pointerEvents="none">
                  <rect
                    className="office-tp-beam"
                    x={subagentSlot.cx + 92}
                    y={subagentSlot.deskY - 200}
                    width="96"
                    height="220"
                    fill={`url(#${tpBeamGradId})`}
                  />
                  <g
                    className="office-tp-mini"
                    transform={`translate(${subagentSlot.cx + 88}, ${subagentSlot.deskY - 96})`}
                  >
                    <use
                      href={`#${officeId}-spr-dev-raccoon`}
                      x="0"
                      y="0"
                      width="102"
                      height="102"
                      style={{ filter: "hue-rotate(155deg) saturate(1.15)" }}
                    />
                    <rect
                      x="14"
                      y="88"
                      width="74"
                      height="22"
                      rx="6"
                      fill={palette.badgeDarkBg}
                      stroke={palette.wallPrimary}
                      strokeWidth="1.8"
                    />
                    <text
                      x="51"
                      y="103"
                      textAnchor="middle"
                      fontFamily="ui-monospace, monospace"
                      fontSize="12.5"
                      fontWeight="700"
                      fill={palette.wallSoft}
                    >
                      {gt("Subagent")}
                    </text>
                  </g>
                </g>
              ) : null}

              {renderDeskRow(cabinMembers.slice(3, 6), 3, clipFrontId)}

              {relayArc?.path ? (
                <g data-testid="office-relay-arc" pointerEvents="none">
                  <path className="office-arc-base" d={relayArc.path} stroke={palette.arcBase} />
                  <path
                    key={`${activeRelayMessage?.id}:${activeRelayMessage?.relay?.currentStepIndex}`}
                    className="office-arc-beam"
                    d={relayArc.path}
                    stroke={palette.arcBeam}
                  />
                </g>
              ) : null}
            </g>
          </svg>
        </div>

        <div data-testid="office-compact-grid" className="space-y-2 @xl:hidden">
          <div
            data-testid="office-compact-telemetry"
            className="flex flex-wrap items-center gap-1.5 text-3xs tabular-nums"
          >
            <span className="inline-flex items-center gap-1 rounded-full bg-success/12 px-2 py-0.5 font-medium text-success">
              {gt("{count} running", { count: telemetry.runningCount })}
            </span>
            <span className="inline-flex items-center gap-1 rounded-full bg-warning-surface px-2 py-0.5 font-medium text-warning">
              {gt("{count} approval", { count: telemetry.approvalCount })}
            </span>
            <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 font-medium text-foreground">
              {gt("{count} done", { count: telemetry.completedCount })}
            </span>
            <span className="inline-flex items-center gap-1 rounded-full bg-muted/60 px-2 py-0.5 text-muted-foreground">
              {gt("{count} idle", { count: telemetry.idleCount })}
            </span>
            {telemetry.activeTimer ? (
              <CompactElapsedBadge
                environmentId={telemetry.activeTimer.environmentId}
                activeSince={telemetry.activeTimer.activeSince}
              />
            ) : null}
          </div>

          {topTicket ? (
            <button
              type="button"
              data-testid="office-compact-triage"
              onClick={(event) => handleTriageAction(event.currentTarget)}
              className={cn(
                "flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-left text-2xs transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none",
                topTicket.kind === "error"
                  ? "border-destructive/50 bg-destructive/10 text-destructive"
                  : "border-warning/50 bg-warning-surface/65 text-warning",
              )}
            >
              <span className="min-w-0 truncate font-semibold">
                {topTicket.kind === "approval"
                  ? gt("Approval needed: @{alias}", { alias: topTicket.alias })
                  : topTicket.kind === "error"
                    ? gt("Delivery failed: @{alias}", { alias: topTicket.alias })
                    : topTicket.kind === "input"
                      ? gt("Input needed: @{alias}", { alias: topTicket.alias })
                      : gt("Stalled >8m: @{alias}", { alias: topTicket.alias })}
              </span>
              <span className="shrink-0 rounded-md bg-success px-2 py-0.5 font-semibold text-success-foreground">
                {topTicket.kind === "approval"
                  ? gt("Approve")
                  : topTicket.kind === "error"
                    ? gt("Retry")
                    : topTicket.kind === "input"
                      ? gt("Open")
                      : gt("@Ping")}
              </span>
            </button>
          ) : null}

          {wallDigest ? (
            <div className="flex items-center gap-1.5 rounded-lg border border-info/30 bg-info/10 px-2.5 py-1.5 text-2xs text-info">
              <Link2Icon aria-hidden className="size-3.5 shrink-0" />
              <span className="min-w-0 truncate font-medium">{wallDigestLine}</span>
            </div>
          ) : null}

          <div className="grid grid-cols-3 gap-1.5">
            {cabinMembers.map((info, slotIndex) => {
              const status = statusByKey.get(info.member.key) ?? "idle";
              const pose = pelicans.restingPoses.get(info.member.key) ?? "none";
              const visual = resolveOfficePelicanVisual(
                {
                  memberKey: info.member.key,
                  alias: info.member.alias,
                  title: info.title,
                  isRoomLeader: info.member.key === defaultOwnerKey,
                  accent: info.member.accent,
                  resolvedVisual: visualByMemberKey.get(info.member.key),
                },
                status,
              );
              const isSelected = selectedMember?.member.key === info.member.key;
              const isDropTarget = dropTargetKey === info.member.key;
              const compactFilters: string[] = [];
              if (status === "offline") compactFilters.push("grayscale(1)");
              if (!visual.customAvatarDataUrl && visual.hueRotateDeg !== 0) {
                compactFilters.push(`hue-rotate(${visual.hueRotateDeg}deg)`);
              }
              return (
                <button
                  key={info.member.key}
                  ref={(node) => registerCompactSeatElement(info.member.key, node)}
                  type="button"
                  draggable={cabinMembers.length > 1}
                  data-testid={`office-compact-seat-${info.member.alias}`}
                  data-character-id={visual.sprite}
                  data-mirror-x={!visual.customAvatarDataUrl && visual.mirrorX ? "true" : undefined}
                  data-custom-avatar={visual.customAvatarDataUrl ? "true" : undefined}
                  data-seat-index={slotIndex}
                  onDragStart={(event) => handleCompactDragStart(event, info.member.key)}
                  onDragOver={(event) => handleCompactDragOver(event, info.member.key)}
                  onDrop={(event) => handleCompactDrop(event, info.member.key)}
                  onDragEnd={() => {
                    setDraggingKey(null);
                    setDropTargetKey(null);
                  }}
                  onClick={(event) => {
                    setSelectedMemberKey(info.member.key);
                    if (status === "approval") {
                      onOpenApproval(info.member.key, event.currentTarget);
                    } else {
                      onPokeMember(info.member.key);
                    }
                  }}
                  onKeyDown={(event) =>
                    handleSeatKeyDown(event, slotIndex, info, status, "compact")
                  }
                  className={cn(
                    "flex min-w-0 cursor-pointer flex-col items-center gap-1 rounded-xl border bg-card/85 p-2 text-center transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none",
                    isDropTarget
                      ? "border-dashed border-success bg-success/12"
                      : status === "approval"
                        ? "border-warning/60 bg-warning-surface/35"
                        : isSelected
                          ? "border-success/60 bg-success/8"
                          : "border-border/65",
                    status === "offline" && "opacity-65",
                  )}
                >
                  <img
                    src={visual.customAvatarDataUrl ?? CHARACTER_BY_ID[visual.sprite].imageUrl}
                    alt=""
                    aria-hidden
                    style={
                      (!visual.customAvatarDataUrl && visual.mirrorX) || compactFilters.length > 0
                        ? {
                            ...(!visual.customAvatarDataUrl && visual.mirrorX
                              ? { transform: "scaleX(-1)" }
                              : {}),
                            ...(compactFilters.length > 0
                              ? { filter: compactFilters.join(" ") }
                              : {}),
                          }
                        : undefined
                    }
                    className={cn(
                      "size-11",
                      visual.customAvatarDataUrl
                        ? "rounded-full object-cover object-center"
                        : "object-contain",
                    )}
                  />
                  <span className="flex w-full min-w-0 items-center justify-center gap-1">
                    <span
                      aria-hidden
                      className="size-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: visual.outfitColor }}
                    />
                    <span className="truncate text-3xs font-semibold text-foreground">
                      @{info.member.alias}
                    </span>
                  </span>
                  <span className="w-full truncate font-mono text-3xs text-muted-foreground">
                    {formatToolLabel(status, pose)}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {standbyMembers.length > 0 ? (
          <div
            data-testid="office-corridor-strip"
            className="flex items-center gap-1.5 overflow-x-auto rounded-lg border border-border/65 bg-card/55 px-2.5 py-1.5"
          >
            <span className="shrink-0 font-mono text-3xs text-muted-foreground tabular-nums">
              {gt("Corridor ({count}/{total}):", {
                count: standbyMembers.length,
                total: members.length,
              })}
            </span>
            {standbyMembers.map((info) => {
              const status = statusByKey.get(info.member.key) ?? "idle";
              const visual = visualByMemberKey.get(info.member.key);
              return (
                <button
                  key={info.member.key}
                  type="button"
                  data-testid={`office-corridor-${info.member.alias}`}
                  onClick={() => handleCallInCorridorMember(info)}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-border/70 bg-background/75 py-0.5 pr-2.5 pl-1 text-2xs text-foreground transition-colors hover:border-success/50 hover:bg-success/10 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
                >
                  <RoomPelicanAvatar
                    memberKey={info.member.key}
                    accent={visual?.accent ?? info.member.accent}
                    alias={info.member.alias}
                    title={info.title}
                    isRoomLeader={info.member.key === defaultOwnerKey}
                    characterId={visual?.characterId}
                    mirrorX={visual?.mirrorX}
                    hueRotateDeg={visual?.hueRotateDeg}
                    customAvatarDataUrl={visual?.customAvatarDataUrl}
                    size="xs"
                    restingPose={status === "offline" ? "offline" : "none"}
                  />
                  <span className="max-w-28 truncate">@{info.member.alias}</span>
                  {status === "approval" || status === "stalled" || status === "error" ? (
                    <span aria-hidden className="size-1.5 rounded-full bg-warning" />
                  ) : status === "working" ? (
                    <span aria-hidden className="size-1.5 rounded-full bg-info" />
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : null}

        {selectedMember && selectedVisual ? (
          <div
            data-testid="office-inspector-hud"
            className="flex flex-col gap-1.5 rounded-lg border border-border/65 bg-card/70 px-3 py-2 @xl:flex-row @xl:items-center @xl:justify-between @xl:gap-2 @xl:py-1.5"
          >
            <div
              data-testid="office-hud-info"
              className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden text-xs"
            >
              <span
                aria-hidden
                className="size-2 shrink-0 rounded-full"
                style={{ backgroundColor: selectedVisual.outfitColor }}
              />
              <span className="max-w-36 shrink-0 truncate font-semibold text-foreground @xl:max-w-44">
                @{selectedMember.member.alias}
              </span>
              <span
                className={cn(
                  "shrink-0 rounded-full px-2 py-0.5 font-mono text-3xs font-medium",
                  selectedStatus === "approval" ||
                    selectedStatus === "input" ||
                    selectedStatus === "stalled"
                    ? "bg-warning-surface text-warning"
                    : selectedStatus === "error"
                      ? "bg-destructive/15 text-destructive"
                      : selectedStatus === "working"
                        ? "bg-success/15 text-success"
                        : "bg-muted text-muted-foreground",
                )}
              >
                {formatToolLabel(selectedStatus, selectedPose)}
              </span>
              <span className="min-w-0 flex-1 truncate text-2xs text-muted-foreground">
                {selectedSummaryText}
              </span>
            </div>

            <div
              data-testid="office-hud-actions"
              className="flex shrink-0 flex-wrap items-center justify-end gap-1"
            >
              {selectedStatus === "approval" ? (
                <Button
                  size="xs"
                  variant="warning-outline"
                  data-testid="office-hud-approve"
                  onClick={(event) =>
                    onOpenApproval(selectedMember.member.key, event.currentTarget)
                  }
                >
                  <ShieldAlertIcon className="size-3" />
                  <span>{gt("Approve")}</span>
                </Button>
              ) : null}
              {selectedFailed ? (
                <Button
                  size="xs"
                  variant="outline"
                  data-testid="office-hud-retry"
                  onClick={() =>
                    onRetryDelivery(selectedFailed.userMessageId, selectedMember.member.key)
                  }
                >
                  <RefreshCwIcon className="size-3" />
                  <span>{gt("Retry")}</span>
                </Button>
              ) : null}
              <Button
                size="xs"
                variant="ghost-muted"
                data-testid="office-hud-poke"
                onClick={() => onPokeMember(selectedMember.member.key)}
              >
                <HandIcon className="size-3" />
                <span>{gt("Poke")}</span>
              </Button>
              <Button
                size="xs"
                variant="outline"
                data-testid="office-hud-mention"
                onClick={() =>
                  onMentionMember(selectedMember.member.alias, selectedMember.member.key)
                }
              >
                <AtSignIcon className="size-3" />
                <span>{gt("Assign")}</span>
              </Button>
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt("Open thread for @{alias}", { alias: selectedMember.member.alias })}
                onClick={() => onOpenMemberThread(selectedMember.member.ref)}
              >
                <ExternalLinkIcon className="size-3.5" />
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}
