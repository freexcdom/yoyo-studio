import { useAtomValue } from "@effect/atom-react";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { DateTime } from "effect";
import { Atom } from "effect/reactivity";
import { useEffect, useState, useSyncExternalStore } from "react";
import { environmentCatalog } from "~/connection/catalog";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import type { DeliveryStatus, RoomMemberLiveInfo, RoomTimelineMessage } from "~/state/rooms/types";
import { environmentShell } from "~/state/shell";
import { environmentThreadDetails } from "~/state/threads";
import {
  derivePelicanGenes,
  PELICAN_CUE_META,
  type PelicanActionCue,
  type PelicanRestingPose,
} from "./pelicanGenes";

const TOOL_MERGE_MS = 700;
const ANIMATION_END_GRACE_MS = 100;
const POKE_STREAK_RESET_MS = 4200;

type Cue = Exclude<PelicanActionCue, "idle" | "offline">;
type TurnItemCue = Exclude<Cue, "winner" | "accent_cycle" | "poke1" | "poke3" | "poke5">;
type Phase = RoomMemberLiveInfo["phase"];
export type PelicanCueSurface = "desk" | "timeline" | "race" | "editor" | "office";
type MemberCue = {
  readonly memberKey: string;
  readonly cue: Cue;
  readonly surface?: PelicanCueSurface;
};

export type ActivePelicanCue = MemberCue & { readonly nonce: number };
export interface RoomPelicanPresentation {
  readonly atlasId: string;
  readonly activeCue: ActivePelicanCue | null;
  readonly restingPoses: ReadonlyMap<string, PelicanRestingPose>;
  readonly onCueEnd: (nonce: number) => void;
}

export function pelicanAvatarCueProps(memberKey: string, presentation: RoomPelicanPresentation) {
  const { activeCue, atlasId, onCueEnd, restingPoses } = presentation;
  return {
    atlasId,
    restingPose: restingPoses.get(memberKey) ?? "none",
    ...(activeCue?.memberKey === memberKey
      ? {
          cue: activeCue.cue,
          cueNonce: activeCue.nonce,
          onCueEnd: () => onCueEnd(activeCue.nonce),
        }
      : {}),
  } as const;
}

type CueItem = Pick<OrchestrationV2TurnItem, "type" | "status" | "toolSurface"> & {
  readonly streaming?: boolean;
  readonly exitCode?: number | undefined;
  readonly outputIndicatesFailure?: boolean | undefined;
};

export function turnItemPelicanCue(item: CueItem): TurnItemCue | null {
  if (
    item.type === "error" ||
    (item.type === "command_execution" &&
      (item.outputIndicatesFailure || (item.exitCode ?? 0) !== 0))
  ) {
    return "error";
  }
  if (item.toolSurface === "browser") return "web_search";
  switch (item.type) {
    case "file_search":
    case "web_search":
    case "file_change":
    case "command_execution":
    case "reasoning":
    case "compaction":
      return item.type;
    case "proposed_plan":
    case "todo_list":
      return "reasoning";
    case "subagent":
      return item.status === "running" ? "subagent" : null;
    case "assistant_message":
      return item.streaming ? "streaming" : null;
    default:
      return null;
  }
}

interface ThreadSignals {
  readonly live: boolean;
  readonly generation: number;
  readonly projection: ThreadStructure | null;
}

const roomThreadsAtom = Atom.family((keys: string) => {
  const refs = (JSON.parse(keys) as string[]).map(parseThreadKey);
  return Atom.make((get) =>
    refs.map((ref): ThreadSignals => {
      const status = get(environmentThreadDetails.statusAtom(ref));
      const shellStatus = get(environmentShell.statusAtom(ref.environmentId));
      return {
        live: status === "live" && shellStatus === "live",
        generation: get(environmentCatalog.sessionGenerationAtom(ref.environmentId)),
        projection: get(environmentThreadDetails.quietThreadAtom(ref))?.projection ?? null,
      };
    }),
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel("web:room-pelican-signals"));
});

interface ObservedItem {
  readonly id: string;
  readonly ordinal: number;
  readonly cue: TurnItemCue | null;
}

interface ObservedMember {
  readonly live: boolean;
  readonly generation: number;
  readonly phase: Phase;
  readonly items: readonly ObservedItem[];
  readonly latestOrdinal: number;
  readonly latestActivityAtMs?: number | null;
}

interface ObservedDelivery {
  readonly memberKey: string;
  readonly status: DeliveryStatus;
}

interface RoomSignals {
  readonly members: ReadonlyMap<string, ObservedMember>;
  readonly deliveries: ReadonlyMap<string, ObservedDelivery>;
  readonly runningSteps: ReadonlyMap<string, string>;
}

function observeMember(phase: Phase, thread: ThreadSignals | undefined): ObservedMember {
  const projection = thread?.projection;
  const latestRun = projection?.runs.at(-1);
  const run =
    projection?.runs.findLast(
      ({ status }) =>
        status === "preparing" ||
        status === "starting" ||
        status === "running" ||
        status === "waiting",
    ) ?? latestRun;
  const items: ObservedItem[] = [];
  const turnItems = projection?.turnItems ?? [];
  let reachedRun = false;
  for (let index = turnItems.length - 1; index >= 0; index--) {
    const item = turnItems[index]!;
    if (run && item.runId !== run.id && item.runId !== null) {
      if (reachedRun) break;
      continue;
    }
    if (item.runId === run?.id) reachedRun = true;
    items.push({ id: item.id, ordinal: item.ordinal, cue: turnItemPelicanCue(item) });
  }

  if (phase !== "offline" && phase !== "archived") {
    const pending = projection?.runtimeRequests.filter(({ status }) => status === "pending");
    if (
      pending?.some(
        ({ kind }) =>
          kind !== "user_input" && kind !== "auth_refresh" && kind !== "dynamic_tool_call",
      )
    )
      phase = "approval";
    else if (pending?.some(({ kind }) => kind === "user_input") && phase !== "approval") {
      phase = "input";
    }
  }
  const lastItem = turnItems.at(-1);
  let latestActivityAtMs: number | null = null;
  if (run?.startedAt) {
    latestActivityAtMs = DateTime.toEpochMillis(run.startedAt);
  }
  if (lastItem && "updatedAt" in lastItem && lastItem.updatedAt) {
    const updatedMs = DateTime.toEpochMillis(lastItem.updatedAt);
    latestActivityAtMs =
      latestActivityAtMs === null ? updatedMs : Math.max(latestActivityAtMs, updatedMs);
  }
  return {
    phase,
    live: thread?.live ?? false,
    generation: thread?.generation ?? 0,
    items,
    latestOrdinal: lastItem?.ordinal ?? -1,
    latestActivityAtMs,
  };
}

function observeRoom(
  members: readonly RoomMemberLiveInfo[],
  threads: readonly ThreadSignals[],
  timeline: readonly RoomTimelineMessage[],
): RoomSignals {
  const observedMembers = new Map<string, ObservedMember>();
  const byMember = new Map<string, ThreadSignals>();
  for (const [index, info] of members.entries()) {
    const thread = threads[index];
    if (thread) byMember.set(info.member.key, thread);
    observedMembers.set(info.member.key, observeMember(info.phase, thread));
  }

  const deliveries = new Map<string, ObservedDelivery>();
  const runningSteps = new Map<string, string>();
  for (const message of timeline) {
    if (message.kind !== "user") continue;
    for (const delivery of message.deliveries) {
      let status = delivery.status;
      if (status === "queued" || status === "running" || status === "waiting") {
        // Reconciliation writes the timeline after the projection is published.
        const run = byMember
          .get(delivery.memberKey)
          ?.projection?.runs.findLast(({ userMessageId }) => userMessageId === delivery.messageId);
        if (run) {
          switch (run.status) {
            case "preparing":
            case "starting":
              status = "running";
              break;
            case "queued":
            case "running":
            case "waiting":
            case "completed":
              status = run.status;
              break;
            default:
              status = "failed";
          }
        }
      }
      deliveries.set(delivery.commandId, { memberKey: delivery.memberKey, status });
    }
    const relay = message.relay;
    const step = relay?.steps[relay.currentStepIndex];
    if (relay?.status === "running" && step?.status === "running") {
      runningSteps.set(`${message.id}:${relay.currentStepIndex}`, step.memberKey);
    }
  }
  return { members: observedMembers, deliveries, runningSteps };
}

function phasePose(phase: Phase): PelicanRestingPose {
  if (phase === "offline" || phase === "archived") return "offline";
  if (phase === "approval" || phase === "input") return phase;
  return "none";
}

export function restingPosesForRoom(signals: RoomSignals): ReadonlyMap<string, PelicanRestingPose> {
  const poses = new Map<string, PelicanRestingPose>();
  const latestDeliveries = new Map<string, DeliveryStatus>();
  for (const { memberKey, status } of signals.deliveries.values()) {
    latestDeliveries.set(memberKey, status);
  }
  for (const [key, member] of signals.members) {
    const phase = phasePose(member.phase);
    const latest = member.items.find(({ cue }) => cue !== null)?.cue;
    const delivery = latestDeliveries.get(key);
    if (phase !== "none") poses.set(key, phase);
    else if (latest === "error" || delivery === "failed") poses.set(key, "error");
    else if (member.phase === "running" || member.phase === "waiting") {
      poses.set(key, latest ?? "reasoning");
    } else if (delivery === "running") poses.set(key, "relay");
  }
  return poses;
}

function hasLiveBaseline(previous: ObservedMember | undefined, member: ObservedMember | undefined) {
  return (
    previous?.live === true &&
    member?.live === true &&
    previous.generation === member.generation &&
    phasePose(previous.phase) !== "offline" &&
    phasePose(member.phase) !== "offline"
  );
}

function newRoomCues(previous: RoomSignals, next: RoomSignals): MemberCue[] {
  const cues: MemberCue[] = [];
  for (const [memberKey, member] of next.members) {
    const before = previous.members.get(memberKey);
    if (!before || !hasLiveBaseline(before, member)) continue;
    const pose = phasePose(member.phase);
    if (before.phase !== member.phase && (pose === "approval" || pose === "input")) {
      cues.push({ memberKey, cue: pose });
    }
    const beforeItems = new Map(before.items.map((item) => [item.id, item.cue]));
    for (const item of member.items) {
      if (
        item.cue &&
        (beforeItems.has(item.id)
          ? beforeItems.get(item.id) !== item.cue
          : item.ordinal > before.latestOrdinal)
      ) {
        cues.push({ memberKey, cue: item.cue });
      }
    }
  }
  for (const [commandId, { memberKey, status }] of next.deliveries) {
    if (!hasLiveBaseline(previous.members.get(memberKey), next.members.get(memberKey))) continue;
    const before = previous.deliveries.get(commandId)?.status;
    if (status === "failed" && before !== status) cues.push({ memberKey, cue: "error" });
    else if (status === "running" && before === "queued") cues.push({ memberKey, cue: "relay" });
  }
  for (const [stepId, memberKey] of next.runningSteps) {
    if (
      !previous.runningSteps.has(stepId) &&
      hasLiveBaseline(previous.members.get(memberKey), next.members.get(memberKey))
    ) {
      cues.push({ memberKey, cue: "relay" });
    }
  }
  return cues;
}

export function createRoomPelicanCueStore() {
  const listeners = new Set<() => void>();
  const toolChanges = new Map<string, number>();
  const pokeStreaks = new Map<string, { count: number; lastAt: number }>();
  let roomId: string | null = null;
  let previous: RoomSignals | null = null;
  let nonce = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: (ActivePelicanCue & { readonly roomId: string | null }) | null = null;

  function setActive(next: typeof active) {
    if (active === next) return;
    clearTimeout(timer);
    active = next;
    for (const listener of listeners) listener();
  }

  function finish(endingNonce: number) {
    if (active?.nonce === endingNonce) setActive(null);
  }

  function play(cue: MemberCue) {
    const next = { ...cue, roomId, nonce: ++nonce };
    const duration = PELICAN_CUE_META[cue.cue].durationMs;
    setActive(next);
    timer = setTimeout(
      () => finish(next.nonce),
      Math.ceil(duration * Math.max(1, derivePelicanGenes(cue.memberKey).tempoScale)) +
        ANIMATION_END_GRACE_MS,
    );
  }

  function syncRoom(nextRoomId: string | null) {
    if (roomId === nextRoomId) return;
    reset();
    roomId = nextRoomId;
  }

  function reset() {
    setActive(null);
    previous = null;
    toolChanges.clear();
    pokeStreaks.clear();
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => active,
    update(nextRoomId: string | null, next: RoomSignals, reducedMotion: boolean, editing = false) {
      syncRoom(nextRoomId);
      const before = previous;
      previous = next;
      if (reducedMotion || (active && editing !== (active.cue === "accent_cycle"))) {
        setActive(null);
      }
      if (!before || reducedMotion || editing) return;
      if (
        active &&
        active.cue !== "winner" &&
        active.cue !== "accent_cycle" &&
        active.cue !== "poke1" &&
        active.cue !== "poke3" &&
        active.cue !== "poke5" &&
        active.surface === undefined &&
        !hasLiveBaseline(before.members.get(active.memberKey), next.members.get(active.memberKey))
      ) {
        setActive(null);
      }

      let best: MemberCue | undefined;
      const now = performance.now();
      const toolsThisUpdate = new Set<string>();
      for (const candidate of newRoomCues(before, next)) {
        const priority = PELICAN_CUE_META[candidate.cue].priority;
        if (priority === 2 && candidate.cue !== "streaming") {
          if (toolsThisUpdate.has(candidate.memberKey)) continue;
          toolsThisUpdate.add(candidate.memberKey);
          const last = toolChanges.get(candidate.memberKey);
          toolChanges.set(candidate.memberKey, now);
          if (last !== undefined && now - last < TOOL_MERGE_MS) continue;
        }
        if (!best || priority < PELICAN_CUE_META[best.cue].priority) best = candidate;
      }
      if (
        best &&
        (!active || PELICAN_CUE_META[best.cue].priority < PELICAN_CUE_META[active.cue].priority)
      ) {
        play(best);
      }
    },
    interact(
      nextRoomId: string | null,
      memberKey: string,
      cue: "winner" | "accent_cycle" | "relay" | "poke1" | "poke3" | "poke5",
      surface?: PelicanCueSurface,
    ) {
      syncRoom(nextRoomId);
      if (!active || PELICAN_CUE_META[cue].priority <= PELICAN_CUE_META[active.cue].priority) {
        play(surface ? { memberKey, cue, surface } : { memberKey, cue });
      }
    },
    poke(nextRoomId: string | null, memberKey: string, surface?: PelicanCueSurface) {
      syncRoom(nextRoomId);
      const now = performance.now();
      const prev = pokeStreaks.get(memberKey);
      const count =
        prev && now - prev.lastAt <= POKE_STREAK_RESET_MS
          ? prev.count >= 5
            ? 1
            : prev.count + 1
          : 1;
      pokeStreaks.set(memberKey, { count, lastAt: now });
      const cue = count === 5 ? "poke5" : count === 3 ? "poke3" : "poke1";
      if (!active || PELICAN_CUE_META[cue].priority <= PELICAN_CUE_META[active.cue].priority) {
        play(surface ? { memberKey, cue, surface } : { memberKey, cue });
      }
    },
    finish,
    reset,
  };
}

export function useRoomPelicanCues(
  roomId: string | null,
  members: readonly RoomMemberLiveInfo[],
  timeline: readonly RoomTimelineMessage[],
  editing: boolean,
) {
  const threads = useAtomValue(
    roomThreadsAtom(JSON.stringify(members.map(({ member }) => threadKey(member.ref)))),
  );
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const [store] = useState(createRoomPelicanCueStore);
  const active = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const signals = observeRoom(members, threads, timeline);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- feeds committed room and thread snapshots to the animation scheduler
  useEffect(
    () => store.update(roomId, signals, reducedMotion, editing),
    [store, roomId, signals, reducedMotion, editing],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the animation deadline and drops its baseline on unmount
  useEffect(() => store.reset, [store]);

  const latestActivityAtByMember = new Map<string, number>();
  for (const [key, member] of signals.members) {
    if (member.latestActivityAtMs != null) {
      latestActivityAtByMember.set(key, member.latestActivityAtMs);
    }
  }

  return {
    activeCue: !reducedMotion && active?.roomId === roomId ? active : null,
    restingPoses: restingPosesForRoom(signals),
    latestActivityAtByMember,
    onCueEnd: store.finish,
    triggerWinner: (memberKey: string) => {
      if (!reducedMotion) store.interact(roomId, memberKey, "winner", "race");
    },
    triggerAccentCycle: (memberKey: string) => {
      if (!reducedMotion) store.interact(roomId, memberKey, "accent_cycle", "editor");
    },
    triggerSummon: (memberKey: string, surface?: PelicanCueSurface) => {
      if (!reducedMotion) store.interact(roomId, memberKey, "relay", surface);
    },
    triggerPoke: (memberKey: string, surface?: PelicanCueSurface) => {
      if (!reducedMotion) store.poke(roomId, memberKey, surface);
    },
  };
}
