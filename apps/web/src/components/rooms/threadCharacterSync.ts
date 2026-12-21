import type { SidebarRoomCharacterHint } from "~/components/sidebar/SidebarThreadRow";
import type { ThreadCharacterOverridesMap } from "~/state/rooms/characterOverrides";
import type {
  ChatRoom,
  RoomMember,
  RoomMemberAccent,
  RoomMemberLiveInfo,
} from "~/state/rooms/types";
import {
  assignUniqueCharacterVisuals,
  buildCharacterVisual,
  buildOverflowCharacterVisual,
  canUseBossPelican,
  getOrderedTeammateCandidates,
  hasKeywordCharacterMatch,
  isCharacterId,
  isSafeCustomAvatarDataUrl,
  OVERFLOW_VARIANT_CYCLE,
  resolveCharacterIdentity,
  TEAMMATE_SPECIES_COUNT,
  type CharacterAssignmentMemberInput,
  type CharacterId,
  type ResolvedCharacterVisual,
} from "./characterIdentity";

export interface SidebarThreadCharacterInput {
  readonly key: string;
  readonly title: string;
  readonly projectKey: string | null;
}

interface AllRoomsCharacterResolution {
  readonly byRoomId: ReadonlyMap<string, ReadonlyMap<string, ResolvedCharacterVisual>>;
  readonly sidebarHints: ReadonlyMap<string, SidebarRoomCharacterHint>;
}

/**
 * Computes deduplicated 2.5D character visuals for all members of a single room.
 */
export function resolveRoomMemberVisuals(
  members: readonly RoomMember[],
  defaultOwnerKey: string | null,
  overrides?: ThreadCharacterOverridesMap,
  titleByKey?: ReadonlyMap<string, string>,
): ReadonlyMap<string, ResolvedCharacterVisual> {
  const inputs: CharacterAssignmentMemberInput[] = members.map((member) => ({
    memberKey: member.key,
    alias: member.alias,
    title: titleByKey?.get(member.key) ?? member.fallbackTitle,
    isRoomLeader: member.key === defaultOwnerKey,
    accent: member.accent,
  }));
  return assignUniqueCharacterVisuals(inputs, overrides);
}

export function resolveLiveRoomMemberVisuals(
  members: readonly RoomMemberLiveInfo[],
  defaultOwnerKey: string | null,
  overrides?: ThreadCharacterOverridesMap,
): ReadonlyMap<string, ResolvedCharacterVisual> {
  const inputs: CharacterAssignmentMemberInput[] = members.map((info) => ({
    memberKey: info.member.key,
    alias: info.member.alias,
    title: info.title || info.member.fallbackTitle,
    isRoomLeader: info.member.key === defaultOwnerKey,
    accent: info.member.accent,
  }));
  return assignUniqueCharacterVisuals(inputs, overrides);
}

interface AutoRoomThreadSpec {
  readonly key: string;
  readonly alias?: string | undefined;
  readonly title: string;
  readonly accent?: RoomMemberAccent | undefined;
  readonly projectKey: string | null;
  readonly roomIds: readonly string[];
  readonly isKeyword: boolean;
  readonly order: number;
}

/**
 * Resolves unified character visuals across every room and non-room sidebar project cohort
 * in O(N) time without building quadratic project graphs. Locks manual overrides globally first,
 * assigns room members via global augmenting-path resolution, then resolves non-room cohorts.
 */
export function resolveAllRoomVisuals(input: {
  readonly rooms: readonly ChatRoom[];
  readonly threads: readonly SidebarThreadCharacterInput[];
  readonly overrides: ThreadCharacterOverridesMap;
}): AllRoomsCharacterResolution {
  const titleByKey = new Map<string, string>();
  const projectKeyByThreadKey = new Map<string, string | null>();
  for (const thread of input.threads) {
    titleByKey.set(thread.key, thread.title);
    projectKeyByThreadKey.set(thread.key, thread.projectKey);
  }

  const leaderThreadKeys = new Set<string>();
  const roomIdsByThreadKey = new Map<string, string[]>();
  const nonLeaderRoomIdsByThreadKey = new Map<string, string[]>();
  const memberSampleByKey = new Map<
    string,
    { readonly alias: string; readonly accent: RoomMemberAccent; readonly fallbackTitle: string }
  >();
  const nonLeaderRoomMemberKeys = new Set<string>();

  for (const room of input.rooms) {
    if (room.defaultOwnerKey) {
      leaderThreadKeys.add(room.defaultOwnerKey);
    }
    for (const member of room.members) {
      let roomIds = roomIdsByThreadKey.get(member.key);
      if (!roomIds) {
        roomIds = [];
        roomIdsByThreadKey.set(member.key, roomIds);
      }
      if (!roomIds.includes(room.id)) {
        roomIds.push(room.id);
      }
      if (!memberSampleByKey.has(member.key)) {
        memberSampleByKey.set(member.key, {
          alias: member.alias,
          accent: member.accent,
          fallbackTitle: member.fallbackTitle,
        });
      }
      if (member.key !== room.defaultOwnerKey) {
        nonLeaderRoomMemberKeys.add(member.key);
        let nonLeaderRoomIds = nonLeaderRoomIdsByThreadKey.get(member.key);
        if (!nonLeaderRoomIds) {
          nonLeaderRoomIds = [];
          nonLeaderRoomIdsByThreadKey.set(member.key, nonLeaderRoomIds);
        }
        if (!nonLeaderRoomIds.includes(room.id)) {
          nonLeaderRoomIds.push(room.id);
        }
      }
    }
  }

  // O(1) cohort occupancy counters (15 species max per project/room) + O(1) auto-blocker index.
  const projectSpeciesCounts = new Map<string, Map<CharacterId, number>>();
  const roomSpeciesCounts = new Map<string, Map<CharacterId, number>>();
  const projectFixedCounts = new Map<string, Map<CharacterId, number>>();
  const roomFixedCounts = new Map<string, Map<CharacterId, number>>();
  const projectAutoHolders = new Map<string, Map<CharacterId, Set<string>>>();
  const roomAutoHolders = new Map<string, Map<CharacterId, Set<string>>>();
  const projectVariantCounts = new Map<string, Map<string, number>>();
  const roomVariantCounts = new Map<string, Map<string, number>>();

  const makeVariantKey = (
    species: CharacterId,
    mirrorX: boolean,
    hueRotateDeg: number,
    accent: RoomMemberAccent,
  ): string => `${species}:${mirrorX}:${hueRotateDeg}:${accent}`;

  const adjustCounter = <K extends string>(
    outer: Map<string, Map<K, number>>,
    cohortKey: string,
    key: K,
    delta: number,
  ) => {
    let inner = outer.get(cohortKey);
    if (!inner) {
      if (delta <= 0) return;
      inner = new Map<K, number>();
      outer.set(cohortKey, inner);
    }
    const next = (inner.get(key) ?? 0) + delta;
    if (next > 0) inner.set(key, next);
    else inner.delete(key);
  };

  const adjustHolder = (
    outer: Map<string, Map<CharacterId, Set<string>>>,
    cohortKey: string,
    species: CharacterId,
    threadKey: string,
    add: boolean,
  ) => {
    let inner = outer.get(cohortKey);
    if (!inner) {
      if (!add) return;
      inner = new Map<CharacterId, Set<string>>();
      outer.set(cohortKey, inner);
    }
    let set = inner.get(species);
    if (!set) {
      if (!add) return;
      set = new Set<string>();
      inner.set(species, set);
    }
    if (add) set.add(threadKey);
    else set.delete(threadKey);
  };

  const canonicalVisualByThreadKey = new Map<string, ResolvedCharacterVisual>();
  const autoRoomSpecByKey = new Map<string, AutoRoomThreadSpec>();

  const registerPlacement = (
    threadKey: string,
    visual: ResolvedCharacterVisual,
    projectKey: string | null,
    roomIds: readonly string[],
    isAutoMutable: boolean,
  ) => {
    canonicalVisualByThreadKey.set(threadKey, visual);
    if (visual.characterId === "boss-pelican" || visual.customAvatarDataUrl !== undefined) return;
    const variantKey = makeVariantKey(
      visual.characterId,
      visual.mirrorX,
      visual.hueRotateDeg,
      visual.accent,
    );
    if (projectKey) {
      adjustCounter(projectSpeciesCounts, projectKey, visual.characterId, 1);
      adjustCounter(projectVariantCounts, projectKey, variantKey, 1);
      if (isAutoMutable) {
        adjustHolder(projectAutoHolders, projectKey, visual.characterId, threadKey, true);
      } else {
        adjustCounter(projectFixedCounts, projectKey, visual.characterId, 1);
      }
    }
    for (const roomId of roomIds) {
      adjustCounter(roomSpeciesCounts, roomId, visual.characterId, 1);
      adjustCounter(roomVariantCounts, roomId, variantKey, 1);
      if (isAutoMutable) {
        adjustHolder(roomAutoHolders, roomId, visual.characterId, threadKey, true);
      } else {
        adjustCounter(roomFixedCounts, roomId, visual.characterId, 1);
      }
    }
  };

  const unregisterAutoPlacement = (spec: AutoRoomThreadSpec): CharacterId | null => {
    const existing = canonicalVisualByThreadKey.get(spec.key);
    if (!existing) return null;
    canonicalVisualByThreadKey.delete(spec.key);
    if (existing.characterId !== "boss-pelican" && existing.customAvatarDataUrl === undefined) {
      const variantKey = makeVariantKey(
        existing.characterId,
        existing.mirrorX,
        existing.hueRotateDeg,
        existing.accent,
      );
      if (spec.projectKey) {
        adjustCounter(projectSpeciesCounts, spec.projectKey, existing.characterId, -1);
        adjustCounter(projectVariantCounts, spec.projectKey, variantKey, -1);
        adjustHolder(projectAutoHolders, spec.projectKey, existing.characterId, spec.key, false);
      }
      for (const roomId of spec.roomIds) {
        adjustCounter(roomSpeciesCounts, roomId, existing.characterId, -1);
        adjustCounter(roomVariantCounts, roomId, variantKey, -1);
        adjustHolder(roomAutoHolders, roomId, existing.characterId, spec.key, false);
      }
    }
    return existing.characterId;
  };

  const isVariantUsedInCohort = (
    spec: AutoRoomThreadSpec,
    visual: ResolvedCharacterVisual,
  ): boolean => {
    const variantKey = makeVariantKey(
      visual.characterId,
      visual.mirrorX,
      visual.hueRotateDeg,
      visual.accent,
    );
    if (spec.projectKey && (projectVariantCounts.get(spec.projectKey)?.get(variantKey) ?? 0) > 0) {
      return true;
    }
    for (const roomId of spec.roomIds) {
      if ((roomVariantCounts.get(roomId)?.get(variantKey) ?? 0) > 0) return true;
    }
    return false;
  };

  const getCohortSpeciesCount = (spec: AutoRoomThreadSpec, species: CharacterId): number => {
    let maxCount = spec.projectKey
      ? (projectSpeciesCounts.get(spec.projectKey)?.get(species) ?? 0)
      : 0;
    for (const roomId of spec.roomIds) {
      const count = roomSpeciesCounts.get(roomId)?.get(species) ?? 0;
      if (count > maxCount) maxCount = count;
    }
    return maxCount;
  };

  const isSpeciesFreeFor = (spec: AutoRoomThreadSpec, species: CharacterId): boolean =>
    getCohortSpeciesCount(spec, species) === 0;

  const hasFixedBlocker = (spec: AutoRoomThreadSpec, species: CharacterId): boolean => {
    if (spec.projectKey && (projectFixedCounts.get(spec.projectKey)?.get(species) ?? 0) > 0) {
      return true;
    }
    for (const roomId of spec.roomIds) {
      if ((roomFixedCounts.get(roomId)?.get(species) ?? 0) > 0) return true;
    }
    return false;
  };

  const collectAutoBlockers = (spec: AutoRoomThreadSpec, species: CharacterId): Set<string> => {
    const blockers = new Set<string>();
    if (spec.projectKey) {
      const holders = projectAutoHolders.get(spec.projectKey)?.get(species);
      if (holders) {
        for (const key of holders) blockers.add(key);
      }
    }
    for (const roomId of spec.roomIds) {
      const holders = roomAutoHolders.get(roomId)?.get(species);
      if (holders) {
        for (const key of holders) blockers.add(key);
      }
    }
    return blockers;
  };

  // Pre-Pass 0: Lock ALL explicit manual overrides globally first so auto-assignment across
  // earlier/later rooms never collides with a user-chosen avatar in any shared room or project.
  // Check boss-pelican eligibility with isRoomLeader: false so a thread that is leader in Room A
  // does not leak boss-pelican into Room B where it is a regular non-leader member.
  const allKnownKeys = new Set<string>([...roomIdsByThreadKey.keys(), ...titleByKey.keys()]);
  for (const key of allKnownKeys) {
    const override = input.overrides[key];
    if (!override) continue;
    const sample = memberSampleByKey.get(key);
    const title = titleByKey.get(key) ?? sample?.fallbackTitle ?? "";
    const nonLeaderIdentityInput = {
      memberKey: key,
      alias: sample?.alias,
      title,
      isRoomLeader: false,
    };
    const safeCustomUrl = isSafeCustomAvatarDataUrl(override.customAvatarDataUrl)
      ? override.customAvatarDataUrl
      : undefined;
    const rawExplicitId = isCharacterId(override.characterId) ? override.characterId : undefined;
    const explicitCharacterId =
      rawExplicitId === "boss-pelican" && !canUseBossPelican(nonLeaderIdentityInput)
        ? undefined
        : rawExplicitId;

    const projectKey = projectKeyByThreadKey.get(key) ?? null;
    const roomIds = roomIdsByThreadKey.get(key) ?? [];

    if (safeCustomUrl !== undefined) {
      const fallbackId = explicitCharacterId ?? resolveCharacterIdentity(nonLeaderIdentityInput).id;
      registerPlacement(
        key,
        buildCharacterVisual({
          characterId: fallbackId,
          accent: override.accent ?? sample?.accent,
          customAvatarDataUrl: safeCustomUrl,
          isCustomOverride: true,
        }),
        projectKey,
        roomIds,
        false,
      );
      continue;
    }

    if (explicitCharacterId !== undefined) {
      registerPlacement(
        key,
        buildCharacterVisual({
          characterId: explicitCharacterId,
          accent: override.accent ?? sample?.accent,
          isCustomOverride: true,
        }),
        projectKey,
        roomIds,
        false,
      );
    }
  }

  // Pass 1: Collect all non-override room members and resolve them globally via two-pass
  // direct matching + augmenting-path recoloring so room ordering never causes premature overflow.
  const autoRoomSpecs: AutoRoomThreadSpec[] = [];
  let specOrder = 0;
  for (const key of nonLeaderRoomMemberKeys) {
    if (canonicalVisualByThreadKey.has(key)) continue;
    const sample = memberSampleByKey.get(key);
    const title = titleByKey.get(key) ?? sample?.fallbackTitle ?? "";
    const spec: AutoRoomThreadSpec = {
      key,
      alias: sample?.alias,
      title,
      accent: sample?.accent,
      projectKey: projectKeyByThreadKey.get(key) ?? null,
      roomIds: nonLeaderRoomIdsByThreadKey.get(key) ?? [],
      isKeyword: hasKeywordCharacterMatch({ memberKey: key, alias: sample?.alias, title }),
      order: specOrder,
    };
    specOrder += 1;
    autoRoomSpecs.push(spec);
    autoRoomSpecByKey.set(key, spec);
  }

  // Keyword-matched room members claim direct picks before hash-fallback members.
  const orderedAutoSpecs = autoRoomSpecs.toSorted(
    (a, b) => Number(b.isKeyword) - Number(a.isKeyword) || a.order - b.order,
  );

  const makeAutoBaseVisual = (
    spec: AutoRoomThreadSpec,
    species: CharacterId,
  ): ResolvedCharacterVisual => {
    const override = input.overrides[spec.key];
    return buildCharacterVisual({
      characterId: species,
      accent: override?.accent ?? spec.accent,
      isCustomOverride: override?.accent !== undefined,
    });
  };

  // Pass 1A: Direct match first without displacing keyword picks.
  const unmatchedForAugment: AutoRoomThreadSpec[] = [];
  for (const spec of orderedAutoSpecs) {
    const candidates = getOrderedTeammateCandidates({
      memberKey: spec.key,
      alias: spec.alias,
      title: spec.title,
    });
    let placed = false;
    for (const species of candidates) {
      if (isSpeciesFreeFor(spec, species)) {
        registerPlacement(
          spec.key,
          makeAutoBaseVisual(spec, species),
          spec.projectKey,
          spec.roomIds,
          true,
        );
        placed = true;
        break;
      }
    }
    if (!placed) {
      unmatchedForAugment.push(spec);
    }
  }

  // Pass 1B: Transactional multi-blocker augmenting-path recoloring.
  // O(1) pigeonhole check short-circuits saturated cohorts before entering search; nested
  // savepoint snapshots allow displacing multiple project/room blockers atomically.
  const hasSaturatedCohort = (spec: AutoRoomThreadSpec): boolean => {
    if (
      spec.projectKey &&
      (projectSpeciesCounts.get(spec.projectKey)?.size ?? 0) >= TEAMMATE_SPECIES_COUNT
    ) {
      return true;
    }
    for (const roomId of spec.roomIds) {
      if ((roomSpeciesCounts.get(roomId)?.size ?? 0) >= TEAMMATE_SPECIES_COUNT) {
        return true;
      }
    }
    return false;
  };

  const recordBeforeMutation = (
    snapshot: Map<string, CharacterId | null>,
    threadKey: string,
  ): void => {
    if (!snapshot.has(threadKey)) {
      snapshot.set(threadKey, canonicalVisualByThreadKey.get(threadKey)?.characterId ?? null);
    }
  };

  const rollbackSnapshot = (snapshot: Map<string, CharacterId | null>): void => {
    for (const key of snapshot.keys()) {
      const spec = autoRoomSpecByKey.get(key);
      if (spec && canonicalVisualByThreadKey.has(key)) {
        unregisterAutoPlacement(spec);
      }
    }
    for (const [key, prevSpecies] of snapshot.entries()) {
      if (prevSpecies === null) continue;
      const spec = autoRoomSpecByKey.get(key);
      if (spec) {
        registerPlacement(
          spec.key,
          makeAutoBaseVisual(spec, prevSpecies),
          spec.projectKey,
          spec.roomIds,
          true,
        );
      }
    }
  };

  const mergeSnapshotIntoParent = (
    childSnapshot: Map<string, CharacterId | null>,
    parentSnapshot: Map<string, CharacterId | null>,
  ): void => {
    for (const [key, prevSpecies] of childSnapshot.entries()) {
      if (!parentSnapshot.has(key)) {
        parentSnapshot.set(key, prevSpecies);
      }
    }
  };

  const tryPlaceSpec = (
    spec: AutoRoomThreadSpec,
    lockedThreads: ReadonlySet<string>,
    parentSnapshot: Map<string, CharacterId | null>,
    budget: { remaining: number },
  ): boolean => {
    if (budget.remaining <= 0) return false;
    budget.remaining -= 1;

    const candidates = getOrderedTeammateCandidates({
      memberKey: spec.key,
      alias: spec.alias,
      title: spec.title,
    });

    for (const species of candidates) {
      if (isSpeciesFreeFor(spec, species)) {
        recordBeforeMutation(parentSnapshot, spec.key);
        registerPlacement(
          spec.key,
          makeAutoBaseVisual(spec, species),
          spec.projectKey,
          spec.roomIds,
          true,
        );
        return true;
      }
    }

    // Try freeing a species by relocating all of its mutable auto-blockers while placing `spec`
    // immediately so only members sharing a cohort with `spec` see `species` as occupied.
    for (const species of candidates) {
      if (budget.remaining <= 0) break;
      if (hasFixedBlocker(spec, species)) continue;
      const blockerKeys = collectAutoBlockers(spec, species);
      if (blockerKeys.size === 0) continue;

      const blockerSpecs: AutoRoomThreadSpec[] = [];
      let canDisplaceAll = true;
      for (const blockerKey of blockerKeys) {
        if (lockedThreads.has(blockerKey)) {
          canDisplaceAll = false;
          break;
        }
        const blockerSpec = autoRoomSpecByKey.get(blockerKey);
        if (!blockerSpec) {
          canDisplaceAll = false;
          break;
        }
        blockerSpecs.push(blockerSpec);
      }
      if (!canDisplaceAll) continue;

      const attemptSnapshot = new Map<string, CharacterId | null>();
      for (const blockerSpec of blockerSpecs) {
        recordBeforeMutation(attemptSnapshot, blockerSpec.key);
        unregisterAutoPlacement(blockerSpec);
      }
      recordBeforeMutation(attemptSnapshot, spec.key);
      registerPlacement(
        spec.key,
        makeAutoBaseVisual(spec, species),
        spec.projectKey,
        spec.roomIds,
        true,
      );

      let allRelocated = true;
      for (let i = 0; i < blockerSpecs.length; i += 1) {
        const blockerSpec = blockerSpecs[i]!;
        const childLocked = new Set<string>(lockedThreads);
        childLocked.add(spec.key);
        for (let j = i; j < blockerSpecs.length; j += 1) {
          childLocked.add(blockerSpecs[j]!.key);
        }
        if (!tryPlaceSpec(blockerSpec, childLocked, attemptSnapshot, budget)) {
          allRelocated = false;
          break;
        }
      }

      if (allRelocated) {
        mergeSnapshotIntoParent(attemptSnapshot, parentSnapshot);
        return true;
      }

      rollbackSnapshot(attemptSnapshot);
    }

    return false;
  };

  const overflowSpecs: AutoRoomThreadSpec[] = [];
  for (const spec of unmatchedForAugment) {
    if (hasSaturatedCohort(spec)) {
      overflowSpecs.push(spec);
      continue;
    }
    const placed = tryPlaceSpec(
      spec,
      new Set<string>([spec.key]),
      new Map<string, CharacterId | null>(),
      { remaining: 400 },
    );
    if (!placed) {
      overflowSpecs.push(spec);
    }
  }

  // Pass 1C: Overflow (16th+ non-leader in a project or room) receives deterministic variant,
  // stepping copyIndex until the exact (species, mirrorX, hue, accent) tuple is free in all cohorts.
  for (const spec of overflowSpecs) {
    const candidates = getOrderedTeammateCandidates({
      memberKey: spec.key,
      alias: spec.alias,
      title: spec.title,
    });
    let chosen: CharacterId = candidates[0]!;
    let lowestCount = getCohortSpeciesCount(spec, chosen);
    for (let i = 1; i < candidates.length; i += 1) {
      const candidate = candidates[i]!;
      const count = getCohortSpeciesCount(spec, candidate);
      if (count < lowestCount) {
        chosen = candidate;
        lowestCount = count;
      }
    }
    const baseCopyIndex = Math.max(1, lowestCount);
    let visual = buildOverflowCharacterVisual({
      characterId: chosen,
      copyIndex: baseCopyIndex,
      memberAccent: spec.accent,
      overrideAccent: input.overrides[spec.key]?.accent,
    });
    for (let offset = 0; offset < OVERFLOW_VARIANT_CYCLE; offset += 1) {
      const candidate = buildOverflowCharacterVisual({
        characterId: chosen,
        copyIndex: baseCopyIndex + offset,
        memberAccent: spec.accent,
        overrideAccent: input.overrides[spec.key]?.accent,
      });
      if (!isVariantUsedInCohort(spec, candidate)) {
        visual = candidate;
        break;
      }
    }
    registerPlacement(spec.key, visual, spec.projectKey, spec.roomIds, false);
  }

  // Materialize per-room visual maps and Sidebar room hints from the unified canonical table.
  const byRoomId = new Map<string, ReadonlyMap<string, ResolvedCharacterVisual>>();
  const hints = new Map<string, SidebarRoomCharacterHint>();

  for (const room of input.rooms) {
    const visuals = new Map<string, ResolvedCharacterVisual>();
    for (const member of room.members) {
      const isLeaderHere = member.key === room.defaultOwnerKey;
      const override = input.overrides[member.key];
      const safeCustomUrl = isSafeCustomAvatarDataUrl(override?.customAvatarDataUrl)
        ? override.customAvatarDataUrl
        : undefined;
      const rawExplicitId = isCharacterId(override?.characterId) ? override.characterId : undefined;
      let visual: ResolvedCharacterVisual;

      if (
        isLeaderHere &&
        safeCustomUrl === undefined &&
        (rawExplicitId === undefined || rawExplicitId === "boss-pelican")
      ) {
        visual = buildCharacterVisual({
          characterId: "boss-pelican",
          accent: override?.accent ?? member.accent,
          isCustomOverride: rawExplicitId === "boss-pelican" || override?.accent !== undefined,
        });
      } else {
        visual =
          canonicalVisualByThreadKey.get(member.key) ??
          buildCharacterVisual({
            characterId: resolveCharacterIdentity({
              memberKey: member.key,
              alias: member.alias,
              title: titleByKey.get(member.key) ?? member.fallbackTitle,
              isRoomLeader: isLeaderHere,
            }).id,
            accent: override?.accent ?? member.accent,
          });
      }

      visuals.set(member.key, visual);

      const existingHint = hints.get(member.key);
      if (existingHint && (!isLeaderHere || existingHint.isRoomLeader)) {
        continue;
      }
      hints.set(member.key, {
        isRoomLeader: isLeaderHere,
        alias: member.alias,
        accent: visual.accent,
        characterId: visual.characterId,
        mirrorX: visual.mirrorX,
        hueRotateDeg: visual.hueRotateDeg,
        ...(visual.customAvatarDataUrl ? { customAvatarDataUrl: visual.customAvatarDataUrl } : {}),
      });
    }
    byRoomId.set(room.id, visuals);
  }

  // Pass 2: For threads not in any room, emit pre-locked manual overrides directly (avoiding
  // double-counting against projectSpeciesCounts), then deduplicate remaining auto threads in O(N).
  const nonRoomByProject = new Map<string, CharacterAssignmentMemberInput[]>();
  for (const thread of input.threads) {
    if (hints.has(thread.key)) continue;
    const preResolved = canonicalVisualByThreadKey.get(thread.key);
    if (preResolved) {
      hints.set(thread.key, {
        isRoomLeader: leaderThreadKeys.has(thread.key),
        accent: preResolved.accent,
        characterId: preResolved.characterId,
        mirrorX: preResolved.mirrorX,
        hueRotateDeg: preResolved.hueRotateDeg,
        ...(preResolved.customAvatarDataUrl
          ? { customAvatarDataUrl: preResolved.customAvatarDataUrl }
          : {}),
      });
      continue;
    }
    const cohortKey = thread.projectKey ?? "__unassigned__";
    const list = nonRoomByProject.get(cohortKey) ?? [];
    list.push({
      memberKey: thread.key,
      title: thread.title,
      isRoomLeader: leaderThreadKeys.has(thread.key),
    });
    nonRoomByProject.set(cohortKey, list);
  }

  for (const [cohortKey, cohort] of nonRoomByProject) {
    const projectCounts =
      cohortKey !== "__unassigned__" ? projectSpeciesCounts.get(cohortKey) : undefined;
    const projectVariants =
      cohortKey !== "__unassigned__" ? projectVariantCounts.get(cohortKey) : undefined;
    const visuals = assignUniqueCharacterVisuals(cohort, input.overrides, {
      getReservedTeammateCount: projectCounts
        ? (_memberKey, species) => projectCounts.get(species) ?? 0
        : undefined,
      isReservedVariantUsed: projectVariants
        ? (species, mirrorX, hueRotateDeg, accent) =>
            (projectVariants.get(makeVariantKey(species, mirrorX, hueRotateDeg, accent)) ?? 0) > 0
        : undefined,
    });
    for (const member of cohort) {
      const visual = visuals.get(member.memberKey);
      if (!visual) continue;
      hints.set(member.memberKey, {
        isRoomLeader: member.isRoomLeader,
        accent: visual.accent,
        characterId: visual.characterId,
        mirrorX: visual.mirrorX,
        hueRotateDeg: visual.hueRotateDeg,
        ...(visual.customAvatarDataUrl ? { customAvatarDataUrl: visual.customAvatarDataUrl } : {}),
      });
    }
  }

  return { byRoomId, sidebarHints: hints };
}

export function buildSidebarCharacterHints(input: {
  readonly rooms: readonly ChatRoom[];
  readonly threads: readonly SidebarThreadCharacterInput[];
  readonly overrides: ThreadCharacterOverridesMap;
}): ReadonlyMap<string, SidebarRoomCharacterHint> {
  return resolveAllRoomVisuals(input).sidebarHints;
}
