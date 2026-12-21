import type { RoomMemberAccent } from "~/state/rooms/types";

export type PelicanFacing = "right" | "left";
export type PelicanTuftVariant = 0 | 1 | 2 | 3 | 4;
export type PelicanBeakCurve = 0 | 1 | 2;
export type PelicanEyeMood = "deadpan" | "focus" | "skeptic" | "smug" | "sideeye";
export type PelicanAccessory = "none" | "glasses" | "monocle" | "eyebags" | "earpiece" | "spark";
export type PelicanPattern = "grid" | "radar" | "lines" | "dots" | "blueprint";
export type PelicanTemperament = "calm" | "snappy" | "chill";

/**
 * Real-signal-driven action cues plus lightweight interactive easter eggs.
 * "idle" and "offline" render zero active animations.
 */
export type PelicanActionCue =
  | "idle"
  | "offline"
  | "file_search"
  | "web_search"
  | "file_change"
  | "command_execution"
  | "reasoning"
  | "subagent"
  | "compaction"
  | "streaming"
  | "relay"
  | "approval"
  | "input"
  | "error"
  | "winner"
  | "accent_cycle"
  | "poke1"
  | "poke3"
  | "poke5";

/**
 * Static resting badge/pose shown when a bot is busy or waiting without holding
 * the room's single active Break-the-Frame animation slot.
 */
export type PelicanRestingPose =
  | "none"
  | "file_search"
  | "web_search"
  | "file_change"
  | "command_execution"
  | "reasoning"
  | "subagent"
  | "compaction"
  | "streaming"
  | "relay"
  | "approval"
  | "input"
  | "error"
  | "offline";

export type PelicanCuePriority = 0 | 1 | 2;

export interface PelicanCueMeta {
  readonly priority: PelicanCuePriority;
  readonly durationMs: number;
  readonly holdsPose: boolean;
}

export const PELICAN_CUE_META: Readonly<Record<PelicanActionCue, PelicanCueMeta>> = {
  idle: { priority: 2, durationMs: 0, holdsPose: false },
  offline: { priority: 2, durationMs: 0, holdsPose: true },
  winner: { priority: 0, durationMs: 1450, holdsPose: false },
  approval: { priority: 0, durationMs: 860, holdsPose: true },
  input: { priority: 0, durationMs: 840, holdsPose: true },
  error: { priority: 0, durationMs: 1230, holdsPose: true },
  relay: { priority: 1, durationMs: 1200, holdsPose: false },
  subagent: { priority: 1, durationMs: 1050, holdsPose: false },
  poke1: { priority: 1, durationMs: 780, holdsPose: false },
  poke3: { priority: 1, durationMs: 1420, holdsPose: false },
  poke5: { priority: 1, durationMs: 1350, holdsPose: false },
  accent_cycle: { priority: 1, durationMs: 520, holdsPose: false },
  file_search: { priority: 2, durationMs: 960, holdsPose: false },
  web_search: { priority: 2, durationMs: 960, holdsPose: false },
  file_change: { priority: 2, durationMs: 920, holdsPose: false },
  command_execution: { priority: 2, durationMs: 960, holdsPose: false },
  reasoning: { priority: 2, durationMs: 1200, holdsPose: false },
  compaction: { priority: 2, durationMs: 1150, holdsPose: false },
  streaming: { priority: 2, durationMs: 920, holdsPose: false },
};

export interface PelicanGenes {
  readonly version: 1;
  readonly seed: number;
  readonly facing: PelicanFacing;
  readonly tuftVariant: PelicanTuftVariant;
  readonly beakCurve: PelicanBeakCurve;
  readonly eyeMood: PelicanEyeMood;
  readonly accessory: PelicanAccessory;
  readonly pattern: PelicanPattern;
  readonly temperament: PelicanTemperament;
  readonly tempoScale: number;
}

export interface PelicanAccentPalette {
  readonly ring: string;
  readonly bgInner: string;
  readonly bgOuter: string;
  readonly fx: string;
}

/**
 * High-contrast dark-porthole palettes that keep the white head and amber beak crisp
 * across Light, Dark, and Matrix themes without leaking theme background colors.
 */
export const PELICAN_ACCENT_PALETTES: Readonly<Record<RoomMemberAccent, PelicanAccentPalette>> = {
  blue: { ring: "#38bdf8", bgInner: "#122436", bgOuter: "#0b131d", fx: "#38bdf8" },
  emerald: { ring: "#10b981", bgInner: "#0f2720", bgOuter: "#091411", fx: "#34d399" },
  violet: { ring: "#a78bfa", bgInner: "#211936", bgOuter: "#120e1e", fx: "#c4b5fd" },
  amber: { ring: "#f59e0b", bgInner: "#292011", bgOuter: "#16110a", fx: "#fbbf24" },
  rose: { ring: "#fb7185", bgInner: "#2b141c", bgOuter: "#160b0f", fx: "#fb7185" },
  cyan: { ring: "#22d3ee", bgInner: "#0f262c", bgOuter: "#091418", fx: "#22d3ee" },
  indigo: { ring: "#818cf8", bgInner: "#191c38", bgOuter: "#0e1021", fx: "#a5b4fc" },
  orange: { ring: "#fb923c", bgInner: "#2b1b10", bgOuter: "#170f09", fx: "#fdba74" },
};

const EYE_MOODS: readonly PelicanEyeMood[] = ["deadpan", "focus", "skeptic", "smug", "sideeye"];
const ACCESSORIES: readonly PelicanAccessory[] = [
  "none",
  "glasses",
  "monocle",
  "eyebags",
  "earpiece",
  "spark",
];
const PATTERNS: readonly PelicanPattern[] = ["grid", "radar", "lines", "dots", "blueprint"];
const TEMPERAMENTS: readonly PelicanTemperament[] = ["calm", "snappy", "chill"];

/** FNV-1a 32-bit hash salted by trait slot so dimensions stay statistically independent. */
function hashSlot(input: string, salt: number): number {
  let hash = (0x811c9dc5 ^ salt) >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x7feb352d) >>> 0;
  hash ^= hash >>> 15;
  return hash >>> 0;
}

/**
 * Deterministically derives a unique, hat-free pelican identity from a stable member key.
 * Renaming aliases, reordering members, or cycling accents preserves the same bird.
 */
export function derivePelicanGenes(memberKey: string): PelicanGenes {
  const normalized = memberKey.trim() || "pelican-default";
  const seed = hashSlot(normalized, 1);
  const facing: PelicanFacing = hashSlot(normalized, 11) % 2 === 0 ? "right" : "left";
  const tuftVariant = (hashSlot(normalized, 23) % 5) as PelicanTuftVariant;
  const beakCurve = (hashSlot(normalized, 37) % 3) as PelicanBeakCurve;
  const eyeMood = EYE_MOODS[hashSlot(normalized, 53) % EYE_MOODS.length] ?? "deadpan";
  const accessory = ACCESSORIES[hashSlot(normalized, 71) % ACCESSORIES.length] ?? "none";
  const pattern = PATTERNS[hashSlot(normalized, 89) % PATTERNS.length] ?? "grid";
  const temperament = TEMPERAMENTS[hashSlot(normalized, 107) % TEMPERAMENTS.length] ?? "calm";
  const tempoScale = temperament === "snappy" ? 0.9 : temperament === "chill" ? 1.12 : 1;

  return {
    version: 1,
    seed,
    facing,
    tuftVariant,
    beakCurve,
    eyeMood,
    accessory,
    pattern,
    temperament,
    tempoScale,
  };
}
