import characterAlpacaDataUrl from "~/assets/rooms/office/character-alpaca-data.png";
import characterBizFoxUrl from "~/assets/rooms/office/character-biz-fox.png";
import characterBossPelicanUrl from "~/assets/rooms/office/character-boss-pelican.png";
import characterCorgiGrowthUrl from "~/assets/rooms/office/character-corgi-growth.png";
import characterDesignCatUrl from "~/assets/rooms/office/character-design-cat.png";
import characterDevRaccoonUrl from "~/assets/rooms/office/character-dev-raccoon.png";
import characterGuruCapybaraUrl from "~/assets/rooms/office/character-guru-capybara.png";
import characterIntelCollieUrl from "~/assets/rooms/office/character-intel-collie.png";
import characterKoalaDocsUrl from "~/assets/rooms/office/character-koala-docs.png";
import characterOpsShibaUrl from "~/assets/rooms/office/character-ops-shiba.png";
import characterPandaArchUrl from "~/assets/rooms/office/character-panda-arch.png";
import characterPenguinSecUrl from "~/assets/rooms/office/character-penguin-sec.png";
import characterQaOwlUrl from "~/assets/rooms/office/character-qa-owl.png";
import characterRabbitFastUrl from "~/assets/rooms/office/character-rabbit-fast.png";
import characterRedpandaArtUrl from "~/assets/rooms/office/character-redpanda-art.png";
import characterSnowleopardOpsUrl from "~/assets/rooms/office/character-snowleopard-ops.png";
import type { RoomMemberAccent } from "~/state/rooms/types";
import { ROOM_MEMBER_ACCENTS } from "./accentStyles";

export type CharacterId =
  | "boss-pelican"
  | "qa-owl"
  | "design-cat"
  | "dev-raccoon"
  | "biz-fox"
  | "intel-collie"
  | "ops-shiba"
  | "guru-capybara"
  | "panda-arch"
  | "corgi-growth"
  | "redpanda-art"
  | "penguin-sec"
  | "koala-docs"
  | "alpaca-data"
  | "rabbit-fast"
  | "snowleopard-ops";

type TeammateCharacterId = Exclude<CharacterId, "boss-pelican">;

export interface CharacterIdentity {
  readonly id: CharacterId;
  readonly imageUrl: string;
  readonly accent: RoomMemberAccent;
  readonly outfitColor: string;
  readonly name: string;
}

export interface CharacterIdentityInput {
  readonly memberKey: string;
  readonly alias?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly isRoomLeader?: boolean | undefined;
}

export interface CharacterVisualOverride {
  readonly characterId?: CharacterId | undefined;
  readonly accent?: RoomMemberAccent | undefined;
  readonly customAvatarDataUrl?: string | undefined;
}

export interface CharacterAssignmentMemberInput extends CharacterIdentityInput {
  readonly accent?: RoomMemberAccent | undefined;
}

export interface ResolvedCharacterVisual {
  readonly characterId: CharacterId;
  readonly imageUrl: string;
  readonly accent: RoomMemberAccent;
  readonly outfitColor: string;
  readonly mirrorX: boolean;
  readonly hueRotateDeg: number;
  readonly customAvatarDataUrl?: string | undefined;
  readonly isCustomOverride: boolean;
}

const MAX_CUSTOM_AVATAR_DATA_URL_LENGTH = 64_000;
const SAFE_CUSTOM_AVATAR_DATA_URL_RE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

/**
 * Only allows raster base64 data URLs (PNG/JPEG/WebP) within a bounded size.
 * Rejects SVG (XSS vector) and external URLs (SSRF/tracking vector).
 */
export function isSafeCustomAvatarDataUrl(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_CUSTOM_AVATAR_DATA_URL_LENGTH &&
    SAFE_CUSTOM_AVATAR_DATA_URL_RE.test(value)
  );
}

export const CHARACTER_ACCENT_HEX: Readonly<Record<RoomMemberAccent, string>> = {
  blue: "#2563eb",
  emerald: "#10b981",
  violet: "#8b5cf6",
  amber: "#f59e0b",
  rose: "#f43f5e",
  cyan: "#06b6d4",
  indigo: "#6366f1",
  orange: "#f97316",
};

export const CHARACTER_IDENTITIES: readonly CharacterIdentity[] = [
  {
    id: "boss-pelican",
    imageUrl: characterBossPelicanUrl,
    accent: "blue",
    outfitColor: "#2563eb",
    name: "鹈鹕总控",
  },
  {
    id: "qa-owl",
    imageUrl: characterQaOwlUrl,
    accent: "rose",
    outfitColor: "#e11d48",
    name: "猫头鹰审核官",
  },
  {
    id: "design-cat",
    imageUrl: characterDesignCatUrl,
    accent: "violet",
    outfitColor: "#8b5cf6",
    name: "黑猫 UI 设计神",
  },
  {
    id: "dev-raccoon",
    imageUrl: characterDevRaccoonUrl,
    accent: "emerald",
    outfitColor: "#10b981",
    name: "浣熊核心研发",
  },
  {
    id: "biz-fox",
    imageUrl: characterBizFoxUrl,
    accent: "amber",
    outfitColor: "#f59e0b",
    name: "赤狐商业顾问",
  },
  {
    id: "intel-collie",
    imageUrl: characterIntelCollieUrl,
    accent: "orange",
    outfitColor: "#f97316",
    name: "边牧情报员",
  },
  {
    id: "ops-shiba",
    imageUrl: characterOpsShibaUrl,
    accent: "cyan",
    outfitColor: "#06b6d4",
    name: "柴犬运维",
  },
  {
    id: "guru-capybara",
    imageUrl: characterGuruCapybaraUrl,
    accent: "indigo",
    outfitColor: "#6366f1",
    name: "水豚禅师",
  },
  {
    id: "panda-arch",
    imageUrl: characterPandaArchUrl,
    accent: "indigo",
    outfitColor: "#4f46e5",
    name: "大熊猫架构师",
  },
  {
    id: "corgi-growth",
    imageUrl: characterCorgiGrowthUrl,
    accent: "amber",
    outfitColor: "#d97706",
    name: "柯基增长官",
  },
  {
    id: "redpanda-art",
    imageUrl: characterRedpandaArtUrl,
    accent: "orange",
    outfitColor: "#ea580c",
    name: "小熊猫创意师",
  },
  {
    id: "penguin-sec",
    imageUrl: characterPenguinSecUrl,
    accent: "cyan",
    outfitColor: "#0891b2",
    name: "帝企鹅安全官",
  },
  {
    id: "koala-docs",
    imageUrl: characterKoalaDocsUrl,
    accent: "emerald",
    outfitColor: "#059669",
    name: "考拉文档官",
  },
  {
    id: "alpaca-data",
    imageUrl: characterAlpacaDataUrl,
    accent: "violet",
    outfitColor: "#7c3aed",
    name: "羊驼数据官",
  },
  {
    id: "rabbit-fast",
    imageUrl: characterRabbitFastUrl,
    accent: "blue",
    outfitColor: "#0284c7",
    name: "白兔脚本官",
  },
  {
    id: "snowleopard-ops",
    imageUrl: characterSnowleopardOpsUrl,
    accent: "rose",
    outfitColor: "#be123c",
    name: "雪豹攻坚手",
  },
];

export const CHARACTER_BY_ID: Readonly<Record<CharacterId, CharacterIdentity>> = {
  "boss-pelican": CHARACTER_IDENTITIES[0]!,
  "qa-owl": CHARACTER_IDENTITIES[1]!,
  "design-cat": CHARACTER_IDENTITIES[2]!,
  "dev-raccoon": CHARACTER_IDENTITIES[3]!,
  "biz-fox": CHARACTER_IDENTITIES[4]!,
  "intel-collie": CHARACTER_IDENTITIES[5]!,
  "ops-shiba": CHARACTER_IDENTITIES[6]!,
  "guru-capybara": CHARACTER_IDENTITIES[7]!,
  "panda-arch": CHARACTER_IDENTITIES[8]!,
  "corgi-growth": CHARACTER_IDENTITIES[9]!,
  "redpanda-art": CHARACTER_IDENTITIES[10]!,
  "penguin-sec": CHARACTER_IDENTITIES[11]!,
  "koala-docs": CHARACTER_IDENTITIES[12]!,
  "alpaca-data": CHARACTER_IDENTITIES[13]!,
  "rabbit-fast": CHARACTER_IDENTITIES[14]!,
  "snowleopard-ops": CHARACTER_IDENTITIES[15]!,
};

const VALID_CHARACTER_IDS: ReadonlySet<string> = new Set(
  CHARACTER_IDENTITIES.map((entry) => entry.id),
);

export function isCharacterId(value: unknown): value is CharacterId {
  return typeof value === "string" && VALID_CHARACTER_IDS.has(value);
}

/** 15 non-leader species pool so Boss Pelican remains leader-exclusive. */
const TEAMMATE_CHARACTER_IDS: readonly TeammateCharacterId[] = [
  "qa-owl",
  "design-cat",
  "dev-raccoon",
  "biz-fox",
  "intel-collie",
  "ops-shiba",
  "guru-capybara",
  "panda-arch",
  "corgi-growth",
  "redpanda-art",
  "penguin-sec",
  "koala-docs",
  "alpaca-data",
  "rabbit-fast",
  "snowleopard-ops",
];

export const TEAMMATE_SPECIES_COUNT = TEAMMATE_CHARACTER_IDS.length;

const OVERFLOW_HUE_ROTATIONS: readonly number[] = [18, -22, 34, -36, 52, -48];

/** Exact lcm(6 hue rotations, 8 member accents) = 24 distinct overflow variants per species. */
export const OVERFLOW_VARIANT_CYCLE = 24;

const LEADER_PATTERN =
  /(?:项目经理|总控|统筹|指挥|主管|负责人|老板|队长|\bpm\b|\blead\b|\bboss\b)/i;

const ROLE_PATTERNS: readonly (readonly [TeammateCharacterId, RegExp])[] = [
  [
    "penguin-sec",
    /(?:安全|风控|合规|权限|防刷|漏洞|加密|\bsec(?:urity|ops)?\b|\bauth\b|\brisk\b|\bcompliance\b|\bpentest\b)/i,
  ],
  ["qa-owl", /(?:审核|质检|测试|验收|\bqa\b|\breview(?:er)?\b|\btest(?:er|ing)?\b)/i],
  [
    "snowleopard-ops",
    /(?:攻坚|排查|调试|特种|救火|排障|云原生|\bdebug(?:ger)?\b|\bhotfix\b|\btriage\b|\bincident\b|\bkubernetes\b|\bsre\b)/i,
  ],
  [
    "panda-arch",
    /(?:架构|后端|服务端|数据库|\barch(?:itect)?\b|\bbackend\b|\bserver\b|\bdatabase\b|\binfra\b)/i,
  ],
  [
    "redpanda-art",
    /(?:创意|内容|文案|动效|视频|剪辑|品牌|原画|插画|\bcreative\b|\bcontent\b|\bcopy(?:writing)?\b|\bmotion\b|\bvideo\b|\billustration\b)/i,
  ],
  ["design-cat", /(?:设计|美术|视觉|产品|\bui\b|\bux\b|\bdesign(?:er)?\b|\bproduct\b)/i],
  [
    "dev-raccoon",
    /(?:开发|研发|大拿|代码|前端|全栈|\bdev\b|\bengineer\b|\bcoder?\b|\bfrontend\b)/i,
  ],
  ["biz-fox", /(?:商业|顾问|战略|市场|变现|\bbiz\b|\bstrategy\b)/i],
  [
    "corgi-growth",
    /(?:增长|运营|推广|拉新|转化|营销|投放|\bgrowth\b|\bmarketing\b|\bseo\b|\bcampaign\b)/i,
  ],
  [
    "alpaca-data",
    /(?:数据|算法|评测|模型|指标|报表|\bdata\b|\balgo(?:rithm)?\b|\beval(?:s)?\b|\bmodel\b|\bmetrics?\b|\bml\b|\bsql\b|\bbi\b)/i,
  ],
  [
    "rabbit-fast",
    /(?:脚本|自动化|效率|爬虫|批处理|极速|原型|\bscript(?:s)?\b|\bautomation\b|\bcrawler\b|\bscrape\b|\bcron\b|\bhackathon\b)/i,
  ],
  ["koala-docs", /(?:文档|知识库|笔记|秘书|纪要|\bdocs?\b|\bwiki\b|\bnotes?\b|\bsecretary\b)/i],
  ["intel-collie", /(?:情报|调研|研究|探索|分析|竞品|\bintel\b|\bresearch(?:er)?\b)/i],
  ["ops-shiba", /(?:运维|发布|部署|保障|发版|\bops\b|\bdevops\b|\brelease\b|\bdeploy\b)/i],
  [
    "guru-capybara",
    /(?:禅|佛系|通用|助手|闲聊|问答|百科|答疑|\bgeneral\b|\bguru\b|\bzen\b|\bfaq\b|\bguide\b)/i,
  ],
];

function matchTextToCharacterId(raw: string | null | undefined): CharacterId | null {
  const text = raw?.trim();
  if (!text) return null;
  if (LEADER_PATTERN.test(text)) return "boss-pelican";
  for (const [id, pattern] of ROLE_PATTERNS) {
    if (pattern.test(text)) return id;
  }
  return null;
}

/** FNV-1a 32-bit hash for deterministic cross-surface species assignment. */
function hashMemberKey(memberKey: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < memberKey.length; i += 1) {
    hash ^= memberKey.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x7feb352d) >>> 0;
  hash ^= hash >>> 15;
  return hash >>> 0;
}

function resolveKeywordCharacterId(input: CharacterIdentityInput): CharacterId | null {
  if (input.isRoomLeader === true) return "boss-pelican";
  return matchTextToCharacterId(input.alias) ?? matchTextToCharacterId(input.title);
}

export function canUseBossPelican(input: CharacterIdentityInput): boolean {
  return input.isRoomLeader === true || resolveKeywordCharacterId(input) === "boss-pelican";
}

function hashFallbackTeammateId(memberKey: string): TeammateCharacterId {
  const normalizedKey = memberKey.trim() || "member-default";
  const index = hashMemberKey(normalizedKey) % TEAMMATE_CHARACTER_IDS.length;
  return TEAMMATE_CHARACTER_IDS[index]!;
}

/**
 * Resolves the unified 2.5D character identity shared across the 2.5D Virtual Office,
 * group chat surfaces, and left sidebar thread cards.
 */
export function resolveCharacterIdentity(input: CharacterIdentityInput): CharacterIdentity {
  const matched = resolveKeywordCharacterId(input);
  if (matched !== null) {
    return CHARACTER_BY_ID[matched];
  }
  return CHARACTER_BY_ID[hashFallbackTeammateId(input.memberKey)];
}

function pickOverflowAccent(baseAccent: RoomMemberAccent, copyIndex: number): RoomMemberAccent {
  const start = ROOM_MEMBER_ACCENTS.indexOf(baseAccent);
  const safeStart = start >= 0 ? start : 0;
  return ROOM_MEMBER_ACCENTS[(safeStart + copyIndex) % ROOM_MEMBER_ACCENTS.length] ?? baseAccent;
}

function makeVisual(params: {
  readonly characterId: CharacterId;
  readonly accent?: RoomMemberAccent | undefined;
  readonly mirrorX?: boolean;
  readonly hueRotateDeg?: number;
  readonly customAvatarDataUrl?: string | undefined;
  readonly isCustomOverride?: boolean;
}): ResolvedCharacterVisual {
  const identity = CHARACTER_BY_ID[params.characterId];
  const accent = params.accent ?? identity.accent;
  const outfitColor =
    params.accent !== undefined ? CHARACTER_ACCENT_HEX[params.accent] : identity.outfitColor;
  return {
    characterId: identity.id,
    imageUrl: identity.imageUrl,
    accent,
    outfitColor,
    mirrorX: params.mirrorX === true,
    hueRotateDeg: params.hueRotateDeg ?? 0,
    ...(params.customAvatarDataUrl ? { customAvatarDataUrl: params.customAvatarDataUrl } : {}),
    isCustomOverride: params.isCustomOverride === true,
  };
}

export function getOrderedTeammateCandidates(
  input: CharacterIdentityInput,
): readonly TeammateCharacterId[] {
  const matched = resolveKeywordCharacterId(input);
  const preferredTeammate: TeammateCharacterId =
    matched !== null && matched !== "boss-pelican"
      ? matched
      : hashFallbackTeammateId(input.memberKey);
  const startIndex =
    hashMemberKey(input.memberKey.trim() || "member-default") % TEAMMATE_CHARACTER_IDS.length;
  const ordered: TeammateCharacterId[] = [preferredTeammate];
  for (let step = 0; step < TEAMMATE_CHARACTER_IDS.length; step += 1) {
    const candidate = TEAMMATE_CHARACTER_IDS[(startIndex + step) % TEAMMATE_CHARACTER_IDS.length]!;
    if (candidate !== preferredTeammate) {
      ordered.push(candidate);
    }
  }
  return ordered;
}

export function hasKeywordCharacterMatch(input: CharacterIdentityInput): boolean {
  const matched = resolveKeywordCharacterId(input);
  return matched !== null && matched !== "boss-pelican";
}

export function buildCharacterVisual(params: {
  readonly characterId: CharacterId;
  readonly accent?: RoomMemberAccent | undefined;
  readonly mirrorX?: boolean;
  readonly hueRotateDeg?: number;
  readonly customAvatarDataUrl?: string | undefined;
  readonly isCustomOverride?: boolean;
}): ResolvedCharacterVisual {
  return makeVisual(params);
}

export function buildOverflowCharacterVisual(params: {
  readonly characterId: CharacterId;
  readonly copyIndex: number;
  readonly memberAccent?: RoomMemberAccent | undefined;
  readonly overrideAccent?: RoomMemberAccent | undefined;
}): ResolvedCharacterVisual {
  const baseIdentity = CHARACTER_BY_ID[params.characterId];
  const variantAccent =
    params.overrideAccent ??
    pickOverflowAccent(params.memberAccent ?? baseIdentity.accent, params.copyIndex);
  const hueRotateDeg =
    OVERFLOW_HUE_ROTATIONS[(params.copyIndex - 1) % OVERFLOW_HUE_ROTATIONS.length] ?? 18;
  return makeVisual({
    characterId: params.characterId,
    accent: variantAccent,
    mirrorX: params.copyIndex % 2 === 1,
    hueRotateDeg,
    isCustomOverride: params.overrideAccent !== undefined,
  });
}

/**
 * Assigns deduplicated 2.5D character visuals for a cohort (one room or one sidebar project):
 * locks overrides & leaders first, guarantees unique species for up to 15 teammates, and
 * applies deterministic overflow variants (mirrorX + rotated accent + hue shift) for 16th+.
 */
export function assignUniqueCharacterVisuals(
  members: readonly CharacterAssignmentMemberInput[],
  overrides?: Readonly<Record<string, CharacterVisualOverride>>,
  options?: {
    readonly getReservedTeammateCount?:
      | ((memberKey: string, characterId: CharacterId) => number)
      | undefined;
    readonly isReservedVariantUsed?:
      | ((
          characterId: CharacterId,
          mirrorX: boolean,
          hueRotateDeg: number,
          accent: RoomMemberAccent,
        ) => boolean)
      | undefined;
    readonly lockedVisuals?: ReadonlyMap<string, ResolvedCharacterVisual> | undefined;
  },
): ReadonlyMap<string, ResolvedCharacterVisual> {
  const result = new Map<string, ResolvedCharacterVisual>();
  const usedTeammates = new Set<TeammateCharacterId>();
  const usedVariantKeys = new Set<string>();
  const teammateCounts = new Map<TeammateCharacterId, number>();
  const getReservedTeammateCount = options?.getReservedTeammateCount;
  const isReservedVariantUsed = options?.isReservedVariantUsed;
  const lockedVisuals = options?.lockedVisuals;
  let bossPelicanTaken = false;

  const markTeammateUsed = (
    id: TeammateCharacterId,
    accent: RoomMemberAccent,
    mirrorX = false,
    hueRotateDeg = 0,
  ) => {
    usedTeammates.add(id);
    usedVariantKeys.add(`${id}:${mirrorX}:${hueRotateDeg}:${accent}`);
    teammateCounts.set(id, (teammateCounts.get(id) ?? 0) + 1);
  };

  const totalTeammateCount = (memberKey: string, id: TeammateCharacterId): number =>
    (teammateCounts.get(id) ?? 0) + (getReservedTeammateCount?.(memberKey, id) ?? 0);

  // Deduplicate input keys deterministically while preserving first-seen order.
  const uniqueMembers: CharacterAssignmentMemberInput[] = [];
  const seenKeys = new Set<string>();
  for (const member of members) {
    if (seenKeys.has(member.memberKey)) continue;
    seenKeys.add(member.memberKey);
    uniqueMembers.push(member);
  }

  const remainingKeyword: Array<{
    readonly member: CharacterAssignmentMemberInput;
    readonly preferred: CharacterId;
  }> = [];
  const remainingHash: CharacterAssignmentMemberInput[] = [];

  // Pass 1: lock manual overrides and explicit room leaders.
  for (const member of uniqueMembers) {
    const override = overrides?.[member.memberKey];
    const safeCustomUrl = isSafeCustomAvatarDataUrl(override?.customAvatarDataUrl)
      ? override.customAvatarDataUrl
      : undefined;
    const rawExplicitId = isCharacterId(override?.characterId) ? override.characterId : undefined;
    const explicitCharacterId =
      rawExplicitId === "boss-pelican" && !canUseBossPelican(member) ? undefined : rawExplicitId;

    if (safeCustomUrl !== undefined) {
      const fallbackId = explicitCharacterId ?? resolveCharacterIdentity(member).id;
      result.set(
        member.memberKey,
        makeVisual({
          characterId: fallbackId,
          accent: override?.accent ?? member.accent,
          customAvatarDataUrl: safeCustomUrl,
          isCustomOverride: true,
        }),
      );
      continue;
    }

    if (explicitCharacterId !== undefined) {
      const visual = makeVisual({
        characterId: explicitCharacterId,
        accent: override?.accent ?? member.accent,
        isCustomOverride: true,
      });
      if (explicitCharacterId === "boss-pelican") {
        bossPelicanTaken = true;
      } else {
        markTeammateUsed(explicitCharacterId, visual.accent);
      }
      result.set(member.memberKey, visual);
      continue;
    }

    if (member.isRoomLeader === true) {
      bossPelicanTaken = true;
      result.set(
        member.memberKey,
        makeVisual({
          characterId: "boss-pelican",
          accent: override?.accent ?? member.accent,
          isCustomOverride: override?.accent !== undefined,
        }),
      );
      continue;
    }

    const lockedVisual = lockedVisuals?.get(member.memberKey);
    if (lockedVisual !== undefined) {
      if (lockedVisual.characterId === "boss-pelican") {
        if (canUseBossPelican(member) && !bossPelicanTaken) {
          bossPelicanTaken = true;
          result.set(member.memberKey, lockedVisual);
          continue;
        }
      } else {
        const variantKey = `${lockedVisual.characterId}:${lockedVisual.mirrorX}:${lockedVisual.hueRotateDeg}:${lockedVisual.accent}`;
        const hasOverflowVariant = lockedVisual.mirrorX || lockedVisual.hueRotateDeg !== 0;
        const canKeepLocked =
          !usedTeammates.has(lockedVisual.characterId) ||
          (hasOverflowVariant && !usedVariantKeys.has(variantKey));
        if (canKeepLocked) {
          markTeammateUsed(
            lockedVisual.characterId,
            lockedVisual.accent,
            lockedVisual.mirrorX,
            lockedVisual.hueRotateDeg,
          );
          result.set(member.memberKey, lockedVisual);
          continue;
        }
      }
    }

    const keywordMatch = resolveKeywordCharacterId(member);
    if (keywordMatch !== null) {
      remainingKeyword.push({ member, preferred: keywordMatch });
    } else {
      remainingHash.push(member);
    }
  }

  const assignTeammate = (
    member: CharacterAssignmentMemberInput,
    preferred: CharacterId | null,
  ) => {
    const override = overrides?.[member.memberKey];

    // Non-room leader-keyword thread (e.g. standalone PM thread in sidebar) may claim boss-pelican if untaken.
    if (preferred === "boss-pelican" && !bossPelicanTaken) {
      bossPelicanTaken = true;
      result.set(
        member.memberKey,
        makeVisual({
          characterId: "boss-pelican",
          accent: override?.accent ?? member.accent,
          isCustomOverride: override?.accent !== undefined,
        }),
      );
      return;
    }

    const preferredTeammate: TeammateCharacterId =
      preferred !== null && preferred !== "boss-pelican"
        ? preferred
        : hashFallbackTeammateId(member.memberKey);

    if (totalTeammateCount(member.memberKey, preferredTeammate) === 0) {
      const visual = makeVisual({
        characterId: preferredTeammate,
        accent: override?.accent ?? member.accent,
        isCustomOverride: override?.accent !== undefined,
      });
      markTeammateUsed(preferredTeammate, visual.accent);
      result.set(member.memberKey, visual);
      return;
    }

    // Probe deterministically for a species unused both in this cohort and across same-project rooms.
    const startIndex =
      hashMemberKey(member.memberKey.trim() || "member-default") % TEAMMATE_CHARACTER_IDS.length;
    for (let step = 0; step < TEAMMATE_CHARACTER_IDS.length; step += 1) {
      const candidate =
        TEAMMATE_CHARACTER_IDS[(startIndex + step) % TEAMMATE_CHARACTER_IDS.length]!;
      if (totalTeammateCount(member.memberKey, candidate) === 0) {
        const visual = makeVisual({
          characterId: candidate,
          accent: override?.accent ?? member.accent,
          isCustomOverride: override?.accent !== undefined,
        });
        markTeammateUsed(candidate, visual.accent);
        result.set(member.memberKey, visual);
        return;
      }
    }

    // Overflow (16th+ non-leader in cohort or same-project cross-room pool): choose least-used
    // teammate species (preferring least local usage first) and apply mirrorX + accent + hue shift.
    const preferredIdx = TEAMMATE_CHARACTER_IDS.indexOf(preferredTeammate);
    const probeStart = preferredIdx >= 0 ? preferredIdx : startIndex;
    let chosen: TeammateCharacterId = TEAMMATE_CHARACTER_IDS[probeStart]!;
    let lowestLocal = teammateCounts.get(chosen) ?? 0;
    let lowestTotal = totalTeammateCount(member.memberKey, chosen);
    for (let step = 1; step < TEAMMATE_CHARACTER_IDS.length; step += 1) {
      const candidate =
        TEAMMATE_CHARACTER_IDS[(probeStart + step) % TEAMMATE_CHARACTER_IDS.length]!;
      const localCount = teammateCounts.get(candidate) ?? 0;
      const totalCount = totalTeammateCount(member.memberKey, candidate);
      if (totalCount < lowestTotal || (totalCount === lowestTotal && localCount < lowestLocal)) {
        chosen = candidate;
        lowestLocal = localCount;
        lowestTotal = totalCount;
      }
    }

    const baseCopyIndex = Math.max(1, lowestTotal); // >= 1 for any overflow member
    const baseIdentity = CHARACTER_BY_ID[chosen];
    let selectedMirrorX = baseCopyIndex % 2 === 1;
    let selectedAccent =
      override?.accent ?? pickOverflowAccent(member.accent ?? baseIdentity.accent, baseCopyIndex);
    let selectedHueRotateDeg =
      OVERFLOW_HUE_ROTATIONS[(baseCopyIndex - 1) % OVERFLOW_HUE_ROTATIONS.length] ?? 18;

    for (let offset = 0; offset < OVERFLOW_VARIANT_CYCLE; offset += 1) {
      const candidateIndex = baseCopyIndex + offset;
      const candidateMirrorX = candidateIndex % 2 === 1;
      const candidateAccent =
        override?.accent ??
        pickOverflowAccent(member.accent ?? baseIdentity.accent, candidateIndex);
      const candidateHueRotateDeg =
        OVERFLOW_HUE_ROTATIONS[(candidateIndex - 1) % OVERFLOW_HUE_ROTATIONS.length] ?? 18;
      const fullKey = `${chosen}:${candidateMirrorX}:${candidateHueRotateDeg}:${candidateAccent}`;
      if (
        !usedVariantKeys.has(fullKey) &&
        isReservedVariantUsed?.(
          chosen,
          candidateMirrorX,
          candidateHueRotateDeg,
          candidateAccent,
        ) !== true
      ) {
        selectedMirrorX = candidateMirrorX;
        selectedAccent = candidateAccent;
        selectedHueRotateDeg = candidateHueRotateDeg;
        break;
      }
    }
    markTeammateUsed(chosen, selectedAccent, selectedMirrorX, selectedHueRotateDeg);

    result.set(
      member.memberKey,
      makeVisual({
        characterId: chosen,
        accent: selectedAccent,
        mirrorX: selectedMirrorX,
        hueRotateDeg: selectedHueRotateDeg,
        isCustomOverride: override?.accent !== undefined,
      }),
    );
  };

  // Pass 2 & 3: First let an untaken standalone leader-keyword thread claim boss-pelican,
  // then run Kuhn's maximum bipartite matching across all remaining members so any feasible
  // collision-free base-species assignment is always found regardless of member ordering.
  const orderedPending: Array<{
    readonly member: CharacterAssignmentMemberInput;
    readonly preferred: CharacterId | null;
  }> = [
    ...remainingKeyword.map((entry) => ({ member: entry.member, preferred: entry.preferred })),
    ...remainingHash.map((member) => ({ member, preferred: null })),
  ];

  const teammatePending: Array<{
    readonly member: CharacterAssignmentMemberInput;
    readonly preferred: CharacterId | null;
  }> = [];

  for (const item of orderedPending) {
    if (item.preferred === "boss-pelican" && !bossPelicanTaken) {
      assignTeammate(item.member, item.preferred);
    } else {
      teammatePending.push(item);
    }
  }

  const candidateSpeciesByMemberIndex: Array<readonly TeammateCharacterId[]> = teammatePending.map(
    ({ member, preferred }) => {
      const preferredTeammate: TeammateCharacterId =
        preferred !== null && preferred !== "boss-pelican"
          ? preferred
          : hashFallbackTeammateId(member.memberKey);
      const startIndex =
        hashMemberKey(member.memberKey.trim() || "member-default") % TEAMMATE_CHARACTER_IDS.length;
      const ordered: TeammateCharacterId[] = [];
      const seen = new Set<TeammateCharacterId>();
      const tryPush = (species: TeammateCharacterId) => {
        if (seen.has(species)) return;
        seen.add(species);
        if (totalTeammateCount(member.memberKey, species) === 0) {
          ordered.push(species);
        }
      };
      tryPush(preferredTeammate);
      for (let step = 0; step < TEAMMATE_CHARACTER_IDS.length; step += 1) {
        tryPush(TEAMMATE_CHARACTER_IDS[(startIndex + step) % TEAMMATE_CHARACTER_IDS.length]!);
      }
      return ordered;
    },
  );

  const matchedMemberBySpecies = new Map<TeammateCharacterId, number>();
  const matchedSpeciesByMember = new Map<number, TeammateCharacterId>();

  const tryAugment = (memberIndex: number, visited: Set<TeammateCharacterId>): boolean => {
    for (const species of candidateSpeciesByMemberIndex[memberIndex]!) {
      if (visited.has(species)) continue;
      visited.add(species);
      const currentOwner = matchedMemberBySpecies.get(species);
      if (currentOwner === undefined || tryAugment(currentOwner, visited)) {
        matchedMemberBySpecies.set(species, memberIndex);
        matchedSpeciesByMember.set(memberIndex, species);
        return true;
      }
    }
    return false;
  };

  // Pass A: Direct match in priority order (keyword-matched before hash-fallback) without
  // displacing earlier members from their preferred species.
  const unmatchedForAugment: number[] = [];
  for (let i = 0; i < teammatePending.length; i += 1) {
    let matchedDirect = false;
    for (const species of candidateSpeciesByMemberIndex[i]!) {
      if (!matchedMemberBySpecies.has(species)) {
        matchedMemberBySpecies.set(species, i);
        matchedSpeciesByMember.set(i, species);
        matchedDirect = true;
        break;
      }
    }
    if (!matchedDirect) {
      unmatchedForAugment.push(i);
    }
  }

  // Pass B: Augmenting paths only for members that had zero directly free species,
  // stopping immediately once all 15 teammate species are matched (O(N) on large cohorts).
  for (const i of unmatchedForAugment) {
    if (matchedMemberBySpecies.size + usedTeammates.size >= TEAMMATE_CHARACTER_IDS.length) {
      break;
    }
    tryAugment(i, new Set<TeammateCharacterId>());
  }

  // Commit all matched base-species assignments first, then assign truly unmatchable members via overflow.
  const overflowPending: Array<{
    readonly member: CharacterAssignmentMemberInput;
    readonly preferred: CharacterId | null;
  }> = [];

  for (let i = 0; i < teammatePending.length; i += 1) {
    const item = teammatePending[i]!;
    const matchedSpecies = matchedSpeciesByMember.get(i);
    if (matchedSpecies !== undefined) {
      const override = overrides?.[item.member.memberKey];
      const visual = makeVisual({
        characterId: matchedSpecies,
        accent: override?.accent ?? item.member.accent,
        isCustomOverride: override?.accent !== undefined,
      });
      markTeammateUsed(matchedSpecies, visual.accent);
      result.set(item.member.memberKey, visual);
    } else {
      overflowPending.push(item);
    }
  }

  for (const item of overflowPending) {
    assignTeammate(item.member, item.preferred);
  }

  return result;
}
