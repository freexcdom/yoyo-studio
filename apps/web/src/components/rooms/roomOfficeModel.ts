import type { EnvironmentId } from "@t3tools/contracts";
import type {
  RoomMemberAccent,
  RoomMemberLiveInfo,
  RoomRaceRound,
  RoomTimelineMessage,
  RoomUserMessage,
} from "~/state/rooms/types";
import {
  CHARACTER_ACCENT_HEX,
  resolveCharacterIdentity,
  type CharacterId,
  type ResolvedCharacterVisual,
} from "./characterIdentity";
import type { PelicanRestingPose } from "./pelicanGenes";

export const OFFICE_DESK_COUNT = 6;
export const OFFICE_STALLED_THRESHOLD_MS = 8 * 60_000;

const OFFICE_THEME_STORAGE_KEY = "t3code:rooms:officeTheme";
const OFFICE_SEAT_ORDER_STORAGE_KEY = "t3code:rooms:officeSeatOrder:v1";

export type OfficeThemeId = "cyber" | "warm" | "midnight";

export interface OfficeThemePalette {
  readonly id: OfficeThemeId;
  readonly backdropFilter: string | undefined;
  readonly tintTop: string;
  readonly tintBottom: string;
  readonly tintOpacity: number;
  readonly swatch: string;
  readonly wallPrimary: string;
  readonly wallCore: string;
  readonly wallSoft: string;
  readonly wallClearFill: string;
  readonly wallClearStroke: string;
  readonly wallButtonText: string;
  readonly badgeDarkBg: string;
  readonly arcBase: string;
  readonly arcBeam: string;
  readonly dropHighlight: string;
}

export const OFFICE_THEMES: readonly OfficeThemeId[] = ["cyber", "warm", "midnight"];

/**
 * Per-atmosphere SVG palettes + lightweight static backdrop color grading (zero idle animations).
 * Pelican sprites are rendered outside the backdrop filter so their outfit colors stay true.
 */
export const OFFICE_THEME_PALETTES: Readonly<Record<OfficeThemeId, OfficeThemePalette>> = {
  cyber: {
    id: "cyber",
    backdropFilter: undefined,
    tintTop: "#10b981",
    tintBottom: "#061813",
    tintOpacity: 0,
    swatch: "#10b981",
    wallPrimary: "#34d399",
    wallCore: "#10b981",
    wallSoft: "#6ee7b7",
    wallClearFill: "rgba(16,185,129,0.15)",
    wallClearStroke: "rgba(52,211,153,0.58)",
    wallButtonText: "#052e16",
    badgeDarkBg: "#061813",
    arcBase: "rgba(52, 211, 153, 0.3)",
    arcBeam: "#34d399",
    dropHighlight: "#34d399",
  },
  warm: {
    id: "warm",
    backdropFilter: "sepia(0.38) hue-rotate(-26deg) saturate(1.18) brightness(1.04) contrast(0.98)",
    tintTop: "#f59e0b",
    tintBottom: "#451a03",
    tintOpacity: 0.14,
    swatch: "#f59e0b",
    wallPrimary: "#fbbf24",
    wallCore: "#f59e0b",
    wallSoft: "#fde68a",
    wallClearFill: "rgba(245,158,11,0.16)",
    wallClearStroke: "rgba(251,191,36,0.62)",
    wallButtonText: "#451a03",
    badgeDarkBg: "#211408",
    arcBase: "rgba(251, 191, 36, 0.34)",
    arcBeam: "#fbbf24",
    dropHighlight: "#fbbf24",
  },
  midnight: {
    id: "midnight",
    backdropFilter: "hue-rotate(68deg) saturate(1.22) brightness(0.88) contrast(1.08)",
    tintTop: "#38bdf8",
    tintBottom: "#0f172a",
    tintOpacity: 0.16,
    swatch: "#38bdf8",
    wallPrimary: "#38bdf8",
    wallCore: "#0ea5e9",
    wallSoft: "#bae6fd",
    wallClearFill: "rgba(56,189,248,0.16)",
    wallClearStroke: "rgba(56,189,248,0.62)",
    wallButtonText: "#082f49",
    badgeDarkBg: "#081426",
    arcBase: "rgba(56, 189, 248, 0.32)",
    arcBeam: "#38bdf8",
    dropHighlight: "#38bdf8",
  },
};

/**
 * Fixed high-contrast colors for the dark obsidian 2.5D command office SVG art layer so the
 * glowing wall screen, monitor tool pills, and nameplates stay legible across all themes.
 */
export const OFFICE_SCENE_COLORS = {
  emeraldBright: "#34d399",
  emeraldCore: "#10b981",
  emeraldPillFill: "rgba(16,185,129,0.26)",
  emeraldPillText: "#f0fdf4",
  amberStroke: "#fbbf24",
  amberTicketFill: "rgba(245,158,11,0.16)",
  amberTicketStroke: "rgba(251,191,36,0.68)",
  amberPillFill: "rgba(245,158,11,0.32)",
  amberText: "#fef3c7",
  amberPillText: "#fde68a",
  errorFill: "#ef4444",
  errorTicketFill: "rgba(239,68,68,0.18)",
  errorTicketStroke: "rgba(248,113,113,0.72)",
  errorPillFill: "rgba(239,68,68,0.32)",
  errorStroke: "#f87171",
  errorText: "#fecaca",
  slateMuted: "#94a3b8",
  slatePillFill: "rgba(15,23,42,0.86)",
  slatePillStroke: "rgba(148,163,184,0.35)",
  plateFill: "rgba(7,12,16,0.88)",
  plateStrokeIdle: "rgba(255,255,255,0.16)",
  metricBg: "rgba(7,12,16,0.68)",
  metricStroke: "rgba(148,163,184,0.24)",
  whiteText: "#f9fafb",
  pureWhite: "#ffffff",
  fishBody: "#38bdf8",
  fishTail: "#0284c7",
  fishStroke: "#0c4a6e",
  angerStroke: "#fb7185",
} as const;

export interface OfficeDeskSlot {
  readonly index: number;
  readonly row: "back" | "front";
  readonly cx: number;
  readonly deskY: number;
  readonly size: number;
  readonly monX: number;
  readonly monY: number;
  readonly plateX: number;
  readonly plateY: number;
}

export const OFFICE_DESK_SLOTS: readonly OfficeDeskSlot[] = [
  {
    index: 0,
    row: "back",
    cx: 476,
    deskY: 456,
    size: 152,
    monX: 348,
    monY: 392,
    plateX: 448,
    plateY: 496,
  },
  {
    index: 1,
    row: "back",
    cx: 836,
    deskY: 456,
    size: 152,
    monX: 722,
    monY: 392,
    plateX: 832,
    plateY: 496,
  },
  {
    index: 2,
    row: "back",
    cx: 1222,
    deskY: 456,
    size: 152,
    monX: 1108,
    monY: 392,
    plateX: 1220,
    plateY: 496,
  },
  {
    index: 3,
    row: "front",
    cx: 332,
    deskY: 660,
    size: 204,
    monX: 162,
    monY: 562,
    plateX: 292,
    plateY: 742,
  },
  {
    index: 4,
    row: "front",
    cx: 840,
    deskY: 660,
    size: 204,
    monX: 682,
    monY: 562,
    plateX: 836,
    plateY: 742,
  },
  {
    index: 5,
    row: "front",
    cx: 1364,
    deskY: 660,
    size: 204,
    monX: 1218,
    monY: 562,
    plateX: 1384,
    plateY: 742,
  },
];

export type OfficeWingId = "priority" | `wing-${number}`;
export type OfficeSpriteKey = CharacterId;
export type OfficeSeatStatus =
  | "approval"
  | "input"
  | "error"
  | "stalled"
  | "working"
  | "waiting"
  | "idle"
  | "offline";

interface OfficeWing {
  readonly id: `wing-${number}`;
  readonly index: number;
  readonly startSeat: number;
  readonly endSeat: number;
  readonly members: readonly RoomMemberLiveInfo[];
}

export interface OfficeCharacterVisualInput {
  readonly memberKey: string;
  readonly alias?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly isRoomLeader?: boolean | undefined;
  readonly accent?: RoomMemberAccent | undefined;
  readonly resolvedVisual?: ResolvedCharacterVisual | undefined;
}

export interface OfficePelicanVisual {
  readonly sprite: OfficeSpriteKey;
  readonly outfitColor: string;
  readonly hueRotateDeg: number;
  readonly mirrorX: boolean;
  readonly customAvatarDataUrl?: string | undefined;
}

interface OfficeFailedDelivery {
  readonly userMessageId: string;
  readonly memberKey: string;
  readonly alias: string;
  readonly error?: string;
}

interface OfficeTriageTicket {
  readonly kind: "approval" | "input" | "error" | "stalled";
  readonly memberKey: string;
  readonly alias: string;
  readonly userMessageId?: string;
  readonly detail?: string;
}

interface OfficeRelayArc {
  readonly fromSlotIndex: number | null;
  readonly toSlotIndex: number | null;
  readonly fromAlias: string;
  readonly toAlias: string;
  readonly path: string | null;
}

interface OfficeTelemetry {
  readonly runningCount: number;
  readonly approvalCount: number;
  readonly inputCount: number;
  readonly completedCount: number;
  readonly idleCount: number;
  readonly stalledCount: number;
  readonly activeTimer: {
    readonly environmentId: EnvironmentId;
    readonly activeSince: string;
  } | null;
}

type OfficeWallDigest =
  | {
      readonly kind: "active_relay";
      readonly stepNumber: number;
      readonly totalSteps: number;
      readonly fromAlias: string;
      readonly toAlias: string;
    }
  | {
      readonly kind: "recent_relay";
      readonly status: "completed" | "failed" | "cancelled";
      readonly chainLabel: string;
    }
  | {
      readonly kind: "recent_race";
      readonly completedCount: number;
      readonly totalCount: number;
      readonly winnerAlias: string | null;
    }
  | null;

const STATUS_URGENCY: Readonly<Record<OfficeSeatStatus, number>> = {
  approval: 0,
  input: 1,
  error: 2,
  stalled: 3,
  working: 4,
  waiting: 5,
  idle: 6,
  offline: 7,
};

function isOfficeThemeId(value: unknown): value is OfficeThemeId {
  return value === "cyber" || value === "warm" || value === "midnight";
}

export function readStoredOfficeTheme(): OfficeThemeId {
  try {
    if (typeof window === "undefined") return "cyber";
    const stored = window.localStorage.getItem(OFFICE_THEME_STORAGE_KEY);
    return isOfficeThemeId(stored) ? stored : "cyber";
  } catch {
    return "cyber";
  }
}

export function writeStoredOfficeTheme(theme: OfficeThemeId): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(OFFICE_THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

function readAllStoredSeatOrders(): Record<string, readonly string[]> {
  try {
    if (typeof window === "undefined") return {};
    const raw = window.localStorage.getItem(OFFICE_SEAT_ORDER_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, readonly string[]> = {};
    for (const [roomId, value] of Object.entries(parsed)) {
      if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
        result[roomId] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function readStoredOfficeSeatOrder(roomId: string): readonly string[] {
  return readAllStoredSeatOrders()[roomId] ?? [];
}

export function writeStoredOfficeSeatOrder(roomId: string, order: readonly string[] | null): void {
  try {
    if (typeof window === "undefined") return;
    const all = readAllStoredSeatOrders();
    if (!order || order.length === 0) {
      delete all[roomId];
    } else {
      all[roomId] = order;
    }
    window.localStorage.setItem(OFFICE_SEAT_ORDER_STORAGE_KEY, JSON.stringify(all));
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

export function applyCustomSeatOrder(
  members: readonly RoomMemberLiveInfo[],
  customOrder: readonly string[] | undefined,
): readonly RoomMemberLiveInfo[] {
  if (!customOrder || customOrder.length === 0 || members.length <= 1) return members;
  const byKey = new Map(members.map((info) => [info.member.key, info]));
  const ordered: RoomMemberLiveInfo[] = [];
  const seen = new Set<string>();
  for (const key of customOrder) {
    const info = byKey.get(key);
    if (info && !seen.has(key)) {
      ordered.push(info);
      seen.add(key);
    }
  }
  for (const info of members) {
    if (!seen.has(info.member.key)) {
      ordered.push(info);
    }
  }
  return ordered;
}

export function hasCustomSeatOrderDifference(
  members: readonly RoomMemberLiveInfo[],
  customOrder: readonly string[] | undefined,
): boolean {
  if (!customOrder || customOrder.length === 0 || members.length <= 1) return false;
  const applied = applyCustomSeatOrder(members, customOrder);
  return applied.some((info, index) => info.member.key !== members[index]?.member.key);
}

export function swapSeatOrder(
  members: readonly RoomMemberLiveInfo[],
  currentOrder: readonly string[] | undefined,
  sourceKey: string,
  targetKey: string,
): readonly string[] {
  const effectiveKeys = applyCustomSeatOrder(members, currentOrder).map(({ member }) => member.key);
  if (sourceKey === targetKey) return effectiveKeys;
  const sourceIndex = effectiveKeys.indexOf(sourceKey);
  const targetIndex = effectiveKeys.indexOf(targetKey);
  if (sourceIndex < 0 || targetIndex < 0) return effectiveKeys;
  const next = [...effectiveKeys];
  next[sourceIndex] = targetKey;
  next[targetIndex] = sourceKey;
  return next;
}

export function findNearestDeskSlot(
  svgX: number,
  svgY: number,
  seatCount: number,
  maxRadius = 175,
): number | null {
  const count = Math.min(seatCount, OFFICE_DESK_SLOTS.length);
  let bestIndex: number | null = null;
  let bestDistSq = maxRadius * maxRadius;
  for (let index = 0; index < count; index += 1) {
    const slot = OFFICE_DESK_SLOTS[index]!;
    const centerY = slot.deskY - slot.size * 0.25;
    const dx = svgX - slot.cx;
    const dy = svgY - centerY;
    const distSq = dx * dx + dy * dy;
    if (distSq <= bestDistSq) {
      bestDistSq = distSq;
      bestIndex = index;
    }
  }
  return bestIndex;
}

export function isOfficeMemberStalled(
  info: RoomMemberLiveInfo,
  latestActivityAtMs: number | undefined,
  nowMs: number,
  thresholdMs = OFFICE_STALLED_THRESHOLD_MS,
): boolean {
  if (info.phase !== "running") return false;
  const activeSinceMs = info.activeSince ? Date.parse(info.activeSince) : Number.NaN;
  const refMs =
    latestActivityAtMs !== undefined && Number.isFinite(latestActivityAtMs)
      ? Number.isFinite(activeSinceMs)
        ? Math.max(latestActivityAtMs, activeSinceMs)
        : latestActivityAtMs
      : activeSinceMs;
  if (!Number.isFinite(refMs)) return false;
  return nowMs - refMs >= thresholdMs;
}

export function deriveOfficeSeatStatus(
  info: RoomMemberLiveInfo,
  restingPose: PelicanRestingPose,
  isStalled: boolean,
  hasFailedDelivery: boolean,
): OfficeSeatStatus {
  if (info.phase === "offline" || info.phase === "archived" || restingPose === "offline") {
    return "offline";
  }
  if (info.phase === "approval" || restingPose === "approval") return "approval";
  if (info.phase === "input" || restingPose === "input") return "input";
  if (restingPose === "error" || hasFailedDelivery) return "error";
  if (isStalled && info.phase === "running") return "stalled";
  if (info.phase === "running") return "working";
  if (info.phase === "waiting") return "waiting";
  return "idle";
}

export function resolveOfficePelicanVisual(
  input: OfficeCharacterVisualInput,
  status: OfficeSeatStatus,
): OfficePelicanVisual {
  void status;
  if (input.resolvedVisual) {
    return {
      sprite: input.resolvedVisual.characterId,
      outfitColor: input.resolvedVisual.outfitColor,
      hueRotateDeg: input.resolvedVisual.hueRotateDeg,
      mirrorX: input.resolvedVisual.mirrorX,
      ...(input.resolvedVisual.customAvatarDataUrl
        ? { customAvatarDataUrl: input.resolvedVisual.customAvatarDataUrl }
        : {}),
    };
  }
  const character = resolveCharacterIdentity(input);
  const outfitColor = input.accent ? CHARACTER_ACCENT_HEX[input.accent] : character.outfitColor;
  return {
    sprite: character.id,
    outfitColor,
    hueRotateDeg: 0,
    mirrorX: false,
  };
}

export function deriveOfficeWings(members: readonly RoomMemberLiveInfo[]): readonly OfficeWing[] {
  const wings: OfficeWing[] = [];
  for (let offset = 0; offset < members.length; offset += OFFICE_DESK_COUNT) {
    const slice = members.slice(offset, offset + OFFICE_DESK_COUNT);
    const index = offset / OFFICE_DESK_COUNT;
    wings.push({
      id: `wing-${index}`,
      index,
      startSeat: offset + 1,
      endSeat: offset + slice.length,
      members: slice,
    });
  }
  return wings;
}

interface OfficeCabinSelection {
  readonly cabinMembers: readonly RoomMemberLiveInfo[];
  readonly standbyMembers: readonly RoomMemberLiveInfo[];
  readonly effectiveWingId: OfficeWingId;
}

export function selectOfficeCabinMembers(
  members: readonly RoomMemberLiveInfo[],
  wingId: OfficeWingId,
  pinnedMemberKeys: readonly string[],
  defaultOwnerKey: string | null,
  statusByKey: ReadonlyMap<string, OfficeSeatStatus>,
): OfficeCabinSelection {
  if (members.length <= OFFICE_DESK_COUNT) {
    return { cabinMembers: members, standbyMembers: [], effectiveWingId: "priority" };
  }

  const wings = deriveOfficeWings(members);
  if (wingId !== "priority") {
    const targetWing = wings.find((wing) => wing.id === wingId);
    if (targetWing) {
      const visibleSet = new Set(targetWing.members.map(({ member }) => member.key));
      return {
        cabinMembers: targetWing.members,
        standbyMembers: members.filter(({ member }) => !visibleSet.has(member.key)),
        effectiveWingId: targetWing.id,
      };
    }
  }

  const indexByKey = new Map(members.map(({ member }, index) => [member.key, index]));
  const pinnedRank = new Map(pinnedMemberKeys.map((key, index) => [key, index]));

  const prioritized = [...members].toSorted((left, right) => {
    const leftPinned = pinnedRank.get(left.member.key);
    const rightPinned = pinnedRank.get(right.member.key);
    if ((leftPinned !== undefined) !== (rightPinned !== undefined)) {
      return leftPinned !== undefined ? -1 : 1;
    }
    if (leftPinned !== undefined && rightPinned !== undefined && leftPinned !== rightPinned) {
      return leftPinned - rightPinned;
    }

    const leftStatus = statusByKey.get(left.member.key) ?? "idle";
    const rightStatus = statusByKey.get(right.member.key) ?? "idle";
    const rankDiff = STATUS_URGENCY[leftStatus] - STATUS_URGENCY[rightStatus];
    if (rankDiff !== 0) return rankDiff;

    const leftOwner = left.member.key === defaultOwnerKey ? 0 : 1;
    const rightOwner = right.member.key === defaultOwnerKey ? 0 : 1;
    if (leftOwner !== rightOwner) return leftOwner - rightOwner;

    return (indexByKey.get(left.member.key) ?? 0) - (indexByKey.get(right.member.key) ?? 0);
  });

  const chosen = prioritized.slice(0, OFFICE_DESK_COUNT);
  const chosenSet = new Set(chosen.map(({ member }) => member.key));
  const cabinMembers = [...chosen].toSorted(
    (left, right) =>
      (indexByKey.get(left.member.key) ?? 0) - (indexByKey.get(right.member.key) ?? 0),
  );
  const standbyMembers = members.filter(({ member }) => !chosenSet.has(member.key));
  return { cabinMembers, standbyMembers, effectiveWingId: "priority" };
}

export function findLatestFailedDeliveries(
  timeline: readonly RoomTimelineMessage[],
  memberKeys: ReadonlySet<string>,
): ReadonlyMap<string, OfficeFailedDelivery> {
  const seen = new Set<string>();
  const failed = new Map<string, OfficeFailedDelivery>();
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    const entry = timeline[index];
    if (!entry) continue;
    if (entry.kind === "assistant") {
      seen.add(entry.memberKey);
      continue;
    }
    for (const delivery of entry.deliveries) {
      if (!memberKeys.has(delivery.memberKey) || seen.has(delivery.memberKey)) continue;
      seen.add(delivery.memberKey);
      if (delivery.status === "failed") {
        failed.set(delivery.memberKey, {
          userMessageId: entry.id,
          memberKey: delivery.memberKey,
          alias: delivery.alias,
          ...(delivery.error ? { error: delivery.error } : {}),
        });
      }
    }
  }
  return failed;
}

export function deriveOfficeTriageQueue(
  members: readonly RoomMemberLiveInfo[],
  statusByKey: ReadonlyMap<string, OfficeSeatStatus>,
  failedDeliveries: ReadonlyMap<string, OfficeFailedDelivery>,
): readonly OfficeTriageTicket[] {
  const tickets: OfficeTriageTicket[] = [];
  for (const info of members) {
    const status = statusByKey.get(info.member.key) ?? "idle";
    if (status === "approval") {
      tickets.push({
        kind: "approval",
        memberKey: info.member.key,
        alias: info.member.alias,
        detail: info.title,
      });
    } else if (status === "input") {
      tickets.push({
        kind: "input",
        memberKey: info.member.key,
        alias: info.member.alias,
        detail: info.title,
      });
    } else if (status === "error") {
      const failed = failedDeliveries.get(info.member.key);
      tickets.push({
        kind: "error",
        memberKey: info.member.key,
        alias: info.member.alias,
        ...(failed?.userMessageId ? { userMessageId: failed.userMessageId } : {}),
        ...(failed?.error ? { detail: failed.error } : {}),
      });
    } else if (status === "stalled") {
      tickets.push({
        kind: "stalled",
        memberKey: info.member.key,
        alias: info.member.alias,
        detail: info.title,
      });
    }
  }
  return tickets.toSorted((left, right) => STATUS_URGENCY[left.kind] - STATUS_URGENCY[right.kind]);
}

export function deriveOfficeRelayArc(
  activeRelayMessage: RoomUserMessage | null,
  cabinMembers: readonly RoomMemberLiveInfo[],
): OfficeRelayArc | null {
  const relay = activeRelayMessage?.relay;
  if (!relay || relay.status !== "running") return null;
  const currentStep = relay.steps[relay.currentStepIndex];
  const previousStep =
    relay.currentStepIndex > 0 ? relay.steps[relay.currentStepIndex - 1] : undefined;
  if (!currentStep || !previousStep) return null;

  const fromSlotIndex = cabinMembers.findIndex(
    ({ member }) => member.key === previousStep.memberKey,
  );
  const toSlotIndex = cabinMembers.findIndex(({ member }) => member.key === currentStep.memberKey);
  if (fromSlotIndex < 0 || toSlotIndex < 0 || fromSlotIndex === toSlotIndex) {
    return {
      fromSlotIndex: fromSlotIndex >= 0 ? fromSlotIndex : null,
      toSlotIndex: toSlotIndex >= 0 ? toSlotIndex : null,
      fromAlias: previousStep.alias,
      toAlias: currentStep.alias,
      path: null,
    };
  }

  const fromSlot = OFFICE_DESK_SLOTS[fromSlotIndex]!;
  const toSlot = OFFICE_DESK_SLOTS[toSlotIndex]!;
  const startY = fromSlot.deskY - fromSlot.size * 0.45;
  const endY = toSlot.deskY - toSlot.size * 0.45;
  const midX = (fromSlot.cx + toSlot.cx) / 2;
  const midY = Math.min(startY, endY) - 110;
  const path = `M ${fromSlot.cx} ${startY.toFixed(0)} Q ${midX.toFixed(0)} ${midY.toFixed(0)} ${toSlot.cx} ${endY.toFixed(0)}`;

  return {
    fromSlotIndex,
    toSlotIndex,
    fromAlias: previousStep.alias,
    toAlias: currentStep.alias,
    path,
  };
}

export function deriveOfficeTelemetry(
  members: readonly RoomMemberLiveInfo[],
  statusByKey: ReadonlyMap<string, OfficeSeatStatus>,
  timeline: readonly RoomTimelineMessage[],
): OfficeTelemetry {
  const completedKeys = new Set<string>();
  for (const entry of timeline) {
    if (entry.kind === "assistant" && !entry.streaming) {
      completedKeys.add(entry.memberKey);
    } else if (entry.kind === "user") {
      for (const delivery of entry.deliveries) {
        if (delivery.status === "completed") completedKeys.add(delivery.memberKey);
      }
    }
  }

  let runningCount = 0;
  let approvalCount = 0;
  let inputCount = 0;
  let completedCount = 0;
  let idleCount = 0;
  let stalledCount = 0;
  let earliestMs = Number.POSITIVE_INFINITY;
  let activeTimer: OfficeTelemetry["activeTimer"] = null;

  for (const info of members) {
    const status = statusByKey.get(info.member.key) ?? "idle";
    if (status === "working" || status === "stalled") {
      runningCount += 1;
      if (status === "stalled") stalledCount += 1;
      if (info.activeSince) {
        const startedMs = Date.parse(info.activeSince);
        if (Number.isFinite(startedMs) && startedMs < earliestMs) {
          earliestMs = startedMs;
          activeTimer = {
            environmentId: info.member.ref.environmentId,
            activeSince: info.activeSince,
          };
        }
      }
    } else if (status === "approval") {
      approvalCount += 1;
    } else if (status === "input") {
      inputCount += 1;
    } else if (status === "idle" || status === "waiting") {
      if (completedKeys.has(info.member.key)) {
        completedCount += 1;
      } else {
        idleCount += 1;
      }
    }
  }

  return {
    runningCount,
    approvalCount,
    inputCount,
    completedCount,
    idleCount,
    stalledCount,
    activeTimer,
  };
}

export function deriveOfficeWallDigest(
  activeRelayMessage: RoomUserMessage | null,
  timeline: readonly RoomTimelineMessage[],
  raceRounds: readonly RoomRaceRound[],
): OfficeWallDigest {
  const activeRelay = activeRelayMessage?.relay;
  if (activeRelay?.status === "running") {
    const currentStep = activeRelay.steps[activeRelay.currentStepIndex];
    const previousStep =
      activeRelay.currentStepIndex > 0 ? activeRelay.steps[activeRelay.currentStepIndex - 1] : null;
    if (currentStep) {
      return {
        kind: "active_relay",
        stepNumber: activeRelay.currentStepIndex + 1,
        totalSteps: activeRelay.steps.length,
        fromAlias: previousStep?.alias ?? currentStep.alias,
        toAlias: currentStep.alias,
      };
    }
  }

  let latestRelayMessage: RoomUserMessage | null = null;
  let latestRelayIndex = -1;
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    const entry = timeline[index];
    if (entry?.kind === "user" && entry.relay) {
      latestRelayMessage = entry;
      latestRelayIndex = index;
      break;
    }
  }

  const latestRace = raceRounds.at(-1) ?? null;
  const latestRaceIndex = latestRace
    ? timeline.findIndex((entry) => entry.kind === "user" && entry.id === latestRace.userMessageId)
    : -1;

  if (latestRace && latestRaceIndex >= latestRelayIndex) {
    const completedCount = latestRace.members.filter(
      (member) => member.status === "completed" || member.assistantMessages.length > 0,
    ).length;
    const winner = latestRace.winnerMemberKey
      ? (latestRace.members.find((member) => member.memberKey === latestRace.winnerMemberKey)
          ?.alias ?? null)
      : null;
    return {
      kind: "recent_race",
      completedCount,
      totalCount: latestRace.members.length,
      winnerAlias: winner,
    };
  }

  if (latestRelayMessage?.relay && latestRelayMessage.relay.status !== "running") {
    const chain = latestRelayMessage.relay.steps.map((step) => `@${step.alias}`).join(" → ");
    return {
      kind: "recent_relay",
      status: latestRelayMessage.relay.status,
      chainLabel: chain,
    };
  }

  return null;
}

export function deriveOfficeLatestSummaries(
  timeline: readonly RoomTimelineMessage[],
): ReadonlyMap<string, string> {
  const summaries = new Map<string, string>();
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    const entry = timeline[index];
    if (entry?.kind !== "assistant" || summaries.has(entry.memberKey)) continue;
    const singleLine = entry.text.replace(/\s+/g, " ").trim();
    if (!singleLine) continue;
    summaries.set(
      entry.memberKey,
      singleLine.length > 84 ? `${singleLine.slice(0, 81)}…` : singleLine,
    );
  }
  return summaries;
}
